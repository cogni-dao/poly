// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/runtime`
 * Purpose: Runtime barrel for `poly.metar-lock`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5073
 * @public
 */

export {
	METAR_LOCK_HEARTBEAT_INTERVAL_MS,
	type MetarLockBootHelpers,
	type MetarLockControlRow,
	type MetarLockControlRuntimeDeps,
	type MetarLockControlRuntimeHandle,
	type MetarLockControlSql,
	type MetarLockLaneControlHandle,
	type MetarLockLeaderReader,
	type MetarLockStopExecutor,
	startMetarLockControlRuntime,
} from "./control-runtime";
export {
	type MetarLockCandidatesSnapshot,
	type MetarLockLaneDeps,
	type MetarLockLaneHandle,
	type MetarLockSlotCandidate,
	type MetarLockSlotHandle,
	startMetarLockLane,
} from "./lane";
export { METAR_LOCK_POST_TROUGH_PLANNER_DIGEST } from "./post-trough-digest";
export {
	createMetarLockRuntime,
	METAR_LOCK_PLANNER_DIGEST,
	METAR_LOCK_RUNTIME_ALGORITHM_ID,
	type MetarLockAssignment,
	type MetarLockFactsFeed,
	type MetarLockMarketFacts,
	type MetarLockRuntime,
	type MetarLockRuntimeDeps,
} from "./runtime";
