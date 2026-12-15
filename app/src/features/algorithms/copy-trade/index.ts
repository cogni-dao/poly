// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/copy-trade`
 * Purpose: Strictly pure public barrel for the `copy-trade` algorithm family.
 * Scope: Re-exports pure control descriptors, definitions, schemas, budget
 *   math, cohort math, and types only. Runtime modules live under `./runtime`.
 * @public
 */

export { targetIdFromWallet } from "@/shared/util/poly-target-id";
export { COPY_TRADE_CONTROL } from "./control";
export {
	algorithmIdForSizingKind,
	copyTradeDefinitions,
	copyTradePlugin,
	type FillAlgorithmConfig,
	fillAlgorithmConfig,
	type PositionGapAlgorithmConfig,
	positionGapDefinition,
} from "./definition";
export {
	analyzeTargetDominance,
	applySizingPolicy,
	planRequiresTargetPosition,
	targetVwapForToken,
} from "./planner/plan-mirror";
export { positionCostUsdc } from "./planner/position-cost";
export {
	type EffectivePositionGapBudget,
	effectivePositionGapBudget,
	type PositionGapBudgetAllocationStatus,
	type PositionGapBudgetGroup,
	summarizePositionGapBudgetGroup,
} from "./planner/position-gap-budget";
export {
	type PositionGapCohortCreation,
	type PositionGapCohortReduction,
	type PositionGapCohortSourceKind,
	type PositionGapCohortState,
	type PositionGapNetTargetPosition,
	type PositionGapTargetActivity,
	projectPositionGapCohorts,
} from "./planner/position-gap-cohorts";
export {
	joinPositionGapInput,
	POSITION_GAP_INPUT_CONTRACT_V3,
	type PositionGapBookFactsV3,
	type PositionGapRunFactsV1,
	splitPositionGapInput,
} from "./planner/position-gap-v3/input-split";
export type {
	NettedTargetPositionV1,
	PositionGapBookInputV1,
	PositionGapBookPlanV1,
	PositionGapCandidateV1,
	PositionGapHoldingV1,
	PositionGapOpenBuyOrderV1,
	PositionGapPriceCohortV1,
	PositionGapUnmanagedBuyExposureV1,
	PositionGapVenueConditionV1,
} from "./planner/position-gap-v3/model";
export { netTargetBook } from "./planner/position-gap-v3/netting";
export {
	buildWalletStatistic,
	snapshotForTargetWallet,
} from "./planner/target-percentile-snapshots";
export {
	aggregatePositionRows,
	type MirrorPlan,
	type MirrorPositionView,
	type MirrorReason,
	MirrorReasonSchema,
	type MirrorTargetConfig,
	MirrorTargetConfigSchema,
	type PlacementPolicy,
	type PlanMirrorInput,
	type PositionBranch,
	type PositionFollowupPolicy,
	type PositionGapSizingPolicy,
	type RuntimeState,
	RuntimeStateSchema,
	type SizingPolicy,
	SizingPolicySchema,
	type TargetConditionPositionView,
	type TargetPortfolioValueRead,
	type TargetPositionRead,
	type WalletSizeStatistic,
	WalletSizeStatisticSchema,
} from "./planner/types";
