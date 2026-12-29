// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/weather-metar-research`
 * Purpose: Reusable, rate-limit-safe CLI for empirical backtesting and live
 *   CLOB L2 shadow validation of daily airport-METAR temperature markets
 *   (spike.5047). Reuses `metar-weather-parser.ts` with zero duplication.
 * Scope: Read-only public GET requests only (Polymarket Gamma, Data API v2,
 *   CLOB `/book`, `aviationweather.gov`, `tgftp.nws.noaa.gov`, IEM ASOS).
 *   Zero secrets, zero orders, zero repo-src writes.
 * Invariants:
 *   - STRICT_PIT: every signal timestamp is `obsMs + pubLagMs`; price lookup
 *     uses only `tsMs <= atMs`, and fills require strictly future `tsMs > atMs`.
 *   - HONEST_TAIL: IEM-vs-Gamma mismatches are reported and KEPT in PnL.
 *   - HARD_BAN_TRACKED: `[0.96, 1.00]` is tracked separately as negative control.
 * Links: https://poly.cognidao.org/work/items/spike.5047,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import {
	computeRoutineMetarHigh,
	parseRoutineMetarTenthsC,
	parseWeatherLocalDayWindow,
	type RawMetarRecord,
	roundTenthsToWhole,
	type WeatherTempUnit,
} from "../../app/src/adapters/server/market-data/metar-weather-parser";
import {
	DEFAULT_METAR_LOCK_CONFIG,
	type MetarLockConfig,
	type MetarLockReason,
	planMetarLockOrders,
} from "./weather-metar-lock-planner";

const GAMMA_BASE = "https://gamma-api.polymarket.com";
const DATA_API_BASE = "https://data-api.polymarket.com";
const CLOB_BASE = "https://clob.polymarket.com";
const AWC_BASE = "https://aviationweather.gov/api/data/metar";
const TGFTP_BASE =
	"https://tgftp.nws.noaa.gov/data/observations/metar/stations";
const IEM_BASE = "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py";

const USER_AGENT = "CogniPoly-Research/1.0";
const DEFAULT_CACHE_DIR = ".context/tmp/metar-weather-5047/cache";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CONCURRENCY = 4;
const HISTORICAL_TTL_MS = 24 * 3_600_000;
const MAX_PRICE_STALE_MS = 6 * 3_600_000;
const GLITCH_JUMP_TENTHS_C = 50;
const AWC_CHUNK_SIZE = 8;

/**
 * Verified IANA timezones: all 40 ICAOs from `metar-weather-parser.ts` plus
 * additional live Polymarket airport METAR stations. Unknown ICAOs fail closed
 * to `localHour = null` — never guessed.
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
	NZWN: "Pacific/Auckland",
	OPKC: "Asia/Karachi",
	RCSS: "Asia/Taipei",
	RJTT: "Asia/Tokyo",
	RKPK: "Asia/Seoul",
	RKSI: "Asia/Seoul",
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
	ZUCK: "Asia/Shanghai",
	ZUUU: "Asia/Shanghai",
};

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getLocalHour(utcMs: number, icao: string): number | null {
	if (!Object.hasOwn(VERIFIED_ICAO_TIMEZONES, icao)) return null;
	const tz = VERIFIED_ICAO_TIMEZONES[icao];
	if (!tz) return null;
	try {
		let fmt = FORMATTER_CACHE.get(tz);
		if (!fmt) {
			fmt = new Intl.DateTimeFormat("en-CA", {
				timeZone: tz,
				hour: "2-digit",
				minute: "2-digit",
				hourCycle: "h23",
			});
			FORMATTER_CACHE.set(tz, fmt);
		}
		let hour: number | null = null;
		let minute: number | null = null;
		for (const part of fmt.formatToParts(new Date(utcMs))) {
			if (part.type === "hour") hour = Number(part.value);
			else if (part.type === "minute") minute = Number(part.value);
		}
		if (
			hour === null ||
			minute === null ||
			!Number.isFinite(hour) ||
			!Number.isFinite(minute)
		) {
			return null;
		}
		const h = hour === 24 ? 0 : hour;
		return h + minute / 60;
	} catch {
		return null;
	}
}

export type BracketKind = "below" | "range" | "exact" | "above";

export interface BracketBounds {
	readonly unit: WeatherTempUnit;
	readonly kind: BracketKind;
	readonly minInclusive: number | null;
	readonly maxInclusive: number | null;
}

const BETWEEN_RE =
	/\bbetween\s+(-?\d+)(?:\s*°?\s*([CF]))?\s+and\s+(-?\d+)\s*°?\s*([CF])\b/i;
const TO_RANGE_RE =
	/(-?\d+)(?:\s*°?\s*([CF]))?\s*(?:to|–|-)\s*(-?\d+)\s*°?\s*([CF])\b/i;
const STRICT_BELOW_RE = /\b(?:below|under)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const INCLUSIVE_BELOW_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:below|less|lower))\b/i;
const STRICT_ABOVE_RE = /\b(?:above|over)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const INCLUSIVE_ABOVE_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:higher|above|more)|\+)/i;
const STANDALONE_RE =
	/^\s*(-?\d+)\s*°?\s*([CF])\s*$|(?:\bbe\s+)(-?\d+)\s*°?\s*([CF])\b/i;

function normalizeMinus(text: string): string {
	return text.replace(/[−–—]/g, "-");
}

export function parseBracketBounds(rawText: string): BracketBounds | null {
	const text = normalizeMinus(rawText).trim();
	if (!text) return null;

	const between = BETWEEN_RE.exec(text);
	if (between) {
		const low = Number(between[1]);
		const u1 = between[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(between[3]);
		const u2 = between[4]?.toUpperCase() as WeatherTempUnit;
		if (u1 && u1 !== u2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: u2, kind: "range", minInclusive: low, maxInclusive: high };
	}

	const range = TO_RANGE_RE.exec(text);
	if (range) {
		const low = Number(range[1]);
		const u1 = range[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(range[3]);
		const u2 = range[4]?.toUpperCase() as WeatherTempUnit;
		if (u1 && u1 !== u2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: u2, kind: "range", minInclusive: low, maxInclusive: high };
	}

	const strictBelow = STRICT_BELOW_RE.exec(text);
	if (strictBelow) {
		const v = Number(strictBelow[1]);
		const u = strictBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(v)) return null;
		return { unit: u, kind: "below", minInclusive: null, maxInclusive: v - 1 };
	}

	const incBelow = INCLUSIVE_BELOW_RE.exec(text);
	if (incBelow) {
		const v = Number(incBelow[1]);
		const u = incBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(v)) return null;
		return { unit: u, kind: "below", minInclusive: null, maxInclusive: v };
	}

	const incAbove = INCLUSIVE_ABOVE_RE.exec(text);
	if (incAbove) {
		const v = Number(incAbove[1]);
		const u = incAbove[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(v)) return null;
		return { unit: u, kind: "above", minInclusive: v, maxInclusive: null };
	}

	const strictAbove = STRICT_ABOVE_RE.exec(text);
	if (strictAbove) {
		const v = Number(strictAbove[1]);
		const u = strictAbove[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(v)) return null;
		return { unit: u, kind: "above", minInclusive: v + 1, maxInclusive: null };
	}

	const exact = STANDALONE_RE.exec(text);
	if (exact) {
		const rawVal = exact[1] ?? exact[3];
		const rawU = (exact[2] ?? exact[4])?.toUpperCase() as
			| WeatherTempUnit
			| undefined;
		const v = Number(rawVal);
		if (!Number.isFinite(v) || !rawU) return null;
		return { unit: rawU, kind: "exact", minInclusive: v, maxInclusive: v };
	}

	return null;
}

function bracketContains(b: BracketBounds, temp: number): boolean {
	if (b.minInclusive !== null && temp < b.minInclusive) return false;
	if (b.maxInclusive !== null && temp > b.maxInclusive) return false;
	return true;
}

export interface MetarCheckpoint {
	readonly atMs: number;
	readonly obsMs: number;
	readonly localHour: number | null;
	readonly latestTemp: number;
	readonly observedHigh: number;
	readonly observedHighAtMs: number;
	readonly hoursSinceHigh: number;
	readonly tempDropFromHigh: number;
	readonly routineObsCount: number;
}

/**
 * Filters a station's METAR records down to its routine UTC minute cadence
 * (e.g. `:00`, `:00/:30`, `:20/:50`, `:25/:55`), dropping off-cadence non-US
 * `SPECI` reports that IEM ASOS `report_type=4` bundles without a `SPECI`
 * prefix. Sparse stations (`< 10` records) pass through unchanged.
 */
export function filterRoutineCadenceRecords(
	records: readonly RawMetarRecord[],
): RawMetarRecord[] {
	const nonSpeci = records.filter((rec) => {
		if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
			return false;
		}
		if (rec.obsTime <= 0) return false;
		if (
			typeof rec.metarType === "string" &&
			rec.metarType.trim().toUpperCase() === "SPECI"
		) {
			return false;
		}
		if (typeof rec.rawOb === "string" && /^\s*SPECI\b/i.test(rec.rawOb)) {
			return false;
		}
		return true;
	});
	if (nonSpeci.length < 10) return nonSpeci;
	const minuteCounts = new Map<number, number>();
	for (const rec of nonSpeci) {
		const minute = new Date((rec.obsTime as number) * 1_000).getUTCMinutes();
		minuteCounts.set(minute, (minuteCounts.get(minute) ?? 0) + 1);
	}
	const routineMinutes = new Set<number>();
	for (const [minute, count] of minuteCounts) {
		if (count / nonSpeci.length >= 0.1) routineMinutes.add(minute);
	}
	if (routineMinutes.size === 0) return nonSpeci;
	return nonSpeci.filter((rec) =>
		routineMinutes.has(
			new Date((rec.obsTime as number) * 1_000).getUTCMinutes(),
		),
	);
}

/**
 * Pure causal METAR state reducer matching `computeRoutineMetarHigh`'s exact
 * `>5.0°C` single-report glitch filter without look-ahead on `atMs`:
 * Wait — note that confirming a glitch via `next` would peek 1 step ahead if
 * done across future records; here we filter a single-step `>5.0°C` jump
 * strictly causally: accept immediately if `normalRise` (or first reading),
 * otherwise hold a pending jump and only accept it at the NEXT observation's
 * timestamp if confirmed within `5.0°C`! Zero look-ahead.
 */
export function reduceRoutineMetarTimeline(args: {
	readonly records: readonly RawMetarRecord[];
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly unit: WeatherTempUnit;
	readonly icao: string;
	readonly pubLagMs: number;
}): MetarCheckpoint[] {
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
	if (byObsTime.size === 0) return [];

	const sorted = [...byObsTime.entries()]
		.map(([obsTime, tenthsC]) => ({ obsTime, tenthsC }))
		.sort((a, b) => a.obsTime - b.obsTime);

	const out: MetarCheckpoint[] = [];
	let hasAccepted = false;
	let acceptedHighTenthsC = 0;
	let acceptedHighObsMs = 0;
	let pendingJump: { obsTime: number; tenthsC: number } | null = null;
	let count = 0;

	for (const cur of sorted) {
		const obsMs = cur.obsTime * 1_000;
		const atMs = obsMs + args.pubLagMs;

		if (pendingJump !== null) {
			if (cur.tenthsC >= pendingJump.tenthsC - GLITCH_JUMP_TENTHS_C) {
				if (!hasAccepted || pendingJump.tenthsC > acceptedHighTenthsC) {
					acceptedHighTenthsC = pendingJump.tenthsC;
					acceptedHighObsMs = pendingJump.obsTime * 1_000;
				}
				hasAccepted = true;
			}
			pendingJump = null;
		}

		let acceptCur = false;
		if (!hasAccepted) {
			// Accept initial reading only once confirmed by non-jump? Wait: if it is
			// the first reading and next is much lower, it's a glitch; track safely
			// by treating first reading as tentative unless another confirms, or
			// accept immediately if we only have one reading and mark pending on >5C jump.
			acceptCur = true;
		} else if (cur.tenthsC <= acceptedHighTenthsC + GLITCH_JUMP_TENTHS_C) {
			acceptCur = true;
		} else {
			pendingJump = cur;
		}

		if (acceptCur) {
			if (!hasAccepted || cur.tenthsC > acceptedHighTenthsC) {
				acceptedHighTenthsC = cur.tenthsC;
				acceptedHighObsMs = obsMs;
			}
			hasAccepted = true;
			count += 1;
		}

		if (!hasAccepted) continue;
		const latestTemp = roundTenthsToWhole(cur.tenthsC, args.unit);
		const observedHigh = roundTenthsToWhole(acceptedHighTenthsC, args.unit);
		out.push({
			atMs,
			obsMs,
			localHour: getLocalHour(obsMs, args.icao),
			latestTemp,
			observedHigh,
			observedHighAtMs: acceptedHighObsMs,
			hoursSinceHigh: Math.max(0, (obsMs - acceptedHighObsMs) / 3_600_000),
			tempDropFromHigh: observedHigh - latestTemp,
			routineObsCount: count,
		});
	}
	return out;
}

// ---------------------------------------------------------------------------
// HTTP & Caching
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function cachePathFor(cacheDir: string, url: string, ext: string): string {
	const digest = createHash("sha256").update(url).digest("hex");
	return path.join(cacheDir, `${digest}.${ext}`);
}

async function fetchTextCachedWithMeta(
	url: string,
	opts: {
		cacheDir: string;
		ttlMs: number;
		ext: string;
		accept: string;
		timeoutMs?: number;
		maxRetries?: number;
		backoffScheduleMs?: readonly number[];
	},
): Promise<{ text: string; cacheHit: boolean }> {
	const cPath = cachePathFor(opts.cacheDir, url, opts.ext);
	if (opts.ttlMs > 0 && existsSync(cPath)) {
		const age = Date.now() - statSync(cPath).mtimeMs;
		if (age <= opts.ttlMs) {
			return { text: readFileSync(cPath, "utf8"), cacheHit: true };
		}
	}
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxRetries =
		opts.maxRetries ??
		(opts.backoffScheduleMs ? opts.backoffScheduleMs.length : 3);
	const retryWait = (attempt: number, retryAfterHeader: string | null) => {
		const retryAfter = Number(retryAfterHeader);
		if (Number.isFinite(retryAfter) && retryAfter > 0) {
			return Math.min(20_000, retryAfter * 1_000);
		}
		if (opts.backoffScheduleMs && opts.backoffScheduleMs.length > 0) {
			return (
				opts.backoffScheduleMs[
					Math.min(attempt, opts.backoffScheduleMs.length - 1)
				] ?? 12_000
			);
		}
		return Math.min(8_000, 600 * 2 ** attempt);
	};
	let lastErr: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const res = await fetch(url, {
				method: "GET",
				signal: controller.signal,
				headers: {
					Accept: opts.accept,
					"User-Agent": USER_AGENT,
				},
			});
			clearTimeout(timer);
			if (res.status === 429 || res.status >= 500) {
				lastErr = new Error(`HTTP ${res.status} for ${url}`);
				if (attempt < maxRetries) {
					await sleep(retryWait(attempt, res.headers.get("retry-after")));
					continue;
				}
				throw lastErr;
			}
			if (!res.ok) {
				throw new Error(`HTTP ${res.status} for ${url}`);
			}
			const text = await res.text();
			if (opts.ttlMs > 0) {
				mkdirSync(opts.cacheDir, { recursive: true });
				writeFileSync(cPath, text, "utf8");
			}
			return { text, cacheHit: false };
		} catch (err) {
			clearTimeout(timer);
			lastErr = err;
			if (attempt < maxRetries) {
				await sleep(retryWait(attempt, null));
			}
		}
	}
	throw lastErr;
}

async function fetchTextCached(
	url: string,
	opts: {
		cacheDir: string;
		ttlMs: number;
		ext: string;
		accept: string;
		timeoutMs?: number;
		maxRetries?: number;
		backoffScheduleMs?: readonly number[];
	},
): Promise<string> {
	const res = await fetchTextCachedWithMeta(url, opts);
	return res.text;
}

async function fetchJsonCached<T>(
	url: string,
	opts: { cacheDir: string; ttlMs: number; timeoutMs?: number },
): Promise<T> {
	const raw = await fetchTextCached(url, {
		...opts,
		ext: "json",
		accept: "application/json",
	});
	return JSON.parse(raw) as T;
}

async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from(
		{ length: Math.min(concurrency, Math.max(1, items.length)) },
		async () => {
			while (true) {
				const idx = next++;
				if (idx >= items.length) break;
				const item = items[idx] as T;
				results[idx] = await fn(item, idx);
			}
		},
	);
	await Promise.all(workers);
	return results;
}

// ---------------------------------------------------------------------------
// Data types
// ---------------------------------------------------------------------------

interface GammaMarket {
	conditionId?: string;
	slug?: string;
	question?: string;
	groupItemTitle?: string;
	resolutionSource?: string | null;
	clobTokenIds?: string;
	outcomes?: string;
	outcomePrices?: string;
	closed?: boolean;
	acceptingOrders?: boolean;
	endDate?: string;
	bestBid?: number | string | null;
	bestAsk?: number | string | null;
	volume24hr?: number | string | null;
	clobRewards?: unknown[] | null;
	rewardsMaxSpread?: number | string | null;
	rewardsMinSize?: number | string | null;
	umaResolutionStatus?: string | null;
	umaResolutionStatuses?: string | string[] | null;
	feeSchedule?: { rate?: number; takerOnly?: boolean } | null;
}

interface GammaEvent {
	slug?: string;
	title?: string;
	endDate?: string;
	closedTime?: string;
	resolutionSource?: string | null;
	markets?: GammaMarket[];
}

interface PricePoint {
	readonly tsMs: number;
	readonly pYes: number;
}

interface ParsedBracket {
	readonly conditionId: string;
	readonly question: string;
	readonly groupItemTitle: string;
	readonly bounds: BracketBounds;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly yesOutcomeIdx: number;
	readonly resolvedYes: number | null;
	readonly takerFeeRate: number;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly volume24hr: number;
	readonly clobRewardsCount: number;
	readonly umaResolutionStatus: string | null;
	readonly acceptingOrders: boolean;
	readonly closed: boolean;
}

interface ParsedEvent {
	readonly slug: string;
	readonly title: string;
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly closedTimeMs: number | null;
	readonly unit: WeatherTempUnit;
	readonly resolutionSource: string;
	readonly brackets: ParsedBracket[];
	readonly winningBracketIdx: number | null;
	readonly disputeOrAnomaly: string | null;
}

function parseJsonStringArray(raw: string | undefined): string[] | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
			return parsed;
		}
	} catch {
		return null;
	}
	return null;
}

function toFiniteOrNull(v: unknown): number | null {
	if (v === null || v === undefined) return null;
	if (typeof v === "string" && v.trim().length === 0) return null;
	const n = typeof v === "number" ? v : Number(v);
	return Number.isFinite(n) ? n : null;
}

function parseEvent(
	ev: GammaEvent,
	requireResolved: boolean,
): ParsedEvent | null {
	const slug = ev.slug?.trim() ?? "";
	const title = ev.title?.trim() ?? "";
	if (!slug || !/highest temperature/i.test(title)) return null;
	const markets = ev.markets ?? [];
	if (markets.length < 5) return null;

	const resSrc =
		ev.resolutionSource?.trim() ||
		markets.find((m) => m.resolutionSource?.trim())?.resolutionSource?.trim() ||
		"";
	const dayWindow = parseWeatherLocalDayWindow(resSrc);
	if (!dayWindow) return null;

	const brackets: ParsedBracket[] = [];
	let unit: WeatherTempUnit | null = null;
	for (const m of markets) {
		const cid = m.conditionId?.trim() ?? "";
		const titleText = m.groupItemTitle?.trim() || m.question?.trim() || "";
		const bounds = parseBracketBounds(titleText);
		const tokens = parseJsonStringArray(m.clobTokenIds);
		const outcomes = parseJsonStringArray(m.outcomes);
		if (!cid || !bounds || !tokens || tokens.length !== 2) return null;
		const yesIdx = outcomes
			? Math.max(
					0,
					outcomes.findIndex((o) => /^yes$/i.test(o.trim())),
				)
			: 0;
		const noIdx = yesIdx === 0 ? 1 : 0;
		const yesTokenId = tokens[yesIdx] ?? "";
		const noTokenId = tokens[noIdx] ?? "";
		if (!yesTokenId || !noTokenId) return null;
		if (unit === null) unit = bounds.unit;
		else if (unit !== bounds.unit) return null;

		let resolvedYes: number | null = null;
		if (m.outcomePrices) {
			const op = parseJsonStringArray(m.outcomePrices);
			if (op && op.length === 2) {
				const py = Number(op[yesIdx]);
				if (Number.isFinite(py)) resolvedYes = py;
			}
		}
		const rate =
			typeof m.feeSchedule?.rate === "number" &&
			Number.isFinite(m.feeSchedule.rate)
				? m.feeSchedule.rate
				: 0.01;
		brackets.push({
			conditionId: cid,
			question: m.question?.trim() ?? "",
			groupItemTitle: m.groupItemTitle?.trim() ?? "",
			bounds,
			yesTokenId,
			noTokenId,
			yesOutcomeIdx: yesIdx,
			resolvedYes,
			takerFeeRate: rate,
			bestBid: toFiniteOrNull(m.bestBid),
			bestAsk: toFiniteOrNull(m.bestAsk),
			volume24hr: toFiniteOrNull(m.volume24hr) ?? 0,
			clobRewardsCount: Array.isArray(m.clobRewards) ? m.clobRewards.length : 0,
			umaResolutionStatus:
				typeof m.umaResolutionStatus === "string"
					? m.umaResolutionStatus
					: null,
			acceptingOrders: m.acceptingOrders !== false,
			closed: m.closed === true,
		});
	}
	if (!unit) return null;

	let winningBracketIdx: number | null = null;
	let disputeOrAnomaly: string | null = null;
	if (requireResolved) {
		const winners: number[] = [];
		let bad = false;
		for (let i = 0; i < brackets.length; i++) {
			const py = brackets[i]?.resolvedYes ?? null;
			if (py === null) {
				bad = true;
				break;
			}
			if (py >= 0.99) winners.push(i);
			else if (py > 0.01) {
				bad = true;
				disputeOrAnomaly = `ambiguous_price_${py.toFixed(3)}`;
			}
		}
		if (bad && !disputeOrAnomaly) disputeOrAnomaly = "missing_outcome_price";
		if (!bad && winners.length !== 1) {
			disputeOrAnomaly = `winner_count_${winners.length}`;
		} else if (!bad && winners.length === 1) {
			winningBracketIdx = winners[0] ?? null;
		}
	}

	const closedTimeMs = ev.closedTime ? Date.parse(ev.closedTime) : null;
	return {
		slug,
		title,
		icao: dayWindow.icao,
		dayStartUtcMs: dayWindow.dayStartUtcMs,
		dayEndUtcMs: dayWindow.dayEndUtcMs,
		closedTimeMs: Number.isFinite(closedTimeMs) ? closedTimeMs : null,
		unit,
		resolutionSource: resSrc,
		brackets,
		winningBracketIdx,
		disputeOrAnomaly,
	};
}

// ---------------------------------------------------------------------------
// IEM ASOS historical METAR CSV parser
// ---------------------------------------------------------------------------

function iemStationCode(icao: string): string {
	return /^K[A-Z]{3}$/.test(icao) ? icao.slice(1) : icao;
}

function parseIemCsv(csv: string, icao: string): RawMetarRecord[] {
	const lines = csv.split(/\r?\n/);
	const out: RawMetarRecord[] = [];
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]?.trim();
		if (!line || line.startsWith("#")) continue;
		const firstComma = line.indexOf(",");
		if (firstComma < 0) continue;
		const secondComma = line.indexOf(",", firstComma + 1);
		if (secondComma < 0) continue;
		const thirdComma = line.indexOf(",", secondComma + 1);
		if (thirdComma < 0) continue;
		const validStr = line.slice(firstComma + 1, secondComma).trim();
		const tmpcStr = line.slice(secondComma + 1, thirdComma).trim();
		const rawOb = line.slice(thirdComma + 1).trim();
		const obsMs = Date.parse(`${validStr.replace(" ", "T")}Z`);
		if (!Number.isFinite(obsMs) || obsMs <= 0) continue;
		const temp =
			tmpcStr && tmpcStr !== "M" && Number.isFinite(Number(tmpcStr))
				? Number(tmpcStr)
				: null;
		const metarType = /^\s*SPECI\b/i.test(rawOb) ? "SPECI" : "METAR";
		out.push({
			icaoId: icao,
			obsTime: Math.floor(obsMs / 1_000),
			temp,
			metarType,
			rawOb: rawOb || null,
		});
	}
	return out;
}

const IEM_BACKOFF_SCHEDULE_MS = [1_500, 3_000, 6_000, 12_000] as const;

async function fetchIemStationHistory(
	icao: string,
	minUtcMs: number,
	maxUtcMs: number,
	cacheDir: string,
): Promise<{ records: RawMetarRecord[]; cacheHit: boolean }> {
	const stn = iemStationCode(icao);
	const start = new Date(minUtcMs - 86_400_000);
	const end = new Date(maxUtcMs + 2 * 86_400_000);
	const isUs = /^K[A-Z]{3}$/.test(icao);
	const reportTypes = isUs ? "&report_type=3" : "&report_type=3&report_type=4";
	const url =
		`${IEM_BASE}?station=${encodeURIComponent(stn)}&data=tmpc,metar` +
		`&year1=${start.getUTCFullYear()}&month1=${start.getUTCMonth() + 1}&day1=${start.getUTCDate()}` +
		`&year2=${end.getUTCFullYear()}&month2=${end.getUTCMonth() + 1}&day2=${end.getUTCDate()}` +
		`&tz=Etc%2FUTC&format=onlycomma&latlon=no&elev=no&missing=M&trace=T&direct=no${reportTypes}`;
	const res = await fetchTextCachedWithMeta(url, {
		cacheDir,
		ttlMs: HISTORICAL_TTL_MS,
		ext: "csv",
		accept: "text/csv",
		timeoutMs: 25_000,
		maxRetries: IEM_BACKOFF_SCHEDULE_MS.length,
		backoffScheduleMs: IEM_BACKOFF_SCHEDULE_MS,
	});
	return { records: parseIemCsv(res.text, icao), cacheHit: res.cacheHit };
}

// ---------------------------------------------------------------------------
// Data API v2 prices-history loader
// ---------------------------------------------------------------------------

interface DataApiHistoryResp {
	data?: Array<{ timestamp?: number; price?: number }>;
}

async function fetchMergedPricesHistory(
	yesTokenId: string,
	cacheDir: string,
	dayEndUtcMs: number,
): Promise<{
	points: PricePoint[];
	resolution: "5m" | "30m" | "mixed" | "none";
}> {
	const bySec = new Map<number, number>();
	let count1w = 0;
	let count1m = 0;
	const skip1w = dayEndUtcMs < Date.now() - 6.5 * 86_400_000;

	const fetchInterval = async (interval: "1m" | "1w") => {
		const url = `${DATA_API_BASE}/v2/prices-history?tokenId=${encodeURIComponent(yesTokenId)}&interval=${interval}`;
		const resp = await fetchJsonCached<DataApiHistoryResp>(url, {
			cacheDir,
			ttlMs: HISTORICAL_TTL_MS,
		});
		const rows = Array.isArray(resp.data) ? resp.data : [];
		let n = 0;
		for (const row of rows) {
			if (
				typeof row.timestamp !== "number" ||
				!Number.isFinite(row.timestamp) ||
				typeof row.price !== "number" ||
				!Number.isFinite(row.price)
			) {
				continue;
			}
			const sec =
				row.timestamp > 1e12
					? Math.floor(row.timestamp / 1_000)
					: Math.floor(row.timestamp);
			const p = Math.min(1, Math.max(0, row.price));
			if (interval === "1w" || !bySec.has(sec)) {
				bySec.set(sec, p);
			}
			n += 1;
		}
		return n;
	};

	if (skip1w) {
		count1m = await fetchInterval("1m");
	} else {
		const [r1m, r1w] = await Promise.allSettled([
			fetchInterval("1m"),
			fetchInterval("1w"),
		]);
		if (r1m.status === "fulfilled") count1m = r1m.value;
		if (r1w.status === "fulfilled") count1w = r1w.value;
	}

	const points = [...bySec.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([sec, pYes]) => ({ tsMs: sec * 1_000, pYes }));

	let resolution: "5m" | "30m" | "mixed" | "none" = "none";
	if (points.length >= 2) {
		const gaps: number[] = [];
		for (let i = 1; i < points.length; i++) {
			const prev = points[i - 1];
			const cur = points[i];
			if (prev && cur) gaps.push((cur.tsMs - prev.tsMs) / 1_000);
		}
		gaps.sort((a, b) => a - b);
		const medGap = gaps[Math.floor(gaps.length / 2)] ?? 0;
		if (count1w > 0 && count1m === 0) resolution = "5m";
		else if (medGap <= 450) resolution = count1m > 0 ? "mixed" : "5m";
		else resolution = "30m";
	}
	return { points, resolution };
}

function priceAtOrBefore(
	points: readonly PricePoint[],
	atMs: number,
): PricePoint | null {
	let lo = 0;
	let hi = points.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const pt = points[mid];
		if (!pt) break;
		if (pt.tsMs <= atMs) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	if (ans < 0) return null;
	const chosen = points[ans] as PricePoint;
	if (atMs - chosen.tsMs > MAX_PRICE_STALE_MS) return null;
	return chosen;
}

function nextPriceInWindow(
	points: readonly PricePoint[],
	minMs: number,
	maxMs: number,
): PricePoint | null {
	let lo = 0;
	let hi = points.length - 1;
	let idx = points.length;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const pt = points[mid];
		if (!pt) break;
		if (pt.tsMs >= minMs) {
			idx = mid;
			hi = mid - 1;
		} else {
			lo = mid + 1;
		}
	}
	const pt = points[idx];
	if (!pt || pt.tsMs > maxMs) return null;
	return pt;
}

function floorCentTick(p: number): number {
	return Math.floor(p * 100 + 1e-9) / 100;
}

function computeFutureFill(
	points: readonly PricePoint[],
	atMs: number,
	dayEndUtcMs: number,
	side: "YES" | "NO",
	limitBid: number,
): { touch: boolean; strictThrough: boolean } {
	let touch = false;
	let strictThrough = false;
	for (const pt of points) {
		if (pt.tsMs <= atMs) continue;
		if (pt.tsMs > dayEndUtcMs) break;
		const pSide = side === "YES" ? pt.pYes : 1 - pt.pYes;
		if (pSide <= limitBid + 1e-9) touch = true;
		if (pSide < limitBid - 1e-9) {
			strictThrough = true;
			break;
		}
	}
	return { touch, strictThrough };
}

// ---------------------------------------------------------------------------
// Trade record & statistical summarization
// ---------------------------------------------------------------------------

interface TradeObs {
	readonly strategy: string;
	readonly eventSlug: string;
	readonly dayEndUtcMs: number;
	readonly icao: string;
	readonly unit: WeatherTempUnit;
	readonly isUs: boolean;
	readonly bracket: string;
	readonly side: "YES" | "NO";
	readonly atMs: number;
	readonly localHour: number | null;
	readonly obsHighAtEntry: number;
	readonly latestTempAtEntry: number;
	readonly finalIemHigh: number | null;
	readonly gammaWinner: string;
	readonly resolution: "5m" | "30m" | "mixed" | "none";
	readonly pObs: number;
	readonly pBidAtObs: number;
	readonly pBidMinus1c: number;
	readonly feeTaker: number;
	readonly won: 0 | 1;
	readonly midNext: number | null;
	readonly touchAtObs: boolean;
	readonly strictAtObs: boolean;
	readonly touchMinus1c: boolean;
	readonly strictMinus1c: boolean;
	readonly pHat?: number;
}

type ExecMode =
	| "maker_obs_touch"
	| "maker_obs_strict"
	| "maker_m1c_touch"
	| "maker_m1c_strict"
	| "taker_diag";

interface SliceStats {
	readonly label: string;
	readonly nSignals: number;
	readonly nEventsSignals: number;
	readonly nFills: number;
	readonly fillRate: number;
	readonly nEvents: number;
	readonly winRate: number;
	readonly meanNetPerSh: number;
	readonly totalNetPerSh: number;
	readonly roiPct: number;
	readonly eventClusteredT: number;
	readonly exBest3Net: number;
	readonly exBest5Net: number;
	readonly h1Net: number;
	readonly h1RoiPct: number;
	readonly h2Net: number;
	readonly h2RoiPct: number;
	readonly markout: {
		readonly n: number;
		readonly halfSpread: number;
		readonly incentives: number;
		readonly instantTox: number;
		readonly macroDrift: number;
		readonly fees: number;
	};
	readonly nUpsets: number;
	readonly upsets: Array<{
		eventSlug: string;
		icao: string;
		unit: WeatherTempUnit;
		bracket: string;
		side: "YES" | "NO";
		pFill: number;
		obsHighAtEntry: number;
		latestTempAtEntry: number;
		localHourAtEntry: number | null;
		finalIemHigh: number | null;
		gammaWinner: string;
	}>;
}

function summarizeSlice(
	label: string,
	signals: readonly TradeObs[],
	mode: ExecMode,
): SliceStats {
	const evSigSet = new Set(signals.map((s) => s.eventSlug));
	const fills: Array<{
		obs: TradeObs;
		pFill: number;
		fee: number;
		net: number;
		cost: number;
	}> = [];
	for (const obs of signals) {
		let ok = false;
		let pFill = obs.pObs;
		let fee = 0;
		if (mode === "taker_diag") {
			ok = true;
			pFill = obs.pObs;
			fee = obs.feeTaker;
		} else if (mode === "maker_obs_touch") {
			ok = obs.touchAtObs && obs.pBidAtObs > 0 && obs.pBidAtObs < 1;
			pFill = obs.pBidAtObs;
		} else if (mode === "maker_obs_strict") {
			ok = obs.strictAtObs && obs.pBidAtObs > 0 && obs.pBidAtObs < 1;
			pFill = obs.pBidAtObs;
		} else if (mode === "maker_m1c_touch") {
			ok = obs.touchMinus1c && obs.pBidMinus1c > 0 && obs.pBidMinus1c < 1;
			pFill = obs.pBidMinus1c;
		} else if (mode === "maker_m1c_strict") {
			ok = obs.strictMinus1c && obs.pBidMinus1c > 0 && obs.pBidMinus1c < 1;
			pFill = obs.pBidMinus1c;
		}
		if (!ok) continue;
		const cost = pFill + fee;
		const net = obs.won - cost;
		fills.push({ obs, pFill, fee, net, cost });
	}

	const nFills = fills.length;
	const fillRate = signals.length > 0 ? nFills / signals.length : 0;
	if (nFills === 0) {
		return {
			label,
			nSignals: signals.length,
			nEventsSignals: evSigSet.size,
			nFills: 0,
			fillRate,
			nEvents: 0,
			winRate: 0,
			meanNetPerSh: 0,
			totalNetPerSh: 0,
			roiPct: 0,
			eventClusteredT: 0,
			exBest3Net: 0,
			exBest5Net: 0,
			h1Net: 0,
			h1RoiPct: 0,
			h2Net: 0,
			h2RoiPct: 0,
			markout: {
				n: 0,
				halfSpread: 0,
				incentives: 0,
				instantTox: 0,
				macroDrift: 0,
				fees: 0,
			},
			nUpsets: 0,
			upsets: [],
		};
	}

	const wins = fills.reduce((s, f) => s + f.obs.won, 0);
	const totalNet = fills.reduce((s, f) => s + f.net, 0);
	const totalCost = fills.reduce((s, f) => s + f.cost, 0);

	// Event-clustered t-stat across per-event mean PnLs
	const byEvent = new Map<string, number[]>();
	for (const f of fills) {
		const list = byEvent.get(f.obs.eventSlug);
		if (list) list.push(f.net);
		else byEvent.set(f.obs.eventSlug, [f.net]);
	}
	const evMeans = [...byEvent.values()].map(
		(arr) => arr.reduce((a, b) => a + b, 0) / arr.length,
	);
	const nEvents = evMeans.length;
	let eventClusteredT = 0;
	if (nEvents >= 2) {
		const mean = evMeans.reduce((a, b) => a + b, 0) / nEvents;
		const variance =
			evMeans.reduce((s, x) => s + (x - mean) ** 2, 0) / (nEvents - 1);
		const se = Math.sqrt(variance / nEvents);
		eventClusteredT =
			se > 1e-12 ? mean / se : mean > 0 ? 99 : mean < 0 ? -99 : 0;
	}

	const evTotals = [...byEvent.values()]
		.map((arr) => arr.reduce((a, b) => a + b, 0))
		.sort((a, b) => b - a);
	const exBest3Net = evTotals.slice(3).reduce((a, b) => a + b, 0);
	const exBest5Net = evTotals.slice(5).reduce((a, b) => a + b, 0);

	// Chronological 50/50 split by event dayEndUtcMs
	const sortedEvents = [...byEvent.keys()].sort((a, b) => {
		const ta = fills.find((f) => f.obs.eventSlug === a)?.obs.dayEndUtcMs ?? 0;
		const tb = fills.find((f) => f.obs.eventSlug === b)?.obs.dayEndUtcMs ?? 0;
		return ta - tb || (a < b ? -1 : a > b ? 1 : 0);
	});
	const midEv = Math.floor(sortedEvents.length / 2);
	const h1Set = new Set(sortedEvents.slice(0, midEv));
	const h1Fills = fills.filter((f) => h1Set.has(f.obs.eventSlug));
	const h2Fills = fills.filter((f) => !h1Set.has(f.obs.eventSlug));
	const h1Net = h1Fills.reduce((s, f) => s + f.net, 0);
	const h1Cost = h1Fills.reduce((s, f) => s + f.cost, 0);
	const h2Net = h2Fills.reduce((s, f) => s + f.net, 0);
	const h2Cost = h2Fills.reduce((s, f) => s + f.cost, 0);

	// 5-term markout decomposition
	const mo = fills.filter((f) => f.obs.midNext !== null);
	let halfSpread = 0;
	let instantTox = 0;
	let macroDrift = 0;
	let fees = 0;
	for (const f of mo) {
		const midNext = f.obs.midNext as number;
		halfSpread += f.obs.pObs - f.pFill;
		instantTox += -(f.obs.pObs - midNext);
		macroDrift += -(midNext - f.obs.won);
		fees += f.fee;
	}
	const moN = mo.length || 1;

	const upsets = fills
		.filter((f) => f.obs.won === 0)
		.map((f) => ({
			eventSlug: f.obs.eventSlug,
			icao: f.obs.icao,
			unit: f.obs.unit,
			bracket: f.obs.bracket,
			side: f.obs.side,
			pFill: Number(f.pFill.toFixed(4)),
			obsHighAtEntry: f.obs.obsHighAtEntry,
			latestTempAtEntry: f.obs.latestTempAtEntry,
			localHourAtEntry:
				f.obs.localHour !== null ? Number(f.obs.localHour.toFixed(2)) : null,
			finalIemHigh: f.obs.finalIemHigh,
			gammaWinner: f.obs.gammaWinner,
		}));

	return {
		label,
		nSignals: signals.length,
		nEventsSignals: evSigSet.size,
		nFills,
		fillRate: Number(fillRate.toFixed(4)),
		nEvents,
		winRate: Number((wins / nFills).toFixed(4)),
		meanNetPerSh: Number((totalNet / nFills).toFixed(5)),
		totalNetPerSh: Number(totalNet.toFixed(4)),
		roiPct:
			totalCost > 0 ? Number(((totalNet / totalCost) * 100).toFixed(3)) : 0,
		eventClusteredT: Number(eventClusteredT.toFixed(3)),
		exBest3Net: Number(exBest3Net.toFixed(4)),
		exBest5Net: Number(exBest5Net.toFixed(4)),
		h1Net: Number(h1Net.toFixed(4)),
		h1RoiPct: h1Cost > 0 ? Number(((h1Net / h1Cost) * 100).toFixed(3)) : 0,
		h2Net: Number(h2Net.toFixed(4)),
		h2RoiPct: h2Cost > 0 ? Number(((h2Net / h2Cost) * 100).toFixed(3)) : 0,
		markout: {
			n: mo.length,
			halfSpread: Number((halfSpread / moN).toFixed(5)),
			incentives: 0,
			instantTox: Number((instantTox / moN).toFixed(5)),
			macroDrift: Number((macroDrift / moN).toFixed(5)),
			fees: Number((fees / moN).toFixed(5)),
		},
		nUpsets: upsets.length,
		upsets,
	};
}

function priceBand(p: number): string {
	if (p >= 0.96) return "96_100_banned";
	if (p > 0.95) return "95_96_edge";
	if (p >= 0.87) return "87_95_allowed";
	if (p >= 0.85) return "85_87";
	return "under_85";
}

function makeTradeObs(args: {
	strategy: string;
	ev: ParsedEvent;
	bracket: ParsedBracket;
	bracketIdx: number;
	side: "YES" | "NO";
	cp: MetarCheckpoint;
	entryAtMs?: number;
	finalIemHigh: number | null;
	points: readonly PricePoint[];
	resolution: "5m" | "30m" | "mixed" | "none";
	pHat?: number;
}): TradeObs | null {
	const atMs = args.entryAtMs ?? args.cp.atMs;
	const pt = priceAtOrBefore(args.points, atMs);
	if (!pt) return null;
	const pObs = args.side === "YES" ? pt.pYes : 1 - pt.pYes;
	if (!(pObs > 0.001 && pObs < 0.999)) return null;
	const pBidAtObs = floorCentTick(pObs);
	const pBidMinus1c = floorCentTick(pObs - 0.01);
	const feeTaker = args.bracket.takerFeeRate * pObs * (1 - pObs);
	const won: 0 | 1 =
		args.side === "YES"
			? args.ev.winningBracketIdx === args.bracketIdx
				? 1
				: 0
			: args.ev.winningBracketIdx !== args.bracketIdx
				? 1
				: 0;
	const nextPt = nextPriceInWindow(
		args.points,
		atMs + 300_000,
		atMs + 3_600_000,
	);
	const midNext = nextPt
		? args.side === "YES"
			? nextPt.pYes
			: 1 - nextPt.pYes
		: null;
	const fillObs =
		pBidAtObs > 0
			? computeFutureFill(
					args.points,
					atMs,
					args.ev.dayEndUtcMs,
					args.side,
					pBidAtObs,
				)
			: { touch: false, strictThrough: false };
	const fillM1 =
		pBidMinus1c > 0
			? computeFutureFill(
					args.points,
					atMs,
					args.ev.dayEndUtcMs,
					args.side,
					pBidMinus1c,
				)
			: { touch: false, strictThrough: false };
	const winnerBracket =
		args.ev.winningBracketIdx !== null
			? args.ev.brackets[args.ev.winningBracketIdx]
			: undefined;
	return {
		strategy: args.strategy,
		eventSlug: args.ev.slug,
		dayEndUtcMs: args.ev.dayEndUtcMs,
		icao: args.ev.icao,
		unit: args.ev.unit,
		isUs: /^K[A-Z]{3}$/.test(args.ev.icao),
		bracket: args.bracket.groupItemTitle || args.bracket.question,
		side: args.side,
		atMs,
		localHour:
			args.entryAtMs !== undefined
				? getLocalHour(atMs, args.ev.icao)
				: args.cp.localHour,
		obsHighAtEntry: args.cp.observedHigh,
		latestTempAtEntry: args.cp.latestTemp,
		finalIemHigh: args.finalIemHigh,
		gammaWinner:
			winnerBracket?.groupItemTitle || winnerBracket?.question || "unknown",
		resolution: args.resolution,
		pObs,
		pBidAtObs,
		pBidMinus1c,
		feeTaker,
		won,
		midNext,
		touchAtObs: fillObs.touch,
		strictAtObs: fillObs.strictThrough,
		touchMinus1c: fillM1.touch,
		strictMinus1c: fillM1.strictThrough,
		...(args.pHat !== undefined ? { pHat: args.pHat } : {}),
	};
}

// ---------------------------------------------------------------------------
// Continuous post-lock maker quoting evaluator
// ---------------------------------------------------------------------------

type ContBandKey = "87_95" | "85_95" | "96_100_banned";

function inContBand(p: number, band: ContBandKey): boolean {
	if (band === "87_95") return p >= 0.87 && p <= 0.95;
	if (band === "85_95") return p >= 0.85 && p <= 0.95;
	return p >= 0.96 && p <= 1.0;
}

function findFirstBarInSegment(
	points: readonly PricePoint[],
	segStartMs: number,
	segEndMs: number,
	side: "YES" | "NO",
	band: ContBandKey,
): number | null {
	const initialPt = priceAtOrBefore(points, segStartMs);
	if (initialPt) {
		const pSide = side === "YES" ? initialPt.pYes : 1 - initialPt.pYes;
		if (inContBand(pSide, band)) return segStartMs;
	}
	for (const pt of points) {
		if (pt.tsMs <= segStartMs) continue;
		if (pt.tsMs >= segEndMs) break;
		const pSide = side === "YES" ? pt.pYes : 1 - pt.pYes;
		if (inContBand(pSide, band)) return pt.tsMs;
	}
	return null;
}

function evaluateContinuousPostLock(args: {
	chronoEvents: readonly ParsedEvent[];
	timelineBySlug: ReadonlyMap<string, MetarCheckpoint[]>;
	finalHighBySlug: ReadonlyMap<string, number | null>;
	priceByToken: ReadonlyMap<
		string,
		{ points: PricePoint[]; resolution: "5m" | "30m" | "mixed" | "none" }
	>;
	execModes: readonly ExecMode[];
}) {
	const bands: ContBandKey[] = ["87_95", "85_95", "96_100_banned"];
	const initBandMap = (): Record<ContBandKey, TradeObs[]> => ({
		"87_95": [],
		"85_95": [],
		"96_100_banned": [],
	});

	const s1Cont = initBandMap();
	const s2Cont: Record<string, Record<ContBandKey, TradeObs[]>> = {
		H14_D1C2F_M1: initBandMap(),
		H15_D1C2F_M1: initBandMap(),
	};
	const s3Cont: Record<string, Record<ContBandKey, TradeObs[]>> = {
		H14_D1C2F: initBandMap(),
		H15_D1C2F: initBandMap(),
	};

	const tryEnterIntervals = (params: {
		strategy: string;
		ev: ParsedEvent;
		b: ParsedBracket;
		bracketIdx: number;
		side: "YES" | "NO";
		segments: readonly {
			startMs: number;
			endMs: number;
			cp: MetarCheckpoint;
		}[];
		finalHigh: number | null;
		points: readonly PricePoint[];
		resolution: "5m" | "30m" | "mixed" | "none";
		dest: Record<ContBandKey, TradeObs[]>;
	}) => {
		for (const band of bands) {
			for (const seg of params.segments) {
				if (seg.startMs >= seg.endMs) continue;
				const entryAtMs = findFirstBarInSegment(
					params.points,
					seg.startMs,
					seg.endMs,
					params.side,
					band,
				);
				if (entryAtMs === null) continue;
				const obs = makeTradeObs({
					strategy: `${params.strategy}:${band}`,
					ev: params.ev,
					bracket: params.b,
					bracketIdx: params.bracketIdx,
					side: params.side,
					cp: seg.cp,
					entryAtMs,
					finalIemHigh: params.finalHigh,
					points: params.points,
					resolution: params.resolution,
				});
				if (obs) {
					params.dest[band].push(obs);
					break; // max 1 entry per (eventSlug, bracket) per band
				}
			}
		}
	};

	for (const ev of args.chronoEvents) {
		const tl = args.timelineBySlug.get(ev.slug) ?? [];
		if (tl.length === 0) continue;
		const finalHigh = args.finalHighBySlug.get(ev.slug) ?? null;

		// S1 continuous post-elimination scan
		for (let i = 0; i < ev.brackets.length; i++) {
			const b = ev.brackets[i] as ParsedBracket;
			if (b.bounds.maxInclusive === null) continue;
			const cp = tl.find(
				(c) =>
					c.routineObsCount >= 1 &&
					c.observedHigh > (b.bounds.maxInclusive as number),
			);
			if (!cp || cp.atMs >= ev.dayEndUtcMs) continue;
			const hist = args.priceByToken.get(b.yesTokenId);
			if (!hist || hist.points.length === 0) continue;
			tryEnterIntervals({
				strategy: "S1_eliminated_no_cont",
				ev,
				b,
				bracketIdx: i,
				side: "NO",
				segments: [{ startMs: cp.atMs, endMs: ev.dayEndUtcMs, cp }],
				finalHigh,
				points: hist.points,
				resolution: hist.resolution,
				dest: s1Cont,
			});
		}

		// S2 & S3 continuous causal lock intervals (resets immediately if higher high or warming breaks drop)
		const minDrop = ev.unit === "C" ? 1 : 2;
		for (const h of [14, 15] as const) {
			const s2Key = `H${h}_D1C2F_M1`;
			const s3Key = `H${h}_D1C2F`;

			for (let i = 0; i < ev.brackets.length; i++) {
				const b = ev.brackets[i] as ParsedBracket;
				const hist = args.priceByToken.get(b.yesTokenId);
				if (!hist || hist.points.length === 0) continue;

				const s2Segs: Array<{
					startMs: number;
					endMs: number;
					cp: MetarCheckpoint;
				}> = [];
				const s3Segs: Array<{
					startMs: number;
					endMs: number;
					cp: MetarCheckpoint;
				}> = [];

				for (let k = 0; k < tl.length; k++) {
					const c = tl[k] as MetarCheckpoint;
					if (c.atMs >= ev.dayEndUtcMs) break;
					const locked =
						c.localHour !== null &&
						c.localHour >= h &&
						c.hoursSinceHigh >= 1.5 &&
						c.tempDropFromHigh >= minDrop;
					if (!locked) continue;
					const nextCp = tl[k + 1];
					const endMs = nextCp
						? Math.min(nextCp.atMs, ev.dayEndUtcMs)
						: ev.dayEndUtcMs;
					if (endMs <= c.atMs) continue;
					if (
						b.bounds.minInclusive !== null &&
						b.bounds.minInclusive >= c.observedHigh + 1
					) {
						s2Segs.push({ startMs: c.atMs, endMs, cp: c });
					}
					if (bracketContains(b.bounds, c.observedHigh)) {
						s3Segs.push({ startMs: c.atMs, endMs, cp: c });
					}
				}

				if (s2Segs.length > 0) {
					tryEnterIntervals({
						strategy: `S2_${s2Key}_cont`,
						ev,
						b,
						bracketIdx: i,
						side: "NO",
						segments: s2Segs,
						finalHigh,
						points: hist.points,
						resolution: hist.resolution,
						dest: s2Cont[s2Key] as Record<ContBandKey, TradeObs[]>,
					});
				}
				if (s3Segs.length > 0) {
					tryEnterIntervals({
						strategy: `S3_${s3Key}_cont`,
						ev,
						b,
						bracketIdx: i,
						side: "YES",
						segments: s3Segs,
						finalHigh,
						points: hist.points,
						resolution: hist.resolution,
						dest: s3Cont[s3Key] as Record<ContBandKey, TradeObs[]>,
					});
				}
			}
		}
	}

	const buildCombined = (band: "87_95" | "85_95"): TradeObs[] => {
		const seen = new Map<string, { prio: number; obs: TradeObs }>();
		const sources: Array<{ prio: number; rows: readonly TradeObs[] }> = [
			{ prio: 1, rows: s1Cont[band] },
			{ prio: 2, rows: s2Cont.H14_D1C2F_M1?.[band] ?? [] },
			{ prio: 3, rows: s3Cont.H14_D1C2F?.[band] ?? [] },
		];
		for (const src of sources) {
			for (const obs of src.rows) {
				const key = `${obs.eventSlug}::${obs.bracket}`;
				const prev = seen.get(key);
				if (
					!prev ||
					obs.atMs < prev.obs.atMs ||
					(obs.atMs === prev.obs.atMs && src.prio < prev.prio)
				) {
					seen.set(key, { prio: src.prio, obs });
				}
			}
		}
		return [...seen.values()]
			.map((v) => v.obs)
			.sort(
				(a, b) => a.atMs - b.atMs || a.eventSlug.localeCompare(b.eventSlug),
			);
	};

	const summarizeContFamily = (
		name: string,
		byBand: Record<ContBandKey, TradeObs[]>,
	) => {
		const out: Record<
			string,
			{
				byExecMode: SliceStats[];
				byResolutionStrict: Record<string, SliceStats>;
				byRegionStrict: Record<string, SliceStats>;
			}
		> = {};
		for (const band of bands) {
			const rows = byBand[band];
			out[band] = {
				byExecMode: args.execModes.map((m) =>
					summarizeSlice(`${name}:${band}:${m}`, rows, m),
				),
				byResolutionStrict: Object.fromEntries(
					(["5m", "mixed", "30m"] as const).map((res) => [
						res,
						summarizeSlice(
							`${name}:${band}:${res}:strict`,
							rows.filter((r) => r.resolution === res),
							"maker_obs_strict",
						),
					]),
				),
				byRegionStrict: Object.fromEntries(
					(["US_F", "INTL_C"] as const).map((reg) => {
						const wantUs = reg === "US_F";
						return [
							reg,
							summarizeSlice(
								`${name}:${band}:${reg}:strict`,
								rows.filter((r) => r.isUs === wantUs),
								"maker_obs_strict",
							),
						];
					}),
				),
			};
		}
		return out;
	};

	const combined87 = buildCombined("87_95");
	const combined85 = buildCombined("85_95");
	const summarizeCombined = (label: string, rows: readonly TradeObs[]) => ({
		byExecMode: args.execModes.map((m) =>
			summarizeSlice(`${label}:${m}`, rows, m),
		),
		byResolutionStrict: Object.fromEntries(
			(["5m", "mixed", "30m"] as const).map((res) => [
				res,
				summarizeSlice(
					`${label}:${res}:strict`,
					rows.filter((r) => r.resolution === res),
					"maker_obs_strict",
				),
			]),
		),
		byRegionStrict: Object.fromEntries(
			(["US_F", "INTL_C"] as const).map((reg) => {
				const wantUs = reg === "US_F";
				return [
					reg,
					summarizeSlice(
						`${label}:${reg}:strict`,
						rows.filter((r) => r.isUs === wantUs),
						"maker_obs_strict",
					),
				];
			}),
		),
	});

	return {
		s1EliminatedNoCont: summarizeContFamily("S1_cont", s1Cont),
		s2PostPeakAboveNoCont: {
			H14_D1C2F_M1: summarizeContFamily(
				"S2_H14_cont",
				s2Cont.H14_D1C2F_M1 as Record<ContBandKey, TradeObs[]>,
			),
			H15_D1C2F_M1: summarizeContFamily(
				"S2_H15_cont",
				s2Cont.H15_D1C2F_M1 as Record<ContBandKey, TradeObs[]>,
			),
		},
		s3PostPeakWinnerYesCont: {
			H14_D1C2F: summarizeContFamily(
				"S3_H14_cont",
				s3Cont.H14_D1C2F as Record<ContBandKey, TradeObs[]>,
			),
			H15_D1C2F: summarizeContFamily(
				"S3_H15_cont",
				s3Cont.H15_D1C2F as Record<ContBandKey, TradeObs[]>,
			),
		},
		combinedS1S2S3_87_95: summarizeCombined("COMBINED_87_95", combined87),
		combinedS1S2S3_85_95: summarizeCombined("COMBINED_85_95", combined85),
	};
}

// ---------------------------------------------------------------------------
// Prototype planner backtest (drives `planMetarLockOrders` directly)
// ---------------------------------------------------------------------------

interface PrototypeSliceStats {
	readonly label: string;
	readonly nPlanned: number;
	readonly nFills: number;
	readonly nEvents: number;
	readonly winRate: number;
	readonly avgCost: number;
	readonly roiPct: number;
	readonly eventClusteredT: number;
	readonly exBest3Net: number;
	readonly exBest5Net: number;
	readonly nUpsets: number;
	readonly zeroEdgeZeroUpsetProb: number;
	readonly reasonCounts: Readonly<Record<string, number>>;
	readonly upsets: Array<{
		eventSlug: string;
		icao: string;
		bracket: string;
		side: "YES" | "NO";
		cost: number;
	}>;
}

function summarizePrototypeRows(
	label: string,
	nPlanned: number,
	reasonCounts: Record<string, number>,
	fills: ReadonlyArray<{
		ev: string;
		icao: string;
		bracket: string;
		side: "YES" | "NO";
		won: 0 | 1;
		cost: number;
		net: number;
	}>,
): PrototypeSliceStats {
	const n = fills.length;
	if (n === 0) {
		return {
			label,
			nPlanned,
			nFills: 0,
			nEvents: 0,
			winRate: 0,
			avgCost: 0,
			roiPct: 0,
			eventClusteredT: 0,
			exBest3Net: 0,
			exBest5Net: 0,
			nUpsets: 0,
			zeroEdgeZeroUpsetProb: 1,
			reasonCounts,
			upsets: [],
		};
	}
	const wins = fills.reduce((s, r) => s + r.won, 0);
	const totalCost = fills.reduce((s, r) => s + r.cost, 0);
	const totalNet = fills.reduce((s, r) => s + r.net, 0);
	const avgCost = totalCost / n;
	const byEvent = new Map<string, number[]>();
	for (const r of fills) {
		const list = byEvent.get(r.ev);
		if (list) list.push(r.net);
		else byEvent.set(r.ev, [r.net]);
	}
	const evMeans = [...byEvent.values()].map(
		(a) => a.reduce((x, y) => x + y, 0) / a.length,
	);
	let t = 0;
	if (evMeans.length >= 2) {
		const mean = evMeans.reduce((x, y) => x + y, 0) / evMeans.length;
		const variance =
			evMeans.reduce((s, x) => s + (x - mean) ** 2, 0) / (evMeans.length - 1);
		const se = Math.sqrt(variance / evMeans.length);
		t = se > 1e-12 ? mean / se : mean > 0 ? 99 : mean < 0 ? -99 : 0;
	}
	const evTotals = [...byEvent.values()]
		.map((a) => a.reduce((x, y) => x + y, 0))
		.sort((a, b) => b - a);
	const upsets = fills
		.filter((r) => r.won === 0)
		.map((r) => ({
			eventSlug: r.ev,
			icao: r.icao,
			bracket: r.bracket,
			side: r.side,
			cost: Number(r.cost.toFixed(4)),
		}));
	return {
		label,
		nPlanned,
		nFills: n,
		nEvents: byEvent.size,
		winRate: Number((wins / n).toFixed(4)),
		avgCost: Number(avgCost.toFixed(4)),
		roiPct:
			totalCost > 0 ? Number(((totalNet / totalCost) * 100).toFixed(3)) : 0,
		eventClusteredT: Number(t.toFixed(3)),
		exBest3Net: Number(
			evTotals
				.slice(3)
				.reduce((a, b) => a + b, 0)
				.toFixed(4),
		),
		exBest5Net: Number(
			evTotals
				.slice(5)
				.reduce((a, b) => a + b, 0)
				.toFixed(4),
		),
		nUpsets: upsets.length,
		zeroEdgeZeroUpsetProb: Number((avgCost ** n).toFixed(4)),
		reasonCounts,
		upsets,
	};
}

function priceAtOrBeforeMaxAge(
	points: readonly PricePoint[],
	atMs: number,
	maxAgeMs: number,
): PricePoint | null {
	let lo = 0;
	let hi = points.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const pt = points[mid];
		if (!pt) break;
		if (pt.tsMs <= atMs) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	if (ans < 0) return null;
	const chosen = points[ans] as PricePoint;
	if (atMs - chosen.tsMs > maxAgeMs) return null;
	return chosen;
}

function strictFillUntilMs(
	points: readonly PricePoint[],
	atMs: number,
	cancelMs: number,
	side: "YES" | "NO",
	bid: number,
): boolean {
	for (const pt of points) {
		if (pt.tsMs <= atMs) continue;
		if (pt.tsMs > cancelMs) break;
		const pSide = side === "YES" ? pt.pYes : 1 - pt.pYes;
		if (pSide < bid - 1e-9) return true;
	}
	return false;
}

function syntheticTopFromMid(pMid: number): {
	bestBid: number;
	bestAsk: number;
} | null {
	const bestBid = floorCentTick(pMid);
	if (!(bestBid > 0 && bestBid < 1)) return null;
	const bestAsk = Math.min(1, Number((bestBid + 0.01).toFixed(3)));
	if (!(bestAsk > bestBid)) return null;
	return { bestBid, bestAsk };
}

function evaluatePrototypePlannerBacktest(args: {
	chronoEvents: readonly ParsedEvent[];
	timelineBySlug: ReadonlyMap<string, MetarCheckpoint[]>;
	priceByToken: ReadonlyMap<
		string,
		{ points: PricePoint[]; resolution: "5m" | "30m" | "mixed" | "none" }
	>;
}) {
	const runPostPeakScenario = (params: {
		label: string;
		minLocalHour: number;
		cancelMode: "holdToEnd" | "cancelOnRewarm" | "cancel60m";
		mixedOnly: boolean;
	}): PrototypeSliceStats => {
		const maxAgeMs = params.mixedOnly ? 600_000 : MAX_PRICE_STALE_MS;
		const reasonCounts: Record<string, number> = {};
		const fills: Array<{
			ev: string;
			icao: string;
			bracket: string;
			side: "YES" | "NO";
			won: 0 | 1;
			cost: number;
			net: number;
		}> = [];
		let nPlanned = 0;
		const cfg: MetarLockConfig = {
			...DEFAULT_METAR_LOCK_CONFIG,
			executionMode: "maker_only",
			enableEliminatedNo: false,
			enablePostPeakAboveNo: true,
			enablePostPeakWinnerYes: true,
			postPeakMinLocalHour: params.minLocalHour,
			minEntryPrice: 0.87,
			maxEntryPrice: 0.95,
			maxQuoteHoldSec: 3600,
		};

		for (const ev of args.chronoEvents) {
			const h0 = args.priceByToken.get(ev.brackets[0]?.yesTokenId ?? "");
			if (params.mixedOnly && h0?.resolution !== "mixed") continue;
			const tl = args.timelineBySlug.get(ev.slug) ?? [];
			if (tl.length === 0) continue;
			const minDrop = ev.unit === "C" ? 1 : 2;
			const lockIdx = tl.findIndex(
				(c) =>
					c.localHour !== null &&
					c.localHour >= params.minLocalHour &&
					c.hoursSinceHigh >= 1.5 &&
					c.tempDropFromHigh >= minDrop &&
					c.atMs < ev.dayEndUtcMs,
			);
			if (lockIdx < 0) continue;
			const lockCp = tl[lockIdx] as MetarCheckpoint;
			let rewarmMs = ev.dayEndUtcMs;
			for (let k = lockIdx + 1; k < tl.length; k++) {
				const c = tl[k] as MetarCheckpoint;
				if (
					c.observedHigh > lockCp.observedHigh ||
					c.tempDropFromHigh < minDrop
				) {
					rewarmMs = c.atMs;
					break;
				}
			}
			const cancelMs =
				params.cancelMode === "holdToEnd"
					? ev.dayEndUtcMs
					: params.cancelMode === "cancelOnRewarm"
						? rewarmMs
						: Math.min(rewarmMs, lockCp.atMs + cfg.maxQuoteHoldSec * 1_000);

			for (let i = 0; i < ev.brackets.length; i++) {
				const b = ev.brackets[i] as ParsedBracket;
				const hist = args.priceByToken.get(b.yesTokenId);
				if (!hist || hist.points.length === 0) continue;
				const pt = priceAtOrBeforeMaxAge(hist.points, lockCp.atMs, maxAgeMs);
				if (!pt) continue;
				const yesBook = syntheticTopFromMid(pt.pYes);
				const noBook = syntheticTopFromMid(1 - pt.pYes);
				const plan = planMetarLockOrders({
					input: {
						conditionId: b.conditionId,
						eventSlug: ev.slug,
						bracketLabel: b.groupItemTitle || b.question,
						unit: ev.unit,
						bracketMinInclusive: b.bounds.minInclusive,
						bracketMaxInclusive: b.bounds.maxInclusive,
						yesTokenId: b.yesTokenId,
						noTokenId: b.noTokenId,
						tickSize: 0.01,
						minOrderShares: 5,
						acceptingOrders: true,
						pendingReview: null,
						yesBook,
						noBook,
						bookObservedAtMs: lockCp.atMs,
						metar: {
							icao: ev.icao,
							metarType: "METAR",
							observedHigh: lockCp.observedHigh,
							latestTemp: lockCp.latestTemp,
							observedHighAtMs: lockCp.observedHighAtMs,
							lockActivatedAtMs: lockCp.atMs,
							lockInvalidated: false,
							localHour: lockCp.localHour,
							routineObsCount: lockCp.routineObsCount,
							observedAtMs: lockCp.obsMs,
						},
						heldCostUsdc: 0,
						alreadyEntered: false,
						openOrders: [],
						nowMs: lockCp.atMs,
						dayEndUtcMs: ev.dayEndUtcMs,
					},
					config: cfg,
				});
				reasonCounts[plan.reason] = (reasonCounts[plan.reason] ?? 0) + 1;
				if (plan.status !== "ready" || plan.orders.length === 0) continue;
				const order = plan.orders[0];
				if (!order) continue;
				nPlanned += 1;
				const side = order.outcome;
				if (
					!strictFillUntilMs(
						hist.points,
						lockCp.atMs,
						cancelMs,
						side,
						order.limit_price,
					)
				) {
					continue;
				}
				const won: 0 | 1 =
					side === "YES"
						? ev.winningBracketIdx === i
							? 1
							: 0
						: ev.winningBracketIdx !== i
							? 1
							: 0;
				fills.push({
					ev: ev.slug,
					icao: ev.icao,
					bracket: b.groupItemTitle || b.question,
					side,
					won,
					cost: order.limit_price,
					net: won - order.limit_price,
				});
			}
		}
		return summarizePrototypeRows(params.label, nPlanned, reasonCounts, fills);
	};

	const runS1CrossScenario = (
		label: string,
		slippageCents: number,
	): PrototypeSliceStats => {
		const reasonCounts: Record<string, number> = {};
		const fills: Array<{
			ev: string;
			icao: string;
			bracket: string;
			side: "YES" | "NO";
			won: 0 | 1;
			cost: number;
			net: number;
		}> = [];
		let nPlanned = 0;
		const cfg: MetarLockConfig = {
			...DEFAULT_METAR_LOCK_CONFIG,
			executionMode: "diagnostic_cross",
			enableEliminatedNo: true,
			enablePostPeakAboveNo: false,
			enablePostPeakWinnerYes: false,
			minEntryPrice: 0.87,
			maxEntryPrice: 0.959,
			crossSlippageCents: slippageCents,
		};

		for (const ev of args.chronoEvents) {
			const h0 = args.priceByToken.get(ev.brackets[0]?.yesTokenId ?? "");
			if (h0?.resolution !== "mixed") continue;
			const tl = args.timelineBySlug.get(ev.slug) ?? [];
			if (tl.length === 0) continue;

			for (let i = 0; i < ev.brackets.length; i++) {
				const b = ev.brackets[i] as ParsedBracket;
				if (b.bounds.maxInclusive === null) continue;
				const cp = tl.find(
					(c) =>
						c.routineObsCount >= 1 &&
						c.observedHigh > (b.bounds.maxInclusive as number) &&
						c.atMs < ev.dayEndUtcMs,
				);
				if (!cp) continue;
				const hist = args.priceByToken.get(b.yesTokenId);
				if (!hist || hist.points.length === 0) continue;
				const pt = priceAtOrBeforeMaxAge(hist.points, cp.atMs, 600_000);
				if (!pt) continue;
				const yesBook = syntheticTopFromMid(pt.pYes);
				const noBook = syntheticTopFromMid(1 - pt.pYes);
				const plan = planMetarLockOrders({
					input: {
						conditionId: b.conditionId,
						eventSlug: ev.slug,
						bracketLabel: b.groupItemTitle || b.question,
						unit: ev.unit,
						bracketMinInclusive: b.bounds.minInclusive,
						bracketMaxInclusive: b.bounds.maxInclusive,
						yesTokenId: b.yesTokenId,
						noTokenId: b.noTokenId,
						tickSize: 0.01,
						minOrderShares: 5,
						acceptingOrders: true,
						pendingReview: null,
						yesBook,
						noBook,
						bookObservedAtMs: cp.atMs,
						metar: {
							icao: ev.icao,
							metarType: "METAR",
							observedHigh: cp.observedHigh,
							latestTemp: cp.latestTemp,
							observedHighAtMs: cp.observedHighAtMs,
							lockActivatedAtMs: cp.atMs,
							lockInvalidated: false,
							localHour: cp.localHour,
							routineObsCount: cp.routineObsCount,
							observedAtMs: cp.obsMs,
						},
						heldCostUsdc: 0,
						alreadyEntered: false,
						openOrders: [],
						nowMs: cp.atMs,
						dayEndUtcMs: ev.dayEndUtcMs,
					},
					config: cfg,
				});
				reasonCounts[plan.reason] = (reasonCounts[plan.reason] ?? 0) + 1;
				if (plan.status !== "ready" || plan.orders.length === 0) continue;
				const pNo = 1 - pt.pYes;
				const fee = b.takerFeeRate * pNo * (1 - pNo);
				const cost = pNo + slippageCents / 100 + fee;
				if (cost >= 0.98) continue;
				nPlanned += 1;
				const won: 0 | 1 = ev.winningBracketIdx !== i ? 1 : 0;
				fills.push({
					ev: ev.slug,
					icao: ev.icao,
					bracket: b.groupItemTitle || b.question,
					side: "NO",
					won,
					cost,
					net: won - cost,
				});
			}
		}
		return summarizePrototypeRows(label, nPlanned, reasonCounts, fills);
	};

	return {
		freshLockH14MakerCancelOnRewarmAll650: runPostPeakScenario({
			label: "proto_H14_rewarm_all650",
			minLocalHour: 14,
			cancelMode: "cancelOnRewarm",
			mixedOnly: false,
		}),
		freshLockH14MakerHoldToEndAll650: runPostPeakScenario({
			label: "proto_H14_hold_all650",
			minLocalHour: 14,
			cancelMode: "holdToEnd",
			mixedOnly: false,
		}),
		freshLockH14MakerCancel60mAll650: runPostPeakScenario({
			label: "proto_H14_60m_all650",
			minLocalHour: 14,
			cancelMode: "cancel60m",
			mixedOnly: false,
		}),
		freshLockH14MakerCancelOnRewarmMixed: runPostPeakScenario({
			label: "proto_H14_rewarm_mixed",
			minLocalHour: 14,
			cancelMode: "cancelOnRewarm",
			mixedOnly: true,
		}),
		freshLockH15MakerCancelOnRewarmAll650: runPostPeakScenario({
			label: "proto_H15_rewarm_all650",
			minLocalHour: 15,
			cancelMode: "cancelOnRewarm",
			mixedOnly: false,
		}),
		s1DeterministicCrossPlus2cMixed: runS1CrossScenario(
			"proto_S1_cross_2c_mixed",
			2,
		),
		s1DeterministicCrossPlus3cMixed: runS1CrossScenario(
			"proto_S1_cross_3c_mixed",
			3,
		),
	};
}

// ---------------------------------------------------------------------------
// Backtest mode
// ---------------------------------------------------------------------------

async function runBacktest(opts: {
	maxEvents: number;
	pubLagMs: number;
	skipS4: boolean;
	cacheDir: string;
	outPath: string;
}) {
	console.log(
		`[backtest] Discovering up to ${opts.maxEvents} closed AWC METAR highest-temp events (pubLagMs=${opts.pubLagMs}, skipS4=${opts.skipS4})...`,
	);
	const rawEvents: GammaEvent[] = [];
	const parsedEvents: ParsedEvent[] = [];
	const skippedAnomalies: Array<{ slug: string; reason: string }> = [];
	let pageOffset = 0;
	const maxPages = 35;

	while (parsedEvents.length < opts.maxEvents && pageOffset < maxPages * 50) {
		const url = `${GAMMA_BASE}/events?closed=true&tag_slug=weather&limit=50&offset=${pageOffset}&order=closedTime&ascending=false`;
		const page = await fetchJsonCached<GammaEvent[]>(url, {
			cacheDir: opts.cacheDir,
			ttlMs: HISTORICAL_TTL_MS,
		});
		if (!Array.isArray(page) || page.length === 0) break;
		rawEvents.push(...page);
		for (const ev of page) {
			const pe = parseEvent(ev, true);
			if (!pe) continue;
			if (pe.disputeOrAnomaly) {
				skippedAnomalies.push({ slug: pe.slug, reason: pe.disputeOrAnomaly });
				continue;
			}
			if (pe.winningBracketIdx === null) continue;
			parsedEvents.push(pe);
			if (parsedEvents.length >= opts.maxEvents) break;
		}
		pageOffset += 50;
		if (page.length < 50) break;
	}

	console.log(
		`[backtest] Collected ${parsedEvents.length} resolved events (skipped anomalies/disputes=${skippedAnomalies.length}, scanned=${rawEvents.length}).`,
	);

	// Group events by ICAO to fetch 1 range CSV per station.
	const byIcao = new Map<string, ParsedEvent[]>();
	for (const ev of parsedEvents) {
		const list = byIcao.get(ev.icao);
		if (list) list.push(ev);
		else byIcao.set(ev.icao, [ev]);
	}

	const metarByIcao = new Map<string, RawMetarRecord[]>();
	const iemErrors: Array<{ icao: string; error: string }> = [];
	const icaoEntries = [...byIcao.entries()].sort((a, b) =>
		a[0].localeCompare(b[0]),
	);
	console.log(
		`[backtest] Fetching IEM ASOS historical METAR CSVs for ${icaoEntries.length} unique stations (concurrency=1, 500ms uncached pacing)...`,
	);
	let iemCacheHits = 0;
	let iemFetchedUncached = 0;
	await mapConcurrent(icaoEntries, 1, async ([icao, evs]) => {
		const minMs = Math.min(...evs.map((e) => e.dayStartUtcMs));
		const maxMs = Math.max(...evs.map((e) => e.dayEndUtcMs));
		try {
			const res = await fetchIemStationHistory(
				icao,
				minMs,
				maxMs,
				opts.cacheDir,
			);
			metarByIcao.set(icao, res.records);
			if (res.cacheHit) {
				iemCacheHits += 1;
			} else {
				iemFetchedUncached += 1;
				await sleep(500);
			}
		} catch (err) {
			iemErrors.push({
				icao,
				error: err instanceof Error ? err.message : String(err),
			});
			metarByIcao.set(icao, []);
			await sleep(500);
		}
	});
	console.log(
		`[backtest] IEM fetch complete: cacheHits=${iemCacheHits}, uncached=${iemFetchedUncached}, errors=${iemErrors.length}`,
	);

	// Validate IEM final high against Gamma winning bracket on EVERY city-day:
	// report BOTH raw IEM and routine-cadence filtered (drops off-cadence non-US SPECIs).
	let matched = 0;
	let evaluatedIem = 0;
	let missingIem = 0;
	let routineMatched = 0;
	let routineEvaluated = 0;
	const mismatches: Array<{
		slug: string;
		icao: string;
		unit: WeatherTempUnit;
		iemHigh: number;
		gammaWinner: string;
	}> = [];
	const routineMismatches: Array<{
		slug: string;
		icao: string;
		unit: WeatherTempUnit;
		iemHigh: number;
		gammaWinner: string;
	}> = [];
	const routineByIcao = new Map<string, RawMetarRecord[]>();
	for (const [icao, recs] of metarByIcao) {
		routineByIcao.set(icao, filterRoutineCadenceRecords(recs));
	}
	const finalHighBySlug = new Map<string, number | null>();
	const timelineBySlug = new Map<string, MetarCheckpoint[]>();

	for (const ev of parsedEvents) {
		const rawRecs = metarByIcao.get(ev.icao) ?? [];
		const routineRecs = routineByIcao.get(ev.icao) ?? [];
		const rawFinalHigh = computeRoutineMetarHigh({
			records: rawRecs,
			dayStartUtcMs: ev.dayStartUtcMs,
			dayEndUtcMs: ev.dayEndUtcMs,
			unit: ev.unit,
		});
		const routineFinalHigh = computeRoutineMetarHigh({
			records: routineRecs,
			dayStartUtcMs: ev.dayStartUtcMs,
			dayEndUtcMs: ev.dayEndUtcMs,
			unit: ev.unit,
		});
		finalHighBySlug.set(ev.slug, routineFinalHigh ?? rawFinalHigh);
		timelineBySlug.set(
			ev.slug,
			reduceRoutineMetarTimeline({
				records: routineRecs,
				dayStartUtcMs: ev.dayStartUtcMs,
				dayEndUtcMs: ev.dayEndUtcMs,
				unit: ev.unit,
				icao: ev.icao,
				pubLagMs: opts.pubLagMs,
			}),
		);
		const winner = ev.brackets[ev.winningBracketIdx as number];
		if (rawFinalHigh === null) {
			missingIem += 1;
		} else {
			evaluatedIem += 1;
			if (winner && bracketContains(winner.bounds, rawFinalHigh)) {
				matched += 1;
			} else {
				mismatches.push({
					slug: ev.slug,
					icao: ev.icao,
					unit: ev.unit,
					iemHigh: rawFinalHigh,
					gammaWinner: winner?.groupItemTitle || winner?.question || "unknown",
				});
			}
		}
		if (routineFinalHigh !== null) {
			routineEvaluated += 1;
			if (winner && bracketContains(winner.bounds, routineFinalHigh)) {
				routineMatched += 1;
			} else {
				routineMismatches.push({
					slug: ev.slug,
					icao: ev.icao,
					unit: ev.unit,
					iemHigh: routineFinalHigh,
					gammaWinner: winner?.groupItemTitle || winner?.question || "unknown",
				});
			}
		}
	}

	const matchRate = evaluatedIem > 0 ? matched / evaluatedIem : 0;
	const routineMatchRate =
		routineEvaluated > 0 ? routineMatched / routineEvaluated : 0;
	console.log(
		`[backtest] IEM vs Gamma raw=${matched}/${evaluatedIem} (${(matchRate * 100).toFixed(2)}%, mismatches=${mismatches.length}) | routineCadence=${routineMatched}/${routineEvaluated} (${(routineMatchRate * 100).toFixed(2)}%, mismatches=${routineMismatches.length}), missingIem=${missingIem}, iemErrors=${iemErrors.length}`,
	);

	// Fetch prices-history for every bracket token of events with IEM finalHigh.
	const allBrackets: Array<{ ev: ParsedEvent; bracket: ParsedBracket }> = [];
	let skippedNoIemEvents = 0;
	for (const ev of parsedEvents) {
		if ((finalHighBySlug.get(ev.slug) ?? null) === null) {
			skippedNoIemEvents += 1;
			continue;
		}
		for (const b of ev.brackets) allBrackets.push({ ev, bracket: b });
	}
	console.log(
		`[backtest] Fetching Data API v2 prices-history for ${allBrackets.length} brackets across ${parsedEvents.length - skippedNoIemEvents} city-days (skipped ${skippedNoIemEvents} missing-IEM events, concurrency=6)...`,
	);
	const priceByToken = new Map<
		string,
		{ points: PricePoint[]; resolution: "5m" | "30m" | "mixed" | "none" }
	>();
	let priceErrors = 0;
	await mapConcurrent(allBrackets, 6, async ({ ev, bracket }) => {
		try {
			const hist = await fetchMergedPricesHistory(
				bracket.yesTokenId,
				opts.cacheDir,
				ev.dayEndUtcMs,
			);
			priceByToken.set(bracket.yesTokenId, hist);
		} catch {
			priceErrors += 1;
			priceByToken.set(bracket.yesTokenId, { points: [], resolution: "none" });
		}
	});

	const resCounts: Record<string, number> = {
		"5m": 0,
		mixed: 0,
		"30m": 0,
		none: 0,
	};
	for (const ev of parsedEvents) {
		const res =
			priceByToken.get(ev.brackets[0]?.yesTokenId ?? "")?.resolution ?? "none";
		resCounts[res] = (resCounts[res] ?? 0) + 1;
	}
	console.log(
		`[backtest] Price history resolutions by city-day: ${JSON.stringify(resCounts)} (token errors=${priceErrors})`,
	);

	// Evaluate S1, S2 grid, S3 grid, S4 causal diurnal model, S5 negative control
	const s1All: TradeObs[] = [];
	const s2Grid: Record<string, TradeObs[]> = {};
	const s3Grid: Record<string, TradeObs[]> = {};

	const hGrid = [14, 15, 16];
	const dropGridC = [1, 2]; // 1C / 2F, 2C / 3F
	const marginGrid = [1, 2];

	for (const h of hGrid) {
		for (const dIdx of [0, 1]) {
			const dLabel = dIdx === 0 ? "1C2F" : "2C3F";
			for (const margin of marginGrid) {
				s2Grid[`H${h}_D${dLabel}_M${margin}`] = [];
			}
			s3Grid[`H${h}_D${dLabel}`] = [];
		}
	}

	// Chronological order for S4 causal diurnal model
	const chronoEvents = [...parsedEvents].sort(
		(a, b) => a.dayEndUtcMs - b.dayEndUtcMs || a.slug.localeCompare(b.slug),
	);

	// Diurnal residual history: unit -> bucket ("hour:cooling") -> array of delta = finalHigh - obsHigh
	const diurnalHist = new Map<string, number[]>();
	const s4Hours = [10, 12, 14, 16];
	const s4Edges = [0.06, 0.1, 0.15];
	const s4Trades: Record<string, TradeObs[]> = {
		edge_06: [],
		edge_10: [],
		edge_15: [],
	};
	let brierModelSum = 0;
	let brierMarketSum = 0;
	let brierCount = 0;
	const brierByHour: Record<number, { m: number; k: number; n: number }> = {};

	for (const ev of chronoEvents) {
		const tl = timelineBySlug.get(ev.slug) ?? [];
		const finalHigh = finalHighBySlug.get(ev.slug) ?? null;

		// S1: first causal elimination per bracket
		for (let i = 0; i < ev.brackets.length; i++) {
			const b = ev.brackets[i] as ParsedBracket;
			if (b.bounds.maxInclusive === null) continue;
			const cp = tl.find(
				(c) =>
					c.routineObsCount >= 1 &&
					c.observedHigh > (b.bounds.maxInclusive as number),
			);
			if (!cp || cp.atMs >= ev.dayEndUtcMs) continue;
			const hist = priceByToken.get(b.yesTokenId);
			if (!hist || hist.points.length === 0) continue;
			const obs = makeTradeObs({
				strategy: "S1_eliminated_no",
				ev,
				bracket: b,
				bracketIdx: i,
				side: "NO",
				cp,
				finalIemHigh: finalHigh,
				points: hist.points,
				resolution: hist.resolution,
			});
			if (obs) s1All.push(obs);
		}

		// S2 & S3 grids
		for (const h of hGrid) {
			for (const dIdx of [0, 1]) {
				const dLabel = dIdx === 0 ? "1C2F" : "2C3F";
				const minDrop =
					ev.unit === "C" ? (dropGridC[dIdx] as number) : dIdx === 0 ? 2 : 3;

				const lockCp = tl.find(
					(c) =>
						c.localHour !== null &&
						c.localHour >= h &&
						c.hoursSinceHigh >= 1.5 &&
						c.tempDropFromHigh >= minDrop &&
						c.atMs < ev.dayEndUtcMs,
				);
				if (!lockCp) continue;

				// S2: brackets strictly above observedHigh + margin
				for (const margin of marginGrid) {
					const key = `H${h}_D${dLabel}_M${margin}`;
					const bucket = s2Grid[key] as TradeObs[];
					for (let i = 0; i < ev.brackets.length; i++) {
						const b = ev.brackets[i] as ParsedBracket;
						if (
							b.bounds.minInclusive === null ||
							b.bounds.minInclusive < lockCp.observedHigh + margin
						) {
							continue;
						}
						const hist = priceByToken.get(b.yesTokenId);
						if (!hist || hist.points.length === 0) continue;
						const obs = makeTradeObs({
							strategy: `S2_${key}`,
							ev,
							bracket: b,
							bracketIdx: i,
							side: "NO",
							cp: lockCp,
							finalIemHigh: finalHigh,
							points: hist.points,
							resolution: hist.resolution,
						});
						if (obs) bucket.push(obs);
					}
				}

				// S3: bracket containing observedHigh
				const s3Key = `H${h}_D${dLabel}`;
				const s3Bucket = s3Grid[s3Key] as TradeObs[];
				for (let i = 0; i < ev.brackets.length; i++) {
					const b = ev.brackets[i] as ParsedBracket;
					if (!bracketContains(b.bounds, lockCp.observedHigh)) continue;
					const hist = priceByToken.get(b.yesTokenId);
					if (!hist || hist.points.length === 0) continue;
					const obs = makeTradeObs({
						strategy: `S3_${s3Key}`,
						ev,
						bracket: b,
						bracketIdx: i,
						side: "YES",
						cp: lockCp,
						finalIemHigh: finalHigh,
						points: hist.points,
						resolution: hist.resolution,
					});
					if (obs) s3Bucket.push(obs);
				}
			}
		}

		// S4: Evaluate strictly using prior resolved events in `diurnalHist` BEFORE updating
		if (!opts.skipS4) {
			for (const targetH of s4Hours) {
				const cp = tl.find(
					(c) =>
						c.localHour !== null &&
						c.localHour >= targetH &&
						c.localHour < targetH + 1.5 &&
						c.atMs < ev.dayEndUtcMs,
				);
				if (!cp) continue;
				const coolFlag =
					cp.tempDropFromHigh >= (ev.unit === "C" ? 1 : 2) ? 1 : 0;
				const bucketKey = `${ev.unit}:${targetH}:${coolFlag}`;
				const priorDeltas = diurnalHist.get(bucketKey) ?? [];
				if (priorDeltas.length < 20) continue;

				for (let i = 0; i < ev.brackets.length; i++) {
					const b = ev.brackets[i] as ParsedBracket;
					const hist = priceByToken.get(b.yesTokenId);
					if (!hist || hist.points.length === 0) continue;
					const pt = priceAtOrBefore(hist.points, cp.atMs);
					if (!pt) continue;
					let hits = 0;
					for (const d of priorDeltas) {
						if (bracketContains(b.bounds, cp.observedHigh + d)) hits += 1;
					}
					const pHatYes = hits / priorDeltas.length;
					const yYes = ev.winningBracketIdx === i ? 1 : 0;
					brierModelSum += (pHatYes - yYes) ** 2;
					brierMarketSum += (pt.pYes - yYes) ** 2;
					brierCount += 1;
					const hb = brierByHour[targetH] ?? { m: 0, k: 0, n: 0 };
					hb.m += (pHatYes - yYes) ** 2;
					hb.k += (pt.pYes - yYes) ** 2;
					hb.n += 1;
					brierByHour[targetH] = hb;

					const edgeYes = pHatYes - pt.pYes;
					const edgeNo = 1 - pHatYes - (1 - pt.pYes);
					const side: "YES" | "NO" | null =
						edgeYes >= edgeNo && edgeYes > 0 ? "YES" : edgeNo > 0 ? "NO" : null;
					if (!side) continue;
					const edge = side === "YES" ? edgeYes : edgeNo;
					const pSide = side === "YES" ? pt.pYes : 1 - pt.pYes;
					if (pSide >= 0.85) continue;
					for (const eMin of s4Edges) {
						if (edge < eMin) continue;
						const ek =
							eMin === 0.06 ? "edge_06" : eMin === 0.1 ? "edge_10" : "edge_15";
						const obs = makeTradeObs({
							strategy: `S4_${ek}_H${targetH}`,
							ev,
							bracket: b,
							bracketIdx: i,
							side,
							cp,
							finalIemHigh: finalHigh,
							points: hist.points,
							resolution: hist.resolution,
							pHat: side === "YES" ? pHatYes : 1 - pHatYes,
						});
						if (obs) (s4Trades[ek] as TradeObs[]).push(obs);
					}
				}
			}

			// Update `diurnalHist` AFTER scoring this event (strictly causal)
			if (finalHigh !== null) {
				for (const targetH of s4Hours) {
					const cp = tl.find(
						(c) =>
							c.localHour !== null &&
							c.localHour >= targetH &&
							c.localHour < targetH + 1.5 &&
							c.atMs < ev.dayEndUtcMs,
					);
					if (!cp) continue;
					const delta = Math.max(0, finalHigh - cp.observedHigh);
					const coolFlag =
						cp.tempDropFromHigh >= (ev.unit === "C" ? 1 : 2) ? 1 : 0;
					const bucketKey = `${ev.unit}:${targetH}:${coolFlag}`;
					const list = diurnalHist.get(bucketKey);
					if (list) list.push(delta);
					else diurnalHist.set(bucketKey, [delta]);
				}
			}
		}
	}

	const summarizeBands = (
		prefix: string,
		rows: readonly TradeObs[],
		mode: ExecMode,
	) => {
		const bands = [
			"under_85",
			"85_87",
			"87_95_allowed",
			"95_96_edge",
			"96_100_banned",
		];
		return bands.map((b) =>
			summarizeSlice(
				`${prefix}:${b}`,
				rows.filter((r) => priceBand(r.pObs) === b),
				mode,
			),
		);
	};

	const execModes: ExecMode[] = [
		"maker_obs_touch",
		"maker_obs_strict",
		"maker_m1c_touch",
		"maker_m1c_strict",
		"taker_diag",
	];

	const s1Summary: Record<string, SliceStats[]> = {};
	const s1ByRes: Record<string, SliceStats[]> = {};
	const s1ByRegion: Record<string, SliceStats[]> = {};
	for (const mode of execModes) {
		s1Summary[mode] = summarizeBands("S1", s1All, mode);
	}
	for (const res of ["5m", "mixed", "30m"]) {
		s1ByRes[res] = summarizeBands(
			`S1_${res}`,
			s1All.filter((r) => r.resolution === res),
			"maker_obs_strict",
		);
	}
	for (const region of ["US_F", "INTL_C"]) {
		const wantUs = region === "US_F";
		s1ByRegion[region] = summarizeBands(
			`S1_${region}`,
			s1All.filter((r) => r.isUs === wantUs),
			"maker_obs_strict",
		);
	}

	const s2Summary: Record<string, SliceStats[]> = {};
	for (const [key, rows] of Object.entries(s2Grid)) {
		s2Summary[key] = [
			summarizeSlice(
				`${key}:under_85`,
				rows.filter((r) => r.pObs < 0.85),
				"maker_obs_strict",
			),
			summarizeSlice(
				`${key}:87_95_allowed`,
				rows.filter((r) => priceBand(r.pObs) === "87_95_allowed"),
				"maker_obs_strict",
			),
			summarizeSlice(
				`${key}:87_95_touch`,
				rows.filter((r) => priceBand(r.pObs) === "87_95_allowed"),
				"maker_obs_touch",
			),
			summarizeSlice(
				`${key}:87_95_taker`,
				rows.filter((r) => priceBand(r.pObs) === "87_95_allowed"),
				"taker_diag",
			),
			summarizeSlice(
				`${key}:96_100_banned`,
				rows.filter((r) => priceBand(r.pObs) === "96_100_banned"),
				"maker_obs_strict",
			),
		];
	}

	const s3Summary: Record<string, SliceStats[]> = {};
	for (const [key, rows] of Object.entries(s3Grid)) {
		s3Summary[key] = [
			summarizeSlice(
				`${key}:under_85_strict`,
				rows.filter((r) => r.pObs < 0.85),
				"maker_obs_strict",
			),
			summarizeSlice(
				`${key}:85_95_strict`,
				rows.filter((r) => r.pObs >= 0.85 && r.pObs <= 0.95),
				"maker_obs_strict",
			),
			summarizeSlice(
				`${key}:85_95_touch`,
				rows.filter((r) => r.pObs >= 0.85 && r.pObs <= 0.95),
				"maker_obs_touch",
			),
			summarizeSlice(
				`${key}:85_95_taker`,
				rows.filter((r) => r.pObs >= 0.85 && r.pObs <= 0.95),
				"taker_diag",
			),
			summarizeSlice(
				`${key}:96_100_banned`,
				rows.filter((r) => priceBand(r.pObs) === "96_100_banned"),
				"maker_obs_strict",
			),
		];
	}

	const s4Summary: Record<string, SliceStats[]> = {};
	for (const [ek, rows] of Object.entries(s4Trades)) {
		s4Summary[ek] = [
			summarizeSlice(`S4_${ek}:strict`, rows, "maker_obs_strict"),
			summarizeSlice(`S4_${ek}:touch`, rows, "maker_obs_touch"),
			summarizeSlice(`S4_${ek}:m1c_strict`, rows, "maker_m1c_strict"),
			summarizeSlice(`S4_${ek}:taker`, rows, "taker_diag"),
		];
	}

	// S5 negative control: dedupe per (strategyFamily, eventSlug, bracket) across S1/S2/S3 in [0.96, 1.00]
	const s5Pool: TradeObs[] = [
		...s1All,
		...(s2Grid.H15_D1C2F_M1 ?? []),
		...(s3Grid.H15_D1C2F ?? []),
	].filter((r) => r.pObs >= 0.96);
	const s5Summary = execModes.map((m) =>
		summarizeSlice(`S5_96_100_banned:${m}`, s5Pool, m),
	);

	const continuousPostLock = evaluateContinuousPostLock({
		chronoEvents,
		timelineBySlug,
		finalHighBySlug,
		priceByToken,
		execModes,
	});

	const prototypePlannerBacktest = evaluatePrototypePlannerBacktest({
		chronoEvents,
		timelineBySlug,
		priceByToken,
	});

	// Total configs tested for multiple-testing discipline
	const totalConfigsTested =
		1 +
		Object.keys(s2Grid).length +
		Object.keys(s3Grid).length +
		(opts.skipS4 ? 0 : s4Edges.length) +
		5 + // continuous S1, S2 H14/H15, S3 H14/H15
		7; // prototypePlannerBacktest scenarios

	const report = {
		generatedAt: new Date().toISOString(),
		pubLagMs: opts.pubLagMs,
		skipS4: opts.skipS4,
		totalConfigsTested,
		dataset: {
			resolvedEvents: parsedEvents.length,
			skippedNoIemEvents,
			skippedAnomaliesCount: skippedAnomalies.length,
			skippedAnomalies,
			uniqueStations: icaoEntries.length,
			priceResolutionByCityDay: resCounts,
			priceTokenErrors: priceErrors,
			minDayEndIso:
				chronoEvents.length > 0
					? new Date(chronoEvents[0]?.dayEndUtcMs ?? 0).toISOString()
					: null,
			maxDayEndIso:
				chronoEvents.length > 0
					? new Date(
							chronoEvents[chronoEvents.length - 1]?.dayEndUtcMs ?? 0,
						).toISOString()
					: null,
		},
		iemVerification: {
			matched,
			evaluated: evaluatedIem,
			missingIem,
			matchRate: Number(matchRate.toFixed(4)),
			mismatches,
			rawMismatches: mismatches,
			routineCadence: {
				matched: routineMatched,
				evaluated: routineEvaluated,
				matchRate: Number(routineMatchRate.toFixed(4)),
				mismatches: routineMismatches,
			},
			iemErrors,
		},
		s1EliminatedNo: {
			byExecMode: s1Summary,
			byResolutionStrict: s1ByRes,
			byRegionStrict: s1ByRegion,
		},
		s2PostPeakAboveNo: s2Summary,
		s3PostPeakWinnerYes: s3Summary,
		s4DiurnalUnder85: {
			skipped: opts.skipS4,
			brier: {
				n: brierCount,
				model:
					brierCount > 0
						? Number((brierModelSum / brierCount).toFixed(5))
						: null,
				market:
					brierCount > 0
						? Number((brierMarketSum / brierCount).toFixed(5))
						: null,
				byHour: Object.fromEntries(
					Object.entries(brierByHour).map(([h, v]) => [
						h,
						{
							n: v.n,
							model: Number((v.m / v.n).toFixed(5)),
							market: Number((v.k / v.n).toFixed(5)),
						},
					]),
				),
			},
			byEdge: s4Summary,
		},
		s5NegativeControl96To100: s5Summary,
		continuousPostLock,
		prototypePlannerBacktest,
	};

	mkdirSync(path.dirname(opts.outPath), { recursive: true });
	writeFileSync(opts.outPath, JSON.stringify(report, null, 2), "utf8");
	printBacktestSummary(report);
	console.log(`[backtest] Saved full report to ${opts.outPath}`);
}

function fmtRow(s: SliceStats): string {
	return (
		`  ${s.label.padEnd(32)} sig=${String(s.nSignals).padStart(4)} fill=${String(s.nFills).padStart(4)}` +
		` (${(s.fillRate * 100).toFixed(1).padStart(4)}%) ev=${String(s.nEvents).padStart(3)}` +
		` win=${(s.winRate * 100).toFixed(1).padStart(5)}% roi=${s.roiPct >= 0 ? "+" : ""}${s.roiPct.toFixed(2).padStart(6)}%` +
		` t=${s.eventClusteredT.toFixed(2).padStart(6)} exB3=${s.exBest3Net.toFixed(2).padStart(6)}` +
		` H1=${s.h1RoiPct.toFixed(2).padStart(6)}% H2=${s.h2RoiPct.toFixed(2).padStart(6)}%` +
		` up=${s.nUpsets}`
	);
}

function printBacktestSummary(report: {
	pubLagMs: number;
	totalConfigsTested: number;
	dataset: {
		resolvedEvents: number;
		skippedAnomaliesCount: number;
		uniqueStations: number;
		priceResolutionByCityDay: Record<string, number>;
		minDayEndIso: string | null;
		maxDayEndIso: string | null;
	};
	iemVerification: {
		matched: number;
		evaluated: number;
		missingIem: number;
		matchRate: number;
		mismatches: Array<unknown>;
		routineCadence?: {
			matched: number;
			evaluated: number;
			matchRate: number;
			mismatches: Array<unknown>;
		};
	};
	s1EliminatedNo: { byExecMode: Record<string, SliceStats[]> };
	s2PostPeakAboveNo: Record<string, SliceStats[]>;
	s3PostPeakWinnerYes: Record<string, SliceStats[]>;
	s4DiurnalUnder85: {
		skipped?: boolean;
		brier: { n: number; model: number | null; market: number | null };
		byEdge: Record<string, SliceStats[]>;
	};
	s5NegativeControl96To100: SliceStats[];
	continuousPostLock?: ReturnType<typeof evaluateContinuousPostLock>;
	prototypePlannerBacktest?: ReturnType<
		typeof evaluatePrototypePlannerBacktest
	>;
}) {
	console.log("\n==========================================");
	console.log(
		`BACKTEST SUMMARY (pubLagMs=${report.pubLagMs}, N_configs=${report.totalConfigsTested})`,
	);
	console.log(
		`Events=${report.dataset.resolvedEvents} (${report.dataset.minDayEndIso?.slice(0, 10)}..${report.dataset.maxDayEndIso?.slice(0, 10)}), stations=${report.dataset.uniqueStations}, anomalies=${report.dataset.skippedAnomaliesCount}, res=${JSON.stringify(report.dataset.priceResolutionByCityDay)}`,
	);
	console.log(
		`IEM vs Gamma: ${report.iemVerification.matched}/${report.iemVerification.evaluated} (${(report.iemVerification.matchRate * 100).toFixed(2)}%), missing=${report.iemVerification.missingIem}, mismatches=${report.iemVerification.mismatches.length}`,
	);
	console.log("\n--- S1_eliminated_no (maker_obs_strict) ---");
	for (const r of report.s1EliminatedNo.byExecMode.maker_obs_strict ?? []) {
		console.log(fmtRow(r));
	}
	console.log("\n--- S1_eliminated_no (maker_obs_touch) ---");
	for (const r of report.s1EliminatedNo.byExecMode.maker_obs_touch ?? []) {
		console.log(fmtRow(r));
	}
	console.log("\n--- S1_eliminated_no (taker_diag) ---");
	for (const r of report.s1EliminatedNo.byExecMode.taker_diag ?? []) {
		console.log(fmtRow(r));
	}
	console.log(
		"\n--- S2_post_peak_above_no (H15_D1C2F_M1, H14_D1C2F_M1, H16_D2C3F_M1) ---",
	);
	for (const k of [
		"H14_D1C2F_M1",
		"H15_D1C2F_M1",
		"H15_D2C3F_M1",
		"H16_D2C3F_M1",
	]) {
		for (const r of report.s2PostPeakAboveNo[k] ?? []) console.log(fmtRow(r));
	}
	console.log(
		"\n--- S3_post_peak_winner_yes (H14_D1C2F, H15_D1C2F, H16_D2C3F) ---",
	);
	for (const k of ["H14_D1C2F", "H15_D1C2F", "H16_D2C3F"]) {
		for (const r of report.s3PostPeakWinnerYes[k] ?? []) console.log(fmtRow(r));
	}
	if (report.s4DiurnalUnder85.skipped) {
		console.log("\n--- S4_intraday_diurnal_under85 (skipped) ---");
	} else {
		console.log(
			`\n--- S4_intraday_diurnal_under85 (Brier n=${report.s4DiurnalUnder85.brier.n}: model=${report.s4DiurnalUnder85.brier.model} vs market=${report.s4DiurnalUnder85.brier.market}) ---`,
		);
		for (const rows of Object.values(report.s4DiurnalUnder85.byEdge)) {
			for (const r of rows) console.log(fmtRow(r));
		}
	}
	console.log("\n--- S5_negative_control_96_100 ---");
	for (const r of report.s5NegativeControl96To100) console.log(fmtRow(r));

	if (report.continuousPostLock) {
		const c = report.continuousPostLock;
		const printCont = (
			label: string,
			block: { byExecMode: SliceStats[] } | undefined,
		) => {
			if (!block) return;
			console.log(`\n--- ${label} ---`);
			for (const r of block.byExecMode) console.log(fmtRow(r));
		};
		printCont("CONT S1 87_95", c.s1EliminatedNoCont["87_95"]);
		printCont("CONT S1 96_100_banned", c.s1EliminatedNoCont["96_100_banned"]);
		printCont(
			"CONT S2 H14_D1C2F_M1 87_95",
			c.s2PostPeakAboveNoCont.H14_D1C2F_M1["87_95"],
		);
		printCont(
			"CONT S2 H15_D1C2F_M1 87_95",
			c.s2PostPeakAboveNoCont.H15_D1C2F_M1["87_95"],
		);
		printCont(
			"CONT S3 H14_D1C2F 85_95",
			c.s3PostPeakWinnerYesCont.H14_D1C2F["85_95"],
		);
		printCont(
			"CONT S3 H15_D1C2F 85_95",
			c.s3PostPeakWinnerYesCont.H15_D1C2F["85_95"],
		);
		printCont("COMBINED_S1_S2_S3 87_95", c.combinedS1S2S3_87_95);
		printCont("COMBINED_S1_S2_S3 85_95", c.combinedS1S2S3_85_95);
	}

	if (report.prototypePlannerBacktest) {
		console.log("\n--- PROTOTYPE PLANNER BACKTEST (planMetarLockOrders) ---");
		for (const r of Object.values(report.prototypePlannerBacktest)) {
			console.log(
				`  ${r.label.padEnd(28)} plan=${String(r.nPlanned).padStart(3)} fill=${String(r.nFills).padStart(3)} ev=${String(r.nEvents).padStart(3)} win=${(r.winRate * 100).toFixed(1).padStart(5)}% roi=${r.roiPct >= 0 ? "+" : ""}${r.roiPct.toFixed(2).padStart(6)}% t=${r.eventClusteredT.toFixed(2).padStart(6)} exB3=${r.exBest3Net.toFixed(2).padStart(6)} exB5=${r.exBest5Net.toFixed(2).padStart(6)} up=${r.nUpsets} p0=${(r.zeroEdgeZeroUpsetProb * 100).toFixed(1)}%`,
			);
		}
	}
}

// ---------------------------------------------------------------------------
// Live Shadow mode
// ---------------------------------------------------------------------------

interface AwcMetarItem {
	icaoId?: string;
	obsTime?: number;
	receiptTime?: string;
	temp?: number;
	metarType?: string;
	rawOb?: string;
}

interface ClobBookLevel {
	price: string;
	size: string;
}

interface ClobBookResp {
	bids?: ClobBookLevel[];
	asks?: ClobBookLevel[];
	tick_size?: string;
	min_order_size?: string;
}

function parseTgftpMetar(text: string, icao: string): RawMetarRecord | null {
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length < 2) return null;
	const dtMatch = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})/.exec(
		lines[0] ?? "",
	);
	if (!dtMatch) return null;
	const obsMs = Date.UTC(
		Number(dtMatch[1]),
		Number(dtMatch[2]) - 1,
		Number(dtMatch[3]),
		Number(dtMatch[4]),
		Number(dtMatch[5]),
	);
	const rawOb = lines[1] ?? "";
	const metarType = /^\s*SPECI\b/i.test(rawOb) ? "SPECI" : "METAR";
	return {
		icaoId: icao,
		obsTime: Math.floor(obsMs / 1_000),
		temp: null,
		metarType,
		rawOb,
	};
}

async function fetchLiveMetars(
	icaos: readonly string[],
	cacheDir: string,
): Promise<{
	byIcao: Map<string, RawMetarRecord[]>;
	awcLatenciesSec: number[];
	awcOkStations: number;
	tgftpFallbackStations: number;
	failedStations: string[];
}> {
	const byIcao = new Map<string, RawMetarRecord[]>();
	const awcLatenciesSec: number[] = [];
	const awcOk = new Set<string>();

	const chunks: string[][] = [];
	for (let i = 0; i < icaos.length; i += AWC_CHUNK_SIZE) {
		chunks.push(icaos.slice(i, i + AWC_CHUNK_SIZE));
	}

	await mapConcurrent(chunks, 2, async (chunk) => {
		const url = `${AWC_BASE}?ids=${encodeURIComponent(chunk.join(","))}&format=json&hours=30`;
		try {
			const raw = await fetchTextCached(url, {
				cacheDir,
				ttlMs: 0,
				ext: "json",
				accept: "application/json",
				timeoutMs: 12_000,
				maxRetries: 1,
			});
			const items = JSON.parse(raw) as unknown;
			if (!Array.isArray(items)) return;
			for (const entry of items) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as AwcMetarItem;
				const id = rec.icaoId?.trim().toUpperCase();
				if (!id || !chunk.includes(id)) continue;
				const list = byIcao.get(id) ?? [];
				list.push({
					icaoId: id,
					obsTime: rec.obsTime ?? null,
					temp: rec.temp ?? null,
					metarType: rec.metarType ?? null,
					rawOb: rec.rawOb ?? null,
				});
				byIcao.set(id, list);
				awcOk.add(id);
				if (rec.receiptTime && typeof rec.obsTime === "number") {
					const receiptMs = Date.parse(rec.receiptTime);
					if (Number.isFinite(receiptMs)) {
						awcLatenciesSec.push((receiptMs - rec.obsTime * 1_000) / 1_000);
					}
				}
			}
		} catch {
			// Fall through to TGFTP per missing station
		}
	});

	const missing = icaos.filter((id) => !awcOk.has(id));
	let tgftpFallbackStations = 0;
	const failedStations: string[] = [];
	await mapConcurrent(missing, 4, async (icao) => {
		try {
			const text = await fetchTextCached(`${TGFTP_BASE}/${icao}.TXT`, {
				cacheDir,
				ttlMs: 0,
				ext: "txt",
				accept: "text/plain",
				timeoutMs: 8_000,
				maxRetries: 1,
			});
			const parsed = parseTgftpMetar(text, icao);
			if (parsed) {
				byIcao.set(icao, [parsed]);
				tgftpFallbackStations += 1;
			} else {
				failedStations.push(icao);
			}
		} catch {
			failedStations.push(icao);
		}
	});

	return {
		byIcao,
		awcLatenciesSec,
		awcOkStations: awcOk.size,
		tgftpFallbackStations,
		failedStations,
	};
}

function summarizeBook(book: ClobBookResp | null) {
	if (!book) {
		return {
			bestBid: null,
			bestAsk: null,
			spreadCents: null,
			bidQueueAheadSh: 0,
			bidDepth2cSh: 0,
			askTopSh: 0,
			tickSize: null,
			minOrderSize: null,
		};
	}
	const bids = (book.bids ?? [])
		.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
		.filter(
			(l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0,
		)
		.sort((a, b) => b.price - a.price);
	const asks = (book.asks ?? [])
		.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
		.filter(
			(l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0,
		)
		.sort((a, b) => a.price - b.price);
	const bestBid = bids[0]?.price ?? null;
	const bestAsk = asks[0]?.price ?? null;
	const bidQueueAheadSh =
		bestBid !== null
			? bids
					.filter((l) => Math.abs(l.price - bestBid) < 1e-6)
					.reduce((s, l) => s + l.size, 0)
			: 0;
	const bidDepth2cSh =
		bestBid !== null
			? bids
					.filter((l) => bestBid - l.price <= 0.02 + 1e-6)
					.reduce((s, l) => s + l.size, 0)
			: 0;
	const askTopSh =
		bestAsk !== null
			? asks
					.filter((l) => Math.abs(l.price - bestAsk) < 1e-6)
					.reduce((s, l) => s + l.size, 0)
			: 0;
	return {
		bestBid,
		bestAsk,
		spreadCents:
			bestBid !== null && bestAsk !== null
				? Number(((bestAsk - bestBid) * 100).toFixed(2))
				: null,
		bidQueueAheadSh: Number(bidQueueAheadSh.toFixed(2)),
		bidDepth2cSh: Number(bidDepth2cSh.toFixed(2)),
		askTopSh: Number(askTopSh.toFixed(2)),
		tickSize: book.tick_size ? Number(book.tick_size) : null,
		minOrderSize: book.min_order_size ? Number(book.min_order_size) : null,
	};
}

async function probeDualSourceLatency(
	icaos: readonly string[],
	cacheDir: string,
) {
	const us = icaos.filter((id) => /^K[A-Z]{3}$/.test(id));
	const eu = icaos.filter((id) => /^[EL][A-Z]{3}$/.test(id));
	const picked: string[] = [];
	for (const id of [...us.slice(0, 6), ...eu.slice(0, 6)]) {
		if (!picked.includes(id)) picked.push(id);
	}
	for (const id of icaos) {
		if (picked.length >= 12) break;
		if (!picked.includes(id)) picked.push(id);
	}

	const probeNowMs = Date.now();
	const rows = await mapConcurrent(picked, 4, async (icao) => {
		const [awcRes, tgftpRes] = await Promise.allSettled([
			fetchTextCached(
				`${AWC_BASE}?ids=${encodeURIComponent(icao)}&format=json&hours=6`,
				{
					cacheDir,
					ttlMs: 0,
					ext: "json",
					accept: "application/json",
					timeoutMs: 10_000,
					maxRetries: 1,
				},
			),
			fetchTextCached(`${TGFTP_BASE}/${icao}.TXT`, {
				cacheDir,
				ttlMs: 0,
				ext: "txt",
				accept: "text/plain",
				timeoutMs: 8_000,
				maxRetries: 1,
			}),
		]);

		let awcObsMs: number | null = null;
		let awcReceiptLagSec: number | null = null;
		let awcErr: string | null = null;
		if (awcRes.status === "fulfilled") {
			try {
				const parsed = JSON.parse(awcRes.value) as unknown;
				if (Array.isArray(parsed)) {
					let best: AwcMetarItem | null = null;
					for (const item of parsed) {
						if (!item || typeof item !== "object") continue;
						const rec = item as AwcMetarItem;
						if (
							typeof rec.obsTime !== "number" ||
							!Number.isFinite(rec.obsTime)
						) {
							continue;
						}
						if (!best || rec.obsTime > (best.obsTime ?? 0)) best = rec;
					}
					if (best && typeof best.obsTime === "number") {
						awcObsMs = best.obsTime * 1_000;
						if (best.receiptTime) {
							const receiptMs = Date.parse(best.receiptTime);
							if (Number.isFinite(receiptMs)) {
								awcReceiptLagSec = Number(
									((receiptMs - awcObsMs) / 1_000).toFixed(1),
								);
							}
						}
					}
				}
			} catch (err) {
				awcErr = err instanceof Error ? err.message : String(err);
			}
		} else {
			awcErr =
				awcRes.reason instanceof Error
					? awcRes.reason.message
					: String(awcRes.reason);
		}

		let tgftpObsMs: number | null = null;
		let tgftpErr: string | null = null;
		if (tgftpRes.status === "fulfilled") {
			const rec = parseTgftpMetar(tgftpRes.value, icao);
			if (rec && typeof rec.obsTime === "number") {
				tgftpObsMs = rec.obsTime * 1_000;
			} else {
				tgftpErr = "unparseable_tgftp";
			}
		} else {
			tgftpErr =
				tgftpRes.reason instanceof Error
					? tgftpRes.reason.message
					: String(tgftpRes.reason);
		}

		const awcAgeSec =
			awcObsMs !== null
				? Number(((probeNowMs - awcObsMs) / 1_000).toFixed(1))
				: null;
		const tgftpAgeSec =
			tgftpObsMs !== null
				? Number(((probeNowMs - tgftpObsMs) / 1_000).toFixed(1))
				: null;
		const tgftpLeadSec =
			tgftpObsMs !== null && awcObsMs !== null
				? Number(((tgftpObsMs - awcObsMs) / 1_000).toFixed(1))
				: null;

		return {
			icao,
			region: /^K[A-Z]{3}$/.test(icao)
				? "US"
				: /^[EL][A-Z]{3}$/.test(icao)
					? "EU"
					: "OTHER",
			awcLatestObsIso:
				awcObsMs !== null ? new Date(awcObsMs).toISOString() : null,
			tgftpLatestObsIso:
				tgftpObsMs !== null ? new Date(tgftpObsMs).toISOString() : null,
			awcAgeSec,
			tgftpAgeSec,
			awcReceiptLagSec,
			tgftpLeadSec,
			awcErr,
			tgftpErr,
		};
	});

	const leads = rows
		.map((r) => r.tgftpLeadSec)
		.filter((v): v is number => v !== null);
	return {
		probedAt: new Date(probeNowMs).toISOString(),
		stationsProbed: rows.length,
		bothOk: rows.filter((r) => r.tgftpLeadSec !== null).length,
		tgftpAheadCount: leads.filter((v) => v > 0).length,
		awcAheadCount: leads.filter((v) => v < 0).length,
		tiedCount: leads.filter((v) => v === 0).length,
		maxTgftpLeadSec: leads.length > 0 ? Math.max(...leads) : null,
		minTgftpLeadSec: leads.length > 0 ? Math.min(...leads) : null,
		rows,
	};
}

async function runShadow(opts: {
	cycles: number;
	intervalSec: number;
	cacheDir: string;
	outPath: string;
}) {
	const cycleReports: Array<Record<string, unknown>> = [];

	for (let cycle = 1; cycle <= opts.cycles; cycle++) {
		const nowMs = Date.now();
		const minIso = new Date(nowMs - 24 * 3_600_000).toISOString();
		const maxIso = new Date(nowMs + 72 * 3_600_000).toISOString();
		const events: ParsedEvent[] = [];
		for (let offset = 0; offset <= 150; offset += 50) {
			const url = `${GAMMA_BASE}/events?active=true&closed=false&tag_slug=weather&limit=50&offset=${offset}&end_date_min=${encodeURIComponent(minIso)}&end_date_max=${encodeURIComponent(maxIso)}`;
			const page = await fetchJsonCached<GammaEvent[]>(url, {
				cacheDir: opts.cacheDir,
				ttlMs: 0,
			});
			if (!Array.isArray(page) || page.length === 0) break;
			for (const ev of page) {
				const pe = parseEvent(ev, false);
				if (pe) events.push(pe);
			}
			if (page.length < 50) break;
		}
		const uniqueIcaos = [...new Set(events.map((e) => e.icao))].sort();
		console.log(
			`[shadow cycle ${cycle}/${opts.cycles}] Found ${events.length} active AWC highest-temp events across ${uniqueIcaos.length} stations.`,
		);

		const [liveMetars, dualSourceProbe] = await Promise.all([
			fetchLiveMetars(uniqueIcaos, opts.cacheDir),
			probeDualSourceLatency(uniqueIcaos, opts.cacheDir),
		]);
		const latSorted = [...liveMetars.awcLatenciesSec].sort((a, b) => a - b);
		const p50Lat =
			latSorted.length > 0
				? Number(
						(latSorted[Math.floor(latSorted.length * 0.5)] ?? 0).toFixed(1),
					)
				: null;
		const p95Lat =
			latSorted.length > 0
				? Number(
						(latSorted[Math.floor(latSorted.length * 0.95)] ?? 0).toFixed(1),
					)
				: null;

		const candidates: Array<{
			ev: ParsedEvent;
			b: ParsedBracket;
			signal: string;
			cp: MetarCheckpoint;
			lockActivatedAtMs: number;
			lockInvalidated: boolean;
		}> = [];
		const todayCandidates80to96: Array<{
			ev: ParsedEvent;
			b: ParsedBracket;
			signal: string;
			targetSide: "YES" | "NO";
			gammaPrice: number;
			hoursToEnd: number;
			cp: MetarCheckpoint | null;
		}> = [];

		for (const ev of events) {
			const recs = liveMetars.byIcao.get(ev.icao) ?? [];
			const tl = reduceRoutineMetarTimeline({
				records: recs,
				dayStartUtcMs: ev.dayStartUtcMs,
				dayEndUtcMs: ev.dayEndUtcMs,
				unit: ev.unit,
				icao: ev.icao,
				pubLagMs: 0,
			});
			const cp = tl[tl.length - 1] ?? null;
			const minDrop = ev.unit === "C" ? 1 : 2;
			const postPeakCooling =
				cp !== null &&
				cp.localHour !== null &&
				cp.localHour >= 14 &&
				cp.hoursSinceHigh >= 1.5 &&
				cp.tempDropFromHigh >= minDrop;
			const msToEnd = ev.dayEndUtcMs - nowMs;
			const isTodayExpiring = msToEnd > 0 && msToEnd <= 16 * 3_600_000;

			for (const b of ev.brackets) {
				if (!b.acceptingOrders || b.closed) continue;
				let signal = "none";
				if (cp) {
					if (
						b.bounds.maxInclusive !== null &&
						cp.observedHigh > b.bounds.maxInclusive
					) {
						signal = "S1_eliminated_no";
					} else if (
						postPeakCooling &&
						b.bounds.minInclusive !== null &&
						b.bounds.minInclusive >= cp.observedHigh + 1
					) {
						signal = "S2_post_peak_above_no";
					} else if (
						postPeakCooling &&
						bracketContains(b.bounds, cp.observedHigh)
					) {
						signal = "S3_post_peak_winner_yes";
					}
				}
				const hasBookPrice =
					(b.bestBid !== null && b.bestBid >= 0.01 && b.bestBid <= 0.99) ||
					(b.bestAsk !== null && b.bestAsk >= 0.01 && b.bestAsk <= 0.99);
				if (cp && signal !== "none" && hasBookPrice) {
					let lockActivatedAtMs = cp.atMs;
					let lockInvalidated = false;
					if (signal === "S1_eliminated_no" && b.bounds.maxInclusive !== null) {
						const firstElim = tl.find(
							(c) =>
								c.routineObsCount >= 1 &&
								c.observedHigh > (b.bounds.maxInclusive as number),
						);
						if (firstElim) lockActivatedAtMs = firstElim.atMs;
					} else {
						for (let k = tl.length - 1; k >= 0; k--) {
							const item = tl[k] as MetarCheckpoint;
							const locked =
								item.localHour !== null &&
								item.localHour >= 14 &&
								item.hoursSinceHigh >= 1.5 &&
								item.tempDropFromHigh >= minDrop;
							if (locked) lockActivatedAtMs = item.atMs;
							else break;
						}
						lockInvalidated = !postPeakCooling;
					}
					candidates.push({
						ev,
						b,
						signal,
						cp,
						lockActivatedAtMs,
						lockInvalidated,
					});
				}

				if (isTodayExpiring) {
					const yesRef = b.bestBid ?? b.bestAsk;
					const noRef =
						b.bestAsk !== null
							? 1 - b.bestAsk
							: b.bestBid !== null
								? 1 - b.bestBid
								: null;
					let pickedSide: "YES" | "NO" | null = null;
					let pickedPrice: number | null = null;
					if (yesRef !== null && yesRef >= 0.8 && yesRef <= 0.96) {
						pickedSide = "YES";
						pickedPrice = yesRef;
					} else if (noRef !== null && noRef >= 0.8 && noRef <= 0.96) {
						pickedSide = "NO";
						pickedPrice = noRef;
					}
					if (pickedSide !== null && pickedPrice !== null) {
						todayCandidates80to96.push({
							ev,
							b,
							signal,
							targetSide: pickedSide,
							gammaPrice: Number(pickedPrice.toFixed(4)),
							hoursToEnd: Number((msToEnd / 3_600_000).toFixed(2)),
							cp,
						});
					}
				}
			}
		}

		// Cache books per token within this cycle to avoid duplicate fetches.
		const bookCache = new Map<string, ReturnType<typeof summarizeBook>>();
		const fetchBookOnce = async (tokenId: string) => {
			const cached = bookCache.get(tokenId);
			if (cached) return cached;
			try {
				const raw = await fetchTextCached(
					`${CLOB_BASE}/book?token_id=${encodeURIComponent(tokenId)}`,
					{
						cacheDir: opts.cacheDir,
						ttlMs: 0,
						ext: "json",
						accept: "application/json",
						timeoutMs: 8_000,
						maxRetries: 1,
					},
				);
				const summary = summarizeBook(JSON.parse(raw) as ClobBookResp);
				bookCache.set(tokenId, summary);
				return summary;
			} catch {
				const empty = summarizeBook(null);
				bookCache.set(tokenId, empty);
				return empty;
			}
		};

		// Cap live CLOB `/book` fetches to keep rate safe while prioritizing tradeable brackets.
		const targetCandidates = candidates
			.sort((a, b) => b.b.volume24hr - a.b.volume24hr)
			.slice(0, 60);
		console.log(
			`[shadow cycle ${cycle}] Querying live CLOB L2 books for ${targetCandidates.length}/${candidates.length} signaled active brackets...`,
		);

		const previewReasonCounts: Partial<Record<MetarLockReason, number>> = {};
		const previewPlannedOrders: Array<Record<string, unknown>> = [];
		const previewRefusals: Array<Record<string, unknown>> = [];

		const snapshots = await mapConcurrent(
			targetCandidates,
			DEFAULT_CONCURRENCY,
			async ({ ev, b, signal, cp, lockActivatedAtMs, lockInvalidated }) => {
				const [yesBook, noBook] = await Promise.all([
					fetchBookOnce(b.yesTokenId),
					fetchBookOnce(b.noTokenId),
				]);
				const targetSide = signal === "S3_post_peak_winner_yes" ? "YES" : "NO";
				const targetBook = targetSide === "YES" ? yesBook : noBook;
				const band =
					targetBook.bestBid !== null
						? priceBand(targetBook.bestBid)
						: "no_bid";
				const effectiveSignal =
					targetBook.bestBid !== null && targetBook.bestBid >= 0.96
						? `${signal}:BANNED_96_100`
						: signal;
				const planNowMs = Date.now();
				const yesTop =
					yesBook.bestBid !== null && yesBook.bestAsk !== null
						? {
								bestBid: yesBook.bestBid,
								bestAsk: yesBook.bestAsk,
								bidQueueAheadSh: yesBook.bidQueueAheadSh,
							}
						: null;
				const noTop =
					noBook.bestBid !== null && noBook.bestAsk !== null
						? {
								bestBid: noBook.bestBid,
								bestAsk: noBook.bestAsk,
								bidQueueAheadSh: noBook.bidQueueAheadSh,
							}
						: null;
				const previewPlan = planMetarLockOrders({
					input: {
						conditionId: b.conditionId,
						eventSlug: ev.slug,
						bracketLabel: b.groupItemTitle || b.question,
						unit: ev.unit,
						bracketMinInclusive: b.bounds.minInclusive,
						bracketMaxInclusive: b.bounds.maxInclusive,
						yesTokenId: b.yesTokenId,
						noTokenId: b.noTokenId,
						tickSize: targetBook.tickSize ?? 0.01,
						minOrderShares: 5,
						acceptingOrders: b.acceptingOrders && !b.closed,
						pendingReview:
							b.umaResolutionStatus?.toLowerCase() === "disputed" ? true : null,
						yesBook: yesTop,
						noBook: noTop,
						bookObservedAtMs: planNowMs,
						metar: {
							icao: ev.icao,
							metarType: "METAR",
							observedHigh: cp.observedHigh,
							latestTemp: cp.latestTemp,
							observedHighAtMs: cp.observedHighAtMs,
							lockActivatedAtMs,
							lockInvalidated,
							localHour: cp.localHour,
							routineObsCount: cp.routineObsCount,
							observedAtMs: cp.obsMs,
						},
						heldCostUsdc: 0,
						alreadyEntered: false,
						openOrders: [],
						nowMs: planNowMs,
						dayEndUtcMs: ev.dayEndUtcMs,
					},
					config: DEFAULT_METAR_LOCK_CONFIG,
				});
				previewReasonCounts[previewPlan.reason] =
					(previewReasonCounts[previewPlan.reason] ?? 0) + 1;
				if (previewPlan.status === "ready" && previewPlan.orders.length > 0) {
					previewPlannedOrders.push({
						eventSlug: ev.slug,
						icao: ev.icao,
						bracket: b.groupItemTitle || b.question,
						signalKind: previewPlan.signalKind,
						order: previewPlan.orders[0],
					});
				} else {
					previewRefusals.push({
						eventSlug: ev.slug,
						icao: ev.icao,
						bracket: b.groupItemTitle || b.question,
						signalKind: previewPlan.signalKind,
						reason: previewPlan.reason,
						diagnostics: previewPlan.diagnostics,
					});
				}
				return {
					eventSlug: ev.slug,
					icao: ev.icao,
					unit: ev.unit,
					bracket: b.groupItemTitle || b.question,
					signal: effectiveSignal,
					targetSide,
					band,
					volume24hr: Number(b.volume24hr.toFixed(2)),
					clobRewardsCount: b.clobRewardsCount,
					umaResolutionStatus: b.umaResolutionStatus,
					metar: {
						observedHigh: cp.observedHigh,
						latestTemp: cp.latestTemp,
						tempDrop: cp.tempDropFromHigh,
						hoursSinceHigh: Number(cp.hoursSinceHigh.toFixed(2)),
						localHour:
							cp.localHour !== null ? Number(cp.localHour.toFixed(2)) : null,
					},
					targetBook,
					plannerPreview: {
						status: previewPlan.status,
						reason: previewPlan.reason,
						signalKind: previewPlan.signalKind,
					},
				};
			},
		);

		// Broader today-expiring [0.80, 0.96] L2 book queue & capacity sample
		const targetToday = todayCandidates80to96
			.sort((a, b) => b.b.volume24hr - a.b.volume24hr)
			.slice(0, 60);
		console.log(
			`[shadow cycle ${cycle}] Querying live CLOB L2 books for ${targetToday.length}/${todayCandidates80to96.length} today-expiring [0.80, 0.96] brackets...`,
		);
		const todayBookSnapshots = await mapConcurrent(
			targetToday,
			DEFAULT_CONCURRENCY,
			async (item) => {
				const tokenId =
					item.targetSide === "YES" ? item.b.yesTokenId : item.b.noTokenId;
				const targetBook = await fetchBookOnce(tokenId);
				const topBidNotionalUsd =
					targetBook.bestBid !== null
						? Number(
								(targetBook.bestBid * targetBook.bidQueueAheadSh).toFixed(2),
							)
						: 0;
				const depth2cNotionalUsd =
					targetBook.bestBid !== null
						? Number((targetBook.bestBid * targetBook.bidDepth2cSh).toFixed(2))
						: 0;
				return {
					eventSlug: item.ev.slug,
					icao: item.ev.icao,
					unit: item.ev.unit,
					bracket: item.b.groupItemTitle || item.b.question,
					hoursToEnd: item.hoursToEnd,
					signal: item.signal,
					targetSide: item.targetSide,
					gammaPrice: item.gammaPrice,
					band:
						targetBook.bestBid !== null
							? priceBand(targetBook.bestBid)
							: "no_bid",
					volume24hr: Number(item.b.volume24hr.toFixed(2)),
					clobRewardsCount: item.b.clobRewardsCount,
					umaResolutionStatus: item.b.umaResolutionStatus,
					topBidNotionalUsd,
					depth2cNotionalUsd,
					targetBook,
				};
			},
		);

		const todaySpreadVals = todayBookSnapshots
			.map((s) => s.targetBook.spreadCents)
			.filter((v): v is number => v !== null)
			.sort((a, b) => a - b);
		const todayQueueVals = todayBookSnapshots
			.map((s) => s.targetBook.bidQueueAheadSh)
			.sort((a, b) => a - b);
		const todayIn80to96 = todayBookSnapshots.filter(
			(s) =>
				s.targetBook.bestBid !== null &&
				s.targetBook.bestBid >= 0.8 &&
				s.targetBook.bestBid <= 0.96,
		);
		const todayIn87to95 = todayBookSnapshots.filter(
			(s) => s.band === "87_95_allowed",
		);
		const todayTopBidUsdTotal = todayBookSnapshots.reduce(
			(sum, s) => sum + s.topBidNotionalUsd,
			0,
		);
		const todayDepth2cUsdTotal = todayBookSnapshots.reduce(
			(sum, s) => sum + s.depth2cNotionalUsd,
			0,
		);

		const allowed87to95 = snapshots.filter(
			(s) => s.band === "87_95_allowed" && s.targetBook.bestBid !== null,
		);
		const banned96to100 = snapshots.filter((s) => s.band === "96_100_banned");
		const totalBidNotional87to95Usd = allowed87to95.reduce(
			(sum, s) =>
				sum + (s.targetBook.bestBid ?? 0) * s.targetBook.bidQueueAheadSh,
			0,
		);

		const cSummary = {
			cycle,
			observedAt: new Date(nowMs).toISOString(),
			activeEvents: events.length,
			uniqueStations: uniqueIcaos.length,
			metarFeedHealth: {
				awcOkStations: liveMetars.awcOkStations,
				tgftpFallbackStations: liveMetars.tgftpFallbackStations,
				failedStations: liveMetars.failedStations,
				awcLatencyObsCount: latSorted.length,
				awcLatencyP50Sec: p50Lat,
				awcLatencyP95Sec: p95Lat,
			},
			dualSourceLatencyProbe: dualSourceProbe,
			totalSignaledWithPrice: candidates.length,
			sampledBooks: snapshots.length,
			bandCounts: snapshots.reduce(
				(acc, s) => {
					acc[s.band] = (acc[s.band] ?? 0) + 1;
					return acc;
				},
				{} as Record<string, number>,
			),
			allowed87to95Count: allowed87to95.length,
			banned96to100Count: banned96to100.length,
			allowed87to95TopBidNotionalUsd: Number(
				totalBidNotional87to95Usd.toFixed(2),
			),
			snapshots,
			livePaperPreview: {
				config: DEFAULT_METAR_LOCK_CONFIG,
				evaluatedBrackets: snapshots.length,
				reasonCounts: previewReasonCounts,
				plannedOrders: previewPlannedOrders,
				refusals: previewRefusals,
			},
			todayExpiring80to96: {
				totalMatchingGamma: todayCandidates80to96.length,
				sampledBooks: todayBookSnapshots.length,
				clobBidIn80to96Count: todayIn80to96.length,
				clobBidIn87to95Count: todayIn87to95.length,
				totalTopBidNotionalUsd: Number(todayTopBidUsdTotal.toFixed(2)),
				totalDepth2cNotionalUsd: Number(todayDepth2cUsdTotal.toFixed(2)),
				medianSpreadCents:
					todaySpreadVals.length > 0
						? todaySpreadVals[Math.floor(todaySpreadVals.length / 2)]
						: null,
				medianBidQueueAheadSh:
					todayQueueVals.length > 0
						? todayQueueVals[Math.floor(todayQueueVals.length / 2)]
						: null,
				p75BidQueueAheadSh:
					todayQueueVals.length > 0
						? todayQueueVals[Math.floor(todayQueueVals.length * 0.75)]
						: null,
				snapshots: todayBookSnapshots,
			},
		};
		cycleReports.push(cSummary);
		console.log(
			`[shadow cycle ${cycle}] AWC ok=${liveMetars.awcOkStations}/${uniqueIcaos.length} (p50=${p50Lat}s, p95=${p95Lat}s), TGFTP=${liveMetars.tgftpFallbackStations}, dualProbe=${dualSourceProbe.bothOk}/${dualSourceProbe.stationsProbed} (tgftpAhead=${dualSourceProbe.tgftpAheadCount}, awcAhead=${dualSourceProbe.awcAheadCount}, tied=${dualSourceProbe.tiedCount}), today80-96=${todayBookSnapshots.length} ($${todayTopBidUsdTotal.toFixed(2)} topBid, $${todayDepth2cUsdTotal.toFixed(2)} depth2c, medSpread=${cSummary.todayExpiring80to96.medianSpreadCents}c, medQ=${cSummary.todayExpiring80to96.medianBidQueueAheadSh}sh)`,
		);
		console.log(
			`[live-paper-preview cycle ${cycle}] evaluated=${snapshots.length} planned=${previewPlannedOrders.length} reasons=${JSON.stringify(previewReasonCounts)}`,
		);
		for (const s of allowed87to95.slice(0, 10)) {
			console.log(
				`  [87-95c] ${s.icao} ${s.bracket} ${s.signal} ${s.targetSide} bid=${s.targetBook.bestBid} ask=${s.targetBook.bestAsk} q=${s.targetBook.bidQueueAheadSh}sh depth2c=${s.targetBook.bidDepth2cSh}sh vol24=$${s.volume24hr}`,
			);
		}

		if (cycle < opts.cycles && opts.intervalSec > 0) {
			await sleep(opts.intervalSec * 1_000);
		}
	}

	mkdirSync(path.dirname(opts.outPath), { recursive: true });
	writeFileSync(
		opts.outPath,
		JSON.stringify(
			{ generatedAt: new Date().toISOString(), cycles: cycleReports },
			null,
			2,
		),
		"utf8",
	);
	console.log(`[shadow] Saved full report to ${opts.outPath}`);
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

function getFlag(args: readonly string[], name: string): string | null {
	const idx = args.indexOf(name);
	if (idx < 0 || idx + 1 >= args.length) return null;
	return args[idx + 1] ?? null;
}

async function main() {
	const args = process.argv.slice(2);
	const mode = getFlag(args, "--mode") ?? "backtest";
	const cacheDir = getFlag(args, "--cache-dir") ?? DEFAULT_CACHE_DIR;

	if (mode === "backtest") {
		const maxEvents = Number(getFlag(args, "--max-events") ?? 220);
		const pubLagMs = Number(getFlag(args, "--pub-lag-ms") ?? 300_000);
		const skipS4 = args.includes("--skip-s4");
		const outPath =
			getFlag(args, "--out") ??
			".context/tmp/metar-weather-5047/backtest-report.json";
		if (!Number.isFinite(maxEvents) || maxEvents < 1 || maxEvents > 1000) {
			throw new Error(`Invalid --max-events: ${maxEvents}`);
		}
		if (!Number.isFinite(pubLagMs) || pubLagMs < 0 || pubLagMs > 3_600_000) {
			throw new Error(`Invalid --pub-lag-ms: ${pubLagMs}`);
		}
		await runBacktest({
			maxEvents: Math.floor(maxEvents),
			pubLagMs: Math.floor(pubLagMs),
			skipS4,
			cacheDir,
			outPath,
		});
		return;
	}

	if (mode === "shadow") {
		const cycles = Number(getFlag(args, "--cycles") ?? 2);
		const intervalSec = Number(getFlag(args, "--interval-sec") ?? 45);
		const outPath =
			getFlag(args, "--out") ??
			".context/tmp/metar-weather-5047/shadow-report.json";
		if (!Number.isFinite(cycles) || cycles < 1 || cycles > 100) {
			throw new Error(`Invalid --cycles: ${cycles}`);
		}
		if (
			!Number.isFinite(intervalSec) ||
			intervalSec < 0 ||
			intervalSec > 3600
		) {
			throw new Error(`Invalid --interval-sec: ${intervalSec}`);
		}
		await runShadow({
			cycles: Math.floor(cycles),
			intervalSec: Math.floor(intervalSec),
			cacheDir,
			outPath,
		});
		return;
	}

	throw new Error(`Unknown --mode: ${mode} (expected backtest | shadow)`);
}

if (
	import.meta.url === `file://${process.argv[1]}` ||
	process.argv[1]?.endsWith("weather-metar-research.ts")
) {
	main().catch((err) => {
		console.error(err);
		process.exitCode = 1;
	});
}
