// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/metar-weather-parser`
 * Purpose: Pure, zero-import Polymarket daily-temperature METAR URL/bracket
 *   parser and monotonic high-temperature reducer shared between the live
 *   `metar-weather-feed.ts` poller and hosted catalog backtests
 *   (`scripts/quant/external-signals.ts`).
 * Scope: Pure TypeScript only. Zero imports, zero I/O, zero clocks.
 * Links: https://poly.cognidao.org/knowledge/hosted-market-tape,
 *   work/items/task.1791071354, work/items/task.1791071353
 * @public
 */

const RESOLUTION_DATE_OFFSET_MS = 3 * 3_600_000;
const LOCAL_DAY_MS = 24 * 3_600_000;
const MIN_LOCAL_DAY_MS = 22 * 3_600_000;
const MAX_LOCAL_DAY_MS = 26 * 3_600_000;
const GLITCH_JUMP_TENTHS_C = 50;

/**
 * Verified IANA timezones for Polymarket daily airport-METAR weather stations.
 * Unknown ICAOs never guess a zone and fall back safely to fixed 24h windows.
 */
export const VERIFIED_ICAO_TIMEZONES: Readonly<Record<string, string>> = {
	CYYZ: "America/Toronto",
	EDDM: "Europe/Berlin",
	EFHK: "Europe/Helsinki",
	EGLC: "Europe/London",
	EGLL: "Europe/London",
	EHAM: "Europe/Amsterdam",
	EPWA: "Europe/Warsaw",
	FACT: "Africa/Johannesburg",
	KATL: "America/New_York",
	KAUS: "America/Chicago",
	KBOS: "America/New_York",
	KDAL: "America/Chicago",
	KDEN: "America/Denver",
	KDFW: "America/Chicago",
	KDTW: "America/Detroit",
	KHOU: "America/Chicago",
	KLAS: "America/Los_Angeles",
	KLAX: "America/Los_Angeles",
	KLGA: "America/New_York",
	KMCO: "America/New_York",
	KMEM: "America/Chicago",
	KMIA: "America/New_York",
	KMSP: "America/Chicago",
	KNYC: "America/New_York",
	KORD: "America/Chicago",
	KPHL: "America/New_York",
	KPHX: "America/Phoenix",
	KSEA: "America/Los_Angeles",
	KSFO: "America/Los_Angeles",
	KSLC: "America/Denver",
	LEMD: "Europe/Madrid",
	LFPB: "Europe/Paris",
	LIMC: "Europe/Rome",
	LLBG: "Asia/Jerusalem",
	LTAC: "Europe/Istanbul",
	LTFM: "Europe/Istanbul",
	MMMX: "America/Mexico_City",
	MPMG: "America/Panama",
	NZWN: "Pacific/Auckland",
	OEJN: "Asia/Riyadh",
	OPKC: "Asia/Karachi",
	RCSS: "Asia/Taipei",
	RJTT: "Asia/Tokyo",
	RKPK: "Asia/Seoul",
	RKSI: "Asia/Seoul",
	RPLL: "Asia/Manila",
	SAEZ: "America/Argentina/Buenos_Aires",
	SBGR: "America/Sao_Paulo",
	UUWW: "Europe/Moscow",
	VHHH: "Asia/Hong_Kong",
	VILK: "Asia/Kolkata",
	WMKK: "Asia/Kuala_Lumpur",
	WSSS: "Asia/Singapore",
	ZBAA: "Asia/Shanghai",
	ZGGG: "Asia/Shanghai",
	ZGSZ: "Asia/Shanghai",
	ZHHH: "Asia/Shanghai",
	ZSPD: "Asia/Shanghai",
	ZSQD: "Asia/Shanghai",
	ZUCK: "Asia/Shanghai",
	ZUUU: "Asia/Shanghai",
};

export function getVerifiedIcaoTimezone(icao: string): string | null {
	const key = icao.trim().toUpperCase();
	if (!Object.hasOwn(VERIFIED_ICAO_TIMEZONES, key)) return null;
	return VERIFIED_ICAO_TIMEZONES[key] ?? null;
}

/**
 * Returns the verified station UTC offset in integer minutes (`-720..840`) at
 * `utcMs` (DST-aware), or `null` for unverified ICAOs or invalid timestamps.
 * Never guesses UTC+0 for unknown stations.
 */
export function getVerifiedIcaoUtcOffsetMin(
	icao: string,
	utcMs: number,
): number | null {
	if (!Number.isFinite(utcMs)) return null;
	const key = icao.trim().toUpperCase();
	if (!Object.hasOwn(VERIFIED_ICAO_TIMEZONES, key)) return null;
	const timeZone = VERIFIED_ICAO_TIMEZONES[key];
	if (!timeZone) return null;
	const secMs = Math.floor(utcMs / 1_000) * 1_000;
	const parts = getLocalDateParts(secMs, timeZone);
	if (!parts) return null;
	const localAsUtc = Date.UTC(
		parts.year,
		parts.month - 1,
		parts.day,
		parts.hour,
		parts.minute,
		parts.second,
	);
	const offsetMin = Math.round((localAsUtc - secMs) / 60_000);
	if (!Number.isInteger(offsetMin) || offsetMin < -720 || offsetMin > 840) {
		return null;
	}
	return offsetMin === 0 ? 0 : offsetMin;
}

interface LocalDateParts {
	readonly year: number;
	readonly month: number;
	readonly day: number;
	readonly hour: number;
	readonly minute: number;
	readonly second: number;
}

const LOCAL_PARTS_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getLocalDateParts(
	utcMs: number,
	timeZone: string,
): LocalDateParts | null {
	try {
		let fmt = LOCAL_PARTS_FORMATTERS.get(timeZone);
		if (!fmt) {
			fmt = new Intl.DateTimeFormat("en-CA", {
				timeZone,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			});
			LOCAL_PARTS_FORMATTERS.set(timeZone, fmt);
		}
		const values: Record<string, number> = {};
		for (const part of fmt.formatToParts(new Date(utcMs))) {
			if (part.type !== "literal") {
				values[part.type] = Number(part.value);
			}
		}
		const year = values.year;
		const month = values.month;
		const day = values.day;
		const rawHour = values.hour;
		const minute = values.minute;
		const second = values.second;
		if (
			year === undefined ||
			month === undefined ||
			day === undefined ||
			rawHour === undefined ||
			minute === undefined ||
			second === undefined ||
			!Number.isInteger(year) ||
			!Number.isInteger(month) ||
			!Number.isInteger(day) ||
			!Number.isInteger(rawHour) ||
			!Number.isInteger(minute) ||
			!Number.isInteger(second)
		) {
			return null;
		}
		return {
			year,
			month,
			day,
			hour: rawHour === 24 ? 0 : rawHour,
			minute,
			second,
		};
	} catch {
		return null;
	}
}

function resolveLocalMidnightUtcMs(
	year: number,
	month: number,
	day: number,
	timeZone: string,
): number | null {
	const targetAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
	let candidate = targetAsUtc;
	for (let i = 0; i < 3; i += 1) {
		const p = getLocalDateParts(candidate, timeZone);
		if (!p) return null;
		const asUtc = Date.UTC(
			p.year,
			p.month - 1,
			p.day,
			p.hour,
			p.minute,
			p.second,
		);
		const next = targetAsUtc - (asUtc - candidate);
		if (next === candidate) break;
		candidate = next;
	}
	const verify = getLocalDateParts(candidate, timeZone);
	if (
		!verify ||
		verify.year !== year ||
		verify.month !== month ||
		verify.day !== day ||
		verify.hour !== 0 ||
		verify.minute !== 0 ||
		verify.second !== 0
	) {
		return null;
	}
	return candidate;
}

function computeStationDayStartUtcMs(
	icao: string,
	dayEndUtcMs: number,
): number {
	const fallback = dayEndUtcMs - LOCAL_DAY_MS;
	if (!Object.hasOwn(VERIFIED_ICAO_TIMEZONES, icao)) return fallback;
	const timeZone = VERIFIED_ICAO_TIMEZONES[icao];
	if (!timeZone) return fallback;

	const endParts = getLocalDateParts(dayEndUtcMs, timeZone);
	if (endParts?.hour !== 0 || endParts.minute !== 0 || endParts.second !== 0) {
		return fallback;
	}
	const prevCivil = new Date(
		Date.UTC(endParts.year, endParts.month - 1, endParts.day - 1),
	);
	const start = resolveLocalMidnightUtcMs(
		prevCivil.getUTCFullYear(),
		prevCivil.getUTCMonth() + 1,
		prevCivil.getUTCDate(),
		timeZone,
	);
	if (start === null) return fallback;
	const spanMs = dayEndUtcMs - start;
	if (spanMs < MIN_LOCAL_DAY_MS || spanMs > MAX_LOCAL_DAY_MS) return fallback;
	return start;
}

export type WeatherTempUnit = "C" | "F";
export type WeatherBracketKind = "below" | "range" | "exact" | "above";
export type MetarFeedSource = "awc" | "tgftp";

export interface WeatherLocalDayWindow {
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly temperatureMode?: "daily_high" | "daily_low" | undefined;
}

export interface WeatherMarketSpec extends WeatherLocalDayWindow {
	readonly unit: WeatherTempUnit;
	readonly bracketMaxInclusive: number;
}

export interface MetarBracketBounds {
	readonly unit: WeatherTempUnit;
	readonly minInclusive: number | null;
	readonly maxInclusive: number | null;
}

export interface MetarRawObservation {
	readonly obsAtMs: number;
	readonly tempC: number;
	readonly isSpeci: boolean;
}

export interface WeatherBracketBounds {
	readonly unit: WeatherTempUnit;
	readonly kind: WeatherBracketKind;
	readonly bracketLabel: string;
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
}

export interface WeatherFullMarketSpec
	extends WeatherLocalDayWindow,
		WeatherBracketBounds {}

export interface RawMetarRecord {
	readonly icaoId?: string | null;
	readonly obsTime?: number | null;
	readonly temp?: number | null;
	readonly metarType?: string | null;
	readonly rawOb?: string | null;
}

export interface WeatherFloorState {
	readonly unit: WeatherTempUnit;
	readonly bracketMaxInclusive: number;
	readonly observedHigh: number;
	readonly observedAtMs: number | null;
	readonly latestTemp?: number | null;
	readonly observedHighAtMs?: number | null;
	readonly latestObsAtMs?: number | null;
	readonly receiptTimeMs?: number | null;
	readonly latencyMs?: number | null;
	readonly source?: MetarFeedSource | null;
}

export interface RoutineMetarSnapshot {
	readonly observedHigh: number;
	readonly observedHighTenthsC: number;
	readonly observedHighAtMs: number;
	readonly latestTemp: number;
	readonly latestObsAtMs: number;
	readonly routineRecordCount: number;
	readonly filteredOffCadenceCount: number;
}

const ICAO_RE = /^[A-Z]{4}$/;
const SPECI_PREFIX_RE = /^\s*SPECI\b/i;
const RMK_SPLIT_RE = /\bRMK\b/i;
const HOURLY_T_GROUP_RE = /\bT([01])(\d{3})\d{4}\b/;
const BODY_TEMP_GROUP_RE = /(?:^|\s)(M?\d{2})\/(?:M?\d{2}|\/\/)(?=\s|$)/;

const TOP_TAIL_RE =
	/\b(?:or\s+higher|or\s+above|or\s+more|above|higher|over)\b|\+/i;
const BETWEEN_RANGE_RE =
	/\bbetween\s+(-?\d+)(?:\s*°?\s*([CF]))?\s+and\s+(-?\d+)\s*°?\s*([CF])\b/i;
const TO_RANGE_RE =
	/(-?\d+)(?:\s*°?\s*([CF]))?\s*(?:to|–|-)\s*(-?\d+)\s*°?\s*([CF])\b/i;
const STRICT_BELOW_RE = /\b(?:below|under)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const INCLUSIVE_BELOW_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:below|less|lower))\b/i;
const STRICT_ABOVE_RE = /\b(?:above|over)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const INCLUSIVE_ABOVE_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:higher|above|more)|\+)/i;
const METAR_INCLUSIVE_ABOVE_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:higher|above|more)|\+)|\bat\s+least\s+(-?\d+)\s*°?\s*([CF])\b/i;
const METAR_STRICT_ABOVE_RE =
	/\b(?:above|over|higher\s+than)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const STANDALONE_TEMP_RE =
	/^\s*(-?\d+)\s*°?\s*([CF])\s*$|(?:\bbe\s+)(-?\d+)\s*°?\s*([CF])\b/i;

function normalizeMinus(text: string): string {
	return text.replace(/[−–—]/g, "-");
}

/**
 * Parses all four Polymarket daily airport-METAR bracket kinds (`below`,
 * `range`, `exact`, and top-tail `above`). Distinct from `parseBracketUpperBound`
 * so `parseWeatherMarketSpec()` keeps returning `null` for top-tail markets.
 */
export function parseWeatherBracketBounds(
	rawText: string,
): WeatherBracketBounds | null {
	const label = rawText.trim();
	const text = normalizeMinus(label);
	if (!text) return null;

	const betweenMatch = BETWEEN_RANGE_RE.exec(text);
	if (betweenMatch) {
		const low = Number(betweenMatch[1]);
		const unit1 = betweenMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(betweenMatch[3]);
		const unit2 = betweenMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return {
			unit: unit2,
			kind: "range",
			bracketLabel: label,
			bracketMinInclusive: low,
			bracketMaxInclusive: high,
		};
	}

	const toMatch = TO_RANGE_RE.exec(text);
	if (toMatch) {
		const low = Number(toMatch[1]);
		const unit1 = toMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(toMatch[3]);
		const unit2 = toMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return {
			unit: unit2,
			kind: "range",
			bracketLabel: label,
			bracketMinInclusive: low,
			bracketMaxInclusive: high,
		};
	}

	const strictBelow = STRICT_BELOW_RE.exec(text);
	if (strictBelow) {
		const val = Number(strictBelow[1]);
		const unit = strictBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return {
			unit,
			kind: "below",
			bracketLabel: label,
			bracketMinInclusive: null,
			bracketMaxInclusive: val - 1,
		};
	}

	const inclusiveBelow = INCLUSIVE_BELOW_RE.exec(text);
	if (inclusiveBelow) {
		const val = Number(inclusiveBelow[1]);
		const unit = inclusiveBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return {
			unit,
			kind: "below",
			bracketLabel: label,
			bracketMinInclusive: null,
			bracketMaxInclusive: val,
		};
	}

	const inclusiveAbove = INCLUSIVE_ABOVE_RE.exec(text);
	if (inclusiveAbove) {
		const val = Number(inclusiveAbove[1]);
		const unit = inclusiveAbove[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return {
			unit,
			kind: "above",
			bracketLabel: label,
			bracketMinInclusive: val,
			bracketMaxInclusive: null,
		};
	}

	const strictAbove = STRICT_ABOVE_RE.exec(text);
	if (strictAbove) {
		const val = Number(strictAbove[1]);
		const unit = strictAbove[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return {
			unit,
			kind: "above",
			bracketLabel: label,
			bracketMinInclusive: val + 1,
			bracketMaxInclusive: null,
		};
	}

	const standalone = STANDALONE_TEMP_RE.exec(text);
	if (standalone) {
		const rawVal = standalone[1] ?? standalone[3];
		const rawUnit = (standalone[2] ?? standalone[4])?.toUpperCase() as
			| WeatherTempUnit
			| undefined;
		const val = Number(rawVal);
		if (!Number.isFinite(val) || !rawUnit) return null;
		return {
			unit: rawUnit,
			kind: "exact",
			bracketLabel: label,
			bracketMinInclusive: val,
			bracketMaxInclusive: val,
		};
	}

	return null;
}

function parseBracketUpperBound(
	rawText: string,
): { unit: WeatherTempUnit; maxInclusive: number } | null {
	const text = normalizeMinus(rawText).trim();
	if (!text) return null;
	if (TOP_TAIL_RE.test(text)) return null;

	const betweenMatch = BETWEEN_RANGE_RE.exec(text);
	if (betweenMatch) {
		const low = Number(betweenMatch[1]);
		const unit1 = betweenMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(betweenMatch[3]);
		const unit2 = betweenMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: unit2, maxInclusive: high };
	}

	const toMatch = TO_RANGE_RE.exec(text);
	if (toMatch) {
		const low = Number(toMatch[1]);
		const unit1 = toMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(toMatch[3]);
		const unit2 = toMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: unit2, maxInclusive: high };
	}

	const strictBelow = STRICT_BELOW_RE.exec(text);
	if (strictBelow) {
		const val = Number(strictBelow[1]);
		const unit = strictBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, maxInclusive: val - 1 };
	}

	const inclusiveBelow = INCLUSIVE_BELOW_RE.exec(text);
	if (inclusiveBelow) {
		const val = Number(inclusiveBelow[1]);
		const unit = inclusiveBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, maxInclusive: val };
	}

	const standalone = STANDALONE_TEMP_RE.exec(text);
	if (standalone) {
		const rawVal = standalone[1] ?? standalone[3];
		const rawUnit = (standalone[2] ?? standalone[4])?.toUpperCase() as
			| WeatherTempUnit
			| undefined;
		const val = Number(rawVal);
		if (!Number.isFinite(val) || !rawUnit) return null;
		return { unit: rawUnit, maxInclusive: val };
	}

	return null;
}

/**
 * Parses full Polymarket daily-temperature bracket bounds including exact
 * single-degree, inclusive ranges, below/or-below, and top-tail (`or higher`,
 * `or above`, `or more`, `+`) markets for `poly.metar-lock`.
 */
export function parseMetarBracketBounds(
	rawText: string,
): MetarBracketBounds | null {
	const text = normalizeMinus(rawText).trim();
	if (!text) return null;

	const betweenMatch = BETWEEN_RANGE_RE.exec(text);
	if (betweenMatch) {
		const low = Number(betweenMatch[1]);
		const unit1 = betweenMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(betweenMatch[3]);
		const unit2 = betweenMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: unit2, minInclusive: low, maxInclusive: high };
	}

	const toMatch = TO_RANGE_RE.exec(text);
	if (toMatch) {
		const low = Number(toMatch[1]);
		const unit1 = toMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(toMatch[3]);
		const unit2 = toMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: unit2, minInclusive: low, maxInclusive: high };
	}

	const strictBelow = STRICT_BELOW_RE.exec(text);
	if (strictBelow) {
		const val = Number(strictBelow[1]);
		const unit = strictBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, minInclusive: null, maxInclusive: val - 1 };
	}

	const inclusiveBelow = INCLUSIVE_BELOW_RE.exec(text);
	if (inclusiveBelow) {
		const val = Number(inclusiveBelow[1]);
		const unit = inclusiveBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, minInclusive: null, maxInclusive: val };
	}

	const inclusiveAbove = METAR_INCLUSIVE_ABOVE_RE.exec(text);
	if (inclusiveAbove) {
		const rawVal = inclusiveAbove[1] ?? inclusiveAbove[3];
		const rawUnit = (inclusiveAbove[2] ?? inclusiveAbove[4])?.toUpperCase() as
			| WeatherTempUnit
			| undefined;
		const val = Number(rawVal);
		if (!Number.isFinite(val) || !rawUnit) return null;
		return { unit: rawUnit, minInclusive: val, maxInclusive: null };
	}

	const strictAbove = METAR_STRICT_ABOVE_RE.exec(text);
	if (strictAbove) {
		const val = Number(strictAbove[1]);
		const unit = strictAbove[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, minInclusive: val + 1, maxInclusive: null };
	}

	const standalone = STANDALONE_TEMP_RE.exec(text);
	if (standalone) {
		const rawVal = standalone[1] ?? standalone[3];
		const rawUnit = (standalone[2] ?? standalone[4])?.toUpperCase() as
			| WeatherTempUnit
			| undefined;
		const val = Number(rawVal);
		if (!Number.isFinite(val) || !rawUnit) return null;
		return { unit: rawUnit, minInclusive: val, maxInclusive: val };
	}

	return null;
}

/**
 * Pure station afternoon UTC offset (minutes) sampled at `dayEndUtcMs - 1h`
 * (23:00 local, after morning DST transitions). Returns `null` for unverified
 * ICAOs or invalid inputs (fail closed).
 */
export function computeStationAfternoonUtcOffsetMin(
	icao: string,
	dayEndUtcMs: number,
): number | null {
	if (!Number.isFinite(dayEndUtcMs)) return null;
	const timeZone = getVerifiedIcaoTimezone(icao);
	if (!timeZone) return null;
	const sampleUtcMs = dayEndUtcMs - 3_600_000;
	const parts = getLocalDateParts(sampleUtcMs, timeZone);
	if (!parts) return null;
	const asUtc = Date.UTC(
		parts.year,
		parts.month - 1,
		parts.day,
		parts.hour,
		parts.minute,
		parts.second,
	);
	const offsetMin = Math.round((asUtc - sampleUtcMs) / 60_000);
	if (!Number.isInteger(offsetMin) || offsetMin < -720 || offsetMin > 840) {
		return null;
	}
	return offsetMin === 0 ? 0 : offsetMin;
}

function isAviationWeatherMetarUrl(
	resolutionSource?: string | null | undefined,
): URL | null {
	const rawUrl = resolutionSource?.trim();
	if (!rawUrl) return null;
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(rawUrl);
	} catch {
		return null;
	}
	const host = parsedUrl.hostname.toLowerCase();
	if (
		parsedUrl.protocol !== "https:" ||
		(host !== "aviationweather.gov" && host !== "www.aviationweather.gov") ||
		parsedUrl.pathname !== "/api/data/metar"
	) {
		return null;
	}
	return parsedUrl;
}

export function parseWeatherLocalDayWindow(
	resolutionSource?: string | null | undefined,
): WeatherLocalDayWindow | null {
	const parsedUrl = isAviationWeatherMetarUrl(resolutionSource);
	if (!parsedUrl) return null;
	const icao = parsedUrl.searchParams.get("ids")?.trim().toUpperCase() ?? "";
	if (!ICAO_RE.test(icao)) return null;
	const dateParam = parsedUrl.searchParams.get("date")?.trim() ?? "";
	if (!dateParam) return null;
	const dateMs = Date.parse(dateParam);
	if (!Number.isFinite(dateMs)) return null;

	// Polymarket's resolutionSource uses date = station local day end + 3h.
	// Resolve the previous local midnight for verified ICAOs (23h spring-forward,
	// 25h fall-back), falling back to fixed 24h when unknown or non-midnight.
	const dayEndUtcMs = dateMs - RESOLUTION_DATE_OFFSET_MS;
	const dayStartUtcMs = computeStationDayStartUtcMs(icao, dayEndUtcMs);
	return { icao, dayStartUtcMs, dayEndUtcMs };
}

/**
 * Returns `true` when `resolutionSource` targets aviationweather.gov's METAR
 * endpoint (even if `ids` or `date` is malformed, so fail-closed guards still
 * refuse) and the bracket is not a top-tail (`or higher`, `above`, `+`) market
 * where `parseWeatherMarketSpec` intentionally returns `null`.
 */
export function expectsWeatherFloor(args: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
}): boolean {
	if (!isAviationWeatherMetarUrl(args.resolutionSource)) return false;
	const text = args.groupItemTitle?.trim() || args.question?.trim() || "";
	if (text && TOP_TAIL_RE.test(text)) return false;
	return true;
}

export function parseWeatherMarketSpec(args: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
}): WeatherMarketSpec | null {
	const dayWindow = parseWeatherLocalDayWindow(args.resolutionSource);
	if (!dayWindow) return null;

	const title = args.groupItemTitle?.trim();
	const bracket = title
		? parseBracketUpperBound(title)
		: args.question
			? parseBracketUpperBound(args.question)
			: null;
	if (!bracket) return null;

	return {
		...dayWindow,
		unit: bracket.unit,
		bracketMaxInclusive: bracket.maxInclusive,
	};
}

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

const DAILY_LOW_TEMP_RE =
	/\b(?:lowest|minimum|min|coldest)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:low|min(?:imum)?)\s+temp(?:erature)?\b|\blow\s+temp(?:erature)?\b/;
const DAILY_HIGH_TEMP_RE =
	/\b(?:highest|maximum|max)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:high|max(?:imum)?)\s+temp(?:erature)?\b/;

function normalizeContractText(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/['’]+/g, "")
		.replace(/[-_]+/g, " ")
		.replace(/\s+/g, " ");
}

/**
 * Fail-closed temperature contract classifier for `poly.metar-lock`.
 * Returns `"daily_high"` only when explicit daily-high wording appears and
 * zero daily-low wording appears across all provided metadata fields.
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
 * Parses a Polymarket daily-high METAR weather market including top-tail `above`
 * brackets for `poly.metar-lock` and `metar-weather-ranker`. Fails closed on
 * daily-low, contradictory, or ambiguous contracts. Leaves
 * `parseWeatherMarketSpec()` unchanged for rewards floor consumers.
 */
export function parseWeatherFullMarketSpec(args: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly eventSlug?: string | null | undefined;
	readonly eventTitle?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
}): WeatherFullMarketSpec | null {
	const dayWindow = parseWeatherLocalDayWindow(args.resolutionSource);
	if (!dayWindow) return null;
	if (
		!isDailyHighMetarContract({
			eventSlug: args.eventSlug,
			eventTitle: args.eventTitle,
			marketSlug: args.marketSlug,
			question: args.question,
		})
	) {
		return null;
	}

	const title = args.groupItemTitle?.trim();
	const bracket =
		(title ? parseWeatherBracketBounds(title) : null) ??
		(args.question ? parseWeatherBracketBounds(args.question) : null);
	if (!bracket) return null;

	return {
		...dayWindow,
		...bracket,
	};
}

/**
 * Parses a Polymarket daily-low METAR weather market for isolated `daily_low`
 * post-trough selection and replay (`story.5076`, `bug.5373`). Fails closed on
 * daily-high, contradictory, or ambiguous contracts.
 */
export function parseWeatherDailyLowMarketSpec(args: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly eventSlug?: string | null | undefined;
	readonly eventTitle?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
}): WeatherFullMarketSpec | null {
	const dayWindow = parseWeatherLocalDayWindow(args.resolutionSource);
	if (!dayWindow) return null;
	if (
		classifyMetarTemperatureContract({
			eventSlug: args.eventSlug,
			eventTitle: args.eventTitle,
			marketSlug: args.marketSlug,
			question: args.question,
		}) !== "daily_low"
	) {
		return null;
	}

	const title = args.groupItemTitle?.trim();
	const bracket =
		(title ? parseWeatherBracketBounds(title) : null) ??
		(args.question ? parseWeatherBracketBounds(args.question) : null);
	if (!bracket) return null;

	return {
		...dayWindow,
		...bracket,
	};
}

/**
 * Extracts METAR temperature in integer tenths of °C (RMK `T`-group > body temp
 * > numeric `obs.temp`) without dropping `SPECI` records.
 */
export function parseMetarTempTenthsC(obs: RawMetarRecord): number | null {
	const rawOb = obs.rawOb ?? "";
	if (rawOb) {
		const rmkIdx = rawOb.search(RMK_SPLIT_RE);
		const body = rmkIdx >= 0 ? rawOb.slice(0, rmkIdx) : rawOb;
		const rmk = rmkIdx >= 0 ? rawOb.slice(rmkIdx) : "";

		if (rmk) {
			const tMatch = HOURLY_T_GROUP_RE.exec(rmk);
			if (tMatch) {
				const sign = tMatch[1] === "1" ? -1 : 1;
				const mag = Number(tMatch[2]);
				if (Number.isFinite(mag)) {
					const val = sign * mag;
					return val === 0 ? 0 : val;
				}
			}
		}

		const bodyMatch = BODY_TEMP_GROUP_RE.exec(body);
		if (bodyMatch?.[1]) {
			const tok = bodyMatch[1];
			const neg = tok.startsWith("M");
			const mag = Number(neg ? tok.slice(1) : tok);
			if (Number.isFinite(mag)) {
				const wholeC = neg ? -mag : mag;
				return wholeC === 0 ? 0 : wholeC * 10;
			}
		}
		return null;
	}

	if (typeof obs.temp === "number" && Number.isFinite(obs.temp)) {
		const tenths = Math.round(obs.temp * 10);
		return tenths === 0 ? 0 : tenths;
	}
	return null;
}

export function parseRoutineMetarTenthsC(obs: RawMetarRecord): number | null {
	if (obs.metarType?.trim().toUpperCase() === "SPECI") return null;
	const rawOb = obs.rawOb ?? "";
	if (rawOb && SPECI_PREFIX_RE.test(rawOb)) return null;
	return parseMetarTempTenthsC(obs);
}

/**
 * Exact integer half-up-toward-+Infinity rounding matching Polymarket's
 * daily airport-METAR contract with zero floating-point drift.
 */
export function roundTenthsToWhole(
	tenthsC: number,
	unit: WeatherTempUnit,
): number {
	const intTenths = Math.trunc(tenthsC);
	if (unit === "C") {
		return Math.floor((intTenths + 5) / 10);
	}
	// F = tenthsC * 9 / 50 + 32 => floor(F + 0.5) = floor((tenthsC * 9 + 1600 + 25) / 50)
	return Math.floor((intTenths * 9 + 1600 + 25) / 50);
}

const MIN_CADENCE_SAMPLE = 10;
const CADENCE_DOMINANT_SHARE = 0.1;
const CADENCE_FIXED_COVERAGE = 0.75;
const CADENCE_MAX_DOMINANT_MINUTES = 3;
const TGFTP_TIMESTAMP_RE =
	/^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/;
const TGFTP_ICAO_RE = /^(?:(?:METAR|SPECI)\s+)?([A-Z0-9]{4})\b/i;

function isExplicitSpeci(rec: RawMetarRecord): boolean {
	if (rec.metarType?.trim().toUpperCase() === "SPECI") return true;
	const rawOb = rec.rawOb ?? "";
	return rawOb.length > 0 && SPECI_PREFIX_RE.test(rawOb);
}

function utcMinuteOfObsTime(obsTime: number): number {
	return Math.floor((((Math.trunc(obsTime) % 3600) + 3600) % 3600) / 60);
}

function hasAdjacentMinutesMod60(minutes: ReadonlySet<number>): boolean {
	for (const m of minutes) {
		if (minutes.has((m + 1) % 60)) return true;
	}
	return false;
}

/**
 * Detects fixed-cadence routine UTC minute bins (e.g. `:00/:30`, `:20/:50`, `:51`).
 * Returns `null` when sample size `< 10` or cadence is jittered/human-observed
 * (such as `MMMX`, where top 3 bins cover only ~43% of reports).
 */
export function detectFixedCadenceMinutes(
	records: readonly RawMetarRecord[],
): ReadonlySet<number> | null {
	const seenObsTimes = new Set<number>();
	const minuteCounts = new Map<number, number>();
	for (const rec of records) {
		if (isExplicitSpeci(rec)) continue;
		if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
			continue;
		}
		if (rec.obsTime <= 0) continue;
		const key = Math.trunc(rec.obsTime);
		if (seenObsTimes.has(key)) continue;
		seenObsTimes.add(key);
		const minute = utcMinuteOfObsTime(key);
		minuteCounts.set(minute, (minuteCounts.get(minute) ?? 0) + 1);
	}
	const uniqueCount = seenObsTimes.size;
	if (uniqueCount < MIN_CADENCE_SAMPLE) return null;

	const dominant = new Set<number>();
	let keptUnique = 0;
	for (const [minute, count] of minuteCounts) {
		if (count / uniqueCount >= CADENCE_DOMINANT_SHARE) {
			dominant.add(minute);
			keptUnique += count;
		}
	}
	if (
		dominant.size < 1 ||
		dominant.size > CADENCE_MAX_DOMINANT_MINUTES ||
		hasAdjacentMinutesMod60(dominant) ||
		keptUnique / uniqueCount < CADENCE_FIXED_COVERAGE
	) {
		return null;
	}
	return dominant;
}

/**
 * Filters explicit `SPECI` reports and — ONLY on stations with an unambiguous
 * fixed-minute routine schedule — off-cadence untagged `SPECI` reports.
 */
export function filterRoutineCadenceRecords<T extends RawMetarRecord>(
	records: readonly T[],
): readonly T[] {
	const nonSpeci = records.filter((rec) => !isExplicitSpeci(rec));
	const dominant = detectFixedCadenceMinutes(nonSpeci);
	if (!dominant) return nonSpeci;
	return nonSpeci.filter((rec) => {
		if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
			return false;
		}
		if (rec.obsTime <= 0) return false;
		return dominant.has(utcMinuteOfObsTime(rec.obsTime));
	});
}

/**
 * Parses a NOAA `tgftp.nws.noaa.gov` 2-line `.TXT` METAR response
 * (`YYYY/MM/DD HH:MM\n<rawOb>`). Returns `null` on malformed dates or ICAO mismatch.
 */
export function parseTgftpMetar(
	text: string,
	expectedIcao: string,
): RawMetarRecord | null {
	const target = expectedIcao.trim().toUpperCase();
	if (!ICAO_RE.test(target)) return null;
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	if (lines.length < 2) return null;
	const tsMatch = TGFTP_TIMESTAMP_RE.exec(lines[0] ?? "");
	if (!tsMatch) return null;
	const year = Number(tsMatch[1]);
	const month = Number(tsMatch[2]);
	const day = Number(tsMatch[3]);
	const hour = Number(tsMatch[4]);
	const minute = Number(tsMatch[5]);
	const second = tsMatch[6] ? Number(tsMatch[6]) : 0;
	const ms = Date.UTC(year, month - 1, day, hour, minute, second);
	if (!Number.isFinite(ms)) return null;
	const check = new Date(ms);
	if (
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() + 1 !== month ||
		check.getUTCDate() !== day ||
		check.getUTCHours() !== hour ||
		check.getUTCMinutes() !== minute ||
		check.getUTCSeconds() !== second
	) {
		return null;
	}
	const rawOb = lines.slice(1).join(" ").replace(/\s+/g, " ").trim();
	const icaoMatch = TGFTP_ICAO_RE.exec(rawOb);
	if (!icaoMatch?.[1] || icaoMatch[1].toUpperCase() !== target) return null;
	const metarType = SPECI_PREFIX_RE.test(rawOb) ? "SPECI" : "METAR";
	return {
		icaoId: target,
		obsTime: Math.floor(ms / 1_000),
		metarType,
		rawOb,
	};
}

/**
 * Computes the monotonic daily routine METAR high and telemetry snapshot with
 * exact-minute fixed-cadence filtering and the >5.0°C single-report glitch filter.
 * `priorAcceptedHighTenthsC` lets single-record TGFTP fallbacks advance a warm
 * station's high without requiring adjacent confirmation for normal rises.
 */
export function computeRoutineMetarSnapshot(args: {
	readonly records: readonly RawMetarRecord[];
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly unit: WeatherTempUnit;
	readonly priorAcceptedHighTenthsC?: number | null | undefined;
	readonly fixedCadenceMinutes?: ReadonlySet<number> | null | undefined;
}): RoutineMetarSnapshot | null {
	const nonSpeci = args.records.filter((rec) => !isExplicitSpeci(rec));
	const dominant =
		args.fixedCadenceMinutes !== undefined
			? args.fixedCadenceMinutes
			: detectFixedCadenceMinutes(nonSpeci);

	const routineRecords = dominant
		? nonSpeci.filter(
				(rec) =>
					typeof rec.obsTime === "number" &&
					Number.isFinite(rec.obsTime) &&
					rec.obsTime > 0 &&
					dominant.has(utcMinuteOfObsTime(rec.obsTime)),
			)
		: nonSpeci;

	let filteredOffCadenceCount = 0;
	if (dominant) {
		for (const rec of nonSpeci) {
			if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
				continue;
			}
			if (rec.obsTime <= 0) continue;
			const obsMs = rec.obsTime * 1_000;
			if (obsMs < args.dayStartUtcMs || obsMs >= args.dayEndUtcMs) continue;
			if (dominant.has(utcMinuteOfObsTime(rec.obsTime))) continue;
			if (parseRoutineMetarTenthsC(rec) !== null) {
				filteredOffCadenceCount += 1;
			}
		}
	}

	const byObsTime = new Map<number, number>();
	for (const rec of routineRecords) {
		if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
			continue;
		}
		if (rec.obsTime <= 0) continue;
		const obsMs = rec.obsTime * 1_000;
		if (obsMs < args.dayStartUtcMs || obsMs >= args.dayEndUtcMs) continue;
		const tenthsC = parseRoutineMetarTenthsC(rec);
		if (tenthsC === null) continue;
		const prev = byObsTime.get(rec.obsTime);
		if (prev === undefined || tenthsC < prev) {
			byObsTime.set(rec.obsTime, tenthsC);
		}
	}
	if (byObsTime.size === 0) return null;

	const valid = [...byObsTime.entries()]
		.map(([obsTime, tenthsC]) => ({ obsTime, tenthsC }))
		.sort((a, b) => a.obsTime - b.obsTime);

	const hasPrior =
		typeof args.priorAcceptedHighTenthsC === "number" &&
		Number.isFinite(args.priorAcceptedHighTenthsC);
	let hasAccepted = hasPrior;
	let acceptedHighTenthsC = hasPrior
		? (args.priorAcceptedHighTenthsC as number)
		: 0;
	let observedHighAtMs: number | null = null;
	let hasAcceptedInDay = false;
	let inDayHighTenthsC = 0;
	let lastAccepted: { obsTime: number; tenthsC: number } | null = null;

	for (let i = 0; i < valid.length; i += 1) {
		const cur = valid[i];
		if (!cur) continue;
		const normalRise =
			hasAccepted && cur.tenthsC <= acceptedHighTenthsC + GLITCH_JUMP_TENTHS_C;
		const next = valid[i + 1];
		const adjacentConfirmed =
			next !== undefined && next.tenthsC >= cur.tenthsC - GLITCH_JUMP_TENTHS_C;

		if (normalRise || adjacentConfirmed) {
			if (!hasAccepted || cur.tenthsC > acceptedHighTenthsC) {
				acceptedHighTenthsC = cur.tenthsC;
			}
			hasAccepted = true;
			if (!hasAcceptedInDay || cur.tenthsC > inDayHighTenthsC) {
				inDayHighTenthsC = cur.tenthsC;
				observedHighAtMs = cur.obsTime * 1_000;
			}
			hasAcceptedInDay = true;
			lastAccepted = cur;
		}
	}

	if (!hasAcceptedInDay || lastAccepted === null || observedHighAtMs === null) {
		return null;
	}
	return {
		observedHigh: roundTenthsToWhole(inDayHighTenthsC, args.unit),
		observedHighTenthsC: inDayHighTenthsC,
		observedHighAtMs,
		latestTemp: roundTenthsToWhole(lastAccepted.tenthsC, args.unit),
		latestObsAtMs: lastAccepted.obsTime * 1_000,
		routineRecordCount: valid.length,
		filteredOffCadenceCount,
	};
}

/**
 * Computes the monotonic daily routine METAR high rounded to `unit` with the
 * unambiguous adjacent >5.0°C single-report glitch filter (`spike.5030`).
 */
export function computeRoutineMetarHigh(args: {
	readonly records: readonly RawMetarRecord[];
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly unit: WeatherTempUnit;
}): number | null {
	return computeRoutineMetarSnapshot(args)?.observedHigh ?? null;
}

function parseMetarTenthsCAllowSpeci(obs: RawMetarRecord): number | null {
	const rawOb = obs.rawOb ?? "";
	if (rawOb) {
		const rmkIdx = rawOb.search(RMK_SPLIT_RE);
		const body = rmkIdx >= 0 ? rawOb.slice(0, rmkIdx) : rawOb;
		const rmk = rmkIdx >= 0 ? rawOb.slice(rmkIdx) : "";
		if (rmk) {
			const tMatch = HOURLY_T_GROUP_RE.exec(rmk);
			if (tMatch) {
				const sign = tMatch[1] === "1" ? -1 : 1;
				const mag = Number(tMatch[2]);
				if (Number.isFinite(mag)) {
					const val = sign * mag;
					return val === 0 ? 0 : val;
				}
			}
		}
		const bodyMatch = BODY_TEMP_GROUP_RE.exec(body);
		if (bodyMatch?.[1]) {
			const tok = bodyMatch[1];
			const neg = tok.startsWith("M");
			const mag = Number(neg ? tok.slice(1) : tok);
			if (Number.isFinite(mag)) {
				const wholeC = neg ? -mag : mag;
				return wholeC === 0 ? 0 : wholeC * 10;
			}
		}
		return null;
	}
	if (typeof obs.temp === "number" && Number.isFinite(obs.temp)) {
		const tenths = Math.round(obs.temp * 10);
		return tenths === 0 ? 0 : tenths;
	}
	return null;
}

const DEFAULT_MAX_METAR_OBS_COUNT = 256;

/**
 * Extracts bounded chronological raw observations (both routine and `SPECI`)
 * inside `[dayStartUtcMs, dayEndUtcMs)` for `poly.metar-lock`. Off-cadence
 * records on fixed-cadence stations are tagged `isSpeci: true`.
 */
export function extractDayMetarObservations(args: {
	readonly records: readonly RawMetarRecord[];
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly fixedCadenceMinutes?: ReadonlySet<number> | null | undefined;
	readonly maxCount?: number | undefined;
	readonly temperatureMode?: "daily_high" | "daily_low" | undefined;
}): readonly MetarRawObservation[] {
	const isDailyLow = args.temperatureMode === "daily_low";
	const maxCount = Math.max(
		1,
		Math.floor(args.maxCount ?? DEFAULT_MAX_METAR_OBS_COUNT),
	);
	const dominant =
		args.fixedCadenceMinutes !== undefined
			? args.fixedCadenceMinutes
			: detectFixedCadenceMinutes(
					args.records.filter((rec) => !isExplicitSpeci(rec)),
				);
	const deduped = new Map<string, MetarRawObservation>();
	for (const rec of args.records) {
		if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
			continue;
		}
		if (rec.obsTime <= 0) continue;
		const obsAtMs = rec.obsTime * 1_000;
		if (obsAtMs < args.dayStartUtcMs || obsAtMs >= args.dayEndUtcMs) continue;
		const tenthsC = parseMetarTenthsCAllowSpeci(rec);
		if (tenthsC === null) continue;
		const isSpeci =
			isExplicitSpeci(rec) ||
			(dominant !== null && !dominant.has(utcMinuteOfObsTime(rec.obsTime)));
		const tempC = tenthsC / 10;
		const key = `${obsAtMs}:${isSpeci ? 1 : 0}`;
		const prev = deduped.get(key);
		if (!prev || (isDailyLow ? tempC > prev.tempC : tempC < prev.tempC)) {
			deduped.set(key, { obsAtMs, tempC: tempC === 0 ? 0 : tempC, isSpeci });
		}
	}
	const sorted = [...deduped.values()].sort(
		(a, b) =>
			a.obsAtMs - b.obsAtMs ||
			Number(a.isSpeci) - Number(b.isSpeci) ||
			(isDailyLow ? b.tempC - a.tempC : a.tempC - b.tempC),
	);
	return sorted.length > maxCount
		? sorted.slice(sorted.length - maxCount)
		: sorted;
}
