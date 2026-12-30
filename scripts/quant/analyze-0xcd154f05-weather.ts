// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: scripts/quant/analyze-0xcd154f05-weather.ts
 * Purpose: Hosted EU poly-sandbox forensic analyzer for global weather maker 0xcd154f05.
 *   Reconciles full-book positions against /v2/user-pnl, splits daily-high vs daily-low,
 *   price bands, bracket spread, geography, monthly cooling, and evaluates unbiased
 *   stratified + top-PnL fills against strictly causal IEM/AWC METAR timestamps.
 * Scope: Standalone read-only CLI under scripts/quant/ importing only safe node:* builtins
 *   and ./polymarket-research-lib (<=65,536 B for inline poly-sandbox execution).
 * Invariants:
 *   - Anchors PnL on /v2/user-pnl; checks all 4 accounting identities.
 *   - Never double-adds entry_fees_usdc on CLOSED rows.
 *   - Strict PIT causality: obsMs + pubLagMs <= fillTsMs (0m and 5m lag).
 *   - Unknown ICAOs fail closed (localHour = null). Always UNPROVEN / BLOCK RELEASE.
 * Links: https://poly.cognidao.org/knowledge/trader-beefslayer,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */
// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	DEFAULT_CACHE_ROOT,
	HostLimiter,
	logNon404,
	mean,
	parseCliFlag,
	saveJson,
} from "./polymarket-research-lib";

export const DEFAULT_TARGET_WALLET =
	"0xcd154f053a291f46e550d5fbcd4cfa7ddbc4b352";

const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const IEM_BASE = "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py";
const AWC_BASE = "https://aviationweather.gov/api/data/metar";
const UA = "CogniPoly-Research/1.0";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const RES_OFF_MS = 3 * HOUR_MS;
const MIN_DAY_MS = 22 * HOUR_MS;
const MAX_DAY_MS = 26 * HOUR_MS;
const GLITCH_DC = 50;

export type TempContractKind =
	| "daily_high"
	| "daily_low"
	| "other_weather"
	| "non_weather";
export type WeatherUnit = "C" | "F";
export type BracketKind = "below" | "range" | "exact" | "above";
export type PriceBand = "<15c" | "15-50c" | "50-85c" | "85-96c" | "96-100c";
export type TimingBucket =
	| "D-2_plus"
	| "D-1"
	| "D0_pre_extremum"
	| "D0_post_extremum_lt90m"
	| "D0_post_extremum_ge90m"
	| "D+1_post_dayEnd"
	| "unmapped_or_no_metar";
export type LocalHourBin =
	| "00-06"
	| "06-12"
	| "12-15"
	| "15-18"
	| "18-24"
	| "outside_D0"
	| "unmapped";
export type EdgeArchetype =
	| "POST_PEAK_METAR_CONFIRMATION"
	| "PRE_PEAK_SYNOPTIC_NWP"
	| "TWO_SIDED_BRACKET_SPREAD_MM"
	| "HYBRID_NWP_PLUS_POST_PEAK";

// Compact timezone table (all 61 parser ICAOs + expanded global Polymarket weather airports)
const TZ_RAW =
	"America/New_York=KATL KBOS KLGA KMCO KMIA KNYC KPHL KJFK KEWR KIAD KDCA KCLT KCLE KPIT KCMH KTPA KFLL KPBI KRSW KRDU KCHS KSAV;America/Chicago=KAUS KDAL KDFW KHOU KMEM KMSP KORD KBNA KSAT KMKE KSTL KMCI KMSY;America/Denver=KDEN KSLC KABQ;America/Phoenix=KPHX KTUS;America/Los_Angeles=KLAS KLAX KSEA KSFO KPDX KSAN KSMF;America/Detroit=KDTW;America/Indiana/Indianapolis=KIND;America/Toronto=CYYZ CYUL;America/Vancouver=CYVR;America/Edmonton=CYYC;America/Mexico_City=MMMX;America/Panama=MPMG;America/Bogota=SKBO;America/Santiago=SCEL;America/Lima=SPJC;America/Guayaquil=SEGU;America/Argentina/Buenos_Aires=SAEZ;America/Sao_Paulo=SBGR;Europe/London=EGLC EGLL;Europe/Dublin=EIDW;Europe/Lisbon=LPPT;Europe/Madrid=LEMD;Europe/Paris=LFPB LFPG;Europe/Amsterdam=EHAM;Europe/Brussels=EBBR;Europe/Berlin=EDDM EDDF;Europe/Zurich=LSZH;Europe/Vienna=LOWW;Europe/Rome=LIMC LIRF;Europe/Warsaw=EPWA;Europe/Copenhagen=EKCH;Europe/Stockholm=ESSA;Europe/Oslo=ENGM;Europe/Helsinki=EFHK;Europe/Athens=LGAV;Europe/Istanbul=LTAC LTFM;Europe/Moscow=UUWW;Africa/Johannesburg=FACT;Asia/Jerusalem=LLBG;Asia/Riyadh=OEJN;Asia/Dubai=OMDB;Asia/Karachi=OPKC;Asia/Kolkata=VILK VIDP VABB VOBL;Asia/Bangkok=VTBS;Asia/Kuala_Lumpur=WMKK;Asia/Singapore=WSSS;Asia/Jakarta=WIII;Asia/Manila=RPLL;Asia/Hong_Kong=VHHH;Asia/Taipei=RCSS;Asia/Shanghai=ZBAA ZGGG ZGSZ ZHHH ZSPD ZSQD ZUCK ZUUU;Asia/Tokyo=RJTT RJBB;Asia/Seoul=RKPK RKSI;Australia/Sydney=YSSY;Australia/Melbourne=YMML;Pacific/Auckland=NZWN";

export const VERIFIED_ICAO_TIMEZONES: Readonly<Record<string, string>> =
	(() => {
		const out: Record<string, string> = {};
		for (const seg of TZ_RAW.split(";")) {
			const [tz, list] = seg.split("=");
			if (!tz || !list) continue;
			for (const code of list.split(" ")) out[code] = tz;
		}
		return out;
	})();

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const fin = Number.isFinite;
const UNK_M = "unmapped_or_no_metar";
const num = (v: unknown): number => {
	const x = typeof v === "number" ? v : Number(v);
	return fin(x) ? x : 0;
};
const sleep = (ms: number): Promise<void> =>
	new Promise((res) => setTimeout(res, ms));

const LOW_TEMP_RE =
	/\b(?:lowest|minimum|min|coldest)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:low|min(?:imum)?)\s+temp(?:erature)?\b|\blow\s+temp(?:erature)?\b/i;
const HIGH_TEMP_RE =
	/\b(?:highest|maximum|max)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:high|max(?:imum)?)\s+temp(?:erature)?\b/i;
const HIGH_WORD_RE = /\b(?:highest|maximum|max|high)\b/i;
const LOW_WORD_RE = /\b(?:lowest|minimum|min|coldest|low)\b/i;
const OTHER_WEATHER_RE =
	/\b(?:weather|rainfall|rain|snow(?:ed|ing|fall)?|precipitation|hurricane|tornado|celsius|fahrenheit|temperature|°\s*[cf])\b/i;

export function classifyTempContract(text: string): TempContractKind {
	const norm = (text ?? "")
		.toLowerCase()
		.replace(/['’]+/g, "")
		.replace(/[-_]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!norm) return "non_weather";
	const hasLowPhrase = LOW_TEMP_RE.test(norm);
	const hasHighPhrase = HIGH_TEMP_RE.test(norm);
	const mentionsTemp = /\btemp(?:erature)?\b/.test(norm);
	const hasLow = hasLowPhrase || (mentionsTemp && LOW_WORD_RE.test(norm));
	const hasHigh = hasHighPhrase || (mentionsTemp && HIGH_WORD_RE.test(norm));
	if (hasLow && hasHigh) return "other_weather";
	if (hasLow) return "daily_low";
	if (hasHigh) return "daily_high";
	if (OTHER_WEATHER_RE.test(norm)) return "other_weather";
	return "non_weather";
}

export interface ParsedBracket {
	unit: WeatherUnit;
	kind: BracketKind;
	minInclusive: number | null;
	maxInclusive: number | null;
	center: number;
}

const BETWEEN_RE =
	/\bbetween\s+(-?\d+)(?:\s*°?\s*([CF]))?\s+and\s+(-?\d+)\s*°?\s*([CF])\b/i;
const RANGE_RE =
	/(-?\d+)(?:\s*°?\s*([CF]))?\s*(?:to|–|-)\s*(-?\d+)\s*°?\s*([CF])\b/i;
const STRICT_BELOW_RE = /\b(?:below|under)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const INC_BELOW_RE = /(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:below|less|lower))\b/i;
const INC_ABOVE_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:higher|above|more)|\+)|\bat\s+least\s+(-?\d+)\s*°?\s*([CF])\b/i;
const STRICT_ABOVE_RE =
	/\b(?:above|over|higher\s+than)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const EXACT_RE =
	/^\s*(-?\d+)\s*°?\s*([CF])\s*$|(?:\bbe\s+)(-?\d+)\s*°?\s*([CF])\b/i;

export function parseBracketBounds(rawText: string): ParsedBracket | null {
	const text = (rawText ?? "").replace(/[−–—]/g, "-").trim();
	if (!text) return null;
	const rm = BETWEEN_RE.exec(text) ?? RANGE_RE.exec(text);
	if (rm) {
		const lo = Number(rm[1]);
		const u1 = rm[2]?.toUpperCase() as WeatherUnit | undefined;
		const hi = Number(rm[3]);
		const u2 = rm[4]?.toUpperCase() as WeatherUnit;
		if ((u1 && u1 !== u2) || !fin(lo) || !fin(hi) || lo > hi) return null;
		return {
			unit: u2,
			kind: "range",
			minInclusive: lo,
			maxInclusive: hi,
			center: (lo + hi) / 2,
		};
	}
	const sb = STRICT_BELOW_RE.exec(text);
	if (sb && fin(Number(sb[1]))) {
		const v = Number(sb[1]) - 1;
		return {
			unit: sb[2]?.toUpperCase() as WeatherUnit,
			kind: "below",
			minInclusive: null,
			maxInclusive: v,
			center: v,
		};
	}
	const ib = INC_BELOW_RE.exec(text);
	if (ib && fin(Number(ib[1]))) {
		const v = Number(ib[1]);
		return {
			unit: ib[2]?.toUpperCase() as WeatherUnit,
			kind: "below",
			minInclusive: null,
			maxInclusive: v,
			center: v,
		};
	}
	const ia = INC_ABOVE_RE.exec(text);
	if (ia) {
		const v = Number(ia[1] ?? ia[3]);
		const u = (ia[2] ?? ia[4])?.toUpperCase() as WeatherUnit | undefined;
		if (!fin(v) || !u) return null;
		return {
			unit: u,
			kind: "above",
			minInclusive: v,
			maxInclusive: null,
			center: v,
		};
	}
	const sa = STRICT_ABOVE_RE.exec(text);
	if (sa && fin(Number(sa[1]))) {
		const v = Number(sa[1]) + 1;
		return {
			unit: sa[2]?.toUpperCase() as WeatherUnit,
			kind: "above",
			minInclusive: v,
			maxInclusive: null,
			center: v,
		};
	}
	const ex = EXACT_RE.exec(text);
	if (ex) {
		const v = Number(ex[1] ?? ex[3]);
		const u = (ex[2] ?? ex[4])?.toUpperCase() as WeatherUnit | undefined;
		if (!fin(v) || !u) return null;
		return {
			unit: u,
			kind: "exact",
			minInclusive: v,
			maxInclusive: v,
			center: v,
		};
	}
	return null;
}

const FMT_CACHE = new Map<string, Intl.DateTimeFormat>();
function getParts(utcMs: number, tz: string) {
	try {
		let fmt = FMT_CACHE.get(tz);
		if (!fmt) {
			fmt = new Intl.DateTimeFormat("en-CA", {
				timeZone: tz,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			});
			FMT_CACHE.set(tz, fmt);
		}
		const m: Record<string, number> = {};
		for (const p of fmt.formatToParts(new Date(utcMs))) {
			if (p.type !== "literal") m[p.type] = Number(p.value);
		}
		if (
			m.year === undefined ||
			m.month === undefined ||
			m.day === undefined ||
			m.hour === undefined ||
			m.minute === undefined ||
			m.second === undefined
		)
			return null;
		return {
			year: m.year,
			month: m.month,
			day: m.day,
			hour: m.hour === 24 ? 0 : m.hour,
			minute: m.minute,
			second: m.second,
		};
	} catch {
		return null;
	}
}

export function getLocalHour(utcMs: number, icao: string): number | null {
	if (!fin(utcMs)) return null;
	const key = icao.trim().toUpperCase();
	if (!Object.hasOwn(VERIFIED_ICAO_TIMEZONES, key)) return null;
	const tz = VERIFIED_ICAO_TIMEZONES[key];
	if (!tz) return null;
	const p = getParts(utcMs, tz);
	return p ? p.hour + p.minute / 60 + p.second / 3600 : null;
}

function resolveMidnightUtc(
	year: number,
	month: number,
	day: number,
	tz: string,
): number | null {
	const target = Date.UTC(year, month - 1, day, 0, 0, 0);
	let cand = target;
	for (let i = 0; i < 3; i += 1) {
		const p = getParts(cand, tz);
		if (!p) return null;
		const next =
			target -
			(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - cand);
		if (next === cand) break;
		cand = next;
	}
	const v = getParts(cand, tz);
	return v &&
		v.year === year &&
		v.month === month &&
		v.day === day &&
		v.hour === 0 &&
		v.minute === 0
		? cand
		: null;
}

export interface MetarDayWindow {
	icao: string;
	dayStartUtcMs: number;
	dayEndUtcMs: number;
	timezoneVerified: boolean;
}

const MO_NAMES =
	"january,february,march,april,may,june,july,august,september,october,november,december".split(
		",",
	);
const MO_IDX: Record<string, number> = Object.fromEntries(
	MO_NAMES.map((n, i) => [n, i + 1]),
);
const WU_RE =
	/^\/history\/daily\/(?:[^/]+\/)*?([A-Za-z]{4})(?:\/date\/(\d{4})-(\d{2})-(\d{2}))?\/?$/i;
const SLUG_DT_RE =
	/-on-(january|february|march|april|may|june|july|august|september|october|november|december)-(\d{1,2})(?:-(\d{4}))?(?:$|-)/i;

export function parseMetarResolutionSource(
	resolutionSource?: string | null,
	slug?: string | null,
	endDate?: string | null,
): MetarDayWindow | null {
	const raw = resolutionSource?.trim();
	if (!raw) return null;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "https:") return null;
	const host = url.hostname.toLowerCase();
	if (
		(host === "aviationweather.gov" || host === "www.aviationweather.gov") &&
		url.pathname === "/api/data/metar"
	) {
		const icao = (url.searchParams.get("ids") ?? "").trim().toUpperCase();
		if (!/^[A-Z]{4}$/.test(icao)) return null;
		const dateMs = Date.parse((url.searchParams.get("date") ?? "").trim());
		if (!fin(dateMs)) return null;
		const dayEndUtcMs = dateMs - RES_OFF_MS;
		const tz = Object.hasOwn(VERIFIED_ICAO_TIMEZONES, icao)
			? VERIFIED_ICAO_TIMEZONES[icao]
			: undefined;
		let dayStartUtcMs = dayEndUtcMs - DAY_MS;
		if (tz) {
			const ep = getParts(dayEndUtcMs, tz);
			if (ep && ep.hour === 0 && ep.minute === 0 && ep.second === 0) {
				const prev = new Date(Date.UTC(ep.year, ep.month - 1, ep.day - 1));
				const st = resolveMidnightUtc(
					prev.getUTCFullYear(),
					prev.getUTCMonth() + 1,
					prev.getUTCDate(),
					tz,
				);
				if (
					st !== null &&
					dayEndUtcMs - st >= MIN_DAY_MS &&
					dayEndUtcMs - st <= MAX_DAY_MS
				)
					dayStartUtcMs = st;
			}
		}
		return { icao, dayStartUtcMs, dayEndUtcMs, timezoneVerified: Boolean(tz) };
	}
	if (host === "wunderground.com" || host === "www.wunderground.com") {
		const m = WU_RE.exec(url.pathname);
		if (!m?.[1]) return null;
		const icao = m[1].toUpperCase();
		let y = 0;
		let mo = 0;
		let d = 0;
		const endIso = /^(\d{4})-(\d{2})-(\d{2})/.exec((endDate ?? "").trim());
		if (m[2] && m[3] && m[4]) {
			y = Number(m[2]);
			mo = Number(m[3]);
			d = Number(m[4]);
		} else {
			const sm = SLUG_DT_RE.exec(slug ?? "");
			if (sm?.[1] && sm[2]) {
				mo = MO_IDX[sm[1].toLowerCase()] ?? 0;
				d = Number(sm[2]);
				y = sm[3] ? Number(sm[3]) : endIso ? Number(endIso[1]) : 2026;
			} else if (endIso) {
				y = Number(endIso[1]);
				mo = Number(endIso[2]);
				d = Number(endIso[3]);
			}
		}
		if (y < 2020 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
		const tz = Object.hasOwn(VERIFIED_ICAO_TIMEZONES, icao)
			? VERIFIED_ICAO_TIMEZONES[icao]
			: undefined;
		if (tz) {
			const st = resolveMidnightUtc(y, mo, d, tz);
			const nx = new Date(Date.UTC(y, mo - 1, d + 1));
			const en = resolveMidnightUtc(
				nx.getUTCFullYear(),
				nx.getUTCMonth() + 1,
				nx.getUTCDate(),
				tz,
			);
			if (
				st !== null &&
				en !== null &&
				en - st >= MIN_DAY_MS &&
				en - st <= MAX_DAY_MS
			) {
				return {
					icao,
					dayStartUtcMs: st,
					dayEndUtcMs: en,
					timezoneVerified: true,
				};
			}
		}
		const st = Date.UTC(y, mo - 1, d);
		return {
			icao,
			dayStartUtcMs: st,
			dayEndUtcMs: st + DAY_MS,
			timezoneVerified: false,
		};
	}
	return null;
}

export interface MetarObsPoint {
	obsMs: number;
	tenthsC: number;
	isSpeci: boolean;
	rawOb?: string | null;
}

const RMK_SPLIT_RE = /\bRMK\b/i;
const T_GROUP_RE = /\bT([01])(\d{3})\d{4}\b/;
const BODY_TEMP_RE = /(?:^|\s)(M?\d{2})\/(?:M?\d{2}|\/\/)(?=\s|$)/;
const SPECI_RE = /^\s*SPECI\b/i;

export function parseMetarTempTenthsC(
	rawOb?: string | null,
	tempFallback?: number | null,
): number | null {
	if (rawOb && rawOb.trim().length > 0) {
		const rmkIdx = rawOb.search(RMK_SPLIT_RE);
		const body = rmkIdx >= 0 ? rawOb.slice(0, rmkIdx) : rawOb;
		const rmk = rmkIdx >= 0 ? rawOb.slice(rmkIdx) : "";
		if (rmk) {
			const tm = T_GROUP_RE.exec(rmk);
			if (tm?.[2]) {
				const v = (tm[1] === "1" ? -1 : 1) * Number(tm[2]);
				if (fin(v)) return v === 0 ? 0 : v;
			}
		}
		const bm = BODY_TEMP_RE.exec(body);
		if (bm?.[1]) {
			const tok = bm[1];
			const mag = Number(tok.startsWith("M") ? tok.slice(1) : tok);
			if (fin(mag))
				return mag === 0 ? 0 : (tok.startsWith("M") ? -mag : mag) * 10;
		}
		return null;
	}
	if (typeof tempFallback === "number" && fin(tempFallback)) {
		const t = Math.round(tempFallback * 10);
		return t === 0 ? 0 : t;
	}
	return null;
}

export function roundTenthsToWhole(tenthsC: number, unit: WeatherUnit): number {
	const it = Math.trunc(tenthsC);
	return unit === "C"
		? Math.floor((it + 5) / 10)
		: Math.floor((it * 9 + 1600 + 25) / 50);
}

export function parseIemCsv(csv: string): MetarObsPoint[] {
	const lines = csv.split(/\r?\n/);
	const out: MetarObsPoint[] = [];
	for (let i = 1; i < lines.length; i += 1) {
		const line = lines[i]?.trim();
		if (!line || line.startsWith("#")) continue;
		const c1 = line.indexOf(",");
		const c2 = c1 >= 0 ? line.indexOf(",", c1 + 1) : -1;
		const c3 = c2 >= 0 ? line.indexOf(",", c2 + 1) : -1;
		if (c3 < 0) continue;
		const obsMs = Date.parse(
			`${line
				.slice(c1 + 1, c2)
				.trim()
				.replace(" ", "T")}Z`,
		);
		if (!fin(obsMs) || obsMs <= 0) continue;
		const ts = line.slice(c2 + 1, c3).trim();
		const rawOb = line.slice(c3 + 1).trim();
		const temp = ts && ts !== "M" && fin(Number(ts)) ? Number(ts) : null;
		const tenthsC = parseMetarTempTenthsC(rawOb || null, temp);
		if (tenthsC === null) continue;
		out.push({
			obsMs,
			tenthsC,
			isSpeci: SPECI_RE.test(rawOb),
			rawOb: rawOb || null,
		});
	}
	return out;
}

export function filterStationRoutineObs(
	records: readonly MetarObsPoint[],
): MetarObsPoint[] {
	const nonSpeci = records.filter((r) => !r.isSpeci);
	const seenSec = new Set<number>();
	const minCounts = new Map<number, number>();
	for (const r of nonSpeci) {
		const sec = Math.floor(r.obsMs / 1000);
		if (seenSec.has(sec)) continue;
		seenSec.add(sec);
		const bin = Math.floor((((sec % 3600) + 3600) % 3600) / 60);
		minCounts.set(bin, (minCounts.get(bin) ?? 0) + 1);
	}
	let kept = nonSpeci;
	if (seenSec.size >= 10) {
		const dom = new Set<number>();
		let domCnt = 0;
		for (const [b, c] of minCounts) {
			if (c / seenSec.size >= 0.1) {
				dom.add(b);
				domCnt += c;
			}
		}
		let adj = false;
		for (const b of dom) if (dom.has((b + 1) % 60)) adj = true;
		if (
			dom.size >= 1 &&
			dom.size <= 3 &&
			!adj &&
			domCnt / seenSec.size >= 0.75
		) {
			kept = nonSpeci.filter((r) =>
				dom.has(
					Math.floor(
						(((Math.floor(r.obsMs / 1000) % 3600) + 3600) % 3600) / 60,
					),
				),
			);
		}
	}
	const byObs = new Map<number, MetarObsPoint>();
	for (const r of kept) {
		const prev = byObs.get(r.obsMs);
		if (!prev || r.tenthsC < prev.tenthsC) byObs.set(r.obsMs, r);
	}
	const sorted = [...byObs.values()].sort((a, b) => a.obsMs - b.obsMs);
	const clean: MetarObsPoint[] = [];
	for (let i = 0; i < sorted.length; i += 1) {
		const cur = sorted[i] as MetarObsPoint;
		const prev = sorted[i - 1];
		const next = sorted[i + 1];
		if (
			prev &&
			next &&
			Math.abs(cur.tenthsC - prev.tenthsC) >= GLITCH_DC &&
			Math.abs(cur.tenthsC - next.tenthsC) >= GLITCH_DC &&
			Math.abs(next.tenthsC - prev.tenthsC) < GLITCH_DC
		)
			continue;
		clean.push(cur);
	}
	return clean;
}

export interface StationDayMetarStats {
	routineCount: number;
	observedHighTenthsC: number;
	observedLowTenthsC: number;
	peakObsMs: number;
	peakLocalHour: number | null;
	troughObsMs: number;
	troughLocalHour: number | null;
	inDayObs: readonly MetarObsPoint[];
}

export function computeStationDayMetarStats(
	stationRoutineObs: readonly MetarObsPoint[],
	dayStartUtcMs: number,
	dayEndUtcMs: number,
	icao: string,
): StationDayMetarStats | null {
	const inDay = stationRoutineObs.filter(
		(r) => r.obsMs >= dayStartUtcMs && r.obsMs < dayEndUtcMs,
	);
	if (inDay.length === 0) return null;
	let hi = inDay[0] as MetarObsPoint;
	let lo = inDay[0] as MetarObsPoint;
	for (const r of inDay) {
		if (r.tenthsC > hi.tenthsC) hi = r;
		if (r.tenthsC < lo.tenthsC) lo = r;
	}
	return {
		routineCount: inDay.length,
		observedHighTenthsC: hi.tenthsC,
		observedLowTenthsC: lo.tenthsC,
		peakObsMs: hi.obsMs,
		peakLocalHour: getLocalHour(hi.obsMs, icao),
		troughObsMs: lo.obsMs,
		troughLocalHour: getLocalHour(lo.obsMs, icao),
		inDayObs: inDay,
	};
}

export interface CausalMetarEval {
	timingBucket: TimingBucket;
	localHour: number | null;
	localHourBin: LocalHourBin;
	hoursBeforeDayEnd: number;
	hoursAfterExtremum: number | null;
	eliminatedByMetar: boolean;
	postExtremumDropLock: boolean;
	distFromActualWhole: number | null;
}

export function evaluateCausalMetarAtFill(args: {
	stats: StationDayMetarStats | null;
	fillTsMs: number;
	dayStartUtcMs: number;
	dayEndUtcMs: number;
	pubLagMs: number;
	contractKind: "daily_high" | "daily_low";
	bracket: ParsedBracket | null;
	icao: string;
}): CausalMetarEval {
	const {
		stats,
		fillTsMs,
		dayStartUtcMs,
		dayEndUtcMs,
		pubLagMs,
		contractKind,
		bracket,
		icao,
	} = args;
	const localHour = getLocalHour(fillTsMs, icao);
	const localHourBin: LocalHourBin =
		localHour === null
			? "unmapped"
			: fillTsMs < dayStartUtcMs || fillTsMs >= dayEndUtcMs
				? "outside_D0"
				: localHour < 6
					? "00-06"
					: localHour < 12
						? "06-12"
						: localHour < 15
							? "12-15"
							: localHour < 18
								? "15-18"
								: "18-24";
	const hoursBeforeDayEnd = (dayEndUtcMs - fillTsMs) / HOUR_MS;
	if (!stats) {
		return {
			timingBucket: UNK_M,
			localHour,
			localHourBin,
			hoursBeforeDayEnd,
			hoursAfterExtremum: null,
			eliminatedByMetar: false,
			postExtremumDropLock: false,
			distFromActualWhole: null,
		};
	}
	const extremumMs =
		contractKind === "daily_high" ? stats.peakObsMs : stats.troughObsMs;
	const timingBucket: TimingBucket =
		fillTsMs < dayStartUtcMs - DAY_MS
			? "D-2_plus"
			: fillTsMs < dayStartUtcMs
				? "D-1"
				: fillTsMs >= dayEndUtcMs
					? "D+1_post_dayEnd"
					: fillTsMs < extremumMs + pubLagMs
						? "D0_pre_extremum"
						: fillTsMs - (extremumMs + pubLagMs) < 90 * 60_000
							? "D0_post_extremum_lt90m"
							: "D0_post_extremum_ge90m";
	const distFromActualWhole = bracket
		? bracket.center -
			roundTenthsToWhole(
				contractKind === "daily_high"
					? stats.observedHighTenthsC
					: stats.observedLowTenthsC,
				bracket.unit,
			)
		: null;
	const causal = stats.inDayObs.filter((r) => r.obsMs + pubLagMs <= fillTsMs);
	let eliminatedByMetar = false;
	let postExtremumDropLock = false;
	if (causal.length > 0 && bracket) {
		let cHi = causal[0] as MetarObsPoint;
		let cLo = causal[0] as MetarObsPoint;
		const latest = causal[causal.length - 1] as MetarObsPoint;
		for (const r of causal) {
			if (r.tenthsC > cHi.tenthsC) cHi = r;
			if (r.tenthsC < cLo.tenthsC) cLo = r;
		}
		const cHiW = roundTenthsToWhole(cHi.tenthsC, bracket.unit);
		const cLoW = roundTenthsToWhole(cLo.tenthsC, bracket.unit);
		const latW = roundTenthsToWhole(latest.tenthsC, bracket.unit);
		const minDrop = bracket.unit === "C" ? 1 : 2;
		const inDay = fillTsMs >= dayStartUtcMs && fillTsMs < dayEndUtcMs;
		if (contractKind === "daily_high") {
			eliminatedByMetar =
				bracket.maxInclusive !== null && cHiW > bracket.maxInclusive;
			postExtremumDropLock = Boolean(
				localHour !== null &&
					localHour >= 14 &&
					inDay &&
					(fillTsMs - (cHi.obsMs + pubLagMs)) / HOUR_MS >= 1.5 &&
					cHiW - latW >= minDrop,
			);
		} else {
			eliminatedByMetar =
				bracket.minInclusive !== null && cLoW < bracket.minInclusive;
			postExtremumDropLock = Boolean(
				localHour !== null &&
					localHour >= 9 &&
					inDay &&
					(fillTsMs - (cLo.obsMs + pubLagMs)) / HOUR_MS >= 1.5 &&
					latW - cLoW >= minDrop,
			);
		}
	}
	return {
		timingBucket,
		localHour,
		localHourBin,
		hoursBeforeDayEnd,
		hoursAfterExtremum: (fillTsMs - extremumMs) / HOUR_MS,
		eliminatedByMetar,
		postExtremumDropLock,
		distFromActualWhole,
	};
}

export function toPriceBand(price: number): PriceBand {
	return price < 0.15
		? "<15c"
		: price < 0.5
			? "15-50c"
			: price < 0.85
				? "50-85c"
				: price < 0.96
					? "85-96c"
					: "96-100c";
}

export interface RawTradeFill {
	conditionId: string;
	tokenId: string;
	side: "BUY" | "SELL";
	size: number;
	price: number;
	tsMs: number;
	isMaker: boolean;
}

export interface LotPnlContribution {
	fill: RawTradeFill;
	matchedShares: number;
	pnlUsd: number;
	exitKind: "round_trip" | "settlement";
	holdHours: number | null;
}

export function computeFifoHoldingAndExitStats(
	fills: readonly RawTradeFill[],
	settlePriceByToken: ReadonlyMap<string, number>,
	dayEndUtcMs: number | null,
	closedTimeMs: number | null,
) {
	const byTok = new Map<string, RawTradeFill[]>();
	for (const f of fills) {
		const k = `${f.conditionId}:${f.tokenId}`;
		const arr = byTok.get(k) ?? [];
		arr.push(f);
		byTok.set(k, arr);
	}
	let totalBoughtShares = 0;
	let totalSoldShares = 0;
	let roundTripTradingPnl = 0;
	let holdToSettlementPnl = 0;
	let unmatchedSellShares = 0;
	const roundTripEdgesCents: number[] = [];
	const roundTripHoldHours: number[] = [];
	const settleHoldToDayEndHours: number[] = [];
	const settleHoldToCloseHours: number[] = [];
	const contributions: LotPnlContribution[] = [];
	for (const [key, list] of byTok) {
		list.sort((a, b) => a.tsMs - b.tsMs);
		const settlePx =
			settlePriceByToken.get(key.slice(key.indexOf(":") + 1)) ?? null;
		const lots: Array<{
			rem: number;
			price: number;
			tsMs: number;
			fill: RawTradeFill;
		}> = [];
		for (const f of list) {
			if (f.size <= 0) continue;
			if (f.side === "BUY") {
				totalBoughtShares += f.size;
				lots.push({ rem: f.size, price: f.price, tsMs: f.tsMs, fill: f });
			} else {
				totalSoldShares += f.size;
				let rem = f.size;
				while (rem > 1e-8 && lots.length > 0) {
					const head = lots[0] as (typeof lots)[number];
					const take = Math.min(rem, head.rem);
					const pnl = take * (f.price - head.price);
					const holdH = Math.max(0, (f.tsMs - head.tsMs) / HOUR_MS);
					roundTripTradingPnl += pnl;
					roundTripEdgesCents.push((f.price - head.price) * 100);
					roundTripHoldHours.push(holdH);
					contributions.push({
						fill: head.fill,
						matchedShares: take,
						pnlUsd: pnl,
						exitKind: "round_trip",
						holdHours: holdH,
					});
					head.rem -= take;
					rem -= take;
					if (head.rem <= 1e-8) lots.shift();
				}
				if (rem > 1e-8) unmatchedSellShares += rem;
			}
		}
		if (settlePx !== null) {
			for (const lot of lots) {
				if (lot.rem <= 1e-8) continue;
				const pnl = lot.rem * (settlePx - lot.price);
				holdToSettlementPnl += pnl;
				const hDay =
					dayEndUtcMs !== null ? (dayEndUtcMs - lot.tsMs) / HOUR_MS : null;
				const hCls =
					closedTimeMs !== null ? (closedTimeMs - lot.tsMs) / HOUR_MS : null;
				if (hDay !== null && fin(hDay)) settleHoldToDayEndHours.push(hDay);
				if (hCls !== null && fin(hCls)) settleHoldToCloseHours.push(hCls);
				contributions.push({
					fill: lot.fill,
					matchedShares: lot.rem,
					pnlUsd: pnl,
					exitKind: "settlement",
					holdHours: hDay,
				});
			}
		}
	}
	const sellShareRatio =
		totalBoughtShares > 0
			? Math.min(1, totalSoldShares / totalBoughtShares)
			: 0;
	return {
		totalBoughtShares: r2(totalBoughtShares),
		totalSoldShares: r2(totalSoldShares),
		sellShareRatio: r4(sellShareRatio),
		holdToSettleRatio: r4(1 - sellShareRatio),
		roundTripTradingPnl: r2(roundTripTradingPnl),
		holdToSettlementPnl: r2(holdToSettlementPnl),
		unmatchedSellShares: r2(unmatchedSellShares),
		roundTripEdgesCents,
		roundTripHoldHours,
		settleHoldToDayEndHours,
		settleHoldToCloseHours,
		contributions,
	};
}

export function classifyEdgeArchetype(input: {
	prePeakPnlUsd: number;
	postPeakPnlUsd: number;
	prePeakNotionalUsd: number;
	postPeakNotionalUsd: number;
	roundTripTradingPnlUsd: number;
	holdToSettlementPnlUsd: number;
	sellShareRatio: number;
	highPricePostPeakSharePct: number;
}) {
	const totDir = input.prePeakPnlUsd + input.postPeakPnlUsd;
	const absDir = Math.abs(input.prePeakPnlUsd) + Math.abs(input.postPeakPnlUsd);
	const postPeakShare =
		totDir > 0 && input.prePeakPnlUsd >= 0 && input.postPeakPnlUsd >= 0
			? r2((input.postPeakPnlUsd / totDir) * 100)
			: absDir > 0
				? r2((input.postPeakPnlUsd / absDir) * 100)
				: null;
	const prePeakShare =
		totDir > 0 && input.prePeakPnlUsd >= 0 && input.postPeakPnlUsd >= 0
			? r2((input.prePeakPnlUsd / totDir) * 100)
			: absDir > 0
				? r2((input.prePeakPnlUsd / absDir) * 100)
				: null;
	const totExit = input.roundTripTradingPnlUsd + input.holdToSettlementPnlUsd;
	const rtShare =
		totExit > 0 ? r2((input.roundTripTradingPnlUsd / totExit) * 100) : null;
	const totNot = input.prePeakNotionalUsd + input.postPeakNotionalUsd;
	const postNotPct =
		totNot > 0 ? (input.postPeakNotionalUsd / totNot) * 100 : 0;
	let archetype: EdgeArchetype;
	let peerMatch: string;
	let rationale: string;
	if (
		input.sellShareRatio >= 0.4 &&
		input.roundTripTradingPnlUsd > Math.max(0, input.holdToSettlementPnlUsd)
	) {
		archetype = "TWO_SIDED_BRACKET_SPREAD_MM";
		peerMatch = "multi-bracket passive spread market maker";
		rationale = `SELL ratio ${(input.sellShareRatio * 100).toFixed(1)}%, round-trip PnL $${input.roundTripTradingPnlUsd} > settlement $${input.holdToSettlementPnlUsd}.`;
	} else if (
		(postPeakShare !== null && postPeakShare >= 65) ||
		(postNotPct >= 65 && input.postPeakPnlUsd > input.prePeakPnlUsd)
	) {
		archetype = "POST_PEAK_METAR_CONFIRMATION";
		peerMatch = "BeefSlayer / story.5073 post-observation METAR lock peer";
		rationale = `Post-extremum PnL $${input.postPeakPnlUsd} (${postNotPct.toFixed(1)}% notional, ${input.highPricePostPeakSharePct.toFixed(1)}% of 85c+ post-extremum) vs pre $${input.prePeakPnlUsd}.`;
	} else if (
		(prePeakShare !== null && prePeakShare >= 65) ||
		(postNotPct <= 35 && input.prePeakPnlUsd > input.postPeakPnlUsd)
	) {
		archetype = "PRE_PEAK_SYNOPTIC_NWP";
		peerMatch = "story.5074 weather p*(S_t) synoptic/NWP forecasting peer";
		rationale = `Pre-extremum PnL $${input.prePeakPnlUsd} (${(100 - postNotPct).toFixed(1)}% notional pre-extremum) vs post $${input.postPeakPnlUsd}.`;
	} else {
		archetype = "HYBRID_NWP_PLUS_POST_PEAK";
		peerMatch = "hybrid NWP forecast + post-peak confirmation maker";
		rationale = `Material PnL/volume in both regimes: pre $${input.prePeakPnlUsd} (${(100 - postNotPct).toFixed(1)}%) and post $${input.postPeakPnlUsd} (${postNotPct.toFixed(1)}%).`;
	}
	return {
		archetype,
		postPeakPnlSharePct: postPeakShare,
		prePeakPnlSharePct: prePeakShare,
		roundTripPnlSharePct: rtShare,
		peerMatch,
		rationale,
		transferabilityVerdict: "UNPROVEN" as const,
	};
}

function summarizeDist(values: number[]) {
	if (values.length === 0)
		return { n: 0, p10: null, p50: null, p90: null, mean: null };
	const s = [...values].sort((a, b) => a - b);
	const q = (p: number) =>
		r2(
			s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))] ??
				0,
		);
	return {
		n: s.length,
		p10: q(0.1),
		p50: q(0.5),
		p90: q(0.9),
		mean: r2(mean(s)),
	};
}

interface UserPnlPoint {
	timestamp: number;
	realized_market_pnl?: number | null;
	realized_lp_pnl?: number | null;
	realized_combo_pnl?: number | null;
	realized_pnl?: number | null;
	unrealized_pnl?: number | null;
	maker_rebate?: number | null;
	reward_income?: number | null;
	wallet_income?: number | null;
	position_pnl?: number | null;
	economic_pnl?: number | null;
	trade_pnl?: number | null;
	fees_paid?: number | null;
	volume_usdc?: number | null;
	trade_count?: number | null;
}
interface SlimPos {
	tid: string;
	cid: string;
	eid: string;
	slug: string;
	title: string;
	evTitle: string;
	outcomeIdx: number;
	outcomeLabel: string;
	status: "OPEN" | "REDEEMABLE" | "CLOSED";
	nr: boolean;
	avgPx: number;
	sh: number;
	costUsd: number;
	tp: number;
	rp: number;
	lastTs: number;
	contractKind: TempContractKind;
	bracket: ParsedBracket | null;
}
interface PaginatedV2<T> {
	data?: T[];
	pagination?: { next_cursor?: string | null };
	next_cursor?: string | null;
}
const nextCursorOf = <T>(res: PaginatedV2<T> | null | undefined) => {
	const c = res?.pagination?.next_cursor ?? res?.next_cursor;
	return typeof c === "string" && c.trim().length > 0 ? c.trim() : null;
};
interface TradeRowV2 {
	transaction_hash?: string;
	token_id?: string;
	condition_id?: string;
	side?: string;
	size?: number;
	price?: number;
	timestamp?: number;
}
interface BucketAgg {
	fills: number;
	buyFills: number;
	sellFills: number;
	makerFills: number;
	notionalUsd: number;
	pnlUsd: number;
}
const emptyAgg = (): BucketAgg => ({
	fills: 0,
	buyFills: 0,
	sellFills: 0,
	makerFills: 0,
	notionalUsd: 0,
	pnlUsd: 0,
});
const addFill = (a: BucketAgg, f: RawTradeFill) => {
	a.fills += 1;
	if (f.side === "BUY") a.buyFills += 1;
	else a.sellFills += 1;
	if (f.isMaker) a.makerFills += 1;
	a.notionalUsd += f.size * f.price;
};
const fmtAgg = (a: BucketAgg) => ({
	fills: a.fills,
	buyFills: a.buyFills,
	sellFills: a.sellFills,
	makerPct: a.fills > 0 ? r2((a.makerFills / a.fills) * 100) : 0,
	notionalUsd: r2(a.notionalUsd),
	pnlUsd: r2(a.pnlUsd),
	roiPct: a.notionalUsd > 0 ? r2((a.pnlUsd / a.notionalUsd) * 100) : 0,
});

function analyzeCurve(points: readonly UserPnlPoint[]) {
	const sorted = [...points].sort(
		(a, b) => num(a.timestamp) - num(b.timestamp),
	);
	const last = sorted[sorted.length - 1] ?? ({ timestamp: 0 } as UserPnlPoint);
	const first = sorted[0] ?? last;
	const pos = num(last.position_pnl);
	const rTot = num(last.realized_pnl);
	const unreal = num(last.unrealized_pnl);
	const wInc = num(last.wallet_income);
	const fees = num(last.fees_paid);
	const econ = num(last.economic_pnl);
	const trade = num(last.trade_pnl);
	const vol = num(last.volume_usdc);
	const idR = Math.abs(
		num(last.realized_market_pnl) +
			num(last.realized_lp_pnl) +
			num(last.realized_combo_pnl) -
			rTot,
	);
	const idP = Math.abs(rTot + unreal - pos);
	const idE = Math.abs(pos + wInc - econ);
	const idT = Math.abs(pos - fees - trade);
	const diffs = sorted.slice(1).map((b, i) => ({
		ts: num(b.timestamp),
		d: num(b.position_pnl) - num((sorted[i] as UserPnlPoint).position_pnl),
	}));
	const midTs = (num(first.timestamp) + num(last.timestamp)) / 2;
	const h1 = diffs.filter((x) => x.ts <= midTs).map((x) => x.d);
	const h2 = diffs.filter((x) => x.ts > midTs).map((x) => x.d);
	const sharpe = (arr: number[]) => {
		if (arr.length < 2) return null;
		const m = mean(arr);
		const sd = Math.sqrt(
			arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1),
		);
		return sd > 0 ? r2((m / sd) * Math.sqrt(365)) : null;
	};
	return {
		points: sorted.length,
		firstDate: new Date(num(first.timestamp) * 1000).toISOString().slice(0, 10),
		lastDate: new Date(num(last.timestamp) * 1000).toISOString().slice(0, 10),
		positionPnl: r2(pos),
		realizedPnl: r2(rTot),
		unrealizedPnl: r2(unreal),
		walletIncome: r2(wInc),
		rewardIncome: r2(num(last.reward_income)),
		makerRebate: r2(num(last.maker_rebate)),
		feesPaid: r2(fees),
		economicPnl: r2(econ),
		tradePnl: r2(trade),
		volumeUsdc: r2(vol),
		tradeCount: num(last.trade_count),
		roiOnVolPct: vol > 0 ? r2((pos / vol) * 100) : 0,
		h1Pnl: r2(h1.reduce((a, b) => a + b, 0)),
		h2Pnl: r2(h2.reduce((a, b) => a + b, 0)),
		h1SharpeAnn: sharpe(h1),
		h2SharpeAnn: sharpe(h2),
		identities: {
			realizedSplitErr: r4(idR),
			positionSumErr: r4(idP),
			economicSumErr: r4(idE),
			tradeSumErr: r4(idT),
			allZeroWithinCent:
				idR <= 0.01 && idP <= 0.01 && idE <= 0.01 && idT <= 0.01,
		},
	};
}

function toSlimPos(r: Record<string, unknown>): SlimPos | null {
	const tid = String(r.token_id ?? "");
	const cid = String(r.condition_id ?? "");
	if (!tid || !cid) return null;
	const rawSt = String(r.status ?? "").toUpperCase();
	const status: SlimPos["status"] =
		rawSt === "REDEEMABLE" || r.redeemable === true
			? "REDEEMABLE"
			: rawSt === "OPEN"
				? "OPEN"
				: "CLOSED";
	const avgPx = num(r.avg_price);
	const sh = Math.max(0, num(r.total_size ?? r.current_size));
	const entryCost = num(r.entry_cost_usdc);
	const totalCost = num(r.total_cost_usdc);
	const costUsd =
		status === "CLOSED"
			? entryCost > 0
				? entryCost
				: avgPx * sh
			: totalCost > 0
				? totalCost
				: entryCost > 0
					? entryCost
					: avgPx * sh;
	const rp = num(r.realized_pnl);
	const tp =
		r.total_pnl !== null && r.total_pnl !== undefined
			? num(r.total_pnl)
			: rp + num(r.unrealized_pnl);
	const title = String(r.title ?? "");
	const evTitle = String(r.event_title ?? title);
	const slug = String(r.event_slug ?? r.slug ?? "");
	const lr = r.last_event_at ?? r.timestamp ?? 0;
	const lastTs =
		typeof lr === "number"
			? lr > 1e12
				? lr
				: lr * 1000
			: Date.parse(String(lr)) || 0;
	return {
		tid,
		cid,
		eid: String(r.event_id ?? slug ?? cid),
		slug,
		title,
		evTitle,
		outcomeIdx: num(r.outcome_index),
		outcomeLabel: String(r.outcome ?? ""),
		status,
		nr: Boolean(r.negative_risk),
		avgPx,
		sh,
		costUsd: Math.max(0, costUsd),
		tp,
		rp,
		lastTs,
		contractKind: classifyTempContract(`${evTitle} ${slug} ${title}`),
		bracket: parseBracketBounds(title),
	};
}

async function fetchStatusPositions(
	wallet: string,
	status: "OPEN" | "REDEEMABLE" | "CLOSED",
	sortBy: "REALIZED_PNL" | "TIMESTAMP",
	sortDir: "DESC" | "ASC",
	maxPages: number,
	cacheDir: string,
) {
	const rows: SlimPos[] = [];
	const seen = new Set<string>();
	let cursor: string | null = null;
	let truncated = false;
	for (let p = 0; p < maxPages; p += 1) {
		const params = new URLSearchParams({ user: wallet, status, limit: "1000" });
		if (status === "CLOSED") {
			params.set("sort_by", sortBy);
			params.set("sort_direction", sortDir);
		}
		if (cursor) params.set("cursor", cursor);
		const res = await cachedFetchJson<PaginatedV2<Record<string, unknown>>>(
			`${DATA_API}/v2/positions?${params}`,
			{
				namespace: `pos_${status.toLowerCase()}_${sortDir}`,
				ttlMs: 300_000,
				maxRetries: 4,
				cacheDir,
			},
		);
		const data = Array.isArray(res?.data) ? res.data : [];
		if (data.length === 0) break;
		for (const raw of data) {
			const s = toSlimPos(raw);
			if (s) rows.push(s);
		}
		const nc = nextCursorOf(res);
		if (!nc) break;
		if (seen.has(nc)) {
			truncated = true;
			break;
		}
		seen.add(nc);
		cursor = nc;
		if (p === maxPages - 1) truncated = true;
	}
	return { rows, truncated };
}

async function fetchFullBook(
	wallet: string,
	maxClosedPages: number,
	cacheDir: string,
) {
	const openRes = await fetchStatusPositions(
		wallet,
		"OPEN",
		"TIMESTAMP",
		"DESC",
		60,
		cacheDir,
	);
	const closedDesc = await fetchStatusPositions(
		wallet,
		"CLOSED",
		"REALIZED_PNL",
		"DESC",
		maxClosedPages,
		cacheDir,
	);
	let closedAscRows: SlimPos[] = [];
	let closedOverlapped = !closedDesc.truncated;
	if (closedDesc.truncated) {
		const keys = new Set(closedDesc.rows.map((r) => r.tid));
		const asc = await fetchStatusPositions(
			wallet,
			"CLOSED",
			"REALIZED_PNL",
			"ASC",
			maxClosedPages,
			cacheDir,
		);
		closedAscRows = asc.rows;
		closedOverlapped = asc.rows.some((r) => keys.has(r.tid));
	}
	const redInOpen = openRes.rows.filter(
		(r) => r.status === "REDEEMABLE",
	).length;
	const redRes =
		!openRes.truncated && redInOpen > 0
			? { rows: [] as SlimPos[], truncated: false }
			: await fetchStatusPositions(
					wallet,
					"REDEEMABLE",
					"TIMESTAMP",
					"DESC",
					60,
					cacheDir,
				);
	const pri: Record<SlimPos["status"], number> = {
		REDEEMABLE: 3,
		OPEN: 2,
		CLOSED: 1,
	};
	const map = new Map<string, SlimPos>();
	for (const r of [
		...openRes.rows,
		...redRes.rows,
		...closedDesc.rows,
		...closedAscRows,
	]) {
		const prev = map.get(r.tid);
		if (!prev || pri[r.status] > pri[prev.status]) map.set(r.tid, r);
	}
	const deduped = [...map.values()];
	return {
		deduped,
		sumTotalPnl: r2(deduped.reduce((s, r) => s + r.tp, 0)),
		openCostUsdc: r2(
			deduped
				.filter((r) => r.status === "OPEN")
				.reduce((s, r) => s + r.costUsd, 0),
		),
		negRiskPct:
			deduped.length > 0
				? r2((deduped.filter((r) => r.nr).length / deduped.length) * 100)
				: 0,
		openTruncated: openRes.truncated,
		redeemableTruncated: redRes.truncated,
		closedTruncated: closedDesc.truncated && !closedOverlapped,
	};
}

function buildFullBookStats(deduped: readonly SlimPos[]) {
	type Row = { tokens: number; cost: number; pnl: number; wins: number };
	const bump = (m: Record<string, Row>, k: string, r: SlimPos) => {
		const x = m[k] ?? { tokens: 0, cost: 0, pnl: 0, wins: 0 };
		x.tokens += 1;
		x.cost += r.costUsd;
		x.pnl += r.tp;
		x.wins += r.tp > 0 ? 1 : 0;
		m[k] = x;
	};
	const fmt = (x: Row) => ({
		tokens: x.tokens,
		costUsd: r2(x.cost),
		pnlUsd: r2(x.pnl),
		roiPct: x.cost > 0 ? r2((x.pnl / x.cost) * 100) : 0,
		winRatePct: x.tokens > 0 ? r2((x.wins / x.tokens) * 100) : 0,
	});
	const byKind: Record<string, Row & { events: Set<string> }> = {};
	const byBand: Record<string, Row> = {};
	const bySideBand: Record<string, Row> = {};
	const byKindBand: Record<string, Row> = {};
	const byUnit: Record<
		string,
		{ events: Set<string>; tokens: number; cost: number; pnl: number }
	> = {};
	const byCity = new Map<
		string,
		{ events: Set<string>; cost: number; pnl: number }
	>();
	const byMonth = new Map<
		string,
		{
			events: Set<string>;
			cost: number;
			pnl: number;
			highPnl: number;
			lowPnl: number;
			hiBandCost: number;
			totCost: number;
		}
	>();
	const evCids = new Map<string, Set<string>>();
	const evCC = new Map<string, number[]>();
	const evCF = new Map<string, number[]>();
	const cidOut = new Map<string, Set<number>>();
	for (const r of deduped) {
		const ke = byKind[r.contractKind] ?? {
			events: new Set(),
			tokens: 0,
			cost: 0,
			pnl: 0,
			wins: 0,
		};
		ke.events.add(r.eid);
		ke.tokens += 1;
		ke.cost += r.costUsd;
		ke.pnl += r.tp;
		ke.wins += r.tp > 0 ? 1 : 0;
		byKind[r.contractKind] = ke;
		const band = toPriceBand(r.avgPx);
		const side = /^yes$/i.test(r.outcomeLabel)
			? "YES"
			: /^no$/i.test(r.outcomeLabel)
				? "NO"
				: "UNK";
		bump(byBand, band, r);
		bump(bySideBand, `${side}:${band}`, r);
		bump(byKindBand, `${r.contractKind}:${band}`, r);
		if (r.bracket) {
			const ue = byUnit[r.bracket.unit] ?? {
				events: new Set(),
				tokens: 0,
				cost: 0,
				pnl: 0,
			};
			ue.events.add(r.eid);
			ue.tokens += 1;
			ue.cost += r.costUsd;
			ue.pnl += r.tp;
			byUnit[r.bracket.unit] = ue;
			const tm = r.bracket.unit === "C" ? evCC : evCF;
			const arr = tm.get(r.eid) ?? [];
			arr.push(r.bracket.center);
			tm.set(r.eid, arr);
		}
		const cs = evCids.get(r.eid) ?? new Set<string>();
		cs.add(r.cid);
		evCids.set(r.eid, cs);
		const os = cidOut.get(r.cid) ?? new Set<number>();
		os.add(r.outcomeIdx);
		cidOut.set(r.cid, os);
		const cm = /temperature\s+in\s+([A-Za-z .'-]+?)\s+on\s+/i.exec(
			r.evTitle || r.title,
		);
		const city = cm?.[1]?.trim() ?? "unknown";
		const ce = byCity.get(city) ?? { events: new Set(), cost: 0, pnl: 0 };
		ce.events.add(r.eid);
		ce.cost += r.costUsd;
		ce.pnl += r.tp;
		byCity.set(city, ce);
		if (r.lastTs > 0) {
			const ym = new Date(r.lastTs).toISOString().slice(0, 7);
			const me = byMonth.get(ym) ?? {
				events: new Set(),
				cost: 0,
				pnl: 0,
				highPnl: 0,
				lowPnl: 0,
				hiBandCost: 0,
				totCost: 0,
			};
			me.events.add(r.eid);
			me.cost += r.costUsd;
			me.pnl += r.tp;
			if (r.contractKind === "daily_high") me.highPnl += r.tp;
			else if (r.contractKind === "daily_low") me.lowPnl += r.tp;
			me.totCost += r.costUsd;
			if (r.avgPx >= 0.85) me.hiBandCost += r.costUsd;
			byMonth.set(ym, me);
		}
	}
	const hist: Record<string, number> = {
		"1": 0,
		"2": 0,
		"3": 0,
		"4-6": 0,
		"7+": 0,
	};
	const brCounts: number[] = [];
	for (const s of evCids.values()) {
		const n = s.size;
		brCounts.push(n);
		const k =
			n === 1 ? "1" : n === 2 ? "2" : n === 3 ? "3" : n <= 6 ? "4-6" : "7+";
		hist[k] = (hist[k] ?? 0) + 1;
	}
	const spanOf = (m: Map<string, number[]>) =>
		summarizeDist(
			[...m.values()]
				.filter((a) => a.length >= 2)
				.map((a) => Math.max(...a) - Math.min(...a)),
		);
	let paired = 0;
	for (const s of cidOut.values()) if (s.size >= 2) paired += 1;
	return {
		byContractKind: Object.fromEntries(
			Object.entries(byKind).map(([k, v]) => [
				k,
				{ events: v.events.size, ...fmt(v) },
			]),
		),
		byEntryBand: Object.fromEntries(
			Object.entries(byBand).map(([k, v]) => [k, fmt(v)]),
		),
		bySideAndBand: Object.fromEntries(
			Object.entries(bySideBand).map(([k, v]) => [k, fmt(v)]),
		),
		byKindAndBand: Object.fromEntries(
			Object.entries(byKindBand).map(([k, v]) => [k, fmt(v)]),
		),
		byUnit: Object.fromEntries(
			Object.entries(byUnit).map(([k, v]) => [
				k,
				{
					events: v.events.size,
					tokens: v.tokens,
					costUsd: r2(v.cost),
					pnlUsd: r2(v.pnl),
					roiPct: v.cost > 0 ? r2((v.pnl / v.cost) * 100) : 0,
				},
			]),
		),
		bracketSpread: {
			totalEvents: evCids.size,
			totalConditions: cidOut.size,
			pairedYesNoConditions: paired,
			pairedYesNoPct: cidOut.size > 0 ? r2((paired / cidOut.size) * 100) : 0,
			bracketsPerEventHist: hist,
			bracketsPerEventDist: summarizeDist(brCounts),
			degreeSpanC: spanOf(evCC),
			degreeSpanF: spanOf(evCF),
		},
		topCitiesByAbsPnl: [...byCity.entries()]
			.sort((a, b) => Math.abs(b[1].pnl) - Math.abs(a[1].pnl))
			.slice(0, 15)
			.map(([city, v]) => ({
				city,
				events: v.events.size,
				costUsd: r2(v.cost),
				pnlUsd: r2(v.pnl),
				roiPct: v.cost > 0 ? r2((v.pnl / v.cost) * 100) : 0,
			})),
		monthlyBreakdown: [...byMonth.entries()]
			.sort((a, b) => a[0].localeCompare(b[0]))
			.map(([month, v]) => ({
				month,
				events: v.events.size,
				costUsd: r2(v.cost),
				pnlUsd: r2(v.pnl),
				roiPct: v.cost > 0 ? r2((v.pnl / v.cost) * 100) : 0,
				highPnlUsd: r2(v.highPnl),
				lowPnlUsd: r2(v.lowPnl),
				band85PlusCostPct:
					v.totCost > 0 ? r2((v.hiBandCost / v.totCost) * 100) : 0,
			})),
	};
}

interface EvGroup {
	eid: string;
	slug: string;
	contractKind: "daily_high" | "daily_low";
	cids: string[];
	costUsd: number;
	pnlUsd: number;
	lastTs: number;
}
function selectCohorts(
	deduped: readonly SlimPos[],
	sampleN: number,
	topN: number,
) {
	const map = new Map<string, EvGroup>();
	for (const r of deduped) {
		if (
			r.status === "OPEN" ||
			(r.contractKind !== "daily_high" && r.contractKind !== "daily_low")
		)
			continue;
		const g = map.get(r.eid) ?? {
			eid: r.eid,
			slug: r.slug,
			contractKind: r.contractKind,
			cids: [],
			costUsd: 0,
			pnlUsd: 0,
			lastTs: 0,
		};
		if (!g.cids.includes(r.cid)) g.cids.push(r.cid);
		g.costUsd += r.costUsd;
		g.pnlUsd += r.tp;
		if (r.lastTs > g.lastTs) g.lastTs = r.lastTs;
		map.set(r.eid, g);
	}
	const elig = [...map.values()]
		.filter((g) => g.costUsd >= 5 && g.slug.length > 0 && g.lastTs > 0)
		.sort((a, b) => a.lastTs - b.lastTs || a.eid.localeCompare(b.eid));
	const unbiased =
		elig.length <= sampleN
			? elig
			: Array.from(
					{ length: sampleN },
					(_, i) =>
						elig[
							Math.floor((i * (elig.length - 1)) / Math.max(1, sampleN - 1))
						] as EvGroup,
				);
	const topPnl = [...elig]
		.sort((a, b) => Math.abs(b.pnlUsd) - Math.abs(a.pnlUsd))
		.slice(0, topN);
	return { unbiased, topPnl };
}

interface GammaMktMeta {
	cid: string;
	resSrc: string;
	endDate: string;
	label: string;
	closedTimeMs: number | null;
	settleByToken: Map<string, number>;
}
const jsonArr = (raw: unknown): string[] => {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const p = JSON.parse(raw);
			return Array.isArray(p) ? p.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
};

async function fetchEventGammaMeta(
	ev: EvGroup,
	lim: HostLimiter,
	cacheDir: string,
) {
	const out = new Map<string, GammaMktMeta>();
	const add = (m: Record<string, unknown>, evCt?: unknown, evEd?: unknown) => {
		const cid = String(m.conditionId ?? "").toLowerCase();
		if (!cid) return;
		const toks = jsonArr(m.clobTokenIds);
		const op = jsonArr(m.outcomePrices);
		const settleByToken = new Map<string, number>();
		for (let i = 0; i < toks.length; i += 1) {
			const p = Number(op[i]);
			if (toks[i] && fin(p)) settleByToken.set(toks[i] as string, p);
		}
		const ct =
			evCt ??
			(Array.isArray(m.events) && m.events[0] && typeof m.events[0] === "object"
				? (m.events[0] as Record<string, unknown>).closedTime
				: undefined) ??
			m.closedTime;
		const ctMs = ct ? Date.parse(String(ct)) : Number.NaN;
		out.set(cid, {
			cid,
			resSrc: String(m.resolutionSource ?? ""),
			endDate: String(m.endDate ?? evEd ?? ""),
			label: String(m.groupItemTitle ?? m.question ?? ""),
			closedTimeMs: fin(ctMs) ? ctMs : null,
			settleByToken,
		});
	};
	try {
		const arr = await lim.run(() =>
			cachedFetchJson<Array<Record<string, unknown>>>(
				`${GAMMA_API}/events?slug=${encodeURIComponent(ev.slug)}`,
				{ namespace: "gamma_ev", ttlMs: DAY_MS, maxRetries: 2, cacheDir },
			),
		);
		const f = Array.isArray(arr) ? arr[0] : undefined;
		for (const m of Array.isArray(f?.markets) ? f.markets : [])
			if (m && typeof m === "object")
				add(m as Record<string, unknown>, f?.closedTime, f?.endDate);
	} catch (err) {
		logNon404(`gamma ev ${ev.slug}`, err);
	}
	if (out.size === 0 && ev.cids.length > 0) {
		try {
			const qs = ev.cids
				.slice(0, 20)
				.map((c) => `condition_ids=${encodeURIComponent(c)}`)
				.join("&");
			const mkts = await lim.run(() =>
				cachedFetchJson<Array<Record<string, unknown>>>(
					`${GAMMA_API}/markets?${qs}&closed=true&limit=40`,
					{ namespace: "gamma_mkts", ttlMs: DAY_MS, maxRetries: 2, cacheDir },
				),
			);
			for (const m of Array.isArray(mkts) ? mkts : []) add(m);
		} catch (err) {
			logNon404(`gamma mkts ${ev.slug}`, err);
		}
	}
	return out;
}

async function fetchConditionTrades(
	wallet: string,
	cids: readonly string[],
	takerOnly: boolean,
	lim: HostLimiter,
	cacheDir: string,
) {
	const rows: TradeRowV2[] = [];
	let truncated = false;
	for (let i = 0; i < cids.length; i += 15) {
		const batch = cids.slice(i, i + 15);
		let cursor: string | null = null;
		const seen = new Set<string>();
		for (let p = 0; p < 5; p += 1) {
			const params = new URLSearchParams({
				user: wallet,
				condition: batch.join(","),
				taker_only: takerOnly ? "true" : "false",
				limit: "1000",
			});
			if (cursor) params.set("cursor", cursor);
			const res = await lim.run(() =>
				cachedFetchJson<PaginatedV2<TradeRowV2>>(
					`${DATA_API}/v2/trades?${params}`,
					{
						namespace: takerOnly ? "tr_tkr" : "tr_all",
						ttlMs: DAY_MS,
						maxRetries: 3,
						cacheDir,
					},
				),
			);
			const data = Array.isArray(res?.data) ? res.data : [];
			if (data.length === 0) break;
			rows.push(...data);
			const nc = nextCursorOf(res);
			if (!nc) break;
			if (seen.has(nc)) {
				truncated = true;
				break;
			}
			seen.add(nc);
			cursor = nc;
			if (p === 4) truncated = true;
		}
	}
	return { rows, truncated };
}

async function fetchIemObs(
	icao: string,
	minMs: number,
	maxMs: number,
	lim: HostLimiter,
): Promise<MetarObsPoint[]> {
	const isUs = /^K[A-Z]{3}$/.test(icao);
	const stn = isUs ? icao.slice(1) : icao;
	const s = new Date(minMs - DAY_MS);
	const e = new Date(maxMs + 2 * DAY_MS);
	const url = `${IEM_BASE}?station=${encodeURIComponent(stn)}&data=tmpc,metar&year1=${s.getUTCFullYear()}&month1=${s.getUTCMonth() + 1}&day1=${s.getUTCDate()}&year2=${e.getUTCFullYear()}&month2=${e.getUTCMonth() + 1}&day2=${e.getUTCDate()}&tz=Etc%2FUTC&format=onlycomma&latlon=no&elev=no&missing=M&trace=T&direct=no${isUs ? "&report_type=3" : "&report_type=3&report_type=4"}`;
	for (const wait of [0, 1500, 3000, 6000]) {
		if (wait > 0) await sleep(wait);
		try {
			const res = await lim.run(() =>
				fetch(url, {
					headers: { "User-Agent": UA, Accept: "text/csv" },
					signal: AbortSignal.timeout(25_000),
				}),
			);
			if (res.ok) return filterStationRoutineObs(parseIemCsv(await res.text()));
			await res.body?.cancel().catch(() => undefined);
			if (res.status !== 429 && res.status < 500) return [];
		} catch {
			/* retry */
		}
	}
	return [];
}

async function fetchAwcObs(
	icao: string,
	lim: HostLimiter,
): Promise<MetarObsPoint[]> {
	try {
		const res = await lim.run(() =>
			fetch(
				`${AWC_BASE}?ids=${encodeURIComponent(icao)}&format=json&hours=360`,
				{
					headers: { "User-Agent": UA, Accept: "application/json" },
					signal: AbortSignal.timeout(15_000),
				},
			),
		);
		if (!res.ok) {
			await res.body?.cancel().catch(() => undefined);
			return [];
		}
		const data = (await res.json()) as Array<Record<string, unknown>>;
		const raw: MetarObsPoint[] = [];
		for (const d of Array.isArray(data) ? data : []) {
			const ot = num(d.obsTime);
			if (ot <= 0) continue;
			const rawOb = typeof d.rawOb === "string" ? d.rawOb : null;
			const tenthsC = parseMetarTempTenthsC(
				rawOb,
				typeof d.temp === "number" ? d.temp : null,
			);
			if (tenthsC === null) continue;
			raw.push({
				obsMs: ot * 1000,
				tenthsC,
				isSpeci:
					String(d.metarType ?? "").toUpperCase() === "SPECI" ||
					(rawOb !== null && SPECI_RE.test(rawOb)),
				rawOb,
			});
		}
		return filterStationRoutineObs(raw);
	} catch {
		return [];
	}
}

async function analyzeCohort(args: {
	cohortName: string;
	wallet: string;
	events: readonly EvGroup[];
	gammaLim: HostLimiter;
	dataLim: HostLimiter;
	iemLim: HostLimiter;
	stationCache: Map<string, MetarObsPoint[]>;
	cacheDir: string;
}) {
	const {
		cohortName,
		wallet,
		events,
		gammaLim,
		dataLim,
		iemLim,
		stationCache,
		cacheDir,
	} = args;
	const prep: Array<{
		ev: EvGroup;
		meta: Map<string, GammaMktMeta>;
		dw: MetarDayWindow | null;
		fills: RawTradeFill[];
		settle: Map<string, number>;
		ctMs: number | null;
	}> = [];
	const ranges = new Map<string, { minMs: number; maxMs: number }>();
	const unmapped = new Set<string>();
	let matchedGamma = 0;
	let truncTrades = 0;
	for (const ev of events) {
		const meta = await fetchEventGammaMeta(ev, gammaLim, cacheDir);
		if (meta.size === 0) continue;
		matchedGamma += 1;
		let dw: MetarDayWindow | null = null;
		let ctMs: number | null = null;
		const settle = new Map<string, number>();
		for (const m of meta.values()) {
			if (!dw && m.resSrc)
				dw = parseMetarResolutionSource(m.resSrc, ev.slug, m.endDate);
			if (ctMs === null && m.closedTimeMs !== null) ctMs = m.closedTimeMs;
			for (const [t, p] of m.settleByToken) settle.set(t, p);
		}
		if (dw) {
			if (!dw.timezoneVerified) unmapped.add(dw.icao);
			const pr = ranges.get(dw.icao);
			ranges.set(
				dw.icao,
				pr
					? {
							minMs: Math.min(pr.minMs, dw.dayStartUtcMs),
							maxMs: Math.max(pr.maxMs, dw.dayEndUtcMs),
						}
					: { minMs: dw.dayStartUtcMs, maxMs: dw.dayEndUtcMs },
			);
		}
		const [trAll, trTkr] = await Promise.all([
			fetchConditionTrades(wallet, ev.cids, false, dataLim, cacheDir),
			fetchConditionTrades(wallet, ev.cids, true, dataLim, cacheDir),
		]);
		if (trAll.truncated || trTkr.truncated) truncTrades += 1;
		const keyOf = (t: TradeRowV2) =>
			`${String(t.transaction_hash ?? "").toLowerCase()}:${t.token_id ?? ""}:${String(t.side ?? "").toUpperCase()}:${num(t.size).toFixed(4)}:${num(t.price).toFixed(4)}`;
		const tc = new Map<string, number>();
		for (const t of trTkr.rows) {
			const k = keyOf(t);
			tc.set(k, (tc.get(k) ?? 0) + 1);
		}
		const fills: RawTradeFill[] = [];
		for (const t of trAll.rows) {
			const cid = String(t.condition_id ?? "").toLowerCase();
			const tid = String(t.token_id ?? "");
			const side = String(t.side ?? "").toUpperCase();
			const sz = num(t.size);
			const ts = num(t.timestamp);
			if (
				!cid ||
				!tid ||
				(side !== "BUY" && side !== "SELL") ||
				sz <= 0 ||
				ts <= 0
			)
				continue;
			const k = keyOf(t);
			const rem = tc.get(k) ?? 0;
			if (rem > 0) tc.set(k, rem - 1);
			fills.push({
				conditionId: cid,
				tokenId: tid,
				side,
				size: sz,
				price: num(t.price),
				tsMs: ts > 1e12 ? ts : ts * 1000,
				isMaker: rem === 0,
			});
		}
		prep.push({ ev, meta, dw, fills, settle, ctMs });
	}
	const nowMs = Date.now();
	for (const [icao, rg] of ranges) {
		if (stationCache.has(icao)) continue;
		let obs = await fetchIemObs(icao, rg.minMs, rg.maxMs, iemLim);
		if (obs.length === 0 && rg.maxMs >= nowMs - 15 * DAY_MS)
			obs = await fetchAwcObs(icao, iemLim);
		stationCache.set(icao, obs);
	}
	const timing5m: Record<string, BucketAgg> = {};
	const timing0m: Record<string, BucketAgg> = {};
	const localBins: Record<string, BucketAgg> = {};
	const metarFlags: Record<string, BucketAgg> = {};
	const bandPrePost: Record<string, BucketAgg> = {};
	const distBk: Record<string, BucketAgg> = {};
	const kindPrePost: Record<string, BucketAgg> = {};
	const getOr = (m: Record<string, BucketAgg>, k: string) =>
		(m[k] ??= emptyAgg());
	const isPost = (b: TimingBucket) =>
		b === "D0_post_extremum_lt90m" ||
		b === "D0_post_extremum_ge90m" ||
		b === "D+1_post_dayEnd";
	const isPre = (b: TimingBucket) =>
		b === "D-2_plus" || b === "D-1" || b === "D0_pre_extremum";
	let matchedMetar = 0;
	let totalFills = 0;
	let buyFills = 0;
	let sellFills = 0;
	let makerFills = 0;
	let allNot = 0;
	let mkrNot = 0;
	let totBought = 0;
	let totSold = 0;
	let rtPnl = 0;
	let setPnl = 0;
	let unmSell = 0;
	let prePnl = 0;
	let postPnl = 0;
	let preNot = 0;
	let postNot = 0;
	let hiTot = 0;
	let hiPost = 0;
	const rtEdges: number[] = [];
	const rtHolds: number[] = [];
	const setHD: number[] = [];
	const setHC: number[] = [];
	for (const p of prep) {
		const obs = p.dw ? (stationCache.get(p.dw.icao) ?? []) : [];
		const stats =
			p.dw && obs.length > 0
				? computeStationDayMetarStats(
						obs,
						p.dw.dayStartUtcMs,
						p.dw.dayEndUtcMs,
						p.dw.icao,
					)
				: null;
		if (stats) matchedMetar += 1;
		const fifo = computeFifoHoldingAndExitStats(
			p.fills,
			p.settle,
			p.dw?.dayEndUtcMs ?? null,
			p.ctMs,
		);
		totBought += fifo.totalBoughtShares;
		totSold += fifo.totalSoldShares;
		rtPnl += fifo.roundTripTradingPnl;
		setPnl += fifo.holdToSettlementPnl;
		unmSell += fifo.unmatchedSellShares;
		rtEdges.push(...fifo.roundTripEdgesCents);
		rtHolds.push(...fifo.roundTripHoldHours);
		setHD.push(...fifo.settleHoldToDayEndHours);
		setHC.push(...fifo.settleHoldToCloseHours);
		const brMap = new Map<string, ParsedBracket | null>();
		for (const [cid, m] of p.meta) brMap.set(cid, parseBracketBounds(m.label));
		const evalAt = (f: RawTradeFill, lagMs: number) =>
			p.dw
				? evaluateCausalMetarAtFill({
						stats,
						fillTsMs: f.tsMs,
						dayStartUtcMs: p.dw.dayStartUtcMs,
						dayEndUtcMs: p.dw.dayEndUtcMs,
						pubLagMs: lagMs,
						contractKind: p.ev.contractKind,
						bracket: brMap.get(f.conditionId) ?? null,
						icao: p.dw.icao,
					})
				: null;
		const keysOf = (f: RawTradeFill) => {
			const e5 = evalAt(f, 5 * 60_000);
			const b5 = e5?.timingBucket ?? UNK_M;
			const fk = e5?.eliminatedByMetar
				? "eliminated_by_metar"
				: e5?.postExtremumDropLock
					? "post_extremum_drop_lock"
					: b5 === UNK_M
						? UNK_M
						: "pre_lock";
			const rg = isPost(b5) ? "post" : isPre(b5) ? "pre" : "unk";
			const d = e5?.distFromActualWhole ?? null;
			const dk =
				d === null
					? null
					: Math.abs(d) < 0.5
						? "0_exact"
						: Math.abs(d) < 1.5
							? "1_deg"
							: Math.abs(d) < 2.5
								? "2_deg"
								: "3plus_deg";
			return {
				b5,
				b0: evalAt(f, 0)?.timingBucket ?? UNK_M,
				hb: e5?.localHourBin ?? "unmapped",
				fk,
				rg,
				dk,
			};
		};
		for (const f of p.fills) {
			totalFills += 1;
			if (f.side === "BUY") buyFills += 1;
			else sellFills += 1;
			const nt = f.size * f.price;
			allNot += nt;
			if (f.isMaker) {
				makerFills += 1;
				mkrNot += nt;
			}
			const k = keysOf(f);
			addFill(getOr(timing5m, k.b5), f);
			addFill(getOr(timing0m, k.b0), f);
			addFill(getOr(localBins, k.hb), f);
			addFill(getOr(metarFlags, k.fk), f);
			if (k.rg === "post") postNot += nt;
			else if (k.rg === "pre") preNot += nt;
			if (f.price >= 0.85 && k.rg !== "unk") {
				hiTot += nt;
				if (k.rg === "post") hiPost += nt;
			}
			addFill(getOr(bandPrePost, `${toPriceBand(f.price)}:${k.rg}`), f);
			addFill(getOr(kindPrePost, `${p.ev.contractKind}:${k.rg}`), f);
			if (k.dk) addFill(getOr(distBk, k.dk), f);
		}
		for (const c of fifo.contributions) {
			const k = keysOf(c.fill);
			getOr(timing5m, k.b5).pnlUsd += c.pnlUsd;
			getOr(timing0m, k.b0).pnlUsd += c.pnlUsd;
			getOr(localBins, k.hb).pnlUsd += c.pnlUsd;
			getOr(metarFlags, k.fk).pnlUsd += c.pnlUsd;
			if (k.rg === "post") postPnl += c.pnlUsd;
			else if (k.rg === "pre") prePnl += c.pnlUsd;
			getOr(bandPrePost, `${toPriceBand(c.fill.price)}:${k.rg}`).pnlUsd +=
				c.pnlUsd;
			getOr(kindPrePost, `${p.ev.contractKind}:${k.rg}`).pnlUsd += c.pnlUsd;
			if (k.dk) getOr(distBk, k.dk).pnlUsd += c.pnlUsd;
		}
	}
	const sr = totBought > 0 ? Math.min(1, totSold / totBought) : 0;
	const fmtM = (m: Record<string, BucketAgg>) =>
		Object.fromEntries(
			Object.entries(m)
				.sort()
				.map(([k, v]) => [k, fmtAgg(v)]),
		);
	return {
		cohortName,
		eventsRequested: events.length,
		eventsMatchedGamma: matchedGamma,
		eventsMatchedMetar: matchedMetar,
		eventsTruncatedTrades: truncTrades,
		uniqueIcaos: ranges.size,
		unmappedIcaos: [...unmapped].sort(),
		totalFills,
		buyFills,
		sellFills,
		makerCountPct: totalFills > 0 ? r2((makerFills / totalFills) * 100) : 0,
		makerNotionalPct: allNot > 0 ? r2((mkrNot / allNot) * 100) : 0,
		fifo: {
			sellShareRatio: r4(sr),
			holdToSettleRatio: r4(1 - sr),
			roundTripTradingPnlUsd: r2(rtPnl),
			holdToSettlementPnlUsd: r2(setPnl),
			unmatchedSellShares: r2(unmSell),
			roundTripEdgeCents: summarizeDist(rtEdges),
			roundTripHoldHours: summarizeDist(rtHolds),
			settleHoldToDayEndHours: summarizeDist(setHD),
			settleHoldToCloseHours: summarizeDist(setHC),
		},
		timingLag5m: fmtM(timing5m),
		timingLag0m: fmtM(timing0m),
		localHourBins: fmtM(localBins),
		causalMetarFlags5m: fmtM(metarFlags),
		priceBandPreVsPost5m: fmtM(bandPrePost),
		distFromActualWhole: fmtM(distBk),
		byContractKindPrePost5m: fmtM(kindPrePost),
		archetypeDecision: classifyEdgeArchetype({
			prePeakPnlUsd: r2(prePnl),
			postPeakPnlUsd: r2(postPnl),
			prePeakNotionalUsd: r2(preNot),
			postPeakNotionalUsd: r2(postNot),
			roundTripTradingPnlUsd: r2(rtPnl),
			holdToSettlementPnlUsd: r2(setPnl),
			sellShareRatio: sr,
			highPricePostPeakSharePct: hiTot > 0 ? r2((hiPost / hiTot) * 100) : 0,
		}),
	};
}

async function main() {
	const argv = process.argv.slice(2);
	const wallet = (
		parseCliFlag(argv, "--wallet") ?? DEFAULT_TARGET_WALLET
	).toLowerCase();
	const sampleEvents = Number(parseCliFlag(argv, "--sample-events") ?? "80");
	const topEvents = Number(parseCliFlag(argv, "--top-events") ?? "15");
	const maxClosedPages = Number(
		parseCliFlag(argv, "--max-closed-pages") ?? "100",
	);
	const outPath = parseCliFlag(argv, "--out");
	const cacheDir = parseCliFlag(argv, "--cache-dir") ?? DEFAULT_CACHE_ROOT;
	if (!/^0x[a-f0-9]{40}$/.test(wallet))
		throw new Error(`Invalid wallet: ${wallet}`);
	const t0 = Date.now();
	const pnlResp = await cachedFetchJson<{ data?: { points?: UserPnlPoint[] } }>(
		`${DATA_API}/v2/user-pnl?user=${wallet}&interval=all&fidelity=1d`,
		{ namespace: "user_pnl", ttlMs: 300_000, maxRetries: 3, cacheDir },
	);
	const curve = analyzeCurve(pnlResp?.data?.points ?? []);
	const book = await fetchFullBook(wallet, maxClosedPages, cacheDir);
	const driftUsd = r2(book.sumTotalPnl - curve.positionPnl);
	const driftPct =
		Math.abs(curve.positionPnl) > 1
			? r2((driftUsd / Math.abs(curve.positionPnl)) * 100)
			: 0;
	const fullBook = buildFullBookStats(book.deduped);
	const cohorts = selectCohorts(book.deduped, sampleEvents, topEvents);
	const gammaLim = new HostLimiter(4, 90);
	const dataLim = new HostLimiter(4, 90);
	const iemLim = new HostLimiter(2, 350);
	const stationCache = new Map<string, MetarObsPoint[]>();
	const unbiasedStratified = await analyzeCohort({
		cohortName: "unbiasedStratified",
		wallet,
		events: cohorts.unbiased,
		gammaLim,
		dataLim,
		iemLim,
		stationCache,
		cacheDir,
	});
	const topPnlCohort = await analyzeCohort({
		cohortName: "topPnlCohort",
		wallet,
		events: cohorts.topPnl,
		gammaLim,
		dataLim,
		iemLim,
		stationCache,
		cacheDir,
	});
	const report = {
		wallet,
		generatedAt: new Date().toISOString(),
		elapsedSeconds: r2((Date.now() - t0) / 1000),
		curve,
		reconciliation: {
			dedupedTokens: book.deduped.length,
			sumTotalPnl: book.sumTotalPnl,
			curvePositionPnl: curve.positionPnl,
			driftUsd,
			driftPct,
			openCostUsdc: book.openCostUsdc,
			negRiskPct: book.negRiskPct,
			openTruncated: book.openTruncated,
			redeemableTruncated: book.redeemableTruncated,
			closedTruncated: book.closedTruncated,
		},
		fullBook,
		unbiasedStratified,
		topPnlCohort,
		verdict: {
			edgeArchetype: unbiasedStratified.archetypeDecision.archetype,
			topPnlEdgeArchetype: topPnlCohort.archetypeDecision.archetype,
			peerMatch: unbiasedStratified.archetypeDecision.peerMatch,
			transferabilityVerdict: "UNPROVEN" as const,
			liveCapitalGate: "BLOCK RELEASE" as const,
		},
	};
	if (outPath) saveJson(resolve(outPath), report);
	const rf = process.env.POLY_RESEARCH_RESULT_FILE;
	if (rf) {
		mkdirSync(dirname(rf), { recursive: true });
		writeFileSync(rf, JSON.stringify(report), "utf8");
	}
	console.log(
		`[0xcd15-weather] DONE wallet=${wallet} tokens=${book.deduped.length} drift=${driftPct}% unbiasedMetar=${unbiasedStratified.eventsMatchedMetar}/${unbiasedStratified.eventsMatchedGamma} archetype=${report.verdict.edgeArchetype} elapsed=${report.elapsedSeconds}s`,
	);
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
