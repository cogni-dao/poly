// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker`
 * Purpose: Pure barrel for the `poly.rewards-maker` Liquidity Rewards family.
 * Scope: Pure exports only. Never exports `./runtime`.
 * @public
 */

export { REWARDS_MAKER_CONTROL } from "./control";
export {
	RewardsMakerConfigSchema,
	RewardsMakerInputSchema,
	rewardsMakerDefinition,
	rewardsMakerPlugin,
} from "./definition";
export {
	joinRewardsMakerInput,
	REWARDS_MAKER_INPUT_CONTRACT_V2,
	type RewardsMakerRunFacts,
	type RewardsMakerSplitFacts,
	splitRewardsMakerInput,
} from "./planner/input-split";
export {
	DEFAULT_REWARDS_MAKER_CONFIG,
	planRewardsMakerQuotes,
	REWARDS_MAKER_ALGORITHM_ID,
	REWARDS_MAKER_REASONS,
	type RewardsMakerBookTop,
	type RewardsMakerCancellation,
	type RewardsMakerConfig,
	type RewardsMakerDesiredOrder,
	type RewardsMakerHolding,
	type RewardsMakerInput,
	type RewardsMakerOpenOrder,
	type RewardsMakerPlan,
	type RewardsMakerPricingRegime,
	type RewardsMakerReason,
	type RewardsMakerWeatherFloor,
} from "./planner/plan";
export { REWARDS_MAKER_REASON_CLASSES } from "./reason-classes";
export {
	planRewardsMakerWithFeatures,
	type RewardsMakerFeatureInput,
} from "./regime-gate";
