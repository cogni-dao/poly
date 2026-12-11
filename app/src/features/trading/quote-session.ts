// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/quote-session`
 * Purpose: One serial quote session per market (task.1791071054). It turns an
 *   injected decision (two-sided BUY quotes plus cancel directives) into ledger
 *   rows and venue calls: cancel first, then replace, never two unresolved
 *   orders on one side.
 * Scope: Runtime orchestration behind injected ports (ledger, venue, decide,
 *   clock, logger). Knows orders, intents, receipts and the ledger; it does not
 *   know which algorithm decided or where facts come from (TRADING_IS_GENERIC).
 * Invariants:
 *   - SERIAL — one drain loop per session; wakes coalesce while it runs, and the
 *     earliest unprocessed trigger stamp is kept for the latency sample.
 *   - DECISION_BEFORE_ACTION — a changed decision row lands before any cancel
 *     or placement of that evaluation; an unchanged plan writes no row.
 *   - CANCEL_THEN_REPLACE — every cancel of an evaluation resolves (venue
 *     cancel + ledger mark) before its first placement; a failed cancel stops
 *     the evaluation in `cancel_pending`.
 *   - ONE_UNRESOLVED_PER_SIDE — at most one owned order per (token, level).
 *   - INSERT_BEFORE_PLACE — the pending ledger row commits before the venue call.
 *   - FAIL_SAFE — a blocked decision or a failed evaluation cancels every owned
 *     order; `stop()` cancels every owned order, including ledger-open rows of
 *     this session's identity left by an earlier process.
 *   - STOP_WINS — the stop flag is re-checked after the decision, the decision
 *     row, the cancels and each pending-row insert; a stop during any of them
 *     places nothing and leaves no unowned open row.
 *   - OWN_ON_ACK — an acknowledged order is owned before its receipt write;
 *     if that write fails the order is cancelled at the venue, or, when that
 *     cancel fails, stays owned (resting until a price change, the refresh, a
 *     block or stop) with its receipt write retried; never resting unowned.
 *   - POST_ONLY — intents carry `placement: "limit"` and never `allow_taker`.
 * Side-effects: ledger writes, venue calls, logs, one resync timer.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf,
 *   https://poly.cognidao.org/knowledge/poly-order-lifecycle
 * @public
 */

import {
	clientOrderIdFor,
	type LoggerPort,
	type OrderIntent,
	type OrderReceipt,
} from "@cogni/poly-market-provider";

import { EVENT_NAMES } from "@/shared/observability/events";

import {
	AlreadyRestingError,
	type LedgerCancelReason,
	type OrderLedger,
	type OrderLedgerAlgorithmInputSnapshot,
	type OrderLedgerAlgorithmLineage,
	type TenantContext,
} from "./order-ledger.types";

export type QuoteSessionState =
	| "stopped"
	| "synchronizing"
	| "ready"
	| "resting"
	| "cancel_pending"
	| "blocked";

/** An owned order the venue acknowledged and the session believes rests. */
export interface QuoteSessionOrder {
	readonly clientOrderId: string;
	readonly fillId: string;
	readonly orderId: string;
	readonly tokenId: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly placedAtMs: number;
}

export interface QuoteTrigger {
	readonly reason: string;
	/** When the change that caused this wake was observed (ms epoch). */
	readonly observedAtMs: number;
}

export interface QuoteDecisionInput {
	readonly nowMs: number;
	readonly correlationId: string;
	readonly trigger: QuoteTrigger;
	readonly ownOrders: readonly QuoteSessionOrder[];
}

export interface QuoteOrderIntent {
	readonly tokenId: string;
	readonly level: number;
	readonly outcome: string;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
}

export interface QuoteCancelDirective {
	readonly orderId: string;
	readonly tokenId: string;
	readonly reason: string;
}

export interface QuoteDecision {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: string;
	/** True when the plan wants resting quotes; false for a refusal or block. */
	readonly quoting: boolean;
	/** Plan identity: an equal signature writes no new decision row. */
	readonly signature: string;
	readonly orders: readonly QuoteOrderIntent[];
	readonly cancellations: readonly QuoteCancelDirective[];
	readonly lineage: OrderLedgerAlgorithmLineage;
	readonly inputSnapshot: OrderLedgerAlgorithmInputSnapshot;
	/** Decision-row intent body: plan, diagnostics, planner digest. */
	readonly record: Record<string, unknown>;
	/** Bid/ask spread of the first outcome in cents, when its book is known. */
	readonly spreadCents?: number | null;
}

export interface QuoteVenuePort {
	placeOrder(intent: OrderIntent): Promise<OrderReceipt>;
	cancelOrder(orderId: string): Promise<void>;
}

export interface QuoteSessionDeps {
	readonly sessionId: string;
	readonly tenant: TenantContext;
	/** Ledger identity of this session's rows (`target_id` column). */
	readonly targetId: string;
	readonly marketId: string;
	readonly conditionId: string;
	readonly tokenIds: readonly string[];
	readonly ledger: Pick<
		OrderLedger,
		"forTenant" | "markOrderId" | "markError" | "markCanceled"
	>;
	readonly venue: QuoteVenuePort;
	decide(input: QuoteDecisionInput): Promise<QuoteDecision>;
	readonly now: () => number;
	readonly logger: LoggerPort;
	/** Re-place an owned order older than this. Default 5 min (sweep skips < 10). */
	readonly orderRefreshMs?: number;
	/** Re-read owned open rows from the ledger this often. Default 15 s. */
	readonly resyncMs?: number;
	/** After a failed placement, leave that side unquoted this long. Default 5 s. */
	readonly placeRetryMs?: number;
	readonly setInterval?: typeof globalThis.setInterval;
	readonly clearInterval?: typeof globalThis.clearInterval;
}

export interface QuoteSessionHandle {
	wake(trigger: QuoteTrigger): void;
	state(): QuoteSessionState;
	ownOrders(): readonly QuoteSessionOrder[];
	/** Resolves once the drain is idle; for tests and orderly shutdown. */
	idle(): Promise<void>;
	stop(): Promise<void>;
}

export const QUOTE_SESSION_DEFAULTS = Object.freeze({
	orderRefreshMs: 5 * 60_000,
	resyncMs: 15_000,
	placeRetryMs: 5_000,
});

class CancelFailedError extends Error {
	constructor(readonly orderId: string) {
		super("quote cancel failed");
		this.name = "CancelFailedError";
	}
}

function errorCode(error: unknown): string {
	if (error && typeof error === "object") {
		const details = (error as { details?: { error_code?: unknown } }).details;
		if (details && typeof details.error_code === "string") {
			return details.error_code;
		}
		const name = (error as { name?: unknown }).name;
		if (typeof name === "string" && name.length > 0) return name;
	}
	return "unknown";
}

export function startQuoteSession(deps: QuoteSessionDeps): QuoteSessionHandle {
	const log = deps.logger.child({
		component: "quote-session",
		session_id: deps.sessionId,
		billing_account_id: deps.tenant.billing_account_id,
		target_id: deps.targetId,
		condition_id: deps.conditionId,
	});
	const tenantLedger = deps.ledger.forTenant(deps.tenant);
	const refreshMs =
		deps.orderRefreshMs ?? QUOTE_SESSION_DEFAULTS.orderRefreshMs;
	const resyncMs = deps.resyncMs ?? QUOTE_SESSION_DEFAULTS.resyncMs;
	const placeRetryMs = deps.placeRetryMs ?? QUOTE_SESSION_DEFAULTS.placeRetryMs;
	/** Side key -> earliest retry time after a failed placement. */
	const placeCooldown = new Map<string, number>();
	const scheduleInterval = deps.setInterval ?? globalThis.setInterval;
	const cancelInterval = deps.clearInterval ?? globalThis.clearInterval;

	let state: QuoteSessionState = "synchronizing";
	let owned: QuoteSessionOrder[] = [];
	let pending: QuoteTrigger | null = null;
	let draining: Promise<void> | null = null;
	let needsSync = true;
	let resyncDue = false;
	let stopping = false;
	let orderRevision = 0;
	let evaluationSeq = 0;
	let decisionSeq = 0;
	let lastSignature: string | null = null;
	let stopPromise: Promise<void> | null = null;
	/** Decision reasons since the last summary line (refusals included). */
	let reasonCounts: Record<string, number> = {};
	/** First-outcome spreads seen since the last summary, bucketed in cents. */
	let spreadCounts: Record<string, number> = {};
	/** Wakes merged into the pending trigger since the last evaluation began. */
	let coalescedWakes = 0;

	function spreadBucket(cents: number | null | undefined): string {
		if (cents === null || cents === undefined || !Number.isFinite(cents)) {
			return "unknown";
		}
		if (cents <= 2 + 1e-9) return "le_2c";
		if (cents <= 4 + 1e-9) return "le_4c";
		if (cents <= 6 + 1e-9) return "le_6c";
		if (cents <= 10 + 1e-9) return "le_10c";
		return "gt_10c";
	}

	/** One bounded line per resync interval: how often each reason decided. */
	function logReasonSummary(): void {
		if (Object.keys(reasonCounts).length === 0) return;
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "reason_summary",
				reasons: reasonCounts,
				spread_a_cents: spreadCounts,
				evaluations: Object.values(reasonCounts).reduce((a, b) => a + b, 0),
				state,
				owned_orders: owned.length,
			},
			"quote session decision reasons since the last summary",
		);
		reasonCounts = {};
		spreadCounts = {};
	}

	function setState(
		next: QuoteSessionState,
		fields: Record<string, unknown> = {},
	) {
		if (next === state) return;
		const previous = state;
		state = next;
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "transition",
				from: previous,
				to: next,
				owned_orders: owned.length,
				...fields,
			},
			`quote session ${previous} -> ${next}`,
		);
	}

	async function cancelOne(
		order: QuoteSessionOrder,
		reason: LedgerCancelReason,
	): Promise<void> {
		try {
			await deps.venue.cancelOrder(order.orderId);
		} catch (error) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "cancel_failed",
					order_id: order.orderId,
					token_id: order.tokenId,
					errorCode: errorCode(error),
				},
				"quote cancel failed; order stays owned",
			);
			throw new CancelFailedError(order.orderId);
		}
		owned = owned.filter((row) => row.orderId !== order.orderId);
		await deps.ledger.markCanceled({
			client_order_id: order.clientOrderId,
			reason,
		});
	}

	/** Best effort: cancel every owned order; failures stay owned and logged. */
	async function cancelAll(reason: LedgerCancelReason): Promise<number> {
		let failed = 0;
		for (const order of [...owned]) {
			try {
				await cancelOne(order, reason);
			} catch {
				failed += 1;
			}
		}
		return failed;
	}

	/** Open ledger rows of this session's identity, across its tokens. */
	async function readOpenRows() {
		const rows = [];
		for (const tokenId of deps.tokenIds) {
			rows.push(
				...(await tenantLedger.findOpenForMarket({
					target_id: deps.targetId,
					market_id: deps.marketId,
					token_id: tokenId,
				})),
			);
		}
		return rows;
	}

	/**
	 * A fresh session owns nothing yet: every open row of this identity is an
	 * orphan of an earlier process. Acknowledged ones are cancelled; unacked
	 * pending rows cannot be cancelled and are marked error so the slot frees.
	 */
	async function synchronize(): Promise<void> {
		setState("synchronizing");
		const rows = await readOpenRows();
		let cancelled = 0;
		let unacked = 0;
		for (const row of rows) {
			if (row.order_id === null) {
				await deps.ledger.markError({
					client_order_id: row.client_order_id,
					error: "quote_session_unacked_at_restart",
				});
				unacked += 1;
				continue;
			}
			await deps.venue.cancelOrder(row.order_id);
			await deps.ledger.markCanceled({
				client_order_id: row.client_order_id,
				reason: "quote_session_stopped",
			});
			cancelled += 1;
		}
		owned = [];
		needsSync = false;
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "synchronized",
				orphans_cancelled: cancelled,
				orphans_unacked: unacked,
			},
			"quote session synchronized with the ledger",
		);
		setState("ready");
	}

	/** Drop owned orders the ledger no longer shows open (filled or swept). */
	async function resync(): Promise<void> {
		resyncDue = false;
		const open = new Set(
			(await readOpenRows()).map((row) => row.client_order_id),
		);
		const before = owned.length;
		owned = owned.filter((order) => open.has(order.clientOrderId));
		if (owned.length !== before) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "resynced",
					dropped_orders: before - owned.length,
				},
				"quote session dropped orders the ledger no longer shows open",
			);
		}
	}

	/**
	 * Per-evaluation stage timings (ms) carried onto every latency sample. They
	 * exclude the aged-order refresh cancels and the 15 s ledger resync, which
	 * run before the decision; `stage_queue_ms` absorbs waiting behind them.
	 */
	interface EvaluationTiming {
		/** Trigger observed -> evaluation start: time spent queued behind earlier work. */
		queueMs: number;
		decideMs: number;
		decisionWriteMs: number;
		cancelMs: number;
		/** The input snapshot is already persisted in this evaluation. */
		snapshotPersisted: boolean;
		/** Wakes coalesced into this evaluation's trigger (the queue holds one). */
		coalescedWakes: number;
	}

	async function place(
		order: QuoteOrderIntent,
		decision: QuoteDecision,
		trigger: QuoteTrigger,
		nowMs: number,
		timing: EvaluationTiming,
	): Promise<void> {
		orderRevision += 1;
		const fillId = `${deps.sessionId}:${order.tokenId}:${order.level}:${orderRevision}`;
		const clientOrderId = clientOrderIdFor(
			deps.tenant.billing_account_id,
			deps.targetId,
			fillId,
		);
		const intent: OrderIntent = {
			provider: "polymarket",
			market_id: deps.marketId,
			outcome: order.outcome,
			side: "BUY",
			size_usdc: order.sizeUsdc,
			limit_price: order.limitPrice,
			client_order_id: clientOrderId,
			attributes: {
				token_id: order.tokenId,
				condition_id: deps.conditionId,
				placement: "limit",
				orderType: "GTC",
				quote_level: String(order.level),
				...decision.lineage,
			},
		};
		// The snapshot row is content-addressed: when this evaluation's decision
		// row already wrote it, orders skip the insert-and-verify round trip.
		const carrySnapshot = !timing.snapshotPersisted;
		const insertStartMs = deps.now();
		try {
			await tenantLedger.insertPending({
				target_id: deps.targetId,
				fill_id: fillId,
				observed_at: new Date(nowMs),
				intent,
				...(carrySnapshot ? { input_snapshot: decision.inputSnapshot } : {}),
			});
		} catch (error) {
			if (error instanceof AlreadyRestingError) {
				resyncDue = true;
				placeCooldown.set(
					`${order.tokenId}:${order.level}`,
					deps.now() + placeRetryMs,
				);
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "slot_occupied",
						token_id: order.tokenId,
						quote_level: order.level,
					},
					"quote slot already holds an open ledger row; resyncing",
				);
				return;
			}
			throw error;
		}
		if (stopping) {
			// Stopped while the pending row was written: never dispatch, and never
			// leave an unowned open row behind. The row carries proof it was not sent.
			await deps.ledger.markError({
				client_order_id: clientOrderId,
				error: "quote_session_stopped_before_place",
				non_execution_proof: {
					source: "pre_dispatch_retirement",
					reason: "quote_session_stopped",
					observed_at: new Date(deps.now()).toISOString(),
				},
			});
			return;
		}
		const sentAtMs = deps.now();
		let receipt: OrderReceipt;
		try {
			receipt = await deps.venue.placeOrder(intent);
		} catch (error) {
			const code = errorCode(error);
			placeCooldown.set(
				`${order.tokenId}:${order.level}`,
				deps.now() + placeRetryMs,
			);
			await deps.ledger.markError({
				client_order_id: clientOrderId,
				error: code,
			});
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "place_failed",
					token_id: order.tokenId,
					quote_level: order.level,
					limit_price: order.limitPrice,
					shares: order.shares,
					size_usdc: order.sizeUsdc,
					errorCode: code,
				},
				"quote placement failed",
			);
			return;
		}
		// The order rests once the venue acknowledges it; the ledger receipt
		// write below is bookkeeping, timed separately.
		const venueAckMs = deps.now();
		const rests =
			typeof receipt.order_id === "string" &&
			receipt.order_id.length > 0 &&
			(receipt.status === "open" ||
				receipt.status === "pending" ||
				receipt.status === "partial");
		// OWN_ON_ACK — the venue order is owned from its ack, before the receipt
		// write, so a failed write can never leave a resting order nobody owns.
		const ownedOrder: QuoteSessionOrder | null = rests
			? {
					clientOrderId,
					fillId,
					orderId: receipt.order_id,
					tokenId: order.tokenId,
					level: order.level,
					limitPrice: order.limitPrice,
					shares: order.shares,
					placedAtMs: venueAckMs,
				}
			: null;
		if (ownedOrder) owned.push(ownedOrder);
		try {
			await deps.ledger.markOrderId({
				client_order_id: clientOrderId,
				receipt,
			});
		} catch (error) {
			await withdrawUnrecorded(clientOrderId, receipt, ownedOrder, error);
			return;
		}
		const recordedAtMs = deps.now();
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_LATENCY,
				/** Book change observed -> venue acknowledged the resting order. */
				latency_ms: venueAckMs - trigger.observedAtMs,
				/** Book change observed -> the receipt is in the ledger. */
				recorded_latency_ms: recordedAtMs - trigger.observedAtMs,
				place_ms: venueAckMs - sentAtMs,
				stage_queue_ms: timing.queueMs,
				stage_decide_ms: timing.decideMs,
				stage_decision_write_ms: timing.decisionWriteMs,
				stage_cancel_ms: timing.cancelMs,
				stage_insert_ms: sentAtMs - insertStartMs,
				stage_venue_ms: venueAckMs - sentAtMs,
				stage_mark_ms: recordedAtMs - venueAckMs,
				coalesced_wakes: timing.coalescedWakes,
				wake_waiting_at_ack: pending !== null,
				trigger_reason: trigger.reason,
				token_id: order.tokenId,
				quote_level: order.level,
				limit_price: order.limitPrice,
				shares: order.shares,
				venue_status: receipt.status,
				rests,
				correlation_id: decision.lineage.correlation_id,
			},
			"quote acknowledged by the venue",
		);
	}

	/**
	 * The venue accepted an order whose receipt could not be written: cancel it
	 * at the venue, then try once more to put the order id and the cancel in
	 * the ledger. If the venue cancel fails the order stays owned and rests
	 * until a price change, the 5-minute refresh, a blocked plan or stop
	 * cancels it; the receipt write is retried so its row carries the order id
	 * (the sweep and the stop orphan pass need it). If the ledger stays
	 * unreachable the row is left for the resync/sweep.
	 */
	async function withdrawUnrecorded(
		clientOrderId: string,
		receipt: OrderReceipt,
		ownedOrder: QuoteSessionOrder | null,
		error: unknown,
	): Promise<void> {
		log.error(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "receipt_write_failed",
				order_id: receipt.order_id,
				token_id: ownedOrder?.tokenId ?? null,
				errorCode: errorCode(error),
			},
			"quote receipt write failed; withdrawing the venue order",
		);
		resyncDue = true;
		if (typeof receipt.order_id === "string" && receipt.order_id.length > 0) {
			try {
				await deps.venue.cancelOrder(receipt.order_id);
			} catch (cancelError) {
				log.error(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "receipt_write_failed_cancel_failed",
						order_id: receipt.order_id,
						errorCode: errorCode(cancelError),
					},
					"quote venue cancel failed after a receipt write failure; the order stays owned",
				);
				try {
					await deps.ledger.markOrderId({
						client_order_id: clientOrderId,
						receipt,
					});
				} catch (retryError) {
					log.error(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "receipt_write_retry_failed",
							order_id: receipt.order_id,
							errorCode: errorCode(retryError),
						},
						"quote receipt still unrecorded for an owned resting order; the row waits for resync",
					);
				}
				return;
			}
		}
		if (ownedOrder) {
			owned = owned.filter((row) => row.clientOrderId !== clientOrderId);
		}
		try {
			await deps.ledger.markOrderId({
				client_order_id: clientOrderId,
				receipt,
			});
			await deps.ledger.markCanceled({
				client_order_id: clientOrderId,
				reason: "quote_receipt_write_failed",
			});
		} catch (retryError) {
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "receipt_write_retry_failed",
					order_id: receipt.order_id,
					errorCode: errorCode(retryError),
				},
				"quote receipt still unrecorded; the venue order is cancelled, the row waits for resync",
			);
		}
	}

	async function recordDecision(
		decision: QuoteDecision,
		nowMs: number,
	): Promise<void> {
		decisionSeq += 1;
		await tenantLedger.recordDecision({
			target_id: deps.targetId,
			fill_id: `${deps.sessionId}:decision:${decisionSeq}`,
			outcome: decision.orders.length > 0 ? "placed" : "skipped",
			reason: decision.reason,
			intent: {
				market_id: deps.marketId,
				condition_id: deps.conditionId,
				session_id: deps.sessionId,
				status: decision.status,
				...decision.record,
			},
			receipt: null,
			decided_at: new Date(nowMs),
			lineage: decision.lineage,
			input_snapshot: decision.inputSnapshot,
		});
		const quoting = decision.status !== "blocked" && decision.quoting;
		log.info(
			{
				event: quoting
					? EVENT_NAMES.POLY_QUOTE_SESSION_QUOTE
					: EVENT_NAMES.POLY_QUOTE_SESSION_REFUSAL,
				decision_status: decision.status,
				reason: decision.reason,
				planned_orders: decision.orders.length,
				planned_cancels: decision.cancellations.length,
				quotes: decision.orders.map((order) => ({
					token_id: order.tokenId,
					quote_level: order.level,
					limit_price: order.limitPrice,
					shares: order.shares,
				})),
				...decision.lineage,
			},
			quoting ? "quote plan changed" : "quote plan refused",
		);
	}

	async function evaluate(
		trigger: QuoteTrigger,
		mergedWakes: number,
	): Promise<void> {
		const startMs = deps.now();
		const nowMs = startMs;
		const timing: EvaluationTiming = {
			queueMs: Math.max(0, startMs - trigger.observedAtMs),
			decideMs: 0,
			decisionWriteMs: 0,
			cancelMs: 0,
			snapshotPersisted: false,
			coalescedWakes: mergedWakes,
		};
		// Re-place aged orders so a live session never reaches the sweep's age.
		for (const order of [...owned]) {
			if (nowMs - order.placedAtMs >= refreshMs) {
				setState("cancel_pending");
				await cancelOne(order, "quote_replaced");
			}
		}
		evaluationSeq += 1;
		const decideStartMs = deps.now();
		const decision = await deps.decide({
			nowMs,
			correlationId: `${deps.sessionId}:${evaluationSeq}`,
			trigger,
			ownOrders: [...owned],
		});
		timing.decideMs = deps.now() - decideStartMs;
		// STOP_WINS — a stop that lands during any await of an evaluation ends it
		// before the next action; stopSession then cancels what is owned.
		if (stopping) return;
		reasonCounts[decision.reason] = (reasonCounts[decision.reason] ?? 0) + 1;
		const bucket = spreadBucket(decision.spreadCents);
		spreadCounts[bucket] = (spreadCounts[bucket] ?? 0) + 1;
		if (decision.signature !== lastSignature) {
			const writeStartMs = deps.now();
			await recordDecision(decision, nowMs);
			timing.decisionWriteMs = deps.now() - writeStartMs;
			timing.snapshotPersisted = true;
			lastSignature = decision.signature;
			if (stopping) return;
		}
		if (decision.status === "blocked") {
			const failed = await cancelAll("quote_facts_blocked");
			setState(failed > 0 ? "cancel_pending" : "blocked", {
				reason: decision.reason,
			});
			return;
		}
		// CANCEL_THEN_REPLACE: every cancel settles before the first placement.
		// Sides are independent, so each phase runs both sides at once. Two
		// concurrent placements cannot jointly pass a spending cap: each pending
		// row commits before its own authorizeIntent, and the cap windows count
		// pending rows, so whichever side authorizes second sees both.
		const cancels = decision.cancellations.flatMap((directive) => {
			const order = owned.find((row) => row.orderId === directive.orderId);
			return order ? [order] : [];
		});
		if (cancels.length > 0) {
			setState("cancel_pending");
			const cancelStartMs = deps.now();
			const settled = await Promise.allSettled(
				cancels.map((order) => cancelOne(order, "quote_replaced")),
			);
			timing.cancelMs = deps.now() - cancelStartMs;
			const failed = settled.find((result) => result.status === "rejected");
			if (failed && failed.status === "rejected") throw failed.reason;
			if (stopping) return;
		}
		const sides = new Set<string>();
		const placements = decision.orders.filter((order) => {
			const side = `${order.tokenId}:${order.level}`;
			if (sides.has(side)) return false;
			sides.add(side);
			if (
				owned.some(
					(row) => row.tokenId === order.tokenId && row.level === order.level,
				)
			) {
				return false;
			}
			const coolingUntil = placeCooldown.get(`${order.tokenId}:${order.level}`);
			return coolingUntil === undefined || nowMs >= coolingUntil;
		});
		const placed = await Promise.allSettled(
			placements.map((order) => place(order, decision, trigger, nowMs, timing)),
		);
		const placeFailure = placed.find((result) => result.status === "rejected");
		if (placeFailure && placeFailure.status === "rejected") {
			throw placeFailure.reason;
		}
		setState(owned.length > 0 ? "resting" : "ready", {
			reason: decision.reason,
		});
	}

	function drain(): Promise<void> {
		if (draining) return draining;
		// SERIAL: yield once before the loop so `draining` is assigned before
		// any evaluation code runs; a wake raised synchronously from inside an
		// evaluation (e.g. a feed callback fired in the same tick) then joins
		// this drain instead of starting a second one.
		draining = (async () => {
			await Promise.resolve();
			while (pending && !stopping) {
				const trigger = pending;
				pending = null;
				const mergedWakes = coalescedWakes;
				coalescedWakes = 0;
				try {
					if (needsSync) await synchronize();
					else if (resyncDue) await resync();
					await evaluate(trigger, mergedWakes);
				} catch (error) {
					const cancelFailed = error instanceof CancelFailedError;
					log.error(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "evaluation_failed",
							errorCode: cancelFailed ? "cancel_failed" : errorCode(error),
						},
						"quote session evaluation failed; withdrawing owned orders",
					);
					if (!cancelFailed) await cancelAll("quote_facts_blocked");
					resyncDue = true;
					setState(owned.length > 0 ? "cancel_pending" : "blocked");
				}
			}
		})().finally(() => {
			draining = null;
			if (pending && !stopping) void drain();
		});
		return draining;
	}

	function wake(trigger: QuoteTrigger): void {
		if (stopping) return;
		// The queue holds at most one evaluation: a wake while one is pending
		// merges into it, keeping the earliest stamp for honest latency.
		if (pending !== null) coalescedWakes += 1;
		pending =
			pending === null || trigger.observedAtMs < pending.observedAtMs
				? { reason: trigger.reason, observedAtMs: trigger.observedAtMs }
				: pending;
		void drain();
	}

	const resyncTimer = scheduleInterval(() => {
		logReasonSummary();
		resyncDue = true;
		wake({ reason: "resync", observedAtMs: deps.now() });
	}, resyncMs);
	(resyncTimer as { unref?: () => void }).unref?.();

	log.info(
		{
			event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
			phase: "start",
			token_ids: deps.tokenIds,
			order_refresh_ms: refreshMs,
			resync_ms: resyncMs,
		},
		"quote session starting",
	);
	wake({ reason: "session_start", observedAtMs: deps.now() });

	return {
		wake,
		state: () => state,
		ownOrders: () => [...owned],
		async idle() {
			while (draining) await draining;
		},
		stop() {
			stopPromise ??= stopSession();
			return stopPromise;
		},
	};

	async function stopSession(): Promise<void> {
		stopping = true;
		cancelInterval(resyncTimer);
		pending = null;
		while (draining) await draining;
		logReasonSummary();
		const failed = await cancelAll("quote_session_stopped");
		let orphans = 0;
		try {
			for (const row of await readOpenRows()) {
				// Only this session's rows: an old leader stopping late must never
				// cancel the orders of the session that replaced it.
				if (row.order_id === null) continue;
				if (!row.fill_id?.startsWith(`${deps.sessionId}:`)) continue;
				try {
					await deps.venue.cancelOrder(row.order_id);
					await deps.ledger.markCanceled({
						client_order_id: row.client_order_id,
						reason: "quote_session_stopped",
					});
					orphans += 1;
				} catch (error) {
					log.warn(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "stop_cancel_failed",
							order_id: row.order_id,
							errorCode: errorCode(error),
						},
						"quote session could not cancel an open row at stop; the resting sweep cancels it after 10 minutes",
					);
				}
			}
		} catch (error) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "stop_ledger_read_failed",
					errorCode: errorCode(error),
				},
				"quote session could not re-read open rows at stop; the sweep is the backstop",
			);
		}
		setState("stopped", {
			cancel_failures: failed,
			orphans_cancelled: orphans,
		});
	}
}
