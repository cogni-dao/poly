// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/weather-parity-ranker/rules/rank-exact-icao-weather`
 * Purpose: Pure, deterministic selector (`weather-parity-ranker/exact-icao`)
 *   ordering complete Polymarket daily US airport weather market snapshots for
 *   `poly.weather-parity`. Restricts admission strictly to the 15 exact-ICAO US
 *   stations whose Polymarket settlement station matches Kalshi's CLI airport;
 *   hard-rejects offset/non-US stations (`KLGA`, `KNYC`, `KORD`, `KMDW`, `MMMX`,
 *   `ZGSZ`, and all unknown stations).
 * Scope: Pure. Zero I/O, zero external imports, no clock, no randomness, no
 *   algorithm-family or assignment-guard imports.
 * Invariants:
 *   - DETERMINISTIC — identical input yields identical output bytes in any
 *     input order (canonical dedup, tie-break `liquidityUsd DESC`, then
 *     `hoursToDayEnd ASC`, then `conditionId ASC`).
 *   - COMPLETE_SCAN — incomplete snapshots (`scanComplete !== true`) admit zero
 *     new markets and emit empty `paper`, keeping held sessions only.
 *   - HELD_PRESERVATION — held markets bypass non-held admission gates, stay in
 *     `ranked` and `keep`, and count toward `maxMarketsPerEvent` when set.
 *   - UNKNOWN_REFUSES — missing/malformed required facts refuse non-held entry
 *     with an explicit named exclusion reason.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5077
 * @public
 */

export const WEATHER_PARITY_RANKER_VERSION = "weather-parity-ranker/exact-icao";

/** Sorted 15-station exact-ICAO US allowlist matching Kalshi climate stations. */
export const DEFAULT_WEATHER_PARITY_ALLOWED_ICAOS: readonly string[] =
	Object.freeze([
		"KATL",
		"KAUS",
		"KBOS",
		"KDCA",
		"KDEN",
		"KDFW",
		"KHOU",
		"KLAS",
		"KLAX",
		"KMIA",
		"KMSP",
		"KPHL",
		"KPHX",
		"KSEA",
		"KSFO",
	]);

/** Explicitly rejected station-mismatch / international ICAOs. */
export const DEFAULT_WEATHER_PARITY_BLOCKED_ICAOS: readonly string[] =
	Object.freeze(["KLGA", "KMDW", "KNYC", "KORD", "MMMX", "ZGSZ"]);

export type WeatherParityExclusionReason =
	| "missing_field"
	| "closed"
	| "not_accepting_orders"
	| "uma_disputed"
	| "non_fahrenheit_unit"
	| "unsupported_temperature_mode"
	| "blocked_icao"
	| "unverified_icao"
	| "outside_time_window"
	| "wide_spread"
	| "max_markets_per_event";

export type WeatherParityExclusionCounts = Readonly<
	Record<WeatherParityExclusionReason, number>
>;

export type WeatherParitySelectorTemperatureMode = "daily_high" | "daily_low";

export interface WeatherParityCandidateInput {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly stationIcao: string;
	readonly temperatureMode: WeatherParitySelectorTemperatureMode | string;
	readonly bracketLabel: string;
	readonly unit: "C" | "F" | string;
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly closed: boolean | null;
	readonly acceptingOrders: boolean | null;
	readonly umaDisputed?: boolean | null | undefined;
	readonly pendingReview?: boolean | null | undefined;
	readonly dayEndUtcMs: number;
	readonly liquidityUsd?: number | null | undefined;
	readonly spreadCents?: number | null | undefined;
}

export interface WeatherParityHeldMarket {
	readonly conditionId: string;
}

export interface WeatherParityRankerConfig {
	readonly allowedIcaos: readonly string[];
	readonly blockedIcaos: readonly string[];
	readonly minHoursToDayEndHigh: number;
	readonly minHoursToDayEndLow: number;
	readonly maxHoursToDayEnd: number;
	readonly maxSpreadCents: number;
	readonly maxMarketsPerEvent: number | null;
}

export const WEATHER_PARITY_RANKER_CONFIG: WeatherParityRankerConfig =
	Object.freeze({
		allowedIcaos: DEFAULT_WEATHER_PARITY_ALLOWED_ICAOS,
		blockedIcaos: DEFAULT_WEATHER_PARITY_BLOCKED_ICAOS,
		minHoursToDayEndHigh: 12,
		minHoursToDayEndLow: 18,
		maxHoursToDayEnd: 52,
		maxSpreadCents: 18,
		maxMarketsPerEvent: null,
	});

export interface WeatherParityRankRequest {
	readonly markets: readonly WeatherParityCandidateInput[];
	readonly held: readonly WeatherParityHeldMarket[];
	readonly nowMs: number;
	readonly scanComplete: boolean;
	readonly liveSlots: number;
	readonly paperSlots: number;
}

export interface WeatherParityRankedMarket {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly stationIcao: string;
	readonly temperatureMode: string;
	readonly bracketLabel: string;
	readonly hoursToDayEnd: number | null;
	readonly held: boolean;
}

export interface WeatherParityKeepEntry {
	readonly conditionId: string;
	readonly rank: number | null;
}

export interface WeatherParityRankResult {
	readonly version: string;
	readonly scanComplete: boolean;
	readonly ranked: readonly WeatherParityRankedMarket[];
	readonly keep: readonly WeatherParityKeepEntry[];
	readonly admit: readonly string[];
	readonly live: readonly string[];
	readonly paper: readonly string[];
	readonly excludedByReason: WeatherParityExclusionCounts;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function round4(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const rounded = Math.round(value * 10_000) / 10_000;
	return rounded === 0 ? 0 : rounded;
}

function finiteNonNegSlots(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function isValidTickSize(tickSize: number | null): boolean {
	if (
		typeof tickSize !== "number" ||
		!Number.isFinite(tickSize) ||
		tickSize <= 0 ||
		tickSize > 0.1
	) {
		return false;
	}
	const scale = Math.round(1 / tickSize);
	if (!Number.isInteger(scale) || scale <= 0) return false;
	return Math.abs(scale * tickSize - 1) <= 1e-6;
}

function emptyExclusionCounts(): Record<WeatherParityExclusionReason, number> {
	return {
		missing_field: 0,
		closed: 0,
		not_accepting_orders: 0,
		uma_disputed: 0,
		non_fahrenheit_unit: 0,
		unsupported_temperature_mode: 0,
		blocked_icao: 0,
		unverified_icao: 0,
		outside_time_window: 0,
		wide_spread: 0,
		max_markets_per_event: 0,
	};
}

function isMissingRequiredField(
	candidate: WeatherParityCandidateInput,
	nowMsValid: boolean,
): boolean {
	if (!nowMsValid) return true;
	if (
		!candidate.conditionId.trim() ||
		!candidate.eventId.trim() ||
		!candidate.eventSlug.trim() ||
		!candidate.stationIcao.trim() ||
		!candidate.bracketLabel.trim() ||
		!candidate.yesTokenId.trim() ||
		!candidate.noTokenId.trim()
	) {
		return true;
	}
	if (candidate.yesTokenId === candidate.noTokenId) return true;
	if (
		candidate.bracketMinInclusive === null &&
		candidate.bracketMaxInclusive === null
	) {
		return true;
	}
	if (
		candidate.bracketMinInclusive !== null &&
		!Number.isFinite(candidate.bracketMinInclusive)
	) {
		return true;
	}
	if (
		candidate.bracketMaxInclusive !== null &&
		!Number.isFinite(candidate.bracketMaxInclusive)
	) {
		return true;
	}
	if (
		candidate.bracketMinInclusive !== null &&
		candidate.bracketMaxInclusive !== null &&
		candidate.bracketMinInclusive > candidate.bracketMaxInclusive
	) {
		return true;
	}
	if (!isValidTickSize(candidate.tickSize)) return true;
	if (
		candidate.minOrderShares === null ||
		!Number.isFinite(candidate.minOrderShares) ||
		candidate.minOrderShares <= 0
	) {
		return true;
	}
	if (!Number.isFinite(candidate.dayEndUtcMs)) return true;
	if (candidate.closed === null || candidate.acceptingOrders === null) {
		return true;
	}
	return false;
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

/**
 * Pure selector ranking one complete Polymarket US daily weather universe
 * snapshot for exact-ICAO shifted-Kalshi parity. Output bytes are invariant to
 * input array ordering.
 */
export function rankExactIcaoWeatherMarkets(
	request: WeatherParityRankRequest,
	config: WeatherParityRankerConfig = WEATHER_PARITY_RANKER_CONFIG,
): WeatherParityRankResult {
	const excluded = emptyExclusionCounts();
	const allowedSet = new Set(
		config.allowedIcaos.map((id) => id.trim().toUpperCase()),
	);
	const blockedSet = new Set(
		config.blockedIcaos.map((id) => id.trim().toUpperCase()),
	);
	const heldIds = new Set(
		request.held.map((h) => h.conditionId).filter((id) => id.trim().length > 0),
	);
	const nowMsValid = Number.isFinite(request.nowMs);

	const canonical = request.markets
		.map((market) => ({ market, key: canonicalSerialize(market) }))
		.sort(
			(a, b) =>
				compareStrings(a.market.conditionId, b.market.conditionId) ||
				compareStrings(a.key, b.key),
		);
	const deduped: WeatherParityCandidateInput[] = [];
	const seenConditions = new Set<string>();
	for (const { market } of canonical) {
		if (seenConditions.has(market.conditionId)) continue;
		seenConditions.add(market.conditionId);
		deduped.push(market);
	}

	const surviving: Array<{
		readonly conditionId: string;
		readonly eventId: string;
		readonly eventSlug: string;
		readonly stationIcao: string;
		readonly temperatureMode: string;
		readonly bracketLabel: string;
		readonly hoursToDayEnd: number | null;
		readonly sortLiquidity: number;
		readonly sortHours: number;
		readonly held: boolean;
	}> = [];

	for (const candidate of deduped) {
		const isHeld = heldIds.has(candidate.conditionId);
		const icao = candidate.stationIcao.trim().toUpperCase();
		const rawHours =
			nowMsValid && Number.isFinite(candidate.dayEndUtcMs)
				? (candidate.dayEndUtcMs - request.nowMs) / 3_600_000
				: Number.NaN;
		const hoursToDayEnd = Number.isFinite(rawHours) ? round4(rawHours) : null;

		if (!isHeld) {
			if (isMissingRequiredField(candidate, nowMsValid)) {
				excluded.missing_field += 1;
				continue;
			}
			if (candidate.closed === true) {
				excluded.closed += 1;
				continue;
			}
			if (candidate.acceptingOrders !== true) {
				excluded.not_accepting_orders += 1;
				continue;
			}
			if (candidate.umaDisputed === true || candidate.pendingReview === true) {
				excluded.uma_disputed += 1;
				continue;
			}
			if (candidate.unit !== "F") {
				excluded.non_fahrenheit_unit += 1;
				continue;
			}
			if (
				candidate.temperatureMode !== "daily_high" &&
				candidate.temperatureMode !== "daily_low"
			) {
				excluded.unsupported_temperature_mode += 1;
				continue;
			}
			if (blockedSet.has(icao)) {
				excluded.blocked_icao += 1;
				continue;
			}
			if (!allowedSet.has(icao)) {
				excluded.unverified_icao += 1;
				continue;
			}
			const minHours =
				candidate.temperatureMode === "daily_low"
					? config.minHoursToDayEndLow
					: config.minHoursToDayEndHigh;
			if (
				!Number.isFinite(rawHours) ||
				rawHours <= minHours ||
				rawHours > config.maxHoursToDayEnd
			) {
				excluded.outside_time_window += 1;
				continue;
			}
			if (
				typeof candidate.spreadCents === "number" &&
				Number.isFinite(candidate.spreadCents) &&
				candidate.spreadCents > config.maxSpreadCents
			) {
				excluded.wide_spread += 1;
				continue;
			}
		}

		const sortLiquidity =
			typeof candidate.liquidityUsd === "number" &&
			Number.isFinite(candidate.liquidityUsd) &&
			candidate.liquidityUsd >= 0
				? candidate.liquidityUsd
				: Number.NEGATIVE_INFINITY;
		surviving.push({
			conditionId: candidate.conditionId,
			eventId: candidate.eventId,
			eventSlug: candidate.eventSlug,
			stationIcao: icao,
			temperatureMode: candidate.temperatureMode,
			bracketLabel: candidate.bracketLabel,
			hoursToDayEnd,
			sortLiquidity,
			sortHours: Number.isFinite(rawHours)
				? rawHours
				: Number.POSITIVE_INFINITY,
			held: isHeld,
		});
	}

	surviving.sort((a, b) => {
		if (a.sortLiquidity !== b.sortLiquidity) {
			return b.sortLiquidity - a.sortLiquidity;
		}
		if (a.sortHours !== b.sortHours) return a.sortHours - b.sortHours;
		return compareStrings(a.conditionId, b.conditionId);
	});

	const safeCap =
		config.maxMarketsPerEvent !== null &&
		Number.isFinite(config.maxMarketsPerEvent) &&
		config.maxMarketsPerEvent >= 0
			? Math.floor(config.maxMarketsPerEvent)
			: null;
	const eventCounts = new Map<string, number>();
	if (safeCap !== null) {
		for (const row of surviving) {
			if (!row.held) continue;
			const eventKey = row.eventId.trim().toLowerCase();
			if (eventKey.length > 0) {
				eventCounts.set(eventKey, (eventCounts.get(eventKey) ?? 0) + 1);
			}
		}
	}

	const ranked: WeatherParityRankedMarket[] = [];
	for (const row of surviving) {
		if (!row.held && safeCap !== null) {
			const eventKey = row.eventId.trim().toLowerCase();
			if (eventKey.length > 0) {
				const count = eventCounts.get(eventKey) ?? 0;
				if (count >= safeCap) {
					excluded.max_markets_per_event += 1;
					continue;
				}
				eventCounts.set(eventKey, count + 1);
			}
		}
		ranked.push({
			conditionId: row.conditionId,
			rank: ranked.length + 1,
			eventId: row.eventId,
			eventSlug: row.eventSlug,
			stationIcao: row.stationIcao,
			temperatureMode: row.temperatureMode,
			bracketLabel: row.bracketLabel,
			hoursToDayEnd: row.hoursToDayEnd,
			held: row.held,
		});
	}

	const rankOf = new Map(
		ranked.map((entry) => [entry.conditionId, entry.rank]),
	);
	const keep: WeatherParityKeepEntry[] = [...heldIds]
		.map((conditionId) => ({
			conditionId,
			rank: rankOf.get(conditionId) ?? null,
		}))
		.sort(
			(a, b) =>
				(a.rank ?? Number.POSITIVE_INFINITY) -
					(b.rank ?? Number.POSITIVE_INFINITY) ||
				compareStrings(a.conditionId, b.conditionId),
		);

	const scanComplete = request.scanComplete === true;
	const liveSlots = finiteNonNegSlots(request.liveSlots);
	const paperSlots = finiteNonNegSlots(request.paperSlots);
	if (!scanComplete) {
		return {
			version: WEATHER_PARITY_RANKER_VERSION,
			scanComplete: false,
			ranked,
			keep,
			admit: [],
			live: keep.map((entry) => entry.conditionId),
			paper: [],
			excludedByReason: excluded,
		};
	}

	const admit = ranked
		.filter(
			(entry) => entry.rank <= liveSlots && !heldIds.has(entry.conditionId),
		)
		.map((entry) => entry.conditionId);
	const free = Math.max(0, liveSlots - keep.length);
	const live = [
		...keep.map((entry) => entry.conditionId),
		...admit.slice(0, free),
	];
	const liveSet = new Set(live);
	const paper = ranked
		.filter(
			(entry) =>
				!liveSet.has(entry.conditionId) && !heldIds.has(entry.conditionId),
		)
		.slice(0, paperSlots)
		.map((entry) => entry.conditionId);

	return {
		version: WEATHER_PARITY_RANKER_VERSION,
		scanComplete: true,
		ranked,
		keep,
		admit,
		live,
		paper,
		excludedByReason: excluded,
	};
}
