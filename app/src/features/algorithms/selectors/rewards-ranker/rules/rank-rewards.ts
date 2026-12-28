// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/rewards-ranker/rules/rank-rewards`
 * Purpose: Pure, deterministic selector (`rewards-ranker/v1`) ranking calm,
 *   uncrowded non-sports Polymarket Liquidity Rewards pools (daily
 *   airport-METAR weather primary supply) by modeled net daily USDC.e reward
 *   after worst-case 1-minute jump adverse selection.
 * Scope: Pure. Zero I/O, no clock, no randomness, no external imports, no
 *   algorithm-family or assignment-guard imports. Never modifies
 *   `MARKET_MAKER_PLANNER_DIGEST` (`selectors/market-ranker/`).
 * Invariants:
 *   - DETERMINISTIC — identical input yields identical output bytes and order
 *     (tie-break `conditionId ASC`).
 *   - CLAMPED_QUADRATIC_FORMULA — Polymarket level score is
 *     `S(v, s) = ((v - s) / v)^2 * size` strictly for `0 <= s < v`, else `0`.
 *   - ANONYMOUS_L2_PROXY — `Q_pool = min(Q1, Q2) + |Q1 - Q2| / 3` inside
 *     `[0.10, 0.90]` (else `min(Q1, Q2)`) is a conservative anonymous-L2
 *     aggregate proxy, distinct from per-wallet `Q_min = max(min(Q1,Q2), max(Q1,Q2)/c)`.
 *   - NOT_A_GUARD_CAP — `scoringSlotCapUsd` is strictly a selector scoring-basis
 *     knob (USD) for share/payout math, never a `risk.*` loss or spend cap.
 *   - UNKNOWN_REFUSES — missing/non-finite required facts exclude a candidate
 *     with an explicit named reason; missing history returns `null` jump fields,
 *     never `0` or `NaN`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap,
 *   https://poly.cognidao.org/knowledge/polymarket-liquidity-rewards-mm,
 *   https://poly.cognidao.org/knowledge/market-selector-versions,
 *   work/items/task.1791071197
 * @public
 */

export const REWARDS_RANKER_VERSION = "rewards-ranker/v1";
export const MIN_SCORING_SLOT_CAP_USD = 0.01;
export const MAX_SCORING_SLOT_CAP_USD = 1_000_000;

export type RewardsLegacyExclusionReason =
	| "sports_excluded"
	| "low_daily_rate"
	| "min_size_exceeds_cap"
	| "mid_out_of_boost_band"
	| "spread_exceeds_max_spread"
	| "below_payout_floor"
	| "jump_toxic"
	| "near_expiry"
	| "missing_field"
	| "secondary_event_market";

export type RewardsExclusionReason =
	| RewardsLegacyExclusionReason
	| "book_imbalanced"
	| "turnover_ev_negative";

export type RewardsExclusionCounts = Readonly<
	Record<RewardsLegacyExclusionReason, number> & {
		readonly book_imbalanced?: number | undefined;
		readonly turnover_ev_negative?: number | undefined;
	}
>;

export type RewardsCandidateCategory =
	| "weather_daily"
	| "macro_politics"
	| "culture_tech"
	| "crypto"
	| "other";

export interface RewardsBookLevel {
	readonly price: number;
	readonly size: number;
}

export interface RewardsPricePoint {
	readonly tsMs: number;
	readonly price: number;
}

export interface RewardsCandidateInput {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly category: RewardsCandidateCategory;
	readonly isSports: boolean;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly dailyRateUsd: number | null;
	readonly maxSpreadCents: number | null;
	readonly minSizeShares: number | null;
	readonly feesEnabled: boolean | null;
	readonly closed: boolean | null;
	readonly endDateMs: number | null;
	readonly volume24hUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly bids: readonly RewardsBookLevel[];
	readonly asks: readonly RewardsBookLevel[];
	/** 1-minute historical midpoint points (strictly optional; null/empty marks jump fields null). */
	readonly priceHistory: readonly RewardsPricePoint[];
}

export interface RewardsRankerConfig {
	/** Default selector scoring-basis USD per pool (NOT a `risk.*` guard cap). */
	readonly defaultScoringSlotCapUsd: number;
	/** Minimum daily pool payout (USDC.e/day) required to evaluate a market. */
	readonly minPoolDailyRateUsd: number;
	/** Modeled payout floor buffer (USDC.e/day), clearing Polymarket's $1.00/day minimum. */
	readonly minDailyRewardUsd: number;
	/** Two-sided `c = 3.0` boost band bounds (`[0.10, 0.90]`). */
	readonly boostBandMinMid: number;
	readonly boostBandMaxMid: number;
	/** Minimum hours before expiry to avoid late-resolution pinning/disputes. */
	readonly minHoursToExpiry: number;
	/** Maximum allowed 1-minute absolute price step (cents) before refusing as `jump_toxic`. */
	readonly max1mJumpCents: number;
	/** Maximum allowed 1-minute steps >= 3¢ per day before refusing as `jump_toxic`. */
	readonly maxJumps3cPerDay: number;
	/** Weight on estimated daily jump adverse-selection cost in ranking objective. */
	readonly adverseWeight: number;
	/** Target offset cap as fraction of `rewardsMaxSpread` (e.g. `0.35 * v`). */
	readonly targetOffsetFraction: number;
	/** Absolute cap on target offset (dollars, e.g. `0.015` = 1.5¢) when book spread is tighter. */
	readonly maxTargetOffsetUsd: number;
	/** Safety margin inside `rewardsMaxSpread` (`halfSpread < v - margin`). */
	readonly maxSpreadBufferUsd: number;
	/** Maximum admitted markets per normalized `eventSlug`. */
	readonly maxMarketsPerEvent: number;
	/** Require price history to clear the jump-toxicity screen (`true` in v1). */
	readonly requirePriceHistory: boolean;
	/** Optional recent lookback window (hours) for jump risk; absent uses full series. */
	readonly jumpLookbackHours?: number | null | undefined;
	/** Optional max `max(qBid, qAsk) / min(qBid, qAsk)` ratio inside `rewardsMaxSpread` (`rewards-ranker/v4+`); absent/non-positive disables the filter and omits `book_imbalanced`. */
	readonly maxBookImbalanceRatio?: number | null | undefined;
	/** Optional fraction of modeled gross daily reward realized after uptime discount (`rewards-ranker/v5+`). */
	readonly rewardUptimeFactor?: number | null | undefined;
	/** Optional fraction of 24h market share volume assumed captured passively (`rewards-ranker/v5+`). */
	readonly turnoverCaptureRate?: number | null | undefined;
	/** Optional baseline adverse-selection cost per captured share (`$/sh`, `rewards-ranker/v5+`). */
	readonly turnoverAdverseBaseRate?: number | null | undefined;
	/** Optional taker-curve adverse fee coefficient when `feesEnabled !== false` (`rewards-ranker/v5+`). */
	readonly turnoverFeeRateWhenEnabled?: number | null | undefined;
	/** Optional minimum unrounded `evSlotNetDailyUsd` (`$/day`, strict `>`) required to pass (`rewards-ranker/v5+`). */
	readonly minTurnoverEvDailyUsd?: number | null | undefined;
}

export const REWARDS_RANKER_CONFIG: RewardsRankerConfig = Object.freeze({
	defaultScoringSlotCapUsd: 50,
	minPoolDailyRateUsd: 5,
	minDailyRewardUsd: 1.5,
	boostBandMinMid: 0.1,
	boostBandMaxMid: 0.9,
	minHoursToExpiry: 2,
	max1mJumpCents: 10,
	maxJumps3cPerDay: 12,
	adverseWeight: 1,
	targetOffsetFraction: 0.35,
	maxTargetOffsetUsd: 0.015,
	maxSpreadBufferUsd: 0.002,
	maxMarketsPerEvent: 1,
	requirePriceHistory: true,
});

export interface RewardsCandidateMetrics {
	readonly dailyRateUsd: number;
	readonly maxSpreadCents: number;
	readonly minSizeShares: number;
	readonly poolScoreProxy: number;
	readonly quoteOffsetCents: number;
	readonly modeledSharesPerSide: number;
	readonly grossDailyRewardUsd: number;
	readonly max1mJumpCents: number | null;
	readonly jumps3cPerDay: number | null;
	readonly jumpAdverseCostUsd: number | null;
	readonly netExpectedDailyUsd: number;
	readonly spreadCents: number;
	readonly hoursToExpiry: number | null;
	readonly turnoverAdverseCostUsd?: number | undefined;
	readonly evSlotNetDailyUsd?: number | undefined;
	readonly breakEvenCapturePct?: number | null | undefined;
}

export interface RewardsRankedMarket {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly category: RewardsCandidateCategory;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly mid: number;
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly feesEnabled: boolean | null;
	readonly endDateMs: number | null;
	readonly volume24hUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly metrics: RewardsCandidateMetrics;
}

export interface RewardsRankRequest {
	readonly markets: readonly RewardsCandidateInput[];
	readonly nowMs: number;
	/** Selector scoring-basis USD per pool (never a `risk.*` guard cap). */
	readonly scoringSlotCapUsd?: number | undefined;
}

export interface RewardsRankResult {
	readonly version: string;
	readonly scoringSlotCapUsd: number;
	readonly ranked: readonly RewardsRankedMarket[];
	readonly excludedByReason: RewardsExclusionCounts;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isFinitePositive(n: number | null | undefined): n is number {
	return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function roundTo(n: number, decimals: number): number {
	if (!Number.isFinite(n)) return 0;
	const rounded = Number(n.toFixed(decimals));
	return rounded === 0 ? 0 : rounded;
}

/**
 * Polymarket single-order quadratic distance weight:
 * `((v - s) / v)^2` strictly inside `0 <= s < v`, clamped to `0` at/outside `v`.
 */
export function computeQuadraticDistanceFactor(
	distanceUsd: number,
	maxSpreadUsd: number,
): number {
	if (
		!Number.isFinite(distanceUsd) ||
		!Number.isFinite(maxSpreadUsd) ||
		maxSpreadUsd <= 0 ||
		distanceUsd < 0 ||
		distanceUsd >= maxSpreadUsd
	) {
		return 0;
	}
	const ratio = (maxSpreadUsd - distanceUsd) / maxSpreadUsd;
	return ratio * ratio;
}

/**
 * Anonymous-L2 aggregate proxy for competing pool score inside `rewardsMaxSpread`.
 * Distinct from per-wallet `Q_min = max(min(Q1, Q2), max(Q1, Q2) / 3.0)`.
 */
export function computeAnonymousPoolScoreProxy(
	bids: readonly RewardsBookLevel[],
	asks: readonly RewardsBookLevel[],
	mid: number,
	maxSpreadUsd: number,
	inBoostBand: boolean,
): {
	readonly qBid: number;
	readonly qAsk: number;
	readonly poolProxy: number;
} {
	let qBid = 0;
	let qAsk = 0;
	for (const level of bids) {
		if (!Number.isFinite(level.price) || !Number.isFinite(level.size)) continue;
		if (level.size <= 0) continue;
		const dist = mid - level.price;
		const w = computeQuadraticDistanceFactor(dist, maxSpreadUsd);
		if (w > 0) qBid += w * level.size;
	}
	for (const level of asks) {
		if (!Number.isFinite(level.price) || !Number.isFinite(level.size)) continue;
		if (level.size <= 0) continue;
		const dist = level.price - mid;
		const w = computeQuadraticDistanceFactor(dist, maxSpreadUsd);
		if (w > 0) qAsk += w * level.size;
	}
	const minQ = Math.min(qBid, qAsk);
	const poolProxy = inBoostBand ? minQ + Math.abs(qBid - qAsk) / 3 : minQ;
	return { qBid, qAsk, poolProxy };
}

export interface JumpRiskSummary {
	readonly max1mJumpCents: number | null;
	readonly jumps3cPerDay: number | null;
	readonly jumpAdverseCostUsd: number | null;
}

export interface JumpLookbackWindow {
	readonly nowMs: number;
	readonly lookbackHours: number;
}

/**
 * Computes conservative 1-minute jump-toxicity statistics from historical midpoint
 * points. When `lookbackWindow` is finite and positive, restricts evaluation to
 * `[nowMs - lookbackHours, nowMs]` (falling back to full `valid` only when `< 2`
 * points fall inside the window). Returns nulls when fewer than 2 valid points
 * exist (never fabricates 0).
 */
export function computeJumpRiskSummary(
	priceHistory: readonly RewardsPricePoint[],
	quoteOffsetUsd: number,
	sharesPerSide: number,
	lookbackWindow?: JumpLookbackWindow,
): JumpRiskSummary {
	const valid = priceHistory
		.filter(
			(pt) =>
				Number.isFinite(pt.tsMs) &&
				Number.isFinite(pt.price) &&
				pt.price >= 0 &&
				pt.price <= 1,
		)
		.slice()
		.sort((a, b) => a.tsMs - b.tsMs);

	if (valid.length < 2) {
		return {
			max1mJumpCents: null,
			jumps3cPerDay: null,
			jumpAdverseCostUsd: null,
		};
	}

	let series = valid;
	if (
		lookbackWindow !== undefined &&
		Number.isFinite(lookbackWindow.nowMs) &&
		Number.isFinite(lookbackWindow.lookbackHours) &&
		lookbackWindow.lookbackHours > 0
	) {
		const cutoffMs =
			lookbackWindow.nowMs - lookbackWindow.lookbackHours * 3_600_000;
		const windowed = valid.filter(
			(pt) => pt.tsMs >= cutoffMs && pt.tsMs <= lookbackWindow.nowMs,
		);
		if (windowed.length >= 2) {
			series = windowed;
		}
	}

	let maxStepUsd = 0;
	let jumps3c = 0;
	let exceedSumUsd = 0;

	for (let i = 1; i < series.length; i += 1) {
		const prev = series[i - 1] as RewardsPricePoint;
		const curr = series[i] as RewardsPricePoint;
		const stepUsd = Math.abs(curr.price - prev.price);
		if (stepUsd > maxStepUsd) maxStepUsd = stepUsd;
		if (stepUsd >= 0.03 - 1e-9) jumps3c += 1;
		if (stepUsd > quoteOffsetUsd + 1e-9) {
			exceedSumUsd += stepUsd - quoteOffsetUsd;
		}
	}

	const firstTs = (series[0] as RewardsPricePoint).tsMs;
	const lastTs = (series[series.length - 1] as RewardsPricePoint).tsMs;
	const spanDays = Math.max(0.25, (lastTs - firstTs) / 86_400_000);

	return {
		max1mJumpCents: roundTo(maxStepUsd * 100, 2),
		jumps3cPerDay: roundTo(jumps3c / spanDays, 2),
		jumpAdverseCostUsd: roundTo((exceedSumUsd / spanDays) * sharesPerSide, 4),
	};
}

function emptyExclusionCounts(): Record<
	RewardsLegacyExclusionReason,
	number
> & { book_imbalanced?: number; turnover_ev_negative?: number } {
	return {
		sports_excluded: 0,
		low_daily_rate: 0,
		min_size_exceeds_cap: 0,
		mid_out_of_boost_band: 0,
		spread_exceeds_max_spread: 0,
		below_payout_floor: 0,
		jump_toxic: 0,
		near_expiry: 0,
		missing_field: 0,
		secondary_event_market: 0,
	};
}

export function rankRewardsMarkets(
	request: RewardsRankRequest,
	config: RewardsRankerConfig = REWARDS_RANKER_CONFIG,
): RewardsRankResult {
	const maxBookImbalanceRatio =
		typeof config.maxBookImbalanceRatio === "number" &&
		Number.isFinite(config.maxBookImbalanceRatio) &&
		config.maxBookImbalanceRatio > 0
			? config.maxBookImbalanceRatio
			: null;
	const turnoverEvConfig =
		typeof config.rewardUptimeFactor === "number" &&
		Number.isFinite(config.rewardUptimeFactor) &&
		config.rewardUptimeFactor > 0 &&
		typeof config.turnoverCaptureRate === "number" &&
		Number.isFinite(config.turnoverCaptureRate) &&
		config.turnoverCaptureRate >= 0 &&
		typeof config.turnoverAdverseBaseRate === "number" &&
		Number.isFinite(config.turnoverAdverseBaseRate) &&
		config.turnoverAdverseBaseRate >= 0 &&
		typeof config.turnoverFeeRateWhenEnabled === "number" &&
		Number.isFinite(config.turnoverFeeRateWhenEnabled) &&
		config.turnoverFeeRateWhenEnabled >= 0 &&
		typeof config.minTurnoverEvDailyUsd === "number" &&
		Number.isFinite(config.minTurnoverEvDailyUsd)
			? {
					rewardUptimeFactor: config.rewardUptimeFactor,
					turnoverCaptureRate: config.turnoverCaptureRate,
					turnoverAdverseBaseRate: config.turnoverAdverseBaseRate,
					turnoverFeeRateWhenEnabled: config.turnoverFeeRateWhenEnabled,
					minTurnoverEvDailyUsd: config.minTurnoverEvDailyUsd,
				}
			: null;
	const excluded = emptyExclusionCounts();
	if (maxBookImbalanceRatio !== null) {
		excluded.book_imbalanced = 0;
	}
	if (turnoverEvConfig !== null) {
		excluded.turnover_ev_negative = 0;
	}
	const slotCapUsd =
		request.scoringSlotCapUsd !== undefined &&
		Number.isFinite(request.scoringSlotCapUsd) &&
		request.scoringSlotCapUsd >= MIN_SCORING_SLOT_CAP_USD &&
		request.scoringSlotCapUsd <= MAX_SCORING_SLOT_CAP_USD
			? request.scoringSlotCapUsd
			: config.defaultScoringSlotCapUsd;

	const eligible: Array<{
		readonly candidate: RewardsCandidateInput;
		readonly mid: number;
		readonly bestBid: number;
		readonly bestAsk: number;
		readonly metrics: RewardsCandidateMetrics;
	}> = [];

	// Sort canonically before evaluation for strict determinism.
	const orderedInput = request.markets
		.slice()
		.sort((a, b) => compareStrings(a.conditionId, b.conditionId));

	for (const candidate of orderedInput) {
		if (candidate.isSports) {
			excluded.sports_excluded += 1;
			continue;
		}
		if (
			!candidate.conditionId.trim() ||
			!candidate.eventSlug.trim() ||
			!candidate.question.trim() ||
			candidate.closed === true ||
			!isFinitePositive(candidate.dailyRateUsd) ||
			!isFinitePositive(candidate.maxSpreadCents) ||
			!isFinitePositive(candidate.minSizeShares) ||
			candidate.minSizeShares < 0.01 ||
			candidate.bids.length === 0 ||
			candidate.asks.length === 0
		) {
			excluded.missing_field += 1;
			continue;
		}
		if (candidate.dailyRateUsd < config.minPoolDailyRateUsd) {
			excluded.low_daily_rate += 1;
			continue;
		}

		let hoursToExpiry: number | null = null;
		if (
			typeof candidate.endDateMs === "number" &&
			Number.isFinite(candidate.endDateMs)
		) {
			hoursToExpiry = (candidate.endDateMs - request.nowMs) / 3_600_000;
			if (hoursToExpiry < config.minHoursToExpiry) {
				excluded.near_expiry += 1;
				continue;
			}
		}

		let bestBid = -Infinity;
		for (const level of candidate.bids) {
			if (
				Number.isFinite(level.price) &&
				level.size > 0 &&
				level.price > bestBid
			) {
				bestBid = level.price;
			}
		}
		let bestAsk = Infinity;
		for (const level of candidate.asks) {
			if (
				Number.isFinite(level.price) &&
				level.size > 0 &&
				level.price < bestAsk
			) {
				bestAsk = level.price;
			}
		}
		if (
			!Number.isFinite(bestBid) ||
			!Number.isFinite(bestAsk) ||
			bestBid <= 0 ||
			bestAsk >= 1 ||
			bestAsk < bestBid
		) {
			excluded.missing_field += 1;
			continue;
		}

		const mid = (bestBid + bestAsk) / 2;
		const spreadUsd = bestAsk - bestBid;
		const halfSpreadUsd = spreadUsd / 2;
		const maxSpreadUsd = candidate.maxSpreadCents / 100;

		if (mid < config.boostBandMinMid || mid > config.boostBandMaxMid) {
			excluded.mid_out_of_boost_band += 1;
			continue;
		}
		if (halfSpreadUsd >= maxSpreadUsd - config.maxSpreadBufferUsd) {
			excluded.spread_exceeds_max_spread += 1;
			continue;
		}

		const quoteOffsetUsd = Math.max(
			halfSpreadUsd,
			Math.min(
				config.maxTargetOffsetUsd,
				config.targetOffsetFraction * maxSpreadUsd,
			),
		);
		if (quoteOffsetUsd >= maxSpreadUsd) {
			excluded.spread_exceeds_max_spread += 1;
			continue;
		}

		// Two-sided equal-share sizing across YES bid (mid - s) + NO bid (1 - mid - s) = 1 - 2s.
		const pairCostDenominator = Math.max(0.2, 1 - 2 * quoteOffsetUsd);
		const modeledSharesPerSide = slotCapUsd / pairCostDenominator;
		if (!Number.isFinite(modeledSharesPerSide)) {
			excluded.missing_field += 1;
			continue;
		}
		if (modeledSharesPerSide < candidate.minSizeShares) {
			excluded.min_size_exceeds_cap += 1;
			continue;
		}

		const { qBid, qAsk, poolProxy } = computeAnonymousPoolScoreProxy(
			candidate.bids,
			candidate.asks,
			mid,
			maxSpreadUsd,
			true,
		);
		if (maxBookImbalanceRatio !== null) {
			const minQ = Math.min(qBid, qAsk);
			const maxQ = Math.max(qBid, qAsk);
			if (
				!Number.isFinite(minQ) ||
				!Number.isFinite(maxQ) ||
				minQ <= 0 ||
				maxQ / minQ > maxBookImbalanceRatio + 1e-9
			) {
				excluded.book_imbalanced = (excluded.book_imbalanced ?? 0) + 1;
				continue;
			}
		}
		const ourFactor = computeQuadraticDistanceFactor(
			quoteOffsetUsd,
			maxSpreadUsd,
		);
		const ourScore = ourFactor * modeledSharesPerSide;
		const grossDailyRewardUsd =
			poolProxy + ourScore > 0
				? candidate.dailyRateUsd * (ourScore / (poolProxy + ourScore))
				: 0;
		if (!Number.isFinite(grossDailyRewardUsd)) {
			excluded.missing_field += 1;
			continue;
		}

		if (grossDailyRewardUsd < config.minDailyRewardUsd) {
			excluded.below_payout_floor += 1;
			continue;
		}

		const lookbackWindow =
			typeof config.jumpLookbackHours === "number" &&
			Number.isFinite(config.jumpLookbackHours) &&
			config.jumpLookbackHours > 0
				? { nowMs: request.nowMs, lookbackHours: config.jumpLookbackHours }
				: undefined;
		const jump = computeJumpRiskSummary(
			candidate.priceHistory,
			quoteOffsetUsd,
			modeledSharesPerSide,
			lookbackWindow,
		);
		if (
			config.requirePriceHistory &&
			(jump.max1mJumpCents === null || jump.jumps3cPerDay === null)
		) {
			excluded.missing_field += 1;
			continue;
		}
		if (
			(jump.max1mJumpCents !== null &&
				jump.max1mJumpCents > config.max1mJumpCents) ||
			(jump.jumps3cPerDay !== null &&
				jump.jumps3cPerDay > config.maxJumps3cPerDay)
		) {
			excluded.jump_toxic += 1;
			continue;
		}

		const jumpNetExpectedDailyUsd =
			grossDailyRewardUsd -
			config.adverseWeight * (jump.jumpAdverseCostUsd ?? 0);
		let netExpectedDailyUsd = jumpNetExpectedDailyUsd;
		let turnoverMetrics:
			| {
					readonly turnoverAdverseCostUsd: number;
					readonly evSlotNetDailyUsd: number;
					readonly breakEvenCapturePct: number | null;
			  }
			| undefined;
		if (turnoverEvConfig !== null) {
			if (
				typeof candidate.volume24hUsd !== "number" ||
				!Number.isFinite(candidate.volume24hUsd) ||
				candidate.volume24hUsd < 0
			) {
				excluded.missing_field += 1;
				continue;
			}
			const estRew = turnoverEvConfig.rewardUptimeFactor * grossDailyRewardUsd;
			const feeRate =
				candidate.feesEnabled === false
					? 0
					: turnoverEvConfig.turnoverFeeRateWhenEnabled;
			const unitAdv =
				(candidate.volume24hUsd / Math.max(0.1, mid)) *
				(turnoverEvConfig.turnoverAdverseBaseRate + feeRate * mid * (1 - mid));
			const turnoverAdverseCostUsd =
				turnoverEvConfig.turnoverCaptureRate * unitAdv;
			const evSlotNetDailyUsd = estRew - turnoverAdverseCostUsd;
			if (
				!Number.isFinite(evSlotNetDailyUsd) ||
				evSlotNetDailyUsd <= turnoverEvConfig.minTurnoverEvDailyUsd
			) {
				excluded.turnover_ev_negative =
					(excluded.turnover_ev_negative ?? 0) + 1;
				continue;
			}
			const rawBreakEvenCapturePct =
				unitAdv > 0 ? (estRew / unitAdv) * 100 : null;
			const breakEvenCapturePct =
				rawBreakEvenCapturePct !== null &&
				Number.isFinite(rawBreakEvenCapturePct)
					? roundTo(rawBreakEvenCapturePct, 2)
					: null;
			netExpectedDailyUsd = Math.min(
				jumpNetExpectedDailyUsd,
				evSlotNetDailyUsd,
			);
			turnoverMetrics = {
				turnoverAdverseCostUsd: roundTo(turnoverAdverseCostUsd, 4),
				evSlotNetDailyUsd: roundTo(evSlotNetDailyUsd, 4),
				breakEvenCapturePct,
			};
		}

		eligible.push({
			candidate,
			mid: roundTo(mid, 4),
			bestBid: roundTo(bestBid, 4),
			bestAsk: roundTo(bestAsk, 4),
			metrics: {
				dailyRateUsd: roundTo(candidate.dailyRateUsd, 2),
				maxSpreadCents: roundTo(candidate.maxSpreadCents, 2),
				minSizeShares: roundTo(candidate.minSizeShares, 2),
				poolScoreProxy: roundTo(poolProxy, 2),
				quoteOffsetCents: roundTo(quoteOffsetUsd * 100, 2),
				modeledSharesPerSide: roundTo(modeledSharesPerSide, 2),
				grossDailyRewardUsd: roundTo(grossDailyRewardUsd, 4),
				max1mJumpCents: jump.max1mJumpCents,
				jumps3cPerDay: jump.jumps3cPerDay,
				jumpAdverseCostUsd: jump.jumpAdverseCostUsd,
				netExpectedDailyUsd: roundTo(netExpectedDailyUsd, 4),
				spreadCents: roundTo(spreadUsd * 100, 2),
				hoursToExpiry:
					hoursToExpiry !== null ? roundTo(hoursToExpiry, 2) : null,
				...(turnoverMetrics !== undefined ? turnoverMetrics : {}),
			},
		});
	}

	eligible.sort((a, b) => {
		const diff = b.metrics.netExpectedDailyUsd - a.metrics.netExpectedDailyUsd;
		if (diff !== 0) return diff;
		return compareStrings(a.candidate.conditionId, b.candidate.conditionId);
	});

	const perEvent = new Map<string, number>();
	const ranked: RewardsRankedMarket[] = [];
	for (const row of eligible) {
		const eventKey = row.candidate.eventSlug.trim().toLowerCase();
		const used = perEvent.get(eventKey) ?? 0;
		if (used >= config.maxMarketsPerEvent) {
			excluded.secondary_event_market += 1;
			continue;
		}
		perEvent.set(eventKey, used + 1);
		ranked.push({
			conditionId: row.candidate.conditionId,
			rank: ranked.length + 1,
			eventSlug: row.candidate.eventSlug,
			marketSlug: row.candidate.marketSlug,
			question: row.candidate.question,
			category: row.candidate.category,
			outcomes: row.candidate.outcomes,
			tokenIds: row.candidate.tokenIds,
			mid: row.mid,
			bestBid: row.bestBid,
			bestAsk: row.bestAsk,
			feesEnabled: row.candidate.feesEnabled,
			endDateMs: row.candidate.endDateMs,
			volume24hUsd: row.candidate.volume24hUsd,
			liquidityUsd: row.candidate.liquidityUsd,
			metrics: row.metrics,
		});
	}

	return {
		version: REWARDS_RANKER_VERSION,
		scoringSlotCapUsd: roundTo(slotCapUsd, 2),
		ranked,
		excludedByReason: excluded,
	};
}
