// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/volatility-ranker`
 * Purpose: Public barrel for the pure versioned `volatility-ranker` selector.
 * Scope: Re-exports only. Zero I/O, no clock, no algorithm-family imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar
 * @public
 */

export {
	computeVolatilityLiquidityFactor,
	computeVolatilityMetrics,
	computeVolatilityTrackPriority,
	EMPTY_VOLATILITY_HERO_STATE,
	EMPTY_VOLATILITY_RANK_STATE,
	estimateRemainingMinutesFromClock,
	estimateVolatilityMinutesRemaining,
	rankVolatilityMarkets,
	resolveVolatilityHero,
	VOLATILITY_NOT_STARTED_PERIODS,
	VOLATILITY_RANKER_CONFIG,
	VOLATILITY_RANKER_V2_CONFIG,
	VOLATILITY_RANKER_V2_VERSION,
	VOLATILITY_RANKER_VERSION,
	VOLATILITY_TERMINAL_OR_SUSPENDED_PERIODS,
	type VolatilityCandidateInput,
	type VolatilityChallengerStatus,
	type VolatilityDedupeMode,
	type VolatilityExclusionReason,
	type VolatilityHeroResolution,
	type VolatilityHeroState,
	type VolatilityMarketClass,
	type VolatilityMarketPhase,
	type VolatilityMetrics,
	type VolatilityPricePoint,
	type VolatilityRankedMarket,
	type VolatilityRankerConfig,
	type VolatilityRankRequest,
	type VolatilityRankResult,
	type VolatilityRankState,
	type VolatilityRegime,
} from "./rules/score-volatility";
export {
	rankVolatilityAtVersion,
	resolveVolatilityRankerVersion,
	VOLATILITY_RANKER_ABSENT_VERSION,
	VOLATILITY_RANKER_LATEST_VERSION,
	VOLATILITY_RANKER_VERSIONS,
	type VolatilityRankerVersion,
} from "./versions";
