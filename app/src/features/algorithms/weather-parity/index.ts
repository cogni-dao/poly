// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity`
 * Purpose: Pure barrel for the `poly.weather-parity` algorithm family.
 * Scope: Pure exports only. Never exports `./runtime`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077
 * @public
 */

export { WEATHER_PARITY_CONTROL } from "./control";
export {
	WeatherParityConfigSchema,
	WeatherParityInputSchema,
	weatherParityDefinition,
	weatherParityPlugin,
} from "./definition";
export { projectWeatherParityTrace } from "./market-trace";
export {
	buildKalshiCdf,
	CDF_MIN_VALID_BRACKETS,
	CDF_RAW_SUM_MAX,
	CDF_RAW_SUM_MIN,
	DEFAULT_CDF_TAIL_TAU_F,
	evalCdf,
	findMatchedBracketHalfSpread,
	PROB_CLAMP_MAX,
	PROB_CLAMP_MIN,
	probShifted,
	type WeatherParityCdf,
	type WeatherParityLadderBracket,
} from "./planner/cdf-shift";
export {
	joinWeatherParityInput,
	splitWeatherParityInput,
	WEATHER_PARITY_INPUT_CONTRACT,
	type WeatherParityReferenceLadderTimes,
	type WeatherParityRunFacts,
	type WeatherParitySplitFacts,
	type WeatherParitySplitReferenceLadder,
} from "./planner/input-split";
export {
	ceilToTick,
	DEFAULT_WEATHER_PARITY_CONFIG,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	MAX_LADDER_BRACKETS,
	MIN_WEATHER_PARITY_BID_DEPTH_SHARES,
	planWeatherParityOrders,
	WEATHER_PARITY_ALGORITHM_ID,
	WEATHER_PARITY_CODE_VERSION,
	WEATHER_PARITY_CONFIG_CONTRACT,
	WEATHER_PARITY_REASONS,
	type WeatherParityBookTop,
	type WeatherParityCancellation,
	type WeatherParityConfig,
	type WeatherParityConfigTemperatureMode,
	type WeatherParityDesiredOrder,
	type WeatherParityInput,
	type WeatherParityOpenOrder,
	type WeatherParityPlan,
	type WeatherParityReason,
	type WeatherParityReferenceLadder,
	type WeatherParityTemperatureMode,
} from "./planner/plan";
export { WEATHER_PARITY_REASON_CLASSES } from "./reason-classes";
