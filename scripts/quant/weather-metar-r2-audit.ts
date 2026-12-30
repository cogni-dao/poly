#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/weather-metar-r2-audit`
 * Purpose: Sterile post-PR-#993/#996 weather R2 FIFO replay audit and EU live
 *   metadata/L2/trade probe for `poly.metar-lock` (BeefSlayer post-peak fresh
 *   lock) and two-sided bracket spread MM (`0xcd154f05` hypothesis across both
 *   `daily_high` and preserved `daily_low` markets).
 * Scope: Read-only research CLI under `scripts/quant/`. Uses only safe Node
 *   builtins (`fs`, `path`, `url`, `crypto`) and `fetch` so `--mode live-meta`
 *   executes under EU `poly-sandbox` Node 22 `--permission` (`<= 65,536` B).
 *   Zero runtime edits, zero wallet keys, zero orders.
 * Invariants:
 *   - LOCKBOX_UNTOUCHED: `preview/cd7425ab858c` throws immediately.
 *   - BUG_5373_PARITY: verifies 0 `daily_low` fills on every `poly.metar-lock` arm.
 *   - FIVE_TERM_CONSERVATION: `T1+T2+T3+T4+T5 === net` (or `T1T3+T2+T4+T5 === net`
 *     when `mid_t` is omitted by catalog fill schema), error `< 1e-12`.
 *   - ANTI_FALSE_KILL: scoped `UNPROVEN` / `BASELINE_REJECTED` only; live capital
 *     stays `BLOCK RELEASE`.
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
export const PRE_REGISTERED_TRIALS = 8; // 4 poly.metar-lock + 4 two-sided
export const MIN_DAYS_GATE = 30;
export const MIN_EVENTS_GATE = 20;
export const MAX_LIVE_META_RESULT_BYTES = 24_000;
export const DUST_MIN_SHARES = 25;

const EPS = 1e-12;
const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const UA = "CogniPoly-Research/1.0";

export const POST_993_996_WEATHER_BOOTS: readonly WeatherBootSpec[] =
	Object.freeze([
		{
			bootId: "23444e44d474",
			windowUtc: "2026-12-30T05:15..05:42Z",
			era: "post_993_pre_996",
			buildSha: "726f7b241",
			approxMb: 134.4,
		},
		{
			bootId: "ed6a4c401ead",
			windowUtc: "2026-12-30T05:38..06:07Z",
			era: "post_993_pre_996",
			buildSha: "0b1e868fe",
			approxMb: 135.6,
		},
		{
			bootId: "699bc5771ccd",
			windowUtc: "2026-12-30T06:04..06:16Z",
			era: "post_996",
			buildSha: "1a447f608",
			approxMb: 48.1,
		},
		{
			bootId: "d20da5b81a8b",
			windowUtc: "2026-12-30T06:15..06:31Z",
			era: "post_996",
			buildSha: "3dbf52b00",
			approxMb: 30.3,
		},
		{
			bootId: "e5529549f785",
			windowUtc: "2026-12-30T06:30..07:21Z",
			era: "post_996",
			buildSha: "18a3b21c6",
			approxMb: 84.0,
		},
		{
			bootId: "f760f0037543",
			windowUtc: "2026-12-30T07:20..07:43Z",
			era: "post_996",
			buildSha: "3642fb241",
			approxMb: 36.4,
		},
		{
			bootId: "ea332cbd3760",
			windowUtc: "2026-12-30T07:39..07:49Z",
			era: "post_996",
			buildSha: "7e0a3fcf9",
			approxMb: 15.5,
		},
		{
			bootId: "cc8894dee037",
			windowUtc: "2026-12-30T07:48..07:59Z",
			era: "post_996",
			buildSha: "81e5c5133",
			approxMb: 17.0,
		},
		{
			bootId: "ce0ee2a6cf56",
			windowUtc: "2026-12-30T07:57..08:20Z",
			era: "post_996",
			buildSha: "32afb5856",
			approxMb: 33.8,
		},
		{
			bootId: "36722226b820",
			windowUtc: "2026-12-30T08:18..09:28Z",
			era: "post_996",
			buildSha: "b05144a14",
			approxMb: 126.7,
		},
		{
			bootId: "beb568bd1769",
			windowUtc: "2026-12-30T09:23..10:18Z",
			era: "post_996",
			buildSha: "8eeec83a2",
			approxMb: 100.9,
		},
	]);

export const E0_WEATHER_COUNTERPARTY_ECOLOGY = Object.freeze({
	metar_lock_beefslayer: {
		strategy: "poly.metar-lock (BeefSlayer post-peak fresh-lock [0.87,0.95])",
		whoOnOtherSide:
			"Discretionary weather bettors and lagging static resting quotes across 48+ airport timezones.",
		whyTheyAcceptNegativeEv:
			"Entertainment, timezone inattention, and 84.5-313.8s METAR polling/update lag after afternoon peak temperature locks.",
		whyFasterDesksLeaveIt:
			"Thin per-bracket top-bid notional (~$603 across 23 books, median 20sh queue) falls below institutional HFT capital floors.",
		complete: true,
	},
	two_sided_bracket_mm_0xcd15: {
		strategy:
			"0xcd154f05 two-sided bracket spread MM (daily_high & preserved daily_low)",
		whoOnOtherSide:
			"Impatient retail directional weather bettors crossing 2-6c spreads across 4+ brackets/event (<50c cheap brackets and daily_low).",
		whyTheyAcceptNegativeEv:
			"Entertainment, forecast conviction, and impatience paying half-spread to enter or exit intraday before resolution.",
		whyFasterDesksLeaveIt:
			"Fragmented 60+ global cities x 9-11 brackets with thin L1 depth ($50-$500), distinct daily_low vs daily_high METAR physics, and ~$15K/9mo realized wallet scale.",
		complete: true,
	},
});

const LOW_TEMP_RE =
	/\b(?:lowest|minimum|min|coldest)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:low|min(?:imum)?)\s+temp(?:erature)?\b|\blow\s+temp(?:erature)?\b/i;
const HIGH_TEMP_RE =
	/\b(?:highest|maximum|max)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:high|max(?:imum)?)\s+temp(?:erature)?\b/i;
const HIGH_WORD_RE = /\b(?:highest|maximum|max|high)\b/i;
const LOW_WORD_RE = /\b(?:lowest|minimum|min|coldest|low)\b/i;
const OTHER_WEATHER_RE =
	/\b(?:weather|rainfall|rain|snow(?:ed|ing|fall)?|precipitation|hurricane|tornado|celsius|fahrenheit|temperature|°\s*[cf])\b/i;
const CITY_DAY_RE =
	/^(highest|lowest)-temperature-in-([a-z0-9-]+)-on-([a-z0-9-]+)$/i;
const DATE_SUFFIX_RE = /-on-([a-z]+-\d{1,2}-\d{4})$/i;

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const r5 = (n: number): number => Math.round(n * 100_000) / 100_000;
const fin = Number.isFinite;

export function assertNonLockboxBoot(bootId: string): string {
	const cleaned = bootId
		.trim()
		.toLowerCase()
		.replace(/^preview\//, "")
		.replace(/^\/+|\/+$/g, "");
	if (LOCKBOX_BOOT_IDS.has(cleaned)) {
		throw new Error(
			`LOCKBOX_VIOLATION: boot "${bootId}" is sealed lockbox and must never be read or replayed`,
		);
	}
	return cleaned;
}

export function classifyWeatherContract(input: {
	eventSlug?: string | null;
	slug?: string | null;
	question?: string | null;
}): WeatherContractKind {
	const combined = [input.eventSlug, input.slug, input.question]
		.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
		.join(" ")
		.toLowerCase()
		.replace(/['’]+/g, "")
		.replace(/[-_]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!combined) return "non_weather";
	const hasLowPhrase = LOW_TEMP_RE.test(combined);
	const hasHighPhrase = HIGH_TEMP_RE.test(combined);
	const mentionsTemp = /\btemp(?:erature)?\b/.test(combined);
	const hasLow = hasLowPhrase || (mentionsTemp && LOW_WORD_RE.test(combined));
	const hasHigh =
		hasHighPhrase || (mentionsTemp && HIGH_WORD_RE.test(combined));
	if (hasLow && hasHigh) return "other_weather";
	if (hasLow) return "daily_low";
	if (hasHigh) return "daily_high";
	if (OTHER_WEATHER_RE.test(combined)) return "other_weather";
	return "non_weather";
}

export function extractCityDayKey(eventSlug: string): string | null {
	const m = CITY_DAY_RE.exec(eventSlug.trim().toLowerCase());
	if (!m) return null;
	const kind = m[1] === "highest" ? "daily_high" : "daily_low";
	return `${kind}:${m[2]}:${m[3]}`;
}

export function extractDateKey(eventSlug: string): string | null {
	const m = DATE_SUFFIX_RE.exec(eventSlug.trim().toLowerCase());
	return m?.[1] ?? null;
}

export function priceBandFor(price: number): PriceBand {
	if (price < 0.15) return "<15c";
	if (price < 0.5) return "15-50c";
	if (price < 0.85) return "50-85c";
	if (price < 0.96) return "85-96c";
	return "96-100c";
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
	if (!fd?.to || !fin(shares) || !fin(price)) return 0;
	if (shares <= 0 || price <= 0 || price >= 1) return 0;
	const base = price * (1 - price);
	if (base <= 0 || fd.r <= 0) return 0;
	return r5(shares * fd.r * base ** fd.e);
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

function parsePosNum(v: unknown): number | null {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
	return fin(n) && n > 0 ? n : null;
}

export function parseClobMarketTelemetry(
	raw: unknown,
	fallbackCondId = "",
): ClobMarketTelemetry {
	const o =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	const fdRaw =
		typeof o.fd === "object" && o.fd !== null
			? (o.fd as Record<string, unknown>)
			: typeof o.feeSchedule === "object" && o.feeSchedule !== null
				? (o.feeSchedule as Record<string, unknown>)
				: null;
	let fd: FeeDescriptor | null = null;
	if (fdRaw) {
		const rVal = Number(fdRaw.r ?? fdRaw.rate);
		const eVal = Number(fdRaw.e ?? fdRaw.exponent);
		const toVal = fdRaw.to ?? fdRaw.takerOnly ?? fdRaw.taker_only;
		if (fin(rVal) && rVal >= 0 && fin(eVal) && eVal >= 0) {
			fd = { r: rVal, e: eVal, to: toVal !== false };
		}
	}
	const fdKey = fd ? `r=${fd.r},e=${fd.e},to=${fd.to}` : "missing";
	const tickSize =
		parsePosNum(o.tick_size) ??
		parsePosNum(o.minimum_tick_size) ??
		parsePosNum(o.ts) ??
		null;
	const minOrderSize =
		parsePosNum(o.min_order_size) ?? parsePosNum(o.mos) ?? null;
	const negRisk =
		typeof o.neg_risk === "boolean"
			? o.neg_risk
			: typeof o.nr === "boolean"
				? o.nr
				: null;
	const acceptingOrders =
		typeof o.accepting_orders === "boolean"
			? o.accepting_orders
			: typeof o.ao === "boolean"
				? o.ao
				: null;
	const tokens = Array.isArray(o.t)
		? o.t
		: Array.isArray(o.tokens)
			? o.tokens
			: [];
	let yesTokenId: string | null = null;
	let noTokenId: string | null = null;
	for (const tok of tokens) {
		if (typeof tok !== "object" || tok === null) continue;
		const tr = tok as Record<string, unknown>;
		const label = String(tr.o ?? tr.outcome ?? "")
			.trim()
			.toLowerCase();
		const tid = String(tr.t ?? tr.token_id ?? "").trim();
		if (!tid) continue;
		if (label === "yes") yesTokenId = tid;
		else if (label === "no") noTokenId = tid;
	}
	return {
		conditionId: String(o.condition_id ?? o.c ?? fallbackCondId).toLowerCase(),
		tickSize,
		fd,
		fdKey,
		feesEnabled: fd ? fd.to && fd.r > 0 : null,
		minOrderSize,
		negRisk,
		acceptingOrders,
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
			if (typeof lv !== "object" || lv === null) continue;
			const r = lv as Record<string, unknown>;
			const p = Number(r.price);
			const s = Number(r.size);
			if (fin(p) && p > 0 && p < 1 && fin(s) && s > 0) out.push([p, s]);
		}
		out.sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0]));
		return out;
	};
	const bids = norm(o.bids, true);
	const asks = norm(o.asks, false);
	let cumBid = 0;
	let bestBid25: number | null = null;
	for (const [p, s] of bids) {
		cumBid += s;
		if (cumBid >= minShares) {
			bestBid25 = p;
			break;
		}
	}
	let cumAsk = 0;
	let bestAsk25: number | null = null;
	for (const [p, s] of asks) {
		cumAsk += s;
		if (cumAsk >= minShares) {
			bestAsk25 = p;
			break;
		}
	}
	const mid25 =
		bestBid25 !== null && bestAsk25 !== null && bestAsk25 > bestBid25
			? (bestBid25 + bestAsk25) / 2
			: null;
	const spreadCents25 =
		bestBid25 !== null && bestAsk25 !== null && bestAsk25 >= bestBid25
			? r4((bestAsk25 - bestBid25) * 100)
			: null;
	const b0 = bids[0]?.[0] ?? 0;
	const a0 = asks[0]?.[0] ?? 1;
	const bidDepthUsdTop2c = bids
		.filter(([p]) => b0 - p <= 0.02 + 1e-9)
		.reduce((acc, [p, s]) => acc + p * s, 0);
	const askDepthUsdTop2c = asks
		.filter(([p]) => p - a0 <= 0.02 + 1e-9)
		.reduce((acc, [p, s]) => acc + p * s, 0);
	return {
		tickSize: parsePosNum(o.tick_size),
		minOrderSize: parsePosNum(o.min_order_size),
		bestBid25,
		bestAsk25,
		mid25,
		spreadCents25,
		bidDepthUsdTop2c: r2(bidDepthUsdTop2c),
		askDepthUsdTop2c: r2(askDepthUsdTop2c),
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

/**
 * Exact 5-term markout decomposition per share:
 *   net = s*(mid_t - p) + Incentives - s*(mid_t - mid_{t+60s})
 *       - s*(mid_{t+60s} - Y_settle) - Fees/Slip
 * When `midT` is omitted (e.g. Nautilus `BacktestCatalogFillRow`), `t1HalfSpread`
 * and `t3InstantToxicity` are explicitly `null` while `t1PlusT3 = s*(mid60 - p)`
 * and conservation holds identically to `< 1e-12`.
 */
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
	const t2Incentives = (inp.incentivesUsd ?? 0) / sh;
	const t5FeesSlip = -(inp.feeUsd ?? 0) / sh;
	const t1HalfSpread =
		inp.midT !== null && fin(inp.midT) ? s * (inp.midT - inp.fillPrice) : null;
	const t3InstantToxicity =
		inp.midT !== null && fin(inp.midT) && inp.mid60 !== null && fin(inp.mid60)
			? -s * (inp.midT - inp.mid60)
			: null;
	const t1PlusT3 =
		inp.mid60 !== null && fin(inp.mid60)
			? s * (inp.mid60 - inp.fillPrice)
			: null;
	const m300 =
		inp.mid300 !== undefined && inp.mid300 !== null && fin(inp.mid300)
			? s * (inp.mid300 - inp.fillPrice)
			: null;
	const t4MacroDrift =
		inp.ySettle !== null && inp.mid60 !== null && fin(inp.mid60)
			? -s * (inp.mid60 - inp.ySettle)
			: null;
	const netPerShare =
		inp.ySettle !== null
			? s * (inp.ySettle - inp.fillPrice) + t2Incentives + t5FeesSlip
			: null;
	let reconErr: number | null = null;
	if (netPerShare !== null && t4MacroDrift !== null) {
		if (t1HalfSpread !== null && t3InstantToxicity !== null) {
			reconErr = Math.abs(
				t1HalfSpread +
					t2Incentives +
					t3InstantToxicity +
					t4MacroDrift +
					t5FeesSlip -
					netPerShare,
			);
		} else if (t1PlusT3 !== null) {
			reconErr = Math.abs(
				t1PlusT3 + t2Incentives + t4MacroDrift + t5FeesSlip - netPerShare,
			);
		}
	}
	return {
		side: s,
		t1HalfSpread,
		t2Incentives,
		t3InstantToxicity,
		t1PlusT3,
		m300,
		t4MacroDrift,
		t5FeesSlip,
		netPerShare,
		reconErr,
	};
}

function erf(x: number): number {
	const sign = x >= 0 ? 1 : -1;
	const ax = Math.abs(x);
	const t = 1 / (1 + 0.3275911 * ax);
	const y =
		1 -
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
			t +
			0.254829592) *
			t *
			Math.exp(-ax * ax);
	return sign * y;
}

export function normalCdf(z: number): number {
	return 0.5 * (1 + erf(z / Math.SQRT2));
}

/** Acklam rational inverse standard normal approximation (error < 1.15e-9). */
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
	const pLow = 0.02425;
	const pHigh = 1 - pLow;
	if (p < pLow) {
		const q = Math.sqrt(-2 * Math.log(p));
		return (
			((((((c[0] as number) * q + (c[1] as number)) * q + (c[2] as number)) *
				q +
				(c[3] as number)) *
				q +
				(c[4] as number)) *
				q +
				(c[5] as number)) /
			(((((d[0] as number) * q + (d[1] as number)) * q + (d[2] as number)) * q +
				(d[3] as number)) *
				q +
				1)
		);
	}
	if (p <= pHigh) {
		const q = p - 0.5;
		const r = q * q;
		return (
			(((((((a[0] as number) * r + (a[1] as number)) * r + (a[2] as number)) *
				r +
				(a[3] as number)) *
				r +
				(a[4] as number)) *
				r +
				(a[5] as number)) *
				q) /
			((((((b[0] as number) * r + (b[1] as number)) * r + (b[2] as number)) *
				r +
				(b[3] as number)) *
				r +
				(b[4] as number)) *
				r +
				1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - p));
	return (
		-(
			(((((c[0] as number) * q + (c[1] as number)) * q + (c[2] as number)) * q +
				(c[3] as number)) *
				q +
				(c[4] as number)) *
				q +
			(c[5] as number)
		) /
		(((((d[0] as number) * q + (d[1] as number)) * q + (d[2] as number)) * q +
			(d[3] as number)) *
			q +
			1)
	);
}

export function bonferroniTThreshold(nTrials: number, zFloor = 2): number {
	const n = Math.max(1, Math.trunc(nTrials));
	return Math.max(zFloor, inverseNormalCdf(1 - 0.05 / n));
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

function sampleSd(xs: readonly number[]): number | null {
	if (xs.length < 2) return null;
	const mu = xs.reduce((a, b) => a + b, 0) / xs.length;
	const v =
		xs.reduce((acc, x) => acc + (x - mu) * (x - mu), 0) / (xs.length - 1);
	return Math.sqrt(Math.max(0, v));
}

function clusterEventsBySlug(events: readonly EventObservation[]): Array<{
	slug: string;
	netUsd: number;
	costUsd: number;
	fills: number;
	sortKeyMs: number;
}> {
	const grouped = new Map<
		string,
		{
			netUsd: number;
			costUsd: number;
			fills: number;
			sortKeyMs: number | null;
		}
	>();
	for (const ev of events) {
		const slug = ev.eventSlug.trim().toLowerCase();
		const cur = grouped.get(slug) ?? {
			netUsd: 0,
			costUsd: 0,
			fills: 0,
			sortKeyMs: null,
		};
		cur.netUsd += ev.netUsd;
		cur.costUsd += ev.costUsd;
		cur.fills += ev.fills;
		if (
			ev.sortKeyMs !== undefined &&
			(cur.sortKeyMs === null || ev.sortKeyMs < cur.sortKeyMs)
		) {
			cur.sortKeyMs = ev.sortKeyMs;
		}
		grouped.set(slug, cur);
	}
	return [...grouped.entries()].map(([slug, v]) => ({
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
	const oneSidedP = tStat !== null ? 1 - normalCdf(tStat) : null;

	const desc = [...list].sort((a, b) => b.netUsd - a.netUsd);
	const exTop3 = desc.slice(Math.min(3, desc.length));
	const exTop3NetUsd = exTop3.reduce((a, x) => a + x.netUsd, 0);
	const exTop3CostUsd = exTop3.reduce((a, x) => a + x.costUsd, 0);
	const exTop3Sd = sampleSd(exTop3.map((x) => x.netUsd));
	const exTop3TStat =
		exTop3.length >= 2 && exTop3Sd !== null && exTop3Sd > EPS
			? exTop3NetUsd / exTop3.length / (exTop3Sd / Math.sqrt(exTop3.length))
			: null;

	const chrono = [...list].sort((a, b) =>
		a.sortKeyMs !== b.sortKeyMs
			? a.sortKeyMs - b.sortKeyMs
			: a.slug.localeCompare(b.slug),
	);
	const mid = Math.floor(chrono.length / 2);
	const h1NetUsd = chrono.slice(0, mid).reduce((a, x) => a + x.netUsd, 0);
	const h2NetUsd = chrono.slice(mid).reduce((a, x) => a + x.netUsd, 0);

	const evRois = list
		.filter((x) => x.costUsd > 0)
		.map((x) => x.netUsd / x.costUsd);
	const roiSd = sampleSd(evRois);
	const nStarEventsAtRMin =
		roiSd !== null && roiSd > 0 && rMinRoi > 0
			? Math.ceil((((zFloor + 0.84) * roiSd) / rMinRoi) ** 2)
			: null;

	return {
		nEvents: n,
		nPositive: list.filter((x) => x.netUsd > 0).length,
		totalNetUsd: r4(totalNetUsd),
		totalCostUsd: r4(totalCostUsd),
		roiPct: totalCostUsd > 0 ? r4((totalNetUsd / totalCostUsd) * 100) : null,
		meanNetUsd: r4(meanNetUsd),
		sdNetUsd: sd !== null ? r4(sd) : null,
		tStat: tStat !== null ? r4(tStat) : null,
		oneSidedP: oneSidedP !== null ? r4(oneSidedP) : null,
		tBonf,
		passesTBonf:
			n >= MIN_EVENTS_GATE &&
			tStat !== null &&
			tStat >= tBonf &&
			totalNetUsd > 0,
		exTop3NetUsd: r4(exTop3NetUsd),
		exTop3RoiPct:
			exTop3CostUsd > 0 ? r4((exTop3NetUsd / exTop3CostUsd) * 100) : null,
		exTop3TStat: exTop3TStat !== null ? r4(exTop3TStat) : null,
		h1NetUsd: r4(h1NetUsd),
		h2NetUsd: r4(h2NetUsd),
		nStarEventsAtRMin,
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
	const roiDiffLowMinusHighPct =
		dailyLow.roiPct !== null && dailyHigh.roiPct !== null
			? r4(dailyLow.roiPct - dailyHigh.roiPct)
			: null;
	const hiRois = clusterEventsBySlug(highEvents)
		.filter((e) => e.costUsd > 0)
		.map((e) => e.netUsd / e.costUsd);
	const loRois = clusterEventsBySlug(lowEvents)
		.filter((e) => e.costUsd > 0)
		.map((e) => e.netUsd / e.costUsd);
	let welchTStatLowMinusHigh: number | null = null;
	if (hiRois.length >= 2 && loRois.length >= 2) {
		const mHi = hiRois.reduce((a, b) => a + b, 0) / hiRois.length;
		const mLo = loRois.reduce((a, b) => a + b, 0) / loRois.length;
		const sHi = sampleSd(hiRois) ?? 0;
		const sLo = sampleSd(loRois) ?? 0;
		const se = Math.sqrt(
			(sHi * sHi) / hiRois.length + (sLo * sLo) / loRois.length,
		);
		if (se > EPS) welchTStatLowMinusHigh = r4((mLo - mHi) / se);
	}
	return {
		dailyHigh,
		dailyLow,
		roiDiffLowMinusHighPct,
		welchTStatLowMinusHigh,
		prior0xcd15DailyLowRoiPct: 33.11,
		prior0xcd15DailyHighRoiPct: 21.88,
		lowRoiSurvivesPositive:
			dailyLow.nEvents > 0 && dailyLow.totalCostUsd > 0
				? dailyLow.totalNetUsd > 0
				: null,
	};
}

interface RawCatalogMarket {
	conditionId?: string;
	eventSlug?: string;
	slug?: string;
	settled?: boolean;
	winnerTokenId?: string | null;
	fills?: number;
	costUsdc?: number;
	valueUsdc?: number | null;
	netUsdc?: number | null;
	feesUsdc?: number;
	makerRebateUsdc?: number;
	markout60sMeanCents?: number | null;
	markout300sMeanCents?: number | null;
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
	hash?: string;
	fillsCount?: number;
	settledMarkets?: number;
	totalMarkets?: number;
	settledNetUsdc?: number | null;
	markout60sMeanCents?: number | null;
	markout300sMeanCents?: number | null;
	feesUsdc?: number | null;
	makerRebateUsdc?: number | null;
	refusedByReason?: Record<string, number>;
	markets?: RawCatalogMarket[];
	fills?: RawCatalogFill[];
}

export interface HostedRunRecord {
	runId?: string;
	status?: string;
	errorCode?: string | null;
	bootId?: string;
	envPrefix?: string;
	manifest?: { algorithmId?: string | null };
	summary?: {
		bootId?: string;
		envPrefix?: string;
		durationSeconds?: number;
		setupSeconds?: number;
		replaySeconds?: number;
		tapeObjects?: number;
		tapeDownloadedObjects?: number;
		tapeBytes?: number;
		externalSignalCounts?: Record<string, number> | null;
		catalogHealth?: Record<string, unknown> | null;
		executionModel?: Record<string, unknown> | null;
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
	t1HalfSpreadCents: null; // omitted by BacktestCatalogFillRow
	t2IncentivesCents: 0; // ex-rebate
	t3InstantToxCents: null; // omitted by BacktestCatalogFillRow
	t1PlusT3Cents: number | null;
	t4ImpliedDriftCents: number | null;
	t5FeesSlipCents: number | null;
	reconErrCents: number | null;
	stats: EventClusteredStats;
	/** Diagnostic-only MTM stats across filled markets (NOT settlement proof per quant-proof-checklist #8). */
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
	settledM60WeightedSum: number;
	settledM60WeightSh: number;
	events: EventObservation[];
	mtmEvents: EventObservation[];
}

function emptySlice(): MutableSlice {
	return {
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
		settledM60WeightedSum: 0,
		settledM60WeightSh: 0,
		events: [],
		mtmEvents: [],
	};
}

function finalizeSlice(
	s: MutableSlice,
	nTrials: number,
): ContractSliceAggregate {
	const mean = (xs: readonly number[]): number | null =>
		xs.length > 0 ? r4(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
	const m60MeanCents = mean(s.m60Vals);
	const m300MeanCents = mean(s.m300Vals);
	const settledM60 =
		s.settledM60WeightSh > 0
			? r4(s.settledM60WeightedSum / s.settledM60WeightSh)
			: mean(s.settledM60Vals);
	const t1PlusT3Cents = settledM60 ?? m60MeanCents;
	const t5FeesSlipCents =
		s.settledFilledShares > 0
			? r4((-s.settledFeesUsdc / s.settledFilledShares) * 100)
			: s.filledShares > 0
				? r4((-s.feesUsdc / s.filledShares) * 100)
				: null;
	let t4ImpliedDriftCents: number | null = null;
	let reconErrCents: number | null = null;
	if (s.settledFilledShares > 0 && settledM60 !== null) {
		const netCentsSh = (s.settledNetUsdc / s.settledFilledShares) * 100;
		const feesCentsSh = (-s.settledFeesUsdc / s.settledFilledShares) * 100;
		t4ImpliedDriftCents = r4(netCentsSh - settledM60 - feesCentsSh);
		reconErrCents = Math.abs(
			settledM60 + 0 + t4ImpliedDriftCents + feesCentsSh - netCentsSh,
		);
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
		m60MeanCents,
		m300MeanCents,
		t1HalfSpreadCents: null,
		t2IncentivesCents: 0,
		t3InstantToxCents: null,
		t1PlusT3Cents,
		t4ImpliedDriftCents,
		t5FeesSlipCents,
		reconErrCents:
			reconErrCents !== null ? Number(reconErrCents.toFixed(6)) : null,
		stats: computeEventClusteredStats(s.events, { nTrials }),
		mtmDiagnosticStats: computeEventClusteredStats(s.mtmEvents, { nTrials }),
	};
}

export function aggregateHostedCatalogRuns(
	runs: readonly HostedRunRecord[],
	liveMeta: LiveMetaReceipt | null = null,
	nTrials = PRE_REGISTERED_TRIALS,
): AuditReceipt {
	const bootsSet = new Set<string>();
	const weatherCondSet = new Set<string>();
	const hiEventSet = new Set<string>();
	const loEventSet = new Set<string>();
	const dateSet = new Set<string>();
	const runIds: AuditReceipt["runIds"] = [];

	const armBuckets = new Map<
		string,
		{
			algorithmId: string;
			spec: string;
			runsIncluded: number;
			hi: MutableSlice;
			lo: MutableSlice;
			otherWeather: { markets: number; fills: number };
			nonWeather: { markets: number; fills: number };
			refused: Record<string, number>;
			totalFills: number;
			totalFees: number;
			totalRebate: number;
		}
	>();

	for (const run of runs) {
		if (run.status !== "done") continue;
		const arms = run.summary?.catalogArms;
		if (!Array.isArray(arms) || arms.length === 0) continue;
		const rawBoot = run.bootId ?? run.summary?.bootId ?? "";
		if (!rawBoot) {
			throw new Error(
				`MISSING_BOOT_ID: done run ${run.runId ?? "unknown"} missing bootId`,
			);
		}
		const bootId = assertNonLockboxBoot(rawBoot);
		const algo = run.manifest?.algorithmId ?? "unknown";

		bootsSet.add(bootId);
		runIds.push({
			bootId,
			algorithmId: algo,
			runId: run.runId ?? "unknown",
			status: run.status,
			durationSeconds: run.summary?.durationSeconds ?? null,
			tapeObjects: run.summary?.tapeObjects ?? null,
			tapeDownloadedObjects: run.summary?.tapeDownloadedObjects ?? null,
			externalSignalCounts: run.summary?.externalSignalCounts ?? null,
		});

		for (const arm of arms) {
			const spec = arm.spec ?? "UNKNOWN";
			const key = `${algo}::${spec}`;
			let b = armBuckets.get(key);
			if (!b) {
				b = {
					algorithmId: algo,
					spec,
					runsIncluded: 0,
					hi: emptySlice(),
					lo: emptySlice(),
					otherWeather: { markets: 0, fills: 0 },
					nonWeather: { markets: 0, fills: 0 },
					refused: {},
					totalFills: 0,
					totalFees: 0,
					totalRebate: 0,
				};
				armBuckets.set(key, b);
			}
			b.runsIncluded += 1;
			b.totalFills += arm.fillsCount ?? 0;
			b.totalFees += arm.feesUsdc ?? 0;
			b.totalRebate += arm.makerRebateUsdc ?? 0;
			for (const [rk, rv] of Object.entries(arm.refusedByReason ?? {})) {
				if (rk === "__proto__" || rk === "constructor" || rk === "prototype") {
					continue;
				}
				b.refused[rk] = (b.refused[rk] ?? 0) + (fin(rv) ? Number(rv) : 0);
			}

			const fillMap = new Map<string, RawCatalogFill[]>();
			for (const f of arm.fills ?? []) {
				const cid = String(f.conditionId ?? "").toLowerCase();
				const list = fillMap.get(cid) ?? [];
				list.push(f);
				fillMap.set(cid, list);
			}

			for (const m of arm.markets ?? []) {
				const cid = String(m.conditionId ?? "").toLowerCase();
				const evSlug = String(m.eventSlug ?? m.slug ?? cid);
				const kind = classifyWeatherContract({
					eventSlug: evSlug,
					slug: m.slug ?? null,
				});
				const mFills = fillMap.get(cid) ?? [];
				const fillCount = m.fills ?? mFills.length;
				if (kind === "daily_high" || kind === "daily_low") {
					weatherCondSet.add(cid);
					const dk = extractDateKey(evSlug);
					if (dk) dateSet.add(dk);
					if (kind === "daily_high") hiEventSet.add(evSlug.toLowerCase());
					else loEventSet.add(evSlug.toLowerCase());
				}
				if (kind === "other_weather") {
					b.otherWeather.markets += 1;
					b.otherWeather.fills += fillCount;
					continue;
				}
				if (kind === "non_weather") {
					b.nonWeather.markets += 1;
					b.nonWeather.fills += fillCount;
					continue;
				}
				const target = kind === "daily_high" ? b.hi : b.lo;
				target.marketsTotal += 1;
				if (m.settled) target.marketsSettled += 1;
				if (fillCount > 0) target.marketsWithFills += 1;
				target.fills += fillCount;
				const sh = mFills.reduce(
					(acc, f) => acc + (fin(f.shares) ? f.shares : 0),
					0,
				);
				target.filledShares += sh;
				const cost = fin(m.costUsdc) ? Number(m.costUsdc) : 0;
				const fees = fin(m.feesUsdc) ? Number(m.feesUsdc) : 0;
				const reb = fin(m.makerRebateUsdc) ? Number(m.makerRebateUsdc) : 0;
				const net =
					m.netUsdc !== null && m.netUsdc !== undefined && fin(m.netUsdc)
						? Number(m.netUsdc)
						: 0;
				target.costUsdc += cost;
				target.feesUsdc += fees;
				target.makerRebateUsdc += reb;
				target.mtmNetUsdc += net;

				for (const f of mFills) {
					if (
						f.markout60sCents !== null &&
						f.markout60sCents !== undefined &&
						fin(f.markout60sCents)
					) {
						target.m60Vals.push(f.markout60sCents);
						if (m.settled) {
							target.settledM60Vals.push(f.markout60sCents);
							const fSh = fin(f.shares) && f.shares > 0 ? f.shares : 0;
							target.settledM60WeightedSum += f.markout60sCents * fSh;
							target.settledM60WeightSh += fSh;
						}
					}
					if (
						f.markout300sCents !== null &&
						f.markout300sCents !== undefined &&
						fin(f.markout300sCents)
					) {
						target.m300Vals.push(f.markout300sCents);
					}
				}
				if (fillCount > 0) {
					target.mtmEvents.push({
						eventSlug: evSlug,
						netUsd: net,
						costUsd: cost,
						fills: fillCount,
						sortKeyMs: mFills[0]?.t ?? 0,
					});
				}
				if (m.settled) {
					if (fillCount > 0) {
						target.settledMarketsWithFills += 1;
						target.settledFilledShares += sh;
						target.settledCostUsdc += cost;
						target.settledNetUsdc += net;
						target.settledFeesUsdc += fees;
						target.events.push({
							eventSlug: evSlug,
							netUsd: net,
							costUsd: cost,
							fills: fillCount,
							sortKeyMs: mFills[0]?.t ?? 0,
						});
					}
				}
			}
		}
	}

	const armsOut: ArmAggregate[] = [...armBuckets.values()].map((b) => {
		const dailyHigh = finalizeSlice(b.hi, nTrials);
		const dailyLow = finalizeSlice(b.lo, nTrials);
		const isMetarLock = b.algorithmId === "poly.metar-lock";
		return {
			algorithmId: b.algorithmId,
			spec: b.spec,
			runsIncluded: b.runsIncluded,
			totalFills: b.totalFills,
			totalFeesUsdc: r4(b.totalFees),
			totalRebateUsdc: r4(b.totalRebate),
			bug5373DailyLowFillsZero: isMetarLock ? b.lo.fills === 0 : null,
			dailyHigh,
			dailyLow,
			otherWeather: b.otherWeather,
			nonWeather: b.nonWeather,
			lowVsHigh: computeDailyLowVsHighComparison(b.hi.events, b.lo.events, {
				nTrials,
			}),
			refusedByReason: b.refused,
		};
	});

	const distinctDates = [...dateSet].sort();
	const calendarDaysSpan = distinctDates.length;
	const maxSettledWeatherEvents = Math.max(
		0,
		...armsOut.map((a) => a.dailyHigh.stats.nEvents + a.dailyLow.stats.nEvents),
	);
	const clears30dGate = calendarDaysSpan >= MIN_DAYS_GATE;
	const clearsNEv20Gate = maxSettledWeatherEvents >= MIN_EVENTS_GATE;

	const anyBug5373Violation = armsOut.some(
		(a) => a.bug5373DailyLowFillsZero === false,
	);
	const mlDefault = armsOut.find(
		(a) => a.algorithmId === "poly.metar-lock" && a.spec === "DEFAULT",
	);
	const summary = anyBug5373Violation
		? "FAIL bug.5373 parity: daily_low fill leaked into poly.metar-lock."
		: `Underpowered (${calendarDaysSpan} date bucket(s) vs >=${MIN_DAYS_GATE}d gate; max settled filled weather events=${maxSettledWeatherEvents} vs nEv>=${MIN_EVENTS_GATE}). poly.metar-lock DEFAULT fills=${mlDefault?.dailyHigh.fills ?? 0}. Live capital stays BLOCK RELEASE.`;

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
			bootsCovered: [...bootsSet].sort(),
			uniqueWeatherConditions: weatherCondSet.size,
			uniqueDailyHighEvents: hiEventSet.size,
			uniqueDailyLowEvents: loEventSet.size,
			distinctDates,
			calendarDaysSpan,
			clears30dGate,
			clearsNEv20Gate,
		},
		runIds,
		arms: armsOut,
		liveMeta,
		e0Ecology: E0_WEATHER_COUNTERPARTY_ECOLOGY,
		verdict: {
			scopedVerdict: "UNPROVEN",
			liveCapitalGate: "BLOCK RELEASE",
			summary,
			testedScope:
				"Hosted EU poly-sandbox Nautilus R2 FIFO catalog replays across non-lockbox post-#993/#996 preview/ weather boots (poly.metar-lock 4 arms + two-sided weather bracket MM 4 arms) plus EU live clob-markets/book/trades metadata probe.",
			notTested:
				"Sealed lockbox preview/cd7425ab858c (100% untouched), >=30d multi-regime weather R2 archive (not yet accumulated), live/paper order placement, rebates (>$200K/30d floor), and cross-event NegRisk CONVERSION.",
			exemplarAttribution:
				"BeefSlayer (+$98,797, 79.4% maker, 96-100c hard-banned) and 0xcd154f05 (+$14,975 position PnL, +33.11% daily_low / +21.88% daily_high, ~10-26m passive flipping) remain un-replicated on >=30d R2 FIFO; zero negative closeout claimed.",
		},
		catalogSchemaLimitations: [
			"BacktestCatalogFillRow emits {t, conditionId, tokenId, price, shares, markout60sCents, markout300sCents} without mid_t or side; Nautilus R2 markouts report exact T1+T3=m60, T2=0, T4_implied, T5. Separate T1 vs T3 comes from the EU live-meta /v2/trades passive probe (anchor print midT, first print >=fill+60s variable lag in thin books).",
			"Adjacent post-#993/#996 boots overlap by a few minutes; duplicate fills across boots are summed in MTM diagnostics (e.g. shenzhen-20c in cc8894dee037/ce0ee2a6cf56 and overlapping two-sided fills), which does not affect the UNPROVEN / BLOCK RELEASE verdict.",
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
	if (mode)
		return `osc:${mode}${hi ? ` <${Math.round(Number(hi) * 100)}c` : ""}`;
	return spec.slice(0, 48);
}

export function renderMarkdownReport(receipt: AuditReceipt): string {
	const lines: string[] = [
		"# Weather METAR & Two-Sided R2 FIFO Audit (`spike.5047` / `story.5073`)",
		"",
		`- **Verdict:** \`${receipt.verdict.scopedVerdict}\` · **Live capital:** \`${receipt.verdict.liveCapitalGate}\``,
		`- **Lockbox:** \`${receipt.lockboxBootExcluded}\` untouched (\`${receipt.lockboxVerifiedUntouched}\`)`,
		`- **Tape depth:** \`${receipt.tapeDepth.bootsCovered.length}\` boots (\`${receipt.tapeDepth.runsProcessed}\` runs), \`${receipt.tapeDepth.uniqueWeatherConditions}\` weather conditions (\`${receipt.tapeDepth.uniqueDailyHighEvents}\` high / \`${receipt.tapeDepth.uniqueDailyLowEvents}\` low events), \`${receipt.tapeDepth.calendarDaysSpan}\` date bucket(s) (\`>=30d\`: \`${receipt.tapeDepth.clears30dGate}\`, \`nEv>=20\`: \`${receipt.tapeDepth.clearsNEv20Gate}\`)`,
		`- **Trials (` +
			"`N`" +
			`):** \`${receipt.preRegisteredTrials}\` (\`t_bonf = ${bonferroniTThreshold(receipt.preRegisteredTrials).toFixed(4)}\`)`,
		"",
		"## Arms (`daily_high` vs `daily_low`)",
		"",
		"| Algo | Arm | Low0 (`bug.5373`) | Hi Fills / SettledNet / MTM (diag) / `T1+T3 (m60)` / `m300` / `T5` | Lo Fills / SettledNet / MTM (diag) / `m60` | `mtm_t_hi` / `mtm_exTop3_hi` |",
		"| --- | --- | --- | --- | --- | --- |",
	];
	for (const a of receipt.arms) {
		const fmtHi = (s: ContractSliceAggregate) =>
			`${s.fills} / $${s.settledNetUsdc.toFixed(2)} / $${s.mtmNetUsdc.toFixed(2)} (${s.mtmDiagnosticStats.roiPct ?? "n/a"}%) / ${s.t1PlusT3Cents ?? "n/a"}¢ / ${s.m300MeanCents ?? "n/a"}¢ / ${s.t5FeesSlipCents ?? "n/a"}¢`;
		const fmtLo = (s: ContractSliceAggregate) =>
			`${s.fills} / $${s.settledNetUsdc.toFixed(2)} / $${s.mtmNetUsdc.toFixed(2)} / ${s.m60MeanCents ?? "n/a"}¢`;
		lines.push(
			`| \`${a.algorithmId}\` | \`${shortArmLabel(a.spec)}\` | ${a.bug5373DailyLowFillsZero === null ? "n/a" : a.bug5373DailyLowFillsZero ? "PASS" : "FAIL"} | ${fmtHi(a.dailyHigh)} | ${fmtLo(a.dailyLow)} | ${a.dailyHigh.mtmDiagnosticStats.tStat ?? "n/a"} / $${a.dailyHigh.mtmDiagnosticStats.exTop3NetUsd.toFixed(2)} |`,
		);
	}
	if (receipt.liveMeta) {
		lines.push(
			"",
			"## Live `fd` / `tick_size` & Separate `T1..T5` (EU `poly-sandbox`)",
			`- Conditions checked: \`${receipt.liveMeta.conditionsChecked}\``,
			`- \`fd\` distribution: \`${JSON.stringify(receipt.liveMeta.fdDistribution)}\``,
			`- \`tick_size\` distribution: \`${JSON.stringify(receipt.liveMeta.tickSizeDistribution)}\``,
			`- Passive trade markout \`daily_high\`: \`${JSON.stringify(receipt.liveMeta.passiveTradeMarkoutSeparate.dailyHigh)}\``,
			`- Passive trade markout \`daily_low\`: \`${JSON.stringify(receipt.liveMeta.passiveTradeMarkoutSeparate.dailyLow)}\``,
		);
	}
	return lines.join("\n");
}

async function fetchJson(url: string, timeoutMs = 15_000): Promise<unknown> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			const res = await fetch(url, {
				headers: { "User-Agent": UA, Accept: "application/json" },
				signal: ac.signal,
			});
			if (res.status === 429 || res.status >= 500) {
				await res.body?.cancel().catch(() => undefined);
				if (attempt === 0) {
					await new Promise((r) => setTimeout(r, 800));
					continue;
				}
				return null;
			}
			if (!res.ok) {
				await res.body?.cancel().catch(() => undefined);
				return null;
			}
			return await res.json();
		} catch {
			if (attempt === 1) return null;
		} finally {
			clearTimeout(timer);
		}
	}
	return null;
}

async function mapLimit<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let idx = 0;
	const workers = Array.from(
		{ length: Math.min(concurrency, items.length) },
		async () => {
			while (idx < items.length) {
				const i = idx;
				idx += 1;
				out[i] = await fn(items[i] as T);
			}
		},
	);
	await Promise.all(workers);
	return out;
}

interface TradePt {
	tsSec: number;
	price: number;
	size: number;
	side: "BUY" | "SELL";
	outcomeIndex: number;
}

function simulatePassiveSeparateMarkout(
	trades: readonly TradePt[],
	yYes: 0 | 1,
	tickSize: number,
): {
	fills: number;
	sumT1: number;
	sumT3: number;
	sumT4: number;
	maxErr: number;
} {
	const yesPrints = trades
		.map((t) => ({
			tsSec: t.tsSec,
			pYes: t.outcomeIndex === 1 ? 1 - t.price : t.price,
			size: t.size,
		}))
		.filter((t) => fin(t.pYes) && t.pYes > 0.01 && t.pYes < 0.99 && t.size > 0)
		.sort((a, b) => a.tsSec - b.tsSec);
	if (yesPrints.length < 4) {
		return { fills: 0, sumT1: 0, sumT3: 0, sumT4: 0, maxErr: 0 };
	}
	let fills = 0;
	let sumT1 = 0;
	let sumT3 = 0;
	let sumT4 = 0;
	let maxErr = 0;
	// Sample non-overlapping anchor windows (+1s causal fill, 60s markout, Y settlement)
	let lastTs = -1;
	for (let i = 0; i < yesPrints.length - 1; i += 1) {
		const anchor = yesPrints[i] as {
			tsSec: number;
			pYes: number;
			size: number;
		};
		if (anchor.tsSec - lastTs < 300) continue;
		const midT = anchor.pYes;
		const quote =
			Math.floor((midT - Math.max(tickSize, 0.01)) / tickSize) * tickSize;
		if (quote <= 0.01 || quote >= 0.99) continue;
		const fill = yesPrints.find(
			(p, j) =>
				j > i &&
				p.tsSec >= anchor.tsSec + 1 &&
				p.tsSec <= anchor.tsSec + 300 &&
				p.pYes < quote,
		);
		if (!fill) continue;
		const after60 = yesPrints.find((p) => p.tsSec >= fill.tsSec + 60);
		if (!after60) continue;
		const m = computeFiveTermMarkout({
			side: 1,
			shares: 1,
			fillPrice: quote,
			midT,
			mid60: after60.pYes,
			ySettle: yYes,
			feeUsd: 0,
		});
		if (
			m.t1HalfSpread === null ||
			m.t3InstantToxicity === null ||
			m.t4MacroDrift === null ||
			m.reconErr === null
		) {
			continue;
		}
		fills += 1;
		sumT1 += m.t1HalfSpread;
		sumT3 += m.t3InstantToxicity;
		sumT4 += m.t4MacroDrift;
		if (m.reconErr > maxErr) maxErr = m.reconErr;
		lastTs = fill.tsSec;
	}
	return { fills, sumT1, sumT3, sumT4, maxErr };
}

async function runLiveMetaProbe(
	explicitConditionIds: readonly string[],
): Promise<LiveMetaReceipt> {
	const fdDistribution: Record<string, number> = {};
	const tickSizeDistribution: Record<string, number> = {};
	const bandAgg: Record<
		PriceBand,
		{ spreads: number[]; depthUsd: number; nTokens: number }
	> = {
		"<15c": { spreads: [], depthUsd: 0, nTokens: 0 },
		"15-50c": { spreads: [], depthUsd: 0, nTokens: 0 },
		"50-85c": { spreads: [], depthUsd: 0, nTokens: 0 },
		"85-96c": { spreads: [], depthUsd: 0, nTokens: 0 },
		"96-100c": { spreads: [], depthUsd: 0, nTokens: 0 },
	};

	const activeEvents = await fetchJson(
		`${GAMMA_API}/events?active=true&closed=false&tag_slug=weather&order=volume24hr&ascending=false&limit=100`,
	);
	const closedEvents = await fetchJson(
		`${GAMMA_API}/events?closed=true&tag_slug=weather&order=endDate&ascending=false&limit=100`,
	);

	const activeTokens: Array<{
		cond: string;
		tokenId: string;
		kind: "daily_high" | "daily_low";
	}> = [];
	const gammaTickByCond = new Map<string, number>();
	const resolvedTargets: Array<{
		cond: string;
		kind: "daily_high" | "daily_low";
		yYes: 0 | 1;
	}> = [];
	const condSet = new Set<string>(
		explicitConditionIds
			.map((s) => s.trim().toLowerCase())
			.filter((s) => /^0x[0-9a-f]{64}$/.test(s)),
	);

	if (Array.isArray(activeEvents)) {
		for (const ev of activeEvents) {
			const e = ev as Record<string, unknown>;
			const slug = String(e.slug ?? "");
			const kind = classifyWeatherContract({ eventSlug: slug });
			if (kind !== "daily_high" && kind !== "daily_low") continue;
			const mkts = Array.isArray(e.markets) ? e.markets : [];
			for (const mk of mkts.slice(0, 3)) {
				const m = mk as Record<string, unknown>;
				const cid = String(m.conditionId ?? "").toLowerCase();
				if (/^0x[0-9a-f]{64}$/.test(cid)) condSet.add(cid);
				const gTick = parsePosNum(m.orderPriceMinTickSize ?? m.tickSize);
				if (cid && gTick !== null) gammaTickByCond.set(cid, gTick);
				let clobIds: unknown[] = [];
				try {
					clobIds =
						typeof m.clobTokenIds === "string"
							? JSON.parse(m.clobTokenIds)
							: Array.isArray(m.clobTokenIds)
								? m.clobTokenIds
								: [];
				} catch {
					clobIds = [];
				}
				const tid = String(clobIds[0] ?? "");
				const countKind = activeTokens.filter((x) => x.kind === kind).length;
				if (cid && tid && countKind < 30) {
					activeTokens.push({ cond: cid, tokenId: tid, kind });
				}
			}
		}
	}

	if (Array.isArray(closedEvents)) {
		for (const ev of closedEvents) {
			const e = ev as Record<string, unknown>;
			const slug = String(e.slug ?? "");
			const kind = classifyWeatherContract({ eventSlug: slug });
			if (kind !== "daily_high" && kind !== "daily_low") continue;
			const mkts = Array.isArray(e.markets) ? e.markets : [];
			for (const mk of mkts) {
				const m = mk as Record<string, unknown>;
				const cid = String(m.conditionId ?? "").toLowerCase();
				if (!/^0x[0-9a-f]{64}$/.test(cid)) continue;
				const gTick = parsePosNum(m.orderPriceMinTickSize ?? m.tickSize);
				if (gTick !== null) gammaTickByCond.set(cid, gTick);
				let prices: unknown[] = [];
				try {
					prices =
						typeof m.outcomePrices === "string"
							? JSON.parse(m.outcomePrices)
							: Array.isArray(m.outcomePrices)
								? m.outcomePrices
								: [];
				} catch {
					prices = [];
				}
				const p0 = Number(prices[0]);
				const p1 = Number(prices[1]);
				const yYes: 0 | 1 | null =
					p0 >= 0.99 && p1 <= 0.01 ? 1 : p1 >= 0.99 && p0 <= 0.01 ? 0 : null;
				if (yYes === null) continue;
				const countKind = resolvedTargets.filter((x) => x.kind === kind).length;
				if (countKind < 30) {
					resolvedTargets.push({ cond: cid, kind, yYes });
					condSet.add(cid);
				}
			}
		}
	}

	const condList = [...condSet].slice(0, 160);
	const tickByCond = new Map<string, number>();
	const extraActiveTokens = new Set(activeTokens.map((x) => x.tokenId));
	await mapLimit(condList, 6, async (cid) => {
		const raw = await fetchJson(`${CLOB_API}/clob-markets/${cid}`);
		if (!raw) {
			fdDistribution.fetch_null = (fdDistribution.fetch_null ?? 0) + 1;
			return;
		}
		const t = parseClobMarketTelemetry(raw, cid);
		fdDistribution[t.fdKey] = (fdDistribution[t.fdKey] ?? 0) + 1;
		const effTick = t.tickSize ?? gammaTickByCond.get(cid) ?? null;
		const tkKey =
			t.tickSize !== null
				? `clob:${t.tickSize}`
				: effTick !== null
					? `gamma:${effTick}`
					: "missing";
		tickSizeDistribution[tkKey] = (tickSizeDistribution[tkKey] ?? 0) + 1;
		if (effTick !== null) tickByCond.set(cid, effTick);
		if (
			t.acceptingOrders === true &&
			t.yesTokenId &&
			!extraActiveTokens.has(t.yesTokenId) &&
			activeTokens.length < 80
		) {
			extraActiveTokens.add(t.yesTokenId);
			activeTokens.push({
				cond: cid,
				tokenId: t.yesTokenId,
				kind: "daily_high",
			});
		}
	});

	await mapLimit(activeTokens, 6, async (item) => {
		const raw = await fetchJson(`${CLOB_API}/book?token_id=${item.tokenId}`);
		if (!raw) return;
		const bt = parseBookTelemetry(raw);
		if (bt.tickSize !== null) {
			const bkKey = `book:${bt.tickSize}`;
			tickSizeDistribution[bkKey] = (tickSizeDistribution[bkKey] ?? 0) + 1;
			if (!tickByCond.has(item.cond)) tickByCond.set(item.cond, bt.tickSize);
		}
		if (bt.mid25 !== null && bt.spreadCents25 !== null) {
			const band = priceBandFor(bt.mid25);
			bandAgg[band].nTokens += 1;
			bandAgg[band].spreads.push(bt.spreadCents25);
			bandAgg[band].depthUsd += bt.bidDepthUsdTop2c;
		}
	});

	const summarizeTradeSep = async (
		kind: "daily_high" | "daily_low",
	): Promise<SeparateTradeMarkoutSummary> => {
		const subset = resolvedTargets.filter((x) => x.kind === kind);
		let fills = 0;
		let sumT1 = 0;
		let sumT3 = 0;
		let sumT4 = 0;
		let maxErr = 0;
		await mapLimit(subset, 4, async (tgt) => {
			const raw = await fetchJson(
				`${DATA_API}/v2/trades?condition_id=${tgt.cond}&taker_only=false&limit=500`,
			);
			const rows = Array.isArray(raw)
				? raw
				: Array.isArray((raw as { data?: unknown[] } | null)?.data)
					? ((raw as { data: unknown[] }).data ?? [])
					: [];
			const pts: TradePt[] = [];
			for (const row of rows) {
				const r = row as Record<string, unknown>;
				const tsSec = Number(r.timestamp);
				const price = Number(r.price);
				const size = Number(r.size);
				const side = String(r.side ?? "").toUpperCase();
				const oiRaw = r.outcome_index;
				const oi =
					typeof oiRaw === "number" && fin(oiRaw)
						? oiRaw
						: String(r.outcome ?? "")
									.trim()
									.toLowerCase() === "no"
							? 1
							: 0;
				if (
					fin(tsSec) &&
					fin(price) &&
					fin(size) &&
					(side === "BUY" || side === "SELL")
				) {
					pts.push({ tsSec, price, size, side, outcomeIndex: oi });
				}
			}
			const sim = simulatePassiveSeparateMarkout(
				pts,
				tgt.yYes,
				tickByCond.get(tgt.cond) ?? 0.01,
			);
			fills += sim.fills;
			sumT1 += sim.sumT1;
			sumT3 += sim.sumT3;
			sumT4 += sim.sumT4;
			if (sim.maxErr > maxErr) maxErr = sim.maxErr;
		});
		if (fills === 0) {
			return {
				marketsSampled: subset.length,
				simulatedFills: 0,
				t1HalfSpreadCents: null,
				t2IncentivesCents: 0,
				t3InstantToxCents: null,
				t4MacroDriftCents: null,
				t5FeesSlipCents: 0,
				netCentsPerShare: null,
				maxReconErr: null,
			};
		}
		const t1 = r4((sumT1 / fills) * 100);
		const t3 = r4((sumT3 / fills) * 100);
		const t4 = r4((sumT4 / fills) * 100);
		return {
			marketsSampled: subset.length,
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
		summarizeTradeSep("daily_high"),
		summarizeTradeSep("daily_low"),
	]);

	const activeBookDepthByBand = {} as LiveMetaReceipt["activeBookDepthByBand"];
	for (const band of Object.keys(bandAgg) as PriceBand[]) {
		const sp = [...bandAgg[band].spreads].sort((a, b) => a - b);
		activeBookDepthByBand[band] = {
			nTokens: bandAgg[band].nTokens,
			medSpreadCents25:
				sp.length > 0 ? r4(sp[Math.floor(sp.length / 2)] as number) : null,
			sumBidDepthUsd2c: r2(bandAgg[band].depthUsd),
		};
	}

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
	const mkRun = (
		bootId: string,
		algorithmId: string,
		runId: string,
		armSpec: string,
		markets: RawCatalogMarket[],
		fills: RawCatalogFill[],
		refusedByReason: Record<string, number>,
	): HostedRunRecord => ({
		runId,
		status: "done",
		bootId,
		manifest: { algorithmId },
		summary: {
			bootId,
			durationSeconds: 42,
			tapeObjects: 1000,
			tapeDownloadedObjects: 0,
			externalSignalCounts: { "awc_metar:metar_obs": 500 },
			catalogArms: [
				{
					spec: armSpec,
					fillsCount: fills.length,
					settledMarkets: markets.filter((m) => m.settled).length,
					feesUsdc: markets.reduce((a, m) => a + (m.feesUsdc ?? 0), 0),
					makerRebateUsdc: 0,
					refusedByReason,
					markets,
					fills,
				},
			],
		},
	});

	const runs: HostedRunRecord[] = [
		mkRun(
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
		mkRun(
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
	];
	return aggregateHostedCatalogRuns(runs);
}

function getFlag(argv: readonly string[], name: string): string | null {
	const idx = argv.indexOf(name);
	if (idx === -1) return null;
	return argv[idx + 1] ?? null;
}

function writeJsonBounded(path: string, obj: unknown, maxBytes?: number): void {
	const text = JSON.stringify(obj, null, maxBytes ? 0 : 2);
	if (maxBytes && Buffer.byteLength(text, "utf8") > maxBytes) {
		throw new Error(
			`result payload (${Buffer.byteLength(text, "utf8")} B) exceeds ${maxBytes} B budget`,
		);
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${text}\n`, "utf8");
}

export function collectConditionIdArgs(argv: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i += 1) {
		const tok = argv[i] ?? "";
		if (tok === "--condition-ids") {
			const next = argv[i + 1] ?? "";
			out.push(...next.split(","));
			i += 1;
		} else if (tok.startsWith("--cids=")) {
			out.push(...tok.slice("--cids=".length).split(","));
		}
	}
	return out.map((s) => s.trim().toLowerCase()).filter(Boolean);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const mode = getFlag(argv, "--mode") ?? "fixture";
	const outFlag = getFlag(argv, "--out");
	const envResultFile = process.env.POLY_RESEARCH_RESULT_FILE;

	if (mode === "fixture") {
		const receipt = buildFixtureReceipt();
		if (outFlag) writeJsonBounded(resolve(outFlag), receipt);
		console.log(renderMarkdownReport(receipt));
		return;
	}

	if (mode === "live-meta") {
		const ids = collectConditionIdArgs(argv);
		const receipt = await runLiveMetaProbe(ids);
		const target = envResultFile ?? outFlag;
		if (target) {
			writeJsonBounded(resolve(target), receipt, MAX_LIVE_META_RESULT_BYTES);
		}
		console.log(JSON.stringify(receipt));
		return;
	}

	if (mode === "aggregate") {
		const runsDir = getFlag(argv, "--runs-dir");
		if (!runsDir) {
			throw new Error("--mode aggregate requires --runs-dir <dir>");
		}
		const liveMetaPath = getFlag(argv, "--live-meta");
		const files = readdirSync(resolve(runsDir))
			.filter((f) => f.endsWith(".json") && !f.endsWith(".cli.json"))
			.sort();
		const runs: HostedRunRecord[] = [];
		for (const file of files) {
			const parsed = JSON.parse(
				readFileSync(join(resolve(runsDir), file), "utf8"),
			) as HostedRunRecord;
			runs.push(parsed);
		}
		let liveMeta: LiveMetaReceipt | null = null;
		if (liveMetaPath) {
			const rawMeta = JSON.parse(
				readFileSync(resolve(liveMetaPath), "utf8"),
			) as LiveMetaReceipt & { resultJson?: LiveMetaReceipt; runId?: string };
			if (rawMeta.resultJson) {
				liveMeta = {
					...rawMeta.resultJson,
					runId: rawMeta.runId ?? rawMeta.resultJson.runId ?? null,
				};
			} else {
				liveMeta = rawMeta;
			}
		}
		const receipt = aggregateHostedCatalogRuns(runs, liveMeta);
		if (outFlag) writeJsonBounded(resolve(outFlag), receipt);
		console.log(renderMarkdownReport(receipt));
		return;
	}

	throw new Error(
		`unknown --mode "${mode}" (expected fixture|live-meta|aggregate)`,
	);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
