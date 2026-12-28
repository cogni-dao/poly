// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-lane/lane`
 * Purpose: The market-maker lane (task.1791071054) and its slate
 *   (task.1791071066): select up to `maxMarkets` live markets (live NBA moneylines in start
 *   order, every live NBA game's moneyline and busiest total by volume, the
 *   canary's soccer-then-NBA order, the ranked universe of task.1791071081,
 *   or one fixed condition), run one quote
 *   session per market, watch each for its final, admit the next live market
 *   while a slot is free, and halt every session when the assignment guard
 *   (story.5046, `@/features/assignment-guards`) says so.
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
 *   - Stop cancels the timer and awaits every session and entry write.
 *     Only leader handover preserves acknowledged active orders.
 *   - HELD_UNTIL_FINAL_OR_YIELD — a held market keeps its slot until its
 *     final, a risk stop, Off, or a slot yield. Rank never releases a slot.
 *     One `poly.market_maker.rank` line per re-rank.
 *   - SLOT_YIELD (bug.5202, market-maker-entry-policy) — a newly live armed
 *     market that finds every slot held, with slate_full as its only refusal
 *     and its first-entry window still open, stops ONE idle session and
 *     enters. Idle = owns nothing (no shares, no resting, placing, unsettled
 *     or failed-cancel order, no unreconciled fill, a fresh successful
 *     exposure read) and its latest decision refused. Unknown ownership is
 *     never idle. Worst last rank yields first (unranked is worst), then
 *     condition id. The idle check and the stop run in one synchronous turn.
 *     The yielded market is spent and finished: this lane never re-enters it.
 *   - GUARD_GATES_ADMISSION — a lane with an assignment `guard` admits a
 *     market only on an interval whose guard check admits; the lane never
 *     computes risk. It polls the guard on the guard's bound and caps each
 *     newly admitted session's `marketCapUsd` at the guard's slot capacity.
 *   - HALT_CANCELS_EVERYTHING — a guard halt stops every running session
 *     (each cancels its owned orders) and logs one `risk_stop` line with the
 *     reason. When a halt lifts is the guard's rule.
 * Side-effects: one timer; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf,
 *   https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-aad3dcd4 (slot yield),
 *   https://poly.cognidao.org/knowledge/market-maker-entry-policy,
 *   https://poly.cognidao.org/knowledge/market-making-roadmap
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	classifyMarket,
	countDroppedMarketTypes,
	filterMarketTypes,
	MARKET_RANKER_SELECTOR_ID,
	type MarketRankerVersion,
	type MarketRankResult,
	REWARDS_RANKER_SELECTOR_ID,
	type RewardsRankerVersion,
	rankMarketsAtVersion,
	resolveMarketRankerVersion,
	resolveRewardsRankerVersion,
} from "@/features/algorithms/selectors";
import type {
	AssignmentHaltReason,
	AssignmentRiskGuard,
	AssignmentRiskReading,
} from "@/features/assignment-guards";
import type {
	QuoteSessionDeps,
	QuoteSessionHoldings,
	QuoteSessionState,
	RetainedOrders,
} from "@/features/trading";
import type { MakerEntry } from "@/ports";
import { EVENT_NAMES } from "@/shared/observability/events";
import type {
	MarketMakerEntryConfig,
	MarketMakerEntryPhase,
} from "../../entry-config";
import {
	MARKET_MAKER_NOT_STARTED_PERIODS,
	MARKET_MAKER_STALE_AFTER_MS,
	type MarketMakerGameLifecyclePhase,
	tickScale,
	toTicks,
} from "../../planner/plan";
import { makerConfigHash } from "../../twin/version-key";
import type { MarketMakerAssignment, MarketMakerInventory } from "../runtime";
import {
	createEntryJournal,
	firstSessionId,
	type MakerEntryJournalDeps,
} from "./entry-journal";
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
	buildMarketMakerSlateSnapshot,
	MARKET_MAKER_SLATE_ITEM_LIMIT,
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
	 * ranker (the `market-ranker` selector, `selectors/market-ranker/rules/rank-markets.ts`); the live slate quotes the top
	 * `liveSlots` (clamped by the slate ceiling); held markets keep their slots
	 * until the final or a slot yield, and the next `paperSlots` are the paper slate's (logged; no paper lane
	 * consumes them until task.1791071082).
	 */
	| {
			readonly kind: "ranked_universe";
			readonly liveSlots: number;
			readonly paperSlots: number;
			readonly sports?: readonly string[] | undefined;
			/** Frozen market-ranker version id (task.1791071176); absent = `MARKET_RANKER_ABSENT_VERSION`. */
			readonly version?: string | undefined;
	  }
	| {
			readonly kind: "rewards_ranked_universe";
			readonly version?: string | undefined;
			readonly scoringSlotCapUsd?: number | undefined;
	  };

export interface ResolvedMarketMakerLane {
	readonly lane: string;
	readonly billingAccountId: string;
	/** The venue the account must resolve to; the boot refuses a mismatch. */
	readonly venue: "paper" | "live";
	readonly market: MarketMakerMarketSelector;
	readonly config: MarketMakerEntryConfig;
	/**
	 * Slate size: concurrent quote sessions, one market each. Unset means
	 * `MARKET_MAKER_SLATE_DEFAULT_MARKETS`; clamped to
	 * `MARKET_MAKER_LIVE_SLATE_MAX_MARKETS` (live) or
	 * `MARKET_MAKER_SLATE_MAX_MARKETS` (paper).
	 */
	readonly maxMarkets?: number;
}

/** A resolved lane plus the tenant user read from its active connection row. */
export interface MarketMakerTenantLane extends ResolvedMarketMakerLane {
	readonly createdByUserId: string;
}

/**
 * What a running session may own (bug.5202): the quote session's own orders,
 * fills and latest decision, plus the runtime's inventory read.
 */
export interface MarketMakerSessionHoldings extends QuoteSessionHoldings {
	/** Null when the exposure read is missing, failed or stale: unknown. */
	readonly inventory: MarketMakerInventory | null;
}

/** The running session as the lane sees it. */
export interface MarketMakerSessionHandle {
	state(): QuoteSessionState;
	/** Synchronous ownership read. Absent = unknown: the session is never idle. */
	holdings?(): MarketMakerSessionHoldings;
	/** bug.5291: the first batch placed nothing. Absent = unknown: never abandon. */
	firstBatchPending?(): boolean;
	/** bug.5294: why the session stopped, or null while live. Absent = unknown. */
	stopReason?(): string | null;
	stop(mode?: "handover"): Promise<void>;
}

/**
 * SLOT_YIELD idleness (bug.5202): the session owns nothing and its latest
 * decision refused. Any unknown or non-zero count is owning.
 */
export function isMarketMakerSessionIdle(
	holdings: MarketMakerSessionHoldings | null | undefined,
): boolean {
	if (!holdings) return false;
	const { inventory, lastDecision } = holdings;
	return (
		(holdings.state === "ready" || holdings.state === "blocked") &&
		holdings.ownedOrders === 0 &&
		holdings.placingOrders === 0 &&
		holdings.unsettledOrders === 0 &&
		holdings.recentFills === 0 &&
		lastDecision !== null &&
		!lastDecision.quoting &&
		inventory !== null &&
		inventory.shares === 0 &&
		inventory.openOrders === 0 &&
		inventory.unreconciledFills === 0
	);
}

/** One held slot as the slot-yield rule and the `slate_full` line see it. */
export interface MarketMakerSlotHolder {
	readonly conditionId: string;
	/** The last complete re-rank's position; null = unranked (worst). */
	readonly rank: number | null;
	readonly idle: boolean;
	readonly lastDecisionReason: string | null;
}

/**
 * SLOT_YIELD choice: the idle holder with the worst last rank (unranked is
 * worst), ties by condition id; null when no holder is idle.
 */
export function chooseMarketMakerSlotYield(
	holders: readonly MarketMakerSlotHolder[],
): string | null {
	let chosen: MarketMakerSlotHolder | null = null;
	for (const holder of holders) {
		if (!holder.idle) continue;
		if (chosen === null) {
			chosen = holder;
			continue;
		}
		const a = holder.rank ?? Number.POSITIVE_INFINITY;
		const b = chosen.rank ?? Number.POSITIVE_INFINITY;
		if (a > b || (a === b && holder.conditionId < chosen.conditionId))
			chosen = holder;
	}
	return chosen?.conditionId ?? null;
}

/** `makerConfigHash` per lane config object: one hash per resolved entry config. */
const ENTRY_CONFIG_HASHES = new WeakMap<object, string | null>();

/** The lane's resolved entry config hash; null when the config does not parse. */
function entryConfigHashOf(config: MarketMakerEntryConfig): string | null {
	const known = ENTRY_CONFIG_HASHES.get(config);
	if (known !== undefined) return known;
	const hash = makerConfigHash(config);
	ENTRY_CONFIG_HASHES.set(config, hash);
	return hash;
}

/** Build the immutable assignment once the market and its tokens are known. */
export function marketMakerAssignment(
	lane: MarketMakerTenantLane,
	conditionId: string,
	tokens: readonly { tokenId: string; outcome: string }[],
	requiresLivePeriod?: boolean,
): MarketMakerAssignment {
	const entryConfigHash = entryConfigHashOf(lane.config);
	return {
		assignmentId: `market-maker:${lane.lane}:${conditionId}`,
		billingAccountId: lane.billingAccountId,
		createdByUserId: lane.createdByUserId,
		conditionId,
		tokens,
		config: lane.config,
		...(entryConfigHash === null ? {} : { entryConfigHash }),
		...(requiresLivePeriod === undefined ? {} : { requiresLivePeriod }),
	};
}

export interface MarketMakerLaneDeps {
	readonly entryJournal?: MakerEntryJournalDeps;
	readonly restoreEntries?: readonly MakerEntry[];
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
		market?: MarketMakerGameMarket,
	) => MarketMakerFactsFeedHandle;
	/** Admission-only exclusion set (lowercase conditionIds) for cross-family cutover safety (`task.1791071367`). */
	readonly readExcludedConditions?: () => Promise<ReadonlySet<string>>;
	/** Rehydrate rewards/METAR metadata on `restore()` before constructing a rewards facts feed (`task.1791071367`). */
	readonly rehydrateRewardsMarket?: (
		conditionId: string,
	) => Promise<MarketMakerGameMarket | null>;
	/** Leadership epoch check: false once the leader that started this lane stopped. */
	readonly isCurrent?: () => boolean;
	readonly startJob: (
		assignment: MarketMakerAssignment,
		facts: MarketMakerFactsFeedHandle,
		initialBatch: QuoteSessionDeps["initialBatch"],
		adoptRestingOrders?: RetainedOrders,
	) => MarketMakerSessionHandle;
	/** Captures the admitted leader/control revision at the transition. */
	readonly captureExecution?: () => (() => boolean) | null;
	/**
	 * bug.5291: the control read is stale and nothing else (enabled at this
	 * revision, refused only by the 5 s fence). Unset = never a wait.
	 */
	readonly controlStale?: (revision?: number) => boolean;
	readonly monotonicNow?: () => number;
	/**
	 * The assignment guard (story.5046): the account's loss and open-cost
	 * stops, decided outside the algorithm. Unset = no assignment limits.
	 */
	readonly guard?: AssignmentRiskGuard;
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

/** bug.5268 — why an armed witness (or its prepared candidate) was dropped. */
type RevokeReason =
	| "not_selected"
	| "slot_evicted"
	| "retention_overflow"
	| "readiness_lost"
	| "control_off"
	| "risk_unavailable"
	| "slate_full"
	| "control_unavailable"
	| "game_over"
	| "write_refused"
	| "launch_failed"
	| "slot_yield"
	| "risk_halt"
	| "session_stopped"
	| "restore_control_off"
	| "start_passed"
	| "unseen_pregame"
	| "scan_incomplete"
	| "list_failed"
	| "prepare_failed"
	| "declined_active_record"
	| "lane_stop"
	| "lane_inactive"
	| "deferred_dropped"
	| "entry_abandoned"
	| "no_live_feed"
	| "rewards_slot_rotated"
	| "sports_excluded";

/** Live games start within this window before now; the list read is bounded to it. */
const LIVE_LOOKBACK_MS = 4 * 60 * 60_000;

/** task.1791071371: rewards_ranked_universe low-yield slot rotation parameters. */
const REWARDS_ROTATION_DUST_SHARES = 0.05;
const REWARDS_ROTATION_SUB_CLIFF_USD = 1.0;
const REWARDS_ROTATION_MIN_HOLD_MS = 10 * 60_000;
const REWARDS_ROTATION_OUTRANK_MULTIPLIER = 3;
const REWARDS_ROTATION_OUTRANK_DELTA_USD = 2.0;
const REWARDS_ROTATION_REQUIRED_STRIKES = 2;
const REWARDS_ROTATION_COOLDOWN_MS = 15 * 60_000;
const REWARDS_ROTATION_TERMINAL_REASONS: ReadonlySet<string> = new Set([
	"sports_excluded",
	"weather_floor_eliminated",
	"game_over",
	"near_expiry",
]);

/**
 * Weather-agnostic sports prefixes aligned with `rewards-universe-source.ts`
 * (`task.1791071401`; `features/algorithms` cannot import `@/adapters`).
 */
const REWARDS_SPORTS_PREFIXES = [
	"nba-",
	"nfl-",
	"nhl-",
	"mlb-",
	"cbb-",
	"cwbb-",
	"cfb-",
	"wnba-",
	"mls-",
	"epl-",
	"ucl-",
	"lal-",
	"bun-",
	"sea-",
	"fl1-",
	"atp-",
	"wta-",
	"itf-",
	"ufc-",
	"cs2-",
	"lol-",
	"dota",
	"val-",
	"uae1-",
	"grc-",
	"isp-",
	"aze1-",
	"bel1-",
	"itsb-",
	"kxnba",
	"kxnfl",
	"kxnhl",
	"kxmlb",
] as const;

const REWARDS_SPORTS_TOKEN_RE =
	/\b(?:nba|nfl|nhl|mlb|mls|wnba|ncaa|ncaab|ncaaf|cfp|epl|ucl|ufc|pga|lpga|atp|wta|fifa|nfc|afc|pro football|premier league|champions league|la liga|bundesliga|serie a|ligue 1|super bowl|world series|stanley cup|nba finals|rookie of the year|mvp|heisman|ballon dor|ballon d or|world cup|formula 1|f1|grand prix|wimbledon|us open|french open|australian open|masters tournament|regular season|playoffs|national championship|counter strike|dota 2|league of legends|valorant)\b/;

function normalizeSportsCheckText(raw: string): string {
	return raw.toLowerCase().replace(/['’]+/g, "").replace(/[-_]+/g, " ");
}

/**
 * Hard weather-agnostic sports detector for `always_open_until_expiry` and
 * `rewardsBand` (`task.1791071401`). Runs before weather tokens and ignores
 * `isSports: false` so mislabeled sports markets can never bypass exclusion.
 */
export function isSportsRewardsMarket(
	market: Pick<
		MarketMakerGameMarket,
		| "eventSlug"
		| "marketSlug"
		| "question"
		| "sportTag"
		| "sportsMarketType"
		| "state"
		| "isSports"
	>,
): boolean {
	if (market.isSports === true) return true;
	if (market.state !== null && market.state !== undefined) return true;
	if (
		typeof market.sportTag === "string" &&
		market.sportTag.trim().length > 0
	) {
		return true;
	}
	if (
		typeof market.sportsMarketType === "string" &&
		market.sportsMarketType.trim().length > 0
	) {
		return true;
	}
	const evLow = (market.eventSlug ?? "").trim().toLowerCase();
	const mkLow = (market.marketSlug ?? "").trim().toLowerCase();
	if (
		REWARDS_SPORTS_PREFIXES.some(
			(prefix) => evLow.startsWith(prefix) || mkLow.startsWith(prefix),
		)
	) {
		return true;
	}
	const text = normalizeSportsCheckText(
		`${market.eventSlug ?? ""} ${market.marketSlug ?? ""} ${market.question ?? ""}`,
	);
	if (text.trim().length > 0 && REWARDS_SPORTS_TOKEN_RE.test(text)) {
		return true;
	}
	return (
		classifyMarket({
			eventSlug: market.eventSlug,
			marketSlug: market.marketSlug,
			question: market.question,
			sport: market.sportTag,
			sportsMarketType: market.sportsMarketType,
		}).vertical === "sports"
	);
}

function isRestoredSportsEntry(entry: MakerEntry): boolean {
	const sportLow =
		typeof entry.sport === "string" ? entry.sport.trim().toLowerCase() : "";
	if (sportLow.length > 0 && sportLow !== "rewards" && sportLow !== "unknown") {
		return true;
	}
	return isSportsRewardsMarket({
		eventSlug: entry.eventSlug,
		state: null,
		sportsMarketType: null,
	});
}

/**
 * Strip synthetic Gamma slug-prefix `sportTag` and generic nested-event `state`
 * when falling back to `gamma.readMarket()` during rewards restore (`task.1791071401`).
 * Preserves `closed` from `state.ended`, `sportsMarketType`, genuine non-slug
 * `sportTag`, and sports `state` (`period`, `score`, or `teams`).
 */
export function toRewardsFallbackMarket(
	gammaRow: MarketMakerGameMarket & {
		readonly marketTitle?: string | null | undefined;
		readonly eventTitle?: string | null | undefined;
	},
): MarketMakerGameMarket & { readonly rewardsMeta: null } {
	const slugSport =
		gammaRow.eventSlug?.split("-")[0]?.trim().toLowerCase() || null;
	const rawSportTag = gammaRow.sportTag?.trim() || null;
	const verifiedSportTag =
		rawSportTag && rawSportTag.toLowerCase() !== slugSport ? rawSportTag : null;
	const state = gammaRow.state;
	const hasSportsState =
		state !== null &&
		state !== undefined &&
		(Boolean(state.period?.trim()) ||
			Boolean(state.score?.trim()) ||
			(Array.isArray(state.teams) && state.teams.length > 0));
	return {
		...gammaRow,
		closed:
			gammaRow.closed === true || state?.ended === true
				? true
				: (gammaRow.closed ?? null),
		isSports:
			gammaRow.isSports === true || gammaRow.requiresLivePeriod === true
				? true
				: (gammaRow.isSports ?? null),
		sportTag: verifiedSportTag,
		state: hasSportsState ? state : null,
		question:
			gammaRow.question?.trim() ||
			gammaRow.marketTitle?.trim() ||
			gammaRow.eventTitle?.trim() ||
			null,
		rewardsMeta: null,
	};
}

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
	// bug.5323: Gamma reports a suspended ITF match as period "SUS" with live true and
	// ended false; it stays that way until the match resumes, so it is not live.
	"SUS",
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

/**
 * One bounded retry for a book that has not landed yet. An armed candidate runs
 * it from its scheduled start; a never-armed live candidate (`entryPhase: live`,
 * task.1791071225) runs the same window from its first read, because its start
 * is already in the past. Same window, same reasons, no new gate.
 */
function isTransientBookGraceActive(
	candidate: {
		readonly startMs: number;
		readonly ready: boolean;
		readonly liveFirstReadMs?: number | undefined;
	},
	failure: ReadinessFailure,
	atMs: number,
): boolean {
	if (!MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS.has(failure.reason)) {
		return false;
	}
	const graceFromMs = candidate.ready
		? candidate.startMs
		: candidate.liveFirstReadMs;
	return (
		graceFromMs !== undefined &&
		atMs <= graceFromMs + MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS
	);
}

function classifyMarketScheduleAndState(input: {
	readonly conditionId: string;
	readonly candidate: {
		readonly eventId: string;
		readonly eventSlug: string;
		readonly startMs: number;
		readonly endMs?: number | undefined;
		readonly ready: boolean;
		readonly tokens: readonly {
			readonly tokenId: string;
			readonly outcome: string;
		}[];
	};
	readonly market: MarketMakerGameMarket | null | undefined;
	readonly period: string | null;
	readonly observedAtMs: number;
	readonly rewardsEntry?: boolean | undefined;
}): ObservationCondition {
	if (input.rewardsEntry) {
		const { market, candidate } = input;
		if (!market) return { kind: "fatal", reason: "game_read_unavailable" };
		if (isSportsRewardsMarket(market)) {
			return { kind: "fatal", reason: "sports_excluded" };
		}
		if (market.closed === true || market.state?.ended === true) {
			return { kind: "fatal", reason: "market_closed" };
		}
		if (market.acceptingOrders !== true) {
			return { kind: "fatal", reason: "not_accepting_orders" };
		}
		if (
			market.conditionId !== input.conditionId ||
			market.eventSlug !== candidate.eventSlug ||
			!tokensMatch(market.tokens, candidate.tokens)
		) {
			return { kind: "fatal", reason: "market_identity_or_schedule_changed" };
		}
		const endMs =
			candidate.endMs ??
			(market.endDate ? Date.parse(market.endDate) : Number.NaN);
		if (!Number.isFinite(endMs) || input.observedAtMs >= endMs) {
			return { kind: "fatal", reason: "market_closed" };
		}
		return { kind: "ok" };
	}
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
	if (market.lifecycleFeed === "none") {
		return { kind: "fatal", reason: "no_live_feed" };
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
		readonly liveFirstReadMs?: number | undefined;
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
				{
					startMs: reconciledStartMs,
					ready: input.candidate.ready,
					liveFirstReadMs: input.candidate.liveFirstReadMs,
				},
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
		readonly endMs?: number | undefined;
		readonly ready: boolean;
		/** First read of a never-armed live candidate; starts its book grace. */
		readonly liveFirstReadMs?: number | undefined;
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
	/** `live`: enter a game in play; `always_open_until_expiry`: rewards expiry entry (`task.1791071367`). */
	readonly entryPhase?: MarketMakerEntryPhase | undefined;
}): CandidateObservationDecision {
	if (input.entryPhase === "always_open_until_expiry") {
		const stateCondition = classifyMarketScheduleAndState({
			conditionId: input.conditionId,
			candidate: input.candidate,
			market: input.market,
			period: null,
			observedAtMs: input.observedAtMs,
			rewardsEntry: true,
		});
		if (stateCondition.kind === "fatal") {
			return { lifecycle: "dropped", reason: stateCondition.reason };
		}
		if (input.factsFailure !== null) {
			return { lifecycle: "delayed_start_grace" };
		}
		return { lifecycle: "ready_to_enter" };
	}
	const period = normalizedPeriod(input.market?.state?.period);
	const condition = classifyObservationCondition({
		conditionId: input.conditionId,
		candidate: {
			...input.candidate,
			liveFirstReadMs:
				input.entryPhase === "live"
					? input.candidate.liveFirstReadMs
					: undefined,
		},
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

	// ABSENT_IS_OLD: without `entryPhase: "live"` a never-armed candidate drops.
	const neverArmedLive = input.entryPhase === "live" && !input.candidate.ready;
	if (!input.candidate.ready && !neverArmedLive) {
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
	// A never-armed entry has no pregame witness, so it needs positive in-play
	// evidence: the adapter's own `live` phase, not just a clock past the start.
	if (
		(!neverArmedLive || trustedLifecyclePhase === "live") &&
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

	if (neverArmedLive) {
		return { lifecycle: "dropped", reason: "not_live_at_start" };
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
			/** bug.5291: a stale control read refused it; wait, never latch or spend. */
			readonly wait?: true;
	  };

/**
 * Pure first-entry dispatch classifier: separates irreversible structural, control,
 * and window latches from transient kickoff book blinks (`MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS`)
 * so temporary WS book flushes never permanently poison `initialBatch.allowsDispatch()`.
 */
export function evaluateInitialBatchDispatch(input: {
	readonly structuralValid: boolean;
	readonly runtimeActive: boolean;
	/** bug.5291: runtime inactive only because the control read is stale. */
	readonly controlStale?: boolean;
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
	/** Non-sports expiry entry mode (`task.1791071367`). */
	readonly rewardsEntry?: boolean | undefined;
	/** Hard sports exclusion when rewards or expiry mode is active (`task.1791071401`). */
	readonly excludeSports?: boolean | undefined;
	readonly isSports?: boolean | undefined;
	readonly endMs?: number | undefined;
	readonly marketEnded?: boolean | undefined;
	readonly acceptingOrders?: boolean | undefined;
}): InitialBatchDispatchDecision {
	if (!input.structuralValid) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "structural_closed",
		};
	}
	// bug.5291: the window is tested first, so a stale evaluation after the
	// window ends reads `window_expired`, not a wait.
	if (!input.windowOpen) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "window_expired",
		};
	}
	const controlWait = !input.runtimeActive && input.controlStale === true;
	if (!input.runtimeActive && !controlWait) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "control_inactive",
		};
	}
	if (input.metadataStale) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "metadata_stale",
		};
	}
	if ((input.rewardsEntry || input.excludeSports) && input.isSports === true) {
		return {
			allowed: false,
			structuralValid: false,
			reason: "sports_excluded",
		};
	}
	if (input.rewardsEntry) {
		if (input.marketEnded === true) {
			return {
				allowed: false,
				structuralValid: false,
				reason: "market_closed",
			};
		}
		if (input.acceptingOrders !== true) {
			return {
				allowed: false,
				structuralValid: false,
				reason: "not_accepting_orders",
			};
		}
		if (
			input.endMs === undefined ||
			!Number.isFinite(input.endMs) ||
			input.observedAtMs >= input.endMs
		) {
			return {
				allowed: false,
				structuralValid: false,
				reason: "market_closed",
			};
		}
		if (input.factsFailure !== null) {
			const isTransient = MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS.has(
				input.factsFailure.reason,
			);
			return {
				allowed: false,
				structuralValid: isTransient,
				reason: input.factsFailure.reason,
			};
		}
		if (controlWait) {
			return {
				allowed: false,
				structuralValid: true,
				wait: true,
				reason: "control_stale",
			};
		}
		return { allowed: true, structuralValid: true };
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
	if (controlWait) {
		// Every structural check passed; only the 5 s fence refuses.
		return {
			allowed: false,
			structuralValid: true,
			reason: "control_stale",
			wait: true,
			...nextStartField,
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
	readonly eventSlug: string;
	readonly startedAtMs: number;
	stopPromise?: Promise<void>;
	/** Consecutive ticks that saw this market over. */
	overChecks: number;
	/** Consecutive complete rewards scans seeing dropped or sub-cliff yield. */
	rewardDropStrikes: number;
	/** Consecutive complete rewards scans seeing a materially higher-yield challenger. */
	rewardOutrankStrikes: number;
}

/**
 * Every interval: watch each running session for its final (the first
 * observation leaves the session one interval to cancel at the final via
 * `game_over`; the second stops it and frees its slot), then fill free slots
 * from the selector's live markets in order and refuse the rest `slate_full`.
 * Normal stop cancels orders. A leader handover drains active sessions.
 */
export function startMarketMakerLane(deps: MarketMakerLaneDeps): {
	recoveryReady: Promise<void>;
	recoveryMarkets(): ReadonlyMap<string, RetainedOrders>;
	setExecution(enabled: boolean): Promise<void>;
	/**
	 * bug.5280: undo a failed enable without turning the control Off. While the
	 * lane is still restoring, the deferred and prepared records stay as they are
	 * (nothing is revoked or spent) and the next enable judges them again.
	 */
	abortEnable(): Promise<void>;
	/**
	 * bug.5268: a stale control read stops the lane without ending its games.
	 * Resting orders are cancelled, active records stay unspent, and the lane
	 * returns to the boot state so the next enable restores them.
	 */
	suspend(): Promise<void>;
	stop(mode?: "handover"): Promise<void>;
} {
	const now = deps.now ?? Date.now;
	const schedule = deps.setTimeout ?? globalThis.setTimeout;
	const cancel = deps.clearTimeout ?? globalThis.clearTimeout;
	const everyMs = deps.selectEveryMs ?? 60_000;
	const guard = deps.guard;
	const tickEveryMs = guard ? Math.min(everyMs, guard.pollEveryMs) : everyMs;
	const selector = deps.lane.market;
	const isRewardsUniverse = selector.kind === "rewards_ranked_universe";
	// task.1791071225 — one switch for every live-phase branch; the other selector
	// kinds are specialized canaries and keep the start-of-game entry.
	const liveEntry =
		deps.lane.config.entryPhase === "live" &&
		selector.kind === "ranked_universe";
	// task.1791071363 — non-sports expiry entry mode scoped strictly to rewards universe.
	const rewardsEntry =
		deps.lane.config.entryPhase === "always_open_until_expiry" &&
		isRewardsUniverse;
	// task.1791071401 — hard sports exclusion whenever rewards or expiry mode is active.
	const excludeSports =
		isRewardsUniverse ||
		deps.lane.config.entryPhase === "always_open_until_expiry" ||
		("rewardsBand" in deps.lane.config &&
			deps.lane.config.rewardsBand !== undefined);
	// task.1791071176: the account's frozen market-ranker version drives every
	// rank of this lane (live rank, prepare, slot yield). Other selector kinds
	// rank prepare order under the absent pin. The boot refuses an unknown id.
	const resolvedRankerVersion = resolveMarketRankerVersion(
		selector.kind === "ranked_universe" ? selector.version : undefined,
	);
	if (!resolvedRankerVersion) {
		throw new Error("market-maker lane: unknown market-ranker version");
	}
	const resolvedRewardsRankerVersion: RewardsRankerVersion | null =
		isRewardsUniverse ? resolveRewardsRankerVersion(selector.version) : null;
	if (isRewardsUniverse && !resolvedRewardsRankerVersion) {
		throw new Error("market-maker lane: unknown rewards-ranker version");
	}
	const rankerVersion: MarketRankerVersion = resolvedRankerVersion;
	const selectorVersion = isRewardsUniverse
		? (resolvedRewardsRankerVersion?.id ?? null)
		: selector.kind === "ranked_universe"
			? rankerVersion.id
			: null;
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
			: isRewardsUniverse
				? Math.min(10, deps.lane.maxMarkets ?? 2)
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
	let riskClear = false;
	// bumps on every execution change, so a risk read begun before it is discarded
	let riskEpoch = 0;
	let riskInFlight: { epoch: number; read: Promise<boolean> } | null = null;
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
			lastReadMs: number | null;
			lastSequence: number | null;
			firstLive?: { at: number; deadline: number };
			/** First read of a never-armed live candidate: start of its book grace. */
			liveFirstReadMs?: number;
			/** Restored armed witness this process has not yet read pregame. */
			unseenPregame?: boolean;
			/** Rewards metadata preserved for `verified()` / `restore()` (`task.1791071367`). */
			rewardsMeta?: {
				readonly maxSpreadCents: number;
				readonly minSizeShares: number;
			} | null;
			/** Preserved sports-check metadata when `gameObservation()` is absent (`task.1791071401`). */
			marketSlug?: string | null;
			question?: string | null;
			sportTag?: string | null;
			sportsMarketType?: string | null;
			isSportsMarket?: boolean;
		}
	>();
	/** Unhydrated active rewards IDs kept visible to `recoveryMarkets()` for orphan cancel sweeps. */
	const unhydratedRecoveryIds = new Set<string>();
	const witnesses = new Map<string, MakerEntry>();
	/**
	 * bug.5260 / bug.5288: active records a boot recovery could not verify yet
	 * (risk unreadable, a moved start, a cold feed). Not in `prepared` (the scan cannot discard them) and
	 * not revoked: the witness stays `active` and its id stays in `spent`, so no
	 * first-entry path sees them. A later tick launches them once they verify and
	 * risk reads clear, or drops them on a definitive failure (definitiveDecline).
	 */
	const deferred = new Map<
		string,
		NonNullable<ReturnType<typeof prepared.get>>
	>();
	/** bug.5292: consecutive ticks each deferred record read over (keep's count). */
	const deferredOverChecks = new Map<string, number>();
	// Keep the receipt on the existing bounded slot. Repeat it with the scan
	// so a missing log interval cannot hide a successful admission.
	const committedAt = new WeakMap<MakerEntry, number>();
	const spent = new Map<string, number>();
	const MAX_SPENT = 100_000;
	let retentionOverflowUntil = 0;
	let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
	/** Running sessions by condition id; insertion order is admission order. */
	const sessions = new Map<string, SlateSession>();
	/**
	 * bug.5291: per first-batch session, whether its stop was a stale control
	 * wait that outlasted the entry window (its last control answer was a stale
	 * read and its refusal `window_expired`). Read when the session has stopped.
	 */
	const waitedPastWindow = new Map<string, () => boolean>();
	const activeMarketsById = new Map<string, MarketMakerGameMarket>();
	// task.1791071302: enforce rankerVersion.maxMarketsPerEvent live across
	// active sessions, deferred recovery records, and (in prepare) selected ids.
	const rawEventCap =
		selector.kind === "ranked_universe"
			? rankerVersion.maxMarketsPerEvent
			: selector.kind === "rewards_ranked_universe"
				? 1
				: undefined;
	const maxPerEvent =
		rawEventCap !== undefined && rawEventCap !== Number.POSITIVE_INFINITY
			? Number.isFinite(rawEventCap)
				? Math.max(0, Math.floor(rawEventCap))
				: 0
			: null;
	const normalizeSlug = (slug: string | null | undefined): string =>
		(slug ?? "").trim().toLowerCase();
	const sessionEventSlug = (
		id: string,
		byId?: ReadonlyMap<string, MarketMakerGameMarket>,
	): string =>
		normalizeSlug(
			sessions.get(id)?.eventSlug?.trim() ||
				activeMarketsById.get(id)?.eventSlug?.trim() ||
				witnesses.get(id)?.eventSlug?.trim() ||
				byId?.get(id)?.eventSlug?.trim() ||
				"",
		);
	const eventAtCap = (
		candidateId: string,
		candidateSlug: string | null | undefined,
		opts?: {
			readonly selected?: ReadonlySet<string>;
			readonly byId?: ReadonlyMap<string, MarketMakerGameMarket>;
			readonly excludeId?: string;
		},
	): boolean => {
		if (maxPerEvent === null) return false;
		const target = normalizeSlug(candidateSlug);
		if (target.length === 0) return false;
		const seen = new Set<string>();
		let count = 0;
		const check = (id: string, slug: string) => {
			if (id === candidateId || id === opts?.excludeId || seen.has(id)) return;
			seen.add(id);
			if (slug === target) count++;
		};
		for (const id of sessions.keys()) {
			check(id, sessionEventSlug(id, opts?.byId));
		}
		for (const [id, entry] of deferred) {
			check(id, normalizeSlug(entry.eventSlug));
		}
		if (opts?.selected) {
			for (const id of opts.selected) {
				if (!prepared.has(id)) continue;
				check(
					id,
					normalizeSlug(
						prepared.get(id)?.eventSlug?.trim() ||
							opts.byId?.get(id)?.eventSlug?.trim() ||
							"",
					),
				);
			}
		}
		return count >= maxPerEvent;
	};
	const activeStartMsById = new Map<string, number>();
	let latestScan: {
		candidatesCount: number;
		rankedIds: readonly string[];
		marketsById: ReadonlyMap<string, MarketMakerGameMarket>;
		rankedMeta?: ReadonlyMap<string, MarketMakerSlateRankMeta>;
	} | null = null;
	/**
	 * bug.5288: what the restore did with each prior active game, kept for the
	 * account read so a lost log line cannot hide a spent or deferred game.
	 */
	const restoreOutcomes = new Map<
		string,
		{
			conditionId: string;
			outcome: "restored" | "deferred" | "adopted" | "declined" | "dropped";
			reason: string;
			at: string;
		}
	>();
	const noteRestore = (
		id: string,
		outcome: "restored" | "deferred" | "adopted" | "declined" | "dropped",
		reason: string,
	) => {
		restoreOutcomes.delete(id);
		restoreOutcomes.set(id, {
			conditionId: id,
			outcome,
			reason,
			at: new Date(now()).toISOString(),
		});
		// Oldest first in insertion order; the oldest goes when over the slate limit.
		while (restoreOutcomes.size > MARKET_MAKER_SLATE_ITEM_LIMIT)
			restoreOutcomes.delete(restoreOutcomes.keys().next().value as string);
	};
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
					...(selectorVersion ? { selectorVersion } : {}),
					...(restoreOutcomes.size > 0
						? { restore: [...restoreOutcomes.values()] }
						: {}),
				}),
			);
		} catch {
			// Slate reporting never disrupts the quoting loop.
		}
	};
	/** Stops of finished sessions still cancelling; `stop()` waits for them. */
	const finishing = new Set<Promise<void>>();
	/** Conditions whose game this lane already quoted to the final. */
	const finished = new Set<string>();
	/** When the live market list last failed with a logged line. */
	const listFailedAtMs = new Map<string, number>();
	const skippedAtMs = new Map<string, number>();
	/** Ranked selector: each held market's rank at the last complete re-rank (null = unranked). */
	const lastRank = new Map<string, number | null>();

	/** False after stop() or once the leader that started this lane lost its epoch. */
	const live = () => !stopped && (deps.isCurrent?.() ?? true);
	const journal =
		deps.entryJournal && createEntryJournal(deps.entryJournal, live, log);
	function revoke(
		id: string,
		phase: "unarmed" | "spent",
		reason: RevokeReason,
		stopReason?: string,
		expiresAtMs?: number,
	) {
		const entry = witnesses.get(id);
		if (!entry) return;
		witnesses.delete(id);
		// bug.5268 — every armed-witness drop names its reason: once per witness,
		// never per tick, no control-flow change.
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "entry_revoked",
				condition_id: id,
				revoke_phase: phase,
				reason,
				...(stopReason ? { stop_reason: stopReason } : {}),
			},
			"maker entry witness revoked",
		);
		if (live())
			void journal?.record({
				...entry,
				phase,
				...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
			});
	}
	function arm(
		id: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>>,
		at: number,
	) {
		const revision = deps.entryJournal?.revision();
		if (revision === undefined || !journal) return;
		const { eventId, eventSlug, sport, requiresLivePeriod, startMs, endMs } =
			candidate;
		const entry: MakerEntry = {
			conditionId: id,
			revision,
			eventId,
			eventSlug,
			sport,
			requiresLivePeriod,
			startMs,
			endMs,
			tokens: candidate.assignment.tokens,
			armedAtMs: witnesses.get(id)?.armedAtMs ?? at,
			enteredAtMs: null,
			phase: "armed",
			expiresAtMs: Math.max(startMs, endMs) + LIVE_LOOKBACK_MS,
		};
		witnesses.set(id, entry);
		void journal.record(entry).then((ok) => {
			if (ok) committedAt.set(entry, now());
		});
	}
	const riskStatusFields = () => ({
		risk_stopped: !riskClear,
		risk_stop_reason: !riskClear
			? (guard?.haltReason() ?? riskStopReason)
			: null,
	});
	function stopSession(
		session: SlateSession,
		mode?: "handover",
	): Promise<void> {
		session.stopPromise ??= Promise.resolve().then(() =>
			session.job.stop(mode),
		);
		return session.stopPromise;
	}

	function discard(conditionId: string, reason: RevokeReason) {
		const candidate = prepared.get(conditionId);
		if (!candidate) return;
		if (candidate.ready) revoke(conditionId, "unarmed", reason);
		prepared.delete(conditionId);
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
		candidate: { eventId: string; ready: boolean },
		observedAtMs: number,
		failure: ReadinessFailure,
		revokeReason: RevokeReason = "readiness_lost",
	): void {
		if (candidate.ready) {
			revoke(conditionId, "unarmed", revokeReason);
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
	}

	function subscribe(
		id: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>>,
	) {
		const { facts, assignment } = candidate;
		const unsubGame = facts.subscribeGame?.(() => observe(id));
		const unsubFacts = facts.subscribe(() => {
			if (!unsubGame) {
				observe(id);
				return;
			}
			// A restored witness can receive book updates before its initial
			// metadata refresh. The first game callback validates all facts.
			if (restoring && !facts.gameObservation?.()) return;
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
	}
	function observe(conditionId: string, recheck = false) {
		const candidate = prepared.get(conditionId);
		if (!candidate || !live()) return;
		const read = candidate.facts.gameObservation?.();
		const rewardsObservedAtMs = rewardsEntry && !read ? now() : null;
		if (!read && rewardsObservedAtMs === null) return;
		if (
			read &&
			!recheck &&
			(read.sequence === undefined
				? read.observedAtMs === candidate.lastReadMs
				: read.sequence === candidate.lastSequence)
		)
			return;
		const observedAtMs = read?.observedAtMs ?? rewardsObservedAtMs ?? now();
		const currentFacts =
			rewardsEntry && !read ? candidate.facts.current() : null;
		const syntheticMarket: MarketMakerGameMarket | null =
			rewardsEntry && !read
				? {
						conditionId,
						eventId: candidate.eventId,
						eventSlug: candidate.eventSlug,
						marketSlug: candidate.marketSlug ?? null,
						question: candidate.question ?? null,
						sportTag:
							candidate.sportTag?.trim() ||
							(typeof currentFacts?.sport === "string" &&
							currentFacts.sport.trim().length > 0
								? currentFacts.sport.trim()
								: null),
						tokens: candidate.assignment.tokens,
						sportsMarketType: candidate.sportsMarketType ?? null,
						isSports:
							candidate.isSportsMarket === true ||
							currentFacts?.isSports === true
								? true
								: null,
						// Treat missing metadata (`null`) as unknown, not false, so
						// `factsReadinessFailure()` returns `metadata_unavailable` ->
						// `delayed_start_grace` until both tokens resolve (wia-d3df373b).
						acceptingOrders:
							currentFacts?.tokens.some(
								(t) => t.metadata?.acceptingOrders === false,
							) !== true,
						closed: currentFacts?.game?.ended === true,
						endDate: Number.isFinite(candidate.endMs)
							? new Date(candidate.endMs).toISOString()
							: null,
						state: null,
					}
				: null;
		const market = read ? read.market : syntheticMarket;
		const previous = candidate.lastReadMs;
		if (liveEntry && !candidate.ready) {
			candidate.liveFirstReadMs ??= observedAtMs;
		}
		candidate.lastReadMs = observedAtMs;
		candidate.lastSequence = read?.sequence ?? null;
		const decision =
			excludeSports && market && isSportsRewardsMarket(market)
				? ({ lifecycle: "dropped", reason: "sports_excluded" } as const)
				: evaluateCandidateObservation({
						conditionId,
						candidate: {
							eventId: candidate.eventId,
							eventSlug: candidate.eventSlug,
							requiresLivePeriod: candidate.requiresLivePeriod,
							startMs: candidate.startMs,
							endMs: candidate.endMs,
							ready: candidate.ready,
							liveFirstReadMs: candidate.liveFirstReadMs,
							tokens: candidate.assignment.tokens,
						},
						market,
						observedAtMs,
						previousReadMs: previous,
						gameGapLimitMs: candidate.facts.gameGapLimitMs ?? 20_000,
						factsFailure: factsReadinessFailure(
							candidate.assignment,
							candidate.facts,
							restoring || recheck ? now() : observedAtMs,
						),
						entryPhase: rewardsEntry
							? "always_open_until_expiry"
							: liveEntry
								? "live"
								: undefined,
					});
		if (
			decision.lifecycle !== "dropped" &&
			decision.nextStartMs !== undefined
		) {
			candidate.startMs = decision.nextStartMs;
			if (candidate.ready) arm(conditionId, candidate, observedAtMs);
		}
		switch (decision.lifecycle) {
			case "dropped": {
				// A never-armed live candidate has no readiness to lose, so say why
				// it left; throttled per condition and reason.
				if (
					(liveEntry || rewardsEntry) &&
					!candidate.ready &&
					!throttled(
						skippedAtMs,
						`live_dropped:${conditionId}:${decision.reason}`,
					)
				) {
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "entry_live_dropped",
							condition_id: conditionId,
							event_id: candidate.eventId,
							event_slug: candidate.eventSlug,
							reason: decision.reason,
							...(decision.bookAgeMs === undefined
								? {}
								: { book_age_ms: decision.bookAgeMs }),
							period: normalizedPeriod(market?.state?.period),
							observed_at_ms: observedAtMs,
						},
						"maker live entry candidate dropped",
					);
				}
				const isNoLiveFeed = decision.reason === "no_live_feed";
				const isSportsExcluded = decision.reason === "sports_excluded";
				const dropRevokeReason: RevokeReason = isSportsExcluded
					? "sports_excluded"
					: isNoLiveFeed
						? "no_live_feed"
						: "readiness_lost";
				loseReadiness(
					conditionId,
					candidate,
					observedAtMs,
					{
						reason: decision.reason,
						...(decision.bookAgeMs === undefined
							? {}
							: { bookAgeMs: decision.bookAgeMs }),
					},
					dropRevokeReason,
				);
				const dropPeriod = normalizedPeriod(market?.state?.period);
				const preservePreStartSlot =
					!rewardsEntry &&
					!isNoLiveFeed &&
					!isSportsExcluded &&
					(observedAtMs < candidate.startMs ||
						isWithinDelayedPreStartWindow({
							period: dropPeriod,
							ended: market?.state?.ended,
							nowMs: observedAtMs,
							startMs: candidate.startMs,
						}));
				if (!preservePreStartSlot) {
					discard(
						conditionId,
						isSportsExcluded
							? "sports_excluded"
							: isNoLiveFeed
								? "no_live_feed"
								: "start_passed",
					);
					emitSlateSnapshot(now());
				}
				return;
			}
			case "pre_start":
				// A late first poll with no period can be live; it is not pregame evidence.
				if (
					observedAtMs < candidate.startMs ||
					hasExplicitPreStartPeriod(normalizedPeriod(market?.state?.period))
				)
					candidate.unseenPregame = false;
				if (decision.armWitness) {
					candidate.ready = true;
					arm(conditionId, candidate, observedAtMs);
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "entry_ready",
							condition_id: conditionId,
							event_id: candidate.eventId,
							event_slug: candidate.eventSlug,
							sport: candidate.sport,
							observed_at_ms: observedAtMs,
						},
						"maker pregame witness ready",
					);
				}
				return;
			case "delayed_start_grace":
				// Grace also covers live reads with a bad book; it is not pregame evidence.
				return;
			case "ready_to_enter":
				// The live transition happened while no process was reading. A
				// running process refuses that as a poll gap; a restart must too.
				// Only clock-pregame or explicit pre-start evidence clears this.
				if (candidate.unseenPregame) {
					loseReadiness(conditionId, candidate, observedAtMs, {
						reason: "restored_unseen_pregame",
					});
					discard(conditionId, "unseen_pregame");
					emitSlateSnapshot(now());
					return;
				}
				if (restoring) {
					candidate.firstLive ??= {
						at: observedAtMs,
						deadline:
							monotonicNow() +
							deps.lane.config.firstEntryWindowMs -
							Math.max(0, now() - observedAtMs),
					};
					return;
				}
				admitEntryOpportunity(
					conditionId,
					candidate,
					candidate.firstLive?.at ?? observedAtMs,
					market,
				);
				return;
		}
	}

	/**
	 * bug.5291: an entry the 5 s fence alone refuses waits instead of spending.
	 * The first wait anchors the first-entry window at `candidate.firstLive`; once
	 * the window is over the game is abandoned `unarmed` (never `spent`) and
	 * marked consumed so the live-entry filter does not re-admit it late.
	 * Returns true when it handled the opportunity (waiting or abandoned).
	 */
	function staleControlEntryWait(
		conditionId: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>>,
		observedAtMs: number,
	): boolean {
		if (
			!live() ||
			!executionEnabled ||
			!riskClear ||
			deps.controlStale?.(
				witnesses.get(conditionId)?.revision ?? deps.entryJournal?.revision(),
			) !== true
		)
			return false;
		candidate.firstLive ??= {
			at: observedAtMs,
			deadline:
				monotonicNow() +
				deps.lane.config.firstEntryWindowMs -
				Math.max(0, now() - observedAtMs),
		};
		if (monotonicNow() < candidate.firstLive.deadline) {
			if (!throttled(skippedAtMs, `live_wait:${conditionId}:control_stale`)) {
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "entry_live_waiting",
						condition_id: conditionId,
						event_id: candidate.eventId,
						reason: "control_stale",
						observed_at_ms: observedAtMs,
					},
					"maker entry waits for a stale control read",
				);
			}
			return true;
		}
		if (spent.size >= MAX_SPENT || now() <= retentionOverflowUntil) {
			retentionOverflowUntil = Math.max(
				retentionOverflowUntil,
				candidate.endMs + LIVE_LOOKBACK_MS,
				candidate.startMs + LIVE_LOOKBACK_MS,
			);
			revoke(conditionId, "spent", "retention_overflow");
			discard(conditionId, "retention_overflow");
			return true;
		}
		spent.set(
			conditionId,
			Math.max(candidate.startMs, candidate.endMs) + LIVE_LOOKBACK_MS,
		);
		discard(conditionId, "entry_abandoned");
		return true;
	}

	function admitEntryOpportunity(
		conditionId: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>>,
		observedAtMs: number,
		activeGame: MarketMakerGameMarket | null | undefined,
	) {
		// task.1791071225 — a live-phase candidate waits instead of burning: the
		// first scan after a config write sits before the switch is On, and a
		// consumed candidate stays spent for hours. No spend, no revoke, no discard.
		const liveOrRewardsEntry = liveEntry || rewardsEntry;
		const finiteExpiryMs = (startMs: number, endMs: number): number =>
			(Number.isFinite(startMs) ? Math.max(startMs, endMs) : endMs) +
			LIVE_LOOKBACK_MS;
		let precapturedControl: (() => boolean) | null | undefined;
		if (liveOrRewardsEntry) {
			const waiting = !executionEnabled
				? "control_off"
				: !riskClear
					? "risk_unavailable"
					: journal && deps.entryJournal?.revision() === undefined
						? "journal_revision_unavailable"
						: null;
			precapturedControl =
				waiting === null ? (deps.captureExecution?.() ?? null) : null;
			if (
				waiting === null &&
				!precapturedControl &&
				staleControlEntryWait(conditionId, candidate, observedAtMs)
			)
				return;
			const reason =
				waiting ?? (precapturedControl ? null : "control_unavailable");
			if (reason !== null) {
				if (!throttled(skippedAtMs, `live_wait:${conditionId}:${reason}`)) {
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "entry_live_waiting",
							condition_id: conditionId,
							event_id: candidate.eventId,
							reason,
							observed_at_ms: observedAtMs,
						},
						"maker live entry waiting for the switch and risk",
					);
				}
				return;
			}
		}
		if (!liveOrRewardsEntry && executionEnabled && riskClear) {
			// Non-live entry decides on one capture: a stale read waits (bug.5291).
			precapturedControl = deps.captureExecution?.() ?? null;
			if (
				!precapturedControl &&
				staleControlEntryWait(conditionId, candidate, observedAtMs)
			)
				return;
		}
		candidate.ready = false;
		if (spent.size >= MAX_SPENT || now() <= retentionOverflowUntil) {
			retentionOverflowUntil = Math.max(
				retentionOverflowUntil,
				finiteExpiryMs(candidate.startMs, candidate.endMs),
			);
			revoke(conditionId, "spent", "retention_overflow");
			discard(conditionId, "retention_overflow");
			return;
		}
		spent.set(conditionId, finiteExpiryMs(candidate.startMs, candidate.endMs));
		if (eventAtCap(conditionId, candidate.eventSlug)) {
			revoke(conditionId, "spent", "not_selected");
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "entry_discarded",
					condition_id: conditionId,
					event_id: candidate.eventId,
					reason: "event_cap",
				},
				"maker entry discarded",
			);
			discard(conditionId, "not_selected");
			return;
		}
		const expires =
			candidate.firstLive?.deadline ??
			monotonicNow() +
				deps.lane.config.firstEntryWindowMs -
				Math.max(0, now() - observedAtMs);
		const control =
			precapturedControl !== undefined
				? precapturedControl
				: executionEnabled && riskClear
					? deps.captureExecution?.()
					: null;
		// A never-armed live-phase entry has no pregame witness: the lane builds
		// the one `arm()` would, at the admitting read, in memory only (no `armed`
		// journal write; the journal keeps one pending value per condition).
		let synthesizedLiveWitness = false;
		const liveRevision =
			liveOrRewardsEntry && journal ? deps.entryJournal?.revision() : undefined;
		if (liveRevision !== undefined && control && !witnesses.has(conditionId)) {
			witnesses.set(conditionId, {
				conditionId,
				revision: liveRevision,
				eventId: candidate.eventId,
				eventSlug: candidate.eventSlug,
				sport: candidate.sport,
				requiresLivePeriod: candidate.requiresLivePeriod,
				startMs: candidate.startMs,
				endMs: candidate.endMs,
				tokens: candidate.assignment.tokens,
				armedAtMs: observedAtMs,
				enteredAtMs: null,
				phase: "armed",
				expiresAtMs: finiteExpiryMs(candidate.startMs, candidate.endMs),
			});
			synthesizedLiveWitness = true;
		}
		const witness = witnesses.get(conditionId);
		// SLOT_YIELD — only when slate_full is the newcomer's sole refusal and
		// its first-entry window is open. Read idleness and stop the chosen
		// session in this synchronous turn; its slot frees before we return.
		let holders: readonly MarketMakerSlotHolder[] | null = null;
		if (control && sessions.size >= maxMarkets) {
			holders = slotHolders();
			// One yield must free a slot; never stop a session and still refuse.
			const chosen =
				monotonicNow() < expires && sessions.size === maxMarkets
					? chooseMarketMakerSlotYield(holders)
					: null;
			const holder = holders.find((h) => h.conditionId === chosen);
			if (holder) void yieldSlot(holder, conditionId);
		}
		const dropReason: RevokeReason = !executionEnabled
			? "control_off"
			: !riskClear
				? "risk_unavailable"
				: sessions.size >= maxMarkets
					? "slate_full"
					: "control_unavailable";
		if (!control || sessions.size >= maxMarkets) {
			if (rewardsEntry && dropReason === "slate_full") {
				spent.delete(conditionId);
				if (synthesizedLiveWitness) witnesses.delete(conditionId);
				else revoke(conditionId, "unarmed", "slate_full");
			} else {
				revoke(conditionId, "spent", dropReason);
			}
			const slateFull =
				executionEnabled && riskClear && sessions.size >= maxMarkets;
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "entry_discarded",
					condition_id: conditionId,
					event_id: candidate.eventId,
					reason: !executionEnabled
						? "control_off"
						: !riskClear
							? "risk_unavailable"
							: sessions.size >= maxMarkets
								? "slate_full"
								: "control_unavailable",
					observed_at_ms: observedAtMs,
					// bug.5202 — which sessions held the slots, and whether each was
					// idle, so "slate_full while an idle session held a slot" is countable.
					...(slateFull
						? {
								window_open: monotonicNow() < expires,
								holders: (holders ?? slotHolders()).map((h) => ({
									condition_id: h.conditionId,
									idle: h.idle,
									rank: h.rank,
									last_decision_reason: h.lastDecisionReason,
								})),
							}
						: {}),
				},
				"maker entry opportunity discarded",
			);
			discard(conditionId, dropReason);
			return;
		}
		if (synthesizedLiveWitness) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "entry_live_first_read",
					condition_id: conditionId,
					event_id: candidate.eventId,
					event_slug: candidate.eventSlug,
					sport: candidate.sport,
					observed_at_ms: observedAtMs,
				},
				"maker live entry admitted without a pregame witness",
			);
		}
		const admittedScan = scanEpoch;
		let structuralValid = true;
		const lastMetadataTimes = new Map(
			(candidate.facts.current()?.tokens ?? []).flatMap((token) =>
				token.metadata
					? [[token.tokenId, token.metadata.observedAtMs] as const]
					: [],
			),
		);
		// A feed update can close the fence before dispatch. Preserve that first
		// reason, but only report it when a real placement is refused.
		let refusal: Record<string, unknown> | undefined;
		let reported = false;
		// bug.5291: the last control answer was a stale read and nothing else. An
		// allowed or any other answer clears it; the tick reads it when the
		// session stops on `window_expired`.
		let controlWaiting = false;
		let waitLogged = false;
		const evaluate = (dispatching: boolean) => {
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
			const running = live();
			const controlAllowed =
				running && executionEnabled && riskClear ? control() : null;
			const sameScan = scanEpoch === admittedScan;
			const windowOpen = monotonicNow() < expires;
			// Asked read-only even when the window is over, so the wait mark is set.
			controlWaiting =
				controlAllowed === false &&
				sameScan &&
				deps.controlStale?.(
					witnesses.get(conditionId)?.revision ?? deps.entryJournal?.revision(),
				) === true;
			const currentFacts = candidate.facts.current();
			const acceptingOrders =
				currentFacts !== null &&
				currentFacts.tokens.length > 0 &&
				currentFacts.tokens.every(
					(token) => token.metadata?.acceptingOrders === true,
				);
			const decision = evaluateInitialBatchDispatch({
				structuralValid,
				runtimeActive: controlAllowed === true && sameScan,
				controlStale: controlWaiting,
				windowOpen,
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
				...(excludeSports
					? {
							excludeSports: true,
							isSports: isCandidateSports(conditionId, candidate),
						}
					: {}),
				...(rewardsEntry
					? {
							rewardsEntry: true,
							endMs: candidate.endMs,
							marketEnded: currentFacts?.game?.ended === true,
							acceptingOrders,
						}
					: {}),
			});
			if (
				!decision.allowed &&
				decision.wait !== true &&
				(!decision.structuralValid || dispatching)
			) {
				refusal = {
					reason: decision.reason,
					observed_at_ms: at,
					running,
					execution_enabled: executionEnabled,
					risk_clear: riskClear,
					control_allowed: controlAllowed,
					same_scan: sameScan,
					window_open: windowOpen,
					metadata_stale: metadataStale,
				};
			}
			if (!decision.structuralValid) {
				structuralValid = false;
				return false;
			}
			if (decision.nextStartMs !== undefined) {
				candidate.startMs = decision.nextStartMs;
			}
			return decision.allowed;
		};
		const entering = witness && {
			...witness,
			phase: "entering" as const,
			enteredAtMs: observedAtMs,
		};
		if (entering) witnesses.set(conditionId, entering);
		// bug.5218 — the journal write gate needs no fresh control read: the SQL
		// locks the control row FOR SHARE with desired_enabled=1 and the matching
		// revision. Dispatch keeps the 5 s fence through `evaluate` (control()).
		const writable = () =>
			live() &&
			executionEnabled &&
			riskClear &&
			witnesses.get(conditionId) === entering;
		const initialBatch = {
			...(entering && journal && deps.entryJournal
				? {
						sessionId: firstSessionId(deps.entryJournal.scope, entering),
						committed: journal.record(entering, writable),
						// Orders are already accepted here, so the post-accept check uses
						// `writable`, not the 5 s fence; the SQL still needs an enabled
						// control row at this revision (STOP_WINS). Refusing on a stale
						// read would revoke an entry whose orders rest on the venue.
						onAccepted: async () => {
							if (!writable()) return false;
							const active = { ...entering, phase: "active" as const };
							if (!(await journal.record(active, writable)) || !writable()) {
								if (witnesses.get(conditionId) === entering)
									revoke(conditionId, "spent", "write_refused");
								return false;
							}
							committedAt.set(active, now());
							witnesses.set(conditionId, active);
							return true;
						},
					}
				: {}),
			waitsForControl: () => controlWaiting && structuralValid,
			allowsDispatch: () => {
				const allowed = evaluate(true);
				if (!allowed && controlWaiting && structuralValid && !waitLogged) {
					waitLogged = true;
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "initial_batch_waits_control",
							condition_id: conditionId,
							event_id: candidate.eventId,
						},
						"maker first placement waits for a stale control read",
					);
				}
				if (!allowed && !reported && !(controlWaiting && structuralValid)) {
					reported = true;
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "initial_batch_refused",
							condition_id: conditionId,
							event_id: candidate.eventId,
							...refusal,
						},
						"maker first placement refused",
					);
				}
				return allowed;
			},
		};
		const observe = () => {
			evaluate(false);
		};
		candidate.unsubscribe();
		candidate.facts.subscribeGame?.(observe);
		candidate.facts.subscribeMetadata?.(observe);
		candidate.facts.subscribe(observe);
		prepared.delete(conditionId);
		waitedPastWindow.set(
			conditionId,
			() => controlWaiting && refusal?.reason === "window_expired",
		);
		launch(conditionId, candidate, activeGame, initialBatch);
	}
	/** Every held slot, bounded by `maxMarkets`, with its idleness read now. */
	function slotHolders(): MarketMakerSlotHolder[] {
		return [...sessions].slice(0, maxMarkets).map(([conditionId, session]) => {
			let holdings: MarketMakerSessionHoldings | undefined;
			try {
				holdings = session.job.holdings?.();
			} catch {
				// An unreadable session is owning (unknown is never idle).
			}
			return {
				conditionId,
				rank: lastRank.get(conditionId) ?? null,
				idle: isMarketMakerSessionIdle(holdings),
				lastDecisionReason: holdings?.lastDecision?.reason ?? null,
			};
		});
	}
	function launch(
		conditionId: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>>,
		activeGame: MarketMakerGameMarket | null | undefined,
		initialBatch: QuoteSessionDeps["initialBatch"],
		adoptRestingOrders?: RetainedOrders,
	) {
		const sessionMarketCapUsd = guard
			? guard.slotCapUsd(candidate.assignment.config.marketCapUsd, maxMarkets)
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
			const job = deps.startJob(
				sessionAssignment,
				candidate.facts,
				initialBatch,
				adoptRestingOrders,
			);
			if (activeGame) activeMarketsById.set(conditionId, activeGame);
			activeStartMsById.set(conditionId, candidate.startMs);
			sessions.set(conditionId, {
				job,
				facts: candidate.facts,
				eventSlug: candidate.eventSlug,
				startedAtMs: now(),
				overChecks: 0,
				rewardDropStrikes: 0,
				rewardOutrankStrikes: 0,
			});
			emitSlateSnapshot(now());
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: initialBatch ? "entry_transition" : "entry_restored",
					build_sha: deps.entryJournal?.buildSha,
					armed_at_ms: witnesses.get(conditionId)?.armedAtMs,
					entered_at_ms: witnesses.get(conditionId)?.enteredAtMs,
					retained_order_ids: adoptRestingOrders
						? [...adoptRestingOrders.keys()]
						: undefined,
					condition_id: conditionId,
					event_id: candidate.eventId,
					event_slug: candidate.eventSlug,
					sport: candidate.sport,
					observed_at_ms: initialBatch ? candidate.lastReadMs : now(),
					window_ms: deps.lane.config.firstEntryWindowMs,
				},
				initialBatch
					? "maker observed first live transition"
					: "maker recovered active market",
			);
		} catch {
			if (restoreOutcomes.has(conditionId))
				noteRestore(conditionId, "dropped", "launch_failed");
			revoke(conditionId, "spent", "launch_failed");
			candidate.facts.stop();
			if (adoptRestingOrders) throw new Error("maker_recovery_launch_failed");
		}
	}

	/**
	 * The selector's live markets, in order; running and finished ones
	 * included. The ranked selector also records each held market's rank.
	 */
	async function liveConditionIds(): Promise<{
		readonly candidates: readonly MarketMakerGameMarket[];
		readonly complete: boolean;
		readonly ids: readonly string[];
		/** The planned live set (held plus admits); `ids` for other selectors. */
		readonly planned: readonly string[];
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
			// task.1791071235: a version's market types, applied after the sports
			// allowlist so `type_filtered*` counts the rows this account would
			// otherwise rank. No set = the read as is.
			const sportScoped = sportAllowlist
				? read.markets.filter(sportAllowed)
				: read.markets;
			const typeDropped = countDroppedMarketTypes(rankerVersion, sportScoped);
			const scopedMarkets = filterMarketTypes(rankerVersion, sportScoped);
			const rankStartMs = monotonicNow();
			const universe = buildMarketMakerUniverse(scopedMarkets, nowMs);
			const result = rankMarketsAtVersion(rankerVersion, {
				markets: universe.eligible,
				nowMs,
				liveSlots: maxMarkets,
				paperSlots: market.paperSlots,
				held: [...sessions.keys()].map((conditionId) => ({ conditionId })),
			});
			const rankMs = monotonicNow() - rankStartMs;
			const complete =
				deps.listUniverse !== undefined &&
				Object.keys(read.truncatedByType).length === 0;
			// SLOT_YIELD ranks idle holders by this; a truncated scan keeps the
			// last complete ranks. A held market outside the eligible universe
			// has rank null: worst, so it yields first once idle.
			if (complete) {
				lastRank.clear();
				for (const held of result.keep)
					lastRank.set(held.conditionId, held.rank);
			}
			const keptIds = new Set(result.keep.map((k) => k.conditionId));
			const planned = [
				...result.keep.map((k) => k.conditionId),
				...result.admit.filter((id) => !keptIds.has(id)),
			].slice(0, maxMarkets);
			logRank(universe, result, {
				planned,
				paperSlots: market.paperSlots,
				read,
				rankMs,
				// Rows the version's market types dropped, by type; unset without a set.
				...(typeDropped === undefined ? {} : { typeFiltered: typeDropped }),
			});
			return {
				candidates: scopedMarkets,
				complete,
				ids: result.admit,
				planned,
			};
		}
		if (market.kind === "rewards_ranked_universe") {
			const read = await deps.listUniverse?.(window);
			const ids = (read?.markets ?? []).map(
				(candidate) => candidate.conditionId,
			);
			const complete =
				read !== undefined && Object.keys(read.truncatedByType).length === 0;
			log.info(
				{
					event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
					selector_id: REWARDS_RANKER_SELECTOR_ID,
					selector_version: selectorVersion,
					planner_digest: deps.plannerDigest ?? null,
					rewards_entry: rewardsEntry,
					eligible: ids.length,
					active_markets: sessions.size,
					truncated_by_type: read?.truncatedByType ?? {},
					complete,
				},
				"rewards-ranker universe read complete",
			);
			return {
				candidates: read?.markets ?? [],
				complete,
				ids,
				planned: ids,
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
			candidates: games,
			complete: read !== null && Object.keys(read.truncatedByType).length === 0,
		};
	}

	/**
	 * task.1791071371 — rotate flat, balanced paired, or terminally refused
	 * `rewards_ranked_universe` slots toward higher-yield waiting challengers.
	 * Never runs on incomplete scans or non-rewards lanes.
	 */
	function rotateRewardsSlots(
		time: number,
		byId: ReadonlyMap<string, MarketMakerGameMarket>,
		eligible: readonly MarketMakerGameMarket[],
	): void {
		if (!rewardsEntry || !executionEnabled || sessions.size === 0) return;
		const claimedChallengers = new Set<string>();
		const findChallenger = (
			rotatingId: string,
			minYieldExclusive: number | null,
		): { readonly id: string; readonly netDailyUsd: number } | null => {
			let best: { readonly id: string; readonly netDailyUsd: number } | null =
				null;
			for (const candidate of eligible) {
				const cid = candidate.conditionId;
				if (
					cid === rotatingId ||
					sessions.has(cid) ||
					deferred.has(cid) ||
					finished.has(cid) ||
					claimedChallengers.has(cid) ||
					(excludeSports && isSportsRewardsMarket(candidate)) ||
					!candidate.eventSlug?.trim() ||
					!candidate.endDate ||
					!Number.isFinite(Date.parse(candidate.endDate))
				)
					continue;
				const y = candidate.rewardsMeta?.netExpectedDailyUsd;
				if (typeof y !== "number" || !Number.isFinite(y) || y <= 0) continue;
				if (minYieldExclusive !== null && !(y > minYieldExclusive)) continue;
				if (
					eventAtCap(cid, candidate.eventSlug, {
						byId,
						excludeId: rotatingId,
					})
				)
					continue;
				if (best === null || y > best.netDailyUsd) {
					best = { id: cid, netDailyUsd: y };
				}
			}
			return best;
		};

		for (const [id, session] of [...sessions]) {
			let holdings: MarketMakerSessionHoldings | undefined;
			try {
				holdings = session.job.holdings?.();
			} catch {
				session.rewardDropStrikes = 0;
				session.rewardOutrankStrikes = 0;
				continue;
			}
			const inventory = holdings?.inventory ?? null;
			if (!holdings || inventory === null) {
				session.rewardDropStrikes = 0;
				session.rewardOutrankStrikes = 0;
				continue;
			}
			const { lastDecision } = holdings;
			const hasFiniteSides =
				typeof inventory.yesShares === "number" &&
				Number.isFinite(inventory.yesShares) &&
				typeof inventory.noShares === "number" &&
				Number.isFinite(inventory.noShares);
			const unmatchedShares = hasFiniteSides
				? Math.abs(
						(inventory.yesShares as number) - (inventory.noShares as number),
					)
				: null;
			const zeroInFlight =
				inventory.unreconciledFills === 0 &&
				holdings.recentFills === 0 &&
				holdings.placingOrders === 0 &&
				holdings.unsettledOrders === 0;
			const flatOrBalanced =
				(holdings.state === "ready" || holdings.state === "blocked") &&
				unmatchedShares !== null &&
				unmatchedShares <= REWARDS_ROTATION_DUST_SHARES &&
				zeroInFlight;
			const decisionReason = lastDecision?.reason ?? null;
			const terminalRefusal =
				lastDecision !== null &&
				!lastDecision.quoting &&
				decisionReason !== null &&
				REWARDS_ROTATION_TERMINAL_REASONS.has(decisionReason) &&
				holdings.placingOrders === 0 &&
				holdings.unsettledOrders === 0;

			if (!flatOrBalanced && !terminalRefusal) {
				session.rewardDropStrikes = 0;
				session.rewardOutrankStrikes = 0;
				continue;
			}

			const anyChallenger = findChallenger(id, null);
			if (!anyChallenger) {
				session.rewardDropStrikes = 0;
				session.rewardOutrankStrikes = 0;
				continue;
			}

			const heldMarketInScan = byId.has(id);
			const rawHeldYield = byId.get(id)?.rewardsMeta?.netExpectedDailyUsd;
			const currentYield =
				typeof rawHeldYield === "number" && Number.isFinite(rawHeldYield)
					? rawHeldYield
					: null;
			const holdAgeMs =
				time - (witnesses.get(id)?.enteredAtMs ?? session.startedAtMs);

			let rotateReason: string | null = null;
			let isTerminal = false;
			let targetChallenger: {
				readonly id: string;
				readonly netDailyUsd: number;
			} | null = anyChallenger;

			if (terminalRefusal && decisionReason !== null) {
				rotateReason = decisionReason;
				isTerminal = true;
			} else if (
				flatOrBalanced &&
				lastDecision !== null &&
				!lastDecision.quoting &&
				decisionReason === "market_cap"
			) {
				rotateReason = "market_cap";
				isTerminal = true;
			} else if (flatOrBalanced) {
				const betterSubCliffChallenger =
					!heldMarketInScan || currentYield === null
						? anyChallenger
						: findChallenger(id, currentYield);
				const droppedOrSubCliff =
					(!heldMarketInScan ||
						(currentYield !== null &&
							currentYield < REWARDS_ROTATION_SUB_CLIFF_USD)) &&
					betterSubCliffChallenger !== null;
				if (droppedOrSubCliff) {
					session.rewardDropStrikes += 1;
				} else {
					session.rewardDropStrikes = 0;
				}
				const materiallyOutranked =
					currentYield !== null &&
					holdAgeMs >= REWARDS_ROTATION_MIN_HOLD_MS &&
					anyChallenger.netDailyUsd >=
						Math.max(
							REWARDS_ROTATION_OUTRANK_MULTIPLIER * currentYield,
							currentYield + REWARDS_ROTATION_OUTRANK_DELTA_USD,
						);
				if (materiallyOutranked) {
					session.rewardOutrankStrikes += 1;
				} else {
					session.rewardOutrankStrikes = 0;
				}
				if (session.rewardDropStrikes >= REWARDS_ROTATION_REQUIRED_STRIKES) {
					rotateReason = !heldMarketInScan ? "dropped_from_slate" : "sub_cliff";
					targetChallenger = betterSubCliffChallenger;
				} else if (
					session.rewardOutrankStrikes >= REWARDS_ROTATION_REQUIRED_STRIKES
				) {
					rotateReason = "materially_outranked";
					targetChallenger = anyChallenger;
				}
			} else {
				session.rewardDropStrikes = 0;
				session.rewardOutrankStrikes = 0;
			}

			if (rotateReason === null || targetChallenger === null) continue;
			claimedChallengers.add(targetChallenger.id);
			const witness = witnesses.get(id);
			const rawEndMs =
				witness?.endMs ?? Date.parse(activeMarketsById.get(id)?.endDate ?? "");
			const terminalEndMs = Number.isFinite(rawEndMs) ? rawEndMs : time;
			const terminalStartMs = witness?.startMs ?? session.startedAtMs;
			const expiresAtMs = isTerminal
				? (Number.isFinite(terminalStartMs)
						? Math.max(terminalStartMs, terminalEndMs)
						: terminalEndMs) + LIVE_LOOKBACK_MS
				: time + REWARDS_ROTATION_COOLDOWN_MS;
			spent.set(id, expiresAtMs);
			revoke(id, "spent", "rewards_slot_rotated", rotateReason, expiresAtMs);
			if (isTerminal) finished.add(id);
			sessions.delete(id);
			waitedPastWindow.delete(id);
			activeMarketsById.delete(id);
			activeStartMsById.delete(id);
			lastRank.delete(id);
			let stopping: Promise<void>;
			try {
				session.stopPromise ??= session.job.stop();
				stopping = session.stopPromise;
			} catch (error) {
				stopping = Promise.reject(error);
			}
			emitSlateSnapshot(time);
			const settled = stopping.catch((error) => {
				log.error(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "market_release_failed",
						reason: "rewards_slot_rotated",
						condition_id: id,
						errorCode: errorName(error),
					},
					"market-maker session stop failed at rewards slot rotation; the resting sweep cancels its orders",
				);
			});
			finishing.add(settled);
			void settled.finally(() => {
				finishing.delete(settled);
			});
			log.info(
				{
					event: EVENT_NAMES.POLY_MARKET_MAKER_REWARDS_SLOT_ROTATED,
					condition_id: id,
					reason: rotateReason,
					current_net_daily_usd: currentYield,
					challenger_net_daily_usd: targetChallenger.netDailyUsd,
					unmatched_shares: unmatchedShares,
					for_condition_id: targetChallenger.id,
					cooldown_ms: isTerminal ? null : REWARDS_ROTATION_COOLDOWN_MS,
					terminal: isTerminal,
					active_markets: sessions.size,
					max_markets: maxMarkets,
				},
				"rewards market-maker slot rotated",
			);
		}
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
			for (const id of prepared.keys()) discard(id, "scan_incomplete");
			return;
		}
		const time = now();
		for (const [key, loggedAt] of skippedAtMs)
			if (time - loggedAt >= PER_MARKET_LOG_EVERY_MS) skippedAtMs.delete(key);
		for (const [key, expiresAt] of spent)
			if (time > expiresAt) spent.delete(key);
		if (time <= retentionOverflowUntil) {
			for (const id of prepared.keys()) discard(id, "retention_overflow");
			return;
		}
		const byId = new Map(markets.map((m) => [m.conditionId, m]));
		let excludedConditions: ReadonlySet<string> = new Set();
		if (rewardsEntry && deps.readExcludedConditions) {
			try {
				excludedConditions = await deps.readExcludedConditions();
			} catch (error) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
						phase: "rewards_excluded_conditions_failed",
						error: errorName(error),
					},
					"cross-family excluded-conditions read failed; skipping new rewards admissions",
				);
				return;
			}
		}
		const eligible = rewardsEntry
			? markets.filter((m) => {
					const endMs = m.endDate ? Date.parse(m.endDate) : Number.NaN;
					return (
						!(excludeSports && isSportsRewardsMarket(m)) &&
						m.closed !== true &&
						m.state?.ended !== true &&
						Number.isFinite(endMs) &&
						endMs > time &&
						!spent.has(m.conditionId) &&
						!excludedConditions.has(m.conditionId.trim().toLowerCase())
					);
				})
			: markets.filter((m) => {
					if (excludeSports && isSportsRewardsMarket(m)) return false;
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
							(liveEntry && start >= time - LIVE_LOOKBACK_MS) ||
							(prepared.get(m.conditionId)?.ready === true &&
								start >= time - LIVE_LOOKBACK_MS)) &&
						!spent.has(m.conditionId)
					);
				});
		if (rewardsEntry) rotateRewardsSlots(time, byId, eligible);
		const startMsById = new Map<string, number>();
		for (const m of eligible) {
			const start = Date.parse(m.state?.startedAt ?? "");
			if (!startMsById.has(m.conditionId) || m.requiresLivePeriod === true) {
				startMsById.set(m.conditionId, start);
			}
		}
		// A started, never-armed game the lane may enter live goes ONLY to the live
		// ranker (volume floor, elapsed bound, real start); everything else uses
		// pre_start universe checks while passing admissionStage "live" under
		// liveEntry (bug.5343) so thin markets cannot warm up and bypass minVolumeUsd.
		// The adapter's own entry test filters states the evaluator would drop
		// (soccer HT/2H), so they are not churned.
		const isLiveEntryCandidate = (m: MarketMakerGameMarket) => {
			if (!liveEntry) return false;
			const start = Date.parse(m.state?.startedAt ?? "");
			const period = normalizedPeriod(m.state?.period);
			return (
				start <= time &&
				prepared.get(m.conditionId)?.ready !== true &&
				!isWithinDelayedPreStartWindow({
					period,
					ended: m.state?.ended,
					nowMs: time,
					startMs: start,
				})
			);
		};
		const liveCandidates = eligible.filter(
			(m) =>
				isLiveEntryCandidate(m) &&
				m.lifecycleFeed !== "none" &&
				m.lifecyclePhase === "live" &&
				isEntryTransitionLive({
					requiresLivePeriod: m.requiresLivePeriod === true,
					lifecyclePhase: m.lifecyclePhase,
					openingLive: m.openingLive,
					period: normalizedPeriod(m.state?.period),
					ended: m.state?.ended,
					observedAtMs: time,
					startMs: Date.parse(m.state?.startedAt ?? ""),
				}),
		);
		const liveCandidateIds = new Set(liveCandidates.map((m) => m.conditionId));
		const preStartEligible = liveEntry
			? eligible.filter(
					(m) =>
						!liveCandidateIds.has(m.conditionId) && !isLiveEntryCandidate(m),
				)
			: eligible;
		const scanRankStartMs = monotonicNow();
		const universe = buildMarketMakerUniverse(preStartEligible, time, {
			admissionStage: "pre_start",
		});
		const inputs = universe.eligible.map((m) => ({
			...m,
			startedAtMs: time,
		}));
		const rankedUniverseMeta = new Map<string, MarketMakerSlateRankMeta>();
		const rankedResult = rankMarketsAtVersion(rankerVersion, {
			markets: inputs,
			nowMs: time,
			liveSlots: deps.lane.config.observationSlots,
			paperSlots: 0,
			held: [],
			// bug.5343: honor the selector's minVolumeUsd under entryPhase: "live"
			// so thin markets cannot warm up pre_start and bypass liveRanked.
			admissionStage: liveEntry ? "live" : "pre_start",
		});
		const liveRanked = liveEntry
			? rankMarketsAtVersion(rankerVersion, {
					markets: buildMarketMakerUniverse(liveCandidates, time, {
						admissionStage: "live",
					}).eligible,
					nowMs: time,
					liveSlots: deps.lane.config.observationSlots,
					paperSlots: 0,
					held: [],
					admissionStage: "live",
				}).ranked
			: [];
		// One composite order: live ranks first, pre_start ranks offset after them.
		const compositeRanked = [
			...liveRanked,
			...rankedResult.ranked.map((entry) => ({
				...entry,
				rank: entry.rank + liveRanked.length,
			})),
		];
		for (const entry of compositeRanked) {
			rankedUniverseMeta.set(entry.conditionId, {
				rank: entry.rank,
				score: entry.score,
				spreadCents: entry.spreadCents,
				liquidityUsd: entry.liquidityUsd,
				sport: entry.sport,
				marketType: entry.marketType,
			});
		}
		const qualityOrder = compositeRanked.map((m) => m.conditionId);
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
		const scanRankMs = monotonicNow() - scanRankStartMs;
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
				: selector.kind === "rewards_ranked_universe"
					? eligible.map((m) => m.conditionId)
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
		// An armed witness inside its entry window is the one market the lane has
		// committed to. The kickoff book flush drops it from `ranked` (no_book)
		// while the transient-book grace keeps it armed, so rank alone would evict
		// it for a newcomer or sweep it out as not_selected (bug.5287). It keeps its
		// slot, counted against capacity, until the first-entry window after its
		// start closes.
		for (const [id, held] of prepared)
			if (
				held.ready &&
				time >= held.startMs &&
				time - held.startMs <= deps.lane.config.firstEntryWindowMs
			)
				selected.add(id);
		const selectedCap =
			rewardsEntry && sessions.size >= maxMarkets
				? 0
				: deps.lane.config.observationSlots - sessions.size;
		for (const id of ranked) {
			if (selected.size >= selectedCap || !live() || !executionEnabled) break;
			if (sessions.has(id)) continue;
			if (selected.has(id)) continue;
			if (prepared.has(id)) {
				if (
					eventAtCap(
						id,
						prepared.get(id)?.eventSlug?.trim() ||
							byId.get(id)?.eventSlug?.trim(),
						{ selected, byId },
					)
				)
					continue;
				selected.add(id);
				continue;
			}
			const market = byId.get(id);
			if (excludeSports && market && isSportsRewardsMarket(market)) continue;
			if (rewardsEntry) {
				if (
					!market?.eventSlug?.trim() ||
					!market.endDate ||
					!Number.isFinite(Date.parse(market.endDate))
				)
					continue;
			} else {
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
					!(liveEntry && startMs >= time - LIVE_LOOKBACK_MS) &&
					!isWithinDelayedPreStartWindow({
						period,
						ended: market.state.ended,
						nowMs: time,
						startMs,
					})
				)
					continue;
			}
			if (eventAtCap(id, market.eventSlug, { selected, byId })) continue;
			try {
				const tokens =
					rewardsEntry && market.tokens?.length === 2
						? market.tokens
						: await deps.readConditionTokens(id);
				// bug.5317: Off arrived while the tokens were read: open no feed.
				if (!executionEnabled) break;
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
				if (eventAtCap(id, market.eventSlug, { selected, byId })) continue;
				const capacity = deps.lane.config.observationSlots - sessions.size;
				if (selected.size >= capacity) break;
				if (prepared.size >= capacity) {
					// Evict the lowest-ranked (or unranked) prepared candidate outside `selected`.
					let victim: string | undefined;
					let worstRank = -1;
					for (const key of prepared.keys()) {
						if (selected.has(key)) continue;
						const keyRank = rankIndex.get(key) ?? Number.POSITIVE_INFINITY;
						if (keyRank >= worstRank) {
							worstRank = keyRank;
							victim = key;
						}
					}
					if (!victim) continue;
					discard(victim, "slot_evicted");
				}
				const requiresLivePeriod = market.requiresLivePeriod === true;
				const assignment = marketMakerAssignment(
					deps.lane,
					id,
					tokens,
					requiresLivePeriod,
				);
				const parsedStartMs = Date.parse(market.state?.startedAt ?? "");
				const normalizedEventId =
					market.eventId?.trim() || market.eventSlug.trim();
				const normalizedStartMs =
					rewardsEntry && !Number.isFinite(parsedStartMs)
						? time
						: parsedStartMs;
				const facts = deps.createFeed(assignment, market);
				const candidate = {
					assignment,
					facts,
					unsubscribe: () => {},
					eventId: normalizedEventId,
					eventSlug: market.eventSlug,
					sport: rewardsEntry ? "rewards" : (marketSport(market) ?? "unknown"),
					requiresLivePeriod,
					startMs: normalizedStartMs,
					endMs: Date.parse(market.endDate),
					ready: false,
					lastReadMs: null as number | null,
					lastSequence: null as number | null,
					...(rewardsEntry ? { rewardsMeta: market.rewardsMeta ?? null } : {}),
					marketSlug: market.marketSlug ?? null,
					question: market.question ?? null,
					sportTag: market.sportTag ?? null,
					sportsMarketType: market.sportsMarketType ?? null,
					isSportsMarket: isSportsRewardsMarket(market),
				};
				prepared.set(id, candidate);
				subscribe(id, candidate);
				await facts.refresh();
				if (!live()) {
					discard(id, "lane_inactive");
					return;
				}
				if (!prepared.has(id)) continue;
				if (eventAtCap(id, market.eventSlug, { selected, byId })) {
					discard(id, "not_selected");
					continue;
				}
				observe(id);
				if (prepared.has(id)) selected.add(id);
			} catch (error) {
				discard(id, "prepare_failed");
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
		for (const id of prepared.keys())
			if (!selected.has(id)) discard(id, "not_selected");
		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
				phase: "entry_scan",
				build_sha: deps.entryJournal?.buildSha,
				selector_id:
					selector.kind === "ranked_universe"
						? MARKET_RANKER_SELECTOR_ID
						: selector.kind === "rewards_ranked_universe"
							? REWARDS_RANKER_SELECTOR_ID
							: null,
				selector_version: selectorVersion,
				...(rewardsEntry ? { rewards_entry: true } : {}),
				committed_entries: [...witnesses.values()].flatMap((entry) => {
					const at = committedAt.get(entry);
					return at === undefined
						? []
						: [
								{
									condition_id: entry.conditionId,
									revision: entry.revision,
									phase: entry.phase,
									armed_at_ms: entry.armedAtMs,
									entered_at_ms: entry.enteredAtMs,
									committed_at_ms: at,
								},
							];
				}),
				candidates: markets.length,
				// bug.5283: this scan's universe build + ranking + ordering, in ms.
				rank_ms: Math.round(scanRankMs * 10) / 10,
				eligible: ranked.length,
				prepared: prepared.size,
				execution_enabled: executionEnabled,
				control_allowed: deps.captureExecution?.() != null,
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
		slate: {
			readonly planned: readonly string[];
			readonly paperSlots: number;
			readonly read: {
				readonly truncatedByType: Readonly<Record<string, number>>;
				readonly pageCapRows: number | null;
			};
			/** bug.5283: synchronous time of the universe build plus the ranking, in ms. */
			readonly rankMs: number;
			/** task.1791071235: rows dropped by the version's market types, by type. */
			readonly typeFiltered?: Readonly<Record<string, number>>;
		},
	): void {
		const { planned, paperSlots, read } = slate;
		const byId = new Map(result.ranked.map((m) => [m.conditionId, m]));
		const held = new Set(sessions.keys());
		const excludedByReason: Record<string, number> = {};
		for (const ex of universe.excluded) {
			excludedByReason[ex.reason] = (excludedByReason[ex.reason] ?? 0) + 1;
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
				selector_id: MARKET_RANKER_SELECTOR_ID,
				selector_version: result.version,
				ranker_version: result.version,
				planner_digest: deps.plannerDigest ?? null,
				x: maxMarkets,
				y: paperSlots,
				universe_size: universe.eligible.length + universe.excluded.length,
				// bug.5283: the ranking pass's own time (universe build + rank, not the read).
				rank_ms: Math.round(slate.rankMs * 10) / 10,
				...(slate.typeFiltered === undefined
					? {}
					: {
							type_filtered: Object.values(slate.typeFiltered).reduce(
								(sum, n) => sum + n,
								0,
							),
							type_filtered_by_type: slate.typeFiltered,
						}),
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
				paper: result.paper,
				active_markets: sessions.size,
				...riskStatusFields(),
			},
			"market-maker ranked the live universe",
		);
	}

	/**
	 * SLOT_YIELD: stop an idle session and free its slot for `newcomer`. The
	 * slot frees synchronously (before the first await), so the caller admits
	 * in the same turn it checked idleness. The market is spent and finished.
	 * The stop's normal cancel path covers any order placed after the check.
	 */
	async function yieldSlot(
		holder: MarketMakerSlotHolder,
		newcomer: string,
	): Promise<void> {
		const session = sessions.get(holder.conditionId);
		if (!session) return;
		revoke(holder.conditionId, "spent", "slot_yield");
		finished.add(holder.conditionId);
		sessions.delete(holder.conditionId);
		waitedPastWindow.delete(holder.conditionId);
		activeMarketsById.delete(holder.conditionId);
		activeStartMsById.delete(holder.conditionId);
		lastRank.delete(holder.conditionId);
		// Stop in this turn (no microtask hop): the session marks itself
		// stopping before any of its own awaits can resume and place.
		let stopping: Promise<void>;
		try {
			session.stopPromise ??= session.job.stop();
			stopping = session.stopPromise;
		} catch (error) {
			stopping = Promise.reject(error);
		}
		emitSlateSnapshot(now());
		const settled = stopping.catch(() => {});
		finishing.add(settled);
		try {
			await stopping;
		} catch (error) {
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_release_failed",
					reason: "slot_yield",
					condition_id: holder.conditionId,
					errorCode: errorName(error),
				},
				"market-maker session stop failed at a slot yield; the resting sweep cancels its orders after 10 minutes",
			);
			return;
		} finally {
			finishing.delete(settled);
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "market_released",
				reason: "slot_yield",
				condition_id: holder.conditionId,
				rank: holder.rank,
				last_decision_reason: holder.lastDecisionReason,
				for_condition_id: newcomer,
				active_markets: sessions.size,
				max_markets: maxMarkets,
			},
			"market-maker market released: an idle session yielded its slot to a newly live market",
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
	 * bug.5323: a market whose Gamma event and CLOB market both stay open after
	 * the game (no live/ended/period, accepting orders, a one-sided book at a
	 * decided price) sends no over signal until UMA resolves it. The entry's
	 * `expiresAtMs` (start + LIVE_LOOKBACK_MS) already ends its life at a restart
	 * (restore drops it); in-process it ends only an idle session: one that owns
	 * nothing and whose latest decision refused (SLOT_YIELD idleness). A session
	 * that holds orders, shares or an unread exposure keeps its slot.
	 */
	function pastLookbackAndIdle(
		conditionId: string,
		session: { job: { holdings?: () => MarketMakerSessionHoldings } },
	): boolean {
		const entry = witnesses.get(conditionId);
		if (!entry || entry.expiresAtMs > now()) return false;
		try {
			return isMarketMakerSessionIdle(session.job.holdings?.());
		} catch {
			return false;
		}
	}

	/**
	 * Stop a finished market's session; its slot frees once the stop settles.
	 * A rejected stop is logged and never halts the lane: the market stays
	 * finished and the resting sweep cancels any order it left after 10 minutes.
	 */
	async function finish(conditionId: string): Promise<void> {
		const session = sessions.get(conditionId);
		if (!session) return;
		revoke(conditionId, "spent", "game_over");
		finished.add(conditionId);
		sessions.delete(conditionId);
		waitedPastWindow.delete(conditionId);
		activeMarketsById.delete(conditionId);
		activeStartMsById.delete(conditionId);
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
		active: AssignmentRiskGuard,
		reason: AssignmentHaltReason,
		reading: AssignmentRiskReading | null,
		consecutiveFailures?: number,
	): Promise<void> {
		riskClear = false;
		const changed = active.recordHalt(reason, reading);
		if (reason !== "risk_unreadable") clearDeferred(reason);
		for (const id of sessions.keys()) revoke(id, "spent", "risk_halt");
		const running = [...sessions.entries()];
		sessions.clear();
		waitedPastWindow.clear();
		activeMarketsById.clear();
		activeStartMsById.clear();
		emitSlateSnapshot(now());
		const stops = running.map(([, session]) => stopSession(session));
		const settled = Promise.allSettled(stops).then(() => {});
		finishing.add(settled);
		try {
			const results = await Promise.allSettled(stops);
			if (!changed && running.length === 0) return;
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_stop",
					reason,
					night_loss_usd: reading?.nightLossUsd ?? null,
					total_loss_usd: reading?.totalLossUsd ?? null,
					open_cost_usd: reading?.openCostUsd ?? null,
					unmarked_shares: reading?.unmarkedShares ?? null,
					...(consecutiveFailures === undefined
						? {}
						: { consecutive_failures: consecutiveFailures }),
					...active.limitLogFields(),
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
	 * The guard gate: true when this interval may admit markets. A lane without
	 * a guard always may; with one, the guard decides (story.5046). The lane
	 * awaits the read under its own epoch, so a stale read changes nothing.
	 */
	async function riskAllowsAdmission(): Promise<boolean> {
		if (!guard) {
			riskStopReason = null;
			return true;
		}
		const ctx = () => ({
			log,
			nowMs: now(),
			live: live(),
			activeMarkets: sessions.size,
		});
		const refused = guard.refuseBeforeRead(ctx());
		if (refused) {
			riskClear = false;
			if (refused.stopReason !== undefined) riskStopReason = refused.stopReason;
			return false;
		}
		let reading: AssignmentRiskReading;
		const epoch = riskEpoch;
		try {
			reading = await guard.read();
		} catch (error) {
			// A failed read from an older execution epoch counts toward nothing.
			if (epoch !== riskEpoch) return false;
			riskClear = false;
			const verdict = guard.readFailed(error, ctx());
			if (verdict.stopReason !== undefined) riskStopReason = verdict.stopReason;
			if (verdict.kind === "halt") {
				await haltAll(
					guard,
					verdict.reason,
					verdict.reading,
					verdict.consecutiveFailures,
				);
			}
			return false;
		}
		// bug.5180: a read begun before an execution change grants nothing,
		// sizes nothing and resumes nothing.
		if (epoch !== riskEpoch) return false;
		const verdict = guard.readingArrived(reading, ctx());
		if (verdict.stopReason !== undefined) riskStopReason = verdict.stopReason;
		if (verdict.kind === "halt") {
			await haltAll(guard, verdict.reason, verdict.reading);
			return false;
		}
		return verdict.kind === "admit";
	}

	/** Scan continuously; a failed or incomplete scan invalidates witnesses. */
	async function fill(): Promise<void> {
		try {
			const read = await liveConditionIds();
			if (!live() || !executionEnabled) return;
			await prepare(read.candidates, read.complete);
			// bug.5317: Off arrived during the scan; setExecution(false) already ran, so drop what it made.
			if (!executionEnabled)
				for (const id of [...prepared.keys()]) discard(id, "control_off");
		} catch (error) {
			scanEpoch++;
			for (const id of prepared.keys()) discard(id, "list_failed");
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

	/** One exposure read per execution epoch at a time; enable and tick share it. */
	function freshRisk(): Promise<boolean> {
		if (riskInFlight?.epoch === riskEpoch) return riskInFlight.read;
		const flight = { epoch: riskEpoch, read: riskAllowsAdmission() };
		riskInFlight = flight;
		void flight.read
			.catch(() => {})
			.finally(() => {
				if (riskInFlight === flight) riskInFlight = null;
			});
		return flight.read;
	}

	/** The existing bound on restore()'s waits; suspend() waits for a running tick no longer. */
	const RECOVERY_WAIT_MS = 15_000;
	// bug.5268: suspend() waits for a tick already running, and bumps the epoch so
	// that tick does not reschedule itself into the next enable's loop.
	let tickEpoch = 0;
	const tickRuns = new Set<Promise<void>>();

	/** One interval: finals first, then free slots. Always reschedules while live. */
	async function tick(initialRiskRead = false): Promise<void> {
		timer = null;
		if (!live()) {
			clearDeferred("lane_not_live");
			return;
		}
		const epoch = tickEpoch;
		let release = () => {};
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		tickRuns.add(done);
		try {
			journal?.retry(now());
			const over: string[] = [];
			for (const [conditionId, session] of sessions) {
				if (session.job.state() === "stopped") {
					const cleanup = stopSession(session);
					const settled = cleanup.catch(() => {});
					finishing.add(settled);
					try {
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
						}
						// bug.5291: decided after the stop has settled, whatever its
						// outcome. A first batch that placed nothing and only waited on a
						// stale control read until the window ended is abandoned, not spent.
						if (
							waitedPastWindow.get(conditionId)?.() === true &&
							session.job.firstBatchPending?.() === true
						)
							revoke(conditionId, "unarmed", "entry_abandoned");
						else
							revoke(
								conditionId,
								"spent",
								"session_stopped",
								session.job.stopReason?.() || "unknown",
							);
					} finally {
						waitedPastWindow.delete(conditionId);
						finishing.delete(settled);
						if (sessions.get(conditionId) === session) {
							sessions.delete(conditionId);
							activeMarketsById.delete(conditionId);
							activeStartMsById.delete(conditionId);
							emitSlateSnapshot(now());
						}
					}
					continue;
				}
				session.overChecks =
					marketOver(session.facts) || pastLookbackAndIdle(conditionId, session)
						? session.overChecks + 1
						: 0;
				if (session.overChecks >= 2) over.push(conditionId);
			}
			await Promise.all(over.map((conditionId) => finish(conditionId)));
			// bug.5180: an Off observer keeps witnessing but reads no exposure.
			if (!executionEnabled) {
				riskClear = false;
				guard?.invalidate();
			} else if (!initialRiskRead) {
				const epoch = riskEpoch;
				const clear = await freshRisk();
				if (epoch === riskEpoch) riskClear = clear;
			}
			adoptDeferred();
			// bug.5317: an Off lane opens no per-market feed (one Gamma poll each, every 10 s).
			// Enable runs the scan at once (setExecution); stop and recovery do not depend on it.
			if (executionEnabled) await fill();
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
			tickRuns.delete(done);
			release();
			// A suspended lane is in the boot state: its next enable starts the
			// loop, and a tick that began before the suspension never reschedules.
			if (live() && !restoring && epoch === tickEpoch)
				timer = schedule(() => void tick(), tickEveryMs);
		}
	}

	// The first scan cannot evict boot candidates while the account sweep is in flight.
	// bug.5231: bounds only restore()'s own waits. Adoption is judged on fresh
	// facts in verified(), never on boot age: enable lands after the account
	// recovery sweep, which can outlast this bound under load.
	let recoveryDeadline = monotonicNow() + RECOVERY_WAIT_MS;
	let restoring = Boolean(deps.restoreEntries?.length);
	function isCandidateSports(
		id: string,
		candidate: NonNullable<ReturnType<typeof prepared.get>> | undefined,
	): boolean {
		const entry = witnesses.get(id);
		if (entry && isRestoredSportsEntry(entry)) return true;
		const market = candidate?.facts.gameObservation?.()?.market;
		if (market && isSportsRewardsMarket(market)) return true;
		if (candidate?.isSportsMarket === true) return true;
		const factsSnap = candidate?.facts.current();
		if (factsSnap?.isSports === true) return true;
		if (
			typeof factsSnap?.sport === "string" &&
			factsSnap.sport.trim().length > 0
		) {
			return true;
		}
		if (candidate) {
			return isSportsRewardsMarket({
				eventSlug: candidate.eventSlug,
				marketSlug: candidate.marketSlug ?? null,
				question: candidate.question ?? null,
				sportTag: candidate.sportTag ?? null,
				sportsMarketType: candidate.sportsMarketType ?? null,
				state: null,
				isSports: null,
			});
		}
		return false;
	}
	function verified(
		id: string,
		candidate:
			| NonNullable<ReturnType<typeof prepared.get>>
			| undefined = prepared.get(id),
		riskRequired = true,
	) {
		const c = candidate;
		const e = witnesses.get(id);
		const at = now();
		if (excludeSports && isCandidateSports(id, c)) return false;
		if (isRewardsUniverse) {
			if (
				!c ||
				!e ||
				!live() ||
				(riskRequired && !riskClear) ||
				!c.rewardsMeta ||
				!Number.isFinite(e.endMs) ||
				e.endMs <= at ||
				!e.armedAtMs ||
				e.expiresAtMs <= at ||
				c.facts
					.current()
					?.tokens.some(
						(t) =>
							!t.book ||
							at - t.book.observedAtMs > MARKET_MAKER_STALE_AFTER_MS.book,
					) ||
				marketOver(c.facts) ||
				factsReadinessFailure(c.assignment, c.facts, at)
			)
				return false;
			return true;
		}
		const read = c?.facts.gameObservation?.();
		const market = read?.market;
		if (
			!c ||
			!e ||
			!read ||
			!market ||
			!live() ||
			(riskRequired && !riskClear) ||
			c.facts
				.current()
				?.tokens.some(
					(t) =>
						!t.book ||
						at - t.book.observedAtMs > MARKET_MAKER_STALE_AFTER_MS.book,
				) ||
			!e.armedAtMs ||
			e.expiresAtMs <= at ||
			at < read.observedAtMs ||
			at - read.observedAtMs > (c.facts.gameGapLimitMs ?? 20000) ||
			// bug.5292: restore is keep's rule. A game in play resumes on a fresh read
			// with no over signal, whatever the feed omits; entry's live phase and
			// `ended === false` are entry-only tests (market-maker-entry-policy,
			// "One rule for a game in play after a restart").
			marketOver(c.facts) ||
			!sportAllowed(market) ||
			factsReadinessFailure(c.assignment, c.facts, at)
		)
			return false;
		return true;
	}
	/** bug.5292: the first failing restore check, named on the restore row. */
	function restoreReason(
		held: NonNullable<ReturnType<typeof prepared.get>>,
	): string {
		if (!riskClear) return "risk_unavailable";
		if (excludeSports && isCandidateSports(held.assignment.conditionId, held)) {
			return "sports_excluded";
		}
		const at = now();
		if (isRewardsUniverse) {
			if (!held.rewardsMeta) return "rewards_metadata_unavailable";
			if (!Number.isFinite(held.endMs) || held.endMs <= at) {
				return "market_closed";
			}
			if (marketOver(held.facts)) return "over_signal";
			const failure = factsReadinessFailure(held.assignment, held.facts, at);
			if (failure) return failure.reason;
			if (
				held.facts
					.current()
					?.tokens.some(
						(t) =>
							!t.book ||
							at - t.book.observedAtMs > MARKET_MAKER_STALE_AFTER_MS.book,
					)
			)
				return "book_stale";
			return "unknown";
		}
		const read = held.facts.gameObservation?.();
		if (
			!read?.market ||
			at < read.observedAtMs ||
			at - read.observedAtMs > (held.facts.gameGapLimitMs ?? 20000)
		)
			return "game_read_unavailable";
		if (marketOver(held.facts)) return "over_signal";
		const failure = factsReadinessFailure(held.assignment, held.facts, at);
		if (failure) return failure.reason;
		if (
			held.facts
				.current()
				?.tokens.some(
					(t) =>
						!t.book ||
						at - t.book.observedAtMs > MARKET_MAKER_STALE_AFTER_MS.book,
				)
		)
			return "book_stale";
		return "market_unverified";
	}
	/** bug.5292: the evidence a launched restore used. */
	function launchReason(
		held: NonNullable<ReturnType<typeof prepared.get>>,
	): string {
		return held.facts.gameObservation?.()?.market?.state?.ended === false
			? "ended_false"
			: "no_over_signal";
	}
	/** Rewrite a deferred row only when its reason changes, so it keeps its place. */
	function noteDeferred(id: string, reason: string) {
		const prior = restoreOutcomes.get(id);
		if (prior?.outcome === "deferred" && prior.reason === reason) return;
		noteRestore(id, "deferred", reason);
	}
	/**
	 * bug.5288: why a restored active record can never trade again. Anything else
	 * (a moved start, a cold feed, an unread risk) is lost knowledge, so the record
	 * waits in the deferred list and is judged again on a later read; it ends at
	 * its own expiry, the bound the record already carries.
	 */
	function definitiveDecline(
		id: string,
		held: NonNullable<ReturnType<typeof prepared.get>> | undefined,
	): string | null {
		const entry = witnesses.get(id);
		const market = held?.facts.gameObservation?.()?.market;
		const revision = deps.entryJournal?.revision();
		return !entry
			? "witness_missing"
			: // bug.5306: a new lane stamps every restored record with its own
				// revision, so a differing one is a record a reused observer kept across
				// an Off and On (a suspended or never-enabled lane); it never trades.
				revision !== undefined && entry.revision !== revision
				? "revision_changed"
				: entry.expiresAtMs <= now()
					? "witness_expired"
					: excludeSports && isCandidateSports(id, held)
						? "sports_excluded"
						: // bug.5292: an over signal is judged by keep's two-tick counter in
							// adoptDeferred, not on one read here.
							market && !sportAllowed(market)
							? "sport_not_allowed"
							: null;
	}
	function dropDeferred(id: string, reason: string) {
		const held = deferred.get(id);
		if (!held) return;
		deferred.delete(id);
		deferredOverChecks.delete(id);
		noteRestore(id, "dropped", reason);
		revoke(id, "spent", "deferred_dropped");
		held.unsubscribe();
		held.facts.stop();
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "entry_recovery_dropped",
				build_sha: deps.entryJournal?.buildSha,
				condition_id: id,
				reason,
			},
			"maker dropped a deferred active record",
		);
	}
	function clearDeferred(reason: string) {
		for (const id of [...deferred.keys()]) dropDeferred(id, reason);
	}
	/** Runs each tick before fill(): launch deferred records once risk reads clear. */
	function adoptDeferred() {
		if (deferred.size === 0) return;
		for (const [id, held] of [...deferred]) {
			const market = held.facts.gameObservation?.()?.market;
			const definitive = definitiveDecline(id, held);
			if (definitive) {
				dropDeferred(id, definitive);
				continue;
			}
			// bug.5292: keep's over rule — the same predicate (marketOver) and the
			// same two consecutive ticks a running session needs before it stops.
			const overChecks = marketOver(held.facts)
				? (deferredOverChecks.get(id) ?? 0) + 1
				: 0;
			deferredOverChecks.set(id, overChecks);
			if (overChecks >= 2) {
				dropDeferred(id, "over_signal");
				continue;
			}
			if (!executionEnabled || !riskClear) {
				if (!riskClear) noteDeferred(id, "risk_unavailable");
				continue;
			}
			if (!verified(id, held)) {
				noteDeferred(id, restoreReason(held));
				continue;
			}
			// bug.5305: a full slate holds a verified record; it takes no slot and
			// is adopted ahead of newcomers on the tick a slot frees.
			if (sessions.size >= maxMarkets) {
				noteDeferred(id, "slate_full");
				continue;
			}
			if (!deps.captureExecution?.()) continue;
			try {
				deferred.delete(id);
				deferredOverChecks.delete(id);
				held.lastReadMs = held.facts.gameObservation?.()?.observedAtMs ?? null;
				launch(id, held, market, undefined, new Map());
				noteRestore(id, "adopted", launchReason(held));
				const restored = witnesses.get(id);
				if (restored) {
					// The record now names the revision, config and planner running the
					// game, so a later restart restores it like any other.
					const { plannerDigest: _prior, ...entry } = restored;
					witnesses.set(id, entry);
					if (live()) void journal?.record({ ...entry, phase: "active" });
				}
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "entry_recovery_adopted_late",
						build_sha: deps.entryJournal?.buildSha,
						condition_id: id,
					},
					"maker adopted a deferred active record once risk read clear",
				);
			} catch (error) {
				log.error(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "maker_recovery_launch_failed",
						condition_id: id,
						errorCode: errorName(error),
					},
					"maker could not launch a deferred active record",
				);
				deferred.set(id, held);
				dropDeferred(id, "launch_failed");
			}
		}
	}
	async function restore(entries: readonly MakerEntry[]) {
		for (const e of entries)
			if (e.phase !== "armed") spent.set(e.conditionId, e.expiresAtMs);
		const riskRead = riskAllowsAdmission();
		// Active records hold feeds too, so they share the observation bound with
		// prepared ones.
		let restored = 0;
		const refreshes: Promise<void>[] = [];
		const left: MakerEntry[] = [];
		for (const e of entries) {
			const id = e.conditionId;
			if (
				!e.armedAtMs ||
				e.expiresAtMs <= now() ||
				(e.phase !== "armed" && e.phase !== "active") ||
				(e.phase === "active" && !e.enteredAtMs)
			)
				continue;
			if (prepared.size + restored >= deps.lane.config.observationSlots) {
				left.push(e);
				continue;
			}
			if (excludeSports && isRestoredSportsEntry(e)) {
				if (e.phase === "active") unhydratedRecoveryIds.add(id);
				noteRestore(id, "dropped", "sports_excluded");
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "entry_recovery_dropped",
						build_sha: deps.entryJournal?.buildSha,
						condition_id: id,
						reason: "sports_excluded",
					},
					"maker dropped a sports record during rewards/expiry restore",
				);
				continue;
			}
			const assignment = marketMakerAssignment(
				deps.lane,
				id,
				e.tokens,
				e.requiresLivePeriod,
			);
			let rehydratedMarket: MarketMakerGameMarket | undefined;
			if (isRewardsUniverse && deps.rehydrateRewardsMarket) {
				const hydrated = await deps
					.rehydrateRewardsMarket(id)
					.catch(() => null);
				if (excludeSports && hydrated && isSportsRewardsMarket(hydrated)) {
					if (e.phase === "active") unhydratedRecoveryIds.add(id);
					noteRestore(id, "dropped", "sports_excluded");
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "entry_recovery_dropped",
							build_sha: deps.entryJournal?.buildSha,
							condition_id: id,
							reason: "sports_excluded",
						},
						"maker dropped a sports record during rewards/expiry restore",
					);
					continue;
				}
				const hydratedEndMs = hydrated?.endDate
					? Date.parse(hydrated.endDate)
					: Number.NaN;
				if (!hydrated?.rewardsMeta || !Number.isFinite(hydratedEndMs)) {
					if (e.phase === "active") unhydratedRecoveryIds.add(id);
					noteRestore(id, "deferred", "rewards_metadata_unavailable");
					continue;
				}
				rehydratedMarket = hydrated;
			}
			const facts = deps.createFeed(assignment, rehydratedMarket);
			const candidate = {
				...e,
				assignment,
				facts,
				ready: true,
				unsubscribe: () => {},
				lastReadMs: null,
				lastSequence: null,
				unseenPregame: e.phase === "armed",
				...(isRewardsUniverse
					? { rewardsMeta: rehydratedMarket?.rewardsMeta ?? null }
					: {}),
				marketSlug: rehydratedMarket?.marketSlug ?? null,
				question: rehydratedMarket?.question ?? null,
				sportTag: rehydratedMarket?.sportTag ?? null,
				sportsMarketType: rehydratedMarket?.sportsMarketType ?? null,
				isSportsMarket: rehydratedMarket
					? isSportsRewardsMarket(rehydratedMarket)
					: false,
			};
			witnesses.set(id, e);
			// One path: an active record is never adopted with its orders. It is
			// deferred, so the account sweep retains none of its orders and cancels
			// them, and adoptDeferred launches it with an empty retained map.
			if (e.phase === "active") {
				restored++;
				deferred.set(id, candidate);
				noteRestore(id, "deferred", "restored");
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "entry_recovery_deferred",
						build_sha: deps.entryJournal?.buildSha,
						condition_id: id,
						reason: "restored",
					},
					"maker deferred a prior active record until it can be verified",
				);
				refreshes.push(facts.refresh());
				continue;
			}
			prepared.set(id, candidate);
			// Capture each opening before a later poll can replace it while
			// another feed is still warming.
			subscribe(id, candidate);
			refreshes.push(
				facts.refresh().then(() => {
					observe(id);
				}),
			);
		}
		const [risk] = await Promise.all([riskRead, Promise.allSettled(refreshes)]);
		riskClear = risk;
		// The WS subscription and Gamma poll start independently.
		for (
			let i = 0;
			i < 30 &&
			monotonicNow() < recoveryDeadline &&
			live() &&
			[...prepared.values(), ...deferred.values()].some((c) =>
				factsReadinessFailure(c.assignment, c.facts, now())?.reason.startsWith(
					"book_",
				),
			);
			i++
		)
			await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
		if (!live()) return;
		// An active record left unread past the bound is named, so every game not
		// adopted has a reason.
		for (const e of left) {
			if (e.phase !== "active") continue;
			noteRestore(e.conditionId, "dropped", "observation_slots");
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "entry_recovery_dropped",
					build_sha: deps.entryJournal?.buildSha,
					condition_id: e.conditionId,
					reason: "observation_slots",
				},
				"maker could not read an active record within the observation bound",
			);
		}
		for (const id of prepared.keys()) observe(id, true);
		emitSlateSnapshot(now());
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "entry_recovery",
				build_sha: deps.entryJournal?.buildSha,
				active_records: entries.filter((e) => e.phase === "active").length,
				deferred: [...deferred.keys()],
				loaded: entries.length,
				...riskStatusFields(),
			},
			"maker boot checked persisted entries",
		);
	}
	let recoveryReady = restoring
		? restore(deps.restoreEntries ?? [])
		: Promise.resolve();
	// bug.5299: an empty offer is logged too; its silence hid a dropped slate.
	if (!restoring && deps.entryJournal)
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "entry_recovery",
				build_sha: deps.entryJournal.buildSha,
				active_records: 0,
				deferred: [],
				loaded: 0,
			},
			"maker boot checked persisted entries",
		);
	if (!restoring) void tick();
	let stopping: Promise<void> | null = null;
	return {
		get recoveryReady() {
			return recoveryReady;
		},
		// The restored records loaded so far, each with no retained order: the
		// account sweep still reads the venue for these markets, and cancels every
		// owned order it can identify.
		recoveryMarkets: () => {
			const map = new Map<string, RetainedOrders>();
			for (const id of deferred.keys()) map.set(id, new Map());
			for (const id of unhydratedRecoveryIds) map.set(id, new Map());
			return map;
		},
		async setExecution(enabled: boolean) {
			executionEnabled = enabled;
			riskEpoch++;
			// No clearance survives a change: enable must read exposure fresh.
			riskClear = false;
			guard?.invalidate();
			if (!enabled) guard?.resetFailures();
			if (!restoring && enabled) {
				const epoch = riskEpoch;
				// A failed read fails closed; enable itself never throws on it.
				const clear = await freshRisk().catch(() => false);
				if (epoch === riskEpoch && executionEnabled && live())
					riskClear = clear;
			}
			// bug.5317: an Off lane scans nothing, so enable scans now, not at the next tick.
			if (
				!restoring &&
				enabled &&
				executionEnabled &&
				timer !== null &&
				live()
			) {
				cancel(timer);
				timer = null;
				void tick(true);
			}
			if (restoring) {
				await recoveryReady;
				if (!live()) return;
				if (enabled) riskClear = await riskAllowsAdmission();
				if (!live()) return;
				restoring = false;
				for (const id of [...prepared.keys()]) {
					if (enabled) observe(id, true);
					else discard(id, "restore_control_off");
				}
				void tick(enabled);
			}

			if (!enabled) {
				clearDeferred("control_off");
				// bug.5306: Off spends every restored game this lane still holds, so its
				// restore row says so; a later On that restores nothing never reads adopted.
				for (const id of [...prepared.keys(), ...sessions.keys()])
					if (restoreOutcomes.has(id))
						noteRestore(id, "dropped", "control_off");
				// bug.5317: stop the per-market feeds an On lane had prepared.
				for (const id of [...prepared.keys()]) discard(id, "control_off");
				for (const id of sessions.keys()) revoke(id, "spent", "control_off");
				const running = [...sessions.values()];
				sessions.clear();
				waitedPastWindow.clear();
				activeMarketsById.clear();
				activeStartMsById.clear();
				emitSlateSnapshot(now());
				const stops = running.map((session) => stopSession(session));
				const settled = Promise.allSettled(stops).then(() => {});
				finishing.add(settled);
				try {
					const results = await Promise.allSettled(stops);
					const failed = results.find((result) => result.status === "rejected");
					if (failed) throw failed.reason;
				} finally {
					finishing.delete(settled);
				}
			}
		},
		async suspend() {
			if (restoring || stopped) return this.abortEnable();
			// bug.5268: the control read went stale, which is lost knowledge, not an
			// Off. Orders are cancelled as for any stop; nothing is written to the
			// journal, so every active record stays unspent for the next enable.
			executionEnabled = false;
			riskEpoch++;
			riskClear = false;
			guard?.invalidate();
			restoring = true;
			tickEpoch++;
			if (timer) {
				cancel(timer);
				timer = null;
			}
			// Taken before any wait: a tick still running may discard witnesses.
			const entries = [...witnesses.values()].filter(
				(e) => e.phase === "active" || e.phase === "armed",
			);
			// bug.5291: sessions holding an `entering` row whose first batch may still
			// be pending; read again once their stop has settled.
			const entering = [...sessions].filter(
				([id]) => witnesses.get(id)?.phase === "entering",
			);
			const stopAll = () => {
				const running = [...sessions.values()];
				sessions.clear();
				// Keep waitedPastWindow: a tick still awaiting a stopped session's
				// cleanup reads its mark to abandon, not spend, the waited-out batch.
				activeMarketsById.clear();
				activeStartMsById.clear();
				return running.map((session) => stopSession(session));
			};
			const stops = stopAll();
			const settled = Promise.allSettled(stops).then(() => {});
			finishing.add(settled);
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "lane_suspended",
					build_sha: deps.entryJournal?.buildSha,
					kept: entries.map((e) => e.conditionId),
					running: stops.length,
				},
				"maker lane suspended by a stale control read; active records kept for the next enable",
			);
			let failed: PromiseSettledResult<void> | undefined;
			try {
				// A tick already running finishes first, within the restore bound, so
				// it cannot discard the records restored below.
				let bound: ReturnType<typeof globalThis.setTimeout> | undefined;
				await Promise.race([
					Promise.allSettled([...tickRuns]),
					new Promise((resolve) => {
						bound = globalThis.setTimeout(resolve, RECOVERY_WAIT_MS);
					}),
				]).finally(() => globalThis.clearTimeout(bound));
				stops.push(...stopAll());
				const results = await Promise.allSettled(stops);
				failed = results.find((result) => result.status === "rejected");
				// bug.5291: a first batch that placed nothing is abandoned, not left
				// `entering` for the restore to spend. Orders accepted before this
				// stop keep their `entering` row: that entry happened.
				for (const [id, session] of entering)
					if (session.job.firstBatchPending?.() === true)
						revoke(id, "unarmed", "entry_abandoned");
				await journal?.drain();
			} finally {
				finishing.delete(settled);
				for (const c of [...prepared.values(), ...deferred.values()]) {
					c.unsubscribe();
					c.facts.stop();
				}
				prepared.clear();
				deferred.clear();
				deferredOverChecks.clear();
				witnesses.clear();
				emitSlateSnapshot(now());
				// The records are kept even when a cancel failed; the next enable
				// restores them and the retry sweep applies the boot rule.
				recoveryDeadline = monotonicNow() + RECOVERY_WAIT_MS;
				if (live()) recoveryReady = restore(entries);
				// Not awaited: the next enable awaits it, and a hung read must not
				// hold the account's stop slot.
				recoveryReady.catch(() => {});
			}
			if (failed?.status === "rejected") throw failed.reason;
		},
		async abortEnable() {
			// A restoring lane keeps every deferred and prepared record: nothing is
			// revoked or spent. The control runtime's retry runs the account sweep
			// again, which cancels every identified owned order, then enables again
			// (bug.5280). The failure count is kept, so
			// the 10-read bound counts across retries.
			if (!restoring) return this.setExecution(false);
			executionEnabled = false;
			riskEpoch++;
			riskClear = false;
			guard?.invalidate();
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "enable_aborted",
					build_sha: deps.entryJournal?.buildSha,
					deferred: [...deferred.keys()],
				},
				"maker enable failed; restored records kept for the next enable",
			);
		},
		stop(mode) {
			stopping ??= (async () => {
				stopped = true;
				clearDeferred("lane_stopped");
				for (const id of prepared.keys()) discard(id, "lane_stop");
				if (timer) cancel(timer);
				// Every session gets its stop even when another one rejects.
				const results = await Promise.allSettled([
					...finishing,
					journal?.drain(),
					...[...sessions].map(([id, session]) =>
						stopSession(
							session,
							witnesses.get(id)?.phase === "active" ? mode : undefined,
						),
					),
				]);
				const failed = results.find((result) => result.status === "rejected");
				if (failed) throw failed.reason;
			})();
			return stopping;
		},
	};
}
