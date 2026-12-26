// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/runtime`
 * Purpose: Runtime barrel for `poly.rewards-maker` v0.
 * @public
 */

export {
	REWARDS_MAKER_HEARTBEAT_INTERVAL_MS,
	type RewardsMakerBootHelpers,
	type RewardsMakerControlRow,
	type RewardsMakerControlRuntimeDeps,
	type RewardsMakerControlRuntimeHandle,
	type RewardsMakerControlSql,
	type RewardsMakerLaneControlHandle,
	type RewardsMakerLeaderReader,
	type RewardsMakerStopExecutor,
	startRewardsMakerControlRuntime,
} from "./control-runtime";
export {
	type RewardsMakerCandidatesSnapshot,
	type RewardsMakerLaneDeps,
	type RewardsMakerLaneHandle,
	type RewardsMakerSlotCandidate,
	type RewardsMakerSlotHandle,
	startRewardsMakerLane,
} from "./lane";
export {
	createRewardsMakerRuntime,
	REWARDS_MAKER_PLANNER_DIGEST,
	REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
	type RewardsMakerAssignment,
	type RewardsMakerFactsFeed,
	type RewardsMakerMarketFacts,
	type RewardsMakerRewardParamsUpdate,
	type RewardsMakerRuntime,
	type RewardsMakerRuntimeDeps,
} from "./runtime";
