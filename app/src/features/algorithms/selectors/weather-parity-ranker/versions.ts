// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/weather-parity-ranker/versions`
 * Purpose: Append-only version registry for the `weather-parity-ranker` selector.
 * Scope: Pure data plus `Object.hasOwn` resolver. Zero I/O, no clock.
 * Invariants:
 *   - FROZEN_VERSIONS — append-only; new calibrations ship as new version ids.
 *   - ABSENT_IS_PINNED — absent version resolves to `WEATHER_PARITY_RANKER_ABSENT_VERSION`.
 *   - UNKNOWN_IS_REFUSED — unknown or prototype keys (`__proto__`, `toString`) return `null`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5077
 * @public
 */

import {
	rankExactIcaoWeatherMarkets,
	WEATHER_PARITY_RANKER_CONFIG,
	WEATHER_PARITY_RANKER_VERSION,
	type WeatherParityRankerConfig,
	type WeatherParityRankRequest,
	type WeatherParityRankResult,
} from "./rules/rank-exact-icao-weather";

export const WEATHER_PARITY_RANKER_VERSIONS: Readonly<
	Record<string, WeatherParityRankerConfig>
> = Object.freeze({
	[WEATHER_PARITY_RANKER_VERSION]: WEATHER_PARITY_RANKER_CONFIG,
});

export const WEATHER_PARITY_RANKER_ABSENT_VERSION =
	WEATHER_PARITY_RANKER_VERSION;

export interface WeatherParityRankerVersion {
	readonly id: string;
	readonly config: WeatherParityRankerConfig;
}

/** Resolve a version string using `Object.hasOwn` so prototype keys fail closed as `null`. */
export function resolveWeatherParityRankerVersion(
	version: string | undefined,
): WeatherParityRankerVersion | null {
	const id = version ?? WEATHER_PARITY_RANKER_ABSENT_VERSION;
	if (!Object.hasOwn(WEATHER_PARITY_RANKER_VERSIONS, id)) return null;
	const config = WEATHER_PARITY_RANKER_VERSIONS[id];
	return config ? { id, config } : null;
}

/** Rank one complete US daily weather universe snapshot at a resolved version. */
export function rankWeatherParityAtVersion(
	version: WeatherParityRankerVersion,
	request: WeatherParityRankRequest,
): WeatherParityRankResult {
	const base = rankExactIcaoWeatherMarkets(request, version.config);
	return {
		...base,
		version: version.id,
	};
}
