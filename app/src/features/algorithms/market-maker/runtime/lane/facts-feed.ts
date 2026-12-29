// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-lane/facts-feed`
 * Purpose: Assemble the market-maker planner's market facts for one assigned
 *   market (task.1791071054): book tops and token rules from injected sources
 *   (the slice-1a stream and CLOB reader, mapped in
 *   `bootstrap/jobs/market-maker-sources.ts`)
 *   and game state from `SportsEventState`, plus the pure live-NBA selectors
 *   (the ordered live lists the lane's slate fills from: moneylines,
 *   task.1791071066; moneylines and each game's highest-volume total ranked by
 *   volume, task.1791071078), and the ranked universe (task.1791071081):
 *   every live sports market with two outcome tokens, binary or one outcome
 *   of a neg-risk event, any league, tick 0.01, with one exclusion reason per
 *   dropped market.
 * Scope: Feature logic behind injected ports, in planner types only.
 * Invariants:
 *   - PLANNER_OWNS_ITS_TYPES — the planner and the session see only
 *     `MarketMakerMarketFacts`; provider types stop at the sources.
 *   - UNKNOWN_IS_UNAVAILABLE — an unavailable book maps to `book: null` and
 *     keeps its reason for the decision record; unknown rules to
 *     `metadata: null`; an unknown game to `null`. Nothing is defaulted.
 *   - WALL_CLOCK_STAMPS — every fact carries the wall time it was received or
 *     read, the clock the planner ages it against.
 *   - CHANGE_WAKES — a book update for an assigned token, a rules change or a
 *     game-state change fires `book_change`; unchanged polls do not.
 *   - LIVE_IS_STARTED_AND_NOT_ENDED — live means `startedAt` is past, the
 *     period is not `NS` (or another not-started marker) and `ended !== true`;
 *     `ended === true` is game over.
 * Side-effects: one source subscription, two poll timers.
 * Links: task.1791071054, task.1791071064, task.1791071066, task.1791071078
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { SportsEventState } from "@cogni/poly-market-provider/adapters/polymarket";
import type {
	MarketAdmissionStage,
	MarketRankInput,
} from "@/features/algorithms/selectors";
import {
	createStreamingFeatureEngine,
	type StreamingBookLevel,
	type StreamingFeatureEngine,
	type StreamingFeatureSnapshot,
} from "@/features/market-features";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	isMarketMakerEarlyLive,
	MARKET_MAKER_BOOK_WINDOW_MS,
	MARKET_MAKER_NOT_STARTED_PERIODS,
	type MarketMakerBookFrame,
	type MarketMakerBookTop,
	type MarketMakerGameLifecyclePhase,
	type MarketMakerGameState,
	type MarketMakerTokenMetadata,
} from "../../planner/plan";
import type {
	MarketMakerAssignment,
	MarketMakerExternalFairFact,
	MarketMakerFactsFeed,
	MarketMakerMarketFacts,
} from "../runtime";
import {
	classifyGameReadFailure,
	type GameReadFailure,
	type GameReadHold,
	type GameReadKind,
	type GameReadStats,
} from "./game-read-stats";
import { createShadowDepthCollapseDetector } from "./shadow-depth-collapse";

/** One book update for one token, already in planner types. */
export interface MarketMakerBookUpdate {
	readonly tokenId: string;
	/** null = unavailable (no snapshot, one-sided, crossed, desync, disconnected…). */
	readonly book: MarketMakerBookTop | null;
	readonly unavailableReason: string | null;
	/** Venue tick from the stream, when it stated one. */
	readonly tickSize: number | null;
	/** Sum of resting bid sizes within 2c of bestBid (shadow telemetry only; excluded from planner MarketMakerBookTop). */
	readonly bidDepthWithin2c?: number | null;
	/** Sum of resting ask sizes within 2c of bestAsk (story.5071; excluded from planner MarketMakerBookTop). */
	readonly askDepthWithin2c?: number | null;
	/** Up to 5 best resting bid levels sorted desc by price (story.5071; excluded from planner MarketMakerBookTop). */
	readonly topBids?: readonly StreamingBookLevel[] | null;
	/** Up to 5 best resting ask levels sorted asc by price (story.5071; excluded from planner MarketMakerBookTop). */
	readonly topAsks?: readonly StreamingBookLevel[] | null;
	/** Local receipt time (pod wall clock): the only clock any age is read on. */
	readonly observedAtMs: number;
	/** The venue frame's own timestamp; clock-skew reads only, never an age. */
	readonly sourceTsMs?: number | null;
}

/** One public trade print for one subscribed token (story.5071). */
export interface MarketMakerTradeUpdate {
	readonly tokenId: string;
	readonly price: number;
	readonly size: number;
	readonly side: "BUY" | "SELL";
	readonly observedAtMs: number;
	readonly sourceTsMs?: number | null;
}

/** Port: book updates for a set of tokens. Returns an unsubscribe fn. */
export interface MarketMakerBookSource {
	subscribe(
		tokenIds: readonly string[],
		onUpdate: (update: MarketMakerBookUpdate) => void,
	): () => void;
	/** Optional token-filtered trade stream for streaming feature computation (story.5071). */
	subscribeTrades?(
		tokenIds: readonly string[],
		onTrade: (trade: MarketMakerTradeUpdate) => void,
	): () => void;
	/** Live snapshot with transport-liveness freshness applied (`null` when unseen). */
	current?(tokenId: string): MarketMakerBookUpdate | null;
}

/** Port: token rules for one token, null when unavailable. */
export type MarketMakerMetadataReader = (
	conditionId: string,
	tokenId: string,
) => Promise<MarketMakerTokenMetadata | null>;

/** Upstream series live-telemetry capability inferred at the adapter boundary (bug.5345). */
export type MarketMakerGameLifecycleFeed = "live" | "none" | "unknown";

/**
 * One game market (a moneyline or a total line) with its game state, as the
 * market list reports it. The Gamma reader
 * (`adapters/server/market-data/gamma-live-game.ts`) returns this shape.
 */
export interface MarketMakerGameMarket {
	readonly conditionId: string;
	readonly eventId?: string | null;
	readonly tokens?: readonly { tokenId: string; outcome: string }[] | null;
	readonly sportsMarketType: string | null;
	readonly acceptingOrders: boolean | null;
	readonly closed: boolean | null;
	readonly endDate?: string | null;
	readonly eventSlug: string | null;
	readonly state: SportsEventState | null;
	/** Lifetime traded volume, USD; absent or null when the list does not say. */
	readonly volumeUsd?: number | null;
	/** The market's own slug (a soccer draw market ends in `-draw`). */
	readonly marketSlug?: string | null;
	/** The venue's minimum price tick; absent or null when the list does not say. */
	readonly tickSize?: number | null;
	/** The sport tag the list read it under (`soccer`, `nba`). */
	readonly sportTag?: string | null;
	/** Gamma nested event `seriesSlug` (lowercase), when provided by the adapter. */
	readonly seriesSlug?: string | null;
	/** Cached upstream series telemetry capability (`live` | `none` | `unknown`). */
	readonly lifecycleFeed?: MarketMakerGameLifecycleFeed;
	/** Gamma's best bid and ask of the first outcome (task.1791071081). */
	readonly bestBid?: number | null;
	readonly bestAsk?: number | null;
	/** Resting book liquidity, USD. */
	readonly liquidityUsd?: number | null;
	/** One outcome of a neg-risk (multi-outcome) event. */
	readonly negRisk?: boolean | null;
	/** Outcome tokens the list reports; null when unreadable. */
	readonly outcomeCount?: number | null;
	/** Adapter-normalized lifecycle stage (`pre_start` | `live` | `terminal`). */
	readonly lifecyclePhase?: MarketMakerGameLifecyclePhase;
	/** True when this market requires an explicit live period (normalized by adapter). */
	readonly requiresLivePeriod?: boolean;
	/** True only on opening-live phases eligible for fresh session entry. */
	readonly openingLive?: boolean;
	/** Optional rewards metadata for `rewards_ranked_universe` markets (`task.1791071367`). */
	readonly rewardsMeta?: {
		readonly maxSpreadCents: number;
		readonly minSizeShares: number;
		readonly netExpectedDailyUsd?: number | null;
		readonly eventSumProb?: number | null | undefined;
		readonly eventSumProbObservedAtMs?: number | null | undefined;
	} | null;
	/** Optional market metadata used by METAR weather-floor spec parsing (`task.1791071367`). */
	readonly resolutionSource?: string | null;
	readonly groupItemTitle?: string | null;
	readonly question?: string | null;
	/** Optional titles used by strict external fair-value matching (`task.1791071406`). */
	readonly eventTitle?: string | null;
	readonly marketTitle?: string | null;
}

/** Pure market metadata passed into an optional `MarketMakerExternalFairPort` (`task.1791071406`). */
export interface MarketMakerExternalFairMarketInfo {
	readonly conditionId: string;
	readonly eventSlug: string | null;
	readonly marketSlug?: string | null;
	readonly seriesSlug?: string | null;
	readonly eventTitle?: string | null;
	readonly marketTitle?: string | null;
	readonly sportsMarketType: string | null;
	readonly outcomes: readonly [string, string];
	readonly gameStartMs: number | null;
	readonly endDate?: string | null;
}

export interface MarketMakerExternalFairSubscription {
	current(): MarketMakerExternalFairFact | null;
	stop(): void;
}

export interface MarketMakerExternalFairPort {
	register(
		conditionId: string,
		market: MarketMakerExternalFairMarketInfo | null,
		onUpdate: (observedAtMs: number) => void,
	): MarketMakerExternalFairSubscription;
}

function normalizeScore(score: string | null | undefined): string | null {
	if (typeof score !== "string") return null;
	const trimmed = score.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/** Planner game state; `ended` is true only when the source says so. */
export function gameFromState(
	state: SportsEventState | null,
	observedAtMs: number,
	lifecycle?: {
		readonly lifecyclePhase?: MarketMakerGameLifecyclePhase;
		readonly requiresLivePeriod?: boolean;
		readonly openingLive?: boolean;
	},
	scoreChangedAtMs?: number | null,
): MarketMakerGameState | null {
	if (state === null) return null;
	const startedAtMs =
		state.startedAt === null ? Number.NaN : Date.parse(state.startedAt);
	const score = normalizeScore(state.score);
	const validScoreChangedAtMs =
		typeof scoreChangedAtMs === "number" && Number.isFinite(scoreChangedAtMs)
			? scoreChangedAtMs
			: null;
	return {
		startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
		ended: state.ended === true,
		...(state.ended === false ? { endedConfirmed: true } : {}),
		...(lifecycle?.lifecyclePhase !== undefined
			? { lifecyclePhase: lifecycle.lifecyclePhase }
			: {}),
		...(lifecycle?.requiresLivePeriod !== undefined
			? { requiresLivePeriod: lifecycle.requiresLivePeriod }
			: {}),
		...(lifecycle?.openingLive !== undefined
			? { openingLive: lifecycle.openingLive }
			: {}),
		period: state.period,
		...(score !== null ? { score } : {}),
		...(validScoreChangedAtMs !== null
			? { scoreChangedAtMs: validScoreChangedAtMs }
			: {}),
		observedAtMs,
	};
}

/** Pure: an NBA game market still accepting orders whose game is live now. */
function isLiveNbaMarket(game: MarketMakerGameMarket, nowMs: number): boolean {
	if (!game.eventSlug?.startsWith("nba-")) return false;
	return isLiveMarket(game, nowMs);
}

/**
 * Pure: a market still accepting orders whose game is live now (started,
 * or confirmed non-ended early LIVE / normalized live phase, not ended), any sport.
 */
function isLiveMarket(game: MarketMakerGameMarket, nowMs: number): boolean {
	if (game.acceptingOrders !== true || game.closed === true) return false;
	if (game.lifecyclePhase === "terminal") return false;
	const startedAtMs = Date.parse(game.state?.startedAt ?? "");
	const period = game.state?.period?.trim().toUpperCase() ?? null;
	const confirmedNotEnded = game.state?.ended === false;
	return (
		Number.isFinite(startedAtMs) &&
		(startedAtMs <= nowMs ||
			isMarketMakerEarlyLive(period, confirmedNotEnded, game.lifecyclePhase)) &&
		!(period !== null && MARKET_MAKER_NOT_STARTED_PERIODS.has(period)) &&
		game.state?.ended !== true &&
		(game.requiresLivePeriod !== true ||
			(game.lifecyclePhase === "live" && confirmedNotEnded))
	);
}

/** Gamma's `sportsMarketType` for a game's over/under line. */
export const MARKET_MAKER_TOTALS_MARKET_TYPE = "totals";

/**
 * Pure (task.1791071078, the broad canary): every live NBA game's moneyline
 * and its highest-volume total line, two markets per game. Games rank by
 * their moneyline's traded volume, highest first (a game with no moneyline
 * listed ranks by its total), ties by earliest start, then event slug; within
 * a game the moneyline comes first. Total lines tie on volume by condition id.
 * The lane's slate fills its free slots from the head of this list, so when
 * the slate binds the busiest games quote.
 */
export function listLiveNbaMoneylinesAndTotals(
	games: readonly MarketMakerGameMarket[],
	nowMs: number,
): readonly MarketMakerGameMarket[] {
	const byEvent = new Map<
		string,
		{
			moneyline: MarketMakerGameMarket | null;
			total: MarketMakerGameMarket | null;
		}
	>();
	const volume = (game: MarketMakerGameMarket | null) =>
		game?.volumeUsd ?? Number.NEGATIVE_INFINITY;
	for (const game of games) {
		const kind = game.sportsMarketType;
		if (kind !== "moneyline" && kind !== MARKET_MAKER_TOTALS_MARKET_TYPE) {
			continue;
		}
		if (!isLiveNbaMarket(game, nowMs)) continue;
		const event = game.eventSlug as string;
		const entry = byEvent.get(event) ?? { moneyline: null, total: null };
		if (kind === "moneyline") {
			if (
				entry.moneyline === null ||
				game.conditionId < entry.moneyline.conditionId
			) {
				entry.moneyline = game;
			}
		} else if (
			entry.total === null ||
			volume(game) > volume(entry.total) ||
			(volume(game) === volume(entry.total) &&
				game.conditionId < entry.total.conditionId)
		) {
			entry.total = game;
		}
		byEvent.set(event, entry);
	}
	const ranked = [...byEvent.entries()].map(([event, entry]) => {
		const lead = (entry.moneyline ?? entry.total) as MarketMakerGameMarket;
		return {
			event,
			entry,
			volume: volume(lead),
			startedAtMs: Date.parse(lead.state?.startedAt ?? ""),
		};
	});
	ranked.sort((a, b) =>
		a.volume !== b.volume
			? b.volume - a.volume
			: a.startedAtMs !== b.startedAtMs
				? a.startedAtMs - b.startedAtMs
				: a.event < b.event
					? -1
					: 1,
	);
	return ranked.flatMap(({ entry }) =>
		[entry.moneyline, entry.total].filter(
			(game): game is MarketMakerGameMarket => game !== null,
		),
	);
}

/** The standard quote tick size eligible across market-maker feeds (0.001 tick markets excluded). */
export const MARKET_MAKER_STANDARD_TICK = 0.01;

/** Pure: a soccer "team wins" market: a moneyline that is not the draw. */
function isSoccerTeamWin(game: MarketMakerGameMarket): boolean {
	return (
		game.sportsMarketType === "moneyline" &&
		!(game.marketSlug ?? "").endsWith("-draw")
	);
}

/**
 * Pure (task.1791071078, legacy canary selector): every live
 * soccer "team wins" moneyline (never the draw) and each live game's
 * highest-volume spread line, tick 0.01 only, with normalized live phase and
 * `ended: false`, highest market volume first, ties by condition id.
 */
export function listLiveSoccerTeamWinsAndSpreads(
	games: readonly MarketMakerGameMarket[],
	nowMs: number,
): readonly MarketMakerGameMarket[] {
	const volume = (game: MarketMakerGameMarket) =>
		game.volumeUsd ?? Number.NEGATIVE_INFINITY;
	const byVolume = (a: MarketMakerGameMarket, b: MarketMakerGameMarket) =>
		volume(a) !== volume(b)
			? volume(b) - volume(a)
			: a.conditionId < b.conditionId
				? -1
				: 1;
	const eligible = games.filter(
		(game) =>
			game.sportTag?.trim().toLowerCase() === "soccer" &&
			game.tickSize === MARKET_MAKER_STANDARD_TICK &&
			game.eventSlug !== null &&
			game.state?.ended === false &&
			(game.requiresLivePeriod !== true || game.lifecyclePhase === "live") &&
			isLiveMarket(game, nowMs),
	);
	const teamWins = eligible.filter(isSoccerTeamWin);
	const busiestSpread = new Map<string, MarketMakerGameMarket>();
	for (const game of eligible) {
		if (game.sportsMarketType !== "spreads") continue;
		const event = game.eventSlug as string;
		const best = busiestSpread.get(event);
		if (best === undefined || byVolume(game, best) < 0) {
			busiestSpread.set(event, game);
		}
	}
	const seen = new Set<string>();
	return [...teamWins, ...busiestSpread.values()]
		.sort(byVolume)
		.filter(
			(game) => !seen.has(game.conditionId) && seen.add(game.conditionId),
		);
}

/** Why the universe dropped a listed market (task.1791071081). */
export type MarketMakerUniverseExclusion =
	| "duplicate"
	| "closed"
	| "not_accepting_orders"
	| "no_game_state"
	| "ended"
	| "no_live_feed"
	| "pre_game"
	| "no_live_period"
	| "tick_not_001"
	| "unsupported_shape"
	| "soccer_draw"
	| "no_book"
	| "secondary_line";

export interface MarketMakerUniverseExcluded {
	readonly conditionId: string;
	readonly eventSlug: string | null;
	readonly marketType: string | null;
	readonly reason: MarketMakerUniverseExclusion;
}

export interface MarketMakerUniverse {
	/** Eligible live markets, by condition id. */
	readonly eligible: readonly MarketRankInput[];
	/** Every other listed market with its reason, by condition id. */
	readonly excluded: readonly MarketMakerUniverseExcluded[];
}

/** Game lines of which each event quotes only its busiest (by volume). */
const ONE_LINE_PER_EVENT_TYPES: ReadonlySet<string> = new Set([
	"spreads",
	MARKET_MAKER_TOTALS_MARKET_TYPE,
]);

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Pure (task.1791071081): the ranked universe. Every listed market is either
 * eligible or excluded with one reason, checked in this order: `duplicate`
 * (a condition listed twice keeps the period-gated/tagged row), `closed`,
 * `not_accepting_orders`, `no_game_state`, `ended`, `no_live_feed` (both stages:
 * adapter confirmed closed past events carry no live/ended/score/period
 * telemetry), `pre_game` (live stage
 * only: start in the future or a not-started period), `no_live_period` (live
 * stage only: period-gated markets without normalized `live` + `ended: false`),
 * `tick_not_001`, `unsupported_shape` (not exactly two outcome tokens),
 * `soccer_draw` (the draw of a 3-way, any moneyline whose slug ends in
 * `-draw`), `no_book` (no two-sided top of book), `secondary_line` (a spread
 * or total line other than its event's busiest). Neg-risk markets are eligible
 * like binary ones. Output order is by condition id.
 */
export function buildMarketMakerUniverse(
	games: readonly MarketMakerGameMarket[],
	nowMs: number,
	options?: { readonly admissionStage?: MarketAdmissionStage },
): MarketMakerUniverse {
	const stage: MarketAdmissionStage = options?.admissionStage ?? "live";
	const excluded: MarketMakerUniverseExcluded[] = [];
	const exclude = (
		game: MarketMakerGameMarket,
		reason: MarketMakerUniverseExclusion,
	) =>
		excluded.push({
			conditionId: game.conditionId,
			eventSlug: game.eventSlug,
			marketType: game.sportsMarketType,
			reason,
		});
	const ordered = [...games].sort(
		(a, b) =>
			compareIds(a.conditionId, b.conditionId) ||
			Number(b.requiresLivePeriod === true) -
				Number(a.requiresLivePeriod === true) ||
			Number((b.sportTag ?? null) !== null) -
				Number((a.sportTag ?? null) !== null) ||
			compareIds(JSON.stringify(a), JSON.stringify(b)),
	);
	const seen = new Set<string>();
	const live: MarketMakerGameMarket[] = [];
	for (const game of ordered) {
		if (seen.has(game.conditionId)) {
			exclude(game, "duplicate");
			continue;
		}
		seen.add(game.conditionId);
		const period = game.state?.period?.trim().toUpperCase() ?? null;
		const startedAtMs = Date.parse(game.state?.startedAt ?? "");
		if (game.closed === true) exclude(game, "closed");
		else if (game.acceptingOrders !== true)
			exclude(game, "not_accepting_orders");
		else if (game.state === null || game.eventSlug === null)
			exclude(game, "no_game_state");
		else if (game.state.ended === true || game.lifecyclePhase === "terminal")
			exclude(game, "ended");
		else if (game.lifecycleFeed === "none") exclude(game, "no_live_feed");
		else if (
			stage === "live" &&
			(!Number.isFinite(startedAtMs) ||
				(startedAtMs > nowMs &&
					!isMarketMakerEarlyLive(
						period,
						game.state.ended === false,
						game.lifecyclePhase,
					)) ||
				(period !== null && MARKET_MAKER_NOT_STARTED_PERIODS.has(period)))
		)
			exclude(game, "pre_game");
		else if (
			stage === "live" &&
			game.requiresLivePeriod === true &&
			(game.lifecyclePhase !== "live" || game.state.ended !== false)
		)
			exclude(game, "no_live_period");
		else if (game.tickSize !== MARKET_MAKER_STANDARD_TICK)
			exclude(game, "tick_not_001");
		else if (game.outcomeCount !== 2) exclude(game, "unsupported_shape");
		else if (
			game.sportsMarketType === "moneyline" &&
			(game.marketSlug ?? "").endsWith("-draw")
		)
			exclude(game, "soccer_draw");
		else if (
			typeof game.bestBid !== "number" ||
			typeof game.bestAsk !== "number" ||
			!(game.bestBid > 0 && game.bestAsk > game.bestBid && game.bestAsk < 1)
		)
			exclude(game, "no_book");
		else live.push(game);
	}
	const volume = (game: MarketMakerGameMarket) =>
		game.volumeUsd ?? Number.NEGATIVE_INFINITY;
	const busiest = new Map<string, MarketMakerGameMarket>();
	for (const game of live) {
		const type = game.sportsMarketType ?? "";
		if (!ONE_LINE_PER_EVENT_TYPES.has(type)) continue;
		const key = `${game.eventSlug}|${type}`;
		const best = busiest.get(key);
		if (
			best === undefined ||
			volume(game) > volume(best) ||
			(volume(game) === volume(best) &&
				compareIds(game.conditionId, best.conditionId) < 0)
		) {
			busiest.set(key, game);
		}
	}
	const eligible: MarketRankInput[] = [];
	for (const game of live) {
		const type = game.sportsMarketType ?? "";
		if (
			ONE_LINE_PER_EVENT_TYPES.has(type) &&
			busiest.get(`${game.eventSlug}|${type}`) !== game
		) {
			exclude(game, "secondary_line");
			continue;
		}
		const eventSlug = game.eventSlug as string;
		eligible.push({
			conditionId: game.conditionId,
			eventSlug,
			sport: game.sportTag ?? eventSlug.split("-")[0] ?? "unknown",
			marketType: type,
			negRisk: game.negRisk === true,
			volumeUsd: game.volumeUsd ?? null,
			bestBid: game.bestBid ?? null,
			bestAsk: game.bestAsk ?? null,
			liquidityUsd: game.liquidityUsd ?? null,
			startedAtMs: Date.parse(game.state?.startedAt ?? ""),
		});
	}
	excluded.sort(
		(a, b) =>
			compareIds(a.conditionId, b.conditionId) ||
			compareIds(a.reason, b.reason),
	);
	return { eligible, excluded };
}

/**
 * Pure: the canary's admission order: live soccer team-wins and spreads
 * first, then live NBA moneylines and totals (each list in its own order).
 */
export function listLiveCanaryMarkets(
	games: readonly MarketMakerGameMarket[],
	nowMs: number,
): readonly MarketMakerGameMarket[] {
	return [
		...listLiveSoccerTeamWinsAndSpreads(games, nowMs),
		...listLiveNbaMoneylinesAndTotals(
			games.filter((game) => game.sportTag !== "soccer"),
			nowMs,
		),
	];
}

/**
 * Pure: every live NBA moneyline still accepting orders, earliest start first,
 * ties by condition id. NBA is the event slug prefix `nba-`; live as the
 * planner defines it (started, period not `NS`, not ended). The lane's slate
 * fills its free slots from the head of this list.
 */
export function listLiveNbaMoneylines(
	games: readonly MarketMakerGameMarket[],
	nowMs: number,
): readonly MarketMakerGameMarket[] {
	const live = games
		.filter(
			(game) =>
				game.sportsMarketType === "moneyline" && isLiveNbaMarket(game, nowMs),
		)
		.map((game) => ({
			game,
			startedAtMs: Date.parse(game.state?.startedAt ?? ""),
		}));
	live.sort((a, b) =>
		a.startedAtMs !== b.startedAtMs
			? a.startedAtMs - b.startedAtMs
			: a.game.conditionId < b.game.conditionId
				? -1
				: 1,
	);
	return live.map((entry) => entry.game);
}

/** Pure: the head of `listLiveNbaMoneylines`, or null when no game is live. */
export function selectLiveNbaMoneyline(
	games: readonly MarketMakerGameMarket[],
	nowMs: number,
): MarketMakerGameMarket | null {
	return listLiveNbaMoneylines(games, nowMs)[0] ?? null;
}

/** The quoting rule a metadata read carries, without its read stamp. */
function ruleKey(meta: MarketMakerTokenMetadata | null): string {
	if (meta === null) return "unavailable";
	const { observedAtMs: _observedAtMs, ...rule } = meta;
	return JSON.stringify(rule);
}

export interface MarketMakerFactsFeedDeps {
	readonly assignment: MarketMakerAssignment;
	readonly books: MarketMakerBookSource;
	readonly readMetadata: MarketMakerMetadataReader;
	readonly readGame: (
		conditionId: string,
		/** bug.5316: called when this read joined another lane's request for the same condition. */
		onJoin?: () => void,
	) => Promise<SportsEventState | MarketMakerGameMarket | null>;
	readonly wallNow: () => number;
	readonly logger: LoggerPort;
	readonly metadataRefreshMs?: number;
	readonly gameRefreshMs?: number;
	readonly setInterval?: typeof globalThis.setInterval;
	readonly clearInterval?: typeof globalThis.clearInterval;
	readonly setTimeout?: typeof globalThis.setTimeout;
	readonly clearTimeout?: typeof globalThis.clearTimeout;
	/** bug.5253 — receives one record per per-game read; absent records nothing. Never changes a read. */
	readonly gameReadStats?: Pick<GameReadStats, "record">;
	/** Optional telemetry tags for shadow-only observations (task.1791071296). */
	readonly lane?: string;
	readonly mode?: "paper" | "live";
	/** Optional external fair-value port attached strictly for opt-in engines (`task.1791071406`). */
	readonly externalFair?: {
		readonly port: MarketMakerExternalFairPort;
		readonly market: MarketMakerExternalFairMarketInfo | null;
	};
}

export const MARKET_MAKER_FEED_DEFAULTS = Object.freeze({
	metadataRefreshMs: 30_000,
	gameRefreshMs: 10_000,
});

/**
 * Pure: the longest gap between two good per-game reads the lane accepts: the
 * polls held plus 2, capped at 60 s (bug.5275). The assignment guard's fed
 * marks use it with no held polls (bug.5289), so the two never disagree.
 */
export function marketMakerGameGapLimitMs(input: {
	readonly gameRefreshMs?: number | undefined;
	readonly missedPollsHeld: number;
}): number {
	return Math.min(
		60_000,
		(2 + input.missedPollsHeld) *
			(input.gameRefreshMs ?? MARKET_MAKER_FEED_DEFAULTS.gameRefreshMs),
	);
}

export interface MarketMakerFactsFeedHandle extends MarketMakerFactsFeed {
	subscribeMetadata?(onObservation: () => void): () => void;
	readonly gameGapLimitMs?: number;
	subscribeGame?(onObservation: () => void): () => void;
	gameObservation?(): {
		readonly market: MarketMakerGameMarket | null;
		readonly observedAtMs: number;
		readonly sequence?: number;
	} | null;
	/** Run both polls once now; resolves when both reads settle. */
	refresh(): Promise<void>;
	bookQuality(): Readonly<Record<string, string | null>>;
}

/**
 * bug.5253 — the poll phase of one game feed, in `[0, periodMs)`. Every lane of a
 * process creates its feeds together, so on one shared period they all poll Gamma in
 * the same second (about 100 reads at once on preview). A fixed phase per
 * (account, condition) spreads those reads across the period. Same value on every
 * environment; it moves when a feed first polls, never how often.
 */
export function gamePollPhaseMs(conditionId: string, periodMs: number): number {
	if (!(periodMs > 0)) return 0;
	let hash = 0x811c9dc5;
	for (const char of conditionId) {
		hash ^= char.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash % Math.floor(periodMs);
}

export type StreamingFeatureFeedKind = "sports" | "rewards";

export interface StreamingFeatureTelemetryEmitter {
	observe(
		tokenId: string,
		snapshot: StreamingFeatureSnapshot,
		nowMs: number,
	): void;
}

const STREAMING_FEATURE_LOG_EVERY_MS = 60_000;

/**
 * Bounded observability emitter for `StreamingFeatureEngine` (story.5071).
 * Logs at most one summary line per `(conditionId, tokenId)` per 60s plus
 * first `warmed_up` / first `last_trade` transitions. Never throws or alters quotes.
 */
export function createStreamingFeatureTelemetryEmitter(deps: {
	readonly logger: LoggerPort;
	readonly feedKind: StreamingFeatureFeedKind;
	readonly billingAccountId: string;
	readonly conditionId: string;
	readonly lane?: string | undefined;
	readonly mode?: string | undefined;
	readonly intervalMs?: number | undefined;
}): StreamingFeatureTelemetryEmitter {
	const intervalMs = deps.intervalMs ?? STREAMING_FEATURE_LOG_EVERY_MS;
	const stateByToken = new Map<
		string,
		{
			lastEmitMs: number | null;
			sawWarmedUp: boolean;
			sawTrade: boolean;
		}
	>();
	return {
		observe(tokenId, snap, nowMs) {
			try {
				if (snap.mid === null && snap.lastTradePrice === null) return;
				const prev = stateByToken.get(tokenId) ?? {
					lastEmitMs: null,
					sawWarmedUp: false,
					sawTrade: false,
				};
				const hasTrade = snap.lastTradePrice !== null;
				const warmupTransition = snap.warmedUp && !prev.sawWarmedUp;
				const tradeTransition = hasTrade && !prev.sawTrade;
				const periodicDue =
					prev.lastEmitMs === null || nowMs - prev.lastEmitMs >= intervalMs;
				if (!warmupTransition && !tradeTransition && !periodicDue) return;
				stateByToken.set(tokenId, {
					lastEmitMs: nowMs,
					sawWarmedUp: prev.sawWarmedUp || snap.warmedUp,
					sawTrade: prev.sawTrade || hasTrade,
				});
				deps.logger.info(
					{
						event: EVENT_NAMES.POLY_MARKET_MAKER_STREAMING_FEATURES,
						feed_kind: deps.feedKind,
						billing_account_id: deps.billingAccountId,
						...(deps.lane ? { lane: deps.lane } : {}),
						...(deps.mode ? { mode: deps.mode } : {}),
						condition_id: deps.conditionId,
						token_id: tokenId,
						sample_count: snap.sampleCount,
						span_ms: snap.spanMs,
						warmed_up: snap.warmedUp,
						mid: snap.mid,
						spread_cents: snap.spreadCents,
						micro_price: snap.microPrice,
						obi_l1: snap.obiL1,
						obi_l5: snap.obiL5,
						obi_l5_levels: snap.obiL5Levels,
						bid_depth_2c: snap.bidDepthWithin2c,
						ask_depth_2c: snap.askDepthWithin2c,
						depth_imbalance_2c: snap.depthImbalance2c,
						ofi_1s: snap.ofi1s,
						ofi_5s: snap.ofi5s,
						ofi_30s: snap.ofi30s,
						rv: snap.rv,
						bv: snap.bv,
						jump_ratio: snap.jumpRatio,
						hawkes_lambda: snap.hawkesLambda,
						pin_gamma: snap.pinGamma,
						has_last_trade: hasTrade,
						last_trade_price: snap.lastTradePrice,
						last_trade_side: snap.lastTradeSide,
					},
					"streaming microstructure features snapshot",
				);
			} catch {
				// Pure observability: never throws or mutates feed state.
			}
		},
	};
}

export function createMarketMakerFactsFeed(
	deps: MarketMakerFactsFeedDeps,
): MarketMakerFactsFeedHandle {
	const { assignment } = deps;
	const tokenIds = assignment.tokens.map((token) => token.tokenId);
	const scheduleInterval = deps.setInterval ?? globalThis.setInterval;
	const cancelInterval = deps.clearInterval ?? globalThis.clearInterval;
	const log = deps.logger.child({
		component: "market-maker-facts-feed",
		condition_id: assignment.conditionId,
	});
	const books = new Map<string, MarketMakerBookUpdate>();
	const bookHistories = new Map<string, MarketMakerBookFrame[]>();
	const MAX_BOOK_HISTORY_FRAMES = 512;
	const streamTicks = new Map<string, number>();
	const shadowDepthCollapse = createShadowDepthCollapseDetector(tokenIds);
	const initialEndDateRaw = deps.externalFair?.market?.endDate ?? null;
	const initialEndDateMs =
		initialEndDateRaw !== null && Number.isFinite(Date.parse(initialEndDateRaw))
			? Date.parse(initialEndDateRaw)
			: null;
	const featureEngines = new Map<string, StreamingFeatureEngine>(
		tokenIds.map((id) => [
			id,
			createStreamingFeatureEngine({ endDateMs: initialEndDateMs }),
		]),
	);
	const featureTelemetry = createStreamingFeatureTelemetryEmitter({
		logger: log,
		feedKind: "sports",
		billingAccountId: assignment.billingAccountId,
		conditionId: assignment.conditionId,
		lane: deps.lane,
		mode: deps.mode,
	});
	const metadata = new Map<string, MarketMakerTokenMetadata | null>();
	let game: MarketMakerGameState | null = null;
	let gameSignature: string | null = null;
	let lastScore: string | null = null;
	let lastScoreChangedAtMs: number | null = null;
	let observation: {
		market: MarketMakerGameMarket | null;
		observedAtMs: number;
		sequence: number;
	} | null = null;
	let gameReadSequence = 0;
	const gameRefreshMs =
		deps.gameRefreshMs ?? MARKET_MAKER_FEED_DEFAULTS.gameRefreshMs;
	// bug.5275: how many failed polls in a row keep the last good game read. Only 0
	// or 1; absent or any stored value other than 1 reads as 0 (today's behaviour).
	const missedPollsHeld =
		(assignment.config as { gameMissedPollsHeld?: unknown })
			.gameMissedPollsHeld === 1
			? 1
			: 0;
	const listeners = new Set<(observedAtMs: number) => void>();
	const gameListeners = new Set<() => void>();
	const metadataListeners = new Set<() => void>();
	let stopped = false;

	const notify = (observedAtMs: number) => {
		for (const listener of listeners) listener(observedAtMs);
	};

	const stripBidDepth = (history: MarketMakerBookFrame[]): void => {
		for (let i = 0; i < history.length; i++) {
			const frame = history[i] as MarketMakerBookFrame;
			if (frame.bidDepthWithin2c !== undefined) {
				history[i] = {
					bestBid: frame.bestBid,
					bestAsk: frame.bestAsk,
					observedAtMs: frame.observedAtMs,
				};
			}
		}
	};

	const unsubscribeBooks = deps.books.subscribe(tokenIds, (update) => {
		if (stopped || !tokenIds.includes(update.tokenId)) return;
		books.set(update.tokenId, update);
		const validBook =
			update.book !== null &&
			update.book.bestBid !== null &&
			update.book.bestAsk !== null &&
			Number.isFinite(update.book.bestBid) &&
			Number.isFinite(update.book.bestAsk) &&
			Number.isFinite(update.observedAtMs);
		if (validBook && update.book !== null) {
			const history = bookHistories.get(update.tokenId) ?? [];
			const last = history[history.length - 1];
			if (last !== undefined && update.observedAtMs < last.observedAtMs) {
				stripBidDepth(history);
			}
			const validDepth =
				typeof update.bidDepthWithin2c === "number" &&
				Number.isFinite(update.bidDepthWithin2c) &&
				update.bidDepthWithin2c >= 0;
			if (!validDepth) {
				stripBidDepth(history);
			}
			history.push({
				bestBid: update.book.bestBid as number,
				bestAsk: update.book.bestAsk as number,
				observedAtMs: update.observedAtMs,
				...(validDepth
					? { bidDepthWithin2c: update.bidDepthWithin2c as number }
					: {}),
			});
			const cutoffMs = update.observedAtMs - MARKET_MAKER_BOOK_WINDOW_MS;
			while (
				history.length > 0 &&
				(history[0] as MarketMakerBookFrame).observedAtMs < cutoffMs
			) {
				history.shift();
			}
			if (history.length > MAX_BOOK_HISTORY_FRAMES) {
				history.splice(0, history.length - MAX_BOOK_HISTORY_FRAMES);
			}
			bookHistories.set(update.tokenId, history);
		} else {
			const existing = bookHistories.get(update.tokenId);
			if (existing) stripBidDepth(existing);
		}
		const engine = featureEngines.get(update.tokenId);
		if (engine) {
			const snap =
				validBook && update.book !== null
					? engine.observeBook(
							{
								observedAtMs: update.observedAtMs,
								bestBid: update.book.bestBid as number,
								bestBidShares: update.book.bestBidShares ?? 0,
								bestAsk: update.book.bestAsk as number,
								bestAskShares: update.book.bestAskShares ?? 0,
								bidDepthWithin2c: update.bidDepthWithin2c ?? null,
								askDepthWithin2c: update.askDepthWithin2c ?? null,
								topBids: update.topBids ?? null,
								topAsks: update.topAsks ?? null,
							},
							update.observedAtMs,
						)
					: engine.observeBook(null, update.observedAtMs);
			featureTelemetry.observe(update.tokenId, snap, update.observedAtMs);
		}
		if (update.tickSize !== null)
			streamTicks.set(update.tokenId, update.tickSize);
		try {
			const hit = shadowDepthCollapse.observe(update);
			if (hit !== null) {
				log.info(
					{
						event: EVENT_NAMES.POLY_MARKET_MAKER_SHADOW_DEPTH_COLLAPSE,
						billing_account_id: assignment.billingAccountId,
						...(deps.lane ? { lane: deps.lane } : {}),
						...(deps.mode ? { mode: deps.mode } : {}),
						...hit,
						tick_size_a: streamTicks.get(hit.token_a) ?? null,
						tick_size_b: streamTicks.get(hit.token_b) ?? null,
					},
					"shadow dual-side 2c bid depth collapse detected",
				);
			}
		} catch {
			// Pure shadow observability: never throws or mutates feed state/notify.
		}
		notify(update.observedAtMs);
	});

	const unsubscribeTrades = deps.books.subscribeTrades
		? deps.books.subscribeTrades(tokenIds, (trade) => {
				if (stopped) return;
				const engine = featureEngines.get(trade.tokenId);
				if (!engine) return;
				engine.observeTrade({
					observedAtMs: trade.observedAtMs,
					price: trade.price,
					size: trade.size,
					side: trade.side,
				});
				featureTelemetry.observe(
					trade.tokenId,
					engine.snapshot(trade.observedAtMs),
					trade.observedAtMs,
				);
			})
		: null;

	const syncExternalFairToEngines = (
		fair: MarketMakerExternalFairFact | null,
	): void => {
		for (let i = 0; i < tokenIds.length; i++) {
			const engine = featureEngines.get(tokenIds[i] as string);
			if (!engine) continue;
			if (fair === null) {
				engine.observeExternalFair(null);
			} else {
				engine.observeExternalFair({
					observedAtMs: fair.observedAtMs,
					pStar: i === 0 ? fair.pStar : 1 - fair.pStar,
				});
			}
		}
	};

	let externalFairSub: ReturnType<
		NonNullable<typeof deps.externalFair>["port"]["register"]
	> | null = null;
	externalFairSub = deps.externalFair
		? deps.externalFair.port.register(
				assignment.conditionId,
				deps.externalFair.market,
				(observedAtMs) => {
					if (stopped) return;
					syncExternalFairToEngines(externalFairSub?.current() ?? null);
					notify(observedAtMs);
				},
			)
		: null;

	async function refreshMetadata(): Promise<void> {
		let changed = false;
		for (const tokenId of tokenIds) {
			try {
				const read = await deps.readMetadata(assignment.conditionId, tokenId);
				const before = ruleKey(metadata.get(tokenId) ?? null);
				metadata.set(tokenId, read);
				if (ruleKey(read) !== before) changed = true;
			} catch {
				// Keep the last read; the planner blocks once it is 10 minutes old.
			}
		}
		if (changed && !stopped) notify(deps.wallNow());
		if (!stopped) for (const listener of metadataListeners) listener();
	}

	async function refreshGame(kind: GameReadKind = "poll"): Promise<void> {
		const sequence = ++gameReadSequence;
		const startedAtMs = deps.wallNow();
		// One record per read. Observability never reaches the read: a recorder or
		// classifier error is dropped.
		let recorded = false;
		let joined = false;
		const recordRead = (
			failureOf: () => GameReadFailure | null,
			hold?: GameReadHold,
		) => {
			if (recorded) return;
			recorded = true;
			try {
				deps.gameReadStats?.record({
					billingAccountId: assignment.billingAccountId,
					conditionId: assignment.conditionId,
					startedAtMs,
					durationMs: Math.max(0, deps.wallNow() - startedAtMs),
					kind,
					failure: failureOf(),
					...(joined ? { joined } : {}),
					...(hold ? { hold } : {}),
				});
			} catch {
				// dropped on purpose
			}
		};
		try {
			let read: Awaited<ReturnType<typeof deps.readGame>>;
			try {
				read = await deps.readGame(assignment.conditionId, () => {
					joined = true;
				});
			} catch (error) {
				// bug.5275: only a rejected read can be held, and only when the poll just
				// before it left a good observation (a null, a dropped superseded poll or
				// an earlier hold in between means no hold). At count 0 nothing changes:
				// the poll is only recorded as one the hold would have covered.
				const prior = observation;
				const holdable =
					!stopped &&
					sequence === gameReadSequence &&
					prior !== null &&
					prior.market !== null &&
					prior.sequence === sequence - 1;
				const hold: GameReadHold | undefined = holdable
					? missedPollsHeld === 1
						? "held"
						: "would_hold"
					: undefined;
				recordRead(() => classifyGameReadFailure(error), hold);
				if (hold === "held") return;
				throw error;
			}
			recordRead(() => null);
			if (stopped || sequence !== gameReadSequence) return;
			const observedAtMs = deps.wallNow();
			const market = read !== null && "conditionId" in read ? read : null;
			const state = market ? market.state : (read as SportsEventState | null);
			const periodGateDowngraded =
				assignment.requiresLivePeriod === true &&
				market?.requiresLivePeriod === false;
			const requiresLivePeriod =
				assignment.requiresLivePeriod === true
					? true
					: (market?.requiresLivePeriod ?? assignment.requiresLivePeriod);
			const lifecyclePhase = periodGateDowngraded
				? undefined
				: market?.lifecyclePhase;
			const openingLive = periodGateDowngraded
				? undefined
				: market?.openingLive;
			const lifecycle =
				lifecyclePhase !== undefined ||
				requiresLivePeriod !== undefined ||
				openingLive !== undefined
					? {
							...(lifecyclePhase !== undefined ? { lifecyclePhase } : {}),
							...(requiresLivePeriod !== undefined
								? { requiresLivePeriod }
								: {}),
							...(openingLive !== undefined ? { openingLive } : {}),
						}
					: undefined;
			observation = { market, observedAtMs, sequence };
			const nextScore = normalizeScore(state?.score);
			if (nextScore !== null) {
				if (lastScore !== null && nextScore !== lastScore) {
					lastScoreChangedAtMs = observedAtMs;
				}
				lastScore = nextScore;
			}
			game = gameFromState(
				state,
				observedAtMs,
				lifecycle,
				lastScoreChangedAtMs,
			);
			const signature = JSON.stringify(
				game && {
					s: game.startedAtMs,
					e: game.ended,
					ec: game.endedConfirmed ?? false,
					p: game.period,
					lp: game.lifecyclePhase ?? null,
					rlp: game.requiresLivePeriod ?? null,
					ol: game.openingLive ?? null,
					sc: game.score ?? null,
				},
			);
			if (signature !== gameSignature) {
				gameSignature = signature;
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "game_state",
						started_at_ms: game?.startedAtMs ?? null,
						ended: game?.ended ?? null,
						ended_confirmed: game?.endedConfirmed ?? null,
						period: game?.period ?? null,
						score: game?.score ?? null,
						score_changed_at_ms: game?.scoreChangedAtMs ?? null,
					},
					"market-maker game state changed",
				);
				if (!stopped) notify(observedAtMs);
			}
			for (const listener of gameListeners) listener();
		} catch (error) {
			recordRead(() => classifyGameReadFailure(error));
			if (stopped || sequence !== gameReadSequence) return;
			observation = { market: null, observedAtMs: deps.wallNow(), sequence };
			for (const listener of gameListeners) listener();
		}
	}

	const metadataTimer = scheduleInterval(
		() => void refreshMetadata(),
		deps.metadataRefreshMs ?? MARKET_MAKER_FEED_DEFAULTS.metadataRefreshMs,
	);
	// The periodic game poll is anchored to the wall clock at a fixed per-feed phase
	// (see gamePollPhaseMs): one read at every instant t with t mod period = phase.
	// Each read arms the next from the intended instant, not from when the timer
	// fired, so a stalled event loop delays one read and never re-aligns feeds the
	// way a setTimeout(phase) followed by setInterval(period) would. A read missed by
	// a whole period is skipped, not replayed. The caller's explicit `refresh()` is
	// the read at creation, so the first gap is under one period and every later gap
	// is one period.
	const scheduleTimeout = deps.setTimeout ?? globalThis.setTimeout;
	const cancelTimeout = deps.clearTimeout ?? globalThis.clearTimeout;
	const pollPhaseMs = gamePollPhaseMs(assignment.conditionId, gameRefreshMs);
	/** The first instant after `nowMs` that is on this feed's phase. */
	const nextPollInstantAfter = (nowMs: number): number =>
		nowMs -
		((((nowMs - pollPhaseMs) % gameRefreshMs) + gameRefreshMs) %
			gameRefreshMs) +
		gameRefreshMs;
	let nextPollAtMs = nextPollInstantAfter(deps.wallNow());
	let gamePhaseTimer: ReturnType<typeof scheduleTimeout> | null = null;
	const armGamePoll = (): void => {
		gamePhaseTimer = scheduleTimeout(
			() => {
				if (stopped) return;
				void refreshGame();
				const firedAtMs = deps.wallNow();
				nextPollAtMs += gameRefreshMs;
				// Behind the clock (a stall of a period or more) or more than a period
				// plus a tenth ahead of it (the wall clock stepped back): re-snap onto
				// the phase. The tenth keeps a timer that fires a few ms early from
				// re-snapping onto the instant it just served. Known and accepted: a
				// stall that ends within a tenth of a period of the next phase instant
				// can leave two reads about a millisecond apart; there is no minimum-gap
				// guard (one cap layer), and a read is idempotent.
				if (
					nextPollAtMs <= firedAtMs ||
					nextPollAtMs - firedAtMs > gameRefreshMs + gameRefreshMs / 10
				) {
					nextPollAtMs = nextPollInstantAfter(firedAtMs);
				}
				armGamePoll();
			},
			Math.max(0, nextPollAtMs - deps.wallNow()),
		);
		(gamePhaseTimer as { unref?: () => void }).unref?.();
	};
	armGamePoll();
	(metadataTimer as { unref?: () => void }).unref?.();

	const latestBook = (tokenId: string): MarketMakerBookUpdate | null =>
		deps.books.current
			? deps.books.current(tokenId)
			: (books.get(tokenId) ?? null);

	return {
		subscribeMetadata(onObservation) {
			metadataListeners.add(onObservation);
			return () => metadataListeners.delete(onObservation);
		},
		// bug.5275 slice 2: the lane ends a session when two good reads are further apart
		// than this. Today that is 2 polls (a poll of slack), so one failed poll in
		// between leaves the next good read at 2 polls plus jitter, a few ms over, and the
		// held read is lost at the gap check. The hold counts polls, so the limit counts
		// them too: the polls held, plus the same 2. At 0 the value is exactly today's;
		// at 1 it is 3 polls, so a held poll cannot trip it. The cap is unchanged.
		gameGapLimitMs: marketMakerGameGapLimitMs({
			gameRefreshMs: deps.gameRefreshMs,
			missedPollsHeld,
		}),
		gameObservation: () => observation,
		subscribeGame(onObservation) {
			gameListeners.add(onObservation);
			return () => gameListeners.delete(onObservation);
		},
		current(): MarketMakerMarketFacts | null {
			const nowMs = deps.wallNow();
			const externalFair = externalFairSub
				? (externalFairSub.current() ?? null)
				: undefined;
			if (externalFairSub) {
				syncExternalFairToEngines(externalFair ?? null);
			}
			const endDateRaw =
				observation?.market?.endDate ??
				deps.externalFair?.market?.endDate ??
				null;
			const endDateMs =
				endDateRaw !== null && Number.isFinite(Date.parse(endDateRaw))
					? Date.parse(endDateRaw)
					: null;
			const streamingFeatures: Record<string, StreamingFeatureSnapshot> = {};
			for (const tokenId of tokenIds) {
				const engine = featureEngines.get(tokenId);
				if (engine) {
					engine.setEndDateMs(endDateMs);
					streamingFeatures[tokenId] = engine.snapshot(nowMs);
				}
			}
			return {
				conditionId: assignment.conditionId,
				tokens: assignment.tokens.map((token) => {
					const meta = metadata.get(token.tokenId) ?? null;
					const tick = streamTicks.get(token.tokenId);
					const update = latestBook(token.tokenId);
					const history = bookHistories.get(token.tokenId);
					return {
						tokenId: token.tokenId,
						outcome: token.outcome,
						book: update?.book ?? null,
						...(history && history.length > 0
							? { bookHistory: [...history] }
							: {}),
						metadata:
							meta === null
								? null
								: tick === undefined
									? meta
									: { ...meta, tickSize: tick },
					};
				}),
				game,
				...(externalFairSub ? { externalFair } : {}),
				streamingFeatures,
			};
		},
		subscribe(onChange) {
			listeners.add(onChange);
			return () => listeners.delete(onChange);
		},
		async refresh() {
			// Populate metadata first so the initial game observation sees full facts.
			await refreshMetadata();
			await refreshGame("initial");
		},
		bookQuality() {
			return Object.fromEntries(
				tokenIds.map((tokenId) => {
					const update = latestBook(tokenId);
					return [
						tokenId,
						update === null
							? "no_snapshot"
							: update.book === null
								? (update.unavailableReason ?? "unavailable")
								: null,
					];
				}),
			);
		},
		stop() {
			if (stopped) return;
			stopped = true;
			cancelInterval(metadataTimer);
			if (gamePhaseTimer !== null) cancelTimeout(gamePhaseTimer);
			unsubscribeBooks();
			unsubscribeTrades?.();
			externalFairSub?.stop();
			listeners.clear();
			gameListeners.clear();
			metadataListeners.clear();
		},
	};
}
