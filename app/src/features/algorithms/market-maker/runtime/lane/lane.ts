// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-lane/lane`
 * Purpose: The market-maker lane (task.1791071054), its slate
 *   (task.1791071066) and the broad canary's money limits (task.1791071078):
 *   select up to `maxMarkets` live markets (live NBA moneylines in start
 *   order, every live NBA game's moneyline and busiest total by volume, the
 *   canary's soccer-then-NBA order, the ranked universe of task.1791071081,
 *   or one fixed condition), run one quote
 *   session per market, watch each for its final, admit the next live market
 *   while a slot is free, and halt every session when a loss stop, the loss
 *   budget or the open-cost cap is reached.
 * Scope: Runtime logic behind injected ports (market list, condition tokens,
 *   feed and session factories, clock, timers, logger). Bootstrap only
 *   constructs the ports and starts/stops the lane. `planMarketMakerSlate` is
 *   the pure admit/refuse rule.
 * Invariants:
 *   - EPOCH_AWARE — `isCurrent` is re-checked after every await; a lane whose
 *     leader lost its epoch starts no feed and no session.
 *   - CANCEL_AT_FINAL_FIRST — the first observation of an ended game leaves the
 *     session one interval to refuse `game_over` and cancel; the second stops it.
 *   - NEXT_MARKET — a finished condition is never selected again by this lane.
 *   - SLATE_BOUNDED — at most `maxMarkets` sessions run at once (default 1,
 *     ceiling 20 on the live venue, 50 on paper); each session quotes its own market under the lane config,
 *     so `marketCapUsd` bounds every market separately. A finished market's
 *     slot frees only after its session's stop (its cancels) resolves.
 *   - SLATE_FULL_REFUSES — a live market that finds every slot taken starts no
 *     feed and no session; it gets one `slate_full` line per market per minute.
 *   - SKIP_NOT_BLOCK — a market that fails to start (tokens unreadable, feed
 *     error) takes no slot; the next waiting market tries it, and the skipped
 *     one gets one line per minute and retries next interval.
 *   - TICK_ALWAYS_RESCHEDULES — a failed finish, list read or admission is
 *     logged and the next tick is scheduled in `finally`; one rejected stop
 *     never halts the lane.
 *   - STOP_CANCELS_EVERY_SESSION — `stop()` cancels the timer, then waits for
 *     every finishing and every running session to stop (each cancels its
 *     owned orders).
 *   - RANK_HYSTERESIS — under `ranked_universe` the lane admits only the
 *     ranker's top X; a held market keeps its slot until its final or until
 *     the ranker releases it (below rank X+5, or out of the universe, on 3
 *     consecutive re-ranks): its session stops (cancels) and it is not marked
 *     finished. One `poly.market_maker.rank` line per re-rank.
 *   - RISK_GATES_ADMISSION — a lane with `risk` limits admits a market only
 *     at or after the canary start and after a risk reading this interval
 *     holds every limit; a failed reading admits nothing, and three failed
 *     readings in a row halt the lane. Risk polling and logging run on a
 *     60 s bound, and each newly admitted session caps its `marketCapUsd`
 *     to its share of remaining `maxOpenCostUsd` headroom across live slots.
 *   - HALT_IS_DURABLE — restart and control snapshots retain sticky stops.
 *     A nightly stop keeps its triggering threshold, including unknown legacy
 *     evidence; a strictly raised limit still requires fresh risk clearance.
 *   - HALT_CANCELS_EVERYTHING — a reached limit stops every running session
 *     (each cancels its owned orders) and logs one `risk_stop` line with the
 *     reason. The night stop holds until the next night (12:00Z) or successful
 *     reassessment under a higher authorized limit, the loss
 *     budget for good; the open-cost cap and an unreadable risk lift once a
 *     reading holds every limit again.
 * Side-effects: one timer; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf,
 *   https://poly.cognidao.org/knowledge/market-making-roadmap
 * @public
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import type {
	QuoteSessionState,
	QuoteSessionStopMode,
} from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	MARKET_MAKER_NOT_STARTED_PERIODS,
	type MarketMakerConfig,
	type MarketMakerGameLifecyclePhase,
	tickScale,
	toTicks,
} from "../../planner/plan";
import {
	MARKET_RANKER_CONFIG,
	type MarketRankResult,
	marketRankerHysteresisRule,
	rankMarkets,
} from "../../planner/rank-markets";
import type {
	MakerControlKey,
	MakerControlObservation,
	MakerHaltStateWrite,
} from "../maker-control-store";
import type {
	MakerRuntimeConditionState,
	MakerRuntimeConditionStateWrite,
	MakerRuntimeStateStore,
} from "../maker-runtime-state-store";
import { WarmAccountingUnconfirmedError } from "../maker-stop-recovery";
import type { MarketMakerAssignment } from "../runtime";
import {
	buildMarketMakerUniverse,
	listLiveCanaryMarkets,
	listLiveNbaMoneylines,
	listLiveNbaMoneylinesAndTotals,
	type MarketMakerFactsFeedHandle,
	type MarketMakerGameMarket,
	type MarketMakerUniverse,
} from "./facts-feed";
import {
	effectiveSlotMarketCapUsd,
	type MarketMakerRiskLimits,
	type MarketMakerRiskReading,
	type MarketMakerRiskStopReason,
	marketMakerRiskNightStartMs,
	marketMakerRiskStop,
} from "./risk";
import {
	buildMarketMakerSlateSnapshot,
	type MarketMakerSlateRankMeta,
	type MarketMakerSlateSnapshot,
} from "./slate";

/**
 * Which markets a lane quotes: one fixed condition, live NBA moneylines in
 * start order, every live NBA game's moneyline and busiest total, games by
 * volume, or the canary order (task.1791071078): live soccer team-wins and
 * spreads by volume first, then those NBA markets. The slate takes the first
 * `maxMarkets` (one by default).
 */
export type MarketMakerMarketSelector =
	| { readonly kind: "condition"; readonly conditionId: string }
	| { readonly kind: "first_live_nba_moneyline" }
	| { readonly kind: "live_nba_moneyline_and_total" }
	| { readonly kind: "live_soccer_then_nba" }
	/**
	 * task.1791071081: every live two-outcome sports market, ranked by the v0
	 * ranker (`market-maker/rank-markets.ts`); the live slate quotes the top
	 * `liveSlots` (clamped by the slate ceiling) under the ranker's hysteresis,
	 * and the next `paperSlots` are the paper slate's (logged; no paper lane
	 * consumes them until task.1791071082).
	 */
	| {
			readonly kind: "ranked_universe";
			readonly liveSlots: number;
			readonly paperSlots: number;
			readonly sports?: readonly string[] | undefined;
	  };

export interface ResolvedMarketMakerLane {
	readonly lane: string;
	readonly billingAccountId: string;
	/** The venue the account must resolve to; the boot refuses a mismatch. */
	readonly venue: "paper" | "live";
	readonly market: MarketMakerMarketSelector;
	readonly config: MarketMakerConfig;
	/**
	 * Slate size: concurrent quote sessions, one market each. Unset means
	 * `MARKET_MAKER_SLATE_DEFAULT_MARKETS`; clamped to
	 * `MARKET_MAKER_LIVE_SLATE_MAX_MARKETS` (live) or
	 * `MARKET_MAKER_SLATE_MAX_MARKETS` (paper).
	 */
	readonly maxMarkets?: number;
	/** The canary's money limits (task.1791071078); unset = no lane-level limits. */
	readonly risk?: MarketMakerRiskLimits;
}

/** A resolved lane plus the tenant user read from its active connection row. */
export interface MarketMakerTenantLane extends ResolvedMarketMakerLane {
	readonly createdByUserId: string;
}

export type MarketMakerStopMode = QuoteSessionStopMode;

export interface MarketMakerStartJobOptions {
	readonly adoptRestingOrders?: boolean;
	readonly warmEnteredAtMs?: number;
	readonly initialLastFillAtByToken?: Readonly<Record<string, number>>;
	readonly onFillObserved?: (tokenId: string, observedAtMs: number) => void;
}

/** The running session as the lane sees it. */
export interface MarketMakerSessionHandle {
	state(): QuoteSessionState;
	stop(mode?: MarketMakerStopMode): Promise<void>;
}

/** Build the immutable assignment once the market and its tokens are known. */
export function marketMakerAssignment(
	lane: MarketMakerTenantLane,
	conditionId: string,
	tokens: readonly { tokenId: string; outcome: string }[],
	requiresLivePeriod?: boolean,
): MarketMakerAssignment {
	return {
		assignmentId: `market-maker:${lane.lane}:${conditionId}`,
		billingAccountId: lane.billingAccountId,
		createdByUserId: lane.createdByUserId,
		conditionId,
		tokens,
		config: lane.config,
		...(requiresLivePeriod === undefined ? {} : { requiresLivePeriod }),
	};
}

export interface MarketMakerLaneDeps {
	readonly lane: MarketMakerTenantLane;
	/** Open game markets (moneylines, and totals for the canary selector) in the window. */
	readonly listGameMarkets: (window: {
		endDateMin: Date;
		endDateMax: Date;
	}) => Promise<readonly MarketMakerGameMarket[]>;
	/** The condition's outcome tokens in venue order, or null when unreadable. */
	readonly readConditionTokens: (
		conditionId: string,
	) => Promise<readonly { tokenId: string; outcome: string }[] | null>;
	readonly createFeed: (
		assignment: MarketMakerAssignment,
	) => MarketMakerFactsFeedHandle;
	/** Leadership epoch check: false once the leader that started this lane stopped. */
	readonly isCurrent?: () => boolean;
	readonly startJob: (
		assignment: MarketMakerAssignment,
		facts: MarketMakerFactsFeedHandle,
		initialBatch: { allowsDispatch(): boolean } | undefined,
		options?: MarketMakerStartJobOptions,
	) => MarketMakerSessionHandle;
	/** Optional durable runtime state persistence across deploys (`bug.5165`). */
	readonly stateStore?: MakerRuntimeStateStore;
	/** Optional observation/sticky-halt persistence across deploys (`bug.5165`). */
	readonly controlStore?: {
		getObservation(
			key: MakerControlKey,
		): Promise<MakerControlObservation | null>;
		beginRiskCheck?(
			key: MakerControlKey,
			revision: number,
			token: string,
			budget: number,
		): Promise<void>;
		finishRiskCheck?(key: MakerControlKey, token: string): Promise<void>;
		setHaltState?(
			key: MakerControlKey,
			halt: MakerHaltStateWrite & { leaderEpoch?: number; buildSha?: string },
		): Promise<void>;
	};
	readonly controlRevision?: number;
	readonly configHash?: string;
	readonly algorithmId?: string;
	readonly initialDesiredEnabled?: boolean;
	readonly leaderEpoch?: number;
	readonly buildSha?: string;
	/** Cancels venue orders and settles ledger rows for rejected warm-active markets. */
	readonly cancelMarketOrders?: (
		conditionId: string,
		tokens: readonly { tokenId: string }[],
		current: () => boolean,
		beforeCancel: () => Promise<void>,
	) => Promise<void>;
	/** Captures the admitted leader/control revision at the transition. */
	readonly captureExecution?: () => (() => boolean) | null;
	readonly monotonicNow?: () => number;
	/**
	 * One risk reading (task.1791071078). Required when the lane has `risk`
	 * limits: without it such a lane admits nothing.
	 */
	readonly readRisk?: () => Promise<MarketMakerRiskReading>;
	readonly logger: LoggerPort;
	/**
	 * The ranked selector's universe read (task.1791071081): every listed
	 * market plus the lists that hit their page bound. Unset = `listGameMarkets`
	 * with nothing reported truncated.
	 */
	readonly listUniverse?: (window: {
		endDateMin: Date;
		endDateMax: Date;
	}) => Promise<{
		readonly markets: readonly MarketMakerGameMarket[];
		readonly truncatedByType: Readonly<Record<string, number>>;
		readonly pageCapRows: number | null;
	}>;
	/** Stamped on the rank line (the ranker's bytes are in the planner digest). */
	readonly plannerDigest?: string;
	readonly onSlate?: (snapshot: MarketMakerSlateSnapshot) => void;
	readonly now?: () => number;
	/** Retry cadence while no market is selectable, and the re-rank cadence. Default 60 s. */
	readonly selectEveryMs?: number;
	readonly setTimeout?: typeof globalThis.setTimeout;
	readonly clearTimeout?: typeof globalThis.clearTimeout;
}

/** Live games start within this window before now; the list read is bounded to it. */
const LIVE_LOOKBACK_MS = 4 * 60 * 60_000;

/**
 * Bounded grace window past scheduled `startMs` during which an already-armed
 * period-gated (`candidate.requiresLivePeriod`) witness preserves readiness while
 * Gamma keeps `period: null` and `ended !== true`.
 */
export const MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS = 30 * 60_000;

/**
 * Transient kickoff CLOB flush reasons that preserve an already-armed
 * (`candidate.ready`) witness inside `candidate.startMs + 30m` without
 * admitting entry until coherent two-sided books return (`factsReady()`).
 */
export const MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS: ReadonlySet<string> =
	new Set([
		"book_one_sided",
		"book_empty",
		"book_missing",
		"book_no_snapshot",
		"book_unavailable",
	]);

/**
 * Maximum bounded `startedAt` schedule drift (`2 hours`) tolerated for an armed
 * or pre-start candidate when `conditionId`, `eventId`, `eventSlug`, and aligned
 * `tokens` match identically.
 */
export const MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS = 2 * 60 * 60_000;

/**
 * Pre-start observation horizon bucket width (15 minutes). Grouping upcoming
 * candidates into chronological buckets before quality ranking keeps distant
 * high-prior games from starving or evicting imminent tipoffs while preserving
 * `rankMarkets()` quality order within each tipoff wave.
 */
export const MARKET_MAKER_PREPARE_HORIZON_BUCKET_MS = 15 * 60_000;

/**
 * Map a candidate's scheduled start time to its 15-minute chronological horizon
 * bucket relative to `nowMs`. Already-prepared delayed markets
 * (`startedAtMs <= nowMs`) share bucket `0` with `[nowMs, nowMs + 15m)`.
 */
export function marketMakerPrepareHorizonBucket(
	startedAtMs: number,
	nowMs: number,
	bucketMs: number = MARKET_MAKER_PREPARE_HORIZON_BUCKET_MS,
): number {
	if (!Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) {
		return Number.POSITIVE_INFINITY;
	}
	const width =
		Number.isFinite(bucketMs) && bucketMs > 0
			? bucketMs
			: MARKET_MAKER_PREPARE_HORIZON_BUCKET_MS;
	return Math.floor(Math.max(0, startedAtMs - nowMs) / width);
}

/** Explicit terminal or postponed periods that never admit a market. */
const TERMINAL_OR_POSTPONED_PERIODS: ReadonlySet<string> = new Set([
	"POST",
	"PPD",
	"CAN",
	"CANC",
	"CANCELLED",
	"DELAYED",
	"ABD",
	"SUSP",
	"FT",
	"VFT",
	"FINAL",
	"AOT",
	"AET",
	"WO",
	"RET",
]);

function normalizedPeriod(period: string | null | undefined): string | null {
	const trimmed = period?.trim().toUpperCase();
	return trimmed && trimmed.length > 0 ? trimmed : null;
}

function isPreStartPeriod(period: string | null): boolean {
	return period === null || MARKET_MAKER_NOT_STARTED_PERIODS.has(period);
}

function hasExplicitPreStartPeriod(period: string | null): boolean {
	return period !== null && MARKET_MAKER_NOT_STARTED_PERIODS.has(period);
}

function isWithinDelayedPreStartWindow(input: {
	readonly period: string | null;
	readonly ended: boolean | null | undefined;
	readonly nowMs: number;
	readonly startMs: number;
}): boolean {
	return (
		hasExplicitPreStartPeriod(input.period) &&
		input.ended !== true &&
		input.nowMs >= input.startMs &&
		input.nowMs - input.startMs <= MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS
	);
}

function tokensMatch(
	actual:
		| readonly { readonly tokenId: string; readonly outcome: string }[]
		| null
		| undefined,
	expected:
		| readonly { readonly tokenId: string; readonly outcome: string }[]
		| null
		| undefined,
): boolean {
	if (!actual || !expected || actual.length !== expected.length) return false;
	return actual.every(
		(token, index) =>
			token.tokenId === expected[index]?.tokenId &&
			token.outcome === expected[index]?.outcome,
	);
}

function shouldPreserveArmedWitness(input: {
	readonly requiresLivePeriod: boolean;
	readonly period: string | null;
	readonly ended: boolean | null | undefined;
	readonly openingLive?: boolean | undefined;
	readonly observedAtMs: number;
	readonly startMs: number;
}): boolean {
	if (input.observedAtMs < input.startMs) return true;
	if (hasExplicitPreStartPeriod(input.period)) {
		return true;
	}
	if (
		input.requiresLivePeriod &&
		input.period === null &&
		input.ended !== true &&
		input.observedAtMs - input.startMs <=
			MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS
	) {
		return true;
	}
	if (input.ended == null) {
		if (input.openingLive !== undefined) return input.openingLive;
		if (input.period === "LIVE") return true;
		return (
			!input.requiresLivePeriod &&
			input.period !== null &&
			!hasExplicitPreStartPeriod(input.period)
		);
	}
	return false;
}

export interface ReadinessFailure {
	readonly reason: string;
	readonly bookAgeMs?: number;
}

/** Explicit witness lifecycle state for a single candidate observation tick. */
export type CandidateWitnessLifecycle =
	| "pre_start"
	| "delayed_start_grace"
	| "ready_to_enter"
	| "dropped";

/** Typed severity class produced by pure candidate observation classifiers. */
export type ObservationCondition =
	| { readonly kind: "ok" }
	| {
			readonly kind: "schedule_reconcile";
			readonly nextStartMs: number;
	  }
	| {
			readonly kind: "transient_book";
			readonly reason: string;
			readonly bookAgeMs?: number;
			readonly nextStartMs?: number;
	  }
	| {
			readonly kind: "fatal";
			readonly reason: string;
			readonly bookAgeMs?: number;
	  };

/** Pure state-machine output for one `observe()` tick. */
export type CandidateObservationDecision =
	| {
			readonly lifecycle: "pre_start";
			readonly armWitness: boolean;
			readonly nextStartMs?: number;
	  }
	| {
			readonly lifecycle: "delayed_start_grace";
			readonly nextStartMs?: number;
	  }
	| {
			readonly lifecycle: "ready_to_enter";
			readonly nextStartMs?: number;
	  }
	| {
			readonly lifecycle: "dropped";
			readonly reason: string;
			readonly bookAgeMs?: number;
	  };

function isTransientBookGraceActive(
	candidate: { readonly startMs: number; readonly ready: boolean },
	failure: ReadinessFailure,
	atMs: number,
): boolean {
	return (
		candidate.ready &&
		MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS.has(failure.reason) &&
		atMs <= candidate.startMs + MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS
	);
}

function classifyMarketScheduleAndState(input: {
	readonly conditionId: string;
	readonly candidate: {
		readonly eventId: string;
		readonly eventSlug: string;
		readonly startMs: number;
		readonly ready: boolean;
		readonly tokens: readonly {
			readonly tokenId: string;
			readonly outcome: string;
		}[];
	};
	readonly market: MarketMakerGameMarket | null | undefined;
	readonly period: string | null;
	readonly observedAtMs: number;
}): ObservationCondition {
	if (
		input.period !== null &&
		TERMINAL_OR_POSTPONED_PERIODS.has(input.period)
	) {
		return { kind: "fatal", reason: "terminal_period" };
	}
	const { market, candidate } = input;
	if (!market) return { kind: "fatal", reason: "game_read_unavailable" };
	if (market.state?.ended === true) {
		return { kind: "fatal", reason: "game_ended" };
	}
	if (market.closed === true) {
		return { kind: "fatal", reason: "market_closed" };
	}
	if (market.acceptingOrders !== true) {
		return { kind: "fatal", reason: "not_accepting_orders" };
	}
	const identityMatches =
		market.conditionId === input.conditionId &&
		market.eventId === candidate.eventId &&
		market.eventSlug === candidate.eventSlug &&
		tokensMatch(market.tokens, candidate.tokens);
	if (!identityMatches) {
		return { kind: "fatal", reason: "market_identity_or_schedule_changed" };
	}
	const nextStartMs = Date.parse(market.state?.startedAt ?? "");
	if (!Number.isFinite(nextStartMs)) {
		return { kind: "fatal", reason: "market_identity_or_schedule_changed" };
	}
	if (
		Math.abs(nextStartMs - candidate.startMs) >
		MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS
	) {
		return { kind: "fatal", reason: "market_identity_or_schedule_changed" };
	}
	if (nextStartMs === candidate.startMs) {
		return { kind: "ok" };
	}
	if (!candidate.ready && input.observedAtMs >= candidate.startMs) {
		return { kind: "fatal", reason: "market_identity_or_schedule_changed" };
	}
	return { kind: "schedule_reconcile", nextStartMs };
}

function classifyGamePollGap(
	previousReadMs: number | null,
	observedAtMs: number,
	gameGapLimitMs: number,
): ObservationCondition {
	if (previousReadMs === null) return { kind: "ok" };
	if (observedAtMs < previousReadMs) {
		return { kind: "fatal", reason: "game_poll_out_of_order" };
	}
	if (observedAtMs - previousReadMs > gameGapLimitMs) {
		return { kind: "fatal", reason: "game_poll_gap" };
	}
	return { kind: "ok" };
}

/**
 * Classify market state, schedule reconciliation, poll-gap continuity, and book/metadata
 * readiness into one typed severity condition for `evaluateCandidateObservation`.
 */
export function classifyObservationCondition(input: {
	readonly conditionId: string;
	readonly candidate: {
		readonly eventId: string;
		readonly eventSlug: string;
		readonly startMs: number;
		readonly ready: boolean;
		readonly tokens: readonly {
			readonly tokenId: string;
			readonly outcome: string;
		}[];
	};
	readonly market: MarketMakerGameMarket | null | undefined;
	readonly period: string | null;
	readonly observedAtMs: number;
	readonly previousReadMs: number | null;
	readonly gameGapLimitMs: number;
	readonly factsFailure: ReadinessFailure | null;
}): ObservationCondition {
	const stateCondition = classifyMarketScheduleAndState(input);
	if (stateCondition.kind === "fatal") return stateCondition;
	const reconciledStartMs =
		stateCondition.kind === "schedule_reconcile"
			? stateCondition.nextStartMs
			: input.candidate.startMs;

	const gapCondition = classifyGamePollGap(
		input.previousReadMs,
		input.observedAtMs,
		input.gameGapLimitMs,
	);
	if (gapCondition.kind === "fatal") return gapCondition;

	if (input.factsFailure !== null) {
		const bookAgeField =
			input.factsFailure.bookAgeMs === undefined
				? {}
				: { bookAgeMs: input.factsFailure.bookAgeMs };
		if (
			isTransientBookGraceActive(
				{ startMs: reconciledStartMs, ready: input.candidate.ready },
				input.factsFailure,
				input.observedAtMs,
			)
		) {
			return {
				kind: "transient_book",
				reason: input.factsFailure.reason,
				...bookAgeField,
				...(stateCondition.kind === "schedule_reconcile"
					? { nextStartMs: stateCondition.nextStartMs }
					: {}),
			};
		}
		return {
			kind: "fatal",
			reason: input.factsFailure.reason,
			...bookAgeField,
		};
	}

	return stateCondition;
}

/**
 * Pure witness lifecycle state machine for one candidate observation tick:
 * separates fatal drops, bounded schedule reconciliation, transient kickoff book
 * grace, pre-start arming, delayed-start grace, and live entry readiness.
 */
export function evaluateCandidateObservation(input: {
	readonly conditionId: string;
	readonly candidate: {
		readonly eventId: string;
		readonly eventSlug: string;
		readonly requiresLivePeriod: boolean;
		readonly startMs: number;
		readonly ready: boolean;
		readonly tokens: readonly {
			readonly tokenId: string;
			readonly outcome: string;
		}[];
	};
	readonly market: MarketMakerGameMarket | null | undefined;
	readonly observedAtMs: number;
	readonly previousReadMs: number | null;
	readonly gameGapLimitMs: number;
	readonly factsFailure: ReadinessFailure | null;
}): CandidateObservationDecision {
	const period = normalizedPeriod(input.market?.state?.period);
	const condition = classifyObservationCondition({
		conditionId: input.conditionId,
		candidate: input.candidate,
		market: input.market,
		period,
		observedAtMs: input.observedAtMs,
		previousReadMs: input.previousReadMs,
		gameGapLimitMs: input.gameGapLimitMs,
		factsFailure: input.factsFailure,
	});
	if (condition.kind === "fatal") {
		return {
			lifecycle: "dropped",
			reason: condition.reason,
			...(condition.bookAgeMs === undefined
				? {}
				: { bookAgeMs: condition.bookAgeMs }),
		};
	}

	const nextStartMs =
		condition.kind === "schedule_reconcile" ||
		condition.kind === "transient_book"
			? condition.nextStartMs
			: undefined;
	const nextStartField = nextStartMs === undefined ? {} : { nextStartMs };
	const effectiveStartMs = nextStartMs ?? input.candidate.startMs;

	if (condition.kind === "transient_book") {
		return { lifecycle: "delayed_start_grace", ...nextStartField };
	}

	const canArmExplicitDelayedPreStart = isWithinDelayedPreStartWindow({
		period,
		ended: input.market?.state?.ended,
		nowMs: input.observedAtMs,
		startMs: effectiveStartMs,
	});
	// Tolerate a delayed first non-period-gated telemetry frame (e.g. missing
	// a poll before scheduled start) when un-started and not ended, without
	// blindly arming mid-game rows that already report an active period.
	const requiresLivePeriod =
		input.candidate.requiresLivePeriod ||
		input.market?.requiresLivePeriod === true;
	const canArmLateFirstPollPreStart =
		input.previousReadMs === null &&
		!requiresLivePeriod &&
		isPreStartPeriod(period) &&
		input.market?.state?.ended !== true &&
		input.observedAtMs >= effectiveStartMs &&
		input.observedAtMs - effectiveStartMs <=
			MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS;
	if (
		(input.observedAtMs < effectiveStartMs && isPreStartPeriod(period)) ||
		canArmExplicitDelayedPreStart ||
		canArmLateFirstPollPreStart
	) {
		return {
			lifecycle: "pre_start",
			armWitness: !input.candidate.ready,
			...nextStartField,
		};
	}

	if (!input.candidate.ready) {
		return { lifecycle: "dropped", reason: "not_live_at_start" };
	}

	const ended = input.market?.state?.ended;
	const trustMarketLifecycle = !(
		requiresLivePeriod && input.market?.requiresLivePeriod === false
	);
	const trustedLifecyclePhase = trustMarketLifecycle
		? input.market?.lifecyclePhase
		: undefined;
	const trustedOpeningLive = trustMarketLifecycle
		? input.market?.openingLive
		: undefined;
	if (
		isEntryTransitionLive({
			requiresLivePeriod,
			lifecyclePhase: trustedLifecyclePhase,
			openingLive: trustedOpeningLive,
			period,
			ended,
			observedAtMs: input.observedAtMs,
			startMs: effectiveStartMs,
		})
	) {
		return { lifecycle: "ready_to_enter", ...nextStartField };
	}

	if (
		shouldPreserveArmedWitness({
			requiresLivePeriod,
			period,
			ended,
			openingLive: trustedOpeningLive,
			observedAtMs: input.observedAtMs,
			startMs: effectiveStartMs,
		})
	) {
		return { lifecycle: "delayed_start_grace", ...nextStartField };
	}

	const reason =
		requiresLivePeriod &&
		period === null &&
		ended !== true &&
		input.observedAtMs - effectiveStartMs >
			MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS
			? "live_period_missing_at_start"
			: "not_live_at_start";
	return { lifecycle: "dropped", reason };
}

/** Pure decision for `initialBatch.allowsDispatch` inside the first-entry window. */
export type InitialBatchDispatchDecision =
	| {
			readonly allowed: true;
			readonly structuralValid: true;
			readonly nextStartMs?: number;
	  }
	| {
			readonly allowed: false;
			/** Remains true on transient kickoff book blinks so recovery re-opens dispatch; false latches shut permanently. */
			readonly structuralValid: boolean;
			readonly reason: string;
			readonly nextStartMs?: number;
	  };

/**
 * Pure first-entry dispatch classifier: separates irreversible structural, control,
 * and window latches from transient kickoff book blinks (`MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS`)
 * so temporary WS book flushes never permanently poison `initialBatch.allowsDispatch()`.
 */
export function evaluateInitialBatchDispatch(input: {
	readonly structuralValid: boolean;
	readonly runtimeActive: boolean;
	readonly windowOpen: boolean;
	readonly metadataStale: boolean;
	readonly conditionId: string;
	readonly candidate: {
		readonly eventId: string;
		readonly eventSlug: string;
		readonly requiresLivePeriod: boolean;
		readonly startMs: number;
		readonly tokens: readonly {
			readonly tokenId: string;
			readonly outcome: string;
		}[];
	};
	readonly gameObservation:
		| {
				readonly market: MarketMakerGameMarket | null;
				readonly observedAtMs: number;
				readonly sequence?: number;
		  }
		| null
		| undefined;
	readonly previousReadMs: number | null;
	readonly previousSequence: number | null;
	readonly gameGapLimitMs: number;
	readonly observedAtMs: number;
	readonly factsFailure: ReadinessFailure | null;
}): InitialBatchDispatchDecision {
	if (!input.structuralValid) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "structural_closed",
		};
	}
	if (!input.runtimeActive) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "control_inactive",
		};
	}
	if (!input.windowOpen) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "window_expired",
		};
	}
	if (input.metadataStale) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "metadata_stale",
		};
	}
	const last = input.gameObservation;
	if (!last) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "game_read_unavailable",
		};
	}
	if (
		input.observedAtMs < last.observedAtMs ||
		input.observedAtMs - last.observedAtMs > input.gameGapLimitMs
	) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "game_read_stale",
		};
	}
	const isNew =
		last.sequence === undefined
			? last.observedAtMs !== input.previousReadMs
			: last.sequence !== input.previousSequence;
	if (isNew) {
		if (
			last.sequence !== undefined &&
			input.previousSequence !== null &&
			last.sequence < input.previousSequence
		) {
			return {
				allowed: false,
				structuralValid: false,
				reason: "game_sequence_out_of_order",
			};
		}
		const gapCondition = classifyGamePollGap(
			input.previousReadMs,
			last.observedAtMs,
			input.gameGapLimitMs,
		);
		if (gapCondition.kind === "fatal") {
			return {
				allowed: false,
				structuralValid: false,
				reason: gapCondition.reason,
			};
		}
	}
	const period = normalizedPeriod(last.market?.state?.period);
	const stateCondition = classifyMarketScheduleAndState({
		conditionId: input.conditionId,
		candidate: {
			eventId: input.candidate.eventId,
			eventSlug: input.candidate.eventSlug,
			startMs: input.candidate.startMs,
			ready: true,
			tokens: input.candidate.tokens,
		},
		market: last.market,
		period,
		observedAtMs: last.observedAtMs,
	});
	if (stateCondition.kind === "fatal") {
		return {
			allowed: false,
			structuralValid: false,
			reason: stateCondition.reason,
		};
	}
	const nextStartMs =
		stateCondition.kind === "schedule_reconcile"
			? stateCondition.nextStartMs
			: undefined;
	const effectiveStartMs = nextStartMs ?? input.candidate.startMs;
	const nextStartField = nextStartMs === undefined ? {} : { nextStartMs };
	const batchRequiresLivePeriod =
		input.candidate.requiresLivePeriod ||
		last.market?.requiresLivePeriod === true;
	const trustBatchMarketLifecycle = !(
		batchRequiresLivePeriod && last.market?.requiresLivePeriod === false
	);
	if (
		!isEntryTransitionLive({
			requiresLivePeriod: batchRequiresLivePeriod,
			lifecyclePhase: trustBatchMarketLifecycle
				? last.market?.lifecyclePhase
				: undefined,
			openingLive: trustBatchMarketLifecycle
				? last.market?.openingLive
				: undefined,
			period,
			ended: last.market?.state?.ended,
			observedAtMs: last.observedAtMs,
			startMs: effectiveStartMs,
		})
	) {
		return { allowed: false, structuralValid: false, reason: "not_live" };
	}
	if (input.factsFailure !== null) {
		const isTransient = MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS.has(
			input.factsFailure.reason,
		);
		return {
			allowed: false,
			structuralValid: isTransient,
			reason: input.factsFailure.reason,
			...(isTransient ? nextStartField : {}),
		};
	}
	return { allowed: true, structuralValid: true, ...nextStartField };
}

function marketSport(market: {
	readonly sportTag?: string | null;
	readonly eventSlug?: string | null;
}): string | null {
	const raw = market.sportTag ?? market.eventSlug?.split("-")[0] ?? null;
	const normalized = raw?.trim().toLowerCase();
	return normalized && normalized.length > 0 ? normalized : null;
}

function isEntryTransitionLive(input: {
	readonly requiresLivePeriod: boolean;
	readonly lifecyclePhase?: MarketMakerGameLifecyclePhase | undefined;
	readonly openingLive?: boolean | undefined;
	readonly period: string | null;
	readonly ended: boolean | null | undefined;
	readonly observedAtMs: number;
	readonly startMs: number;
}): boolean {
	if (input.ended === true || input.lifecyclePhase === "terminal") {
		return false;
	}
	if (
		input.period !== null &&
		TERMINAL_OR_POSTPONED_PERIODS.has(input.period)
	) {
		return false;
	}
	if (hasExplicitPreStartPeriod(input.period)) {
		return false;
	}
	if (input.requiresLivePeriod) {
		if (input.lifecyclePhase !== undefined) {
			return (
				input.lifecyclePhase === "live" &&
				input.openingLive === true &&
				input.ended === false
			);
		}
		return input.period === "LIVE" && input.ended === false;
	}
	if (input.period === "LIVE") {
		return input.ended === false;
	}
	if (input.lifecyclePhase === "live") {
		return input.openingLive !== false && input.ended === false;
	}
	if (input.period !== null) {
		return input.ended === false && input.observedAtMs >= input.startMs;
	}
	return input.observedAtMs >= input.startMs;
}

/** One quote session per market until an owner raises the lane's slate. */
export const MARKET_MAKER_SLATE_DEFAULT_MARKETS = 1;
/**
 * Hard ceiling on concurrent markets per lane (market-making-roadmap slice 3;
 * task.1791071081 raised it so a paper lane can quote 50).
 */
export const MARKET_MAKER_SLATE_MAX_MARKETS = 50;
/** Hard ceiling for a live-venue lane (task.1791071081: 10 → 20). */
export const MARKET_MAKER_LIVE_SLATE_MAX_MARKETS = 20;
/** A refused or skipped market, or a list failure, logs at most once per window. */
const PER_MARKET_LOG_EVERY_MS = 60_000;
/** Risk polling and reading logs are bounded to 60 s so concurrent slots cannot drift. */
const RISK_POLL_EVERY_MS = 60_000;
const RISK_READING_LOG_EVERY_MS = RISK_POLL_EVERY_MS;
/** Consecutive failed risk readings that halt the lane. */
export const MARKET_MAKER_RISK_UNREADABLE_HALT_AFTER = 3;

/** Why a lane halted: a reached limit, or risk it could not read. */
export type MarketMakerHaltReason =
	| MarketMakerRiskStopReason
	| "risk_unreadable";

function errorName(error: unknown): string {
	return error instanceof Error ? error.name : "unknown";
}

/**
 * The lane's slate size: the default when unset, then clamped to 1..20 for a
 * live lane and 1..50 otherwise.
 */
export function marketMakerSlateSize(
	maxMarkets: number | undefined,
	venue: "paper" | "live" = "paper",
): number {
	if (maxMarkets === undefined || !Number.isFinite(maxMarkets)) {
		return MARKET_MAKER_SLATE_DEFAULT_MARKETS;
	}
	return Math.min(
		venue === "live"
			? MARKET_MAKER_LIVE_SLATE_MAX_MARKETS
			: MARKET_MAKER_SLATE_MAX_MARKETS,
		Math.max(1, Math.floor(maxMarkets)),
	);
}

export interface MarketMakerSlatePlan {
	/** Live markets to start, in selector order, one per free slot. */
	readonly admit: readonly string[];
	/** Live markets that found every slot taken: `slate_full`, never a session. */
	readonly refuse: readonly string[];
}

/**
 * Pure: split the selector's ordered live markets into the ones that take a
 * free slot and the ones refused `slate_full`. Running and finished markets
 * are neither.
 */
export function planMarketMakerSlate(input: {
	readonly live: readonly string[];
	readonly active: ReadonlySet<string>;
	readonly finished: ReadonlySet<string>;
	readonly maxMarkets: number;
}): MarketMakerSlatePlan {
	const free = Math.max(
		0,
		marketMakerSlateSize(input.maxMarkets) - input.active.size,
	);
	const waiting = [...new Set(input.live)].filter(
		(conditionId) =>
			!input.active.has(conditionId) && !input.finished.has(conditionId),
	);
	return { admit: waiting.slice(0, free), refuse: waiting.slice(free) };
}

interface SlateSession {
	readonly job: MarketMakerSessionHandle;
	readonly facts: MarketMakerFactsFeedHandle;
	stopPromise?: Promise<void>;
	/** Consecutive ticks that saw this market over. */
	overChecks: number;
	persistMeta?: {
		readonly conditionId: string;
		readonly eventId: string;
		readonly eventSlug: string;
		readonly sportTag: string;
		readonly requiresLivePeriod: boolean;
		readonly startMs: number;
		readonly endMs: number;
		readonly tokens: readonly { tokenId: string; outcome: string }[];
		readonly armedAtMs: number;
		readonly enteredAtMs: number;
		readonly spentUntilMs: number;
	};
}

/**
 * Every interval: watch each running session for its final (the first
 * observation leaves the session one interval to cancel at the final via
 * `game_over`; the second stops it and frees its slot), then fill free slots
 * from the selector's live markets in order and refuse the rest `slate_full`.
 * `stop()` cancels the timer and stops every session, which cancels every
 * owned order.
 */
export function startMarketMakerLane(deps: MarketMakerLaneDeps): {
	setExecution(
		enabled: boolean,
		mode?: MarketMakerStopMode,
		controlRevision?: number,
	): Promise<void>;
	stop(mode?: MarketMakerStopMode): Promise<void>;
} {
	const now = deps.now ?? Date.now;
	const schedule = deps.setTimeout ?? globalThis.setTimeout;
	const cancel = deps.clearTimeout ?? globalThis.clearTimeout;
	const everyMs = deps.selectEveryMs ?? 60_000;
	const tickEveryMs = deps.lane.risk
		? Math.min(everyMs, RISK_POLL_EVERY_MS)
		: everyMs;
	const selector = deps.lane.market;
	const sportAllowlist =
		selector.kind === "ranked_universe" &&
		selector.sports !== undefined &&
		selector.sports.length > 0
			? new Set(selector.sports.map((s) => s.trim().toLowerCase()))
			: null;
	const sportAllowed = (market: MarketMakerGameMarket): boolean => {
		if (!sportAllowlist) return true;
		const sport = marketSport(market);
		return sport !== null && sportAllowlist.has(sport);
	};
	const maxMarkets = marketMakerSlateSize(
		selector.kind === "ranked_universe"
			? Math.min(selector.liveSlots, deps.lane.maxMarkets ?? selector.liveSlots)
			: deps.lane.maxMarkets,
		deps.lane.venue,
	);
	const log = deps.logger.child({
		component: "market-maker-lane",
		lane: deps.lane.lane,
		billing_account_id: deps.lane.billingAccountId,
	});
	let stopped = false;
	let executionEnabled = false;
	let executionGeneration = 0;
	let hasSeenExecutionSet = false;
	const unconfirmedAccounting = new Set<string>();
	let riskClear = false;
	let latestRiskReading: MarketMakerRiskReading | null = null;
	let riskReadStartedAtMs = Number.NEGATIVE_INFINITY;
	const riskFresh = () => {
		if (unconfirmedAccounting.size) return false;
		if (!deps.lane.risk) return riskClear;
		const age = now() - riskReadStartedAtMs;
		return (
			riskClear &&
			latestRiskReading !== null &&
			age >= 0 &&
			age <= RISK_POLL_EVERY_MS
		);
	};
	let riskStopReason: string | null = null;
	let scanEpoch = 0;
	const monotonicNow = deps.monotonicNow ?? (() => performance.now());
	const prepared = new Map<
		string,
		{
			assignment: MarketMakerAssignment;
			facts: MarketMakerFactsFeedHandle;
			unsubscribe: () => void;
			eventId: string;
			eventSlug: string;
			sport: string;
			requiresLivePeriod: boolean;
			startMs: number;
			endMs: number;
			ready: boolean;
			armedAtMs: number | null;
			lastReadMs: number | null;
			lastSequence: number | null;
		}
	>();
	const pendingWarmActive = new Map<string, MakerRuntimeConditionState>();
	const pendingReadyEntries = new Map<
		string,
		{
			observedAtMs: number;
			activeGame: MarketMakerGameMarket | null | undefined;
			deadlineMs: number;
		}
	>();
	const lastFillAtByTokenByCondition = new Map<
		string,
		Record<string, number>
	>();
	const controlKey: MakerControlKey = {
		billingAccountId: deps.lane.billingAccountId,
		environment: deps.lane.lane.split(":")[0] || "production",
		algorithmId: deps.algorithmId ?? "poly.market-maker.two-sided",
	};
	let activeControlRevision = deps.controlRevision;
	const canPersistState = () =>
		Boolean(
			deps.stateStore &&
				activeControlRevision !== undefined &&
				deps.configHash &&
				deps.plannerDigest,
		);
	const pendingPersists = new Set<Promise<void>>();
	const trackPersist = (work: Promise<void>) => {
		pendingPersists.add(work);
		void work.finally(() => pendingPersists.delete(work));
	};
	// One latest snapshot per condition, plus one ordered account-clear barrier.
	// Reserve room for every observed slot before preparing another witness.
	const CONDITION_WRITE_LIMIT = 200;
	type ConditionWrite = {
		disarm?: { row: MakerRuntimeConditionStateWrite; intent: Promise<void> };
		row: MakerRuntimeConditionStateWrite;
		sequence: number;
		failures: number;
		retryAtMs: number;
	};
	const dirtyConditions = new Map<string, ConditionWrite>();
	let conditionSequence = 0;
	let conditionWriter: Promise<void> | null = null;
	let conditionOverflow = false;
	let clearActiveWrite: {
		revision: number;
		sequence: number;
		failures: number;
		retryAtMs: number;
	} | null = null;
	const retryDelay = (failures: number) =>
		Math.min(60_000, 1_000 * 2 ** Math.min(failures - 1, 6));
	const flushConditions = (force = false) => {
		if (conditionWriter || !deps.stateStore) return conditionWriter;
		const store = deps.stateStore;
		const run = (async () => {
			while (true) {
				const next = [
					...dirtyConditions.values(),
				].reduce<ConditionWrite | null>(
					(first, item) =>
						!first || item.sequence < first.sequence ? item : first,
					null,
				);
				const clear = clearActiveWrite;
				const clearing =
					clear !== null && (!next || clear.sequence < next.sequence);
				const item = clearing ? clear : next;
				if (!item || (!force && now() < item.retryAtMs)) break;
				try {
					if (clearing && clear) {
						await store.clearActiveForAccount({
							...controlKey,
							controlRevision: clear.revision,
						});
						if (clearActiveWrite === clear) clearActiveWrite = null;
					} else if (next) {
						// Do not let a coalesced re-arm overtake its revocation.
						// A failed early intent is retried by the regular disarm upsert.
						if (next.disarm) {
							await next.disarm.intent;
							if (
								next.row.phase === "prepared" ||
								next.row.phase === "active"
							) {
								await store.upsertCondition(next.disarm.row);
							}
							delete next.disarm;
						}
						await store.upsertCondition(next.row);
						if (dirtyConditions.get(next.row.conditionId) === next)
							dirtyConditions.delete(next.row.conditionId);
					}
				} catch (error) {
					item.failures += 1;
					item.retryAtMs = now() + retryDelay(item.failures);
					log.warn(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "runtime_state_persist_failed",
							condition_id: clearing ? null : next?.row.conditionId,
							errorCode: errorName(error),
						},
						"market-maker runtime state write failed; retaining latest state for retry",
					);
					// Preserve ordering across the clear barrier and bound outage work.
					break;
				}
			}
		})();
		conditionWriter = run;
		void run.then(() => {
			if (conditionWriter === run) {
				conditionWriter = null;
				const next = [
					...dirtyConditions.values(),
					...(clearActiveWrite ? [clearActiveWrite] : []),
				].sort((a, b) => a.sequence - b.sequence)[0];
				if (next && now() >= next.retryAtMs) void flushConditions();
			}
		});
		trackPersist(run);
		return run;
	};
	const persistCondition = (
		entry: Omit<
			MakerRuntimeConditionStateWrite,
			| "billingAccountId"
			| "environment"
			| "algorithmId"
			| "controlRevision"
			| "configHash"
			| "plannerDigest"
		>,
	) => {
		if (
			!deps.stateStore ||
			activeControlRevision === undefined ||
			!deps.configHash ||
			!deps.plannerDigest
		)
			return;
		if (
			!dirtyConditions.has(entry.conditionId) &&
			dirtyConditions.size >= CONDITION_WRITE_LIMIT
		) {
			conditionOverflow = true;
			riskClear = false;
			riskStopReason = "runtime_state_overflow";
			return;
		}
		const row = {
			...entry,
			...controlKey,
			controlRevision: activeControlRevision,
			configHash: deps.configHash,
			plannerDigest: deps.plannerDigest,
		};
		const item: ConditionWrite = {
			row,
			sequence: ++conditionSequence,
			failures: 0,
			retryAtMs: 0,
		};
		const prior = dirtyConditions.get(entry.conditionId)?.disarm;
		if (prior) item.disarm = prior;
		else if (
			entry.phase === "disarmed" &&
			(conditionWriter || dirtyConditions.size) &&
			deps.stateStore.beginRelease
		) {
			// Snapshot writes are ordered and may be waiting on an unrelated
			// lock. Revoke this witness independently. At most one outstanding
			// intent per dirty condition, retained over coalesced observations.
			const intent = deps.stateStore
				.beginRelease(row, row.conditionId)
				.catch((error: unknown) => {
					log.warn(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "runtime_state_persist_failed",
							condition_id: row.conditionId,
							errorCode: errorName(error),
						},
						"maker disarm intent failed; retrying with snapshot",
					);
				});
			item.disarm = { row, intent };
			trackPersist(intent);
		}
		dirtyConditions.set(entry.conditionId, item);
		void flushConditions();
	};
	const clearPersistedActive = () => {
		if (!deps.stateStore || activeControlRevision === undefined) return;
		// A failed older active write must never run after the clear and resurrect
		// an Off or stopped session. Keep its full identity while making it spent.
		for (const item of dirtyConditions.values()) {
			if (item.row.phase === "active") {
				dirtyConditions.set(item.row.conditionId, {
					...item,
					row: {
						...item.row,
						controlRevision: activeControlRevision,
						phase: "spent",
						enteredAtMs: null,
					},
					sequence: ++conditionSequence,
					failures: 0,
					retryAtMs: 0,
				});
			}
		}
		clearActiveWrite = {
			revision: activeControlRevision,
			sequence: ++conditionSequence,
			failures: 0,
			retryAtMs: 0,
		};
		void flushConditions();
	};
	let pendingHaltPersist: Promise<void> = Promise.resolve();
	type HaltWrite = MakerHaltStateWrite & {
		leaderEpoch?: number;
		buildSha?: string;
	};
	let dirtyHaltWrite: HaltWrite | null = null;
	let haltWritesPending = 0;
	let haltWriteFailures = 0;
	let haltRetryAtMs = 0;
	const enqueueHaltWrite = (write: HaltWrite) => {
		const store = deps.controlStore;
		if (!store?.setHaltState) return;
		haltWritesPending += 1;
		// Keep snapshots, retries and clears in order. Only the latest desired
		// snapshot can acknowledge or schedule another attempt for dirty state.
		pendingHaltPersist = pendingHaltPersist.then(async () => {
			try {
				await store.setHaltState?.(controlKey, write);
				if (dirtyHaltWrite === write) {
					dirtyHaltWrite = null;
					haltWriteFailures = 0;
				}
			} catch (error) {
				if (dirtyHaltWrite === write) {
					haltWriteFailures += 1;
					haltRetryAtMs =
						now() +
						Math.min(60_000, 1_000 * 2 ** Math.min(haltWriteFailures - 1, 6));
				}
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "halt_state_persist_failed",
						errorCode: errorName(error),
					},
					"market-maker sticky halt persistence failed; retaining state for retry",
				);
			} finally {
				haltWritesPending -= 1;
			}
		});
		trackPersist(pendingHaltPersist);
	};
	const retryHaltPersist = (force = false) => {
		if (
			dirtyHaltWrite &&
			haltWritesPending === 0 &&
			(force || now() >= haltRetryAtMs)
		) {
			enqueueHaltWrite(dirtyHaltWrite);
		}
	};
	const persistHalt = (
		nextHalt: {
			reason: MarketMakerHaltReason;
			nightStartMs: number | null;
			nightLossStopUsd: number | null;
		} | null,
	) => {
		if (
			!deps.controlStore?.setHaltState ||
			activeControlRevision === undefined
		) {
			return;
		}
		const write: HaltWrite = {
			reason: nextHalt?.reason ?? null,
			nightStartMs: nextHalt?.nightStartMs ?? null,
			revision: activeControlRevision,
			riskStartMs: deps.lane.risk?.canaryStartMs ?? null,
			lossBudgetUsd: deps.lane.risk?.lossBudgetUsd ?? null,
			nightLossStopUsd: nextHalt?.nightLossStopUsd ?? null,
			...(deps.leaderEpoch !== undefined
				? { leaderEpoch: deps.leaderEpoch }
				: {}),
			...(deps.buildSha !== undefined ? { buildSha: deps.buildSha } : {}),
		};
		dirtyHaltWrite = write;
		haltWriteFailures = 0;
		enqueueHaltWrite(write);
	};
	const persistRevisionSnapshot = () => {
		if (canPersistState()) {
			for (const [conditionId, candidate] of prepared) {
				if (!candidate.ready || candidate.armedAtMs === null) continue;
				persistCondition({
					conditionId,
					phase: "prepared",
					eventId: candidate.eventId,
					eventSlug: candidate.eventSlug,
					sportTag: candidate.sport,
					requiresLivePeriod: candidate.requiresLivePeriod,
					startMs: candidate.startMs,
					endMs: candidate.endMs,
					tokens: candidate.assignment.tokens,
					armedAtMs: candidate.armedAtMs,
					enteredAtMs: null,
					spentUntilMs: null,
					rankStrikes: 0,
					overChecks: 0,
					lastFillAtByToken: null,
					expiresAt: new Date(
						Math.max(candidate.startMs, candidate.endMs) + LIVE_LOOKBACK_MS,
					),
				});
			}
		}
		if (halt !== null || dirtyHaltWrite !== null) {
			persistHalt(halt);
		}
	};
	const spent = new Map<string, number>();
	const MAX_SPENT = 100_000;
	let retentionOverflowUntil = 0;
	let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
	/** Running sessions by condition id; insertion order is admission order. */
	const sessions = new Map<string, SlateSession>();
	const activeMarketsById = new Map<string, MarketMakerGameMarket>();
	const activeStartMsById = new Map<string, number>();
	let latestScan: {
		candidatesCount: number;
		rankedIds: readonly string[];
		marketsById: ReadonlyMap<string, MarketMakerGameMarket>;
		rankedMeta?: ReadonlyMap<string, MarketMakerSlateRankMeta>;
	} | null = null;
	const emitSlateSnapshot = (scanNowMs?: number) => {
		if (!deps.onSlate || !live() || !latestScan) return;
		const mergedMarkets = new Map<string, MarketMakerGameMarket>(
			latestScan.marketsById,
		);
		for (const [id, market] of activeMarketsById) {
			if (!mergedMarkets.has(id)) mergedMarkets.set(id, market);
		}
		const activeBookSpreadsById = new Map<string, number>();
		for (const [id, session] of sessions) {
			const book = session.facts.current()?.tokens[0]?.book;
			if (
				book?.bestBid !== null &&
				book?.bestBid !== undefined &&
				book.bestAsk !== null &&
				book.bestAsk !== undefined &&
				Number.isFinite(book.bestBid) &&
				Number.isFinite(book.bestAsk)
			) {
				activeBookSpreadsById.set(id, (book.bestAsk - book.bestBid) * 100);
			}
		}
		try {
			deps.onSlate(
				buildMarketMakerSlateSnapshot({
					nowMs: scanNowMs ?? now(),
					candidatesCount: latestScan.candidatesCount,
					rankedIds: latestScan.rankedIds,
					marketsById: mergedMarkets,
					...(latestScan.rankedMeta
						? { rankedMeta: latestScan.rankedMeta }
						: {}),
					preparedIds: new Set(prepared.keys()),
					activeIds: new Set(sessions.keys()),
					activeStartMsById,
					activeBookSpreadsById,
				}),
			);
		} catch {
			// Slate reporting never disrupts the quoting loop.
		}
	};
	/** Stops of finished sessions still cancelling; `stop()` waits for them. */
	const finishing = new Set<Promise<void>>();
	/** Conditions whose game this lane already quoted to the final (`conditionId -> expiresAtMs`). */
	const finished = new Map<string, number>();
	/** When the live market list last failed with a logged line. */
	const listFailedAtMs = new Map<string, number>();
	const skippedAtMs = new Map<string, number>();
	/** The current halt, if any, and the night it began in. */
	let halt: {
		reason: MarketMakerHaltReason;
		nightStartMs: number | null;
		nightLossStopUsd: number | null;
	} | null = null;
	/** Diagnostic refusal may change while a durable nightly stop remains. */
	let lastHaltReason: MarketMakerHaltReason | null = null;
	/** Consecutive failed risk readings. */
	let riskFailures = 0;
	/** Ranked selector: each held market's consecutive re-ranks below the band. */
	const rankStrikes = new Map<string, number>();
	/** When a failed risk reading last got its line. */
	const riskFailedAtMs = new Map<string, number>();
	/** When the risk reading and the pre-start refusal last got their lines. */
	const riskLoggedAtMs = new Map<string, number>();

	/** False after stop() or once the leader that started this lane lost its epoch. */
	const live = () => !stopped && (deps.isCurrent?.() ?? true);
	const riskStatusFields = () => ({
		risk_stopped: !riskClear,
		risk_stop_reason: !riskClear
			? (riskStopReason ?? halt?.reason ?? null)
			: null,
	});
	function stopSession(
		session: SlateSession,
		mode: MarketMakerStopMode = "cancel_orders",
	): Promise<void> {
		if (!session.stopPromise) {
			session.stopPromise = Promise.resolve().then(() =>
				session.job.stop(mode),
			);
		}
		return session.stopPromise;
	}

	function disarmPreparedRow(
		conditionId: string,
		candidate: {
			eventId: string;
			eventSlug: string;
			sport: string;
			requiresLivePeriod: boolean;
			startMs: number;
			endMs: number;
			armedAtMs: number | null;
			assignment: MarketMakerAssignment;
		},
	): void {
		const untilMs =
			Math.max(candidate.startMs, candidate.endMs, now()) + LIVE_LOOKBACK_MS;
		persistCondition({
			conditionId,
			phase: "disarmed",
			eventId: candidate.eventId,
			eventSlug: candidate.eventSlug,
			sportTag: candidate.sport,
			requiresLivePeriod: candidate.requiresLivePeriod,
			startMs: candidate.startMs,
			endMs: candidate.endMs,
			tokens: candidate.assignment.tokens,
			armedAtMs: candidate.armedAtMs,
			enteredAtMs: null,
			spentUntilMs: null,
			rankStrikes: 0,
			overChecks: 0,
			lastFillAtByToken: null,
			expiresAt: new Date(untilMs),
		});
	}

	function discard(
		conditionId: string,
		options?: { readonly preservePersisted?: boolean },
	) {
		const candidate = prepared.get(conditionId);
		if (!candidate) return;
		if (!options?.preservePersisted && candidate.armedAtMs !== null) {
			disarmPreparedRow(conditionId, candidate);
		}
		prepared.delete(conditionId);
		pendingReadyEntries.delete(conditionId);
		candidate.unsubscribe();
		candidate.facts.stop();
	}

	interface ReadinessFailure {
		readonly reason: string;
		readonly bookAgeMs?: number;
	}

	function factsReadinessFailure(
		assignment: MarketMakerAssignment,
		feed: MarketMakerFactsFeedHandle,
		at: number,
	): ReadinessFailure | null {
		const facts = feed.current();
		if (
			!facts ||
			facts.conditionId !== assignment.conditionId ||
			facts.tokens.length !== 2
		) {
			return { reason: "facts_unavailable" };
		}
		if (
			facts.tokens[0]?.metadata?.tickSize !==
			facts.tokens[1]?.metadata?.tickSize
		) {
			return { reason: "tick_size_mismatch" };
		}
		const quality = feed.bookQuality?.();
		let transientFailure: ReadinessFailure | null = null;
		for (let index = 0; index < facts.tokens.length; index++) {
			const token = facts.tokens[index];
			const expected = assignment.tokens[index];
			if (
				!token ||
				!expected ||
				token.tokenId !== expected.tokenId ||
				token.outcome !== expected.outcome
			) {
				return { reason: "token_mismatch" };
			}
			const meta = token.metadata;
			if (!meta) return { reason: "metadata_unavailable" };
			const scale = tickScale(meta.tickSize);
			if (!meta.acceptingOrders) return { reason: "not_accepting_orders" };
			if (
				scale === null ||
				!Number.isFinite(meta.minOrderShares) ||
				meta.minOrderShares <= 0
			) {
				return { reason: "metadata_invalid" };
			}
			if (at < meta.observedAtMs || at - meta.observedAtMs > 600_000) {
				return { reason: "metadata_stale" };
			}
			const book = token.book;
			const qualityReason = quality?.[token.tokenId] ?? null;
			if (qualityReason !== null) {
				const reason = `book_${qualityReason}`;
				const failure: ReadinessFailure = {
					reason,
					...(book ? { bookAgeMs: Math.round(at - book.observedAtMs) } : {}),
				};
				if (MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS.has(reason)) {
					transientFailure ??= failure;
					continue;
				}
				return failure;
			}
			if (!book) {
				transientFailure ??= { reason: "book_missing" };
				continue;
			}
			const bookAgeMs = Math.round(at - book.observedAtMs);
			if (at < book.observedAtMs) {
				return { reason: "book_clock_skew", bookAgeMs };
			}
			if (
				book.bestBid === null ||
				book.bestAsk === null ||
				book.bestBidShares === null ||
				book.bestAskShares === null ||
				!Number.isFinite(book.bestBidShares) ||
				book.bestBidShares <= 0 ||
				!Number.isFinite(book.bestAskShares) ||
				book.bestAskShares <= 0 ||
				!Number.isFinite(book.bestBid) ||
				!Number.isFinite(book.bestAsk)
			) {
				return { reason: "book_invalid", bookAgeMs };
			}
			if (book.bestBid >= book.bestAsk) {
				return { reason: "book_crossed", bookAgeMs };
			}
			if (
				book.bestBid <= 0 ||
				book.bestAsk >= 1 ||
				toTicks(book.bestBid, scale) === null ||
				toTicks(book.bestAsk, scale) === null
			) {
				return { reason: "book_invalid", bookAgeMs };
			}
		}
		return transientFailure;
	}

	function loseReadiness(
		conditionId: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>>,
		observedAtMs: number,
		failure: ReadinessFailure,
	): void {
		if (candidate.ready) {
			disarmPreparedRow(conditionId, candidate);
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "entry_readiness_lost",
					condition_id: conditionId,
					event_id: candidate.eventId,
					reason: failure.reason,
					...(failure.bookAgeMs === undefined
						? {}
						: { book_age_ms: failure.bookAgeMs }),
					observed_at_ms: observedAtMs,
				},
				"maker entry readiness lost",
			);
		}
		candidate.ready = false;
		candidate.armedAtMs = null;
	}

	function observe(conditionId: string) {
		const candidate = prepared.get(conditionId);
		if (!candidate || !live()) return;
		const read = candidate.facts.gameObservation?.();
		if (
			!read ||
			(read.sequence === undefined
				? read.observedAtMs === candidate.lastReadMs
				: read.sequence === candidate.lastSequence)
		)
			return;
		const previous = candidate.lastReadMs;
		candidate.lastReadMs = read.observedAtMs;
		candidate.lastSequence = read.sequence ?? null;
		const decision = evaluateCandidateObservation({
			conditionId,
			candidate: {
				eventId: candidate.eventId,
				eventSlug: candidate.eventSlug,
				requiresLivePeriod: candidate.requiresLivePeriod,
				startMs: candidate.startMs,
				ready: candidate.ready,
				tokens: candidate.assignment.tokens,
			},
			market: read.market,
			observedAtMs: read.observedAtMs,
			previousReadMs: previous,
			gameGapLimitMs: candidate.facts.gameGapLimitMs ?? 20_000,
			factsFailure: factsReadinessFailure(
				candidate.assignment,
				candidate.facts,
				read.observedAtMs,
			),
		});
		if (
			decision.lifecycle !== "dropped" &&
			decision.nextStartMs !== undefined
		) {
			candidate.startMs = decision.nextStartMs;
		}
		switch (decision.lifecycle) {
			case "dropped": {
				loseReadiness(conditionId, candidate, read.observedAtMs, {
					reason: decision.reason,
					...(decision.bookAgeMs === undefined
						? {}
						: { bookAgeMs: decision.bookAgeMs }),
				});
				const dropPeriod = normalizedPeriod(read.market?.state?.period);
				const preservePreStartSlot =
					read.observedAtMs < candidate.startMs ||
					isWithinDelayedPreStartWindow({
						period: dropPeriod,
						ended: read.market?.state?.ended,
						nowMs: read.observedAtMs,
						startMs: candidate.startMs,
					});
				if (!preservePreStartSlot) {
					discard(conditionId);
					emitSlateSnapshot(now());
				}
				return;
			}
			case "pre_start":
				if (decision.armWitness) {
					candidate.ready = true;
					candidate.armedAtMs = read.observedAtMs;
					persistCondition({
						conditionId,
						phase: "prepared",
						eventId: candidate.eventId,
						eventSlug: candidate.eventSlug,
						sportTag: candidate.sport,
						requiresLivePeriod: candidate.requiresLivePeriod,
						startMs: candidate.startMs,
						endMs: candidate.endMs,
						tokens: candidate.assignment.tokens,
						armedAtMs: candidate.armedAtMs,
						enteredAtMs: null,
						spentUntilMs: null,
						rankStrikes: 0,
						overChecks: 0,
						lastFillAtByToken: null,
						expiresAt: new Date(
							Math.max(candidate.startMs, candidate.endMs, read.observedAtMs) +
								LIVE_LOOKBACK_MS,
						),
					});
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "entry_ready",
							condition_id: conditionId,
							event_id: candidate.eventId,
							event_slug: candidate.eventSlug,
							sport: candidate.sport,
							observed_at_ms: read.observedAtMs,
						},
						"maker pregame witness ready",
					);
				}
				return;
			case "delayed_start_grace":
				return;
			case "ready_to_enter": {
				// Capture once at the local live receipt. Later healthy polls and boot
				// staging cannot replace this receipt or extend dispatch authority.
				const entry = pendingReadyEntries.get(conditionId) ?? {
					observedAtMs: read.observedAtMs,
					activeGame: read.market,
					deadlineMs:
						monotonicNow() +
						deps.lane.config.firstEntryWindowMs -
						Math.max(0, now() - read.observedAtMs),
				};
				if (monotonicNow() >= entry.deadlineMs) {
					discard(conditionId);
					return;
				}
				if (
					(!hasSeenExecutionSet &&
						deps.initialDesiredEnabled === true &&
						!executionEnabled) ||
					(!hydratedOnce && executionEnabled) ||
					promotingWarm !== null ||
					(executionEnabled &&
						!warmPromotionSettled &&
						pendingWarmActive.size > 0)
				) {
					pendingReadyEntries.set(conditionId, entry);
					return;
				}
				void admitEntryOpportunity(
					conditionId,
					candidate,
					entry.observedAtMs,
					entry.activeGame,
					entry.deadlineMs,
				);
				return;
			}
		}
	}

	// Reserve a slot while the active witness commits. No job exists yet,
	// so concurrent game transitions must also count these reservations.
	const starting = new Set<string>();
	async function admitEntryOpportunity(
		conditionId: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>>,
		observedAtMs: number,
		activeGame: MarketMakerGameMarket | null | undefined,
		deadlineMs: number,
	) {
		candidate.ready = false;
		if (monotonicNow() >= deadlineMs) {
			discard(conditionId);
			return;
		}
		if (spent.size >= MAX_SPENT || now() <= retentionOverflowUntil) {
			retentionOverflowUntil = Math.max(
				retentionOverflowUntil,
				candidate.endMs + LIVE_LOOKBACK_MS,
				candidate.startMs + LIVE_LOOKBACK_MS,
			);
			discard(conditionId);
			return;
		}
		spent.set(
			conditionId,
			Math.max(candidate.startMs, candidate.endMs) + LIVE_LOOKBACK_MS,
		);
		const control =
			executionEnabled &&
			riskFresh() &&
			sessions.size + starting.size + pendingWarmActive.size < maxMarkets
				? deps.captureExecution?.()
				: null;
		if (!control) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "entry_discarded",
					condition_id: conditionId,
					event_id: candidate.eventId,
					reason: !executionEnabled
						? "control_off"
						: !riskFresh()
							? "risk_unavailable"
							: sessions.size + starting.size + pendingWarmActive.size >=
									maxMarkets
								? "slate_full"
								: "control_unavailable",
					observed_at_ms: observedAtMs,
				},
				"maker entry opportunity discarded",
			);
			discard(conditionId);
			return;
		}
		const expires = deadlineMs;
		const admittedScan = scanEpoch;
		let structuralValid = true;
		const lastMetadataTimes = new Map(
			(candidate.facts.current()?.tokens ?? []).flatMap((token) =>
				token.metadata
					? [[token.tokenId, token.metadata.observedAtMs] as const]
					: [],
			),
		);
		const initialBatch = {
			allowsDispatch: () => {
				if (!structuralValid) return false;
				const last = candidate.facts.gameObservation?.();
				const at = now();
				const metadataStale = [...lastMetadataTimes.values()].some(
					(lastAt) => at - lastAt > 600_000,
				);
				for (const token of candidate.facts.current()?.tokens ?? []) {
					if (token.metadata)
						lastMetadataTimes.set(token.tokenId, token.metadata.observedAtMs);
				}
				const previousReadMs = candidate.lastReadMs;
				const previousSequence = candidate.lastSequence;
				if (last) {
					const isNew =
						last.sequence === undefined
							? last.observedAtMs !== previousReadMs
							: last.sequence !== previousSequence;
					if (isNew) {
						candidate.lastReadMs = last.observedAtMs;
						candidate.lastSequence = last.sequence ?? null;
					}
				}
				const decision = evaluateInitialBatchDispatch({
					structuralValid,
					runtimeActive:
						live() &&
						executionEnabled &&
						riskFresh() &&
						control() &&
						scanEpoch === admittedScan,
					windowOpen: monotonicNow() < expires,
					metadataStale,
					conditionId,
					candidate: {
						eventId: candidate.eventId,
						eventSlug: candidate.eventSlug,
						requiresLivePeriod: candidate.requiresLivePeriod,
						startMs: candidate.startMs,
						tokens: candidate.assignment.tokens,
					},
					gameObservation: last,
					previousReadMs,
					previousSequence,
					gameGapLimitMs: candidate.facts.gameGapLimitMs ?? 20_000,
					observedAtMs: at,
					factsFailure: factsReadinessFailure(
						candidate.assignment,
						candidate.facts,
						at,
					),
				});
				if (!decision.structuralValid) {
					structuralValid = false;
					return false;
				}
				if (decision.nextStartMs !== undefined) {
					candidate.startMs = decision.nextStartMs;
				}
				return decision.allowed;
			},
		};
		candidate.unsubscribe();
		candidate.facts.subscribeGame?.(() => {
			initialBatch.allowsDispatch();
		});
		candidate.facts.subscribeMetadata?.(() => {
			initialBatch.allowsDispatch();
		});
		candidate.facts.subscribe(() => {
			initialBatch.allowsDispatch();
		});
		prepared.delete(conditionId);
		const limits = deps.lane.risk;
		const sessionMarketCapUsd =
			limits && latestRiskReading
				? effectiveSlotMarketCapUsd({
						configuredMarketCapUsd: candidate.assignment.config.marketCapUsd,
						maxOpenCostUsd: limits.maxOpenCostUsd,
						openCostUsd: latestRiskReading.openCostUsd,
						targetLiveSlots: maxMarkets,
					})
				: limits
					? 0
					: candidate.assignment.config.marketCapUsd;
		const sessionAssignment: MarketMakerAssignment =
			sessionMarketCapUsd === candidate.assignment.config.marketCapUsd
				? candidate.assignment
				: {
						...candidate.assignment,
						config: {
							...candidate.assignment.config,
							marketCapUsd: sessionMarketCapUsd,
						},
					};
		try {
			const armedAtMs = candidate.armedAtMs ?? observedAtMs;
			const enteredAtMs = observedAtMs;
			const spentUntilMs =
				Math.max(candidate.startMs, candidate.endMs) + LIVE_LOOKBACK_MS;
			const sessionSnapshot = {
				conditionId,
				eventId: candidate.eventId,
				eventSlug: candidate.eventSlug,
				sportTag: candidate.sport,
				requiresLivePeriod: candidate.requiresLivePeriod,
				startMs: candidate.startMs,
				endMs: candidate.endMs,
				tokens: candidate.assignment.tokens,
				armedAtMs,
				enteredAtMs,
				spentUntilMs,
			};
			const onFillObserved = (tokenId: string, fillAtMs: number) => {
				const prev = lastFillAtByTokenByCondition.get(conditionId) ?? {};
				const prevTs = prev[tokenId] ?? Number.NEGATIVE_INFINITY;
				if (fillAtMs <= prevTs) return;
				const next = { ...prev, [tokenId]: fillAtMs };
				lastFillAtByTokenByCondition.set(conditionId, next);
				const sess = sessions.get(conditionId);
				if (!sess) return;
				persistCondition({
					...sessionSnapshot,
					phase: "active",
					rankStrikes: rankStrikes.get(conditionId) ?? 0,
					overChecks: sess.overChecks,
					lastFillAtByToken: next,
					expiresAt: new Date(spentUntilMs),
				});
			};
			persistCondition({
				...sessionSnapshot,
				phase: "active",
				rankStrikes: rankStrikes.get(conditionId) ?? 0,
				overChecks: 0,
				lastFillAtByToken:
					lastFillAtByTokenByCondition.get(conditionId) ?? null,
				expiresAt: new Date(spentUntilMs),
			});
			if (canPersistState()) {
				starting.add(conditionId);
				try {
					// Drain the in-flight write and any coalesced successor. Failed
					// rows retain their bounded retry delay, never dispatch on them.
					while (dirtyConditions.has(conditionId) && conditionWriter) {
						const writing = conditionWriter;
						await writing;
						if (conditionWriter === writing) break;
					}
				} finally {
					starting.delete(conditionId);
				}
				if (!live()) {
					candidate.facts.stop();
					return;
				}
				if (
					dirtyConditions.has(conditionId) ||
					conditionOverflow ||
					!executionEnabled ||
					!riskFresh() ||
					!control() ||
					scanEpoch !== admittedScan ||
					monotonicNow() >= expires ||
					!structuralValid
				) {
					disarmPreparedRow(conditionId, candidate);
					candidate.facts.stop();
					return;
				}
			}
			const job = deps.startJob(
				sessionAssignment,
				candidate.facts,
				initialBatch,
				{
					onFillObserved,
				},
			);
			if (activeGame) activeMarketsById.set(conditionId, activeGame);
			activeStartMsById.set(conditionId, candidate.startMs);
			sessions.set(conditionId, {
				job,
				facts: candidate.facts,
				overChecks: 0,
				persistMeta: sessionSnapshot,
			});
			emitSlateSnapshot(now());
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "entry_transition",
					condition_id: conditionId,
					event_id: candidate.eventId,
					event_slug: candidate.eventSlug,
					sport: candidate.sport,
					observed_at_ms: observedAtMs,
					window_ms: deps.lane.config.firstEntryWindowMs,
				},
				"maker observed first live transition",
			);
		} catch {
			disarmPreparedRow(conditionId, candidate);
			candidate.facts.stop();
		}
	}

	/**
	 * The selector's live markets, in order; running and finished ones
	 * included. The ranked selector also names held markets to release.
	 */
	async function liveConditionIds(): Promise<{
		readonly candidates: readonly MarketMakerGameMarket[];
		readonly complete: boolean;
		readonly ids: readonly string[];
		/** The planned live set (held plus admits); `ids` for other selectors. */
		readonly planned: readonly string[];
		readonly release: readonly {
			conditionId: string;
			rank: number | null;
			strikes: number;
		}[];
	}> {
		const market = deps.lane.market;
		if (market.kind === "condition") {
			const time = now();
			const read = await deps.listUniverse?.({
				endDateMin: new Date(time - LIVE_LOOKBACK_MS),
				endDateMax: new Date(time + deps.lane.config.lookaheadMs),
			});
			return {
				candidates:
					read?.markets.filter(
						(candidate) => candidate.conditionId === market.conditionId,
					) ?? [],
				complete:
					read !== undefined && Object.keys(read.truncatedByType).length === 0,
				ids: [market.conditionId],
				planned: [market.conditionId],
				release: [],
			};
		}
		const nowMs = now();
		const window = {
			endDateMin: new Date(nowMs - LIVE_LOOKBACK_MS),
			endDateMax: new Date(nowMs + deps.lane.config.lookaheadMs),
		};
		if (market.kind === "ranked_universe") {
			const read = deps.listUniverse
				? await deps.listUniverse(window)
				: {
						markets: await deps.listGameMarkets(window),
						truncatedByType: {},
						pageCapRows: null,
					};
			const scopedMarkets = sportAllowlist
				? read.markets.filter(sportAllowed)
				: read.markets;
			const universe = buildMarketMakerUniverse(scopedMarkets, nowMs);
			const held = [...sessions.keys()].map((conditionId) => ({
				conditionId,
				strikes: rankStrikes.get(conditionId) ?? 0,
			}));
			const result = rankMarkets({
				markets: universe.eligible,
				nowMs,
				liveSlots: maxMarkets,
				paperSlots: market.paperSlots,
				held,
			});
			// Option B only admits markets via prepare() -> admitEntryOpportunity(),
			// which discards on `slate_full`. Exclude non-held already-started or
			// un-enterable markets from hysteresis capacity checks so they cannot
			// evict active quoting sessions via `rank_hysteresis` strikes, while
			// preserving full-universe rank telemetry on `result`.
			const hysteresisResult = rankMarkets({
				markets: universe.eligible.filter(
					(entry) =>
						sessions.has(entry.conditionId) ||
						prepared.get(entry.conditionId)?.ready === true,
				),
				nowMs,
				liveSlots: maxMarkets,
				paperSlots: 0,
				held,
			});
			const complete =
				deps.listUniverse !== undefined &&
				Object.keys(read.truncatedByType).length === 0;
			if (complete) {
				rankStrikes.clear();
				for (const kept of hysteresisResult.keep) {
					rankStrikes.set(kept.conditionId, kept.strikes);
					const sess = sessions.get(kept.conditionId);
					if (sess?.persistMeta) {
						persistCondition({
							...sess.persistMeta,
							phase: "active",
							rankStrikes: kept.strikes,
							overChecks: sess.overChecks,
							lastFillAtByToken:
								lastFillAtByTokenByCondition.get(kept.conditionId) ?? null,
							expiresAt: new Date(sess.persistMeta.spentUntilMs),
						});
					}
				}
			}
			const released = complete ? hysteresisResult.release : [];
			const keptIds = new Set(hysteresisResult.keep.map((k) => k.conditionId));
			const planned = [
				...hysteresisResult.keep.map((k) => k.conditionId),
				...result.admit.filter((id) => !keptIds.has(id)),
			].slice(0, maxMarkets);
			logRank(universe, result, {
				complete,
				planned,
				released,
				struck: (complete
					? hysteresisResult.keep
					: [...rankStrikes.entries()].map(([conditionId, strikes]) => ({
							conditionId,
							rank:
								result.ranked.find((m) => m.conditionId === conditionId)
									?.rank ?? null,
							strikes,
						}))
				).filter((k) => k.strikes > 0),
				paperSlots: market.paperSlots,
				read,
			});
			return {
				candidates: scopedMarkets,
				complete,
				ids: result.admit,
				planned,
				release: released,
			};
		}
		const read = deps.listUniverse ? await deps.listUniverse(window) : null;
		const games = read?.markets ?? (await deps.listGameMarkets(window));
		const live =
			market.kind === "live_soccer_then_nba"
				? listLiveCanaryMarkets(games, nowMs)
				: market.kind === "live_nba_moneyline_and_total"
					? listLiveNbaMoneylinesAndTotals(games, nowMs)
					: listLiveNbaMoneylines(games, nowMs);
		const ids = live.map((game) => game.conditionId);
		return {
			ids,
			planned: ids,
			release: [],
			candidates: games,
			complete: read !== null && Object.keys(read.truncatedByType).length === 0,
		};
	}

	async function prepare(
		markets: readonly MarketMakerGameMarket[],
		complete: boolean,
	): Promise<void> {
		if (!complete) {
			scanEpoch++;
			log.warn(
				{
					event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
					phase: "entry_scan_incomplete",
					prepared: prepared.size,
					...riskStatusFields(),
				},
				"maker entry scan incomplete",
			);
			for (const id of prepared.keys()) discard(id);
			return;
		}
		const time = now();
		const pruneCutoff =
			time - Math.max(PER_MARKET_LOG_EVERY_MS, RISK_READING_LOG_EVERY_MS);
		for (const [key, loggedAt] of skippedAtMs)
			if (time - loggedAt >= PER_MARKET_LOG_EVERY_MS) skippedAtMs.delete(key);
		for (const [key, loggedAt] of listFailedAtMs)
			if (loggedAt < pruneCutoff) listFailedAtMs.delete(key);
		for (const [key, loggedAt] of riskFailedAtMs)
			if (loggedAt < pruneCutoff) riskFailedAtMs.delete(key);
		for (const [key, loggedAt] of riskLoggedAtMs)
			if (loggedAt < pruneCutoff) riskLoggedAtMs.delete(key);
		for (const [key, expiresAt] of spent)
			if (time > expiresAt) spent.delete(key);
		for (const [key, expiresAt] of finished)
			if (time > expiresAt) finished.delete(key);
		if (time <= retentionOverflowUntil) {
			for (const id of prepared.keys()) discard(id);
			return;
		}
		const byId = new Map(markets.map((m) => [m.conditionId, m]));
		const eligible = markets.filter((m) => {
			const start = Date.parse(m.state?.startedAt ?? "");
			const period = normalizedPeriod(m.state?.period);
			const preStartPastScheduled = isWithinDelayedPreStartWindow({
				period,
				ended: m.state?.ended,
				nowMs: time,
				startMs: start,
			});
			return (
				sportAllowed(m) &&
				m.state?.ended !== true &&
				m.lifecyclePhase !== "terminal" &&
				!(period !== null && TERMINAL_OR_POSTPONED_PERIODS.has(period)) &&
				Number.isFinite(start) &&
				start <= time + deps.lane.config.lookaheadMs &&
				(start > time ||
					preStartPastScheduled ||
					(prepared.get(m.conditionId)?.ready === true &&
						start >= time - LIVE_LOOKBACK_MS)) &&
				!spent.has(m.conditionId)
			);
		});
		const startMsById = new Map<string, number>();
		for (const m of eligible) {
			const start = Date.parse(m.state?.startedAt ?? "");
			if (!startMsById.has(m.conditionId) || m.requiresLivePeriod === true) {
				startMsById.set(m.conditionId, start);
			}
		}
		const universe = buildMarketMakerUniverse(eligible, time, {
			admissionStage: "pre_start",
		});
		const inputs = universe.eligible.map((m) => ({
			...m,
			startedAtMs: time,
		}));
		const rankedUniverseMeta = new Map<string, MarketMakerSlateRankMeta>();
		const rankedResult = rankMarkets({
			markets: inputs,
			nowMs: time,
			liveSlots: deps.lane.config.observationSlots,
			paperSlots: 0,
			held: [],
			admissionStage: "pre_start",
		});
		for (const entry of rankedResult.ranked) {
			rankedUniverseMeta.set(entry.conditionId, {
				rank: entry.rank,
				score: entry.score,
				spreadCents: entry.spreadCents,
				liquidityUsd: entry.liquidityUsd,
				sport: entry.sport,
				marketType: entry.marketType,
			});
		}
		const qualityOrder = rankedResult.ranked.map((m) => m.conditionId);
		const qualityIndex = new Map(
			qualityOrder.map((conditionId, index) => [conditionId, index]),
		);
		const rankedUniverse = [...qualityOrder].sort((a, b) => {
			const bucketA = marketMakerPrepareHorizonBucket(
				startMsById.get(a) ?? Number.POSITIVE_INFINITY,
				time,
			);
			const bucketB = marketMakerPrepareHorizonBucket(
				startMsById.get(b) ?? Number.POSITIVE_INFINITY,
				time,
			);
			return (
				bucketA - bucketB ||
				(qualityIndex.get(a) ?? Number.POSITIVE_INFINITY) -
					(qualityIndex.get(b) ?? Number.POSITIVE_INFINITY)
			);
		});
		const specialized = eligible.map((m) => ({
			...m,
			lifecyclePhase: "live" as const,
			openingLive: true,
			state: m.state && { ...m.state, period: "LIVE", ended: false },
		}));
		const selectionTime = time + deps.lane.config.lookaheadMs;
		const ranked =
			selector.kind === "ranked_universe"
				? rankedUniverse
				: selector.kind === "live_soccer_then_nba"
					? listLiveCanaryMarkets(specialized, selectionTime).map(
							(m) => m.conditionId,
						)
					: selector.kind === "live_nba_moneyline_and_total"
						? listLiveNbaMoneylinesAndTotals(specialized, selectionTime).map(
								(m) => m.conditionId,
							)
						: selector.kind === "first_live_nba_moneyline"
							? listLiveNbaMoneylines(specialized, selectionTime).map(
									(m) => m.conditionId,
								)
							: universe.eligible
									.map((m) => m.conditionId)
									.filter((id) => id === selector.conditionId);
		const rankIndex = new Map(
			ranked.map((rankedId, index) => [rankedId, index]),
		);
		const selected = new Set<string>();
		// An armed market can enter while we await tokens or refresh a feed.
		// Count it once, in its current state, before reserving another slot.
		const remainingCapacity = () => {
			for (const id of selected) if (!prepared.has(id)) selected.delete(id);
			return (
				deps.lane.config.observationSlots -
				sessions.size -
				starting.size -
				pendingWarmActive.size
			);
		};
		for (const id of ranked) {
			const available = remainingCapacity();
			if (!live() || selected.size >= available) break;
			if (
				sessions.has(id) ||
				starting.has(id) ||
				pendingWarmActive.has(id) ||
				finished.has(id)
			)
				continue;
			if (prepared.has(id)) {
				selected.add(id);
				continue;
			}
			const market = byId.get(id);
			if (
				!market?.eventId?.trim() ||
				!market.eventSlug?.trim() ||
				!market.state?.startedAt ||
				!market.endDate ||
				!Number.isFinite(Date.parse(market.endDate))
			)
				continue;
			const startMs = Date.parse(market.state.startedAt);
			const period = normalizedPeriod(market.state.period);
			if (
				startMs <= time &&
				!isWithinDelayedPreStartWindow({
					period,
					ended: market.state.ended,
					nowMs: time,
					startMs,
				})
			)
				continue;
			try {
				const tokens = await deps.readConditionTokens(id);
				if (
					!live() ||
					!tokens ||
					tokens.length !== 2 ||
					!tokens.every((t) => t.tokenId.trim() && t.outcome.trim()) ||
					tokens[0]?.tokenId === tokens[1]?.tokenId
				) {
					if (!throttled(skippedAtMs, id))
						log.info(
							{
								event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
								phase: "market_skipped",
								condition_id: id,
								reason: "condition_tokens_unavailable",
							},
							"maker entry candidate skipped",
						);
					continue;
				}
				const capacity = remainingCapacity();
				if (selected.size >= capacity) break;
				if (prepared.size >= capacity) {
					// Evict the lowest-ranked (or unranked) prepared candidate outside `selected`.
					let victim: string | undefined;
					let worstRank = -1;
					for (const key of prepared.keys()) {
						if (selected.has(key) || pendingReadyEntries.has(key)) continue;
						const keyRank = rankIndex.get(key) ?? Number.POSITIVE_INFINITY;
						if (keyRank >= worstRank) {
							worstRank = keyRank;
							victim = key;
						}
					}
					if (!victim) continue;
					discard(victim);
				}
				if (prepared.size >= remainingCapacity()) continue;
				const requiresLivePeriod = market.requiresLivePeriod === true;
				const assignment = marketMakerAssignment(
					deps.lane,
					id,
					tokens,
					requiresLivePeriod,
				);
				if (
					canPersistState() &&
					dirtyConditions.size +
						prepared.size +
						sessions.size +
						pendingWarmActive.size >=
						CONDITION_WRITE_LIMIT
				)
					break;
				const facts = deps.createFeed(assignment);
				const candidate = {
					assignment,
					facts,
					unsubscribe: () => {},
					eventId: market.eventId,
					eventSlug: market.eventSlug,
					sport: marketSport(market) ?? "unknown",
					requiresLivePeriod,
					startMs: Date.parse(market.state.startedAt),
					endMs: Date.parse(market.endDate),
					ready: false,
					armedAtMs: null as number | null,
					lastReadMs: null as number | null,
					lastSequence: null as number | null,
				};
				prepared.set(id, candidate);
				const unsubGame = facts.subscribeGame?.(() => observe(id));
				const unsubFacts = facts.subscribe(() => {
					if (!unsubGame) {
						observe(id);
						return;
					}
					const at = now();
					const failure = factsReadinessFailure(assignment, facts, at);
					if (
						failure !== null &&
						!isTransientBookGraceActive(candidate, failure, at)
					) {
						loseReadiness(id, candidate, at, failure);
					}
				});
				candidate.unsubscribe = () => {
					unsubGame?.();
					unsubFacts();
				};
				await facts.refresh();
				if (!live()) {
					discard(id);
					return;
				}
				observe(id);
				if (prepared.has(id)) selected.add(id);
			} catch (error) {
				discard(id);
				if (!throttled(skippedAtMs, id))
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "market_skipped",
							condition_id: id,
							reason: errorName(error),
						},
						"maker entry candidate skipped",
					);
			}
		}
		for (const id of prepared.keys()) {
			if (!selected.has(id) && !pendingReadyEntries.has(id)) discard(id);
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
				phase: "entry_scan",
				candidates: markets.length,
				eligible: ranked.length,
				prepared: prepared.size,
				active_markets: sessions.size,
				observation_slots: deps.lane.config.observationSlots,
				...riskStatusFields(),
			},
			"maker entry observation cohort selected",
		);
		for (const id of sessions.keys()) {
			const refreshed = byId.get(id);
			if (refreshed) activeMarketsById.set(id, refreshed);
		}
		latestScan = {
			candidatesCount: markets.length,
			rankedIds: ranked,
			marketsById: byId,
			rankedMeta: rankedUniverseMeta,
		};
		emitSlateSnapshot(time);
	}

	/** One `poly.market_maker.rank` line per re-rank (task.1791071081). */
	function logRank(
		universe: MarketMakerUniverse,
		result: MarketRankResult,
		hysteresis: {
			readonly complete: boolean;
			readonly planned: readonly string[];
			readonly released: MarketRankResult["release"];
			readonly struck: MarketRankResult["keep"];
			readonly paperSlots: number;
			readonly read: {
				readonly truncatedByType: Readonly<Record<string, number>>;
				readonly pageCapRows: number | null;
			};
		},
	): void {
		const { complete, planned, released, struck, paperSlots, read } =
			hysteresis;
		const byId = new Map(result.ranked.map((m) => [m.conditionId, m]));
		const held = new Set(sessions.keys());
		const excludedByReason: Record<string, number> = {};
		for (const ex of universe.excluded) {
			excludedByReason[ex.reason] = (excludedByReason[ex.reason] ?? 0) + 1;
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
				ranker_version: result.version,
				planner_digest: deps.plannerDigest ?? null,
				x: maxMarkets,
				y: paperSlots,
				hysteresis: marketRankerHysteresisRule(MARKET_RANKER_CONFIG),
				universe_size: universe.eligible.length + universe.excluded.length,
				eligible: universe.eligible.length,
				excluded_count: universe.excluded.length,
				// Lists that hit the page bound: markets past it are not seen.
				truncated_by_type: read.truncatedByType,
				page_cap_rows: read.pageCapRows,
				excluded_by_reason: excludedByReason,
				excluded_head: universe.excluded.slice(0, 5).map((ex) => ({
					condition_id: ex.conditionId,
					event_slug: ex.eventSlug,
					market_type: ex.marketType,
					reason: ex.reason,
				})),
				chosen: planned.map((conditionId) => {
					const m = byId.get(conditionId);
					return {
						condition_id: conditionId,
						held: held.has(conditionId),
						rank: m?.rank ?? null,
						score: m?.score ?? null,
						event_slug: m?.eventSlug ?? null,
						sport: m?.sport ?? null,
						market_type: m?.marketType ?? null,
						prior_cents: m?.priorCents ?? null,
						volume_usd: m?.volumeUsd ?? null,
						spread_cents: m?.spreadCents ?? null,
						liquidity_usd: m?.liquidityUsd ?? null,
						minutes_remaining: m?.minutesRemaining ?? null,
						neg_risk: m?.negRisk ?? null,
					};
				}),
				released: complete
					? released.map((r) => ({
							condition_id: r.conditionId,
							rank: r.rank,
							strikes: r.strikes,
						}))
					: [],
				struck: struck.map((k) => ({
					condition_id: k.conditionId,
					rank: k.rank,
					strikes: k.strikes,
				})),
				paper: result.paper,
				active_markets: sessions.size,
				...riskStatusFields(),
			},
			"market-maker ranked the live universe",
		);
	}

	/**
	 * Release a held market the ranker dropped (hysteresis): stop its session
	 * (its cancels) and free the slot. Not finished: it may return later.
	 */
	async function release(verdict: {
		conditionId: string;
		rank: number | null;
		strikes: number;
	}): Promise<void> {
		const session = sessions.get(verdict.conditionId);
		if (!session) return;
		// A rank release is elective. Leave the session owned if its intent
		// cannot commit. Off and risk cancellation do not wait on this path.
		if (
			session.persistMeta &&
			deps.stateStore?.beginRelease &&
			activeControlRevision !== undefined
		) {
			await deps.stateStore.beginRelease(
				{ ...controlKey, controlRevision: activeControlRevision },
				verdict.conditionId,
			);
			if (!live() || sessions.get(verdict.conditionId) !== session) return;
		}
		sessions.delete(verdict.conditionId);
		activeMarketsById.delete(verdict.conditionId);
		activeStartMsById.delete(verdict.conditionId);
		rankStrikes.delete(verdict.conditionId);
		lastFillAtByTokenByCondition.delete(verdict.conditionId);
		if (session.persistMeta) {
			const releasedUntilMs = session.persistMeta.spentUntilMs;
			spent.set(verdict.conditionId, releasedUntilMs);
			persistCondition({
				...session.persistMeta,
				phase: "spent",
				spentUntilMs: releasedUntilMs,
				rankStrikes: 0,
				overChecks: session.overChecks,
				lastFillAtByToken: null,
				expiresAt: new Date(releasedUntilMs),
			});
		}
		emitSlateSnapshot(now());
		const stopping = stopSession(session);
		const settled = stopping.catch(() => {});
		finishing.add(settled);
		try {
			await stopping;
		} catch (error) {
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_release_failed",
					condition_id: verdict.conditionId,
					errorCode: errorName(error),
				},
				"market-maker session stop failed at a rank release; the resting sweep cancels its orders after 10 minutes",
			);
			return;
		} finally {
			finishing.delete(settled);
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "market_released",
				reason: "rank_hysteresis",
				condition_id: verdict.conditionId,
				rank: verdict.rank,
				strikes: verdict.strikes,
				active_markets: sessions.size,
				max_markets: maxMarkets,
			},
			"market-maker market released: ranked below the band on consecutive re-ranks",
		);
	}

	/** A market is over: its game ended or a token stopped accepting orders. */
	function marketOver(facts: MarketMakerFactsFeedHandle): boolean {
		const current = facts.current();
		if (!current) return false;
		return (
			current.game?.ended === true ||
			current.tokens.some((token) => token.metadata?.acceptingOrders === false)
		);
	}

	/**
	 * Stop a finished market's session; its slot frees once the stop settles.
	 * A rejected stop is logged and never halts the lane: the market stays
	 * finished and the resting sweep cancels any order it left after 10 minutes.
	 */
	async function finish(conditionId: string): Promise<void> {
		const session = sessions.get(conditionId);
		if (!session) return;
		const expiresAtMs =
			session.persistMeta?.spentUntilMs ?? now() + LIVE_LOOKBACK_MS;
		finished.set(conditionId, expiresAtMs);
		sessions.delete(conditionId);
		activeMarketsById.delete(conditionId);
		activeStartMsById.delete(conditionId);
		rankStrikes.delete(conditionId);
		lastFillAtByTokenByCondition.delete(conditionId);
		if (session.persistMeta) {
			persistCondition({
				...session.persistMeta,
				phase: "finished",
				spentUntilMs: expiresAtMs,
				rankStrikes: 0,
				overChecks: session.overChecks,
				lastFillAtByToken: null,
				expiresAt: new Date(expiresAtMs),
			});
		}
		emitSlateSnapshot(now());
		// A lane stop during the finish waits for these cancels too.
		const stopping = stopSession(session);
		const settled = stopping.catch(() => {});
		finishing.add(settled);
		try {
			await stopping;
		} catch (error) {
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_finish_failed",
					condition_id: conditionId,
					errorCode: errorName(error),
				},
				"market-maker session stop failed at the final; the resting sweep cancels its orders after 10 minutes",
			);
			return;
		} finally {
			finishing.delete(settled);
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "market_finished",
				condition_id: conditionId,
				active_markets: sessions.size,
				max_markets: maxMarkets,
			},
			"market-maker market finished; selecting the next live market",
		);
	}

	/** True when `key` already logged within the window (default a minute); else stamps it. */
	function throttled(
		lastAtMs: Map<string, number>,
		key: string,
		everyMs = PER_MARKET_LOG_EVERY_MS,
	): boolean {
		const nowMs = now();
		const last = lastAtMs.get(key);
		if (last !== undefined && nowMs - last < everyMs) {
			return true;
		}
		lastAtMs.set(key, nowMs);
		return false;
	}

	/**
	 * Halt: stop every running session (each cancels its owned orders) and log
	 * one `risk_stop` line when the halt begins or its reason changes. Halted
	 * markets are not finished: they may quote again once the halt lifts.
	 */
	async function haltAll(
		reason: MarketMakerHaltReason,
		reading: MarketMakerRiskReading | null,
	): Promise<void> {
		riskClear = false;
		const changed = lastHaltReason !== reason;
		lastHaltReason = reason;
		// A temporary refusal cannot erase the evidence needed to retain a
		// nightly stop after a retry, snapshot, or restart. Total loss dominates.
		if (
			halt?.reason !== "loss_budget_spent" &&
			(halt?.reason !== "night_loss_stop" ||
				reason === "loss_budget_spent" ||
				reason === "night_loss_stop")
		) {
			halt = {
				reason,
				nightStartMs: reading?.nightStartMs ?? null,
				nightLossStopUsd:
					reason === "night_loss_stop"
						? (deps.lane.risk?.nightLossStopUsd ?? null)
						: null,
			};
			persistHalt(halt);
		}
		const running = [...sessions.entries()];
		sessions.clear();
		activeMarketsById.clear();
		activeStartMsById.clear();
		for (const [cid, session] of running) {
			lastFillAtByTokenByCondition.delete(cid);
			if (session.persistMeta) {
				persistCondition({
					...session.persistMeta,
					phase: "spent",
					enteredAtMs: null,
					spentUntilMs: session.persistMeta.spentUntilMs,
					rankStrikes: rankStrikes.get(session.persistMeta.conditionId) ?? 0,
					overChecks: session.overChecks,
					lastFillAtByToken:
						lastFillAtByTokenByCondition.get(session.persistMeta.conditionId) ??
						null,
					expiresAt: new Date(session.persistMeta.spentUntilMs),
				});
			}
		}
		emitSlateSnapshot(now());
		const stops = running.map(([, session]) => stopSession(session));
		const settled = Promise.allSettled(stops).then(() => {});
		finishing.add(settled);
		try {
			const results = await Promise.allSettled(stops);
			if (!changed && running.length === 0) return;
			const limits = deps.lane.risk;
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_stop",
					reason,
					night_loss_usd: reading?.nightLossUsd ?? null,
					total_loss_usd: reading?.totalLossUsd ?? null,
					open_cost_usd: reading?.openCostUsd ?? null,
					unmarked_shares: reading?.unmarkedShares ?? null,
					night_loss_stop_usd: limits?.nightLossStopUsd ?? null,
					loss_budget_usd: limits?.lossBudgetUsd ?? null,
					max_open_cost_usd: limits?.maxOpenCostUsd ?? null,
					stopped_markets: running.map(([conditionId]) => conditionId),
					stop_failures: results.filter((r) => r.status === "rejected").length,
				},
				"market-maker lane halted: every session stopped and its orders cancelled",
			);
		} finally {
			finishing.delete(settled);
		}
	}

	/**
	 * The risk gate: true when this interval may admit markets. A lane without
	 * limits always may; a lane with limits needs a reading that holds them.
	 */
	let riskEvaluation: Promise<boolean> | null = null;
	function riskAllowsAdmission(): Promise<boolean> {
		if (riskEvaluation) return riskEvaluation;
		const evaluation = guardedRiskAdmission();
		riskEvaluation = evaluation;
		void evaluation.then(
			() => {
				if (riskEvaluation === evaluation) riskEvaluation = null;
			},
			() => {
				if (riskEvaluation === evaluation) riskEvaluation = null;
			},
		);
		return evaluation;
	}
	// Only the owner that sampled a decision may acknowledge it. Hold the
	// exact failed halt snapshot through retries, even if marks later improve.
	let openRiskCheck: string | null = null;
	async function finishRiskCheck() {
		await pendingHaltPersist;
		if (dirtyHaltWrite || !openRiskCheck) return;
		const token = openRiskCheck;
		await deps.controlStore?.finishRiskCheck?.(controlKey, token);
		if (openRiskCheck === token) openRiskCheck = null;
	}
	async function guardedRiskAdmission(): Promise<boolean> {
		// Count one failure per cycle, whether it failed to arm the marker,
		// read exposure, persist the halt, or acknowledge the exact token.
		try {
			const startedAtMs = now();
			const allowed = await runRiskCycle();
			if (allowed && deps.lane.risk) {
				const age = now() - startedAtMs;
				if (age < 0 || age > RISK_POLL_EVERY_MS)
					throw new Error("maker_risk_read_expired");
				riskReadStartedAtMs = startedAtMs;
			}
			if (dirtyHaltWrite && openRiskCheck)
				throw new Error("maker_halt_persist_unconfirmed");
			riskFailures = 0;
			riskFailedAtMs.clear();
			return allowed;
		} catch (error) {
			riskClear = false;
			latestRiskReading = null;
			riskFailures += 1;
			if (!live()) return false;
			if (riskFailures >= MARKET_MAKER_RISK_UNREADABLE_HALT_AFTER) {
				riskStopReason = "risk_unreadable";
				await haltAll("risk_unreadable", null);
			} else {
				riskStopReason = "risk_read_failed";
				if (!throttled(riskFailedAtMs, "risk")) {
					log.warn(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "risk_read_failed",
							reason: errorName(error),
							consecutive_failures: riskFailures,
							halt_after: MARKET_MAKER_RISK_UNREADABLE_HALT_AFTER,
							active_markets: sessions.size,
						},
						"market-maker risk reading failed; admitting no market this interval",
					);
				}
			}
			return false;
		}
	}

	async function runRiskCycle(): Promise<boolean> {
		const store = deps.controlStore;
		const limits = deps.lane.risk;
		if (
			!limits ||
			!store?.beginRiskCheck ||
			!store.finishRiskCheck ||
			activeControlRevision === undefined
		)
			return evaluateRiskAdmission();
		try {
			retryHaltPersist();
			await finishRiskCheck();
			if (!live()) return false;
			if (dirtyHaltWrite) throw new Error("maker_halt_persist_unconfirmed");
			if (halt?.reason === "loss_budget_spent" || now() < limits.canaryStartMs)
				return evaluateRiskAdmission();
			const revision = activeControlRevision;
			openRiskCheck = randomUUID();
			await store.beginRiskCheck(
				controlKey,
				revision,
				openRiskCheck,
				limits.lossBudgetUsd,
			);
			if (!live() || activeControlRevision !== revision) {
				await finishRiskCheck();
				return false;
			}
			let allowed: boolean;
			try {
				allowed = await evaluateRiskAdmission();
			} finally {
				await finishRiskCheck();
			}
			return (
				allowed &&
				!openRiskCheck &&
				activeControlRevision === revision &&
				live()
			);
		} catch (error) {
			riskClear = false;
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_check_unconfirmed",
					errorCode: errorName(error),
				},
				"risk check could not be confirmed, refusing admission",
			);
			throw error;
		}
	}
	async function evaluateRiskAdmission(): Promise<boolean> {
		retryHaltPersist();
		if (conditionOverflow || unconfirmedAccounting.size) return false;
		const limits = deps.lane.risk;
		if (!limits) {
			latestRiskReading = null;
			riskStopReason = null;
			return true;
		}
		if (halt?.reason === "loss_budget_spent") {
			riskClear = false;
			latestRiskReading = null;
			riskStopReason = halt.reason;
			return false;
		}
		// The budget counts fills from the canary start: before it, no limit
		// could read a loss, so nothing is admitted.
		if (now() < limits.canaryStartMs) {
			riskClear = false;
			latestRiskReading = null;
			riskStopReason = "canary_not_started";
			if (
				!throttled(riskLoggedAtMs, "before_start", RISK_READING_LOG_EVERY_MS)
			) {
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "market_pending",
						reason: "canary_not_started",
						canary_start_ms: limits.canaryStartMs,
						active_markets: sessions.size,
					},
					"market-maker canary not started; admitting no market",
				);
			}
			return false;
		}
		if (!deps.readRisk) throw new Error("risk_reader_missing");
		const reading = await deps.readRisk();
		latestRiskReading = reading;
		// If shutdown raced the read, retain any sticky decision before the
		// final drain. Never resume or release a stop from a retiring lane.
		if (!live()) {
			const reason = marketMakerRiskStop(reading, limits);
			if (
				reason === "loss_budget_spent" ||
				(reason === "night_loss_stop" &&
					(halt?.reason !== "night_loss_stop" ||
						halt.nightStartMs !== reading.nightStartMs ||
						(halt.nightLossStopUsd !== null &&
							limits.nightLossStopUsd > halt.nightLossStopUsd)))
			)
				await haltAll(reason, reading);
			return false;
		}
		if (!throttled(riskLoggedAtMs, "reading", RISK_READING_LOG_EVERY_MS)) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_reading",
					night_start_ms: reading.nightStartMs,
					night_loss_usd: reading.nightLossUsd,
					total_loss_usd: reading.totalLossUsd,
					open_cost_usd: reading.openCostUsd,
					unmarked_shares: reading.unmarkedShares,
					halt_reason: halt?.reason ?? null,
					active_markets: sessions.size,
				},
				"market-maker canary risk reading",
			);
		}
		const reason = marketMakerRiskStop(reading, limits);
		if (reason === "loss_budget_spent") {
			riskStopReason = reason;
			await haltAll(reason, reading);
			return false;
		}
		if (
			halt?.reason === "night_loss_stop" &&
			halt.nightStartMs === reading.nightStartMs &&
			!(
				halt.nightLossStopUsd !== null &&
				Number.isFinite(halt.nightLossStopUsd) &&
				halt.nightLossStopUsd > 0 &&
				Number.isFinite(limits.nightLossStopUsd) &&
				limits.nightLossStopUsd > halt.nightLossStopUsd
			)
		) {
			riskStopReason = halt.reason;
			return false;
		}
		if (reason !== null) {
			riskStopReason = reason;
			await haltAll(reason, reading);
			return false;
		}
		riskStopReason = null;
		if (halt !== null) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_resumed",
					previous_reason: halt.reason,
					night_loss_usd: reading.nightLossUsd,
					total_loss_usd: reading.totalLossUsd,
					open_cost_usd: reading.openCostUsd,
				},
				"market-maker lane limits hold again; admitting markets",
			);
			halt = null;
			lastHaltReason = null;
			persistHalt(null);
		}
		return true;
	}

	let hydrating: Promise<void> | null = null;
	let hydratedOnce = false;
	async function ensureHydrated(): Promise<void> {
		if (hydratedOnce) return;
		hydrating ??= (async () => {
			try {
				if (!deps.stateStore && !deps.controlStore) {
					hydratedOnce = true;
					return;
				}
				const atMs = now();
				let hydrationFailed = false;
				if (deps.stateStore) {
					await deps.stateStore.pruneExpired(new Date(atMs)).catch(() => 0);
				}
				if (deps.controlStore) {
					const obs = await deps.controlStore
						.getObservation(controlKey)
						.catch((error) => {
							hydrationFailed = true;
							log.warn(
								{
									event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
									phase: "runtime_state_hydrate_failed",
									target: "control_observation",
									errorCode: errorName(error),
								},
								"market-maker control observation read failed during hydration; retrying",
							);
							return null;
						});
					if (obs?.haltReason) {
						const currentNightStart = marketMakerRiskNightStartMs(
							atMs,
							deps.lane.risk?.canaryStartMs ?? Number.NEGATIVE_INFINITY,
						);
						const nightMatches =
							obs.haltReason !== "night_loss_stop" ||
							obs.haltNightStartMs === null ||
							obs.haltNightStartMs === currentNightStart;
						const budgetMatches =
							obs.haltReason !== "loss_budget_spent" ||
							(deps.lane.risk !== undefined &&
								(obs.haltRiskStartMs === null ||
									obs.haltRiskStartMs === undefined ||
									obs.haltRiskStartMs === deps.lane.risk.canaryStartMs) &&
								(obs.haltLossBudgetUsd === null ||
									obs.haltLossBudgetUsd === undefined ||
									obs.haltLossBudgetUsd === deps.lane.risk.lossBudgetUsd));
						const transientMatches =
							obs.haltReason === "night_loss_stop" ||
							obs.haltReason === "loss_budget_spent" ||
							(activeControlRevision !== undefined &&
								obs.haltRevision === activeControlRevision);
						if (nightMatches && budgetMatches && transientMatches) {
							halt = {
								reason: obs.haltReason as MarketMakerHaltReason,
								nightStartMs: obs.haltNightStartMs ?? null,
								nightLossStopUsd: obs.haltNightLossStopUsd ?? null,
							};
							riskClear = false;
							riskStopReason = obs.haltReason;
						}
					}
				}
				if (
					deps.stateStore &&
					activeControlRevision !== undefined &&
					deps.configHash &&
					deps.plannerDigest
				) {
					let loadFailed = false;
					const rows = await deps.stateStore
						.loadState({
							...controlKey,
							controlRevision: activeControlRevision,
							configHash: deps.configHash,
							plannerDigest: deps.plannerDigest,
						})
						.catch((error) => {
							hydrationFailed = true;
							loadFailed = true;
							log.warn(
								{
									event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
									phase: "runtime_state_hydrate_failed",
									target: "runtime_state",
									errorCode: errorName(error),
								},
								"market-maker runtime state read failed during hydration; retrying",
							);
							return [] as MakerRuntimeConditionState[];
						});
					const refreshTasks: Array<Promise<void>> = [];
					const preparedRows: Array<{
						row: MakerRuntimeConditionState;
						eventId: string;
						eventSlug: string;
						startMs: number;
						endMs: number;
						armedAtMs: number;
						tokens: NonNullable<MakerRuntimeConditionState["tokens"]>;
					}> = [];
					if (!loadFailed) {
						for (const row of rows) {
							if (!live()) break;
							const expMs = row.expiresAt.getTime();
							if (expMs <= atMs) continue;
							if (row.phase === "spent") {
								if (row.spentUntilMs !== null && row.spentUntilMs > atMs) {
									spent.set(row.conditionId, row.spentUntilMs);
								}
								continue;
							}
							if (row.phase === "finished") {
								finished.set(row.conditionId, expMs);
								continue;
							}
							if (
								row.armedAtMs === null ||
								!row.eventId ||
								!row.eventSlug ||
								row.startMs === null ||
								row.endMs === null ||
								!row.tokens ||
								row.tokens.length !== 2
							) {
								continue;
							}
							if (row.phase === "active") {
								if (
									row.enteredAtMs === null ||
									sessions.has(row.conditionId) ||
									pendingWarmActive.has(row.conditionId)
								) {
									continue;
								}
								pendingWarmActive.set(row.conditionId, row);
								if (row.rankStrikes > 0) {
									rankStrikes.set(row.conditionId, row.rankStrikes);
								}
								if (row.lastFillAtByToken) {
									lastFillAtByTokenByCondition.set(row.conditionId, {
										...row.lastFillAtByToken,
									});
								}
								continue;
							}
							if (row.phase === "prepared") {
								preparedRows.push({
									row,
									eventId: row.eventId,
									eventSlug: row.eventSlug,
									startMs: row.startMs,
									endMs: row.endMs,
									armedAtMs: row.armedAtMs,
									tokens: row.tokens,
								});
							}
						}
						for (const item of preparedRows) {
							if (!live()) break;
							const { row } = item;
							if (
								spent.has(row.conditionId) ||
								finished.has(row.conditionId) ||
								sessions.has(row.conditionId) ||
								pendingWarmActive.has(row.conditionId) ||
								prepared.has(row.conditionId)
							) {
								continue;
							}
							if (
								Math.max(item.startMs, item.endMs) + LIVE_LOOKBACK_MS <
								atMs
							) {
								continue;
							}
							if (
								prepared.size + pendingWarmActive.size >=
								deps.lane.config.observationSlots
							) {
								break;
							}
							const assignment = marketMakerAssignment(
								deps.lane,
								row.conditionId,
								item.tokens,
								row.requiresLivePeriod,
							);
							const facts = deps.createFeed(assignment);
							const candidate = {
								assignment,
								facts,
								unsubscribe: () => {},
								eventId: item.eventId,
								eventSlug: item.eventSlug,
								sport: row.sportTag ?? "unknown",
								requiresLivePeriod: row.requiresLivePeriod,
								startMs: item.startMs,
								endMs: item.endMs,
								ready: true,
								armedAtMs: item.armedAtMs,
								lastReadMs: null as number | null,
								lastSequence: null as number | null,
							};
							prepared.set(row.conditionId, candidate);
							// Book callbacks can arrive before either metadata request finishes.
							// Defer both subscriptions' decisions until the feed is initialized.
							// Never treat incomplete facts as admission evidence.
							const initializeUntil = now() + (facts.gameGapLimitMs ?? 20_000);
							let initialized = false;
							const initializing = () => {
								if (initialized) return false;
								const snapshot = facts.current();
								if (
									now() < initializeUntil &&
									(!snapshot ||
										snapshot.tokens.some((token) => !token.metadata))
								)
									return true;
								initialized = true;
								return false;
							};
							const observeReady = () => {
								if (!initializing()) observe(row.conditionId);
							};
							const unsubGame = facts.subscribeGame?.(observeReady);
							const unsubFacts = facts.subscribe(() => {
								if (initializing()) return;
								if (!unsubGame) {
									observe(row.conditionId);
									return;
								}
								const t = now();
								const failure = factsReadinessFailure(assignment, facts, t);
								if (
									failure !== null &&
									!isTransientBookGraceActive(candidate, failure, t)
								) {
									loseReadiness(row.conditionId, candidate, t, failure);
								}
							});
							candidate.unsubscribe = () => {
								unsubGame?.();
								unsubFacts();
							};
							refreshTasks.push(
								facts.refresh().then(async () => {
									if (!live() || prepared.get(row.conditionId) !== candidate)
										return;
									// A failed per-token metadata read leaves a null slot. Retry
									// once inside the game gap instead of waiting for the 30s poll.
									if (initializing()) await facts.refresh();
									if (live() && prepared.get(row.conditionId) === candidate)
										observeReady();
								}),
							);
						}
						if (refreshTasks.length > 0) {
							await Promise.allSettled(refreshTasks);
						}
					}
				}
				if (!hydrationFailed) {
					hydratedOnce = true;
				}
			} finally {
				if (!hydratedOnce) hydrating = null;
			}
		})();
		return hydrating;
	}

	async function cancelWarmActiveOrphan(
		row: MakerRuntimeConditionState,
		targetPhase: "spent" | "finished",
	): Promise<void> {
		const generation = executionGeneration;
		const current = () => live() && generation === executionGeneration;
		if (!current()) return;
		if (deps.cancelMarketOrders && row.tokens && row.tokens.length > 0) {
			try {
				const cleanup = deps.cancelMarketOrders(
					row.conditionId,
					row.tokens,
					current,
					async () => {
						// Reads may finish after a drain. Commit only at the first
						// actual cancel, before any request can reach the venue.
						if (!current()) throw new Error("maker_stop_superseded");
						if (
							deps.stateStore?.beginRelease &&
							activeControlRevision !== undefined
						) {
							await deps.stateStore.beginRelease(
								{ ...controlKey, controlRevision: activeControlRevision },
								row.conditionId,
							);
						}
						if (!current()) throw new Error("maker_stop_superseded");
						// A retry in this process must finish cleanup, never re-adopt.
						pendingWarmActive.set(row.conditionId, { ...row, armedAtMs: null });
					},
				);
				finishing.add(cleanup);
				try {
					await cleanup;
				} finally {
					finishing.delete(cleanup);
				}
				if (!current()) return;
				unconfirmedAccounting.delete(row.conditionId);
			} catch (error) {
				if (current() && executionEnabled) {
					if (error instanceof WarmAccountingUnconfirmedError) {
						unconfirmedAccounting.add(row.conditionId);
						await haltAll("risk_unreadable", null);
					} else if (
						deps.lane.risk &&
						error instanceof Error &&
						error.message === "warm_orphan_submission_unconfirmed"
					) {
						// A persisted reservation changes available headroom. Sample
						// after the write, even if an earlier read is just finishing.
						await riskEvaluation;
						if (current()) riskClear = await riskAllowsAdmission();
					}
				}
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "warm_orphan_cancel_failed",
						condition_id: row.conditionId,
						errorCode: errorName(error),
					},
					"warm active rejection orphan cleanup failed; keeping market staged for retry",
				);
				return;
			}
		}
		pendingWarmActive.delete(row.conditionId);
		const untilMs =
			row.spentUntilMs ??
			Math.max(row.endMs ?? now(), row.startMs ?? now()) + LIVE_LOOKBACK_MS;
		if (targetPhase === "finished") {
			finished.set(row.conditionId, untilMs);
		} else {
			spent.set(row.conditionId, untilMs);
		}
		persistCondition({
			conditionId: row.conditionId,
			phase: targetPhase,
			eventId: row.eventId,
			eventSlug: row.eventSlug,
			sportTag: row.sportTag,
			requiresLivePeriod: row.requiresLivePeriod,
			startMs: row.startMs,
			endMs: row.endMs,
			tokens: row.tokens,
			armedAtMs: row.armedAtMs,
			enteredAtMs: null,
			spentUntilMs: untilMs,
			rankStrikes: 0,
			overChecks: row.overChecks,
			lastFillAtByToken: null,
			expiresAt: new Date(untilMs),
		});
	}

	let promotingWarm: Promise<void> | null = null;
	let warmPromotionSettled = false;
	async function promotePendingWarm(): Promise<void> {
		if (!hydratedOnce) return;
		if (promotingWarm) {
			await promotingWarm;
			return;
		}
		const generation = executionGeneration;
		const current = () =>
			live() && executionEnabled && generation === executionGeneration;
		const run = (async () => {
			if (!current() || !hydratedOnce) return;
			if (pendingWarmActive.size > 0) {
				if (!riskFresh()) {
					riskClear = await riskAllowsAdmission();
				}
				for (const [, row] of [...pendingWarmActive.entries()]) {
					if (!current()) break;
					if (!riskFresh() || halt !== null) {
						await cancelWarmActiveOrphan(row, "spent");
						continue;
					}
					if (
						(activeControlRevision !== undefined &&
							row.controlRevision !== activeControlRevision) ||
						sessions.size >= maxMarkets ||
						finished.has(row.conditionId) ||
						spent.has(row.conditionId) ||
						!row.tokens ||
						row.tokens.length !== 2 ||
						row.armedAtMs === null ||
						row.enteredAtMs === null
					) {
						await cancelWarmActiveOrphan(
							row,
							finished.has(row.conditionId) ? "finished" : "spent",
						);
						continue;
					}
					const liveTokens = await deps
						.readConditionTokens(row.conditionId)
						.catch(() => null);
					if (!current()) break;
					if (!tokensMatch(liveTokens, row.tokens)) {
						await cancelWarmActiveOrphan(row, "spent");
						continue;
					}
					const assignment = marketMakerAssignment(
						deps.lane,
						row.conditionId,
						row.tokens,
						row.requiresLivePeriod,
					);
					const facts = deps.createFeed(assignment);
					const refreshed = await facts.refresh().then(
						() => true,
						() => false,
					);
					if (!current()) {
						facts.stop();
						break;
					}
					// A token or feed read can outlive a risk interval. Join a
					// concurrent check or renew expired evidence before sizing the slot.
					if (riskEvaluation || (riskClear && !riskFresh())) {
						riskClear = await riskAllowsAdmission();
						if (!current()) {
							facts.stop();
							break;
						}
					}
					const currentFacts = facts.current();
					const game = currentFacts?.game;
					// A failed poll deliberately leaves game cached for display. Only
					// the latest successful observation can verify a restored identity.
					const observation = facts.gameObservation?.();
					const gammaMarket = observation?.market;
					const gammaAge = now() - (observation?.observedAtMs ?? Number.NaN);
					const verified =
						refreshed &&
						gammaMarket &&
						gammaAge >= 0 &&
						gammaAge <= Math.min(60_000, facts.gameGapLimitMs ?? 20_000) &&
						gammaMarket.conditionId === row.conditionId &&
						!!row.eventId &&
						gammaMarket.eventId === row.eventId &&
						gammaMarket.eventSlug === row.eventSlug &&
						tokensMatch(gammaMarket.tokens, row.tokens) &&
						tokensMatch(currentFacts?.tokens, row.tokens);
					const gammaClosed = gammaMarket?.closed === true;
					const gammaNotAccepting = gammaMarket?.acceptingOrders === false;
					const notAccepting =
						gammaNotAccepting ||
						(currentFacts?.tokens.some(
							(t) => t.metadata?.acceptingOrders === false,
						) ??
							false);
					if (
						!verified ||
						!currentFacts ||
						currentFacts.conditionId !== row.conditionId ||
						gammaMarket?.state?.ended === true ||
						!game ||
						game.ended === true ||
						gammaClosed ||
						notAccepting
					) {
						facts.stop();
						await cancelWarmActiveOrphan(
							row,
							game?.ended === true ||
								gammaMarket?.state?.ended === true ||
								gammaClosed
								? "finished"
								: "spent",
						);
						continue;
					}
					const limits = deps.lane.risk;
					const sessionMarketCapUsd =
						limits && latestRiskReading
							? effectiveSlotMarketCapUsd({
									configuredMarketCapUsd: assignment.config.marketCapUsd,
									heldCostUsd:
										latestRiskReading.costByCondition?.get(
											row.conditionId.toLowerCase(),
										) ?? 0,
									maxOpenCostUsd: limits.maxOpenCostUsd,
									openCostUsd: latestRiskReading.openCostUsd,
									targetLiveSlots: maxMarkets,
								})
							: limits
								? 0
								: assignment.config.marketCapUsd;
					const sessionAssignment: MarketMakerAssignment =
						sessionMarketCapUsd === assignment.config.marketCapUsd
							? assignment
							: {
									...assignment,
									config: {
										...assignment.config,
										marketCapUsd: sessionMarketCapUsd,
									},
								};
					const spentUntilMs =
						row.spentUntilMs ??
						Math.max(row.endMs ?? now(), row.startMs ?? now()) +
							LIVE_LOOKBACK_MS;
					const sessionSnapshot = {
						conditionId: row.conditionId,
						eventId: row.eventId ?? row.conditionId,
						eventSlug: row.eventSlug ?? row.conditionId,
						sportTag: row.sportTag ?? "unknown",
						requiresLivePeriod: row.requiresLivePeriod,
						startMs: row.startMs ?? row.armedAtMs,
						endMs: row.endMs ?? spentUntilMs,
						tokens: row.tokens,
						armedAtMs: row.armedAtMs,
						enteredAtMs: row.enteredAtMs,
						spentUntilMs,
					};
					const onFillObserved = (tokenId: string, fillAtMs: number) => {
						const prev =
							lastFillAtByTokenByCondition.get(row.conditionId) ?? {};
						const prevTs = prev[tokenId] ?? Number.NEGATIVE_INFINITY;
						if (fillAtMs <= prevTs) return;
						const next = { ...prev, [tokenId]: fillAtMs };
						lastFillAtByTokenByCondition.set(row.conditionId, next);
						const sess = sessions.get(row.conditionId);
						if (!sess) return;
						persistCondition({
							...sessionSnapshot,
							phase: "active",
							rankStrikes: rankStrikes.get(row.conditionId) ?? row.rankStrikes,
							overChecks: sess.overChecks,
							lastFillAtByToken: next,
							expiresAt: new Date(spentUntilMs),
						});
					};
					try {
						// Risk can change while tokens or the facts refresh are pending.
						// Warm jobs omit initialBatch, so this is their final lane risk gate.
						if (!current()) {
							facts.stop();
							break;
						}
						if (!riskFresh() || halt !== null || riskEvaluation) {
							facts.stop();
							await cancelWarmActiveOrphan(row, "spent");
							continue;
						}
						const warmFills = lastFillAtByTokenByCondition.get(row.conditionId);
						const job = deps.startJob(sessionAssignment, facts, undefined, {
							adoptRestingOrders: true,
							warmEnteredAtMs: row.enteredAtMs,
							...(warmFills !== undefined
								? { initialLastFillAtByToken: warmFills }
								: {}),
							onFillObserved,
						});
						pendingWarmActive.delete(row.conditionId);
						activeStartMsById.set(row.conditionId, sessionSnapshot.startMs);
						sessions.set(row.conditionId, {
							job,
							facts,
							overChecks: row.overChecks,
							persistMeta: sessionSnapshot,
						});
						emitSlateSnapshot(now());
					} catch {
						facts.stop();
						await cancelWarmActiveOrphan(row, "spent");
					}
				}
			}
			if (pendingReadyEntries.size > 0 && current()) {
				if (!riskFresh()) {
					riskClear = await riskAllowsAdmission();
				}
				for (const [condId, staged] of [...pendingReadyEntries.entries()]) {
					pendingReadyEntries.delete(condId);
					if (!current()) break;
					const cand = prepared.get(condId);
					if (cand?.ready) {
						await admitEntryOpportunity(
							condId,
							cand,
							staged.observedAtMs,
							staged.activeGame,
							staged.deadlineMs,
						);
					}
				}
			}
		})();
		promotingWarm = run;
		try {
			await run;
		} finally {
			if (current() && hydratedOnce) {
				warmPromotionSettled = true;
			}
			if (promotingWarm === run) promotingWarm = null;
		}
	}

	/** Scan continuously; a failed or incomplete scan invalidates witnesses. */
	async function fill(): Promise<void> {
		try {
			const read = await liveConditionIds();
			if (!live()) return;
			await Promise.all(read.release.map((verdict) => release(verdict)));
			await prepare(read.candidates, read.complete);
		} catch (error) {
			scanEpoch++;
			for (const id of prepared.keys()) discard(id);
			if (!throttled(listFailedAtMs, "list"))
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "market_list_failed",
						reason: errorName(error),
						active_markets: sessions.size,
					},
					"market-maker market list unavailable",
				);
		}
	}

	// Keep a single market scan in flight. Its token, feed and cleanup waits
	// must not postpone subsequent risk checks for already-running sessions.
	let scanningMarkets = false;
	async function tick(): Promise<void> {
		timer = null;
		let rescheduled = false;
		if (!live()) return;
		try {
			void flushConditions();
			await ensureHydrated();
			if (!live()) return;
			if (!hydratedOnce) return;
			if (scanningMarkets) {
				riskClear = await riskAllowsAdmission();
				return;
			}
			const over: string[] = [];
			for (const [conditionId, session] of sessions) {
				if (session.job.state() === "stopped") {
					const cleanup = stopSession(session);
					const settled = cleanup.catch(() => {});
					finishing.add(settled);
					try {
						await cleanup;
					} catch (error) {
						log.error(
							{
								event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
								phase: "market_stop_failed",
								condition_id: conditionId,
								errorCode: errorName(error),
							},
							"market-maker stopped session cleanup failed",
						);
					} finally {
						finishing.delete(settled);
						if (sessions.get(conditionId) === session) {
							const spentUntilMs =
								session.persistMeta?.spentUntilMs ?? now() + LIVE_LOOKBACK_MS;
							spent.set(conditionId, spentUntilMs);
							if (session.persistMeta) {
								persistCondition({
									...session.persistMeta,
									phase: "spent",
									enteredAtMs: null,
									spentUntilMs,
									rankStrikes: rankStrikes.get(conditionId) ?? 0,
									overChecks: session.overChecks,
									lastFillAtByToken: null,
									expiresAt: new Date(spentUntilMs),
								});
							}
							sessions.delete(conditionId);
							activeMarketsById.delete(conditionId);
							activeStartMsById.delete(conditionId);
							rankStrikes.delete(conditionId);
							lastFillAtByTokenByCondition.delete(conditionId);
							emitSlateSnapshot(now());
						}
					}
					continue;
				}
				const prevOver = session.overChecks;
				session.overChecks = marketOver(session.facts)
					? session.overChecks + 1
					: 0;
				if (session.overChecks !== prevOver && session.persistMeta) {
					persistCondition({
						...session.persistMeta,
						phase: "active",
						rankStrikes: rankStrikes.get(conditionId) ?? 0,
						overChecks: session.overChecks,
						lastFillAtByToken:
							lastFillAtByTokenByCondition.get(conditionId) ?? null,
						expiresAt: new Date(session.persistMeta.spentUntilMs),
					});
				}
				if (session.overChecks >= 2) over.push(conditionId);
			}
			await Promise.all(over.map((conditionId) => finish(conditionId)));
			riskClear = await riskAllowsAdmission();
			if (!live()) return;
			if (deps.lane.risk) {
				timer = schedule(() => void tick(), tickEveryMs);
				rescheduled = true;
			}
			scanningMarkets = true;
			try {
				await promotePendingWarm();
				if (live()) await fill();
			} finally {
				scanningMarkets = false;
			}
		} catch (error) {
			riskClear = false;
			riskStopReason = "lane_tick_failed";
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "lane_tick_failed",
					errorCode: errorName(error),
				},
				"market-maker lane tick failed; retrying next interval",
			);
		} finally {
			if (live() && !rescheduled)
				timer = schedule(() => void tick(), tickEveryMs);
		}
	}

	void tick();
	let stopping: Promise<void> | null = null;
	return {
		async setExecution(
			enabled: boolean,
			mode: MarketMakerStopMode = "cancel_orders",
			nextControlRevision?: number,
		) {
			if (stopped) return;
			hasSeenExecutionSet = true;
			const revisionChanged =
				nextControlRevision !== undefined &&
				nextControlRevision !== activeControlRevision;
			if (nextControlRevision !== undefined) {
				activeControlRevision = nextControlRevision;
			}
			if (revisionChanged || executionEnabled !== enabled)
				executionGeneration++;
			const generation = executionGeneration;
			executionEnabled = enabled;
			if (enabled) {
				if (!hydratedOnce) await ensureHydrated();
				if (revisionChanged && !stopped) {
					persistRevisionSnapshot();
				}
				if (hydratedOnce) {
					await promotePendingWarm();
				}
				return;
			}
			for (const [condId] of pendingReadyEntries) {
				pendingReadyEntries.delete(condId);
				discard(condId, { preservePersisted: mode === "handover" });
			}
			warmPromotionSettled = false;
			const running = [...sessions.values()];
			sessions.clear();
			activeMarketsById.clear();
			activeStartMsById.clear();
			emitSlateSnapshot(now());
			const stops = running.map((session) => stopSession(session, mode));
			const settled = Promise.allSettled(stops).then(() => {});
			finishing.add(settled);
			try {
				const results = await Promise.allSettled(stops);
				if (
					mode === "cancel_orders" &&
					(deps.stateStore || deps.controlStore)
				) {
					if (!hydratedOnce) await ensureHydrated();
					if (!live() || generation !== executionGeneration) return;
					for (const [, row] of [...pendingWarmActive.entries()]) {
						if (!live() || generation !== executionGeneration) return;
						await cancelWarmActiveOrphan(row, "spent");
					}
					if (
						live() &&
						generation === executionGeneration &&
						!pendingWarmActive.size &&
						canPersistState() &&
						deps.stateStore
					) {
						clearPersistedActive();
					}
				}
				if (revisionChanged && !stopped) {
					persistRevisionSnapshot();
				}
				const failed = results.find((result) => result.status === "rejected");
				if (failed) throw failed.reason;
			} finally {
				finishing.delete(settled);
			}
		},
		stop(mode: MarketMakerStopMode = "cancel_orders") {
			stopping ??= (async () => {
				stopped = true;
				hasSeenExecutionSet = true;
				pendingReadyEntries.clear();
				for (const id of prepared.keys()) {
					discard(id, { preservePersisted: mode === "handover" });
				}
				if (timer) cancel(timer);
				if (mode === "cancel_orders" && canPersistState() && deps.stateStore) {
					clearPersistedActive();
				}
				// Every session gets its stop even when another one rejects.
				const results = await Promise.allSettled([
					...finishing,
					...(promotingWarm ? [promotingWarm] : []),
					...[...sessions.values()].map((session) =>
						stopSession(session, mode),
					),
				]);
				// The risk read may still produce a halt, even after dispatch stops.
				if (riskEvaluation) await riskEvaluation;
				// One final attempt is allowed during the bounded persistence drain.
				// A failed or timed-out sticky write must not look like clean handover.
				retryHaltPersist(true);
				void flushConditions(true);
				if (pendingPersists.size > 0) {
					let persistTimer:
						| ReturnType<typeof globalThis.setTimeout>
						| undefined;
					await Promise.race([
						Promise.allSettled([...pendingPersists]),
						new Promise<void>((resolve) => {
							persistTimer = setTimeout(resolve, 2_000);
							persistTimer.unref?.();
						}),
					]);
					if (persistTimer !== undefined) clearTimeout(persistTimer);
				}
				const failed = results.find((result) => result.status === "rejected");
				if (failed) throw failed.reason;
				if (dirtyHaltWrite !== null)
					throw new Error("maker_halt_persist_unconfirmed");
				if (openRiskCheck) await finishRiskCheck();
				if (dirtyConditions.size > 0 || clearActiveWrite || conditionOverflow)
					throw new Error("maker_runtime_state_persist_unconfirmed");
			})();
			return stopping;
		},
	};
}
