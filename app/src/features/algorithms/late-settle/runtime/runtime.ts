// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/late-settle/runtime`
 * Purpose: One late-settle trading tick for one assigned tenant
 *   (task.1791071063): trigger read → official finals → book reads for NEW
 *   finals only → registry evaluation → ledger-first post-only maker BUYs, plus
 *   fill observation and cancellation of owned bids whose market closed, stopped
 *   accepting orders, resolved, or changed winner.
 * Scope: Feature logic behind injected ports (trigger client, ledger, venue,
 *   logger, clock). No env, no DB client, no container.
 * Invariants:
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — `evaluateAlgorithm(poly.late-settle)`.
 *   - INSERT_BEFORE_PLACE — `claimPending` commits the ledger row before the
 *     venue call; only the insert winner dispatches. The venue call runs the
 *     tenant executor's `authorizeIntent` (grant caps) before signing.
 *   - ONE_PLACEMENT_PER_LEVEL — fill_id `late-settle:<eventId>:<conditionId>:<level>`
 *     under a per-level target id; the ledger PK makes a duplicate tick a no-op.
 *   - POST_ONLY — intents carry `placement: "limit"`, `post_only: true`; never
 *     `allow_taker`, never FOK.
 *   - BOOKS_ONLY_FOR_NEW_FINALS — a book is read only for a final with an
 *     unplaced level inside `maxFinalAgeSec`; ≤MAX_BOOK_READS per tick.
 *   - UNKNOWN_KEEPS_BIDS — an owned bid is cancelled only on a positive
 *     observation (closed, not accepting, UMA resolved, winner changed). An
 *     unread event never cancels.
 *   - CANCEL_CONFIRMED — release requires saved exact-order final accounting;
 *     absent or malformed quantities retain recovery ownership.
 *   - UNKNOWN_IS_UNAVAILABLE — an unreadable ledger blocks the tenant's tick.
 *   - RECORD_EVERY_DECISION — refused and empty evaluations save replay facts;
 *     runtime exclusions save actual source observations and exact reasons
 *     before processing events, without claiming an execution slot.
 *   - RESOLVED_REFUSES_ENTRY — explicit resolution cancels owned bids and
 *     excludes new entries, including unused levels in the same tick.
 *   - OWN_BEFORE_AWAIT — a durable exact identity is owned before lookup/write;
 *     shutdown and late-write cleanup keep its identity and resolved venue.
 * Side-effects: IO through the injected ports; logs.
 * Links: https://poly.cognidao.org/knowledge/late-settle-algorithm, story.5038,
 *   task.1791071063
 * @public
 */

import type {
	CancelOrderOutcome,
	GetOrderResult,
	LoggerPort,
	OrderIntent,
	OrderReceipt,
} from "@cogni/poly-market-provider";
import { clientOrderIdFor } from "@cogni/poly-market-provider";
import type {
	ClobBookTop,
	SportsEventReadObservation,
	SportsEventUnavailable,
	SportsMoneylineCandidate,
} from "@cogni/poly-market-provider/adapters/polymarket";
import type {
	LedgerMode,
	LedgerRow,
	NonExecutionProof,
	TenantScopedInsertPendingInput,
	TenantScopedRecordDecisionInput,
} from "@/features/trading";
import {
	isLedgerRestingOrder,
	ledgerCountedIntentUsdc,
} from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import { lateSettleTargetId } from "@/shared/util/poly-target-id";
import {
	ALGORITHM_DEFINITIONS,
	type AlgorithmLineage,
	evaluateAlgorithm,
} from "../../registry";
import {
	type LateSettleCandidate,
	type LateSettleConfig,
	type LateSettlePlan,
	type LateSettleRow,
	levelKey,
} from "../planner/plan";

export const LATE_SETTLE_LOOKBACK_MS = 12 * 60 * 60 * 1000;
export const MAX_BOOK_READS = 10;
export const MAX_EVENT_READS = 20;
const ROW_LIST_LIMIT = 500;

/** One in-code assignment: tenant, owner and immutable config. */
export interface LateSettleAssignment {
	readonly assignmentId: string;
	readonly billingAccountId: string;
	readonly createdByUserId: string;
	readonly config: LateSettleConfig;
}

export interface MoneylineEventRow {
	readonly eventId: string;
	readonly eventSlug: string;
	readonly ended: boolean;
	readonly live: boolean;
	readonly sourceLive?: boolean | null;
	readonly sourceEnded?: boolean | null;
	readonly eventStartTime?: string | null;
	readonly marketGameStartTime?: string | null;
	readonly marketEndDate?: string | null;
	readonly eventEndDate?: string | null;
	readonly period?: string | null;
	/** Moneyline outcome token ids (pre-warm input); absent = none known. */
	readonly tokenIds?: readonly string[];
}

/** bug.5129: tokens pre-warmed per tick (fire-and-forget, bounded). */
export const MAX_WARM_TOKENS_PER_TICK = 8;

/** Port: the provider's trigger, event and book reads. */
export interface LateSettleTriggerClient {
	listMoneylineEvents(params: {
		endDateMin: Date;
		endDateMax: Date;
		signal?: AbortSignal;
	}): Promise<{
		events: readonly MoneylineEventRow[];
		marketsReturned: number;
		pageSaturated: boolean;
	}>;
	readSportsEvents(params: {
		eventIds: readonly string[];
		observedAtMs: () => number;
		signal?: AbortSignal;
	}): Promise<readonly SportsEventReadObservation[]>;
	getBookTop(
		tokenId: string,
		observedAtMs: () => number,
		signal?: AbortSignal,
	): Promise<ClobBookTop>;
}

/** Port: the tenant's order ledger, closed over the assignment's tenant. */
export interface LateSettleLedgerPort {
	listRows(targetId: string, limit: number): Promise<readonly LedgerRow[]>;
	claimPending(
		input: TenantScopedInsertPendingInput,
	): Promise<{ inserted: boolean; mode: LedgerMode }>;
	markOrderId(params: {
		client_order_id: string;
		receipt: OrderReceipt;
		observation?: "venue_get_order";
	}): Promise<void>;
	markError(params: {
		client_order_id: string;
		error: string;
		non_execution_proof?: NonExecutionProof;
	}): Promise<void>;
	markCanceled(params: {
		client_order_id: string;
		/** `venue_closed`: the venue dropped the order at market close. */
		reason?: "ineligible" | "venue_closed";
		confirmed_cancel?: { order_id: string; observed_at: string };
	}): Promise<void>;
	recordMakerCancelAck?(params: {
		mode: LedgerMode;
		clientOrderId: string;
		orderId: string;
		observedAt: string;
	}): Promise<void>;
	recordDecision(input: TenantScopedRecordDecisionInput): Promise<void>;
}

/** Port: the tenant's venue for one durable mode (executor → authorizeIntent → venue). */
export interface LateSettleVenuePort {
	placeBuy(intent: OrderIntent): Promise<OrderReceipt>;
	cancelOrder(orderId: string): Promise<void>;
	cancelOrderWithOutcome?(orderId: string): Promise<CancelOrderOutcome>;
	getOrder(orderId: string): Promise<GetOrderResult>;
	/** Account observation only. Token/price matches never prove attempt identity. */
	listOpenOrders(): Promise<
		readonly {
			orderId: string;
			tokenId: string | null;
			side: "BUY" | "SELL" | null;
			price: number | null;
		}[]
	>;
}

/** Port: our fills on one token at one price since a time (Data API v2 trades). Throws when unreadable. */
export type LateSettleFillLookup = (params: {
	mode: LedgerMode;
	conditionId: string;
	tokenId: string;
	price: number;
	sinceMs: number;
}) => Promise<{
	shares: number;
	usdc: number;
	/** True when the read hit its page cap: the history may be incomplete. */
	capped?: boolean;
}>;

/** Process memory across ticks (lost on restart; the ledger is the truth). */
export interface LateSettleMemory {
	/** Ended events already evaluated: never re-read unless a bid is owned. */
	readonly processedEvents: Set<string>;
	/** client_order_id → last logged fill state, so `.filled` logs once per change. */
	readonly fillsLogged: Map<string, string>;
	/** conditionId → when we first read its official final (ms epoch). */
	readonly firstFinalReadMs: Map<string, number>;
	/** Events seen live (started, not ended) by this process. */
	readonly seenLiveEvents: Set<string>;
	/** Venue orders whose ledger write and first cancel failed: retried every tick and in stop(). */
	readonly orphans: Map<string, OrphanOrder>;
	/** Known venue identities for shutdown even when ledger reads hang. */
	readonly ownedOrders: Map<string, OrphanOrder>;
	/** Submissions remain owned until the underlying venue promise settles. */
	readonly pendingPlacements: Set<Promise<void>>;
	/** A timed-out insert may still commit. Block new plans until it settles. */
	readonly pendingClaims: Set<Promise<void>>;
	/** In-flight row writes must settle before terminal cleanup can supersede them. */
	readonly pendingLedgerWrites: Map<string, Promise<void>>;
	/** One retained cleanup continuation per row with an unresolved write. */
	readonly pendingWriteCleanup: Set<string>;
	/** Ambiguous pending rows already logged as unmatched (log once). */
	readonly unmatchedPending: Set<string>;
	/** eventId → when the trigger page first showed it ended (ms epoch). */
	readonly firstSeenEndedMs: Map<string, number>;
	/** client_order_id of cancel outcomes already logged (log once per order). */
	readonly cancelLogged: Set<string>;
	/**
	 * client_order_id → first not_found answer after a cancel (ms epoch).
	 * bug.5135: such an order gets at most NOT_FOUND_CANCEL_ATTEMPT_CAP more
	 * cancels; the shared order reconciler resolves it from authenticated CLOB
	 * trade history.
	 */
	readonly firstVenueNotFoundMs: Map<string, number>;
	/** client_order_id → cancels sent after the first not_found answer. */
	readonly notFoundCancelAttempts: Map<string, number>;
	/** client_order_id whose venue order_id is confirmed durable in the ledger. */
	readonly persistedOrderIds: Set<string>;
	/** client_order_id settled as non-resting after not_found (reconciler owns trade resolution). */
	readonly settledNotFoundOrders: Set<string>;
	/** client_order_id whose venue already answered non-resting while DB order_id write is pending. */
	readonly venueNonRestingOrders: Map<string, CancelOrderOutcome>;
	/** client_order_id whose orphan cancel_failed error was already logged once. */
	readonly orphanErrorLogged: Set<string>;
	/** Tokens whose placement metadata was pre-warmed (bug.5129). */
	readonly warmedTokens: Set<string>;
	lastLookaheadMs: number | null;
	/** conditionId → Gamma protocol version seen at placement. */
	readonly protocolByCondition: Map<string, string | null>;
}

/** An ended event that has not settled into a final is re-read this long. */
export const SETTLE_WATCH_MS = 10 * 60 * 1000;

/** Refusals that no later Gamma update turns into an entry. */
const DEFINITIVE_REFUSALS: ReadonlySet<string> = new Set([
	"sport_unsupported",
	"protocol_unsupported",
	"draw",
	"not_two_team_moneyline",
	"possible_extra_time",
	"market_closed",
]);

export interface OrphanOrder {
	/** Successful submission facts remain useful when confirmation is unavailable. */
	readonly receipt?: OrderReceipt;
	/** Reuse an already resolved venue if its resolver later stalls. */
	readonly venue?: LateSettleVenuePort;
	readonly orderId: string;
	readonly mode: LedgerMode;
	readonly clientOrderId: string;
	readonly conditionId: string;
	readonly level: number;
	/** True when the ledger row already holds partial fill accounting. */
	readonly partial?: boolean;
}

/** J1: a hung venue call never freezes the loop or a cancel. */
export const VENUE_CALL_DEADLINE_MS = 10_000;
/** A Privy-signed CLOB post can take tens of seconds (live 2026-12-11: >10 s). */
export const VENUE_PLACE_DEADLINE_MS = 45_000;

export class VenueDeadlineError extends Error {
	constructor(label: string) {
		super(`venue call timed out: ${label}`);
		this.name = "VenueDeadlineError";
	}
}

export async function withDeadline<T>(
	call: Promise<T>,
	label: string,
	ms: number = VENUE_CALL_DEADLINE_MS,
	signal?: AbortSignal,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			call,
			new Promise<never>((_, reject) => {
				onAbort = () => reject(new VenueDeadlineError(label));
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(() => reject(new VenueDeadlineError(label)), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

export function createLateSettleMemory(): LateSettleMemory {
	return {
		processedEvents: new Set(),
		fillsLogged: new Map(),
		firstFinalReadMs: new Map(),
		seenLiveEvents: new Set(),
		orphans: new Map(),
		ownedOrders: new Map(),
		pendingPlacements: new Set(),
		pendingClaims: new Set(),
		pendingLedgerWrites: new Map(),
		pendingWriteCleanup: new Set(),
		unmatchedPending: new Set(),
		firstSeenEndedMs: new Map(),
		cancelLogged: new Set(),
		firstVenueNotFoundMs: new Map(),
		notFoundCancelAttempts: new Map(),
		persistedOrderIds: new Set(),
		settledNotFoundOrders: new Set(),
		venueNonRestingOrders: new Map(),
		orphanErrorLogged: new Set(),
		warmedTokens: new Set(),
		lastLookaheadMs: null,
		protocolByCondition: new Map(),
	};
}

export interface LateSettleTickDeps {
	readonly assignment: LateSettleAssignment;
	readonly client: LateSettleTriggerClient;
	readonly ledger: LateSettleLedgerPort;
	readonly venueFor: (mode: LedgerMode) => Promise<LateSettleVenuePort>;
	readonly logger: LoggerPort;
	readonly implementationRevision: string;
	readonly now: () => number;
	readonly memory: LateSettleMemory;
	/** Fill history for orders the venue dropped at close; absent → never freed on not_found. */
	readonly fills?: LateSettleFillLookup;
	/** bug.5129: pre-warm a token's placement metadata (live games). Never awaited by the tick. */
	readonly warmMarket?: (tokenId: string) => Promise<void>;
	readonly signal?: AbortSignal;
	/** Job lifetime, independent of the read deadline. */
	readonly stopSignal?: AbortSignal;
	/**
	 * STOP_WINS — true once the job is stopping: no venue placement starts.
	 * Separate from `signal` (the read deadline), so a slow first placement
	 * never burns the next level's slot.
	 */
	readonly stopped?: () => boolean;
}

export interface LateSettleTickResult {
	readonly placed: number;
	readonly refused: number;
	readonly cancelled: number;
	readonly fillsObserved: number;
	readonly plan: LateSettlePlan | null;
}

const RESOLVED_LIFECYCLE = new Set([
	"winner",
	"redeem_pending",
	"redeemed",
	"loser",
]);

export function lateSettleFillId(
	eventId: string,
	conditionId: string,
	level: number,
): string {
	return `late-settle:${eventId}:${conditionId}:${levelKey(level)}`;
}

/** Inverse of `lateSettleFillId`; null for a foreign shape. */
export function parseLateSettleFillId(
	fillId: string,
): { eventId: string; conditionId: string; level: number } | null {
	const m = /^late-settle:([^:]+):([^:]+):(\d+\.\d+)$/.exec(fillId);
	if (!m) return null;
	return {
		eventId: m[1] as string,
		conditionId: m[2] as string,
		level: Number(m[3]),
	};
}

function numAttr(row: LedgerRow, key: string): number | null {
	const v = row.attributes?.[key];
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
	return Number.isFinite(n) ? n : null;
}

function strAttr(row: LedgerRow, key: string): string | null {
	const v = row.attributes?.[key];
	return typeof v === "string" && v.length > 0 ? v : null;
}

/** Cash a row still commits: order reservation and holding value are independent.
 * Keep the full intent envelope until the order is terminal, even if its holding
 * was redeemed/closed. A terminal order retains acquired cost until holding close.
 */
export function rowCommittedUsdc(row: LedgerRow): number {
	if (isLedgerRestingOrder(row)) {
		const raw = row.attributes?.size_usdc;
		if (
			(typeof raw !== "number" && typeof raw !== "string") ||
			(typeof raw === "string" && raw.trim() === "") ||
			!Number.isFinite(Number(raw)) ||
			Number(raw) <= 0
		)
			throw new Error("late-settle order commitment unavailable");
	}
	const amount = ledgerCountedIntentUsdc(row);
	if (!Number.isFinite(amount) || (isLedgerRestingOrder(row) && amount <= 0))
		throw new Error("late-settle order commitment unavailable");
	return amount;
}

export interface OwnedBid {
	readonly row: LedgerRow;
	readonly eventId: string;
	readonly conditionId: string;
	readonly tokenId: string | null;
	readonly level: number;
}

/** Pure: what the ledger says about this tenant's late-settle book. */
export function summarizeLateSettleRows(rows: readonly LedgerRow[]): {
	committedUsdc: number;
	placed: Map<string, number[]>;
	heldByCondition: Map<string, number>;
	heldByEvent: Map<string, number>;
	openBids: OwnedBid[];
	tail: { entered: number; toZero: number };
	filledNotionalUsdc: number;
} {
	const placed = new Map<string, number[]>();
	const heldByCondition = new Map<string, number>();
	const heldByEvent = new Map<string, number>();
	const openBids: OwnedBid[] = [];
	const resolved = new Map<string, boolean>();
	let committedUsdc = 0;
	let filledNotionalUsdc = 0;
	for (const row of rows) {
		const id = parseLateSettleFillId(row.fill_id);
		if (!id) continue;
		placed.set(id.conditionId, [
			...(placed.get(id.conditionId) ?? []),
			id.level,
		]);
		const committed = rowCommittedUsdc(row);
		committedUsdc += committed;
		heldByEvent.set(id.eventId, (heldByEvent.get(id.eventId) ?? 0) + committed);
		heldByCondition.set(
			id.conditionId,
			(heldByCondition.get(id.conditionId) ?? 0) + committed,
		);
		filledNotionalUsdc += numAttr(row, "filled_size_usdc") ?? 0;
		if (isLedgerRestingOrder(row) && row.order_id) {
			openBids.push({
				row,
				eventId: id.eventId,
				conditionId: id.conditionId,
				tokenId: strAttr(row, "token_id"),
				level: id.level,
			});
		}
		if (
			row.position_lifecycle &&
			RESOLVED_LIFECYCLE.has(row.position_lifecycle)
		) {
			const zero = row.position_lifecycle === "loser";
			resolved.set(
				id.conditionId,
				(resolved.get(id.conditionId) ?? false) || zero,
			);
		}
	}
	const tail = {
		entered: resolved.size,
		toZero: [...resolved.values()].filter(Boolean).length,
	};
	return {
		committedUsdc: Number(committedUsdc.toFixed(6)),
		placed,
		heldByCondition,
		heldByEvent,
		openBids,
		tail,
		filledNotionalUsdc: Number(filledNotionalUsdc.toFixed(6)),
	};
}

function explicitlyResolved(c: SportsMoneylineCandidate): boolean {
	return (c.umaResolutionStatus ?? "").toLowerCase() === "resolved";
}

/**
 * Pure: why an owned bid must be cancelled, or null to keep it. Only a positive
 * observation cancels (UNKNOWN_KEEPS_BIDS).
 */
export function cancelReasonFor(
	bid: OwnedBid,
	observed: SportsMoneylineCandidate | undefined,
): string | null {
	if (!observed) return null;
	if (observed.refusal === "market_closed") return "market_closed";
	if (observed.refusal === "not_accepting_orders")
		return "not_accepting_orders";
	if (observed.refusal === "protocol_unsupported")
		return "protocol_unsupported";
	if (explicitlyResolved(observed)) return "uma_resolved";
	if (observed.fact === null) {
		// The event was read and no longer maps a final (score/period change,
		// draw, mapping refusal): the winner mapping changed.
		return observed.refusal === "event_not_read"
			? null
			: "winner_mapping_changed";
	}
	if (bid.tokenId !== null && observed.fact.winnerTokenId !== bid.tokenId)
		return "winner_mapping_changed";
	if (observed.fact.pendingReview === true) return "under_review";
	return null;
}

function toPlannerCandidate(
	c: SportsMoneylineCandidate,
	book: ClobBookTop | undefined,
	placedLevels: readonly number[],
	heldCostUsdc: number,
): LateSettleCandidate {
	return {
		conditionId: c.conditionId,
		slug: c.eventSlug,
		winningTokenId: c.winningTokenId ?? "",
		losingTokenId: c.losingTokenId ?? "",
		bestAsk: book?.bestAsk ?? null,
		tickSize: book?.tickSize ?? c.tickSize,
		minOrderShares: book?.minOrderShares ?? c.minOrderShares,
		makerFeePerShare: c.makerFeePerShare,
		bookObservedAtMs: book?.observedAtMs ?? null,
		placedLevels,
		heldCostUsdc: Number(heldCostUsdc.toFixed(6)),
		resultFact: c.fact
			? {
					sourceId: c.fact.sourceId,
					sourceUri: c.fact.sourceUri,
					eventId: c.fact.eventId,
					gameId: c.fact.gameId,
					winnerTokenId: c.fact.winnerTokenId,
					status: c.fact.status,
					pendingReview: c.fact.pendingReview,
					publishedAtMs: c.fact.publishedAtMs,
					observedAtMs: c.fact.observedAtMs,
				}
			: null,
	};
}

function errorDetail(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Known no-order venue outcomes: the order never reached the book. */
function knownNoOrder(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const name = err.name;
	return (
		name === "ClobRejectionError" ||
		(name === "PolyTradeExecutorError" &&
			(err as Error & { code?: string }).code === "not_authorized")
	);
}

/** Never let a delayed receipt overwrite a later terminal write. A timeout
 * ends this continuation; the underlying write remains owned until it settles.
 * Cleanup retries after it, rather than queueing stale writes in the background.
 */
async function persistOrderWrite(
	deps: { memory?: LateSettleMemory },
	clientOrderId: string,
	write: () => Promise<void>,
): Promise<void> {
	const writes = deps.memory?.pendingLedgerWrites;
	let previous = writes?.get(clientOrderId);
	while (previous) {
		await withDeadline(previous, "prior ledger write");
		previous = writes?.get(clientOrderId);
	}
	const pending = write();
	writes?.set(clientOrderId, pending);
	// Observe both outcomes without creating an unhandled rejected promise.
	void pending.then(
		() => {
			if (writes?.get(clientOrderId) === pending) writes.delete(clientOrderId);
		},
		() => {
			if (writes?.get(clientOrderId) === pending) writes.delete(clientOrderId);
		},
	);
	await withDeadline(pending, "ledger write");
}

/** One trading tick for one assignment. Throws only on an unreadable ledger. */
export async function runLateSettleTick(
	deps: LateSettleTickDeps,
): Promise<LateSettleTickResult> {
	// Bound the await at each port. A late dependency completion has no
	// continuation into a later dispatch. Cleanup keeps its independent budget.
	if (deps.stopped?.() || deps.signal?.aborted)
		return {
			placed: 0,
			refused: 0,
			cancelled: 0,
			fillsObserved: 0,
			plan: null,
		};
	const original = deps;
	const tickCall = <T>(call: () => Promise<T>, label: string): Promise<T> => {
		if (original.signal?.aborted || original.stopped?.())
			return Promise.reject(new VenueDeadlineError(label));
		return withDeadline(call(), label, VENUE_CALL_DEADLINE_MS, original.signal);
	};
	const originalRecordAck = original.ledger.recordMakerCancelAck;
	deps = {
		...original,
		client: {
			listMoneylineEvents: (p) =>
				tickCall(
					() => original.client.listMoneylineEvents(p),
					"listMoneylineEvents",
				),
			readSportsEvents: (p) =>
				tickCall(() => original.client.readSportsEvents(p), "readSportsEvents"),
			getBookTop: (...args) =>
				tickCall(() => original.client.getBookTop(...args), "getBookTop"),
		},
		venueFor: (mode) => tickCall(() => original.venueFor(mode), "venueFor"),
		ledger: {
			listRows: (...args) =>
				tickCall(() => original.ledger.listRows(...args), "listRows"),
			claimPending: (input) => {
				// Own the underlying claim, not just its bounded wait. An
				// unknown insert cannot be treated as available capacity.
				let owned: Promise<void>;
				const claim = original.ledger.claimPending(input);
				owned = claim
					.then(
						() => undefined,
						() => undefined,
					)
					.finally(() => original.memory.pendingClaims.delete(owned));
				original.memory.pendingClaims.add(owned);
				return withDeadline(
					claim,
					"claimPending",
					VENUE_CALL_DEADLINE_MS,
					original.signal,
				);
			},
			markOrderId: (p) => original.ledger.markOrderId(p),
			markError: (p) => original.ledger.markError(p),
			markCanceled: (p) => original.ledger.markCanceled(p),
			...(originalRecordAck
				? { recordMakerCancelAck: (p) => originalRecordAck(p) }
				: {}),
			recordDecision: (p) =>
				withDeadline(original.ledger.recordDecision(p), "recordDecision"),
		},
	};
	const { assignment, now, memory } = deps;
	const started = now();
	const log = deps.logger.child({
		component: "late-settle",
		billing_account_id: assignment.billingAccountId,
		assignment_id: assignment.assignmentId,
	});
	const config = assignment.config;
	const levelTargets = config.levels.map((l) =>
		lateSettleTargetId(levelKey(l)),
	);
	await retryOrphanCancels(deps, log);
	let saturated = false;
	const readRows = async () => {
		const batches = await Promise.all(
			levelTargets.map((t) => deps.ledger.listRows(t, ROW_LIST_LIMIT)),
		);
		saturated ||= batches.some((batch) => batch.length >= ROW_LIST_LIMIT);
		return batches.flat();
	};
	const rows0 = await readRows();
	const reconciled = await reconcileAmbiguousPlacements(deps, rows0, log);
	const rows = reconciled > 0 ? await readRows() : rows0;
	const book0 = summarizeLateSettleRows(rows);
	for (const row of rows) {
		if (
			row.order_id &&
			!isLedgerRestingOrder(row) &&
			!memory.orphans.has(row.order_id)
		)
			memory.ownedOrders.delete(row.order_id);
		if (!isLedgerRestingOrder(row)) {
			forgetNotFound(memory, row.client_order_id);
			memory.settledNotFoundOrders.delete(row.client_order_id);
		}
		if (row.order_id) memory.persistedOrderIds.add(row.client_order_id);
	}
	for (const bid of book0.openBids) {
		if (
			bid.row.order_id &&
			!memory.settledNotFoundOrders.has(bid.row.client_order_id)
		)
			memory.ownedOrders.set(bid.row.order_id, {
				...memory.ownedOrders.get(bid.row.order_id),
				orderId: bid.row.order_id,
				mode: bid.row.mode,
				clientOrderId: bid.row.client_order_id,
				conditionId: bid.conditionId,
				level: bid.level,
				partial:
					bid.row.status === "partial" ||
					(numAttr(bid.row, "filled_size_usdc") ?? 0) > 0,
			});
	}

	// Fill observation: one `.filled` line per state change of an owned row.
	let fillsObserved = 0;
	for (const row of rows) {
		const id = parseLateSettleFillId(row.fill_id);
		if (!id) continue;
		const filledUsdc = numAttr(row, "filled_size_usdc") ?? 0;
		if (
			!(row.status === "filled" || row.status === "partial" || filledUsdc > 0)
		)
			continue;
		const state = `${row.status}:${filledUsdc}`;
		if (memory.fillsLogged.get(row.client_order_id) === state) continue;
		memory.fillsLogged.set(row.client_order_id, state);
		fillsObserved += 1;
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_FILLED,
				condition_id: id.conditionId,
				event_id: id.eventId,
				price_level: id.level,
				client_order_id: row.client_order_id,
				order_id: row.order_id,
				status: row.status,
				filled_size_usdc: filledUsdc,
				mode: row.mode,
				protocol: memory.protocolByCondition.get(id.conditionId) ?? null,
				// Upper bound: post time → the tick that first saw the fill.
				fill_latency_ms: now() - row.created_at.getTime(),
			},
			"late-settle fill observed",
		);
	}

	// Trigger read: which games ended, which are live.
	const page = await deps.client.listMoneylineEvents({
		endDateMin: new Date(started - LATE_SETTLE_LOOKBACK_MS),
		endDateMax: new Date(started),
		...(deps.signal ? { signal: deps.signal } : {}),
	});
	// A separate bounded page cannot consume the final-detection page budget.
	// Gamma filters market endDate, which is not always the game start.
	let future: Awaited<
		ReturnType<LateSettleTriggerClient["listMoneylineEvents"]>
	> | null = null;
	let futureError = false;
	if (
		memory.lastLookaheadMs === null ||
		started - memory.lastLookaheadMs >= 60_000
	) {
		memory.lastLookaheadMs = started;
		try {
			future = await deps.client.listMoneylineEvents({
				endDateMin: new Date(started),
				endDateMax: new Date(started + 60 * 60 * 1000),
				signal: deps.signal
					? AbortSignal.any([deps.signal, AbortSignal.timeout(1500)])
					: AbortSignal.timeout(1500),
			});
		} catch {
			futureError = true;
		}
		const watch = [
			...new Map(
				[...page.events, ...(future?.events ?? [])].map((e) => [e.eventId, e]),
			).values(),
		]
			.filter((e) => !e.ended)
			.map((e) => {
				const start = e.eventStartTime ?? e.marketGameStartTime ?? null;
				const startMs = start === null ? NaN : Date.parse(start);
				return {
					event_id: e.eventId,
					slug: e.eventSlug,
					live: e.sourceLive ?? null,
					ended: e.sourceEnded ?? null,
					period: e.period ?? null,
					event_start_time: e.eventStartTime ?? null,
					market_game_start_time: e.marketGameStartTime ?? null,
					market_end_date: e.marketEndDate ?? null,
					event_end_date: e.eventEndDate ?? null,
					expected_finish: null,
					venue_resolution: null,
					cash_return: null,
					reason: e.live
						? "live_awaiting_final"
						: Number.isFinite(startMs) && startMs > started
							? "pending_kickoff"
							: "unknown",
				};
			});
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_TICK,
				phase: "watchlist",
				source: "polymarket-gamma-markets",
				observed_at: new Date(now()).toISOString(),
				coverage_filter: "market_end_date",
				coverage_min: new Date(started - LATE_SETTLE_LOOKBACK_MS).toISOString(),
				coverage_max: new Date(started + 60 * 60 * 1000).toISOString(),
				coverage_note:
					"end date is not always kickoff; later end dates are outside coverage",
				current_page_saturated: page.pageSaturated,
				future_page_saturated: future?.pageSaturated ?? null,
				future_read_failed: futureError,
				watchlist_total: watch.length,
				watchlist_truncated: watch.length > 50,
				watchlist: watch.slice(0, 50),
			},
			"late-settle watchlist",
		);
	}
	const liveEvents = page.events.filter((e) => e.live && !e.ended).length;
	for (const e of page.events) {
		if (e.live && !e.ended) memory.seenLiveEvents.add(e.eventId);
	}
	// bug.5129 PRE_WARM — fill placement metadata for in-progress games' tokens
	// so the post after the final pays no cold reads. Fire-and-forget, bounded.
	if (deps.warmMarket) {
		const toWarm = [
			...page.events.filter((e) => e.live && !e.ended),
			...(future?.events ?? []).filter((e) => {
				const start = Date.parse(
					e.eventStartTime ?? e.marketGameStartTime ?? "",
				);
				return (
					!e.ended &&
					!e.live &&
					start > started &&
					start <= started + 60 * 60 * 1000
				);
			}),
		]
			.flatMap((e) => e.tokenIds ?? [])
			.filter((t) => !memory.warmedTokens.has(t))
			.slice(0, MAX_WARM_TOKENS_PER_TICK);
		for (const tokenId of toWarm) {
			memory.warmedTokens.add(tokenId);
			void deps.warmMarket(tokenId).catch(() => undefined);
		}
	}
	const tickNow = now();
	for (const e of page.events) {
		if (e.ended && !memory.firstSeenEndedMs.has(e.eventId)) {
			memory.firstSeenEndedMs.set(e.eventId, tickNow);
		}
	}
	const slugByEvent = new Map(page.events.map((e) => [e.eventId, e.eventSlug]));
	// Newest-ended first, so a game that just ended wins the read cap.
	const newEnded = page.events
		.filter((e) => e.ended && !memory.processedEvents.has(e.eventId))
		.map((e) => e.eventId)
		.sort(
			(a, b) =>
				(memory.firstSeenEndedMs.get(b) ?? 0) -
				(memory.firstSeenEndedMs.get(a) ?? 0),
		);
	const ownedEvents = [...new Set(book0.openBids.map((b) => b.eventId))];
	const readIds = [...new Set([...ownedEvents, ...newEnded])].slice(
		0,
		MAX_EVENT_READS,
	);
	const eventObservations =
		readIds.length === 0
			? []
			: await deps.client.readSportsEvents({
					eventIds: readIds,
					observedAtMs: now,
					...(deps.signal ? { signal: deps.signal } : {}),
				});
	const observed = eventObservations.filter(
		(o): o is SportsMoneylineCandidate => "conditionId" in o,
	);
	const unavailableEvents = eventObservations.filter(
		(o): o is SportsEventUnavailable => !("conditionId" in o),
	);
	const unavailableIds = new Set(unavailableEvents.map((o) => o.eventId));
	const observedAtMs = now();
	const byCondition = new Map(observed.map((c) => [c.conditionId, c]));
	for (const c of observed) {
		if (c.fact !== null && !memory.firstFinalReadMs.has(c.conditionId)) {
			memory.firstFinalReadMs.set(c.conditionId, c.fact.observedAtMs);
		}
	}

	// Cancels first: they free cash for this tick's plan once confirmed.
	let cancelled = 0;
	for (const bid of book0.openBids) {
		if (memory.settledNotFoundOrders.has(bid.row.client_order_id)) continue;
		const reason = cancelReasonFor(bid, byCondition.get(bid.conditionId));
		if (reason === null || !bid.row.order_id) continue;
		const outcome = await cancelOwnedBid(deps, bid, reason, log);
		if (outcome) cancelled += 1;
	}

	// An unresolved insert owns unknown capacity. Continue observing and
	// canceling existing bids above, but never allocate against that capacity.
	if (memory.pendingClaims.size > 0)
		throw new Error("late-settle claim unresolved; planning refused");

	// Plan only on new finals with an unplaced level inside the age window.
	const placedFor = (conditionId: string) =>
		book0.placed.get(conditionId) ?? [];
	const nowForAge = now();
	const excluded: { source: SportsMoneylineCandidate; reason: string }[] = [];
	const fresh = observed.filter((c) => {
		const exclude = (reason: string) => {
			excluded.push({ source: c, reason });
			return false;
		};
		if (c.refusal !== null) return exclude(c.refusal);
		if (explicitlyResolved(c)) return exclude("uma_resolved");
		if (c.fact === null) return exclude("no_official_final");
		if (!c.winningTokenId) return exclude("token_mapping_invalid");
		if ((nowForAge - c.fact.publishedAtMs) / 1000 > config.maxFinalAgeSec)
			return exclude("final_too_old");
		const placed = placedFor(c.conditionId);
		if (
			!config.levels.some(
				(l) => !placed.some((p) => levelKey(p) === levelKey(l)),
			)
		)
			return exclude("already_placed");
		return true;
	});
	const books = new Map<string, ClobBookTop>();
	let bookErrors = 0;
	for (const c of fresh.slice(0, MAX_BOOK_READS)) {
		const tokenId = c.winningTokenId as string;
		if (books.has(tokenId)) continue;
		try {
			books.set(
				tokenId,
				await deps.client.getBookTop(tokenId, now, deps.signal),
			);
		} catch {
			bookErrors += 1;
		}
	}
	// An incomplete history cannot authorize new orders or establish tail risk.
	// Keep the cancellation pass above available for the visible active rows.
	if (saturated)
		throw new Error("late-settle ledger history saturated; planning refused");
	// Re-read after cancels, and refuse if that read is also incomplete.
	const rows1 = cancelled > 0 ? await readRows() : rows;
	if (saturated)
		throw new Error("late-settle ledger history saturated; planning refused");
	const book1 = cancelled > 0 ? summarizeLateSettleRows(rows1) : book0;
	const finals = observed.filter((c) => c.fact !== null);
	const nowMs = now();
	const evaluation = evaluateAlgorithm({
		definition: ALGORITHM_DEFINITIONS["poly.late-settle"],
		input: {
			nowMs,
			committedCashUsdc: book1.committedUsdc,
			tailHistory: book1.tail,
			candidates: fresh.map((c) =>
				toPlannerCandidate(
					c,
					books.get(c.winningTokenId as string),
					book1.placed.get(c.conditionId) ?? [],
					Math.max(
						book1.heldByCondition.get(c.conditionId) ?? 0,
						book1.heldByEvent.get(c.fact?.eventId ?? "") ?? 0,
					),
				),
			),
		},
		config,
		implementationRevision: deps.implementationRevision,
		assignmentId: assignment.assignmentId,
		correlationId: `late-settle:${assignment.billingAccountId}:${nowMs}`,
	});
	const plan = (evaluation.decision.diagnostics.source_plan ??
		null) as LateSettlePlan | null;
	const byConditionFresh = new Map(fresh.map((c) => [c.conditionId, c]));

	// Decisions append independently of execution slots. Even a blocked or empty
	// evaluation needs its snapshot and run facts; a skipped row is never a fill.
	const recordRefusal = (r?: LateSettleRow, index = 0) =>
		deps.ledger.recordDecision({
			target_id: lateSettleTargetId(
				r?.level == null ? "evaluation" : levelKey(r.level),
			),
			fill_id: `${evaluation.lineage.correlation_id}:decision:${index}`,
			outcome: "skipped",
			reason: r?.reason ?? evaluation.decision.reason,
			intent: {
				...evaluation.lineage,
				run_id: evaluation.lineage.correlation_id,
				run_facts: evaluation.runFacts,
				decision_status: evaluation.decision.status,
				decision_reason: evaluation.decision.reason,
				...(r
					? {
							condition_id: r.conditionId,
							token_id: r.tokenId,
							price_level: r.level,
							detail: r.detail,
							planner_row: r,
						}
					: { diagnostics: evaluation.decision.diagnostics }),
			},
			receipt: null,
			decided_at: new Date(nowMs),
			lineage: evaluation.lineage,
			input_snapshot: evaluation.inputSnapshot,
		});
	// These observations never entered the planner. Save their actual source
	// facts separately, rather than fabricating a book, result or planner row.
	let refused = 0;
	// An unavailable event has no market identity. Save its exact source refusal
	// without manufacturing a candidate or treating the scan as empty success.
	for (const [index, observation] of unavailableEvents.entries()) {
		await deps.ledger.recordDecision({
			target_id: lateSettleTargetId("evaluation"),
			fill_id: `${evaluation.lineage.correlation_id}:event:${index}`,
			outcome: "skipped",
			reason: observation.refusal,
			intent: {
				...evaluation.lineage,
				run_id: evaluation.lineage.correlation_id,
				run_facts: evaluation.runFacts,
				decision_status: evaluation.decision.status,
				decision_reason: evaluation.decision.reason,
				event_id: observation.eventId,
				observed_at_ms: observation.observedAtMs,
				detail: observation.refusal,
				source_observation: observation,
			},
			receipt: null,
			decided_at: new Date(nowMs),
			lineage: evaluation.lineage,
			input_snapshot: evaluation.inputSnapshot,
		});
		refused += 1;
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
				...evaluation.lineage,
				event_id: observation.eventId,
				observed_at_ms: observation.observedAtMs,
				reason: observation.refusal,
				detail: observation.refusal,
			},
			"late-settle event unavailable before planning",
		);
	}
	for (const [index, { source, reason }] of excluded.entries()) {
		await deps.ledger.recordDecision({
			target_id: lateSettleTargetId("evaluation"),
			fill_id: `${evaluation.lineage.correlation_id}:candidate:${index}`,
			outcome: "skipped",
			reason,
			intent: {
				...evaluation.lineage,
				run_id: evaluation.lineage.correlation_id,
				run_facts: evaluation.runFacts,
				decision_status: evaluation.decision.status,
				decision_reason: evaluation.decision.reason,
				condition_id: source.conditionId,
				token_id: source.winningTokenId,
				event_slug: source.eventSlug,
				observed_at_ms: source.fact?.observedAtMs ?? observedAtMs,
				detail: reason,
				source_candidate: source,
			},
			receipt: null,
			decided_at: new Date(nowMs),
			lineage: evaluation.lineage,
			input_snapshot: evaluation.inputSnapshot,
		});
		// Consumed levels are bookkeeping; skips never burn another slot.
		if (reason === "already_placed") continue;
		refused += 1;
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
				...evaluation.lineage,
				condition_id: source.conditionId,
				event_slug: source.eventSlug,
				token_id: source.winningTokenId,
				observed_at_ms: source.fact?.observedAtMs ?? observedAtMs,
				reason,
				detail: reason,
				uma_resolution_status: source.umaResolutionStatus,
			},
			"late-settle candidate refused before planning",
		);
	}
	if (
		!plan?.rows.length &&
		excluded.length === 0 &&
		unavailableEvents.length === 0
	)
		await recordRefusal();
	// Save every nonallocated row before any claim or dispatch, including
	// already_placed bookkeeping. A failed write fails this evaluation closed.
	for (const [index, r] of (plan?.rows ?? []).entries()) {
		if (r.reason !== "allocated") await recordRefusal(r, index);
	}

	let placed = 0;
	const toPlace: { r: LateSettleRow; source: SportsMoneylineCandidate }[] = [];
	for (const r of plan?.rows ?? []) {
		const source = byConditionFresh.get(r.conditionId);
		if (!source?.fact) continue;
		if (r.reason !== "allocated") {
			// Market-level "already placed" is bookkeeping, not a refusal.
			if (r.detail === "already_placed") continue;
			refused += 1;
			log.info(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
					...evaluation.lineage,
					condition_id: r.conditionId,
					event_slug: r.slug,
					token_id: r.tokenId,
					price_level: r.level,
					reason: r.reason,
					detail: r.detail,
					ask: r.ask,
					final_latency_ms: nowMs - source.fact.publishedAtMs,
					uma_resolution_status: source.umaResolutionStatus,
					result_score: source.fact.score,
				},
				"late-settle level refused",
			);
			continue;
		}
		toPlace.push({ r, source });
	}
	// SPEED — every allocated level posts concurrently (each idempotent by its
	// ledger PK, each with its own venue deadline), so read→post is about one
	// venue round trip instead of one per level.
	const outcomes = await Promise.all(
		toPlace.map(({ r, source }) =>
			placeLevel(
				deps,
				r,
				source,
				evaluation,
				nowMs,
				log,
				books.get(r.tokenId)?.bestBid ?? null,
				books.get(r.tokenId)?.observedAtMs ?? null,
			),
		),
	);
	for (const ok of outcomes) {
		if (ok === "placed") placed += 1;
		else if (ok === "refused") refused += 1;
	}
	// SETTLE_WATCH — an ended event is processed only once it yields a final
	// fact outside the entry window, a definitive refusal, or SETTLE_WATCH_MS
	// passes since it was first seen ended. Gamma flips `ended` seconds before
	// the period/score settle, so a not-yet-final read is re-read next tick.
	const readSet = new Set(readIds);
	const bySlug = new Map<string, SportsMoneylineCandidate[]>();
	for (const c of observed) {
		bySlug.set(c.eventSlug, [...(bySlug.get(c.eventSlug) ?? []), c]);
	}
	for (const id of newEnded) {
		if (!readSet.has(id) || unavailableIds.has(id)) continue;
		const cands = bySlug.get(slugByEvent.get(id) ?? "") ?? [];
		const facts = cands.filter((c) => c.fact !== null);
		const timedOut =
			nowMs - (memory.firstSeenEndedMs.get(id) ?? nowMs) > SETTLE_WATCH_MS;
		let done: boolean;
		if (facts.length > 0) {
			done = facts.every(
				(c) =>
					(nowMs - (c.fact?.publishedAtMs ?? nowMs)) / 1000 >
					config.maxFinalAgeSec,
			);
		} else {
			done =
				timedOut ||
				(cands.length > 0 &&
					cands.every((c) => DEFINITIVE_REFUSALS.has(c.refusal ?? "")));
			for (const c of cands) {
				log.info(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_DECISION,
						phase: "ended_not_final",
						event_id: id,
						event_slug: c.eventSlug,
						condition_id: c.conditionId,
						refusal: c.refusal,
						observed_ended: c.observed?.ended ?? null,
						observed_period: c.observed?.period ?? null,
						observed_score: c.observed?.score ?? null,
						observed_version: c.observed?.version ?? null,
						observed_accepting_orders: c.observed?.acceptingOrders ?? null,
						uma_resolution_status: c.umaResolutionStatus,
						watching: !done,
						since_first_seen_ended_ms:
							nowMs - (memory.firstSeenEndedMs.get(id) ?? nowMs),
					},
					"late-settle ended event not yet an official final",
				);
			}
		}
		if (done) memory.processedEvents.add(id);
	}

	log.info(
		{
			event: EVENT_NAMES.POLY_LATE_SETTLE_TICK,
			...evaluation.lineage,
			events_returned: page.marketsReturned,
			page_saturated: page.pageSaturated,
			live_events: liveEvents,
			new_ended_events: newEnded.length,
			events_read: readIds.length,
			official_finals: finals.length,
			fresh_finals: fresh.length,
			book_reads: books.size,
			book_errors: bookErrors,
			placed,
			refused,
			cancelled,
			fills_observed: fillsObserved,
			open_bids: book1.openBids.length,
			posted_total: rows.filter((r) => r.order_id).length,
			filled_total: rows.filter(
				(r) =>
					r.status === "filled" ||
					r.status === "partial" ||
					(numAttr(r, "filled_size_usdc") ?? 0) > 0,
			).length,
			cancelled_total: rows.filter((r) => r.status === "canceled").length,
			filled_notional_usdc: book1.filledNotionalUsdc,
			committed_usdc: book1.committedUsdc,
			allocated_cash_usdc: config.allocatedCashUsdc,
			tail_entered: book1.tail.entered,
			tail_to_zero: book1.tail.toZero,
			reasons: plan?.reasonCounts ?? null,
			decision_status: evaluation.decision.status,
			decision_reason: evaluation.decision.reason,
			duration_ms: now() - started,
		},
		"late-settle tick",
	);
	return { placed, refused, cancelled, fillsObserved, plan };
}

async function placeLevel(
	deps: LateSettleTickDeps,
	r: LateSettleRow,
	source: SportsMoneylineCandidate,
	evaluation: ReturnType<typeof evaluateAlgorithm>,
	nowMs: number,
	log: LoggerPort,
	bestBidAtPost: number | null,
	bookObservedAtMs: number | null,
): Promise<"placed" | "refused" | "duplicate"> {
	const { assignment } = deps;
	const fact = source.fact;
	if (!fact || r.level === null || r.notionalUsdc === null) return "refused";
	const level = r.level;
	const targetId = lateSettleTargetId(levelKey(r.level));
	const fillId = lateSettleFillId(fact.eventId, r.conditionId, r.level);
	const clientOrderId = clientOrderIdFor(
		assignment.billingAccountId,
		targetId,
		fillId,
	);
	const lineage: AlgorithmLineage = {
		...evaluation.lineage,
		correlation_id: clientOrderId,
	};
	const intent: OrderIntent = {
		provider: "polymarket",
		market_id: `prediction-market:polymarket:${r.conditionId}`,
		outcome: fact.winnerName,
		side: "BUY",
		size_usdc: r.notionalUsdc,
		limit_price: r.level,
		client_order_id: clientOrderId,
		attributes: {
			token_id: r.tokenId,
			condition_id: r.conditionId,
			event_slug: source.eventSlug,
			title: source.question,
			orderType: "GTC",
			placement: "limit",
			post_only: true,
			// #443 ledger vocabulary: the ladder level of this order.
			quote_level: levelKey(r.level),
			position_branch: "late_settle",
			...lineage,
		},
	};
	const finalLatencyMs = nowMs - fact.publishedAtMs;
	const common = {
		...lineage,
		condition_id: r.conditionId,
		event_id: fact.eventId,
		event_slug: source.eventSlug,
		token_id: r.tokenId,
		price_level: r.level,
		size_usdc: r.notionalUsdc,
		shares: r.shares,
		client_order_id: clientOrderId,
		final_latency_ms: finalLatencyMs,
		uma_resolution_status: source.umaResolutionStatus,
		protocol: source.protocolVersion ?? null,
		result_score: fact.score,
		result_winner: fact.winnerName,
		result_finished_at: new Date(fact.publishedAtMs).toISOString(),
	};
	deps.memory.protocolByCondition.set(
		r.conditionId,
		source.protocolVersion ?? null,
	);
	log.info(
		{
			event: EVENT_NAMES.POLY_LATE_SETTLE_DECISION,
			phase: "intent",
			...common,
		},
		"late-settle placement intent",
	);
	const decisionBase = {
		target_id: targetId,
		fill_id: fillId,
		intent: {
			...intent.attributes,
			...common,
			side: "BUY",
			limit_price: r.level,
			// H3 replay: join(canonical_input, run_facts) rebuilds the planner input.
			run_id: evaluation.lineage.correlation_id,
			run_facts: evaluation.runFacts,
		},
		decided_at: new Date(nowMs),
		lineage,
		input_snapshot: evaluation.inputSnapshot,
	};
	// STOP_WINS — a tick that outlives stop() or its deadline places nothing.
	if (deps.stopped?.() || deps.signal?.aborted) return "refused";
	let mode: LedgerMode;
	try {
		const claim = await deps.ledger.claimPending({
			target_id: targetId,
			fill_id: fillId,
			observed_at: new Date(fact.observedAtMs),
			intent,
			input_snapshot: evaluation.inputSnapshot,
		});
		// ONE_PLACEMENT_PER_LEVEL — the PK already holds this level.
		if (!claim.inserted) return "duplicate";
		mode = claim.mode;
	} catch (err: unknown) {
		// The one-open-per-(account, level target, market, token) index already
		// holds this level: already placed, a no-op.
		if (err instanceof Error && err.name === "AlreadyRestingError") {
			return "duplicate";
		}
		log.warn(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
				...common,
				reason: "pending_insert_failed",
				detail: errorDetail(err),
			},
			"late-settle placement refused before the venue",
		);
		return "refused";
	}
	try {
		// A planned decision is not a completed placement. Its immutable run
		// facts must be durable before any venue dispatch can start.
		await withDeadline(
			deps.ledger.recordDecision({
				...decisionBase,
				outcome: "skipped",
				reason: "planned",
				receipt: null,
				mode_override: mode,
			}),
			"planned decision",
			VENUE_CALL_DEADLINE_MS,
			deps.signal,
		);
	} catch (err) {
		log.warn(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
				...common,
				reason: "decision_write_failed",
				detail: errorDetail(err),
			},
			"late-settle decision not durable; no dispatch",
		);
		return "refused";
	}
	try {
		const venue = await deps.venueFor(mode);
		const dispatchNow = deps.now();
		if (
			deps.stopped?.() ||
			deps.signal?.aborted ||
			bookObservedAtMs === null ||
			!Number.isFinite(bookObservedAtMs) ||
			deps.stopSignal?.aborted ||
			dispatchNow - bookObservedAtMs > assignment.config.bookMaxAgeSec * 1000 ||
			dispatchNow < bookObservedAtMs ||
			!Number.isFinite(fact.observedAtMs) ||
			!Number.isFinite(fact.publishedAtMs) ||
			fact.publishedAtMs > fact.observedAtMs ||
			dispatchNow < fact.observedAtMs ||
			dispatchNow - fact.observedAtMs >
				assignment.config.resultMaxAgeSec * 1000 ||
			dispatchNow - fact.publishedAtMs > assignment.config.maxFinalAgeSec * 1000
		) {
			// No venue call happened: the row is a known non-order.
			await persistOrderWrite(deps, clientOrderId, () =>
				deps.ledger.markError({
					client_order_id: clientOrderId,
					error: "tick_aborted",
					non_execution_proof: {
						source: "pre_dispatch_retirement",
						reason: "tick_aborted",
						observed_at: new Date(deps.now()).toISOString(),
					},
				}),
			).catch(() => undefined);
			log.info(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
					...common,
					reason: "tick_aborted",
				},
				"late-settle placement skipped: tick aborted or job stopped",
			);
			return "refused";
		}
		const placeStarted = deps.now();
		let placementTimedOut = false;
		const placement = venue.placeBuy({
			...intent,
			dispatch_deadline_at_ms: Math.min(
				bookObservedAtMs + assignment.config.bookMaxAgeSec * 1000,
				fact.observedAtMs + assignment.config.resultMaxAgeSec * 1000,
				fact.publishedAtMs + assignment.config.maxFinalAgeSec * 1000,
			),
			...(deps.stopSignal ? { dispatch_signal: deps.stopSignal } : {}),
		});
		// A deadline does not cancel the underlying request; own late receipts.
		let cleanup: Promise<void>;
		cleanup = placement
			.then(async (lateReceipt) => {
				if (!placementTimedOut) return;
				const orphan: OrphanOrder = {
					orderId: lateReceipt.order_id,
					receipt: lateReceipt,
					venue,
					mode,
					clientOrderId,
					conditionId: r.conditionId,
					level,
				};
				await cancelOrphan(
					deps,
					venue,
					orphan,
					common,
					"late placement receipt",
					log,
				);
			})
			.catch((err: unknown) =>
				log.error(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_PLACEMENT_UNKNOWN,
						detail: errorDetail(err),
					},
					"late placement cleanup failed",
				),
			)
			.finally(() => {
				deps.memory.pendingPlacements.delete(cleanup);
			});
		deps.memory.pendingPlacements.add(cleanup);
		let receipt: Awaited<typeof placement>;
		try {
			receipt = await withDeadline(
				placement,
				"placeBuy",
				VENUE_PLACE_DEADLINE_MS,
			);
		} catch (err) {
			if (err instanceof VenueDeadlineError) placementTimedOut = true;
			throw err;
		}
		const venuePlaceMs = deps.now() - placeStarted;
		const owned: OrphanOrder = {
			orderId: receipt.order_id,
			receipt,
			venue,
			mode,
			clientOrderId,
			conditionId: r.conditionId,
			level: r.level,
		};
		deps.memory.ownedOrders.set(owned.orderId, owned);
		if (deps.stopped?.()) {
			await cancelOrphan(
				deps,
				venue,
				owned,
				common,
				"job stopped during placement",
				log,
			);
			return "refused";
		}
		try {
			await persistOrderWrite(deps, clientOrderId, () =>
				deps.ledger.markOrderId({
					client_order_id: clientOrderId,
					receipt,
				}),
			);
			deps.memory.persistedOrderIds.add(clientOrderId);
		} catch (writeErr: unknown) {
			// The slot stays reserved even if terminal persistence also fails.
			await cancelOrphan(
				deps,
				venue,
				owned,
				common,
				errorDetail(writeErr),
				log,
			);
			return "refused";
		}
		if (deps.stopped?.()) {
			await cancelOrphan(
				deps,
				venue,
				owned,
				common,
				"job stopped during placement",
				log,
			);
			return "refused";
		}
		await deps.ledger
			.recordDecision({
				...decisionBase,
				outcome: "placed",
				reason: "allocated",
				receipt: {
					order_id: receipt.order_id,
					client_order_id: receipt.client_order_id,
					status: receipt.status,
					filled_size_usdc: receipt.filled_size_usdc,
					submitted_at: receipt.submitted_at,
				},
				mode_override: mode,
			})
			.catch((decisionErr: unknown) =>
				log.warn(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_PLACED,
						phase: "decision_write_failed",
						client_order_id: clientOrderId,
						order_id: receipt.order_id,
						detail: errorDetail(decisionErr),
					},
					"late-settle decision row failed after a recorded order",
				),
			);
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_PLACED,
				...common,
				mode,
				order_id: receipt.order_id,
				order_status: receipt.status,
				filled_size_usdc: receipt.filled_size_usdc,
				placed_latency_ms: deps.now() - fact.publishedAtMs,
				venue_place_ms: venuePlaceMs,
				// bug.5129 per-stage profile from the executor and adapter.
				stage_ms: receipt.attributes?.stage_ms ?? null,
				...placementTiming(deps, r.conditionId, fact, bestBidAtPost),
			},
			"late-settle bid placed",
		);
		return "placed";
	} catch (err: unknown) {
		const detail = errorDetail(err);
		const noOrder = knownNoOrder(err);
		const logWriteFailure = (step: string) => (writeErr: unknown) =>
			log.warn(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
					phase: `${step}_failed`,
					client_order_id: clientOrderId,
					detail: errorDetail(writeErr),
				},
				`late-settle ${step} failed after a venue refusal`,
			);
		if (noOrder) {
			await persistOrderWrite(deps, clientOrderId, () =>
				deps.ledger.markError({
					client_order_id: clientOrderId,
					error: detail,
					non_execution_proof: {
						source:
							err instanceof Error && err.name === "ClobRejectionError"
								? "venue_explicit_rejection"
								: "executor_authorize_denied",
						reason: detail,
						observed_at: new Date(deps.now()).toISOString(),
					},
				}),
			).catch(logWriteFailure("mark_error"));
		} else {
			// Ambiguous (timeout or unknown venue error): the row stays pending,
			// the slot stays blocked, exposure is bounded by this level's size.
			log.error(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_PLACEMENT_UNKNOWN,
					...common,
					mode,
					detail,
				},
				"late-settle placement outcome unknown; slot blocked",
			);
		}
		await deps.ledger
			.recordDecision({
				...decisionBase,
				outcome: "error",
				reason: noOrder ? "placement_failed" : "placement_ambiguous",
				receipt: null,
				mode_override: mode,
			})
			.catch(logWriteFailure("decision_write"));
		log.warn(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_REFUSED,
				...common,
				mode,
				reason: noOrder ? "placement_failed" : "placement_ambiguous",
				detail,
			},
			"late-settle placement refused by the venue",
		);
		return "refused";
	}
}

/**
 * Recover only a durable exact identity. Missing-ID submissions retain their
 * reservation: account token/price matches cannot identify the attempt. After
 * restart, automatic recovery is unavailable without an exact order identity.
 * The original placement promise still owns its own late receipt.
 */
export async function reconcileAmbiguousPlacements(
	deps: Pick<LateSettleTickDeps, "venueFor" | "ledger" | "memory" | "now"> &
		Partial<Pick<LateSettleTickDeps, "stopped" | "stopSignal">>,
	rows: readonly LedgerRow[],
	log: LoggerPort,
): Promise<number> {
	const pending = rows.filter(
		(r) =>
			isLedgerRestingOrder(r) &&
			!deps.memory.settledNotFoundOrders.has(r.client_order_id) &&
			(r.status === "pending" ||
				r.status === "canceled" ||
				r.status === "error") &&
			parseLateSettleFillId(r.fill_id) !== null,
	);
	if (pending.length === 0) return 0;
	let attached = 0;
	for (const row of pending) {
		const id = parseLateSettleFillId(row.fill_id);
		if (!id) continue;
		if (!row.order_id) {
			if (!deps.memory.unmatchedPending.has(row.client_order_id)) {
				deps.memory.unmatchedPending.add(row.client_order_id);
				log.warn(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_PLACEMENT_RECONCILED,
						phase: "unmatched",
						condition_id: id.conditionId,
						price_level: id.level,
						client_order_id: row.client_order_id,
					},
					"late-settle attempt identity unavailable; reservation retained, automatic recovery unavailable",
				);
			}
			continue;
		}
		const orderId = row.order_id;
		deps.memory.persistedOrderIds.add(row.client_order_id);
		let owned: OrphanOrder | undefined;
		try {
			const venue = await withDeadline(deps.venueFor(row.mode), "venueFor");
			owned = {
				orderId: orderId,
				venue,
				mode: row.mode,
				clientOrderId: row.client_order_id,
				conditionId: id.conditionId,
				level: id.level,
				partial:
					row.status === "partial" ||
					(numAttr(row, "filled_size_usdc") ?? 0) > 0,
			};
			deps.memory.ownedOrders.set(owned.orderId, owned);
			const cleanupOwns = () =>
				deps.stopped?.() ||
				deps.stopSignal?.aborted ||
				deps.memory.orphans.has(orderId) ||
				!deps.memory.ownedOrders.has(orderId);
			const cleanup = async () => {
				// A completed stop may already have retired the order. Never
				// re-persist a pre-stop observation after its terminal cleanup.
				if (
					owned &&
					(deps.memory.ownedOrders.has(orderId) ||
						deps.memory.orphans.has(orderId))
				)
					await cancelOrphan(
						deps,
						venue,
						owned,
						{},
						"reconciliation stopped",
						log,
					);
			};
			if (cleanupOwns()) {
				await cleanup();
				continue;
			}
			const observed = await withDeadline(venue.getOrder(orderId), "getOrder");
			if (cleanupOwns()) {
				await cleanup();
				continue;
			}
			if (
				observed &&
				"found" in observed &&
				observed.found.order_id !== orderId
			)
				throw new Error("getOrder identity mismatch");
			if (!("found" in observed)) {
				if (row.status === "canceled") {
					deps.memory.settledNotFoundOrders.add(row.client_order_id);
					forgetNotFound(deps.memory, row.client_order_id);
					deps.memory.ownedOrders.delete(orderId);
					deps.memory.orphans.delete(orderId);
					log.info(
						{
							event: EVENT_NAMES.POLY_LATE_SETTLE_PLACEMENT_RECONCILED,
							phase: "not_found_settled",
							condition_id: id.conditionId,
							price_level: id.level,
							client_order_id: row.client_order_id,
							order_id: orderId,
						},
						"late-settle canceled order not found on venue; order reconciler owns final fill resolution",
					);
					continue;
				}
				throw new Error("exact order observation unavailable");
			}
			const receipt = {
				...observed.found,
				client_order_id: row.client_order_id,
			};
			owned = { ...owned, receipt };
			deps.memory.ownedOrders.set(owned.orderId, owned);
			await persistOrderWrite(deps, row.client_order_id, () =>
				deps.ledger.markOrderId({
					client_order_id: row.client_order_id,
					receipt,
					observation: "venue_get_order",
				}),
			);
			if (cleanupOwns()) {
				await cleanup();
				continue;
			}
			if (receipt.status === "canceled" || receipt.status === "filled")
				deps.memory.ownedOrders.delete(orderId);
			attached += 1;
			deps.memory.unmatchedPending.delete(row.client_order_id);
			log.info(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_PLACEMENT_RECONCILED,
					phase: "attached",
					condition_id: id.conditionId,
					price_level: id.level,
					client_order_id: row.client_order_id,
					order_id: orderId,
					order_status: receipt.status,
				},
				"late-settle ambiguous placement reconciled to a live venue order",
			);
		} catch (err: unknown) {
			// A failed or late receipt write cannot abandon a known order. Reuse
			// existing cleanup, including its continuation after outstanding writes.
			const settled = owned?.venue
				? await cancelOrphan(
						deps,
						owned.venue,
						owned,
						{},
						errorDetail(err),
						log,
					)
				: false;
			if (!settled)
				log.warn(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_PLACEMENT_RECONCILED,
						phase: "error",
						condition_id: id.conditionId,
						price_level: id.level,
						client_order_id: row.client_order_id,
						detail: errorDetail(err),
					},
					"late-settle ambiguous placement reconcile failed; retried next tick",
				);
		}
	}
	return attached;
}

/** Latency split and context of one placement, from process memory. */
function placementTiming(
	deps: Pick<LateSettleTickDeps, "memory" | "now">,
	conditionId: string,
	fact: { eventId: string; publishedAtMs: number },
	bestBidAtPost: number | null,
): Record<string, number | boolean | null> {
	const firstRead = deps.memory.firstFinalReadMs.get(conditionId) ?? null;
	return {
		finish_to_read_ms:
			firstRead === null ? null : firstRead - fact.publishedAtMs,
		read_to_post_ms: firstRead === null ? null : deps.now() - firstRead,
		warm_final: deps.memory.seenLiveEvents.has(fact.eventId),
		best_bid_at_post: bestBidAtPost,
	};
}

/** bug.5135 — cancels allowed per order after the venue first answered not_found. */
export const NOT_FOUND_CANCEL_ATTEMPT_CAP = 3;

/**
 * bug.5135: true while this order may still be sent a cancel. After a
 * not_found answer, at most NOT_FOUND_CANCEL_ATTEMPT_CAP more cancels go out;
 * each answer is the same, and the order reconciler owns the resolution.
 */
function claimCancelAttempt(
	memory: LateSettleMemory | undefined,
	clientOrderId: string,
): boolean {
	if (!memory?.firstVenueNotFoundMs.has(clientOrderId)) return true;
	const sent = memory.notFoundCancelAttempts.get(clientOrderId) ?? 0;
	if (sent >= NOT_FOUND_CANCEL_ATTEMPT_CAP) return false;
	memory.notFoundCancelAttempts.set(clientOrderId, sent + 1);
	return true;
}

/** The venue found the order again: its not_found memory no longer applies. */
function forgetNotFound(
	memory: LateSettleMemory | undefined,
	clientOrderId: string,
): void {
	memory?.firstVenueNotFoundMs.delete(clientOrderId);
	memory?.notFoundCancelAttempts.delete(clientOrderId);
	memory?.orphanErrorLogged.delete(clientOrderId);
}

async function cancelVenueOrder(
	venue: LateSettleVenuePort,
	orderId: string,
): Promise<CancelOrderOutcome> {
	if (venue.cancelOrderWithOutcome) {
		return venue.cancelOrderWithOutcome(orderId);
	}
	await venue.cancelOrder(orderId);
	return { status: "unconfirmed" };
}

async function settleVenueNotFound(
	deps: Pick<LateSettleTickDeps, "ledger"> &
		Partial<Pick<LateSettleTickDeps, "memory" | "now">>,
	params: {
		orderId: string;
		clientOrderId: string;
		mode: LedgerMode;
		outcome: Exclude<CancelOrderOutcome, { status: "unconfirmed" }>;
	},
	log: LoggerPort,
	logEvent: string,
): Promise<void> {
	if (params.outcome.status === "canceled") {
		const observedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
		const recordAck = deps.ledger.recordMakerCancelAck;
		if (recordAck) {
			try {
				await persistOrderWrite(deps, params.clientOrderId, () =>
					recordAck({
						mode: params.mode,
						clientOrderId: params.clientOrderId,
						orderId: params.orderId,
						observedAt,
					}),
				);
			} catch (ackErr: unknown) {
				log.warn(
					{
						event: logEvent,
						phase: "cancel_ack_persist_failed",
						client_order_id: params.clientOrderId,
						order_id: params.orderId,
						detail: errorDetail(ackErr),
					},
					"late-settle cancel acknowledgment could not be persisted",
				);
			}
		}
		await persistOrderWrite(deps, params.clientOrderId, () =>
			deps.ledger.markCanceled({
				client_order_id: params.clientOrderId,
				reason: "ineligible",
				confirmed_cancel: { order_id: params.orderId, observed_at: observedAt },
			}),
		);
	} else {
		await persistOrderWrite(deps, params.clientOrderId, () =>
			deps.ledger.markCanceled({
				client_order_id: params.clientOrderId,
				reason: "ineligible",
			}),
		);
	}
	deps.memory?.settledNotFoundOrders.add(params.clientOrderId);
	forgetNotFound(deps.memory, params.clientOrderId);
	deps.memory?.venueNonRestingOrders.delete(params.clientOrderId);
	deps.memory?.orphans.delete(params.orderId);
	deps.memory?.ownedOrders.delete(params.orderId);
}

/** Own and confirm cleanup of a late, stopped or unpersisted order. */
async function cancelOrphan(
	deps: Pick<LateSettleTickDeps, "ledger" | "memory"> &
		Partial<Pick<LateSettleTickDeps, "now">>,
	venue: LateSettleVenuePort,
	orphan: OrphanOrder,
	common: Record<string, unknown>,
	writeError: string,
	log: LoggerPort,
): Promise<boolean> {
	// Own the order before any dependency can hang or fail.
	deps.memory.orphans.set(orphan.orderId, orphan);
	const isOrderIdDurable = () =>
		!orphan.receipt || deps.memory.persistedOrderIds.has(orphan.clientOrderId);
	const persistReceiptIfNeeded = async () => {
		const receipt = orphan.receipt;
		if (!receipt || deps.memory.persistedOrderIds.has(orphan.clientOrderId))
			return;
		await persistOrderWrite(deps, orphan.clientOrderId, () =>
			deps.ledger.markOrderId({
				client_order_id: orphan.clientOrderId,
				receipt,
			}),
		);
		deps.memory.persistedOrderIds.add(orphan.clientOrderId);
	};
	try {
		// If the venue already answered non-resting on a prior pass (while DB
		// persistence of order_id was down) or the unconfirmed not_found retry cap
		// was exhausted, never re-call the venue: persist order_id and settle.
		const priorOutcome = deps.memory.venueNonRestingOrders.get(
			orphan.clientOrderId,
		);
		const sendCancel = priorOutcome
			? false
			: claimCancelAttempt(deps.memory, orphan.clientOrderId);
		if (priorOutcome || !sendCancel) {
			await persistReceiptIfNeeded();
			if (priorOutcome && priorOutcome.status !== "unconfirmed") {
				await settleVenueNotFound(
					deps,
					{
						orderId: orphan.orderId,
						clientOrderId: orphan.clientOrderId,
						mode: orphan.mode,
						outcome: priorOutcome,
					},
					log,
					EVENT_NAMES.POLY_LATE_SETTLE_ORPHAN_CANCEL,
				);
			} else {
				const isPartial =
					Boolean(orphan.partial) || orphan.receipt?.status === "partial";
				if (!isPartial) {
					await persistOrderWrite(deps, orphan.clientOrderId, () =>
						deps.ledger.markCanceled({
							client_order_id: orphan.clientOrderId,
							reason: "ineligible",
						}),
					);
				}
				deps.memory.settledNotFoundOrders.add(orphan.clientOrderId);
				forgetNotFound(deps.memory, orphan.clientOrderId);
				deps.memory.venueNonRestingOrders.delete(orphan.clientOrderId);
				deps.memory.orphans.delete(orphan.orderId);
				deps.memory.ownedOrders.delete(orphan.orderId);
			}
			log.info(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_ORPHAN_CANCEL,
					...common,
					phase:
						priorOutcome?.status === "canceled"
							? "cancelled"
							: "not_found_settled",
					order_id: orphan.orderId,
					write_error: writeError,
					...(priorOutcome ? { venue_outcome: priorOutcome.status } : {}),
				},
				"late-settle orphan order settled after not_found; order reconciler owns final fill resolution",
			);
			return true;
		}

		// Dispatch cancel before a receipt write can stall. Preserve known fills
		// even when the subsequent authoritative lookup is unavailable.
		const knownNotFound = deps.memory.firstVenueNotFoundMs.has(
			orphan.clientOrderId,
		);
		const [cancel, receiptWrite] = await Promise.allSettled([
			withDeadline(cancelVenueOrder(venue, orphan.orderId), "cancelOrder"),
			persistReceiptIfNeeded(),
		]);
		if (cancel.status === "rejected") throw cancel.reason;
		const outcome = cancel.value;
		const after = await withDeadline(
			venue.getOrder(orphan.orderId),
			"getOrder",
		);
		if (!("found" in after)) {
			if (outcome.status !== "unconfirmed") {
				deps.memory.venueNonRestingOrders.set(orphan.clientOrderId, outcome);
				if (!isOrderIdDurable()) {
					if (receiptWrite.status === "rejected") throw receiptWrite.reason;
					await persistReceiptIfNeeded();
				}
				await settleVenueNotFound(
					deps,
					{
						orderId: orphan.orderId,
						clientOrderId: orphan.clientOrderId,
						mode: orphan.mode,
						outcome,
					},
					log,
					EVENT_NAMES.POLY_LATE_SETTLE_ORPHAN_CANCEL,
				);
				log.info(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_ORPHAN_CANCEL,
						...common,
						phase:
							outcome.status === "canceled" ? "cancelled" : "not_found_settled",
						order_id: orphan.orderId,
						write_error: writeError,
						venue_outcome: outcome.status,
						...(outcome.status === "not_canceled"
							? { not_canceled_reason: outcome.reason }
							: {}),
					},
					outcome.status === "canceled"
						? "late-settle orphan venue cancel confirmed"
						: "late-settle orphan order not resting on venue; order reconciler owns final fill resolution",
				);
				return true;
			}
			if (!knownNotFound)
				deps.memory.firstVenueNotFoundMs.set(
					orphan.clientOrderId,
					deps.now?.() ?? Date.now(),
				);
			throw new Error("cancel unconfirmed: not_found");
		}
		if (after.found.order_id !== orphan.orderId)
			throw new Error("getOrder identity mismatch");
		forgetNotFound(deps.memory, orphan.clientOrderId);
		deps.memory.venueNonRestingOrders.delete(orphan.clientOrderId);
		await persistOrderWrite(deps, orphan.clientOrderId, () =>
			deps.ledger.markOrderId({
				client_order_id: orphan.clientOrderId,
				receipt: after.found,
				observation: "venue_get_order",
			}),
		);
		deps.memory.persistedOrderIds.add(orphan.clientOrderId);
		if (after.found.status !== "canceled" && after.found.status !== "filled")
			throw new Error(`cancel unconfirmed: ${after.found.status}`);
		if (after.found.status === "canceled")
			await persistOrderWrite(deps, orphan.clientOrderId, () =>
				deps.ledger.markCanceled({
					client_order_id: orphan.clientOrderId,
					reason: "ineligible",
				}),
			);
		deps.memory.orphans.delete(orphan.orderId);
		deps.memory.ownedOrders.delete(orphan.orderId);
		log.warn(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_ORPHAN_CANCEL,
				...common,
				phase: after.found.status === "filled" ? "filled" : "cancelled",
				order_id: orphan.orderId,
				write_error: writeError,
			},
			"late-settle orphan venue order terminal state persisted",
		);
		return true;
	} catch (cancelErr: unknown) {
		// A stopped job has no next tick. Retain one continuation so a late
		// write is followed by authoritative terminal cleanup, never a stale
		// receipt left as the final ledger state.
		const pending = deps.memory.pendingLedgerWrites.get(orphan.clientOrderId);
		if (pending && !deps.memory.pendingWriteCleanup.has(orphan.clientOrderId)) {
			deps.memory.pendingWriteCleanup.add(orphan.clientOrderId);
			const retry = async () => {
				deps.memory.pendingWriteCleanup.delete(orphan.clientOrderId);
				if (deps.memory.orphans.has(orphan.orderId))
					await cancelOrphan(
						deps,
						venue,
						orphan,
						common,
						"late ledger write",
						log,
					);
			};
			let cleanup: Promise<void>;
			cleanup = pending
				.then(retry, retry)
				.finally(() => deps.memory.pendingPlacements.delete(cleanup));
			deps.memory.pendingPlacements.add(cleanup);
		}
		if (!deps.memory.orphanErrorLogged.has(orphan.clientOrderId)) {
			deps.memory.orphanErrorLogged.add(orphan.clientOrderId);
			log.error(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_ORPHAN_CANCEL,
					...common,
					phase: "cancel_failed",
					order_id: orphan.orderId,
					write_error: writeError,
					detail: errorDetail(cancelErr),
				},
				"late-settle orphan venue order NOT cancelled; retried every tick and in stop()",
			);
		}
		return false;
	}
}

/** H4: retry the cancel of every remembered orphan order. */
export async function retryOrphanCancels(
	deps: Pick<LateSettleTickDeps, "venueFor" | "memory" | "ledger">,
	log: LoggerPort,
): Promise<number> {
	const results = await Promise.all(
		[...deps.memory.orphans.values()].map(async (orphan) => {
			const venue =
				orphan.venue ??
				(await withDeadline(deps.venueFor(orphan.mode), "venueFor").catch(
					() => null,
				));
			return venue
				? cancelOrphan(
						deps,
						venue,
						orphan,
						{
							condition_id: orphan.conditionId,
							price_level: orphan.level,
							client_order_id: orphan.clientOrderId,
						},
						"retry",
						log,
					)
				: false;
		}),
	);
	const n = results.filter(Boolean).length;
	return n;
}

/** Cancel one owned bid and confirm it before the ledger frees its cash. */
export async function cancelOwnedBid(
	deps: Pick<LateSettleTickDeps, "venueFor" | "ledger"> &
		Partial<Pick<LateSettleTickDeps, "memory" | "fills" | "now">>,
	bid: OwnedBid,
	reason: string,
	log: LoggerPort,
): Promise<boolean> {
	const orderId = bid.row.order_id;
	if (!orderId) return false;
	// bug.5135: the venue already answered not_found for this order. Past the
	// attempt cap another cancel gets the same answer; the shared order
	// reconciler resolves the row from authenticated CLOB trade history.
	if (!claimCancelAttempt(deps.memory, bid.row.client_order_id)) return false;
	try {
		const venue = await withDeadline(deps.venueFor(bid.row.mode), "venueFor");
		const outcome = await withDeadline(
			cancelVenueOrder(venue, orderId),
			"cancelOrder",
		);
		const after = await withDeadline(venue.getOrder(orderId), "getOrder");
		if (!("found" in after) && outcome.status !== "unconfirmed") {
			await settleVenueNotFound(
				deps,
				{
					orderId,
					clientOrderId: bid.row.client_order_id,
					mode: bid.row.mode,
					outcome,
				},
				log,
				EVENT_NAMES.POLY_LATE_SETTLE_CANCELLED,
			);
			if (outcome.status === "canceled") {
				log.info(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_CANCELLED,
						phase: "confirmed",
						condition_id: bid.conditionId,
						event_id: bid.eventId,
						price_level: bid.level,
						order_id: orderId,
						client_order_id: bid.row.client_order_id,
						reason,
						filled_size_usdc: null,
						venue_outcome: outcome.status,
					},
					"late-settle bid cancelled",
				);
				return true;
			}
			if (!deps.memory?.cancelLogged.has(bid.row.client_order_id)) {
				deps.memory?.cancelLogged.add(bid.row.client_order_id);
				log.info(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_CANCELLED,
						phase: "not_found_settled",
						condition_id: bid.conditionId,
						event_id: bid.eventId,
						price_level: bid.level,
						order_id: orderId,
						client_order_id: bid.row.client_order_id,
						reason,
						venue_outcome: outcome.status,
						...(outcome.status === "not_canceled"
							? { not_canceled_reason: outcome.reason }
							: {}),
					},
					"late-settle bid not resting on venue; order reconciler owns final fill resolution",
				);
			}
			return false;
		}
		if (
			!("found" in after) &&
			!deps.memory?.firstVenueNotFoundMs.has(bid.row.client_order_id)
		)
			deps.memory?.firstVenueNotFoundMs.set(
				bid.row.client_order_id,
				deps.now?.() ?? Date.now(),
			);
		// J5: the venue's view (status, filled size) lands in the ledger even when
		// the order reconciler is not running.
		if ("found" in after && after.found.order_id !== orderId)
			throw new Error("getOrder identity mismatch");
		if ("found" in after) forgetNotFound(deps.memory, bid.row.client_order_id);
		if ("found" in after) {
			await persistOrderWrite(deps, bid.row.client_order_id, () =>
				deps.ledger.markOrderId({
					client_order_id: bid.row.client_order_id,
					receipt: after.found,
					observation: "venue_get_order",
				}),
			);
		}
		if ("found" in after && after.found.status === "filled") {
			log.info(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_FILLED,
					phase: "filled_before_cancel",
					condition_id: bid.conditionId,
					price_level: bid.level,
					order_id: orderId,
					client_order_id: bid.row.client_order_id,
					filled_size_usdc: after.found.filled_size_usdc,
				},
				"late-settle bid filled before its cancel; held to redemption",
			);
			return false;
		}
		// H2: only an observed `canceled` confirms; not_found keeps the row
		// committed until the order reconciler proves its final execution.
		if (!("found" in after) || after.found.status !== "canceled") {
			if (deps.memory?.cancelLogged.has(bid.row.client_order_id)) return false;
			deps.memory?.cancelLogged.add(bid.row.client_order_id);
			log.warn(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_CANCEL_UNCONFIRMED,
					condition_id: bid.conditionId,
					price_level: bid.level,
					order_id: orderId,
					reason,
					observed_status: "found" in after ? after.found.status : "not_found",
				},
				"late-settle cancel not confirmed; bid stays committed",
			);
			return false;
		}
		await persistOrderWrite(deps, bid.row.client_order_id, () =>
			deps.ledger.markCanceled({
				client_order_id: bid.row.client_order_id,
				reason: "ineligible",
			}),
		);
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_CANCELLED,
				phase: "confirmed",
				condition_id: bid.conditionId,
				event_id: bid.eventId,
				price_level: bid.level,
				order_id: orderId,
				client_order_id: bid.row.client_order_id,
				reason,
				filled_size_usdc:
					"found" in after ? after.found.filled_size_usdc : null,
			},
			"late-settle bid cancelled",
		);
		return true;
	} catch (err: unknown) {
		log.warn(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_CANCELLED,
				phase: "error",
				condition_id: bid.conditionId,
				price_level: bid.level,
				order_id: orderId,
				reason,
				detail: errorDetail(err),
			},
			"late-settle cancel failed; retried next tick",
		);
		return false;
	}
}

/** Attempt every known owned order independently; report incomplete shutdown. */
export async function cancelAllLateSettleBids(
	deps: Pick<
		LateSettleTickDeps,
		"venueFor" | "ledger" | "assignment" | "logger" | "memory"
	> &
		Partial<Pick<LateSettleTickDeps, "fills" | "now">>,
): Promise<number> {
	const attempts = new Map<string, Promise<boolean>>();
	const attempt = (order: OrphanOrder) => {
		if (attempts.has(order.orderId)) return;
		deps.memory.orphans.set(order.orderId, order);
		attempts.set(
			order.orderId,
			(async () => {
				const venue =
					order.venue ??
					(await withDeadline(deps.venueFor(order.mode), "venueFor"));
				return cancelOrphan(deps, venue, order, {}, "stopped", deps.logger);
			})().catch(() => false),
		);
	};
	for (const order of deps.memory.ownedOrders.values()) attempt(order);
	for (const order of deps.memory.orphans.values()) attempt(order);
	let unreadable = false;
	await Promise.all(
		deps.assignment.config.levels.map(async (level) => {
			try {
				const rows = await withDeadline(
					deps.ledger.listRows(
						lateSettleTargetId(levelKey(level)),
						ROW_LIST_LIMIT,
					),
					"listRows",
				);
				if (
					rows.length >= ROW_LIST_LIMIT ||
					rows.some((row) => isLedgerRestingOrder(row) && !row.order_id)
				)
					unreadable = true;
				for (const bid of summarizeLateSettleRows(rows).openBids) {
					if (
						bid.row.order_id &&
						!deps.memory.settledNotFoundOrders.has(bid.row.client_order_id)
					)
						attempt({
							orderId: bid.row.order_id,
							mode: bid.row.mode,
							clientOrderId: bid.row.client_order_id,
							conditionId: bid.conditionId,
							level: bid.level,
							partial:
								bid.row.status === "partial" ||
								(numAttr(bid.row, "filled_size_usdc") ?? 0) > 0,
						});
				}
			} catch {
				unreadable = true;
			}
		}),
	);
	const results = await Promise.all(attempts.values());
	if (unreadable || results.some((confirmed) => !confirmed))
		throw new Error(
			"shutdown unresolved: unreadable ledger or unconfirmed owned orders",
		);
	return results.filter(Boolean).length;
}
