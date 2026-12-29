#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/backtest-crypto-expiry-carry.ts
 * Purpose: Read-only historical falsification backtest and live queue/IV/peer-wallet
 *   audit for BTC/ETH daily `above` near-expiry carry (`spike.5046`).
 * Scope: Standalone CLI under scripts/quant/ only. Zero account/order writes,
 *   zero secrets, disk-cached public HTTP GETs under `.context/tmp/carry-research-cache`.
 * Invariants:
 *   - PIT_CAUSALITY — Binance klines strictly require `closeTime <= t_decision * 1000`.
 *   - ABOVE_ONLY — excludes barrier ("hit"/"dip"), range, and bucket markets.
 *   - EXACT_COMPLEMENT_PARITY — taker SELL fav @ p and taker BUY opp @ 1-p hit fav bids @ p.
 *   - NO_DOUBLE_COUNT — fetches `taker_only=true` for queue fills; `taker_only=false` strictly
 *     for counterparty/peer-wallet attribution.
 *   - CHRONOLOGICAL_SPLIT — DEV (earliest 50%), VAL (next 25%), LOCKBOX (newest 25%) by
 *     settlement calendar day (BTC+ETH clustered on same day).
 *   - LIVE_FEE_AND_TICK — reads exact `clob.polymarket.com/markets/{cid}` fee/tick schedules.
 * Side-effects: Public GET requests to Gamma, Polymarket Data API v2 / CLOB, Binance vision,
 *   and Deribit; writes cache files and JSON report under `.context/tmp/carry-research-cache`.
 * Links: https://poly.cognidao.org/work/items/spike.5046,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/knowledge/algo-intelligence-reviewer
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research script

import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const HISTORICAL_IV_HAIRCUT = 1.1;
const HISTORICAL_Q_AHEAD_P50 = 150;
const HISTORICAL_Q_AHEAD_P75 = 500;
const DEFAULT_CACHE_DIR = ".context/tmp/carry-research-cache";
const GO1000_WALLET = "0x20f35464cb70c0a0b1c4baa512c119875b1737f8";
const SECONDS_PER_YEAR = 365 * 86_400;
const EPS = 1e-9;

const MONTH_NAMES = [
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

export type AssetKey = "bitcoin" | "ethereum";
export type BinanceSymbol = "BTCUSDT" | "ETHUSDT";
export type SplitName = "DEV" | "VAL" | "LOCKBOX";
export type QueueMode = "strict_through" | "fifo_q50" | "fifo_q75";

interface GammaMarket {
	conditionId?: string;
	slug?: string;
	question?: string;
	description?: string;
	endDate?: string;
	closed?: boolean;
	active?: boolean;
	acceptingOrders?: boolean;
	outcomes?: string | string[];
	outcomePrices?: string | string[];
	clobTokenIds?: string | string[];
	orderPriceMinTickSize?: number;
	orderMinSize?: number;
	feesEnabled?: boolean;
	feeSchedule?: {
		rate?: number;
		exponent?: number;
		takerOnly?: boolean;
	} | null;
}

interface GammaEvent {
	id?: string;
	slug?: string;
	title?: string;
	description?: string;
	endDate?: string;
	closed?: boolean;
	markets?: GammaMarket[];
}

interface ClobMarketMeta {
	condition_id?: string;
	minimum_tick_size?: number;
	minimum_order_size?: number;
	maker_base_fee?: number;
	taker_base_fee?: number;
	neg_risk?: boolean;
	fd?: { r?: number; e?: number; to?: boolean } | null;
}

interface TradeRow {
	proxy_wallet?: string;
	side?: string;
	token_id?: string;
	condition_id?: string;
	size?: number;
	price?: number;
	timestamp?: number;
	transaction_hash?: string;
	outcome?: string;
	outcome_index?: number;
}

export interface NormalizedPrint {
	ts: number;
	/** Equivalent price of YES token (in [0, 1]). */
	pYes: number;
	/** Equivalent price of the favorite token when passed. */
	size: number;
	/** True if taker SELLs YES or BUYs NO (hits resting YES bids). */
	hitsYesBid: boolean;
	/** True if taker BUYs YES or SELLs NO (hits resting NO bids / lifts YES asks). */
	hitsNoBid: boolean;
	txHash: string;
	wallet: string;
}

export interface Kline {
	openTimeMs: number;
	closeTimeMs: number;
	open: number;
	high: number;
	low: number;
	close: number;
}

export interface ParsedMarket {
	dayKey: string;
	asset: AssetKey;
	sym: BinanceSymbol;
	eventSlug: string;
	marketSlug: string;
	question: string;
	conditionId: string;
	yesTokenId: string;
	noTokenId: string;
	strike: number;
	endSec: number;
	yesOutcome: number; // 0 or 1
	tickSize: number;
	minOrderShares: number;
	takerFeeRate: number;
	takerFeeExponent: number;
	makerBaseFee: number;
}

export interface CarryBacktestArgs {
	days: number;
	cacheDir: string;
	outPath: string;
	skipPeerAudit: boolean;
	concurrency: number;
}

interface LiveQueueSample {
	asset: AssetKey;
	slug: string;
	question: string;
	side: "YES" | "NO";
	strike: number;
	spot: number;
	hoursToEnd: number;
	annVol7d: number;
	annVol24h: number;
	z7d: number;
	zEff: number;
	bestBid: number | null;
	bestAsk: number | null;
	spread: number | null;
	bidQueueTopSh: number;
	bidQueueTop3Sh: number;
	band: "90_95" | "95_995" | "gt_995_banned" | "lt_90";
}

interface DeribitIvBenchmark {
	currency: "BTC" | "ETH";
	spotIndex: number;
	nearestExpiry: string | null;
	hoursToExpiry: number | null;
	atmIv: number | null;
	otm25PutIv: number | null;
	otm25CallIv: number | null;
	binanceRv7d: number;
	binanceRv24h: number;
	ivToRv7d: number | null;
	ivToRv24h: number | null;
	otm25PutToRv7d: number | null;
	instrumentsScanned: number;
}

export interface TrialSpec {
	id: string;
	label: string;
	horizonSec: number;
	volModel: "rv7d" | "max_7d_24h";
	distModel: "normal" | "student_t";
	volHaircut: number;
	minZ: number;
	maxZ?: number;
	cancelZ: number | null;
	minPrice: number;
	maxPrice: number;
	minEdge: number;
	passiveTickOffset: number; // 0 = join last print (capped), 1 = 1 tick below
	queueMode: QueueMode;
	maxStrikesPerAssetDay: number;
	dailyLossNotionalCapUsd: number; // max notional deployed across BTC+ETH per day
	orderNotionalUsd: number;
}

interface SignalRecord {
	trialId: string;
	split: SplitName;
	dayKey: string;
	asset: AssetKey;
	conditionId: string;
	marketSlug: string;
	side: "YES" | "NO";
	strike: number;
	endSec: number;
	decisionSec: number;
	spotAtDec: number;
	sigma7d: number;
	sigma24h: number;
	sigmaEff: number;
	zEff: number;
	pHat: number;
	lastFavP: number;
	limitPrice: number;
	shares: number;
	notionalUsd: number;
	won: boolean;
	filled: boolean;
	fillTs: number | null;
	canceledByShield: boolean;
	cancelTs: number | null;
	// Markouts (favorite token price terms, s=+1 BUY)
	midAtFill: number | null;
	mid60s: number | null;
	mid300s: number | null;
	halfSpreadCents: number | null;
	instantTox60Cents: number | null;
	macroDrift60Cents: number | null;
	instantTox300Cents: number | null;
	macroDrift300Cents: number | null;
	makerPnlUsd: number | null;
	makerRetPct: number | null;
	// Diagnostic taker at lastFavP + 1 tick (or 0.999 cap) paying exact fd fee
	diagTakerAsk: number;
	diagTakerFeePerSh: number;
	diagTakerPnlUsd: number;
	diagTakerRetPct: number;
}

interface ClusterStats {
	nDays: number;
	nActiveDays: number;
	nMarkets: number;
	nFills: number;
	nUnfilled: number;
	nCanceledByShield: number;
	fillRatePct: number;
	upsets: number;
	unfilledUpsets: number;
	winRatePct: number;
	unfilledWinRatePct: number;
	totalNotionalUsd: number;
	totalPnlUsd: number;
	meanRetPct: number; // mean over active day clusters (equal-day weight)
	capitalWeightedRetPct: number; // totalPnl / totalNotional
	dailyStdPct: number;
	tStatDay: number;
	tStatMarket: number;
	sharpeAnnualized: number;
	dsr: number;
	exBest3Usd: number;
	worstDayUsd: number;
	maxDrawdownUsd: number;
	markout5TermCents: {
		halfSpread: number;
		incentives: number;
		negInstantTox60: number;
		negMacroDrift60: number;
		fees: number;
		netTotal: number;
		negInstantTox300: number;
		negMacroDrift300: number;
	} | null;
	diagTaker: {
		nMarkets: number;
		upsets: number;
		totalPnlUsd: number;
		meanDayRetPct: number;
		tStatDay: number;
		capitalWeightedRetPct: number;
	};
}

// ─── Pure math: Gamma / Incomplete Beta / Normal & Student-t CDF ────────────

function lnGamma(z: number): number {
	const g = 7;
	const p = [
		0.9999999999998099, 676.5203681218851, -1259.1392167224028,
		771.3234287776531, -176.6150291621406, 12.507343278686905,
		-0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
	];
	if (z < 0.5) {
		return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
	}
	let x = p[0] ?? 1;
	const zm1 = z - 1;
	for (let i = 1; i < g + 2; i++) {
		x += (p[i] ?? 0) / (zm1 + i);
	}
	const t = zm1 + g + 0.5;
	return (
		0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x)
	);
}

function betaCf(a: number, b: number, x: number): number {
	const maxIter = 200;
	const fpMin = 1e-30;
	const eps = 3e-12;
	const qab = a + b;
	const qap = a + 1;
	const qam = a - 1;
	let c = 1;
	let d = 1 - (qab * x) / qap;
	if (Math.abs(d) < fpMin) d = fpMin;
	d = 1 / d;
	let h = d;
	for (let m = 1; m <= maxIter; m++) {
		const m2 = 2 * m;
		let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < fpMin) d = fpMin;
		c = 1 + aa / c;
		if (Math.abs(c) < fpMin) c = fpMin;
		d = 1 / d;
		h *= d * c;
		aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < fpMin) d = fpMin;
		c = 1 + aa / c;
		if (Math.abs(c) < fpMin) c = fpMin;
		d = 1 / d;
		const del = d * c;
		h *= del;
		if (Math.abs(del - 1) < eps) break;
	}
	return h;
}

function regularizedIncompleteBeta(x: number, a: number, b: number): number {
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	const bt = Math.exp(
		lnGamma(a + b) -
			lnGamma(a) -
			lnGamma(b) +
			a * Math.log(x) +
			b * Math.log(1 - x),
	);
	if (x < (a + 1) / (a + b + 2)) {
		return (bt * betaCf(a, b, x)) / a;
	}
	return 1 - (bt * betaCf(b, a, 1 - x)) / b;
}

export function normalCdf(z: number): number {
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	const t = 1 / (1 + 0.2316419 * Math.abs(z));
	const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
	const poly =
		t *
		(0.31938153 +
			t *
				(-0.356563782 +
					t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
	return z >= 0 ? 1 - d * poly : d * poly;
}

export function studentTCdf(t: number, df: number): number {
	if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
	if (t === 0) return 0.5;
	const x = df / (df + t * t);
	const ib = regularizedIncompleteBeta(x, df / 2, 0.5);
	return t > 0 ? 1 - 0.5 * ib : 0.5 * ib;
}

/** Variance-matched Student-t CDF so Var(t_df * scale) === 1 for df > 2. */
export function standardizedStudentTCdf(z: number, df: number): number {
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	const scaleFactor = df > 2 ? Math.sqrt(df / (df - 2)) : 1;
	return studentTCdf(z * scaleFactor, df);
}

export function fitStudentTDfMle(returns: readonly number[]): {
	nu: number;
	scale: number;
	excessKurtosis: number;
	gridLogLik: Array<{ nu: number; logLik: number }>;
} {
	const n = returns.length;
	const m = mean(returns);
	const s2 =
		returns.reduce((a, r) => a + (r - m) * (r - m), 0) / Math.max(1, n - 1);
	const std = Math.sqrt(Math.max(1e-18, s2));
	const m4 =
		returns.reduce((a, r) => a + ((r - m) / std) ** 4, 0) / Math.max(1, n);
	const excessKurt = m4 - 3;

	const candidates = [2.5, 3, 3.5, 4, 5, 6, 7, 8, 10, 12, 15, 20, 30];
	let bestNu = 5;
	let bestScale = std;
	let bestLL = Number.NEGATIVE_INFINITY;
	const gridLogLik: Array<{ nu: number; logLik: number }> = [];

	for (const nu of candidates) {
		// Variance-matched scale: Var(t_nu * scale) = scale^2 * nu/(nu-2) = std^2
		// Also test scale = std * sqrt((nu-2)/nu) and refine via 5 fixed-point EM steps
		let sigma = std * Math.sqrt(Math.max(0.2, (nu - 2) / nu));
		for (let iter = 0; iter < 8; iter++) {
			let sumW = 0;
			for (const r of returns) {
				const z2 = ((r - m) / sigma) ** 2;
				const w = (nu + 1) / (nu + z2);
				sumW += w * (r - m) * (r - m);
			}
			sigma = Math.sqrt(Math.max(1e-18, sumW / Math.max(1, n)));
		}
		const c =
			lnGamma((nu + 1) / 2) -
			lnGamma(nu / 2) -
			0.5 * Math.log(nu * Math.PI) -
			Math.log(sigma);
		let ll = 0;
		for (const r of returns) {
			const z2 = ((r - m) / sigma) ** 2;
			ll += c - ((nu + 1) / 2) * Math.log(1 + z2 / nu);
		}
		gridLogLik.push({ nu, logLik: Number(ll.toFixed(1)) });
		if (ll > bestLL) {
			bestLL = ll;
			bestNu = nu;
			bestScale = sigma;
		}
	}
	return {
		nu: bestNu,
		scale: bestScale,
		excessKurtosis: Number(excessKurt.toFixed(3)),
		gridLogLik,
	};
}

// ─── Statistics helpers ─────────────────────────────────────────────────────

function mean(xs: readonly number[]): number {
	if (xs.length === 0) return 0;
	let s = 0;
	for (const x of xs) s += x;
	return s / xs.length;
}

function sampleStd(xs: readonly number[]): number {
	if (xs.length < 2) return 0;
	const m = mean(xs);
	let ss = 0;
	for (const x of xs) ss += (x - m) * (x - m);
	return Math.sqrt(ss / (xs.length - 1));
}

function percentile(xs: readonly number[], q: number): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const idx = (s.length - 1) * q;
	const lo = Math.floor(idx);
	const hi = Math.ceil(idx);
	const a = s[lo] ?? 0;
	const b = s[hi] ?? a;
	return a + (b - a) * (idx - lo);
}

function skewnessAndKurtosis(xs: readonly number[]): {
	skew: number;
	kurt: number;
} {
	const n = xs.length;
	if (n < 4) return { skew: 0, kurt: 3 };
	const m = mean(xs);
	const sd = sampleStd(xs);
	if (sd <= 1e-12) return { skew: 0, kurt: 3 };
	let s3 = 0;
	let s4 = 0;
	for (const x of xs) {
		const z = (x - m) / sd;
		s3 += z * z * z;
		s4 += z * z * z * z;
	}
	return { skew: s3 / n, kurt: s4 / n };
}

/** Inverse standard normal approximation (Acklam) for DSR threshold. */
function normalInv(p: number): number {
	if (p <= 0) return -8;
	if (p >= 1) return 8;
	const a = [
		-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
		1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
	];
	const b = [
		-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
		6.680131188771972e1, -1.328068155288572e1,
	];
	const c = [
		-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	];
	const d = [
		7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
		3.754408661907416,
	];
	const pLow = 0.02425;
	const pHigh = 1 - pLow;
	if (p < pLow) {
		const q = Math.sqrt(-2 * Math.log(p));
		return (
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
		);
	}
	if (p <= pHigh) {
		const q = p - 0.5;
		const r = q * q;
		return (
			((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) *
				q) /
			(((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - p));
	return (
		-(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
		((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
	);
}

/** Bailey & López de Prado (2014) Deflated Sharpe Ratio on non-annualized daily SR. */
export function deflatedSharpeRatio(
	dailyReturns: readonly number[],
	trials: number,
): number {
	const n = dailyReturns.length;
	if (n < 5) return 0;
	const sd = sampleStd(dailyReturns);
	if (sd <= 1e-12) return mean(dailyReturns) > 0 ? 1 : 0;
	const sr = mean(dailyReturns) / sd;
	const { skew, kurt } = skewnessAndKurtosis(dailyReturns);
	const gamma = 0.5772156649015329;
	const nEff = Math.max(1, trials);
	const sr0 =
		nEff <= 1
			? 0
			: Math.sqrt(1 / n) *
				((1 - gamma) * normalInv(1 - 1 / nEff) +
					gamma * normalInv(1 - 1 / (nEff * Math.E)));
	const denomSq = Math.max(1e-9, 1 - skew * sr + ((kurt - 1) / 4) * sr * sr);
	const z = ((sr - sr0) * Math.sqrt(n - 1)) / Math.sqrt(denomSq);
	return normalCdf(z);
}

export function floorToTick(price: number, tick: number): number {
	if (!Number.isFinite(price) || !Number.isFinite(tick) || tick <= 0) return 0;
	return Number((Math.floor(price / tick + 1e-6) * tick).toFixed(4));
}

export function computeTakerFeePerSh(
	price: number,
	rate: number,
	exponent = 1,
): number {
	if (
		!Number.isFinite(price) ||
		!Number.isFinite(rate) ||
		!Number.isFinite(exponent) ||
		rate <= 0 ||
		price <= 0 ||
		price >= 1
	) {
		return 0;
	}
	const raw = rate * (price * (1 - price)) ** exponent;
	return Math.round(raw * 100_000) / 100_000;
}

function computeOrderTakerFeeUsd(
	shares: number,
	price: number,
	rate: number,
	exponent = 1,
): number {
	if (
		!Number.isFinite(shares) ||
		shares <= 0 ||
		!Number.isFinite(price) ||
		!Number.isFinite(rate) ||
		!Number.isFinite(exponent) ||
		rate <= 0 ||
		price <= 0 ||
		price >= 1
	) {
		return 0;
	}
	const raw = shares * rate * (price * (1 - price)) ** exponent;
	return Math.round(raw * 100_000) / 100_000;
}

function writeFileAtomic(fp: string, content: string): void {
	ensureDir(dirname(fp));
	const tmp = `${fp}.tmp.${process.pid}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, fp);
}

// ─── Caching HTTP client ────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

function ensureDir(path: string): void {
	mkdirSync(path, { recursive: true });
}

function safeCachePath(cacheDir: string, ns: string, key: string): string {
	const cleaned = key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
	return join(cacheDir, ns, `${cleaned}.json`);
}

async function fetchJsonWithCache<T>(
	url: string,
	cacheDir: string,
	ns: string,
	key: string,
	opts: { bypassCache?: boolean; timeoutMs?: number; retries?: number } = {},
): Promise<T | null> {
	const fp = safeCachePath(cacheDir, ns, key);
	if (!opts.bypassCache && existsSync(fp)) {
		try {
			return JSON.parse(readFileSync(fp, "utf8")) as T;
		} catch {
			// Fall through to refetch
		}
	}
	const retries = opts.retries ?? 3;
	const timeoutMs = opts.timeoutMs ?? 12_000;
	for (let attempt = 0; attempt <= retries; attempt++) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		try {
			const res = await fetch(url, {
				signal: ctrl.signal,
				headers: { accept: "application/json" },
			});
			if (res.status === 404) {
				if (!opts.bypassCache) {
					writeFileAtomic(fp, "null");
				}
				return null;
			}
			if (res.status === 429 || res.status >= 500) {
				if (attempt < retries) {
					const retryAfterSec = Number(res.headers.get("retry-after"));
					const waitMs =
						Number.isFinite(retryAfterSec) && retryAfterSec > 0
							? Math.min(10_000, retryAfterSec * 1000)
							: 400 * 2 ** attempt + Math.random() * 250;
					await sleep(waitMs);
					continue;
				}
				return null;
			}
			if (!res.ok) return null;
			const data = (await res.json()) as T;
			if (!opts.bypassCache) {
				writeFileAtomic(fp, JSON.stringify(data));
			}
			return data;
		} catch {
			if (attempt < retries) {
				await sleep(300 * 2 ** attempt + Math.random() * 200);
				continue;
			}
			return null;
		} finally {
			clearTimeout(timer);
		}
	}
	return null;
}

async function mapPool<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	async function worker(): Promise<void> {
		while (true) {
			const idx = next++;
			if (idx >= items.length) return;
			results[idx] = await fn(items[idx] as T, idx);
		}
	}
	const workers = Array.from(
		{ length: Math.min(concurrency, items.length) },
		() => worker(),
	);
	await Promise.all(workers);
	return results;
}

// ─── Parsers & Market Validation ────────────────────────────────────────────

function parseJsonStringArray(raw: unknown): string[] {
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

export function parseAboveStrike(question: string): number | null {
	// Strictly accept daily "above $X" questions; reject barrier ("hit"/"dip") & ranges ("between")
	const low = question.toLowerCase();
	if (
		/\b(hit|dip|touch|reach|between|range|under|below|less than)\b/.test(low)
	) {
		return null;
	}
	if (!/\babove\b/.test(low)) return null;
	const m = question.match(/\babove\s+\$?([\d,]+(?:\.\d+)?)/i);
	if (!m?.[1]) return null;
	const n = Number(m[1].replace(/,/g, ""));
	return Number.isFinite(n) && n > 0 ? n : null;
}

function dayKeyFromMs(ms: number): string {
	const dt = new Date(ms);
	const y = dt.getUTCFullYear();
	const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
	const d = String(dt.getUTCDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

function dailySlugFor(asset: AssetKey, dt: Date): string {
	const month = MONTH_NAMES[dt.getUTCMonth()] ?? "january";
	return `${asset}-above-on-${month}-${dt.getUTCDate()}-${dt.getUTCFullYear()}`;
}

// ─── Binance Data (strictly closed candles) ─────────────────────────────────

async function fetchBinance1hRange(
	sym: BinanceSymbol,
	startMs: number,
	endMs: number,
	cacheDir: string,
): Promise<Kline[]> {
	const flooredEndMs = Math.floor(endMs / 3_600_000) * 3_600_000;
	const all: Kline[] = [];
	let cur = startMs;
	while (cur < flooredEndMs) {
		const url = `https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1h&startTime=${cur}&endTime=${flooredEndMs}&limit=1000`;
		const rows = await fetchJsonWithCache<Array<Array<string | number>>>(
			url,
			cacheDir,
			"binance-1h",
			`${sym}_${cur}_${flooredEndMs}`,
		);
		if (!rows || rows.length === 0) break;
		for (const r of rows) {
			const openTimeMs = Number(r[0]);
			const closeTimeMs = Number(r[6]);
			if (!Number.isFinite(openTimeMs) || !Number.isFinite(closeTimeMs))
				continue;
			all.push({
				openTimeMs,
				closeTimeMs,
				open: Number(r[1]),
				high: Number(r[2]),
				low: Number(r[3]),
				close: Number(r[4]),
			});
		}
		const lastOpen = Number(rows.at(-1)?.[0]);
		if (!Number.isFinite(lastOpen) || lastOpen <= cur || rows.length < 1000)
			break;
		cur = lastOpen + 3_600_000;
	}
	// Dedupe & sort
	const byOpen = new Map<number, Kline>();
	for (const k of all) byOpen.set(k.openTimeMs, k);
	return [...byOpen.values()].sort((a, b) => a.openTimeMs - b.openTimeMs);
}

async function fetchBinance1mWindow(
	sym: BinanceSymbol,
	startMs: number,
	endMs: number,
	cacheDir: string,
): Promise<Kline[]> {
	const url = `https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1m&startTime=${startMs}&endTime=${endMs}&limit=1000`;
	const rows = await fetchJsonWithCache<Array<Array<string | number>>>(
		url,
		cacheDir,
		"binance-1m",
		`${sym}_${Math.floor(startMs / 1000)}_${Math.floor(endMs / 1000)}`,
	);
	if (!rows) return [];
	const byOpen = new Map<number, Kline>();
	for (const r of rows) {
		const openTimeMs = Number(r[0]);
		const closeTimeMs = Number(r[6]);
		if (!Number.isFinite(openTimeMs) || !Number.isFinite(closeTimeMs)) continue;
		byOpen.set(openTimeMs, {
			openTimeMs,
			closeTimeMs,
			open: Number(r[1]),
			high: Number(r[2]),
			low: Number(r[3]),
			close: Number(r[4]),
		});
	}
	return [...byOpen.values()].sort((a, b) => a.openTimeMs - b.openTimeMs);
}

/** Causal realized vol from strictly closed 1h klines (`closeTimeMs <= asOfMs`). */
export function computeCausalVols(
	klines1h: readonly Kline[],
	asOfMs: number,
): {
	annVol7d: number;
	annVol24h: number;
	annVol6h: number;
	close1h: number;
} | null {
	// Binary search last index with closeTimeMs <= asOfMs
	let lo = 0;
	let hi = klines1h.length - 1;
	let idx = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const k = klines1h[mid];
		if (k && k.closeTimeMs <= asOfMs) {
			idx = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	if (idx < 168) return null;
	const volFor = (bars: number): number => {
		const rets: number[] = [];
		for (let i = idx - bars + 1; i <= idx; i++) {
			const prev = klines1h[i - 1]?.close;
			const cur = klines1h[i]?.close;
			if (prev && cur && prev > 0 && cur > 0) {
				rets.push(Math.log(cur / prev));
			}
		}
		if (rets.length < Math.max(4, Math.floor(bars * 0.8))) return Number.NaN;
		return sampleStd(rets) * Math.sqrt(8_760);
	};
	const annVol7d = volFor(168);
	const annVol24h = volFor(24);
	const annVol6h = volFor(6);
	const close1h = klines1h[idx]?.close ?? Number.NaN;
	if (
		!Number.isFinite(annVol7d) ||
		!Number.isFinite(annVol24h) ||
		!Number.isFinite(close1h)
	) {
		return null;
	}
	return {
		annVol7d,
		annVol24h,
		annVol6h: Number.isFinite(annVol6h) ? annVol6h : annVol24h,
		close1h,
	};
}

export function causal1mSpotAt(
	klines1m: readonly Kline[],
	asOfMs: number,
): number | null {
	let lo = 0;
	let hi = klines1m.length - 1;
	let idx = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const k = klines1m[mid];
		if (k && k.closeTimeMs <= asOfMs) {
			idx = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	if (idx < 0) return null;
	const k = klines1m[idx];
	if (!k || !Number.isFinite(k.close) || asOfMs - k.closeTimeMs > 180_000)
		return null;
	return k.close;
}

// ─── Polymarket Trades Fetcher (cursor-paginated, disk-cached) ──────────────

export function normalizeTradeRow(
	row: TradeRow,
	yesTokenId: string,
	noTokenId: string,
): NormalizedPrint | null {
	const ts = Number(row.timestamp);
	const price = Number(row.price);
	const size = Number(row.size);
	const side = String(row.side ?? "").toUpperCase();
	const tokenId = String(row.token_id ?? "");
	if (side !== "BUY" && side !== "SELL") return null;
	if (
		!Number.isFinite(ts) ||
		!Number.isFinite(price) ||
		!Number.isFinite(size) ||
		price <= 0 ||
		price >= 1 ||
		size <= 0
	) {
		return null;
	}
	if (tokenId !== yesTokenId && tokenId !== noTokenId) return null;
	const isYes = tokenId === yesTokenId;
	const pYes = isYes ? price : 1 - price;
	const hitsYesBid = (isYes && side === "SELL") || (!isYes && side === "BUY");
	const hitsNoBid = (!isYes && side === "SELL") || (isYes && side === "BUY");
	return {
		ts,
		pYes,
		size,
		hitsYesBid,
		hitsNoBid,
		txHash: String(row.transaction_hash ?? ""),
		wallet: String(row.proxy_wallet ?? "").toLowerCase(),
	};
}

async function fetchConditionTrades(
	conditionId: string,
	yesTokenId: string,
	noTokenId: string,
	minTsSec: number,
	maxTsSec: number,
	cacheDir: string,
	opts: { takerOnly?: boolean; maxPages?: number } = {},
): Promise<{ prints: NormalizedPrint[]; complete: boolean; pages: number }> {
	const takerOnly = opts.takerOnly ?? true;
	const maxPages = opts.maxPages ?? 8;
	const ns = takerOnly ? "poly-trades-taker" : "poly-trades-all";
	const key = `${conditionId}_${minTsSec}_${maxTsSec}`;
	const fp = safeCachePath(cacheDir, ns, key);
	if (existsSync(fp)) {
		try {
			const cached = JSON.parse(readFileSync(fp, "utf8")) as {
				prints: NormalizedPrint[];
				complete: boolean;
				pages: number;
			};
			if (cached.complete) return cached;
		} catch {
			// Refetch incomplete or corrupted cache entry
		}
	}

	const rawByKey = new Map<string, TradeRow>();
	let cursor: string | null = null;
	let pages = 0;
	let complete = true;
	while (pages < maxPages) {
		const qs = new URLSearchParams({
			condition_id: conditionId,
			limit: "1000",
			taker_only: takerOnly ? "true" : "false",
		});
		if (cursor) qs.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/trades?${qs.toString()}`;
		const resp = await fetchJsonWithCache<{
			data?: TradeRow[];
			pagination?: { has_more?: boolean; next_cursor?: string };
		}>(url, cacheDir, "unused", "unused", {
			bypassCache: true,
			timeoutMs: 12_000,
			retries: 3,
		});
		if (!resp || !Array.isArray(resp.data)) {
			complete = false;
			break;
		}
		pages += 1;
		let minSeen = Number.POSITIVE_INFINITY;
		const seenThisPage = new Map<string, number>();
		for (const row of resp.data) {
			const ts = Number(row.timestamp);
			if (Number.isFinite(ts) && ts < minSeen) minSeen = ts;
			if (!Number.isFinite(ts) || ts < minTsSec - 1800 || ts > maxTsSec + 120) {
				continue;
			}
			const baseKey = `${row.transaction_hash ?? ""}:${row.proxy_wallet ?? ""}:${row.token_id ?? ""}:${row.side ?? ""}:${row.price ?? ""}:${row.size ?? ""}:${ts}`;
			const occ = seenThisPage.get(baseKey) ?? 0;
			seenThisPage.set(baseKey, occ + 1);
			rawByKey.set(`${baseKey}#${occ}`, row);
		}
		if (minSeen < minTsSec - 1800) break;
		if (!resp.pagination?.has_more || !resp.pagination.next_cursor) break;
		cursor = resp.pagination.next_cursor;
		if (pages === maxPages) complete = false;
	}

	const prints: NormalizedPrint[] = [];
	for (const row of rawByKey.values()) {
		const norm = normalizeTradeRow(row, yesTokenId, noTokenId);
		if (norm) prints.push(norm);
	}
	prints.sort((a, b) => a.ts - b.ts || a.txHash.localeCompare(b.txHash));
	const out = { prints, complete, pages };
	if (complete) {
		writeFileAtomic(fp, JSON.stringify(out));
	}
	return out;
}

// ─── Live Queue & Deribit Short-Dated IV Benchmark ──────────────────────────

async function snapshotLiveQueues(
	nowMs: number,
	klines1h: Record<BinanceSymbol, Kline[]>,
	cacheDir: string,
): Promise<LiveQueueSample[]> {
	const samples: LiveQueueSample[] = [];
	const spots: Record<BinanceSymbol, number | null> = {
		BTCUSDT: null,
		ETHUSDT: null,
	};
	for (const sym of ["BTCUSDT", "ETHUSDT"] as const) {
		const tk = await fetchJsonWithCache<{ price?: string }>(
			`https://data-api.binance.vision/api/v3/ticker/price?symbol=${sym}`,
			cacheDir,
			"live",
			sym,
			{ bypassCache: true },
		);
		spots[sym] = tk?.price ? Number(tk.price) : null;
	}
	const nowSec = Math.floor(nowMs / 1000);
	for (const offset of [0, 1]) {
		const dt = new Date(nowMs + offset * 86_400_000);
		for (const asset of ["bitcoin", "ethereum"] as const) {
			const sym: BinanceSymbol = asset === "bitcoin" ? "BTCUSDT" : "ETHUSDT";
			const spot = spots[sym];
			const vols = computeCausalVols(klines1h[sym], nowMs);
			if (!spot || !vols) continue;
			const slug = dailySlugFor(asset, dt);
			const evs = await fetchJsonWithCache<GammaEvent[]>(
				`https://gamma-api.polymarket.com/events?slug=${slug}`,
				cacheDir,
				"live",
				slug,
				{ bypassCache: true },
			);
			const ev = evs?.[0];
			if (!ev || ev.closed) continue;
			for (const m of (ev.markets ?? []).filter((x) => x.active && !x.closed)) {
				const strike = parseAboveStrike(String(m.question ?? ""));
				if (!strike) continue;
				const endSec = Math.floor(
					Date.parse(m.endDate || ev.endDate || "") / 1000,
				);
				const secRem = endSec - nowSec;
				if (!Number.isFinite(secRem) || secRem <= 60) continue;
				const outcomes = parseJsonStringArray(m.outcomes);
				const ops = parseJsonStringArray(m.outcomePrices).map(Number);
				const toks = parseJsonStringArray(m.clobTokenIds);
				if (
					outcomes.length !== 2 ||
					outcomes[0]?.toLowerCase() !== "yes" ||
					outcomes[1]?.toLowerCase() !== "no" ||
					ops.length !== 2 ||
					toks.length !== 2
				) {
					continue;
				}
				const pYes = ops[0] ?? 0.5;
				if (pYes < 0.85 && pYes > 0.15) continue;
				const isFavYes = pYes >= 0.85;
				const favTok = isFavYes ? toks[0] : toks[1];
				if (!favTok) continue;
				const bk = await fetchJsonWithCache<{
					bids?: Array<{ price: string; size: string }>;
					asks?: Array<{ price: string; size: string }>;
				}>(
					`https://clob.polymarket.com/book?token_id=${favTok}`,
					cacheDir,
					"live",
					favTok,
					{ bypassCache: true },
				);
				if (!bk) continue;
				const bids = (bk.bids ?? [])
					.map((b) => ({ price: Number(b.price), size: Number(b.size) }))
					.filter((b) => Number.isFinite(b.price) && Number.isFinite(b.size))
					.sort((a, b) => b.price - a.price);
				const asks = (bk.asks ?? [])
					.map((a) => ({ price: Number(a.price), size: Number(a.size) }))
					.filter((a) => Number.isFinite(a.price) && Number.isFinite(a.size))
					.sort((a, b) => a.price - b.price);
				const bestBid = bids[0]?.price ?? null;
				const bestAsk = asks[0]?.price ?? null;
				const refP = bestBid ?? (isFavYes ? pYes : 1 - pYes);
				const band =
					refP > 0.995
						? "gt_995_banned"
						: refP >= 0.95
							? "95_995"
							: refP >= 0.9
								? "90_95"
								: "lt_90";
				const tYr = secRem / SECONDS_PER_YEAR;
				const sigmaEff = Math.max(vols.annVol7d, vols.annVol24h);
				samples.push({
					asset,
					slug: String(m.slug ?? slug),
					question: String(m.question ?? ""),
					side: isFavYes ? "YES" : "NO",
					strike,
					spot,
					hoursToEnd: Number((secRem / 3600).toFixed(2)),
					annVol7d: Number(vols.annVol7d.toFixed(4)),
					annVol24h: Number(vols.annVol24h.toFixed(4)),
					z7d: Number(
						(
							Math.abs(Math.log(spot / strike)) /
							Math.max(1e-6, vols.annVol7d * Math.sqrt(tYr))
						).toFixed(2),
					),
					zEff: Number(
						(
							Math.abs(Math.log(spot / strike)) /
							Math.max(1e-6, sigmaEff * Math.sqrt(tYr))
						).toFixed(2),
					),
					bestBid,
					bestAsk,
					spread:
						bestBid !== null && bestAsk !== null
							? Number((bestAsk - bestBid).toFixed(4))
							: null,
					bidQueueTopSh: Number((bids[0]?.size ?? 0).toFixed(1)),
					bidQueueTop3Sh: Number(
						bids
							.slice(0, 3)
							.reduce((s, x) => s + x.size, 0)
							.toFixed(1),
					),
					band,
				});
			}
		}
	}
	return samples;
}

const DERIBIT_MONTHS: Record<string, number> = {
	JAN: 0,
	FEB: 1,
	MAR: 2,
	APR: 3,
	MAY: 4,
	JUN: 5,
	JUL: 6,
	AUG: 7,
	SEP: 8,
	OCT: 9,
	NOV: 10,
	DEC: 11,
};

function parseDeribitExpiryMs(exp: string): number | null {
	const m = exp.match(/^(\d{1,2})([A-Z]{3})(\d{2})$/);
	if (!m) return null;
	const day = Number(m[1]);
	const mon = DERIBIT_MONTHS[m[2] ?? ""];
	const year = 2000 + Number(m[3]);
	if (mon === undefined) return null;
	return Date.UTC(year, mon, day, 8, 0, 0);
}

async function fetchDeribitIvBenchmark(
	currency: "BTC" | "ETH",
	nowMs: number,
	klines1h: readonly Kline[],
	cacheDir: string,
): Promise<DeribitIvBenchmark | null> {
	const vols = computeCausalVols(klines1h, nowMs);
	if (!vols) return null;
	const resp = await fetchJsonWithCache<{
		result?: Array<{
			instrument_name?: string;
			underlying_price?: number;
			mark_iv?: number;
		}>;
	}>(
		`https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${currency}&kind=option`,
		cacheDir,
		"live",
		`deribit_${currency}`,
		{ bypassCache: true },
	);
	const list = resp?.result ?? [];
	const byExp = new Map<
		string,
		Array<{ strike: number; cp: "C" | "P"; iv: number; spot: number }>
	>();
	for (const row of list) {
		const parts = String(row.instrument_name ?? "").split("-");
		if (parts.length !== 4) continue;
		const exp = parts[1] ?? "";
		const strike = Number(parts[2]);
		const cp = parts[3] === "C" ? "C" : parts[3] === "P" ? "P" : null;
		const iv = Number(row.mark_iv) / 100;
		const spot = Number(row.underlying_price);
		if (
			!cp ||
			!Number.isFinite(strike) ||
			!Number.isFinite(iv) ||
			iv <= 0 ||
			!Number.isFinite(spot)
		)
			continue;
		const arr = byExp.get(exp) ?? [];
		arr.push({ strike, cp, iv, spot });
		byExp.set(exp, arr);
	}
	const futureExps = [...byExp.keys()]
		.map((exp) => ({ exp, ms: parseDeribitExpiryMs(exp) }))
		.filter(
			(x): x is { exp: string; ms: number } =>
				x.ms !== null && x.ms > nowMs + 3_600_000,
		)
		.sort((a, b) => a.ms - b.ms);
	const nearest = futureExps[0];
	if (!nearest) return null;
	const chain = byExp.get(nearest.exp) ?? [];
	const spot = chain[0]?.spot ?? vols.close1h;
	const hoursToExpiry = (nearest.ms - nowMs) / 3_600_000;
	const tYr = hoursToExpiry / 8_760;

	const atmOpt = [...chain].sort(
		(a, b) =>
			Math.abs(Math.log(a.strike / spot)) - Math.abs(Math.log(b.strike / spot)),
	)[0];
	const atmIv = atmOpt?.iv ?? null;
	const sigmaRef = atmIv ?? vols.annVol7d;
	const targetPutK = spot * Math.exp(-0.674 * sigmaRef * Math.sqrt(tYr));
	const targetCallK = spot * Math.exp(0.674 * sigmaRef * Math.sqrt(tYr));
	const put25 = chain
		.filter((x) => x.cp === "P")
		.sort(
			(a, b) =>
				Math.abs(a.strike - targetPutK) - Math.abs(b.strike - targetPutK),
		)[0];
	const call25 = chain
		.filter((x) => x.cp === "C")
		.sort(
			(a, b) =>
				Math.abs(a.strike - targetCallK) - Math.abs(b.strike - targetCallK),
		)[0];

	return {
		currency,
		spotIndex: Number(spot.toFixed(2)),
		nearestExpiry: nearest.exp,
		hoursToExpiry: Number(hoursToExpiry.toFixed(1)),
		atmIv: atmIv !== null ? Number(atmIv.toFixed(4)) : null,
		otm25PutIv: put25 ? Number(put25.iv.toFixed(4)) : null,
		otm25CallIv: call25 ? Number(call25.iv.toFixed(4)) : null,
		binanceRv7d: Number(vols.annVol7d.toFixed(4)),
		binanceRv24h: Number(vols.annVol24h.toFixed(4)),
		ivToRv7d:
			atmIv !== null ? Number((atmIv / vols.annVol7d).toFixed(3)) : null,
		ivToRv24h:
			atmIv !== null ? Number((atmIv / vols.annVol24h).toFixed(3)) : null,
		otm25PutToRv7d: put25
			? Number((put25.iv / vols.annVol7d).toFixed(3))
			: null,
		instrumentsScanned: list.length,
	};
}

// ─── Signal & Fill Simulation ───────────────────────────────────────────────

function favPriceAtOrBefore(
	prints: readonly NormalizedPrint[],
	isFavYes: boolean,
	maxTs: number,
	minTs: number,
): { price: number; ts: number } | null {
	let found: { price: number; ts: number } | null = null;
	for (const p of prints) {
		if (p.ts > maxTs) break;
		if (p.ts >= minTs) {
			found = { price: isFavYes ? p.pYes : 1 - p.pYes, ts: p.ts };
		}
	}
	return found;
}

export function simulateMarketForTrial(params: {
	market: ParsedMarket;
	split: SplitName;
	trial: TrialSpec;
	klines1h: readonly Kline[];
	klines1m: readonly Kline[];
	prints: readonly NormalizedPrint[];
	studentTDf: number;
	queueAheadP50: number;
	queueAheadP75: number;
}): SignalRecord | null {
	const {
		market,
		split,
		trial,
		klines1h,
		klines1m,
		prints,
		studentTDf,
		queueAheadP50,
		queueAheadP75,
	} = params;
	const decSec = market.endSec - trial.horizonSec;
	const decMs = decSec * 1000;
	const spotAtDec = causal1mSpotAt(klines1m, decMs);
	const vols = computeCausalVols(klines1h, decMs);
	if (spotAtDec === null || vols === null) return null;

	const rawSigma =
		trial.volModel === "rv7d"
			? vols.annVol7d
			: Math.max(vols.annVol7d, vols.annVol24h);
	const sigmaEff = rawSigma * trial.volHaircut;
	const tYr = trial.horizonSec / SECONDS_PER_YEAR;
	const zEff =
		Math.abs(Math.log(spotAtDec / market.strike)) /
		Math.max(1e-6, sigmaEff * Math.sqrt(tYr));
	if (zEff < trial.minZ) return null;
	if (trial.maxZ !== undefined && zEff >= trial.maxZ) return null;

	const isFavYes = spotAtDec > market.strike;
	const lastPrint = favPriceAtOrBefore(prints, isFavYes, decSec, decSec - 1800);
	if (!lastPrint) return null;
	const lastFavP = lastPrint.price;

	const pHat =
		trial.distModel === "normal"
			? normalCdf(zEff)
			: standardizedStudentTCdf(zEff, studentTDf);
	const rawLim = Math.min(
		lastFavP - trial.passiveTickOffset * market.tickSize,
		pHat - trial.minEdge,
		trial.maxPrice,
	);
	const limP = floorToTick(rawLim, market.tickSize);
	if (limP < trial.minPrice - EPS || limP > trial.maxPrice + EPS) return null;
	if (pHat - limP < trial.minEdge - EPS) return null;
	// Verify book polarity agrees with Binance spot polarity
	if (lastFavP < 0.5) return null;

	const shares = Math.floor(trial.orderNotionalUsd / limP);
	if (shares < market.minOrderShares) return null;
	const notionalUsd = Number((shares * limP).toFixed(4));
	const won = isFavYes ? market.yesOutcome === 1 : market.yesOutcome === 0;

	// Dynamic cancel shield: scan closed 1m Binance klines after decSec
	let cancelTs: number | null = null;
	if (trial.cancelZ !== null) {
		for (const k of klines1m) {
			const kCloseSec = Math.floor(k.closeTimeMs / 1000);
			if (kCloseSec <= decSec || kCloseSec >= market.endSec - 60) continue;
			const remSec = market.endSec - kCloseSec;
			const remYr = remSec / SECONDS_PER_YEAR;
			const kSignOk = isFavYes
				? k.close > market.strike
				: k.close < market.strike;
			const kZ = kSignOk
				? Math.abs(Math.log(k.close / market.strike)) /
					Math.max(1e-6, sigmaEff * Math.sqrt(remYr))
				: 0;
			if (kZ < trial.cancelZ) {
				cancelTs = kCloseSec + 2; // 2s conservative cancel transit delay
				break;
			}
		}
	}

	// Simulate passive maker fill strictly after decSec + 1s transit delay
	const qAheadInit =
		trial.queueMode === "strict_through"
			? 0
			: trial.queueMode === "fifo_q50"
				? queueAheadP50
				: queueAheadP75;
	let qRemaining = qAheadInit;
	let filled = false;
	let fillTs: number | null = null;
	let canceledByShield = false;

	for (const p of prints) {
		if (p.ts <= decSec + 1) continue;
		if (p.ts >= market.endSec - 60) break;
		if (cancelTs !== null && p.ts > cancelTs) {
			canceledByShield = true;
			break;
		}
		const hitsFavBid = isFavYes ? p.hitsYesBid : p.hitsNoBid;
		if (!hitsFavBid) continue;
		const favP = isFavYes ? p.pYes : 1 - p.pYes;
		if (trial.queueMode === "strict_through") {
			if (favP < limP - 0.0005) {
				filled = true;
				fillTs = p.ts;
				break;
			}
		} else {
			if (favP < limP - 0.0005) {
				// Traded strictly through our limit price: queue ahead wiped out
				filled = true;
				fillTs = p.ts;
				break;
			}
			if (Math.abs(favP - limP) <= 0.0005) {
				qRemaining -= p.size;
				if (qRemaining <= -shares) {
					filled = true;
					fillTs = p.ts;
					break;
				}
			}
		}
	}
	if (!filled && cancelTs !== null) {
		canceledByShield = true;
	}

	// 5-term markout decomposition (BUY s=+1)
	let midAtFill: number | null = null;
	let mid60s: number | null = null;
	let mid300s: number | null = null;
	let halfSpreadCents: number | null = null;
	let instantTox60Cents: number | null = null;
	let macroDrift60Cents: number | null = null;
	let instantTox300Cents: number | null = null;
	let macroDrift300Cents: number | null = null;
	let makerPnlUsd: number | null = null;
	let makerRetPct: number | null = null;

	if (filled && fillTs !== null) {
		const prior = favPriceAtOrBefore(
			prints,
			isFavYes,
			fillTs - 1,
			decSec - 1800,
		);
		midAtFill = prior?.price ?? limP;
		const m60 = favPriceAtOrBefore(prints, isFavYes, fillTs + 60, fillTs);
		const m300 = favPriceAtOrBefore(prints, isFavYes, fillTs + 300, fillTs);
		mid60s = m60?.price ?? midAtFill;
		mid300s = m300?.price ?? mid60s;
		const y = won ? 1 : 0;
		halfSpreadCents = (midAtFill - limP) * 100;
		instantTox60Cents = (mid60s - midAtFill) * 100; // negative = toxic drop
		macroDrift60Cents = (y - mid60s) * 100;
		instantTox300Cents = (mid300s - midAtFill) * 100;
		macroDrift300Cents = (y - mid300s) * 100;
		makerPnlUsd = Number((shares * (y - limP)).toFixed(4));
		makerRetPct = ((y - limP) / limP) * 100;
	}

	// Diagnostic taker benchmark at lastFavP + 1 tick paying exact Gamma/CLOB fee schedule
	const maxAsk = Number((1 - market.tickSize).toFixed(4));
	const diagTakerAsk = Math.min(
		maxAsk,
		Number((lastFavP + market.tickSize).toFixed(4)),
	);
	const diagTakerFeePerSh = computeTakerFeePerSh(
		diagTakerAsk,
		market.takerFeeRate,
		market.takerFeeExponent,
	);
	const diagTakerShares = Math.floor(trial.orderNotionalUsd / diagTakerAsk);
	const diagOrderFeeUsd = computeOrderTakerFeeUsd(
		diagTakerShares,
		diagTakerAsk,
		market.takerFeeRate,
		market.takerFeeExponent,
	);
	const diagTakerPnlUsd = Number(
		(
			diagTakerShares * ((won ? 1 : 0) - diagTakerAsk) -
			diagOrderFeeUsd
		).toFixed(4),
	);
	const diagTakerRetPct =
		((((won ? 1 : 0) - diagTakerAsk) * diagTakerShares - diagOrderFeeUsd) /
			Math.max(1e-9, diagTakerShares * diagTakerAsk)) *
		100;

	return {
		trialId: trial.id,
		split,
		dayKey: market.dayKey,
		asset: market.asset,
		conditionId: market.conditionId,
		marketSlug: market.marketSlug,
		side: isFavYes ? "YES" : "NO",
		strike: market.strike,
		endSec: market.endSec,
		decisionSec: decSec,
		spotAtDec,
		sigma7d: vols.annVol7d,
		sigma24h: vols.annVol24h,
		sigmaEff,
		zEff,
		pHat,
		lastFavP,
		limitPrice: limP,
		shares,
		notionalUsd,
		won,
		filled,
		fillTs,
		canceledByShield,
		cancelTs,
		midAtFill,
		mid60s,
		mid300s,
		halfSpreadCents,
		instantTox60Cents,
		macroDrift60Cents,
		instantTox300Cents,
		macroDrift300Cents,
		makerPnlUsd,
		makerRetPct,
		diagTakerAsk,
		diagTakerFeePerSh,
		diagTakerPnlUsd,
		diagTakerRetPct,
	};
}

export function summarizeSignals(
	rawSignals: readonly SignalRecord[],
	allDaysInSplit: readonly string[],
	trial: TrialSpec,
	numTrials: number,
): ClusterStats {
	// Enforce per-asset-day strike cap (highest zEff first) and daily BTC+ETH notional cap
	const byDay = new Map<string, SignalRecord[]>();
	for (const s of rawSignals) {
		const arr = byDay.get(s.dayKey) ?? [];
		arr.push(s);
		byDay.set(s.dayKey, arr);
	}
	const kept: SignalRecord[] = [];
	for (const dayKey of [...byDay.keys()].sort()) {
		const list = byDay.get(dayKey) ?? [];
		const byAsset = new Map<AssetKey, SignalRecord[]>();
		for (const s of list) {
			const arr = byAsset.get(s.asset) ?? [];
			arr.push(s);
			byAsset.set(s.asset, arr);
		}
		const dayCandidates: SignalRecord[] = [];
		for (const arr of byAsset.values()) {
			arr.sort(
				(a, b) => b.zEff - a.zEff || a.marketSlug.localeCompare(b.marketSlug),
			);
			dayCandidates.push(...arr.slice(0, trial.maxStrikesPerAssetDay));
		}
		dayCandidates.sort((a, b) => b.zEff - a.zEff);
		let deployed = 0;
		for (const c of dayCandidates) {
			if (deployed + c.notionalUsd > trial.dailyLossNotionalCapUsd + EPS)
				continue;
			deployed += c.notionalUsd;
			kept.push(c);
		}
	}

	const fills = kept.filter((s) => s.filled && s.makerPnlUsd !== null);
	const unfilled = kept.filter((s) => !s.filled);
	const dayPnlMap = new Map<string, { pnl: number; notional: number }>();
	const dayTakerMap = new Map<string, { pnl: number; notional: number }>();
	for (const s of fills) {
		const prev = dayPnlMap.get(s.dayKey) ?? { pnl: 0, notional: 0 };
		dayPnlMap.set(s.dayKey, {
			pnl: prev.pnl + (s.makerPnlUsd ?? 0),
			notional: prev.notional + s.notionalUsd,
		});
	}
	for (const s of kept) {
		const prev = dayTakerMap.get(s.dayKey) ?? { pnl: 0, notional: 0 };
		dayTakerMap.set(s.dayKey, {
			pnl: prev.pnl + s.diagTakerPnlUsd,
			notional: prev.notional + trial.orderNotionalUsd,
		});
	}

	const activeDays = [...dayPnlMap.keys()].sort();
	const activeDayRets = activeDays.map((d) => {
		const x = dayPnlMap.get(d);
		if (!x) return 0;
		return (x.pnl / Math.max(1e-9, x.notional)) * 100;
	});
	const activeDayPnls = activeDays.map((d) => dayPnlMap.get(d)?.pnl ?? 0);
	const fullDayRets = allDaysInSplit.map((d) => {
		const x = dayPnlMap.get(d);
		return x ? x.pnl / trial.dailyLossNotionalCapUsd : 0;
	});

	const totalNotionalUsd = fills.reduce((a, b) => a + b.notionalUsd, 0);
	const totalPnlUsd = fills.reduce((a, b) => a + (b.makerPnlUsd ?? 0), 0);
	const meanRetPct = mean(activeDayRets);
	const sdDayPct = sampleStd(activeDayRets);
	const tStatDay =
		activeDayRets.length >= 2 && sdDayPct > 1e-12
			? (meanRetPct / sdDayPct) * Math.sqrt(activeDayRets.length)
			: 0;
	const mktRets = fills.map((s) => s.makerRetPct ?? 0);
	const sdMkt = sampleStd(mktRets);
	const tStatMarket =
		mktRets.length >= 2 && sdMkt > 1e-12
			? (mean(mktRets) / sdMkt) * Math.sqrt(mktRets.length)
			: 0;
	const fullSd = sampleStd(fullDayRets);
	const sharpeAnnualized =
		fullSd > 1e-12 ? (mean(fullDayRets) / fullSd) * Math.sqrt(365) : 0;
	const dsr = deflatedSharpeRatio(fullDayRets, numTrials);

	const sortedPnls = [...activeDayPnls].sort((a, b) => b - a);
	const exBest3Usd = sortedPnls.slice(3).reduce((a, b) => a + b, 0);
	const worstDayUsd = activeDayPnls.length > 0 ? Math.min(...activeDayPnls) : 0;
	let equity = 0;
	let peak = 0;
	let maxDrawdownUsd = 0;
	for (const p of activeDayPnls) {
		equity += p;
		if (equity > peak) peak = equity;
		const dd = peak - equity;
		if (dd > maxDrawdownUsd) maxDrawdownUsd = dd;
	}

	const markout5TermCents =
		fills.length > 0
			? {
					halfSpread: Number(
						mean(fills.map((s) => s.halfSpreadCents ?? 0)).toFixed(4),
					),
					incentives: 0,
					negInstantTox60: Number(
						mean(fills.map((s) => s.instantTox60Cents ?? 0)).toFixed(4),
					),
					negMacroDrift60: Number(
						mean(fills.map((s) => s.macroDrift60Cents ?? 0)).toFixed(4),
					),
					fees: 0,
					netTotal: Number(
						mean(
							fills.map(
								(s) =>
									(s.halfSpreadCents ?? 0) +
									(s.instantTox60Cents ?? 0) +
									(s.macroDrift60Cents ?? 0),
							),
						).toFixed(4),
					),
					negInstantTox300: Number(
						mean(fills.map((s) => s.instantTox300Cents ?? 0)).toFixed(4),
					),
					negMacroDrift300: Number(
						mean(fills.map((s) => s.macroDrift300Cents ?? 0)).toFixed(4),
					),
				}
			: null;

	const takerDayRets = [...dayTakerMap.values()].map(
		(x) => (x.pnl / Math.max(1e-9, x.notional)) * 100,
	);
	const takerSd = sampleStd(takerDayRets);
	const takerT =
		takerDayRets.length >= 2 && takerSd > 1e-12
			? (mean(takerDayRets) / takerSd) * Math.sqrt(takerDayRets.length)
			: 0;
	const takerTotalPnl = kept.reduce((a, b) => a + b.diagTakerPnlUsd, 0);
	const takerTotalNotional = kept.length * trial.orderNotionalUsd;

	return {
		nDays: allDaysInSplit.length,
		nActiveDays: activeDays.length,
		nMarkets: kept.length,
		nFills: fills.length,
		nUnfilled: unfilled.length,
		nCanceledByShield: kept.filter((s) => s.canceledByShield).length,
		fillRatePct: kept.length
			? Number(((fills.length / kept.length) * 100).toFixed(1))
			: 0,
		upsets: fills.filter((s) => !s.won).length,
		unfilledUpsets: unfilled.filter((s) => !s.won).length,
		winRatePct: fills.length
			? Number(
					((fills.filter((s) => s.won).length / fills.length) * 100).toFixed(2),
				)
			: 0,
		unfilledWinRatePct: unfilled.length
			? Number(
					(
						(unfilled.filter((s) => s.won).length / unfilled.length) *
						100
					).toFixed(2),
				)
			: 0,
		totalNotionalUsd: Number(totalNotionalUsd.toFixed(2)),
		totalPnlUsd: Number(totalPnlUsd.toFixed(2)),
		meanRetPct: Number(meanRetPct.toFixed(3)),
		capitalWeightedRetPct: totalNotionalUsd
			? Number(((totalPnlUsd / totalNotionalUsd) * 100).toFixed(3))
			: 0,
		dailyStdPct: Number(sdDayPct.toFixed(3)),
		tStatDay: Number(tStatDay.toFixed(2)),
		tStatMarket: Number(tStatMarket.toFixed(2)),
		sharpeAnnualized: Number(sharpeAnnualized.toFixed(2)),
		dsr: Number(dsr.toFixed(3)),
		exBest3Usd: Number(exBest3Usd.toFixed(2)),
		worstDayUsd: Number(worstDayUsd.toFixed(2)),
		maxDrawdownUsd: Number(maxDrawdownUsd.toFixed(2)),
		markout5TermCents,
		diagTaker: {
			nMarkets: kept.length,
			upsets: kept.filter((s) => !s.won).length,
			totalPnlUsd: Number(takerTotalPnl.toFixed(2)),
			meanDayRetPct: Number(mean(takerDayRets).toFixed(3)),
			tStatDay: Number(takerT.toFixed(2)),
			capitalWeightedRetPct: takerTotalNotional
				? Number(((takerTotalPnl / takerTotalNotional) * 100).toFixed(3))
				: 0,
		},
	};
}

// ─── Peer-Wallet & Counterparty Ecology Audit ───────────────────────────────

interface PeerWalletAudit {
	wallet: string;
	isGo1000: boolean;
	safeMakerBuys: number;
	safeMakerNotionalUsd: number;
	safeTakerBuys: number;
	safeTakerNotionalUsd: number;
	positionPnl: number | null;
	feesPaid: number | null;
	economicPnl: number | null;
	walletIncome: number | null;
}

async function auditPeerWalletsAndCounterparties(
	sampleMarkets: readonly ParsedMarket[],
	cacheDir: string,
): Promise<{
	sampledMarkets: number;
	makerBuyers: PeerWalletAudit[];
	takerSellersSummary: {
		totalSellerPrints: number;
		uniqueSellers: number;
		top10SharePct: number;
		retailSmallPrintsUnder20UsdPct: number;
		sampleSellers: Array<{
			wallet: string;
			prints: number;
			notionalUsd: number;
		}>;
	};
}> {
	const buyerStats = new Map<
		string,
		{ mBuys: number; mNot: number; tBuys: number; tNot: number }
	>();
	const sellerStats = new Map<
		string,
		{ prints: number; notionalUsd: number }
	>();
	let totalSellerPrints = 0;
	let smallSellerPrints = 0;

	const pairs = await mapPool(sampleMarkets, 4, async (m) => {
		const [tAll, tTaker] = await Promise.all([
			fetchConditionTrades(
				m.conditionId,
				m.yesTokenId,
				m.noTokenId,
				m.endSec - 4 * 3600,
				m.endSec,
				cacheDir,
				{
					takerOnly: false,
					maxPages: 4,
				},
			),
			fetchConditionTrades(
				m.conditionId,
				m.yesTokenId,
				m.noTokenId,
				m.endSec - 4 * 3600,
				m.endSec,
				cacheDir,
				{
					takerOnly: true,
					maxPages: 4,
				},
			),
		]);
		return {
			m,
			tAll: tAll.prints,
			tTaker: tTaker.prints,
			complete: tAll.complete && tTaker.complete,
		};
	});

	for (const { tAll, tTaker, complete } of pairs) {
		if (!complete) continue;
		const takerCounts = new Map<string, number>();
		const makerMatchKey = (p: NormalizedPrint) =>
			`${p.txHash}:${p.wallet}:${p.size}:${p.pYes}:${p.hitsYesBid}:${p.ts}`;
		for (const p of tTaker) {
			const k = makerMatchKey(p);
			takerCounts.set(k, (takerCounts.get(k) ?? 0) + 1);
		}
		for (const p of tTaker) {
			// Focus on near-expiry favorite [0.95, 0.995]
			const favYes = p.pYes >= 0.95 && p.pYes <= 0.995;
			const favNo = p.pYes >= 0.005 && p.pYes <= 0.05;
			if (!favYes && !favNo) continue;
			const favP = favYes ? p.pYes : 1 - p.pYes;
			const isSellingFav = favYes ? p.hitsYesBid : p.hitsNoBid;
			const not = p.size * favP;
			if (isSellingFav) {
				totalSellerPrints += 1;
				if (not < 20) smallSellerPrints += 1;
				const prev = sellerStats.get(p.wallet) ?? { prints: 0, notionalUsd: 0 };
				sellerStats.set(p.wallet, {
					prints: prev.prints + 1,
					notionalUsd: prev.notionalUsd + not,
				});
			} else {
				const prev = buyerStats.get(p.wallet) ?? {
					mBuys: 0,
					mNot: 0,
					tBuys: 0,
					tNot: 0,
				};
				buyerStats.set(p.wallet, {
					...prev,
					tBuys: prev.tBuys + 1,
					tNot: prev.tNot + not,
				});
			}
		}
		const remainingTakerCounts = new Map(takerCounts);
		for (const p of tAll) {
			const favYes = p.pYes >= 0.95 && p.pYes <= 0.995;
			const favNo = p.pYes >= 0.005 && p.pYes <= 0.05;
			if (!favYes && !favNo) continue;
			const k = makerMatchKey(p);
			const rem = remainingTakerCounts.get(k) ?? 0;
			if (rem > 0) {
				remainingTakerCounts.set(k, rem - 1);
				continue;
			}
			const favP = favYes ? p.pYes : 1 - p.pYes;
			// Maker buying fav = NOT hitting fav bid
			const isBuyingFav = favYes ? !p.hitsYesBid : !p.hitsNoBid;
			if (!isBuyingFav) continue;
			const not = p.size * favP;
			const prev = buyerStats.get(p.wallet) ?? {
				mBuys: 0,
				mNot: 0,
				tBuys: 0,
				tNot: 0,
			};
			buyerStats.set(p.wallet, {
				...prev,
				mBuys: prev.mBuys + 1,
				mNot: prev.mNot + not,
			});
		}
	}

	const topBuyers = [...buyerStats.entries()]
		.filter(([, v]) => v.mBuys >= 3 || v.tBuys >= 3)
		.sort((a, b) => b[1].mNot - a[1].mNot)
		.slice(0, 12);

	const makerBuyers = await mapPool(topBuyers, 3, async ([wallet, v]) => {
		const pnl = await fetchJsonWithCache<{
			data?: {
				points?: Array<{
					position_pnl?: number;
					fees_paid?: number;
					economic_pnl?: number;
					wallet_income?: number;
					maker_rebate?: number;
					volume_usdc?: number;
					trade_count?: number;
				}>;
			};
		}>(
			`https://data-api.polymarket.com/v2/user-pnl?user=${wallet}&interval=all`,
			cacheDir,
			"user-pnl",
			wallet,
		);
		const row = pnl?.data?.points?.at(-1);
		return {
			wallet,
			isGo1000: wallet === GO1000_WALLET,
			safeMakerBuys: v.mBuys,
			safeMakerNotionalUsd: Number(v.mNot.toFixed(2)),
			safeTakerBuys: v.tBuys,
			safeTakerNotionalUsd: Number(v.tNot.toFixed(2)),
			positionPnl:
				typeof row?.position_pnl === "number"
					? Number(row.position_pnl.toFixed(2))
					: null,
			feesPaid:
				typeof row?.fees_paid === "number"
					? Number(row.fees_paid.toFixed(2))
					: null,
			economicPnl:
				typeof row?.economic_pnl === "number"
					? Number(row.economic_pnl.toFixed(2))
					: null,
			walletIncome:
				typeof row?.wallet_income === "number"
					? Number(row.wallet_income.toFixed(2))
					: null,
		};
	});

	const sortedSellers = [...sellerStats.entries()].sort(
		(a, b) => b[1].prints - a[1].prints,
	);
	const top10Prints = sortedSellers
		.slice(0, 10)
		.reduce((s, [, v]) => s + v.prints, 0);

	return {
		sampledMarkets: sampleMarkets.length,
		makerBuyers,
		takerSellersSummary: {
			totalSellerPrints,
			uniqueSellers: sellerStats.size,
			top10SharePct: totalSellerPrints
				? Number(((top10Prints / totalSellerPrints) * 100).toFixed(1))
				: 0,
			retailSmallPrintsUnder20UsdPct: totalSellerPrints
				? Number(((smallSellerPrints / totalSellerPrints) * 100).toFixed(1))
				: 0,
			sampleSellers: sortedSellers.slice(0, 10).map(([w, v]) => ({
				wallet: w,
				prints: v.prints,
				notionalUsd: Number(v.notionalUsd.toFixed(2)),
			})),
		},
	};
}

// ─── Pre-registered Trial Matrix ────────────────────────────────────────────

export function buildTrialMatrix(ivHaircut: number): TrialSpec[] {
	const base = {
		maxStrikesPerAssetDay: 2,
		dailyLossNotionalCapUsd: 100,
		orderNotionalUsd: 50,
	};
	return [
		// T1: spike.5046 baseline (RV7d, normal, no shield)
		{
			id: "T1a_base_30m_strict",
			label: "Baseline RV7d z>=2.5 [0.95,0.995] T-30m Q=0",
			horizonSec: 1800,
			volModel: "rv7d",
			distModel: "normal",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: null,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.0,
			passiveTickOffset: 0,
			queueMode: "strict_through",
			...base,
		},
		{
			id: "T1b_base_30m_q50",
			label: "Baseline RV7d z>=2.5 [0.95,0.995] T-30m Q=p50",
			horizonSec: 1800,
			volModel: "rv7d",
			distModel: "normal",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: null,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.0,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T1c_base_2h_q50",
			label: "Baseline RV7d z>=2.5 [0.95,0.995] T-2h Q=p50",
			horizonSec: 7200,
			volModel: "rv7d",
			distModel: "normal",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: null,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.0,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		// T2: Student-t + max(7d, 24h) + Deribit IV haircut + cancel shield
		{
			id: "T2a_st_iv_30m_e003_q50",
			label: `Student-t maxVol*${ivHaircut.toFixed(2)} z>=2.5 edge>=0.3c [0.95,0.995] T-30m cancel<2.0`,
			horizonSec: 1800,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: ivHaircut,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.003,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T2b_st_iv_2h_e005_q50",
			label: `Student-t maxVol*${ivHaircut.toFixed(2)} z>=2.5 edge>=0.5c [0.95,0.995] T-2h cancel<2.0`,
			horizonSec: 7200,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: ivHaircut,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.005,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T2c_st_iv_4h_e005_q50",
			label: `Student-t maxVol*${ivHaircut.toFixed(2)} z>=2.5 edge>=0.5c [0.95,0.995] T-4h cancel<2.0`,
			horizonSec: 14_400,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: ivHaircut,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.005,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		// T3: Band, horizon, edge, and passive offset grid
		{
			id: "T3a_st_rv_2h_90_e005_q50",
			label: "Student-t maxVol z>=2.5 edge>=0.5c [0.90,0.995] T-2h cancel<2.0",
			horizonSec: 7200,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.9,
			maxPrice: 0.995,
			minEdge: 0.005,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T3b_st_rv_4h_90_e010_q50",
			label: "Student-t maxVol z>=2.5 edge>=1.0c [0.90,0.995] T-4h cancel<2.0",
			horizonSec: 14_400,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.9,
			maxPrice: 0.995,
			minEdge: 0.01,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T3c_st_rv_6h_90_e010_q50",
			label: "Student-t maxVol z>=2.5 edge>=1.0c [0.90,0.995] T-6h cancel<2.0",
			horizonSec: 21_600,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.9,
			maxPrice: 0.995,
			minEdge: 0.01,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T3d_st_rv_2h_95_e003_q50",
			label: "Student-t maxVol z>=2.5 edge>=0.3c [0.95,0.995] T-2h cancel<2.0",
			horizonSec: 7200,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.003,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T3e_st_rv_30m_95_e003_q50",
			label: "Student-t maxVol z>=2.5 edge>=0.3c [0.95,0.995] T-30m cancel<2.0",
			horizonSec: 1800,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.003,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "T3f_st_rv_2h_95_e005_off1_q50",
			label:
				"Student-t maxVol z>=2.5 edge>=0.5c [0.95,0.995] T-2h -1tick cancel<2.0",
			horizonSec: 7200,
			volModel: "max_7d_24h",
			distModel: "student_t",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: 2.0,
			minPrice: 0.95,
			maxPrice: 0.995,
			minEdge: 0.005,
			passiveTickOffset: 1,
			queueMode: "fifo_q50",
			...base,
		},
		// Negative control (steamroller danger zone z<1.5 and >0.995)
		{
			id: "NEG_z_lt_15_30m",
			label: "Negative Control: 0.5<=z<1.5 [0.90,0.995] T-30m",
			horizonSec: 1800,
			volModel: "rv7d",
			distModel: "normal",
			volHaircut: 1.0,
			minZ: 0.5,
			maxZ: 1.5,
			cancelZ: null,
			minPrice: 0.9,
			maxPrice: 0.995,
			minEdge: 0.0,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
		{
			id: "NEG_gt_995_30m",
			label: "Negative Control: z>=2.5 (0.995,0.999] steamroller",
			horizonSec: 1800,
			volModel: "rv7d",
			distModel: "normal",
			volHaircut: 1.0,
			minZ: 2.5,
			cancelZ: null,
			minPrice: 0.996,
			maxPrice: 0.999,
			minEdge: 0.0,
			passiveTickOffset: 0,
			queueMode: "fifo_q50",
			...base,
		},
	];
}

export interface UncappedSweepRow {
	id: string;
	horizonSec: number;
	minPrice: number;
	maxPrice: number;
	minEdge: number;
	queueMode: QueueMode;
	shieldMode: "none" | "cancelZ<2.0" | "drop30";
	sig: number;
	fills: number;
	shielded: number;
	upsets: number;
	meanRetPct: number;
	tStatMarket: number;
	exBest3Pct: number;
	DEV: { fills: number; upsets: number; meanRetPct: number };
	VAL: { fills: number; upsets: number; meanRetPct: number };
	LOCKBOX: { fills: number; upsets: number; meanRetPct: number };
}

interface SweepSpec {
	id: string;
	horizonSec: number;
	minPrice: number;
	maxPrice: number;
	minEdge: number;
	queueMode: QueueMode;
	shieldMode: "none" | "cancelZ<2.0" | "drop30";
}

function buildUncappedSweepSpecs(): SweepSpec[] {
	const specs: SweepSpec[] = [];
	const shields = ["none", "cancelZ<2.0", "drop30"] as const;
	for (const h of [900, 1800, 2700, 3600]) {
		for (const qm of ["strict_through", "fifo_q50", "fifo_q75"] as const) {
			for (const sh of shields) {
				specs.push({
					id: `h${h / 60}m_${qm}_${sh}`,
					horizonSec: h,
					minPrice: 0.95,
					maxPrice: 0.995,
					minEdge: 0,
					queueMode: qm,
					shieldMode: sh,
				});
			}
		}
	}
	for (const h of [7200, 14_400]) {
		for (const sh of shields) {
			specs.push({
				id: `h${h / 3600}h_strict_${sh}`,
				horizonSec: h,
				minPrice: 0.95,
				maxPrice: 0.995,
				minEdge: 0,
				queueMode: "strict_through",
				shieldMode: sh,
			});
		}
	}
	for (const sh of shields) {
		specs.push({
			id: `h6h_90_strict_${sh}`,
			horizonSec: 21_600,
			minPrice: 0.9,
			maxPrice: 0.995,
			minEdge: 0,
			queueMode: "strict_through",
			shieldMode: sh,
		});
	}
	for (const sh of shields) {
		specs.push({
			id: `h6h_t3c_uncapped_${sh}`,
			horizonSec: 21_600,
			minPrice: 0.9,
			maxPrice: 0.995,
			minEdge: 0.01,
			queueMode: "strict_through",
			shieldMode: sh,
		});
	}
	return specs;
}

function runUncappedHorizonSweep(params: {
	markets: readonly ParsedMarket[];
	klines1h: Record<BinanceSymbol, Kline[]>;
	klines1mMap: Map<string, Kline[]>;
	tradesMap: Map<string, NormalizedPrint[]>;
	splitOfDay: (dayKey: string) => SplitName;
	studentTDf: number;
	queueAheadP50: number;
	queueAheadP75: number;
}): UncappedSweepRow[] {
	const {
		markets,
		klines1h,
		klines1mMap,
		tradesMap,
		splitOfDay,
		studentTDf,
		queueAheadP50,
		queueAheadP75,
	} = params;
	const rows: UncappedSweepRow[] = [];
	for (const spec of buildUncappedSweepSpecs()) {
		let sig = 0;
		let fills = 0;
		let shielded = 0;
		let upsets = 0;
		const rets: number[] = [];
		const splitAcc: Record<
			SplitName,
			{ fills: number; upsets: number; rets: number[] }
		> = {
			DEV: { fills: 0, upsets: 0, rets: [] },
			VAL: { fills: 0, upsets: 0, rets: [] },
			LOCKBOX: { fills: 0, upsets: 0, rets: [] },
		};
		for (const m of markets) {
			const ks = klines1mMap.get(`${m.sym}_${m.endSec}`) ?? [];
			const prints = tradesMap.get(m.conditionId) ?? [];
			const decSec = m.endSec - spec.horizonSec;
			const decMs = decSec * 1000;
			const spot = causal1mSpotAt(ks, decMs);
			const vols = computeCausalVols(klines1h[m.sym], decMs);
			if (spot === null || vols === null) continue;
			const sigmaEff = Math.max(vols.annVol7d, vols.annVol24h);
			const tYr = spec.horizonSec / SECONDS_PER_YEAR;
			const zEff =
				Math.abs(Math.log(spot / m.strike)) /
				Math.max(1e-6, sigmaEff * Math.sqrt(tYr));
			if (zEff < 2.5) continue;
			const isFavYes = spot > m.strike;
			const lp = favPriceAtOrBefore(prints, isFavYes, decSec, decSec - 1800);
			if (!lp || lp.price < 0.5) continue;
			const pHat = standardizedStudentTCdf(zEff, studentTDf);
			const rawLim =
				spec.minEdge > 0
					? Math.min(lp.price, pHat - spec.minEdge, spec.maxPrice)
					: Math.min(lp.price, spec.maxPrice);
			const limP = floorToTick(rawLim, m.tickSize);
			if (limP < spec.minPrice - EPS || limP > spec.maxPrice + EPS) continue;
			if (spec.minEdge > 0 && pHat - limP < spec.minEdge - EPS) continue;
			const sweepShares = Math.floor(50 / limP);
			if (sweepShares < m.minOrderShares) continue;
			sig += 1;

			let cancelTs: number | null = null;
			if (spec.shieldMode !== "none") {
				const dist0 = Math.abs(Math.log(spot / m.strike));
				for (const k of ks) {
					const kCloseSec = Math.floor(k.closeTimeMs / 1000);
					if (kCloseSec <= decSec || kCloseSec >= m.endSec - 60) continue;
					if (spec.shieldMode === "cancelZ<2.0") {
						const remYr = (m.endSec - kCloseSec) / SECONDS_PER_YEAR;
						const kSignOk = isFavYes ? k.close > m.strike : k.close < m.strike;
						const kZ = kSignOk
							? Math.abs(Math.log(k.close / m.strike)) /
								Math.max(1e-6, sigmaEff * Math.sqrt(remYr))
							: 0;
						if (kZ < 2.0) {
							cancelTs = kCloseSec + 2;
							break;
						}
					} else {
						const distNow = isFavYes
							? Math.log(k.close / m.strike)
							: Math.log(m.strike / k.close);
						if (distNow < dist0 * 0.7) {
							cancelTs = kCloseSec + 2;
							break;
						}
					}
				}
			}

			let qRem =
				spec.queueMode === "strict_through"
					? 0
					: spec.queueMode === "fifo_q50"
						? queueAheadP50
						: queueAheadP75;
			let filled = false;
			let wasShielded = false;
			for (const p of prints) {
				if (p.ts <= decSec + 1) continue;
				if (p.ts >= m.endSec - 60) break;
				if (cancelTs !== null && p.ts > cancelTs) {
					wasShielded = true;
					break;
				}
				const hit = isFavYes ? p.hitsYesBid : p.hitsNoBid;
				if (!hit) continue;
				const favP = isFavYes ? p.pYes : 1 - p.pYes;
				if (favP < limP - 0.0005) {
					filled = true;
					break;
				}
				if (
					spec.queueMode !== "strict_through" &&
					Math.abs(favP - limP) <= 0.0005
				) {
					qRem -= p.size;
					if (qRem <= -sweepShares) {
						filled = true;
						break;
					}
				}
			}
			if (!filled && (wasShielded || cancelTs !== null)) {
				shielded += 1;
			}
			if (!filled) continue;
			fills += 1;
			const won = isFavYes ? m.yesOutcome === 1 : m.yesOutcome === 0;
			if (!won) upsets += 1;
			const retPct = (((won ? 1 : 0) - limP) / limP) * 100;
			rets.push(retPct);
			const sp = splitAcc[splitOfDay(m.dayKey)];
			sp.fills += 1;
			if (!won) sp.upsets += 1;
			sp.rets.push(retPct);
		}
		const mr = mean(rets);
		const sd = sampleStd(rets);
		const tStatMarket =
			rets.length >= 2 && sd > 1e-12 ? (mr / sd) * Math.sqrt(rets.length) : 0;
		const exBest3Pct = [...rets]
			.sort((a, b) => b - a)
			.slice(3)
			.reduce((a, b) => a + b, 0);
		rows.push({
			id: spec.id,
			horizonSec: spec.horizonSec,
			minPrice: spec.minPrice,
			maxPrice: spec.maxPrice,
			minEdge: spec.minEdge,
			queueMode: spec.queueMode,
			shieldMode: spec.shieldMode,
			sig,
			fills,
			shielded,
			upsets,
			meanRetPct: Number(mr.toFixed(3)),
			tStatMarket: Number(tStatMarket.toFixed(2)),
			exBest3Pct: Number(exBest3Pct.toFixed(2)),
			DEV: {
				fills: splitAcc.DEV.fills,
				upsets: splitAcc.DEV.upsets,
				meanRetPct: Number(mean(splitAcc.DEV.rets).toFixed(3)),
			},
			VAL: {
				fills: splitAcc.VAL.fills,
				upsets: splitAcc.VAL.upsets,
				meanRetPct: Number(mean(splitAcc.VAL.rets).toFixed(3)),
			},
			LOCKBOX: {
				fills: splitAcc.LOCKBOX.fills,
				upsets: splitAcc.LOCKBOX.upsets,
				meanRetPct: Number(mean(splitAcc.LOCKBOX.rets).toFixed(3)),
			},
		});
	}
	return rows;
}

interface LiveGammaFeeCheck {
	slug: string;
	conditionId: string;
	gamma: {
		tick: number | null;
		minSize: number | null;
		feesEnabled: boolean | null;
		feeSchedule: GammaMarket["feeSchedule"];
	};
	clob: {
		tick: number | null;
		minSize: number | null;
		makerFee: number | null;
		takerFee: number | null;
		fd: ClobMarketMeta["fd"] | null;
		negRisk: boolean | null;
	};
}

async function fetchLiveGammaFeeCheck(
	nowMs: number,
	cacheDir: string,
): Promise<LiveGammaFeeCheck | null> {
	for (const offset of [0, 1]) {
		const dt = new Date(nowMs + offset * 86_400_000);
		const slug = dailySlugFor("bitcoin", dt);
		const evs = await fetchJsonWithCache<GammaEvent[]>(
			`https://gamma-api.polymarket.com/events?slug=${slug}`,
			cacheDir,
			"live",
			`fee_check_${slug}`,
			{ bypassCache: true },
		);
		const m = evs?.[0]?.markets?.find(
			(x) => x.active && !x.closed && x.conditionId,
		);
		if (!m?.conditionId) continue;
		const cid = m.conditionId.toLowerCase();
		const [cm, clobFd] = await Promise.all([
			fetchJsonWithCache<ClobMarketMeta>(
				`https://clob.polymarket.com/markets/${cid}`,
				cacheDir,
				"live",
				`fee_check_clob_${cid}`,
				{ bypassCache: true },
			),
			fetchJsonWithCache<{ fd?: ClobMarketMeta["fd"] }>(
				`https://clob.polymarket.com/clob-markets/${cid}`,
				cacheDir,
				"live",
				`fee_check_clob_fd_${cid}`,
				{ bypassCache: true },
			),
		]);
		return {
			slug: String(m.slug ?? slug),
			conditionId: cid,
			gamma: {
				tick: m.orderPriceMinTickSize ?? null,
				minSize: m.orderMinSize ?? null,
				feesEnabled: m.feesEnabled ?? null,
				feeSchedule: m.feeSchedule ?? null,
			},
			clob: {
				tick: cm?.minimum_tick_size ?? null,
				minSize: cm?.minimum_order_size ?? null,
				makerFee: cm?.maker_base_fee ?? null,
				takerFee: cm?.taker_base_fee ?? null,
				fd: clobFd?.fd ?? cm?.fd ?? null,
				negRisk: cm?.neg_risk ?? null,
			},
		};
	}
	return null;
}

interface PeerActivityMixRow {
	wallet: string;
	positionPnl: number | null;
	walletIncome: number | null;
	sampleRows: number;
	crypto_above: number;
	crypto_other: number;
	non_crypto: number;
	buyCount: number;
	sellCount: number;
	buyPriceMedian: number | null;
}

async function fetchPeerActivityMix(
	makerBuyers: readonly PeerWalletAudit[],
	cacheDir: string,
): Promise<PeerActivityMixRow[]> {
	const top4 = makerBuyers.filter((b) => !b.isGo1000).slice(0, 4);
	return mapPool(top4, 2, async (buyer) => {
		const resp = await fetchJsonWithCache<{
			data?: Array<{
				type?: string;
				side?: string;
				price?: number;
				title?: string;
				slug?: string;
			}>;
		}>(
			`https://data-api.polymarket.com/v2/activity?user=${buyer.wallet}&limit=100`,
			cacheDir,
			"peer-activity",
			buyer.wallet,
		);
		const rows = resp?.data ?? [];
		let cryptoAbove = 0;
		let cryptoOther = 0;
		let nonCrypto = 0;
		let buyCount = 0;
		let sellCount = 0;
		const buyPrices: number[] = [];
		for (const row of rows) {
			const label = String(row.title ?? row.slug ?? "").toLowerCase();
			if (
				label.includes("bitcoin") ||
				label.includes("ethereum") ||
				label.includes("btc") ||
				label.includes("eth")
			) {
				if (label.includes("above")) cryptoAbove += 1;
				else cryptoOther += 1;
			} else {
				nonCrypto += 1;
			}
			if (row.side === "BUY") {
				buyCount += 1;
				if (typeof row.price === "number" && Number.isFinite(row.price)) {
					buyPrices.push(row.price);
				}
			} else if (row.side === "SELL") {
				sellCount += 1;
			}
		}
		return {
			wallet: buyer.wallet,
			positionPnl: buyer.positionPnl,
			walletIncome: buyer.walletIncome,
			sampleRows: rows.length,
			crypto_above: cryptoAbove,
			crypto_other: cryptoOther,
			non_crypto: nonCrypto,
			buyCount,
			sellCount,
			buyPriceMedian:
				buyPrices.length > 0
					? Number(percentile(buyPrices, 0.5).toFixed(4))
					: null,
		};
	});
}

// ─── Main ───────────────────────────────────────────────────────────────────

export function parseCarryBacktestArgs(argv: string[]): CarryBacktestArgs {
	const values = new Map<string, string>();
	let skipPeerAudit = false;
	const valueFlags = new Set([
		"--days",
		"--concurrency",
		"--cache-dir",
		"--out",
	]);
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i] ?? "";
		if (tok === "--skip-peer-audit") {
			skipPeerAudit = true;
			continue;
		}
		const eqIdx = tok.indexOf("=");
		if (eqIdx > 0) {
			const k = tok.slice(0, eqIdx);
			const v = tok.slice(eqIdx + 1);
			if (!valueFlags.has(k)) {
				throw new Error(`Unknown CLI flag: ${k}`);
			}
			if (!v) {
				throw new Error(`Missing value for CLI flag: ${k}`);
			}
			values.set(k, v);
			continue;
		}
		if (valueFlags.has(tok)) {
			const next = argv[i + 1];
			if (!next || next.startsWith("--")) {
				throw new Error(`Missing value for CLI flag: ${tok}`);
			}
			values.set(tok, next);
			i += 1;
			continue;
		}
		throw new Error(`Unknown CLI argument: ${tok}`);
	}
	const rawDays = Number(values.get("--days") ?? "165");
	if (!Number.isInteger(rawDays) || rawDays < 1 || rawDays > 365) {
		throw new Error(
			`Invalid --days value (${rawDays}); expected integer in [1, 365].`,
		);
	}
	const rawConcurrency = Number(values.get("--concurrency") ?? "6");
	if (
		!Number.isInteger(rawConcurrency) ||
		rawConcurrency < 1 ||
		rawConcurrency > 16
	) {
		throw new Error(
			`Invalid --concurrency value (${rawConcurrency}); expected integer in [1, 16].`,
		);
	}
	const cacheDir = resolve(values.get("--cache-dir") ?? DEFAULT_CACHE_DIR);
	const outPath = resolve(
		values.get("--out") ?? join(cacheDir, "backtest-report.json"),
	);
	return {
		days: rawDays,
		cacheDir,
		outPath,
		skipPeerAudit,
		concurrency: rawConcurrency,
	};
}

async function main(): Promise<void> {
	const { days, cacheDir, outPath, skipPeerAudit, concurrency } =
		parseCarryBacktestArgs(process.argv.slice(2));

	ensureDir(cacheDir);
	const nowMs = Date.now();
	// Last settled day = yesterday UTC (Dec 28, 2026)
	const lastSettledUtcMidnight =
		Date.UTC(
			new Date(nowMs).getUTCFullYear(),
			new Date(nowMs).getUTCMonth(),
			new Date(nowMs).getUTCDate(),
		) - 86_400_000;
	const firstDayUtcMidnight = lastSettledUtcMidnight - (days - 1) * 86_400_000;

	console.log(
		`[carry-backtest] Collecting ${days} settled days (${dayKeyFromMs(firstDayUtcMidnight)}..${dayKeyFromMs(lastSettledUtcMidnight)}) cache=${cacheDir}`,
	);

	// 1. Fetch Binance 1h klines (add 10d warmup for 7d rolling vol)
	const klineStartMs = firstDayUtcMidnight - 10 * 86_400_000;
	const [btc1h, eth1h] = await Promise.all([
		fetchBinance1hRange("BTCUSDT", klineStartMs, nowMs, cacheDir),
		fetchBinance1hRange("ETHUSDT", klineStartMs, nowMs, cacheDir),
	]);
	const klines1h: Record<BinanceSymbol, Kline[]> = {
		BTCUSDT: btc1h,
		ETHUSDT: eth1h,
	};
	console.log(
		`[carry-backtest] Binance 1h klines loaded: BTC=${btc1h.length}, ETH=${eth1h.length}`,
	);

	// 2. Live Deribit IV benchmark + live Polymarket L2 queues
	const [btcIv, ethIv, liveQueues] = await Promise.all([
		fetchDeribitIvBenchmark("BTC", nowMs, btc1h, cacheDir),
		fetchDeribitIvBenchmark("ETH", nowMs, eth1h, cacheDir),
		snapshotLiveQueues(nowMs, klines1h, cacheDir),
	]);
	const safeLiveQueues = liveQueues.filter((q) => q.band === "95_995");
	const broadLiveQueues = liveQueues.filter(
		(q) => q.band === "95_995" || q.band === "90_95",
	);
	const queueSrc =
		safeLiveQueues.length >= 3 ? safeLiveQueues : broadLiveQueues;
	const liveQAheadP50 =
		queueSrc.length > 0
			? percentile(
					queueSrc.map((q) => q.bidQueueTopSh),
					0.5,
				)
			: HISTORICAL_Q_AHEAD_P50;
	const liveQAheadP75 =
		queueSrc.length > 0
			? percentile(
					queueSrc.map((q) => q.bidQueueTopSh),
					0.75,
				)
			: HISTORICAL_Q_AHEAD_P75;
	const ivRatios = [btcIv?.ivToRv7d, ethIv?.ivToRv7d].filter(
		(x): x is number => typeof x === "number" && Number.isFinite(x) && x > 0,
	);
	const liveIvHaircut =
		ivRatios.length > 0
			? Math.max(1.0, Math.min(2.0, mean(ivRatios)))
			: HISTORICAL_IV_HAIRCUT;
	// Pin historical simulation parameters so live nowMs snapshots never leak into DEV/VAL/LOCKBOX splits
	const qAheadP50 = HISTORICAL_Q_AHEAD_P50;
	const qAheadP75 = HISTORICAL_Q_AHEAD_P75;
	const ivHaircut = HISTORICAL_IV_HAIRCUT;
	console.log(
		`[carry-backtest] Live diag queues=${liveQueues.length} (95_995=${safeLiveQueues.length}) liveQ_p50=${liveQAheadP50.toFixed(0)} liveQ_p75=${liveQAheadP75.toFixed(0)} | live Deribit IV/RV7d: BTC=${btcIv?.ivToRv7d} ETH=${ethIv?.ivToRv7d} (liveIvHaircut=${liveIvHaircut.toFixed(3)}) | pinned historical: Q_p50=${qAheadP50} Q_p75=${qAheadP75} ivHaircut=${ivHaircut}`,
	);

	// 3. Enumerate Gamma daily BTC/ETH "above" events
	const eventTasks: Array<{
		asset: AssetKey;
		dt: Date;
		dayKey: string;
		slug: string;
	}> = [];
	for (let d = 0; d < days; d++) {
		const dt = new Date(firstDayUtcMidnight + d * 86_400_000);
		const dayKey = dayKeyFromMs(dt.getTime());
		for (const asset of ["bitcoin", "ethereum"] as const) {
			eventTasks.push({ asset, dt, dayKey, slug: dailySlugFor(asset, dt) });
		}
	}

	let totalEventsFound = 0;
	let totalMarketsRaw = 0;
	let excludedNonAbove = 0;
	let excludedUnresolved = 0;
	const markets: ParsedMarket[] = [];

	const eventResults = await mapPool(eventTasks, concurrency, async (t) => {
		const evs = await fetchJsonWithCache<GammaEvent[]>(
			`https://gamma-api.polymarket.com/events?slug=${t.slug}`,
			cacheDir,
			"gamma-events",
			t.slug,
		);
		const ev = evs?.[0];
		if (!ev?.markets) return [];
		const sym: BinanceSymbol = t.asset === "bitcoin" ? "BTCUSDT" : "ETHUSDT";
		const out: ParsedMarket[] = [];
		for (const m of ev.markets) {
			totalMarketsRaw += 1;
			if (!m.closed) {
				excludedUnresolved += 1;
				continue;
			}
			const q = String(m.question ?? "");
			const strike = parseAboveStrike(q);
			if (strike === null) {
				excludedNonAbove += 1;
				continue;
			}
			const outcomes = parseJsonStringArray(m.outcomes);
			const ops = parseJsonStringArray(m.outcomePrices).map(Number);
			const toks = parseJsonStringArray(m.clobTokenIds);
			if (
				outcomes.length !== 2 ||
				outcomes[0]?.toLowerCase() !== "yes" ||
				outcomes[1]?.toLowerCase() !== "no" ||
				ops.length !== 2 ||
				toks.length !== 2 ||
				(ops[0] !== 0 && ops[0] !== 1) ||
				!toks[0] ||
				!toks[1] ||
				!m.conditionId
			) {
				excludedUnresolved += 1;
				continue;
			}
			const endSec = Math.floor(
				Date.parse(m.endDate || ev.endDate || "") / 1000,
			);
			if (!Number.isFinite(endSec) || endSec > Math.floor(nowMs / 1000)) {
				excludedUnresolved += 1;
				continue;
			}
			out.push({
				dayKey: t.dayKey,
				asset: t.asset,
				sym,
				eventSlug: String(ev.slug ?? t.slug),
				marketSlug: String(m.slug ?? t.slug),
				question: q,
				conditionId: m.conditionId.toLowerCase(),
				yesTokenId: toks[0],
				noTokenId: toks[1],
				strike,
				endSec,
				yesOutcome: ops[0],
				tickSize: m.orderPriceMinTickSize ?? 0.001,
				minOrderShares: m.orderMinSize ?? 5,
				takerFeeRate: m.feesEnabled ? (m.feeSchedule?.rate ?? 0) : 0,
				takerFeeExponent: m.feeSchedule?.exponent ?? 1,
				makerBaseFee: 0,
			});
		}
		totalEventsFound += 1;
		return out;
	});
	for (const list of eventResults) markets.push(...list);

	// 4. Verify live CLOB fee/tick metadata on a sample of 12 markets (old + mid + new)
	const sampleIndices = Array.from(
		{ length: Math.min(12, markets.length) },
		(_, i) =>
			Math.floor(
				(i * (markets.length - 1)) /
					Math.max(1, Math.min(12, markets.length) - 1),
			),
	);
	const clobMetaChecks = await mapPool(sampleIndices, 4, async (idx) => {
		const m = markets[idx];
		if (!m) {
			return {
				dayKey: "",
				slug: "",
				tick: null,
				minSize: null,
				makerFee: null,
				takerFee: null,
				fd: null,
			};
		}
		const [cm, clobFd] = await Promise.all([
			fetchJsonWithCache<ClobMarketMeta>(
				`https://clob.polymarket.com/markets/${m.conditionId}`,
				cacheDir,
				"clob-meta",
				m.conditionId,
			),
			fetchJsonWithCache<{ fd?: ClobMarketMeta["fd"] }>(
				`https://clob.polymarket.com/clob-markets/${m.conditionId}`,
				cacheDir,
				"clob-fd",
				m.conditionId,
			),
		]);
		return {
			dayKey: m.dayKey,
			slug: m.marketSlug,
			tick: cm?.minimum_tick_size ?? null,
			minSize: cm?.minimum_order_size ?? null,
			makerFee: cm?.maker_base_fee ?? null,
			takerFee: cm?.taker_base_fee ?? null,
			fd: clobFd?.fd ?? cm?.fd ?? null,
		};
	});

	// 5. Fetch Binance 1m windows for every unique (sym, endSec)
	const assetDayKeys = [
		...new Map(
			markets.map((m) => [
				`${m.sym}_${m.endSec}`,
				{ sym: m.sym, endSec: m.endSec },
			]),
		).values(),
	];
	const klines1mMap = new Map<string, Kline[]>();
	let oracleMatches = 0;
	let oracleChecks = 0;
	await mapPool(assetDayKeys, concurrency, async ({ sym, endSec }) => {
		const ks = await fetchBinance1mWindow(
			sym,
			(endSec - 7 * 3600) * 1000,
			(endSec + 120) * 1000,
			cacheDir,
		);
		klines1mMap.set(`${sym}_${endSec}`, ks);
	});

	// Sanity-check Polymarket settlement vs Binance 1m close at endSec
	for (const m of markets) {
		const ks = klines1mMap.get(`${m.sym}_${m.endSec}`) ?? [];
		const closeAtEnd = causal1mSpotAt(ks, m.endSec * 1000);
		if (closeAtEnd === null) continue;
		const distPct = Math.abs(closeAtEnd - m.strike) / m.strike;
		if (distPct < 0.002) continue; // skip razor-thin candle boundary rounding cases
		oracleChecks += 1;
		const predYes = closeAtEnd > m.strike ? 1 : 0;
		if (predYes === m.yesOutcome) oracleMatches += 1;
	}
	console.log(
		`[carry-backtest] Events=${totalEventsFound}, rawMkts=${totalMarketsRaw}, aboveMkts=${markets.length}, excludedNonAbove=${excludedNonAbove}, unresolved=${excludedUnresolved} | Binance oracle match=${oracleMatches}/${oracleChecks}`,
	);

	// 6. Causal pre-filter (ZERO outcome look-ahead!): keep markets with z_eff >= 1.8 at any sweep horizon
	// or [0.5, 1.5] at T-30m (for the negative control), skipping only far-ATM/deep-tail noise.
	const eligibleMarkets: ParsedMarket[] = [];
	for (const m of markets) {
		const ks = klines1mMap.get(`${m.sym}_${m.endSec}`) ?? [];
		let keep = false;
		for (const h of [900, 1800, 2700, 3600, 7200, 14_400, 21_600]) {
			const decSec = m.endSec - h;
			const spot = causal1mSpotAt(ks, decSec * 1000);
			const hVols = computeCausalVols(klines1h[m.sym], decSec * 1000);
			if (!spot || !hVols) continue;
			const sigmaEff = Math.max(hVols.annVol7d, hVols.annVol24h);
			const zEff =
				Math.abs(Math.log(spot / m.strike)) /
				Math.max(1e-6, sigmaEff * Math.sqrt(h / SECONDS_PER_YEAR));
			if (zEff >= 1.8) {
				keep = true;
				break;
			}
			if (h === 1800 && zEff >= 0.5 && zEff < 1.5) {
				keep = true;
				break;
			}
		}
		if (keep) eligibleMarkets.push(m);
	}
	console.log(
		`[carry-backtest] Causal pre-filter kept ${eligibleMarkets.length}/${markets.length} markets; fetching tick-by-tick v2/trades...`,
	);

	// 7. Fetch tick-by-tick taker_only=true trades for eligible markets (fail closed on incomplete pages)
	const tradesMap = new Map<string, NormalizedPrint[]>();
	const completeMarkets: ParsedMarket[] = [];
	let incompletePagesCount = 0;
	let fetchedCount = 0;
	await mapPool(eligibleMarkets, concurrency, async (m) => {
		const res = await fetchConditionTrades(
			m.conditionId,
			m.yesTokenId,
			m.noTokenId,
			m.endSec - 6 * 3600,
			m.endSec + 300,
			cacheDir,
			{ takerOnly: true, maxPages: 6 },
		);
		if (res.complete) {
			tradesMap.set(m.conditionId, res.prints);
			completeMarkets.push(m);
		} else {
			incompletePagesCount += 1;
		}
		fetchedCount += 1;
		if (fetchedCount % 200 === 0) {
			console.log(
				`[carry-backtest] ...trades fetched ${fetchedCount}/${eligibleMarkets.length} (incomplete=${incompletePagesCount})`,
			);
		}
	});
	console.log(
		`[carry-backtest] Trades complete: ${completeMarkets.length}/${fetchedCount} markets, incomplete=${incompletePagesCount}`,
	);

	// 8. Chronological DEV (50%) / VAL (25%) / LOCKBOX (25%) split by calendar settlement day
	const allDays = [...new Set(markets.map((m) => m.dayKey))].sort();
	const devCut = Math.floor(allDays.length * 0.5);
	const valCut = Math.floor(allDays.length * 0.75);
	const devDays = allDays.slice(0, devCut);
	const valDays = allDays.slice(devCut, valCut);
	const lockboxDays = allDays.slice(valCut);
	const splitOfDay = (d: string): SplitName =>
		d <= (devDays.at(-1) ?? "")
			? "DEV"
			: d <= (valDays.at(-1) ?? "")
				? "VAL"
				: "LOCKBOX";

	// Fit Student-t degrees of freedom STRICTLY on DEV closed 1h log-returns up to max DEV settlement!
	const devMarketsEndSec = markets
		.filter((m) => splitOfDay(m.dayKey) === "DEV")
		.reduce((mx, m) => Math.max(mx, m.endSec), 0);
	const devEndMs =
		devMarketsEndSec > 0
			? devMarketsEndSec * 1000
			: Date.parse(`${devDays.at(-1) ?? "2026-09-01"}T16:00:00Z`);
	const devBtcRets: number[] = [];
	const devEthRets: number[] = [];
	for (let i = 1; i < btc1h.length; i++) {
		const prev = btc1h[i - 1];
		const cur = btc1h[i];
		if (
			prev &&
			cur &&
			cur.closeTimeMs <= devEndMs &&
			prev.close > 0 &&
			cur.close > 0
		) {
			devBtcRets.push(Math.log(cur.close / prev.close));
		}
	}
	for (let i = 1; i < eth1h.length; i++) {
		const prev = eth1h[i - 1];
		const cur = eth1h[i];
		if (
			prev &&
			cur &&
			cur.closeTimeMs <= devEndMs &&
			prev.close > 0 &&
			cur.close > 0
		) {
			devEthRets.push(Math.log(cur.close / prev.close));
		}
	}
	const fitBtc = fitStudentTDfMle(devBtcRets);
	const fitEth = fitStudentTDfMle(devEthRets);
	const studentTDf = Math.min(fitBtc.nu, fitEth.nu); // conservative fat-tail df from DEV
	console.log(
		`[carry-backtest] Splits: DEV=${devDays.length}d (${devDays[0]}..${devDays.at(-1)}), VAL=${valDays.length}d (${valDays[0]}..${valDays.at(-1)}), LOCKBOX=${lockboxDays.length}d (${lockboxDays[0]}..${lockboxDays.at(-1)})`,
	);
	console.log(
		`[carry-backtest] DEV Student-t MLE: BTC nu=${fitBtc.nu} (kurt_ex=${fitBtc.excessKurtosis}), ETH nu=${fitEth.nu} (kurt_ex=${fitEth.excessKurtosis}) -> using conservative nu=${studentTDf}`,
	);

	// 9. Run pre-registered trial matrix (N counted strictly for DSR/Bonferroni)
	const trials = buildTrialMatrix(ivHaircut);
	const positiveTrials = trials.filter((t) => !t.id.startsWith("NEG_"));
	const numTrials = positiveTrials.length;

	const trialResults: Array<{
		trial: TrialSpec;
		DEV: ClusterStats;
		VAL: ClusterStats;
		LOCKBOX: ClusterStats;
		ALL: ClusterStats;
		devSignalsCount: number;
		lockboxSignals: SignalRecord[];
	}> = [];

	for (const trial of trials) {
		const sigs: SignalRecord[] = [];
		for (const m of completeMarkets) {
			const res = simulateMarketForTrial({
				market: m,
				split: splitOfDay(m.dayKey),
				trial,
				klines1h: klines1h[m.sym],
				klines1m: klines1mMap.get(`${m.sym}_${m.endSec}`) ?? [],
				prints: tradesMap.get(m.conditionId) ?? [],
				studentTDf,
				queueAheadP50: qAheadP50,
				queueAheadP75: qAheadP75,
			});
			if (res) sigs.push(res);
		}
		const devS = summarizeSignals(
			sigs.filter((s) => s.split === "DEV"),
			devDays,
			trial,
			numTrials,
		);
		const valS = summarizeSignals(
			sigs.filter((s) => s.split === "VAL"),
			valDays,
			trial,
			numTrials,
		);
		const lbxS = summarizeSignals(
			sigs.filter((s) => s.split === "LOCKBOX"),
			lockboxDays,
			trial,
			numTrials,
		);
		const allS = summarizeSignals(sigs, allDays, trial, numTrials);
		trialResults.push({
			trial,
			DEV: devS,
			VAL: valS,
			LOCKBOX: lbxS,
			ALL: allS,
			devSignalsCount: sigs.filter((s) => s.split === "DEV").length,
			lockboxSignals: sigs.filter(
				(s) => s.split === "LOCKBOX" && s.filled && !s.won,
			),
		});
	}

	// Print compact summary table
	console.log(
		"\n=== TRIAL MATRIX (DEV / VAL / LOCKBOX / ALL) — Maker $0-fee ===",
	);
	console.log(
		"ID".padEnd(32) +
			" | DEV (fill/ups/ret%/t/exB3)".padEnd(32) +
			" | VAL (fill/ups/ret%/t/exB3)".padEnd(32) +
			" | LBX (fill/ups/ret%/t/exB3)".padEnd(32) +
			" | ALL tkr%",
	);
	for (const r of trialResults) {
		const fmt = (s: ClusterStats) =>
			`${String(s.nFills).padStart(3)}/${s.upsets}/${s.capitalWeightedRetPct >= 0 ? "+" : ""}${s.capitalWeightedRetPct.toFixed(2)}%/t=${s.tStatDay.toFixed(2)}/$${s.exBest3Usd.toFixed(0)}`;
		console.log(
			r.trial.id.padEnd(32) +
				" | " +
				fmt(r.DEV).padEnd(29) +
				" | " +
				fmt(r.VAL).padEnd(29) +
				" | " +
				fmt(r.LOCKBOX).padEnd(29) +
				" | " +
				`${r.ALL.diagTaker.capitalWeightedRetPct >= 0 ? "+" : ""}${r.ALL.diagTaker.capitalWeightedRetPct.toFixed(2)}% (n=${r.ALL.diagTaker.nMarkets}, u=${r.ALL.diagTaker.upsets})`,
		);
	}

	// 10. Queue sensitivity (Q=0, p50, p75) on best DEV+VAL non-negative-control candidate
	const rankedDevVal = trialResults
		.filter((r) => !r.trial.id.startsWith("NEG_"))
		.sort((a, b) => {
			// Select strictly using DEV+VAL boolean pass tier first (zero LOCKBOX peeking)
			const aOk = a.DEV.totalPnlUsd > 0 && a.VAL.totalPnlUsd > 0;
			const bOk = b.DEV.totalPnlUsd > 0 && b.VAL.totalPnlUsd > 0;
			if (aOk !== bOk) return aOk ? -1 : 1;
			if (aOk && bOk) {
				return (
					b.DEV.tStatDay + b.VAL.tStatDay - (a.DEV.tStatDay + a.VAL.tStatDay)
				);
			}
			return (
				b.DEV.totalPnlUsd +
				b.VAL.totalPnlUsd -
				(a.DEV.totalPnlUsd + a.VAL.totalPnlUsd)
			);
		});
	const winner = rankedDevVal[0];
	if (!winner) {
		throw new Error("No positive trials available for DEV+VAL selection.");
	}
	console.log(
		`\n[carry-backtest] Selected strictly from DEV+VAL (no LOCKBOX peeking): ${winner.trial.id}`,
	);

	const queueSensitivity: Record<
		string,
		{ ALL: ClusterStats; LOCKBOX: ClusterStats }
	> = {};
	for (const qm of ["strict_through", "fifo_q50", "fifo_q75"] as const) {
		const qt: TrialSpec = {
			...winner.trial,
			id: `${winner.trial.id}_${qm}`,
			queueMode: qm,
		};
		const sigs: SignalRecord[] = [];
		for (const m of completeMarkets) {
			const res = simulateMarketForTrial({
				market: m,
				split: splitOfDay(m.dayKey),
				trial: qt,
				klines1h: klines1h[m.sym],
				klines1m: klines1mMap.get(`${m.sym}_${m.endSec}`) ?? [],
				prints: tradesMap.get(m.conditionId) ?? [],
				studentTDf,
				queueAheadP50: qAheadP50,
				queueAheadP75: qAheadP75,
			});
			if (res) sigs.push(res);
		}
		queueSensitivity[qm] = {
			ALL: summarizeSignals(sigs, allDays, qt, numTrials),
			LOCKBOX: summarizeSignals(
				sigs.filter((s) => s.split === "LOCKBOX"),
				lockboxDays,
				qt,
				numTrials,
			),
		};
	}

	// Print 5-term markout for winner
	console.log("\n=== WINNER 5-TERM MARKOUT (ALL) ===");
	console.log(JSON.stringify(winner.ALL.markout5TermCents, null, 2));
	console.log("=== WINNER QUEUE SENSITIVITY ===");
	for (const [qm, v] of Object.entries(queueSensitivity)) {
		console.log(
			`  ${qm.padEnd(16)}: ALL fills=${v.ALL.nFills} (${v.ALL.fillRatePct}%) upsets=${v.ALL.upsets} unfillUps=${v.ALL.unfilledUpsets} pnl=$${v.ALL.totalPnlUsd} wRet=${v.ALL.capitalWeightedRetPct}% t=${v.ALL.tStatDay} exB3=$${v.ALL.exBest3Usd} dsr=${v.ALL.dsr} | LBX fills=${v.LOCKBOX.nFills} upsets=${v.LOCKBOX.upsets} pnl=$${v.LOCKBOX.totalPnlUsd} wRet=${v.LOCKBOX.capitalWeightedRetPct}% t=${v.LOCKBOX.tStatDay}`,
		);
	}

	// 10b. Uncapped full-universe horizon & shield sweep
	const uncappedHorizonSweep = runUncappedHorizonSweep({
		markets: completeMarkets,
		klines1h,
		klines1mMap,
		tradesMap,
		splitOfDay,
		studentTDf,
		queueAheadP50: qAheadP50,
		queueAheadP75: qAheadP75,
	});
	console.log(
		"\n=== UNCAPPED HORIZON & SHIELD SWEEP (ALL 165d, NO 2-STRIKE CAP) ===",
	);
	for (const r of uncappedHorizonSweep) {
		console.log(
			`  ${r.id.padEnd(36)} sig=${String(r.sig).padStart(4)} f=${String(r.fills).padStart(3)} shld=${String(r.shielded).padStart(3)} ups=${r.upsets} ret=${r.meanRetPct >= 0 ? "+" : ""}${r.meanRetPct.toFixed(3)}% t=${r.tStatMarket.toFixed(2)} exB3=${r.exBest3Pct.toFixed(1)}% | D:${r.DEV.fills}/${r.DEV.upsets}/${r.DEV.meanRetPct.toFixed(2)}% V:${r.VAL.fills}/${r.VAL.upsets}/${r.VAL.meanRetPct.toFixed(2)}% L:${r.LOCKBOX.fills}/${r.LOCKBOX.upsets}/${r.LOCKBOX.meanRetPct.toFixed(2)}%`,
		);
	}

	// 10c. Live Gamma feeSchedule vs CLOB REST check
	const liveGammaFeeCheck = await fetchLiveGammaFeeCheck(nowMs, cacheDir);
	if (liveGammaFeeCheck) {
		console.log("\n=== LIVE GAMMA vs CLOB FEE CHECK ===");
		console.log(JSON.stringify(liveGammaFeeCheck));
	}

	// 11. Peer-wallet & counterparty audit (sample up to 36 most-recent eligible markets)
	let peerAudit: Awaited<
		ReturnType<typeof auditPeerWalletsAndCounterparties>
	> | null = null;
	let peerActivityMix: PeerActivityMixRow[] = [];
	if (!skipPeerAudit) {
		const sampleForPeers = [...completeMarkets]
			.sort((a, b) => b.endSec - a.endSec)
			.slice(0, 36);
		console.log(
			`\n[carry-backtest] Running peer-wallet & counterparty ecology audit on ${sampleForPeers.length} recent markets...`,
		);
		peerAudit = await auditPeerWalletsAndCounterparties(
			sampleForPeers,
			cacheDir,
		);
		console.log(
			"  Counterparty sellers:",
			JSON.stringify(peerAudit.takerSellersSummary),
		);
		for (const b of peerAudit.makerBuyers) {
			console.log(
				`  buyer ${b.wallet.slice(0, 10)}${b.isGo1000 ? "(go1000)" : ""} mkrBuys=${b.safeMakerBuys}($${b.safeMakerNotionalUsd}) tkrBuys=${b.safeTakerBuys}($${b.safeTakerNotionalUsd}) posPnl=${b.positionPnl} fees=${b.feesPaid} econPnl=${b.economicPnl}`,
			);
		}
		peerActivityMix = await fetchPeerActivityMix(
			peerAudit.makerBuyers,
			cacheDir,
		);
		console.log(
			"  Peer activity mix (last 100 rows):",
			JSON.stringify(peerActivityMix),
		);
	}

	// Also print adverse-selection check (filled vs unfilled upset rate) on all positive trials
	console.log(
		"\n=== ADVERSE SELECTION CHECK (ALL: filled vs unfilled win/upset) ===",
	);
	for (const r of trialResults) {
		console.log(
			`  ${r.trial.id.padEnd(32)}: filled=${r.ALL.nFills} (ups=${r.ALL.upsets}, win=${r.ALL.winRatePct}%) | unfilled=${r.ALL.nUnfilled} (ups=${r.ALL.unfilledUpsets}, win=${r.ALL.unfilledWinRatePct}%) | shielded=${r.ALL.nCanceledByShield}`,
		);
	}

	const report = {
		generatedAtIso: new Date(nowMs).toISOString(),
		days,
		range: { start: allDays[0], end: allDays.at(-1) },
		universe: {
			totalEventsFound,
			totalMarketsRaw,
			aboveMarkets: markets.length,
			excludedNonAbove,
			excludedUnresolved,
			causalPreFilterKept: eligibleMarkets.length,
			completeTradesMarkets: completeMarkets.length,
			incompleteTradesPagination: incompletePagesCount,
			binanceOracleMatch: `${oracleMatches}/${oracleChecks}`,
		},
		clobMetaChecks,
		liveGammaFeeCheck,
		splits: {
			DEV: { days: devDays.length, start: devDays[0], end: devDays.at(-1) },
			VAL: { days: valDays.length, start: valDays[0], end: valDays.at(-1) },
			LOCKBOX: {
				days: lockboxDays.length,
				start: lockboxDays[0],
				end: lockboxDays.at(-1),
			},
		},
		devStudentTFit: {
			btc: fitBtc,
			eth: fitEth,
			selectedConservativeNu: studentTDf,
		},
		deribitIvBenchmark: {
			btc: btcIv,
			eth: ethIv,
			liveIvHaircut,
			pinnedHistoricalIvHaircut: ivHaircut,
		},
		liveQueueSummary: {
			totalSamples: liveQueues.length,
			safe95_995Count: safeLiveQueues.length,
			liveQAheadP50,
			liveQAheadP75,
			pinnedHistoricalQAheadP50: qAheadP50,
			pinnedHistoricalQAheadP75: qAheadP75,
			samples: liveQueues,
		},
		trialCountN: numTrials,
		selectedWinnerId: winner.trial.id,
		selectedWinnerUpsetsInLockbox: winner.lockboxSignals,
		queueSensitivity,
		uncappedHorizonSweep,
		trials: trialResults.map((r) => ({
			id: r.trial.id,
			label: r.trial.label,
			params: r.trial,
			DEV: r.DEV,
			VAL: r.VAL,
			LOCKBOX: r.LOCKBOX,
			ALL: r.ALL,
		})),
		peerAudit,
		peerActivityMix,
	};
	ensureDir(dirname(outPath));
	writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
	console.log(`\n[carry-backtest] Saved full report -> ${outPath}`);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
