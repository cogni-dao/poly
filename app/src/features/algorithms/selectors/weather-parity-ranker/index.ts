// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/weather-parity-ranker`
 * Purpose: Public barrel for the pure versioned `weather-parity-ranker` selector.
 * Scope: Re-exports only. Zero I/O, no clock, no algorithm-family or guard imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5077
 * @public
 */

export const WEATHER_PARITY_RANKER_SELECTOR_ID = "weather-parity-ranker";

export {
	DEFAULT_WEATHER_PARITY_ALLOWED_ICAOS,
	DEFAULT_WEATHER_PARITY_BLOCKED_ICAOS,
	rankExactIcaoWeatherMarkets,
	WEATHER_PARITY_RANKER_CONFIG,
	WEATHER_PARITY_RANKER_VERSION,
	type WeatherParityCandidateInput,
	type WeatherParityExclusionCounts,
	type WeatherParityExclusionReason,
	type WeatherParityHeldMarket,
	type WeatherParityKeepEntry,
	type WeatherParityRankedMarket,
	type WeatherParityRankerConfig,
	type WeatherParityRankRequest,
	type WeatherParityRankResult,
	type WeatherParitySelectorTemperatureMode,
} from "./rules/rank-exact-icao-weather";
export {
	rankWeatherParityAtVersion,
	resolveWeatherParityRankerVersion,
	WEATHER_PARITY_RANKER_ABSENT_VERSION,
	WEATHER_PARITY_RANKER_VERSIONS,
	type WeatherParityRankerVersion,
} from "./versions";
