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
 *     order. `stop()` cancels native and adopted orders. Only an explicit
 *     leadership handover leaves acknowledged orders with the next owner.
 *   - STOP_WINS — the stop flag is re-checked after the decision, the decision
 *     row, the cancels and each pending-row insert; a stop during any of them
 *     places nothing and leaves no unowned open row.
 *   - OWN_ON_ACK — an acknowledged order is owned before its receipt write;
 *     if that write fails the order is cancelled at the venue, or, when that
 *     cancel fails, stays owned (resting until a price change, the refresh, a
 *     block or stop) with its receipt write retried; never resting unowned.
 *   - POST_ONLY — quote intents carry `placement: "limit"` and never `allow_taker`.
 *   - CANCEL_THEN_TAKE (task.1791071183, maker-light-leg-take) — a decision's
 *     one take is sent only after its cancels resolved, no order is owned, and
 *     no fill or frame cancel moved the epochs; the take intent is built at the
 *     single opt-in site (`./light-leg-take-intent.ts`) and never rests: a
 *     resting receipt is cancelled at once and disables further takes.
 *   - TAKE_RESOLVES_ON_READ — `takeUnresolved` stays true from the take's
 *     pending row until its ledger row is terminal and an account read started
 *     after that write has landed; never by time. A take that ends without a
 *     fill stamps `lastTakeNoFillAtMs`; an uncertain one keeps takes off.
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
	BELOW_MARKET_MIN_CODE,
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
import { finalCancellationObservation } from "./ledger-lifecycle";
import { timedLedgerOp } from "./ledger-timing";
import {
	lightLegTakeIntent,
	type QuoteTakeIntent,
	takeAmountUsdc,
} from "./light-leg-take-intent";
import { retireMergedLotsFifo } from "./merge-lot-reduction";
import { extractVenueFillRole, ownTradesInput } from "./order-ledger";
import {
	AlreadyRestingError,
	type DecisionBatchRow,
	type LedgerCancelReason,
	type LedgerMode,
	type MarketExposureRow,
	type NonExecutionProof,
	type OrderLedger,
	type OrderLedgerAlgorithmInputSnapshot,
	type OrderLedgerAlgorithmLineage,
	type TenantContext,
} from "./order-ledger.types";
import { noteLedgerReadAgeMs, startEventLoopLagProbe } from "./place-timing";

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

/**
 * What the session may still own, read synchronously (bug.5202 slot yield).
 * Every count is "may own": a caller treats any non-zero count, a missing
 * decision or a non-idle state as owning.
 */
export interface QuoteSessionHoldings {
	readonly state: QuoteSessionState;
	/** Acknowledged orders the session believes rest; a failed cancel stays here. */
	readonly ownedOrders: number;
	/** Placements past their pending-row write and not yet acknowledged or refused. */
	readonly placingOrders: number;
	/** Matched or venue-unknown cancels whose fills are not yet in inventory. */
	readonly unsettledOrders: number;
	/** Own fills still held in memory (the exposure read may not show them yet). */
	readonly recentFills: number;
	/** The latest planned decision; null before the first. */
	readonly lastDecision: {
		readonly quoting: boolean;
		readonly reason: string;
	} | null;
}

/** An owned order the venue acknowledged and the session believes rests. */
export interface QuoteSessionOrder {
	readonly placementMeta?: unknown;
	readonly clientOrderId: string;
	readonly fillId: string;
	readonly orderId: string;
	readonly tokenId: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly placedAtMs: number;
	readonly side?: "BUY" | "SELL";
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
	readonly side?: "BUY" | "SELL";
}

export interface QuoteDecisionInput {
	readonly nowMs: number;
	readonly correlationId: string;
	readonly trigger: QuoteTrigger;
	readonly ownOrders: readonly QuoteSessionOrder[];
	/** Fills the session saw itself in the last few minutes (OWN_FILLS_IMMEDIATE). */
	readonly ownFills?: readonly QuoteSessionFill[];
	/** TAKE_RESOLVES_ON_READ — an own take is not yet in a landed account read. */
	readonly takeUnresolved?: boolean;
	/** When the last own take ended without a fill; absent = none this session. */
	readonly lastTakeNoFillAtMs?: number;
}

/** What the per-frame cancel check reads (FRAME_CANCELS): a decision input. */
export type QuoteFrameInput = QuoteDecisionInput;

export interface QuoteOrderIntent {
	readonly placementMeta?: unknown;
	readonly tokenId: string;
	readonly level: number;
	readonly outcome: string;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
	/** Order side; defaults to `"BUY"` when absent. */
	readonly side?: "BUY" | "SELL";
	/** Optional order lineage tag (e.g. `"rewards_maker"` vs `"market_maker"`, task.1791071363). */
	readonly positionBranch?:
		| "market_maker"
		| "market_maker_take"
		| "market_maker_unwind"
		| "rewards_maker"
		| "metar_lock_maker"
		| "metar_lock_diagnostic_cross"
		| "weather_parity_maker"
		| "weather_parity_exit"
		| "macro_parity_maker"
		| "macro_parity_exit"
		| undefined;
	/** Optional ISO expiry timestamp for bounded `findStaleOpen` grace (`rewards_maker`, task.1791071363). */
	readonly endDate?: string | undefined;
}

export interface QuoteCancelDirective {
	readonly orderId: string;
	readonly tokenId: string;
	readonly reason: string;
	/** Rule 6 named it: fair moved within the bid's offset or through it (`eager`). */
	readonly stale?: boolean;
}

/**
 * What a decision row, input snapshot, ledger row or log line carries: the
 * lineage, the stored input snapshot and the run facts. Derived on demand
 * (bug.5283): most evaluations change no plan and place nothing, so no record
 * carries their input snapshot id.
 */
export interface QuoteDecisionCarry {
	readonly lineage: OrderLedgerAlgorithmLineage;
	readonly inputSnapshot: OrderLedgerAlgorithmInputSnapshot;
	/** Per-run observations the input id does not hash; `null` when none. */
	readonly runFacts: unknown;
}

export interface QuoteDecision {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: string;
	/** True when the plan wants resting quotes; false for a refusal or block. */
	readonly quoting: boolean;
	/** Plan identity: an equal signature writes no new decision row. */
	readonly signature: string;
	/** The evaluation's `correlation_id`; every row and log line of it joins on this. */
	readonly correlation_id: string;
	readonly orders: readonly QuoteOrderIntent[];
	readonly cancellations: readonly QuoteCancelDirective[];
	/**
	 * Derive the lineage, input snapshot and run facts. Called at one site per
	 * path, for a record that carries them; it hashes the input, so the session
	 * never calls it for an evaluation that writes nothing. Not memoized.
	 */
	carry(): QuoteDecisionCarry;
	/**
	 * Hash of the resolved entry config the lane started from, stamped on order
	 * rows as `attributes.entry_config_hash` (task.1791071163). Observation only;
	 * absent when the assignment carries none.
	 */
	readonly entryConfigHash?: string;
	/** Planner digest stamped on order rows as `attributes.planner_digest` (bug.5351). */
	readonly plannerDigest?: string;
	/** Decision-row intent body: plan, diagnostics, planner digest. */
	readonly record: Record<string, unknown>;
	/** Bid/ask spread of the first outcome in cents, when its book is known. */
	readonly spreadCents?: number | null;
	/**
	 * Which input or guard decided, e.g. the stale fact and its age. Logged on
	 * the quote/refusal line and the reason summary, cut to 160 characters.
	 */
	readonly detail?: string | null;
	/** At most one fill-or-kill taker BUY (CANCEL_THEN_TAKE); absent = none. */
	readonly takes?: readonly QuoteTakeIntent[];
}

export type { QuoteTakeIntent };

export interface QuoteVenuePort {
	placeOrder(
		intent: OrderIntent,
		dispatchFence?: () => boolean,
	): Promise<OrderReceipt>;
	/** Cancel and report the venue's answer; a returned call is not a cancel. */
	cancelOrder(orderId: string): Promise<CancelOrderOutcome>;
	/** Optional batch cancel via `DELETE /orders`, keyed by exact input order ID. */
	cancelOrders?(
		orderIds: readonly string[],
	): Promise<ReadonlyMap<string, CancelOrderOutcome>>;
	/** Authenticated order read, used when a cancel was not confirmed. */
	getOrder(orderId: string): Promise<GetOrderResult>;
	/** Optional authenticated trade-history fill lookup (`bug.5135`). */
	getOrderFillsFromTrades?(
		orderId: string,
		query: OrderTradeFillsQuery,
	): Promise<OrderTradeFills>;
}

/** Cancellation identity transferred before any fallible session reads. */
export type RetainedOrders = Map<
	string,
	{
		readonly clientOrderId: string;
		readonly tokenId: string;
		readonly createdAtMs: number;
		readonly side?: "BUY" | "SELL";
	}
>;

export interface QuoteSessionDeps {
	/** Optional algorithm id threaded into parameterized maker ledger reads/writes (task.1791071339). */
	readonly algorithmId?: string;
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
		| "findPendingFillMarkers"
		| "isMakerOrderSettled"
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
	/** Exact predecessor order IDs retained during account recovery. */
	readonly adoptRestingOrders?: RetainedOrders;
	/** One immutable authorization shared by all legs of the first batch. */
	readonly initialBatch?: {
		allowsDispatch(): boolean;
		/**
		 * bug.5291: true when the last refusal was a control read that is stale
		 * and nothing else. The session then waits (state `ready`) and asks again
		 * on its next evaluation; it neither stops nor latches the gate.
		 */
		waitsForControl?(): boolean;
		sessionId?: string;
		committed?: Promise<boolean>;
		onAccepted?(): Promise<boolean>;
	};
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
	readonly setInterval?: typeof globalThis.setInterval;
	readonly clearInterval?: typeof globalThis.clearInterval;
}

export interface QuoteSessionHandle {
	wake(trigger: QuoteTrigger): void;
	state(): QuoteSessionState;
	ownOrders(): readonly QuoteSessionOrder[];
	/** Synchronous ownership read; no I/O (bug.5202). */
	holdings(): QuoteSessionHoldings;
	/** Resolves once the drain is idle; for tests and orderly shutdown. */
	idle(): Promise<void>;
	/** bug.5291: the first batch has placed nothing (and holds no claim). */
	firstBatchPending(): boolean;
	/** bug.5294: why the session stopped (self-stop or external stop), or null while live. */
	stopReason?(): string | null;
	stop(mode?: "handover"): Promise<void>;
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

function boundedDetail(detail: string | null | undefined): string | null {
	if (detail === null || detail === undefined || detail.length === 0) {
		return null;
	}
	return detail.slice(0, DETAIL_MAX_CHARS);
}

const MICRO_FLOOR_EPS = 1e-9;
const SELL_SHARE_EPS = 1e-9;

/**
 * IEEE-754-safe micro-USDC floor for post-only SELL `size_usdc` (`task.1791071408`):
 * `5 * 0.57 === 2.8499999999999996`, so naive `Math.floor(x * 1e6) / 1e6` drops
 * to `2.849999` (`4.999998` shares, tripping `belowShareMin`). Adding `1e-9` recovers
 * exact ticks while never exceeding `maxShares + 1e-9`.
 */
export function flooredSellSizeUsdc(
	sellShares: number,
	limitPrice: number,
	maxShares: number,
): number {
	if (
		!Number.isFinite(sellShares) ||
		!Number.isFinite(limitPrice) ||
		!Number.isFinite(maxShares) ||
		sellShares <= 0 ||
		limitPrice <= 0 ||
		maxShares <= 0
	) {
		return 0;
	}
	const rawMicro = sellShares * limitPrice * 1e6;
	const microEps = Math.max(
		MICRO_FLOOR_EPS,
		Math.abs(rawMicro) * Number.EPSILON * 16,
	);
	const micro = Math.floor(rawMicro + microEps);
	if (micro <= 0) return 0;
	let sizeUsdc = micro / 1e6;
	if (sizeUsdc / limitPrice > maxShares + SELL_SHARE_EPS) {
		sizeUsdc = Math.max(0, micro - 1) / 1e6;
	}
	return sizeUsdc;
}

function orderSlotKey(
	tokenId: string,
	level: number,
	side?: "BUY" | "SELL",
): string {
	return side === "SELL" ? `${tokenId}:SELL:${level}` : `${tokenId}:${level}`;
}

/**
 * Overlay the session's own fills on a market-exposure read (OWN_FILLS_IMMEDIATE).
 * A fill whose ledger write had not committed when the read started is not in
 * the read, so BUY fills add shares/cost and SELL fills retire lots FIFO
 * (deduped against `applied_sell_client_order_ids` and clamped `>= 0`).
 * A fill recorded before the read started is already counted. Pure.
 */
export function withSessionFills(
	rows: readonly MarketExposureRow[],
	fills: readonly QuoteSessionFill[],
	targetId: string,
	readStartedAtMs: number,
	options?: { readonly trackSellRetirements?: boolean },
): MarketExposureRow[] {
	const trackSellRetirements = options?.trackSellRetirements === true;
	const out = rows.map((row) => ({
		...row,
		...(row.lots !== undefined ? { lots: [...row.lots] } : {}),
	}));
	const orderedFills = fills.some((fill) => fill.side === "SELL")
		? [...fills].sort(
				(a, b) =>
					a.observedAtMs - b.observedAtMs ||
					(a.clientOrderId < b.clientOrderId
						? -1
						: a.clientOrderId > b.clientOrderId
							? 1
							: 0),
			)
		: fills;
	for (const fill of orderedFills) {
		if (fill.recordedAtMs !== null && fill.recordedAtMs <= readStartedAtMs) {
			continue;
		}
		if (!(fill.shares > 0)) continue;
		const row = out.find(
			(candidate) =>
				candidate.target_id === targetId && candidate.token_id === fill.tokenId,
		);
		if (fill.side === "SELL") {
			if (row?.applied_sell_client_order_ids?.includes(fill.clientOrderId)) {
				continue;
			}
			if (!row || !(row.executed_shares > 0)) {
				if (trackSellRetirements) {
					if (row) {
						row.retired_sell_shares =
							(row.retired_sell_shares ?? 0) + fill.shares;
						if (Number.isFinite(fill.observedAtMs)) {
							row.last_sell_at_ms =
								row.last_sell_at_ms === undefined
									? fill.observedAtMs
									: Math.max(row.last_sell_at_ms, fill.observedAtMs);
						}
					} else {
						out.push({
							target_id: targetId,
							algorithm_id: null,
							token_id: fill.tokenId,
							executed_shares: 0,
							executed_usdc: 0,
							open_orders: 0,
							retired_sell_shares: fill.shares,
							retired_sell_cost_usdc: 0,
							...(Number.isFinite(fill.observedAtMs)
								? { last_sell_at_ms: fill.observedAtMs }
								: {}),
						});
					}
				}
				continue;
			}
			const retireQty = Math.min(fill.shares, row.executed_shares);
			let retiredSharesDelta: number;
			let retiredCostDelta: number;
			if (row.lots !== undefined) {
				const ret = retireMergedLotsFifo(row.lots, retireQty);
				row.lots = ret.remaining;
				retiredSharesDelta =
					ret.retiredShares > SELL_SHARE_EPS ? ret.retiredShares : fill.shares;
				retiredCostDelta = ret.retiredCostUsdc;
				let remShares = 0;
				let remCost = 0;
				for (const lot of ret.remaining) {
					remShares += lot.shares;
					remCost += lot.costUsdc;
				}
				row.executed_shares = remShares <= SELL_SHARE_EPS ? 0 : remShares;
				row.executed_usdc =
					row.executed_shares === 0 || remCost <= SELL_SHARE_EPS ? 0 : remCost;
			} else {
				const retiredCost =
					row.executed_usdc * (retireQty / row.executed_shares);
				retiredSharesDelta = retireQty;
				retiredCostDelta = retiredCost;
				const nextShares = row.executed_shares - retireQty;
				const nextCost = row.executed_usdc - retiredCost;
				row.executed_shares = nextShares <= SELL_SHARE_EPS ? 0 : nextShares;
				row.executed_usdc =
					row.executed_shares === 0 || nextCost <= SELL_SHARE_EPS
						? 0
						: nextCost;
			}
			if (trackSellRetirements) {
				row.retired_sell_shares =
					(row.retired_sell_shares ?? 0) + retiredSharesDelta;
				row.retired_sell_cost_usdc =
					(row.retired_sell_cost_usdc ?? 0) + retiredCostDelta;
				if (Number.isFinite(fill.observedAtMs)) {
					row.last_sell_at_ms =
						row.last_sell_at_ms === undefined
							? fill.observedAtMs
							: Math.max(row.last_sell_at_ms, fill.observedAtMs);
				}
			}
			continue;
		}
		// bug.5273: the overlay fill is one more lot, newest last. A row that holds
		// shares but carries no lots keeps none (the planner then treats the lots as
		// unknown); a new or empty row starts its list.
		const lot = {
			shares: fill.shares,
			costUsdc: fill.costUsdc,
			atMs: fill.recordedAtMs ?? readStartedAtMs,
			clientOrderId: "",
		};
		if (row) {
			const hadShares = row.executed_shares > 0;
			row.executed_shares += fill.shares;
			row.executed_usdc += fill.costUsdc;
			if (row.lots !== undefined) row.lots = [...row.lots, lot];
			else if (!hadShares) row.lots = [lot];
		} else {
			out.push({
				target_id: targetId,
				algorithm_id: null,
				token_id: fill.tokenId,
				executed_shares: fill.shares,
				executed_usdc: fill.costUsdc,
				open_orders: 0,
				lots: [lot],
			});
		}
	}
	return out;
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

/**
 * The injected executor emits not_authorized only before submission.
 * Adapter/network errors remain uncertain even if their label looks similar.
 */
function executorRefusalReason(error: unknown): string | null {
	return error instanceof Error &&
		error.name === "PolyTradeExecutorError" &&
		"code" in error &&
		error.code === "not_authorized" &&
		"reason" in error &&
		typeof error.reason === "string" &&
		error.reason.length > 0
		? error.reason
		: null;
}

/**
 * Affirmative no-order evidence for a failed post-only placement, or null while
 * the outcome stays ambiguous (adapter/network errors never prove anything):
 *  - the injected executor's `not_authorized` is thrown only before submission;
 *  - the adapter's below-floor refusal is thrown before the order is signed or
 *    sent (`BELOW_MARKET_MIN`);
 *  - a post-only cross refusal the venue answered with a 4xx (or a
 *    `ClobRejectionError`) is an explicit rejection. A 5xx or a missing status
 *    could be a transport failure after the order was accepted, so it is not.
 *    The adapter's guarded POST throws a plain Error carrying `details`
 *    (`ClobHttpFailureError`, bug.5246) so its control flow stays unchanged;
 *    its `details.http_status` is the venue's own answer, pinned by
 *    polymarket-clob-guarded-failure.test.ts.
 */
export function placementNoOrderProof(
	error: unknown,
	code: string,
	observedAt: string,
): NonExecutionProof | null {
	if (!(error instanceof Error)) return null;
	const record = error as Error & {
		code?: unknown;
		details?: { http_status?: unknown };
	};
	const refusalReason = executorRefusalReason(error);
	if (refusalReason) {
		return {
			source:
				refusalReason === "dispatch_fence"
					? "pre_dispatch_retirement"
					: "executor_authorize_denied",
			reason: refusalReason,
			observed_at: observedAt,
		};
	}
	if (record.code === BELOW_MARKET_MIN_CODE) {
		return {
			source: "pre_dispatch_retirement",
			reason: "intent_below_market_floor",
			observed_at: observedAt,
		};
	}
	// bug.5320: the paper sidecar refused the maker admission (422) before any
	// order existed. A venue's explicit refusal is a known no-execution.
	if (code === "paper_maker_admission_refused") {
		return {
			source: "venue_explicit_rejection",
			reason: code,
			observed_at: observedAt,
		};
	}
	const status = record.details?.http_status;
	if (
		code === "taker_refused" &&
		(error.name === "ClobRejectionError" ||
			(typeof status === "number" && status >= 400 && status < 500))
	) {
		return {
			source: "venue_explicit_rejection",
			reason: code,
			observed_at: observedAt,
		};
	}
	return null;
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

const SLIMMED_INTENT_TOP_LEVEL_KEYS = new Set([
	"book_quality",
	"code_version",
	"trigger_kind",
	"trigger_reason",
	"trigger_observed_at_ms",
]);

/**
 * Strip verified-unread/duplicated Tier 1 keys when persisting maker
 * `poly_copy_trade_decisions.intent` (task.1791071279). Pure and non-mutating
 * so in-memory reads of `decision.record.plan?.diagnostics.fairA` and tests
 * asserting on `decision.record` stay untouched.
 */
export function slimMakerDecisionRecord(
	record: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (SLIMMED_INTENT_TOP_LEVEL_KEYS.has(key)) continue;
		if (
			key === "plan" &&
			value !== null &&
			typeof value === "object" &&
			!Array.isArray(value)
		) {
			const {
				diagnostics: _diagnostics,
				reason: _reason,
				...slimPlan
			} = value as Record<string, unknown>;
			out.plan = slimPlan;
			continue;
		}
		out[key] = value;
	}
	return out;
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
			token_ids: readonly string[];
		}) => ReturnType<
			ReturnType<typeof deps.ledger.forTenant>["findOpenForMarket"]
		>;
	} = {
		findOpenForMarket: (args) =>
			ledgerOp("find_open_rows", async () => {
				if (findOpenForMakerMarket) {
					return findOpenForMakerMarket({
						billing_account_id: deps.tenant.billing_account_id,
						created_by_user_id: deps.tenant.created_by_user_id,
						...(deps.algorithmId ? { algorithm_id: deps.algorithmId } : {}),
						...args,
					});
				}
				// Test-only RLS fallback: the single-token tenant read, per token.
				fallbackTenantLedger ??= deps.ledger.forTenant(deps.tenant);
				const rows = [];
				for (const tokenId of args.token_ids) {
					rows.push(
						...(await fallbackTenantLedger.findOpenForMarket({
							target_id: args.target_id,
							market_id: args.market_id,
							token_id: tokenId,
						})),
					);
				}
				return rows;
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
		markCanceled: (params) =>
			ledgerOp("mark_canceled", () => deps.ledger.markCanceled(params)),
		updateStatus: (params) =>
			ledgerOp("update_status", () => deps.ledger.updateStatus(params)),
		...(deps.ledger.recordMakerCancelAck
			? {
					recordMakerCancelAck: (opts) => {
						const write = deps.ledger.recordMakerCancelAck;
						if (!write) return Promise.resolve();
						return ledgerOp("record_maker_cancel_ack", () =>
							write({
								...opts,
								...(deps.algorithmId ? { algorithmId: deps.algorithmId } : {}),
							}),
						);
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
	/** Bumped on every new or grown own fill; a change since decide re-plans. */
	let fillEpoch = 0;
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
	 * CANCEL_RETRY_COOLDOWN — order id -> earliest retry time after a cancel
	 * that failed or was refused while the order may still rest. Bounds venue
	 * retries and frame rows during a venue outage or refusal loop.
	 */
	const MAX_CANCEL_RETRY_MS = 30_000;
	const cancelCooldown = new Map<string, number>();
	/** Consecutive unresolved cancel attempts per order id (for backoff). */
	const cancelAttempts = new Map<string, number>();
	/**
	 * Paper order ids whose sidecar read returned permanent `503 feed_gap_unknown`.
	 * They remain owned and reserved ("Unknown is not zero") while the tainted
	 * session stops cleanly without re-querying them.
	 */
	const gapUnknownOrders = new Set<string>();
	const isCancelCoolingDown = (orderId: string, nowMs: number): boolean =>
		(cancelCooldown.get(orderId) ?? 0) > nowMs;
	const recordCancelFailure = (orderId: string): void => {
		const attempts = (cancelAttempts.get(orderId) ?? 0) + 1;
		cancelAttempts.set(orderId, attempts);
		const capMs = Math.max(cancelRetryMs, MAX_CANCEL_RETRY_MS);
		const delayMs = Math.min(
			capMs,
			cancelRetryMs * 2 ** Math.min(attempts - 1, 30),
		);
		cancelCooldown.set(orderId, deps.now() + delayMs);
	};
	const clearCancelBackoff = (orderId: string): void => {
		cancelCooldown.delete(orderId);
		cancelAttempts.delete(orderId);
	};
	/** Pending terminal fill/trade-history reconciliations for matched, `not_found` or confirmed live cancels. */
	const pendingSettlements = new Map<
		string,
		{
			target: CancelTarget;
			reason: LedgerCancelReason;
			kind: "fill_accounting_pending" | "not_found_live" | "cancel_confirmed";
			knownMatchedPendingFill: boolean;
			/** bug.5167 — venue-matched shares known while trade details lag. */
			matchedShares?: number;
			enqueuedAtMs: number;
			attempts: number;
		}
	>();
	/**
	 * Settlements abandoned without a resolved receipt (retry budget spent, or no
	 * trade-history fallback). The reconciler may still promote their fill later,
	 * so the session counts them as owned for its lifetime and is never yielded
	 * as idle (bug.5202 review wia-e822fc01).
	 */
	let abandonedSettlements = 0;
	/** The last frame decision row (written or in flight): one row per plan. */
	let lastFrameRow: { signature: string; correlationId: string } | null = null;
	const scheduleInterval = deps.setInterval ?? globalThis.setInterval;
	const cancelInterval = deps.clearInterval ?? globalThis.clearInterval;

	let firstBatch: "pending" | "claimed" | "accepted" | "uncertain" = "pending";
	let state: QuoteSessionState = "synchronizing";
	let owned: QuoteSessionOrder[] = [];
	/** Placements between their pending-row write and their venue outcome. */
	let placing = 0;
	let lastDecision: QuoteSessionHoldings["lastDecision"] = null;
	let pending: QuoteTrigger | null = null;
	let draining: Promise<void> | null = null;
	let needsSync = true;
	let retrySyncAt = 0;
	/** FIRST_READ_ADMITS: false until the first account read lands. */
	let admitted = deps.refreshAccount === undefined;
	/** The timer's reads in flight; a tick while they run is skipped. */
	let ticking: Promise<void> | null = null;
	/** The resync read in flight, and whether another was asked for meanwhile. */
	let resyncing: Promise<void> | null = null;
	let resyncAgain = false;
	let stopping = false;
	let stopReason: string | null = null;
	let orderRevision = 0;
	/** TAKE_RESOLVES_ON_READ — the last own take until a later read shows it. */
	let take: {
		clientOrderId: string;
		terminalAtMs: number | null;
		uncertain: boolean;
	} | null = null;
	let lastTakeNoFillAtMs: number | undefined;
	/** Start time of the latest account read that landed. */
	let landedReadStartedAtMs = Number.NEGATIVE_INFINITY;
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
		target: {
			clientOrderId: string;
			tokenId: string;
			side?: "BUY" | "SELL";
		},
		receipt: OrderReceipt,
		source: "cancel_read" | "place_ack",
	): boolean {
		const shares = receipt.total_shares ?? 0;
		if (!(shares > 0) || target.tokenId.length === 0) return false;
		const known = fills.get(target.clientOrderId);
		if (known && known.shares >= shares) {
			// bug.5167: equal-share authenticated cost corrects a provisional bound
			// in either direction; an adverse (higher) cost re-plans immediately.
			if (
				known.shares === shares &&
				known.costUsdc !== receipt.filled_size_usdc
			) {
				// For BUY fills a higher authenticated cost is adverse; for SELL fills
				// higher proceeds are favorable, so update cost without flagging adverse.
				const adverse =
					target.side === "SELL"
						? false
						: receipt.filled_size_usdc > known.costUsdc;
				fills.set(target.clientOrderId, {
					...known,
					costUsdc: receipt.filled_size_usdc,
				});
				if (adverse) fillEpoch += 1;
				return adverse;
			}
			return false;
		}
		fillEpoch += 1;
		fills.set(target.clientOrderId, {
			clientOrderId: target.clientOrderId,
			tokenId: target.tokenId,
			shares,
			costUsdc: receipt.filled_size_usdc,
			observedAtMs: deps.now(),
			recordedAtMs: null,
			...(target.side === "SELL" ? { side: "SELL" as const } : {}),
		});
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "own_fill",
				source,
				side: target.side ?? "BUY",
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

	function markFillRecorded(clientOrderId: string, atMs = deps.now()): void {
		const known = fills.get(clientOrderId);
		if (known) fills.set(clientOrderId, { ...known, recordedAtMs: atMs });
	}

	interface CancelTarget {
		readonly orderId: string;
		readonly clientOrderId: string;
		readonly tokenId: string;
		/** Order side when cancelling a live or adopted order. */
		readonly side?: "BUY" | "SELL";
		/** Quote ladder level when cancelling a live session order. */
		readonly level?: number;
		/** Venue ack time of an owned quote; absent for ledger-only rows. */
		readonly placedAtMs?: number;
		/** Creation timestamp of an adopted ledger row for trade-history queries. */
		readonly createdAtMs?: number;
		/** Quote limit price: a BUY cost bound for a provisional fill, never proof. */
		readonly limitPrice?: number;
		/** Quote size: an upper bound on a provisional fill, never proof. */
		readonly shares?: number;
	}

	/**
	 * bug.5167 — protect a venue-matched order before its trades index. Shares
	 * come from the venue's matched quantity (bounded by the quote size); cost is
	 * the validated order limit, the conservative BUY bound. Never ledger-settled.
	 */
	function noteProvisionalFill(
		target: CancelTarget,
		error: unknown,
	): { matched: number; price: number | null } {
		const hint = error as { matchedShares?: unknown; limitPrice?: unknown };
		const matched =
			typeof hint.matchedShares === "number" &&
			Number.isFinite(hint.matchedShares) &&
			hint.matchedShares > 0
				? hint.matchedShares
				: 0;
		if (matched === 0) return { matched: 0, price: null };
		const priceOf = (v: unknown): number | null =>
			typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1 ? v : null;
		const price = priceOf(hint.limitPrice) ?? priceOf(target.limitPrice);
		const shares =
			target.shares !== undefined && target.shares > 0
				? Math.min(matched, target.shares)
				: matched;
		// Without a valid price, cost BUY shares at 1.0 (ceiling) and SELL at 0.0
		// (never 1.0), matching rehydration for a marker without a limit price.
		noteFill(
			target,
			{
				order_id: target.orderId,
				client_order_id: target.clientOrderId,
				status: "partial",
				filled_size_usdc: shares * (price ?? (target.side === "SELL" ? 0 : 1)),
				...(price !== null ? { fill_price: price } : {}),
				total_shares: shares,
				submitted_at: new Date(deps.now()).toISOString(),
			},
			"cancel_read",
		);
		return { matched, price };
	}

	/** bug.5167 — the durable marker for a provisional fill (raise-only in the ledger). */
	function pendingMarker(provisional: {
		matched: number;
		price: number | null;
	}) {
		return provisional.matched > 0
			? {
					pending_fill: {
						matched_shares: provisional.matched,
						limit_price: provisional.price,
						latest_at_ms: deps.now(),
					},
				}
			: {};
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
		readonly eventLoopLagMaxMs?: number | null;
		readonly batchSize?: number;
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
					batch_size: input.batchSize ?? 1,
					event_loop_lag_max_ms: input.eventLoopLagMaxMs ?? null,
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
		const span: CancelSpan = { readMs: null, ledgerMs: null };
		const startMs = deps.now();
		let venueEndMs = startMs;
		let ackMs: number | null = null;
		let outcome: CancelOrderOutcome | null = null;
		let eventLoopLagMaxMs: number | null = null;
		let settled = false;
		let mayRest = false;
		try {
			const lagProbe = startEventLoopLagProbe();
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
			} finally {
				eventLoopLagMaxMs = lagProbe.stop();
			}
			await settleCancel(target, reason, outcome, span);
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
				eventLoopLagMaxMs,
			});
		}
	}

	async function settleCancel(
		target: CancelTarget,
		reason: LedgerCancelReason,
		outcome: CancelOrderOutcome,
		span: CancelSpan = { readMs: null, ledgerMs: null },
	): Promise<void> {
		const release = () => {
			owned = owned.filter((row) => row.orderId !== target.orderId);
		};
		if (outcome.status === "canceled") {
			release();
			const observedAt = new Date(deps.now()).toISOString();
			await timed(span, "ledgerMs", () =>
				ledger.markCanceled({
					client_order_id: target.clientOrderId,
					reason,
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
									observedAt,
								},
							}
						: {}),
				}),
			);
			// bug.5319: a confirmed cancel ends only the unmatched remainder; the
			// venue may have matched part of the order first. Read it once off the
			// cancel path so that fill counts within one tick, not when the
			// reconciler next revisits canceled rows. A paper row already carries
			// its fill in the same cancel write.
			if (deps.executionMode === "live") {
				pendingSettlements.set(target.clientOrderId, {
					target,
					reason,
					kind: "cancel_confirmed",
					knownMatchedPendingFill: false,
					enqueuedAtMs: deps.now(),
					attempts: 0,
				});
			}
			return;
		}
		// Refused (matched or already cancelled) or unknown to the venue: read
		// the order before any terminal write (poly-order-lifecycle).
		const venueReason =
			outcome.status === "not_canceled" ? outcome.reason : null;
		let read: GetOrderResult;
		try {
			read = await timed(span, "readMs", () =>
				deps.venue.getOrder(target.orderId),
			);
		} catch (error) {
			if (
				classifyCancelReadFailure(outcome, error) ===
				"confirmed_not_resting_pending_fill"
			) {
				release();
				const provisional = noteProvisionalFill(target, error);
				const provisionalShares = provisional.matched;
				// Release the open-row slot immediately; bug.5060 lets the upcoming
				// authenticated fill/trade observation promote canceled -> filled/partial.
				await timed(span, "ledgerMs", () =>
					ledger.markCanceled({
						client_order_id: target.clientOrderId,
						reason,
						cancel_pending_fill_accounting: true,
						...pendingMarker(provisional),
					}),
				);
				const levelKey = target.level ?? 0;
				placeCooldown.set(
					orderSlotKey(target.tokenId, levelKey, target.side),
					deps.now() + placeRetryMs,
				);
				pendingSettlements.set(target.clientOrderId, {
					target,
					reason,
					kind: "fill_accounting_pending",
					knownMatchedPendingFill: true,
					...(provisionalShares > 0
						? { matchedShares: provisionalShares }
						: {}),
					enqueuedAtMs: deps.now(),
					attempts: 0,
				});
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
				void requestResync();
				return;
			}
			if (
				deps.executionMode === "paper" &&
				outcome.status === "not_found" &&
				errorCode(error) === "paper_feed_gap_unknown"
			) {
				if (!gapUnknownOrders.has(target.orderId)) {
					gapUnknownOrders.add(target.orderId);
					log.warn(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "cancel_gap_unknown_terminal",
							order_id: target.orderId,
							token_id: target.tokenId,
							venue_outcome: outcome.status,
							not_canceled_reason: venueReason,
							errorCode: errorCode(error),
						},
						"paper order read returned permanent feed_gap_unknown; keeping order owned and stopping session",
					);
				}
				if (!stopping) {
					stopping = true;
					stopReason ??= "paper_feed_gap_unknown";
					cancelInterval(resyncTimer);
					pending = null;
					// Defer stopSession() past drain()'s finally so `while (draining)` cannot deadlock.
					void Promise.resolve().then(() => {
						stopPromise ??= stopSession();
						return stopPromise;
					});
				}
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
			// Unknown to the venue at both calls: nothing rests. Schedule trade-history
			// settlement off the cancel path when live `getOrderFillsFromTrades` is available.
			release();
			await timed(span, "ledgerMs", () =>
				ledger.markCanceled({
					client_order_id: target.clientOrderId,
					reason,
				}),
			);
			if (deps.executionMode === "live" && deps.venue.getOrderFillsFromTrades) {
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
		if (RESTING_STATUSES.has(receipt.status)) {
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
		release();
		await applyOrderReceipt(target, receipt, reason, span);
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

	async function applyOrderReceipt(
		target: CancelTarget,
		receipt: OrderReceipt,
		reason: LedgerCancelReason,
		span: CancelSpan = { readMs: null, ledgerMs: null },
	): Promise<void> {
		noteFill(target, receipt, "cancel_read");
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
				...ownTradesInput(receipt.attributes),
				...(finalObservation
					? { final_order_observation: finalObservation }
					: {}),
				reason,
				hot: true,
			}),
		);
		markFillRecorded(target.clientOrderId);
	}

	/**
	 * bug.5167 — the cheap per-tick exit for a provisional fill. When another
	 * writer (the reconciler) already settled this order in the ledger, the
	 * exposure read counts it, so the overlay must stop. Stamped after the read
	 * returns: only exposure reads started later skip the fill, so the double
	 * count lasts at most one tick and the fill is never dropped from both.
	 * Only the slow paged tape read is throttled, never this check.
	 */
	async function settledInLedger(entry: {
		readonly target: CancelTarget;
		readonly matchedShares?: number;
		readonly attempts: number;
	}): Promise<boolean> {
		const check = deps.ledger.isMakerOrderSettled;
		if (!check || !deps.executionMode) return false;
		try {
			const settled = await ledgerOp("maker_order_settled", () =>
				check.call(deps.ledger, {
					...deps.tenant,
					target_id: deps.targetId,
					market_id: deps.marketId,
					mode: deps.executionMode as LedgerMode,
					order_id: entry.target.orderId,
					...(deps.algorithmId ? { algorithm_id: deps.algorithmId } : {}),
				}),
			);
			if (!settled) return false;
			markFillRecorded(entry.target.clientOrderId, deps.now());
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "pending_fill_settled_in_ledger",
					order_id: entry.target.orderId,
					client_order_id: entry.target.clientOrderId,
					matched_shares: entry.matchedShares,
					attempts: entry.attempts,
				},
				"another writer settled the matched order; the session stops overlaying it",
			);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * bug.5319 — the one off-path read after a confirmed live cancel. A receipt
	 * with shares settles them; a zero-share or unknown order needs no write
	 * (the confirmed cancel is already in the ledger and the reconciler stays
	 * the backstop); a matched order whose trades lag joins the bug.5167
	 * pending-fill path with its provisional floor.
	 */
	async function settleConfirmedCancel(
		key: string,
		entry: NonNullable<ReturnType<typeof pendingSettlements.get>>,
	): Promise<void> {
		let read: GetOrderResult;
		try {
			read = await deps.venue.getOrder(entry.target.orderId);
		} catch (error) {
			if (!isFillAccountingPendingError(error)) throw error;
			const provisional = noteProvisionalFill(entry.target, error);
			entry.kind = "fill_accounting_pending";
			entry.knownMatchedPendingFill = true;
			if (provisional.matched > 0) {
				entry.matchedShares = provisional.matched;
				await ledger.markCanceled({
					client_order_id: entry.target.clientOrderId,
					reason: entry.reason,
					...pendingMarker(provisional),
				});
			}
			return;
		}
		if (!("found" in read) || read.found.order_id !== entry.target.orderId) {
			pendingSettlements.delete(key);
			return;
		}
		const receipt = read.found;
		const filled =
			(receipt.total_shares ?? 0) > 0 || receipt.filled_size_usdc > 0;
		if (!filled) {
			if (!RESTING_STATUSES.has(receipt.status)) pendingSettlements.delete(key);
			return;
		}
		if (RESTING_STATUSES.has(receipt.status)) {
			// Contradicts the confirmed cancel: count the fill, keep reading.
			noteFill(entry.target, receipt, "cancel_read");
			return;
		}
		await applyOrderReceipt(entry.target, receipt, entry.reason);
		pendingSettlements.delete(key);
	}

	async function settlePendingSettlements(): Promise<void> {
		if (pendingSettlements.size === 0 || stopping) return;
		for (const [key, entry] of [...pendingSettlements.entries()]) {
			if (stopping) return;
			if ((entry.matchedShares ?? 0) > 0 && (await settledInLedger(entry))) {
				pendingSettlements.delete(key);
				continue;
			}
			if (entry.attempts >= 10 && (entry.matchedShares ?? 0) > 0) {
				// bug.5167: a known match is never abandoned; poll it slowly. The
				// durable marker keeps the exposure across restart either way.
				entry.attempts += 1;
				if (entry.attempts % 10 !== 0) continue;
			} else if (entry.attempts >= 10) {
				pendingSettlements.delete(key);
				// bug.5319 review wia-8440959d: an unread confirmed cancel holds no
				// known match; dropping it restores the pre-read state (reconciler
				// backstop) instead of keeping the session owned for its lifetime.
				if (entry.kind !== "cancel_confirmed") abandonedSettlements += 1;
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "pending_settlement_dropped",
						order_id: entry.target.orderId,
						client_order_id: entry.target.clientOrderId,
						kind: entry.kind,
						attempts: entry.attempts,
					},
					"quote session stopped polling pending fill settlement after retry budget; reconciler remains backstop",
				);
				continue;
			}
			if (entry.attempts < 10) entry.attempts += 1;
			try {
				if (entry.kind === "cancel_confirmed") {
					await settleConfirmedCancel(key, entry);
					continue;
				}
				let tradesFallback = entry.kind === "not_found_live";
				if (entry.kind === "fill_accounting_pending") {
					let read: GetOrderResult | null = null;
					try {
						read = await deps.venue.getOrder(entry.target.orderId);
					} catch (error) {
						// bug.5167: details still lag; read the trade tape instead of
						// burning the retry budget, and keep the higher matched floor.
						if (
							!isFillAccountingPendingError(error) ||
							deps.executionMode !== "live" ||
							!deps.venue.getOrderFillsFromTrades
						) {
							throw error;
						}
						const provisional = noteProvisionalFill(entry.target, error);
						if (provisional.matched > (entry.matchedShares ?? 0)) {
							entry.matchedShares = provisional.matched;
							await ledger.markCanceled({
								client_order_id: entry.target.clientOrderId,
								reason: entry.reason,
								...pendingMarker(provisional),
							});
						}
						tradesFallback = true;
					}
					if (read === null) {
						// fall through to the trade-history read below
					} else if ("found" in read) {
						const receipt = read.found;
						if (receipt.order_id === entry.target.orderId) {
							if (!RESTING_STATUSES.has(receipt.status)) {
								await applyOrderReceipt(entry.target, receipt, entry.reason);
								pendingSettlements.delete(key);
								continue;
							}
							if (
								receipt.status === "partial" &&
								(receipt.total_shares ?? 0) > 0
							) {
								// Keep the released row terminal-canceled in DB until `getOrder` reaches
								// `filled`/`canceled` so the unique open-slot index is never re-occupied;
								// record fills in-memory immediately via `noteFill`.
								noteFill(entry.target, receipt, "cancel_read");
								continue;
							}
						}
					} else if (
						deps.executionMode === "live" &&
						deps.venue.getOrderFillsFromTrades
					) {
						entry.kind = "not_found_live";
						tradesFallback = true;
					} else {
						pendingSettlements.delete(key);
						abandonedSettlements += 1;
						continue;
					}
				}
				if (tradesFallback && deps.venue.getOrderFillsFromTrades) {
					const originMs = entry.target.placedAtMs ?? entry.target.createdAtMs;
					const fills = await deps.venue.getOrderFillsFromTrades(
						entry.target.orderId,
						{
							market: deps.conditionId,
							...(originMs !== undefined
								? { afterSec: Math.floor(originMs / 1000) - 300 }
								: {}),
						},
					);
					if (fills.orderId !== entry.target.orderId) continue;
					// A subset of an already-matched quantity cannot settle the order:
					// keep protection and retry until the tape is complete.
					const matchedFloor = entry.matchedShares ?? 0;
					const partialTape =
						matchedFloor > 0 &&
						fills.filledShares <
							matchedFloor - Math.max(1e-6, matchedFloor * 1e-9);
					if (partialTape && fills.filledShares > 0) {
						noteFill(
							entry.target,
							{
								order_id: entry.target.orderId,
								client_order_id: entry.target.clientOrderId,
								status: "partial",
								filled_size_usdc: fills.filledUsdc,
								total_shares: fills.filledShares,
								submitted_at: new Date(deps.now()).toISOString(),
							},
							"cancel_read",
						);
					}
					if (fills.filledShares > 0 && !partialTape) {
						const syntheticReceipt: OrderReceipt = {
							order_id: entry.target.orderId,
							client_order_id: entry.target.clientOrderId,
							status: "filled",
							filled_size_usdc: fills.filledUsdc,
							total_shares: fills.filledShares,
							...(fills.fillPrice !== null
								? { fill_price: fills.fillPrice }
								: {}),
							submitted_at: new Date(
								originMs ?? entry.enqueuedAtMs,
							).toISOString(),
							attributes: {
								realizedFillSource: "clob_associated_trades",
								...(fills.executionRole
									? { venueFillRole: fills.executionRole }
									: {}),
								...(fills.trades ? { realizedTrades: fills.trades } : {}),
							},
						};
						noteFill(entry.target, syntheticReceipt, "cancel_read");
						await ledger.updateStatus({
							client_order_id: entry.target.clientOrderId,
							order_id: entry.target.orderId,
							status: "filled",
							filled_size_usdc: fills.filledUsdc,
							...(fills.fillPrice !== null
								? { fill_price: fills.fillPrice }
								: {}),
							total_shares: fills.filledShares,
							realized_fill_source: "clob_associated_trades",
							...(fills.executionRole
								? { venue_fill_role: fills.executionRole }
								: {}),
							...(fills.trades ? { trades: fills.trades } : {}),
							reason: entry.reason,
							hot: true,
						});
						markFillRecorded(entry.target.clientOrderId);
						pendingSettlements.delete(key);
					}
					// ABSENCE_IS_NOT_NONEXECUTION / bug.5135: never write clob_order_trades_zero
					// from quote-session without order-reconciler's closed/open-orders proof.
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
					"quote session deferred fill settlement retry failed; reconciler remains backstop",
				);
			}
		}
	}

	/** One cancel per order at a time: a second caller joins the running one. */
	function cancelOne(
		order: QuoteSessionOrder,
		reason: LedgerCancelReason,
		context: CancelContext,
	): Promise<void> {
		if (gapUnknownOrders.has(order.orderId)) {
			return Promise.reject(new CancelFailedError(order.orderId));
		}
		const running = inflightCancels.get(order.orderId);
		if (running) return running;
		const work = cancelAndSettle(order, reason, context)
			.then(
				() => {
					clearCancelBackoff(order.orderId);
				},
				(error: unknown) => {
					if (error instanceof CancelFailedError) {
						recordCancelFailure(order.orderId);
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

	interface CancelBatchEntry {
		readonly order: QuoteSessionOrder;
		readonly reason: LedgerCancelReason;
		readonly context: CancelContext;
	}

	/**
	 * Cancel a set of orders, batching >= 2 fresh entries through one
	 * `venue.cancelOrders` call when supported (task.1791071295). Preserves
	 * `gapUnknownOrders` rejection, `inflightCancels` joining, in-call dedupe,
	 * and per-order `settleCancel` / `cancel_timing` / backoff semantics.
	 */
	function cancelBatch(entries: readonly CancelBatchEntry[]): Promise<void>[] {
		const promises: Promise<void>[] = [];
		const fresh: CancelBatchEntry[] = [];
		const batchIndex = new Map<string, number>();
		const pendingSlot: Array<{ slot: number; orderId: string }> = [];

		for (const entry of entries) {
			const { orderId } = entry.order;
			if (gapUnknownOrders.has(orderId)) {
				promises.push(Promise.reject(new CancelFailedError(orderId)));
				continue;
			}
			const running = inflightCancels.get(orderId);
			if (running) {
				promises.push(running);
				continue;
			}
			if (batchIndex.has(orderId)) {
				pendingSlot.push({ slot: promises.length, orderId });
				promises.push(Promise.resolve());
				continue;
			}
			batchIndex.set(orderId, fresh.length);
			pendingSlot.push({ slot: promises.length, orderId });
			fresh.push(entry);
			promises.push(Promise.resolve());
		}

		if (fresh.length === 0) return promises;

		const workByOrderId = new Map<string, Promise<void>>();
		if (fresh.length === 1 || !deps.venue.cancelOrders) {
			for (const entry of fresh) {
				workByOrderId.set(
					entry.order.orderId,
					cancelOne(entry.order, entry.reason, entry.context),
				);
			}
		} else {
			const batchCancel = deps.venue.cancelOrders.bind(deps.venue);
			const batchSize = fresh.length;
			const startMs = deps.now();
			const batchPromise = (async () => {
				const lagProbe = startEventLoopLagProbe();
				let lagStopped = false;
				const stopLag = () => {
					if (lagStopped) return null;
					lagStopped = true;
					return lagProbe.stop();
				};
				try {
					const outcomes = await batchCancel(
						fresh.map((entry) => entry.order.orderId),
					);
					const ackMs = deps.now();
					return {
						ok: true as const,
						outcomes,
						ackMs,
						venueEndMs: ackMs,
						eventLoopLagMaxMs: stopLag(),
					};
				} catch (error) {
					return {
						ok: false as const,
						error,
						venueEndMs: deps.now(),
						eventLoopLagMaxMs: stopLag(),
					};
				} finally {
					stopLag();
				}
			})();

			for (const entry of fresh) {
				const { order, reason, context } = entry;
				const work = (async () => {
					const span: CancelSpan = { readMs: null, ledgerMs: null };
					let venueEndMs = startMs;
					let ackMs: number | null = null;
					let outcome: CancelOrderOutcome | null = null;
					let eventLoopLagMaxMs: number | null = null;
					let settled = false;
					let mayRest = false;
					try {
						const res = await batchPromise;
						venueEndMs = res.venueEndMs;
						eventLoopLagMaxMs = res.eventLoopLagMaxMs;
						if (!res.ok) {
							log.warn(
								{
									event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
									phase: "cancel_failed",
									order_id: order.orderId,
									token_id: order.tokenId,
									errorCode: errorCode(res.error),
								},
								"quote cancel failed; order stays owned",
							);
							throw new CancelFailedError(order.orderId);
						}
						ackMs = res.ackMs;
						outcome = res.outcomes.get(order.orderId) ?? {
							status: "unconfirmed",
						};
						await settleCancel(order, reason, outcome, span);
						settled = true;
						clearCancelBackoff(order.orderId);
					} catch (error) {
						mayRest = error instanceof CancelFailedError;
						if (mayRest) {
							recordCancelFailure(order.orderId);
						}
						throw error;
					} finally {
						logCancelTiming({
							target: order,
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
							eventLoopLagMaxMs,
							batchSize,
						});
					}
				})();
				const registered = work.finally(() => {
					if (inflightCancels.get(order.orderId) === registered) {
						inflightCancels.delete(order.orderId);
					}
				});
				inflightCancels.set(order.orderId, registered);
				workByOrderId.set(order.orderId, registered);
			}
		}

		for (const { slot, orderId } of pendingSlot) {
			const work = workByOrderId.get(orderId);
			if (work) promises[slot] = work;
		}
		return promises;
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
		if (!deps.frameCancels || stopping || needsSync) return;
		const startMs = deps.now();
		const candidates = owned.filter(
			(order) =>
				!inflightCancels.has(order.orderId) &&
				!gapUnknownOrders.has(order.orderId) &&
				!isCancelCoolingDown(order.orderId, startMs),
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
				// The frame plan must see the same take facts as the evaluation,
				// or a paused or unresolved take re-plans cancel-all every frame.
				takeUnresolved: takeUnresolved(),
				...(lastTakeNoFillAtMs !== undefined ? { lastTakeNoFillAtMs } : {}),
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
		const frameEntries: CancelBatchEntry[] = [];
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
			const correlationId = reuseRow?.correlationId ?? decision.correlation_id;
			if (decision.status === "blocked") {
				// FAIL_SAFE — a blocked plan withdraws every owned order.
				for (const order of candidates) {
					named.add(order.orderId);
					frameEntries.push({
						order,
						reason: "quote_facts_blocked",
						context: contextFor("blocked", correlationId),
					});
				}
			} else {
				for (const directive of decision.cancellations) {
					const order = candidates.find(
						(row) => row.orderId === directive.orderId,
					);
					if (!order || named.has(order.orderId)) continue;
					named.add(order.orderId);
					const stale = directive.stale === true;
					frameEntries.push({
						order,
						reason: stale ? "quote_stale" : "quote_replaced",
						context: contextFor(stale ? "eager" : "replace", correlationId),
					});
				}
			}
		}
		// Aged quotes are re-placed before the sweep's age, also without the queue.
		for (const order of candidates) {
			if (named.has(order.orderId)) continue;
			if (startMs - order.placedAtMs < refreshMs) continue;
			named.add(order.orderId);
			frameEntries.push({
				order,
				reason: "quote_replaced",
				context: contextFor("refresh", null),
			});
		}
		if (frameEntries.length === 0) return;
		// A queued plan decided before these cancels must re-plan (CANCEL_EPOCH).
		cancelEpoch += 1;
		const cancelled = Promise.allSettled(cancelBatch(frameEntries));
		const frameDecision =
			decision !== null && named.size > 0 && reuseRow === null
				? decision
				: null;
		if (frameDecision !== null) {
			lastFrameRow = {
				signature: frameDecision.signature,
				correlationId: frameDecision.correlation_id,
			};
		}
		const cancelledOrderIds = [...named];
		const written =
			frameDecision === null
				? Promise.resolve(null)
				: // carry() runs inside the write wrapper, after the cancels left: a
					// throw is a row-write failure and takes the fail-safe below.
					settledError(
						(async () =>
							recordDecision(
								frameDecision,
								frameDecision.carry(),
								startMs,
								"frame",
								cancelledOrderIds,
							))(),
					);
		const work = (async () => {
			const [, writeFailure] = await Promise.all([cancelled, written]);
			if (writeFailure === null || frameDecision === null) return;
			if (lastFrameRow?.correlationId === frameDecision.correlation_id) {
				lastFrameRow = null;
			}
			eagerFailure ??= writeFailure;
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "frame_decision_write_failed",
					correlation_id: frameDecision.correlation_id,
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
		options?: { readonly respectCooldown?: boolean },
	): Promise<number> {
		const nowMs = deps.now();
		const respectCooldown = options?.respectCooldown ?? false;
		let skipped = 0;
		const targets: QuoteSessionOrder[] = [];
		for (const order of owned) {
			if (
				gapUnknownOrders.has(order.orderId) ||
				(respectCooldown && isCancelCoolingDown(order.orderId, nowMs))
			) {
				skipped += 1;
				continue;
			}
			targets.push(order);
		}
		const results = await Promise.allSettled(
			cancelBatch(targets.map((order) => ({ order, reason, context }))),
		);
		return (
			skipped + results.filter((result) => result.status === "rejected").length
		);
	}

	/**
	 * Open ledger rows of this session's identity, across its tokens, in one
	 * statement (bug.5264). Row order is unspecified, as it always was.
	 */
	function readOpenRows() {
		return tenantLedger.findOpenForMarket({
			target_id: deps.targetId,
			market_id: deps.marketId,
			token_ids: deps.tokenIds,
		});
	}

	/**
	 * bug.5167 — restore matched-but-untraded orders from their durable marker so
	 * a restarted or taking-over session counts them and keeps settling them.
	 * The pause clock restarts from the original observation, not from now.
	 */
	async function rehydratePendingFills(): Promise<void> {
		if (!deps.ledger.findPendingFillMarkers || !deps.executionMode) return;
		const markers = await ledgerOp("find_pending_fill_markers", () =>
			// biome-ignore lint/style/noNonNullAssertion: guarded above
			deps.ledger.findPendingFillMarkers!({
				billing_account_id: deps.tenant.billing_account_id,
				created_by_user_id: deps.tenant.created_by_user_id,
				target_id: deps.targetId,
				market_id: deps.marketId,
				mode: deps.executionMode as LedgerMode,
				...(deps.algorithmId ? { algorithm_id: deps.algorithmId } : {}),
			}),
		);
		for (const m of markers) {
			if (!deps.tokenIds.includes(m.token_id)) continue;
			const markerSide: "BUY" | "SELL" = m.side === "SELL" ? "SELL" : "BUY";
			const known = fills.get(m.client_order_id);
			if (!known || known.shares < m.matched_shares) {
				fillEpoch += 1;
				fills.set(m.client_order_id, {
					clientOrderId: m.client_order_id,
					tokenId: m.token_id,
					shares: m.matched_shares,
					costUsdc:
						m.matched_shares *
						(m.limit_price ?? (markerSide === "SELL" ? 0 : 1)),
					observedAtMs: m.latest_at_ms,
					recordedAtMs: null,
					...(markerSide === "SELL" ? { side: "SELL" as const } : {}),
				});
			}
			if (!pendingSettlements.has(m.client_order_id)) {
				pendingSettlements.set(m.client_order_id, {
					target: {
						orderId: m.order_id,
						clientOrderId: m.client_order_id,
						tokenId: m.token_id,
						createdAtMs: m.created_at_ms,
						...(markerSide === "SELL" ? { side: "SELL" as const } : {}),
					},
					reason: "quote_session_stopped",
					kind: "fill_accounting_pending",
					knownMatchedPendingFill: true,
					matchedShares: m.matched_shares,
					enqueuedAtMs: deps.now(),
					attempts: 0,
				});
			}
		}
	}

	/** Recheck each retained identity and receipt before the first plan. */
	async function synchronize(): Promise<void> {
		setState("synchronizing");
		const rows = await readOpenRows().catch(async (error) => {
			// A failed token lookup cannot relinquish verified account orders.
			// Retain the block even after a successful cancellation.
			await Promise.allSettled(
				Array.from(deps.adoptRestingOrders ?? [], ([orderId, target]) =>
					cancelAndSettle(
						{ orderId, ...target },
						"quote_session_stopped",
						outsideEvaluation("sync"),
					),
				),
			);
			throw error;
		});
		let cancelled = 0;
		let unacked = 0;
		const adopted: QuoteSessionOrder[] = [];
		const retained = deps.adoptRestingOrders;
		let failure: unknown;
		for (const row of rows) {
			try {
				if (retained && row.mode !== deps.executionMode)
					throw new Error("order_mode_mismatch");
				if (row.order_id === null) {
					if (deps.executionMode === "live")
						throw new Error("live_order_unacknowledged");
					await ledger.markError({
						client_order_id: row.client_order_id,
						error: "quote_session_unacked_at_restart",
					});
					unacked += 1;
					continue;
				}
				const rowSide: "BUY" | "SELL" = row.side === "SELL" ? "SELL" : "BUY";
				if (retained?.has(row.order_id)) {
					const target = {
						orderId: row.order_id,
						clientOrderId: row.client_order_id,
						tokenId: row.token_id ?? "",
						createdAtMs: row.created_at.getTime(),
						...(rowSide === "SELL" ? { side: "SELL" as const } : {}),
					};
					let result: GetOrderResult;
					try {
						result = await deps.venue.getOrder(target.orderId);
						if ("found" in result && result.found.order_id !== target.orderId)
							throw new Error("retained_identity_mismatch");
					} catch (error) {
						// Account recovery already matched this exact ID. It can still
						// trade while receipt reads fail. Withdraw only that ID and
						// keep placement blocked until the ledger proves settlement.
						await cancelAndSettle(
							target,
							"quote_session_stopped",
							outsideEvaluation("sync"),
						);
						throw error;
					}
					if (!("found" in result)) {
						if (deps.executionMode === "paper")
							throw new Error("paper_order_unresolved");
						await ledger.markCanceled({
							client_order_id: row.client_order_id,
							reason: "quote_session_stopped",
						});
						pendingSettlements.set(row.client_order_id, {
							target,
							reason: "quote_session_stopped",
							kind: "not_found_live",
							knownMatchedPendingFill: false,
							enqueuedAtMs: deps.now(),
							attempts: 0,
						});
						// The wallet just listed this ID. Do not send a replacement on a contradictory read.
						throw new Error("retained_order_unresolved");
					}
					const receipt = result.found;
					if (receipt.status === "canceled" || receipt.status === "filled") {
						await applyOrderReceipt(target, receipt, "quote_session_stopped");
						continue;
					}
					if (
						receipt.status === "partial" ||
						receipt.filled_size_usdc > 0 ||
						(receipt.total_shares ?? 0) > 0
					) {
						// A fill can land after the wallet snapshot. Persist its
						// evidence before cancelling the remainder. Even a failed
						// ledger write must not leave the bid unattended.
						try {
							await applyOrderReceipt(target, receipt, "quote_session_stopped");
						} finally {
							await cancelAndSettle(
								target,
								"quote_session_stopped",
								outsideEvaluation("sync"),
							);
						}
						cancelled++;
						continue;
					}
					const price = row.limit_price ?? 0,
						level = row.quote_level ?? -1,
						shares = Number(((row.size_usdc ?? 0) / price).toFixed(8));
					if (
						receipt.status === "open" &&
						receipt.filled_size_usdc === 0 &&
						(receipt.total_shares ?? 0) === 0 &&
						row.fill_id &&
						row.token_id &&
						deps.tokenIds.includes(row.token_id) &&
						Number.isSafeInteger(level) &&
						level >= 0 &&
						price > 0 &&
						price < 1 &&
						Number.isFinite(shares) &&
						shares > 0 &&
						!adopted.some(
							(o) =>
								o.tokenId === row.token_id &&
								o.level === level &&
								(o.side ?? "BUY") === rowSide,
						)
					) {
						adopted.push({
							...target,
							fillId: row.fill_id,
							level,
							limitPrice: price,
							shares,
							placedAtMs: target.createdAtMs,
							placementMeta: row.placement_meta,
							...(rowSide === "SELL" ? { side: "SELL" as const } : {}),
						});
						continue;
					}
				}
				await cancelAndSettle(
					{
						orderId: row.order_id,
						clientOrderId: row.client_order_id,
						tokenId: row.token_id ?? "",
						createdAtMs: row.created_at.getTime(),
						...(rowSide === "SELL" ? { side: "SELL" as const } : {}),
					},
					"quote_session_stopped",
					outsideEvaluation("sync"),
				);
				cancelled += 1;
			} catch (error) {
				if (!retained) throw error;
				// Visit every sibling regardless of read order. Never abandon a
				// verified resting order because another receipt is unresolved.
				failure ??= error ?? new Error("retained_order_unresolved");
			}
		}
		for (const order of adopted)
			if (!owned.some((o) => o.orderId === order.orderId)) owned.push(order);
		if (failure !== undefined) throw failure;
		if (retained) {
			// A retained ID must either rest under this session or have
			// durable finality. A cancellation acknowledgement is insufficient.
			let settled = false;
			for (const order_id of retained.keys()) {
				if (adopted.some((order) => order.orderId === order_id)) continue;
				if (
					!(await deps.ledger.isMakerOrderSettled?.({
						...deps.tenant,
						target_id: deps.targetId,
						market_id: deps.marketId,
						mode: deps.executionMode,
						order_id,
						...(deps.algorithmId ? { algorithm_id: deps.algorithmId } : {}),
					}))
				)
					throw new Error("retained_order_unresolved");
				settled = true;
			}
			if (!admitted) {
				await ticking;
				if (!admitted) throw new Error("inventory_unavailable");
			}
			if (settled) {
				// Join any read started before the settlement, then fetch new inventory.
				await ticking;
				if (!(await readAccount())) throw new Error("inventory_unavailable");
				// This snapshot includes every settled receipt. Replaying a
				// cumulative fill as a new session delta would restart its pause.
				if (deps.refreshAccount) fills.clear();
			}
		}
		await rehydratePendingFills();
		owned = adopted;
		needsSync = false;
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "synchronized",
				adopted_order_ids: adopted.map((o) => o.orderId),
				orphans_cancelled: cancelled,
				orphans_unacked: unacked,
			},
			"quote session synchronized with the ledger",
		);
		setState("ready");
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
		owned = owned.filter((order) => {
			if (open.has(order.clientOrderId)) return true;
			if (order.placedAtMs >= readStartedAtMs) {
				keptAckedDuringRead += 1;
				return true;
			}
			return false;
		});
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
		const refresh = deps.refreshAccount;
		const startedAtMs = deps.now();
		try {
			await ledgerOp("account_read", () => refresh());
			landedReadStartedAtMs = Math.max(landedReadStartedAtMs, startedAtMs);
			return true;
		} catch (error) {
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
				settlePendingSettlements(),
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
			if (admitted) wake({ reason: "resync", observedAtMs: deps.now() });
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

	/** Counts the placement in `placing` until its outcome settles (bug.5202). */
	async function place(
		order: QuoteOrderIntent,
		decision: QuoteDecision,
		carried: QuoteDecisionCarry,
		trigger: QuoteTrigger,
		nowMs: number,
		timing: EvaluationTiming,
		dispatchFence?: () => boolean,
	): Promise<
		"unsent" | "fence_refused" | "refused" | "accepted" | "uncertain"
	> {
		placing += 1;
		try {
			return await placeCounted(
				order,
				decision,
				carried,
				trigger,
				nowMs,
				timing,
				dispatchFence,
			);
		} finally {
			placing -= 1;
		}
	}

	async function placeCounted(
		order: QuoteOrderIntent,
		decision: QuoteDecision,
		carried: QuoteDecisionCarry,
		trigger: QuoteTrigger,
		nowMs: number,
		timing: EvaluationTiming,
		dispatchFence?: () => boolean,
	): Promise<
		"unsent" | "fence_refused" | "refused" | "accepted" | "uncertain"
	> {
		const orderSide: "BUY" | "SELL" = order.side ?? "BUY";
		const effectiveSizeUsdc =
			orderSide === "SELL"
				? flooredSellSizeUsdc(order.shares, order.limitPrice, order.shares)
				: order.sizeUsdc;
		if (orderSide === "SELL" && !(effectiveSizeUsdc > 0)) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "sell_unwind_below_floor",
					token_id: order.tokenId,
					quote_level: order.level,
					limit_price: order.limitPrice,
					shares: order.shares,
				},
				"sell unwind order floored to zero usdc; skipping placement",
			);
			return "unsent";
		}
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
			side: orderSide,
			size_usdc: effectiveSizeUsdc,
			limit_price: order.limitPrice,
			client_order_id: clientOrderId,
			attributes: {
				token_id: order.tokenId,
				condition_id: deps.conditionId,
				placement: "limit",
				orderType: "GTC",
				quote_level: String(order.level),
				placement_meta: order.placementMeta,
				...carried.lineage,
				...(orderSide === "SELL" ? { post_only: true } : {}),
				...(order.positionBranch
					? { position_branch: order.positionBranch }
					: {}),
				...(order.endDate ? { end_date: order.endDate } : {}),
				...(decision.entryConfigHash
					? { entry_config_hash: decision.entryConfigHash }
					: {}),
				...(decision.plannerDigest
					? { planner_digest: decision.plannerDigest }
					: {}),
			},
		};
		// bug.5301: the place_timing line reads the age of the account read this plan used.
		noteLedgerReadAgeMs(intent, nowMs - landedReadStartedAtMs);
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
					orderSlotKey(order.tokenId, order.level, orderSide),
					deps.now() + placeRetryMs,
				);
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "slot_occupied",
						...(orderSide === "SELL" ? { side: "SELL" } : {}),
						token_id: order.tokenId,
						quote_level: order.level,
					},
					"quote slot already holds an open ledger row; resyncing",
				);
				return "unsent";
			}
			throw error;
		}
		if (stopping) {
			// Stopped while the pending row was written: never dispatch, and never
			// leave an unowned open row behind. The row carries proof it was not sent.
			await ledger.markError({
				client_order_id: clientOrderId,
				error: "quote_session_stopped_before_place",
				non_execution_proof: {
					source: "pre_dispatch_retirement",
					reason: "quote_session_stopped",
					observed_at: new Date(deps.now()).toISOString(),
				},
			});
			return "unsent";
		}
		// Match synchronize's `size_usdc / limit_price` share representation so
		// post-restart adoption never triggers cancel-replace churn on SELL orders.
		const restingShares =
			orderSide === "SELL"
				? Number((effectiveSizeUsdc / order.limitPrice).toFixed(8))
				: order.shares;
		const sentAtMs = deps.now();
		let receipt: OrderReceipt;
		try {
			receipt = await deps.venue.placeOrder(intent, dispatchFence);
		} catch (error) {
			const code = errorCode(error);
			timing.placementFailed = true;
			placeCooldown.set(
				orderSlotKey(order.tokenId, order.level, orderSide),
				deps.now() + placeRetryMs,
			);
			const refusalReason = executorRefusalReason(error);
			const venueRefused = code === "paper_maker_admission_refused";
			const proof = placementNoOrderProof(
				error,
				code,
				new Date(deps.now()).toISOString(),
			);
			await ledger.markError({
				client_order_id: clientOrderId,
				error: code,
				...(proof ? { non_execution_proof: proof } : {}),
			});
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "place_failed",
					...(orderSide === "SELL" ? { side: "SELL" } : {}),
					token_id: order.tokenId,
					quote_level: order.level,
					limit_price: order.limitPrice,
					shares: restingShares,
					size_usdc: effectiveSizeUsdc,
					errorCode: code,
				},
				"quote placement failed",
			);
			// bug.5291: a dispatch refusal that the control runtime tagged as a stale
			// read, and nothing else, placed nothing and may be retried.
			if (
				refusalReason === "dispatch_fence" &&
				(error as { fenceCause?: unknown }).fenceCause === "control_stale"
			)
				return "fence_refused";
			// Nothing was placed and the per-side cooldown holds the retry.
			if (venueRefused) return "refused";
			return refusalReason ? "unsent" : "uncertain";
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
					shares: restingShares,
					placedAtMs: venueAckMs,
					placementMeta: order.placementMeta,
					...(orderSide === "SELL" ? { side: "SELL" as const } : {}),
				}
			: null;
		if (ownedOrder) owned.push(ownedOrder);
		noteFill(
			{
				clientOrderId,
				tokenId: order.tokenId,
				...(orderSide === "SELL" ? { side: "SELL" as const } : {}),
			},
			receipt,
			"place_ack",
		);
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
				...(orderSide === "SELL" ? { side: "SELL" } : {}),
				token_id: order.tokenId,
				quote_level: order.level,
				limit_price: order.limitPrice,
				shares: restingShares,
				size_usdc: effectiveSizeUsdc,
				venue_status: receipt.status,
				rests,
				correlation_id: decision.correlation_id,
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
		void requestResync();
		let outcome: CancelOrderOutcome = { status: "unconfirmed" };
		const hasOrderId =
			typeof receipt.order_id === "string" && receipt.order_id.length > 0;
		if (hasOrderId) {
			// The withdrawal's ledger work is receipt repair, not a cancel
			// settle: its timing line carries the venue split only.
			const withdrawTarget: CancelTarget = {
				orderId: receipt.order_id,
				clientOrderId,
				tokenId: ownedOrder?.tokenId ?? "",
			};
			const startMs = deps.now();
			const noSpan: CancelSpan = { readMs: null, ledgerMs: null };
			try {
				outcome = await deps.venue.cancelOrder(receipt.order_id);
				const ackMs = deps.now();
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
				return;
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
		if (ownedOrder) {
			owned = owned.filter((row) => row.clientOrderId !== clientOrderId);
		}
		try {
			await ledger.markOrderId({
				client_order_id: clientOrderId,
				receipt,
			});
			const observedAt = new Date(deps.now()).toISOString();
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
											observedAt,
										},
									}
								: {}),
						}
					: {}),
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

	/**
	 * The orders of `decision` this session will send:
	 * one per side, none on a side `rows` already rests on, none on a side in its
	 * placement cooldown. The decision row's `placed` stamp and the placement
	 * loop both read it, so a row never says `placed` for an order that is dropped.
	 */
	function plannedPlacements(
		decision: QuoteDecision,
		rows: readonly QuoteSessionOrder[],
		nowMs: number,
	): QuoteDecision["orders"] {
		const slots = new Set<string>();
		return decision.orders.filter((order) => {
			const slot = orderSlotKey(order.tokenId, order.level, order.side);
			if (slots.has(slot)) return false;
			slots.add(slot);
			const orderSide = order.side ?? "BUY";
			if (
				rows.some(
					(row) =>
						row.tokenId === order.tokenId &&
						row.level === order.level &&
						(row.side ?? "BUY") === orderSide,
				)
			) {
				return false;
			}
			const coolingUntil = placeCooldown.get(slot);
			return coolingUntil === undefined || nowMs >= coolingUntil;
		});
	}

	/** The decision row of `decision`; takes the next decision sequence number. */
	function decisionRow(
		decision: QuoteDecision,
		carried: QuoteDecisionCarry,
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
				...slimMakerDecisionRecord(decision.record),
				run_facts: carried.runFacts,
			},
			receipt: null,
			decided_at: new Date(nowMs),
			lineage: carried.lineage,
		};
	}

	/** Write a changed plan's row alone and mark the plan recorded. */
	async function recordChangedRow(
		decision: QuoteDecision,
		carried: QuoteDecisionCarry,
		nowMs: number,
		timing: EvaluationTiming,
		placedOrderCount: number,
	): Promise<void> {
		const writeStartMs = deps.now();
		await recordDecision(
			decision,
			carried,
			nowMs,
			"plan",
			undefined,
			placedOrderCount,
		);
		timing.decisionWriteMs = deps.now() - writeStartMs;
		timing.snapshotPersisted = true;
		lastSignature = decision.signature;
	}

	async function recordDecision(
		decision: QuoteDecision,
		carried: QuoteDecisionCarry,
		nowMs: number,
		kind: "plan" | "frame" = "plan",
		cancelledOrderIds?: readonly string[],
		placedOrderCount = 0,
	): Promise<void> {
		// Frame ticks only cancel; they never place orders, so never stamp "placed".
		await writeDecisionRow({
			decision: decisionRow(
				decision,
				carried,
				nowMs,
				kind === "frame" ? 0 : placedOrderCount,
			),
			input_snapshot: carried.inputSnapshot,
		});
		logDecision(decision, carried, kind, cancelledOrderIds);
	}

	/**
	 * An evaluation that places without a changed row still writes its input
	 * snapshot (the pending rows carry its id) before the venue call.
	 */
	/** TAKE_RESOLVES_ON_READ; clears the take once a later read has landed. */
	function takeUnresolved(): boolean {
		if (take === null) return false;
		if (
			take.uncertain ||
			take.terminalAtMs === null ||
			// A read must start strictly after the terminal write to contain it.
			landedReadStartedAtMs <= take.terminalAtMs
		) {
			return true;
		}
		take = null;
		return false;
	}

	function takeEndedWithoutFill(): void {
		lastTakeNoFillAtMs = deps.now();
	}

	/**
	 * CANCEL_THEN_TAKE — send one planned light-leg take. The decision's cancels
	 * already resolved and the epochs did not move; this re-checks that nothing
	 * is owned and no take is unresolved, then writes the pending row before
	 * the venue call (INSERT_BEFORE_PLACE).
	 */
	async function sendTake(
		planned: QuoteTakeIntent,
		decision: QuoteDecision,
		carried: QuoteDecisionCarry,
		timing: EvaluationTiming,
	): Promise<void> {
		if (owned.length > 0 || takeUnresolved()) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "take_skipped",
					owned_orders: owned.length,
					take_unresolved: take !== null,
				},
				"light-leg take skipped: an order is still owned or a take is unresolved",
			);
			return;
		}
		await persistSnapshot(carried, timing);
		if (stopping) return;
		orderRevision += 1;
		const fillId = `${deps.sessionId}:take:${planned.tokenId}:${orderRevision}`;
		const clientOrderId = clientOrderIdFor(
			deps.tenant.billing_account_id,
			deps.targetId,
			fillId,
		);
		const intent = lightLegTakeIntent({
			marketId: deps.marketId,
			conditionId: deps.conditionId,
			clientOrderId,
			take: planned,
			lineage: carried.lineage,
			...(decision.entryConfigHash
				? { entryConfigHash: decision.entryConfigHash }
				: {}),
			...(decision.plannerDigest
				? { plannerDigest: decision.plannerDigest }
				: {}),
		});
		take = { clientOrderId, terminalAtMs: null, uncertain: false };
		try {
			await ledger.insertQuotePending({
				billing_account_id: deps.tenant.billing_account_id,
				created_by_user_id: deps.tenant.created_by_user_id,
				target_id: deps.targetId,
				fill_id: fillId,
				observed_at: new Date(deps.now()),
				intent,
				mode: deps.executionMode,
			});
		} catch (error) {
			// No row, no venue call: the take never existed.
			take = null;
			takeEndedWithoutFill();
			if (error instanceof AlreadyRestingError) {
				void requestResync();
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "take_slot_occupied",
						token_id: planned.tokenId,
					},
					"light-leg take slot already holds an open ledger row; resyncing",
				);
				return;
			}
			throw error;
		}
		if (stopping) {
			await ledger.markError({
				client_order_id: clientOrderId,
				error: "quote_session_stopped_before_place",
				non_execution_proof: {
					source: "pre_dispatch_retirement",
					reason: "quote_session_stopped",
					observed_at: new Date(deps.now()).toISOString(),
				},
			});
			take = null;
			return;
		}
		const sentAtMs = deps.now();
		let receipt: OrderReceipt;
		try {
			receipt = await deps.venue.placeOrder(intent);
		} catch (error) {
			const code = errorCode(error);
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
			// A FOK the venue killed or refused is a known no-fill.
			const venueNoFill = code === "fok_no_match" || code === "taker_refused";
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
					: venueNoFill
						? {
								non_execution_proof: {
									source: "venue_explicit_rejection" as const,
									reason: code,
									observed_at: new Date(deps.now()).toISOString(),
								},
							}
						: {}),
			});
			if (refusalReason !== null || venueNoFill) {
				take = { clientOrderId, terminalAtMs: deps.now(), uncertain: false };
				takeEndedWithoutFill();
			} else {
				// Unknown outcome: the FOK may have filled. Takes stay off.
				take = { clientOrderId, terminalAtMs: null, uncertain: true };
			}
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "take_failed",
					token_id: planned.tokenId,
					limit_price: planned.limitPrice,
					shares: planned.shares,
					size_usdc: intent.size_usdc,
					errorCode: code,
					uncertain: take.uncertain,
				},
				"light-leg take did not fill",
			);
			return;
		}
		const venueAckMs = deps.now();
		const rests =
			receipt.status === "open" ||
			receipt.status === "pending" ||
			receipt.status === "partial";
		noteFill({ clientOrderId, tokenId: planned.tokenId }, receipt, "place_ack");
		try {
			await ledger.markOrderId({ client_order_id: clientOrderId, receipt });
		} catch (error) {
			take = { clientOrderId, terminalAtMs: null, uncertain: true };
			throw error;
		}
		markFillRecorded(clientOrderId);
		const filledShares = receipt.total_shares ?? 0;
		if (rests) {
			// TAKE_NEVER_RESTS — a FOK must not rest; withdraw it and stop taking.
			take = { clientOrderId, terminalAtMs: null, uncertain: true };
			if (typeof receipt.order_id === "string" && receipt.order_id.length > 0) {
				await deps.venue.cancelOrder(receipt.order_id).catch(() => null);
			}
			void requestResync();
		} else {
			take = { clientOrderId, terminalAtMs: deps.now(), uncertain: false };
			if (!(filledShares > 0)) takeEndedWithoutFill();
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "take_result",
				token_id: planned.tokenId,
				limit_price: planned.limitPrice,
				planned_shares: planned.shares,
				size_usdc: takeAmountUsdc(planned),
				venue_status: receipt.status,
				filled_shares: filledShares,
				fill_price: receipt.fill_price ?? null,
				fees_usdc: receipt.fees_usdc ?? null,
				// NEVER_OPEN price-improvement bound, checked per take on validation.
				within_bound:
					receipt.fill_price !== undefined && receipt.fill_price > 0
						? filledShares <=
							(planned.shares * planned.limitPrice) / receipt.fill_price + 1e-6
						: null,
				place_ms: venueAckMs - sentAtMs,
				rests,
				correlation_id: decision.correlation_id,
			},
			"light-leg take result",
		);
	}

	async function persistSnapshot(
		carried: QuoteDecisionCarry,
		timing: EvaluationTiming,
	): Promise<void> {
		if (timing.snapshotPersisted) return;
		const writeStartMs = deps.now();
		await writeDecisionRow({
			decision: null,
			input_snapshot: carried.inputSnapshot,
		});
		timing.decisionWriteMs += deps.now() - writeStartMs;
		timing.snapshotPersisted = true;
	}

	function logDecision(
		decision: QuoteDecision,
		carried: QuoteDecisionCarry,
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
					...carried.lineage,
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
					...(order.side === "SELL" ? { side: "SELL" } : {}),
				})),
				...carried.lineage,
			},
			quoting ? "quote plan changed" : "quote plan refused",
		);
	}

	/** An evaluation carries its input snapshot id on a changed row, a placement or a take. */
	function evaluationCarries(decision: QuoteDecision, changed: boolean) {
		return (
			changed || decision.orders.length > 0 || (decision.takes?.length ?? 0) > 0
		);
	}

	/** The carried value of a path that records, places or takes; absent is a bug. */
	function carriedOf(carried: QuoteDecisionCarry | null): QuoteDecisionCarry {
		if (carried === null) throw new Error("quote_decision_carry_missing");
		return carried;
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
		// Read the book and account after the admission write, never price
		// against a frame captured before the wait.
		if (firstBatch === "pending" && deps.initialBatch?.committed) {
			const committed = await deps.initialBatch.committed;
			if (stopping) return;
			if (!committed) {
				stopping = true;
				stopReason ??= "first_batch_not_committed";
				cancelInterval(resyncTimer);
				pending = null;
				setState("stopped", { reason: "first_batch_not_committed" });
				return;
			}
		}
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
		// Collect due orders synchronously and dispatch concurrently so a mid-loop
		// frame cancel cannot double-cancel or wait behind another order's settle.
		const refreshes = owned.filter(
			(order) =>
				!gapUnknownOrders.has(order.orderId) &&
				!isCancelCoolingDown(order.orderId, nowMs) &&
				nowMs - order.placedAtMs >= refreshMs,
		);
		if (refreshes.length > 0) {
			setState("cancel_pending");
			const refreshContext: CancelContext = {
				path: "refresh",
				trigger,
				queueMs: timing.queueMs,
				decideMs: null,
				decisionWriteMs: null,
				correlationId: null,
			};
			const settled = await Promise.allSettled(
				cancelBatch(
					refreshes.map((order) => ({
						order,
						reason: "quote_replaced",
						context: refreshContext,
					})),
				),
			);
			if (stopping) return;
			const failure =
				settled.find(
					(r): r is PromiseRejectedResult =>
						r.status === "rejected" && !(r.reason instanceof CancelFailedError),
				) ??
				settled.find(
					(r): r is PromiseRejectedResult => r.status === "rejected",
				);
			if (failure) throw failure.reason;
		}
		if (stopping) return;
		for (const [key, fill] of fills) {
			// bug.5167: a fill whose order still awaits trade accounting stays.
			if ((pendingSettlements.get(key)?.matchedShares ?? 0) > 0) continue;
			// A late-recorded fill stays until exposure reads started after its
			// ledger write have landed, so it is never missing from both.
			const heldSinceMs = Math.max(fill.observedAtMs, fill.recordedAtMs ?? 0);
			if (nowMs - heldSinceMs > fillMemoryMs) fills.delete(key);
		}
		throwEagerFailure();
		evaluationSeq += 1;
		const fillEpochAtDecide = fillEpoch;
		const cancelEpochAtDecide = cancelEpoch;
		const decideStartMs = deps.now();
		const decision = await deps.decide({
			nowMs,
			correlationId: `${deps.sessionId}:${evaluationSeq}`,
			trigger,
			ownOrders: [...owned],
			ownFills: [...fills.values()],
			takeUnresolved: takeUnresolved(),
			...(lastTakeNoFillAtMs !== undefined ? { lastTakeNoFillAtMs } : {}),
		});
		timing.decideMs = deps.now() - decideStartMs;
		tracking.decided = true;
		lastDecision = {
			quoting: decision.status !== "blocked" && decision.quoting,
			reason: decision.reason,
		};
		tracking.outcome =
			decision.status === "blocked"
				? "blocked"
				: decision.orders.length === 0 && (decision.takes?.length ?? 0) === 0
					? "no_action"
					: "completed";
		// STOP_WINS — a stop that lands during any await of an evaluation ends it
		// before the next action; stopSession then cancels what is owned.
		if (stopping) return;
		// IDS_ON_DEMAND (bug.5283): the one carry site of an evaluation. Only a
		// changed plan (its row), a placement or a take carries the input snapshot
		// id; an unchanged plan with nothing to send derives nothing. It runs
		// before any cancel, so a throw fails the evaluation before a decision cancel.
		const changed = decision.signature !== lastSignature;
		const carried = evaluationCarries(decision, changed)
			? decision.carry()
			: null;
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
			if (!changed) return;
			// The row is written beside the cancels, before the placement filter runs:
			// count the orders that filter will keep once this plan's cancels settle.
			const cancelling = new Set(decision.cancellations.map((d) => d.orderId));
			const placedOrderCount =
				decision.status === "blocked" || decision.takes?.[0] !== undefined
					? 0
					: plannedPlacements(
							decision,
							owned.filter((row) => !cancelling.has(row.orderId)),
							nowMs,
						).length;
			await recordChangedRow(
				decision,
				carriedOf(carried),
				nowMs,
				timing,
				placedOrderCount,
			);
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
						decision.correlation_id,
					),
					{ respectCooldown: true },
				),
				settledError(recordChanged()),
			]);
			if (stopping) return;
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
		const cancels: QuoteSessionOrder[] = [];
		let heldCancels = 0;
		for (const directive of decision.cancellations) {
			const order = owned.find((row) => row.orderId === directive.orderId);
			if (!order) continue;
			if (
				gapUnknownOrders.has(order.orderId) ||
				isCancelCoolingDown(order.orderId, nowMs)
			) {
				heldCancels += 1;
				continue;
			}
			cancels.push(order);
		}
		if (cancels.length > 0) {
			setState("cancel_pending");
			const cancelStartMs = deps.now();
			const replaceContext = evaluationContext(
				"replace",
				trigger,
				timing,
				decision.correlation_id,
			);
			const [settled, written] = await Promise.all([
				Promise.allSettled(
					cancelBatch(
						cancels.map((order) => ({
							order,
							reason: "quote_replaced",
							context: replaceContext,
						})),
					),
				),
				settledError(recordChanged()),
			]);
			timing.cancelMs = deps.now() - cancelStartMs;
			if (stopping) return;
			// A failed decision write is not a failed cancel: the drain withdraws
			// every owned order (FAIL_SAFE) and the next evaluation re-writes it.
			if (written !== null) throw written.error;
			const failed = settled.find((result) => result.status === "rejected");
			if (failed && failed.status === "rejected") throw failed.reason;
			if (heldCancels > 0) {
				setState("cancel_pending");
				return;
			}
		} else if (heldCancels > 0) {
			await recordChanged();
			if (stopping) return;
			setState("cancel_pending");
			return;
		} else {
			// DECISION_BEFORE_PLACE: awaits the flush that holds the row.
			await recordChanged();
		}
		// EAGER_CANCEL — placements wait for every eager cancel and its row.
		await settleEager();
		if (stopping) return;
		const fillMoved = fillEpoch !== fillEpochAtDecide;
		if (fillMoved || cancelEpoch !== cancelEpochAtDecide) {
			// OWN_FILLS_IMMEDIATE / CANCEL_EPOCH — this plan predates a fill a
			// cancel found, or a frame cancel of an order it kept: placing it could
			// re-place that order at the stale price. Re-plan first; the re-plan
			// keeps this trigger's stamp so its latency sample stays honest.
			const reason = fillMoved ? "own_fill" : "frame_cancel";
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
		const plannedTake = decision.takes?.[0];
		if (plannedTake !== undefined) {
			// The first-batch gate holds takes too: no take until the first quote
			// batch is accepted (or there is no first-batch gate).
			if (deps.initialBatch && firstBatch !== "accepted") {
				setState(owned.length > 0 ? "resting" : "ready", {
					reason: "take_waits_first_batch",
				});
				return;
			}
			await sendTake(plannedTake, decision, carriedOf(carried), timing);
			setState(owned.length > 0 ? "resting" : "ready", {
				reason: decision.reason,
			});
			return;
		}
		const placements = plannedPlacements(decision, owned, nowMs);
		if (deps.initialBatch && firstBatch === "uncertain") {
			setState("blocked", { reason: "initial_batch_uncertain" });
			return;
		}
		if (
			deps.initialBatch &&
			firstBatch === "pending" &&
			!deps.initialBatch.allowsDispatch()
		) {
			if (deps.initialBatch.waitsForControl?.()) {
				setState(owned.length > 0 ? "resting" : "ready", {
					reason: "initial_batch_waits_control",
				});
				return;
			}
			stopping = true;
			stopReason ??= "initial_batch_expired";
			cancelInterval(resyncTimer);
			pending = null;
			setState("stopped", { reason: "initial_batch_expired" });
			return;
		}
		if (placements.length > 0) {
			// The pending rows carry this evaluation's snapshot id.
			await persistSnapshot(carriedOf(carried), timing);
			// STOP_WINS — a stop during the flush places nothing.
			if (stopping) return;
		}
		const initial =
			deps.initialBatch && firstBatch === "pending" && placements.length > 0
				? deps.initialBatch
				: undefined;
		if (initial) firstBatch = "claimed";
		const dispatchFence = initial ? () => initial.allowsDispatch() : undefined;
		const placed = await Promise.allSettled(
			placements.map((order) =>
				place(
					order,
					decision,
					carriedOf(carried),
					trigger,
					nowMs,
					timing,
					dispatchFence,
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
				// Fail closed even if the callback rejects. The normal evaluation
				// failure handler withdraws the orders and resynchronizes.
				firstBatch = "uncertain";
				if (initial.onAccepted && !(await initial.onAccepted()))
					throw new Error("first_batch_not_committed");
				firstBatch = "accepted";
			} else if (
				placed.every(
					(result) =>
						result.status === "fulfilled" &&
						(result.value === "fence_refused" || result.value === "refused"),
				)
			) {
				// bug.5291: every leg was refused by a stale control read and nothing
				// else, so nothing was placed. The batch returns to pending; the
				// per-side cooldown set above holds the retry.
				firstBatch = "pending";
				setState(owned.length > 0 ? "resting" : "ready", {
					reason: "initial_batch_waits_control",
				});
				return;
			} else {
				stopping = true;
				stopReason ??= "initial_batch_unsent";
				cancelInterval(resyncTimer);
				pending = null;
				setState("stopped", { reason: stopReason });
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
						if (deps.now() < retrySyncAt) break;
						await synchronize();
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
					if (stopping) break;
					if (needsSync && deps.adoptRestingOrders)
						retrySyncAt = deps.now() + 1000;
					const cancelFailed = error instanceof CancelFailedError;
					log.error(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "evaluation_failed",
							errorCode: cancelFailed ? "cancel_failed" : errorCode(error),
						},
						"quote session evaluation failed; withdrawing owned orders",
					);
					if (!cancelFailed || (needsSync && deps.adoptRestingOrders)) {
						await cancelAll(
							"quote_facts_blocked",
							{
								...outsideEvaluation("failure"),
								trigger,
							},
							{ respectCooldown: true },
						);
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
	if (!admitted) void tick();

	return {
		wake,
		state: () => state,
		ownOrders: () => [...owned],
		holdings: () => ({
			state,
			ownedOrders: owned.length,
			placingOrders: placing,
			unsettledOrders: pendingSettlements.size + abandonedSettlements,
			recentFills: fills.size,
			lastDecision,
		}),
		async idle() {
			while (draining) await draining;
		},
		firstBatchPending: () =>
			deps.initialBatch !== undefined && firstBatch === "pending",
		stopReason: () => stopReason,
		stop(mode) {
			stopPromise ??= stopSession(mode);
			return stopPromise;
		},
	};

	async function stopSession(mode?: "handover"): Promise<void> {
		stopping = true;
		stopReason ??= mode === "handover" ? "handover" : "stop";
		cancelInterval(resyncTimer);
		pending = null;
		while (draining) await draining;
		while (eagerWork.size > 0) await Promise.allSettled([...eagerWork]);
		eagerFailure = null;
		flushEvaluationTiming();
		logReasonSummary();
		if (mode === "handover") {
			setState("stopped", {
				reason: stopReason,
				handover_order_ids: owned.map((o) => o.orderId),
			});
			return;
		}
		const failed = await cancelAll(
			"quote_session_stopped",
			outsideEvaluation("stop"),
		);
		let orphans = 0;
		try {
			for (const row of await readOpenRows()) {
				// Only this session's rows: an old leader stopping late must never
				// cancel the orders of the session that replaced it.
				if (row.order_id === null) continue;
				if (gapUnknownOrders.has(row.order_id)) continue;
				if (
					!deps.adoptRestingOrders?.has(row.order_id) &&
					!row.fill_id?.startsWith(`${deps.sessionId}:`)
				)
					continue;
				try {
					await cancelAndSettle(
						{
							orderId: row.order_id,
							clientOrderId: row.client_order_id,
							tokenId: row.token_id ?? "",
							createdAtMs: row.created_at.getTime(),
							...(row.side === "SELL" ? { side: "SELL" as const } : {}),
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
			reason: stopReason,
			cancel_failures: failed,
			orphans_cancelled: orphans,
			...(gapUnknownOrders.size > 0
				? { gap_unknown_orders: gapUnknownOrders.size }
				: {}),
		});
	}
}
