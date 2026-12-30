// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/metar-weather-ranker/versions`
 * Purpose: Append-only version registry for the `metar-weather-ranker` selector.
 * Scope: Pure data plus `Object.hasOwn` resolver. Zero I/O, no clock.
 * Invariants:
 *   - FROZEN_VERSIONS — append-only; new calibrations ship as new version ids.
 *   - ABSENT_IS_PINNED — absent version resolves to `METAR_WEATHER_RANKER_ABSENT_VERSION`.
 *   - UNKNOWN_IS_REFUSED — unknown or prototype keys (`__proto__`, `toString`) return `null`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5073
 * @public
 */

import {
	filterDailyHighMetarCandidates,
	type MetarWeatherVersionedRankRequest,
	type MetarWeatherVersionedRankResult,
} from "./daily-high-guard";
import {
	METAR_WEATHER_RANKER_CONFIG,
	METAR_WEATHER_RANKER_VERSION,
	type MetarWeatherRankerConfig,
	rankMetarWeatherMarkets,
} from "./rules/rank-metar-weather";

export const METAR_WEATHER_RANKER_VERSIONS: Readonly<
	Record<string, MetarWeatherRankerConfig>
> = Object.freeze({
	[METAR_WEATHER_RANKER_VERSION]: METAR_WEATHER_RANKER_CONFIG,
});

export const METAR_WEATHER_RANKER_ABSENT_VERSION = METAR_WEATHER_RANKER_VERSION;

export interface MetarWeatherRankerVersion {
	readonly id: string;
	readonly config: MetarWeatherRankerConfig;
}

/** Resolve a version string using `Object.hasOwn` so prototype keys fail closed as `null`. */
export function resolveMetarWeatherRankerVersion(
	version: string | undefined,
): MetarWeatherRankerVersion | null {
	const id = version ?? METAR_WEATHER_RANKER_ABSENT_VERSION;
	if (!Object.hasOwn(METAR_WEATHER_RANKER_VERSIONS, id)) return null;
	const config = METAR_WEATHER_RANKER_VERSIONS[id];
	return config ? { id, config } : null;
}

/** Rank one complete daily-high weather universe snapshot at a resolved version. */
export function rankMetarWeatherAtVersion(
	version: MetarWeatherRankerVersion,
	request: MetarWeatherVersionedRankRequest,
): MetarWeatherVersionedRankResult {
	const { surviving, nonDailyHighExcluded } =
		filterDailyHighMetarCandidates(request);
	const base = rankMetarWeatherMarkets(
		{ ...request, markets: surviving },
		version.config,
	);
	return {
		...base,
		version: version.id,
		excludedByReason: {
			...base.excludedByReason,
			non_daily_high_market: nonDailyHighExcluded,
		},
	};
}
