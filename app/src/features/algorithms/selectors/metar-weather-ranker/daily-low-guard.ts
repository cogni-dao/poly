// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/metar-weather-ranker/daily-low-guard`
 * Purpose: Pure, zero-I/O fail-closed daily-low temperature contract guard and
 *   selector version configuration layered outside `rules/` so
 *   `METAR_LOCK_PLANNER_DIGEST` stays unchanged while
 *   `metar-weather-ranker/daily-low` admits only daily-low airport-METAR
 *   markets and gates both `MMMX` and `ZGSZ` (`bug.5373`, `story.5076`).
 * Scope: Imports from `./daily-high-guard` and `./rules/rank-metar-weather`
 *   only. Zero I/O, zero clocks, zero env, zero imports leaving `selectors/`.
 * Invariants:
 *   - DETERMINISTIC — canonicalizes and deduplicates by `conditionId` before
 *     counting `non_daily_low_market` so input order never alters output bytes.
 *   - HELD_PRESERVATION — held markets bypass daily-low filtering.
 *   - UNKNOWN_REFUSES — daily-high, contradictory, or ambiguous metadata fails closed.
 *   - MISSING_FIELD_PRECEDENCE — rows with blank identity pass through to
 *     `rankMetarWeatherMarkets` so `missing_field` stays authoritative.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/knowledge/contributions/contrib-poly-flock-leader-conductor-34c245cc,
 *   work/items/story.5076, work/items/bug.5373
 * @public
 */

import {
	classifyMetarTemperatureContract,
	type MetarTemperatureContractInput,
	type MetarWeatherVersionedCandidateInput,
	type MetarWeatherVersionedRankRequest,
} from "./daily-high-guard";
import {
	METAR_WEATHER_RANKER_CONFIG,
	type MetarWeatherRankerConfig,
} from "./rules/rank-metar-weather";

export const METAR_WEATHER_RANKER_DAILY_LOW_VERSION =
	"metar-weather-ranker/daily-low";

/** Gated pending settlement parity reconciliation against Gamma (`MMMX`: `-1°C`; `ZGSZ`: `7/12` historical mismatches). */
export const DEFAULT_METAR_WEATHER_DAILY_LOW_BLOCKED_ICAOS: readonly string[] =
	Object.freeze(["MMMX", "ZGSZ"]);

export const METAR_WEATHER_RANKER_DAILY_LOW_CONFIG: MetarWeatherRankerConfig =
	Object.freeze({
		...METAR_WEATHER_RANKER_CONFIG,
		blockedIcaos: DEFAULT_METAR_WEATHER_DAILY_LOW_BLOCKED_ICAOS,
	});

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalSerialize(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "undefined";
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalSerialize(item)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort(compareStrings);
	const pairs: string[] = [];
	for (const key of keys) {
		const v = record[key];
		if (v === undefined) continue;
		pairs.push(`${JSON.stringify(key)}:${canonicalSerialize(v)}`);
	}
	return `{${pairs.join(",")}}`;
}

export function isDailyLowMetarContract(
	input: MetarTemperatureContractInput,
): boolean {
	return classifyMetarTemperatureContract(input) === "daily_low";
}

/**
 * Canonically deduplicates candidates by `conditionId` and excludes non-held,
 * non-daily-low markets before delegating to `rankMetarWeatherMarkets`.
 */
export function filterDailyLowMetarCandidates(
	request: MetarWeatherVersionedRankRequest,
): {
	readonly surviving: readonly MetarWeatherVersionedCandidateInput[];
	readonly nonDailyLowExcluded: number;
} {
	const heldIds = new Set(
		request.held.map((h) => h.conditionId).filter((id) => id.trim().length > 0),
	);
	const canonical = request.markets
		.map((market) => ({ market, key: canonicalSerialize(market) }))
		.sort(
			(a, b) =>
				compareStrings(a.market.conditionId, b.market.conditionId) ||
				compareStrings(a.key, b.key),
		);
	const seenConditions = new Set<string>();
	const surviving: MetarWeatherVersionedCandidateInput[] = [];
	let nonDailyLowExcluded = 0;

	for (const { market } of canonical) {
		if (seenConditions.has(market.conditionId)) continue;
		seenConditions.add(market.conditionId);

		if (heldIds.has(market.conditionId)) {
			surviving.push(market);
			continue;
		}
		if (
			!market.conditionId.trim() ||
			!market.eventId.trim() ||
			!market.eventSlug.trim()
		) {
			surviving.push(market);
			continue;
		}
		if (
			!isDailyLowMetarContract({
				eventSlug: market.eventSlug,
				eventTitle: market.eventTitle,
				marketSlug: market.marketSlug,
				question: market.question,
			})
		) {
			nonDailyLowExcluded += 1;
			continue;
		}
		surviving.push(market);
	}

	return { surviving, nonDailyLowExcluded };
}
