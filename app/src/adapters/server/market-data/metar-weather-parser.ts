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
const VERIFIED_ICAO_TIMEZONES: Readonly<Record<string, string>> = {
	CYYZ: "America/Toronto",
	EDDM: "Europe/Berlin",
	EFHK: "Europe/Helsinki",
	EGLC: "Europe/London",
	EGLL: "Europe/London",
	EHAM: "Europe/Amsterdam",
	EPWA: "Europe/Warsaw",
	KATL: "America/New_York",
	KAUS: "America/Chicago",
	KDAL: "America/Chicago",
	KHOU: "America/Chicago",
	KLAX: "America/Los_Angeles",
	KLGA: "America/New_York",
	KMIA: "America/New_York",
	KORD: "America/Chicago",
	KSEA: "America/Los_Angeles",
	KSFO: "America/Los_Angeles",
	LEMD: "Europe/Madrid",
	LFPB: "Europe/Paris",
	LIMC: "Europe/Rome",
	LLBG: "Asia/Jerusalem",
	LTAC: "Europe/Istanbul",
	MMMX: "America/Mexico_City",
	NZWN: "Pacific/Auckland",
	OPKC: "Asia/Karachi",
	RCSS: "Asia/Taipei",
	RJTT: "Asia/Tokyo",
	RKPK: "Asia/Seoul",
	RKSI: "Asia/Seoul",
	SAEZ: "America/Argentina/Buenos_Aires",
	SBGR: "America/Sao_Paulo",
	UUWW: "Europe/Moscow",
	VILK: "Asia/Kolkata",
	WSSS: "Asia/Singapore",
	ZBAA: "Asia/Shanghai",
	ZGGG: "Asia/Shanghai",
	ZHHH: "Asia/Shanghai",
	ZSPD: "Asia/Shanghai",
	ZUCK: "Asia/Shanghai",
	ZUUU: "Asia/Shanghai",
};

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

/**
 * Returns `true` when `icao` has a verified IANA timezone entry.
 * Unverified ICAOs fail closed in `parseWeatherBucketMarketSpec`.
 */
export function isVerifiedWeatherIcao(icao: string): boolean {
	return Object.hasOwn(VERIFIED_ICAO_TIMEZONES, icao);
}

export type WeatherTempUnit = "C" | "F";

export interface WeatherLocalDayWindow {
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
}

export interface WeatherBucketRange {
	readonly unit: WeatherTempUnit;
	/** null = unbounded lower tail ("12°C or below") */
	readonly minInclusive: number | null;
	/** null = unbounded upper tail ("12°C or higher") */
	readonly maxInclusive: number | null;
}

export interface WeatherBucketMarketSpec
	extends WeatherLocalDayWindow,
		WeatherBucketRange {}

export interface WeatherMarketSpec extends WeatherLocalDayWindow {
	readonly unit: WeatherTempUnit;
	readonly bracketMaxInclusive: number;
}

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
}

const ICAO_RE = /^[A-Z]{4}$/;
const SPECI_PREFIX_RE = /^\s*SPECI\b/i;
const RMK_SPLIT_RE = /\bRMK\b/i;
const HOURLY_T_GROUP_RE = /\bT([01])(\d{3})\d{4}\b/;
const BODY_TEMP_GROUP_RE = /(?:^|\s)(M?\d{2})\/(?:M?\d{2}|\/\/)(?=\s|$)/;

const TOP_TAIL_RE =
	/\b(?:or\s+higher|or\s+above|or\s+more|above|higher|over)\b|\+/i;
const INCLUSIVE_ABOVE_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:higher|above|more)\b|\+)/i;
const STRICT_ABOVE_RE =
	/\b(?:above|over|higher\s+than)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const BETWEEN_RANGE_RE =
	/\bbetween\s+(-?\d+)(?:\s*°?\s*([CF]))?\s+and\s+(-?\d+)\s*°?\s*([CF])\b/i;
const TO_RANGE_RE =
	/(-?\d+)(?:\s*°?\s*([CF]))?\s*(?:to|–|-)\s*(-?\d+)\s*°?\s*([CF])\b/i;
const STRICT_BELOW_RE = /\b(?:below|under)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const INCLUSIVE_BELOW_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:below|less|lower))\b/i;
const STANDALONE_TEMP_RE =
	/^\s*(-?\d+)\s*°?\s*([CF])\s*$|(?:\bbe\s+)(-?\d+)\s*°?\s*([CF])\b/i;

function normalizeMinus(text: string): string {
	return text.replace(/[−–—]/g, "-");
}

/**
 * Parses a Polymarket daily-temperature bracket into inclusive integer bounds,
 * supporting lower tails, interior ranges, standalone temperatures, and both
 * inclusive and strict upper tails.
 */
export function parseWeatherBucketRange(
	rawText: string,
): WeatherBucketRange | null {
	const text = normalizeMinus(rawText).trim();
	if (!text) return null;

	const inclusiveAbove = INCLUSIVE_ABOVE_RE.exec(text);
	if (inclusiveAbove) {
		const val = Number(inclusiveAbove[1]);
		const unit = inclusiveAbove[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, minInclusive: val, maxInclusive: null };
	}

	const strictAbove = STRICT_ABOVE_RE.exec(text);
	if (strictAbove) {
		const val = Number(strictAbove[1]);
		const unit = strictAbove[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, minInclusive: val + 1, maxInclusive: null };
	}

	// Refuse unrecognized top-tail phrasing before falling through to standalone.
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

function parseBracketUpperBound(
	rawText: string,
): { unit: WeatherTempUnit; maxInclusive: number } | null {
	const text = normalizeMinus(rawText).trim();
	if (!text) return null;
	if (TOP_TAIL_RE.test(text)) return null;
	const range = parseWeatherBucketRange(text);
	if (!range || range.maxInclusive === null) return null;
	return { unit: range.unit, maxInclusive: range.maxInclusive };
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

/**
 * Parses a full weather-bucket market spec, failing closed for unverified ICAOs
 * so local-day DST boundaries are never approximated with a fixed 24h window.
 */
export function parseWeatherBucketMarketSpec(args: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
}): WeatherBucketMarketSpec | null {
	const dayWindow = parseWeatherLocalDayWindow(args.resolutionSource);
	if (!dayWindow || !isVerifiedWeatherIcao(dayWindow.icao)) return null;

	const title = args.groupItemTitle?.trim();
	const range = title
		? parseWeatherBucketRange(title)
		: args.question
			? parseWeatherBucketRange(args.question)
			: null;
	if (!range) return null;

	return {
		...dayWindow,
		...range,
	};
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

export function parseRoutineMetarTenthsC(obs: RawMetarRecord): number | null {
	if (obs.metarType?.trim().toUpperCase() === "SPECI") return null;
	const rawOb = obs.rawOb ?? "";
	if (rawOb && SPECI_PREFIX_RE.test(rawOb)) return null;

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

/**
 * Scans all valid routine METAR records to determine `latestRoutineObsMs` while
 * computing the monotonic daily high in tenths °C strictly inside
 * `[dayStartUtcMs, dayEndUtcMs)` with the adjacent >5.0°C glitch filter.
 */
export function computeRoutineMetarHighTenthsC(args: {
	readonly records: readonly RawMetarRecord[];
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
}): {
	readonly acceptedHighTenthsC: number | null;
	readonly latestRoutineObsMs: number | null;
} {
	const byObsTime = new Map<number, number>();
	let latestRoutineObsMs: number | null = null;
	for (const rec of args.records) {
		if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
			continue;
		}
		if (rec.obsTime <= 0) continue;
		const tenthsC = parseRoutineMetarTenthsC(rec);
		if (tenthsC === null) continue;
		const obsMs = rec.obsTime * 1_000;
		if (latestRoutineObsMs === null || obsMs > latestRoutineObsMs) {
			latestRoutineObsMs = obsMs;
		}
		if (obsMs < args.dayStartUtcMs || obsMs >= args.dayEndUtcMs) continue;
		const prev = byObsTime.get(rec.obsTime);
		if (prev === undefined || tenthsC < prev) {
			byObsTime.set(rec.obsTime, tenthsC);
		}
	}
	if (byObsTime.size === 0) {
		return { acceptedHighTenthsC: null, latestRoutineObsMs };
	}

	const valid = [...byObsTime.entries()]
		.map(([obsTime, tenthsC]) => ({ obsTime, tenthsC }))
		.sort((a, b) => a.obsTime - b.obsTime);

	let hasAccepted = false;
	let acceptedHighTenthsC = 0;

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
		}
	}

	return {
		acceptedHighTenthsC: hasAccepted ? acceptedHighTenthsC : null,
		latestRoutineObsMs,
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
	const { acceptedHighTenthsC } = computeRoutineMetarHighTenthsC(args);
	if (acceptedHighTenthsC === null) return null;
	return roundTenthsToWhole(acceptedHighTenthsC, args.unit);
}
