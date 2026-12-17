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
 *   - READS_OFF_THE_DRAIN (task.1791071087, maker-ledger-lane decision 1) — the
 *     account read (`refreshAccount`) and the open-row resync run on the
 *     session's `resyncMs` timer, never inside an evaluation; no evaluation
 *     awaits a database read. The timer wakes one evaluation after its reads.
 *     A resync another path asks for (slot occupied, failed evaluation,
 *     unrecorded receipt) runs off the drain too.
 *   - FIRST_READ_ADMITS — with `refreshAccount` injected, nothing is decided
 *     or placed until its first read lands; wakes wait and admission
 *     re-stamps them. The restart orphan sync runs before admission.
 *   - RESYNC_DROP_RULE — a resync read drops an owned order the ledger no
 *     longer shows open only if the venue acknowledged it before the read
 *     started (`placedAtMs` < read start); an order acknowledged during the
 *     read stays owned and the next read checks it.
 *   - LEDGER_TIMING (decision 0) — every ledger operation logs one
 *     `poly.quote_session.ledger_timing` line: `op`, `outcome`, `ledger_ms` and
 *     per pool `<pool>_db_{wall,wait,exec}_ms` (`./ledger-timing.ts`).
 *   - CANCEL_BEFORE_DECISION_WRITE (story.5036) — an owned-order cancel may
 *     run before its decision row; the row must still land in the same
 *     evaluation or the session fails safe (cancel-all + blocked). An
 *     evaluation dispatches its venue cancels first and writes its changed
 *     decision row alongside them; a `replace` cancel's `cancel_timing` line
 *     carries the decision's `correlation_id`.
 *   - DECISION_BEFORE_PLACE — a changed decision row lands before any
 *     placement of that evaluation; an unchanged plan writes no row. Rows and
 *     the evaluation's input snapshot go through the process's batched
 *     decision writer (task.1791071088, maker-ledger-lane decision 3; it
 *     replaces DECISION_IN_FIRST_INSERT): a placement awaits the flush that
 *     holds its evaluation's row or snapshot before its pending insert, so
 *     both commit before the venue call. A failed flush fails this session
 *     safe only if it held one of this session's rows.
 *   - QUOTE_PENDING_ON_THE_TRADING_POOL (decision 2) — the pending row is one
 *     INSERT through `ledger.insertQuotePending` with this session's own
 *     tenant and fixed mode; never another tenant's billing id.
 *   - FRAME_CANCELS (task.1791071082) — on every feed frame (book, metadata or
 *     game state) the injected pure planner runs synchronously on the latest
 *     facts, and every cancel it yields leaves at once, never behind the queued
 *     evaluation: `blocked` (a block or refusal withdraws every owned order),
 *     `eager` (a rule-6 stale bid, `staleOwnedBids`), `replace` (any other
 *     changed price or size), `refresh` (past the refresh age). The frame's
 *     decision row (joined by `correlation_id`) lands in the next decision
 *     flush; if that flush fails, the session fails safe (cancel-all + blocked). Placements stay
 *     queued, wait for every in-flight cancel, and re-plan when a frame cancel
 *     landed after their decide (CANCEL_EPOCH); one order is never cancelled
 *     twice. A frame cancel that fails or is refused is not retried by the
 *     frame path for `cancelRetryMs` (CANCEL_RETRY_COOLDOWN), and a frame whose
 *     plan equals the last frame row's writes no new row
 *     (ONE_ROW_PER_FRAME_PLAN), so a venue outage cannot flood the venue or
 *     the app connection.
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
 *   - Pending authenticated fill hints trigger one immediate, bounded trade-history
 *     read beside the drain; timer retries share the same single flight.
 *   - CANCEL_IS_VENUE_TRUTH — a cancel the venue did not confirm (refused,
 *     e.g. matched, or not found) reads the order before any terminal ledger
 *     write; a filled order is written filled with its fill, never canceled.
 *   - CANCEL_TIMING — every venue cancel logs one `poly.quote_session.cancel_timing`
 *     line (task.1791071079): book frame to cancel ack (`frame_to_ack_ms`), with
 *     the queue, decision, venue, order-read and ledger split (decision write
 *     0: it no longer precedes a cancel), and `still_owned`
 *     when the quote may still rest. Timing only; it changes no cancel and no
 *     ledger write.
 *   - OWN_FILLS_IMMEDIATE — a fill the session sees itself (cancel read,
 *     place ack) reaches the next decision as `ownFills` at once; a fill
 *     discovered by this evaluation's cancels or an eager cancel re-plans
 *     before any placement.
 * Side-effects: ledger reads and writes, venue calls, logs, one resync timer.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf,
 *   https://poly.cognidao.org/knowledge/poly-order-lifecycle
 * @public
 */

import {
	type CancelOrderOutcome,
	clientOrderIdFor,
	type GetOrderResult,
	type LoggerPort,
	type OrderIntent,
	type OrderReceipt,
	type OrderTradeFills,
	type OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";

import { EVENT_NAMES } from "@/shared/observability/events";

import type { DecisionRowWriter } from "./decision-batch-writer";
import {
	advanceFillAccountingPending,
	isPendingResting,
	mergeFillAccountingPending,
	sameFillAccountingPending,
} from "./fill-accounting-pending";
import {
	finalCancellationObservation,
	receiptFillSource,
} from "./ledger-lifecycle";
import { timedLedgerOp } from "./ledger-timing";
import { extractVenueFillRole } from "./order-ledger";
import {
	AlreadyRestingError,
	type DecisionBatchRow,
	type FillAccountingPending,
	type LedgerCancelReason,
	type LedgerMode,
	type LedgerStatus,
	type MakerExposureSnapshot,
	type MarketExposureOrderContribution,
	type MarketExposureRow,
	type OpenOrderRow,
	type OrderLedger,
	type OrderLedgerAlgorithmInputSnapshot,
	type OrderLedgerAlgorithmLineage,
	PendingCancelLivenessConflictError,
	type TenantContext,
} from "./order-ledger.types";

function formatCancelTimingOutcome(outcome: CancelOrderOutcome | null): string {
	if (!outcome) return "error";
	return outcome.status === "not_canceled"
		? `not_canceled:${outcome.reason}`
		: outcome.status;
}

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

/**
 * A fill the session saw itself, from a cancel's order read or a place ack.
 * The ledger's exposure read lags fills by seconds; this is current.
 */
export interface QuoteSessionFill {
	readonly clientOrderId: string;
	readonly tokenId: string;
	/** Cumulative filled shares of this order. */
	readonly shares: number;
	/** Cumulative filled cost of this order, USDC. */
	readonly costUsdc: number;
	readonly observedAtMs: number;
	/** When the session's own ledger write of this fill committed; null until it does. */
	readonly recordedAtMs: number | null;
	/** Warm recovery's already-accounted quantity, before this session saw a fill. */
	readonly priorShares?: number;
	/** Confirmed totals bracketing the cached and in-flight account snapshots. */
	readonly ledgerCheckpoints?: readonly {
		readonly shares: number;
		readonly costUsdc: number;
		readonly recordedAtMs: number;
	}[];
	readonly provisional?: boolean;
	readonly verifiedShares?: number;
	readonly verifiedCostUsdc?: number;
	/** Contradictory verified accounting remains unavailable until an accepted write. */
	readonly accountingConflict?: boolean;
	readonly recovery?: FillAccountingPending;
	readonly orderId?: string;
}

export interface QuoteDecisionInput {
	readonly nowMs: number;
	readonly correlationId: string;
	readonly trigger: QuoteTrigger;
	readonly ownOrders: readonly QuoteSessionOrder[];
	/** Fills the session saw itself in the last few minutes (OWN_FILLS_IMMEDIATE). */
	readonly ownFills?: readonly QuoteSessionFill[];
}

/** What the per-frame cancel check reads (FRAME_CANCELS): a decision input. */
export type QuoteFrameInput = QuoteDecisionInput;

export type QuoteSessionStopMode = "cancel_orders" | "handover";

export interface QuoteOrderIntent {
	readonly tokenId: string;
	readonly level: number;
	readonly outcome: string;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
	readonly placementMeta?: Record<string, unknown>;
}

export interface QuoteCancelDirective {
	readonly orderId: string;
	readonly tokenId: string;
	readonly reason: string;
	/** Rule 6 named it: fair moved within the bid's offset or through it (`eager`). */
	readonly stale?: boolean;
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
	/**
	 * Which input or guard decided, e.g. the stale fact and its age. Logged on
	 * the quote/refusal line and the reason summary, cut to 160 characters.
	 */
	readonly detail?: string | null;
}

export interface QuoteVenuePort {
	placeOrder(
		intent: OrderIntent,
		dispatchFence?: () => boolean,
	): Promise<OrderReceipt>;
	/** Cancel and report the venue's answer; a returned call is not a cancel. */
	cancelOrder(orderId: string): Promise<CancelOrderOutcome>;
	/** Authenticated order read, used when a cancel was not confirmed. */
	getOrder(orderId: string): Promise<GetOrderResult>;
	/** Optional authenticated trade-history fill lookup (`bug.5135`). */
	getOrderFillsFromTrades?(
		orderId: string,
		query: OrderTradeFillsQuery,
	): Promise<OrderTradeFills>;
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
		| "forTenant"
		| "findOpenForMakerMarket"
		| "insertQuotePending"
		| "markOrderId"
		| "markError"
		| "markCanceled"
		| "updateStatus"
		| "recordMakerCancelAck"
	>;
	/**
	 * The process's batched decision-row writer (DECISION_BEFORE_PLACE): every
	 * decision row and input snapshot of this session goes through it.
	 */
	readonly decisionWriter: DecisionRowWriter;
	readonly venue: QuoteVenuePort;
	/** One immutable authorization shared by all legs of the first batch. */
	readonly initialBatch?: { allowsDispatch(): boolean };
	/**
	 * MODE_FIXED_PER_SESSION (task.1791071082) — the venue `venue` dispatches
	 * to, resolved once when the lane started and stamped on every ledger and
	 * decision row of this session without a per-write venue read. The lane
	 * builds its executor for this venue and never re-resolves it, so the stamp
	 * is where the order went. A paper/live switch is a lane change (code,
	 * ASSIGNMENT_IN_CODE), so it arrives with a new process and new sessions;
	 * nothing invalidates it mid-session.
	 */
	readonly executionMode: LedgerMode;
	/** Plans on facts already in memory; must not await a database read (READS_OFF_THE_DRAIN). */
	decide(input: QuoteDecisionInput): Promise<QuoteDecision>;
	/**
	 * The decision's account read (the ledger's market exposure), run on the
	 * resync timer off the drain; rejects when the read fails. With it, the
	 * session is admitted only after its first read lands (FIRST_READ_ADMITS).
	 * Absent = admitted at start.
	 */
	refreshAccount?(): Promise<void>;
	/** Reuse the selected maker reader; tenant SQL is only a fallback. */
	readRecoverySnapshot?(
		refresh?: boolean,
	): Promise<MakerExposureSnapshot | null>;
	/** Accounting changes invalidate queued plans without moving fill time. */
	accountingRevision?(): number;
	/** Retain every acknowledged identity until exact terminal accounting is consumed. */
	onOrderAcknowledged?(clientOrderId: string): void;
	/**
	 * FRAME_CANCELS — synchronous, no I/O: the pure planner on the latest facts.
	 * Returns a decision when it would cancel an owned order (cancellations,
	 * `stale` on rule-6 bids, or `blocked`), else null. Runs on every feed
	 * frame. Absent = cancels wait for the queued evaluation, as before.
	 */
	frameCancels?(input: QuoteFrameInput): QuoteDecision | null;
	readonly now: () => number;
	readonly logger: LoggerPort;
	/** Re-place an owned order older than this. Default 5 min (sweep skips < 10). */
	readonly orderRefreshMs?: number;
	/** Run the account read and re-read owned open rows this often. Default 15 s. */
	readonly resyncMs?: number;
	/** After a failed placement, leave that side unquoted this long. Default 5 s. */
	readonly placeRetryMs?: number;
	/**
	 * After a failed or refused frame cancel, the frame path leaves that order
	 * alone this long (CANCEL_RETRY_COOLDOWN). Default 5 s.
	 */
	readonly cancelRetryMs?: number;
	/** Keep an own fill in decision inputs this long. Default 2 min. */
	readonly fillMemoryMs?: number;
	/** Adopt live venue orders on initial synchronize() instead of cancelling all. */
	readonly adoptRestingOrders?: boolean;
	readonly requireAcceptedEntry?: boolean;
	/** Generic callback fired when initial synchronize() adopts resting orders. */
	readonly onOrdersAdopted?: (rows: readonly OpenOrderRow[]) => void;
	readonly setInterval?: typeof globalThis.setInterval;
	readonly clearInterval?: typeof globalThis.clearInterval;
}

export interface QuoteSessionHandle {
	wake(trigger: QuoteTrigger): void;
	state(): QuoteSessionState;
	ownOrders(): readonly QuoteSessionOrder[];
	/** Resolves once the drain is idle; for tests and orderly shutdown. */
	idle(): Promise<void>;
	stop(mode?: QuoteSessionStopMode): Promise<void>;
}

export const QUOTE_SESSION_DEFAULTS = Object.freeze({
	orderRefreshMs: 5 * 60_000,
	resyncMs: 15_000,
	placeRetryMs: 5_000,
	cancelRetryMs: 5_000,
	/** Longer than the 15 s exposure refresh and the reconciler's 60 s tick. */
	fillMemoryMs: 2 * 60_000,
});

/** Bound on a decision detail in logs. */
const DETAIL_MAX_CHARS = 160;

/** Venue order states that still rest on the book. */
const RESTING_STATUSES = new Set(["open", "pending", "partial"]);
function isRestingStatus(
	value: unknown,
): value is "open" | "pending" | "partial" {
	return typeof value === "string" && RESTING_STATUSES.has(value);
}

function boundedDetail(detail: string | null | undefined): string | null {
	if (detail === null || detail === undefined || detail.length === 0) {
		return null;
	}
	return detail.slice(0, DETAIL_MAX_CHARS);
}

/**
 * Overlay the session's own fills on a market-exposure read (OWN_FILLS_IMMEDIATE).
 * A fill whose ledger write had not committed when the read started is not in
 * the read, so its shares and cost are added to the own (target, token) row.
 * A fill recorded before the read started is already counted. When the
 * reconciler wrote a fill before the session saw it, it counts twice until the
 * next read (at most 15 s); that errs toward the inventory cap. Pure.
 */
export function withSessionFills(
	rows: readonly MarketExposureRow[],
	fills: readonly QuoteSessionFill[],
	targetId: string,
	readStartedAtMs: number,
): MarketExposureRow[] {
	const out = rows.map((row) => ({ ...row }));
	for (const fill of fills) {
		if (fill.recordedAtMs !== null && fill.recordedAtMs <= readStartedAtMs) {
			continue;
		}
		if (!(fill.shares > 0)) continue;
		const included = fill.ledgerCheckpoints?.findLast(
			(checkpoint) => checkpoint.recordedAtMs <= readStartedAtMs,
		);
		const shares = fill.shares - (included?.shares ?? 0);
		const costUsdc = fill.costUsdc - (included?.costUsdc ?? 0);
		const row = out.find(
			(candidate) =>
				candidate.target_id === targetId && candidate.token_id === fill.tokenId,
		);
		if (row) {
			row.executed_shares += shares;
			row.executed_usdc += costUsdc;
		} else {
			out.push({
				target_id: targetId,
				algorithm_id: null,
				token_id: fill.tokenId,
				executed_shares: shares,
				executed_usdc: costUsdc,
				open_orders: 0,
			});
		}
	}
	return out;
}

/** Match the venue adapter's tolerance against the authoritative matched quantity. */
function quantityTolerance(matchedShares: number): number {
	return Math.max(1e-6, matchedShares * 1e-9);
}

/** Only covered unknown observations may adopt an authenticated zero completion. */
function coveredUnknownAccounting(
	resolved: FillAccountingPending,
	local: FillAccountingPending,
): boolean {
	return (
		resolved.matchedShares === null &&
		local.matchedShares === null &&
		resolved.firstPositiveAtMs === null &&
		local.firstPositiveAtMs === null &&
		resolved.latestMatchedIncreaseAtMs === null &&
		local.latestMatchedIncreaseAtMs === null &&
		!isPendingResting(resolved) &&
		(!local.quantityConflict || resolved.quantityConflict === true) &&
		(
			[
				"billingAccountId",
				"mode",
				"conditionId",
				"tokenId",
				"orderId",
				"clientOrderId",
			] as const
		).every((field) => resolved[field] === local[field]) &&
		(["restingObservedAtMs", "nonRestingObservedAtMs"] as const).every(
			(field) => (resolved[field] ?? 0) >= (local[field] ?? 0),
		)
	);
}

/** Positive exact-order completion can retire covered local uncertainty, never merely absence. */
function completedRecoveryFill(
	snapshot: MakerExposureSnapshot,
	included: MarketExposureOrderContribution,
	fill: QuoteSessionFill,
): QuoteSessionFill | null {
	if (
		snapshot.status !== "available" ||
		included.unresolved ||
		(included.status !== "filled" && included.status !== "canceled") ||
		!included.resolvedPending ||
		!included.recordedFillSource ||
		included.recordedShares === null ||
		included.recordedCostUsdc === null ||
		included.clientOrderId !== fill.clientOrderId ||
		included.tokenId !== fill.tokenId ||
		(fill.orderId !== undefined && included.orderId !== fill.orderId) ||
		snapshot.pending.some(
			(marker) => marker.clientOrderId === fill.clientOrderId,
		)
	)
		return null;
	const resolved = included.resolvedPending;
	const local = fill.recovery;
	if (
		resolved.billingAccountId !== snapshot.billingAccountId ||
		resolved.mode !== snapshot.mode ||
		resolved.conditionId !== snapshot.conditionId ||
		resolved.clientOrderId !== fill.clientOrderId ||
		resolved.orderId !== included.orderId ||
		resolved.tokenId !== fill.tokenId ||
		resolved.matchedShares === null
	)
		return null;
	const floor = Math.max(fill.shares, local?.matchedShares ?? 0);
	const verifiedCost =
		fill.verifiedCostUsdc ?? (fill.provisional ? 0 : fill.costUsdc);
	if (
		included.recordedShares < floor - quantityTolerance(floor) ||
		included.recordedCostUsdc < verifiedCost - 1e-6 ||
		resolved.matchedShares < floor - quantityTolerance(floor) ||
		Math.abs(included.recordedShares - resolved.matchedShares) >
			quantityTolerance(resolved.matchedShares)
	)
		return null;
	if (local) {
		if (local.quantityConflict && !resolved.quantityConflict) return null;
		for (const field of [
			"latestMatchedIncreaseAtMs",
			"restingObservedAtMs",
			"nonRestingObservedAtMs",
		] as const)
			if ((resolved[field] ?? 0) < (local[field] ?? 0)) return null;
	}
	return {
		clientOrderId: fill.clientOrderId,
		tokenId: fill.tokenId,
		orderId: resolved.orderId,
		shares: included.recordedShares,
		costUsdc: included.recordedCostUsdc,
		verifiedShares: included.recordedShares,
		verifiedCostUsdc: included.recordedCostUsdc,
		provisional: false,
		accountingConflict: false,
		observedAtMs: Math.max(
			fill.observedAtMs,
			resolved.latestMatchedIncreaseAtMs ?? fill.observedAtMs,
		),
		recordedAtMs: 0,
	};
}

/** Replace exact included contributions, including incrementally indexed fills. */
export function withSessionFillSnapshot(
	snapshot: MakerExposureSnapshot,
	fills: readonly QuoteSessionFill[],
	targetId: string,
): MarketExposureRow[] | null {
	if (snapshot.status !== "available" || !snapshot.complete) return null;
	const byId = new Map(fills.map((fill) => [fill.clientOrderId, fill]));
	for (const marker of snapshot.pending) {
		const included = snapshot.orderContributions.find(
			(row) => row.clientOrderId === marker.clientOrderId,
		);
		if (!included || included.targetId !== targetId) continue;
		if (!pendingAccountingFill(marker)) return null;
		const local = byId.get(marker.clientOrderId);
		if (!local || (marker.matchedShares ?? 0) > local.shares) {
			const fill = pendingAccountingFill(marker);
			if (!fill) return null;
			byId.set(marker.clientOrderId, fill);
		}
	}
	const rows = snapshot.rows.map((row) => ({ ...row }));
	for (const remembered of byId.values()) {
		const completedContribution = snapshot.orderContributions.find(
			(row) =>
				row.clientOrderId === remembered.clientOrderId &&
				row.targetId === targetId,
		);
		const fill = completedContribution
			? (completedRecoveryFill(snapshot, completedContribution, remembered) ??
				remembered)
			: remembered;
		if (
			fill.accountingConflict ||
			!(fill.shares > 0) ||
			!Number.isFinite(fill.costUsdc)
		)
			return null;
		const included = snapshot.orderContributions.find(
			(row) => row.clientOrderId === fill.clientOrderId,
		);
		if (
			!included ||
			included.targetId !== targetId ||
			included.tokenId !== fill.tokenId ||
			(fill.orderId !== undefined && included.orderId !== fill.orderId)
		)
			return null;
		const durablePending = snapshot.pending.find(
			(marker) => marker.clientOrderId === fill.clientOrderId,
		);
		if (included.positionIncluded === false) {
			const verifiedShares =
				fill.verifiedShares ?? (fill.provisional ? 0 : fill.shares);
			const verifiedCost =
				fill.verifiedCostUsdc ?? (fill.provisional ? 0 : fill.costUsdc);
			const fullyRecorded =
				included.recordedFillSource !== null &&
				included.recordedShares !== null &&
				included.recordedCostUsdc !== null &&
				included.recordedShares >=
					fill.shares - quantityTolerance(fill.shares) &&
				included.recordedShares >=
					verifiedShares - quantityTolerance(verifiedShares) &&
				included.recordedCostUsdc >= verifiedCost - 1e-6;
			if (!durablePending && fullyRecorded) continue;
			// Closed holdings cannot establish that an outstanding execution remainder is absent.
			if (
				!durablePending ||
				included.recordedFillSource === null ||
				included.recordedShares === null ||
				included.recordedCostUsdc === null
			)
				return null;
		}
		const evidenceShares =
			included.positionIncluded === false
				? (included.recordedShares ?? 0)
				: included.shares;
		const evidenceCost =
			included.positionIncluded === false
				? (included.recordedCostUsdc ?? 0)
				: included.costUsdc;
		let row = rows.find(
			(row) => row.target_id === targetId && row.token_id === fill.tokenId,
		);
		if (!row) {
			row = {
				target_id: targetId,
				algorithm_id: included.algorithmId,
				token_id: fill.tokenId,
				executed_shares: 0,
				executed_usdc: 0,
				open_orders: 0,
			};
			rows.push(row);
		}
		// No observation version orders equal-quantity costs. Keep the higher verified
		// cost, then add only the still-unindexed remainder at the validated limit.
		const shares = Math.max(fill.shares, evidenceShares);
		const localVerifiedShares =
			fill.verifiedShares ?? (fill.provisional ? 0 : fill.shares);
		const localVerifiedCost =
			fill.verifiedCostUsdc ?? (fill.provisional ? 0 : fill.costUsdc);
		if (
			localVerifiedShares > shares + quantityTolerance(shares) ||
			(evidenceShares >
				localVerifiedShares + quantityTolerance(localVerifiedShares) &&
				evidenceCost < localVerifiedCost - 1e-6) ||
			(evidenceShares <
				localVerifiedShares - quantityTolerance(localVerifiedShares) &&
				evidenceCost > localVerifiedCost + 1e-6)
		)
			return null;
		const verifiedShares = Math.max(localVerifiedShares, evidenceShares);
		const verifiedCost =
			evidenceShares >
			localVerifiedShares + quantityTolerance(localVerifiedShares)
				? evidenceCost
				: evidenceShares >=
						localVerifiedShares - quantityTolerance(localVerifiedShares)
					? Math.max(evidenceCost, localVerifiedCost)
					: localVerifiedCost;
		const remainder = shares - verifiedShares;
		const limit = fill.recovery?.limitPrice;
		if (
			remainder > quantityTolerance(shares) &&
			!(limit != null && limit > 0 && limit <= 1)
		)
			return null;
		const cost = verifiedCost + Math.max(0, remainder) * (limit ?? 0);
		row.executed_shares += shares - evidenceShares;
		row.executed_usdc += cost - evidenceCost;
		if (row.executed_shares < -1e-6 || row.executed_usdc < -1e-6) return null;
	}
	return rows;
}

export function pendingAccountingFill(
	marker: FillAccountingPending,
): QuoteSessionFill | null {
	if (marker.quantityConflict) return null;
	if (
		!(marker.matchedShares !== null && marker.matchedShares > 0) ||
		!(
			marker.limitPrice !== null &&
			marker.limitPrice > 0 &&
			marker.limitPrice <= 1
		) ||
		marker.latestMatchedIncreaseAtMs === null
	)
		return null;
	return {
		clientOrderId: marker.clientOrderId,
		orderId: marker.orderId,
		tokenId: marker.tokenId,
		shares: marker.matchedShares,
		costUsdc: marker.matchedShares * marker.limitPrice,
		observedAtMs: marker.latestMatchedIncreaseAtMs,
		recordedAtMs: null,
		provisional: true,
		recovery: marker,
	};
}

/**
 * Where a venue cancel came from (task.1791071079). `eager`, `replace` and
 * `blocked` cancel a quote the latest frame made stale, changed or unsafe;
 * `refresh` re-places an aged quote. With FRAME_CANCELS all four leave on the
 * frame itself.
 */
export type QuoteCancelPath =
	| "eager"
	| "replace"
	| "blocked"
	| "refresh"
	| "failure"
	| "stop"
	| "sync"
	| "withdraw";

/** What the `cancel_timing` line knows about the cancel's cause. */
interface CancelContext {
	readonly path: QuoteCancelPath;
	/** The wake whose evaluation issued the cancel; null outside one. */
	readonly trigger: QuoteTrigger | null;
	/** Evaluation stages spent before the cancel; null when they did not run. */
	readonly queueMs: number | null;
	readonly decideMs: number | null;
	readonly decisionWriteMs: number | null;
	/**
	 * The deciding evaluation's correlation id, joining the line to its
	 * decision row; null when no decision issued the cancel.
	 */
	readonly correlationId: string | null;
}

/** Time a cancel spent after the venue ack (ms); null when the call did not run. */
interface CancelSpan {
	readMs: number | null;
	ledgerMs: number | null;
}

function outsideEvaluation(path: QuoteCancelPath): CancelContext {
	return {
		path,
		trigger: null,
		queueMs: null,
		decideMs: null,
		decisionWriteMs: null,
		correlationId: null,
	};
}

class CancelFailedError extends Error {
	constructor(readonly orderId: string) {
		super("quote cancel failed");
		this.name = "CancelFailedError";
	}
}

/** Resolve to null on success or to the rejection, so siblings can finish first. */
async function settledError(
	work: Promise<unknown>,
): Promise<{ readonly error: unknown } | null> {
	try {
		await work;
		return null;
	} catch (error) {
		return { error };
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

export function isFillAccountingPendingError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const record = error as { name?: unknown; code?: unknown };
	return (
		record.name === "FillAccountingPendingError" ||
		record.code === "fill_accounting_pending"
	);
}

type CancelReadFailureAction =
	| "confirmed_not_resting_pending_fill"
	| "retry_owned";

const TERMINAL_CANCEL_REFUSAL_PATTERN =
	/\b(?:matched|already canceled|already cancelled|can't be found|not found|done|filled)\b/i;

function classifyCancelReadFailure(
	outcome: CancelOrderOutcome,
	error: unknown,
): CancelReadFailureAction {
	if (!isFillAccountingPendingError(error)) return "retry_owned";
	if (
		error instanceof Error &&
		error.message.includes("getOrder identity mismatch")
	) {
		return "retry_owned";
	}
	const venueStatus = (error as { venueStatus?: unknown }).venueStatus;
	if (venueStatus === "canceled" || venueStatus === "filled")
		return "confirmed_not_resting_pending_fill";
	if (outcome.status === "not_found") {
		return "confirmed_not_resting_pending_fill";
	}
	if (
		outcome.status === "not_canceled" &&
		TERMINAL_CANCEL_REFUSAL_PATTERN.test(outcome.reason)
	) {
		return "confirmed_not_resting_pending_fill";
	}
	return "retry_owned";
}

export function startQuoteSession(deps: QuoteSessionDeps): QuoteSessionHandle {
	const log = deps.logger.child({
		component: "quote-session",
		session_id: deps.sessionId,
		billing_account_id: deps.tenant.billing_account_id,
		target_id: deps.targetId,
		condition_id: deps.conditionId,
	});
	/** LEDGER_TIMING: one `ledger_timing` line per ledger operation. */
	function ledgerOp<T>(op: string, fn: () => Promise<T>): Promise<T> {
		return timedLedgerOp(op, fn, (fields) =>
			log.info(
				{ event: EVENT_NAMES.POLY_QUOTE_SESSION_LEDGER_TIMING, ...fields },
				"quote ledger op timing",
			),
		);
	}
	const findOpenForMakerMarket = deps.ledger.findOpenForMakerMarket;
	let fallbackTenantLedger: ReturnType<typeof deps.ledger.forTenant> | null =
		null;
	const tenantLedger: {
		findOpenForMarket: (args: {
			target_id: string;
			market_id: string;
			token_id: string;
		}) => ReturnType<
			ReturnType<typeof deps.ledger.forTenant>["findOpenForMarket"]
		>;
	} = {
		findOpenForMarket: (args) =>
			ledgerOp("find_open_rows", () => {
				if (findOpenForMakerMarket) {
					return findOpenForMakerMarket({
						billing_account_id: deps.tenant.billing_account_id,
						created_by_user_id: deps.tenant.created_by_user_id,
						...args,
					});
				}
				fallbackTenantLedger ??= deps.ledger.forTenant(deps.tenant);
				return fallbackTenantLedger.findOpenForMarket(args);
			}),
	};
	const ledger: Pick<
		QuoteSessionDeps["ledger"],
		| "insertQuotePending"
		| "markOrderId"
		| "markError"
		| "markCanceled"
		| "updateStatus"
		| "recordMakerCancelAck"
	> = {
		insertQuotePending: (input) =>
			ledgerOp("insert_pending", () => deps.ledger.insertQuotePending(input)),
		markOrderId: (params) =>
			ledgerOp("mark_order_id", () => deps.ledger.markOrderId(params)),
		markError: (params) =>
			ledgerOp("mark_error", () => deps.ledger.markError(params)),
		markCanceled: async (params) => {
			try {
				await ledgerOp("mark_canceled", () =>
					deps.ledger.markCanceled({
						...(params.fill_accounting_pending
							? retainedCancellationAcknowledgment(params.client_order_id)
							: {}),
						...params,
					}),
				);
			} catch (error) {
				if (error instanceof PendingCancelLivenessConflictError) {
					retainLostCancellation(error.marker, params.reason);
					throw new CancelFailedError(error.marker.orderId);
				}
				throw error;
			}
		},
		updateStatus: async (params) => {
			try {
				await ledgerOp("update_status", () => deps.ledger.updateStatus(params));
			} catch (error) {
				if (error instanceof PendingCancelLivenessConflictError) {
					retainLostCancellation(error.marker, "quote_replaced");
					throw new CancelFailedError(error.marker.orderId);
				}
				throw error;
			}
		},
		...(deps.ledger.recordMakerCancelAck
			? {
					recordMakerCancelAck: (opts) => {
						const write = deps.ledger.recordMakerCancelAck;
						if (!write) return Promise.resolve();
						return ledgerOp("record_maker_cancel_ack", () => write(opts));
					},
				}
			: {}),
	};
	/**
	 * DECISION_BEFORE_PLACE: queue one decision row and/or snapshot of this
	 * session's tenant and fixed mode; resolves when its flush committed.
	 */
	function writeDecisionRow(
		row: Pick<DecisionBatchRow, "decision" | "input_snapshot">,
	): Promise<void> {
		return ledgerOp(
			row.decision === null ? "write_snapshot" : "record_decision",
			() =>
				deps.decisionWriter.write({
					tenant: deps.tenant,
					mode: deps.executionMode,
					...row,
				}),
		);
	}
	const refreshMs =
		deps.orderRefreshMs ?? QUOTE_SESSION_DEFAULTS.orderRefreshMs;
	const resyncMs = deps.resyncMs ?? QUOTE_SESSION_DEFAULTS.resyncMs;
	const placeRetryMs = deps.placeRetryMs ?? QUOTE_SESSION_DEFAULTS.placeRetryMs;
	const cancelRetryMs =
		deps.cancelRetryMs ?? QUOTE_SESSION_DEFAULTS.cancelRetryMs;
	const fillMemoryMs = deps.fillMemoryMs ?? QUOTE_SESSION_DEFAULTS.fillMemoryMs;
	/** Own fills by client order id (OWN_FILLS_IMMEDIATE). */
	const fills = new Map<string, QuoteSessionFill>();
	// Warm recovery retains only the latest committed total and the totals in
	// the cached/in-flight account snapshots: at most three checkpoints/order.
	const recoveredFills = new Map<
		string,
		{
			priorShares: number;
			checkpoints: NonNullable<QuoteSessionFill["ledgerCheckpoints"]>;
		}
	>();
	let accountSnapshotStartedAtMs: number | null = null;
	let accountReadStartedAtMs: number | null = null;
	/** Bumped on every new or grown own fill; a change since decide re-plans. */
	let fillEpoch = 0;
	let recoveryReadFailed = false;
	const knownOrderOrigins = new Map<string, number>();
	function rememberOrderOrigin(clientId: string, at: number): void {
		if (!Number.isFinite(at) || at <= 0) return;
		knownOrderOrigins.set(clientId, at);
		if (knownOrderOrigins.size > 256) {
			const oldest = knownOrderOrigins.keys().next().value;
			if (oldest) knownOrderOrigins.delete(oldest);
		}
	}
	/** EAGER_CANCEL: one cancel per order id at a time, shared by every path. */
	const inflightCancels = new Map<string, Promise<void>>();
	/** EAGER_CANCEL: eager cancel-and-record work still running. */
	const eagerWork = new Set<Promise<void>>();
	/** EAGER_CANCEL: an eager decision row that failed; the drain fails safe. */
	let eagerFailure: { readonly error: unknown } | null = null;
	let frameSeq = 0;
	/** Bumped when the frame path sends cancels; a change since decide re-plans. */
	let cancelEpoch = 0;
	/** Side key -> earliest retry time after a failed placement. */
	const placeCooldown = new Map<string, number>();
	/**
	 * CANCEL_RETRY_COOLDOWN — order id -> earliest frame retry after a cancel
	 * that failed or was refused while the order may still rest. Bounds venue
	 * retries and frame rows during a venue outage or refusal loop.
	 */
	const cancelCooldown = new Map<string, number>();
	/** Pending terminal fill/trade-history reconciliations for matched or `not_found` cancels. */
	const pendingSettlements = new Map<
		string,
		{
			target: CancelTarget;
			reason: LedgerCancelReason;
			kind: "fill_accounting_pending" | "not_found_live";
			knownMatchedPendingFill: boolean;
			enqueuedAtMs: number;
			attempts: number;
			marker?: FillAccountingPending;
			durableMarker?: FillAccountingPending;
			durable?: boolean;
			nextAttemptAtMs?: number;
			authoritativeMatchedShares?: number;
			immediateAttempted?: boolean;
			pendingRead?: boolean;
			confirmedNotResting?: boolean;
			restingStatus?: LedgerStatus;
			cancelAcknowledgment?: { startedAtMs: number; receivedAtMs: number };
		}
	>();
	let settling: Promise<void> | null = null;
	const immediateSettlements = new Set<string>();
	function retainedCancellationAcknowledgment(clientId: string) {
		const entry = pendingSettlements.get(clientId);
		const acknowledgment = entry?.cancelAcknowledgment;
		if (
			!entry?.marker ||
			!acknowledgment ||
			isPendingResting(entry.marker) ||
			acknowledgment.startedAtMs <= (entry.marker.restingObservedAtMs ?? 0)
		)
			return {};
		return {
			confirmed_cancel: {
				order_id: entry.target.orderId,
				observed_at: new Date(acknowledgment.startedAtMs).toISOString(),
			},
			maker_cancel_ack: {
				billingAccountId: deps.tenant.billing_account_id,
				mode: deps.executionMode,
				orderId: entry.target.orderId,
				observedAt: new Date(acknowledgment.receivedAtMs).toISOString(),
			},
		};
	}
	// Retain certified unknown completions against delayed snapshots. At the
	// existing projection bound, leave further uncertainty owned and blocked.
	const completedUnknownAccounting = new Map<string, FillAccountingPending>();
	function skipRetiredUnknownWork(
		key: string,
		entry: NonNullable<ReturnType<typeof pendingSettlements.get>>,
		shares = 0,
		venueStatus?: unknown,
		observedAtMs = deps.now(),
	): boolean {
		const completed = completedUnknownAccounting.get(key);
		if (!completed) return false;
		const newerResting =
			isRestingStatus(venueStatus) &&
			observedAtMs >= (completed.nonRestingObservedAtMs ?? 0);
		if ((Number.isFinite(shares) && shares > 0) || newerResting) {
			completedUnknownAccounting.delete(key);
			const current = pendingSettlements.get(key);
			if (!current) pendingSettlements.set(key, entry);
			else if (current !== entry) {
				current.marker = observePending(
					entry.target,
					{
						orderId: entry.target.orderId,
						matchedShares: shares,
						venueStatus,
					},
					observedAtMs,
				);
				current.durable = false;
				if (isRestingStatus(venueStatus)) current.confirmedNotResting = false;
				return true;
			}
			return false;
		}
		return pendingSettlements.get(key) !== entry;
	}
	/** The last frame decision row (written or in flight): one row per plan. */
	let lastFrameRow: { signature: string; correlationId: string } | null = null;
	const scheduleInterval = deps.setInterval ?? globalThis.setInterval;
	const cancelInterval = deps.clearInterval ?? globalThis.clearInterval;

	let firstBatch: "pending" | "claimed" | "accepted" | "uncertain" = "pending";
	let state: QuoteSessionState = "synchronizing";
	let owned: QuoteSessionOrder[] = [];
	// Cancellation ownership starts at the scoped ledger read. Planner
	// ownership waits for authenticated venue and accounting evidence.
	const recovering = new Map<string, CancelTarget>();
	const adoptedOrderIds = new Map<string, string>();
	let pending: QuoteTrigger | null = null;
	let draining: Promise<void> | null = null;
	let needsSync = true;
	let syncRetryAfterMs = 0;
	/** FIRST_READ_ADMITS: false until the first account read lands. */
	let admitted = deps.refreshAccount === undefined;
	/** The timer's reads in flight; a tick while they run is skipped. */
	let ticking: Promise<void> | null = null;
	/** The resync read in flight, and whether another was asked for meanwhile. */
	let resyncing: Promise<void> | null = null;
	let resyncAgain = false;
	let stopping = false;
	let handingOver = false;
	let orderRevision = 0;
	let evaluationSeq = 0;
	let decisionSeq = 0;
	let lastSignature: string | null = null;
	let stopPromise: Promise<void> | null = null;
	/** Decision reasons since the last summary line (refusals included). */
	let reasonCounts: Record<string, number> = {};
	/** First-outcome spreads seen since the last summary, bucketed in cents. */
	let spreadCounts: Record<string, number> = {};
	/** Latest detail per reason since the last summary (bounded by the reason set). */
	let reasonDetails: Record<string, string> = {};
	/** Wakes merged into the pending trigger since the last evaluation began. */
	let coalescedWakes = 0;
	// Bounded completion-window counts, flushed once per timer interval and at
	// stop. An evaluation with no returned decision has no decide sample. The
	// <=100 ms count proves the threshold, not a numeric percentile. Overlap
	// means a timer/account or open-row read overlapped the evaluation, not that
	// it caused queue time. In-flight reads at stop are reported but not counted
	// as completed later. Existing per-placement latency events remain unchanged.
	const freshTiming = () => ({
		evaluations: 0,
		decide_samples: 0,
		decide_le_100_ms: 0,
		decide_gt_100_ms: 0,
		pre_decision: 0,
		blocked: 0,
		no_action: 0,
		placement_failed: 0,
		completed: 0,
		error: 0,
		overlap: 0,
		queue_le_100_ms: 0,
		queue_le_1000_ms: 0,
		queue_gt_1000_ms: 0,
		queue_max_ms: 0,
		overlap_queue_max_ms: 0,
		resync_completed: 0,
		resync_failed: 0,
		resync_max_ms: 0,
	});
	let evaluationTiming = freshTiming();
	let timingWindowStartMs = deps.now();
	let activeEvaluation: { overlap: boolean } | null = null;

	function flushEvaluationTiming(): void {
		const endMs = deps.now();
		const snapshot = evaluationTiming;
		evaluationTiming = freshTiming();
		const startMs = timingWindowStartMs;
		timingWindowStartMs = endMs;
		if (
			snapshot.evaluations === 0 &&
			snapshot.resync_completed === 0 &&
			snapshot.resync_failed === 0
		)
			return;
		try {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "evaluation_timing_summary",
					window_start_ms: startMs,
					window_end_ms: endMs,
					resync_inflight: resyncing !== null,
					account_tick_inflight: ticking !== null,
					...snapshot,
				},
				"quote session evaluation timing summary",
			);
		} catch {
			// Observability must not affect the trading loop.
		}
	}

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
				...(Object.keys(reasonDetails).length > 0
					? { reason_details: reasonDetails }
					: {}),
				spread_a_cents: spreadCounts,
				evaluations: Object.values(reasonCounts).reduce((a, b) => a + b, 0),
				state,
				owned_orders: owned.length,
			},
			"quote session decision reasons since the last summary",
		);
		reasonCounts = {};
		spreadCounts = {};
		reasonDetails = {};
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

	/** Remember an own fill from a venue receipt; true when it is new or grew. */
	function noteFill(
		target: { clientOrderId: string; tokenId: string; orderId?: string },
		receipt: OrderReceipt,
		source: "cancel_read" | "place_ack" | "sync_read",
	): boolean {
		const shares = receipt.total_shares ?? 0;
		if (!(shares > 0) || target.tokenId.length === 0) return false;
		const known = fills.get(target.clientOrderId);
		const recovered = recoveredFills.get(target.clientOrderId);
		const saved = recovered?.checkpoints.at(-1);
		if (
			!known &&
			saved &&
			shares <= saved.shares + Math.max(1e-6, shares * 1e-9)
		)
			return false;
		if (
			known &&
			!known.accountingConflict &&
			!known.provisional &&
			known.shares === shares &&
			known.costUsdc === receipt.filled_size_usdc
		)
			return false;
		const marker =
			known?.recovery ?? pendingSettlements.get(target.clientOrderId)?.marker;
		const floor = marker?.matchedShares ?? 0;
		const priorShares =
			known?.verifiedShares ?? (known?.provisional ? 0 : (known?.shares ?? 0));
		const priorCost =
			known?.verifiedCostUsdc ??
			(known?.provisional ? 0 : (known?.costUsdc ?? 0));
		if (
			known &&
			(shares < priorShares - quantityTolerance(priorShares) ||
				receipt.filled_size_usdc < priorCost - 1e-6)
		) {
			const protectedShares = Math.max(known.shares, floor, shares);
			fills.set(target.clientOrderId, {
				...known,
				shares: protectedShares,
				costUsdc: Math.max(
					known.costUsdc,
					receipt.filled_size_usdc,
					priorCost +
						Math.max(0, protectedShares - priorShares) *
							(marker?.limitPrice ?? 0),
				),
				accountingConflict: true,
			});
			fillEpoch += 1;
			throw new Error("fill_accounting_conflict");
		}
		const remainder = Math.max(0, floor - shares);
		fillEpoch += 1;
		fills.set(target.clientOrderId, {
			clientOrderId: target.clientOrderId,
			tokenId: target.tokenId,
			shares: Math.max(shares, floor),
			costUsdc:
				receipt.filled_size_usdc + remainder * (marker?.limitPrice ?? 0),
			observedAtMs:
				known && shares <= known.shares ? known.observedAtMs : deps.now(),
			orderId: target.orderId ?? receipt.order_id,
			provisional: remainder > 0,
			verifiedShares: shares,
			verifiedCostUsdc: receipt.filled_size_usdc,
			...(known?.accountingConflict ? { accountingConflict: true } : {}),
			...(marker ? { recovery: marker } : {}),
			recordedAtMs: null,
			...(recovered
				? {
						priorShares: recovered.priorShares,
						ledgerCheckpoints: recovered.checkpoints,
					}
				: {}),
		});
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "own_fill",
				source,
				order_id: receipt.order_id,
				token_id: target.tokenId,
				filled_shares: shares,
				filled_usdc: receipt.filled_size_usdc,
				venue_status: receipt.status,
			},
			"quote session saw its own fill; the next plan counts it",
		);
		return true;
	}

	function compactCheckpoints(
		checkpoints: NonNullable<QuoteSessionFill["ledgerCheckpoints"]>,
	): NonNullable<QuoteSessionFill["ledgerCheckpoints"]> {
		const keep = new Set([checkpoints.at(-1)]);
		for (const cutoff of [accountSnapshotStartedAtMs, accountReadStartedAtMs]) {
			if (cutoff !== null) {
				keep.add(checkpoints.findLast((entry) => entry.recordedAtMs <= cutoff));
			}
		}
		return checkpoints.filter((entry) => keep.has(entry));
	}

	function markFillRecorded(
		clientOrderId: string,
		resolvedAccounting = true,
	): void {
		const known = fills.get(clientOrderId);
		if (!known) return;
		const recordedAtMs = deps.now();
		const recovered = recoveredFills.get(clientOrderId);
		if (recovered && !known.provisional) {
			recovered.checkpoints = compactCheckpoints([
				...recovered.checkpoints,
				{ shares: known.shares, costUsdc: known.costUsdc, recordedAtMs },
			]);
		}
		fills.set(clientOrderId, {
			...known,
			accountingConflict:
				!resolvedAccounting && known.accountingConflict === true,
			...(!known.provisional ? { recordedAtMs } : {}),
			...(recovered ? { ledgerCheckpoints: recovered.checkpoints } : {}),
		});
	}

	interface CancelTarget {
		readonly orderId: string;
		readonly clientOrderId: string;
		readonly tokenId: string;
		/** Quote ladder level when cancelling a live session order. */
		readonly level?: number;
		readonly shares?: number;
		readonly limitPrice?: number;
		/** Venue ack time of an owned quote; absent for ledger-only rows. */
		readonly placedAtMs?: number;
		/** Creation timestamp of an adopted ledger row for trade-history queries. */
		readonly createdAtMs?: number;
	}

	/** The later of the trigger frame and the quote's own ack. */
	function exposureStartMs(
		trigger: QuoteTrigger,
		target: CancelTarget,
	): number {
		return target.placedAtMs === undefined
			? trigger.observedAtMs
			: Math.max(trigger.observedAtMs, target.placedAtMs);
	}

	/**
	 * Cancels issued by this evaluation's decision. They are dispatched before
	 * its decision row is written (CANCEL_BEFORE_DECISION_WRITE), so no decision
	 * write time precedes them: `decision_write_ms` is 0 on these lines.
	 */
	function evaluationContext(
		path: "replace" | "blocked",
		trigger: QuoteTrigger,
		timing: EvaluationTiming,
		correlationId: string,
	): CancelContext {
		return {
			path,
			trigger,
			queueMs: timing.queueMs,
			decideMs: timing.decideMs,
			decisionWriteMs: 0,
			correlationId,
		};
	}

	/** Add the time `fn` takes to one field of the span, even when it throws. */
	async function timed<T>(
		span: CancelSpan,
		key: keyof CancelSpan,
		fn: () => Promise<T>,
	): Promise<T> {
		const startMs = deps.now();
		try {
			return await fn();
		} finally {
			span[key] = (span[key] ?? 0) + Math.max(0, deps.now() - startMs);
		}
	}

	/**
	 * CANCEL_TIMING (task.1791071079) — one line per venue cancel. A stale quote
	 * is exposed until the venue ack, so `frame_to_ack_ms` (book frame to ack)
	 * is the cancel latency; the ledger write after the ack only delays the
	 * replacement. Logging never changes the cancel or its ledger writes.
	 */
	function logCancelTiming(input: {
		readonly target: CancelTarget;
		readonly reason: LedgerCancelReason;
		readonly context: CancelContext;
		readonly startMs: number;
		readonly venueEndMs: number;
		readonly ackMs: number | null;
		readonly endMs: number;
		readonly outcome: CancelOrderOutcome | null;
		readonly span: CancelSpan;
		readonly settled: boolean | null;
		/**
		 * The quote may still rest at the venue (the cancel failed); null when
		 * the caller cannot tell yet.
		 */
		readonly mayRest: boolean | null;
	}): void {
		const { context, outcome, span, ackMs } = input;
		// A log failure must never mask the cancel's own result or error.
		try {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_CANCEL_TIMING,
					path: context.path,
					cancel_reason: input.reason,
					trigger_reason: context.trigger?.reason ?? null,
					// A wake merged into a later evaluation can predate the quote; the
					// exposure starts when the quote rested, never before.
					frame_to_ack_ms:
						ackMs !== null && context.trigger
							? Math.max(
									0,
									ackMs - exposureStartMs(context.trigger, input.target),
								)
							: null,
					frame_clamped:
						context.trigger !== null &&
						input.target.placedAtMs !== undefined &&
						input.target.placedAtMs > context.trigger.observedAtMs,
					queue_ms: context.queueMs,
					decide_ms: context.decideMs,
					decision_write_ms: context.decisionWriteMs,
					venue_ms: Math.max(0, input.venueEndMs - input.startMs),
					order_read_ms: span.readMs,
					ledger_ms: span.ledgerMs,
					total_ms: Math.max(0, input.endMs - input.startMs),
					venue_outcome: formatCancelTimingOutcome(outcome),
					confirmed: outcome?.status === "canceled",
					settled: input.settled,
					/** The quote may still rest: the read counts it as a failed cancel. */
					still_owned: input.mayRest,
					order_id: input.target.orderId,
					token_id: input.target.tokenId,
					correlation_id: context.correlationId,
				},
				"quote cancel timing",
			);
		} catch {
			// Timing is observability only.
		}
	}

	/**
	 * CANCEL_IS_VENUE_TRUTH — cancel one order and write what the venue says
	 * happened. Resolves once the order no longer rests (dropped from `owned`,
	 * ledger written); throws `CancelFailedError` while it may still rest.
	 * Logs one `cancel_timing` line whatever the result.
	 */
	async function cancelAndSettle(
		target: CancelTarget,
		reason: LedgerCancelReason,
		context: CancelContext,
	): Promise<void> {
		// A delayed read may fail after retirement. Fence the effect at dispatch.
		if (handingOver) return;
		const span: CancelSpan = { readMs: null, ledgerMs: null };
		const startMs = deps.now();
		let venueEndMs = startMs;
		let ackMs: number | null = null;
		let outcome: CancelOrderOutcome | null = null;
		let settled = false;
		let mayRest = false;
		try {
			try {
				outcome = await deps.venue.cancelOrder(target.orderId);
				ackMs = deps.now();
				venueEndMs = ackMs;
			} catch (error) {
				venueEndMs = deps.now();
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "cancel_failed",
						order_id: target.orderId,
						token_id: target.tokenId,
						errorCode: errorCode(error),
					},
					"quote cancel failed; order stays owned",
				);
				throw new CancelFailedError(target.orderId);
			}
			await settleCancel(
				target,
				reason,
				outcome,
				span,
				startMs,
				ackMs ?? startMs,
			);
			settled = true;
		} catch (error) {
			// CancelFailedError is thrown exactly when the order may still rest;
			// a ledger error after the venue let go of the order is not that.
			mayRest = error instanceof CancelFailedError;
			throw error;
		} finally {
			logCancelTiming({
				target,
				reason,
				context,
				startMs,
				venueEndMs,
				ackMs,
				endMs: deps.now(),
				outcome,
				span,
				settled,
				mayRest,
			});
		}
	}

	/** Pending recovery retains quantity, consideration and timing already observed locally. */
	function seedPendingFromLocal(
		marker: FillAccountingPending,
	): FillAccountingPending {
		const previous = fills.get(marker.clientOrderId);
		if (!previous) return marker;
		if (
			previous.tokenId !== marker.tokenId ||
			(previous.orderId !== undefined && previous.orderId !== marker.orderId)
		)
			throw new Error("fill_accounting_pending_identity_mismatch");
		const localFloor = Math.max(previous.shares, previous.verifiedShares ?? 0);
		if (!(localFloor > 0)) return marker;
		const floor = Math.max(localFloor, marker.matchedShares ?? 0);
		const localAt = Math.max(
			previous.observedAtMs,
			previous.recovery?.latestMatchedIncreaseAtMs ?? 0,
		);
		const limitPrice = Math.max(
			marker.limitPrice ?? 0,
			previous.costUsdc / localFloor,
			(previous.verifiedCostUsdc ?? 0) / localFloor,
		);
		return {
			...marker,
			matchedShares: floor,
			limitPrice:
				limitPrice > 0 && limitPrice <= 1 ? limitPrice : marker.limitPrice,
			firstPositiveAtMs: Math.min(
				marker.firstPositiveAtMs ?? localAt,
				previous.recovery?.firstPositiveAtMs ?? localAt,
			),
			latestMatchedIncreaseAtMs:
				localFloor >= (marker.matchedShares ?? 0)
					? localAt
					: marker.latestMatchedIncreaseAtMs,
			...(previous.recovery?.quantityConflict || previous.accountingConflict
				? { quantityConflict: true }
				: {}),
		};
	}
	function rememberPendingFill(marker: FillAccountingPending): void {
		const previous = fills.get(marker.clientOrderId);
		const fill = pendingAccountingFill({ ...marker, quantityConflict: false });
		if (!fill) {
			if (previous)
				fills.set(marker.clientOrderId, {
					...previous,
					recovery: marker,
					accountingConflict:
						previous.accountingConflict || marker.quantityConflict === true,
				});
			return;
		}
		const verifiedShares =
			previous?.verifiedShares ??
			(previous?.provisional ? 0 : (previous?.shares ?? 0));
		const verifiedCost =
			previous?.verifiedCostUsdc ??
			(previous?.provisional ? 0 : (previous?.costUsdc ?? 0));
		fills.set(marker.clientOrderId, {
			...fill,
			recovery: marker,
			verifiedShares,
			verifiedCostUsdc: verifiedCost,
			costUsdc: Math.max(
				previous?.costUsdc ?? 0,
				verifiedCost +
					Math.max(0, fill.shares - verifiedShares) * (marker.limitPrice ?? 0),
			),
			accountingConflict:
				previous?.accountingConflict || marker.quantityConflict === true,
		});
	}
	function observePending(
		target: CancelTarget,
		error: unknown,
		livenessObservedAtMs = deps.now(),
	): FillAccountingPending {
		const hint = error as {
			matchedShares?: unknown;
			limitPrice?: unknown;
			orderId?: unknown;
			venueStatus?: unknown;
		};
		const known =
			pendingSettlements.get(target.clientOrderId)?.marker ??
			fills.get(target.clientOrderId)?.recovery;
		const validIdentity =
			hint.orderId === undefined || hint.orderId === target.orderId;
		const quantity =
			validIdentity &&
			typeof hint.matchedShares === "number" &&
			Number.isFinite(hint.matchedShares) &&
			hint.matchedShares > 0
				? hint.matchedShares
				: null;
		const rawPrice =
			(validIdentity ? hint.limitPrice : undefined) ??
			known?.limitPrice ??
			target.limitPrice;
		const price =
			typeof rawPrice === "number" &&
			Number.isFinite(rawPrice) &&
			rawPrice > 0 &&
			rawPrice <= 1
				? rawPrice
				: null;
		const seed: FillAccountingPending = seedPendingFromLocal(
			known ?? {
				billingAccountId: deps.tenant.billing_account_id,
				mode: deps.executionMode,
				conditionId: deps.conditionId,
				tokenId: target.tokenId,
				orderId: target.orderId,
				clientOrderId: target.clientOrderId,
				matchedShares: null,
				limitPrice: price,
				firstPositiveAtMs: null,
				latestMatchedIncreaseAtMs: null,
			},
		);
		let marker =
			quantity !== null
				? advanceFillAccountingPending(seed, quantity, deps.now(), price)
				: seed;
		if (
			validIdentity &&
			isFillAccountingPendingError(error) &&
			quantity === null
		)
			marker = { ...marker, quantityConflict: true };
		if (validIdentity && isRestingStatus(hint.venueStatus))
			marker = {
				...marker,
				restingObservedAtMs: Math.max(
					livenessObservedAtMs,
					marker.restingObservedAtMs ?? 0,
				),
			};
		else if (
			validIdentity &&
			(hint.venueStatus === "canceled" || hint.venueStatus === "filled")
		)
			marker = {
				...marker,
				nonRestingObservedAtMs: Math.max(
					livenessObservedAtMs,
					marker.nonRestingObservedAtMs ?? 0,
				),
			};
		rememberPendingFill(marker);
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "fill_protected",
				order_id: target.orderId,
				matched_shares: marker.matchedShares,
				first_positive_at_ms: marker.firstPositiveAtMs,
				latest_matched_increase_at_ms: marker.latestMatchedIncreaseAtMs,
				pending_count:
					pendingSettlements.size +
					(pendingSettlements.has(target.clientOrderId) ? 0 : 1),
			},
			"matched exposure protected before ledger accounting",
		);
		fillEpoch += 1;
		return marker;
	}

	/** Credit authenticated cumulative execution without claiming order completion. */
	async function persistPositiveReceipt(
		target: CancelTarget,
		receipt: OrderReceipt,
		marker: FillAccountingPending,
		status: LedgerStatus = "partial",
	): Promise<void> {
		if (receipt.order_id !== target.orderId)
			throw new Error("order_identity_mismatch");

		const realizedSource = receiptFillSource(deps.executionMode, receipt);
		let conflict: unknown;
		try {
			if ((receipt.total_shares ?? 0) > 0) {
				if (
					!Number.isFinite(receipt.total_shares) ||
					!Number.isFinite(receipt.filled_size_usdc) ||
					!(receipt.filled_size_usdc > 0) ||
					!Number.isFinite(receipt.fill_price) ||
					!(
						receipt.fill_price != null &&
						receipt.fill_price > 0 &&
						receipt.fill_price <= 1
					) ||
					Math.abs(
						receipt.filled_size_usdc -
							(receipt.total_shares ?? 0) * (receipt.fill_price ?? 0),
					) > Math.max(1e-6, receipt.filled_size_usdc * 1e-9) ||
					!realizedSource
				)
					throw new Error("fill_accounting_receipt_invalid");
				noteFill(target, receipt, "cancel_read");
			}
		} catch (error) {
			conflict = error;
		}
		// Durably retain the matched floor even when validation or the fill write fails.
		await ledger.updateStatus({
			client_order_id: target.clientOrderId,
			order_id: target.orderId,
			status,
			fill_accounting_pending: marker,
			hot: true,
		});
		if (conflict) throw conflict;
		if (!(receipt.total_shares != null && receipt.total_shares > 0)) return;
		if (realizedSource === undefined || receipt.fill_price === undefined)
			throw new Error("fill_accounting_receipt_invalid");
		const role =
			realizedSource === "clob_associated_trades"
				? extractVenueFillRole(receipt.attributes)
				: undefined;
		await ledger.updateStatus({
			client_order_id: target.clientOrderId,
			order_id: target.orderId,
			status,
			total_shares: receipt.total_shares,
			filled_size_usdc: receipt.filled_size_usdc,
			fill_price: receipt.fill_price,
			...(receipt.fees_usdc !== undefined
				? { fees_usdc: receipt.fees_usdc }
				: {}),
			realized_fill_source: realizedSource,
			...(role ? { venue_fill_role: role } : {}),
			fill_accounting_pending: marker,
			hot: true,
		});
		markFillRecorded(target.clientOrderId, false);
	}

	async function recordRestingObservation(
		target: CancelTarget,
		reason: LedgerCancelReason,
		status: "open" | "partial" | "pending",
		quantity: number | undefined,
		receipt: OrderReceipt | undefined,
		livenessObservedAtMs: number,
		pendingRead = false,
	): Promise<void> {
		const marker = observePending(
			target,
			{
				orderId: target.orderId,
				matchedShares: quantity,
				venueStatus: status,
			},
			livenessObservedAtMs,
		);
		const previous = pendingSettlements.get(target.clientOrderId);
		const entry = {
			...previous,
			target,
			reason,
			kind: "fill_accounting_pending" as const,
			knownMatchedPendingFill: true,
			marker,
			confirmedNotResting: !isPendingResting(marker),
			restingStatus: status,
			pendingRead,
			...(quantity !== undefined && Number.isFinite(quantity) && quantity > 0
				? { authoritativeMatchedShares: quantity }
				: {}),
			durable: false,
			enqueuedAtMs: previous?.enqueuedAtMs ?? deps.now(),
			attempts: previous?.attempts ?? 0,
		};
		pendingSettlements.set(target.clientOrderId, entry);
		if (receipt) await persistPositiveReceipt(target, receipt, marker, status);
		else
			await ledger.updateStatus({
				client_order_id: target.clientOrderId,
				order_id: target.orderId,
				status,
				fill_accounting_pending: marker,
				hot: true,
			});
		entry.durable = true;
		entry.durableMarker = marker;
	}

	function retainLostCancellation(
		committed: FillAccountingPending,
		reason: LedgerCancelReason,
	): void {
		const previous = pendingSettlements.get(committed.clientOrderId);
		const order = owned.find(
			(row) => row.clientOrderId === committed.clientOrderId,
		);
		const rememberedOrigin = knownOrderOrigins.get(committed.clientOrderId);
		const target: CancelTarget = previous?.target ??
			order ?? {
				clientOrderId: committed.clientOrderId,
				orderId: committed.orderId,
				tokenId: committed.tokenId,
				...(rememberedOrigin !== undefined
					? { createdAtMs: rememberedOrigin }
					: {}),
				...(committed.limitPrice !== null
					? { limitPrice: committed.limitPrice }
					: {}),
			};
		const protectedCommitted = seedPendingFromLocal(committed);
		const marker = previous?.marker
			? mergeFillAccountingPending(protectedCommitted, previous.marker)
			: protectedCommitted;
		rememberPendingFill(marker);
		pendingSettlements.set(committed.clientOrderId, {
			...previous,
			target,
			reason,
			kind: "fill_accounting_pending",
			knownMatchedPendingFill: true,
			marker,
			durableMarker: committed,
			durable: sameFillAccountingPending(committed, marker),
			confirmedNotResting: false,
			restingStatus: "partial",
			enqueuedAtMs: previous?.enqueuedAtMs ?? deps.now(),
			attempts: previous?.attempts ?? 0,
		});
		fillEpoch += 1;
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "cancel_liveness_conflict",
				order_id: committed.orderId,
				matched_shares: marker.matchedShares,
			},
			"newer resting observation retained cancellation ownership",
		);
	}

	function unsafeRecovery(): boolean {
		return (
			recoveryReadFailed ||
			[...fills.values()].some((fill) => fill.accountingConflict) ||
			[...pendingSettlements.values()].some(
				(entry) =>
					entry.knownMatchedPendingFill &&
					(entry.confirmedNotResting === false ||
						!entry.durable ||
						!entry.marker ||
						entry.marker.quantityConflict === true ||
						!pendingAccountingFill(entry.marker)),
			)
		);
	}

	/** Persist the first matched observation before another venue call can lose it. */
	async function persistTerminalHint(
		target: CancelTarget,
		reason: LedgerCancelReason,
		error: unknown,
		readStartedAtMs: number,
		span: CancelSpan,
	): Promise<void> {
		const previous = pendingSettlements.get(target.clientOrderId);
		const hint = error as { matchedShares?: number };
		const marker = observePending(target, error, readStartedAtMs);
		const entry = {
			target,
			reason,
			kind: "fill_accounting_pending" as const,
			knownMatchedPendingFill: true,
			confirmedNotResting: !isPendingResting(marker),
			enqueuedAtMs: deps.now(),
			attempts: previous?.attempts ?? 0,
			...(previous?.immediateAttempted !== undefined
				? { immediateAttempted: previous.immediateAttempted }
				: {}),
			...(previous?.nextAttemptAtMs !== undefined
				? { nextAttemptAtMs: previous.nextAttemptAtMs }
				: {}),
			marker,
			durableMarker: marker,
			...(typeof hint.matchedShares === "number" &&
			Number.isFinite(hint.matchedShares) &&
			hint.matchedShares > 0
				? { authoritativeMatchedShares: hint.matchedShares }
				: {}),
			durable: false,
		};
		pendingSettlements.set(target.clientOrderId, entry);
		await timed(span, "ledgerMs", () =>
			ledger.markCanceled({
				client_order_id: target.clientOrderId,
				reason,
				fill_accounting_pending: marker,
			}),
		);
		entry.durable = true;
		entry.durableMarker = entry.marker;
		if (!entry.confirmedNotResting) throw new CancelFailedError(target.orderId);
	}

	async function settleCancel(
		target: CancelTarget,
		reason: LedgerCancelReason,
		outcome: CancelOrderOutcome,
		span: CancelSpan = { readMs: null, ledgerMs: null },
		venueObservedAtMs = deps.now(),
		ackObservedAtMs = venueObservedAtMs,
	): Promise<void> {
		const origin = target.createdAtMs ?? target.placedAtMs;
		if (origin !== undefined) rememberOrderOrigin(target.clientOrderId, origin);
		const release = () => {
			owned = owned.filter((row) => row.orderId !== target.orderId);
		};
		if (outcome.status === "canceled") {
			const recovery = pendingSettlements.get(target.clientOrderId);
			const marker = recovery?.marker
				? observePending(target, { venueStatus: "canceled" }, venueObservedAtMs)
				: undefined;
			const observedAt = new Date(venueObservedAtMs).toISOString();
			const acknowledgedAt = new Date(ackObservedAtMs).toISOString();
			if (recovery && marker) {
				recovery.marker = marker;
				recovery.durable = false;
				recovery.confirmedNotResting = !isPendingResting(marker);
				recovery.cancelAcknowledgment = {
					startedAtMs: venueObservedAtMs,
					receivedAtMs: ackObservedAtMs,
				};
			}
			await timed(span, "ledgerMs", () =>
				ledger.markCanceled({
					client_order_id: target.clientOrderId,
					reason,
					...(marker ? { fill_accounting_pending: marker } : {}),
					confirmed_cancel: {
						order_id: target.orderId,
						observed_at: observedAt,
					},
					...(deps.executionMode
						? {
								maker_cancel_ack: {
									billingAccountId: deps.tenant.billing_account_id,
									mode: deps.executionMode,
									orderId: target.orderId,
									observedAt: acknowledgedAt,
								},
							}
						: {}),
				}),
			);

			release();
			if (recovery) {
				if (marker) {
					recovery.marker = marker;
					recovery.durableMarker = marker;
					recovery.durable = true;
				}
				recovery.confirmedNotResting = true;
				recovery.restingStatus = "canceled";
			}
			return;
		}
		// Refused (matched or already cancelled) or unknown to the venue: read
		// the order before any terminal write (poly-order-lifecycle).
		const venueReason =
			outcome.status === "not_canceled" ? outcome.reason : null;
		let read: GetOrderResult;
		const readStartedAtMs = deps.now();
		try {
			read = await timed(span, "readMs", () =>
				deps.venue.getOrder(target.orderId),
			);
		} catch (error) {
			const hint = error as {
				venueStatus?: unknown;
				matchedShares?: number;
				orderId?: unknown;
			};
			if (
				isFillAccountingPendingError(error) &&
				isRestingStatus(hint.venueStatus) &&
				(hint.orderId === undefined || hint.orderId === target.orderId)
			) {
				await recordRestingObservation(
					target,
					reason,
					hint.venueStatus,
					hint.matchedShares,
					undefined,
					readStartedAtMs,
					true,
				);
				requestImmediateSettlement(target.clientOrderId);
				throw new CancelFailedError(target.orderId);
			}
			if (
				classifyCancelReadFailure(outcome, error) ===
					"confirmed_not_resting_pending_fill" &&
				(hint.orderId === undefined || hint.orderId === target.orderId)
			) {
				const previous = pendingSettlements.get(target.clientOrderId);
				if (
					previous?.confirmedNotResting === false &&
					hint.venueStatus !== "canceled" &&
					hint.venueStatus !== "filled"
				) {
					previous.marker = observePending(target, error, readStartedAtMs);
					previous.pendingRead = true;
					await ledger.updateStatus({
						client_order_id: target.clientOrderId,
						order_id: target.orderId,
						status: previous.restingStatus ?? "partial",
						fill_accounting_pending: previous.marker,
						hot: true,
					});
					requestImmediateSettlement(target.clientOrderId);
					throw new CancelFailedError(target.orderId);
				}
				await persistTerminalHint(target, reason, error, readStartedAtMs, span);
				release();
				placeCooldown.set(
					`${target.tokenId}:${target.level ?? 0}`,
					deps.now() + placeRetryMs,
				);
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "cancel_pending_fill_accounting",
						order_id: target.orderId,
						token_id: target.tokenId,
						venue_outcome: outcome.status,
						not_canceled_reason: venueReason,
						errorCode: errorCode(error),
					},
					"quote cancel refused on matched order awaiting trade indexing; released owned slot",
				);
				requestImmediateSettlement(target.clientOrderId);
				void requestResync();
				return;
			}
			if (
				deps.executionMode === "live" &&
				isFillAccountingPendingError(error) &&
				(hint.orderId === undefined || hint.orderId === target.orderId) &&
				!(
					error instanceof Error &&
					error.message.includes("getOrder identity mismatch")
				)
			) {
				// No terminal venue evidence: retain ownership and conservatively treat
				// the order as potentially resting, including malformed quantity hints.
				await recordRestingObservation(
					target,
					reason,
					"partial",
					hint.matchedShares,
					undefined,
					readStartedAtMs,
					true,
				);
				requestImmediateSettlement(target.clientOrderId);
				throw new CancelFailedError(target.orderId);
			}
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "cancel_unresolved",
					order_id: target.orderId,
					token_id: target.tokenId,
					venue_outcome: outcome.status,
					not_canceled_reason: venueReason,
					errorCode: errorCode(error),
				},
				"quote cancel not confirmed and the order read failed; order stays owned",
			);
			throw new CancelFailedError(target.orderId);
		}
		if (!("found" in read)) {
			// Absence does not supersede a prior resting observation.
			const recovery = pendingSettlements.get(target.clientOrderId);
			const marker = recovery?.marker;
			if (
				recovery?.confirmedNotResting === false ||
				(marker && isPendingResting(marker))
			) {
				throw new CancelFailedError(target.orderId);
			}
			if (recovery) delete recovery.authoritativeMatchedShares;
			await timed(span, "ledgerMs", () =>
				ledger.markCanceled({
					client_order_id: target.clientOrderId,
					reason,
					...(marker ? { fill_accounting_pending: marker } : {}),
				}),
			);

			release();
			if (recovery) {
				if (marker) {
					recovery.marker = marker;
					recovery.durableMarker = marker;
					recovery.durable = true;
				}
				recovery.confirmedNotResting = true;
				recovery.restingStatus = "canceled";
			}
			if (
				!recovery &&
				deps.executionMode === "live" &&
				deps.venue.getOrderFillsFromTrades
			) {
				pendingSettlements.set(target.clientOrderId, {
					target,
					reason,
					kind: "not_found_live",
					knownMatchedPendingFill: false,
					enqueuedAtMs: deps.now(),
					attempts: 0,
				});
			}
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "cancel_settled",
					order_id: target.orderId,
					token_id: target.tokenId,
					venue_outcome: outcome.status,
					not_canceled_reason: venueReason,
					venue_status: "not_found",
				},
				"quote cancel settled: the venue does not know the order",
			);
			return;
		}
		const receipt = read.found;
		if (receipt.order_id !== target.orderId) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "cancel_failed",
					order_id: target.orderId,
					receipt_order_id: receipt.order_id,
					token_id: target.tokenId,
					errorCode: "order_identity_mismatch",
				},
				"quote order read returned mismatched order id; order stays owned",
			);
			throw new CancelFailedError(target.orderId);
		}
		if (isRestingStatus(receipt.status)) {
			if (
				(receipt.total_shares ?? 0) > 0 ||
				pendingSettlements.has(target.clientOrderId)
			)
				await recordRestingObservation(
					target,
					reason,
					receipt.status,
					receipt.total_shares,
					receipt,
					readStartedAtMs,
				);
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "cancel_failed",
					order_id: target.orderId,
					token_id: target.tokenId,
					venue_outcome: outcome.status,
					not_canceled_reason: venueReason,
					venue_status: receipt.status,
					errorCode: "still_resting",
				},
				"quote cancel refused and the order still rests; order stays owned",
			);
			throw new CancelFailedError(target.orderId);
		}
		const recovery = pendingSettlements.get(target.clientOrderId);
		if (recovery?.marker && (receipt.total_shares ?? 0) > 0) {
			recovery.marker = observePending(
				target,
				{
					orderId: receipt.order_id,
					matchedShares: receipt.total_shares,
					venueStatus: receipt.status,
				},
				readStartedAtMs,
			);
			recovery.durable = false;
			await persistPositiveReceipt(target, receipt, recovery.marker);
			recovery.durable = true;
			recovery.durableMarker = recovery.marker;
			if (isPendingResting(recovery.marker)) {
				recovery.confirmedNotResting = false;
				throw new CancelFailedError(target.orderId);
			}
			await ledger.markCanceled({
				client_order_id: target.clientOrderId,
				reason,
				fill_accounting_pending: recovery.marker,
			});
			recovery.durable = true;
			recovery.durableMarker = recovery.marker;
			recovery.confirmedNotResting = true;
		}
		if (
			recovery?.marker?.matchedShares != null &&
			(receipt.total_shares ?? 0) +
				quantityTolerance(recovery.marker.matchedShares) <
				recovery.marker.matchedShares
		) {
			release();
			return;
		}
		await applyTerminalReceipt(target, receipt, reason, span);
		release();
		if (
			recovery?.marker?.matchedShares != null &&
			receipt.total_shares !== undefined &&
			Math.abs(recovery.marker.matchedShares - receipt.total_shares) <=
				quantityTolerance(recovery.marker.matchedShares)
		)
			pendingSettlements.delete(target.clientOrderId);
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "cancel_settled",
				order_id: target.orderId,
				token_id: target.tokenId,
				venue_outcome: outcome.status,
				not_canceled_reason: venueReason,
				venue_status: receipt.status,
				filled_shares: receipt.total_shares ?? 0,
				filled_usdc: receipt.filled_size_usdc,
			},
			`quote cancel settled: the venue reports ${receipt.status}`,
		);
	}

	async function applyTerminalReceipt(
		target: CancelTarget,
		receipt: OrderReceipt,
		reason: LedgerCancelReason,
		span: CancelSpan = { readMs: null, ledgerMs: null },
	): Promise<void> {
		await applyReceipt(target, receipt, reason, span, "cancel_read");
	}

	/** Confirmed resting and terminal receipts share quantity, cost and provenance. */
	async function applyReceipt(
		target: CancelTarget,
		receipt: OrderReceipt,
		reason: LedgerCancelReason,
		span: CancelSpan,
		source: "cancel_read" | "sync_read",
	): Promise<void> {
		const saved = recoveredFills.get(target.clientOrderId)?.checkpoints.at(-1);
		if (source === "sync_read" && saved) {
			const shares = receipt.total_shares ?? 0;
			const shareTolerance = Math.max(1e-6, shares * 1e-9);
			const costTolerance = Math.max(1e-6, saved.costUsdc * 1e-6);
			if (
				shares < saved.shares - shareTolerance ||
				(shares > saved.shares + shareTolerance &&
					receipt.filled_size_usdc < saved.costUsdc - costTolerance)
			) {
				throw new Error("warm_receipt_accounting_regression");
			}
		}
		noteFill(target, receipt, source);
		const pendingEntry = pendingSettlements.get(target.clientOrderId);
		const pendingMarker = pendingEntry?.durableMarker ?? pendingEntry?.marker;
		const fillSource = receipt.attributes?.realizedFillSource;
		const resolvedFillSource =
			fillSource === "clob_associated_trades" ||
			fillSource === "paper_order_receipt"
				? fillSource
				: deps.executionMode === "paper" && fillSource === undefined
					? ("paper_order_receipt" as const)
					: undefined;
		const venueFillRole =
			resolvedFillSource === "clob_associated_trades"
				? extractVenueFillRole(receipt.attributes)
				: undefined;
		const finalObservation =
			receipt.status === "canceled"
				? finalCancellationObservation(
						{
							mode: deps.executionMode ?? "live",
							order_id: target.orderId,
						},
						receipt,
						new Date(deps.now()).toISOString(),
					)
				: undefined;
		await timed(span, "ledgerMs", () =>
			ledger.updateStatus({
				client_order_id: target.clientOrderId,
				order_id: target.orderId,
				status: receipt.status,
				filled_size_usdc: receipt.filled_size_usdc,
				...(receipt.fill_price !== undefined
					? { fill_price: receipt.fill_price }
					: {}),
				...(receipt.total_shares !== undefined
					? { total_shares: receipt.total_shares }
					: {}),
				...(receipt.fees_usdc !== undefined
					? { fees_usdc: receipt.fees_usdc }
					: {}),
				...(resolvedFillSource
					? { realized_fill_source: resolvedFillSource }
					: {}),
				...(venueFillRole ? { venue_fill_role: venueFillRole } : {}),
				...(finalObservation
					? { final_order_observation: finalObservation }
					: {}),
				...(!RESTING_STATUSES.has(receipt.status) &&
				pendingMarker?.matchedShares != null &&
				Math.abs((receipt.total_shares ?? 0) - pendingMarker.matchedShares) <=
					quantityTolerance(pendingMarker.matchedShares)
					? {
							fill_accounting_resolution: {
								matchedShares: receipt.total_shares ?? 0,
								complete: true as const,
								expectedPending: pendingMarker,
							},
						}
					: {}),
				...(!RESTING_STATUSES.has(receipt.status) ? { reason } : {}),
				hot: true,
			}),
		);
		markFillRecorded(target.clientOrderId);
	}

	/** One prompt history attempt per protected order, shared with timer recovery. */
	function requestImmediateSettlement(key: string): void {
		const entry = pendingSettlements.get(key);
		if (
			stopping ||
			deps.executionMode !== "live" ||
			!deps.venue.getOrderFillsFromTrades ||
			!entry ||
			entry.immediateAttempted
		)
			return;
		entry.immediateAttempted = true;
		immediateSettlements.add(key);
		void requestPendingSettlements();
	}

	function requestPendingSettlements(): Promise<void> {
		if (settling || stopping) return settling ?? Promise.resolve();
		// Defer entry so cancellation can finish without awaiting venue history.
		const work = Promise.resolve().then(async () => {
			do {
				const prompt = new Set([...immediateSettlements].slice(0, 3));
				for (const key of prompt) immediateSettlements.delete(key);
				await settlePendingSettlements(prompt.size > 0 ? prompt : undefined);
			} while (!stopping && immediateSettlements.size > 0);
		});
		settling = work;
		void work.finally(() => {
			if (settling === work) settling = null;
			if (!stopping && immediateSettlements.size > 0)
				void requestPendingSettlements();
		});
		return work;
	}

	async function settlePendingSettlements(
		prompt?: ReadonlySet<string>,
	): Promise<void> {
		if (stopping) return;
		const due = [...pendingSettlements.entries()]
			.filter(
				([key, entry]) =>
					(!prompt || prompt.has(key)) &&
					(entry.nextAttemptAtMs ?? 0) <= deps.now(),
			)
			.slice(0, 3);
		for (const [key, queuedEntry] of due) {
			let entry = queuedEntry;
			if (stopping) return;
			entry.attempts += 1;
			entry.nextAttemptAtMs =
				deps.now() + (entry.attempts >= 10 ? Math.max(resyncMs, 60_000) : 0);
			try {
				// Settlement can credit an adopted quote while it rests. Its owner
				// still cancels it on a planner decision, a risk stop or shutdown.
				const adoptedAndOwned =
					adoptedOrderIds.get(key) === entry.target.orderId &&
					owned.some(
						(order) =>
							order.clientOrderId === key &&
							order.orderId === entry.target.orderId,
					);
				if (
					!prompt &&
					entry.confirmedNotResting === false &&
					!adoptedAndOwned
				) {
					const previousMarker = entry.marker;
					try {
						await cancelAndSettle(
							entry.target,
							entry.reason,
							outsideEvaluation("sync"),
						);
					} catch (error) {
						const current = pendingSettlements.get(key);
						// A newly protected pending read may still rest. Its history
						// remains useful; other cancel failures retain their refusal.
						if (
							!(error instanceof CancelFailedError) ||
							!current?.durable ||
							!current.pendingRead ||
							!current.marker ||
							current.marker === previousMarker
						)
							throw error;
					}
					const current = pendingSettlements.get(key);
					if (!current) continue;
					entry = current;
				}
				if (
					entry.marker &&
					!entry.durable &&
					entry.confirmedNotResting !== false
				) {
					await ledger.markCanceled({
						client_order_id: key,
						reason: entry.reason,
						fill_accounting_pending: entry.marker,
					});
					entry.durable = true;
					entry.durableMarker = entry.marker;
					owned = owned.filter(
						(order) => order.orderId !== entry.target.orderId,
					);
				}
				if (
					!prompt &&
					entry.confirmedNotResting !== false &&
					entry.kind === "fill_accounting_pending"
				) {
					delete entry.authoritativeMatchedShares;
					const readStartedAtMs = deps.now();
					try {
						const read = await deps.venue.getOrder(entry.target.orderId);
						if (!("found" in read) && skipRetiredUnknownWork(key, entry))
							continue;
						if ("found" in read) {
							const receipt = read.found;
							if (receipt.order_id !== entry.target.orderId)
								throw new Error("order_identity_mismatch");
							if (
								skipRetiredUnknownWork(
									key,
									entry,
									receipt.total_shares,
									receipt.status,
									readStartedAtMs,
								)
							)
								continue;
							if (isRestingStatus(receipt.status)) {
								await recordRestingObservation(
									entry.target,
									entry.reason,
									receipt.status,
									receipt.total_shares,
									receipt,
									readStartedAtMs,
								);
								continue;
							}
							const observedShares = receipt.total_shares;
							if (
								typeof observedShares === "number" &&
								Number.isFinite(observedShares) &&
								observedShares >= 0
							) {
								entry.authoritativeMatchedShares = observedShares;
								if (entry.marker && observedShares > 0) {
									entry.marker = observePending(
										entry.target,
										{
											orderId: receipt.order_id,
											matchedShares: observedShares,
											venueStatus: receipt.status,
										},
										readStartedAtMs,
									);
									entry.durable = false;
									await persistPositiveReceipt(
										entry.target,
										receipt,
										entry.marker,
										"partial",
									);
									entry.durable = true;
									entry.durableMarker = entry.marker;
									if (isPendingResting(entry.marker)) {
										entry.confirmedNotResting = false;
										continue;
									}
									await ledger.markCanceled({
										client_order_id: key,
										reason: entry.reason,
										fill_accounting_pending: entry.marker,
									});
									entry.durable = true;
									entry.durableMarker = entry.marker;
								} else if (
									entry.marker &&
									observedShares === 0 &&
									(entry.marker.matchedShares ?? 0) > 0
								) {
									entry.marker = { ...entry.marker, quantityConflict: true };
									entry.durable = false;
									await ledger.markCanceled({
										client_order_id: key,
										reason: entry.reason,
										fill_accounting_pending: entry.marker,
									});
									entry.durable = true;
									entry.durableMarker = entry.marker;
								}
								if (
									!RESTING_STATUSES.has(receipt.status) &&
									observedShares > 0 &&
									(!entry.marker ||
										(entry.marker.matchedShares !== null &&
											Math.abs(observedShares - entry.marker.matchedShares) <=
												quantityTolerance(entry.marker.matchedShares)))
								) {
									await applyTerminalReceipt(
										entry.target,
										receipt,
										entry.reason,
									);
									pendingSettlements.delete(key);
									continue;
								}
							}
							// A partial receipt is authenticated cost, but does not restore a resting slot.
							if ((receipt.total_shares ?? 0) > 0)
								noteFill(entry.target, receipt, "cancel_read");
						}
					} catch (error) {
						const resumedHint = error as {
							orderId?: unknown;
							matchedShares?: number;
							venueStatus?: unknown;
						} | null;
						if (
							skipRetiredUnknownWork(
								key,
								entry,
								resumedHint?.orderId === entry.target.orderId
									? resumedHint.matchedShares
									: 0,
								resumedHint?.orderId === entry.target.orderId
									? resumedHint.venueStatus
									: undefined,
								readStartedAtMs,
							)
						)
							continue;
						if (!isFillAccountingPendingError(error)) throw error;
						const currentHint = error as {
							venueStatus?: unknown;
							matchedShares?: number;
							orderId?: unknown;
						};
						if (
							isRestingStatus(currentHint.venueStatus) &&
							(currentHint.orderId === undefined ||
								currentHint.orderId === entry.target.orderId)
						) {
							await recordRestingObservation(
								entry.target,
								entry.reason,
								currentHint.venueStatus,
								currentHint.matchedShares,
								undefined,
								readStartedAtMs,
								true,
							);
							continue;
						}
						entry.marker = observePending(entry.target, error, readStartedAtMs);
						const hint = error as { matchedShares?: unknown };
						if (
							typeof hint.matchedShares === "number" &&
							Number.isFinite(hint.matchedShares) &&
							hint.matchedShares > 0
						)
							entry.authoritativeMatchedShares = hint.matchedShares;
						entry.durable = false;
						await ledger.markCanceled({
							client_order_id: key,
							reason: entry.reason,
							fill_accounting_pending: entry.marker,
						});
						entry.durable = true;
						entry.durableMarker = entry.marker;
					}
				}
				if (
					deps.executionMode !== "live" ||
					!deps.venue.getOrderFillsFromTrades
				)
					continue;
				if (stopping) return;
				const originMs = entry.target.placedAtMs ?? entry.target.createdAtMs;
				if (
					originMs === undefined ||
					!Number.isFinite(originMs) ||
					originMs <= 0
				)
					throw new Error("fill_recovery_origin_unavailable");
				entry.immediateAttempted = true;
				immediateSettlements.delete(key);
				const trades = await deps.venue.getOrderFillsFromTrades(
					entry.target.orderId,
					{
						market: deps.conditionId,
						...(originMs !== undefined
							? { afterSec: Math.floor(originMs / 1000) - 300 }
							: {}),
					},
				);
				if (stopping) return;
				if (trades.orderId !== entry.target.orderId)
					throw new Error("order_trades_identity_mismatch");
				if (skipRetiredUnknownWork(key, entry, trades.filledShares)) continue;
				if (pendingSettlements.get(key) !== entry) continue;
				if (!(trades.filledShares > 0)) {
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "pending_trade_history",
							order_id: entry.target.orderId,
							pending_age_ms: deps.now() - entry.enqueuedAtMs,
							pending_count: pendingSettlements.size,
							filled_shares: 0,
						},
						"trade tape has no indexed fill",
					);
					if (!entry.knownMatchedPendingFill && entry.attempts >= 10)
						pendingSettlements.delete(key);
					continue;
				}
				// A trade can be indexed before the rest of the same order. Keep
				// the reserve until a terminal quantity or the reconciler proves finality.
				if (entry.marker?.matchedShares == null) {
					entry.marker = observePending(entry.target, {
						matchedShares: trades.filledShares,
					});
					entry.knownMatchedPendingFill = true;
					entry.kind = "fill_accounting_pending";
					entry.durable = false;
				}
				if (
					entry.marker?.matchedShares != null &&
					trades.filledShares >
						entry.marker.matchedShares +
							quantityTolerance(entry.marker.matchedShares)
				) {
					entry.marker = {
						...observePending(entry.target, {
							matchedShares: trades.filledShares,
						}),
						quantityConflict: true,
					};
					const protectedFill = fills.get(key);
					if (protectedFill)
						fills.set(key, { ...protectedFill, recovery: entry.marker });
					if (entry.confirmedNotResting === false) {
						await ledger.updateStatus({
							client_order_id: key,
							order_id: entry.target.orderId,
							status: entry.restingStatus ?? "partial",
							fill_accounting_pending: entry.marker,
							hot: true,
						});
					} else
						await ledger.markCanceled({
							client_order_id: key,
							reason: entry.reason,
							fill_accounting_pending: entry.marker,
						});
					entry.durable = true;
					entry.durableMarker = entry.marker;
				}
				if (pendingSettlements.get(key) !== entry) continue;
				const expected = entry.marker?.matchedShares;
				const confirmed = entry.authoritativeMatchedShares;
				const complete =
					entry.confirmedNotResting === true &&
					expected != null &&
					confirmed !== undefined &&
					Math.abs(trades.filledShares - expected) <=
						quantityTolerance(expected) &&
					Math.abs(confirmed - expected) <= quantityTolerance(expected) &&
					Math.abs(trades.filledShares - confirmed) <=
						quantityTolerance(confirmed);
				const status =
					entry.confirmedNotResting === false
						? (entry.restingStatus ?? "partial")
						: complete
							? "filled"
							: "canceled";
				const receipt: OrderReceipt = {
					order_id: entry.target.orderId,
					client_order_id: key,
					status,
					filled_size_usdc: trades.filledUsdc,
					total_shares: trades.filledShares,
					...(trades.fillPrice !== null
						? { fill_price: trades.fillPrice }
						: {}),
					submitted_at: new Date(originMs ?? entry.enqueuedAtMs).toISOString(),
					attributes: {
						realizedFillSource: "clob_associated_trades",
						...(trades.executionRole
							? { venueFillRole: trades.executionRole }
							: {}),
					},
				};
				noteFill(entry.target, receipt, "cancel_read");
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "pending_trade_history",
						order_id: entry.target.orderId,
						filled_shares: trades.filledShares,
						expected_matched_shares: expected,
						complete,
						pending_age_ms: deps.now() - entry.enqueuedAtMs,
						pending_count: pendingSettlements.size,
					},
					"authenticated fill recovery progressed",
				);
				await ledger.updateStatus({
					client_order_id: key,
					order_id: entry.target.orderId,
					status,
					filled_size_usdc: trades.filledUsdc,
					total_shares: trades.filledShares,
					...(trades.fillPrice !== null
						? { fill_price: trades.fillPrice }
						: {}),
					realized_fill_source: "clob_associated_trades",
					...(trades.executionRole
						? { venue_fill_role: trades.executionRole }
						: {}),
					...(entry.marker ? { fill_accounting_pending: entry.marker } : {}),
					...(complete &&
					entry.marker &&
					expected !== null &&
					expected !== undefined
						? {
								fill_accounting_resolution: {
									matchedShares: expected,
									complete: true as const,
									expectedPending: entry.durableMarker ?? entry.marker,
								},
							}
						: {}),
					reason: entry.reason,
					hot: true,
				});
				if (skipRetiredUnknownWork(key, entry, trades.filledShares)) continue;
				if (pendingSettlements.get(key) !== entry) continue;
				if (entry.marker && !complete) {
					entry.durableMarker = entry.marker;
					entry.durable = true;
				}
				markFillRecorded(key, complete);
				if (complete) {
					pendingSettlements.delete(key);
				}
			} catch (error) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "pending_settlement_retry_error",
						order_id: entry.target.orderId,
						kind: entry.kind,
						attempts: entry.attempts,
						errorCode: errorCode(error),
					},
					"fill recovery remains protected; retrying on a bounded timer",
				);
			}
		}
	}

	let acceptedEntry = false;
	async function restorePendingAccounting(refresh = false): Promise<void> {
		let snapshot: MakerExposureSnapshot | null;
		if (deps.readRecoverySnapshot) {
			snapshot = await deps.readRecoverySnapshot(refresh);
		} else {
			fallbackTenantLedger ??= deps.ledger.forTenant(deps.tenant);
			if (!fallbackTenantLedger.marketExposureSnapshot) return;
			snapshot = await fallbackTenantLedger.marketExposureSnapshot(
				deps.marketId,
				{ mode: deps.executionMode, orderIds: [...pendingSettlements.keys()] },
			);
		}
		if (snapshot === null) {
			recoveryReadFailed = true;
			throw new Error("fill_recovery_unavailable");
		}
		if (
			snapshot.status !== "available" ||
			snapshot.complete !== true ||
			snapshot.billingAccountId !== deps.tenant.billing_account_id ||
			snapshot.mode !== deps.executionMode ||
			snapshot.conditionId !== deps.conditionId
		) {
			recoveryReadFailed = true;
			throw new Error("fill_recovery_unavailable");
		}
		if (refresh) acceptedEntry = snapshot.entryAccepted === true;
		// The condition-wide snapshot also covers malformed or stale token ids
		// that a per-token resting-order read would miss.
		if (
			refresh &&
			deps.executionMode === "live" &&
			snapshot.orderContributions.some(
				(row) =>
					row.targetId === deps.targetId &&
					row.unresolved &&
					row.orderId === null,
			)
		) {
			recoveryReadFailed = true;
			throw new Error("unacknowledged_live_submission");
		}
		for (const row of snapshot.orderContributions)
			rememberOrderOrigin(row.clientOrderId, row.createdAtMs);
		for (const [clientId, entry] of pendingSettlements) {
			const included = snapshot.orderContributions.find(
				(row) =>
					row.clientOrderId === clientId &&
					row.targetId === deps.targetId &&
					row.orderId === entry.target.orderId,
			);
			const marker = entry.marker;
			if (!included || !marker) continue;
			if (marker.matchedShares === null) {
				const localFill = fills.get(clientId);
				const resolved = included.resolvedPending;
				if (
					resolved &&
					coveredUnknownAccounting(resolved, marker) &&
					(entry.confirmedNotResting !== false ||
						(resolved.nonRestingObservedAtMs ?? 0) >
							(marker.restingObservedAtMs ?? 0)) &&
					resolved.billingAccountId === snapshot.billingAccountId &&
					resolved.mode === snapshot.mode &&
					resolved.conditionId === snapshot.conditionId &&
					included.tokenId === entry.target.tokenId &&
					included.status === "canceled" &&
					!included.unresolved &&
					included.shares === 0 &&
					included.costUsdc === 0 &&
					included.recordedShares === 0 &&
					included.recordedCostUsdc === 0 &&
					included.recordedFillSource === null &&
					!snapshot.pending.some(
						(pending) => pending.clientOrderId === clientId,
					) &&
					(!localFill ||
						(localFill.shares === 0 &&
							localFill.costUsdc === 0 &&
							(localFill.verifiedShares ?? 0) === 0 &&
							(localFill.verifiedCostUsdc ?? 0) === 0 &&
							(!localFill.recovery ||
								coveredUnknownAccounting(resolved, localFill.recovery)))) &&
					(completedUnknownAccounting.has(clientId) ||
						completedUnknownAccounting.size < 256)
				) {
					completedUnknownAccounting.set(clientId, resolved);
					pendingSettlements.delete(clientId);
					fills.delete(clientId);
					owned = owned.filter((order) => order.orderId !== resolved.orderId);
					fillEpoch += 1;
				}
				continue;
			}
			const remembered = fills.get(clientId) ?? {
				clientOrderId: clientId,
				tokenId: entry.target.tokenId,
				orderId: entry.target.orderId,
				shares: marker.matchedShares,
				costUsdc: 0,
				provisional: true,
				recovery: marker,
				observedAtMs:
					marker.latestMatchedIncreaseAtMs ??
					marker.firstPositiveAtMs ??
					deps.now(),
				recordedAtMs: null,
			};
			const completed = completedRecoveryFill(snapshot, included, {
				...remembered,
				recovery: marker,
			});
			if (!completed) continue;
			fills.set(clientId, completed);
			pendingSettlements.delete(clientId);
			fillEpoch += 1;
		}
		let staleCompletedSnapshot = false;
		for (const marker of snapshot.pending) {
			const contribution = snapshot.orderContributions.find(
				(row) => row.clientOrderId === marker.clientOrderId,
			);
			if (!contribution) {
				recoveryReadFailed = true;
				throw new Error("fill_recovery_missing_identity");
			}
			if (contribution.targetId !== deps.targetId) continue;
			const completedUnknown = completedUnknownAccounting.get(
				marker.clientOrderId,
			);
			if (completedUnknown) {
				const localFill = fills.get(marker.clientOrderId);
				if (
					coveredUnknownAccounting(completedUnknown, marker) &&
					!(
						(localFill?.shares ?? 0) > 0 ||
						(localFill?.costUsdc ?? 0) > 0 ||
						(localFill?.verifiedShares ?? 0) > 0 ||
						(localFill?.verifiedCostUsdc ?? 0) > 0
					)
				) {
					staleCompletedSnapshot = true;
					continue;
				}
				completedUnknownAccounting.delete(marker.clientOrderId);
			}
			const existing = pendingSettlements.get(marker.clientOrderId);
			const protectedMarker = seedPendingFromLocal(marker);
			const mergedMarker = existing?.marker
				? mergeFillAccountingPending(protectedMarker, existing.marker)
				: protectedMarker;
			const durable = sameFillAccountingPending(marker, mergedMarker);
			const restingAt = mergedMarker.restingObservedAtMs ?? 0;
			const nonRestingAt = mergedMarker.nonRestingObservedAtMs ?? 0;
			const confirmedNotResting =
				nonRestingAt > restingAt ||
				(restingAt === 0 &&
					existing?.confirmedNotResting !== false &&
					(contribution.status === "canceled" ||
						contribution.status === "filled"));
			if (
				existing?.marker &&
				sameFillAccountingPending(existing.marker, mergedMarker) &&
				sameFillAccountingPending(
					existing.durableMarker ?? existing.marker,
					marker,
				) &&
				existing.durable === durable &&
				existing.confirmedNotResting === confirmedNotResting &&
				(existing.target.createdAtMs !== undefined ||
					existing.target.placedAtMs !== undefined)
			)
				continue;
			rememberPendingFill(mergedMarker);
			fillEpoch += 1;
			pendingSettlements.set(marker.clientOrderId, {
				...(existing?.cancelAcknowledgment
					? { cancelAcknowledgment: existing.cancelAcknowledgment }
					: {}),
				target: {
					...existing?.target,
					createdAtMs: existing?.target.createdAtMs ?? contribution.createdAtMs,
					orderId: marker.orderId,
					clientOrderId: marker.clientOrderId,
					tokenId: marker.tokenId,
					...(marker.limitPrice !== null
						? { limitPrice: marker.limitPrice }
						: {}),
				},
				reason: "quote_replaced",
				kind: "fill_accounting_pending",
				knownMatchedPendingFill: true,
				confirmedNotResting,
				restingStatus:
					isPendingResting(mergedMarker) &&
					!isRestingStatus(contribution.status)
						? mergedMarker.matchedShares === null
							? "open"
							: "partial"
						: contribution.status,
				marker: mergedMarker,
				durableMarker: marker,
				durable,
				enqueuedAtMs: mergedMarker.firstPositiveAtMs ?? deps.now(),
				...(existing?.immediateAttempted !== undefined
					? { immediateAttempted: existing.immediateAttempted }
					: {}),
				...(existing?.nextAttemptAtMs !== undefined
					? { nextAttemptAtMs: existing.nextAttemptAtMs }
					: {}),
				attempts: existing?.attempts ?? 0,
			});
		}
		if (staleCompletedSnapshot) {
			recoveryReadFailed = true;
			throw new Error("fill_recovery_stale_completed_snapshot");
		}
		recoveryReadFailed = false;
	}

	/** One cancel per order at a time: a second caller joins the running one. */
	function cancelOne(
		order: QuoteSessionOrder,
		reason: LedgerCancelReason,
		context: CancelContext,
	): Promise<void> {
		const running = inflightCancels.get(order.orderId);
		if (running) return running;
		if (!owned.some((row) => row.orderId === order.orderId))
			return Promise.resolve();
		const work = cancelAndSettle(order, reason, context)
			.then(
				() => {
					cancelCooldown.delete(order.orderId);
				},
				(error: unknown) => {
					if (error instanceof CancelFailedError) {
						cancelCooldown.set(order.orderId, deps.now() + cancelRetryMs);
					}
					throw error;
				},
			)
			.finally(() => {
				if (inflightCancels.get(order.orderId) === work) {
					inflightCancels.delete(order.orderId);
				}
			});
		inflightCancels.set(order.orderId, work);
		return work;
	}

	/**
	 * FRAME_CANCELS — on every feed frame, run the injected pure planner on the
	 * latest facts and send every cancel it yields at once, never behind the
	 * serial drain: a block or refusal cancels every owned order (`blocked`),
	 * a rule-6 stale bid is `eager`, any other changed price or size is
	 * `replace`, and an order past the refresh age is `refresh`. The frame's
	 * decision row (same `correlation_id`) is written right after; if it fails
	 * the session fails safe. Never places: placements stay queued and re-plan
	 * when this bumps `cancelEpoch` after their decide.
	 */
	function runFrameCancels(trigger: QuoteTrigger): void {
		if (!deps.frameCancels || stopping || needsSync || !admitted) return;
		const startMs = deps.now();
		const candidates = owned.filter(
			(order) =>
				!inflightCancels.has(order.orderId) &&
				!((cancelCooldown.get(order.orderId) ?? 0) > startMs),
		);
		if (candidates.length === 0) return;
		frameSeq += 1;
		let decision: QuoteDecision | null;
		try {
			decision = deps.frameCancels({
				nowMs: startMs,
				correlationId: `${deps.sessionId}:frame:${frameSeq}`,
				trigger,
				ownOrders: candidates,
				ownFills: [...fills.values()],
			});
		} catch (error) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "frame_check_failed",
					errorCode: errorCode(error),
				},
				"per-frame cancel check failed; the queued evaluation decides",
			);
			decision = null;
		}
		const decideMs = Math.max(0, deps.now() - startMs);
		const queueMs = Math.max(0, startMs - trigger.observedAtMs);
		const contextFor = (
			path: QuoteCancelPath,
			correlationId: string | null,
		): CancelContext => ({
			path,
			trigger,
			queueMs,
			decideMs,
			decisionWriteMs: 0,
			correlationId,
		});
		const sends: Promise<void>[] = [];
		const named = new Set<string>();
		// ONE_ROW_PER_FRAME_PLAN — a frame whose plan equals the last frame row's
		// writes no new row; its cancels join that row's correlation id.
		const reuseRow =
			decision !== null &&
			lastFrameRow !== null &&
			lastFrameRow.signature === decision.signature
				? lastFrameRow
				: null;
		if (decision !== null) {
			const correlationId =
				reuseRow?.correlationId ?? decision.lineage.correlation_id;
			if (decision.status === "blocked") {
				// FAIL_SAFE — a blocked plan withdraws every owned order.
				for (const order of candidates) {
					named.add(order.orderId);
					sends.push(
						cancelOne(
							order,
							"quote_facts_blocked",
							contextFor("blocked", correlationId),
						),
					);
				}
			} else {
				for (const directive of decision.cancellations) {
					const order = candidates.find(
						(row) => row.orderId === directive.orderId,
					);
					if (!order || named.has(order.orderId)) continue;
					named.add(order.orderId);
					const stale = directive.stale === true;
					sends.push(
						cancelOne(
							order,
							stale ? "quote_stale" : "quote_replaced",
							contextFor(stale ? "eager" : "replace", correlationId),
						),
					);
				}
			}
		}
		// Aged quotes are re-placed before the sweep's age, also without the queue.
		for (const order of candidates) {
			if (named.has(order.orderId)) continue;
			if (startMs - order.placedAtMs < refreshMs) continue;
			named.add(order.orderId);
			sends.push(
				cancelOne(order, "quote_replaced", contextFor("refresh", null)),
			);
		}
		if (sends.length === 0) return;
		// A queued plan decided before these cancels must re-plan (CANCEL_EPOCH).
		cancelEpoch += 1;
		const cancelled = Promise.allSettled(sends);
		const frameDecision =
			decision !== null && named.size > 0 && reuseRow === null
				? decision
				: null;
		if (frameDecision !== null) {
			lastFrameRow = {
				signature: frameDecision.signature,
				correlationId: frameDecision.lineage.correlation_id,
			};
		}
		const cancelledOrderIds = [...named];
		const written =
			frameDecision === null
				? Promise.resolve(null)
				: settledError(
						recordDecision(frameDecision, startMs, "frame", cancelledOrderIds),
					);
		const work = (async () => {
			const [, writeFailure] = await Promise.all([cancelled, written]);
			if (writeFailure === null || frameDecision === null) return;
			if (
				lastFrameRow?.correlationId === frameDecision.lineage.correlation_id
			) {
				lastFrameRow = null;
			}
			eagerFailure ??= writeFailure;
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "frame_decision_write_failed",
					correlation_id: frameDecision.lineage.correlation_id,
					errorCode: errorCode(writeFailure.error),
				},
				"a frame cancel's decision row failed; the session fails safe",
			);
			wake({ reason: "frame_fail_safe", observedAtMs: deps.now() });
		})();
		eagerWork.add(work);
		void work.finally(() => eagerWork.delete(work));
	}

	/**
	 * Wait for every eager cancel and its row; a failed eager row throws so the
	 * drain fails safe (cancel-all + blocked).
	 */
	async function settleEager(): Promise<void> {
		while (eagerWork.size > 0) await Promise.allSettled([...eagerWork]);
		throwEagerFailure();
	}

	function throwEagerFailure(): void {
		if (eagerFailure === null) return;
		const failure = eagerFailure;
		eagerFailure = null;
		throw failure.error;
	}

	/**
	 * Best effort: cancel every owned order at once (each order's cancel is
	 * independent, so none waits behind another's ledger write); failures stay
	 * owned and logged. Returns the number that failed.
	 */
	async function cancelAll(
		reason: LedgerCancelReason,
		context: CancelContext,
	): Promise<number> {
		const results = await Promise.allSettled(
			[...owned].map((order) => cancelOne(order, reason, context)),
		);
		return results.filter((result) => result.status === "rejected").length;
	}

	/** Open ledger rows of this session's identity, across its tokens. */
	async function readOpenRows(claimRecovery = false) {
		const rows: OpenOrderRow[] = [];
		for (const tokenId of deps.tokenIds) {
			const batch = await tenantLedger.findOpenForMarket({
				target_id: deps.targetId,
				market_id: deps.marketId,
				token_id: tokenId,
			});
			for (const row of batch) {
				if (claimRecovery) {
					if (
						row.billing_account_id !== deps.tenant.billing_account_id ||
						row.target_id !== deps.targetId ||
						row.market_id !== deps.marketId ||
						row.token_id !== tokenId ||
						row.mode !== deps.executionMode ||
						!row.client_order_id ||
						row.order_id === ""
					) {
						throw new Error("maker_recovery_identity_mismatch");
					}
					if (row.order_id)
						recovering.set(row.client_order_id, {
							orderId: row.order_id,
							clientOrderId: row.client_order_id,
							tokenId,
							createdAtMs: row.created_at.getTime(),
							...(row.limit_price != null
								? { limitPrice: row.limit_price }
								: {}),
						});
				}
				rows.push(row);
			}
		}
		return rows;
	}

	/**
	 * Warm sessions retain prior orders only after checking venue identity,
	 * accounting and slot metadata. Unknown live submissions block admission.
	 * Cold sessions withdraw orphans before the first decision.
	 */
	async function synchronize(): Promise<void> {
		setState("synchronizing");
		// Warm admission suppresses the ordinary account tick. Each attempt owns
		// a fresh read, with retries paced by the timer even on a busy book.
		try {
			await restorePendingAccounting(deps.adoptRestingOrders === true);
		} catch (error) {
			syncRetryAfterMs = deps.now() + resyncMs;
			throw error;
		}
		const rows = await readOpenRows(deps.adoptRestingOrders);
		if (handingOver) return;
		if (deps.requireAcceptedEntry && !acceptedEntry) {
			// Never manufacture first-batch authority on a warm boot. Preserve
			// uncertain orders for reconciliation without releasing their slots.
			if (rows.length || pendingSettlements.size) {
				syncRetryAfterMs = deps.now() + resyncMs;
				setState("blocked", { reason: "entry_acceptance_unconfirmed" });
			} else {
				stopping = true;
				cancelInterval(resyncTimer);
				pending = null;
				setState("stopped", { reason: "initial_batch_unsent" });
			}
			return;
		}
		const openIds = new Set(rows.map((row) => row.client_order_id));
		for (const id of recovering.keys())
			if (!openIds.has(id)) recovering.delete(id);
		const unknownLive = deps.adoptRestingOrders
			? rows.filter((row) => row.mode === "live" && row.order_id === null)
			: [];
		if (unknownLive.length > 0) {
			// Missing identity cannot prove nonexecution after a dispatch/crash.
			// Leave the reservation intact and retry through the existing timer.
			syncRetryAfterMs = deps.now() + resyncMs;
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "synchronization_deferred",
					reason: "unacknowledged_live_submission",
					unresolved_orders: unknownLive.length,
				},
				"warm synchronization waits for live submission identity",
			);
			setState("blocked");
			return;
		}
		syncRetryAfterMs = 0;
		let cancelled = 0;
		let unacked = 0;
		const adopted: QuoteSessionOrder[] = [];
		owned = adopted;
		const adoptedRows: OpenOrderRow[] = [];
		let settledTerminal = 0;

		const cancelRow = async (row: OpenOrderRow) => {
			if (handingOver || !row.order_id) return;
			await cancelAndSettle(
				{
					orderId: row.order_id,
					clientOrderId: row.client_order_id,
					tokenId: row.token_id ?? "",
					createdAtMs: row.created_at.getTime(),
					...(row.limit_price != null ? { limitPrice: row.limit_price } : {}),
				},
				"quote_session_stopped",
				outsideEvaluation("sync"),
			);
			recovering.delete(row.client_order_id);
			cancelled += 1;
		};

		for (const row of rows) {
			if (handingOver) return;
			if (row.order_id === null) {
				await ledger.markError({
					client_order_id: row.client_order_id,
					error: "quote_session_unacked_at_restart",
				});
				unacked += 1;
				continue;
			}
			if (!deps.adoptRestingOrders) {
				await cancelRow(row);
				continue;
			}
			if (!recoveredFills.has(row.client_order_id)) {
				recoveredFills.set(row.client_order_id, {
					priorShares: row.executed_shares ?? 0,
					checkpoints: [
						{
							shares: row.executed_shares ?? 0,
							costUsdc: row.executed_usdc ?? 0,
							recordedAtMs: deps.now(),
						},
					],
				});
			}
			const target: CancelTarget = {
				orderId: row.order_id,
				clientOrderId: row.client_order_id,
				tokenId: row.token_id ?? "",
				createdAtMs: row.created_at.getTime(),
				...(row.limit_price != null ? { limitPrice: row.limit_price } : {}),
			};
			rememberOrderOrigin(row.client_order_id, row.created_at.getTime());
			deps.onOrderAcknowledged?.(row.client_order_id);
			const readStartedAtMs = deps.now();
			let read: GetOrderResult;
			try {
				read = await deps.venue.getOrder(row.order_id);
			} catch (error) {
				if (isFillAccountingPendingError(error)) {
					const hint = error as {
						orderId?: string;
						venueStatus?: unknown;
						matchedShares?: number;
					};
					if (hint.orderId !== undefined && hint.orderId !== row.order_id)
						throw new CancelFailedError(row.order_id);
					if (isRestingStatus(hint.venueStatus)) {
						await recordRestingObservation(
							target,
							"quote_session_stopped",
							hint.venueStatus,
							hint.matchedShares,
							undefined,
							readStartedAtMs,
						);
						throw new CancelFailedError(row.order_id);
					}
					if (
						hint.venueStatus === "filled" ||
						hint.venueStatus === "canceled"
					) {
						await persistTerminalHint(
							target,
							"quote_session_stopped",
							error,
							readStartedAtMs,
							{ readMs: null, ledgerMs: null },
						);
						recovering.delete(row.client_order_id);
						settledTerminal += 1;
						continue;
					}
				}
				await cancelRow(row);
				continue;
			}
			const recovery = pendingSettlements.get(row.client_order_id);
			if (!("found" in read)) {
				// Absence alone cannot supersede a resting observation or erase a matched floor.
				if (recovery?.confirmedNotResting === false)
					throw new CancelFailedError(row.order_id);
				if (recovery?.marker) {
					recovering.delete(row.client_order_id);
					settledTerminal += 1;
					continue;
				}
				await ledger.markCanceled({
					client_order_id: row.client_order_id,
					reason: "quote_session_stopped",
				});
				if (
					deps.executionMode === "live" &&
					deps.venue.getOrderFillsFromTrades
				) {
					pendingSettlements.set(row.client_order_id, {
						target: {
							orderId: row.order_id,
							clientOrderId: row.client_order_id,
							tokenId: row.token_id ?? "",
							createdAtMs: row.created_at.getTime(),
						},
						reason: "quote_session_stopped",
						kind: "not_found_live",
						knownMatchedPendingFill: false,
						enqueuedAtMs: deps.now(),
						attempts: 0,
					});
				}
				recovering.delete(row.client_order_id);
				settledTerminal += 1;
				continue;
			}
			const receipt = read.found;
			if (receipt.order_id !== row.order_id) {
				await cancelRow(row);
				continue;
			}
			if (!isRestingStatus(receipt.status)) {
				if (recovery?.marker) {
					await persistTerminalHint(
						target,
						"quote_session_stopped",
						{
							orderId: row.order_id,
							venueStatus: receipt.status,
							matchedShares: receipt.total_shares,
						},
						readStartedAtMs,
						{ readMs: null, ledgerMs: null },
					);
				}
				await applyTerminalReceipt(target, receipt, "quote_session_stopped");
				recovering.delete(row.client_order_id);
				settledTerminal += 1;
				continue;
			}
			const tokenId = row.token_id;
			const parsedLevel =
				row.quote_level !== null && row.quote_level !== undefined
					? Number(row.quote_level)
					: Number.NaN;
			const limitPrice = row.limit_price;
			const sizeUsdc = row.size_usdc;
			const validSlot =
				tokenId !== null &&
				deps.tokenIds.includes(tokenId) &&
				Number.isInteger(parsedLevel) &&
				parsedLevel >= 0 &&
				limitPrice !== null &&
				limitPrice !== undefined &&
				Number.isFinite(limitPrice) &&
				limitPrice > 0 &&
				sizeUsdc !== null &&
				sizeUsdc !== undefined &&
				Number.isFinite(sizeUsdc) &&
				sizeUsdc > 0 &&
				!adopted.some(
					(existing) =>
						existing.tokenId === tokenId && existing.level === parsedLevel,
				);
			if (
				!validSlot ||
				tokenId === null ||
				limitPrice === null ||
				sizeUsdc === null ||
				sizeUsdc === undefined
			) {
				await cancelRow(row);
				continue;
			}
			const shares = Number((sizeUsdc / limitPrice).toFixed(6));
			adopted.push({
				clientOrderId: row.client_order_id,
				fillId: row.fill_id ?? "",
				orderId: row.order_id,
				tokenId,
				level: parsedLevel,
				limitPrice,
				shares,
				placedAtMs: row.created_at.getTime(),
			});
			recovering.delete(row.client_order_id);
			adoptedOrderIds.set(row.client_order_id, row.order_id);
			adoptedRows.push(row);
			if (recovery?.marker) {
				await recordRestingObservation(
					target,
					"quote_session_stopped",
					receipt.status,
					receipt.total_shares,
					receipt,
					readStartedAtMs,
				);
			} else if ((receipt.total_shares ?? 0) > 0) {
				await applyReceipt(
					{
						orderId: row.order_id,
						clientOrderId: row.client_order_id,
						tokenId,
					},
					receipt,
					"quote_session_stopped",
					{ readMs: null, ledgerMs: null },
					"sync_read",
				);
			}
		}
		if (stopping) return;
		owned = adopted;
		needsSync = false;
		if (adoptedRows.length > 0) {
			deps.onOrdersAdopted?.(adoptedRows);
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "synchronized",
				orphans_cancelled: cancelled,
				orphans_unacked: unacked,
				orders_adopted: adopted.length,
				settled_terminal: settledTerminal,
			},
			"quote session synchronized with the ledger",
		);
		setState("ready");
		if (deps.adoptRestingOrders && !admitted) {
			// The first exposure snapshot must include all warm receipt writes.
			if (ticking) void ticking.then(() => tick());
			else void tick();
		}
	}

	/**
	 * Drop owned orders the ledger no longer shows open (filled or swept).
	 * RESYNC_DROP_RULE — only orders acknowledged before this read started; one
	 * acknowledged during the read may be missing from it and stays owned.
	 */
	async function resync(): Promise<void> {
		const readStartedAtMs = deps.now();
		const open = new Set(
			(await readOpenRows()).map((row) => row.client_order_id),
		);
		if (stopping || needsSync) return;
		const before = owned.length;
		let keptAckedDuringRead = 0;
		const kept: QuoteSessionOrder[] = [];
		for (const order of owned) {
			if (
				open.has(order.clientOrderId) ||
				pendingSettlements.get(order.clientOrderId)?.confirmedNotResting ===
					false
			) {
				kept.push(order);
			} else if (order.placedAtMs >= readStartedAtMs) {
				keptAckedDuringRead += 1;
				kept.push(order);
			} else {
				cancelCooldown.delete(order.orderId);
			}
		}
		owned = kept;
		if (owned.length !== before || keptAckedDuringRead > 0) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "resynced",
					dropped_orders: before - owned.length,
					kept_acked_during_read: keptAckedDuringRead,
				},
				"quote session dropped orders the ledger no longer shows open",
			);
		}
	}

	/**
	 * READS_OFF_THE_DRAIN — run one resync read beside the drain; a request
	 * while one runs queues exactly one more. Never throws.
	 */
	function requestResync(): Promise<void> {
		if (resyncing) {
			resyncAgain = true;
			return resyncing;
		}
		if (activeEvaluation) activeEvaluation.overlap = true;
		const work = (async () => {
			do {
				resyncAgain = false;
				if (stopping || needsSync) return;
				const resyncStartedAt = deps.now();
				try {
					await resync();
					if (!stopping) evaluationTiming.resync_completed += 1;
				} catch (error) {
					if (!stopping) evaluationTiming.resync_failed += 1;
					log.warn(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "resync_failed",
							errorCode: errorCode(error),
						},
						"quote session resync read failed; owned orders kept until the next read",
					);
				} finally {
					if (!stopping)
						evaluationTiming.resync_max_ms = Math.max(
							evaluationTiming.resync_max_ms,
							deps.now() - resyncStartedAt,
						);
				}
			} while (resyncAgain && !stopping);
		})();
		resyncing = work;
		void work.finally(() => {
			if (resyncing === work) resyncing = null;
		});
		return work;
	}

	/** The account read; true when it landed. Never throws. */
	async function readAccount(): Promise<boolean> {
		if (!deps.refreshAccount) return true;
		if (deps.adoptRestingOrders && needsSync) return false;
		const refresh = deps.refreshAccount;
		accountReadStartedAtMs = deps.now();
		try {
			await ledgerOp("account_read", () => refresh());
			accountSnapshotStartedAtMs = accountReadStartedAtMs;
			accountReadStartedAtMs = null;
			for (const [clientOrderId, recovered] of recoveredFills) {
				recovered.checkpoints = compactCheckpoints(recovered.checkpoints);
				const fill = fills.get(clientOrderId);
				if (fill)
					fills.set(clientOrderId, {
						...fill,
						ledgerCheckpoints: recovered.checkpoints,
					});
			}
			await restorePendingAccounting();
			recoveryReadFailed = false;
			return true;
		} catch (error) {
			accountReadStartedAtMs = null;
			recoveryReadFailed = true;
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "account_read_failed",
					admitted,
					errorCode: errorCode(error),
				},
				admitted
					? "account read failed; decisions use the last read until it is 60 s old"
					: "account read failed; the market waits for its first read",
			);
			return false;
		}
	}

	/**
	 * The resync timer's tick (READS_OFF_THE_DRAIN): the account read and the
	 * open-row resync run beside the drain, then one evaluation is woken. The
	 * first landed account read admits the session (FIRST_READ_ADMITS).
	 */
	function tick(): Promise<void> {
		if (ticking || stopping) return ticking ?? Promise.resolve();
		if (activeEvaluation) activeEvaluation.overlap = true;
		const work = (async () => {
			const [accountRead] = await Promise.all([
				readAccount(),
				requestResync(),
				requestPendingSettlements(),
			]);
			if (stopping) return;
			if (accountRead && !admitted) {
				admitted = true;
				// The first sample's queue starts at admission, not at the
				// session start before the first read and the orphan sync.
				pending = null;
				coalescedWakes = 0;
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "admitted",
					},
					"quote session admitted after its first account read",
				);
			}
			if (admitted || needsSync)
				wake({ reason: "resync", observedAtMs: deps.now() });
		})();
		ticking = work;
		void work.finally(() => {
			if (ticking === work) ticking = null;
		});
		return work;
	}

	/**
	 * Per-evaluation stage timings (ms) carried onto every latency sample. They
	 * exclude the aged-order refresh cancels, which run before the decision;
	 * `stage_queue_ms` absorbs waiting behind them. The account read and the
	 * resync run off the drain (READS_OFF_THE_DRAIN), so no stage waits on them.
	 */
	interface EvaluationTiming {
		placementFailed: boolean;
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
		dispatchFence?: () => boolean,
		planStillCurrent?: () => boolean,
	): Promise<"unsent" | "accepted" | "uncertain"> {
		orderRevision += 1;
		const fillId = `${deps.sessionId}:${order.tokenId}:${order.level}:${orderRevision}`;
		const clientOrderId = clientOrderIdFor(
			deps.tenant.billing_account_id,
			deps.targetId,
			fillId,
		);
		rememberOrderOrigin(clientOrderId, nowMs);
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
				...(order.placementMeta ? { placement_meta: order.placementMeta } : {}),
				...decision.lineage,
			},
		};
		// QUOTE_PENDING_ON_THE_TRADING_POOL — one INSERT, this session's tenant
		// and mode; the evaluation's row and snapshot already committed.
		const insertStartMs = deps.now();
		try {
			await ledger.insertQuotePending({
				billing_account_id: deps.tenant.billing_account_id,
				created_by_user_id: deps.tenant.created_by_user_id,
				target_id: deps.targetId,
				fill_id: fillId,
				observed_at: new Date(nowMs),
				intent,
				mode: deps.executionMode,
			});
		} catch (error) {
			if (error instanceof AlreadyRestingError) {
				void requestResync();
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
				return "unsent";
			}
			throw error;
		}
		if (stopping || (planStillCurrent && !planStillCurrent())) {
			const retirementReason = stopping
				? "quote_session_stopped"
				: "quote_plan_invalidated";
			// Stopped or invalidated while the pending row was written: never dispatch, and never
			// leave an unowned open row behind. The row carries proof it was not sent.
			await ledger.markError({
				client_order_id: clientOrderId,
				error: `${retirementReason}_before_place`,
				non_execution_proof: {
					source: "pre_dispatch_retirement",
					reason: retirementReason,
					observed_at: new Date(deps.now()).toISOString(),
				},
			});
			return "unsent";
		}
		const sentAtMs = deps.now();
		let receipt: OrderReceipt;
		try {
			receipt = await deps.venue.placeOrder(intent, dispatchFence);
		} catch (error) {
			const code = errorCode(error);
			timing.placementFailed = true;
			placeCooldown.set(
				`${order.tokenId}:${order.level}`,
				deps.now() + placeRetryMs,
			);
			// The injected executor emits not_authorized only before submission.
			// Adapter/network errors remain uncertain even if their label looks similar.
			const refusalReason =
				error instanceof Error &&
				error.name === "PolyTradeExecutorError" &&
				"code" in error &&
				error.code === "not_authorized" &&
				"reason" in error &&
				typeof error.reason === "string" &&
				error.reason.length > 0
					? error.reason
					: null;
			await ledger.markError({
				client_order_id: clientOrderId,
				error: code,
				...(refusalReason
					? {
							non_execution_proof: {
								source:
									refusalReason === "dispatch_fence"
										? ("pre_dispatch_retirement" as const)
										: ("executor_authorize_denied" as const),
								reason: refusalReason,
								observed_at: new Date(deps.now()).toISOString(),
							},
						}
					: {}),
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
			return refusalReason ? "unsent" : "uncertain";
		}
		// The order rests once the venue acknowledges it; the ledger receipt
		// write below is bookkeeping, timed separately.
		const venueAckMs = deps.now();
		if (typeof receipt.order_id === "string" && receipt.order_id.length > 0)
			deps.onOrderAcknowledged?.(clientOrderId);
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
		noteFill({ clientOrderId, tokenId: order.tokenId }, receipt, "place_ack");
		try {
			await ledger.markOrderId({
				client_order_id: clientOrderId,
				receipt,
			});
		} catch (error) {
			await withdrawUnrecorded(clientOrderId, receipt, ownedOrder, error);
			return "uncertain";
		}
		markFillRecorded(clientOrderId);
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
		return receipt.order_id && receipt.status !== "error"
			? "accepted"
			: "uncertain";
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
		const retryReceipt = async () => {
			try {
				await ledger.markOrderId({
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
		};
		log.error(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "receipt_write_failed",
				order_id: receipt.order_id,
				token_id: ownedOrder?.tokenId ?? null,
				errorCode: errorCode(error),
			},
			"quote receipt write failed; repairing the order record",
		);
		void requestResync();
		let outcome: CancelOrderOutcome = { status: "unconfirmed" };
		let cancelObservedAtMs = deps.now();
		let cancelAcknowledgedAtMs = cancelObservedAtMs;
		const hasOrderId =
			typeof receipt.order_id === "string" && receipt.order_id.length > 0;
		// The receipt may have committed before its acknowledgement failed.
		// A successor can already own this order. Repair only its ledger identity.
		if (handingOver) return retryReceipt();
		if (hasOrderId) {
			// The withdrawal's ledger work is receipt repair, not a cancel
			// settle: its timing line carries the venue split only.
			const withdrawTarget: CancelTarget = {
				orderId: receipt.order_id,
				clientOrderId,
				tokenId: ownedOrder?.tokenId ?? "",
			};
			const startMs = deps.now();
			cancelObservedAtMs = startMs;
			const noSpan: CancelSpan = { readMs: null, ledgerMs: null };
			try {
				outcome = await deps.venue.cancelOrder(receipt.order_id);
				const ackMs = deps.now();
				cancelAcknowledgedAtMs = ackMs;
				logCancelTiming({
					target: withdrawTarget,
					reason: "quote_receipt_write_failed",
					context: outsideEvaluation("withdraw"),
					startMs,
					venueEndMs: ackMs,
					ackMs,
					endMs: ackMs,
					outcome,
					span: noSpan,
					settled: null,
					// Only an affirmative `canceled` outcome guarantees off-book; otherwise read below.
					mayRest: outcome.status === "canceled" ? false : null,
				});
			} catch (cancelError) {
				const failedAtMs = deps.now();
				logCancelTiming({
					target: withdrawTarget,
					reason: "quote_receipt_write_failed",
					context: outsideEvaluation("withdraw"),
					startMs,
					venueEndMs: failedAtMs,
					ackMs: null,
					endMs: failedAtMs,
					outcome: null,
					span: noSpan,
					settled: false,
					mayRest: true,
				});
				log.error(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "receipt_write_failed_cancel_failed",
						order_id: receipt.order_id,
						errorCode: errorCode(cancelError),
					},
					"quote venue cancel failed after a receipt write failure; the order stays owned",
				);
				return retryReceipt();
			}
		}
		if (hasOrderId && outcome.status !== "canceled") {
			// CANCEL_IS_VENUE_TRUTH — the venue did not confirm the withdrawal:
			// record the order_id when possible, read the order and write what
			// it reports. While it may still rest it stays owned.
			try {
				await ledger.markOrderId({
					client_order_id: clientOrderId,
					receipt,
				});
			} catch {
				// Best effort before settleCancel; settleCancel / resync handles remaining state.
			}
			try {
				await settleCancel(
					{
						orderId: receipt.order_id,
						clientOrderId,
						tokenId: ownedOrder?.tokenId ?? "",
					},
					"quote_receipt_write_failed",
					outcome,
				);
			} catch (settleError) {
				if (settleError instanceof CancelFailedError) return;
				log.error(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "receipt_write_retry_failed",
						order_id: receipt.order_id,
						errorCode: errorCode(settleError),
					},
					"quote receipt still unrecorded; the venue order no longer rests, the row waits for resync",
				);
			}
			return;
		}
		try {
			await ledger.markOrderId({
				client_order_id: clientOrderId,
				receipt,
			});
			const observedAt = new Date(cancelObservedAtMs).toISOString();
			const acknowledgedAt = new Date(cancelAcknowledgedAtMs).toISOString();
			await ledger.markCanceled({
				client_order_id: clientOrderId,
				reason: "quote_receipt_write_failed",
				...(hasOrderId && outcome.status === "canceled"
					? {
							confirmed_cancel: {
								order_id: receipt.order_id,
								observed_at: observedAt,
							},
							...(deps.executionMode
								? {
										maker_cancel_ack: {
											billingAccountId: deps.tenant.billing_account_id,
											mode: deps.executionMode,
											orderId: receipt.order_id,
											observedAt: acknowledgedAt,
										},
									}
								: {}),
						}
					: {}),
			});
			if (ownedOrder) {
				owned = owned.filter((row) => row.clientOrderId !== clientOrderId);
			}
		} catch (retryError) {
			if (
				!(retryError instanceof CancelFailedError) &&
				outcome.status === "canceled" &&
				ownedOrder
			)
				owned = owned.filter((row) => row.clientOrderId !== clientOrderId);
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

	/** The decision row of `decision`; takes the next decision sequence number. */
	function decisionRow(
		decision: QuoteDecision,
		nowMs: number,
		placedOrderCount: number,
	): NonNullable<DecisionBatchRow["decision"]> {
		decisionSeq += 1;
		return {
			target_id: deps.targetId,
			fill_id: `${deps.sessionId}:decision:${decisionSeq}`,
			outcome: placedOrderCount > 0 ? "placed" : "skipped",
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
		};
	}

	/** Write a changed plan's row alone and mark the plan recorded. */
	async function recordChangedRow(
		decision: QuoteDecision,
		nowMs: number,
		timing: EvaluationTiming,
	): Promise<void> {
		const writeStartMs = deps.now();
		await recordDecision(decision, nowMs);
		timing.decisionWriteMs = deps.now() - writeStartMs;
		timing.snapshotPersisted = true;
		lastSignature = decision.signature;
	}

	async function recordDecision(
		decision: QuoteDecision,
		nowMs: number,
		kind: "plan" | "frame" = "plan",
		cancelledOrderIds?: readonly string[],
	): Promise<void> {
		// Frame ticks only cancel; they never place orders, so never stamp "placed".
		const placedOrderCount = kind === "frame" ? 0 : decision.orders.length;
		await writeDecisionRow({
			decision: decisionRow(decision, nowMs, placedOrderCount),
			input_snapshot: decision.inputSnapshot,
		});
		logDecision(decision, kind, cancelledOrderIds);
	}

	/**
	 * An evaluation that places without a changed row still writes its input
	 * snapshot (the pending rows carry its id) before the venue call.
	 */
	async function persistSnapshot(
		decision: QuoteDecision,
		timing: EvaluationTiming,
	): Promise<void> {
		if (timing.snapshotPersisted) return;
		const writeStartMs = deps.now();
		await writeDecisionRow({
			decision: null,
			input_snapshot: decision.inputSnapshot,
		});
		timing.decisionWriteMs += deps.now() - writeStartMs;
		timing.snapshotPersisted = true;
	}

	function logDecision(
		decision: QuoteDecision,
		kind: "plan" | "frame" = "plan",
		cancelledOrderIds?: readonly string[],
	): void {
		if (kind === "frame") {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "frame_cancel",
					reason: decision.reason,
					detail: boundedDetail(decision.detail),
					cancelled_orders:
						cancelledOrderIds ??
						decision.cancellations.map((cancel) => cancel.orderId),
					...decision.lineage,
				},
				"frame cancel decision recorded",
			);
			return;
		}
		const quoting = decision.status !== "blocked" && decision.quoting;
		log.info(
			{
				event: quoting
					? EVENT_NAMES.POLY_QUOTE_SESSION_QUOTE
					: EVENT_NAMES.POLY_QUOTE_SESSION_REFUSAL,
				decision_status: decision.status,
				reason: decision.reason,
				detail: boundedDetail(decision.detail),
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

	type EvaluationOutcome =
		| "pre_decision"
		| "blocked"
		| "no_action"
		| "completed"
		| "error";
	async function evaluate(
		trigger: QuoteTrigger,
		mergedWakes: number,
	): Promise<void> {
		const startMs = deps.now();
		const timing: EvaluationTiming = {
			placementFailed: false,
			queueMs: Math.max(0, startMs - trigger.observedAtMs),
			decideMs: 0,
			decisionWriteMs: 0,
			cancelMs: 0,
			snapshotPersisted: false,
			coalescedWakes: mergedWakes,
		};
		const activity = { overlap: ticking !== null || resyncing !== null };
		activeEvaluation = activity;
		const tracking: { decided: boolean; outcome: EvaluationOutcome } = {
			decided: false,
			outcome: "pre_decision",
		};
		try {
			await evaluateBody(trigger, startMs, timing, tracking);
		} catch (error) {
			tracking.outcome = "error";
			throw error;
		} finally {
			if (activeEvaluation === activity) activeEvaluation = null;
			const stats = evaluationTiming;
			stats.evaluations += 1;
			if (tracking.decided) {
				stats.decide_samples += 1;
				if (timing.decideMs <= 100) stats.decide_le_100_ms += 1;
				else stats.decide_gt_100_ms += 1;
			} else stats.pre_decision += 1;
			if (tracking.outcome === "error") stats.error += 1;
			else if (tracking.outcome === "blocked") stats.blocked += 1;
			else if (tracking.outcome === "no_action") stats.no_action += 1;
			else if (tracking.outcome === "completed") {
				if (timing.placementFailed) stats.placement_failed += 1;
				else stats.completed += 1;
			}
			if (timing.queueMs <= 100) stats.queue_le_100_ms += 1;
			else if (timing.queueMs <= 1000) stats.queue_le_1000_ms += 1;
			else stats.queue_gt_1000_ms += 1;
			stats.queue_max_ms = Math.max(stats.queue_max_ms, timing.queueMs);
			if (activity.overlap) {
				stats.overlap += 1;
				stats.overlap_queue_max_ms = Math.max(
					stats.overlap_queue_max_ms,
					timing.queueMs,
				);
			}
		}
	}

	async function evaluateBody(
		trigger: QuoteTrigger,
		nowMs: number,
		timing: EvaluationTiming,
		tracking: { decided: boolean; outcome: EvaluationOutcome },
	): Promise<void> {
		// Re-place aged orders so a live session never reaches the sweep's age.
		for (const order of [...owned]) {
			if (nowMs - order.placedAtMs >= refreshMs) {
				setState("cancel_pending");
				await cancelOne(order, "quote_replaced", {
					path: "refresh",
					trigger,
					queueMs: timing.queueMs,
					decideMs: null,
					decisionWriteMs: null,
					correlationId: null,
				});
			}
		}
		for (const [key, fill] of fills) {
			if (
				!pendingSettlements.has(key) &&
				nowMs - fill.observedAtMs > fillMemoryMs
			)
				fills.delete(key);
		}
		throwEagerFailure();
		evaluationSeq += 1;
		const fillEpochAtDecide = fillEpoch;
		const accountingRevisionAtDecide = deps.accountingRevision?.();
		const cancelEpochAtDecide = cancelEpoch;
		const decideStartMs = deps.now();
		const decision = await deps.decide({
			nowMs,
			correlationId: `${deps.sessionId}:${evaluationSeq}`,
			trigger,
			ownOrders: [...owned],
			ownFills: [...fills.values()],
		});
		timing.decideMs = deps.now() - decideStartMs;
		tracking.decided = true;
		tracking.outcome =
			decision.status === "blocked"
				? "blocked"
				: decision.orders.length === 0
					? "no_action"
					: "completed";
		// STOP_WINS — a stop that lands during any await of an evaluation ends it
		// before the next action; stopSession then cancels what is owned.
		if (stopping) return;
		reasonCounts[decision.reason] = (reasonCounts[decision.reason] ?? 0) + 1;
		const detail = boundedDetail(decision.detail);
		if (detail !== null) reasonDetails[decision.reason] = detail;
		const bucket = spreadBucket(decision.spreadCents);
		spreadCounts[bucket] = (spreadCounts[bucket] ?? 0) + 1;
		// CANCEL_BEFORE_DECISION_WRITE (story.5036): the venue cancels of this
		// evaluation are dispatched first and the changed decision row is written
		// alongside them, so a stale quote never waits for the decision write.
		// Placements still wait for the row (DECISION_BEFORE_PLACE).
		const recordChanged = async (): Promise<void> => {
			if (decision.signature === lastSignature) return;
			await recordChangedRow(decision, nowMs, timing);
		};
		if (decision.status === "blocked") {
			// FAIL_SAFE: every owned order is withdrawn; the cancels go first.
			const [failed, written] = await Promise.all([
				cancelAll(
					"quote_facts_blocked",
					evaluationContext(
						"blocked",
						trigger,
						timing,
						decision.lineage.correlation_id,
					),
				),
				settledError(recordChanged()),
			]);
			if (written !== null) throw written.error;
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
			const [settled, written] = await Promise.all([
				Promise.allSettled(
					cancels.map((order) =>
						cancelOne(
							order,
							"quote_replaced",
							evaluationContext(
								"replace",
								trigger,
								timing,
								decision.lineage.correlation_id,
							),
						),
					),
				),
				settledError(recordChanged()),
			]);
			timing.cancelMs = deps.now() - cancelStartMs;
			// A failed decision write is not a failed cancel: the drain withdraws
			// every owned order (FAIL_SAFE) and the next evaluation re-writes it.
			if (written !== null) throw written.error;
			const failed = settled.find((result) => result.status === "rejected");
			if (failed && failed.status === "rejected") throw failed.reason;
		} else {
			// DECISION_BEFORE_PLACE: awaits the flush that holds the row.
			await recordChanged();
		}
		// EAGER_CANCEL — placements wait for every eager cancel and its row.
		await settleEager();
		if (stopping) return;
		const fillMoved = fillEpoch !== fillEpochAtDecide;
		const accountingMoved =
			deps.accountingRevision?.() !== accountingRevisionAtDecide;
		if (fillMoved || accountingMoved || cancelEpoch !== cancelEpochAtDecide) {
			// OWN_FILLS_IMMEDIATE / CANCEL_EPOCH — this plan predates a fill a
			// cancel found, or a frame cancel of an order it kept: placing it could
			// re-place that order at the stale price. Re-plan first; the re-plan
			// keeps this trigger's stamp so its latency sample stays honest.
			const reason = fillMoved
				? "own_fill"
				: accountingMoved
					? "accounting_revision"
					: "frame_cancel";
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: fillMoved ? "replan_after_fill" : "replan_after_frame_cancel",
					skipped_placements: decision.orders.length,
				},
				fillMoved
					? "quote cancel found a fill; re-planning before any placement"
					: "a frame cancel landed after this plan; re-planning before any placement",
			);
			if (pending === null || trigger.observedAtMs < pending.observedAtMs) {
				pending = { reason, observedAtMs: trigger.observedAtMs };
			}
			setState(owned.length > 0 ? "resting" : "ready", { reason });
			return;
		}
		const sides = new Set<string>();
		const placements = decision.orders.filter((order) => {
			if (unsafeRecovery()) return false;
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
		if (deps.initialBatch && firstBatch === "uncertain") {
			setState("blocked", { reason: "initial_batch_uncertain" });
			return;
		}
		if (
			deps.initialBatch &&
			firstBatch === "pending" &&
			!deps.initialBatch.allowsDispatch()
		) {
			stopping = true;
			cancelInterval(resyncTimer);
			pending = null;
			setState("stopped", { reason: "initial_batch_expired" });
			return;
		}
		if (placements.length > 0) {
			// The pending rows carry this evaluation's snapshot id.
			await persistSnapshot(decision, timing);
			// STOP_WINS — a stop during the flush places nothing.
			if (stopping) return;
		}
		const initial =
			deps.initialBatch && firstBatch === "pending" && placements.length > 0
				? deps.initialBatch
				: undefined;
		if (initial) firstBatch = "claimed";
		const planStillCurrent = () =>
			!stopping &&
			!unsafeRecovery() &&
			fillEpoch === fillEpochAtDecide &&
			deps.accountingRevision?.() === accountingRevisionAtDecide &&
			cancelEpoch === cancelEpochAtDecide;
		const dispatchFence = () =>
			planStillCurrent() && (!initial || initial.allowsDispatch());
		const placed = await Promise.allSettled(
			placements.map((order) =>
				place(
					order,
					decision,
					trigger,
					nowMs,
					timing,
					dispatchFence,
					planStillCurrent,
				),
			),
		);
		if (initial) {
			if (
				placed.some(
					(result) =>
						result.status === "rejected" || result.value === "uncertain",
				)
			) {
				firstBatch = "uncertain";
			} else if (
				placed.some(
					(result) =>
						result.status === "fulfilled" && result.value === "accepted",
				)
			) {
				firstBatch = "accepted";
			} else {
				stopping = true;
				cancelInterval(resyncTimer);
				pending = null;
				setState("stopped", { reason: "initial_batch_unsent" });
				return;
			}
		}
		const placeFailure = placed.find((result) => result.status === "rejected");
		if (placeFailure && placeFailure.status === "rejected") {
			throw placeFailure.reason;
		}
		setState(
			firstBatch === "uncertain"
				? "blocked"
				: owned.length > 0
					? "resting"
					: "ready",
			{
				reason:
					firstBatch === "uncertain"
						? "initial_batch_uncertain"
						: decision.reason,
			},
		);
	}

	function drain(): Promise<void> {
		if (draining) return draining;
		// SERIAL: yield once before the loop so `draining` is assigned before
		// any evaluation code runs; a wake raised synchronously from inside an
		// evaluation (e.g. a feed callback fired in the same tick) then joins
		// this drain instead of starting a second one.
		draining = (async () => {
			await Promise.resolve();
			// FIRST_READ_ADMITS — a wake before the first account read waits; the
			// restart orphan sync does not.
			while (pending && !stopping && (admitted || needsSync)) {
				const trigger = pending;
				pending = null;
				const mergedWakes = coalescedWakes;
				coalescedWakes = 0;
				try {
					const admittedBefore = admitted;
					if (needsSync) {
						if (deps.now() < syncRetryAfterMs) break;
						await synchronize();
						if (stopping || needsSync) break;
					}
					if (!admitted) {
						// Keep the wake; admission re-stamps it.
						pending ??= trigger;
						break;
					}
					// Admitted during the sync: the admission wake re-stamped the
					// queue, so this older stamp is dropped for it.
					if (!admittedBefore && pending !== null) continue;
					await evaluate(trigger, mergedWakes);
				} catch (error) {
					if (handingOver) break;
					const cancelFailed = error instanceof CancelFailedError;
					log.error(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "evaluation_failed",
							errorCode: cancelFailed ? "cancel_failed" : errorCode(error),
						},
						"quote session evaluation failed; withdrawing owned orders",
					);
					if (!cancelFailed) {
						await cancelAll("quote_facts_blocked", {
							...outsideEvaluation("failure"),
							trigger,
						});
					}
					void requestResync();
					setState(owned.length > 0 ? "cancel_pending" : "blocked");
				}
			}
		})().finally(() => {
			draining = null;
			if (pending && !stopping && admitted) void drain();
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
		// EAGER_CANCEL — a stale bid's venue cancel leaves before the queue.
		if (trigger.reason === "book_change") runFrameCancels(trigger);
		void drain();
	}

	// READS_OFF_THE_DRAIN: the timer runs the reads, then wakes one evaluation.
	const resyncTimer = scheduleInterval(() => {
		if (stopping) return;
		flushEvaluationTiming();
		logReasonSummary();
		void tick();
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
	// FIRST_READ_ADMITS: the first account read starts now, not one period later.
	if (!admitted && !deps.adoptRestingOrders) void tick();

	return {
		wake,
		state: () => state,
		ownOrders: () => [...owned],
		async idle() {
			while (draining) await draining;
		},
		stop(mode: QuoteSessionStopMode = "cancel_orders") {
			stopPromise ??= stopSession(mode);
			return stopPromise;
		},
	};

	async function stopSession(
		mode: QuoteSessionStopMode = "cancel_orders",
	): Promise<void> {
		handingOver = mode === "handover";
		stopping = true;
		immediateSettlements.clear();
		cancelInterval(resyncTimer);
		pending = null;
		while (draining) await draining;
		while (eagerWork.size > 0) await Promise.allSettled([...eagerWork]);
		if (mode === "handover") {
			// The account tick runs outside the drain. A late exposure delta can
			// still enqueue a fill timestamp in the lane's final persistence batch.
			// Owner Off keeps its immediate cancel path.
			await ticking;
			await settling;
			throwEagerFailure();
			for (const entry of pendingSettlements.values()) {
				if (entry.marker && !entry.durable)
					throw new Error("maker_settlement_persist_unconfirmed");
			}
		}
		eagerFailure = null;
		flushEvaluationTiming();
		logReasonSummary();
		if (mode === "handover") {
			const preserved = owned.length;
			owned = [];
			adoptedOrderIds.clear();
			recovering.clear();
			cancelCooldown.clear();
			setState("stopped", {
				cancel_failures: 0,
				orphans_cancelled: 0,
				handover_preserved: preserved,
			});
			return;
		}
		const stoppingIds = new Set(owned.map((order) => order.orderId));
		const outstanding = [...recovering.values()].filter(
			(target) => !stoppingIds.has(target.orderId),
		);
		const [ownedFailures, recovered] = await Promise.all([
			cancelAll("quote_session_stopped", outsideEvaluation("stop")),
			Promise.allSettled(
				outstanding.map((target) =>
					cancelAndSettle(
						target,
						"quote_session_stopped",
						outsideEvaluation("stop"),
					),
				),
			),
		]);
		const failed =
			ownedFailures +
			recovered.filter((result) => result.status === "rejected").length;
		let orphans = recovered.filter(
			(result) => result.status === "fulfilled",
		).length;
		try {
			for (const row of await readOpenRows()) {
				// Only this session's native or adopted rows: an old leader stopping
				// late must never cancel orders placed by a replacement session.
				if (row.order_id === null) continue;
				const isSessionRow =
					Boolean(row.fill_id?.startsWith(`${deps.sessionId}:`)) ||
					adoptedOrderIds.get(row.client_order_id) === row.order_id ||
					recovering.get(row.client_order_id)?.orderId === row.order_id;
				if (!isSessionRow) continue;
				try {
					await cancelAndSettle(
						{
							orderId: row.order_id,
							clientOrderId: row.client_order_id,
							tokenId: row.token_id ?? "",
							createdAtMs: row.created_at.getTime(),
							...(row.limit_price != null
								? { limitPrice: row.limit_price }
								: {}),
						},
						"quote_session_stopped",
						outsideEvaluation("stop"),
					);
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
