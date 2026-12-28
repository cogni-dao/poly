// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/rewards-ranker`
 * Purpose: Public barrel for the pure versioned `rewards-ranker` selector.
 * Scope: Re-exports only. Zero I/O, no clock, no algorithm-family or guard imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-versions,
 *   work/items/task.1791071197
 * @public
 */

export const REWARDS_RANKER_SELECTOR_ID = "rewards-ranker";

export {
	compareRewardsSeedsByScore,
	REWARDS_PRESELECT_V3_CONFIG,
	type RewardsPreselectConfig,
	type RewardsPreselectSeed,
	roundRobinRewardsSeedsByEvent,
	selectRewardsSeedsToEnrich,
} from "./rules/preselect-seeds";
export {
	computeAnonymousPoolScoreProxy,
	computeJumpRiskSummary,
	computeQuadraticDistanceFactor,
	type JumpLookbackWindow,
	type JumpRiskSummary,
	MAX_SCORING_SLOT_CAP_USD,
	MIN_SCORING_SLOT_CAP_USD,
	REWARDS_RANKER_CONFIG,
	REWARDS_RANKER_VERSION,
	type RewardsBookLevel,
	type RewardsCandidateCategory,
	type RewardsCandidateInput,
	type RewardsCandidateMetrics,
	type RewardsExclusionCounts,
	type RewardsExclusionReason,
	type RewardsLegacyExclusionReason,
	type RewardsPricePoint,
	type RewardsRankedMarket,
	type RewardsRankerConfig,
	type RewardsRankRequest,
	type RewardsRankResult,
	rankRewardsMarkets,
} from "./rules/rank-rewards";
export {
	REWARDS_RANKER_ABSENT_VERSION,
	REWARDS_RANKER_LATEST_VERSION,
	REWARDS_RANKER_V2_CONFIG,
	REWARDS_RANKER_V2_VERSION,
	REWARDS_RANKER_V3_CONFIG,
	REWARDS_RANKER_V3_VERSION,
	REWARDS_RANKER_V4_CONFIG,
	REWARDS_RANKER_V4_VERSION,
	REWARDS_RANKER_V5_CONFIG,
	REWARDS_RANKER_V5_VERSION,
	REWARDS_RANKER_VERSIONS,
	type RewardsRankerVersion,
	type RewardsRankerVersionConfig,
	rankRewardsAtVersion,
	resolveRewardsRankerVersion,
	selectRewardsSeedsAtVersion,
} from "./versions";
