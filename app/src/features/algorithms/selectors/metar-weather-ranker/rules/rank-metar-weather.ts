// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/metar-weather-ranker/rules/rank-metar-weather`
 * Purpose: Pure, deterministic selector (`metar-weather-ranker/v1`) ordering
 *   complete Polymarket daily airport-METAR weather market snapshots for
 *   `poly.metar-lock`. Enforces `COMPLETE_SCAN`, `HELD_PRESERVATION`, verified
 *   ICAO allowlisting (with `MMMX` gated pending `-1°C` reconciliation), active
 *   accepting/non-disputed gates, day-end window bounds, and per-event slot caps.
 * Scope: Pure. Zero I/O, zero external imports, no clock, no randomness, no
 *   algorithm-family or assignment-guard imports.
 * Invariants:
 *   - DETERMINISTIC — identical input yields identical output bytes in any
 *     input order (canonical dedup, rounded score, tie-break `hoursToDayEnd ASC`,
 *     then `conditionId ASC`).
 *   - COMPLETE_SCAN — incomplete snapshots (`scanComplete !== true`) admit zero
 *     new markets and emit empty `paper`, keeping held sessions only.
 *   - HELD_PRESERVATION — held markets bypass non-held admission gates, stay in
 *     `ranked` and `keep`, and count toward `maxMarketsPerEvent`.
 *   - UNKNOWN_REFUSES — missing/malformed required facts refuse non-held entry
 *     with an explicit named exclusion reason.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/knowledge/contrib-poly-flock-leader-conductor-510a2a70,
 *   work/items/story.5073
 * @public
 */

export const METAR_WEATHER_RANKER_VERSION = "metar-weather-ranker/v1";

/**
 * Sorted 61-station verified ICAO allowlist matching `VERIFIED_ICAO_TIMEZONES`
 * in `app/src/adapters/server/market-data/metar-weather-parser.ts`.
 * `MMMX` stays in the allowlist for parity and is gated via `blockedIcaos`.
 */
export const DEFAULT_METAR_WEATHER_ALLOWED_ICAOS: readonly string[] =
	Object.freeze([
		"CYYZ",
		"EDDM",
		"EFHK",
		"EGLC",
		"EGLL",
		"EHAM",
		"EPWA",
		"FACT",
		"KATL",
		"KAUS",
		"KBOS",
		"KDAL",
		"KDEN",
		"KDFW",
		"KDTW",
		"KHOU",
		"KLAS",
		"KLAX",
		"KLGA",
		"KMCO",
		"KMEM",
		"KMIA",
		"KMSP",
		"KNYC",
		"KORD",
		"KPHL",
		"KPHX",
		"KSEA",
		"KSFO",
		"KSLC",
		"LEMD",
		"LFPB",
		"LIMC",
		"LLBG",
		"LTAC",
		"LTFM",
		"MMMX",
		"MPMG",
		"NZWN",
		"OEJN",
		"OPKC",
		"RCSS",
		"RJTT",
		"RKPK",
		"RKSI",
		"RPLL",
		"SAEZ",
		"SBGR",
		"UUWW",
		"VHHH",
		"VILK",
		"WMKK",
		"WSSS",
		"ZBAA",
		"ZGGG",
		"ZGSZ",
		"ZHHH",
		"ZSPD",
		"ZSQD",
		"ZUCK",
		"ZUUU",
	]);

/** Gated pending `-1°C` settlement reconciliation against Gamma (`spike.5047`). */
export const DEFAULT_METAR_WEATHER_BLOCKED_ICAOS: readonly string[] =
	Object.freeze(["MMMX"]);

export type MetarWeatherExclusionReason =
	| "missing_field"
	| "closed"
	| "not_accepting_orders"
	| "uma_disputed"
	| "unverified_icao"
	| "gated_icao"
	| "outside_time_window"
	| "max_markets_per_event";

export type MetarWeatherExclusionCounts = Readonly<
	Record<MetarWeatherExclusionReason, number>
>;

export interface MetarWeatherCandidateInput {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly stationIcao: string;
	readonly bracketLabel: string;
	readonly unit: "C" | "F";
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

export interface MetarWeatherHeldMarket {
	readonly conditionId: string;
}

export interface MetarWeatherRankerConfig {
	readonly allowedIcaos: readonly string[];
	readonly blockedIcaos: readonly string[];
	readonly maxHoursToDayEnd: number;
	readonly maxMarketsPerEvent: number;
	readonly urgencyWeight: number;
	readonly liquidityWeight: number;
	readonly liquidityCapUsd: number;
	readonly spreadWeight: number;
	readonly spreadReferenceCents: number;
}

export const METAR_WEATHER_RANKER_CONFIG: MetarWeatherRankerConfig =
	Object.freeze({
		allowedIcaos: DEFAULT_METAR_WEATHER_ALLOWED_ICAOS,
		blockedIcaos: DEFAULT_METAR_WEATHER_BLOCKED_ICAOS,
		maxHoursToDayEnd: 24,
		maxMarketsPerEvent: 3,
		urgencyWeight: 2,
		liquidityWeight: 0.5,
		liquidityCapUsd: 100_000,
		spreadWeight: 0.5,
		spreadReferenceCents: 10,
	});

export interface MetarWeatherRankRequest {
	readonly markets: readonly MetarWeatherCandidateInput[];
	readonly held: readonly MetarWeatherHeldMarket[];
	readonly nowMs: number;
	readonly scanComplete: boolean;
	readonly liveSlots: number;
	readonly paperSlots: number;
}

export interface MetarWeatherRankedMarket {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly stationIcao: string;
	readonly bracketLabel: string;
	readonly score: number;
	readonly hoursToDayEnd: number | null;
	readonly held: boolean;
}

export interface MetarWeatherKeepEntry {
	readonly conditionId: string;
	readonly rank: number | null;
}

export interface MetarWeatherRankResult {
	readonly version: string;
	readonly scanComplete: boolean;
	readonly ranked: readonly MetarWeatherRankedMarket[];
	readonly keep: readonly MetarWeatherKeepEntry[];
	readonly admit: readonly string[];
	readonly live: readonly string[];
	readonly paper: readonly string[];
	readonly excludedByReason: MetarWeatherExclusionCounts;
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

function emptyExclusionCounts(): Record<MetarWeatherExclusionReason, number> {
	return {
		missing_field: 0,
		closed: 0,
		not_accepting_orders: 0,
		uma_disputed: 0,
		unverified_icao: 0,
		gated_icao: 0,
		outside_time_window: 0,
		max_markets_per_event: 0,
	};
}

function isMissingRequiredField(
	candidate: MetarWeatherCandidateInput,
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
	if (candidate.unit !== "C" && candidate.unit !== "F") return true;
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

function scoreCandidate(
	candidate: MetarWeatherCandidateInput,
	hoursToDayEnd: number | null,
	config: MetarWeatherRankerConfig,
): number {
	const maxHours =
		Number.isFinite(config.maxHoursToDayEnd) && config.maxHoursToDayEnd > 0
			? config.maxHoursToDayEnd
			: 24;
	const clampedHours =
		hoursToDayEnd !== null && Number.isFinite(hoursToDayEnd)
			? Math.min(maxHours, Math.max(0, hoursToDayEnd))
			: maxHours;
	const urgencyScore = (maxHours - clampedHours) / maxHours;
	const liqCap =
		Number.isFinite(config.liquidityCapUsd) && config.liquidityCapUsd > 0
			? config.liquidityCapUsd
			: 0;
	const rawLiq =
		typeof candidate.liquidityUsd === "number" &&
		Number.isFinite(candidate.liquidityUsd) &&
		candidate.liquidityUsd > 0
			? Math.min(candidate.liquidityUsd, liqCap)
			: 0;
	const liquidityScore = Math.log10(1 + rawLiq);
	const spreadRef =
		Number.isFinite(config.spreadReferenceCents) &&
		config.spreadReferenceCents > 0
			? config.spreadReferenceCents
			: 0;
	const spreadScore =
		spreadRef > 0 &&
		typeof candidate.spreadCents === "number" &&
		Number.isFinite(candidate.spreadCents) &&
		candidate.spreadCents >= 0
			? Math.max(0, 1 - candidate.spreadCents / spreadRef)
			: 0;
	return round4(
		config.urgencyWeight * urgencyScore +
			config.liquidityWeight * liquidityScore +
			config.spreadWeight * spreadScore,
	);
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
 * Pure selector ranking one complete Polymarket daily airport-METAR weather
 * universe snapshot. Output bytes are invariant to input array ordering.
 */
export function rankMetarWeatherMarkets(
	request: MetarWeatherRankRequest,
	config: MetarWeatherRankerConfig = METAR_WEATHER_RANKER_CONFIG,
): MetarWeatherRankResult {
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

	// Canonicalize and deduplicate by conditionId so permutation order never shifts output.
	const canonical = request.markets
		.map((market) => ({ market, key: canonicalSerialize(market) }))
		.sort(
			(a, b) =>
				compareStrings(a.market.conditionId, b.market.conditionId) ||
				compareStrings(a.key, b.key),
		);
	const deduped: MetarWeatherCandidateInput[] = [];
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
		readonly bracketLabel: string;
		readonly score: number;
		readonly hoursToDayEnd: number | null;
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
			if (!allowedSet.has(icao)) {
				excluded.unverified_icao += 1;
				continue;
			}
			if (blockedSet.has(icao)) {
				excluded.gated_icao += 1;
				continue;
			}
			if (
				hoursToDayEnd === null ||
				rawHours <= 0 ||
				rawHours > config.maxHoursToDayEnd
			) {
				excluded.outside_time_window += 1;
				continue;
			}
		}

		surviving.push({
			conditionId: candidate.conditionId,
			eventId: candidate.eventId,
			eventSlug: candidate.eventSlug,
			stationIcao: icao,
			bracketLabel: candidate.bracketLabel,
			score: scoreCandidate(candidate, hoursToDayEnd, config),
			hoursToDayEnd,
			held: isHeld,
		});
	}

	surviving.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		const ah = a.hoursToDayEnd ?? Number.POSITIVE_INFINITY;
		const bh = b.hoursToDayEnd ?? Number.POSITIVE_INFINITY;
		if (ah !== bh) return ah - bh;
		return compareStrings(a.conditionId, b.conditionId);
	});

	// Pre-count held markets toward their normalized eventId cap (`HELD_PRESERVATION`).
	const safeCap =
		Number.isFinite(config.maxMarketsPerEvent) && config.maxMarketsPerEvent >= 0
			? Math.floor(config.maxMarketsPerEvent)
			: 0;
	const eventCounts = new Map<string, number>();
	for (const row of surviving) {
		if (!row.held) continue;
		const eventKey = row.eventId.trim().toLowerCase();
		if (eventKey.length > 0) {
			eventCounts.set(eventKey, (eventCounts.get(eventKey) ?? 0) + 1);
		}
	}

	const ranked: MetarWeatherRankedMarket[] = [];
	for (const row of surviving) {
		if (!row.held) {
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
			bracketLabel: row.bracketLabel,
			score: row.score,
			hoursToDayEnd: row.hoursToDayEnd,
			held: row.held,
		});
	}

	const rankOf = new Map(
		ranked.map((entry) => [entry.conditionId, entry.rank]),
	);
	const keep: MetarWeatherKeepEntry[] = [...heldIds]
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
			version: METAR_WEATHER_RANKER_VERSION,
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
		version: METAR_WEATHER_RANKER_VERSION,
		scanComplete: true,
		ranked,
		keep,
		admit,
		live,
		paper,
		excludedByReason: excluded,
	};
}
