// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/metar-weather-ranker/daily-high-guard`
 * Purpose: Pure, zero-I/O fail-closed daily-high temperature contract guard
 *   layered outside `rules/` so `METAR_LOCK_PLANNER_DIGEST` stays unchanged
 *   while `rankMetarWeatherAtVersion` rejects daily-low, contradictory, and
 *   ambiguous airport-METAR markets (`bug.5373`).
 * Scope: `import type` from `./rules/rank-metar-weather` only. Zero I/O,
 *   zero clocks, zero env, zero imports leaving `selectors/`.
 * Invariants:
 *   - DETERMINISTIC — canonicalizes and deduplicates by `conditionId` before
 *     counting `non_daily_high_market` so input order never alters output bytes.
 *   - HELD_PRESERVATION — held markets bypass daily-high filtering.
 *   - UNKNOWN_REFUSES — contradictory or ambiguous metadata fails closed.
 *   - MISSING_FIELD_PRECEDENCE — rows with blank identity pass through to
 *     `rankMetarWeatherMarkets` so `missing_field` stays authoritative.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/knowledge/metar-lock-algorithm,
 *   work/items/bug.5373
 * @public
 */

import type {
	MetarWeatherCandidateInput,
	MetarWeatherExclusionCounts,
	MetarWeatherRankRequest,
	MetarWeatherRankResult,
} from "./rules/rank-metar-weather";

export type MetarTemperatureContractKind =
	| "daily_high"
	| "daily_low"
	| "unknown";

export interface MetarTemperatureContractInput {
	readonly eventSlug?: string | null | undefined;
	readonly eventTitle?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
	readonly question?: string | null | undefined;
}

export interface MetarWeatherVersionedCandidateInput
	extends MetarWeatherCandidateInput {
	readonly question?: string | null | undefined;
	readonly eventTitle?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
}

export interface MetarWeatherVersionedRankRequest
	extends Omit<MetarWeatherRankRequest, "markets"> {
	readonly markets: readonly MetarWeatherVersionedCandidateInput[];
}

export type MetarWeatherVersionedExclusionCounts = Readonly<
	MetarWeatherExclusionCounts & {
		readonly non_daily_high_market: number;
	}
>;

export interface MetarWeatherVersionedRankResult
	extends Omit<MetarWeatherRankResult, "excludedByReason"> {
	readonly excludedByReason: MetarWeatherVersionedExclusionCounts;
}

const DAILY_LOW_TEMP_RE =
	/\b(?:lowest|minimum|min|coldest)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:low|min(?:imum)?)\s+temp(?:erature)?\b|\blow\s+temp(?:erature)?\b/;
const DAILY_HIGH_TEMP_RE =
	/\b(?:highest|maximum|max)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:high|max(?:imum)?)\s+temp(?:erature)?\b/;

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

function normalizeContractText(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/['’]+/g, "")
		.replace(/[-_]+/g, " ")
		.replace(/\s+/g, " ");
}

/**
 * Mirrors `classifyMetarTemperatureContract` in `metar-weather-parser.ts`
 * (locked by cross-copy parity test; selectors cannot import outside `selectors/`).
 */
export function classifyMetarTemperatureContract(
	input: MetarTemperatureContractInput,
): MetarTemperatureContractKind {
	const fields = [
		input.eventSlug,
		input.eventTitle,
		input.marketSlug,
		input.question,
	]
		.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		.map(normalizeContractText);
	if (fields.length === 0) return "unknown";
	let hasLow = false;
	let hasHigh = false;
	for (const f of fields) {
		if (DAILY_LOW_TEMP_RE.test(f)) hasLow = true;
		if (DAILY_HIGH_TEMP_RE.test(f)) hasHigh = true;
	}
	if (hasLow && hasHigh) return "unknown";
	if (hasLow) return "daily_low";
	if (hasHigh) return "daily_high";
	return "unknown";
}

export function isDailyHighMetarContract(
	input: MetarTemperatureContractInput,
): boolean {
	return classifyMetarTemperatureContract(input) === "daily_high";
}

/**
 * Canonically deduplicates candidates by `conditionId` and excludes non-held,
 * non-daily-high markets before delegating to `rankMetarWeatherMarkets`.
 */
export function filterDailyHighMetarCandidates(
	request: MetarWeatherVersionedRankRequest,
): {
	readonly surviving: readonly MetarWeatherVersionedCandidateInput[];
	readonly nonDailyHighExcluded: number;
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
	let nonDailyHighExcluded = 0;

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
			!isDailyHighMetarContract({
				eventSlug: market.eventSlug,
				eventTitle: market.eventTitle,
				marketSlug: market.marketSlug,
				question: market.question,
			})
		) {
			nonDailyHighExcluded += 1;
			continue;
		}
		surviving.push(market);
	}

	return { surviving, nonDailyHighExcluded };
}
