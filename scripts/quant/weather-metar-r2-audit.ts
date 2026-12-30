#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: `scripts/quant/weather-metar-r2-audit`
 * Purpose: Hosted EU `poly-sandbox` weather audit for `poly.metar-lock` and
 *   two-sided bracket spread MM (`0xcd154f05`): aggregates post-#993/#996 R2 FIFO
 *   boots (`daily_high` & `daily_low`), probes live `fd`/`tick_size`/L2/trades,
 *   and runs multi-quarter resolved historical METAR OOS (`--mode historical-oos`)
 *   driving production `planMetarLockOrders` directly.
 * Scope: Read-only CLI under `scripts/quant/` executed via hosted EU
 *   `poly-sandbox` `repo_script` mode (`--script --commit-sha <40-hex>`) under
 *   Node 22 `--permission` (no 64 KiB inline cap). Zero runtime edits or orders.
 * Invariants:
 *   - LOCKBOX_UNTOUCHED: `preview/cd7425ab858c` and date `2026-12-23` excluded.
 *   - BUG_5373_PARITY: 0 `daily_low` fills on `poly.metar-lock`; `daily_low` isolated.
 *   - STRICT_PIT: causal prior-7d routine cadence, `obsAtMs+pubLag<=nowMs`, fill `>placed`.
 *   - FIVE_TERM_CONSERVATION: `T1+T2+T3+T4+T5 === net` (`<1e-12`).
 * Links: https://poly.cognidao.org/work/items/spike.5047,
 *   https://poly.cognidao.org/knowledge/metar-lock-algorithm,
 *   https://poly.cognidao.org/knowledge/metar-replay-0xcd15-forensics,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */
// biome-ignore-all lint/suspicious/noConsole: CLI quant research tool

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	DEFAULT_METAR_LOCK_CONFIG,
	deriveMetarLockState,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	type MetarLockConfig,
	type MetarLockInput,
	type MetarLockObs,
	type MetarLockOpenOrder,
	planMetarLockOrders,
} from "../../app/src/features/algorithms/metar-lock/planner/plan";

interface MetarObsPoint {
	readonly obsMs: number;
	readonly tenthsC: number;
	readonly isSpeci: boolean;
	readonly rawOb?: string | null;
}

const TZ_RAW =
	"America/New_York=KATL KBOS KLGA KMCO KMIA KNYC KPHL KJFK KEWR KIAD KDCA KCLT KCLE KPIT KCMH KTPA KFLL KPBI KRSW KRDU KCHS KSAV;America/Chicago=KAUS KDAL KDFW KHOU KMEM KMSP KORD KBNA KSAT KMKE KSTL KMCI KMSY;America/Denver=KDEN KSLC KABQ;America/Phoenix=KPHX KTUS;America/Los_Angeles=KLAS KLAX KSEA KSFO KPDX KSAN KSMF;America/Detroit=KDTW;America/Indiana/Indianapolis=KIND;America/Toronto=CYYZ CYUL;America/Vancouver=CYVR;America/Edmonton=CYYC;America/Mexico_City=MMMX;America/Panama=MPMG;America/Bogota=SKBO;America/Santiago=SCEL;America/Lima=SPJC;America/Guayaquil=SEGU;America/Argentina/Buenos_Aires=SAEZ;America/Sao_Paulo=SBGR;Europe/London=EGLC EGLL;Europe/Dublin=EIDW;Europe/Lisbon=LPPT;Europe/Madrid=LEMD;Europe/Paris=LFPB LFPG;Europe/Amsterdam=EHAM;Europe/Brussels=EBBR;Europe/Berlin=EDDM EDDF;Europe/Zurich=LSZH;Europe/Vienna=LOWW;Europe/Rome=LIMC LIRF;Europe/Warsaw=EPWA;Europe/Copenhagen=EKCH;Europe/Stockholm=ESSA;Europe/Oslo=ENGM;Europe/Helsinki=EFHK;Europe/Athens=LGAV;Europe/Istanbul=LTAC LTFM;Europe/Moscow=UUWW;Africa/Johannesburg=FACT;Asia/Jerusalem=LLBG;Asia/Riyadh=OEJN;Asia/Dubai=OMDB;Asia/Karachi=OPKC;Asia/Kolkata=VILK VIDP VABB VOBL;Asia/Bangkok=VTBS;Asia/Kuala_Lumpur=WMKK;Asia/Singapore=WSSS;Asia/Jakarta=WIII;Asia/Manila=RPLL;Asia/Hong_Kong=VHHH;Asia/Taipei=RCSS;Asia/Shanghai=ZBAA ZGGG ZGSZ ZHHH ZSPD ZSQD ZUCK ZUUU;Asia/Tokyo=RJTT RJBB;Asia/Seoul=RKPK RKSI;Australia/Sydney=YSSY;Australia/Melbourne=YMML;Pacific/Auckland=NZWN";

const VERIFIED_ICAO_TIMEZONES: Readonly<Record<string, string>> = (() => {
	const out: Record<string, string> = {};
	for (const seg of TZ_RAW.split(";")) {
		const [tz, list] = seg.split("=");
		if (!tz || !list) continue;
		for (const code of list.split(" ")) out[code] = tz;
	}
	return out;
})();

const LOW_TEMP_RE =
	/\b(?:lowest|minimum|min|coldest)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:low|min(?:imum)?)\s+temp(?:erature)?\b|\blow\s+temp(?:erature)?\b/i;
const HIGH_TEMP_RE =
	/\b(?:highest|maximum|max)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:high|max(?:imum)?)\s+temp(?:erature)?\b/i;
const HIGH_WORD_RE = /\b(?:highest|maximum|max|high)\b/i;
const LOW_WORD_RE = /\b(?:lowest|minimum|min|coldest|low)\b/i;
const OTHER_WEATHER_RE =
	/\b(?:weather|rainfall|rain|snow(?:ed|ing|fall)?|precipitation|hurricane|tornado|celsius|fahrenheit|temperature|°\s*[cf])\b/i;

function classifyTempContract(text: string): WeatherContractKind {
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

function parseBracketBounds(rawText: string): {
	unit: "C" | "F";
	minInclusive: number | null;
	maxInclusive: number | null;
} | null {
	const text = (rawText ?? "").replace(/[−–—]/g, "-").trim();
	if (!text) return null;
	const rm = BETWEEN_RE.exec(text) ?? RANGE_RE.exec(text);
	if (rm) {
		const lo = Number(rm[1]);
		const u1 = rm[2]?.toUpperCase() as "C" | "F" | undefined;
		const hi = Number(rm[3]);
		const u2 = rm[4]?.toUpperCase() as "C" | "F";
		if ((u1 && u1 !== u2) || !fin(lo) || !fin(hi) || lo > hi) return null;
		return { unit: u2, minInclusive: lo, maxInclusive: hi };
	}
	const sb = STRICT_BELOW_RE.exec(text);
	if (sb && fin(Number(sb[1]))) {
		return {
			unit: sb[2]?.toUpperCase() as "C" | "F",
			minInclusive: null,
			maxInclusive: Number(sb[1]) - 1,
		};
	}
	const ib = INC_BELOW_RE.exec(text);
	if (ib && fin(Number(ib[1]))) {
		return {
			unit: ib[2]?.toUpperCase() as "C" | "F",
			minInclusive: null,
			maxInclusive: Number(ib[1]),
		};
	}
	const ia = INC_ABOVE_RE.exec(text);
	if (ia) {
		const v = Number(ia[1] ?? ia[3]);
		const u = (ia[2] ?? ia[4])?.toUpperCase() as "C" | "F" | undefined;
		if (!fin(v) || !u) return null;
		return { unit: u, minInclusive: v, maxInclusive: null };
	}
	const sa = STRICT_ABOVE_RE.exec(text);
	if (sa && fin(Number(sa[1]))) {
		return {
			unit: sa[2]?.toUpperCase() as "C" | "F",
			minInclusive: Number(sa[1]) + 1,
			maxInclusive: null,
		};
	}
	const ex = EXACT_RE.exec(text);
	if (ex) {
		const v = Number(ex[1] ?? ex[3]);
		const u = (ex[2] ?? ex[4])?.toUpperCase() as "C" | "F" | undefined;
		if (!fin(v) || !u) return null;
		return { unit: u, minInclusive: v, maxInclusive: v };
	}
	return null;
}

const WU_RE =
	/^\/history\/daily\/(?:[^/]+\/)*?([A-Za-z]{4})(?:\/date\/(\d{4})-(\d{2})-(\d{2}))?\/?$/i;

function parseMetarResolutionSource(
	resolutionSource?: string | null,
	slug?: string | null,
	endDate?: string | null,
): {
	icao: string;
	dayStartUtcMs: number;
	dayEndUtcMs: number;
	timezoneVerified: boolean;
} | null {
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
		const dayEndUtcMs = dateMs - 3 * HR_MS;
		const tz = Object.hasOwn(VERIFIED_ICAO_TIMEZONES, icao)
			? VERIFIED_ICAO_TIMEZONES[icao]
			: undefined;
		let dayStartUtcMs = dayEndUtcMs - DAY_MS;
		if (tz) {
			const ep = tzParts(dayEndUtcMs, tz);
			if (ep && ep.h === 0 && ep.mi === 0 && ep.s === 0) {
				const prev = new Date(Date.UTC(ep.y, ep.mo - 1, ep.d - 1));
				const st = resolveLocalMidnightUtc(
					prev.getUTCFullYear(),
					prev.getUTCMonth() + 1,
					prev.getUTCDate(),
					tz,
				);
				if (
					st !== null &&
					dayEndUtcMs - st >= 22 * HR_MS &&
					dayEndUtcMs - st <= 26 * HR_MS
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
			const st = resolveLocalMidnightUtc(y, mo, d, tz);
			const nx = new Date(Date.UTC(y, mo - 1, d + 1));
			const en = resolveLocalMidnightUtc(
				nx.getUTCFullYear(),
				nx.getUTCMonth() + 1,
				nx.getUTCDate(),
				tz,
			);
			if (
				st !== null &&
				en !== null &&
				en - st >= 22 * HR_MS &&
				en - st <= 26 * HR_MS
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

const RMK_SPLIT_RE = /\bRMK\b/i;
const T_GROUP_RE = /\bT([01])(\d{3})\d{4}\b/;
const BODY_TEMP_RE = /(?:^|\s)(M?\d{2})\/(?:M?\d{2}|\/\/)(?=\s|$)/;

function parseMetarTempTenthsC(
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

function roundTenthsToWhole(tenthsC: number, unit: "C" | "F"): number {
	const it = Math.trunc(tenthsC);
	return unit === "C"
		? Math.floor((it + 5) / 10)
		: Math.floor((it * 9 + 1600 + 25) / 50);
}

export type WeatherContractKind =
	| "daily_high"
	| "daily_low"
	| "other_weather"
	| "non_weather";
export type BootEra = "post_993_pre_996" | "post_996";
export type PriceBand = "<15c" | "15-50c" | "50-85c" | "85-96c" | "96-100c";
export interface WeatherBootSpec {
	readonly bootId: string;
	readonly windowUtc: string;
	readonly era: BootEra;
	readonly buildSha: string;
	readonly approxMb: number;
}

export const LOCKBOX_BOOT_IDS: ReadonlySet<string> = new Set(["cd7425ab858c"]);
export const LOCKBOX_DATE = "2026-12-23";
export const PRE_REGISTERED_TRIALS = 8;
export const MIN_DAYS_GATE = 30;
export const MIN_EVENTS_GATE = 20;
export const MAX_LIVE_META_RESULT_BYTES = 24_000;
export const MAX_OOS_RESULT_BYTES = 250_000;
export const DUST_MIN_SHARES = 25;

const EPS = 1e-12;
const DAY_MS = 86_400_000;
const HR_MS = 3_600_000;
const MAX_STALE_MS = 6 * HR_MS;
const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";
const DATA = "https://data-api.polymarket.com";
const IEM = "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py";
const UA = "CogniPoly-Research/1.0";
const LIVE_FD: FeeDescriptor = { r: 0.01, e: 1, to: true };

const bSpec = (
	bootId: string,
	windowUtc: string,
	era: BootEra,
	buildSha: string,
	approxMb: number,
): WeatherBootSpec => ({ bootId, windowUtc, era, buildSha, approxMb });

export const POST_993_996_WEATHER_BOOTS: readonly WeatherBootSpec[] =
	Object.freeze([
		bSpec(
			"23444e44d474",
			"2026-12-30T05:15..05:42Z",
			"post_993_pre_996",
			"726f7b241",
			134.4,
		),
		bSpec(
			"ed6a4c401ead",
			"2026-12-30T05:38..06:07Z",
			"post_993_pre_996",
			"0b1e868fe",
			135.6,
		),
		bSpec(
			"699bc5771ccd",
			"2026-12-30T06:04..06:16Z",
			"post_996",
			"1a447f608",
			48.1,
		),
		bSpec(
			"d20da5b81a8b",
			"2026-12-30T06:15..06:31Z",
			"post_996",
			"3dbf52b00",
			30.3,
		),
		bSpec(
			"e5529549f785",
			"2026-12-30T06:30..07:21Z",
			"post_996",
			"18a3b21c6",
			84.0,
		),
		bSpec(
			"f760f0037543",
			"2026-12-30T07:20..07:43Z",
			"post_996",
			"3642fb241",
			36.4,
		),
		bSpec(
			"ea332cbd3760",
			"2026-12-30T07:39..07:49Z",
			"post_996",
			"7e0a3fcf9",
			15.5,
		),
		bSpec(
			"cc8894dee037",
			"2026-12-30T07:48..07:59Z",
			"post_996",
			"81e5c5133",
			17.0,
		),
		bSpec(
			"ce0ee2a6cf56",
			"2026-12-30T07:57..08:20Z",
			"post_996",
			"32afb5856",
			33.8,
		),
		bSpec(
			"36722226b820",
			"2026-12-30T08:18..09:28Z",
			"post_996",
			"b05144a14",
			126.7,
		),
		bSpec(
			"beb568bd1769",
			"2026-12-30T09:23..10:18Z",
			"post_996",
			"8eeec83a2",
			100.9,
		),
	]);

export const E0_WEATHER_COUNTERPARTY_ECOLOGY = Object.freeze({
	metar_lock_beefslayer: {
		strategy: "poly.metar-lock (BeefSlayer post-peak fresh-lock [0.87,0.95])",
		whoOnOtherSide:
			"Discretionary weather bettors and lagging static resting quotes across 48+ airport timezones.",
		whyTheyAcceptNegativeEv:
			"Entertainment, timezone inattention, and 84.5-313.8s METAR polling/update lag after peak lock.",
		whyFasterDesksLeaveIt:
			"Thin per-bracket top-bid notional (~$603 across 23 books, median 20sh queue) falls below HFT floors.",
		complete: true,
	},
	two_sided_bracket_mm_0xcd15: {
		strategy:
			"0xcd154f05 two-sided bracket spread MM (daily_high & preserved daily_low)",
		whoOnOtherSide:
			"Impatient retail directional weather bettors crossing 2-6c spreads across 4+ brackets/event.",
		whyTheyAcceptNegativeEv:
			"Entertainment, forecast conviction, and impatience paying half-spread before resolution.",
		whyFasterDesksLeaveIt:
			"Fragmented 60+ cities x 9-11 brackets with thin L1 depth ($50-$500) and ~$15K/9mo scale.",
		complete: true,
	},
});

const CITY_DAY_RE =
	/^(highest|lowest)-temperature-in-([a-z0-9-]+)-on-([a-z0-9-]+)$/i;
const DATE_SUFFIX_RE = /-on-([a-z]+-\d{1,2}-\d{4})$/i;
const SLUG_DT_RE =
	/-on-(january|february|march|april|may|june|july|august|september|october|november|december)-(\d{1,2})(?:-(\d{4}))?(?:$|-)/i;
const MO_IDX: Record<string, number> = Object.fromEntries(
	"january,february,march,april,may,june,july,august,september,october,november,december"
		.split(",")
		.map((n, i) => [n, i + 1]),
);
const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const r5 = (n: number): number => Math.round(n * 100_000) / 100_000;
const fin = Number.isFinite;
const mean = (xs: readonly number[]): number | null =>
	xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const numOrNull = (v: unknown): number | null => {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
	return fin(n) && n > 0 ? n : null;
};

export function assertNonLockboxBoot(bootId: string): string {
	const c = bootId
		.trim()
		.toLowerCase()
		.replace(/^preview\//, "")
		.replace(/^\/+|\/+$/g, "");
	if (LOCKBOX_BOOT_IDS.has(c)) {
		throw new Error(`LOCKBOX_VIOLATION: boot "${bootId}" is sealed lockbox`);
	}
	return c;
}

export function classifyWeatherContract(inp: {
	eventSlug?: string | null;
	slug?: string | null;
	question?: string | null;
}): WeatherContractKind {
	const s = [inp.eventSlug, inp.slug, inp.question]
		.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
		.join(" ");
	return classifyTempContract(s);
}

export function extractCityDayKey(eventSlug: string): string | null {
	const m = CITY_DAY_RE.exec(eventSlug.trim().toLowerCase());
	return m
		? `${m[1] === "highest" ? "daily_high" : "daily_low"}:${m[2]}:${m[3]}`
		: null;
}
export function extractDateKey(eventSlug: string): string | null {
	return DATE_SUFFIX_RE.exec(eventSlug.trim().toLowerCase())?.[1] ?? null;
}
export function priceBandFor(p: number): PriceBand {
	return p < 0.15
		? "<15c"
		: p < 0.5
			? "15-50c"
			: p < 0.85
				? "50-85c"
				: p < 0.96
					? "85-96c"
					: "96-100c";
}

export interface FeeDescriptor {
	readonly r: number;
	readonly e: number;
	readonly to: boolean;
}
export function computeLiveTakerFeeUsdc(
	shares: number,
	price: number,
	fd: FeeDescriptor | null,
): number {
	if (
		!fd?.to ||
		!fin(shares) ||
		!fin(price) ||
		shares <= 0 ||
		price <= 0 ||
		price >= 1 ||
		fd.r <= 0
	)
		return 0;
	const b = price * (1 - price);
	return b > 0 ? r5(shares * fd.r * b ** fd.e) : 0;
}

export interface ClobMarketTelemetry {
	readonly conditionId: string;
	readonly tickSize: number | null;
	readonly fd: FeeDescriptor | null;
	readonly fdKey: string;
	readonly feesEnabled: boolean | null;
	readonly minOrderSize: number | null;
	readonly negRisk: boolean | null;
	readonly acceptingOrders: boolean | null;
	readonly yesTokenId: string | null;
	readonly noTokenId: string | null;
}
export function parseClobMarketTelemetry(
	raw: unknown,
	fallback = "",
): ClobMarketTelemetry {
	const o =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	const fr = (o.fd ?? o.feeSchedule) as
		| Record<string, unknown>
		| null
		| undefined;
	let fd: FeeDescriptor | null = null;
	if (fr && typeof fr === "object") {
		const rv = Number(fr.r ?? fr.rate);
		const ev = Number(fr.e ?? fr.exponent);
		if (fin(rv) && rv >= 0 && fin(ev) && ev >= 0) {
			fd = {
				r: rv,
				e: ev,
				to: (fr.to ?? fr.takerOnly ?? fr.taker_only) !== false,
			};
		}
	}
	let yesTokenId: string | null = null;
	let noTokenId: string | null = null;
	const toks = Array.isArray(o.t)
		? o.t
		: Array.isArray(o.tokens)
			? o.tokens
			: [];
	for (const tk of toks) {
		if (!tk || typeof tk !== "object") continue;
		const r = tk as Record<string, unknown>;
		const lbl = String(r.o ?? r.outcome ?? "")
			.trim()
			.toLowerCase();
		const tid = String(r.t ?? r.token_id ?? "").trim();
		if (tid && lbl === "yes") yesTokenId = tid;
		else if (tid && lbl === "no") noTokenId = tid;
	}
	const boolOr = (a: unknown, b: unknown) =>
		typeof a === "boolean" ? a : typeof b === "boolean" ? b : null;
	return {
		conditionId: String(o.condition_id ?? o.c ?? fallback).toLowerCase(),
		tickSize:
			numOrNull(o.tick_size) ??
			numOrNull(o.minimum_tick_size) ??
			numOrNull(o.ts),
		fd,
		fdKey: fd ? `r=${fd.r},e=${fd.e},to=${fd.to}` : "missing",
		feesEnabled: fd ? fd.to && fd.r > 0 : null,
		minOrderSize: numOrNull(o.min_order_size) ?? numOrNull(o.mos),
		negRisk: boolOr(o.neg_risk, o.nr),
		acceptingOrders: boolOr(o.accepting_orders, o.ao),
		yesTokenId,
		noTokenId,
	};
}

export interface BookTelemetry {
	readonly tickSize: number | null;
	readonly minOrderSize: number | null;
	readonly bestBid25: number | null;
	readonly bestAsk25: number | null;
	readonly mid25: number | null;
	readonly spreadCents25: number | null;
	readonly bidDepthUsdTop2c: number;
	readonly askDepthUsdTop2c: number;
	readonly topBidShares: number;
	readonly topAskShares: number;
}
export function parseBookTelemetry(
	raw: unknown,
	minShares = DUST_MIN_SHARES,
): BookTelemetry {
	const o =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	const norm = (arr: unknown, desc: boolean): Array<[number, number]> => {
		if (!Array.isArray(arr)) return [];
		const out: Array<[number, number]> = [];
		for (const lv of arr) {
			if (!lv || typeof lv !== "object") continue;
			const r = lv as Record<string, unknown>;
			const p = Number(r.price);
			const s = Number(r.size);
			if (fin(p) && p > 0 && p < 1 && fin(s) && s > 0) out.push([p, s]);
		}
		return out.sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0]));
	};
	const bids = norm(o.bids, true);
	const asks = norm(o.asks, false);
	const pick = (lv: Array<[number, number]>) => {
		let cum = 0;
		for (const [p, s] of lv) {
			cum += s;
			if (cum >= minShares) return p;
		}
		return null;
	};
	const bestBid25 = pick(bids);
	const bestAsk25 = pick(asks);
	const b0 = bids[0]?.[0] ?? 0;
	const a0 = asks[0]?.[0] ?? 1;
	return {
		tickSize: numOrNull(o.tick_size),
		minOrderSize: numOrNull(o.min_order_size),
		bestBid25,
		bestAsk25,
		mid25:
			bestBid25 !== null && bestAsk25 !== null && bestAsk25 > bestBid25
				? (bestBid25 + bestAsk25) / 2
				: null,
		spreadCents25:
			bestBid25 !== null && bestAsk25 !== null && bestAsk25 >= bestBid25
				? r4((bestAsk25 - bestBid25) * 100)
				: null,
		bidDepthUsdTop2c: r2(
			bids
				.filter(([p]) => b0 - p <= 0.02 + 1e-9)
				.reduce((a, [p, s]) => a + p * s, 0),
		),
		askDepthUsdTop2c: r2(
			asks
				.filter(([p]) => p - a0 <= 0.02 + 1e-9)
				.reduce((a, [p, s]) => a + p * s, 0),
		),
		topBidShares: r2(bids[0]?.[1] ?? 0),
		topAskShares: r2(asks[0]?.[1] ?? 0),
	};
}

export interface FiveTermMarkoutResult {
	readonly side: 1 | -1;
	readonly t1HalfSpread: number | null;
	readonly t2Incentives: number;
	readonly t3InstantToxicity: number | null;
	readonly t1PlusT3: number | null;
	readonly m300: number | null;
	readonly t4MacroDrift: number | null;
	readonly t5FeesSlip: number;
	readonly netPerShare: number | null;
	readonly reconErr: number | null;
}
export function computeFiveTermMarkout(inp: {
	side: 1 | -1;
	shares: number;
	fillPrice: number;
	midT: number | null;
	mid60: number | null;
	mid300?: number | null;
	ySettle: 0 | 1 | null;
	incentivesUsd?: number;
	feeUsd?: number;
}): FiveTermMarkoutResult {
	const s = inp.side;
	const sh = inp.shares > 0 && fin(inp.shares) ? inp.shares : 1;
	const t2 = (inp.incentivesUsd ?? 0) / sh;
	const t5 = -(inp.feeUsd ?? 0) / sh;
	const mT = inp.midT !== null && fin(inp.midT) ? inp.midT : null;
	const m60 = inp.mid60 !== null && fin(inp.mid60) ? inp.mid60 : null;
	const t1 = mT !== null ? s * (mT - inp.fillPrice) : null;
	const t3 = mT !== null && m60 !== null ? -s * (mT - m60) : null;
	const t13 = m60 !== null ? s * (m60 - inp.fillPrice) : null;
	const m300 =
		inp.mid300 != null && fin(inp.mid300)
			? s * (inp.mid300 - inp.fillPrice)
			: null;
	const t4 =
		inp.ySettle !== null && m60 !== null ? -s * (m60 - inp.ySettle) : null;
	const net =
		inp.ySettle !== null ? s * (inp.ySettle - inp.fillPrice) + t2 + t5 : null;
	const err =
		net !== null && t4 !== null
			? t1 !== null && t3 !== null
				? Math.abs(t1 + t2 + t3 + t4 + t5 - net)
				: t13 !== null
					? Math.abs(t13 + t2 + t4 + t5 - net)
					: null
			: null;
	return {
		side: s,
		t1HalfSpread: t1,
		t2Incentives: t2,
		t3InstantToxicity: t3,
		t1PlusT3: t13,
		m300,
		t4MacroDrift: t4,
		t5FeesSlip: t5,
		netPerShare: net,
		reconErr: err,
	};
}

export function normalCdf(z: number): number {
	const s = z >= 0 ? 1 : -1;
	const ax = Math.abs(z) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * ax);
	const y =
		1 -
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
			t +
			0.254829592) *
			t *
			Math.exp(-ax * ax);
	return 0.5 * (1 + s * y);
}
export function inverseNormalCdf(p: number): number {
	if (p <= 0) return Number.NEGATIVE_INFINITY;
	if (p >= 1) return Number.POSITIVE_INFINITY;
	const a = [
		-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269,
		-30.66479806614716, 2.506628277459239,
	];
	const b = [
		-54.47609879822406, 161.5858368580409, -155.6989798598866,
		66.80131188771972, -13.28068155288572,
	];
	const c = [
		-0.007784894002430293, -0.3223964580411365, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	];
	const d = [
		0.007784695709041462, 0.3224671290700398, 2.445134137142996,
		3.754408661907416,
	];
	const horner = (xs: number[], x: number) =>
		xs.reduce((acc, v) => acc * x + v, 0);
	if (p < 0.02425 || p > 1 - 0.02425) {
		const q = Math.sqrt(-2 * Math.log(p < 0.02425 ? p : 1 - p));
		const v = horner(c, q) / (horner(d, q) * q + 1);
		return p < 0.02425 ? v : -v;
	}
	const q = p - 0.5;
	const r = q * q;
	return (horner(a, r) * q) / (horner(b, r) * r + 1);
}
export function bonferroniTThreshold(nTrials: number, zFloor = 2): number {
	return Math.max(
		zFloor,
		inverseNormalCdf(1 - 0.05 / Math.max(1, Math.trunc(nTrials))),
	);
}

export interface EventObservation {
	readonly eventSlug: string;
	readonly netUsd: number;
	readonly costUsd: number;
	readonly fills: number;
	readonly sortKeyMs?: number;
}
export interface EventClusteredStats {
	readonly nEvents: number;
	readonly nPositive: number;
	readonly totalNetUsd: number;
	readonly totalCostUsd: number;
	readonly roiPct: number | null;
	readonly meanNetUsd: number;
	readonly sdNetUsd: number | null;
	readonly tStat: number | null;
	readonly oneSidedP: number | null;
	readonly tBonf: number;
	readonly passesTBonf: boolean;
	readonly exTop3NetUsd: number;
	readonly exTop3RoiPct: number | null;
	readonly exTop3TStat: number | null;
	readonly h1NetUsd: number;
	readonly h2NetUsd: number;
	readonly nStarEventsAtRMin: number | null;
	readonly rMinRoi: number;
}
const sampleSd = (xs: readonly number[]): number | null => {
	if (xs.length < 2) return null;
	const mu = mean(xs) as number;
	return Math.sqrt(
		Math.max(0, xs.reduce((a, x) => a + (x - mu) ** 2, 0) / (xs.length - 1)),
	);
};
function clusterEventsBySlug(events: readonly EventObservation[]) {
	const m = new Map<
		string,
		{ netUsd: number; costUsd: number; fills: number; sortKeyMs: number | null }
	>();
	for (const ev of events) {
		const slug = ev.eventSlug.trim().toLowerCase();
		const c = m.get(slug) ?? {
			netUsd: 0,
			costUsd: 0,
			fills: 0,
			sortKeyMs: null,
		};
		c.netUsd += ev.netUsd;
		c.costUsd += ev.costUsd;
		c.fills += ev.fills;
		if (
			ev.sortKeyMs !== undefined &&
			(c.sortKeyMs === null || ev.sortKeyMs < c.sortKeyMs)
		)
			c.sortKeyMs = ev.sortKeyMs;
		m.set(slug, c);
	}
	return [...m.entries()].map(([slug, v]) => ({
		slug,
		netUsd: v.netUsd,
		costUsd: v.costUsd,
		fills: v.fills,
		sortKeyMs: v.sortKeyMs ?? 0,
	}));
}
export function computeEventClusteredStats(
	events: readonly EventObservation[],
	opts: { nTrials?: number; zFloor?: number; rMinRoi?: number } = {},
): EventClusteredStats {
	const nTrials = opts.nTrials ?? PRE_REGISTERED_TRIALS;
	const zFloor = opts.zFloor ?? 2;
	const rMinRoi = opts.rMinRoi ?? 0.02;
	const tBonf = r4(bonferroniTThreshold(nTrials, zFloor));
	const list = clusterEventsBySlug(events);
	const n = list.length;
	if (n === 0) {
		return {
			nEvents: 0,
			nPositive: 0,
			totalNetUsd: 0,
			totalCostUsd: 0,
			roiPct: null,
			meanNetUsd: 0,
			sdNetUsd: null,
			tStat: null,
			oneSidedP: null,
			tBonf,
			passesTBonf: false,
			exTop3NetUsd: 0,
			exTop3RoiPct: null,
			exTop3TStat: null,
			h1NetUsd: 0,
			h2NetUsd: 0,
			nStarEventsAtRMin: null,
			rMinRoi,
		};
	}
	const nets = list.map((x) => x.netUsd);
	const totalNetUsd = nets.reduce((a, b) => a + b, 0);
	const totalCostUsd = list.reduce((a, x) => a + x.costUsd, 0);
	const meanNetUsd = totalNetUsd / n;
	const sd = sampleSd(nets);
	const tStat =
		sd !== null && sd > EPS ? meanNetUsd / (sd / Math.sqrt(n)) : null;
	const exTop3 = [...list]
		.sort((a, b) => b.netUsd - a.netUsd)
		.slice(Math.min(3, list.length));
	const exTop3NetUsd = exTop3.reduce((a, x) => a + x.netUsd, 0);
	const exTop3CostUsd = exTop3.reduce((a, x) => a + x.costUsd, 0);
	const exSd = sampleSd(exTop3.map((x) => x.netUsd));
	const chrono = [...list].sort(
		(a, b) => a.sortKeyMs - b.sortKeyMs || a.slug.localeCompare(b.slug),
	);
	const mid = Math.floor(chrono.length / 2);
	const roiSd = sampleSd(
		list.filter((x) => x.costUsd > 0).map((x) => x.netUsd / x.costUsd),
	);
	return {
		nEvents: n,
		nPositive: list.filter((x) => x.netUsd > 0).length,
		totalNetUsd: r4(totalNetUsd),
		totalCostUsd: r4(totalCostUsd),
		roiPct: totalCostUsd > 0 ? r4((totalNetUsd / totalCostUsd) * 100) : null,
		meanNetUsd: r4(meanNetUsd),
		sdNetUsd: sd !== null ? r4(sd) : null,
		tStat: tStat !== null ? r4(tStat) : null,
		oneSidedP: tStat !== null ? r4(1 - normalCdf(tStat)) : null,
		tBonf,
		passesTBonf:
			n >= MIN_EVENTS_GATE &&
			tStat !== null &&
			tStat >= tBonf &&
			totalNetUsd > 0,
		exTop3NetUsd: r4(exTop3NetUsd),
		exTop3RoiPct:
			exTop3CostUsd > 0 ? r4((exTop3NetUsd / exTop3CostUsd) * 100) : null,
		exTop3TStat:
			exTop3.length >= 2 && exSd !== null && exSd > EPS
				? r4(exTop3NetUsd / exTop3.length / (exSd / Math.sqrt(exTop3.length)))
				: null,
		h1NetUsd: r4(chrono.slice(0, mid).reduce((a, x) => a + x.netUsd, 0)),
		h2NetUsd: r4(chrono.slice(mid).reduce((a, x) => a + x.netUsd, 0)),
		nStarEventsAtRMin:
			roiSd !== null && roiSd > 0 && rMinRoi > 0
				? Math.ceil((((zFloor + 0.84) * roiSd) / rMinRoi) ** 2)
				: null,
		rMinRoi,
	};
}

export interface DailyLowVsHighComparison {
	readonly dailyHigh: EventClusteredStats;
	readonly dailyLow: EventClusteredStats;
	readonly roiDiffLowMinusHighPct: number | null;
	readonly welchTStatLowMinusHigh: number | null;
	readonly prior0xcd15DailyLowRoiPct: 33.11;
	readonly prior0xcd15DailyHighRoiPct: 21.88;
	readonly lowRoiSurvivesPositive: boolean | null;
}
export function computeDailyLowVsHighComparison(
	highEvents: readonly EventObservation[],
	lowEvents: readonly EventObservation[],
	opts: { nTrials?: number; zFloor?: number } = {},
): DailyLowVsHighComparison {
	const dailyHigh = computeEventClusteredStats(highEvents, opts);
	const dailyLow = computeEventClusteredStats(lowEvents, opts);
	const hiRois = clusterEventsBySlug(highEvents)
		.filter((e) => e.costUsd > 0)
		.map((e) => e.netUsd / e.costUsd);
	const loRois = clusterEventsBySlug(lowEvents)
		.filter((e) => e.costUsd > 0)
		.map((e) => e.netUsd / e.costUsd);
	let welch: number | null = null;
	if (hiRois.length >= 2 && loRois.length >= 2) {
		const sHi = sampleSd(hiRois) ?? 0;
		const sLo = sampleSd(loRois) ?? 0;
		const se = Math.sqrt(
			(sHi * sHi) / hiRois.length + (sLo * sLo) / loRois.length,
		);
		if (se > EPS)
			welch = r4(((mean(loRois) as number) - (mean(hiRois) as number)) / se);
	}
	return {
		dailyHigh,
		dailyLow,
		roiDiffLowMinusHighPct:
			dailyLow.roiPct !== null && dailyHigh.roiPct !== null
				? r4(dailyLow.roiPct - dailyHigh.roiPct)
				: null,
		welchTStatLowMinusHigh: welch,
		prior0xcd15DailyLowRoiPct: 33.11,
		prior0xcd15DailyHighRoiPct: 21.88,
		lowRoiSurvivesPositive:
			dailyLow.nEvents > 0 && dailyLow.totalCostUsd > 0
				? dailyLow.totalNetUsd > 0
				: null,
	};
}

// ===========================================================================
// Wave 2: Multi-Quarter Resolved Historical METAR OOS (real planMetarLockOrders)
// ===========================================================================

export type OosArmId =
	| "ML_PROD_900s"
	| "ML_3600s"
	| "ML_DIAG_CROSS"
	| "ML_PUB_LAG_5M"
	| "ML_96_100_NEG_CTRL"
	| "DL_POST_TROUGH_87_95"
	| "DL_MID_BAND_50_85";
export type OosExecMode =
	| "maker_strict"
	| "maker_touch"
	| "maker_m1c_strict"
	| "taker_diag";
export type OosBranch =
	| "eliminated_no"
	| "post_peak_above_no"
	| "post_peak_winner_yes"
	| "low_eliminated_no"
	| "low_below_no"
	| "low_winner_yes";
export type OosPriceSource = "ph5m" | "ph30m" | "trv2";

const OOS_ARMS: readonly OosArmId[] = [
	"ML_PROD_900s",
	"ML_3600s",
	"ML_DIAG_CROSS",
	"ML_PUB_LAG_5M",
	"ML_96_100_NEG_CTRL",
	"DL_POST_TROUGH_87_95",
	"DL_MID_BAND_50_85",
];
const OOS_BRANCHES: readonly OosBranch[] = [
	"eliminated_no",
	"post_peak_above_no",
	"post_peak_winner_yes",
	"low_eliminated_no",
	"low_below_no",
	"low_winner_yes",
];
const OOS_SOURCES: readonly OosPriceSource[] = ["ph5m", "ph30m", "trv2"];
const FLAG_STRICT = 1;
const FLAG_TOUCH = 2;
const FLAG_M1C = 4;
const FLAG_REWARM = 8;
const FLAG_EXPIRED = 16;
const FLAG_TAKER = 32;

const TZ_FMT = new Map<string, Intl.DateTimeFormat>();
function tzParts(utcMs: number, tz: string) {
	try {
		let f = TZ_FMT.get(tz);
		if (!f) {
			f = new Intl.DateTimeFormat("en-CA", {
				timeZone: tz,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			});
			TZ_FMT.set(tz, f);
		}
		const m: Record<string, number> = {};
		for (const p of f.formatToParts(new Date(utcMs)))
			if (p.type !== "literal") m[p.type] = Number(p.value);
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
			y: m.year,
			mo: m.month,
			d: m.day,
			h: m.hour === 24 ? 0 : m.hour,
			mi: m.minute,
			s: m.second,
		};
	} catch {
		return null;
	}
}
function resolveLocalMidnightUtc(
	y: number,
	mo: number,
	d: number,
	tz: string,
): number | null {
	const target = Date.UTC(y, mo - 1, d, 0, 0, 0);
	let cand = target;
	for (let i = 0; i < 3; i += 1) {
		const p = tzParts(cand, tz);
		if (!p) return null;
		const next = target - (Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - cand);
		if (next === cand) break;
		cand = next;
	}
	const v = tzParts(cand, tz);
	return v && v.y === y && v.mo === mo && v.d === d && v.h === 0 && v.mi === 0
		? cand
		: null;
}

export function getStationUtcOffsetMin(
	utcMs: number,
	icao: string,
): number | null {
	const k = icao.trim().toUpperCase();
	if (!fin(utcMs) || !Object.hasOwn(VERIFIED_ICAO_TIMEZONES, k)) return null;
	const tz = VERIFIED_ICAO_TIMEZONES[k];
	const p = tz ? tzParts(utcMs, tz) : null;
	return p
		? Math.round(
				(Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - utcMs) / 60_000,
			)
		: null;
}

export interface ExtendedMetarWindow {
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly timezoneVerified: boolean;
	readonly sourceKind: "awc" | "wunderground" | "weather_gov";
}
export function parseExtendedMetarResolution(
	resolutionSource?: string | null,
	slug?: string | null,
	endDate?: string | null,
): ExtendedMetarWindow | null {
	const base = parseMetarResolutionSource(resolutionSource, slug, endDate);
	const raw = resolutionSource?.trim() ?? "";
	if (base) {
		const kind = /wunderground\.com/i.test(raw) ? "wunderground" : "awc";
		return { ...base, sourceKind: kind };
	}
	if (!raw) return null;
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return null;
	}
	const h = u.hostname.toLowerCase();
	if (
		u.protocol !== "https:" ||
		(h !== "weather.gov" && h !== "www.weather.gov") ||
		u.pathname !== "/wrh/timeseries"
	)
		return null;
	const icao = (u.searchParams.get("site") ?? "").trim().toUpperCase();
	if (!/^[A-Z]{4}$/.test(icao)) return null;
	const sm = SLUG_DT_RE.exec(slug ?? "");
	const endIso = /^(\d{4})-(\d{2})-(\d{2})/.exec((endDate ?? "").trim());
	const y = sm?.[3] ? Number(sm[3]) : endIso ? Number(endIso[1]) : 0;
	const mo = sm?.[1]
		? (MO_IDX[sm[1].toLowerCase()] ?? 0)
		: endIso
			? Number(endIso[2])
			: 0;
	const d = sm?.[2] ? Number(sm[2]) : endIso ? Number(endIso[3]) : 0;
	if (y < 2020 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
	const tz = Object.hasOwn(VERIFIED_ICAO_TIMEZONES, icao)
		? VERIFIED_ICAO_TIMEZONES[icao]
		: undefined;
	if (tz) {
		const st = resolveLocalMidnightUtc(y, mo, d, tz);
		const nx = new Date(Date.UTC(y, mo - 1, d + 1));
		const en = resolveLocalMidnightUtc(
			nx.getUTCFullYear(),
			nx.getUTCMonth() + 1,
			nx.getUTCDate(),
			tz,
		);
		if (
			st !== null &&
			en !== null &&
			en - st >= 22 * HR_MS &&
			en - st <= 26 * HR_MS
		) {
			return {
				icao,
				dayStartUtcMs: st,
				dayEndUtcMs: en,
				timezoneVerified: true,
				sourceKind: "weather_gov",
			};
		}
	}
	const st = Date.UTC(y, mo - 1, d);
	return {
		icao,
		dayStartUtcMs: st,
		dayEndUtcMs: st + DAY_MS,
		timezoneVerified: false,
		sourceKind: "weather_gov",
	};
}

export function isLockboxDateExcluded(
	dayStartUtcMs: number,
	dayEndUtcMs: number,
	slug?: string | null,
	endDate?: string | null,
): boolean {
	if ((endDate ?? "").startsWith(LOCKBOX_DATE)) return true;
	if (/december-23-2026/i.test(slug ?? "")) return true;
	const mid = new Date((dayStartUtcMs + dayEndUtcMs) / 2)
		.toISOString()
		.slice(0, 10);
	return mid === LOCKBOX_DATE;
}

const minuteBin = (ms: number) =>
	Math.floor((((Math.floor(ms / 1000) % 3600) + 3600) % 3600) / 60);

/** Strictly causal routine minute detection using ONLY prior 7 days `[dayStart-7d, dayStart)`. */
export function filterRoutineCadenceCausal(
	allStationObs: readonly MetarObsPoint[],
	dayStartUtcMs: number,
	dayEndUtcMs: number,
): MetarLockObs[] {
	const seen = new Set<number>();
	const counts = new Map<number, number>();
	for (const r of allStationObs) {
		if (
			r.isSpeci ||
			r.obsMs < dayStartUtcMs - 7 * DAY_MS ||
			r.obsMs >= dayStartUtcMs
		)
			continue;
		const sec = Math.floor(r.obsMs / 1000);
		if (seen.has(sec)) continue;
		seen.add(sec);
		const b = minuteBin(r.obsMs);
		counts.set(b, (counts.get(b) ?? 0) + 1);
	}
	let dom: Set<number> | null = null;
	if (seen.size >= 10) {
		const cand = new Set<number>();
		let cov = 0;
		for (const [b, c] of counts) {
			if (c / seen.size >= 0.1) {
				cand.add(b);
				cov += c;
			}
		}
		let adj = false;
		for (const b of cand) if (cand.has((b + 1) % 60)) adj = true;
		if (cand.size >= 1 && cand.size <= 3 && !adj && cov / seen.size >= 0.75)
			dom = cand;
	}
	return allStationObs
		.filter((r) => r.obsMs >= dayStartUtcMs && r.obsMs < dayEndUtcMs)
		.sort((a, b) => a.obsMs - b.obsMs || Number(a.isSpeci) - Number(b.isSpeci))
		.map((r) => ({
			obsAtMs: r.obsMs,
			tempC: r.tenthsC / 10,
			isSpeci: r.isSpeci || (dom !== null && !dom.has(minuteBin(r.obsMs))),
		}));
}

export interface OosPricePt {
	readonly tsMs: number;
	readonly pYes: number;
}
export interface OosBracketSpec {
	readonly conditionId: string;
	readonly label: string;
	readonly minInclusive: number | null;
	readonly maxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly wonYes: 0 | 1;
}
export interface OosFillRow {
	readonly arm: OosArmId;
	readonly eventSlug: string;
	readonly conditionId: string;
	readonly icao: string;
	readonly unit: "C" | "F";
	readonly branch: OosBranch;
	readonly dayEndUtcMs: number;
	readonly quarter: string;
	readonly kind: "daily_high" | "daily_low";
	readonly iemGammaMatch: boolean;
	readonly priceSource: OosPriceSource;
	readonly placedAtMs: number;
	readonly won: 0 | 1;
	readonly pFill: number;
	readonly midNext: number | null;
	readonly feePerSh: number;
	readonly flags: number;
}

const quarterOf = (ms: number): string => {
	const d = new Date(ms);
	return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
};
const pxAtOrBefore = (
	pts: readonly OosPricePt[],
	atMs: number,
): OosPricePt | null => {
	let lo = 0;
	let hi = pts.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const m = (lo + hi) >> 1;
		const pt = pts[m] as OosPricePt;
		if (pt.tsMs <= atMs) {
			ans = m;
			lo = m + 1;
		} else hi = m - 1;
	}
	if (ans < 0) return null;
	const chosen = pts[ans] as OosPricePt;
	return atMs - chosen.tsMs <= MAX_STALE_MS ? chosen : null;
};
const nextPxIn = (
	pts: readonly OosPricePt[],
	minMs: number,
	maxMs: number,
): OosPricePt | null => {
	let lo = 0;
	let hi = pts.length - 1;
	let idx = pts.length;
	while (lo <= hi) {
		const m = (lo + hi) >> 1;
		if ((pts[m] as OosPricePt).tsMs >= minMs) {
			idx = m;
			hi = m - 1;
		} else lo = m + 1;
	}
	const pt = pts[idx];
	return pt && pt.tsMs <= maxMs ? pt : null;
};
const mkBook = (pSide: number, maker: boolean) => {
	if (maker) {
		const bb = floorToTick(pSide, 0.01);
		if (bb === null || bb <= 0 || bb >= 0.999) return null;
		return {
			bestBid: bb,
			bestAsk: Math.min(0.999, Number((bb + 0.01).toFixed(4))),
		};
	}
	const ba = floorToTick(pSide, 0.01);
	if (ba === null || ba <= 0.01 || ba > 0.999) return null;
	return {
		bestBid: Math.max(0.001, Number((ba - 0.01).toFixed(4))),
		bestAsk: ba,
	};
};
const bracketContains = (minI: number | null, maxI: number | null, v: number) =>
	(minI === null || v >= minI) && (maxI === null || v <= maxI);

export function finalCausalExtremum(
	obs: readonly MetarLockObs[],
	unit: "C" | "F",
	mode: "high" | "low",
): number | null {
	const r = obs.filter((o) => !o.isSpeci);
	const first = r[0];
	if (!first) return null;
	let ext = Math.round(first.tempC * 10);
	for (const o of r) {
		const t = Math.round(o.tempC * 10);
		if (mode === "high" ? t > ext : t < ext) ext = t;
	}
	return roundTenthsToWhole(ext, unit);
}

function firstDailyHighSignalObsMs(
	routine: readonly MetarLockObs[],
	unit: "C" | "F",
	icao: string,
	off: number,
	dayEndUtcMs: number,
	b: { minInclusive: number | null; maxInclusive: number | null },
	cfg: MetarLockConfig,
): number | null {
	for (let i = 1; i <= routine.length; i += 1) {
		const sub = routine.slice(0, i);
		const last = sub[sub.length - 1];
		if (!last) continue;
		const inp: MetarLockInput = {
			conditionId: "c",
			eventId: "e",
			eventSlug: "s",
			bracketLabel: "b",
			unit,
			bracketMinInclusive: b.minInclusive,
			bracketMaxInclusive: b.maxInclusive,
			yesTokenId: "y",
			noTokenId: "n",
			tickSize: 0.01,
			minOrderShares: 5,
			acceptingOrders: true,
			pendingReview: false,
			dayEndUtcMs,
			stationIcao: icao,
			stationUtcOffsetMin: off,
			alreadyEntered: false,
			metarObs: sub.slice(-256),
			nowMs: last.obsAtMs + 180_000,
			bookObservedAtMs: last.obsAtMs + 180_000,
			metarReceiptAtMs: last.obsAtMs + 180_000,
			yesBook: null,
			noBook: null,
			openOrders: [],
		};
		if (deriveMetarLockState(inp, cfg).signalKind !== "none") {
			return last.obsAtMs;
		}
	}
	return null;
}

/** Causal check whether a bracket ever forms a METAR lock signal (zero price/outcome peek). */
export function hasCausalMetarSignal(args: {
	readonly kind: "daily_high" | "daily_low";
	readonly obs: readonly MetarLockObs[];
	readonly unit: "C" | "F";
	readonly icao: string;
	readonly dayEndUtcMs: number;
	readonly bracket: {
		minInclusive: number | null;
		maxInclusive: number | null;
	};
}): boolean {
	const off = getStationUtcOffsetMin(args.dayEndUtcMs - 12 * HR_MS, args.icao);
	if (off === null || args.obs.length === 0) return false;
	const routine = args.obs.filter((o) => !o.isSpeci);
	if (routine.length === 0) return false;
	if (args.kind === "daily_high") {
		return (
			firstDailyHighSignalObsMs(
				routine,
				args.unit,
				args.icao,
				off,
				args.dayEndUtcMs,
				args.bracket,
				DEFAULT_METAR_LOCK_CONFIG,
			) !== null
		);
	}
	const firstRoutine = routine[0];
	if (!firstRoutine) return false;
	const minRise = args.unit === "C" ? 1 : 2;
	let loT = Math.round(firstRoutine.tempC * 10);
	let loMs = firstRoutine.obsAtMs;
	for (const o of routine) {
		const t = Math.round(o.tempC * 10);
		if (t < loT) {
			loT = t;
			loMs = o.obsAtMs;
		}
		const obsLo = roundTenthsToWhole(loT, args.unit);
		const lat = roundTenthsToWhole(t, args.unit);
		if (args.bracket.minInclusive !== null && obsLo < args.bracket.minInclusive)
			return true;
		const hr =
			((((o.obsAtMs + off * 60_000) % DAY_MS) + DAY_MS) % DAY_MS) / HR_MS;
		if (
			hr >= 9 &&
			(o.obsAtMs - loMs) / HR_MS >= 1.5 &&
			lat - obsLo >= minRise
		) {
			if (
				args.bracket.maxInclusive !== null &&
				args.bracket.maxInclusive <= obsLo - 1
			)
				return true;
			if (
				bracketContains(
					args.bracket.minInclusive,
					args.bracket.maxInclusive,
					obsLo,
				)
			)
				return true;
		}
	}
	return false;
}

function makePlannerInput(args: {
	eventSlug: string;
	icao: string;
	unit: "C" | "F";
	dayEndUtcMs: number;
	off: number;
	b: OosBracketSpec;
	obs: readonly MetarLockObs[];
	nowMs: number;
	latestObsAtMs: number;
	pubLagMs: number;
	yesBook: { bestBid: number; bestAsk: number } | null;
	noBook: { bestBid: number; bestAsk: number } | null;
	openOrders: readonly MetarLockOpenOrder[];
}): MetarLockInput {
	return {
		conditionId: args.b.conditionId,
		eventId: args.eventSlug,
		eventSlug: args.eventSlug,
		bracketLabel: args.b.label,
		unit: args.unit,
		bracketMinInclusive: args.b.minInclusive,
		bracketMaxInclusive: args.b.maxInclusive,
		yesTokenId: args.b.yesTokenId,
		noTokenId: args.b.noTokenId,
		tickSize: 0.01,
		minOrderShares: 5,
		acceptingOrders: true,
		pendingReview: false,
		dayEndUtcMs: args.dayEndUtcMs,
		stationIcao: args.icao,
		stationUtcOffsetMin: args.off,
		alreadyEntered: false,
		metarObs: args.obs.slice(-256),
		nowMs: args.nowMs,
		bookObservedAtMs: args.yesBook || args.noBook ? args.nowMs : null,
		metarReceiptAtMs: args.latestObsAtMs + args.pubLagMs,
		yesBook: args.yesBook,
		noBook: args.noBook,
		openOrders: args.openOrders,
	};
}

function evalMakerLifecycle(
	pts: readonly OosPricePt[],
	placedAtMs: number,
	cancelAtMs: number,
	side: "YES" | "NO",
	limitPx: number,
): { flags: number; fillTs: number | null; midNext: number | null } {
	let flags = 0;
	let fillTs: number | null = null;
	let strictTs: number | null = null;
	const m1c = floorToTick(limitPx - 0.01, 0.01) ?? -1;
	for (const pt of pts) {
		if (pt.tsMs <= placedAtMs) continue;
		if (pt.tsMs >= cancelAtMs) break;
		const ps = side === "YES" ? pt.pYes : 1 - pt.pYes;
		if (ps <= limitPx + 1e-9) {
			flags |= FLAG_TOUCH;
			if (fillTs === null) fillTs = pt.tsMs;
		}
		if (ps < limitPx - 1e-9) {
			flags |= FLAG_STRICT;
			if (strictTs === null) strictTs = pt.tsMs;
		}
		if (m1c > 0 && ps < m1c - 1e-9) flags |= FLAG_M1C;
	}
	const refTs = strictTs ?? fillTs;
	const nx =
		refTs !== null ? nextPxIn(pts, refTs + 300_000, refTs + HR_MS) : null;
	return {
		flags,
		fillTs: refTs,
		midNext: nx ? (side === "YES" ? nx.pYes : 1 - nx.pYes) : null,
	};
}

/** Runs REAL production `planMetarLockOrders` / `deriveMetarLockState` causally across 5 daily_high arms. */
export function simulateDailyHighEventWithProductionPlanner(args: {
	readonly eventSlug: string;
	readonly icao: string;
	readonly unit: "C" | "F";
	readonly dayEndUtcMs: number;
	readonly causalObs: readonly MetarLockObs[];
	readonly brackets: readonly OosBracketSpec[];
	readonly pricesByCond: ReadonlyMap<string, readonly OosPricePt[]>;
	readonly priceSourceByCond: ReadonlyMap<string, OosPriceSource>;
}): OosFillRow[] {
	const off = getStationUtcOffsetMin(args.dayEndUtcMs - 12 * HR_MS, args.icao);
	if (off === null || args.causalObs.length === 0) return [];
	const finHigh = finalCausalExtremum(args.causalObs, args.unit, "high");
	const winB = args.brackets.find((b) => b.wonYes === 1);
	const iemMatch =
		finHigh !== null &&
		winB !== undefined &&
		bracketContains(winB.minInclusive, winB.maxInclusive, finHigh);
	const quarter = quarterOf(args.dayEndUtcMs);
	const configs: Array<{
		arm: OosArmId;
		cfg: MetarLockConfig;
		pubLagMs: number;
		negCtrl?: boolean;
	}> = [
		{ arm: "ML_PROD_900s", cfg: DEFAULT_METAR_LOCK_CONFIG, pubLagMs: 180_000 },
		{
			arm: "ML_3600s",
			cfg: { ...DEFAULT_METAR_LOCK_CONFIG, maxLockAgeSec: 3600 },
			pubLagMs: 180_000,
		},
		{
			arm: "ML_DIAG_CROSS",
			cfg: { ...DEFAULT_METAR_LOCK_CONFIG, executionMode: "diagnostic_cross" },
			pubLagMs: 180_000,
		},
		{ arm: "ML_PUB_LAG_5M", cfg: DEFAULT_METAR_LOCK_CONFIG, pubLagMs: 300_000 },
		{
			arm: "ML_96_100_NEG_CTRL",
			cfg: DEFAULT_METAR_LOCK_CONFIG,
			pubLagMs: 180_000,
			negCtrl: true,
		},
	];
	const out: OosFillRow[] = [];
	const routineAll = args.causalObs.filter((o) => !o.isSpeci);
	for (const b of args.brackets) {
		const pts = args.pricesByCond.get(b.conditionId);
		if (!pts || pts.length === 0) continue;
		const src = args.priceSourceByCond.get(b.conditionId) ?? "ph5m";
		const firstSigObs = firstDailyHighSignalObsMs(
			routineAll,
			args.unit,
			args.icao,
			off,
			args.dayEndUtcMs,
			b,
			DEFAULT_METAR_LOCK_CONFIG,
		);
		if (firstSigObs === null) continue;
		for (const ac of configs) {
			const minDecisionMs = firstSigObs + ac.pubLagMs;
			const obsTimes = routineAll
				.map((o) => o.obsAtMs + ac.pubLagMs)
				.filter((t) => t >= minDecisionMs && t < args.dayEndUtcMs);
			const timesSet = new Set<number>(obsTimes);
			for (const pt of pts)
				if (pt.tsMs >= minDecisionMs && pt.tsMs < args.dayEndUtcMs)
					timesSet.add(pt.tsMs);
			const times = [...timesSet].sort((a, b2) => a - b2);
			for (const nowMs of times) {
				const vis = args.causalObs.filter(
					(o) => o.obsAtMs + ac.pubLagMs <= nowMs,
				);
				const latest = vis[vis.length - 1];
				if (!latest) continue;
				if (nowMs - latest.obsAtMs > 4200_000) continue;
				const px = pxAtOrBefore(pts, nowMs);
				if (!px) continue;
				if (ac.negCtrl) {
					const inp = makePlannerInput({
						eventSlug: args.eventSlug,
						icao: args.icao,
						unit: args.unit,
						dayEndUtcMs: args.dayEndUtcMs,
						off,
						b,
						obs: vis,
						nowMs,
						latestObsAtMs: latest.obsAtMs,
						pubLagMs: ac.pubLagMs,
						yesBook: null,
						noBook: null,
						openOrders: [],
					});
					const d = deriveMetarLockState(inp, ac.cfg);
					if (
						d.signalKind === "none" ||
						!d.targetSide ||
						d.lockActivatedAtMs === null
					)
						continue;
					const ageS = (nowMs - d.lockActivatedAtMs) / 1000;
					if (ageS < 0 || ageS > ac.cfg.maxLockAgeSec) continue;
					const pSide = d.targetSide === "YES" ? px.pYes : 1 - px.pYes;
					const bid = floorToTick(pSide, 0.01);
					if (
						bid === null ||
						bid < HARD_UPPER_TAIL_BAN_PRICE - 1e-9 ||
						bid > 0.995
					)
						continue;
					let cancelAt = Math.min(
						args.dayEndUtcMs,
						nowMs + ac.cfg.maxQuoteHoldSec * 1000,
					);
					let cFlag = FLAG_EXPIRED;
					for (const o of args.causalObs) {
						const t = o.obsAtMs + ac.pubLagMs;
						if (t <= nowMs || t >= cancelAt) continue;
						const dv = deriveMetarLockState(
							makePlannerInput({
								eventSlug: args.eventSlug,
								icao: args.icao,
								unit: args.unit,
								dayEndUtcMs: args.dayEndUtcMs,
								off,
								b,
								obs: args.causalObs.filter((x) => x.obsAtMs + ac.pubLagMs <= t),
								nowMs: t,
								latestObsAtMs: o.obsAtMs,
								pubLagMs: ac.pubLagMs,
								yesBook: null,
								noBook: null,
								openOrders: [],
							}),
							ac.cfg,
						);
						if (dv.lockInvalidated) {
							cancelAt = t;
							cFlag = FLAG_REWARM;
							break;
						}
					}
					const lc = evalMakerLifecycle(
						pts,
						nowMs,
						cancelAt,
						d.targetSide,
						bid,
					);
					out.push({
						arm: ac.arm,
						eventSlug: args.eventSlug,
						conditionId: b.conditionId,
						icao: args.icao,
						unit: args.unit,
						branch: d.signalKind,
						dayEndUtcMs: args.dayEndUtcMs,
						quarter,
						kind: "daily_high",
						iemGammaMatch: iemMatch,
						priceSource: src,
						placedAtMs: nowMs,
						won: d.targetSide === "YES" ? b.wonYes : ((1 - b.wonYes) as 0 | 1),
						pFill: r4(bid),
						midNext: lc.midNext !== null ? r4(lc.midNext) : null,
						feePerSh: 0,
						flags:
							lc.flags |
							((lc.flags & FLAG_TOUCH) === 0
								? cFlag === FLAG_REWARM
									? FLAG_REWARM
									: cancelAt < args.dayEndUtcMs
										? FLAG_EXPIRED
										: 0
								: 0),
					});
					break;
				}
				const isMaker = ac.cfg.executionMode === "maker_only";
				const yb = mkBook(px.pYes, isMaker);
				const nb = mkBook(1 - px.pYes, isMaker);
				const plan = planMetarLockOrders({
					input: makePlannerInput({
						eventSlug: args.eventSlug,
						icao: args.icao,
						unit: args.unit,
						dayEndUtcMs: args.dayEndUtcMs,
						off,
						b,
						obs: vis,
						nowMs,
						latestObsAtMs: latest.obsAtMs,
						pubLagMs: ac.pubLagMs,
						yesBook: yb,
						noBook: nb,
						openOrders: [],
					}),
					config: ac.cfg,
				});
				const ord = plan.orders[0];
				if (plan.status !== "ready" || !ord) continue;
				const side = ord.outcome;
				const won: 0 | 1 =
					side === "YES" ? b.wonYes : ((1 - b.wonYes) as 0 | 1);
				if (!isMaker) {
					const ask =
						(side === "YES" ? yb?.bestAsk : nb?.bestAsk) ?? ord.limitPrice;
					const nx = nextPxIn(pts, nowMs + 300_000, nowMs + HR_MS);
					out.push({
						arm: ac.arm,
						eventSlug: args.eventSlug,
						conditionId: b.conditionId,
						icao: args.icao,
						unit: args.unit,
						branch: ord.positionBranch,
						dayEndUtcMs: args.dayEndUtcMs,
						quarter,
						kind: "daily_high",
						iemGammaMatch: iemMatch,
						priceSource: src,
						placedAtMs: nowMs,
						won,
						pFill: r4(ask),
						midNext: nx ? r4(side === "YES" ? nx.pYes : 1 - nx.pYes) : null,
						feePerSh: computeLiveTakerFeeUsdc(1, ask, LIVE_FD),
						flags: FLAG_TAKER | FLAG_STRICT | FLAG_TOUCH,
					});
					break;
				}
				const resting: MetarLockOpenOrder = {
					orderId: "sim-1",
					tokenId: ord.tokenId,
					side: "BUY",
					price: ord.limitPrice,
					shares: ord.shares,
					placedAtMs: nowMs,
				};
				let cancelAt = Math.min(
					args.dayEndUtcMs,
					nowMs + ac.cfg.maxQuoteHoldSec * 1000,
				);
				let cFlag = cancelAt < args.dayEndUtcMs ? FLAG_EXPIRED : 0;
				for (const o of args.causalObs) {
					const t = o.obsAtMs + ac.pubLagMs;
					if (t <= nowMs || t > cancelAt) continue;
					const sub = args.causalObs.filter(
						(x) => x.obsAtMs + ac.pubLagMs <= t,
					);
					const cPlan = planMetarLockOrders({
						input: makePlannerInput({
							eventSlug: args.eventSlug,
							icao: args.icao,
							unit: args.unit,
							dayEndUtcMs: args.dayEndUtcMs,
							off,
							b,
							obs: sub,
							nowMs: t,
							latestObsAtMs: o.obsAtMs,
							pubLagMs: ac.pubLagMs,
							yesBook: null,
							noBook: null,
							openOrders: [resting],
						}),
						config: ac.cfg,
					});
					if (cPlan.cancellations.length > 0) {
						cancelAt = t;
						cFlag =
							cPlan.cancellations[0]?.reason === "rewarm_cancel"
								? FLAG_REWARM
								: FLAG_EXPIRED;
						break;
					}
				}
				const lc = evalMakerLifecycle(
					pts,
					nowMs,
					cancelAt,
					side,
					ord.limitPrice,
				);
				out.push({
					arm: ac.arm,
					eventSlug: args.eventSlug,
					conditionId: b.conditionId,
					icao: args.icao,
					unit: args.unit,
					branch: ord.positionBranch,
					dayEndUtcMs: args.dayEndUtcMs,
					quarter,
					kind: "daily_high",
					iemGammaMatch: iemMatch,
					priceSource: src,
					placedAtMs: nowMs,
					won,
					pFill: r4(ord.limitPrice),
					midNext: lc.midNext !== null ? r4(lc.midNext) : null,
					feePerSh: 0,
					flags: lc.flags | ((lc.flags & FLAG_TOUCH) === 0 ? cFlag : 0),
				});
				break;
			}
		}
	}
	return out;
}

function deriveDailyLowSignal(
	obs: readonly MetarLockObs[],
	unit: "C" | "F",
	off: number,
	b: OosBracketSpec,
): {
	branch: OosBranch | null;
	side: "YES" | "NO" | null;
	lockAtMs: number | null;
	invalidated: boolean;
} {
	const routine = obs.filter((o) => !o.isSpeci);
	const firstRoutine = routine[0];
	if (!firstRoutine)
		return { branch: null, side: null, lockAtMs: null, invalidated: false };
	const minRise = unit === "C" ? 1 : 2;
	let loT = Math.round(firstRoutine.tempC * 10);
	let loMs = firstRoutine.obsAtMs;
	let prevBr: OosBranch | null = null;
	let lockAtMs: number | null = null;
	let invalidated = false;
	for (const o of routine) {
		const t = Math.round(o.tempC * 10);
		if (t < loT) {
			loT = t;
			loMs = o.obsAtMs;
		}
		const obsLo = roundTenthsToWhole(loT, unit);
		const lat = roundTenthsToWhole(t, unit);
		const hr =
			((((o.obsAtMs + off * 60_000) % DAY_MS) + DAY_MS) % DAY_MS) / HR_MS;
		const postTrough =
			hr >= 9 && (o.obsAtMs - loMs) / HR_MS >= 1.5 && lat - obsLo >= minRise;
		let br: OosBranch | null = null;
		if (b.minInclusive !== null && obsLo < b.minInclusive)
			br = "low_eliminated_no";
		else if (
			postTrough &&
			b.maxInclusive !== null &&
			b.maxInclusive <= obsLo - 1
		)
			br = "low_below_no";
		else if (
			postTrough &&
			bracketContains(b.minInclusive, b.maxInclusive, obsLo)
		)
			br = "low_winner_yes";
		if (prevBr !== null && br !== prevBr) {
			invalidated = true;
			lockAtMs = null;
		}
		if (br !== null && lockAtMs === null) lockAtMs = o.obsAtMs;
		if (br === null) lockAtMs = null;
		prevBr = br;
	}
	return {
		branch: prevBr,
		side: prevBr === "low_winner_yes" ? "YES" : prevBr ? "NO" : null,
		lockAtMs,
		invalidated,
	};
}

/** Separate daily_low post-trough diagnostic (never mixed into poly.metar-lock daily_high). */
export function simulateDailyLowDiagnostic(args: {
	readonly eventSlug: string;
	readonly icao: string;
	readonly unit: "C" | "F";
	readonly dayEndUtcMs: number;
	readonly causalObs: readonly MetarLockObs[];
	readonly brackets: readonly OosBracketSpec[];
	readonly pricesByCond: ReadonlyMap<string, readonly OosPricePt[]>;
	readonly priceSourceByCond: ReadonlyMap<string, OosPriceSource>;
}): OosFillRow[] {
	const off = getStationUtcOffsetMin(args.dayEndUtcMs - 12 * HR_MS, args.icao);
	if (off === null || args.causalObs.length === 0) return [];
	const finLow = finalCausalExtremum(args.causalObs, args.unit, "low");
	const winB = args.brackets.find((b) => b.wonYes === 1);
	const iemMatch =
		finLow !== null &&
		winB !== undefined &&
		bracketContains(winB.minInclusive, winB.maxInclusive, finLow);
	const quarter = quarterOf(args.dayEndUtcMs);
	const pubLagMs = 180_000;
	const bands: Array<{ arm: OosArmId; lo: number; hi: number }> = [
		{ arm: "DL_POST_TROUGH_87_95", lo: 0.87, hi: 0.95 },
		{ arm: "DL_MID_BAND_50_85", lo: 0.5, hi: 0.85 },
	];
	const out: OosFillRow[] = [];
	const routineAll = args.causalObs.filter((o) => !o.isSpeci);
	const firstObs = routineAll[0];
	if (!firstObs) return [];
	const minDecisionMs = firstObs.obsAtMs + pubLagMs;
	for (const b of args.brackets) {
		const pts = args.pricesByCond.get(b.conditionId);
		if (!pts || pts.length === 0) continue;
		const src = args.priceSourceByCond.get(b.conditionId) ?? "ph5m";
		const timesSet = new Set<number>(
			routineAll
				.map((o) => o.obsAtMs + pubLagMs)
				.filter((t) => t >= minDecisionMs && t < args.dayEndUtcMs),
		);
		for (const pt of pts)
			if (pt.tsMs >= minDecisionMs && pt.tsMs < args.dayEndUtcMs)
				timesSet.add(pt.tsMs);
		const times = [...timesSet].sort((a, b2) => a - b2);
		for (const bd of bands) {
			for (const nowMs of times) {
				const vis = args.causalObs.filter((o) => o.obsAtMs + pubLagMs <= nowMs);
				if (vis.length === 0) continue;
				const st = deriveDailyLowSignal(vis, args.unit, off, b);
				if (!st.branch || !st.side || st.lockAtMs === null) continue;
				const ageS = (nowMs - st.lockAtMs) / 1000;
				if (ageS < 0 || ageS > 900) continue;
				const px = pxAtOrBefore(pts, nowMs);
				if (!px) continue;
				const bid = floorToTick(
					st.side === "YES" ? px.pYes : 1 - px.pYes,
					0.01,
				);
				if (bid === null || bid < bd.lo - 1e-9 || bid > bd.hi + 1e-9) continue;
				let cancelAt = Math.min(args.dayEndUtcMs, nowMs + HR_MS);
				let cFlag = cancelAt < args.dayEndUtcMs ? FLAG_EXPIRED : 0;
				for (const o of args.causalObs) {
					const t = o.obsAtMs + pubLagMs;
					if (t <= nowMs || t >= cancelAt) continue;
					const nxt = deriveDailyLowSignal(
						args.causalObs.filter((x) => x.obsAtMs + pubLagMs <= t),
						args.unit,
						off,
						b,
					);
					if (nxt.branch !== st.branch || nxt.invalidated) {
						cancelAt = t;
						cFlag = FLAG_REWARM;
						break;
					}
				}
				const lc = evalMakerLifecycle(pts, nowMs, cancelAt, st.side, bid);
				out.push({
					arm: bd.arm,
					eventSlug: args.eventSlug,
					conditionId: b.conditionId,
					icao: args.icao,
					unit: args.unit,
					branch: st.branch,
					dayEndUtcMs: args.dayEndUtcMs,
					quarter,
					kind: "daily_low",
					iemGammaMatch: iemMatch,
					priceSource: src,
					placedAtMs: nowMs,
					won: st.side === "YES" ? b.wonYes : ((1 - b.wonYes) as 0 | 1),
					pFill: r4(bid),
					midNext: lc.midNext !== null ? r4(lc.midNext) : null,
					feePerSh: 0,
					flags: lc.flags | ((lc.flags & FLAG_TOUCH) === 0 ? cFlag : 0),
				});
				break;
			}
		}
	}
	return out;
}

export interface HistoricalOosShardReceipt {
	readonly schemaVersion: 1;
	readonly shardId: string;
	readonly runId?: string | null;
	readonly startDate: string;
	readonly endDate: string;
	readonly lockboxDateExcluded: typeof LOCKBOX_DATE;
	readonly excludedLockboxDateEvents: number;
	readonly fetchedAtUtc: string;
	readonly eventsScanned: number;
	readonly highEventsAnalyzed: number;
	readonly lowEventsAnalyzed: number;
	readonly skippedUnverifiedTz: number;
	readonly skippedNoIem: number;
	readonly skippedNoPrice: number;
	readonly tradesTruncatedCount: number;
	readonly iemStationsFetched: number;
	readonly iemStationsFailed: number;
	// [slug, icao, unit, dayEndMs, quarter, kind(0=hi,1=lo), iemMatch(0/1), srcIdx]
	readonly events: Array<
		[string, string, "C" | "F", number, string, 0 | 1, 0 | 1, number]
	>;
	// [evIdx, armIdx, cid10, branchIdx, placedAtMs, won, pFill, midNextOrNull, feePerSh, flags (bits 6..7 = srcIdx)]
	readonly rows: Array<
		[
			number,
			number,
			string,
			number,
			number,
			0 | 1,
			number,
			number | null,
			number,
			number,
		]
	>;
}

export interface OosArmSliceSummary {
	readonly arm: OosArmId;
	readonly execMode: OosExecMode;
	readonly nSignals: number;
	readonly nFills: number;
	readonly fillRate: number;
	readonly nEvents: number;
	readonly winRate: number;
	readonly nUpsets: number;
	readonly avgCost: number;
	readonly roiPct: number | null;
	readonly totalNetPerSh: number;
	readonly eventClusteredT: number | null;
	readonly tBonf: number;
	readonly passesTBonf: boolean;
	readonly exTop3NetPerSh: number;
	readonly exTop5NetPerSh: number;
	readonly h1RoiPct: number | null;
	readonly h1Events: number;
	readonly h2RoiPct: number | null;
	readonly h2Events: number;
	readonly rewarmCancels: number;
	readonly expiredCancels: number;
	readonly zeroEdgeZeroUpsetProb: number | null;
	readonly t1PlusT3Cents: number | null;
	readonly t4DriftCents: number | null;
	readonly t5FeeCents: number | null;
	readonly maxReconErr: number | null;
}

export interface HistoricalOosAggregate {
	readonly shardsIncluded: number;
	readonly shardRunIds: Array<{
		shardId: string;
		runId: string | null;
		startDate: string;
		endDate: string;
		highEvents: number;
		lowEvents: number;
	}>;
	readonly lockboxDateExcluded: typeof LOCKBOX_DATE;
	readonly excludedLockboxDateEvents: number;
	readonly totalHighEventsAnalyzed: number;
	readonly totalLowEventsAnalyzed: number;
	readonly uniqueHighEventsWithSignals: number;
	readonly uniqueLowEventsWithSignals: number;
	readonly tradesTruncatedCount: number;
	readonly iemStationsFailedTotal: number;
	readonly iemGammaParity: {
		dailyHighMatched: number;
		dailyHighTotal: number;
		dailyLowMatched: number;
		dailyLowTotal: number;
		mismatchStations: Record<string, number>;
	};
	readonly arms: OosArmSliceSummary[];
	readonly prodByQuarter: Record<string, OosArmSliceSummary>;
	readonly prodByBranch: Record<string, OosArmSliceSummary>;
	readonly prodByRegion: Record<string, OosArmSliceSummary>;
	readonly prodByPriceSource: Record<string, OosArmSliceSummary>;
	readonly prodExMmmx: OosArmSliceSummary;
	readonly dailyLowVsHigh: DailyLowVsHighComparison;
}

function summarizeOosRows(
	arm: OosArmId,
	execMode: OosExecMode,
	rows: readonly OosFillRow[],
	nTrials = 7,
): OosArmSliceSummary {
	const tBonf = r4(bonferroniTThreshold(nTrials, 2));
	const fills = rows.filter((r) =>
		execMode === "taker_diag"
			? (r.flags & FLAG_TAKER) !== 0
			: execMode === "maker_strict"
				? (r.flags & FLAG_TAKER) === 0 && (r.flags & FLAG_STRICT) !== 0
				: execMode === "maker_touch"
					? (r.flags & FLAG_TAKER) === 0 && (r.flags & FLAG_TOUCH) !== 0
					: (r.flags & FLAG_TAKER) === 0 && (r.flags & FLAG_M1C) !== 0,
	);
	const rewarmCancels = rows.filter(
		(r) => (r.flags & FLAG_REWARM) !== 0,
	).length;
	const expiredCancels = rows.filter(
		(r) => (r.flags & FLAG_EXPIRED) !== 0,
	).length;
	if (fills.length === 0) {
		return {
			arm,
			execMode,
			nSignals: rows.length,
			nFills: 0,
			fillRate: 0,
			nEvents: 0,
			winRate: 0,
			nUpsets: 0,
			avgCost: 0,
			roiPct: null,
			totalNetPerSh: 0,
			eventClusteredT: null,
			tBonf,
			passesTBonf: false,
			exTop3NetPerSh: 0,
			exTop5NetPerSh: 0,
			h1RoiPct: null,
			h1Events: 0,
			h2RoiPct: null,
			h2Events: 0,
			rewarmCancels,
			expiredCancels,
			zeroEdgeZeroUpsetProb: null,
			t1PlusT3Cents: null,
			t4DriftCents: null,
			t5FeeCents: null,
			maxReconErr: null,
		};
	}
	const evObs: EventObservation[] = fills.map((f) => ({
		eventSlug: f.eventSlug,
		netUsd: f.won - f.pFill - f.feePerSh,
		costUsd: f.pFill + f.feePerSh,
		fills: 1,
		sortKeyMs: f.dayEndUtcMs,
	}));
	const st = computeEventClusteredStats(evObs, { nTrials });
	const byEv = clusterEventsBySlug(evObs);
	const ex5 = [...byEv]
		.sort((a, b) => b.netUsd - a.netUsd)
		.slice(5)
		.reduce((a, x) => a + x.netUsd, 0);
	const chrono = [...byEv].sort(
		(a, b) => a.sortKeyMs - b.sortKeyMs || a.slug.localeCompare(b.slug),
	);
	const mid = Math.floor(chrono.length / 2);
	const h1 = chrono.slice(0, mid);
	const h2 = chrono.slice(mid);
	const roiOf = (xs: typeof byEv) => {
		const c = xs.reduce((a, x) => a + x.costUsd, 0);
		return c > 0 ? r4((xs.reduce((a, x) => a + x.netUsd, 0) / c) * 100) : null;
	};
	const wins = fills.reduce((a, f) => a + f.won, 0);
	const avgCost = st.totalCostUsd / fills.length;
	let moN = 0;
	let sum13 = 0;
	let sum4 = 0;
	let sum5 = 0;
	let maxErr = 0;
	for (const f of fills) {
		if (f.midNext === null) continue;
		const mk = computeFiveTermMarkout({
			side: 1,
			shares: 1,
			fillPrice: f.pFill,
			midT: null,
			mid60: f.midNext,
			ySettle: f.won,
			feeUsd: f.feePerSh,
		});
		if (
			mk.t1PlusT3 === null ||
			mk.t4MacroDrift === null ||
			mk.reconErr === null
		)
			continue;
		moN += 1;
		sum13 += mk.t1PlusT3;
		sum4 += mk.t4MacroDrift;
		sum5 += mk.t5FeesSlip;
		if (mk.reconErr > maxErr) maxErr = mk.reconErr;
	}
	return {
		arm,
		execMode,
		nSignals: rows.length,
		nFills: fills.length,
		fillRate: r4(fills.length / Math.max(1, rows.length)),
		nEvents: st.nEvents,
		winRate: r4(wins / fills.length),
		nUpsets: fills.length - wins,
		avgCost: r4(avgCost),
		roiPct: st.roiPct,
		totalNetPerSh: st.totalNetUsd,
		eventClusteredT: st.tStat,
		tBonf,
		passesTBonf: st.passesTBonf,
		exTop3NetPerSh: st.exTop3NetUsd,
		exTop5NetPerSh: r4(ex5),
		h1RoiPct: roiOf(h1),
		h1Events: h1.length,
		h2RoiPct: roiOf(h2),
		h2Events: h2.length,
		rewarmCancels,
		expiredCancels,
		zeroEdgeZeroUpsetProb: r4(Math.min(1, avgCost ** fills.length)),
		t1PlusT3Cents: moN > 0 ? r4((sum13 / moN) * 100) : null,
		t4DriftCents: moN > 0 ? r4((sum4 / moN) * 100) : null,
		t5FeeCents: moN > 0 ? r4((sum5 / moN) * 100) : null,
		maxReconErr: moN > 0 ? Number(maxErr.toFixed(12)) : null,
	};
}

export function aggregateHistoricalOosShards(
	shards: readonly HistoricalOosShardReceipt[],
): HistoricalOosAggregate {
	const dedup = new Map<string, OosFillRow>();
	const hiEv = new Map<string, { icao: string; match: boolean }>();
	const loEv = new Map<string, { icao: string; match: boolean }>();
	let excludedLockbox = 0;
	let totalHi = 0;
	let totalLo = 0;
	let trunc = 0;
	let iemFail = 0;
	const shardRunIds: HistoricalOosAggregate["shardRunIds"] = [];
	for (const sh of shards) {
		excludedLockbox += sh.excludedLockboxDateEvents;
		totalHi += sh.highEventsAnalyzed;
		totalLo += sh.lowEventsAnalyzed;
		trunc += sh.tradesTruncatedCount;
		iemFail += sh.iemStationsFailed;
		shardRunIds.push({
			shardId: sh.shardId,
			runId: sh.runId ?? null,
			startDate: sh.startDate,
			endDate: sh.endDate,
			highEvents: sh.highEventsAnalyzed,
			lowEvents: sh.lowEventsAnalyzed,
		});
		for (const ev of sh.events) {
			const [slug, icao, , , , kind, match] = ev;
			(kind === 0 ? hiEv : loEv).set(slug, { icao, match: match === 1 });
		}
		for (const r of sh.rows) {
			const ev = sh.events[r[0]];
			const arm = OOS_ARMS[r[1]];
			const branch = OOS_BRANCHES[r[3]];
			if (!ev || !arm || !branch) continue;
			const [slug, icao, unit, dayEndUtcMs, quarter, kind, match, evSrcIdx] =
				ev;
			const key = `${arm}::${slug}::${r[2]}`;
			if (dedup.has(key)) continue;
			const rowFlags = r[9];
			const rowSrcIdx = (rowFlags >> 6) & 3;
			dedup.set(key, {
				arm,
				eventSlug: slug,
				conditionId: r[2],
				icao,
				unit,
				branch,
				dayEndUtcMs,
				quarter,
				kind: kind === 0 ? "daily_high" : "daily_low",
				iemGammaMatch: match === 1,
				priceSource: OOS_SOURCES[rowSrcIdx] ?? OOS_SOURCES[evSrcIdx] ?? "ph5m",
				placedAtMs: r[4],
				won: r[5],
				pFill: r[6],
				midNext: r[7],
				feePerSh: r[8],
				flags: rowFlags & 63,
			});
		}
	}
	const all = [...dedup.values()];
	const mismatchStations: Record<string, number> = {};
	const countParity = (m: Map<string, { icao: string; match: boolean }>) => {
		let ok = 0;
		for (const v of m.values()) {
			if (v.match) ok += 1;
			else mismatchStations[v.icao] = (mismatchStations[v.icao] ?? 0) + 1;
		}
		return ok;
	};
	const hiMatched = countParity(hiEv);
	const loMatched = countParity(loEv);
	const arms: OosArmSliceSummary[] = [];
	for (const arm of OOS_ARMS) {
		const rs = all.filter((r) => r.arm === arm);
		if (arm === "ML_DIAG_CROSS")
			arms.push(summarizeOosRows(arm, "taker_diag", rs));
		else {
			arms.push(summarizeOosRows(arm, "maker_strict", rs));
			arms.push(summarizeOosRows(arm, "maker_touch", rs));
			if (arm === "ML_PROD_900s" || arm === "ML_3600s")
				arms.push(summarizeOosRows(arm, "maker_m1c_strict", rs));
		}
	}
	const prod = all.filter((r) => r.arm === "ML_PROD_900s");
	const group = (fn: (r: OosFillRow) => string) => {
		const m = new Map<string, OosFillRow[]>();
		for (const r of prod) {
			const k = fn(r);
			const arr = m.get(k) ?? [];
			arr.push(r);
			m.set(k, arr);
		}
		return Object.fromEntries(
			[...m.entries()]
				.sort()
				.map(([k, v]) => [
					k,
					summarizeOosRows("ML_PROD_900s", "maker_strict", v),
				]),
		);
	};
	const toObs = (rs: readonly OosFillRow[]): EventObservation[] =>
		rs
			.filter(
				(r) => (r.flags & FLAG_STRICT) !== 0 && (r.flags & FLAG_TAKER) === 0,
			)
			.map((r) => ({
				eventSlug: r.eventSlug,
				netUsd: r.won - r.pFill,
				costUsd: r.pFill,
				fills: 1,
				sortKeyMs: r.dayEndUtcMs,
			}));
	return {
		shardsIncluded: shards.length,
		shardRunIds,
		lockboxDateExcluded: LOCKBOX_DATE,
		excludedLockboxDateEvents: excludedLockbox,
		totalHighEventsAnalyzed: totalHi,
		totalLowEventsAnalyzed: totalLo,
		uniqueHighEventsWithSignals: new Set(
			all.filter((r) => r.kind === "daily_high").map((r) => r.eventSlug),
		).size,
		uniqueLowEventsWithSignals: new Set(
			all.filter((r) => r.kind === "daily_low").map((r) => r.eventSlug),
		).size,
		tradesTruncatedCount: trunc,
		iemStationsFailedTotal: iemFail,
		iemGammaParity: {
			dailyHighMatched: hiMatched,
			dailyHighTotal: hiEv.size,
			dailyLowMatched: loMatched,
			dailyLowTotal: loEv.size,
			mismatchStations,
		},
		arms,
		prodByQuarter: group((r) => r.quarter),
		prodByBranch: group((r) => r.branch),
		prodByRegion: group((r) =>
			/^K[A-Z]{3}$/.test(r.icao) ? "US_F" : "INTL_C",
		),
		prodByPriceSource: group((r) => r.priceSource),
		prodExMmmx: summarizeOosRows(
			"ML_PROD_900s",
			"maker_strict",
			prod.filter((r) => r.icao !== "MMMX"),
		),
		dailyLowVsHigh: computeDailyLowVsHighComparison(
			toObs(prod),
			toObs(all.filter((r) => r.arm === "DL_POST_TROUGH_87_95")),
			{ nTrials: 7 },
		),
	};
}

// ===========================================================================
// Wave 1: Catalog Aggregation & Report Rendering
// ===========================================================================

interface RawCatalogMarket {
	conditionId?: string;
	eventSlug?: string;
	slug?: string;
	settled?: boolean;
	fills?: number;
	costUsdc?: number;
	netUsdc?: number | null;
	feesUsdc?: number;
	makerRebateUsdc?: number;
}
interface RawCatalogFill {
	t: number;
	conditionId: string;
	tokenId: string;
	price: number;
	shares: number;
	markout60sCents?: number | null;
	markout300sCents?: number | null;
}
interface RawCatalogArm {
	spec?: string;
	fillsCount?: number;
	feesUsdc?: number | null;
	makerRebateUsdc?: number | null;
	refusedByReason?: Record<string, number>;
	markets?: RawCatalogMarket[];
	fills?: RawCatalogFill[];
}
export interface HostedRunRecord {
	runId?: string;
	status?: string;
	bootId?: string;
	manifest?: { algorithmId?: string | null };
	summary?: {
		bootId?: string;
		durationSeconds?: number;
		tapeObjects?: number;
		tapeDownloadedObjects?: number;
		externalSignalCounts?: Record<string, number> | null;
		catalogArms?: RawCatalogArm[] | null;
	} | null;
}
export interface ContractSliceAggregate {
	marketsTotal: number;
	marketsSettled: number;
	marketsWithFills: number;
	settledMarketsWithFills: number;
	fills: number;
	filledShares: number;
	costUsdc: number;
	settledCostUsdc: number;
	settledNetUsdc: number;
	feesUsdc: number;
	makerRebateUsdc: number;
	mtmNetUsdc: number;
	m60MeanCents: number | null;
	m300MeanCents: number | null;
	t1HalfSpreadCents: null;
	t2IncentivesCents: 0;
	t3InstantToxCents: null;
	t1PlusT3Cents: number | null;
	t4ImpliedDriftCents: number | null;
	t5FeesSlipCents: number | null;
	reconErrCents: number | null;
	stats: EventClusteredStats;
	mtmDiagnosticStats: EventClusteredStats;
}
export interface ArmAggregate {
	algorithmId: string;
	spec: string;
	runsIncluded: number;
	totalFills: number;
	totalFeesUsdc: number;
	totalRebateUsdc: number;
	bug5373DailyLowFillsZero: boolean | null;
	dailyHigh: ContractSliceAggregate;
	dailyLow: ContractSliceAggregate;
	otherWeather: { markets: number; fills: number };
	nonWeather: { markets: number; fills: number };
	lowVsHigh: DailyLowVsHighComparison;
	refusedByReason: Record<string, number>;
}
export interface SeparateTradeMarkoutSummary {
	marketsSampled: number;
	simulatedFills: number;
	t1HalfSpreadCents: number | null;
	t2IncentivesCents: 0;
	t3InstantToxCents: number | null;
	t4MacroDriftCents: number | null;
	t5FeesSlipCents: 0;
	netCentsPerShare: number | null;
	maxReconErr: number | null;
}
export interface LiveMetaReceipt {
	runId?: string | null;
	fetchedAtUtc: string;
	conditionsChecked: number;
	fdDistribution: Record<string, number>;
	tickSizeDistribution: Record<string, number>;
	activeBookDepthByBand: Record<
		PriceBand,
		{
			nTokens: number;
			medSpreadCents25: number | null;
			sumBidDepthUsd2c: number;
		}
	>;
	passiveTradeMarkoutSeparate: {
		dailyHigh: SeparateTradeMarkoutSummary;
		dailyLow: SeparateTradeMarkoutSummary;
	};
}
export interface AuditReceipt {
	schemaVersion: 1;
	generatedAtUtc: string;
	workItem: "spike.5047";
	feedsStory: "story.5073";
	lockboxBootExcluded: "preview/cd7425ab858c";
	lockboxVerifiedUntouched: true;
	preRegisteredTrials: number;
	tapeDepth: {
		runsProcessed: number;
		bootsCovered: string[];
		uniqueWeatherConditions: number;
		uniqueDailyHighEvents: number;
		uniqueDailyLowEvents: number;
		distinctDates: string[];
		calendarDaysSpan: number;
		clears30dGate: boolean;
		clearsNEv20Gate: boolean;
	};
	runIds: Array<{
		bootId: string;
		algorithmId: string;
		runId: string;
		status: string;
		durationSeconds: number | null;
		tapeObjects: number | null;
		tapeDownloadedObjects: number | null;
		externalSignalCounts: Record<string, number> | null;
	}>;
	arms: ArmAggregate[];
	liveMeta: LiveMetaReceipt | null;
	historicalOos?: HistoricalOosAggregate | null;
	e0Ecology: typeof E0_WEATHER_COUNTERPARTY_ECOLOGY;
	verdict: {
		scopedVerdict: "UNPROVEN" | "BASELINE_REJECTED";
		liveCapitalGate: "BLOCK RELEASE";
		summary: string;
		testedScope: string;
		notTested: string;
		exemplarAttribution: string;
	};
	catalogSchemaLimitations: string[];
}

interface MutableSlice {
	marketsTotal: number;
	marketsSettled: number;
	marketsWithFills: number;
	settledMarketsWithFills: number;
	fills: number;
	filledShares: number;
	settledFilledShares: number;
	costUsdc: number;
	settledCostUsdc: number;
	settledNetUsdc: number;
	settledFeesUsdc: number;
	feesUsdc: number;
	makerRebateUsdc: number;
	mtmNetUsdc: number;
	m60Vals: number[];
	m300Vals: number[];
	settledM60Vals: number[];
	settledM60W: number;
	settledM60Sh: number;
	events: EventObservation[];
	mtmEvents: EventObservation[];
}
const emptySlice = (): MutableSlice => ({
	marketsTotal: 0,
	marketsSettled: 0,
	marketsWithFills: 0,
	settledMarketsWithFills: 0,
	fills: 0,
	filledShares: 0,
	settledFilledShares: 0,
	costUsdc: 0,
	settledCostUsdc: 0,
	settledNetUsdc: 0,
	settledFeesUsdc: 0,
	feesUsdc: 0,
	makerRebateUsdc: 0,
	mtmNetUsdc: 0,
	m60Vals: [],
	m300Vals: [],
	settledM60Vals: [],
	settledM60W: 0,
	settledM60Sh: 0,
	events: [],
	mtmEvents: [],
});
function finalizeSlice(
	s: MutableSlice,
	nTrials: number,
): ContractSliceAggregate {
	const m60 = mean(s.m60Vals);
	const m300 = mean(s.m300Vals);
	const sm60 =
		s.settledM60Sh > 0
			? r4(s.settledM60W / s.settledM60Sh)
			: mean(s.settledM60Vals);
	const t13 = sm60 ?? (m60 !== null ? r4(m60) : null);
	const t5 =
		s.settledFilledShares > 0
			? r4((-s.settledFeesUsdc / s.settledFilledShares) * 100)
			: s.filledShares > 0
				? r4((-s.feesUsdc / s.filledShares) * 100)
				: null;
	let t4: number | null = null;
	let err: number | null = null;
	if (s.settledFilledShares > 0 && sm60 !== null) {
		const netC = (s.settledNetUsdc / s.settledFilledShares) * 100;
		const feeC = (-s.settledFeesUsdc / s.settledFilledShares) * 100;
		t4 = r4(netC - sm60 - feeC);
		err = Number(Math.abs(sm60 + t4 + feeC - netC).toFixed(6));
	}
	return {
		marketsTotal: s.marketsTotal,
		marketsSettled: s.marketsSettled,
		marketsWithFills: s.marketsWithFills,
		settledMarketsWithFills: s.settledMarketsWithFills,
		fills: s.fills,
		filledShares: r4(s.filledShares),
		costUsdc: r4(s.costUsdc),
		settledCostUsdc: r4(s.settledCostUsdc),
		settledNetUsdc: r4(s.settledNetUsdc),
		feesUsdc: r4(s.feesUsdc),
		makerRebateUsdc: r4(s.makerRebateUsdc),
		mtmNetUsdc: r4(s.mtmNetUsdc),
		m60MeanCents: m60 !== null ? r4(m60) : null,
		m300MeanCents: m300 !== null ? r4(m300) : null,
		t1HalfSpreadCents: null,
		t2IncentivesCents: 0,
		t3InstantToxCents: null,
		t1PlusT3Cents: t13,
		t4ImpliedDriftCents: t4,
		t5FeesSlipCents: t5,
		reconErrCents: err,
		stats: computeEventClusteredStats(s.events, { nTrials }),
		mtmDiagnosticStats: computeEventClusteredStats(s.mtmEvents, { nTrials }),
	};
}

export function aggregateHostedCatalogRuns(
	runs: readonly HostedRunRecord[],
	liveMeta: LiveMetaReceipt | null = null,
	nTrials = PRE_REGISTERED_TRIALS,
	historicalOos: HistoricalOosAggregate | null = null,
): AuditReceipt {
	const boots = new Set<string>();
	const conds = new Set<string>();
	const hiEv = new Set<string>();
	const loEv = new Set<string>();
	const dates = new Set<string>();
	const runIds: AuditReceipt["runIds"] = [];
	const buckets = new Map<
		string,
		{
			algo: string;
			spec: string;
			n: number;
			hi: MutableSlice;
			lo: MutableSlice;
			ow: { markets: number; fills: number };
			nw: { markets: number; fills: number };
			ref: Record<string, number>;
			totF: number;
			totFee: number;
			totReb: number;
		}
	>();
	for (const run of runs) {
		if (run.status !== "done" || !run.summary?.catalogArms?.length) continue;
		const rawBoot = run.bootId ?? run.summary.bootId ?? "";
		if (!rawBoot)
			throw new Error(
				`MISSING_BOOT_ID: done run ${run.runId ?? "unknown"} missing bootId`,
			);
		const bootId = assertNonLockboxBoot(rawBoot);
		const algo = run.manifest?.algorithmId ?? "unknown";
		boots.add(bootId);
		runIds.push({
			bootId,
			algorithmId: algo,
			runId: run.runId ?? "unknown",
			status: run.status,
			durationSeconds: run.summary.durationSeconds ?? null,
			tapeObjects: run.summary.tapeObjects ?? null,
			tapeDownloadedObjects: run.summary.tapeDownloadedObjects ?? null,
			externalSignalCounts: run.summary.externalSignalCounts ?? null,
		});
		for (const arm of run.summary.catalogArms) {
			const spec = arm.spec ?? "UNKNOWN";
			const k = `${algo}::${spec}`;
			let b = buckets.get(k);
			if (!b) {
				b = {
					algo,
					spec,
					n: 0,
					hi: emptySlice(),
					lo: emptySlice(),
					ow: { markets: 0, fills: 0 },
					nw: { markets: 0, fills: 0 },
					ref: {},
					totF: 0,
					totFee: 0,
					totReb: 0,
				};
				buckets.set(k, b);
			}
			b.n += 1;
			b.totF += arm.fillsCount ?? 0;
			b.totFee += arm.feesUsdc ?? 0;
			b.totReb += arm.makerRebateUsdc ?? 0;
			for (const [rk, rv] of Object.entries(arm.refusedByReason ?? {})) {
				if (rk === "__proto__" || rk === "constructor" || rk === "prototype")
					continue;
				b.ref[rk] = (b.ref[rk] ?? 0) + (fin(rv) ? Number(rv) : 0);
			}
			const fm = new Map<string, RawCatalogFill[]>();
			for (const f of arm.fills ?? []) {
				const cid = String(f.conditionId ?? "").toLowerCase();
				const arr = fm.get(cid) ?? [];
				arr.push(f);
				fm.set(cid, arr);
			}
			for (const m of arm.markets ?? []) {
				const cid = String(m.conditionId ?? "").toLowerCase();
				const evSlug = String(m.eventSlug ?? m.slug ?? cid);
				const kind = classifyWeatherContract({
					eventSlug: evSlug,
					slug: m.slug ?? null,
				});
				const mf = fm.get(cid) ?? [];
				const fc = m.fills ?? mf.length;
				if (kind === "daily_high" || kind === "daily_low") {
					conds.add(cid);
					const dk = extractDateKey(evSlug);
					if (dk) dates.add(dk);
					(kind === "daily_high" ? hiEv : loEv).add(evSlug.toLowerCase());
				} else {
					const t = kind === "other_weather" ? b.ow : b.nw;
					t.markets += 1;
					t.fills += fc;
					continue;
				}
				const s = kind === "daily_high" ? b.hi : b.lo;
				s.marketsTotal += 1;
				if (m.settled) s.marketsSettled += 1;
				if (fc > 0) s.marketsWithFills += 1;
				s.fills += fc;
				const sh = mf.reduce((a, f) => a + (fin(f.shares) ? f.shares : 0), 0);
				const cost = fin(m.costUsdc) ? Number(m.costUsdc) : 0;
				const fees = fin(m.feesUsdc) ? Number(m.feesUsdc) : 0;
				const net = m.netUsdc != null && fin(m.netUsdc) ? Number(m.netUsdc) : 0;
				s.filledShares += sh;
				s.costUsdc += cost;
				s.feesUsdc += fees;
				s.makerRebateUsdc += fin(m.makerRebateUsdc)
					? Number(m.makerRebateUsdc)
					: 0;
				s.mtmNetUsdc += net;
				for (const f of mf) {
					if (f.markout60sCents != null && fin(f.markout60sCents)) {
						s.m60Vals.push(f.markout60sCents);
						if (m.settled) {
							s.settledM60Vals.push(f.markout60sCents);
							const fsh = fin(f.shares) && f.shares > 0 ? f.shares : 0;
							s.settledM60W += f.markout60sCents * fsh;
							s.settledM60Sh += fsh;
						}
					}
					if (f.markout300sCents != null && fin(f.markout300sCents))
						s.m300Vals.push(f.markout300sCents);
				}
				if (fc > 0)
					s.mtmEvents.push({
						eventSlug: evSlug,
						netUsd: net,
						costUsd: cost,
						fills: fc,
						sortKeyMs: mf[0]?.t ?? 0,
					});
				if (m.settled && fc > 0) {
					s.settledMarketsWithFills += 1;
					s.settledFilledShares += sh;
					s.settledCostUsdc += cost;
					s.settledNetUsdc += net;
					s.settledFeesUsdc += fees;
					s.events.push({
						eventSlug: evSlug,
						netUsd: net,
						costUsd: cost,
						fills: fc,
						sortKeyMs: mf[0]?.t ?? 0,
					});
				}
			}
		}
	}
	const armsOut: ArmAggregate[] = [...buckets.values()].map((b) => ({
		algorithmId: b.algo,
		spec: b.spec,
		runsIncluded: b.n,
		totalFills: b.totF,
		totalFeesUsdc: r4(b.totFee),
		totalRebateUsdc: r4(b.totReb),
		bug5373DailyLowFillsZero:
			b.algo === "poly.metar-lock" ? b.lo.fills === 0 : null,
		dailyHigh: finalizeSlice(b.hi, nTrials),
		dailyLow: finalizeSlice(b.lo, nTrials),
		otherWeather: b.ow,
		nonWeather: b.nw,
		lowVsHigh: computeDailyLowVsHighComparison(b.hi.events, b.lo.events, {
			nTrials,
		}),
		refusedByReason: b.ref,
	}));
	const distinctDates = [...dates].sort();
	const maxEv = Math.max(
		0,
		...armsOut.map((a) => a.dailyHigh.stats.nEvents + a.dailyLow.stats.nEvents),
	);
	const anyBug = armsOut.some((a) => a.bug5373DailyLowFillsZero === false);
	const mlDef = armsOut.find(
		(a) => a.algorithmId === "poly.metar-lock" && a.spec === "DEFAULT",
	);
	const summary = anyBug
		? "FAIL bug.5373 parity: daily_low fill leaked into poly.metar-lock."
		: `R2 FIFO underpowered (${distinctDates.length} date bucket(s) vs >=${MIN_DAYS_GATE}d; max settled events=${maxEv} vs nEv>=${MIN_EVENTS_GATE}). poly.metar-lock DEFAULT fills=${mlDef?.dailyHigh.fills ?? 0}. Historical OOS=${historicalOos ? `${historicalOos.totalHighEventsAnalyzed} high / ${historicalOos.totalLowEventsAnalyzed} low` : "none"}. Live capital stays BLOCK RELEASE.`;
	return {
		schemaVersion: 1,
		generatedAtUtc: new Date().toISOString(),
		workItem: "spike.5047",
		feedsStory: "story.5073",
		lockboxBootExcluded: "preview/cd7425ab858c",
		lockboxVerifiedUntouched: true,
		preRegisteredTrials: nTrials,
		tapeDepth: {
			runsProcessed: runIds.length,
			bootsCovered: [...boots].sort(),
			uniqueWeatherConditions: conds.size,
			uniqueDailyHighEvents: hiEv.size,
			uniqueDailyLowEvents: loEv.size,
			distinctDates,
			calendarDaysSpan: distinctDates.length,
			clears30dGate: distinctDates.length >= MIN_DAYS_GATE,
			clearsNEv20Gate: maxEv >= MIN_EVENTS_GATE,
		},
		runIds,
		arms: armsOut,
		liveMeta,
		historicalOos,
		e0Ecology: E0_WEATHER_COUNTERPARTY_ECOLOGY,
		verdict: {
			scopedVerdict: "UNPROVEN",
			liveCapitalGate: "BLOCK RELEASE",
			summary,
			testedScope:
				"Hosted EU poly-sandbox R2 FIFO replays across post-#993/#996 preview/ weather boots, live clob-markets/book/trades probe, and multi-quarter resolved historical METAR OOS (production planMetarLockOrders).",
			notTested:
				"Sealed lockbox preview/cd7425ab858c (date 2026-12-23 excluded), >=30d weather R2 archive, live order placement, rebates (>$200K/30d floor), and cross-event NegRisk CONVERSION.",
			exemplarAttribution:
				"BeefSlayer (+$98,797, 79.4% maker, 96-100c banned) and 0xcd154f05 (+$14,975, +33.11% daily_low / +21.88% daily_high) remain un-replicated on >=30d R2 FIFO.",
		},
		catalogSchemaLimitations: [
			"BacktestCatalogFillRow omits mid_t/side; Nautilus reports T1+T3=m60, T2=0, T4_implied, T5. Separate T1 vs T3 comes from EU live-meta /v2/trades (variable lag).",
			"Adjacent post-#993/#996 boots overlap by a few minutes; duplicate fills across boots are summed in MTM diagnostics, not changing UNPROVEN / BLOCK RELEASE.",
			"Historical OOS uses Data API v2 prices-history (5m Nov-Dec, 30m Oct) or v2/trades (Q2-Q3) without live L2 queue depth; cannot substitute for >=30d R2 L2 FIFO.",
		],
	};
}

export function shortArmLabel(spec: string): string {
	if (spec === "DEFAULT") return "DEFAULT (maker_only, 900s)";
	if (spec.includes("diagnostic_cross")) return "diagnostic_cross (TAKER fd)";
	if (spec.includes("metarSelector=none")) return "metarSelector=none";
	if (spec.includes("maxLockAgeSec=3600")) return "maxLockAgeSec=3600";
	if (spec.startsWith("poly-maker-core")) return "poly-maker-core (BUY hold)";
	const mode = /sellCycleMode=([a-z_]+)/.exec(spec)?.[1];
	const hi = /maxOpenPrice=([0-9.]+)/.exec(spec)?.[1];
	return mode
		? `osc:${mode}${hi ? ` <${Math.round(Number(hi) * 100)}c` : ""}`
		: spec.slice(0, 48);
}

export function renderMarkdownReport(receipt: AuditReceipt): string {
	const lines = [
		"# Weather METAR & Two-Sided Audit (`spike.5047` / `story.5073`)",
		"",
		`- **Verdict:** \`${receipt.verdict.scopedVerdict}\` · **Live capital:** \`${receipt.verdict.liveCapitalGate}\``,
		`- **Lockbox:** \`${receipt.lockboxBootExcluded}\` untouched (\`${receipt.lockboxVerifiedUntouched}\`)`,
		`- **R2 depth:** \`${receipt.tapeDepth.bootsCovered.length}\` boots (\`${receipt.tapeDepth.runsProcessed}\` runs), \`${receipt.tapeDepth.uniqueWeatherConditions}\` conds (\`${receipt.tapeDepth.uniqueDailyHighEvents}\` hi / \`${receipt.tapeDepth.uniqueDailyLowEvents}\` lo), \`${receipt.tapeDepth.calendarDaysSpan}\` date(s)`,
		`- **Trials (N):** \`${receipt.preRegisteredTrials}\` (\`t_bonf=${bonferroniTThreshold(receipt.preRegisteredTrials).toFixed(4)}\`)`,
		"",
		"| Algo | Arm | Low0 | Hi Fills/Settled/MTM/m60/m300/T5 | Lo Fills/Settled/MTM/m60 | mtm_t/exTop3 |",
		"| --- | --- | --- | --- | --- | --- |",
		...receipt.arms.map((a) => {
			const h = a.dailyHigh;
			const l = a.dailyLow;
			return `| \`${a.algorithmId}\` | \`${shortArmLabel(a.spec)}\` | ${a.bug5373DailyLowFillsZero === null ? "n/a" : a.bug5373DailyLowFillsZero ? "PASS" : "FAIL"} | ${h.fills}/$${h.settledNetUsdc.toFixed(2)}/$${h.mtmNetUsdc.toFixed(2)}/${h.t1PlusT3Cents ?? "n/a"}¢/${h.m300MeanCents ?? "n/a"}¢/${h.t5FeesSlipCents ?? "n/a"}¢ | ${l.fills}/$${l.settledNetUsdc.toFixed(2)}/$${l.mtmNetUsdc.toFixed(2)}/${l.m60MeanCents ?? "n/a"}¢ | ${h.mtmDiagnosticStats.tStat ?? "n/a"}/$${h.mtmDiagnosticStats.exTop3NetUsd.toFixed(2)} |`;
		}),
	];
	if (receipt.historicalOos) {
		const o = receipt.historicalOos;
		lines.push(
			"",
			`## Multi-Quarter Historical METAR OOS (\`${o.totalHighEventsAnalyzed}\` high / \`${o.totalLowEventsAnalyzed}\` low, lockbox \`${o.lockboxDateExcluded}\` excl=${o.excludedLockboxDateEvents})`,
			"| Arm | Mode | Sig | Fills | Ev | Win | Upsets | ROI% | t | exTop3 | exTop5 | H1% | H2% |",
			"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
			...o.arms.map(
				(r) =>
					`| \`${r.arm}\` | \`${r.execMode}\` | ${r.nSignals} | ${r.nFills} | ${r.nEvents} | ${(r.winRate * 100).toFixed(1)}% | ${r.nUpsets} | ${r.roiPct ?? "n/a"} | ${r.eventClusteredT ?? "n/a"} | ${r.exTop3NetPerSh} | ${r.exTop5NetPerSh} | ${r.h1RoiPct ?? "n/a"} | ${r.h2RoiPct ?? "n/a"} |`,
			),
		);
	}
	if (receipt.liveMeta) {
		const lm = receipt.liveMeta;
		lines.push(
			"",
			"## Live `fd` / `tick_size`",
			`- n=\`${lm.conditionsChecked}\`, fd=\`${JSON.stringify(lm.fdDistribution)}\`, tick=\`${JSON.stringify(lm.tickSizeDistribution)}\``,
		);
	}
	return lines.join("\n");
}

// ===========================================================================
// Network Runners (EU poly-sandbox)
// ===========================================================================

async function fetchText(
	url: string,
	timeoutMs = 20_000,
	retries = 3,
): Promise<string | null> {
	for (let i = 0; i <= retries; i += 1) {
		const ac = new AbortController();
		const tm = setTimeout(() => ac.abort(), timeoutMs);
		try {
			const res = await fetch(url, {
				headers: { "User-Agent": UA },
				signal: ac.signal,
			});
			if (res.status === 429 || res.status >= 500) {
				await res.body?.cancel().catch(() => undefined);
				if (i < retries) {
					await new Promise((r) => setTimeout(r, 900 * 2 ** i));
					continue;
				}
				return null;
			}
			if (!res.ok) {
				await res.body?.cancel().catch(() => undefined);
				return null;
			}
			return await res.text();
		} catch {
			if (i === retries) return null;
			await new Promise((r) => setTimeout(r, 700 * 2 ** i));
		} finally {
			clearTimeout(tm);
		}
	}
	return null;
}
async function fetchJson(url: string, timeoutMs = 15_000): Promise<unknown> {
	const txt = await fetchText(url, timeoutMs, 2);
	if (!txt) return null;
	try {
		return JSON.parse(txt);
	} catch {
		return null;
	}
}
async function mapLimit<T, R>(
	items: readonly T[],
	conc: number,
	fn: (x: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(conc, items.length) }, async () => {
			while (i < items.length) {
				const k = i++;
				out[k] = await fn(items[k] as T);
			}
		}),
	);
	return out;
}

const parseArr = (v: unknown): unknown[] => {
	if (Array.isArray(v)) return v;
	if (typeof v === "string") {
		try {
			const p: unknown = JSON.parse(v);
			return Array.isArray(p) ? p : [];
		} catch {
			return [];
		}
	}
	return [];
};

const SPECI_LINE_RE = /^\s*SPECI\b/i;

/** Parses IEM ASOS multi-station CSV (`station,valid,tmpc,metar`) grouped by ICAO. */
export function parseIemMultiStationCsv(
	csv: string,
	stnToIcao: ReadonlyMap<string, string>,
): Map<string, MetarObsPoint[]> {
	const out = new Map<string, MetarObsPoint[]>();
	const lines = csv.split(/\r?\n/);
	for (let i = 1; i < lines.length; i += 1) {
		const line = lines[i]?.trim();
		if (!line || line.startsWith("#")) continue;
		const c1 = line.indexOf(",");
		const c2 = c1 >= 0 ? line.indexOf(",", c1 + 1) : -1;
		const c3 = c2 >= 0 ? line.indexOf(",", c2 + 1) : -1;
		if (c3 < 0) continue;
		const stn = line.slice(0, c1).trim().toUpperCase();
		if (!stn) continue;
		const icao = stnToIcao.get(stn) ?? stn;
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
		const arr = out.get(icao) ?? [];
		arr.push({
			obsMs,
			tenthsC,
			isSpeci: SPECI_LINE_RE.test(rawOb),
			rawOb: rawOb || null,
		});
		out.set(icao, arr);
	}
	return out;
}

async function fetchIemBatch(
	entries: ReadonlyArray<[string, { min: number; max: number }]>,
	reportTypes: string,
): Promise<Map<string, MetarObsPoint[]> | null> {
	let minMs = Number.POSITIVE_INFINITY;
	let maxMs = Number.NEGATIVE_INFINITY;
	const stnToIcao = new Map<string, string>();
	const stnParams: string[] = [];
	for (const [icao, span] of entries) {
		minMs = Math.min(minMs, span.min);
		maxMs = Math.max(maxMs, span.max);
		const stn = /^K[A-Z]{3}$/.test(icao) ? icao.slice(1) : icao;
		stnToIcao.set(stn.toUpperCase(), icao);
		stnParams.push(`station=${encodeURIComponent(stn)}`);
	}
	const s = new Date(minMs - 8 * DAY_MS);
	const en = new Date(maxMs + DAY_MS);
	const url = `${IEM}?${stnParams.join("&")}&data=tmpc,metar&year1=${s.getUTCFullYear()}&month1=${s.getUTCMonth() + 1}&day1=${s.getUTCDate()}&year2=${en.getUTCFullYear()}&month2=${en.getUTCMonth() + 1}&day2=${en.getUTCDate()}&tz=Etc%2FUTC&format=onlycomma&latlon=no&elev=no&missing=M&trace=T&direct=no${reportTypes}`;
	const csv = await fetchText(url, 45_000, 4);
	if (!csv) return null;
	return parseIemMultiStationCsv(csv, stnToIcao);
}

async function runHistoricalOosShard(opts: {
	startDate: string;
	endDate: string;
	maxHigh: number;
	maxLow: number;
	shardId: string;
}): Promise<HistoricalOosShardReceipt> {
	const startMs = Date.parse(`${opts.startDate}T00:00:00Z`);
	const endMs = Date.parse(`${opts.endDate}T23:59:59Z`);
	if (!fin(startMs) || !fin(endMs) || startMs > endMs)
		throw new Error("invalid --start-date/--end-date");
	let excludedLockbox = 0;
	let skippedUnverifiedTz = 0;
	let eventsScanned = 0;
	interface DiscEv {
		slug: string;
		kind: "daily_high" | "daily_low";
		icao: string;
		unit: "C" | "F";
		dayStartMs: number;
		dayEndMs: number;
		brackets: OosBracketSpec[];
	}
	const discHigh: DiscEv[] = [];
	const discLow: DiscEv[] = [];
	const seenSlug = new Set<string>();
	// 3-day chunks prevent Gamma offset 422
	for (let t = startMs; t <= endMs; t += 3 * DAY_MS) {
		const dMin = `${new Date(t).toISOString().slice(0, 19)}Z`;
		const dMax = `${new Date(Math.min(endMs, t + 3 * DAY_MS - 1000)).toISOString().slice(0, 19)}Z`;
		for (let off = 0; off < 600; off += 100) {
			const raw = await fetchJson(
				`${GAMMA}/events?tag_slug=weather&closed=true&end_date_min=${dMin}&end_date_max=${dMax}&limit=100&offset=${off}`,
			);
			if (!Array.isArray(raw) || raw.length === 0) break;
			for (const evRaw of raw) {
				const ev = evRaw as Record<string, unknown>;
				eventsScanned += 1;
				const slug = String(ev.slug ?? "")
					.trim()
					.toLowerCase();
				if (!slug || seenSlug.has(slug)) continue;
				const kind = classifyWeatherContract({
					eventSlug: slug,
					question: String(ev.title ?? ""),
				});
				if (kind !== "daily_high" && kind !== "daily_low") continue;
				const mkts = Array.isArray(ev.markets)
					? (ev.markets as Record<string, unknown>[])
					: [];
				if (mkts.length < 5) continue;
				const resSrc = String(
					ev.resolutionSource ??
						mkts.find((m) => m.resolutionSource)?.resolutionSource ??
						"",
				);
				const endDate = String(ev.endDate ?? "");
				const w = parseExtendedMetarResolution(resSrc, slug, endDate);
				if (!w) continue;
				if (
					isLockboxDateExcluded(w.dayStartUtcMs, w.dayEndUtcMs, slug, endDate)
				) {
					excludedLockbox += 1;
					continue;
				}
				if (!w.timezoneVerified) {
					skippedUnverifiedTz += 1;
					continue;
				}
				let unit: "C" | "F" | null = null;
				const brackets: OosBracketSpec[] = [];
				let winners = 0;
				let bad = false;
				for (const m of mkts) {
					const cid = String(m.conditionId ?? "").toLowerCase();
					const lbl = String(m.groupItemTitle ?? m.question ?? "").trim();
					const b = parseBracketBounds(lbl);
					const toks = parseArr(m.clobTokenIds).map(String);
					const outs = parseArr(m.outcomes).map(String);
					const ps = parseArr(m.outcomePrices).map(Number);
					if (
						!/^0x[0-9a-f]{64}$/.test(cid) ||
						!b ||
						toks.length !== 2 ||
						ps.length !== 2
					) {
						bad = true;
						break;
					}
					const yi =
						outs.length === 2
							? Math.max(
									0,
									outs.findIndex((o) => /^yes$/i.test(o.trim())),
								)
							: 0;
					const ni = yi === 0 ? 1 : 0;
					const py = ps[yi];
					const yesTokenId = toks[yi];
					const noTokenId = toks[ni];
					if (
						py === undefined ||
						!yesTokenId ||
						!noTokenId ||
						!fin(py) ||
						(py > 0.01 && py < 0.99)
					) {
						bad = true;
						break;
					}
					const wonYes: 0 | 1 = py >= 0.99 ? 1 : 0;
					winners += wonYes;
					if (unit === null) unit = b.unit;
					else if (unit !== b.unit) {
						bad = true;
						break;
					}
					brackets.push({
						conditionId: cid,
						label: lbl.slice(0, 24),
						minInclusive: b.minInclusive,
						maxInclusive: b.maxInclusive,
						yesTokenId,
						noTokenId,
						wonYes,
					});
				}
				if (bad || !unit || winners !== 1) continue;
				seenSlug.add(slug);
				(kind === "daily_high" ? discHigh : discLow).push({
					slug,
					kind,
					icao: w.icao,
					unit,
					dayStartMs: w.dayStartUtcMs,
					dayEndMs: w.dayEndUtcMs,
					brackets,
				});
			}
			if (raw.length < 100) break;
		}
	}
	const sampleEven = (arr: DiscEv[], maxN: number) => {
		arr.sort((a, b) => a.dayEndMs - b.dayEndMs || a.slug.localeCompare(b.slug));
		if (arr.length <= maxN) return arr;
		const out: DiscEv[] = [];
		for (let i = 0; i < maxN; i += 1) {
			const item = arr[Math.floor((i * arr.length) / maxN)];
			if (item) out.push(item);
		}
		return out;
	};
	const picked = [
		...sampleEven(discHigh, opts.maxHigh),
		...sampleEven(discLow, opts.maxLow),
	];
	// 1 batch IEM GET per station covering [minDayStart-8d, maxDayEnd+1d]
	const byIcao = new Map<string, { min: number; max: number }>();
	for (const e of picked) {
		const c = byIcao.get(e.icao);
		if (!c) byIcao.set(e.icao, { min: e.dayStartMs, max: e.dayEndMs });
		else {
			c.min = Math.min(c.min, e.dayStartMs);
			c.max = Math.max(c.max, e.dayEndMs);
		}
	}
	const iemData = new Map<string, MetarObsPoint[]>();
	const usEntries: Array<[string, { min: number; max: number }]> = [];
	const intlEntries: Array<[string, { min: number; max: number }]> = [];
	for (const entry of byIcao.entries()) {
		if (/^K[A-Z]{3}$/.test(entry[0])) usEntries.push(entry);
		else intlEntries.push(entry);
	}
	const groups: Array<{
		entries: Array<[string, { min: number; max: number }]>;
		rt: string;
	}> = [
		{ entries: usEntries, rt: "&report_type=3" },
		{ entries: intlEntries, rt: "&report_type=3&report_type=4" },
	];
	let batchIdx = 0;
	for (const g of groups) {
		for (let i = 0; i < g.entries.length; i += 10) {
			if (batchIdx > 0) await new Promise((r) => setTimeout(r, 1_500));
			batchIdx += 1;
			const chunk = g.entries.slice(i, i + 10);
			const parsed = await fetchIemBatch(chunk, g.rt);
			if (parsed) {
				for (const [icao, obs] of parsed.entries()) iemData.set(icao, obs);
			} else {
				for (const single of chunk) {
					await new Promise((r) => setTimeout(r, 2_000));
					const one = await fetchIemBatch([single], g.rt);
					if (one) {
						for (const [icao, obs] of one.entries()) iemData.set(icao, obs);
					}
				}
			}
		}
	}
	let iemFail = 0;
	for (const icao of byIcao.keys()) {
		if (!iemData.get(icao)?.length) iemFail += 1;
	}

	let skippedNoIem = 0;
	let skippedNoPrice = 0;
	let tradesTrunc = 0;
	let hiAnalyzed = 0;
	let loAnalyzed = 0;
	const eventsTable: HistoricalOosShardReceipt["events"] = [];
	const rowsTable: HistoricalOosShardReceipt["rows"] = [];

	await mapLimit(picked, 3, async (e) => {
		const stObs = iemData.get(e.icao);
		if (!stObs?.length) {
			skippedNoIem += 1;
			return;
		}
		const causal = filterRoutineCadenceCausal(stObs, e.dayStartMs, e.dayEndMs);
		if (causal.filter((o) => !o.isSpeci).length < 4) {
			skippedNoIem += 1;
			return;
		}
		// Pre-filter brackets strictly via causal METAR signal (zero price/outcome peek)
		const active = e.brackets.filter((b) =>
			hasCausalMetarSignal({
				kind: e.kind,
				obs: causal,
				unit: e.unit,
				icao: e.icao,
				dayEndUtcMs: e.dayEndMs,
				bracket: b,
			}),
		);
		if (e.kind === "daily_high") hiAnalyzed += 1;
		else loAnalyzed += 1;
		const finExt = finalCausalExtremum(
			causal,
			e.unit,
			e.kind === "daily_high" ? "high" : "low",
		);
		const winB = e.brackets.find((b) => b.wonYes === 1);
		const iemMatch =
			finExt !== null &&
			winB !== undefined &&
			bracketContains(winB.minInclusive, winB.maxInclusive, finExt);
		const evIdx = eventsTable.length;
		eventsTable.push([
			e.slug,
			e.icao,
			e.unit,
			e.dayEndMs,
			quarterOf(e.dayEndMs),
			e.kind === "daily_high" ? 0 : 1,
			iemMatch ? 1 : 0,
			0,
		]);
		if (active.length === 0) return;

		const pxMap = new Map<string, OosPricePt[]>();
		const srcMap = new Map<string, OosPriceSource>();
		const sSec = Math.floor((e.dayStartMs - MAX_STALE_MS) / 1000);
		const eSec = Math.floor((e.dayEndMs + 2 * HR_MS) / 1000);
		await mapLimit(active, 4, async (b) => {
			for (const [bk, src] of [
				[300, "ph5m"],
				[1800, "ph30m"],
			] as const) {
				const raw = (await fetchJson(
					`${DATA}/v2/prices-history?token_id=${b.yesTokenId}&start=${sSec}&end=${eSec}&bucket_seconds=${bk}`,
				)) as { data?: Array<{ timestamp?: number; price?: number }> } | null;
				const pts: OosPricePt[] = [];
				for (const r of Array.isArray(raw?.data) ? raw.data : []) {
					if (
						typeof r.timestamp !== "number" ||
						!fin(r.timestamp) ||
						typeof r.price !== "number" ||
						!fin(r.price)
					) {
						continue;
					}
					pts.push({
						tsMs: r.timestamp > 1e12 ? r.timestamp : r.timestamp * 1000,
						pYes: Math.min(1, Math.max(0, r.price)),
					});
				}
				pts.sort((a, b2) => a.tsMs - b2.tsMs);
				if (pts.length >= 2) {
					pxMap.set(b.conditionId, pts);
					srcMap.set(b.conditionId, src);
					return;
				}
			}
			// Fallback to /v2/trades for Q2-Q3 2026
			const bySec = new Map<number, number>();
			for (const off of [0, 500]) {
				const raw = (await fetchJson(
					`${DATA}/v2/trades?condition=${b.conditionId}&taker_only=false&limit=500${off ? `&offset=${off}` : ""}`,
				)) as { data?: Record<string, unknown>[] } | null;
				const rows = Array.isArray(raw?.data) ? raw.data : [];
				let minTs = Number.POSITIVE_INFINITY;
				for (const r of rows) {
					const ts = Number(r.timestamp);
					const p = Number(r.price);
					if (!fin(ts) || !fin(p)) continue;
					minTs = Math.min(minTs, ts * 1000);
					const oi =
						typeof r.outcome_index === "number"
							? r.outcome_index
							: String(r.outcome ?? "")
										.trim()
										.toLowerCase() === "no"
								? 1
								: 0;
					bySec.set(Math.floor(ts), oi === 1 ? 1 - p : p);
				}
				if (rows.length < 500) break;
				if (off === 500 && minTs > e.dayStartMs) tradesTrunc += 1;
				if (minTs <= e.dayStartMs) break;
			}
			const pts = [...bySec.entries()]
				.sort((a, b2) => a[0] - b2[0])
				.map(([ts, pYes]) => ({ tsMs: ts * 1000, pYes }));
			if (pts.length >= 2) {
				pxMap.set(b.conditionId, pts);
				srcMap.set(b.conditionId, "trv2");
			}
		});
		if (pxMap.size === 0) {
			skippedNoPrice += 1;
			return;
		}
		const fills =
			e.kind === "daily_high"
				? simulateDailyHighEventWithProductionPlanner({
						eventSlug: e.slug,
						icao: e.icao,
						unit: e.unit,
						dayEndUtcMs: e.dayEndMs,
						causalObs: causal,
						brackets: active,
						pricesByCond: pxMap,
						priceSourceByCond: srcMap,
					})
				: simulateDailyLowDiagnostic({
						eventSlug: e.slug,
						icao: e.icao,
						unit: e.unit,
						dayEndUtcMs: e.dayEndMs,
						causalObs: causal,
						brackets: active,
						pricesByCond: pxMap,
						priceSourceByCond: srcMap,
					});
		const f0 = fills[0];
		if (!f0) return;
		const evTuple = eventsTable[evIdx];
		if (evTuple) evTuple[7] = Math.max(0, OOS_SOURCES.indexOf(f0.priceSource));
		for (const f of fills) {
			const srcBits =
				(Math.max(0, OOS_SOURCES.indexOf(f.priceSource)) & 3) << 6;
			// Dec-2026+ conditionIds share 0x02+event prefix and differ in trailing bytes.
			const cidKey =
				f.conditionId.length > 20
					? `${f.conditionId.slice(0, 12)}-${f.conditionId.slice(-6)}`
					: f.conditionId;
			rowsTable.push([
				evIdx,
				OOS_ARMS.indexOf(f.arm),
				cidKey,
				OOS_BRANCHES.indexOf(f.branch),
				f.placedAtMs,
				f.won,
				f.pFill,
				f.midNext,
				f.feePerSh,
				(f.flags & 63) | srcBits,
			]);
		}
	});
	return {
		schemaVersion: 1,
		shardId: opts.shardId,
		startDate: opts.startDate,
		endDate: opts.endDate,
		lockboxDateExcluded: LOCKBOX_DATE,
		excludedLockboxDateEvents: excludedLockbox,
		fetchedAtUtc: new Date().toISOString(),
		eventsScanned,
		highEventsAnalyzed: hiAnalyzed,
		lowEventsAnalyzed: loAnalyzed,
		skippedUnverifiedTz,
		skippedNoIem,
		skippedNoPrice,
		tradesTruncatedCount: tradesTrunc,
		iemStationsFetched: byIcao.size,
		iemStationsFailed: iemFail,
		events: eventsTable,
		rows: rowsTable,
	};
}

interface TradePt {
	tsSec: number;
	price: number;
	size: number;
	side: "BUY" | "SELL";
	outcomeIndex: number;
}
function simPassiveMarkout(
	trades: readonly TradePt[],
	yYes: 0 | 1,
	tickSize: number,
) {
	const pts = trades
		.map((t) => ({
			tsSec: t.tsSec,
			pYes: t.outcomeIndex === 1 ? 1 - t.price : t.price,
			size: t.size,
		}))
		.filter((t) => fin(t.pYes) && t.pYes > 0.01 && t.pYes < 0.99 && t.size > 0)
		.sort((a, b) => a.tsSec - b.tsSec);
	let fills = 0;
	let s1 = 0;
	let s3 = 0;
	let s4 = 0;
	let maxErr = 0;
	let last = -1;
	for (let i = 0; i < pts.length - 1; i += 1) {
		const a = pts[i];
		if (!a || a.tsSec - last < 300) continue;
		const quote =
			Math.floor((a.pYes - Math.max(tickSize, 0.01)) / tickSize) * tickSize;
		if (quote <= 0.01 || quote >= 0.99) continue;
		const fill = pts.find(
			(p, j) =>
				j > i &&
				p.tsSec >= a.tsSec + 1 &&
				p.tsSec <= a.tsSec + 300 &&
				p.pYes < quote,
		);
		const a60 = fill ? pts.find((p) => p.tsSec >= fill.tsSec + 60) : undefined;
		if (!fill || !a60) continue;
		const m = computeFiveTermMarkout({
			side: 1,
			shares: 1,
			fillPrice: quote,
			midT: a.pYes,
			mid60: a60.pYes,
			ySettle: yYes,
			feeUsd: 0,
		});
		if (
			m.t1HalfSpread === null ||
			m.t3InstantToxicity === null ||
			m.t4MacroDrift === null ||
			m.reconErr === null
		)
			continue;
		fills += 1;
		s1 += m.t1HalfSpread;
		s3 += m.t3InstantToxicity;
		s4 += m.t4MacroDrift;
		if (m.reconErr > maxErr) maxErr = m.reconErr;
		last = fill.tsSec;
	}
	return { fills, s1, s3, s4, maxErr };
}

async function runLiveMetaProbe(
	explicitCids: readonly string[],
): Promise<LiveMetaReceipt> {
	const fdDistribution: Record<string, number> = {};
	const tickSizeDistribution: Record<string, number> = {};
	const bandAgg = Object.fromEntries(
		(["<15c", "15-50c", "50-85c", "85-96c", "96-100c"] as PriceBand[]).map(
			(b) => [b, { sp: [] as number[], d: 0, n: 0 }],
		),
	) as Record<PriceBand, { sp: number[]; d: number; n: number }>;
	const [activeEv, closedEv] = await Promise.all([
		fetchJson(
			`${GAMMA}/events?active=true&closed=false&tag_slug=weather&order=volume24hr&ascending=false&limit=100`,
		),
		fetchJson(
			`${GAMMA}/events?closed=true&tag_slug=weather&order=endDate&ascending=false&limit=100`,
		),
	]);
	const activeToks: Array<{
		cond: string;
		tokenId: string;
		kind: "daily_high" | "daily_low";
	}> = [];
	const gTick = new Map<string, number>();
	const resolved: Array<{
		cond: string;
		kind: "daily_high" | "daily_low";
		yYes: 0 | 1;
	}> = [];
	const condSet = new Set(
		explicitCids
			.map((s) => s.trim().toLowerCase())
			.filter((s) => /^0x[0-9a-f]{64}$/.test(s)),
	);
	for (const evRaw of parseArr(activeEv)) {
		const e = evRaw as Record<string, unknown>;
		const kind = classifyWeatherContract({ eventSlug: String(e.slug ?? "") });
		if (kind !== "daily_high" && kind !== "daily_low") continue;
		for (const mk of parseArr(e.markets).slice(0, 3)) {
			const m = mk as Record<string, unknown>;
			const cid = String(m.conditionId ?? "").toLowerCase();
			if (/^0x[0-9a-f]{64}$/.test(cid)) condSet.add(cid);
			const tk = numOrNull(m.orderPriceMinTickSize ?? m.tickSize);
			if (cid && tk) gTick.set(cid, tk);
			const tid = String(parseArr(m.clobTokenIds)[0] ?? "");
			if (cid && tid && activeToks.filter((x) => x.kind === kind).length < 30)
				activeToks.push({ cond: cid, tokenId: tid, kind });
		}
	}
	for (const evRaw of parseArr(closedEv)) {
		const e = evRaw as Record<string, unknown>;
		const kind = classifyWeatherContract({ eventSlug: String(e.slug ?? "") });
		if (kind !== "daily_high" && kind !== "daily_low") continue;
		for (const mk of parseArr(e.markets)) {
			const m = mk as Record<string, unknown>;
			const cid = String(m.conditionId ?? "").toLowerCase();
			if (!/^0x[0-9a-f]{64}$/.test(cid)) continue;
			const tk = numOrNull(m.orderPriceMinTickSize ?? m.tickSize);
			if (tk) gTick.set(cid, tk);
			const ps = parseArr(m.outcomePrices).map(Number);
			const p0 = ps[0];
			const p1 = ps[1];
			const yYes: 0 | 1 | null =
				p0 !== undefined && p1 !== undefined
					? p0 >= 0.99 && p1 <= 0.01
						? 1
						: p1 >= 0.99 && p0 <= 0.01
							? 0
							: null
					: null;
			if (
				yYes !== null &&
				resolved.filter((x) => x.kind === kind).length < 30
			) {
				resolved.push({ cond: cid, kind, yYes });
				condSet.add(cid);
			}
		}
	}
	const condList = [...condSet].slice(0, 160);
	const tickByCond = new Map<string, number>();
	const seenTok = new Set(activeToks.map((x) => x.tokenId));
	await mapLimit(condList, 6, async (cid) => {
		const raw = await fetchJson(`${CLOB}/clob-markets/${cid}`);
		if (!raw) {
			fdDistribution.fetch_null = (fdDistribution.fetch_null ?? 0) + 1;
			return;
		}
		const t = parseClobMarketTelemetry(raw, cid);
		fdDistribution[t.fdKey] = (fdDistribution[t.fdKey] ?? 0) + 1;
		const eff = t.tickSize ?? gTick.get(cid) ?? null;
		const k =
			t.tickSize !== null
				? `clob:${t.tickSize}`
				: eff !== null
					? `gamma:${eff}`
					: "missing";
		tickSizeDistribution[k] = (tickSizeDistribution[k] ?? 0) + 1;
		if (eff !== null) tickByCond.set(cid, eff);
		if (
			t.acceptingOrders &&
			t.yesTokenId &&
			!seenTok.has(t.yesTokenId) &&
			activeToks.length < 80
		) {
			seenTok.add(t.yesTokenId);
			activeToks.push({ cond: cid, tokenId: t.yesTokenId, kind: "daily_high" });
		}
	});
	await mapLimit(activeToks, 6, async (it) => {
		const raw = await fetchJson(`${CLOB}/book?token_id=${it.tokenId}`);
		if (!raw) return;
		const bt = parseBookTelemetry(raw);
		if (bt.tickSize !== null) {
			tickSizeDistribution[`book:${bt.tickSize}`] =
				(tickSizeDistribution[`book:${bt.tickSize}`] ?? 0) + 1;
			if (!tickByCond.has(it.cond)) tickByCond.set(it.cond, bt.tickSize);
		}
		if (bt.mid25 !== null && bt.spreadCents25 !== null) {
			const ag = bandAgg[priceBandFor(bt.mid25)];
			ag.n += 1;
			ag.sp.push(bt.spreadCents25);
			ag.d += bt.bidDepthUsdTop2c;
		}
	});
	const sumSep = async (
		kind: "daily_high" | "daily_low",
	): Promise<SeparateTradeMarkoutSummary> => {
		const sub = resolved.filter((x) => x.kind === kind);
		let fills = 0;
		let s1 = 0;
		let s3 = 0;
		let s4 = 0;
		let maxErr = 0;
		await mapLimit(sub, 4, async (tgt) => {
			const raw = await fetchJson(
				`${DATA}/v2/trades?condition_id=${tgt.cond}&taker_only=false&limit=500`,
			);
			const rows = Array.isArray(raw)
				? raw
				: parseArr((raw as { data?: unknown } | null)?.data);
			const pts: TradePt[] = [];
			for (const row of rows) {
				const r = row as Record<string, unknown>;
				const ts = Number(r.timestamp);
				const p = Number(r.price);
				const sz = Number(r.size);
				const side = String(r.side ?? "").toUpperCase();
				const oi =
					typeof r.outcome_index === "number"
						? r.outcome_index
						: String(r.outcome ?? "")
									.trim()
									.toLowerCase() === "no"
							? 1
							: 0;
				if (fin(ts) && fin(p) && fin(sz) && (side === "BUY" || side === "SELL"))
					pts.push({ tsSec: ts, price: p, size: sz, side, outcomeIndex: oi });
			}
			const sm = simPassiveMarkout(
				pts,
				tgt.yYes,
				tickByCond.get(tgt.cond) ?? 0.01,
			);
			fills += sm.fills;
			s1 += sm.s1;
			s3 += sm.s3;
			s4 += sm.s4;
			if (sm.maxErr > maxErr) maxErr = sm.maxErr;
		});
		if (!fills)
			return {
				marketsSampled: sub.length,
				simulatedFills: 0,
				t1HalfSpreadCents: null,
				t2IncentivesCents: 0,
				t3InstantToxCents: null,
				t4MacroDriftCents: null,
				t5FeesSlipCents: 0,
				netCentsPerShare: null,
				maxReconErr: null,
			};
		const t1 = r4((s1 / fills) * 100);
		const t3 = r4((s3 / fills) * 100);
		const t4 = r4((s4 / fills) * 100);
		return {
			marketsSampled: sub.length,
			simulatedFills: fills,
			t1HalfSpreadCents: t1,
			t2IncentivesCents: 0,
			t3InstantToxCents: t3,
			t4MacroDriftCents: t4,
			t5FeesSlipCents: 0,
			netCentsPerShare: r4(t1 + t3 + t4),
			maxReconErr: Number(maxErr.toFixed(12)),
		};
	};
	const [dailyHigh, dailyLow] = await Promise.all([
		sumSep("daily_high"),
		sumSep("daily_low"),
	]);
	const activeBookDepthByBand = Object.fromEntries(
		(
			Object.entries(bandAgg) as Array<
				[PriceBand, { sp: number[]; d: number; n: number }]
			>
		).map(([b, v]) => {
			const s = [...v.sp].sort((a, b2) => a - b2);
			const med = s[Math.floor(s.length / 2)];
			return [
				b,
				{
					nTokens: v.n,
					medSpreadCents25: med !== undefined ? r4(med) : null,
					sumBidDepthUsd2c: r2(v.d),
				},
			];
		}),
	) as LiveMetaReceipt["activeBookDepthByBand"];
	return {
		fetchedAtUtc: new Date().toISOString(),
		conditionsChecked: condList.length,
		fdDistribution,
		tickSizeDistribution,
		activeBookDepthByBand,
		passiveTradeMarkoutSeparate: { dailyHigh, dailyLow },
	};
}

export function buildFixtureReceipt(): AuditReceipt {
	const mk = (
		bootId: string,
		algo: string,
		runId: string,
		spec: string,
		markets: RawCatalogMarket[],
		fills: RawCatalogFill[],
		ref: Record<string, number>,
	): HostedRunRecord => ({
		runId,
		status: "done",
		bootId,
		manifest: { algorithmId: algo },
		summary: {
			bootId,
			durationSeconds: 42,
			tapeObjects: 1000,
			tapeDownloadedObjects: 0,
			externalSignalCounts: { "awc_metar:metar_obs": 500 },
			catalogArms: [
				{
					spec,
					fillsCount: fills.length,
					feesUsdc: markets.reduce((a, m) => a + (m.feesUsdc ?? 0), 0),
					makerRebateUsdc: 0,
					refusedByReason: ref,
					markets,
					fills,
				},
			],
		},
	});
	return aggregateHostedCatalogRuns([
		mk(
			"ea332cbd3760",
			"poly.metar-lock",
			"fixture-ml-1",
			"DEFAULT",
			[
				{
					conditionId: `0x${"1".repeat(64)}`,
					eventSlug: "highest-temperature-in-nyc-on-december-30-2026",
					settled: true,
					fills: 1,
					costUsdc: 10,
					netUsdc: 1.1,
					feesUsdc: 0,
				},
				{
					conditionId: `0x${"2".repeat(64)}`,
					eventSlug: "lowest-temperature-in-nyc-on-december-30-2026",
					settled: true,
					fills: 0,
					costUsdc: 0,
					netUsdc: 0,
					feesUsdc: 0,
				},
			],
			[
				{
					t: 1_700_000_000_000,
					conditionId: `0x${"1".repeat(64)}`,
					tokenId: "t1",
					price: 0.9,
					shares: 11.1111,
					markout60sCents: 1.5,
					markout300sCents: 2.0,
				},
			],
			{
				"non_daily_high_weather_market:daily_low": 100,
				lock_window_expired: 50,
			},
		),
		mk(
			"ea332cbd3760",
			"poly.market-maker.two-sided",
			"fixture-mm-1",
			"poly-maker-oscillator-cycle",
			[
				{
					conditionId: `0x${"3".repeat(64)}`,
					eventSlug: "highest-temperature-in-nyc-on-december-30-2026",
					settled: true,
					fills: 1,
					costUsdc: 5,
					netUsdc: 0.5,
					feesUsdc: 0,
				},
				{
					conditionId: `0x${"4".repeat(64)}`,
					eventSlug: "lowest-temperature-in-nyc-on-december-30-2026",
					settled: true,
					fills: 1,
					costUsdc: 5,
					netUsdc: 0.8,
					feesUsdc: 0,
				},
			],
			[
				{
					t: 1_700_000_000_000,
					conditionId: `0x${"3".repeat(64)}`,
					tokenId: "t3",
					price: 0.25,
					shares: 20,
					markout60sCents: 0.5,
					markout300sCents: 1.0,
				},
				{
					t: 1_700_000_000_000,
					conditionId: `0x${"4".repeat(64)}`,
					tokenId: "t4",
					price: 0.2,
					shares: 25,
					markout60sCents: 0.8,
					markout300sCents: 1.2,
				},
			],
			{},
		),
	]);
}

const getFlag = (argv: readonly string[], name: string): string | null => {
	const i = argv.indexOf(name);
	return i === -1 ? null : (argv[i + 1] ?? null);
};
const writeJsonBounded = (p: string, obj: unknown, maxBytes?: number): void => {
	const txt = JSON.stringify(obj, null, maxBytes ? 0 : 2);
	if (maxBytes && Buffer.byteLength(txt, "utf8") > maxBytes) {
		throw new Error(
			`payload ${Buffer.byteLength(txt, "utf8")} B > ${maxBytes} B`,
		);
	}
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, `${txt}\n`, "utf8");
};
export function collectConditionIdArgs(argv: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i += 1) {
		const t = argv[i] ?? "";
		if (t === "--condition-ids") out.push(...(argv[++i] ?? "").split(","));
		else if (t.startsWith("--cids=")) out.push(...t.slice(7).split(","));
	}
	return out.map((s) => s.trim().toLowerCase()).filter(Boolean);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const mode = getFlag(argv, "--mode") ?? "fixture";
	const outFlag = getFlag(argv, "--out");
	const envRf = process.env.POLY_RESEARCH_RESULT_FILE;
	if (mode === "fixture") {
		const r = buildFixtureReceipt();
		if (outFlag) writeJsonBounded(resolve(outFlag), r);
		console.log(renderMarkdownReport(r));
		return;
	}
	if (mode === "live-meta") {
		const r = await runLiveMetaProbe(collectConditionIdArgs(argv));
		const t = envRf ?? outFlag;
		if (t) writeJsonBounded(resolve(t), r, MAX_LIVE_META_RESULT_BYTES);
		console.log(JSON.stringify(r));
		return;
	}
	if (mode === "historical-oos") {
		const startDate = getFlag(argv, "--start-date") ?? "2026-12-01";
		const endDate = getFlag(argv, "--end-date") ?? "2026-12-29";
		const maxHigh = Number(getFlag(argv, "--max-high") ?? 150);
		const maxLow = Number(getFlag(argv, "--max-low") ?? 60);
		const shardId = getFlag(argv, "--shard-id") ?? `${startDate}_${endDate}`;
		const r = await runHistoricalOosShard({
			startDate,
			endDate,
			maxHigh,
			maxLow,
			shardId,
		});
		const t = envRf ?? outFlag;
		if (t) writeJsonBounded(resolve(t), r, MAX_OOS_RESULT_BYTES);
		console.log(
			JSON.stringify({
				shardId: r.shardId,
				highEvents: r.highEventsAnalyzed,
				lowEvents: r.lowEventsAnalyzed,
				rows: r.rows.length,
				exclLockbox: r.excludedLockboxDateEvents,
			}),
		);
		return;
	}
	if (mode === "aggregate") {
		const runsDir = getFlag(argv, "--runs-dir");
		if (!runsDir) throw new Error("--mode aggregate requires --runs-dir");
		const runs = readdirSync(resolve(runsDir))
			.filter((f) => f.endsWith(".json") && !f.endsWith(".cli.json"))
			.sort()
			.map(
				(f) =>
					JSON.parse(
						readFileSync(join(resolve(runsDir), f), "utf8"),
					) as HostedRunRecord,
			);
		let lm: LiveMetaReceipt | null = null;
		const lmPath = getFlag(argv, "--live-meta");
		if (lmPath) {
			const raw = JSON.parse(
				readFileSync(resolve(lmPath), "utf8"),
			) as LiveMetaReceipt & { resultJson?: LiveMetaReceipt; runId?: string };
			lm = raw.resultJson
				? {
						...raw.resultJson,
						runId: raw.runId ?? raw.resultJson.runId ?? null,
					}
				: raw;
		}
		let oos: HistoricalOosAggregate | null = null;
		const oosDir = getFlag(argv, "--historical-oos-dir");
		if (oosDir) {
			const shards = readdirSync(resolve(oosDir))
				.filter((f) => f.endsWith(".json"))
				.sort()
				.map((f) => {
					const raw = JSON.parse(
						readFileSync(join(resolve(oosDir), f), "utf8"),
					) as HistoricalOosShardReceipt & {
						resultJson?: HistoricalOosShardReceipt;
						runId?: string;
					};
					return raw.resultJson
						? {
								...raw.resultJson,
								runId: raw.runId ?? raw.resultJson.runId ?? null,
							}
						: raw;
				});
			oos = aggregateHistoricalOosShards(shards);
		}
		const r = aggregateHostedCatalogRuns(runs, lm, PRE_REGISTERED_TRIALS, oos);
		if (outFlag) writeJsonBounded(resolve(outFlag), r);
		console.log(renderMarkdownReport(r));
		return;
	}
	throw new Error(`unknown --mode "${mode}"`);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main()
		.then(() => {
			// Ensure Node 22 undici keep-alive sockets do not stall container exit after result.json is written.
			process.stdout.write("", () => process.exit(0));
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
