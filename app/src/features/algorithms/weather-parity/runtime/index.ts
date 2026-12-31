// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/runtime`
 * Purpose: Runtime barrel for `poly.weather-parity`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5077, work/items/subtask.5023
 * @public
 */

export {
	startWeatherParityControlRuntime,
	WEATHER_PARITY_HEARTBEAT_INTERVAL_MS,
	type WeatherParityBootHelpers,
	type WeatherParityControlRow,
	type WeatherParityControlRuntimeDeps,
	type WeatherParityControlRuntimeHandle,
	type WeatherParityControlSql,
	type WeatherParityLaneControlHandle,
	type WeatherParityLeaderReader,
	type WeatherParityStopExecutor,
} from "./control-runtime";
export {
	startWeatherParityLane,
	type WeatherParityCandidatesSnapshot,
	type WeatherParityLaneDeps,
	type WeatherParityLaneHandle,
	type WeatherParitySlotCandidate,
	type WeatherParitySlotHandle,
} from "./lane";
export {
	computeDstExactPreLockEndUtcMs,
	createWeatherParityRuntime,
	WEATHER_PARITY_PLANNER_DIGEST,
	WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
	type WeatherParityAssignment,
	type WeatherParityFactsFeed,
	type WeatherParityMarketFacts,
	type WeatherParityRuntime,
	type WeatherParityRuntimeDeps,
} from "./runtime";
