// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/rank-markets`
 * Purpose: The v0 market-ranking selector of `poly.market-maker.two-sided`
 *   (task.1791071081, story.5036): rank every eligible live sports market
 *   and say which ones the live slate quotes (top X), which it keeps or
 *   releases, and which the paper slate would quote next (Y).
 * Scope: Pure. No I/O, no clock, no randomness: the caller passes the
 *   universe snapshot, `nowMs` and the markets the live slate holds.
 * Invariants:
 *   - DETERMINISTIC — identical input yields identical output bytes, in any
 *     input order: inputs are de-duplicated and sorted, scores are rounded,
 *     and ties break by condition id.
 *   - PRIOR_IS_FROZEN — the league prior is a constant of this file, so the
 *     planner digest (the tree hash of this directory) covers it; changing a
 *     prior changes the digest and starts a new read.
 *   - TOP_X_AT_ADMISSION — a market is admitted only from the top X ranks.
 *   - HYSTERESIS — a held market keeps its slot until it ends (the lane's
 *     final watch) or until it ranks below X + 5 (or leaves the universe) on
 *     3 consecutive re-ranks; a re-rank inside the band resets its count.
 * Side-effects: none
 * Links: task.1791071081; the prior's source is the PR #460 evidence bundle
 *   at cb15730b71a5e08ffe93019dd3fa599b1c3cf917 (docs/research/rn1-90d-2026-12-12),
 *   https://poly.cognidao.org/knowledge/market-making-roadmap,
 *   https://poly.cognidao.org/knowledge/market-maker-pricing-engine
 * @public
 */

export const MARKET_RANKER_VERSION = "market-ranker/v0";

/** One eligible live market as the universe feed reports it. */
export interface MarketRankInput {
	readonly conditionId: string;
	readonly eventSlug: string;
	/** `soccer` (read under Gamma's soccer tag), else the event slug's league prefix (`nba`, ...). */
	readonly sport: string;
	/** Gamma `sportsMarketType`: `moneyline`, `spreads`, `totals`, ... */
	readonly marketType: string;
	readonly negRisk: boolean;
	/** Lifetime traded volume, USD; null when the list does not say. */
	readonly volumeUsd: number | null;
	/** Top of book of the market's first outcome (Gamma `bestBid` / `bestAsk`). */
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	/** Resting book liquidity, USD (Gamma `liquidityNum`); null when unknown. */
	readonly liquidityUsd: number | null;
	readonly startedAtMs: number;
}

export interface MarketRankerConfig {
	/**
	 * Cents per matched pair, by `sport:marketType`. Source: the PR #460
	 * evidence bundle at git cb15730b71a5e08ffe93019dd3fa599b1c3cf917
	 * (docs/research/rn1-90d-2026-12-12, task.1791071077): RN1's 90-day pair
	 * economics from Data API /v2/activity — soccer moneyline +6.43 c/pair,
	 * soccer spread +5.20, NBA total +1.63, NBA spread +0.38, NBA moneyline
	 * −0.64. Caveat from the same bundle: these are matched-pair margins; no
	 * cell passes t >= 3 on per-market net return once unmatched and one-sided
	 * legs count (NBA total nets −25K), so the prior orders markets, it does
	 * not claim an edge.
	 */
	readonly leaguePriorCents: Readonly<Record<string, number>>;
	/** A sport and type with no measured prior ranks under every measured one. */
	readonly unmeasuredPriorCents: number;
	/** Score per decade of traded volume (USD). */
	readonly volumePerDecade: number;
	/** Score per decade of book liquidity (USD). */
	readonly liquidityPerDecade: number;
	/** Spreads up to this many cents cost nothing. */
	readonly freeSpreadCents: number;
	/** Score lost per cent of spread above `freeSpreadCents`. */
	readonly spreadPenaltyPerCent: number;
	/** Score lost when the top of book is unknown. */
	readonly unknownSpreadPenalty: number;
	/** Score at a full horizon of minutes remaining; linear below it. */
	readonly minutesRemainingWeight: number;
	readonly minutesHorizon: number;
	/** Expected wall minutes from start to final, by sport; `default` for others. */
	readonly expectedGameMinutes: Readonly<Record<string, number>>;
	/** Score added for a neg-risk market (0 in v0: logged, not weighed). */
	readonly negRiskWeight: number;
	/** A held market may rank this far below X before it takes a strike. */
	readonly hysteresisRanks: number;
	/** Consecutive strikes that release a held market. */
	readonly hysteresisStrikes: number;
}

/**
 * The frozen v0 config; the planner digest covers every byte of it. League
 * priors: PR #460 evidence bundle at cb15730b71a5e08ffe93019dd3fa599b1c3cf917
 * (docs/research/rn1-90d-2026-12-12, task.1791071077); see `leaguePriorCents`.
 */
export const MARKET_RANKER_CONFIG: MarketRankerConfig = Object.freeze({
	leaguePriorCents: Object.freeze({
		"soccer:moneyline": 6.43,
		"soccer:spreads": 5.2,
		"nba:totals": 1.63,
		"nba:spreads": 0.38,
		"nba:moneyline": -0.64,
	}),
	unmeasuredPriorCents: -1,
	volumePerDecade: 0.5,
	liquidityPerDecade: 0.25,
	freeSpreadCents: 1,
	spreadPenaltyPerCent: 0.5,
	unknownSpreadPenalty: 3,
	minutesRemainingWeight: 1,
	minutesHorizon: 60,
	expectedGameMinutes: Object.freeze({ soccer: 115, nba: 150, default: 150 }),
	negRiskWeight: 0,
	hysteresisRanks: 5,
	hysteresisStrikes: 3,
});

/** The hysteresis rule in words, for the rank decision line. */
export function marketRankerHysteresisRule(
	config: MarketRankerConfig = MARKET_RANKER_CONFIG,
): string {
	return `a quoted market keeps its slot until ended or until it ranks below X+${config.hysteresisRanks} for ${config.hysteresisStrikes} consecutive re-ranks`;
}

export interface RankedMarket {
	readonly conditionId: string;
	/** 1-based. */
	readonly rank: number;
	readonly score: number;
	readonly eventSlug: string;
	readonly sport: string;
	readonly marketType: string;
	readonly priorCents: number;
	readonly volumeUsd: number | null;
	readonly spreadCents: number | null;
	readonly liquidityUsd: number | null;
	readonly minutesRemaining: number;
	readonly negRisk: boolean;
}

export interface HeldMarket {
	readonly conditionId: string;
	/** Consecutive re-ranks below the band before this one. */
	readonly strikes: number;
}

export interface HeldMarketVerdict {
	readonly conditionId: string;
	/** null when the market left the universe. */
	readonly rank: number | null;
	readonly strikes: number;
}

export interface MarketRankRequest {
	readonly markets: readonly MarketRankInput[];
	readonly nowMs: number;
	/** X: live slots. */
	readonly liveSlots: number;
	/** Y: paper slots after the live set. */
	readonly paperSlots: number;
	/** Markets the live slate quotes now. */
	readonly held: readonly HeldMarket[];
}

export interface MarketRankResult {
	readonly version: string;
	readonly ranked: readonly RankedMarket[];
	/** Held markets that keep their slot, by rank (unranked last). */
	readonly keep: readonly HeldMarketVerdict[];
	/** Held markets whose slot frees now (strikes reached). */
	readonly release: readonly HeldMarketVerdict[];
	/** Top-X markets not held, in rank order; the lane admits from the head. */
	readonly admit: readonly string[];
	/** The planned live set: kept markets plus the admits that fit X. */
	readonly live: readonly string[];
	/** The next Y ranked markets outside the live set. */
	readonly paper: readonly string[];
}

const round = (value: number, places: number) => {
	const f = 10 ** places;
	return Math.round(value * f) / f;
};

function compareIds(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function priorCents(
	input: MarketRankInput,
	config: MarketRankerConfig,
): number {
	return (
		config.leaguePriorCents[`${input.sport}:${input.marketType}`] ??
		config.unmeasuredPriorCents
	);
}

function spreadCents(input: MarketRankInput): number | null {
	const { bestBid, bestAsk } = input;
	if (
		bestBid === null ||
		bestAsk === null ||
		!Number.isFinite(bestBid) ||
		!Number.isFinite(bestAsk) ||
		bestAsk <= bestBid
	) {
		return null;
	}
	return round((bestAsk - bestBid) * 100, 2);
}

function minutesRemaining(
	input: MarketRankInput,
	nowMs: number,
	config: MarketRankerConfig,
): number {
	const expected =
		config.expectedGameMinutes[input.sport] ??
		config.expectedGameMinutes.default ??
		0;
	const elapsed = (nowMs - input.startedAtMs) / 60_000;
	return round(Math.max(0, expected - elapsed), 1);
}

const decades = (value: number | null) =>
	value === null || !Number.isFinite(value) || value <= 0
		? 0
		: Math.log10(1 + value);

/** Pure: score one market (higher is better). */
export function scoreMarket(
	input: MarketRankInput,
	nowMs: number,
	config: MarketRankerConfig = MARKET_RANKER_CONFIG,
): Omit<RankedMarket, "rank"> {
	const prior = priorCents(input, config);
	const spread = spreadCents(input);
	const minutes = minutesRemaining(input, nowMs, config);
	const spreadTerm =
		spread === null
			? -config.unknownSpreadPenalty
			: -config.spreadPenaltyPerCent *
				Math.max(0, spread - config.freeSpreadCents);
	const score =
		prior +
		config.volumePerDecade * decades(input.volumeUsd) +
		config.liquidityPerDecade * decades(input.liquidityUsd) +
		spreadTerm +
		(config.minutesRemainingWeight * Math.min(minutes, config.minutesHorizon)) /
			config.minutesHorizon +
		(input.negRisk ? config.negRiskWeight : 0);
	return {
		conditionId: input.conditionId,
		score: round(score, 6),
		eventSlug: input.eventSlug,
		sport: input.sport,
		marketType: input.marketType,
		priorCents: prior,
		volumeUsd: input.volumeUsd,
		spreadCents: spread,
		liquidityUsd: input.liquidityUsd,
		minutesRemaining: minutes,
		negRisk: input.negRisk,
	};
}

/**
 * Pure: rank the universe and plan the live and paper slates. A held market
 * is judged by the hysteresis rule; free live slots go to the top-X markets
 * not held, in rank order; the paper slate takes the next Y outside the live
 * set.
 */
export function rankMarkets(
	request: MarketRankRequest,
	config: MarketRankerConfig = MARKET_RANKER_CONFIG,
): MarketRankResult {
	const liveSlots = Math.max(0, Math.floor(request.liveSlots));
	const paperSlots = Math.max(0, Math.floor(request.paperSlots));
	// One input per condition: the first in a canonical order.
	const canonical = [...request.markets]
		.map((market) => ({ market, key: JSON.stringify(market) }))
		.sort(
			(a, b) =>
				compareIds(a.market.conditionId, b.market.conditionId) ||
				compareIds(a.key, b.key),
		);
	const unique = new Map<string, MarketRankInput>();
	for (const { market } of canonical) {
		if (!unique.has(market.conditionId)) {
			unique.set(market.conditionId, market);
		}
	}
	const scored = [...unique.values()].map((market) =>
		scoreMarket(market, request.nowMs, config),
	);
	scored.sort(
		(a, b) => b.score - a.score || compareIds(a.conditionId, b.conditionId),
	);
	const ranked: RankedMarket[] = scored.map((market, index) => ({
		...market,
		rank: index + 1,
	}));
	const rankOf = new Map(ranked.map((m) => [m.conditionId, m.rank]));

	const heldById = new Map<string, number>();
	for (const held of [...request.held].sort((a, b) =>
		compareIds(a.conditionId, b.conditionId),
	)) {
		if (!heldById.has(held.conditionId)) {
			heldById.set(held.conditionId, Math.max(0, Math.floor(held.strikes)));
		}
	}
	const band = liveSlots + config.hysteresisRanks;
	const keep: HeldMarketVerdict[] = [];
	const release: HeldMarketVerdict[] = [];
	for (const [conditionId, strikesBefore] of heldById) {
		const rank = rankOf.get(conditionId) ?? null;
		const inBand = rank !== null && rank <= band;
		const strikes = inBand ? 0 : strikesBefore + 1;
		const verdict = { conditionId, rank, strikes };
		if (strikes >= config.hysteresisStrikes) release.push(verdict);
		else keep.push(verdict);
	}
	const byRank = (a: HeldMarketVerdict, b: HeldMarketVerdict) =>
		(a.rank ?? Number.POSITIVE_INFINITY) -
			(b.rank ?? Number.POSITIVE_INFINITY) ||
		compareIds(a.conditionId, b.conditionId);
	keep.sort(byRank);
	release.sort(byRank);

	const admit = ranked
		.filter((m) => m.rank <= liveSlots && !heldById.has(m.conditionId))
		.map((m) => m.conditionId);
	const free = Math.max(0, liveSlots - keep.length);
	const live = [...keep.map((v) => v.conditionId), ...admit.slice(0, free)];
	const liveSet = new Set(live);
	const paper = ranked
		.filter((m) => !liveSet.has(m.conditionId))
		.slice(0, paperSlots)
		.map((m) => m.conditionId);
	return {
		version: MARKET_RANKER_VERSION,
		ranked,
		keep,
		release,
		admit,
		live,
		paper,
	};
}
