// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/runtime`
 * Purpose: Runtime barrel for `poly.macro-parity`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5078, work/items/subtask.5026
 * @public
 */

export {
	MACRO_PARITY_HEARTBEAT_INTERVAL_MS,
	type MacroParityBootHelpers,
	type MacroParityControlRow,
	type MacroParityControlRuntimeDeps,
	type MacroParityControlRuntimeHandle,
	type MacroParityControlSql,
	type MacroParityLaneControlHandle,
	type MacroParityLeaderReader,
	type MacroParityStopExecutor,
	startMacroParityControlRuntime,
} from "./control-runtime";
export {
	type MacroParityCandidatesSnapshot,
	type MacroParityLaneDeps,
	type MacroParityLaneHandle,
	type MacroParitySlotCandidate,
	type MacroParitySlotHandle,
	startMacroParityLane,
} from "./lane";
export {
	createMacroParityRuntime,
	MACRO_PARITY_PLANNER_DIGEST,
	MACRO_PARITY_RUNTIME_ALGORITHM_ID,
	type MacroParityAssignment,
	type MacroParityFactsFeed,
	type MacroParityMarketFacts,
	type MacroParityRuntime,
	type MacroParityRuntimeDeps,
} from "./runtime";
