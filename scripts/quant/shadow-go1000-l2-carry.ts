#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/shadow-go1000-l2-carry.ts
 * Purpose: 🚩 TAKER — PAYS FEE, BLOCKED ON PROD (PAPER ONLY) (fd={r:0.01, e:1}).
 *   Live CLOB L2 best-ask depth, executable slippage vs /v2/trades prints,
 *   +60s L2 persistence, passive maker comparison, and event/asset risk-cap
 *   shadow validator for go1000 model-gated [0.95, 0.995] crypto barrier &
 *   daily-above carry (spike.5050, follow-up to PR #972).
 * Scope: Read-only CLI under scripts/quant/ only; Node 22 --permission safe
 *   (node:fs, node:path, node:url + global fetch only); never imported by runtime.
 * Invariants:
 *   - 🚩 TAKER — PAYS FEE, BLOCKED ON PROD (PAPER ONLY) (fd={r:0.01, e:1}).
 *   - Reads live fd {r, e, to} from GET /clob-markets/{conditionId}; never assumes zero fees.
 *   - Strictly causal Binance klines (closeMs <= nowMs) + live ticker spot.
 *   - Hard ban on >0.995 dust and 5m/15m updown markets; separates pre-touch vs post-touch barriers.
 *   - result.json capped <= 11,800 B (avoids bug.5369 Cloudflare HTTP 502 above ~14.3 KiB).
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/knowledge/polymarket-taker-fees
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const STRATEGY_FLAG =
	"🚩 TAKER — PAYS FEE, BLOCKED ON PROD (PAPER ONLY)";
export const EXPECTED_FD = { r: 0.01, e: 1, to: true } as const;
export const MAX_RESULT_BYTES = 11_800;

const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";

const MIN_SHARES_DUST_FILTER = 50;
const TARGET_NOTIONALS = [25, 50, 100, 250, 500] as const;

export interface FeeDescriptor {
	r: number;
	e: number;
	to: boolean;
}

export type ProtoFamily =
	| "crypto_barrier"
	| "crypto_daily_above"
	| "crypto_hourly_above"
	| "crypto_intraday_updown"
	| "crypto_bucket"
	| "other";

export interface ParsedCryptoSpec {
	family: ProtoFamily;
	symbol: string | null;
	kind: "barrier" | "above_below" | "updown" | "bucket" | "unknown";
	barrier?: number;
	touchDir?: "up" | "down";
	strike?: number;
	dir?: "above" | "below";
	lowK?: number;
	highK?: number;
	intervalSec?: number;
	skipReason?: string;
	windowStartSec?: number | null;
}

export interface BookLevel {
	price: number;
	size: number;
}

export interface NormalizedBook {
	tokenId: string;
	conditionId: string;
	tsMs: number;
	tickSize: number;
	minOrderSize: number;
	bids: BookLevel[];
	asks: BookLevel[];
	bestBid: number | null;
	bestAsk: number | null;
	mid: number | null;
	spread: number | null;
	bestAskShares: number;
	bestAskUsd: number;
	bidQueueTopSh: number;
	askDepth25Price: number | null;
	askDepth50Price: number | null;
	totalAskUsdCap995: number;
}

export interface WalkFillResult {
	fillable: boolean;
	vwap: number | null;
	shares: number;
	usdFilled: number;
	maxPrice: number | null;
	levelsUsed: number;
	meetsDustFilter: boolean;
}

export interface CarrySignalInput {
	pAsk: number;
	pBs7d: number;
	pBs24h: number;
	pT3_7d: number;
	pT3_24h: number;
	tRemSec: number;
	fd?: FeeDescriptor | null;
	maxRemSec?: number;
	minCarryEdge?: number;
}

export interface BarrierTailInput {
	pAsk: number;
	spot: number;
	barrier: number;
	sigma7d: number;
	sigma24h: number;
	tRemSec: number;
	alreadyTouched: boolean;
	isNo: boolean;
	fd?: FeeDescriptor | null;
	minEdge?: number;
	maxPrice?: number;
}

export interface SignalResult {
	trigger: boolean;
	modelProb: number;
	unitFee: number;
	edge: number;
	reason: string;
}

export interface Kline {
	openMs: number;
	open: number;
	high: number;
	low: number;
	close: number;
	closeMs: number;
}

export interface TouchCheckResult {
	touched: boolean;
	suspectAlreadyTouched: boolean;
	reason: string | null;
}

export interface PrintVsL2Summary {
	nWithBoth: number;
	nPrintTriggers: number;
	nL2BestAskTriggers: number;
	nL2Vwap100Triggers: number;
	nMiragePrintOnly: number;
	mirageRatePct: number | null;
	medianBestAskMinusPrintCents: number | null;
	p90BestAskMinusPrintCents: number | null;
	medianVwap100MinusPrintCents: number | null;
	p90Vwap100MinusPrintCents: number | null;
	medianPrintAgeSec: number | null;
}

export interface TriggeredSnapshot {
	conditionId: string;
	eventId: string;
	symbol: string;
	endDate: string;
	family: ProtoFamily;
	outcome: string;
	modelProb: number;
	vwap100: number | null;
	bestAsk: number;
	feePerSh100: number;
	maxDeployUsd: number;
}

export interface RiskCapSummary {
	nTriggers: number;
	nDistinctEvents: number;
	nDistinctSymbolDates: number;
	uncappedNotionalUsd: number;
	eventCappedNotionalUsd: number;
	symbolDateCappedNotionalUsd: number;
	maxEventExposureUsd: number;
	avgVwap: number | null;
	avgFeePerSh: number | null;
	avgModelProb: number | null;
	breakevenWinRatePct: number | null;
	winsNeededPerLoss: number | null;
	medianQuarterKellyPct: number | null;
	maxTotalDeployableUsd: number;
	eventCappedDeployableUsd: number;
}

export interface L2ShadowVerdict {
	verdict:
		| "L2_SHADOW_PASS"
		| "L2_SHADOW_THIN_DEPTH"
		| "BASELINE_REJECTED_L2_MIRAGE"
		| "UNPROVEN";
	flag: string;
	testedScope: string;
	notTested: string;
	reopenCondition: string;
	reasons: string[];
}

export interface ShadowCliArgs {
	cycles: number;
	intervalSec: number;
	maxMarkets: number;
	softDeadlineSec: number;
}

const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const clamp01 = (p: number): number =>
	Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0.5;
const sleep = (ms: number): Promise<void> =>
	new Promise((res) => setTimeout(res, ms));

function quantile(sorted: readonly number[], q: number): number | null {
	if (sorted.length === 0) return null;
	const pos = (sorted.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	const a = sorted[lo] ?? sorted[0] ?? 0;
	const b = sorted[hi] ?? a;
	return a + (b - a) * (pos - lo);
}

function median(vals: readonly number[]): number | null {
	if (vals.length === 0) return null;
	return quantile(
		[...vals].sort((a, b) => a - b),
		0.5,
	);
}

function p90(vals: readonly number[]): number | null {
	if (vals.length === 0) return null;
	return quantile(
		[...vals].sort((a, b) => a - b),
		0.9,
	);
}

/** Standard normal CDF (Abramowitz & Stegun 26.2.17). */
export function normCdf(x: number): number {
	if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
	const t = 1 / (1 + 0.2316419 * Math.abs(x));
	const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
	const p =
		d *
		t *
		(0.31938153 +
			t *
				(-0.356563782 +
					t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))));
	return x >= 0 ? 1 - p : p;
}

/** Variance-1 Student-t (nu=3) CDF evaluated at standardized z. */
export function studentT3Cdf(z: number): number {
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	const s3 = Math.sqrt(3);
	const x = z * s3;
	return (
		0.5 + (1 / Math.PI) * (x / (s3 * (1 + (x * x) / 3)) + Math.atan(x / s3))
	);
}

/** Exact Polymarket live taker fee in USDC, rounded to 5 dp. Makers pay $0. */
export function calcLiveTakerFee(
	shares: number,
	price: number,
	fd: FeeDescriptor | null | undefined = EXPECTED_FD,
): number {
	if (
		!Number.isFinite(shares) ||
		!Number.isFinite(price) ||
		shares <= 0 ||
		price <= 0 ||
		price >= 1 ||
		!fd ||
		!Number.isFinite(fd.r) ||
		fd.r <= 0
	) {
		return 0;
	}
	const exp = Number.isFinite(fd.e) ? fd.e : 1;
	return Math.round(shares * fd.r * (price * (1 - price)) ** exp * 1e5) / 1e5;
}

/** Zero-drift Brownian reflection one-touch probability (matches PR #972). */
export function oneTouchReflectionProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tRemYears: number,
	useT3 = false,
): number {
	if (spot <= 0 || barrier <= 0 || sigmaAnn <= 0 || tRemYears <= 0) return 0;
	const d = Math.abs(Math.log(barrier / spot));
	const vt = sigmaAnn * Math.sqrt(tRemYears);
	const cdf = useT3 ? studentT3Cdf : normCdf;
	return clamp01(2 * (1 - cdf(d / vt)));
}

/** Compute exp(scale) * normCdf(z) safely without Infinity * 0 overflow. */
function expScaledNormCdf(scale: number, z: number): number {
	if (z >= -8) {
		if (scale > 700) return 1;
		return Math.exp(scale) * normCdf(z);
	}
	const absZ = Math.abs(z);
	const logApprox =
		scale - 0.5 * z * z - Math.log(absZ) - 0.5 * Math.log(2 * Math.PI);
	if (logApprox < -700) return 0;
	if (logApprox > 0) return 1;
	return Math.exp(logApprox);
}

/** Exact asymmetric GBM martingale (r=0, m=-0.5*sigma^2) one-touch probability. */
export function oneTouchGbmProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tRemYears: number,
	touchDir: "up" | "down",
): number {
	if (spot <= 0 || barrier <= 0 || sigmaAnn <= 0 || tRemYears <= 0) return 0;
	if (touchDir === "up" && spot >= barrier) return 1;
	if (touchDir === "down" && spot <= barrier) return 1;
	const vt = sigmaAnn * Math.sqrt(tRemYears);
	const halfSig2T = 0.5 * sigmaAnn * sigmaAnn * tRemYears;
	if (touchDir === "up") {
		const b = Math.log(barrier / spot);
		const z1 = (-b - halfSig2T) / vt;
		const z2 = (-b + halfSig2T) / vt;
		return clamp01(normCdf(z1) + expScaledNormCdf(-b, z2));
	}
	const a = Math.log(spot / barrier);
	const z1 = (-a + halfSig2T) / vt;
	const z2 = (-a - halfSig2T) / vt;
	return clamp01(normCdf(z1) + expScaledNormCdf(a, z2));
}

/** Zero-drift digital probability P(S_T > K) or P(S_T < K). */
export function digitalAboveProb(
	spot: number,
	strike: number,
	sigmaAnn: number,
	tRemYears: number,
	dir: "above" | "below",
	useT3 = false,
): number {
	if (spot <= 0 || strike <= 0 || sigmaAnn <= 0 || tRemYears <= 0) return 0.5;
	const vt = sigmaAnn * Math.sqrt(tRemYears);
	const d2 =
		(Math.log(spot / strike) - 0.5 * sigmaAnn * sigmaAnn * tRemYears) / vt;
	const cdf = useT3 ? studentT3Cdf : normCdf;
	const pAbove = clamp01(cdf(d2));
	return dir === "above" ? pAbove : 1 - pAbove;
}

function parseSymbol(text: string): string | null {
	const t = text.toLowerCase();
	if (/\b(bitcoin|btc)\b/.test(t)) return "BTCUSDT";
	if (/\b(ethereum|eth)\b/.test(t)) return "ETHUSDT";
	if (/\b(solana|sol)\b/.test(t)) return "SOLUSDT";
	if (/\b(xrp|ripple)\b/.test(t)) return "XRPUSDT";
	return null;
}

function parseUsd(raw: string): number | null {
	const m = raw
		.trim()
		.replace(/[$,]/g, "")
		.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
	if (!m) return null;
	const v = Number(m[1]);
	if (!Number.isFinite(v) || v <= 0) return null;
	const u = (m[2] ?? "").toLowerCase();
	return u === "k" ? v * 1000 : u === "m" ? v * 1e6 : v;
}

const MONTHS = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
] as const;
const MONTH_MAP: Record<string, number> = {
	...Object.fromEntries(MONTHS.map((m, i) => [m, i])),
	...Object.fromEntries(MONTHS.map((m, i) => [m.slice(0, 3), i])),
	sept: 8,
};
const MO_ALT = Object.keys(MONTH_MAP).join("|");
const RANGE_RE = new RegExp(
	`\\b(${MO_ALT})\\s+(\\d{1,2})\\s*[–-]\\s*(?:[a-z]+\\s+)?\\d{1,2}`,
	"i",
);
const IN_MO_RE = new RegExp(
	`\\bin\\s+(${MONTHS.join("|")})(?:\\s+(\\d{4}))?\\b`,
	"i",
);
const ON_DAY_RE = new RegExp(`\\bon\\s+(${MO_ALT})\\s+(\\d{1,2})\\b`, "i");

function parseTitleStartSec(title: string, endSec: number): number | null {
	const ed =
		endSec > 0 ? new Date(endSec * 1000) : new Date("2026-12-30T00:00:00Z");
	const ry = ed.getUTCFullYear();
	const yrFor = (mo: number) => (mo > ed.getUTCMonth() + 1 ? ry - 1 : ry);
	const mR = title.match(RANGE_RE);
	if (mR) {
		const mo = MONTH_MAP[(mR[1] ?? "").toLowerCase()];
		const day = Number(mR[2]);
		if (mo !== undefined && day >= 1 && day <= 31)
			return Math.floor(Date.UTC(yrFor(mo), mo, day) / 1000);
	}
	const mM = title.match(IN_MO_RE);
	if (mM) {
		const mo = MONTH_MAP[(mM[1] ?? "").toLowerCase()];
		if (mo !== undefined)
			return Math.floor(
				Date.UTC(mM[2] ? Number(mM[2]) : yrFor(mo), mo, 1) / 1000,
			);
	}
	const mO = title.match(ON_DAY_RE);
	if (mO) {
		const mo = MONTH_MAP[(mO[1] ?? "").toLowerCase()];
		const day = Number(mO[2]);
		if (mo !== undefined && day >= 1 && day <= 31)
			return Math.floor(Date.UTC(yrFor(mo), mo, day) / 1000);
	}
	return null;
}

/** Parse BTC/ETH/SOL/XRP title/slug/groupItemTitle into typed pricing spec (excludes 5m/15m). */
export function parseCryptoMarketSpec(
	title: string,
	slug: string,
	eventSlug: string,
	endSec: number,
	startSec: number | null = null,
	groupItemTitle = "",
): ParsedCryptoSpec {
	const text = `${title} ${groupItemTitle} ${slug} ${eventSlug}`.toLowerCase();
	const symbol = parseSymbol(text);
	if (!symbol) {
		return {
			family: "other",
			symbol: null,
			kind: "unknown",
			skipReason: "unsupported_symbol",
		};
	}

	if (
		/\b(up or down|updown)\b/.test(text) ||
		/\b(5m|15m|1h|4h|5-minute|15-minute|5 min|15 min|1 hour|4 hour)\b/.test(
			text,
		)
	) {
		if (/\b(5m|15m|5-minute|15-minute|5 min|15 min)\b/.test(text)) {
			return {
				family: "crypto_intraday_updown",
				symbol,
				kind: "unknown",
				skipReason: "excluded_5m_15m",
			};
		}
		const intervalSec = /\b4h\b|4 hour/.test(text)
			? 14_400
			: /\b1d\b|up-or-down-on-/.test(text)
				? 86_400
				: 3600;
		return {
			family: "crypto_intraday_updown",
			symbol,
			kind: "updown",
			intervalSec,
		};
	}

	const combinedTitle = `${title} ${groupItemTitle}`.trim();
	if (
		/\b(reach|hit|dip to|dip below|touch|drop to|fall to|pump to|above .* by |below .* by |all[\s-]time high|ath)\b/.test(
			combinedTitle.toLowerCase(),
		) ||
		/\b(what price will .* hit|hit-on-|dip-to-|reach-)\b/.test(text) ||
		/[↑↓]\s*\$?[\d,]+/.test(combinedTitle)
	) {
		const m = title.match(
			/\b(reach|hit|dip to|dip below|drop to|fall to|pump to|touch|above|below)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		const mA = !m
			? `${groupItemTitle} ${title}`.match(
					/([↑↓])\s*\$?([\d,]+(?:\.\d+)?[kKmM]?)/,
				)
			: null;
		const verb = (m?.[1] ?? mA?.[1] ?? "").toLowerCase();
		const barrier = m?.[2] ? parseUsd(m[2]) : mA?.[2] ? parseUsd(mA[2]) : null;
		const touchDir: "up" | "down" | undefined =
			verb === "↓" ||
			verb.startsWith("dip") ||
			verb.startsWith("drop") ||
			verb.startsWith("fall") ||
			verb === "below"
				? "down"
				: verb
					? "up"
					: undefined;
		const tw = parseTitleStartSec(title, endSec);
		const ws =
			tw && tw > 0
				? tw
				: startSec && startSec > 0
					? startSec
					: endSec > 0
						? endSec - 30 * 86_400
						: null;
		if (barrier && touchDir) {
			return {
				family: "crypto_barrier",
				symbol,
				kind: "barrier",
				barrier,
				touchDir,
				windowStartSec: ws,
			};
		}
		return {
			family: "crypto_barrier",
			symbol,
			kind: "unknown",
			skipReason: "unparsed_barrier",
			windowStartSec: ws,
		};
	}

	if (
		/\b(between|range)\b/.test(title.toLowerCase()) ||
		/\$[\d,]+(?:\.\d+)?\s*[–-]\s*\$?[\d,]+/.test(combinedTitle)
	) {
		const mB = title.match(
			/between\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)\s+and\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		const mD = !mB
			? combinedTitle.match(
					/\$([\d,]+(?:\.\d+)?[kKmM]?)\s*[–-]\s*\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
				)
			: null;
		const pair = mB ?? mD;
		if (pair) {
			const k1 = parseUsd(pair[1] ?? "");
			const k2 = parseUsd(pair[2] ?? "");
			if (k1 && k2) {
				return {
					family: "crypto_bucket",
					symbol,
					kind: "bucket",
					lowK: Math.min(k1, k2),
					highK: Math.max(k1, k2),
				};
			}
		}
		return {
			family: "crypto_bucket",
			symbol,
			kind: "unknown",
			skipReason: "unparsed_bucket",
		};
	}

	if (/\b(above|below|greater than|less than|over|under)\b/.test(text)) {
		const hasHour =
			/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc|pt|pst|pdt)?\b/i.test(
				title,
			) || /-\d{1,2}(?:am|pm)-et\b/i.test(`${slug} ${eventSlug}`);
		const family: ProtoFamily = hasHour
			? "crypto_hourly_above"
			: "crypto_daily_above";
		const m = combinedTitle.match(
			/\b(above|below|greater than|less than|over|under)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		if (m) {
			const v = (m[1] ?? "").toLowerCase();
			const strike = parseUsd(m[2] ?? "");
			if (strike) {
				return {
					family,
					symbol,
					kind: "above_below",
					strike,
					dir:
						v === "above" || v === "over" || v.startsWith("greater")
							? "above"
							: "below",
				};
			}
		}
		return { family, symbol, kind: "unknown", skipReason: "unparsed_strike" };
	}

	return {
		family: "other",
		symbol,
		kind: "unknown",
		skipReason: "unsupported_family",
	};
}

/** Causal barrier touch check using live spot, closed klines since windowStartSec, and price anomaly flag. */
export function isBarrierAlreadyTouched(
	spec: ParsedCryptoSpec,
	liveSpot: number,
	hourlyBars: readonly Kline[],
	recent1mBars: readonly Kline[] = [],
	mktYesPrice: number | null = null,
	preTouchProb: number | null = null,
): TouchCheckResult {
	if (spec.kind !== "barrier" || !spec.barrier || !spec.touchDir) {
		return { touched: false, suspectAlreadyTouched: false, reason: null };
	}
	const b = spec.barrier;
	const isUp = spec.touchDir === "up";
	if (liveSpot > 0 && (isUp ? liveSpot >= b : liveSpot <= b)) {
		return {
			touched: true,
			suspectAlreadyTouched: false,
			reason: "live_spot_crossed",
		};
	}
	const wsMs = (spec.windowStartSec ?? 0) * 1000;
	for (const hk of hourlyBars) {
		if (wsMs > 0 && hk.closeMs < wsMs) continue;
		if (isUp ? hk.high >= b : hk.low <= b) {
			return {
				touched: true,
				suspectAlreadyTouched: false,
				reason: "hourly_bar_crossed",
			};
		}
	}
	for (const mk of recent1mBars) {
		if (wsMs > 0 && mk.closeMs < wsMs) continue;
		if (isUp ? mk.high >= b : mk.low <= b) {
			return {
				touched: true,
				suspectAlreadyTouched: false,
				reason: "recent_1m_crossed",
			};
		}
	}
	const suspect =
		mktYesPrice !== null &&
		preTouchProb !== null &&
		mktYesPrice >= 0.98 &&
		preTouchProb < 0.5;
	return {
		touched: false,
		suspectAlreadyTouched: suspect,
		reason: suspect ? "price_ge_98_vs_low_prob" : null,
	};
}

/** Leg 2 model-gated carry clone matching PR #972 with exact live fd fee. */
export function evaluateCarrySignal(inp: CarrySignalInput): SignalResult {
	const maxRemSec = inp.maxRemSec ?? 7 * 86_400;
	const minCarryEdge = inp.minCarryEdge ?? 0.005;
	const unitFee = calcLiveTakerFee(1, inp.pAsk, inp.fd);
	if (inp.pAsk < 0.95 || inp.pAsk > 0.995) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "price_out_of_band",
		};
	}
	if (inp.tRemSec <= 0 || inp.tRemSec > maxRemSec) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "rem_out_of_bounds",
		};
	}
	const probs = [inp.pBs7d, inp.pBs24h, inp.pT3_7d, inp.pT3_24h];
	if (probs.some((p) => !Number.isFinite(p))) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "missing_model_prob",
		};
	}
	const modelProb = Math.min(...probs);
	const edge = modelProb - inp.pAsk - unitFee;
	return {
		trigger: edge >= minCarryEdge,
		modelProb: r4(modelProb),
		unitFee: r4(unitFee),
		edge: r4(edge),
		reason: edge >= minCarryEdge ? "ok" : "edge_below_min",
	};
}

/** Leg 1 pre-touch barrier tail diagnostic in [0.01, maxPrice]. */
export function evaluateBarrierTailSignal(inp: BarrierTailInput): SignalResult {
	const minEdge = inp.minEdge ?? 0.03;
	const maxPrice = inp.maxPrice ?? 0.25;
	const unitFee = calcLiveTakerFee(1, inp.pAsk, inp.fd);
	if (inp.alreadyTouched) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "post_touch_blocked",
		};
	}
	if (inp.tRemSec < 21_600) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "rem_lt_6h",
		};
	}
	if (inp.pAsk < 0.01 || inp.pAsk > maxPrice) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "price_out_of_band",
		};
	}
	const sigma = Math.min(inp.sigma7d, inp.sigma24h);
	if (!Number.isFinite(sigma) || sigma <= 0) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "invalid_sigma",
		};
	}
	const pTouch = oneTouchReflectionProb(
		inp.spot,
		inp.barrier,
		sigma,
		inp.tRemSec / (365 * 86_400),
		false,
	);
	const modelProb = inp.isNo ? 1 - pTouch : pTouch;
	const edge = modelProb - inp.pAsk - unitFee;
	return {
		trigger: edge >= minEdge,
		modelProb: r4(modelProb),
		unitFee: r4(unitFee),
		edge: r4(edge),
		reason: edge >= minEdge ? "ok" : "edge_below_min",
	};
}

interface RawBook {
	market?: string;
	asset_id?: string;
	timestamp?: string | number;
	tick_size?: string | number;
	min_order_size?: string | number;
	bids?: Array<{ price?: string | number; size?: string | number }>;
	asks?: Array<{ price?: string | number; size?: string | number }>;
}

/** Normalize raw CLOB /book payload into sorted levels and L2 depth stats. */
export function normalizeBook(raw: RawBook): NormalizedBook {
	const parseLevels = (ls: RawBook["bids"], dir: "asc" | "desc"): BookLevel[] =>
		(ls ?? [])
			.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
			.filter(
				(l) =>
					Number.isFinite(l.price) &&
					Number.isFinite(l.size) &&
					l.price > 0 &&
					l.price < 1 &&
					l.size > 0,
			)
			.sort((a, b) => (dir === "asc" ? a.price - b.price : b.price - a.price));

	const bids = parseLevels(raw.bids, "desc");
	const asks = parseLevels(raw.asks, "asc");
	const bestBid = bids[0]?.price ?? null;
	const bestAsk = asks[0]?.price ?? null;
	const mid =
		bestBid !== null && bestAsk !== null
			? (bestBid + bestAsk) / 2
			: (bestBid ?? bestAsk);
	const spread =
		bestBid !== null && bestAsk !== null ? r4(bestAsk - bestBid) : null;
	const priceAtShares = (levels: readonly BookLevel[], sh: number) => {
		let cum = 0;
		for (const l of levels) {
			cum += l.size;
			if (cum >= sh) return l.price;
		}
		return null;
	};
	const bestAskShares = asks[0]?.size ?? 0;
	const bestAskUsd = bestAsk !== null ? bestAsk * bestAskShares : 0;
	const totalAskUsdCap995 = asks
		.filter((l) => l.price <= 0.995)
		.reduce((s, l) => s + l.price * l.size, 0);
	const tickRaw = Number(raw.tick_size);
	const minOrdRaw = Number(raw.min_order_size);
	return {
		tokenId: String(raw.asset_id ?? ""),
		conditionId: String(raw.market ?? ""),
		tsMs: Number(raw.timestamp) || Date.now(),
		tickSize: Number.isFinite(tickRaw) && tickRaw > 0 ? tickRaw : 0.001,
		minOrderSize: Number.isFinite(minOrdRaw) && minOrdRaw > 0 ? minOrdRaw : 5,
		bids,
		asks,
		bestBid,
		bestAsk,
		mid,
		spread,
		bestAskShares: r2(bestAskShares),
		bestAskUsd: r2(bestAskUsd),
		bidQueueTopSh: r2(bids[0]?.size ?? 0),
		askDepth25Price: priceAtShares(asks, 25),
		askDepth50Price: priceAtShares(asks, 50),
		totalAskUsdCap995: r2(totalAskUsdCap995),
	};
}

/** Walk asks to fill `targetUsd` notional; returns exact dollar-weighted VWAP. */
export function walkAskNotional(
	asks: readonly BookLevel[],
	targetUsd: number,
): WalkFillResult {
	if (!Number.isFinite(targetUsd) || targetUsd <= 0 || asks.length === 0) {
		return {
			fillable: false,
			vwap: null,
			shares: 0,
			usdFilled: 0,
			maxPrice: null,
			levelsUsed: 0,
			meetsDustFilter: false,
		};
	}
	let remUsd = targetUsd;
	let shares = 0;
	let usdFilled = 0;
	let maxPrice: number | null = null;
	let levelsUsed = 0;
	for (const l of asks) {
		if (l.price <= 0 || l.size <= 0) continue;
		const levelUsd = l.price * l.size;
		const takeUsd = Math.min(remUsd, levelUsd);
		const takeSh = takeUsd / l.price;
		shares += takeSh;
		usdFilled += takeUsd;
		remUsd -= takeUsd;
		maxPrice = l.price;
		levelsUsed++;
		if (remUsd <= 1e-6) {
			return {
				fillable: true,
				vwap: r4(usdFilled / shares),
				shares: r2(shares),
				usdFilled: r2(usdFilled),
				maxPrice,
				levelsUsed,
				meetsDustFilter: shares >= MIN_SHARES_DUST_FILTER,
			};
		}
	}
	return {
		fillable: false,
		vwap: shares > 0 ? r4(usdFilled / shares) : null,
		shares: r2(shares),
		usdFilled: r2(usdFilled),
		maxPrice,
		levelsUsed,
		meetsDustFilter: shares >= MIN_SHARES_DUST_FILTER,
	};
}

/** Max USD deployable walking asks <= maxPrice while net edge stays >= minCarryEdge. */
export function computeMaxDeployableCarryUsd(
	asks: readonly BookLevel[],
	modelProb: number,
	fd: FeeDescriptor | null | undefined,
	minCarryEdge = 0.005,
	maxPrice = 0.995,
	minShares = MIN_SHARES_DUST_FILTER,
): number {
	if (!Number.isFinite(modelProb) || asks.length === 0) return 0;
	let cumUsd = 0;
	let cumSh = 0;
	for (const l of asks) {
		if (l.price <= 0 || l.size <= 0 || l.price > maxPrice) break;
		const margFee = calcLiveTakerFee(1, l.price, fd);
		const margEdge = modelProb - l.price - margFee;
		if (margEdge < minCarryEdge) break;
		const nextUsd = cumUsd + l.price * l.size;
		const nextSh = cumSh + l.size;
		const vwap = nextUsd / nextSh;
		const fee = calcLiveTakerFee(1, vwap, fd);
		if (modelProb - vwap - fee < minCarryEdge) break;
		cumUsd = nextUsd;
		cumSh = nextSh;
	}
	return cumSh >= minShares ? r2(cumUsd) : 0;
}

/** Compute event-level, symbol-date-level risk caps and quarter-Kelly sizing stats. */
export function computeRiskCapSummary(
	triggers: readonly TriggeredSnapshot[],
	notionalUsd = 100,
): RiskCapSummary {
	if (triggers.length === 0) {
		return {
			nTriggers: 0,
			nDistinctEvents: 0,
			nDistinctSymbolDates: 0,
			uncappedNotionalUsd: 0,
			eventCappedNotionalUsd: 0,
			symbolDateCappedNotionalUsd: 0,
			maxEventExposureUsd: 0,
			avgVwap: null,
			avgFeePerSh: null,
			avgModelProb: null,
			breakevenWinRatePct: null,
			winsNeededPerLoss: null,
			medianQuarterKellyPct: null,
			maxTotalDeployableUsd: 0,
			eventCappedDeployableUsd: 0,
		};
	}
	const byEvent = new Map<string, { count: number; maxDep: number }>();
	const bySymDate = new Map<string, number>();
	const vwaps: number[] = [];
	const fees: number[] = [];
	const mps: number[] = [];
	const qKellys: number[] = [];
	let maxDepTotal = 0;

	for (const t of triggers) {
		const px = t.vwap100 ?? t.bestAsk;
		vwaps.push(px);
		fees.push(t.feePerSh100);
		mps.push(t.modelProb);
		const edge = t.modelProb - px - t.feePerSh100;
		const denom = Math.max(1e-4, 1 - px);
		qKellys.push(r2(0.25 * Math.max(0, edge / denom) * 100));
		maxDepTotal += t.maxDeployUsd;

		const ev = byEvent.get(t.eventId) ?? { count: 0, maxDep: 0 };
		ev.count++;
		ev.maxDep = Math.max(ev.maxDep, t.maxDeployUsd);
		byEvent.set(t.eventId, ev);

		const sk = `${t.symbol}:${t.endDate}`;
		bySymDate.set(sk, (bySymDate.get(sk) ?? 0) + notionalUsd);
	}

	const avgVwap = vwaps.reduce((s, x) => s + x, 0) / vwaps.length;
	const avgFee = fees.reduce((s, x) => s + x, 0) / fees.length;
	const avgMp = mps.reduce((s, x) => s + x, 0) / mps.length;
	const pBe = Math.min(0.9999, avgVwap + avgFee);
	const evCapDep = [...byEvent.values()].reduce(
		(s, e) => s + Math.min(notionalUsd, e.maxDep),
		0,
	);
	const symDateCapped = [...bySymDate.values()].reduce(
		(s, x) => s + Math.min(200, x),
		0,
	);
	const maxEvCount = Math.max(...[...byEvent.values()].map((e) => e.count));
	return {
		nTriggers: triggers.length,
		nDistinctEvents: byEvent.size,
		nDistinctSymbolDates: bySymDate.size,
		uncappedNotionalUsd: r2(triggers.length * notionalUsd),
		eventCappedNotionalUsd: r2(byEvent.size * notionalUsd),
		symbolDateCappedNotionalUsd: r2(symDateCapped),
		maxEventExposureUsd: r2(maxEvCount * notionalUsd),
		avgVwap: r4(avgVwap),
		avgFeePerSh: r4(avgFee),
		avgModelProb: r4(avgMp),
		breakevenWinRatePct: r2(pBe * 100),
		winsNeededPerLoss: r1(pBe / Math.max(1e-4, 1 - pBe)),
		medianQuarterKellyPct:
			median(qKellys) !== null ? r2(median(qKellys) as number) : null,
		maxTotalDeployableUsd: r2(maxDepTotal),
		eventCappedDeployableUsd: r2(evCapDep),
	};
}

/** Compare last /v2/trades print trigger against real L2 bestAsk & $100 VWAP. */
export function computePrintVsL2Comparison(
	rows: ReadonlyArray<{
		lastPrint: number | null;
		printAgeSec: number | null;
		bestAsk: number | null;
		vwap100: number | null;
		printTriggers: boolean;
		bestAskTriggers: boolean;
		vwap100Triggers: boolean;
	}>,
): PrintVsL2Summary {
	const both = rows.filter(
		(r) => r.lastPrint !== null && r.bestAsk !== null && r.lastPrint > 0,
	);
	const medR = (arr: readonly number[]) => {
		const m = median(arr);
		return m !== null ? r2(m) : null;
	};
	const p90R = (arr: readonly number[]) => {
		const m = p90(arr);
		return m !== null ? r2(m) : null;
	};
	const baDiffs: number[] = [];
	const vwapDiffs: number[] = [];
	const ages: number[] = [];
	let nPrint = 0;
	let nBa = 0;
	let nVw = 0;
	let nMirage = 0;
	for (const r of both) {
		const lp = r.lastPrint as number;
		baDiffs.push(((r.bestAsk as number) - lp) * 100);
		if (r.vwap100 !== null) vwapDiffs.push((r.vwap100 - lp) * 100);
		if (r.printAgeSec !== null) ages.push(r.printAgeSec);
		if (r.printTriggers) {
			nPrint++;
			if (!r.vwap100Triggers) nMirage++;
		}
		if (r.bestAskTriggers) nBa++;
		if (r.vwap100Triggers) nVw++;
	}
	const medAge = median(ages);
	return {
		nWithBoth: both.length,
		nPrintTriggers: nPrint,
		nL2BestAskTriggers: nBa,
		nL2Vwap100Triggers: nVw,
		nMiragePrintOnly: nMirage,
		mirageRatePct: nPrint > 0 ? r2((nMirage / nPrint) * 100) : null,
		medianBestAskMinusPrintCents: medR(baDiffs),
		p90BestAskMinusPrintCents: p90R(baDiffs),
		medianVwap100MinusPrintCents: medR(vwapDiffs),
		p90Vwap100MinusPrintCents: p90R(vwapDiffs),
		medianPrintAgeSec: medAge !== null ? r1(medAge) : null,
	};
}

/** Scoped verdict classifier preserving Type-II epistemic symmetry (never kills go1000). */
export function classifyL2ShadowVerdict(inp: {
	liveMarketsScanned: number;
	printVsL2: PrintVsL2Summary;
	stillEdgePositive60sPct: number | null;
	medianVwap100Drift60sCents: number | null;
	maxTotalDeployableUsd: number;
}): L2ShadowVerdict {
	const testedScope = `Live CLOB L2 best-ask books, live fd, and /v2/trades prints across ${inp.liveMarketsScanned} active BTC/ETH/SOL/XRP barrier & daily-above markets (TAKER paper-only).`;
	const notTested =
		"Settled live/paper fills, multi-week regime shifts, Chainlink TWAP-60s basis, Deribit SVI smile, and crypto_bucket/hourly live execution.";
	const reopenCondition =
		"Run hosted paper forward shadow (>=50 settled events) with event max-loss caps, or re-scan across volatile London/NY sessions.";

	const totalSig = Math.max(
		inp.printVsL2.nPrintTriggers,
		inp.printVsL2.nL2Vwap100Triggers,
	);
	if (inp.liveMarketsScanned < 30 || totalSig < 5) {
		return {
			verdict: "UNPROVEN",
			flag: STRATEGY_FLAG,
			testedScope,
			notTested,
			reopenCondition,
			reasons: [
				`Insufficient live triggers or market coverage (markets=${inp.liveMarketsScanned}, printTrig=${inp.printVsL2.nPrintTriggers}, l2Vwap100Trig=${inp.printVsL2.nL2Vwap100Triggers}).`,
			],
		};
	}
	const mirage = inp.printVsL2.mirageRatePct ?? 0;
	const persist = inp.stillEdgePositive60sPct ?? 0;
	if (
		inp.printVsL2.nPrintTriggers >= 5 &&
		mirage >= 60 &&
		inp.printVsL2.nL2Vwap100Triggers < 3
	) {
		return {
			verdict: "BASELINE_REJECTED_L2_MIRAGE",
			flag: STRATEGY_FLAG,
			testedScope,
			notTested,
			reopenCondition,
			reasons: [
				`Print-vs-L2 mirage=${mirage}% (${inp.printVsL2.nMiragePrintOnly}/${inp.printVsL2.nPrintTriggers} vanished on live $100 VWAP); scoped strictly to this live snapshot window.`,
			],
		};
	}
	if (
		inp.printVsL2.nL2Vwap100Triggers >= 5 &&
		(persist >= 50 || inp.stillEdgePositive60sPct === null) &&
		inp.maxTotalDeployableUsd >= 500
	) {
		return {
			verdict: "L2_SHADOW_PASS",
			flag: STRATEGY_FLAG,
			testedScope,
			notTested,
			reopenCondition,
			reasons: [
				`l2Vwap100Triggers=${inp.printVsL2.nL2Vwap100Triggers}, deployable=$${inp.maxTotalDeployableUsd}, mirage=${mirage}%, persist60s=${inp.stillEdgePositive60sPct ?? "n/a"}%.`,
			],
		};
	}
	return {
		verdict: "L2_SHADOW_THIN_DEPTH",
		flag: STRATEGY_FLAG,
		testedScope,
		notTested,
		reopenCondition,
		reasons: [
			`l2Vwap100Triggers=${inp.printVsL2.nL2Vwap100Triggers}, l2BestAskTriggers=${inp.printVsL2.nL2BestAskTriggers}, deployable=$${inp.maxTotalDeployableUsd}, persist60s=${inp.stillEdgePositive60sPct ?? "n/a"}%, vwapDrift60s=${inp.medianVwap100Drift60sCents ?? "n/a"}c.`,
		],
	};
}

export function parseShadowCliArgs(argv: readonly string[]): ShadowCliArgs {
	const getFlag = (name: string, def: number): number => {
		const idx = argv.indexOf(name);
		if (idx === -1) return def;
		const v = Number(argv[idx + 1]);
		if (!Number.isFinite(v) || v < 0) {
			throw new Error(`invalid ${name}: ${argv[idx + 1]}`);
		}
		return Math.floor(v);
	};
	return {
		cycles: Math.max(1, getFlag("--cycles", 4)),
		intervalSec: getFlag("--interval-sec", 65),
		maxMarkets: Math.max(30, getFlag("--max-markets", 220)),
		softDeadlineSec: Math.max(60, getFlag("--soft-deadline-s", 520)),
	};
}

/** Family-stratified selector preventing barrier events from crowding out daily/hourly/updown. */
export function selectStratifiedCarryWatch<
	T extends { spec: { family: ProtoFamily }; volumeUsd: number },
>(
	carryBand: readonly T[],
	nearBand: readonly T[],
	cap: number,
): { selected: T[]; carryBandCounts: Record<string, number> } {
	const fams: ProtoFamily[] = [
		"crypto_daily_above",
		"crypto_barrier",
		"crypto_hourly_above",
		"crypto_intraday_updown",
	];
	const quotas: Record<string, number> = {
		crypto_daily_above: Math.floor(cap * 0.42),
		crypto_barrier: Math.floor(cap * 0.37),
		crypto_hourly_above: Math.floor(cap * 0.14),
		crypto_intraday_updown: Math.max(5, Math.floor(cap * 0.07)),
	};
	const carryBandCounts: Record<string, number> = {};
	const byFamCarry = new Map<ProtoFamily, T[]>();
	const byFamNear = new Map<ProtoFamily, T[]>();
	for (const f of fams) {
		const cb = carryBand
			.filter((x) => x.spec.family === f)
			.sort((a, b) => b.volumeUsd - a.volumeUsd);
		carryBandCounts[f.replace("crypto_", "")] = cb.length;
		byFamCarry.set(f, cb);
		byFamNear.set(
			f,
			nearBand
				.filter((x) => x.spec.family === f)
				.sort((a, b) => b.volumeUsd - a.volumeUsd),
		);
	}
	const out: T[] = [];
	const used = new Set<T>();
	const push = (item: T) => {
		if (used.has(item) || out.length >= cap) return;
		used.add(item);
		out.push(item);
	};
	for (const f of fams) {
		for (const item of (byFamCarry.get(f) ?? []).slice(0, quotas[f] ?? 10)) {
			push(item);
		}
	}
	for (const f of fams) {
		for (const item of byFamCarry.get(f) ?? []) push(item);
	}
	for (const f of fams) {
		for (const item of (byFamNear.get(f) ?? []).slice(
			0,
			Math.max(5, Math.floor((quotas[f] ?? 10) / 2)),
		)) {
			push(item);
		}
	}
	for (const f of fams) {
		for (const item of byFamNear.get(f) ?? []) push(item);
	}
	return { selected: out, carryBandCounts };
}

// --- Network & Live Runner ---

interface GammaEvent {
	id?: string;
	slug?: string;
	title?: string;
	startDate?: string;
	endDate?: string;
	closed?: boolean;
	markets?: Array<{
		conditionId?: string;
		question?: string;
		groupItemTitle?: string;
		slug?: string;
		startDate?: string;
		endDate?: string;
		createdAt?: string;
		active?: boolean;
		closed?: boolean;
		enableOrderBook?: boolean;
		volumeNum?: number;
		volume?: string | number;
		outcomes?: string | string[];
		outcomePrices?: string | string[];
		clobTokenIds?: string | string[];
	}>;
}

interface ClobMarketResp {
	fd?: FeeDescriptor | null;
	sd?: number;
	mts?: number;
	mos?: number;
}

interface TradeRow {
	token_id?: string;
	asset?: string;
	price?: number | string;
	size?: number | string;
	timestamp?: number | string;
	side?: string;
}

interface LiveCandidate {
	conditionId: string;
	eventId: string;
	eventSlug: string;
	title: string;
	endSec: number;
	endDate: string;
	favIdx: 0 | 1;
	favOutcome: string;
	favTokenId: string;
	gammaFavPrice: number;
	gammaYesPrice: number;
	volumeUsd: number;
	isLeg1Watch: boolean;
	spec: ParsedCryptoSpec;
}

const hostState = new Map<string, { nextMs: number; inFlight: number }>();
const httpStats = { ok: 0, err: 0, retries: 0, notFound: 0 };
let softDeadlineMs = Date.now() + 520_000;
const timeLeft = (): number => softDeadlineMs - Date.now();

async function fetchJson<T>(
	url: string,
	maxRetries = 2,
	minGapMs = 100,
	maxConc = 3,
): Promise<T | null> {
	if (timeLeft() < 12_000) return null;
	const host = new URL(url).host;
	let st = hostState.get(host);
	if (!st) {
		st = { nextMs: 0, inFlight: 0 };
		hostState.set(host, st);
	}
	while (st.inFlight >= maxConc) await sleep(25);
	st.inFlight++;
	try {
		for (let att = 0; att <= maxRetries; att++) {
			const now = Date.now();
			const wait = Math.max(0, st.nextMs - now);
			st.nextMs = Math.max(now, st.nextMs) + minGapMs;
			if (wait > 0) await sleep(wait);
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 18_000);
			try {
				const res = await fetch(url, {
					signal: ctrl.signal,
					headers: { "user-agent": "poly-go1000-l2-shadow/1.0" },
				});
				clearTimeout(timer);
				if (res.status === 404) {
					httpStats.notFound++;
					return null;
				}
				if (res.status === 429 || res.status >= 500) {
					httpStats.retries++;
					if (att === maxRetries) {
						httpStats.err++;
						return null;
					}
					await sleep(500 * 2 ** att + Math.floor(Math.random() * 200));
					continue;
				}
				if (!res.ok) {
					httpStats.err++;
					return null;
				}
				httpStats.ok++;
				return (await res.json()) as T;
			} catch {
				clearTimeout(timer);
				httpStats.retries++;
				if (att === maxRetries) {
					httpStats.err++;
					return null;
				}
				await sleep(400 * 2 ** att);
			}
		}
		return null;
	} finally {
		st.inFlight--;
	}
}

async function mapPool<T, R>(
	items: readonly T[],
	conc: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(conc, items.length) }, async () => {
			while (true) {
				const idx = i++;
				if (idx >= items.length || timeLeft() < 18_000) break;
				out[idx] = await fn(items[idx] as T);
			}
		}),
	);
	return out;
}

function parseStrList(raw: string | string[] | undefined): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function normTsSec(v: unknown): number {
	const n = Number(v);
	if (Number.isFinite(n) && n > 0) {
		return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
	}
	if (typeof v === "string") {
		const ms = Date.parse(v);
		if (Number.isFinite(ms)) return Math.floor(ms / 1000);
	}
	return 0;
}

function parseKlines(raw: unknown): Kline[] {
	if (!Array.isArray(raw)) return [];
	const out: Kline[] = [];
	for (const k of raw) {
		if (!Array.isArray(k) || k.length < 7) continue;
		out.push({
			openMs: num(k[0]),
			open: num(k[1]),
			high: num(k[2]),
			low: num(k[3]),
			close: num(k[4]),
			closeMs: num(k[6]),
		});
	}
	return out;
}

function realizedVol(
	hourly: readonly Kline[],
	tMs: number,
	hoursBack: number,
	minBars: number,
): number | null {
	const fromMs = tMs - hoursBack * 3_600_000;
	const bars = hourly.filter(
		(k) => k.closeMs <= tMs && k.openMs >= fromMs && k.close > 0 && k.open > 0,
	);
	if (bars.length < minBars) return null;
	const rets: number[] = [];
	for (let i = 1; i < bars.length; i++) {
		const a = bars[i - 1]?.close ?? 0;
		const b = bars[i]?.close ?? 0;
		if (a > 0 && b > 0) rets.push(Math.log(b / a));
	}
	if (rets.length < minBars - 1) return null;
	const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
	const variance =
		rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (rets.length - 1);
	return Math.sqrt(Math.max(0, variance) * 8760);
}

async function fetchBinanceState(symbols: readonly string[]): Promise<{
	hourly: Map<string, Kline[]>;
	spots: Map<string, number>;
}> {
	const nowMs = Date.now();
	const startMs = nowMs - 35 * 86_400_000;
	const hourly = new Map<string, Kline[]>();
	const spots = new Map<string, number>();
	await mapPool(symbols, 4, async (sym) => {
		const ks = parseKlines(
			await fetchJson<unknown[]>(
				`${BINANCE_API}/api/v3/klines?symbol=${sym}&interval=1h&startTime=${startMs}&endTime=${nowMs}&limit=900`,
				2,
				110,
				4,
			),
		).filter((k) => k.closeMs <= nowMs);
		hourly.set(sym, ks);
		const tk = await fetchJson<{ price?: string }>(
			`${BINANCE_API}/api/v3/ticker/price?symbol=${sym}`,
			2,
			100,
			4,
		);
		const px = Number(tk?.price);
		spots.set(
			sym,
			Number.isFinite(px) && px > 0 ? px : (ks.at(-1)?.close ?? 0),
		);
	});
	return { hourly, spots };
}

async function refreshSpots(
	symbols: readonly string[],
): Promise<Map<string, number>> {
	const out = new Map<string, number>();
	await mapPool(symbols, 4, async (sym) => {
		const tk = await fetchJson<{ price?: string }>(
			`${BINANCE_API}/api/v3/ticker/price?symbol=${sym}`,
			2,
			100,
			4,
		);
		const px = Number(tk?.price);
		if (Number.isFinite(px) && px > 0) out.set(sym, px);
	});
	return out;
}

function buildDailySlugs(nowMs: number): string[] {
	const slugs: string[] = [];
	const assets = ["bitcoin", "ethereum", "solana", "xrp"];
	for (let d = 0; d <= 3; d++) {
		const dt = new Date(nowMs + d * 86_400_000);
		const mo = MONTHS[dt.getUTCMonth()] ?? "december";
		const day = dt.getUTCDate();
		const yr = dt.getUTCFullYear();
		for (const a of assets) {
			slugs.push(`${a}-above-on-${mo}-${day}-${yr}`);
			slugs.push(`${a}-above-on-${mo}-${day}`);
		}
	}
	return slugs;
}

async function discoverLiveCandidates(maxMarkets: number): Promise<{
	carryWatch: LiveCandidate[];
	leg1Watch: LiveCandidate[];
	rawDiscovered: number;
	rawByFamily: Record<string, number>;
	carryBandCounts: Record<string, number>;
}> {
	const nowMs = Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	const seen = new Set<string>();
	const carryBand: LiveCandidate[] = [];
	const nearBand: LiveCandidate[] = [];
	const leg1Band: LiveCandidate[] = [];
	const rawByFamily: Record<string, number> = {};

	const ingest = (evs: GammaEvent[]) => {
		for (const ev of evs) {
			if (ev.closed) continue;
			const evSlug = String(ev.slug ?? "");
			const evId = String(ev.id ?? evSlug);
			for (const m of ev.markets ?? []) {
				if (m.closed || m.active === false || m.enableOrderBook === false) {
					continue;
				}
				const cid = String(m.conditionId ?? "").toLowerCase();
				if (!cid || seen.has(cid)) continue;
				const endSec = normTsSec(m.endDate ?? ev.endDate);
				if (endSec <= nowSec + 120) continue;
				const outcomes = parseStrList(m.outcomes);
				const prices = parseStrList(m.outcomePrices).map(Number);
				const tokens = parseStrList(m.clobTokenIds);
				if (
					outcomes.length !== 2 ||
					prices.length !== 2 ||
					tokens.length !== 2
				) {
					continue;
				}
				const p0 = prices[0] ?? 0;
				const p1 = prices[1] ?? 0;
				if (!Number.isFinite(p0) || !Number.isFinite(p1)) continue;
				const title = String(m.question ?? ev.title ?? "");
				const slug = String(m.slug ?? "");
				const startSec =
					normTsSec(m.startDate ?? ev.startDate ?? m.createdAt) || null;
				const spec = parseCryptoMarketSpec(
					title,
					slug,
					evSlug,
					endSec,
					startSec,
					String(m.groupItemTitle ?? ""),
				);
				if (!spec.symbol || spec.kind === "unknown") continue;
				if (
					spec.family !== "crypto_barrier" &&
					spec.family !== "crypto_daily_above" &&
					spec.family !== "crypto_hourly_above" &&
					spec.family !== "crypto_intraday_updown"
				) {
					continue;
				}
				seen.add(cid);
				rawByFamily[spec.family] = (rawByFamily[spec.family] ?? 0) + 1;
				const vol = num(m.volumeNum ?? m.volume);
				const endDate = new Date(endSec * 1000).toISOString().slice(0, 10);
				const favIdx: 0 | 1 = p0 >= p1 ? 0 : 1;
				const favP = favIdx === 0 ? p0 : p1;
				const cand: LiveCandidate = {
					conditionId: cid,
					eventId: evId,
					eventSlug: evSlug,
					title,
					endSec,
					endDate,
					favIdx,
					favOutcome: outcomes[favIdx] ?? "Yes",
					favTokenId: tokens[favIdx] ?? "",
					gammaFavPrice: favP,
					gammaYesPrice: p0,
					volumeUsd: vol,
					isLeg1Watch: false,
					spec,
				};
				if (
					spec.kind === "barrier" &&
					((p0 >= 0.01 && p0 <= 0.25) || (p1 >= 0.01 && p1 <= 0.25)) &&
					endSec - nowSec >= 21_600
				) {
					const lowIdx: 0 | 1 = p0 <= p1 ? 0 : 1;
					leg1Band.push({
						...cand,
						favIdx: lowIdx,
						favOutcome: outcomes[lowIdx] ?? "Yes",
						favTokenId: tokens[lowIdx] ?? "",
						gammaFavPrice: lowIdx === 0 ? p0 : p1,
						isLeg1Watch: true,
					});
				}
				if (endSec - nowSec <= 7 * 86_400) {
					if (favP >= 0.88 && favP <= 0.999) carryBand.push(cand);
					else nearBand.push(cand);
				} else if (favP >= 0.9 && favP <= 0.999) {
					nearBand.push(cand);
				}
			}
		}
	};

	for (const tag of ["hit-price", "crypto-prices"] as const) {
		for (const off of [0, 100, 200]) {
			const qs = new URLSearchParams({
				active: "true",
				closed: "false",
				tag_slug: tag,
				limit: "100",
				offset: String(off),
				order: "volume",
				ascending: "false",
			});
			const evs = await fetchJson<GammaEvent[]>(
				`${GAMMA_API}/events?${qs}`,
				2,
				110,
				2,
			);
			if (!Array.isArray(evs) || evs.length === 0) break;
			ingest(evs);
			if (evs.length < 100) break;
		}
	}

	await mapPool(buildDailySlugs(nowMs), 3, async (slug) => {
		const evs = await fetchJson<GammaEvent[]>(
			`${GAMMA_API}/events?slug=${slug}`,
			1,
			90,
			3,
		);
		if (Array.isArray(evs) && evs.length > 0) ingest(evs);
	});

	leg1Band.sort((a, b) => b.volumeUsd - a.volumeUsd);
	const { selected: carryWatch, carryBandCounts } = selectStratifiedCarryWatch(
		carryBand,
		nearBand,
		Math.max(30, maxMarkets - 25),
	);

	return {
		carryWatch,
		leg1Watch: leg1Band.slice(0, 25),
		rawDiscovered: seen.size,
		rawByFamily,
		carryBandCounts,
	};
}

interface CycleRecord {
	c: LiveCandidate;
	fd: FeeDescriptor | null;
	fdVerified: boolean;
	sd: number | null;
	book1: NormalizedBook;
	touch: TouchCheckResult;
	lastPrint: number | null;
	printAgeSec: number | null;
	printTriggers: boolean;
	bestAskTriggers: boolean;
	vwap100Triggers: boolean;
	vwap100: number | null;
	vwapByUsd: Record<number, WalkFillResult>;
	modelProb: number;
	edgeBestAsk: number | null;
	edgeVwap100: number | null;
	edgeVwap100Raw: number | null;
	feePerSh100: number;
	maxDeployUsd: number;
	passiveBidEdge: number | null;
	passiveImproveEdge: number | null;
	latestBook: NormalizedBook | null;
	latestStillExec: boolean;
	latestStillEdge: boolean;
	askDrift60sCents: number | null;
	vwap100Drift60sCents: number | null;
	midMarkout60sCents: number | null;
}

export function computeModelProbs(
	c: Pick<LiveCandidate, "favOutcome" | "spec">,
	spot: number,
	s7: number,
	s24: number,
	tRemSec: number,
): { pBs7d: number; pBs24h: number; pT3_7d: number; pT3_24h: number } | null {
	if (spot <= 0 || s7 <= 0 || s24 <= 0 || tRemSec <= 0) return null;
	const tYr = tRemSec / (365 * 86_400);
	const isNo = c.favOutcome.toLowerCase() === "no";
	const wrap = (p: number) => (isNo ? 1 - p : p);
	if (c.spec.kind === "barrier" && c.spec.barrier && c.spec.touchDir) {
		const b = c.spec.barrier;
		return {
			pBs7d: wrap(oneTouchReflectionProb(spot, b, s7, tYr, false)),
			pBs24h: wrap(oneTouchReflectionProb(spot, b, s24, tYr, false)),
			pT3_7d: wrap(oneTouchReflectionProb(spot, b, s7, tYr, true)),
			pT3_24h: wrap(oneTouchReflectionProb(spot, b, s24, tYr, true)),
		};
	}
	if (c.spec.kind === "above_below" && c.spec.strike && c.spec.dir) {
		const k = c.spec.strike;
		const d = c.spec.dir;
		return {
			pBs7d: wrap(digitalAboveProb(spot, k, s7, tYr, d, false)),
			pBs24h: wrap(digitalAboveProb(spot, k, s24, tYr, d, false)),
			pT3_7d: wrap(digitalAboveProb(spot, k, s7, tYr, d, true)),
			pT3_24h: wrap(digitalAboveProb(spot, k, s24, tYr, d, true)),
		};
	}
	return null;
}

async function main(): Promise<void> {
	const startedMs = Date.now();
	const opts = parseShadowCliArgs(process.argv.slice(2));
	softDeadlineMs = startedMs + opts.softDeadlineSec * 1000;

	const disc = await discoverLiveCandidates(opts.maxMarkets);
	const symbols = [
		...new Set(
			[...disc.carryWatch, ...disc.leg1Watch]
				.map((c) => c.spec.symbol)
				.filter((s): s is string => Boolean(s)),
		),
	];
	const { hourly, spots } = await fetchBinanceState(symbols);
	const nowSec = Math.floor(Date.now() / 1000);
	const vols = new Map<string, { s7: number; s24: number }>();
	for (const sym of symbols) {
		const h = hourly.get(sym) ?? [];
		const s7 = realizedVol(h, Date.now(), 168, 20);
		const s24 = realizedVol(h, Date.now(), 24, 12);
		if (s7 && s24) vols.set(sym, { s7, s24 });
	}

	const feeDist: Record<string, number> = {};
	const records: CycleRecord[] = [];
	let suspectPostTouch = 0;
	let confirmedTouched = 0;

	await mapPool(disc.carryWatch, 4, async (c) => {
		const sym = c.spec.symbol;
		if (!sym) return;
		const spot = spots.get(sym) ?? 0;
		const v = vols.get(sym);
		if (!v || spot <= 0) return;

		const [rawBk, cm, rawTr] = await Promise.all([
			fetchJson<RawBook>(`${CLOB_API}/book?token_id=${c.favTokenId}`, 2, 85, 4),
			fetchJson<ClobMarketResp>(
				`${CLOB_API}/clob-markets/${c.conditionId}`,
				2,
				95,
				4,
			),
			fetchJson<{ data?: TradeRow[] }>(
				`${DATA_API}/v2/trades?condition=${c.conditionId}&taker_only=false&limit=20`,
				1,
				110,
				3,
			),
		]);
		if (!rawBk) return;
		const book1 = normalizeBook(rawBk);
		const fd = cm?.fd ?? null;
		const fdKey = fd ? `${fd.r}/${fd.e}` : cm ? "null" : "missing";
		feeDist[fdKey] = (feeDist[fdKey] ?? 0) + 1;

		const tRemSec = c.endSec - nowSec;
		const preProbs = computeModelProbs(c, spot, v.s7, v.s24, tRemSec);
		const preTouchProbYes =
			c.spec.kind === "barrier" && c.spec.barrier
				? oneTouchReflectionProb(
						spot,
						c.spec.barrier,
						Math.max(v.s7, v.s24),
						Math.max(1e-6, tRemSec / (365 * 86_400)),
						false,
					)
				: null;
		const touch = isBarrierAlreadyTouched(
			c.spec,
			spot,
			hourly.get(sym) ?? [],
			[],
			c.gammaYesPrice,
			preTouchProbYes,
		);
		if (touch.touched) confirmedTouched++;
		if (touch.suspectAlreadyTouched) suspectPostTouch++;

		// Most recent normalized trade print for this outcome token.
		const rows = Array.isArray(rawTr?.data) ? rawTr.data : [];
		let lastPrint: number | null = null;
		let printAgeSec: number | null = null;
		for (const tr of rows) {
			const ts = normTsSec(tr.timestamp);
			const px = num(tr.price);
			const tok = String(tr.token_id ?? tr.asset ?? "");
			if (ts <= 0 || px <= 0 || px >= 1 || !tok) continue;
			lastPrint = tok === c.favTokenId ? px : 1 - px;
			printAgeSec = Math.max(0, nowSec - ts);
			break;
		}

		const vwapByUsd: Record<number, WalkFillResult> = {};
		for (const amt of TARGET_NOTIONALS) {
			vwapByUsd[amt] = walkAskNotional(book1.asks, amt);
		}
		const v100 = vwapByUsd[100]?.fillable ? vwapByUsd[100].vwap : null;
		const modelProb = preProbs
			? Math.min(
					preProbs.pBs7d,
					preProbs.pBs24h,
					preProbs.pT3_7d,
					preProbs.pT3_24h,
				)
			: 0;
		const isPreTouchSafe = !touch.touched && !touch.suspectAlreadyTouched;

		const sig = (px: number | null) =>
			preProbs && px !== null && isPreTouchSafe
				? evaluateCarrySignal({
						pAsk: px,
						...preProbs,
						tRemSec,
						fd,
						minCarryEdge: 0.005,
					})
				: null;
		const sigPrint = sig(lastPrint);
		const sigBa = sig(book1.bestAsk);
		const sigVw = sig(v100);

		const fee100 = v100 !== null ? calcLiveTakerFee(1, v100, fd) : 0;
		const maxDep =
			isPreTouchSafe && preProbs
				? computeMaxDeployableCarryUsd(book1.asks, modelProb, fd, 0.005, 0.995)
				: 0;
		const improvePx =
			book1.bestBid !== null
				? Math.min(0.995, r4(book1.bestBid + book1.tickSize))
				: null;

		records.push({
			c,
			fd,
			fdVerified: cm !== null,
			sd: cm?.sd ?? null,
			book1,
			touch,
			lastPrint,
			printAgeSec,
			printTriggers: Boolean(sigPrint?.trigger),
			bestAskTriggers: Boolean(sigBa?.trigger),
			vwap100Triggers: Boolean(sigVw?.trigger),
			vwap100: v100,
			vwapByUsd,
			modelProb: r4(modelProb),
			edgeBestAsk: sigBa ? sigBa.edge : null,
			edgeVwap100: sigVw ? sigVw.edge : null,
			edgeVwap100Raw:
				isPreTouchSafe && preProbs && v100 !== null
					? r4(modelProb - v100 - fee100)
					: null,
			feePerSh100: fee100,
			maxDeployUsd: maxDep,
			passiveBidEdge:
				isPreTouchSafe && book1.bestBid !== null && preProbs
					? r4(modelProb - book1.bestBid)
					: null,
			passiveImproveEdge:
				isPreTouchSafe && improvePx !== null && preProbs
					? r4(modelProb - improvePx)
					: null,
			latestBook: null,
			latestStillExec: false,
			latestStillEdge: false,
			askDrift60sCents: null,
			vwap100Drift60sCents: null,
			midMarkout60sCents: null,
		});
	});

	// Leg 1 live L2 diagnostic snapshot
	let leg1Scanned = 0;
	const leg1Spreads: number[] = [];
	const leg1AskUsd: number[] = [];
	let leg1Triggers = 0;
	await mapPool(disc.leg1Watch, 3, async (c) => {
		const sym = c.spec.symbol;
		const v = sym ? vols.get(sym) : undefined;
		const spot = sym ? (spots.get(sym) ?? 0) : 0;
		if (!sym || !v || spot <= 0 || !c.spec.barrier) return;
		const [rawBk, cm] = await Promise.all([
			fetchJson<RawBook>(`${CLOB_API}/book?token_id=${c.favTokenId}`, 1, 90, 3),
			fetchJson<ClobMarketResp>(
				`${CLOB_API}/clob-markets/${c.conditionId}`,
				1,
				95,
				3,
			),
		]);
		if (!rawBk) return;
		const bk = normalizeBook(rawBk);
		leg1Scanned++;
		if (bk.spread !== null) leg1Spreads.push(bk.spread * 100);
		leg1AskUsd.push(bk.bestAskUsd);
		const touch = isBarrierAlreadyTouched(c.spec, spot, hourly.get(sym) ?? []);
		if (!touch.touched && bk.bestAsk !== null) {
			const sig = evaluateBarrierTailSignal({
				pAsk: bk.bestAsk,
				spot,
				barrier: c.spec.barrier,
				sigma7d: v.s7,
				sigma24h: v.s24,
				tRemSec: c.endSec - nowSec,
				alreadyTouched: false,
				isNo: c.favOutcome.toLowerCase() === "no",
				fd: cm?.fd ?? EXPECTED_FD,
			});
			if (sig.trigger) leg1Triggers++;
		}
	});

	// Subsequent cycles: measure +60s..+180s L2 persistence on triggered & carry-band markets.
	let cyclesCompleted = 1;
	const watchFollow = records.filter(
		(r) =>
			r.vwap100Triggers ||
			r.bestAskTriggers ||
			r.printTriggers ||
			(r.book1.bestAsk !== null &&
				r.book1.bestAsk >= 0.9 &&
				r.book1.bestAsk <= 0.995),
	);
	for (let cyc = 2; cyc <= opts.cycles; cyc++) {
		const waitMs = opts.intervalSec * 1000;
		if (timeLeft() < waitMs + 35_000) break;
		await sleep(waitMs);
		const newSpots = await refreshSpots(symbols);
		const cycNowSec = Math.floor(Date.now() / 1000);
		await mapPool(watchFollow, 4, async (rec) => {
			const rawBk = await fetchJson<RawBook>(
				`${CLOB_API}/book?token_id=${rec.c.favTokenId}`,
				1,
				85,
				4,
			);
			if (!rawBk) return;
			const bk = normalizeBook(rawBk);
			rec.latestBook = bk;
			const sp = newSpots.get(rec.c.spec.symbol ?? "") ?? 0;
			const v = vols.get(rec.c.spec.symbol ?? "");
			const vw = walkAskNotional(bk.asks, 100);
			const probs =
				sp > 0 && v
					? computeModelProbs(rec.c, sp, v.s7, v.s24, rec.c.endSec - cycNowSec)
					: null;
			const execOk =
				vw.fillable &&
				vw.meetsDustFilter &&
				vw.vwap !== null &&
				vw.vwap >= 0.95 &&
				vw.vwap <= 0.995;
			rec.latestStillExec = execOk;
			rec.latestStillEdge =
				execOk && probs !== null
					? evaluateCarrySignal({
							pAsk: vw.vwap as number,
							...probs,
							tRemSec: rec.c.endSec - cycNowSec,
							fd: rec.fd,
							minCarryEdge: 0.005,
						}).trigger
					: false;
			if (cyc === 2 || rec.askDrift60sCents === null) {
				if (bk.bestAsk !== null && rec.book1.bestAsk !== null) {
					rec.askDrift60sCents = r2((bk.bestAsk - rec.book1.bestAsk) * 100);
				}
				if (vw.vwap !== null && rec.vwap100 !== null) {
					rec.vwap100Drift60sCents = r2((vw.vwap - rec.vwap100) * 100);
				}
				if (bk.mid !== null && rec.book1.mid !== null) {
					rec.midMarkout60sCents = r2((bk.mid - rec.book1.mid) * 100);
				}
			}
		});
		cyclesCompleted++;
	}

	const preTouchCarry = records.filter(
		(r) =>
			!r.touch.touched &&
			!r.touch.suspectAlreadyTouched &&
			r.book1.bestAsk !== null &&
			r.book1.bestAsk >= 0.9 &&
			r.book1.bestAsk <= 0.995,
	);
	const inBand95 = preTouchCarry.filter(
		(r) => (r.book1.bestAsk ?? 0) >= 0.95 && (r.book1.bestAsk ?? 0) <= 0.995,
	);

	const printVsL2 = computePrintVsL2Comparison(
		preTouchCarry.map((r) => ({
			lastPrint: r.lastPrint,
			printAgeSec: r.printAgeSec,
			bestAsk: r.book1.bestAsk,
			vwap100: r.vwap100,
			printTriggers: r.printTriggers,
			bestAskTriggers: r.bestAskTriggers,
			vwap100Triggers: r.vwap100Triggers,
		})),
	);

	const trigRecs = preTouchCarry.filter((r) => r.vwap100Triggers);
	const followTrigs = trigRecs.filter((r) => r.latestBook !== null);
	const stillExecPct =
		followTrigs.length > 0
			? r2(
					(followTrigs.filter((r) => r.latestStillExec).length /
						followTrigs.length) *
						100,
				)
			: null;
	const stillEdgePct =
		followTrigs.length > 0
			? r2(
					(followTrigs.filter((r) => r.latestStillEdge).length /
						followTrigs.length) *
						100,
				)
			: null;

	const depthByNotional: Record<string, unknown> = {};
	for (const amt of TARGET_NOTIONALS) {
		const fillOk = inBand95.filter((r) => r.vwapByUsd[amt]?.fillable);
		const slips = fillOk
			.map((r) =>
				r.vwapByUsd[amt]?.vwap !== null && r.book1.bestAsk !== null
					? ((r.vwapByUsd[amt]?.vwap as number) - r.book1.bestAsk) * 100
					: null,
			)
			.filter((x): x is number => x !== null);
		depthByNotional[`$${amt}`] = {
			fillablePct:
				inBand95.length > 0 ? r2((fillOk.length / inBand95.length) * 100) : 0,
			nFillable: fillOk.length,
			medSlipCents: median(slips) !== null ? r2(median(slips) as number) : null,
			p90SlipCents: p90(slips) !== null ? r2(p90(slips) as number) : null,
		};
	}

	const byFamily: Record<string, unknown> = {};
	for (const fam of [
		"crypto_barrier",
		"crypto_daily_above",
		"crypto_hourly_above",
		"crypto_intraday_updown",
	] as const) {
		const sub = records.filter((r) => r.c.spec.family === fam);
		if (sub.length === 0) continue;
		const subTrig = sub.filter((r) => r.vwap100Triggers);
		byFamily[fam.replace("crypto_", "")] = {
			n: sub.length,
			n95: sub.filter(
				(r) =>
					!r.touch.touched &&
					!r.touch.suspectAlreadyTouched &&
					(r.book1.bestAsk ?? 0) >= 0.95 &&
					(r.book1.bestAsk ?? 0) <= 0.995,
			).length,
			nPrintTrig: sub.filter((r) => r.printTriggers).length,
			nL2VwapTrig: subTrig.length,
			depUsd: r2(subTrig.reduce((s, r) => s + r.maxDeployUsd, 0)),
		};
	}

	const edgeGrid: Record<string, number> = {};
	for (const thr of [0.003, 0.005, 0.01]) {
		edgeGrid[String(thr)] = preTouchCarry.filter(
			(r) =>
				r.vwap100 !== null &&
				r.vwap100 >= 0.95 &&
				r.vwap100 <= 0.995 &&
				r.c.endSec - nowSec <= 7 * 86_400 &&
				r.edgeVwap100 !== null &&
				r.edgeVwap100 >= thr,
		).length;
	}

	const riskCaps = computeRiskCapSummary(
		trigRecs.map((r) => ({
			conditionId: r.c.conditionId,
			eventId: r.c.eventId,
			symbol: r.c.spec.symbol ?? "",
			endDate: r.c.endDate,
			family: r.c.spec.family,
			outcome: r.c.favOutcome,
			modelProb: r.modelProb,
			vwap100: r.vwap100,
			bestAsk: r.book1.bestAsk ?? 0,
			feePerSh100: r.feePerSh100,
			maxDeployUsd: r.maxDeployUsd,
		})),
		100,
	);

	const nums = (arr: readonly (number | null)[]) =>
		arr.filter((x): x is number => x !== null);
	const askDrifts = nums(followTrigs.map((r) => r.askDrift60sCents));
	const vwapDrifts = nums(followTrigs.map((r) => r.vwap100Drift60sCents));
	const midMarkouts = nums(followTrigs.map((r) => r.midMarkout60sCents));
	const followBand95 = inBand95.filter((r) => r.latestBook !== null);
	const b95AskDrifts = nums(followBand95.map((r) => r.askDrift60sCents));
	const b95VwapDrifts = nums(followBand95.map((r) => r.vwap100Drift60sCents));
	const b95MidM = nums(followBand95.map((r) => r.midMarkout60sCents));
	const b95Spreads = nums(
		inBand95.map((r) =>
			r.book1.spread !== null ? r.book1.spread * 100 : null,
		),
	);
	const b95TakerEdges = nums(
		inBand95.map((r) =>
			r.edgeVwap100Raw !== null ? r.edgeVwap100Raw * 100 : null,
		),
	);
	const b95PassEdges = nums(
		inBand95.map((r) =>
			r.passiveBidEdge !== null ? r.passiveBidEdge * 100 : null,
		),
	);

	const passiveBidEdges = inBand95
		.map((r) => r.passiveBidEdge)
		.filter((x): x is number => x !== null && x >= 0.005);
	const passiveImpEdges = inBand95
		.map((r) => r.passiveImproveEdge)
		.filter((x): x is number => x !== null && x >= 0.005);
	const passiveQueues = inBand95
		.filter((r) => r.passiveBidEdge !== null && r.passiveBidEdge >= 0.005)
		.map((r) => r.book1.bidQueueTopSh);

	const verdict = classifyL2ShadowVerdict({
		liveMarketsScanned: records.length,
		printVsL2,
		stillEdgePositive60sPct: stillEdgePct,
		medianVwap100Drift60sCents:
			median(vwapDrifts) !== null ? r2(median(vwapDrifts) as number) : null,
		maxTotalDeployableUsd: riskCaps.maxTotalDeployableUsd,
	});

	const topSamples = [...trigRecs]
		.sort((a, b) => (b.edgeVwap100 ?? 0) - (a.edgeVwap100 ?? 0))
		.slice(0, 10)
		.map((r) => ({
			f: r.c.spec.family.replace("crypto_", ""),
			s: (r.c.spec.symbol ?? "").replace("USDT", ""),
			o: r.c.favOutcome,
			lp: r.lastPrint !== null ? r4(r.lastPrint) : null,
			ba: r.book1.bestAsk,
			v100: r.vwap100,
			mp: r.modelProb,
			e: r.edgeVwap100,
			dep: r.maxDeployUsd,
			t: r.c.title.slice(0, 38),
		}));

	const medOrNull = (arr: readonly number[]) =>
		median(arr) !== null ? r2(median(arr) as number) : null;
	const p90OrNull = (arr: readonly number[]) =>
		p90(arr) !== null ? r2(p90(arr) as number) : null;

	const out: Record<string, unknown> = {
		flag: STRATEGY_FLAG,
		meta: {
			elapsedSec: r2((Date.now() - startedMs) / 1000),
			cyclesCompleted,
			softDeadlineHit: timeLeft() < 20_000,
			httpStats,
			feeDist,
		},
		universe: {
			rawDiscovered: disc.rawDiscovered,
			rawByFamily: disc.rawByFamily,
			carryBandCounts: disc.carryBandCounts,
			liveMarketsScanned: records.length,
			preTouchCarryBand90: preTouchCarry.length,
			inBand95_995: inBand95.length,
			confirmedTouched,
			suspectPostTouch,
			symbols,
		},
		printVsL2,
		depth95_995: depthByNotional,
		persistence60s: {
			nFollowed: followTrigs.length,
			stillExecPct,
			stillEdgePct,
			medAskDriftC: medOrNull(askDrifts),
			medVwap100DriftC: medOrNull(vwapDrifts),
			p90Vwap100DriftC: p90OrNull(vwapDrifts),
			medMidMarkoutC: medOrNull(midMarkouts),
			band95: {
				n: followBand95.length,
				medAskDriftC: medOrNull(b95AskDrifts),
				medVwap100DriftC: medOrNull(b95VwapDrifts),
				p90Vwap100DriftC: p90OrNull(b95VwapDrifts),
				medMidMarkoutC: medOrNull(b95MidM),
			},
		},
		byFamily,
		edgeGridVwap100: edgeGrid,
		passiveMakerCmp: {
			nBidEdgeGe005: passiveBidEdges.length,
			nImproveEdgeGe005: passiveImpEdges.length,
			medBidQueueSh:
				median(passiveQueues) !== null
					? r1(median(passiveQueues) as number)
					: null,
			medSpreadC: medOrNull(b95Spreads),
			medTakerEdgeC: medOrNull(b95TakerEdges),
			medPassiveBidEdgeC: medOrNull(b95PassEdges),
			medModelProb:
				median(inBand95.map((r) => r.modelProb)) !== null
					? r4(median(inBand95.map((r) => r.modelProb)) as number)
					: null,
		},
		leg1LiveSnap: {
			nScanned: leg1Scanned,
			nTriggers: leg1Triggers,
			medSpreadC:
				median(leg1Spreads) !== null ? r2(median(leg1Spreads) as number) : null,
			medBestAskUsd:
				median(leg1AskUsd) !== null ? r2(median(leg1AskUsd) as number) : null,
		},
		riskCaps,
		verdict,
		topTriggeredSamples: topSamples,
	};

	let json = JSON.stringify(out);
	for (const keep of [5, 2, 0]) {
		if (Buffer.byteLength(json, "utf8") <= MAX_RESULT_BYTES) break;
		out.topTriggeredSamples = keep > 0 ? topSamples.slice(0, keep) : undefined;
		json = JSON.stringify(out);
	}
	const outFile = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outFile) {
		writeFileSync(outFile, json, "utf8");
		console.log(`[l2-shadow] wrote ${Buffer.byteLength(json, "utf8")} bytes`);
	} else {
		console.log(json);
	}
	console.log(
		`[l2-shadow] done ${STRATEGY_FLAG} verdict=${verdict.verdict} scanned=${records.length} l2Trig=${trigRecs.length}`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	process.argv[1].length > 0 &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (process.env.POLY_RESEARCH_RESULT_FILE || isMain) {
	main().catch((err) => {
		console.error(
			"[l2-shadow] fatal:",
			err instanceof Error ? (err.stack ?? err.message) : String(err),
		);
		process.exit(1);
	});
}
