// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/planner/rank-markets`
 * Purpose: The v1 market-ranking selector of `poly.market-maker.two-sided`
 *   (task.1791071109, task.1791071115, story.5036): filter non-held candidate
 *   admission by uniform microstructure quality gates (liquidity, live volume,
 *   spread, endgame clock, and core-odds bands); score eligible markets and
 *   already-held sessions deterministically with microstructure dominant and
 *   gross matched league priors tightly bounded; held markets keep their
 *   slots (rank never releases one).
 * Scope: Pure. No I/O, no clock, no randomness: the caller passes the
 *   universe snapshot, `nowMs` and the markets the live slate holds.
 * Invariants:
 *   - DETERMINISTIC — identical input yields identical output bytes, in any
 *     input order: inputs are de-duplicated and sorted, scores are rounded,
 *     and ties break by condition id.
 *   - PRIOR_IS_FROZEN — the bounded league prior and v1 admission gates are
 *     frozen constants of this file, so the planner digest (the tree hash of
 *     this directory) covers them; changing any rule changes the digest.
 *   - HELD_PRESERVATION — already-held markets are never dropped from `ranked`
 *     or `keep` by v1 admission gates; the lane frees a held slot only at the
 *     final, a risk stop, Off, or a slot yield of an idle session (bug.5202).
 *     Excluded non-held markets are dropped before ranking.
 *   - UNIFORM_MICROSTRUCTURE_GATE — default sport/pair blocklists and
 *     soccer-tier favoritism are empty (`blockedSports: []`,
 *     `blockedMarketPairs: []`, `coreAllowedMarketPairs: []`), so every market
 *     with non-empty `sport` and `marketType` faces one uniform resting
 *     liquidity floor (`$3k` in `minLiquidityUsd` / `minMajorFallbackLiquidityUsd`)
 *     plus spread, odds, clock, and live-volume gates; pre-start arming
 *     (`admissionStage: "pre_start"`) gates on resting liquidity/spread/odds
 *     without requiring pre-tip traded volume. Config blocklists/tiers remain
 *     parameterized overrides.
 *   - HELD_RANK — `keep` reports every held market's rank (null when it left
 *     the eligible universe); the lane's slot yield treats null as worst.
 *   - LINES_BELOW_MONEYLINES (v1.1) — `marketTypeScore` demotes line markets
 *     (`totals` −2, `spreads` −1) so, inside one prepare start bucket and in
 *     slot-yield order, a moneyline ranks first unless the line's book is
 *     clearly better. It sits outside the league-prior clamp: it is a net
 *     settled-P&L term, not a gross pair margin, and stays below the spread
 *     curve's range. It reorders only: admission is unchanged, so slates with
 *     no admissible moneyline still fill.
 * Side-effects: none
 * Links: task.1791071081, task.1791071109, task.1791071115; the prior's
 *   source is the PR #460 evidence bundle at
 *   cb15730b71a5e08ffe93019dd3fa599b1c3cf917 (docs/research/rn1-90d-2026-12-12,
 *   task.1791071077); v1 gates grounded in P000 prod forensics
 *   (`.context/p000-algo-loss-forensics.md`),
 *   https://poly.cognidao.org/knowledge/market-making-roadmap,
 *   https://poly.cognidao.org/knowledge/market-maker-entry-policy,
 *   https://poly.cognidao.org/knowledge/maker-market-type-score (v1.1 type
 *   score, task.1791071172)
 * @public
 */

/** Candidate admission stage: `"live"` checks traded volume; `"pre_start"` gates on book/spread/odds only. */
export type MarketAdmissionStage = "live" | "pre_start";

export const MARKET_RANKER_VERSION = "market-ranker/v1.1";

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
	/** Neutral default prior for sports/pairs with no measured prior. */
	readonly unmeasuredPriorCents: number;
	/** Multiplier applied to `priorCents` when scoring (`0` disables prior weighting). */
	readonly priorWeight: number;
	/** Maximum absolute score contribution of the scaled prior (`> 0`); non-positive/non-finite disables clamping. */
	readonly maxPriorScoreAbs: number;
	/** Score per decade of traded volume (USD). */
	readonly volumePerDecade: number;
	/** Score per decade of right-sized book liquidity (USD), capped at `liquidityCapUsd`. */
	readonly liquidityPerDecade: number;
	/** Maximum liquidity (USD) rewarded by `liquidityPerDecade`. */
	readonly liquidityCapUsd: number;
	/** Resting liquidity (USD) above which mega-wall crowding penalty begins. */
	readonly megaWallStartUsd: number;
	/** Score penalty per decade of resting liquidity above `megaWallStartUsd`. */
	readonly megaWallPenaltyPerDecade: number;
	/**
	 * Frozen piecewise-linear spread-score curve `[spreadCents, score]` sorted by
	 * `spreadCents` ascending; clamps below first knot, interpolates linearly
	 * between knots, and decays by `spreadPenaltyPerCent` above the final knot.
	 */
	readonly spreadCurveKnots: readonly (readonly [number, number])[];
	/** Score lost per cent of spread above the final `spreadCurveKnots` knot. */
	readonly spreadPenaltyPerCent: number;
	/** Score lost when the top of book is unknown. */
	readonly unknownSpreadPenalty: number;
	/** Weight on balanced binary variance `4 * mid * (1 - mid)` (peaks at `0.50`). */
	readonly oddsCentralityWeight: number;
	/** Weight on turnover intensity `log10(1 + min(volume / max(liq, floor), cap))`. */
	readonly turnoverWeight: number;
	/** Minimum liquidity denominator (USD) in turnover ratio to prevent thin-book explosion. */
	readonly turnoverLiquidityFloorUsd: number;
	/** Cap on `volume / liquidity` turnover ratio. */
	readonly maxTurnoverRatio: number;
	/** Score at a full horizon of minutes remaining; linear below it. */
	readonly minutesRemainingWeight: number;
	readonly minutesHorizon: number;
	/** Expected wall minutes from start to final, by sport; `default` for others. */
	readonly expectedGameMinutes: Readonly<Record<string, number>>;
	/** Score added for a neg-risk market (0 in v0: logged, not weighed). */
	readonly negRiskWeight: number;
	/**
	 * Score added by Gamma `sportsMarketType` (lowercase), v1.1. Line markets
	 * sit near 0.50 by construction and drift with the clock between scores,
	 * so they fill one leg more often than both. Settled net, % of cost: Poly
	 * production 12-05→19 moneyline +0.8, spreads −9.4, totals −5.3 (gap
	 * t ≈ 1.8); RN1 same week moneyline −0.6, spreads −6.4 (t −2.8), totals
	 * −2.2 (t −5.0); RN1 90-day soccer and NBA totals fail net while spreads
	 * net positive. Totals trail in every source, spreads in two of four,
	 * hence −2 and −1. Descriptive; reorders only, never gates.
	 */
	readonly marketTypeScore: Readonly<Record<string, number>>;
	/** `marketTypeScore` for a type it does not list. */
	readonly unmeasuredMarketTypeScore: number;
	/** Minimum Gamma resting liquidity (USD) for candidate admission. */
	readonly minLiquidityUsd: number;
	/** Fallback resting liquidity floor (USD) when `coreAllowedMarketPairs` is non-empty (matches `minLiquidityUsd` under uniform gating). */
	readonly minMajorFallbackLiquidityUsd: number;
	/** Minimum lifetime traded volume (USD) for live candidate admission (null rejected; exempt in `pre_start`). */
	readonly minVolumeUsd: number;
	/** Maximum top-of-book spread (cents) allowed for candidate admission. */
	readonly maxAdmissionSpreadCents: number;
	/** Maximum elapsed wall minutes since `startedAtMs` allowed for admission. */
	readonly maxElapsedMinutesForAdmission: number;
	/** Minimum midpoint price `(bestBid + bestAsk) / 2` allowed for admission. */
	readonly minMidPrice: number;
	/** Maximum midpoint price `(bestBid + bestAsk) / 2` allowed for admission. */
	readonly maxMidPrice: number;
	/** Optional excluded sports from candidate admission (lowercase; empty by default under uniform gating). */
	readonly blockedSports: readonly string[];
	/** Optional excluded `sport:marketType` pairs from admission (lowercase; empty by default under uniform gating). */
	readonly blockedMarketPairs: readonly string[];
	/** Optional Tier-1 priority `sport:marketType` pairs (lowercase; empty by default so all pairs share `minLiquidityUsd`). */
	readonly coreAllowedMarketPairs: readonly string[];
}

/**
 * The frozen v1 config; the planner digest covers every byte of it. League
 * priors: PR #460 evidence bundle at cb15730b71a5e08ffe93019dd3fa599b1c3cf917
 * (docs/research/rn1-90d-2026-12-12, task.1791071077); bounded via
 * `priorWeight` / `maxPriorScoreAbs` and paired with uniform `$3k`
 * microstructure admission gates (`task.1791071109`, `task.1791071115`).
 */
export const MARKET_RANKER_CONFIG: MarketRankerConfig = Object.freeze({
	leaguePriorCents: Object.freeze({
		"soccer:moneyline": 6.43,
		"soccer:spreads": 5.2,
		"nba:totals": 1.63,
		"nba:spreads": 0.38,
		"nba:moneyline": -0.64,
	}),
	unmeasuredPriorCents: 0,
	priorWeight: 0.15,
	maxPriorScoreAbs: 1,
	volumePerDecade: 0.2,
	liquidityPerDecade: 0.25,
	liquidityCapUsd: 75_000,
	megaWallStartUsd: 150_000,
	megaWallPenaltyPerDecade: 0.75,
	spreadCurveKnots: Object.freeze([
		Object.freeze([1.25, -2] as const),
		Object.freeze([2, 0.75] as const),
		Object.freeze([3, 2.25] as const),
		Object.freeze([4, 2.75] as const),
		Object.freeze([5, 2.5] as const),
		Object.freeze([6, 1.75] as const),
		Object.freeze([7, 0.75] as const),
		Object.freeze([8, 0] as const),
	]),
	spreadPenaltyPerCent: 0.5,
	unknownSpreadPenalty: 3,
	oddsCentralityWeight: 1.5,
	turnoverWeight: 0.6,
	turnoverLiquidityFloorUsd: 3_000,
	maxTurnoverRatio: 20,
	minutesRemainingWeight: 1,
	minutesHorizon: 60,
	expectedGameMinutes: Object.freeze({ soccer: 115, nba: 150, default: 150 }),
	negRiskWeight: 0,
	marketTypeScore: Object.freeze({ moneyline: 0, spreads: -1, totals: -2 }),
	unmeasuredMarketTypeScore: 0,
	minLiquidityUsd: 3_000,
	minMajorFallbackLiquidityUsd: 3_000,
	minVolumeUsd: 5_000,
	maxAdmissionSpreadCents: 8,
	maxElapsedMinutesForAdmission: 75,
	minMidPrice: 0.2,
	maxMidPrice: 0.8,
	blockedSports: Object.freeze([]),
	blockedMarketPairs: Object.freeze([]),
	coreAllowedMarketPairs: Object.freeze([]),
});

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
}

export interface HeldMarketVerdict {
	readonly conditionId: string;
	/** null when the market left the eligible universe. */
	readonly rank: number | null;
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
	/** Admission stage (`"pre_start"` skips pre-tip `minVolumeUsd`; defaults to `"live"`). */
	readonly admissionStage?: MarketAdmissionStage;
}

export interface MarketRankResult {
	readonly version: string;
	readonly ranked: readonly RankedMarket[];
	/** Every held market (each keeps its slot), by rank (unranked last). */
	readonly keep: readonly HeldMarketVerdict[];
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

function finiteNonNegInt(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function normalizedSlug(eventSlug: string): string {
	return eventSlug.trim().toLowerCase();
}

function normalizedSlugSport(slug: string): string {
	const head = slug.split("-")[0];
	return head ?? "";
}

function matchesBlockedSlug(
	slug: string,
	blockedSports: ReadonlySet<string>,
): boolean {
	if (!slug) return false;
	if (blockedSports.has(normalizedSlugSport(slug))) return true;
	for (const blocked of blockedSports) {
		if (
			blocked.includes("-") &&
			(slug === blocked || slug.startsWith(`${blocked}-`))
		) {
			return true;
		}
	}
	return false;
}

function priorCents(
	input: MarketRankInput,
	config: MarketRankerConfig,
): number {
	const sport = input.sport.trim().toLowerCase();
	const marketType = input.marketType.trim().toLowerCase();
	return (
		config.leaguePriorCents[`${sport}:${marketType}`] ??
		config.unmeasuredPriorCents
	);
}

function priorTerm(prior: number, config: MarketRankerConfig): number {
	if (!Number.isFinite(prior) || !Number.isFinite(config.priorWeight)) {
		return 0;
	}
	const scaled = prior * config.priorWeight;
	if (!Number.isFinite(scaled)) return 0;
	const cap = config.maxPriorScoreAbs;
	if (!Number.isFinite(cap) || cap <= 0) {
		return scaled;
	}
	return Math.max(-cap, Math.min(cap, scaled));
}

function marketTypeTerm(
	input: MarketRankInput,
	config: MarketRankerConfig,
): number {
	const value =
		config.marketTypeScore[input.marketType.trim().toLowerCase()] ??
		config.unmeasuredMarketTypeScore;
	return Number.isFinite(value) ? value : 0;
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
	if (!Number.isFinite(nowMs) || !Number.isFinite(input.startedAtMs)) {
		return 0;
	}
	const sport = input.sport.trim().toLowerCase();
	const expected =
		config.expectedGameMinutes[sport] ??
		config.expectedGameMinutes.default ??
		0;
	if (!Number.isFinite(expected) || expected <= 0) return 0;
	const elapsed = (nowMs - input.startedAtMs) / 60_000;
	return round(Math.max(0, expected - elapsed), 1);
}

const decades = (value: number | null) =>
	value === null || !Number.isFinite(value) || value <= 0
		? 0
		: Math.log10(1 + value);

function sanitizePositive(value: number | null): number {
	return value !== null && Number.isFinite(value) && value > 0 ? value : 0;
}

function spreadCurveTerm(
	spread: number | null,
	config: MarketRankerConfig,
): number {
	if (spread === null) return -config.unknownSpreadPenalty;
	const knots = config.spreadCurveKnots;
	if (knots.length === 0) return 0;
	const first = knots[0] as readonly [number, number];
	if (spread <= first[0]) return first[1];
	for (let i = 1; i < knots.length; i++) {
		const prev = knots[i - 1] as readonly [number, number];
		const curr = knots[i] as readonly [number, number];
		if (spread <= curr[0]) {
			const span = curr[0] - prev[0];
			if (!(span > 0)) return curr[1];
			const t = (spread - prev[0]) / span;
			return prev[1] + t * (curr[1] - prev[1]);
		}
	}
	const last = knots[knots.length - 1] as readonly [number, number];
	return last[1] - config.spreadPenaltyPerCent * Math.max(0, spread - last[0]);
}

function centralityTerm(
	input: MarketRankInput,
	spread: number | null,
	config: MarketRankerConfig,
): number {
	if (
		spread === null ||
		input.bestBid === null ||
		input.bestAsk === null ||
		!Number.isFinite(input.bestBid) ||
		!Number.isFinite(input.bestAsk) ||
		input.bestBid < 0 ||
		input.bestAsk > 1
	) {
		return 0;
	}
	const mid = Math.min(1, Math.max(0, (input.bestBid + input.bestAsk) / 2));
	return config.oddsCentralityWeight * (4 * mid * (1 - mid));
}

function depthAndWallTerm(safeLiq: number, config: MarketRankerConfig): number {
	if (!(safeLiq > 0)) return 0;
	const cappedLiq =
		config.liquidityCapUsd > 0
			? Math.min(safeLiq, config.liquidityCapUsd)
			: safeLiq;
	const depthBonus = config.liquidityPerDecade * decades(cappedLiq);
	const wallPenalty =
		config.megaWallStartUsd > 0 && safeLiq > config.megaWallStartUsd
			? config.megaWallPenaltyPerDecade *
				Math.log10(safeLiq / config.megaWallStartUsd)
			: 0;
	return depthBonus - wallPenalty;
}

function turnoverTerm(
	safeVol: number,
	safeLiq: number,
	config: MarketRankerConfig,
): number {
	if (!(safeVol > 0) || !(config.turnoverLiquidityFloorUsd > 0)) return 0;
	const denom = Math.max(safeLiq, config.turnoverLiquidityFloorUsd);
	const ratio = Math.min(safeVol / denom, Math.max(0, config.maxTurnoverRatio));
	return config.turnoverWeight * Math.log10(1 + ratio);
}

/** Pure: score one market (higher is better). */
export function scoreMarket(
	input: MarketRankInput,
	nowMs: number,
	config: MarketRankerConfig = MARKET_RANKER_CONFIG,
): Omit<RankedMarket, "rank"> {
	const prior = priorCents(input, config);
	const spread = spreadCents(input);
	const minutes = minutesRemaining(input, nowMs, config);
	const safeVol = sanitizePositive(input.volumeUsd);
	const safeLiq = sanitizePositive(input.liquidityUsd);
	const spreadTerm = spreadCurveTerm(spread, config);
	const oddsTerm = centralityTerm(input, spread, config);
	const liqTerm = depthAndWallTerm(safeLiq, config);
	const flowTerm = turnoverTerm(safeVol, safeLiq, config);
	const minutesTerm =
		Number.isFinite(config.minutesHorizon) && config.minutesHorizon > 0
			? (config.minutesRemainingWeight *
					Math.min(minutes, config.minutesHorizon)) /
				config.minutesHorizon
			: 0;
	const rawScore =
		priorTerm(prior, config) +
		config.volumePerDecade * decades(safeVol) +
		liqTerm +
		spreadTerm +
		oddsTerm +
		flowTerm +
		minutesTerm +
		marketTypeTerm(input, config) +
		(input.negRisk ? config.negRiskWeight : 0);
	const score = Number.isFinite(rawScore) ? round(rawScore, 6) : 0;
	return {
		conditionId: input.conditionId,
		score,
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

const FLOAT_EPS = 1e-9;

interface AdmissionSets {
	readonly blockedSports: ReadonlySet<string>;
	readonly blockedPairs: ReadonlySet<string>;
	readonly coreAllowed: ReadonlySet<string>;
}

function buildAdmissionSets(config: MarketRankerConfig): AdmissionSets {
	const norm = (list: readonly string[]) =>
		new Set(list.map((item) => item.trim().toLowerCase()).filter(Boolean));
	return {
		blockedSports: norm(config.blockedSports),
		blockedPairs: norm(config.blockedMarketPairs),
		coreAllowed: norm(config.coreAllowedMarketPairs),
	};
}

const DEFAULT_ADMISSION_SETS = buildAdmissionSets(MARKET_RANKER_CONFIG);

function resolveAdmissionTier(
	input: MarketRankInput,
	sets: AdmissionSets,
): "core" | "major_fallback" | null {
	const sport = input.sport.trim().toLowerCase();
	const slug = normalizedSlug(input.eventSlug);
	const slugSport = normalizedSlugSport(slug);
	const marketType = input.marketType.trim().toLowerCase();
	if (!sport || !marketType) return null;

	if (
		sets.blockedSports.has(sport) ||
		matchesBlockedSlug(slug, sets.blockedSports)
	) {
		return null;
	}

	const pair = `${sport}:${marketType}`;
	const slugPair = slugSport.length > 0 ? `${slugSport}:${marketType}` : "";
	if (
		sets.blockedPairs.has(pair) ||
		(slugPair.length > 0 && sets.blockedPairs.has(slugPair))
	) {
		return null;
	}

	if (sets.coreAllowed.size === 0 || sets.coreAllowed.has(pair)) return "core";
	return "major_fallback";
}

function passesBookAndClockGates(
	input: MarketRankInput,
	nowMs: number,
	config: MarketRankerConfig,
	requiredLiquidity: number,
	admissionStage: MarketAdmissionStage,
): boolean {
	if (
		input.liquidityUsd === null ||
		!Number.isFinite(input.liquidityUsd) ||
		input.liquidityUsd < requiredLiquidity
	) {
		return false;
	}
	if (
		admissionStage === "live" &&
		(input.volumeUsd === null ||
			!Number.isFinite(input.volumeUsd) ||
			input.volumeUsd < config.minVolumeUsd)
	) {
		return false;
	}

	const { bestBid, bestAsk } = input;
	if (
		bestBid === null ||
		bestAsk === null ||
		!Number.isFinite(bestBid) ||
		!Number.isFinite(bestAsk) ||
		bestBid <= 0 ||
		bestAsk >= 1 ||
		bestAsk <= bestBid
	) {
		return false;
	}
	const rawSpreadCents = (bestAsk - bestBid) * 100;
	if (rawSpreadCents > config.maxAdmissionSpreadCents + FLOAT_EPS) {
		return false;
	}

	if (!Number.isFinite(nowMs) || !Number.isFinite(input.startedAtMs)) {
		return false;
	}
	const elapsedMinutes = (nowMs - input.startedAtMs) / 60_000;
	if (elapsedMinutes > config.maxElapsedMinutesForAdmission + FLOAT_EPS) {
		return false;
	}

	const mid = (bestBid + bestAsk) / 2;
	return (
		Number.isFinite(mid) &&
		mid >= config.minMidPrice - FLOAT_EPS &&
		mid <= config.maxMidPrice + FLOAT_EPS
	);
}

function isAdmissibleWithSets(
	input: MarketRankInput,
	nowMs: number,
	config: MarketRankerConfig,
	sets: AdmissionSets,
	admissionStage: MarketAdmissionStage,
): boolean {
	const tier = resolveAdmissionTier(input, sets);
	if (tier === null) return false;
	const requiredLiquidity =
		tier === "major_fallback"
			? config.minMajorFallbackLiquidityUsd
			: config.minLiquidityUsd;
	return passesBookAndClockGates(
		input,
		nowMs,
		config,
		requiredLiquidity,
		admissionStage,
	);
}

/**
 * Pure v1 non-held candidate admission gate: enforces non-empty `sport` and
 * `marketType`, optional config `blockedSports`/`blockedMarketPairs` overrides
 * (empty by default under uniform gating), uniform `$3k` resting liquidity
 * (or config tier floor if overridden), `$5k` live volume (exempt in
 * `pre_start`), spreads `<= 8c` unrounded, elapsed clock `<= 75m`, and core
 * odds midpoint in `[0.20, 0.80]`.
 */
export function isMarketAdmissibleForV1(
	input: MarketRankInput,
	nowMs: number,
	config: MarketRankerConfig = MARKET_RANKER_CONFIG,
	admissionStage: MarketAdmissionStage = "live",
): boolean {
	const sets =
		config === MARKET_RANKER_CONFIG
			? DEFAULT_ADMISSION_SETS
			: buildAdmissionSets(config);
	return isAdmissibleWithSets(input, nowMs, config, sets, admissionStage);
}

/**
 * Pure: rank eligible non-held v1 candidates alongside already-held markets
 * and plan the live and paper slates. A held market always stays in `ranked`
 * and keeps its slot (never dropped or displaced by excluded non-held
 * candidates); free live slots and paper slots accept only non-held
 * markets that pass `isMarketAdmissibleForV1`.
 */
export function rankMarkets(
	request: MarketRankRequest,
	config: MarketRankerConfig = MARKET_RANKER_CONFIG,
): MarketRankResult {
	const liveSlots = finiteNonNegInt(request.liveSlots);
	const paperSlots = finiteNonNegInt(request.paperSlots);
	const sets =
		config === MARKET_RANKER_CONFIG
			? DEFAULT_ADMISSION_SETS
			: buildAdmissionSets(config);

	const heldIds = new Set(request.held.map((held) => held.conditionId));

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

	const admissionStage = request.admissionStage ?? "live";
	// Preserve held markets unconditionally; filter non-held candidates by v1 gates
	// before scoring so excluded markets never displace held markets.
	const admissibleNonHeld = new Set<string>();
	const pool: MarketRankInput[] = [];
	for (const market of unique.values()) {
		if (heldIds.has(market.conditionId)) {
			pool.push(market);
		} else if (
			isAdmissibleWithSets(market, request.nowMs, config, sets, admissionStage)
		) {
			admissibleNonHeld.add(market.conditionId);
			pool.push(market);
		}
	}

	const scored = pool.map((market) =>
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

	const keep: HeldMarketVerdict[] = [...heldIds].map((conditionId) => ({
		conditionId,
		rank: rankOf.get(conditionId) ?? null,
	}));
	keep.sort(
		(a, b) =>
			(a.rank ?? Number.POSITIVE_INFINITY) -
				(b.rank ?? Number.POSITIVE_INFINITY) ||
			compareIds(a.conditionId, b.conditionId),
	);

	const admit = ranked
		.filter((m) => m.rank <= liveSlots && admissibleNonHeld.has(m.conditionId))
		.map((m) => m.conditionId);
	const free = Math.max(0, liveSlots - keep.length);
	const live = [...keep.map((v) => v.conditionId), ...admit.slice(0, free)];
	const liveSet = new Set(live);
	const paper = ranked
		.filter(
			(m) =>
				!liveSet.has(m.conditionId) && admissibleNonHeld.has(m.conditionId),
		)
		.slice(0, paperSlots)
		.map((m) => m.conditionId);
	return {
		version: MARKET_RANKER_VERSION,
		ranked,
		keep,
		admit,
		live,
		paper,
	};
}
