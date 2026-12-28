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
const GLITCH_JUMP_TENTHS_C = 50;

export type WeatherTempUnit = "C" | "F";

export interface WeatherLocalDayWindow {
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
}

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

	// Polymarket's resolutionSource uses date = local day end + 3h.
	// Note: upgrade dayStartUtcMs to station local midnight before March 2027
	// DST spring-forward so a 23h local day cannot include prior evening 23:00-23:59.
	const dayEndUtcMs = dateMs - RESOLUTION_DATE_OFFSET_MS;
	const dayStartUtcMs = dayEndUtcMs - LOCAL_DAY_MS;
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
 * Computes the monotonic daily routine METAR high rounded to `unit` with the
 * unambiguous adjacent >5.0°C single-report glitch filter (`spike.5030`).
 */
export function computeRoutineMetarHigh(args: {
	readonly records: readonly RawMetarRecord[];
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly unit: WeatherTempUnit;
}): number | null {
	const byObsTime = new Map<number, number>();
	for (const rec of args.records) {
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

	if (!hasAccepted) return null;
	return roundTenthsToWhole(acceptedHighTenthsC, args.unit);
}
