// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/metar-weather-ranker`
 * Purpose: Public barrel for the pure versioned `metar-weather-ranker` selector.
 * Scope: Re-exports only. Zero I/O, no clock, no algorithm-family or guard imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5073
 * @public
 */

export const METAR_WEATHER_RANKER_SELECTOR_ID = "metar-weather-ranker";

export {
	classifyMetarTemperatureContract,
	isDailyHighMetarContract,
	type MetarTemperatureContractInput,
	type MetarTemperatureContractKind,
	type MetarWeatherVersionedCandidateInput,
	type MetarWeatherVersionedExclusionCounts,
	type MetarWeatherVersionedRankRequest,
	type MetarWeatherVersionedRankResult,
} from "./daily-high-guard";
export {
	DEFAULT_METAR_WEATHER_DAILY_LOW_BLOCKED_ICAOS,
	filterDailyLowMetarCandidates,
	isDailyLowMetarContract,
	METAR_WEATHER_RANKER_DAILY_LOW_CONFIG,
	METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
} from "./daily-low-guard";
export {
	DEFAULT_METAR_WEATHER_ALLOWED_ICAOS,
	DEFAULT_METAR_WEATHER_BLOCKED_ICAOS,
	METAR_WEATHER_RANKER_CONFIG,
	METAR_WEATHER_RANKER_VERSION,
	type MetarWeatherCandidateInput,
	type MetarWeatherExclusionCounts,
	type MetarWeatherExclusionReason,
	type MetarWeatherHeldMarket,
	type MetarWeatherKeepEntry,
	type MetarWeatherRankedMarket,
	type MetarWeatherRankerConfig,
	type MetarWeatherRankRequest,
	type MetarWeatherRankResult,
	rankMetarWeatherMarkets,
} from "./rules/rank-metar-weather";
export {
	METAR_WEATHER_RANKER_ABSENT_VERSION,
	METAR_WEATHER_RANKER_VERSIONS,
	type MetarWeatherDailyLowVersionedExclusionCounts,
	type MetarWeatherDailyLowVersionedRankResult,
	type MetarWeatherRankerVersion,
	rankMetarWeatherAtVersion,
	resolveMetarWeatherRankerVersion,
} from "./versions";
