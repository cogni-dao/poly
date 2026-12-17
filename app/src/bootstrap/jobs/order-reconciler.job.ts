// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/order-reconciler.job`
 * Purpose: Disposable 60s scheduler that reconciles `poly_copy_trade_fills` rows
 * with current CLOB status. For each `pending` / `open` row with a non-null
 * `order_id`, calls `getOrder` and updates the ledger if the status or filled
 * amount has changed. Closes the dashboard lie: rows showing `open` that have
 * already filled or been canceled are now updated within one tick.
 * Scope: Wiring + cadence only. Does not build adapters (container injects),
 * does not own placement logic, does not touch DB directly. Exports
 * `startOrderReconciler(deps) → stop()` and the pure `runReconcileOnce` for
 * unit tests.
 * Invariants:
 *   - SCAFFOLDING_LABELED — this file is `@scaffolding` / `Deleted-in-phase: 4`.
 *     P4's Temporal-hosted WS ingester will provide real-time status updates.
 *   - SINGLE_WRITER — exactly one process runs the reconciler. Enforced by
 *     caller (POLY_ROLE=trader + replicas=1 joint invariant). Boot logs
 *     `event:poly.mirror.reconcile.singleton_claim`.
 *   - TICK_IS_SELF_HEALING — errors are caught per-row; the tick continues for
 *     remaining rows and never crashes the interval.
 *   - NO_REDEMPTION_SYNC_V0 — reconciler only syncs from `getOrder`. Position-
 *     based redemption detection is deferred (task.0329).
 *   - GETORDER_NEVER_NULL — `getOrder` returns `GetOrderResult`; null is never a
 *     valid return. Callers branch on the discriminant. (task.0328 CP1)
 *   - ABSENCE_IS_NOT_NONEXECUTION — neither age nor not_found releases a
 *     reservation. Historical accepted errors and partial orders recover by
 *     authenticated reads only; no PLACE or cancel is issued by this job.
 *   - NOT_FOUND_RESOLVED_FROM_TRADES (bug.5135, bug.5136, poly-order-lifecycle rule 3) —
 *     a live row whose order the CLOB answers not_found resolves by an
 *     exhaustive authenticated trade-history read attributed by exact order id
 *     either when the market is closed/not accepting orders OR when a canceled
 *     row carries a settled (>= 30s) `maker_cancel_ack` (`venue_cancel_ack`):
 *     zero trades → canceled with final evidence `clob_order_trades_zero`; trades →
 *     filled receipt with `clob_associated_trades`. Any unreadable input keeps
 *     the reservation. Paper rows have no CLOB trade history: the paper
 *     sidecar's own order read answering not_found resolves them at their saved
 *     paper fill (`paper_order_receipt`). Bounded per tick
 *     (MAX_NOT_FOUND_RESOLUTIONS_PER_TICK for trade/paper resolutions,
 *     MAX_NOT_FOUND_MARKET_READS_PER_TICK for distinct market-state reads).
 *   - FAIR_RECOVERY — every attempted row rotates through a timestamp-only
 *     scheduling write, including no-ID, not_found and exception outcomes.
 *   - SYNCED_AT_WRITTEN_ON_EVERY_SYNC — `markSynced` is called for every row
 *     for which `getOrder` returned a typed answer. (task.0328 CP3)
 *   - ACCOUNT_UNAVAILABLE_IS_ONE_LINE — an account whose executor cannot be built
 *     (`not_authorized` / `no_connection`, e.g. no trading wallet) is skipped for
 *     the rest of the tick and logged once as
 *     `poly.mirror.reconcile.account_unavailable` with a row count, not once per
 *     row. Rows are still rotated (FAIR_RECOVERY) and reservations stay retained.
 *   - SYNC_HEALTH_IS_PUBLIC — `reconcilerLastTickAt` is stamped each tick and
 *     surfaced by the `/api/v1/poly/internal/sync-health` endpoint. (task.0328 CP4)
 * Side-effects: starts a `setInterval`, emits logs + metrics.
 * Links: work/items/task.0323 §2, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md
 *
 * @scaffolding
 * Deleted-in-phase: 4 (replaced by Temporal-hosted WS ingester workflow; see
 *   task.0322).
 *
 * @internal
 */

// TODO(task.0329): redemption-sync will add `getOperatorPositions` back.
import type {
	GetOrderResult,
	LoggerPort,
	MetricsPort,
	OrderReceipt,
	OrderStatus,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";

import {
	canResolveUnknownPendingZero,
	extractVenueFillRole,
	finalCancellationObservation,
	isFillAccountingPendingError,
	isPendingResting,
	type LedgerRow,
	type LedgerStatus,
	ledgerCountedIntentUsdc,
	ledgerExecutedUsdc,
	mergeVenueFillRole,
	type OrderLedger,
	parseFillAccountingPending,
	preparePendingOrderReceipt,
	recoverPendingOrderAccounting,
	tradeHistoryZeroObservation,
} from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

// ─────────────────────────────────────────────────────────────────────────────
// Metric names
// ─────────────────────────────────────────────────────────────────────────────

export const ORDER_RECONCILER_METRICS = {
	/** One per tick (regardless of how many rows were processed). */
	ticksTotal: "poly_mirror_reconcile_ticks_total",
	/** One per ledger row whose status was actually changed. */
	updatesTotal: "poly_mirror_reconcile_updates_total",
	/** One per `getOrder` / `updateStatus` error; tick continues for other rows. */
	errorsTotal: "poly_mirror_reconcile_errors_total",
	/**
	 * One per row promoted from open/pending → canceled because CLOB returned
	 * not_found beyond the grace window. A spike here signals CLOB changed its
	 * order-retention / pruning behavior. Alert threshold: >5 in 10 min.
	 */
	notFoundUpgradesTotal: "poly_reconciler_not_found_upgrades_total",
	/** One per unplaced row (never got an order id) promoted to canceled. */
	unplacedUpgradesTotal: "poly_reconciler_unplaced_upgrades_total",
} as const;

const RECONCILE_POLL_MS = 60_000;
/**
 * bug.5135 — at most this many not_found resolutions (trade-history read or
 * paper resolution) per tick. Only rows on a closed market consume it.
 */
export const MAX_NOT_FOUND_RESOLUTIONS_PER_TICK = 20;
/**
 * bug.5135 — at most this many distinct market-state reads per tick for
 * not_found rows. Cached per condition, so rows on a market already read this
 * tick (open or closed) cost nothing; an open-market backlog clears in one tick.
 */
export const MAX_NOT_FOUND_MARKET_READS_PER_TICK = 100;
/** Trades are read from before the ledger row's insert, to absorb clock skew. */
const TRADE_READ_SLACK_SEC = 300;
/** Attribution on the releasing write; the night read sums released USD by it. */
export const NOT_FOUND_CLOSED_MARKET_REASON = "not_found_closed_market";
/** Attribution when a live canceled row resolves via settled `maker_cancel_ack`. */
export const NOT_FOUND_CANCEL_ACK_SETTLED_REASON =
	"not_found_cancel_ack_settled";
/** Wait before reading CLOB trade history after an affirmative cancel ack (matches maker-stop-recovery). */
const MAKER_CANCEL_ACK_SETTLE_MS = 30_000;

function hasSettledMakerCancelAck(
	row: LedgerRow,
	orderId: string,
	nowMs: number,
): boolean {
	if (row.status !== "canceled") return false;
	const rawAck = row.attributes?.maker_cancel_ack;
	const ack =
		rawAck && typeof rawAck === "object"
			? (rawAck as Record<string, unknown>)
			: null;
	if (
		ack?.source !== "venue_cancel_ack" ||
		ack.billing_account_id !== row.billing_account_id ||
		ack.mode !== row.mode ||
		ack.order_id !== orderId ||
		typeof ack.observed_at !== "string"
	) {
		return false;
	}
	const ackMs = Date.parse(ack.observed_at);
	const marker = parseFillAccountingPending(
		row.attributes?.fill_accounting_pending,
	);
	const ackStartedAtMs =
		typeof ack.observation_started_at_ms === "number"
			? ack.observation_started_at_ms
			: marker?.restingObservedAtMs
				? Number.NaN
				: ackMs;
	if (
		!Number.isFinite(ackStartedAtMs) ||
		ackStartedAtMs <= 0 ||
		ackStartedAtMs > ackMs ||
		(marker &&
			(isPendingResting(marker) ||
				ackStartedAtMs <= (marker.restingObservedAtMs ?? 0)))
	)
		return false;
	if (!Number.isFinite(ackMs) || nowMs - ackMs < MAKER_CANCEL_ACK_SETTLE_MS) {
		return false;
	}
	if (
		!marker &&
		(!(row.updated_at instanceof Date) ||
			!Number.isFinite(row.updated_at.getTime()) ||
			nowMs - row.updated_at.getTime() < MAKER_CANCEL_ACK_SETTLE_MS)
	) {
		return false;
	}
	return true;
}
const POLYMARKET_MARKET_PREFIX = "prediction-market:polymarket:";
const DEFAULT_OLDER_THAN_MS = 30_000;
const DEFAULT_LIMIT = 200;

// ─────────────────────────────────────────────────────────────────────────────
// Public interface
// ─────────────────────────────────────────────────────────────────────────────

export interface OrderReconcilerDeps {
	ledger: OrderLedger;
	/**
	 * Per-tenant `getOrder`. Each ledger row is attributed to a
	 * `billing_account_id`, and each tenant has its own CLOB API creds derived
	 * from their Privy signer — so the reconciler must dispatch through the
	 * per-tenant `PolyTradeExecutor`. The container wires this by calling
	 * `polyTradeExecutorFactory.getPolyTradeExecutorFor(billing_account_id)`
	 * and delegating to `executor.getOrder(order_id)`.
	 *
	 * GETORDER_NEVER_NULL invariant (task.0328 CP1): returns a discriminated
	 * `GetOrderResult` — null is never returned.
	 */
	getOrderForTenant: (
		billing_account_id: string,
		order_id: string,
		mode: "live" | "paper",
	) => Promise<GetOrderResult>;
	/**
	 * bug.5135 — the CLOB's market state for a condition: `true` when the market
	 * is closed or no longer accepts orders, `false` when it still trades,
	 * `null` when unreadable. Absent → not_found rows are never resolved.
	 */
	readMarketClosed?: (conditionId: string) => Promise<boolean | null>;
	/**
	 * bug.5135 — exhaustive authenticated CLOB trade-history read for one live
	 * order, attributed by exact order id (`getOrderFillsFromTrades`). Throws
	 * when the read is incomplete. Absent → not_found rows are never resolved.
	 */
	getOrderTradesForTenant?: (
		billing_account_id: string,
		order_id: string,
		query: OrderTradeFillsQuery,
	) => Promise<OrderTradeFills>;
	logger: LoggerPort;
	metrics: MetricsPort;
	/**
	 * Retained configuration compatibility. Age is never nonexecution proof.
	 */
	notFoundGraceMs: number;
	/** Wake an account-local strategy actor after a durable ledger transition. */
	onOrderChanged?: (
		row: LedgerRow,
		change: { status: LedgerStatus; reason?: string },
	) => void;
	/**
	 * Injected clock — returns the current wall time. Defaults to `() => new Date()`
	 * at production call sites. Injected in tests for deterministic age calculations.
	 * Mirrors the `clock` dep pattern in `mirror-coordinator.ts`.
	 */
	clock?: () => Date;
}

/** Stops the reconciler. Returned so the container can call on SIGTERM. */
export type ReconcilerStopFn = () => void;

/**
 * Handle returned by `startOrderReconciler`.
 * `stop` clears the interval; `getLastTickAt` returns the wall time of the last
 * successful tick (after `markSynced` completed), or null before the first tick.
 *
 * SYNC_HEALTH_IS_PUBLIC invariant (task.0328 CP4).
 */
export interface OrderReconcilerHandle {
	stop: ReconcilerStopFn;
	getLastTickAt: () => Date | null;
}

/**
 * Account-level executor-unavailable signal: `buildExecutor` throws
 * `PolyTradeExecutorError("not_authorized", …, "no_connection")` when the account
 * has no trading wallet (or the venue port is not configured). Duck-typed so the
 * job does not import the executor module. Returns the safe reason label.
 */
function accountUnavailableReason(err: unknown): string | undefined {
	if (!err || typeof err !== "object") return undefined;
	const e = err as { code?: unknown; reason?: unknown };
	if (e.code !== "not_authorized" || e.reason !== "no_connection")
		return undefined;
	return "no_connection";
}

/** Executor sub-code (e.g. `no_connection`, `trading_not_ready`) as a safe label. */
function executorReason(err: unknown): string | undefined {
	if (!err || typeof err !== "object") return undefined;
	const reason = (err as { reason?: unknown }).reason;
	return typeof reason === "string" && reason.length > 0
		? reason.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 80)
		: undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Receipt status → LedgerStatus map (mirrors order-ledger.ts `mapReceiptStatus`)
// ─────────────────────────────────────────────────────────────────────────────

function mapReceiptStatus(s: OrderStatus): LedgerStatus {
	switch (s) {
		case "filled":
			return "filled";
		case "partial":
			return "partial";
		case "canceled":
			return "canceled";
		case "open":
			return "open";
		default:
			// Unknown future statuses surface as `open` until CLOB extends the set.
			return "open";
	}
}

/** Exact condition id of a row's market, from its attributes; null when unknown. */
function rowConditionId(row: LedgerRow): string | null {
	const direct = row.attributes?.condition_id;
	if (typeof direct === "string" && /^0x[0-9a-fA-F]{64}$/.test(direct))
		return direct;
	const market = row.attributes?.market_id;
	if (
		typeof market === "string" &&
		market.startsWith(POLYMARKET_MARKET_PREFIX)
	) {
		const id = market.slice(POLYMARKET_MARKET_PREFIX.length);
		if (/^0x[0-9a-fA-F]{64}$/.test(id)) return id;
	}
	return null;
}

/** Paper getOrder returns direct sidecar receipts without a source marker. */
function receiptFillSource(row: LedgerRow, receipt: OrderReceipt) {
	if (receipt.attributes?.realizedFillSource === "clob_associated_trades")
		return "clob_associated_trades" as const;
	if (
		row.mode === "paper" &&
		(receipt.attributes?.realizedFillSource === undefined ||
			receipt.attributes?.realizedFillSource === "paper_order_receipt")
	)
		return "paper_order_receipt" as const;
	return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure tick — exported for unit tests; job shim wraps it in setInterval.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run one reconcile pass. Exported for direct unit-test consumption; the
 * `startOrderReconciler` shim simply calls this inside a `setInterval`.
 *
 * @public
 */
export async function runReconcileOnce(
	deps: OrderReconcilerDeps,
): Promise<void> {
	const log = deps.logger.child({ component: "order-reconciler" });
	const clock = deps.clock ?? (() => new Date());

	const rows: LedgerRow[] = await deps.ledger.listOpenOrPending({
		olderThanMs: DEFAULT_OLDER_THAN_MS,
		limit: DEFAULT_LIMIT,
	});

	// Collect ids for which getOrder returned a typed answer (found OR not_found).
	// Rows where getOrder threw (network error) are excluded — their staleness
	// grows until we can verify. Bulk-stamped via markSynced after the loop.
	// SYNCED_AT_WRITTEN_ON_EVERY_SYNC invariant (task.0328 CP3).
	const syncedIds: string[] = [];

	const attemptedIds: string[] = [];
	// Rotate budget-denied rows ahead of served rows on the next ledger scan.
	const deferred = new Set<string>();
	let unresolvedIdentityCount = 0;
	// Accounts whose executor could not be built this tick (no trading wallet).
	// Keyed by account+mode; one warn per entry after the loop, rows skipped.
	const unavailableAccounts = new Map<
		string,
		{ billing_account_id: string; mode: string; reason: string; rows: number }
	>();
	// bug.5135 — per-tick caches and budget for not_found resolution.
	const marketClosedByCondition = new Map<string, Promise<boolean | null>>();
	let notFoundBudget = MAX_NOT_FOUND_RESOLUTIONS_PER_TICK;
	let marketReadBudget = MAX_NOT_FOUND_MARKET_READS_PER_TICK;
	// A matched trade proves execution, not that the remainder cannot fill.
	async function notFoundFinality(
		conditionId: string,
		settledCancelAck: boolean,
	): Promise<
		| "settled"
		| "closed"
		| "unsupported"
		| "market_budget_exhausted"
		| "market_unreadable"
		| "market_open"
	> {
		if (settledCancelAck) return "settled";
		if (!deps.readMarketClosed) return "unsupported";
		let closedRead = marketClosedByCondition.get(conditionId);
		if (!closedRead) {
			if (marketReadBudget <= 0) return "market_budget_exhausted";
			marketReadBudget--;
			closedRead = deps.readMarketClosed(conditionId).catch(() => null);
			marketClosedByCondition.set(conditionId, closedRead);
		}
		const closed = await closedRead;
		if (closed === null) return "market_unreadable";
		if (!closed) return "market_open";
		return "closed";
	}
	const recoverPendingAccounting = (
		row: LedgerRow,
		orderReadStartedAtMs: number,
		error?: unknown,
		notFoundFinal = false,
	) =>
		recoverPendingOrderAccounting(row, error, {
			notFoundFinal,
			ledger: deps.ledger,
			clock,
			orderReadStartedAtMs,
			conditionId: rowConditionId(row),
			tradeReadSlackSec: TRADE_READ_SLACK_SEC,
			claimTradeRead: () => {
				if (notFoundBudget <= 0) {
					deferred.add(row.client_order_id);
					return false;
				}
				notFoundBudget--;
				return true;
			},
			...(deps.getOrderTradesForTenant
				? { readTrades: deps.getOrderTradesForTenant }
				: {}),
			...(deps.onOrderChanged ? { onOrderChanged: deps.onOrderChanged } : {}),
			report: (fields, message) =>
				log.info(
					{ event: EVENT_NAMES.POLY_RECONCILER_STATUS_UPDATED, ...fields },
					message,
				),
		});

	/**
	 * poly-order-lifecycle rule 3: resolve a not_found order only on a market
	 * that can no longer match it (or on a live canceled row carrying a settled
	 * `maker_cancel_ack`), from an exhaustive authenticated trade-history read
	 * by exact order id. Never throws; any unknown keeps the reservation.
	 */
	async function resolveNotFound(
		row: LedgerRow,
		orderId: string,
	): Promise<
		| "released"
		| "filled"
		| "unsupported"
		| "condition_unknown"
		| "budget_exhausted"
		| "market_budget_exhausted"
		| "market_unreadable"
		| "market_open"
		| "trades_unreadable"
		| "paper_fill_unknown"
		| "write_failed"
	> {
		const paper = row.mode === "paper";
		const nowMs = clock().getTime();
		const settledCancelAck =
			!paper && hasSettledMakerCancelAck(row, orderId, nowMs);
		if (
			(row.mode !== "live" && !paper) ||
			(!settledCancelAck && !deps.readMarketClosed) ||
			(!paper && !deps.getOrderTradesForTenant)
		)
			return "unsupported";
		const conditionId = rowConditionId(row);
		if (!conditionId) return "condition_unknown";
		const finality = await notFoundFinality(conditionId, settledCancelAck);
		if (finality !== "closed" && finality !== "settled") return finality;
		// Only a trade-history / paper resolution spends the resolution budget.
		if (notFoundBudget <= 0) {
			deferred.add(row.client_order_id);
			return "budget_exhausted";
		}
		notFoundBudget--;
		if (paper) return resolvePaperNotFound(row, orderId, conditionId);
		const createdAtMs = row.created_at.getTime();
		let fills: OrderTradeFills;
		try {
			// biome-ignore lint/style/noNonNullAssertion: checked above for live rows
			fills = await deps.getOrderTradesForTenant!(
				row.billing_account_id,
				orderId,
				{
					// Whole market, never one token: attribution is by order id only.
					market: conditionId,
					...(Number.isFinite(createdAtMs)
						? {
								afterSec: Math.floor(createdAtMs / 1000) - TRADE_READ_SLACK_SEC,
							}
						: {}),
				},
			);
			if (fills.orderId !== orderId)
				throw new Error("order_trades_identity_mismatch");
		} catch {
			return "trades_unreadable";
		}
		const pendingRaw = row.attributes?.fill_accounting_pending;
		const pending = parseFillAccountingPending(pendingRaw);
		if (
			pendingRaw != null &&
			(!pending || !canResolveUnknownPendingZero(row, pending))
		)
			return "trades_unreadable";
		if (pending && fills.filledShares > 0) {
			await recoverPendingOrderAccounting(row, undefined, {
				ledger: deps.ledger,
				clock,
				orderReadStartedAtMs: nowMs,
				conditionId,
				tradeReadSlackSec: TRADE_READ_SLACK_SEC,
				claimTradeRead: () => true,
				readTrades: async () => fills,
				report: (fields, message) =>
					log.info(
						{ event: EVENT_NAMES.POLY_RECONCILER_STATUS_UPDATED, ...fields },
						message,
					),
			});
			return "trades_unreadable";
		}
		if (
			pending &&
			(fills.filledShares !== 0 ||
				fills.filledUsdc !== 0 ||
				fills.fillPrice !== null ||
				fills.tradeIds.length !== 0)
		)
			return "trades_unreadable";
		if (pending && isPendingResting(pending)) return "trades_unreadable";
		const reservedBefore = ledgerCountedIntentUsdc(row);
		const observedAt = new Date(nowMs).toISOString();
		const resolutionReason = settledCancelAck
			? NOT_FOUND_CANCEL_ACK_SETTLED_REASON
			: NOT_FOUND_CLOSED_MARKET_REASON;
		const filled = fills.filledShares > 0;
		try {
			if (filled) {
				await deps.ledger.updateStatus({
					client_order_id: row.client_order_id,
					order_id: orderId,
					status: "filled",
					filled_size_usdc: fills.filledUsdc,
					...(fills.fillPrice !== null ? { fill_price: fills.fillPrice } : {}),
					total_shares: fills.filledShares,
					realized_fill_source: "clob_associated_trades",
					...(fills.executionRole
						? { venue_fill_role: fills.executionRole }
						: {}),
					reason: resolutionReason,
				});
			} else {
				await deps.ledger.updateStatus({
					client_order_id: row.client_order_id,
					order_id: orderId,
					status: "canceled",
					filled_size_usdc: 0,
					...(pending
						? {
								total_shares: 0,
								fill_accounting_resolution: {
									matchedShares: 0,
									complete: true as const,
									expectedPending: pending,
								},
							}
						: {}),
					reason: resolutionReason,
					final_order_observation: tradeHistoryZeroObservation(
						orderId,
						observedAt,
					),
				});
			}
		} catch (err: unknown) {
			const { err_class, err_code } = safeErrorDimensions(err);
			deps.metrics.incr(ORDER_RECONCILER_METRICS.errorsTotal, {});
			log.error(
				{
					event: EVENT_NAMES.POLY_MIRROR_RECONCILE_TICK_ERROR,
					errorCode: "not_found_resolution_write_failed",
					client_order_id: row.client_order_id,
					order_id: orderId,
					billing_account_id: row.billing_account_id,
					err_class,
					err_code,
				},
				"reconciler: not_found resolution write failed; reservation retained",
			);
			return "write_failed";
		}
		const status: LedgerStatus = filled ? "filled" : "canceled";
		const released = Number.isFinite(reservedBefore)
			? Number(
					Math.max(0, reservedBefore - (filled ? fills.filledUsdc : 0)).toFixed(
						6,
					),
				)
			: null;
		try {
			deps.onOrderChanged?.(row, { status, reason: resolutionReason });
		} catch {
			// The write is durable; a wake failure cannot undo it.
		}
		deps.metrics.incr(ORDER_RECONCILER_METRICS.notFoundUpgradesTotal, {
			to: status,
		});
		log.info(
			{
				event: EVENT_NAMES.POLY_RECONCILER_NOT_FOUND_RESOLVED,
				client_order_id: row.client_order_id,
				order_id: orderId,
				billing_account_id: row.billing_account_id,
				condition_id: conditionId,
				mode: "live",
				from: row.status,
				to: status,
				reason: resolutionReason,
				evidence: filled ? "clob_associated_trades" : "clob_order_trades_zero",
				trades_n: fills.tradeIds.length,
				filled_shares: fills.filledShares,
				filled_usdc: fills.filledUsdc,
				released_usdc: released,
			},
			filled
				? "reconciler: not_found order filled per CLOB trade history"
				: settledCancelAck
					? "reconciler: not_found order released: cancel_ack settled, zero CLOB trades"
					: "reconciler: not_found order released: closed market, zero CLOB trades",
		);
		return filled ? "filled" : "released";
	}

	/**
	 * Paper rows have no CLOB trade history: the paper sidecar is their venue.
	 * Its order read (getOrder) answering not_found means the sidecar that held
	 * the order is gone (per-boot order ids); nothing beyond the fill already
	 * saved from its receipts can execute. Final evidence `paper_order_receipt`
	 * at the saved cumulative cost; an incoherent saved fill keeps the row.
	 */
	async function resolvePaperNotFound(
		row: LedgerRow,
		orderId: string,
		conditionId: string,
	): Promise<"released" | "paper_fill_unknown" | "write_failed"> {
		const rawCost = row.attributes?.filled_size_usdc;
		const cost =
			rawCost === undefined || rawCost === null ? 0 : Number(rawCost);
		const shares = row.executed_shares ?? 0;
		if (
			!Number.isFinite(cost) ||
			cost < 0 ||
			!Number.isFinite(shares) ||
			shares < 0 ||
			cost > 0 !== shares > 0
		)
			return "paper_fill_unknown";
		const pendingRaw = row.attributes?.fill_accounting_pending;
		const pending = parseFillAccountingPending(pendingRaw);
		if (
			pendingRaw != null &&
			(!pending ||
				!canResolveUnknownPendingZero(row, pending) ||
				isPendingResting(pending) ||
				cost !== 0 ||
				shares !== 0)
		)
			return "paper_fill_unknown";
		const reservedBefore = ledgerCountedIntentUsdc(row);
		try {
			await deps.ledger.updateStatus({
				client_order_id: row.client_order_id,
				order_id: orderId,
				status: "canceled",
				filled_size_usdc: cost,
				...(pending
					? {
							total_shares: 0,
							fill_accounting_resolution: {
								matchedShares: 0,
								complete: true as const,
								expectedPending: pending,
							},
						}
					: {}),
				...(cost > 0
					? {
							total_shares: shares,
							fill_price: cost / shares,
							realized_fill_source: "paper_order_receipt" as const,
						}
					: {}),
				reason: NOT_FOUND_CLOSED_MARKET_REASON,
				final_order_observation: {
					source: "venue_get_order",
					order_id: orderId,
					status: "canceled",
					filled_size_usdc: cost,
					observed_at: clock().toISOString(),
					fill_evidence: "paper_order_receipt",
				},
			});
		} catch (err: unknown) {
			const { err_class, err_code } = safeErrorDimensions(err);
			deps.metrics.incr(ORDER_RECONCILER_METRICS.errorsTotal, {});
			log.error(
				{
					event: EVENT_NAMES.POLY_MIRROR_RECONCILE_TICK_ERROR,
					errorCode: "not_found_resolution_write_failed",
					client_order_id: row.client_order_id,
					order_id: orderId,
					billing_account_id: row.billing_account_id,
					err_class,
					err_code,
				},
				"reconciler: not_found resolution write failed; reservation retained",
			);
			return "write_failed";
		}
		try {
			deps.onOrderChanged?.(row, {
				status: "canceled",
				reason: NOT_FOUND_CLOSED_MARKET_REASON,
			});
		} catch {
			// The write is durable; a wake failure cannot undo it.
		}
		deps.metrics.incr(ORDER_RECONCILER_METRICS.notFoundUpgradesTotal, {
			to: "canceled",
		});
		log.info(
			{
				event: EVENT_NAMES.POLY_RECONCILER_NOT_FOUND_RESOLVED,
				client_order_id: row.client_order_id,
				order_id: orderId,
				billing_account_id: row.billing_account_id,
				condition_id: conditionId,
				mode: "paper",
				from: row.status,
				to: "canceled",
				reason: NOT_FOUND_CLOSED_MARKET_REASON,
				evidence: "paper_order_receipt",
				trades_n: 0,
				filled_shares: shares,
				filled_usdc: cost,
				released_usdc: Number.isFinite(reservedBefore)
					? Number(Math.max(0, reservedBefore - cost).toFixed(6))
					: null,
			},
			"reconciler: paper not_found order released at its saved paper fill",
		);
		return "released";
	}

	try {
		for (const row of rows) {
			attemptedIds.push(row.client_order_id);
			// No exact venue identity exists. Retain the reservation, never guess
			// identity from target fills or infer nonacceptance from elapsed time.
			if (!row.order_id) {
				unresolvedIdentityCount++;
				continue;
			}
			const unavailableKey = `${row.billing_account_id}:${row.mode}`;
			const unavailable = unavailableAccounts.get(unavailableKey);
			if (unavailable) {
				// Executor already proven unconstructable for this account this tick.
				unavailable.rows++;
				continue;
			}
			// Diagnostic only: the injected read combines executor construction and wire IO.
			let reconcileStage:
				| "executor_order_read"
				| "validate_order_response"
				| "validate_cumulative_cost"
				| "prepare_status_update"
				| "persist_status"
				| "notify_order_changed"
				| "record_update_metric"
				| "log_status_updated" = "executor_order_read";
			let orderReadStartedAtMs = 0;
			try {
				orderReadStartedAtMs = clock().getTime();
				const result = await deps.getOrderForTenant(
					row.billing_account_id,
					row.order_id,
					row.mode,
				);
				reconcileStage = "validate_order_response";
				if (
					!result ||
					typeof result !== "object" ||
					(!("found" in result) && result.status !== "not_found")
				) {
					throw new Error("invalid_order_read_response");
				}
				if (!("found" in result)) {
					syncedIds.push(row.client_order_id);
					if (row.attributes?.fill_accounting_pending != null) {
						const marker = parseFillAccountingPending(
							row.attributes.fill_accounting_pending,
						);
						if (marker && canResolveUnknownPendingZero(row, marker))
							await resolveNotFound(row, row.order_id);
						else {
							const conditionId = rowConditionId(row);
							const finality =
								conditionId &&
								marker &&
								!isPendingResting(marker) &&
								!marker.quantityConflict
									? await notFoundFinality(
											conditionId,
											hasSettledMakerCancelAck(
												row,
												row.order_id,
												clock().getTime(),
											),
										)
									: null;
							await recoverPendingAccounting(
								row,
								orderReadStartedAtMs,
								undefined,
								finality === "closed" || finality === "settled",
							);
						}
						continue;
					}
					const resolution = await resolveNotFound(row, row.order_id);
					if (resolution !== "released" && resolution !== "filled")
						log.info(
							{
								event: EVENT_NAMES.POLY_RECONCILER_NOT_FOUND,
								client_order_id: row.client_order_id,
								order_id: row.order_id,
								billing_account_id: row.billing_account_id,
								errorCode: "order_absence_unresolved",
								resolution,
							},
							"reconciler: order not found; reservation retained",
						);
					continue;
				}
				const receipt = result.found;
				if (!receipt || receipt.order_id !== row.order_id)
					throw new Error("order_identity_mismatch");
				syncedIds.push(row.client_order_id);
				const pending = await preparePendingOrderReceipt({
					row,
					receipt,
					ledger: deps.ledger,
					clock,
					orderReadStartedAtMs,
					conditionId: rowConditionId(row),
				});
				if (
					pending &&
					pending.matchedShares === null &&
					receipt.status === "canceled" &&
					receipt.filled_size_usdc === 0
				) {
					const zeroRow = {
						...row,
						status: "canceled" as const,
						attributes: { ...row.attributes, fill_accounting_pending: pending },
					};
					if (row.mode === "live") await resolveNotFound(zeroRow, row.order_id);
					else {
						const proof = finalCancellationObservation(
							row,
							receipt,
							clock().toISOString(),
						);
						if (proof)
							await deps.ledger.updateStatus({
								client_order_id: row.client_order_id,
								order_id: row.order_id,
								status: "canceled",
								filled_size_usdc: 0,
								total_shares: 0,
								final_order_observation: proof,
								fill_accounting_resolution: {
									matchedShares: 0,
									complete: true,
									expectedPending: pending,
								},
							});
					}
					continue;
				}
				// A smaller cumulative verified cost contradicts the accepted trade set,
				// even when the next receipt reports more shares. Keep it in recovery.
				reconcileStage = "validate_cumulative_cost";
				const priorCost = Number(row.attributes?.filled_size_usdc);
				if (
					(row.attributes?.realized_fill_source === "clob_associated_trades" ||
						row.attributes?.realized_fill_source === "paper_order_receipt" ||
						(row.mode === "paper" &&
							row.attributes?.realized_fill_source === undefined &&
							typeof row.attributes?.submitted_at === "string" &&
							row.attributes.submitted_at.trim() !== "")) &&
					Number.isFinite(priorCost) &&
					priorCost > 0 &&
					typeof receipt.filled_size_usdc === "number" &&
					Number.isFinite(receipt.filled_size_usdc) &&
					receipt.filled_size_usdc < priorCost
				) {
					throw new Error("verified_cumulative_cost_regression");
				}
				reconcileStage = "prepare_status_update";
				const restingPending = pending !== null && isPendingResting(pending);
				const newStatus = restingPending
					? pending.matchedShares !== null
						? "partial"
						: "open"
					: mapReceiptStatus(receipt.status);
				const finalObservation = restingPending
					? undefined
					: finalCancellationObservation(
							row,
							receipt,
							new Date(orderReadStartedAtMs).toISOString(),
						);
				if (newStatus === "canceled" && !finalObservation)
					throw new Error("final_accounting_unconfirmed");
				if (newStatus === "filled") {
					const execution = finalCancellationObservation(
						row,
						{ ...receipt, status: "canceled" },
						new Date(orderReadStartedAtMs).toISOString(),
					);
					if (!execution || execution.filled_size_usdc <= 0)
						throw new Error("final_accounting_unconfirmed");
				}
				const filledChanged =
					receipt.filled_size_usdc !== undefined &&
					receipt.filled_size_usdc !== ledgerExecutedUsdc(row);
				const realizedFillSource = receiptFillSource(row, receipt);
				const sourceChanged =
					realizedFillSource !== undefined &&
					row.attributes?.realized_fill_source !== realizedFillSource;
				const venueFillRole =
					realizedFillSource === "clob_associated_trades"
						? extractVenueFillRole(receipt.attributes)
						: undefined;
				const currentVenueRole = extractVenueFillRole(row.attributes);
				const mergedVenueRole =
					venueFillRole !== undefined
						? mergeVenueFillRole(
								currentVenueRole,
								row.attributes?.fee_provenance_source,
								venueFillRole,
							)
						: undefined;
				const venueRoleChanged =
					row.mode === "live" &&
					mergedVenueRole !== undefined &&
					(row.attributes?.fee_provenance_source !== "clob_associated_trades" ||
						mergedVenueRole !== currentVenueRole);
				if (
					newStatus === row.status &&
					!filledChanged &&
					!sourceChanged &&
					!venueRoleChanged &&
					!finalObservation &&
					!pending
				)
					continue;
				reconcileStage = "persist_status";
				await deps.ledger.updateStatus({
					client_order_id: row.client_order_id,
					order_id: row.order_id,
					status: newStatus,
					...(pending &&
					!restingPending &&
					receipt.total_shares !== undefined &&
					realizedFillSource === "clob_associated_trades" &&
					(newStatus === "filled" || newStatus === "canceled")
						? {
								fill_accounting_resolution: {
									matchedShares: receipt.total_shares,
									complete: true as const,
									expectedPending: pending,
								},
							}
						: {}),
					...(receipt.filled_size_usdc !== undefined
						? { filled_size_usdc: receipt.filled_size_usdc }
						: {}),
					...(receipt.fill_price !== undefined
						? { fill_price: receipt.fill_price }
						: {}),
					...(receipt.total_shares !== undefined
						? { total_shares: receipt.total_shares }
						: {}),
					...(receipt.fees_usdc !== undefined
						? { fees_usdc: receipt.fees_usdc }
						: {}),
					...(realizedFillSource
						? { realized_fill_source: realizedFillSource }
						: {}),
					...(venueFillRole ? { venue_fill_role: venueFillRole } : {}),
					...(finalObservation
						? { final_order_observation: finalObservation }
						: {}),
				});
				reconcileStage = "notify_order_changed";
				deps.onOrderChanged?.(row, { status: newStatus });
				reconcileStage = "record_update_metric";
				deps.metrics.incr(ORDER_RECONCILER_METRICS.updatesTotal, {
					from: row.status,
					to: newStatus,
				});
				reconcileStage = "log_status_updated";
				log.info(
					{
						event: EVENT_NAMES.POLY_RECONCILER_STATUS_UPDATED,
						client_order_id: row.client_order_id,
						order_id: row.order_id,
						from: row.status,
						to: newStatus,
						final_execution_proven: finalObservation !== undefined,
						realized_fill_fields_observed:
							typeof receipt.fill_price === "number" &&
							typeof receipt.total_shares === "number",
					},
					"reconciler: authenticated order observation persisted",
				);
			} catch (err: unknown) {
				if (
					reconcileStage === "executor_order_read" &&
					isFillAccountingPendingError(err)
				) {
					try {
						await recoverPendingAccounting(row, orderReadStartedAtMs, err);
					} catch (recoveryError) {
						log.error(
							{
								event: EVENT_NAMES.POLY_MIRROR_RECONCILE_TICK_ERROR,
								errorCode: "fill_accounting_recovery_unavailable",
								client_order_id: row.client_order_id,
								order_id: row.order_id,
								...safeErrorDimensions(recoveryError),
							},
							"reconciler: matched accounting retained for recovery",
						);
					}
					continue;
				}
				const unavailableReason =
					reconcileStage === "executor_order_read"
						? accountUnavailableReason(err)
						: undefined;
				if (unavailableReason) {
					unavailableAccounts.set(`${row.billing_account_id}:${row.mode}`, {
						billing_account_id: row.billing_account_id,
						mode:
							row.mode === "live" || row.mode === "paper"
								? row.mode
								: "unknown",
						reason: unavailableReason,
						rows: 1,
					});
					continue;
				}
				const { err_class, err_code, cause_class, cause_code } =
					safeErrorDimensions(err);
				deps.metrics.incr(ORDER_RECONCILER_METRICS.errorsTotal, {});
				log.error(
					{
						event: EVENT_NAMES.POLY_MIRROR_RECONCILE_TICK_ERROR,
						errorCode:
							err instanceof Error &&
							err.message === "verified_cumulative_cost_regression"
								? "verified_cumulative_cost_regression"
								: "reconcile_row_error",
						client_order_id: row.client_order_id,
						order_id: row.order_id,
						billing_account_id: row.billing_account_id,
						mode:
							row.mode === "live" || row.mode === "paper"
								? row.mode
								: "unknown",
						reconcile_stage: reconcileStage,
						err_class,
						err_code,
						...(executorReason(err) ? { err_reason: executorReason(err) } : {}),
						cause_class,
						cause_code,
					},
					"reconciler: row processing failed",
				);
			}
		}
	} finally {
		// Fair scheduling is independent of execution state and venue freshness.
		await deps.ledger.markReconcileAttempted(
			attemptedIds.filter((id) => !deferred.has(id)),
		);
	}

	for (const acct of unavailableAccounts.values()) {
		log.warn(
			{
				event: EVENT_NAMES.POLY_MIRROR_RECONCILE_ACCOUNT_UNAVAILABLE,
				billing_account_id: acct.billing_account_id,
				mode: acct.mode,
				reason: acct.reason,
				row_count: acct.rows,
			},
			"reconciler: account executor unavailable; rows skipped, reservations retained",
		);
	}

	if (unresolvedIdentityCount > 0) {
		log.warn(
			{
				event: EVENT_NAMES.POLY_MIRROR_RECONCILE_TICK_ERROR,
				errorCode: "unidentified_execution_reservations",
				unresolved_count: unresolvedIdentityCount,
			},
			"reconciler: exact order identity unavailable; reservations retained",
		);
	}

	// Bulk-stamp synced_at for all rows that got a typed CLOB response this tick.
	// One UPDATE vs N — correct and efficient.
	await deps.ledger.markSynced(syncedIds);

	deps.metrics.incr(ORDER_RECONCILER_METRICS.ticksTotal, {});
}

// ─────────────────────────────────────────────────────────────────────────────
// Job shim — singleton claim + setInterval wrapper
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Start the 60s reconciler poll. Emits
 * `poly.mirror.reconcile.singleton_claim` at boot. Returns an
 * `OrderReconcilerHandle` with `stop` + `getLastTickAt`.
 *
 * @public
 */
export function startOrderReconciler(
	deps: OrderReconcilerDeps,
): OrderReconcilerHandle {
	const log = deps.logger.child({
		component: "order-reconciler-job",
	});

	log.info(
		{
			event: EVENT_NAMES.POLY_MIRROR_RECONCILE_SINGLETON_CLAIM,
			poll_ms: RECONCILE_POLL_MS,
		},
		"order reconciler starting (SINGLE_WRITER — alert on duplicate pods running this; dispatches getOrder per tenant via billing_account_id)",
	);

	// In-memory last-tick timestamp. Updated at the END of each successful tick
	// (after markSynced completes). Null before first tick completes.
	// SYNC_HEALTH_IS_PUBLIC invariant (task.0328 CP4).
	let lastTickAt: Date | null = null;

	async function tick(): Promise<void> {
		try {
			await runReconcileOnce(deps);
			// Stamp AFTER the full tick (including markSynced) succeeds.
			lastTickAt = new Date();
		} catch (err: unknown) {
			// Belt-and-suspenders: `runReconcileOnce` already catches per-row errors.
			// Anything escaping here is a structural bug (e.g. ledger query threw).
			deps.metrics.incr(ORDER_RECONCILER_METRICS.errorsTotal, {});
			log.error(
				{
					event: EVENT_NAMES.POLY_MIRROR_RECONCILE_TICK_ERROR,
					errorCode: "tick_escaped_handler",
					err: err instanceof Error ? err.message : String(err),
				},
				"order reconciler: tick threw (continuing)",
			);
		}
	}

	// First tick fires immediately.
	void tick();

	const intervalHandle = setInterval(() => {
		void tick();
	}, RECONCILE_POLL_MS);

	return {
		stop() {
			clearInterval(intervalHandle);
			log.info(
				{ event: EVENT_NAMES.POLY_MIRROR_RECONCILE_STOPPED },
				"order reconciler stopped",
			);
		},
		getLastTickAt() {
			return lastTickAt;
		},
	};
}
