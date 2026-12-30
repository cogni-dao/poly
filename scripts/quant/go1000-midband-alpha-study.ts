#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/go1000-midband-alpha-study.ts
 * Purpose: Standalone hosted EU `poly-sandbox` research harness for `spike.5050`
 *   Study 3 investigating `trader-go1000`'s `[0.20, 0.95]` midband alpha:
 *     1) `--mode forensics`: full `[0.20, 0.95]` family × fill-ts regime cross-tab,
 *        two-stratum post-2026-12-09 BTC/ETH fill-timing vs Binance 1s/1m spot &
 *        USDT-M perp lead/lag (`t_fill - t_peak`), causal `p*` mechanism split
 *        (`FAST_LATENCY_SNIPE_10S`, `MEDIUM_STALE_BOOK_60S`, `PREEXISTING_FV_EDGE`,
 *        `NEGATIVE_FV_AT_FILL`), event-clustered `m10s/m60s/m300s/mSettle` + 5-term
 *        markout, and `E0` resting-maker counterparty peer scan.
 *     2) `--mode backtest`: strictly causal, event-grouped `DEV/VAL/HOLDOUT`
 *        comparison (`N_cum=91`, live CLOB `fd` fees) on `daily_above` (`45`/`42`)
 *        and `updown_1h` (`tag_slug=up-or-down`) of 8 `$0`-fee passive maker arms
 *        (`A0..A7`) vs 8 fee-net taker arms (`A8..A15`, PAPER ONLY).
 * Scope: Sterile standalone scripts/quant/ CLI (zero imports of sibling research
 *   scripts; pure `../../app/src/features/fair-value` only). Node 22 `--permission`
 *   safe (`node:fs`, `node:path`, `node:url` + fetch). Zero `app/` or `sidecars/` edits.
 * Invariants:
 *   - Trap #2: cursor pagination via `pagination.next_cursor ?? next_cursor`.
 *   - Trap #3: Gamma uses `order=endDate&ascending=false`, never `closedTime`.
 *   - Trap #5: Full lowercase `condition_id` / `conditionId` keys everywhere.
 *   - Trap #7: Persist Gamma `orderPriceMinTickSize`; stress-test `tick010`.
 *   - Trap #11: Exact finite-df Student-t Bonferroni (`N_cum=91`), DSR, CSCV PBO.
 *   - Trap #12: Anchor wallet totals on `/v2/user-pnl`.
 *   - Trap #13: Separate maker count%, share%, and notional% via multiset match.
 *   - Lockbox tape untouched; live capital stays BLOCK RELEASE.
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */
// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	aggregateKlinesToHourlyRv,
	assignChronologicalEventSplits,
	buildCausalDiurnalVarianceProfile,
	type CalibrationObservation,
	clampProb,
	computeDiurnalVarianceMultiplier,
	computePolymarketPerShareFee,
	computeRealizedVolFromHourlyRv,
	DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
	type DiurnalVarianceProfile,
	evaluateCryptoDistributionFairValue,
	type HourlyRealizedVarianceBar,
	type HourlyVarianceSample,
	normCdf,
	normInv,
	type VenueFeeDescriptor,
} from "../../app/src/features/fair-value";

export const DEFAULT_GO1000_WALLET =
	"0x20f35464cb70c0a0b1c4baa512c119875b1737f8";
export const KNOWN_PEER_BARRIER_MAKER =
	"0x6916cc00aa1c3e75ecf4081df7cae7d2f3592fd4";
export const KNOWN_PEER_MIXED_MAKER =
	"0xdb5ad26b68d77ae966d29e7180147272ab7a3965";
export const MAKER_PRIMARY_LABEL = "MAKER_ONLY ($0 FEE, PRIMARY)" as const;
export const TAKER_PAPER_FLAG =
	"🚩 TAKER — PAYS FEE, BLOCKED ON PROD (PAPER ONLY)" as const;
export const LIVE_CRYPTO_FD: VenueFeeDescriptor = Object.freeze({
	rate: 0.01,
	exponent: 1,
	takerOnly: true,
});
export const LIVE_CRYPTO_5M15M_FD: VenueFeeDescriptor = Object.freeze({
	rate: 0.05,
	exponent: 1,
	takerOnly: true,
});
export const MAX_RESULT_BYTES = 48_000;
export const PRIOR_CUMULATIVE_TRIALS = 75;
export const IN_RUN_TRIALS = 16;
export const CUMULATIVE_TRIALS = PRIOR_CUMULATIVE_TRIALS + IN_RUN_TRIALS;
export const DEFAULT_NOTIONAL_USD = 100;

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const BINANCE_FAPI = "https://fapi.binance.com";
const BTC_DAILY_SERIES_ID = 45;
const ETH_DAILY_SERIES_ID = 42;
const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const FEE_REGIME_NOV20_SEC = Math.floor(Date.UTC(2026, 10, 20, 0, 0, 0) / 1000);
const FEE_REGIME_DEC09_SEC = Math.floor(Date.UTC(2026, 11, 9, 0, 0, 0) / 1000);

const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const r6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
const optR2 = (v: number | null): number | null => (v === null ? null : r2(v));
const optR4 = (v: number | null): number | null => (v === null ? null : r4(v));
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const sleep = (ms: number): Promise<void> =>
	new Promise((res) => setTimeout(res, ms));
const logit = (p: number): number => {
	const c = Math.max(1e-6, Math.min(1 - 1e-6, p));
	return Math.log(c / (1 - c));
};
const sigmoid = (x: number): number => {
	if (x >= 35) return 1 - 1e-15;
	if (x <= -35) return 1e-15;
	return 1 / (1 + Math.exp(-x));
};
const pct = (part: number, whole: number): number | null =>
	whole > 0 ? r2((part / whole) * 100) : null;
const meanNonNull = (xs: readonly (number | null)[]): number | null => {
	let s = 0;
	let c = 0;
	for (const x of xs) {
		if (x !== null && Number.isFinite(x)) {
			s += x;
			c += 1;
		}
	}
	return c > 0 ? s / c : null;
};
const quantile = (xs: readonly number[], q: number): number | null => {
	const f = xs.filter(Number.isFinite).sort((a, b) => a - b);
	if (f.length === 0) return null;
	if (f.length === 1) return f[0] ?? null;
	const pos = Math.max(0, Math.min(1, q)) * (f.length - 1);
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	const w = pos - lo;
	return (f[lo] ?? 0) * (1 - w) + (f[hi] ?? 0) * w;
};
const fnv1a32 = (s: string): number => {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i += 1) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h >>> 0;
};

export type CliMode = "fixture" | "forensics" | "backtest";
export type Go1000Family =
	| "barrier"
	| "daily_above"
	| "hourly_above"
	| "updown_1h"
	| "updown_4h1d"
	| "updown_5m15m"
	| "bucket"
	| "crypto_other"
	| "non_crypto";
export type Go1000Asset = "BTC" | "ETH" | "SOL" | "XRP" | "OTHER";
export type Go1000Cadence =
	| "5m"
	| "15m"
	| "1h"
	| "4h"
	| "daily"
	| "weekly"
	| "monthly"
	| "other";
export type FinePriceBand =
	| "lt_0.05"
	| "0.05_0.20"
	| "0.20_0.50"
	| "0.50_0.85"
	| "0.85_0.95"
	| "0.95_0.995"
	| "gt_0.995";
export type FeeDateRegime =
	| "pre_2026_11_20"
	| "2026_11_20_to_12_08"
	| "post_2026_12_09"
	| "unknown";
export type FillMechanismClass =
	| "FAST_LATENCY_SNIPE_10S"
	| "MEDIUM_STALE_BOOK_60S"
	| "PREEXISTING_FV_EDGE"
	| "NEGATIVE_FV_AT_FILL";
export type PeerClass =
	| "CLEAN_MIDBAND_MAKER_PEER"
	| "BARRIER_OR_THIN_MAKER"
	| "NET_TAKER_DISGUISED"
	| "REBATE_DEPENDENT"
	| "LOSING_COUNTERPARTY"
	| "UNPROVEN_PEER";

const MIDBAND_SET = new Set<FinePriceBand>([
	"0.20_0.50",
	"0.50_0.85",
	"0.85_0.95",
]);
const FEE_REGIME_ORDER: readonly FeeDateRegime[] = [
	"pre_2026_11_20",
	"2026_11_20_to_12_08",
	"post_2026_12_09",
	"unknown",
];

export interface CliArgs {
	readonly mode: CliMode;
	readonly wallet: string;
	readonly maxForensicsConds: number;
	readonly maxEvents: number;
	readonly softDeadlineSec: number;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
	let mode: CliMode = "fixture";
	let wallet = DEFAULT_GO1000_WALLET;
	let maxForensicsConds = 90;
	let maxEvents = 450;
	let softDeadlineSec = 780;
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		const next = argv[i + 1];
		if (a === "--mode") {
			if (next !== "fixture" && next !== "forensics" && next !== "backtest") {
				throw new Error(`Invalid --mode: ${String(next)}`);
			}
			mode = next;
			i += 1;
		} else if (a === "--wallet") {
			if (!next || !/^0x[a-fA-F0-9]{40}$/.test(next)) {
				throw new Error(`Invalid --wallet: ${String(next)}`);
			}
			wallet = next.toLowerCase();
			i += 1;
		} else if (a === "--max-forensics-conds") {
			const n = Number(next);
			if (!Number.isInteger(n) || n < 2 || n > 300) {
				throw new Error(`Invalid --max-forensics-conds: ${String(next)}`);
			}
			maxForensicsConds = n;
			i += 1;
		} else if (a === "--max-events") {
			const n = Number(next);
			if (!Number.isInteger(n) || n < 20 || n > 1000) {
				throw new Error(`Invalid --max-events: ${String(next)}`);
			}
			maxEvents = n;
			i += 1;
		} else if (a === "--soft-deadline-s") {
			const n = Number(next);
			if (!Number.isInteger(n) || n < 30 || n > 1200) {
				throw new Error(`Invalid --soft-deadline-s: ${String(next)}`);
			}
			softDeadlineSec = n;
			i += 1;
		} else {
			throw new Error(`Unknown flag: ${String(a)}`);
		}
	}
	return { mode, wallet, maxForensicsConds, maxEvents, softDeadlineSec };
}

// ---------------------------------------------------------------------------
// Rate-limited HTTP client (soft-deadline safe)
// ---------------------------------------------------------------------------

let softDeadlineMs = Number.POSITIVE_INFINITY;
const hostState = new Map<string, { nextMs: number; inFlight: number }>();
const httpStats = { ok: 0, retries: 0, notFound: 0, err: 0 };

const timeLeft = (): number => softDeadlineMs - Date.now();

export function resetHttpStateForTests(): void {
	softDeadlineMs = Number.POSITIVE_INFINITY;
	hostState.clear();
	httpStats.ok = 0;
	httpStats.retries = 0;
	httpStats.notFound = 0;
	httpStats.err = 0;
}

export function getHttpStatsSnapshot() {
	return { ...httpStats };
}

export interface HttpRequestOpts {
	readonly minGapMs?: number;
	readonly maxConc?: number;
	readonly maxRetries?: number;
	readonly timeoutMs?: number;
	readonly ignoreHttp400?: boolean;
	readonly fetchImpl?: typeof fetch;
	readonly sleepFn?: (ms: number) => Promise<void>;
	readonly nowFn?: () => number;
	readonly deadlineMs?: number;
}

export async function fetchJson<T>(
	url: string,
	onErr: () => void,
	opts: HttpRequestOpts = {},
): Promise<T | null> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const sleepFn = opts.sleepFn ?? sleep;
	const nowFn = opts.nowFn ?? Date.now;
	const deadline = opts.deadlineMs ?? softDeadlineMs;
	if (deadline - nowFn() < 10_000) return null;
	const maxRetries = opts.maxRetries ?? 2;
	const minGapMs = opts.minGapMs ?? 75;
	const maxConc = opts.maxConc ?? 5;
	const host = new URL(url).host;
	let st = hostState.get(host);
	if (!st) {
		st = { nextMs: 0, inFlight: 0 };
		hostState.set(host, st);
	}
	while (st.inFlight >= maxConc) await sleepFn(15);
	st.inFlight += 1;
	try {
		for (let att = 0; att <= maxRetries; att += 1) {
			const now = nowFn();
			const wait = Math.max(0, st.nextMs - now);
			st.nextMs = Math.max(now, st.nextMs) + minGapMs;
			if (wait > 0) await sleepFn(wait);
			if (deadline - nowFn() < 10_000) return null;
			try {
				const res = await fetchImpl(url, {
					headers: { "user-agent": "poly-go1000-midband-study/1.0" },
					signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
				});
				if (res.ok) {
					httpStats.ok += 1;
					return (await res.json()) as T;
				}
				if (res.status === 404) {
					httpStats.notFound += 1;
					return null;
				}
				if (opts.ignoreHttp400 && res.status === 400) {
					httpStats.notFound += 1;
					return null;
				}
				if (res.status === 451 || res.status === 403) {
					httpStats.err += 1;
					onErr();
					return null;
				}
				if ((res.status === 429 || res.status >= 500) && att < maxRetries) {
					httpStats.retries += 1;
					await sleepFn(400 * 2 ** att + Math.floor(Math.random() * 150));
					continue;
				}
				httpStats.err += 1;
				onErr();
				return null;
			} catch {
				if (att < maxRetries) {
					httpStats.retries += 1;
					await sleepFn(350 * 2 ** att);
					continue;
				}
				httpStats.err += 1;
				onErr();
				return null;
			}
		}
		return null;
	} finally {
		st.inFlight -= 1;
	}
}

async function mapPool<T>(
	items: readonly T[],
	conc: number,
	fn: (item: T, idx: number) => Promise<void>,
	minRemainMs = 15_000,
): Promise<void> {
	let i = 0;
	await Promise.all(
		Array.from(
			{ length: Math.min(conc, Math.max(1, items.length)) },
			async () => {
				while (true) {
					const idx = i++;
					if (idx >= items.length || timeLeft() < minRemainMs) break;
					await fn(items[idx] as T, idx);
				}
			},
		),
	);
}

function causalLastIdx<T>(
	arr: readonly T[],
	asOfMs: number,
	tsOf: (x: T) => number,
): number {
	let lo = 0;
	let hi = arr.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (tsOf(arr[mid] as T) <= asOfMs) {
			ans = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return ans;
}

function firstAtOrAfterIdx<T>(
	arr: readonly T[],
	minTs: number,
	tsOf: (x: T) => number,
): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (tsOf(arr[mid] as T) < minTs) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

// ---------------------------------------------------------------------------
// Exact statistics: 5-term markout, Student-t Bonferroni, DSR, CSCV PBO, Platt
// ---------------------------------------------------------------------------

export interface FiveTermMarkout {
	readonly side: 1 | -1;
	readonly t1HalfSpread: number;
	readonly t2Incentives: number;
	readonly t3InstantToxicity: number;
	readonly t4MacroDrift: number;
	readonly t5FeesSlip: number;
	readonly m60: number;
	readonly netPerShare: number;
	readonly identityError: number;
}

export function computeFiveTermMarkout(inp: {
	readonly side: 1 | -1;
	readonly midAtDecision: number;
	readonly fillPrice: number;
	readonly midAt60s: number;
	readonly settlementOutcome: number;
	readonly feePerShare: number;
}): FiveTermMarkout {
	const s = inp.side;
	const t1 = s * (inp.midAtDecision - inp.fillPrice);
	const t2 = 0;
	const t3 = -s * (inp.midAtDecision - inp.midAt60s);
	const t4 = -s * (inp.midAt60s - inp.settlementOutcome);
	const t5 = -inp.feePerShare;
	const net = t1 + t2 + t3 + t4 + t5;
	const identityError = Math.abs(
		net - (s * (inp.settlementOutcome - inp.fillPrice) - inp.feePerShare),
	);
	return {
		side: s,
		t1HalfSpread: t1,
		t2Incentives: t2,
		t3InstantToxicity: t3,
		t4MacroDrift: t4,
		t5FeesSlip: t5,
		m60: t1 + t3,
		netPerShare: net,
		identityError,
	};
}

function lnGamma(z: number): number {
	const p = [
		676.5203681218851, -1259.1392167224028, 771.3234287776531,
		-176.6150291621406, 12.507343278686905, -0.13857109526572012,
		9.984369578019572e-6, 1.5056327351493116e-7,
	];
	if (z < 0.5) {
		return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
	}
	let x = 0.9999999999998099;
	const zm = z - 1;
	for (let i = 0; i < p.length; i += 1) x += (p[i] ?? 0) / (zm + i + 1);
	const t = zm + p.length - 0.5;
	return (
		0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x)
	);
}

function betaCf(a: number, b: number, x: number): number {
	const qab = a + b;
	const qap = a + 1;
	const qam = a - 1;
	let c = 1;
	let d = 1 - (qab * x) / qap;
	if (Math.abs(d) < 1e-30) d = 1e-30;
	d = 1 / d;
	let h = d;
	for (let m = 1; m <= 200; m += 1) {
		const m2 = 2 * m;
		let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < 1e-30) d = 1e-30;
		c = 1 + aa / c;
		if (Math.abs(c) < 1e-30) c = 1e-30;
		d = 1 / d;
		h *= d * c;
		aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < 1e-30) d = 1e-30;
		c = 1 + aa / c;
		if (Math.abs(c) < 1e-30) c = 1e-30;
		d = 1 / d;
		const del = d * c;
		h *= del;
		if (Math.abs(del - 1) < 1e-10) break;
	}
	return h;
}

function regBetaInc(a: number, b: number, x: number): number {
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	const bt = Math.exp(
		lnGamma(a + b) -
			lnGamma(a) -
			lnGamma(b) +
			a * Math.log(x) +
			b * Math.log(1 - x),
	);
	return x < (a + 1) / (a + b + 2)
		? (bt * betaCf(a, b, x)) / a
		: 1 - (bt * betaCf(b, a, 1 - x)) / b;
}

export function studentTCdf(t: number, df: number): number {
	if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
	const v = Math.max(1, df);
	const x = v / (v + t * t);
	const p = 0.5 * regBetaInc(v / 2, 0.5, x);
	return t >= 0 ? 1 - p : p;
}

export function studentTBonfThreshold(
	df: number,
	trialCount = CUMULATIVE_TRIALS,
	zFloor = 2,
): number {
	const v = Math.max(1, Math.floor(df));
	const target = 1 - 0.05 / Math.max(1, Math.floor(trialCount));
	let lo = 0;
	let hi = 20;
	while (studentTCdf(hi, v) < target && hi < 500) hi *= 2;
	for (let i = 0; i < 64; i += 1) {
		const mid = 0.5 * (lo + hi);
		if (studentTCdf(mid, v) < target) lo = mid;
		else hi = mid;
	}
	return Math.max(zFloor, 0.5 * (lo + hi));
}

function calcT(xs: readonly number[]): number | null {
	if (xs.length < 2) return null;
	const m = xs.reduce((s, x) => s + x, 0) / xs.length;
	const v = xs.reduce((s, x) => s + (x - m) * (x - m), 0) / (xs.length - 1);
	const sd = Math.sqrt(v);
	return Number.isFinite(sd) && sd > 1e-12
		? m / (sd / Math.sqrt(xs.length))
		: null;
}

export function deflatedSharpeRatio(
	returns: readonly number[],
	trials = CUMULATIVE_TRIALS,
): {
	readonly dsr: number | null;
	readonly sr: number | null;
	readonly sr0: number | null;
	readonly skew: number | null;
	readonly kurt: number | null;
} {
	const n = returns.length;
	if (n < 5) return { dsr: null, sr: null, sr0: null, skew: null, kurt: null };
	const m = returns.reduce((s, x) => s + x, 0) / n;
	const sd = Math.sqrt(
		returns.reduce((s, x) => s + (x - m) * (x - m), 0) / (n - 1),
	);
	if (!Number.isFinite(sd) || sd <= 1e-12) {
		return { dsr: m > 0 ? 1 : 0, sr: null, sr0: null, skew: 0, kurt: 3 };
	}
	let s3 = 0;
	let s4 = 0;
	for (const x of returns) {
		const z = (x - m) / sd;
		s3 += z * z * z;
		s4 += z * z * z * z;
	}
	const skew = s3 / n;
	const kurt = s4 / n;
	const sr = m / sd;
	const gamma = 0.5772156649015329;
	const nEff = Math.max(1, trials);
	const sr0 =
		nEff <= 1
			? 0
			: Math.sqrt(1 / n) *
				((1 - gamma) * normInv(1 - 1 / nEff) +
					gamma * normInv(1 - 1 / (nEff * Math.E)));
	const denomSq = Math.max(1e-9, 1 - skew * sr + ((kurt - 1) / 4) * sr * sr);
	const z = ((sr - sr0) * Math.sqrt(n - 1)) / Math.sqrt(denomSq);
	return {
		dsr: r4(normCdf(z)),
		sr: r4(sr),
		sr0: r4(sr0),
		skew: r2(skew),
		kurt: r2(kurt),
	};
}

export interface PboResult {
	readonly pbo: number | null;
	readonly nBlocks: number;
	readonly nCombos: number;
	readonly nStrategies: number;
	readonly medianOosLogit: number | null;
	readonly criterion: "tstat" | "mean";
}

function scoreHalfReturns(
	vals: readonly number[],
	mode: "tstat" | "mean",
): number {
	if (vals.length === 0) return 0;
	const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
	if (mode === "mean") return mean;
	if (vals.length < 2) return 0;
	const v =
		vals.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (vals.length - 1);
	const sd = Math.sqrt(v);
	if (!Number.isFinite(sd) || sd <= 1e-12) {
		return mean > 1e-12 ? 1e6 : mean < -1e-12 ? -1e6 : 0;
	}
	return mean / (sd / Math.sqrt(vals.length));
}

export function computeCscvPbo(
	eventReturnsByStrat: readonly (readonly number[])[],
	nBlocks = 8,
	opts: {
		readonly criterion?: "tstat" | "mean";
		readonly excludeZeroLossInIs?: boolean;
	} = {},
): PboResult {
	const criterion = opts.criterion ?? "tstat";
	const excludeZeroLossInIs = opts.excludeZeroLossInIs ?? true;
	const k = eventReturnsByStrat.length;
	const nEv = eventReturnsByStrat[0]?.length ?? 0;
	const s = nBlocks % 2 === 0 && nBlocks >= 4 ? nBlocks : 8;
	if (k < 2 || nEv < s) {
		return {
			pbo: null,
			nBlocks: s,
			nCombos: 0,
			nStrategies: k,
			medianOosLogit: null,
			criterion,
		};
	}
	const blocks: number[][][] = Array.from({ length: k }, () => []);
	const blkMean: number[][] = Array.from({ length: k }, () =>
		new Array<number>(s).fill(0),
	);
	for (let b = 0; b < s; b += 1) {
		const lo = Math.floor((b * nEv) / s);
		const hi = Math.floor(((b + 1) * nEv) / s);
		const cnt = Math.max(1, hi - lo);
		for (let i = 0; i < k; i += 1) {
			const slice = (eventReturnsByStrat[i] as readonly number[]).slice(lo, hi);
			(blocks[i] as number[][]).push(slice);
			let sum = 0;
			for (const v of slice) sum += v;
			(blkMean[i] as number[])[b] = sum / cnt;
		}
	}
	const half = s / 2;
	const logits: number[] = [];
	const choose = (start: number, picked: number[]) => {
		if (picked.length === half) {
			const inIs = new Set(picked);
			const isScores = new Array<number>(k).fill(0);
			const oosScores = new Array<number>(k).fill(0);
			const hasLossIs = new Array<boolean>(k).fill(false);
			for (let i = 0; i < k; i += 1) {
				if (criterion === "mean") {
					const row = blkMean[i] as number[];
					let sIs = 0;
					let sOos = 0;
					for (let b = 0; b < s; b += 1) {
						if (inIs.has(b)) sIs += row[b] ?? 0;
						else sOos += row[b] ?? 0;
					}
					isScores[i] = sIs / half;
					oosScores[i] = sOos / half;
					hasLossIs[i] = (blocks[i] as number[][]).some(
						(sl, b) => inIs.has(b) && sl.some((v) => v < 0),
					);
				} else {
					const isVals: number[] = [];
					const oosVals: number[] = [];
					const stratBlocks = blocks[i] as number[][];
					for (let b = 0; b < s; b += 1) {
						const sl = stratBlocks[b] as number[];
						if (inIs.has(b)) {
							for (const v of sl) {
								isVals.push(v);
								if (v < 0) hasLossIs[i] = true;
							}
						} else {
							for (const v of sl) oosVals.push(v);
						}
					}
					isScores[i] = scoreHalfReturns(isVals, "tstat");
					oosScores[i] = scoreHalfReturns(oosVals, "tstat");
				}
			}
			const useLossFilter = excludeZeroLossInIs && hasLossIs.some(Boolean);
			let bestK = -1;
			let bestIs = Number.NEGATIVE_INFINITY;
			for (let i = 0; i < k; i += 1) {
				if (useLossFilter && !hasLossIs[i]) continue;
				const sc = isScores[i] ?? Number.NEGATIVE_INFINITY;
				if (sc > bestIs) {
					bestIs = sc;
					bestK = i;
				}
			}
			if (bestK < 0) bestK = 0;
			const chosenOos = oosScores[bestK] ?? 0;
			let less = 0;
			let eq = 0;
			for (let i = 0; i < k; i += 1) {
				const sc = oosScores[i] ?? 0;
				if (sc < chosenOos) less += 1;
				else if (sc === chosenOos) eq += 1;
			}
			const rankFrac = Math.max(
				1e-4,
				Math.min(1 - 1e-4, (less + 0.5 * eq) / k),
			);
			logits.push(logit(rankFrac));
			return;
		}
		for (let i = start; i <= s - (half - picked.length); i += 1) {
			picked.push(i);
			choose(i + 1, picked);
			picked.pop();
		}
	};
	choose(0, []);
	const overfit = logits.filter((l) => l <= 0).length;
	const med = quantile(logits, 0.5);
	return {
		pbo: logits.length > 0 ? r4(overfit / logits.length) : null,
		nBlocks: s,
		nCombos: logits.length,
		nStrategies: k,
		medianOosLogit: med !== null ? r4(med) : null,
		criterion,
	};
}

export interface LogitCalParams {
	readonly a: number;
	readonly b: number;
}

export function priceLogitCalibrated(p: number, cal: LogitCalParams): number {
	return clampProb(sigmoid(cal.a + cal.b * logit(p)));
}

function softplus(z: number): number {
	return z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z));
}

export function fitLogitCalOnDev(
	pairs: readonly { readonly p: number; readonly y: 0 | 1 }[],
	l2 = 0.01,
): LogitCalParams {
	if (pairs.length < 25) return { a: 0, b: 1 };
	const n = pairs.length;
	const xs = pairs.map((pt) => logit(pt.p));
	const ys = pairs.map((pt) => pt.y);
	const clampA = (v: number) => Math.max(-2, Math.min(2, v));
	const clampB = (v: number) => Math.max(0.25, Math.min(2.0, v));
	const lossOf = (ca: number, cb: number): number => {
		let sum = 0;
		for (let i = 0; i < n; i += 1) {
			const z = ca + cb * (xs[i] as number);
			sum += softplus(z) - (ys[i] as number) * z;
		}
		return sum / n + 0.5 * l2 * (ca * ca + (cb - 1) * (cb - 1));
	};
	let a = 0;
	let b = 1;
	for (let iter = 0; iter < 30; iter += 1) {
		let ga = 0;
		let gb = 0;
		let haa = 0;
		let hab = 0;
		let hbb = 0;
		for (let i = 0; i < n; i += 1) {
			const x = xs[i] as number;
			const y = ys[i] as number;
			const pr = sigmoid(a + b * x);
			const err = pr - y;
			const w = Math.max(1e-9, pr * (1 - pr));
			ga += err;
			gb += err * x;
			haa += w;
			hab += w * x;
			hbb += w * x * x;
		}
		ga = ga / n + l2 * a;
		gb = gb / n + l2 * (b - 1);
		haa = haa / n + l2;
		hab /= n;
		hbb = hbb / n + l2;
		const det = haa * hbb - hab * hab;
		if (!Number.isFinite(det) || det <= 1e-12) break;
		const da = (hbb * ga - hab * gb) / det;
		const db = (-hab * ga + haa * gb) / det;
		if (!Number.isFinite(da) || !Number.isFinite(db)) break;
		const curLoss = lossOf(a, b);
		let accepted = false;
		let nextA = a;
		let nextB = b;
		for (let ls = 0; ls <= 10; ls += 1) {
			const alpha = 0.5 ** ls;
			const candA = clampA(a - alpha * da);
			const candB = clampB(b - alpha * db);
			const candLoss = lossOf(candA, candB);
			if (Number.isFinite(candLoss) && candLoss <= curLoss + 1e-12) {
				nextA = candA;
				nextB = candB;
				accepted = true;
				break;
			}
		}
		if (!accepted) break;
		const step = Math.max(Math.abs(nextA - a), Math.abs(nextB - b));
		a = nextA;
		b = nextB;
		if (step < 1e-8) break;
	}
	return { a: r4(a), b: r4(b) };
}

// ---------------------------------------------------------------------------
// Data API v2 types, Trap #13 accounting, family/asset/regime classifiers
// ---------------------------------------------------------------------------

export interface UserPnlPoint {
	readonly t?: number;
	readonly timestamp?: number;
	readonly p?: number;
	readonly pnl?: number;
	readonly position_pnl?: number;
	readonly realized_pnl?: number;
	readonly unrealized_pnl?: number;
	readonly economic_pnl?: number;
	readonly wallet_income?: number;
	readonly maker_rebate?: number;
	readonly taker_rebate?: number;
	readonly reward_income?: number;
	readonly yield_income?: number;
	readonly referral_income?: number;
	readonly fees_refunded?: number;
}
export interface PositionRowV2 {
	readonly token_id: string;
	readonly condition_id: string;
	readonly current_size?: number;
	readonly total_size?: number;
	readonly avg_price?: number;
	readonly entry_cost_usdc?: number;
	readonly entry_fees_usdc?: number;
	readonly total_cost_usdc?: number;
	readonly current_price?: number;
	readonly realized_pnl?: number;
	readonly percent_realized_pnl?: number | null;
	readonly unrealized_pnl?: number;
	readonly status: string;
	readonly redeemable?: boolean;
	readonly title?: string;
	readonly slug?: string;
	readonly event_id?: string;
	readonly event_slug?: string;
	readonly event_title?: string;
	readonly outcome?: string;
	readonly end_date?: string;
	readonly last_event_at?: string | number;
	readonly timestamp?: number;
}
export interface TradeRowV2 {
	readonly transaction_hash?: string;
	readonly proxy_wallet?: string;
	readonly condition_id?: string;
	readonly token_id?: string;
	readonly side?: string;
	readonly size?: number;
	readonly price?: number;
	readonly timestamp?: number;
}
interface PaginatedV2<T> {
	readonly data?: T[];
	readonly pagination?: { readonly next_cursor?: string | null };
	readonly next_cursor?: string | null;
}

export interface ClassifiedPosition {
	readonly tokenId: string;
	readonly conditionId: string;
	readonly eventId: string;
	readonly status: "CLOSED" | "REDEEMABLE" | "OPEN";
	readonly family: Go1000Family;
	readonly cadence: Go1000Cadence;
	readonly asset: Go1000Asset;
	readonly priceBand: FinePriceBand;
	readonly feeDateRegime: FeeDateRegime;
	readonly title: string;
	readonly slug: string;
	readonly eventSlug: string;
	readonly eventTsSec: number;
	readonly avgPrice: number;
	readonly shares: number;
	readonly notionalUsd: number;
	readonly recordedEntryFeeUsd: number;
	readonly economicPnlUsd: number;
	readonly settlePrice: number;
	readonly won: boolean | null;
}

export interface Trap13Accumulator {
	makerCount: number;
	takerCount: number;
	makerShares: number;
	takerShares: number;
	makerNotional: number;
	takerNotional: number;
}

export function emptyTrap13(): Trap13Accumulator {
	return {
		makerCount: 0,
		takerCount: 0,
		makerShares: 0,
		takerShares: 0,
		makerNotional: 0,
		takerNotional: 0,
	};
}

export function mergeTrap13(
	dst: Trap13Accumulator,
	src: Trap13Accumulator,
): void {
	dst.makerCount += src.makerCount;
	dst.takerCount += src.takerCount;
	dst.makerShares += src.makerShares;
	dst.takerShares += src.takerShares;
	dst.makerNotional += src.makerNotional;
	dst.takerNotional += src.takerNotional;
}

export function finalizeTrap13(acc: Trap13Accumulator) {
	return {
		makerCount: acc.makerCount,
		takerCount: acc.takerCount,
		makerCountPct: pct(acc.makerCount, acc.makerCount + acc.takerCount),
		makerShares: r2(acc.makerShares),
		takerShares: r2(acc.takerShares),
		makerSharePct: pct(acc.makerShares, acc.makerShares + acc.takerShares),
		makerNotionalUsd: r2(acc.makerNotional),
		takerNotionalUsd: r2(acc.takerNotional),
		makerNotionalPct: pct(
			acc.makerNotional,
			acc.makerNotional + acc.takerNotional,
		),
	};
}

export function extractNextCursor<T>(
	res: PaginatedV2<T> | null,
): string | null {
	const c = res?.pagination?.next_cursor ?? res?.next_cursor;
	return typeof c === "string" && c.trim().length > 0 ? c.trim() : null;
}

function toTsSec(v: unknown): number {
	const n = Number(v);
	if (Number.isFinite(n) && n > 0) {
		return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
	}
	if (typeof v === "string" && v.length >= 10) {
		const ms = Date.parse(v);
		if (Number.isFinite(ms)) return Math.floor(ms / 1000);
	}
	return 0;
}

function toTsMs(v: unknown): number {
	const n = Number(v);
	if (Number.isFinite(n) && n > 0) {
		return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000);
	}
	if (typeof v === "string" && v.length >= 10) {
		const ms = Date.parse(v);
		if (Number.isFinite(ms)) return Math.floor(ms);
	}
	return 0;
}

const parsePosTsSec = (r: PositionRowV2): number =>
	toTsSec(r.timestamp) || toTsSec(r.last_event_at) || toTsSec(r.end_date) || 0;

function parseTitleTimeSpanMinutes(title: string): number | null {
	const m =
		/\b(\d{1,2}):(\d{2})\s*(am|pm)\s*[-–]\s*(\d{1,2}):(\d{2})\s*(am|pm)\b/i.exec(
			title,
		);
	if (!m) return null;
	const toMin = (hh: string, mm: string, ap: string): number => {
		let h = Number(hh) % 12;
		if (ap.toLowerCase() === "pm") h += 12;
		return h * 60 + Number(mm);
	};
	const t1 = toMin(m[1] as string, m[2] as string, m[3] as string);
	const t2 = toMin(m[4] as string, m[5] as string, m[6] as string);
	const diff = (t2 - t1 + 1440) % 1440;
	return diff > 0 ? diff : null;
}

const CRYPTO_WORD_RE =
	/\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|ripple|dogecoin|doge|bnb|crypto|cardano|ada|sui|avalanche|avax|hyperliquid|hype|chainlink|link|litecoin|ltc|zcash|zec|ethena|ena|uniswap|uni|tron|trx|toncoin|ton|aave|pepe|shib|stellar|xlm|polkadot|dot|arbitrum|arb|optimism|op)\b/i;

export function classifyGo1000Cadence(row: {
	readonly title?: string;
	readonly slug?: string;
	readonly event_slug?: string;
	readonly event_title?: string;
}): Go1000Cadence {
	const title = String(row.title ?? "");
	const text =
		`${title} ${row.slug ?? ""} ${row.event_slug ?? ""} ${row.event_title ?? ""}`.toLowerCase();
	if (/\b(5m|5-minute|5 min)\b/.test(text) || /-5m-/.test(text)) return "5m";
	if (/\b(15m|15-minute|15 min)\b/.test(text) || /-15m-/.test(text)) {
		return "15m";
	}
	const spanMin = parseTitleTimeSpanMinutes(title);
	if (spanMin === 5) return "5m";
	if (spanMin === 15) return "15m";
	if (spanMin === 60) return "1h";
	if (spanMin === 240) return "4h";
	if (/\b(4h|4-hour|4 hour)\b/.test(text) || /-4h-/.test(text)) return "4h";
	if (
		/\b(1h|1-hour|1 hour|hourly)\b/.test(text) ||
		/-1h-/.test(text) ||
		/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc|pt|pst|pdt)?\b/i.test(
			`${title} ${row.event_title ?? ""}`,
		) ||
		/-\d{1,2}(?:am|pm)-et\b/i.test(`${row.slug ?? ""} ${row.event_slug ?? ""}`)
	) {
		return "1h";
	}
	if (/\b(weekly|this week)\b/.test(text)) return "weekly";
	if (
		/\b(monthly|in (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*)\b/.test(
			text,
		)
	) {
		return "monthly";
	}
	if (
		/\b(daily|today|tomorrow|on (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2})\b/.test(
			text,
		)
	) {
		return "daily";
	}
	return "other";
}

export function classifyGo1000Family(row: {
	readonly title?: string;
	readonly slug?: string;
	readonly event_slug?: string;
	readonly event_title?: string;
}): Go1000Family {
	const title = String(row.title ?? "");
	const slug = String(row.slug ?? "");
	const evSlug = String(row.event_slug ?? "");
	const evTitle = String(row.event_title ?? "");
	const text = `${title} ${slug} ${evSlug} ${evTitle}`.toLowerCase();
	const titleLow = title.toLowerCase();
	if (!CRYPTO_WORD_RE.test(text)) return "non_crypto";
	if (/\b(up or down|up-or-down|updown)\b/.test(text)) {
		const cad = classifyGo1000Cadence(row);
		if (cad === "5m" || cad === "15m") return "updown_5m15m";
		if (cad === "1h") return "updown_1h";
		return "updown_4h1d";
	}
	if (
		/\b(reach|hit|dip to|dip below|touch|drop to|drop below|fall to|fall below|crash to|plunge to|pump to|all[\s-]time high|ath)\b/.test(
			titleLow,
		) ||
		/\b(what price will .* hit|hit-on-|dip-to-|reach-)\b/.test(text)
	) {
		return "barrier";
	}
	if (
		/\b(between|range)\b/.test(titleLow) ||
		/\$[\d,]+(?:\.\d+)?\s*[–-]\s*\$?[\d,]+/.test(title) ||
		/\b\d+k?\s*-\s*\d+k?\b/.test(titleLow)
	) {
		return "bucket";
	}
	if (/\b(above|below|greater than|less than|over|under)\b/.test(text)) {
		const hasHour =
			/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc|pt|pst|pdt)?\b/i.test(
				`${title} ${evTitle}`,
			) || /-\d{1,2}(?:am|pm)-et\b/i.test(`${slug} ${evSlug}`);
		return hasHour ? "hourly_above" : "daily_above";
	}
	return "crypto_other";
}

export function classifyGo1000Asset(row: {
	readonly title?: string;
	readonly slug?: string;
	readonly event_slug?: string;
	readonly event_title?: string;
}): Go1000Asset {
	const text =
		`${row.title ?? ""} ${row.event_title ?? ""} ${row.slug ?? ""} ${row.event_slug ?? ""}`.toLowerCase();
	if (/\b(bitcoin cash|bch)\b/.test(text)) return "OTHER";
	const hits: Go1000Asset[] = [];
	if (/\b(bitcoin|btc)\b/.test(text)) hits.push("BTC");
	if (/\b(ethereum|eth)\b/.test(text)) hits.push("ETH");
	if (/\b(solana|sol)\b/.test(text)) hits.push("SOL");
	if (/\b(xrp|ripple)\b/.test(text)) hits.push("XRP");
	return hits.length === 1 ? (hits[0] as Go1000Asset) : "OTHER";
}

export function classifyFinePriceBand(price: number): FinePriceBand {
	if (!Number.isFinite(price) || price < 0.05) return "lt_0.05";
	if (price < 0.2) return "0.05_0.20";
	if (price < 0.5) return "0.20_0.50";
	if (price < 0.85) return "0.50_0.85";
	if (price < 0.95) return "0.85_0.95";
	if (price <= 0.995) return "0.95_0.995";
	return "gt_0.995";
}

export function classifyFeeDateRegime(tsSec: number): FeeDateRegime {
	if (!Number.isFinite(tsSec) || tsSec <= 0) return "unknown";
	if (tsSec < FEE_REGIME_NOV20_SEC) return "pre_2026_11_20";
	if (tsSec < FEE_REGIME_DEC09_SEC) return "2026_11_20_to_12_08";
	return "post_2026_12_09";
}

export function fdKeyForPosition(p: {
	readonly family: Go1000Family;
	readonly asset: Go1000Asset;
	readonly cadence: Go1000Cadence;
}): string {
	return `${p.family}:${p.asset}:${p.cadence}`;
}

export function defaultFdForKey(
	family: Go1000Family,
	asset: Go1000Asset,
	cadence: Go1000Cadence,
): VenueFeeDescriptor {
	if (family === "non_crypto") return { rate: 0, exponent: 1, takerOnly: true };
	if (
		family === "updown_5m15m" &&
		asset === "BTC" &&
		(cadence === "5m" || cadence === "15m")
	) {
		return LIVE_CRYPTO_5M15M_FD;
	}
	return LIVE_CRYPTO_FD;
}

export function parseClobFeeResponse(
	info: {
		readonly fd?: {
			readonly r?: number;
			readonly e?: number;
			readonly to?: boolean;
		} | null;
	} | null,
): {
	readonly fd: VenueFeeDescriptor;
	readonly basis: "live_clob_fd" | "live_clob_fd_null_zero";
} | null {
	if (info === null) return null;
	if (!("fd" in info)) return null;
	const fd = info.fd;
	if (fd === null) {
		return {
			fd: { rate: 0, exponent: 1, takerOnly: true },
			basis: "live_clob_fd_null_zero",
		};
	}
	if (fd && typeof fd.r === "number" && Number.isFinite(fd.r)) {
		return {
			fd: {
				rate: fd.r,
				exponent: typeof fd.e === "number" && Number.isFinite(fd.e) ? fd.e : 1,
				takerOnly: fd.to !== false,
			},
			basis: "live_clob_fd",
		};
	}
	return null;
}

function decodeJsonStrArray(v: unknown): unknown[] | null {
	if (Array.isArray(v)) return v;
	if (typeof v !== "string") return null;
	try {
		const p: unknown = JSON.parse(v);
		return Array.isArray(p) ? p : null;
	} catch {
		return null;
	}
}

export function parseGammaOutcomeSettlePrices(market: {
	readonly conditionId?: string;
	readonly closed?: boolean | null;
	readonly clobTokenIds?: readonly string[] | string | null;
	readonly outcomePrices?: readonly (string | number)[] | string | null;
	readonly resolutionStatus?: string | null;
}): Record<string, number> | null {
	if (market.closed !== true) return null;
	if (
		market.resolutionStatus != null &&
		market.resolutionStatus !== "resolved"
	) {
		return null;
	}
	const tokens = decodeJsonStrArray(market.clobTokenIds);
	const prices = decodeJsonStrArray(market.outcomePrices);
	if (
		!tokens ||
		!prices ||
		tokens.length === 0 ||
		tokens.length !== prices.length
	) {
		return null;
	}
	const out: Record<string, number> = {};
	let sum = 0;
	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i];
		const ent = prices[i];
		if (typeof ent === "string" ? ent.trim() === "" : typeof ent !== "number") {
			return null;
		}
		const px = Number(ent);
		if (typeof tok !== "string" || tok === "") return null;
		if (!Number.isFinite(px) || px < 0 || px > 1) return null;
		out[tok] = px;
		sum += px;
	}
	if (Math.abs(sum - 1) > 0.001) return null;
	return out;
}

export function classifyGo1000Position(
	row: PositionRowV2,
	gammaSettlePrice: number | null = null,
): ClassifiedPosition | null {
	if (!row.token_id || !row.condition_id) return null;
	const conditionId = row.condition_id.toLowerCase();
	const rawSt = String(row.status ?? "").toUpperCase();
	const status: "CLOSED" | "REDEEMABLE" | "OPEN" =
		rawSt === "CLOSED"
			? "CLOSED"
			: rawSt === "REDEEMABLE" || row.redeemable === true
				? "REDEEMABLE"
				: "OPEN";
	const avgPrice = num(row.avg_price);
	const totalSize = num(row.total_size);
	const currentSize = num(row.current_size);
	const hasCp =
		row.current_price !== null &&
		row.current_price !== undefined &&
		Number.isFinite(Number(row.current_price));
	const currentPrice = hasCp ? Number(row.current_price) : 0;
	const entryCost = num(row.entry_cost_usdc);
	const totalCost = num(row.total_cost_usdc);
	const entryFees = num(row.entry_fees_usdc);
	const hasGamma =
		gammaSettlePrice !== null &&
		gammaSettlePrice !== undefined &&
		Number.isFinite(gammaSettlePrice) &&
		gammaSettlePrice >= 0 &&
		gammaSettlePrice <= 1;

	let shares = 0;
	let notionalUsd = 0;
	let economicPnlUsd = 0;
	let settlePrice = 0;
	let won: boolean | null = null;
	if (status === "CLOSED") {
		shares = totalSize > 0 ? totalSize : currentSize;
		const realized = num(row.realized_pnl);
		const pctReal = row.percent_realized_pnl;
		let ratioCost: number | null = null;
		if (
			typeof pctReal === "number" &&
			Number.isFinite(pctReal) &&
			Math.abs(pctReal) >= 10
		) {
			const rc = (100 * realized) / pctReal;
			if (Number.isFinite(rc) && rc > 0) ratioCost = rc;
		}
		notionalUsd =
			ratioCost !== null
				? ratioCost
				: shares > 0
					? (avgPrice + 0.00005) * shares
					: entryCost > 0
						? entryCost
						: 0;
		economicPnlUsd = realized;
		if (hasGamma) {
			settlePrice = gammaSettlePrice as number;
			won = settlePrice >= 0.99 ? true : settlePrice <= 0.01 ? false : null;
		} else if (hasCp && currentPrice >= 0.99) {
			won = true;
			settlePrice = 1;
		} else if (hasCp && currentPrice <= 0.01) {
			won = false;
			settlePrice = 0;
		} else if (hasCp && Math.abs(currentPrice - 0.5) <= 0.02) {
			won = null;
			settlePrice = 0.5;
		} else if (
			shares > 0 &&
			Math.abs((realized + notionalUsd) / shares - 0.5) <= 0.03
		) {
			won = null;
			settlePrice = 0.5;
		} else {
			settlePrice = hasCp ? currentPrice : 0;
		}
	} else {
		shares = currentSize > 0 ? currentSize : totalSize;
		notionalUsd =
			entryCost > 0 ? entryCost : totalCost > 0 ? totalCost : shares * avgPrice;
		if (status === "REDEEMABLE") {
			if (hasGamma) {
				settlePrice = gammaSettlePrice as number;
				won = settlePrice >= 0.99 ? true : settlePrice <= 0.01 ? false : null;
			} else if (hasCp && currentPrice >= 0.99) {
				won = true;
				settlePrice = 1;
			} else if (hasCp && currentPrice <= 0.01) {
				won = false;
				settlePrice = 0;
			} else if (hasCp && Math.abs(currentPrice - 0.5) <= 0.02) {
				settlePrice = 0.5;
			} else {
				settlePrice = hasCp ? currentPrice : 0;
			}
			economicPnlUsd =
				shares * settlePrice -
				(totalCost > 0 ? totalCost : entryCost + entryFees);
		} else {
			settlePrice = currentPrice;
			economicPnlUsd = num(row.unrealized_pnl) + num(row.realized_pnl);
		}
	}
	const tsSec = parsePosTsSec(row);
	return {
		tokenId: String(row.token_id),
		conditionId,
		eventId: String(row.event_id ?? row.event_slug ?? conditionId),
		status,
		family: classifyGo1000Family(row),
		cadence: classifyGo1000Cadence(row),
		asset: classifyGo1000Asset(row),
		priceBand: classifyFinePriceBand(avgPrice),
		feeDateRegime: classifyFeeDateRegime(tsSec),
		title: String(row.title ?? ""),
		slug: String(row.slug ?? ""),
		eventSlug: String(row.event_slug ?? ""),
		eventTsSec: tsSec,
		avgPrice,
		shares,
		notionalUsd,
		recordedEntryFeeUsd: entryFees,
		economicPnlUsd,
		settlePrice,
		won,
	};
}

export function computeUserPnlSummary(points: readonly UserPnlPoint[]) {
	const pts = points
		.map((pt) => ({
			t: toTsSec(pt.t ?? pt.timestamp),
			p: num(pt.position_pnl ?? pt.p ?? pt.pnl),
			raw: pt,
		}))
		.filter((pt) => pt.t > 0)
		.sort((a, b) => a.t - b.t);
	if (pts.length === 0) {
		return {
			totalPnlUsd: null as number | null,
			economicPnlUsd: null as number | null,
			realizedPnlUsd: null as number | null,
			unrealizedPnlUsd: null as number | null,
			walletIncomeUsd: null as number | null,
			makerRebateUsd: null as number | null,
			takerRebateUsd: null as number | null,
			rewardIncomeUsd: null as number | null,
			yieldIncomeUsd: null as number | null,
			referralIncomeUsd: null as number | null,
			feesRefundedUsd: null as number | null,
			totalRebatesUsd: null as number | null,
			rebatesOnlyUsd: null as number | null,
			rebateShareOfPnlPct: null as number | null,
			rebateShareOfPosPnlPct: null as number | null,
			rebatesOnlyShareOfPnlPct: null as number | null,
			startPnlUsd: null as number | null,
			endPnlUsd: null as number | null,
			days: 0,
			maxDrawdownUsd: null as number | null,
		};
	}
	let peak = Number.NEGATIVE_INFINITY;
	let maxDd = 0;
	for (const pt of pts) {
		if (pt.p > peak) peak = pt.p;
		const dd = peak - pt.p;
		if (dd > maxDd) maxDd = dd;
	}
	const first = pts[0] as { t: number; p: number; raw: UserPnlPoint };
	const last = pts[pts.length - 1] as {
		t: number;
		p: number;
		raw: UserPnlPoint;
	};
	const realized = num(last.raw.realized_pnl);
	const unrealized = num(last.raw.unrealized_pnl);
	const walletIncome = num(last.raw.wallet_income);
	const makerRebate = num(last.raw.maker_rebate);
	const takerRebate = num(last.raw.taker_rebate);
	const rewardIncome = num(last.raw.reward_income);
	const yieldIncome = num(last.raw.yield_income);
	const referralIncome = num(last.raw.referral_income);
	const feesRefunded = num(last.raw.fees_refunded);
	const rebatesOnly = makerRebate + takerRebate;
	const totalRebates = Math.max(
		walletIncome,
		makerRebate + takerRebate + rewardIncome + yieldIncome + referralIncome,
	);
	const economicPnl =
		last.raw.economic_pnl !== undefined &&
		Number.isFinite(Number(last.raw.economic_pnl))
			? num(last.raw.economic_pnl)
			: last.p + walletIncome;
	return {
		totalPnlUsd: r2(last.p),
		economicPnlUsd: r2(economicPnl),
		realizedPnlUsd: r2(realized),
		unrealizedPnlUsd: r2(unrealized),
		walletIncomeUsd: r2(walletIncome),
		makerRebateUsd: r2(makerRebate),
		takerRebateUsd: r2(takerRebate),
		rewardIncomeUsd: r2(rewardIncome),
		yieldIncomeUsd: r2(yieldIncome),
		referralIncomeUsd: r2(referralIncome),
		feesRefundedUsd: r2(feesRefunded),
		totalRebatesUsd: r2(totalRebates),
		rebatesOnlyUsd: r2(rebatesOnly),
		rebateShareOfPnlPct:
			economicPnl > 0 ? r2((totalRebates / economicPnl) * 100) : null,
		rebateShareOfPosPnlPct:
			last.p > 0 ? r2((totalRebates / last.p) * 100) : null,
		rebatesOnlyShareOfPnlPct:
			economicPnl > 0 ? r2((rebatesOnly / economicPnl) * 100) : null,
		startPnlUsd: r2(first.p),
		endPnlUsd: r2(last.p),
		days: r2((last.t - first.t) / 86_400),
		maxDrawdownUsd: r2(maxDd),
	};
}

const tradeMatchKey = (t: TradeRowV2): string =>
	`${String(t.transaction_hash ?? "").toLowerCase()}:${t.token_id ?? ""}:${String(t.side ?? "").toUpperCase()}:${r4(num(t.size))}:${r4(num(t.price))}`;

export function dedupeTradePages(
	pages: readonly (readonly TradeRowV2[])[],
): TradeRowV2[] {
	const rawByKey = new Map<string, TradeRowV2>();
	for (const page of pages) {
		const seenThisPage = new Map<string, number>();
		for (const r of page) {
			if (!r.token_id || !r.condition_id) continue;
			const cid = r.condition_id.toLowerCase();
			const baseKey = `${String(r.transaction_hash ?? "").toLowerCase()}:${String(r.proxy_wallet ?? "").toLowerCase()}:${r.token_id}:${String(r.side ?? "").toUpperCase()}:${r4(num(r.price))}:${r4(num(r.size))}:${toTsSec(r.timestamp)}`;
			const occ = seenThisPage.get(baseKey) ?? 0;
			seenThisPage.set(baseKey, occ + 1);
			rawByKey.set(`${baseKey}#${occ}`, { ...r, condition_id: cid });
		}
	}
	return [...rawByKey.values()];
}

export function dedupeTrades(rows: readonly TradeRowV2[]): TradeRowV2[] {
	return dedupeTradePages([rows]);
}

export function shouldAcceptTier2Backfill(
	ca: { readonly rows: readonly unknown[]; readonly truncated: boolean },
	ct: { readonly truncated: boolean },
): boolean {
	return !ca.truncated && !ct.truncated && ca.rows.length > 0;
}

export function aggregatePeerPerConditionTrap13(
	conds: readonly {
		readonly conditionId: string;
		readonly allPages: readonly (readonly TradeRowV2[])[];
		readonly allTruncated: boolean;
		readonly takerPages: readonly (readonly TradeRowV2[])[];
		readonly takerTruncated: boolean;
	}[],
) {
	const acc = emptyTrap13();
	let verifiedConds = 0;
	let attemptedConds = 0;
	let truncatedConds = 0;
	let verifiedTradesCount = 0;
	let midbandNotionalUsd = 0;
	let totalNotionalUsd = 0;
	for (const c of conds) {
		attemptedConds += 1;
		if (c.allTruncated || c.takerTruncated) {
			truncatedConds += 1;
			continue;
		}
		const allRows = dedupeTradePages(c.allPages);
		if (allRows.length === 0) continue;
		const takRows = dedupeTradePages(c.takerPages);
		const tMap = new Map<string, number>();
		for (const t of takRows) {
			const k = tradeMatchKey(t);
			tMap.set(k, (tMap.get(k) ?? 0) + 1);
		}
		let condCount = 0;
		for (const t of allRows) {
			const px = num(t.price);
			const sz = num(t.size);
			if (px <= 0 || sz <= 0) continue;
			const n = px * sz;
			totalNotionalUsd += n;
			if (px >= 0.2 && px <= 0.95) midbandNotionalUsd += n;
			const k = tradeMatchKey(t);
			const rem = tMap.get(k) ?? 0;
			if (rem > 0) {
				tMap.set(k, rem - 1);
				acc.takerCount += 1;
				acc.takerShares += sz;
				acc.takerNotional += n;
			} else {
				acc.makerCount += 1;
				acc.makerShares += sz;
				acc.makerNotional += n;
			}
			condCount += 1;
		}
		if (condCount > 0) {
			verifiedConds += 1;
			verifiedTradesCount += condCount;
		}
	}
	return {
		trap13: finalizeTrap13(acc),
		verifiedConds,
		attemptedConds,
		truncatedConds,
		verifiedTradesCount,
		makerRoleVerified: verifiedConds > 0,
		tradesTruncated: truncatedConds > 0 || verifiedConds === 0,
		makerRoleScope:
			verifiedConds > 0
				? ("per_condition_untruncated" as const)
				: ("unverified" as const),
		midbandNotionalUsd,
		totalNotionalUsd,
	};
}

export function resolveWalletFillRoleAndFee(inp: {
	readonly inTakerSet: boolean;
	readonly takerTruncated: boolean;
	readonly price: number;
	readonly fd: VenueFeeDescriptor;
}): {
	readonly role: "taker" | "maker" | "unverified";
	readonly feePerShare: number | null;
} {
	if (inp.inTakerSet) {
		return {
			role: "taker",
			feePerShare: computePolymarketPerShareFee(inp.price, inp.fd, "taker"),
		};
	}
	if (inp.takerTruncated) {
		return { role: "unverified", feePerShare: null };
	}
	return { role: "maker", feePerShare: 0 };
}

export function accumulateRestingCounterparties(inp: {
	readonly takerPrints: readonly MarketTradePrint[];
	readonly allPrints: readonly MarketTradePrint[];
	readonly takerComplete: boolean;
	readonly excludeWallet: string;
	readonly target: Map<string, { notional: number; count: number }>;
}): boolean {
	if (!inp.takerComplete) return false;
	const tCount = new Map<string, number>();
	for (const p of inp.takerPrints) {
		const k = `${p.txHash}:${p.wallet}:${p.tokenId}:${p.side}:${r4(p.rawPrice)}:${r4(p.rawSize)}`;
		tCount.set(k, (tCount.get(k) ?? 0) + 1);
	}
	for (const p of inp.allPrints) {
		const k = `${p.txHash}:${p.wallet}:${p.tokenId}:${p.side}:${r4(p.rawPrice)}:${r4(p.rawSize)}`;
		const rem = tCount.get(k) ?? 0;
		if (rem > 0) {
			tCount.set(k, rem - 1);
			continue;
		}
		if (!p.wallet || p.wallet === inp.excludeWallet) continue;
		if (p.rawPrice < 0.2 || p.rawPrice > 0.95) continue;
		const prev = inp.target.get(p.wallet) ?? {
			notional: 0,
			count: 0,
		};
		prev.notional += p.rawPrice * p.rawSize;
		prev.count += 1;
		inp.target.set(p.wallet, prev);
	}
	return true;
}

export function resolveOpeningStrikeFrom1mBars(
	m1: readonly Kline[],
	decisionStartMs: number,
): number | null {
	const idx = firstAtOrAfterIdx(m1, decisionStartMs, (b) => b.openMs);
	const atOrAfter = m1[idx];
	if (
		atOrAfter &&
		atOrAfter.openMs === decisionStartMs &&
		Number.isFinite(atOrAfter.open) &&
		atOrAfter.open > 0
	) {
		return atOrAfter.open;
	}
	const prev = idx > 0 ? m1[idx - 1] : undefined;
	if (
		prev &&
		prev.openMs === decisionStartMs - MIN_MS &&
		Number.isFinite(prev.close) &&
		prev.close > 0
	) {
		return prev.close;
	}
	if (
		atOrAfter &&
		Math.abs(atOrAfter.openMs - decisionStartMs) <= MIN_MS &&
		Number.isFinite(atOrAfter.open) &&
		atOrAfter.open > 0
	) {
		return atOrAfter.open;
	}
	return null;
}

export function computeDevStrictCutoffMs(
	markets: readonly Pick<
		BacktestMarket,
		"clusterId" | "decisionStartMs" | "endMs"
	>[],
	splitOfCluster: ReadonlyMap<string, "DEV" | "VAL" | "HOLDOUT">,
): number {
	const oosStarts = markets
		.filter((m) => {
			const sp = splitOfCluster.get(m.clusterId);
			return sp === "VAL" || sp === "HOLDOUT";
		})
		.map((m) => m.decisionStartMs);
	if (oosStarts.length > 0) {
		return Math.min(...oosStarts);
	}
	return Math.max(
		0,
		...markets
			.filter((m) => splitOfCluster.get(m.clusterId) === "DEV")
			.map((m) => m.endMs),
	);
}

export async function fetchPaginatedWallet<T>(
	baseUrl: string,
	paramsBase: Record<string, string>,
	maxPages: number,
	onErr: () => void,
	opts: HttpRequestOpts & { readonly minRemainMs?: number } = {},
): Promise<{
	readonly rows: T[];
	readonly pages: T[][];
	readonly truncated: boolean;
}> {
	const out: T[] = [];
	const pages: T[][] = [];
	const seen = new Set<string>();
	const nowFn = opts.nowFn ?? Date.now;
	const deadline = opts.deadlineMs ?? softDeadlineMs;
	const minRemainMs = opts.minRemainMs ?? 20_000;
	let cursor: string | null = null;
	let truncated = false;
	let done = false;
	for (let pg = 0; pg < maxPages; pg += 1) {
		if (deadline - nowFn() <= minRemainMs) {
			truncated = true;
			break;
		}
		const qs = new URLSearchParams({ ...paramsBase, limit: "1000" });
		if (cursor) qs.set("cursor", cursor);
		const res = await fetchJson<PaginatedV2<T>>(`${baseUrl}?${qs}`, onErr, {
			minGapMs: 70,
			maxConc: 4,
			maxRetries: 3,
			...opts,
		});
		if (res === null) {
			truncated = true;
			break;
		}
		const batch = Array.isArray(res.data) ? res.data : [];
		if (batch.length > 0) {
			pages.push(batch);
			out.push(...batch);
		}
		const next = extractNextCursor(res);
		if (!next || batch.length === 0) {
			done = true;
			break;
		}
		if (seen.has(next)) {
			truncated = true;
			break;
		}
		seen.add(next);
		cursor = next;
		if (pg === maxPages - 1) truncated = true;
	}
	if (!done) truncated = true;
	return { rows: out, pages, truncated };
}

export interface MarketTradePrint {
	readonly tsMs: number;
	readonly price: number;
	readonly size: number;
	readonly wallet: string;
	readonly side: string;
	readonly tokenId: string;
	readonly txHash: string;
	readonly rawPrice: number;
	readonly rawSize: number;
}

export function normalizeAndDedupeMarketTradePages(
	pages: readonly (readonly Record<string, unknown>[])[],
	yesTokenId: string,
): MarketTradePrint[] {
	const yesLower = yesTokenId.toLowerCase();
	const rawByKey = new Map<string, MarketTradePrint>();
	for (const rows of pages) {
		const seenThisPage = new Map<string, number>();
		for (const r of rows) {
			const tsMs = toTsMs(r.timestamp);
			const px = num(r.price);
			const sz = num(r.size);
			if (tsMs <= 0 || px <= 0 || px >= 1 || sz <= 0) continue;
			const tok = String(r.token_id ?? r.asset ?? "").toLowerCase();
			const os = String(r.outcome ?? "").toLowerCase();
			const ypx = tok
				? tok === yesLower
					? px
					: 1 - px
				: os === "yes" || os === "up"
					? px
					: os === "no" || os === "down"
						? 1 - px
						: null;
			if (ypx === null || ypx <= 0 || ypx >= 1) continue;
			const txHash = String(r.transaction_hash ?? "").toLowerCase();
			const wallet = String(r.proxy_wallet ?? "").toLowerCase();
			const side = String(r.side ?? "").toUpperCase();
			const baseKey = `${txHash}:${wallet}:${tok}:${side}:${r.price ?? ""}:${r.size ?? ""}:${Math.floor(tsMs / 1000)}`;
			const occ = seenThisPage.get(baseKey) ?? 0;
			seenThisPage.set(baseKey, occ + 1);
			rawByKey.set(`${baseKey}#${occ}`, {
				tsMs,
				price: ypx,
				size: sz,
				wallet,
				side,
				tokenId: tok,
				txHash,
				rawPrice: px,
				rawSize: sz,
			});
		}
	}
	const out = [...rawByKey.values()];
	out.sort((a, b) => a.tsMs - b.tsMs);
	return out;
}

// ---------------------------------------------------------------------------
// Kline utilities & Eastern Time DST parser
// ---------------------------------------------------------------------------

export interface Kline {
	readonly openMs: number;
	readonly open: number;
	readonly high: number;
	readonly low: number;
	readonly close: number;
	readonly closeMs: number;
}

function mergeWindows(
	windows: readonly { readonly s: number; readonly e: number }[],
	gapMs: number,
): Array<{ s: number; e: number }> {
	const sorted = [...windows]
		.filter((w) => Number.isFinite(w.s) && Number.isFinite(w.e) && w.e > w.s)
		.sort((a, b) => a.s - b.s);
	const out: Array<{ s: number; e: number }> = [];
	for (const w of sorted) {
		const prev = out[out.length - 1];
		if (prev && w.s <= prev.e + gapMs) {
			if (w.e > prev.e) prev.e = w.e;
		} else {
			out.push({ s: w.s, e: w.e });
		}
	}
	return out;
}

async function fetchBinanceKlinesRange(
	baseUrl: string,
	endpoint: string,
	symbol: "BTCUSDT" | "ETHUSDT",
	interval: "1s" | "1m" | "1h",
	startMs: number,
	endMs: number,
	onErr: () => void,
	opts: { readonly maxChunks?: number; readonly minRemainMs?: number } = {},
): Promise<Kline[]> {
	const stepMs =
		interval === "1s"
			? 1_000 * 1000
			: interval === "1m"
				? 1_000 * MIN_MS
				: 1_000 * HOUR_MS;
	const maxChunks = opts.maxChunks ?? 16;
	const chunks: Array<{ s: number; e: number }> = [];
	for (
		let c = Math.floor(startMs);
		c < endMs && chunks.length < maxChunks;
		c += stepMs
	) {
		chunks.push({ s: c, e: Math.min(Math.floor(endMs), c + stepMs - 1) });
	}
	const byOpen = new Map<number, Kline>();
	await mapPool(
		chunks,
		4,
		async (ch) => {
			const rows = await fetchJson<unknown[]>(
				`${baseUrl}${endpoint}?symbol=${symbol}&interval=${interval}&startTime=${ch.s}&endTime=${ch.e}&limit=1000`,
				onErr,
				{
					minGapMs: 65,
					maxConc: 4,
					maxRetries: 2,
					ignoreHttp400: interval === "1s",
				},
			);
			if (!Array.isArray(rows)) return;
			for (const raw of rows) {
				if (!Array.isArray(raw) || raw.length < 7) continue;
				const openMs = Number(raw[0]);
				const open = Number(raw[1]);
				const high = Number(raw[2]);
				const low = Number(raw[3]);
				const close = Number(raw[4]);
				const closeMs = Number(raw[6]);
				if (
					Number.isFinite(openMs) &&
					Number.isFinite(closeMs) &&
					Number.isFinite(open) &&
					Number.isFinite(close) &&
					open > 0 &&
					close > 0
				) {
					byOpen.set(openMs, { openMs, open, high, low, close, closeMs });
				}
			}
		},
		opts.minRemainMs ?? 20_000,
	);
	return [...byOpen.values()].sort((a, b) => a.openMs - b.openMs);
}

const MONTHS_FULL: Record<string, number> = {
	jan: 0,
	january: 0,
	feb: 1,
	february: 1,
	mar: 2,
	march: 2,
	apr: 3,
	april: 3,
	may: 4,
	jun: 5,
	june: 5,
	jul: 6,
	july: 6,
	aug: 7,
	august: 7,
	sep: 8,
	sept: 8,
	september: 8,
	oct: 9,
	october: 9,
	nov: 10,
	november: 10,
	dec: 11,
	december: 11,
};

function etWallToUtcMs(
	year: number,
	monthZero: number,
	day: number,
	hour24: number,
	minute: number,
): number {
	const fmt = new Intl.DateTimeFormat("en-US", {
		timeZone: "America/New_York",
		hour12: false,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
	const targetUtc = Date.UTC(year, monthZero, day, hour24, minute, 0);
	const guess = (offsetHours: number) => targetUtc + offsetHours * HOUR_MS;
	for (const off of [5, 4]) {
		const cand = guess(off);
		const parts = fmt.formatToParts(new Date(cand));
		const get = (t: string) =>
			Number(parts.find((p) => p.type === t)?.value ?? -1);
		const hRaw = get("hour");
		const hNorm = hRaw === 24 ? 0 : hRaw;
		if (
			get("year") === year &&
			get("month") - 1 === monthZero &&
			get("day") === day &&
			hNorm === hour24 &&
			get("minute") === minute
		) {
			return cand;
		}
	}
	return targetUtc + 5 * HOUR_MS;
}

export function parseUpdown1hTitleWindow(
	title: string,
	refEndMs: number,
): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly windowStartMs: number;
	readonly windowEndMs: number;
} | null {
	const low = title.toLowerCase();
	if (!/\b(up or down|updown)\b/.test(low)) return null;
	if (/\b(5m|15m|5-minute|15-minute|4h|4-hour)\b/.test(low)) return null;
	const hasBtc = /\b(bitcoin|btc)\b/.test(low);
	const hasEth = /\b(ethereum|eth)\b/.test(low);
	if (hasBtc === hasEth) return null;
	const symbol: "BTCUSDT" | "ETHUSDT" = hasBtc ? "BTCUSDT" : "ETHUSDT";

	const mRange =
		/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:,?\s*(\d{4}))?,?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*[-–]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(et|est|edt|utc)?\b/i.exec(
			title,
		);
	if (mRange) {
		const mon = MONTHS_FULL[(mRange[1] ?? "").toLowerCase()];
		if (mon === undefined) return null;
		const day = Number(mRange[2]);
		const refYear = Number.isFinite(refEndMs)
			? new Date(refEndMs).getUTCFullYear()
			: 2026;
		const year = mRange[3] ? Number(mRange[3]) : refYear;
		const to24 = (hh: string, ap: string) => {
			let h = Number(hh) % 12;
			if (ap.toLowerCase() === "pm") h += 12;
			return h;
		};
		const sh = to24(mRange[4] as string, mRange[6] as string);
		const sm = Number(mRange[5] ?? 0);
		const eh = to24(mRange[7] as string, mRange[9] as string);
		const em = Number(mRange[8] ?? 0);
		const tz = (mRange[10] ?? "ET").toUpperCase();
		const sMs =
			tz === "UTC"
				? Date.UTC(year, mon, day, sh, sm, 0)
				: etWallToUtcMs(year, mon, day, sh, sm);
		let eMs =
			tz === "UTC"
				? Date.UTC(year, mon, day, eh, em, 0)
				: etWallToUtcMs(year, mon, day, eh, em);
		if (eMs <= sMs) eMs += DAY_MS;
		const spanMin = (eMs - sMs) / MIN_MS;
		if (spanMin < 55 || spanMin > 65) return null;
		return { symbol, windowStartMs: sMs, windowEndMs: eMs };
	}

	const mSingle =
		/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:,?\s*(\d{4}))?,?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(et|est|edt|utc)?\b/i.exec(
			title,
		);
	if (mSingle) {
		const mon = MONTHS_FULL[(mSingle[1] ?? "").toLowerCase()];
		if (mon === undefined) return null;
		const day = Number(mSingle[2]);
		const refYear = Number.isFinite(refEndMs)
			? new Date(refEndMs).getUTCFullYear()
			: 2026;
		const year = mSingle[3] ? Number(mSingle[3]) : refYear;
		let sh = Number(mSingle[4]) % 12;
		if ((mSingle[6] ?? "").toLowerCase() === "pm") sh += 12;
		const sm = Number(mSingle[5] ?? 0);
		const tz = (mSingle[7] ?? "ET").toUpperCase();
		const sMs =
			tz === "UTC"
				? Date.UTC(year, mon, day, sh, sm, 0)
				: etWallToUtcMs(year, mon, day, sh, sm);
		return { symbol, windowStartMs: sMs, windowEndMs: sMs + HOUR_MS };
	}
	return null;
}

const EXCLUDED_NON_DIGITAL_ABOVE_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|outperform|vs\.?|reach|hit|dip|touch|up or down|updown|5m|15m|between|dominance|market\s+cap|fdv|etf)\b/i;
const DAILY_DIGITAL_EXPIRY_RE =
	/\b(bitcoin|btc|ethereum|eth)\b.*?\b(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+[a-z]+\s+\d{1,2}/i;
const DAILY_SHORT_DIGITAL_EXPIRY_RE =
	/\b(bitcoin|btc|ethereum|eth)\b.*?\b(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\??$/i;
const HOURLY_DIGITAL_EXPIRY_RE =
	/\b(bitcoin|btc|ethereum|eth)\b.*?\b(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+[a-z]+\s+\d{1,2}.*?\d{1,2}(?::\d{2})?\s*(?:am|pm)/i;

export function parseBtcEthDailyAboveTitle(title: string): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly strike: number;
	readonly direction: "above" | "below";
} | null {
	if (EXCLUDED_NON_DIGITAL_ABOVE_RE.test(title) || /%/.test(title)) return null;
	const clean = title.replace(/,/g, "");
	if (HOURLY_DIGITAL_EXPIRY_RE.test(clean)) return null;
	const m =
		DAILY_DIGITAL_EXPIRY_RE.exec(clean) ??
		DAILY_SHORT_DIGITAL_EXPIRY_RE.exec(clean);
	if (!m) return null;
	const asset = (m[1] ?? "").toLowerCase();
	const verb = (m[2] ?? "").toLowerCase();
	const rawVal = Number(m[3]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	return {
		symbol: asset.startsWith("eth") ? "ETHUSDT" : "BTCUSDT",
		strike: m[4] ? rawVal * 1000 : rawVal,
		direction: verb === "below" ? "below" : "above",
	};
}

function parseUsdToken(raw: string): number | null {
	const m = /^([\d,]+(?:\.\d+)?)([km])?$/i.exec(raw.trim());
	if (!m) return null;
	const base = Number((m[1] ?? "").replace(/,/g, ""));
	if (!Number.isFinite(base) || base <= 0) return null;
	const suf = (m[2] ?? "").toLowerCase();
	return suf === "m" ? base * 1e6 : suf === "k" ? base * 1e3 : base;
}

export interface ParsedForensicsContract {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly kind: "digital_above" | "digital_bucket" | "one_touch_barrier";
	readonly direction?: "above" | "below";
	readonly touchDir?: "up" | "down";
	readonly strike?: number;
	readonly lowStrike?: number;
	readonly highStrike?: number;
	readonly barrier?: number;
	readonly windowStartMs?: number;
}

export function parseForensicsContract(inp: {
	readonly title: string;
	readonly slug?: string;
	readonly eventTitle?: string;
	readonly eventSlug?: string;
	readonly endMs: number;
	readonly startMs?: number;
}): ParsedForensicsContract | null {
	const title = inp.title;
	const family = classifyGo1000Family({
		title,
		slug: inp.slug,
		event_title: inp.eventTitle,
		event_slug: inp.eventSlug,
	});
	const asset = classifyGo1000Asset({
		title,
		slug: inp.slug,
		event_title: inp.eventTitle,
		event_slug: inp.eventSlug,
	});
	if (asset !== "BTC" && asset !== "ETH") return null;
	const symbol: "BTCUSDT" | "ETHUSDT" = asset === "BTC" ? "BTCUSDT" : "ETHUSDT";

	if (family === "updown_1h") {
		const win = parseUpdown1hTitleWindow(title, inp.endMs);
		const ws = win?.windowStartMs ?? inp.startMs ?? inp.endMs - HOUR_MS;
		return {
			symbol,
			kind: "digital_above",
			direction: "above",
			windowStartMs: ws,
		};
	}
	if (family === "updown_5m15m" || family === "updown_4h1d") {
		const cad = classifyGo1000Cadence({
			title,
			slug: inp.slug,
			event_title: inp.eventTitle,
			event_slug: inp.eventSlug,
		});
		const dur =
			cad === "5m"
				? 5 * MIN_MS
				: cad === "15m"
					? 15 * MIN_MS
					: cad === "4h"
						? 4 * HOUR_MS
						: DAY_MS;
		return {
			symbol,
			kind: "digital_above",
			direction: "above",
			windowStartMs:
				inp.startMs && inp.startMs > 0 && inp.startMs < inp.endMs
					? inp.startMs
					: inp.endMs - dur,
		};
	}
	if (family === "daily_above" || family === "hourly_above") {
		const m =
			/\b(above|below|greater than|less than|over|under)\s+\$?([\d,]+(?:\.\d+)?[km]?)/i.exec(
				title,
			);
		const strike = m ? parseUsdToken(m[2] ?? "") : null;
		if (!strike) return null;
		const verb = (m?.[1] ?? "").toLowerCase();
		return {
			symbol,
			kind: "digital_above",
			direction:
				verb === "above" || verb === "over" || verb.startsWith("greater")
					? "above"
					: "below",
			strike,
		};
	}
	if (family === "barrier") {
		const m =
			/\b(reach|hit|dip to|dip below|drop to|drop below|fall to|fall below|crash to|plunge to|pump to|touch)\s+\$?([\d,]+(?:\.\d+)?[km]?)/i.exec(
				title,
			);
		const barrier = m ? parseUsdToken(m[2] ?? "") : null;
		if (!barrier) return null;
		const verb = (m?.[1] ?? "").toLowerCase();
		const isDown =
			verb.startsWith("dip") ||
			verb.startsWith("drop") ||
			verb.startsWith("fall") ||
			verb.startsWith("crash") ||
			verb.startsWith("plunge");
		return {
			symbol,
			kind: "one_touch_barrier",
			touchDir: isDown ? "down" : "up",
			barrier,
		};
	}
	if (family === "bucket") {
		const m =
			/\$?([\d,]+(?:\.\d+)?[km]?)(?:\s*[–-]\s*|\s+and\s+)\$?([\d,]+(?:\.\d+)?[km]?)/i.exec(
				title,
			);
		const lo = m ? parseUsdToken(m[1] ?? "") : null;
		const hi = m ? parseUsdToken(m[2] ?? "") : null;
		if (!lo || !hi || lo >= hi) return null;
		return {
			symbol,
			kind: "digital_bucket",
			lowStrike: lo,
			highStrike: hi,
		};
	}
	return null;
}

// ---------------------------------------------------------------------------
// Study 3 Forensics: 1s/1m Binance lead/lag, perp basis, causal p*, 5-term
// ---------------------------------------------------------------------------

export interface AnalyzedMidbandFill {
	readonly conditionId: string;
	readonly family: Go1000Family;
	readonly band: FinePriceBand;
	readonly stratum: "topMaterial" | "randomStratum";
	readonly fillTsMs: number;
	readonly sideYes: 1 | -1;
	readonly deltaSign: 1 | -1;
	readonly fillPriceYes: number;
	readonly shares: number;
	readonly notionalUsd: number;
	readonly spotSrc: "1s" | "1m" | "none";
	readonly spotPreBps: Record<string, number | null>;
	readonly spotPostBps: Record<string, number | null>;
	readonly peakMoveLeadSec: number | null;
	readonly peakMoveBps: number | null;
	readonly hadImpulse3Bps10s: boolean;
	readonly hadImpulse10Bps10s: boolean;
	readonly hadImpulse3Bps60s: boolean;
	readonly hadImpulse10Bps60s: boolean;
	readonly perpPre1mBps: number | null;
	readonly perpPost1mBps: number | null;
	readonly basisPre1mBps: number | null;
	readonly basisPost1mBps: number | null;
	readonly fvAtM60: number | null;
	readonly fvAtM10: number | null;
	readonly fvAt0: number | null;
	readonly fvAtP10: number | null;
	readonly fvAtP60: number | null;
	readonly fvAtP300: number | null;
	readonly mechanism: FillMechanismClass | null;
	readonly m10sTape: number | null;
	readonly m60sTape: number | null;
	readonly m300sTape: number | null;
	readonly m10sFv: number | null;
	readonly m60sFv: number | null;
	readonly m300sFv: number | null;
	readonly mSettle: number | null;
	readonly fiveTerm: FiveTermMarkout | null;
}

function evalContractPStarYes(inp: {
	readonly contract: ParsedForensicsContract;
	readonly strikeResolved: number | null;
	readonly spot: number;
	readonly spotObservedAtMs: number;
	readonly rv24: number;
	readonly rv7: number;
	readonly rvObservedAtMs: number;
	readonly expiryAtMs: number;
	readonly asOfMs: number;
	readonly diurnalMult: number;
}): number | null {
	const c = inp.contract;
	if (!Number.isFinite(inp.spot) || inp.spot <= 0) return null;
	if (inp.asOfMs >= inp.expiryAtMs) return null;
	const params = {
		...DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
		maxSpotAgeMs: 120_000,
		maxSigmaAgeMs: 2 * HOUR_MS,
	};
	const base = {
		spot: inp.spot,
		spotObservedAtMs: inp.spotObservedAtMs,
		sigmaShortAnn: Math.max(0.05, inp.rv24),
		sigmaLongAnn: Math.max(0.05, inp.rv7),
		sigmaObservedAtMs: inp.rvObservedAtMs,
		expiryAtMs: inp.expiryAtMs,
		asOfMs: inp.asOfMs,
		diurnalVarianceMultiplier: inp.diurnalMult,
	};
	if (c.kind === "digital_above") {
		const k = inp.strikeResolved ?? c.strike;
		if (!k || k <= 0) return null;
		const res = evaluateCryptoDistributionFairValue(
			{
				...base,
				contractKind: "digital_above",
				direction: c.direction ?? "above",
				strike: k,
			},
			params,
		);
		return res.ok ? res.pStar : null;
	}
	if (c.kind === "one_touch_barrier") {
		if (!c.barrier || !c.touchDir) return null;
		const res = evaluateCryptoDistributionFairValue(
			{
				...base,
				contractKind: "one_touch_barrier",
				touchDir: c.touchDir,
				barrier: c.barrier,
				barrierPricingMode: "reflection",
			},
			params,
		);
		return res.ok ? res.pStar : null;
	}
	if (!c.lowStrike || !c.highStrike) return null;
	const res = evaluateCryptoDistributionFairValue(
		{
			...base,
			contractKind: "digital_bucket",
			lowStrike: c.lowStrike,
			highStrike: c.highStrike,
		},
		params,
	);
	return res.ok ? res.pStar : null;
}

function getSpotAtOrBefore(
	bars: readonly Kline[],
	asOfMs: number,
	maxAgeMs: number,
): Kline | null {
	const idx = causalLastIdx(bars, asOfMs, (b) => b.closeMs);
	if (idx < 0) return null;
	const b = bars[idx] as Kline;
	if (asOfMs - b.closeMs > maxAgeMs) return null;
	return b;
}

function findTapePriceNear(
	prints: readonly MarketTradePrint[],
	targetMs: number,
	maxLagMs: number,
	mode: "before" | "after",
): number | null {
	if (mode === "before") {
		const idx = causalLastIdx(prints, targetMs, (p) => p.tsMs);
		if (idx < 0) return null;
		const p = prints[idx] as MarketTradePrint;
		return targetMs - p.tsMs <= maxLagMs ? p.price : null;
	}
	const idx = firstAtOrAfterIdx(prints, targetMs, (p) => p.tsMs);
	if (idx >= prints.length) return null;
	const p = prints[idx] as MarketTradePrint;
	return p.tsMs - targetMs <= maxLagMs ? p.price : null;
}

export function analyzeGo1000MidbandFill(inp: {
	readonly conditionId: string;
	readonly family: Go1000Family;
	readonly band: FinePriceBand;
	readonly stratum: "topMaterial" | "randomStratum";
	readonly fillTsMs: number;
	readonly sideYes: 1 | -1;
	readonly fillPriceYes: number;
	readonly shares: number;
	readonly notionalUsd: number;
	readonly feePerShare: number | null;
	readonly settleYes: number | null;
	readonly expiryAtMs: number;
	readonly contract: ParsedForensicsContract | null;
	readonly strikeResolved: number | null;
	readonly spot1s: readonly Kline[];
	readonly spot1m: readonly Kline[];
	readonly perp1m: readonly Kline[];
	readonly tapePrints: readonly MarketTradePrint[];
	readonly rv24: number | null;
	readonly rv7: number | null;
	readonly rvObservedAtMs: number;
	readonly diurnalMult: number;
}): AnalyzedMidbandFill {
	const t0 = inp.fillTsMs;
	const bar1s = getSpotAtOrBefore(inp.spot1s, t0, 15_000);
	const spotBars = bar1s ? inp.spot1s : inp.spot1m;
	const spotSrc: "1s" | "1m" | "none" = bar1s
		? "1s"
		: getSpotAtOrBefore(inp.spot1m, t0, 120_000)
			? "1m"
			: "none";
	const maxSpotAge = spotSrc === "1s" ? 15_000 : 120_000;
	const b0 =
		spotSrc === "none" ? null : getSpotAtOrBefore(spotBars, t0, maxSpotAge);

	const evalP = (tMs: number, spotOverride?: number): number | null => {
		if (!inp.contract || inp.rv24 === null || inp.rv7 === null) return null;
		if (inp.rvObservedAtMs > tMs) return null;
		const b =
			spotOverride === undefined
				? getSpotAtOrBefore(spotBars, tMs, maxSpotAge)
				: b0;
		const spot = spotOverride ?? b?.close;
		if (!b || !spot || spot <= 0) return null;
		return evalContractPStarYes({
			contract: inp.contract,
			strikeResolved: inp.strikeResolved,
			spot,
			spotObservedAtMs: b.closeMs,
			rv24: inp.rv24,
			rv7: inp.rv7,
			rvObservedAtMs: inp.rvObservedAtMs,
			expiryAtMs: inp.expiryAtMs,
			asOfMs: tMs,
			diurnalMult: inp.diurnalMult,
		});
	};

	let deltaSign: 1 | -1 = inp.sideYes;
	if (inp.contract && b0) {
		if (inp.contract.kind === "digital_above") {
			const yesDirSign = inp.contract.direction === "below" ? -1 : 1;
			deltaSign = (inp.sideYes * yesDirSign) as 1 | -1;
		} else if (inp.contract.kind === "one_touch_barrier") {
			const yesDirSign = inp.contract.touchDir === "down" ? -1 : 1;
			deltaSign = (inp.sideYes * yesDirSign) as 1 | -1;
		} else {
			const pUp = evalP(t0, b0.close * 1.0005);
			const pDn = evalP(t0, b0.close * 0.9995);
			if (pUp !== null && pDn !== null && Math.abs(pUp - pDn) > 1e-12) {
				deltaSign = (inp.sideYes * (pUp >= pDn ? 1 : -1)) as 1 | -1;
			}
		}
	}

	const spotPreBps: Record<string, number | null> = {};
	const spotPostBps: Record<string, number | null> = {};
	for (const sec of [60, 30, 10, 5, 1]) {
		const bp = b0
			? getSpotAtOrBefore(spotBars, t0 - sec * 1000, maxSpotAge)
			: null;
		spotPreBps[`pre${sec}s`] =
			b0 && bp && bp.close > 0
				? r2(((b0.close - bp.close) / bp.close) * 1e4 * deltaSign)
				: null;
	}
	for (const sec of [1, 5, 10, 60, 300]) {
		const ba = b0
			? getSpotAtOrBefore(spotBars, t0 + sec * 1000, maxSpotAge)
			: null;
		spotPostBps[`post${sec}s`] =
			b0 && ba && b0.close > 0
				? r2(((ba.close - b0.close) / b0.close) * 1e4 * deltaSign)
				: null;
	}

	let peakMoveLeadSec: number | null = null;
	let peakMoveBps: number | null = null;
	let hadImpulse3Bps10s = false;
	let hadImpulse10Bps10s = false;
	let hadImpulse3Bps60s = false;
	let hadImpulse10Bps60s = false;
	if (spotSrc !== "none" && spotBars.length > 1) {
		const loIdx = Math.max(
			1,
			firstAtOrAfterIdx(spotBars, t0 - 60_000, (b) => b.closeMs),
		);
		const hiIdx = causalLastIdx(spotBars, t0, (b) => b.closeMs);
		let bestAbs = 0;
		for (let i = loIdx; i <= hiIdx; i += 1) {
			const prev = spotBars[i - 1] as Kline;
			const cur = spotBars[i] as Kline;
			if (prev.close <= 0) continue;
			const move = ((cur.close - prev.close) / prev.close) * 1e4 * deltaSign;
			const leadSec = (t0 - cur.closeMs) / 1000;
			if (move >= 3) {
				hadImpulse3Bps60s = true;
				if (leadSec <= 10) hadImpulse3Bps10s = true;
			}
			if (move >= 10) {
				hadImpulse10Bps60s = true;
				if (leadSec <= 10) hadImpulse10Bps10s = true;
			}
			if (move >= 3 && Math.abs(move) > bestAbs) {
				bestAbs = Math.abs(move);
				peakMoveBps = r2(move);
				peakMoveLeadSec = r2(leadSec);
			}
		}
	}

	const p0 = getSpotAtOrBefore(inp.perp1m, t0, 120_000);
	const pPre = getSpotAtOrBefore(inp.perp1m, t0 - 60_000, 120_000);
	const pPost = getSpotAtOrBefore(inp.perp1m, t0 + 60_000, 120_000);
	const perpPre1mBps =
		p0 && pPre && pPre.close > 0
			? r2(((p0.close - pPre.close) / pPre.close) * 1e4 * deltaSign)
			: null;
	const perpPost1mBps =
		p0 && pPost && p0.close > 0
			? r2(((pPost.close - p0.close) / p0.close) * 1e4 * deltaSign)
			: null;
	const sPre1m = getSpotAtOrBefore(inp.spot1m, t0 - 60_000, 120_000);
	const s01m = getSpotAtOrBefore(inp.spot1m, t0, 120_000);
	const sPost1m = getSpotAtOrBefore(inp.spot1m, t0 + 60_000, 120_000);
	const spotPre1mBps =
		s01m && sPre1m && sPre1m.close > 0
			? ((s01m.close - sPre1m.close) / sPre1m.close) * 1e4 * deltaSign
			: null;
	const spotPost1mBps =
		s01m && sPost1m && s01m.close > 0
			? ((sPost1m.close - s01m.close) / s01m.close) * 1e4 * deltaSign
			: null;
	const basisPre1mBps =
		perpPre1mBps !== null && spotPre1mBps !== null
			? r2(perpPre1mBps - spotPre1mBps)
			: null;
	const basisPost1mBps =
		perpPost1mBps !== null && spotPost1mBps !== null
			? r2(perpPost1mBps - spotPost1mBps)
			: null;

	const pM60 = evalP(t0 - 60_000);
	const pM10 = evalP(t0 - 10_000);
	const pZero = evalP(t0);
	const pP10 = evalP(t0 + 10_000);
	const pP60 = evalP(t0 + 60_000);
	const pP300 = evalP(t0 + 300_000);
	const edgeOf = (p: number | null): number | null =>
		p === null ? null : r4(inp.sideYes * (p - inp.fillPriceYes));
	const fvAtM60 = edgeOf(pM60);
	const fvAtM10 = edgeOf(pM10);
	const fvAt0 = edgeOf(pZero);
	const fvAtP10 = edgeOf(pP10);
	const fvAtP60 = edgeOf(pP60);
	const fvAtP300 = edgeOf(pP300);

	let mechanism: FillMechanismClass | null = null;
	if (fvAt0 !== null) {
		if (fvAt0 >= 0.005 && (fvAtM10 === null || fvAtM10 < 0.005)) {
			mechanism = "FAST_LATENCY_SNIPE_10S";
		} else if (fvAt0 >= 0.005 && (fvAtM60 === null || fvAtM60 < 0.005)) {
			mechanism = "MEDIUM_STALE_BOOK_60S";
		} else if (fvAt0 >= 0.005) {
			mechanism = "PREEXISTING_FV_EDGE";
		} else {
			mechanism = "NEGATIVE_FV_AT_FILL";
		}
	}

	const tape10 = findTapePriceNear(
		inp.tapePrints,
		t0 + 10_000,
		60_000,
		"after",
	);
	const tape60 = findTapePriceNear(
		inp.tapePrints,
		t0 + 60_000,
		120_000,
		"after",
	);
	const tape300 = findTapePriceNear(
		inp.tapePrints,
		t0 + 300_000,
		300_000,
		"after",
	);
	const m10sTape =
		tape10 !== null ? r4(inp.sideYes * (tape10 - inp.fillPriceYes)) : null;
	const m60sTape =
		tape60 !== null ? r4(inp.sideYes * (tape60 - inp.fillPriceYes)) : null;
	const m300sTape =
		tape300 !== null ? r4(inp.sideYes * (tape300 - inp.fillPriceYes)) : null;
	const m10sFv = fvAtP10;
	const m60sFv = fvAtP60;
	const m300sFv = fvAtP300;
	const mSettle =
		inp.settleYes !== null && inp.feePerShare !== null
			? r4(inp.sideYes * (inp.settleYes - inp.fillPriceYes) - inp.feePerShare)
			: null;

	let fiveTerm: FiveTermMarkout | null = null;
	if (inp.settleYes !== null && inp.feePerShare !== null) {
		const midDec =
			findTapePriceNear(inp.tapePrints, t0 - 1, 180_000, "before") ??
			inp.fillPriceYes;
		const mid60 = tape60 ?? pP60 ?? inp.fillPriceYes;
		fiveTerm = computeFiveTermMarkout({
			side: inp.sideYes,
			midAtDecision: midDec,
			fillPrice: inp.fillPriceYes,
			midAt60s: mid60,
			settlementOutcome: inp.settleYes,
			feePerShare: inp.feePerShare,
		});
	}

	return {
		conditionId: inp.conditionId,
		family: inp.family,
		band: inp.band,
		stratum: inp.stratum,
		fillTsMs: t0,
		sideYes: inp.sideYes,
		deltaSign,
		fillPriceYes: r4(inp.fillPriceYes),
		shares: r4(inp.shares),
		notionalUsd: r2(inp.notionalUsd),
		spotSrc,
		spotPreBps,
		spotPostBps,
		peakMoveLeadSec,
		peakMoveBps,
		hadImpulse3Bps10s,
		hadImpulse10Bps10s,
		hadImpulse3Bps60s,
		hadImpulse10Bps60s,
		perpPre1mBps,
		perpPost1mBps,
		basisPre1mBps,
		basisPost1mBps,
		fvAtM60,
		fvAtM10,
		fvAt0,
		fvAtP10,
		fvAtP60,
		fvAtP300,
		mechanism,
		m10sTape,
		m60sTape,
		m300sTape,
		m10sFv,
		m60sFv,
		m300sFv,
		mSettle,
		fiveTerm,
	};
}

export function aggregateForensicsFills(
	fills: readonly AnalyzedMidbandFill[],
	label: string,
) {
	const byCond = new Map<string, AnalyzedMidbandFill[]>();
	for (const f of fills) {
		const list = byCond.get(f.conditionId);
		if (list) list.push(f);
		else byCond.set(f.conditionId, [f]);
	}
	const condMean = (pick: (f: AnalyzedMidbandFill) => number | null) => {
		const vals: number[] = [];
		for (const list of byCond.values()) {
			const m = meanNonNull(list.map(pick));
			if (m !== null) vals.push(m);
		}
		const avg = meanNonNull(vals);
		const t = calcT(vals);
		return {
			nCond: vals.length,
			mean: avg !== null ? r4(avg) : null,
			tStat: t !== null ? r2(t) : null,
		};
	};
	const leads = fills
		.map((f) => f.peakMoveLeadSec)
		.filter((v): v is number => v !== null);
	const mechCounts: Record<FillMechanismClass, number> = {
		FAST_LATENCY_SNIPE_10S: 0,
		MEDIUM_STALE_BOOK_60S: 0,
		PREEXISTING_FV_EDGE: 0,
		NEGATIVE_FV_AT_FILL: 0,
	};
	let mechTotal = 0;
	let maxIdErr = 0;
	const t1s: number[] = [];
	const t3s: number[] = [];
	const t4s: number[] = [];
	const t5s: number[] = [];
	for (const f of fills) {
		if (f.mechanism) {
			mechCounts[f.mechanism] += 1;
			mechTotal += 1;
		}
		if (f.fiveTerm) {
			if (f.fiveTerm.identityError > maxIdErr) {
				maxIdErr = f.fiveTerm.identityError;
			}
			t1s.push(f.fiveTerm.t1HalfSpread);
			t3s.push(f.fiveTerm.t3InstantToxicity);
			t4s.push(f.fiveTerm.t4MacroDrift);
			t5s.push(f.fiveTerm.t5FeesSlip);
		}
	}
	const spot1sCount = fills.filter((f) => f.spotSrc === "1s").length;
	const spot1mCount = fills.filter((f) => f.spotSrc === "1m").length;
	return {
		label,
		nFills: fills.length,
		nCond: byCond.size,
		spot1sCoveragePct: pct(spot1sCount, fills.length),
		spot1mFallbackPct: pct(spot1mCount, fills.length),
		spotPreBps: Object.fromEntries(
			["pre60s", "pre30s", "pre10s", "pre5s", "pre1s"].map((k) => [
				k,
				optR2(meanNonNull(fills.map((f) => f.spotPreBps[k] ?? null))),
			]),
		),
		spotPostBps: Object.fromEntries(
			["post1s", "post5s", "post10s", "post60s", "post300s"].map((k) => [
				k,
				optR2(meanNonNull(fills.map((f) => f.spotPostBps[k] ?? null))),
			]),
		),
		leadSec: {
			nWithImpulse: leads.length,
			p10: optR2(quantile(leads, 0.1)),
			p25: optR2(quantile(leads, 0.25)),
			p50: optR2(quantile(leads, 0.5)),
			p75: optR2(quantile(leads, 0.75)),
			p90: optR2(quantile(leads, 0.9)),
		},
		impulseFracs: {
			imp3Bps10sPct: pct(
				fills.filter((f) => f.hadImpulse3Bps10s).length,
				fills.length,
			),
			imp10Bps10sPct: pct(
				fills.filter((f) => f.hadImpulse10Bps10s).length,
				fills.length,
			),
			imp3Bps60sPct: pct(
				fills.filter((f) => f.hadImpulse3Bps60s).length,
				fills.length,
			),
			imp10Bps60sPct: pct(
				fills.filter((f) => f.hadImpulse10Bps60s).length,
				fills.length,
			),
		},
		perpBasisBps: {
			perpPre1m: optR2(meanNonNull(fills.map((f) => f.perpPre1mBps))),
			perpPost1m: optR2(meanNonNull(fills.map((f) => f.perpPost1mBps))),
			basisPre1m: optR2(meanNonNull(fills.map((f) => f.basisPre1mBps))),
			basisPost1m: optR2(meanNonNull(fills.map((f) => f.basisPost1mBps))),
		},
		fvEdgeMean: {
			m60s: optR4(meanNonNull(fills.map((f) => f.fvAtM60))),
			m10s: optR4(meanNonNull(fills.map((f) => f.fvAtM10))),
			at0: optR4(meanNonNull(fills.map((f) => f.fvAt0))),
			p10s: optR4(meanNonNull(fills.map((f) => f.fvAtP10))),
			p60s: optR4(meanNonNull(fills.map((f) => f.fvAtP60))),
			p300s: optR4(meanNonNull(fills.map((f) => f.fvAtP300))),
		},
		mechanism: {
			nClassified: mechTotal,
			counts: mechCounts,
			pcts: {
				FAST_LATENCY_SNIPE_10S: pct(
					mechCounts.FAST_LATENCY_SNIPE_10S,
					mechTotal,
				),
				MEDIUM_STALE_BOOK_60S: pct(mechCounts.MEDIUM_STALE_BOOK_60S, mechTotal),
				PREEXISTING_FV_EDGE: pct(mechCounts.PREEXISTING_FV_EDGE, mechTotal),
				NEGATIVE_FV_AT_FILL: pct(mechCounts.NEGATIVE_FV_AT_FILL, mechTotal),
			},
		},
		eventClusteredMarkouts: {
			m10sTape: condMean((f) => f.m10sTape),
			m60sTape: condMean((f) => f.m60sTape),
			m300sTape: condMean((f) => f.m300sTape),
			m10sFv: condMean((f) => f.m10sFv),
			m60sFv: condMean((f) => f.m60sFv),
			m300sFv: condMean((f) => f.m300sFv),
			mSettle: condMean((f) => f.mSettle),
		},
		fiveTermPerShare: {
			t1HalfSpread:
				meanNonNull(t1s) !== null ? r4(meanNonNull(t1s) as number) : null,
			t2Incentives: 0,
			t3InstantToxicity:
				meanNonNull(t3s) !== null ? r4(meanNonNull(t3s) as number) : null,
			t4MacroDrift:
				meanNonNull(t4s) !== null ? r4(meanNonNull(t4s) as number) : null,
			t5FeesSlip:
				meanNonNull(t5s) !== null ? r4(meanNonNull(t5s) as number) : null,
			maxIdentityErr: r6(maxIdErr),
		},
	};
}

export function classifyPeerWallet(inp: {
	readonly wallet: string;
	readonly pnlUsd: number | null;
	readonly makerNotionalPct: number | null;
	readonly midbandSharePct: number | null;
	readonly rebateShareOfPnlPct: number | null;
	readonly makerRoleVerified?: boolean;
}): PeerClass {
	if (inp.pnlUsd === null) return "UNPROVEN_PEER";
	if (inp.pnlUsd <= 0) return "LOSING_COUNTERPARTY";
	if (inp.rebateShareOfPnlPct !== null && inp.rebateShareOfPnlPct >= 50) {
		return "REBATE_DEPENDENT";
	}
	if (inp.makerRoleVerified === false || inp.makerNotionalPct === null) {
		return "UNPROVEN_PEER";
	}
	if (inp.makerNotionalPct < 70) {
		return "NET_TAKER_DISGUISED";
	}
	if (inp.midbandSharePct !== null && inp.midbandSharePct >= 40) {
		return "CLEAN_MIDBAND_MAKER_PEER";
	}
	return "BARRIER_OR_THIN_MAKER";
}

// ---------------------------------------------------------------------------
// Study 3 Backtest: Maker vs Taker (PAPER ONLY) causal simulators + 16 arms
// ---------------------------------------------------------------------------

export type MidbandFamily = "daily_above" | "updown_1h";
export type BacktestArmSide = "maker" | "taker_paper";

export interface BacktestMarket {
	readonly conditionId: string;
	readonly eventId: string;
	readonly clusterId: string;
	readonly family: MidbandFamily;
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly direction: "above" | "below";
	readonly strike: number;
	readonly yesTokenId: string;
	readonly decisionStartMs: number;
	readonly endMs: number;
	readonly tickSize: number;
	readonly fd: VenueFeeDescriptor;
	readonly outcome: 0 | 1;
	readonly prints: readonly MarketTradePrint[];
}

export interface MidbandArmDef {
	readonly id: string;
	readonly kind: BacktestArmSide;
	readonly familyFilter: "both" | MidbandFamily;
	readonly minEdge: number;
	readonly useCal: boolean;
	readonly minImpulseBps: number;
}

export const MIDBAND_ARMS: readonly MidbandArmDef[] = Object.freeze([
	{
		id: "A0_mkr_base_e2",
		kind: "maker",
		familyFilter: "both",
		minEdge: 0.02,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A1_mkr_e4",
		kind: "maker",
		familyFilter: "both",
		minEdge: 0.04,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A2_mkr_e6",
		kind: "maker",
		familyFilter: "both",
		minEdge: 0.06,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A3_mkr_cal_e4",
		kind: "maker",
		familyFilter: "both",
		minEdge: 0.04,
		useCal: true,
		minImpulseBps: 0,
	},
	{
		id: "A4_mkr_daily_e3",
		kind: "maker",
		familyFilter: "daily_above",
		minEdge: 0.03,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A5_mkr_daily_e5",
		kind: "maker",
		familyFilter: "daily_above",
		minEdge: 0.05,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A6_mkr_1h_e3",
		kind: "maker",
		familyFilter: "updown_1h",
		minEdge: 0.03,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A7_mkr_1h_e5",
		kind: "maker",
		familyFilter: "updown_1h",
		minEdge: 0.05,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A8_tkr_base_e2",
		kind: "taker_paper",
		familyFilter: "both",
		minEdge: 0.02,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A9_tkr_e4",
		kind: "taker_paper",
		familyFilter: "both",
		minEdge: 0.04,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A10_tkr_imp5_e2",
		kind: "taker_paper",
		familyFilter: "both",
		minEdge: 0.02,
		useCal: false,
		minImpulseBps: 5,
	},
	{
		id: "A11_tkr_imp10_e2",
		kind: "taker_paper",
		familyFilter: "both",
		minEdge: 0.02,
		useCal: false,
		minImpulseBps: 10,
	},
	{
		id: "A12_tkr_daily_e3",
		kind: "taker_paper",
		familyFilter: "daily_above",
		minEdge: 0.03,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A13_tkr_daily_imp10",
		kind: "taker_paper",
		familyFilter: "daily_above",
		minEdge: 0.03,
		useCal: false,
		minImpulseBps: 10,
	},
	{
		id: "A14_tkr_1h_e3",
		kind: "taker_paper",
		familyFilter: "updown_1h",
		minEdge: 0.03,
		useCal: false,
		minImpulseBps: 0,
	},
	{
		id: "A15_tkr_1h_imp10",
		kind: "taker_paper",
		familyFilter: "updown_1h",
		minEdge: 0.03,
		useCal: false,
		minImpulseBps: 10,
	},
]);

export interface SimulatedMidbandTrade {
	readonly conditionId: string;
	readonly clusterId: string;
	readonly family: MidbandFamily;
	readonly kind: BacktestArmSide;
	readonly sideYes: 1 | -1;
	readonly fillTsMs: number;
	readonly fillPriceYes: number;
	readonly notionalUsd: number;
	readonly shares: number;
	readonly feePerShare: number;
	readonly pnlUsd: number;
	readonly returnOnNotional: number;
	readonly outcome: 0 | 1;
	readonly fiveTerm: FiveTermMarkout;
}

export function floorToTick(price: number, tickSize: number): number {
	const t = tickSize > 0 ? tickSize : 0.01;
	const n = Math.floor((price + 1e-12) / t) * t;
	return Math.max(t, Math.min(1 - t, r6(n)));
}

export function simulateMidbandMakerReprice(inp: {
	readonly market: BacktestMarket;
	readonly bars1m: readonly Kline[];
	readonly priceYesAt: (
		tMs: number,
		spot: number,
		spotObsMs: number,
	) => number | null;
	readonly minEdge: number;
	readonly notionalUsd: number;
	readonly latencyMs?: number;
	readonly queueShares?: number;
	readonly tickOverride?: number;
}): SimulatedMidbandTrade | null {
	const m = inp.market;
	const tick = inp.tickOverride ?? m.tickSize;
	const latencyMs = inp.latencyMs ?? 5_000;
	const queueReq = inp.queueShares ?? 0;
	const loBar = firstAtOrAfterIdx(
		inp.bars1m,
		m.decisionStartMs,
		(b) => b.closeMs,
	);
	const hiBar = causalLastIdx(inp.bars1m, m.endMs - MIN_MS, (b) => b.closeMs);
	if (loBar < 0 || hiBar < loBar) return null;

	const prints = m.prints;
	let cumYesAtOrBelow = 0;
	let cumNoAtOrBelow = 0;
	let lastYesQuote: number | null = null;
	let lastNoQuote: number | null = null;

	for (let bi = loBar; bi <= hiBar; bi += 1) {
		const b = inp.bars1m[bi] as Kline;
		const pStar = inp.priceYesAt(b.closeMs, b.close, b.closeMs);
		if (pStar === null) continue;
		const rawBidYes = pStar - inp.minEdge;
		const rawBidNo = 1 - pStar - inp.minEdge;
		const bidYes =
			rawBidYes >= 0.2 && rawBidYes <= 0.95
				? floorToTick(rawBidYes, tick)
				: null;
		const bidNo =
			rawBidNo >= 0.2 && rawBidNo <= 0.95 ? floorToTick(rawBidNo, tick) : null;
		if (bidYes !== lastYesQuote) {
			cumYesAtOrBelow = 0;
			lastYesQuote = bidYes;
		}
		if (bidNo !== lastNoQuote) {
			cumNoAtOrBelow = 0;
			lastNoQuote = bidNo;
		}
		if (bidYes === null && bidNo === null) continue;

		const liveFrom = b.closeMs + latencyMs;
		const nextBar = inp.bars1m[bi + 1];
		const liveUntil = Math.min(
			m.endMs,
			nextBar ? nextBar.closeMs + latencyMs : b.closeMs + MIN_MS + latencyMs,
		);
		const pStart = firstAtOrAfterIdx(prints, liveFrom, (p) => p.tsMs);
		for (let pi = pStart; pi < prints.length; pi += 1) {
			const pr = prints[pi] as MarketTradePrint;
			if (pr.tsMs >= liveUntil) break;
			if (bidYes !== null) {
				const hit = queueReq > 0 ? pr.price <= bidYes : pr.price < bidYes;
				if (hit) {
					cumYesAtOrBelow += pr.size;
					if (queueReq === 0 || cumYesAtOrBelow >= queueReq) {
						const shares = inp.notionalUsd / bidYes;
						const pnlUsd = shares * (m.outcome - bidYes);
						const midDec =
							findTapePriceNear(prints, b.closeMs, 300_000, "before") ?? pStar;
						const mid60 =
							findTapePriceNear(prints, pr.tsMs + 60_000, 180_000, "after") ??
							bidYes;
						return {
							conditionId: m.conditionId,
							clusterId: m.clusterId,
							family: m.family,
							kind: "maker",
							sideYes: 1,
							fillTsMs: pr.tsMs,
							fillPriceYes: bidYes,
							notionalUsd: inp.notionalUsd,
							shares,
							feePerShare: 0,
							pnlUsd,
							returnOnNotional: pnlUsd / inp.notionalUsd,
							outcome: m.outcome,
							fiveTerm: computeFiveTermMarkout({
								side: 1,
								midAtDecision: midDec,
								fillPrice: bidYes,
								midAt60s: mid60,
								settlementOutcome: m.outcome,
								feePerShare: 0,
							}),
						};
					}
				}
			}
			if (bidNo !== null) {
				const askYesEq = 1 - bidNo;
				const hit = queueReq > 0 ? pr.price >= askYesEq : pr.price > askYesEq;
				if (hit) {
					cumNoAtOrBelow += pr.size;
					if (queueReq === 0 || cumNoAtOrBelow >= queueReq) {
						const shares = inp.notionalUsd / bidNo;
						const pnlUsd = shares * (1 - m.outcome - bidNo);
						const midDec =
							findTapePriceNear(prints, b.closeMs, 300_000, "before") ?? pStar;
						const mid60 =
							findTapePriceNear(prints, pr.tsMs + 60_000, 180_000, "after") ??
							askYesEq;
						return {
							conditionId: m.conditionId,
							clusterId: m.clusterId,
							family: m.family,
							kind: "maker",
							sideYes: -1,
							fillTsMs: pr.tsMs,
							fillPriceYes: askYesEq,
							notionalUsd: inp.notionalUsd,
							shares,
							feePerShare: 0,
							pnlUsd,
							returnOnNotional: pnlUsd / inp.notionalUsd,
							outcome: m.outcome,
							fiveTerm: computeFiveTermMarkout({
								side: -1,
								midAtDecision: midDec,
								fillPrice: askYesEq,
								midAt60s: mid60,
								settlementOutcome: m.outcome,
								feePerShare: 0,
							}),
						};
					}
				}
			}
		}
	}
	return null;
}

export function simulateMidbandTakerCross(inp: {
	readonly market: BacktestMarket;
	readonly bars1m: readonly Kline[];
	readonly priceYesAt: (
		tMs: number,
		spot: number,
		spotObsMs: number,
	) => number | null;
	readonly minEdge: number;
	readonly minImpulseBps: number;
	readonly notionalUsd: number;
	readonly halfSpread?: number;
	readonly latencyMs?: number;
}): SimulatedMidbandTrade | null {
	const m = inp.market;
	const hs = inp.halfSpread ?? 0.005;
	const latencyMs = inp.latencyMs ?? 5_000;
	const maxTapeAgeMs = m.family === "updown_1h" ? 180_000 : 300_000;
	const loBar = firstAtOrAfterIdx(
		inp.bars1m,
		m.decisionStartMs,
		(b) => b.closeMs,
	);
	const hiBar = causalLastIdx(inp.bars1m, m.endMs - MIN_MS, (b) => b.closeMs);
	if (loBar < 0 || hiBar < loBar) return null;

	const prints = m.prints;
	for (let bi = loBar; bi <= hiBar; bi += 1) {
		const b = inp.bars1m[bi] as Kline;
		const prevB = bi > 0 ? (inp.bars1m[bi - 1] as Kline) : null;
		const barMoveBps =
			prevB && prevB.close > 0
				? (Math.abs(b.close - prevB.close) / prevB.close) * 1e4
				: 0;
		if (inp.minImpulseBps > 0 && barMoveBps < inp.minImpulseBps) continue;

		const refYes = findTapePriceNear(prints, b.closeMs, maxTapeAgeMs, "before");
		if (refYes === null) continue;
		const pStar = inp.priceYesAt(b.closeMs, b.close, b.closeMs);
		if (pStar === null) continue;

		const buyYesPx = clampProb(refYes + hs);
		const buyNoPx = clampProb(1 - refYes + hs);
		const feeYes = computePolymarketPerShareFee(buyYesPx, m.fd, "taker");
		const feeNo = computePolymarketPerShareFee(buyNoPx, m.fd, "taker");
		const edgeYes =
			buyYesPx >= 0.2 && buyYesPx <= 0.95 ? pStar - buyYesPx - feeYes : -99;
		const edgeNo =
			buyNoPx >= 0.2 && buyNoPx <= 0.95 ? 1 - pStar - buyNoPx - feeNo : -99;
		if (edgeYes < inp.minEdge && edgeNo < inp.minEdge) continue;

		const sideYes: 1 | -1 = edgeYes >= edgeNo ? 1 : -1;
		const tArrive = b.closeMs + latencyMs;
		const pIdx = firstAtOrAfterIdx(prints, tArrive, (p) => p.tsMs);
		if (pIdx >= prints.length) continue;
		const firstPrint = prints[pIdx] as MarketTradePrint;
		if (firstPrint.tsMs > tArrive + 120_000 || firstPrint.tsMs >= m.endMs) {
			continue;
		}
		if (sideYes === 1) {
			const limitYes = pStar - feeYes - inp.minEdge;
			if (firstPrint.price > limitYes) continue;
			const execYes = Math.max(firstPrint.price, buyYesPx);
			if (execYes < 0.2 || execYes > 0.95) continue;
			const feePs = computePolymarketPerShareFee(execYes, m.fd, "taker");
			const shares = inp.notionalUsd / (execYes + feePs);
			const pnlUsd = shares * (m.outcome - execYes - feePs);
			const mid60 =
				findTapePriceNear(prints, firstPrint.tsMs + 60_000, 180_000, "after") ??
				execYes;
			return {
				conditionId: m.conditionId,
				clusterId: m.clusterId,
				family: m.family,
				kind: "taker_paper",
				sideYes: 1,
				fillTsMs: firstPrint.tsMs,
				fillPriceYes: execYes,
				notionalUsd: inp.notionalUsd,
				shares,
				feePerShare: feePs,
				pnlUsd,
				returnOnNotional: pnlUsd / inp.notionalUsd,
				outcome: m.outcome,
				fiveTerm: computeFiveTermMarkout({
					side: 1,
					midAtDecision: refYes,
					fillPrice: execYes,
					midAt60s: mid60,
					settlementOutcome: m.outcome,
					feePerShare: feePs,
				}),
			};
		}
		const limitNo = 1 - pStar - feeNo - inp.minEdge;
		const firstNoPx = 1 - firstPrint.price;
		if (firstNoPx > limitNo) continue;
		const execNo = Math.max(firstNoPx, buyNoPx);
		if (execNo < 0.2 || execNo > 0.95) continue;
		const execYesEq = 1 - execNo;
		const feePs = computePolymarketPerShareFee(execNo, m.fd, "taker");
		const shares = inp.notionalUsd / (execNo + feePs);
		const pnlUsd = shares * (1 - m.outcome - execNo - feePs);
		const mid60 =
			findTapePriceNear(prints, firstPrint.tsMs + 60_000, 180_000, "after") ??
			execYesEq;
		return {
			conditionId: m.conditionId,
			clusterId: m.clusterId,
			family: m.family,
			kind: "taker_paper",
			sideYes: -1,
			fillTsMs: firstPrint.tsMs,
			fillPriceYes: execYesEq,
			notionalUsd: inp.notionalUsd,
			shares,
			feePerShare: feePs,
			pnlUsd,
			returnOnNotional: pnlUsd / inp.notionalUsd,
			outcome: m.outcome,
			fiveTerm: computeFiveTermMarkout({
				side: -1,
				midAtDecision: refYes,
				fillPrice: execYesEq,
				midAt60s: mid60,
				settlementOutcome: m.outcome,
				feePerShare: feePs,
			}),
		};
	}
	return null;
}

export interface ArmStats {
	readonly armId: string;
	readonly kind: BacktestArmSide;
	readonly label: string;
	readonly nTrades: number;
	readonly nEvents: number;
	readonly nLossEvents: number;
	readonly tailCensored: boolean;
	readonly netPnlUsd: number;
	readonly meanEventPnlUsd: number | null;
	readonly roiPct: number | null;
	readonly exBest3Usd: number | null;
	readonly exBest5Usd: number | null;
	readonly h1NetPnlUsd: number;
	readonly h2NetPnlUsd: number;
	readonly tStat: number | null;
	readonly tBonfCum91: number | null;
	readonly passesTBonf: boolean;
	readonly dsr: number | null;
	readonly totalFeesUsd: number;
	readonly fiveTermPerShare: {
		readonly t1HalfSpread: number | null;
		readonly t2Incentives: 0;
		readonly t3InstantToxicity: number | null;
		readonly t4MacroDrift: number | null;
		readonly t5FeesSlip: number | null;
		readonly maxIdentityErr: number;
	};
	readonly clusterPnls: readonly {
		readonly clusterId: string;
		readonly pnl: number;
	}[];
}

export function computeArmStats(
	arm: MidbandArmDef,
	trades: readonly SimulatedMidbandTrade[],
	allClusterIdsOrdered: readonly string[],
	trials = CUMULATIVE_TRIALS,
): ArmStats {
	const byCluster = new Map<string, number>();
	let totalNotional = 0;
	let totalFeesUsd = 0;
	let maxIdErr = 0;
	const t1s: number[] = [];
	const t3s: number[] = [];
	const t4s: number[] = [];
	const t5s: number[] = [];
	for (const tr of trades) {
		byCluster.set(tr.clusterId, (byCluster.get(tr.clusterId) ?? 0) + tr.pnlUsd);
		totalNotional += tr.notionalUsd;
		totalFeesUsd += tr.shares * tr.feePerShare;
		t1s.push(tr.fiveTerm.t1HalfSpread);
		t3s.push(tr.fiveTerm.t3InstantToxicity);
		t4s.push(tr.fiveTerm.t4MacroDrift);
		t5s.push(tr.fiveTerm.t5FeesSlip);
		if (tr.fiveTerm.identityError > maxIdErr) {
			maxIdErr = tr.fiveTerm.identityError;
		}
	}
	const ordered = allClusterIdsOrdered
		.filter((cid) => byCluster.has(cid))
		.map((clusterId) => ({ clusterId, pnl: byCluster.get(clusterId) ?? 0 }));
	const evPnls = ordered.map((x) => x.pnl);
	const net = evPnls.reduce((s, x) => s + x, 0);
	const nEvents = evPnls.length;
	const nLossEvents = evPnls.filter((v) => v < 0).length;
	const sortedDesc = [...evPnls].sort((a, b) => b - a);
	const exBest3 =
		nEvents > 3 ? r2(sortedDesc.slice(3).reduce((s, x) => s + x, 0)) : null;
	const exBest5 =
		nEvents > 5 ? r2(sortedDesc.slice(5).reduce((s, x) => s + x, 0)) : null;
	const half = Math.floor(nEvents / 2);
	const h1 = evPnls.slice(0, half).reduce((s, x) => s + x, 0);
	const h2 = evPnls.slice(half).reduce((s, x) => s + x, 0);
	const tStat = calcT(evPnls);
	const tBonf =
		nEvents >= 2 ? studentTBonfThreshold(nEvents - 1, trials) : null;
	const passesTBonf = tStat !== null && tBonf !== null ? tStat >= tBonf : false;
	const dsrRes = deflatedSharpeRatio(evPnls, trials);
	return {
		armId: arm.id,
		kind: arm.kind,
		label: arm.kind === "maker" ? MAKER_PRIMARY_LABEL : TAKER_PAPER_FLAG,
		nTrades: trades.length,
		nEvents,
		nLossEvents,
		tailCensored: nEvents >= 5 && nLossEvents === 0,
		netPnlUsd: r2(net),
		meanEventPnlUsd: nEvents > 0 ? r2(net / nEvents) : null,
		roiPct: pct(net, totalNotional),
		exBest3Usd: exBest3,
		exBest5Usd: exBest5,
		h1NetPnlUsd: r2(h1),
		h2NetPnlUsd: r2(h2),
		tStat: tStat !== null ? r2(tStat) : null,
		tBonfCum91: tBonf !== null ? r2(tBonf) : null,
		passesTBonf,
		dsr: dsrRes.dsr,
		totalFeesUsd: r2(totalFeesUsd),
		fiveTermPerShare: {
			t1HalfSpread:
				meanNonNull(t1s) !== null ? r4(meanNonNull(t1s) as number) : null,
			t2Incentives: 0,
			t3InstantToxicity:
				meanNonNull(t3s) !== null ? r4(meanNonNull(t3s) as number) : null,
			t4MacroDrift:
				meanNonNull(t4s) !== null ? r4(meanNonNull(t4s) as number) : null,
			t5FeesSlip:
				meanNonNull(t5s) !== null ? r4(meanNonNull(t5s) as number) : null,
			maxIdentityErr: r6(maxIdErr),
		},
		clusterPnls: ordered,
	};
}

export function selectBestArmOnSplit(
	arms: readonly ArmStats[],
	minEvents = 20,
): {
	readonly bestAll: ArmStats | null;
	readonly bestEligible: ArmStats | null;
	readonly usedFallback: boolean;
} {
	if (arms.length === 0) {
		return { bestAll: null, bestEligible: null, usedFallback: false };
	}
	const sortedAll = [...arms].sort(
		(a, b) => (b.tStat ?? -99) - (a.tStat ?? -99),
	);
	const bestAll = sortedAll[0] as ArmStats;
	const elig = arms.filter((a) => a.nEvents >= minEvents && !a.tailCensored);
	if (elig.length > 0) {
		const bestEligible = [...elig].sort(
			(a, b) => (b.tStat ?? -99) - (a.tStat ?? -99),
		)[0] as ArmStats;
		return { bestAll, bestEligible, usedFallback: false };
	}
	return { bestAll, bestEligible: bestAll, usedFallback: true };
}

export function classifyMidbandVerdict(inp: {
	readonly arm: ArmStats | null;
	readonly pbo: PboResult;
	readonly size50NetUsd: number;
	readonly lat60sNetUsd: number;
	readonly queue200NetUsd?: number;
	readonly tick010NetUsd?: number;
	readonly hs10NetUsd?: number;
}): {
	readonly verdict: "GO" | "UNPROVEN" | "BASELINE_REJECTED";
	readonly capitalGate: "BLOCK RELEASE";
	readonly side: BacktestArmSide | "none";
	readonly armId: string | null;
	readonly failedGates: readonly string[];
	readonly reason: string;
} {
	const a = inp.arm;
	if (!a || a.nEvents < 30 || a.tailCensored) {
		return {
			verdict: "UNPROVEN",
			capitalGate: "BLOCK RELEASE",
			side: a?.kind ?? "none",
			armId: a?.armId ?? null,
			failedGates: ["sampleOrCensored"],
			reason: `Insufficient or tail-censored HOLDOUT sample (arm=${a?.armId ?? "none"}, nEv=${a?.nEvents ?? 0}, lEv=${a?.nLossEvents ?? 0}).`,
		};
	}
	const gates: Record<string, boolean> = {
		nEv100: a.nEvents >= 100,
		netPos: a.netPnlUsd > 0,
		ex3Pos: (a.exBest3Usd ?? 0) > 0,
		ex5Pos: (a.exBest5Usd ?? 0) > 0,
		halvesPos: a.h1NetPnlUsd > 0 && a.h2NetPnlUsd > 0,
		tBonfOk: a.passesTBonf,
		dsrOk: a.dsr !== null && a.dsr >= 0.95,
		pboOk: inp.pbo.pbo !== null && inp.pbo.pbo < 0.5,
		size50Ok: inp.size50NetUsd > 0,
		lat60sOk: inp.lat60sNetUsd > 0,
	};
	if (a.kind === "maker") {
		gates.queue200Ok = (inp.queue200NetUsd ?? Number.NEGATIVE_INFINITY) > 0;
		gates.tick010Ok = (inp.tick010NetUsd ?? Number.NEGATIVE_INFINITY) > 0;
	} else {
		gates.hs10Ok = (inp.hs10NetUsd ?? Number.NEGATIVE_INFINITY) > 0;
	}
	const failedGates = Object.entries(gates)
		.filter(([, ok]) => !ok)
		.map(([k]) => k);
	if (failedGates.length === 0) {
		return {
			verdict: "GO",
			capitalGate: "BLOCK RELEASE",
			side: a.kind,
			armId: a.armId,
			failedGates: [],
			reason: `${a.armId} cleared all frozen HOLDOUT gates at N_cum=${CUMULATIVE_TRIALS} (nEv=${a.nEvents}, net=$${a.netPnlUsd}, t=${a.tStat}/${a.tBonfCum91}, DSR=${a.dsr}, PBO=${inp.pbo.pbo}). Live capital remains BLOCK RELEASE.`,
		};
	}
	return {
		verdict: "BASELINE_REJECTED",
		capitalGate: "BLOCK RELEASE",
		side: a.kind,
		armId: a.armId,
		failedGates,
		reason: `${a.armId} failed frozen HOLDOUT gate(s): ${failedGates.join(", ")} (nEv=${a.nEvents}, net=$${a.netPnlUsd}, lEv=${a.nLossEvents}, t=${a.tStat ?? "n/a"}/${a.tBonfCum91 ?? "n/a"}, DSR=${a.dsr ?? "n/a"}, PBO=${inp.pbo.pbo ?? "n/a"}).`,
	};
}

// ---------------------------------------------------------------------------
// Mode 1: Forensics (full [0.20, 0.95] cross-tab + 1s/1m lead/lag + E0 peers)
// ---------------------------------------------------------------------------

interface GammaMarketMeta {
	readonly conditionId: string;
	readonly question: string;
	readonly slug: string;
	readonly eventTitle: string;
	readonly eventSlug: string;
	readonly startMs: number;
	readonly endMs: number;
	readonly closed: boolean;
	readonly clobTokenIds: readonly string[];
	readonly outcomes: readonly string[];
	readonly yesTokenId: string;
	readonly settlePrices: Record<string, number> | null;
	readonly tickSize: number;
	readonly description: string;
}

function parseGammaMarket(
	m: Record<string, unknown>,
	ev?: Record<string, unknown>,
): GammaMarketMeta | null {
	const cid = String(m.conditionId ?? "").toLowerCase();
	if (!cid) return null;
	const tokens = (decodeJsonStrArray(m.clobTokenIds) ?? []).map((x) =>
		String(x ?? ""),
	);
	const outcomes = (decodeJsonStrArray(m.outcomes) ?? []).map((x) =>
		String(x ?? ""),
	);
	const yesIdx = outcomes.findIndex((o) => /^(yes|up)$/i.test(o.trim()));
	const yesTokenId = yesIdx >= 0 ? (tokens[yesIdx] ?? "") : (tokens[0] ?? "");
	const startMs = Date.parse(String(m.startDate ?? ev?.startDate ?? ""));
	const endMs = Date.parse(String(m.endDate ?? ev?.endDate ?? ""));
	const tickRaw = Number(m.orderPriceMinTickSize ?? 0.01);
	const tickSize =
		Number.isFinite(tickRaw) && tickRaw > 0 && tickRaw <= 0.1 ? tickRaw : 0.01;
	const settlePrices = parseGammaOutcomeSettlePrices({
		conditionId: cid,
		closed: Boolean(m.closed),
		clobTokenIds: tokens,
		outcomePrices: m.outcomePrices as readonly string[] | string | null,
		resolutionStatus: (m.resolutionStatus as string | null) ?? null,
	});
	return {
		conditionId: cid,
		question: String(m.question ?? m.title ?? ""),
		slug: String(m.slug ?? ""),
		eventTitle: String(ev?.title ?? ""),
		eventSlug: String(ev?.slug ?? ""),
		startMs: Number.isFinite(startMs) ? startMs : 0,
		endMs: Number.isFinite(endMs) ? endMs : 0,
		closed: Boolean(m.closed),
		clobTokenIds: tokens,
		outcomes,
		yesTokenId,
		settlePrices,
		tickSize,
		description: String(m.description ?? ev?.description ?? ""),
	};
}

function computeCausalRvAt(
	rvBars: readonly HourlyRealizedVarianceBar[],
	asOfMs: number,
): {
	readonly rv24: number;
	readonly rv7: number;
	readonly obsMs: number;
} | null {
	const idx = causalLastIdx(rvBars, asOfMs - HOUR_MS, (h) => h.hourStartMs);
	if (idx < 23) return null;
	const sl7 = rvBars.slice(Math.max(0, idx - 167), idx + 1);
	const sl24 = sl7.slice(-24);
	const rv7 = computeRealizedVolFromHourlyRv(sl7);
	const rv24 = computeRealizedVolFromHourlyRv(sl24);
	if (rv7 === null || rv24 === null || rv7 <= 0 || rv24 <= 0) return null;
	return {
		rv24,
		rv7,
		obsMs: (rvBars[idx] as HourlyRealizedVarianceBar).hourStartMs + HOUR_MS,
	};
}

function buildDiurnalProfileCausal(
	rvBars: readonly HourlyRealizedVarianceBar[],
	asOfMs: number,
): DiurnalVarianceProfile | null {
	const samples: HourlyVarianceSample[] = [];
	for (const h of rvBars) {
		if (h.hourStartMs + HOUR_MS <= asOfMs) {
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
	}
	return samples.length >= 48
		? buildCausalDiurnalVarianceProfile(samples, asOfMs)
		: null;
}

async function runForensicsMode(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const started = Date.now();
	softDeadlineMs = started + opts.softDeadlineSec * 1000;
	const errs: Record<string, number> = {
		userPnl: 0,
		positions: 0,
		trades: 0,
		gamma: 0,
		clobFd: 0,
		bnSpot: 0,
		bnPerp: 0,
		peers: 0,
	};
	const rec = (k: keyof typeof errs) => () => {
		errs[k] = (errs[k] ?? 0) + 1;
	};

	const pnlRes = await fetchJson<{ data?: { points?: UserPnlPoint[] } }>(
		`${DATA_API}/v2/user-pnl?user=${opts.wallet}&interval=all&fidelity=1d`,
		rec("userPnl"),
		{ maxRetries: 3 },
	);
	const curve = computeUserPnlSummary(pnlRes?.data?.points ?? []);

	const [closedDesc, redeemable, openRaw, trAllRes, trTakerRes] =
		await Promise.all([
			fetchPaginatedWallet<PositionRowV2>(
				`${DATA_API}/v2/positions`,
				{
					user: opts.wallet,
					status: "CLOSED",
					sort_by: "TIMESTAMP",
					sort_direction: "DESC",
				},
				120,
				rec("positions"),
			),
			fetchPaginatedWallet<PositionRowV2>(
				`${DATA_API}/v2/positions`,
				{
					user: opts.wallet,
					status: "REDEEMABLE",
					sort_by: "TIMESTAMP",
					sort_direction: "DESC",
				},
				40,
				rec("positions"),
			),
			fetchPaginatedWallet<PositionRowV2>(
				`${DATA_API}/v2/positions`,
				{
					user: opts.wallet,
					status: "OPEN",
					sort_by: "TIMESTAMP",
					sort_direction: "DESC",
				},
				40,
				rec("positions"),
			),
			fetchPaginatedWallet<TradeRowV2>(
				`${DATA_API}/v2/trades`,
				{ user: opts.wallet, taker_only: "false" },
				120,
				rec("trades"),
			),
			fetchPaginatedWallet<TradeRowV2>(
				`${DATA_API}/v2/trades`,
				{ user: opts.wallet, taker_only: "true" },
				120,
				rec("trades"),
			),
		]);

	const posMap = new Map<string, PositionRowV2>();
	for (const r of [
		...closedDesc.rows,
		...redeemable.rows,
		...openRaw.rows.filter(
			(x) => String(x.status ?? "").toUpperCase() === "OPEN",
		),
	]) {
		if (!r?.token_id || !r?.condition_id) continue;
		const cid = r.condition_id.toLowerCase();
		posMap.set(`${r.token_id}:${cid}`, { ...r, condition_id: cid });
	}
	const positions = [...posMap.values()]
		.map((r) => classifyGo1000Position(r))
		.filter((p): p is ClassifiedPosition => p !== null);

	const allTrades = dedupeTradePages(trAllRes.pages);
	const takerTrades = dedupeTradePages(trTakerRes.pages);
	const tradesByCond = new Map<string, TradeRowV2[]>();
	const takerCountsByCond = new Map<string, Map<string, number>>();
	for (const t of allTrades) {
		const cid = String(t.condition_id ?? "").toLowerCase();
		if (!cid) continue;
		const arr = tradesByCond.get(cid);
		if (arr) arr.push(t);
		else tradesByCond.set(cid, [t]);
	}
	for (const t of takerTrades) {
		const cid = String(t.condition_id ?? "").toLowerCase();
		if (!cid) continue;
		let map = takerCountsByCond.get(cid);
		if (!map) {
			map = new Map();
			takerCountsByCond.set(cid, map);
		}
		const k = tradeMatchKey(t);
		map.set(k, (map.get(k) ?? 0) + 1);
	}

	// Build [0.20, 0.95] family × fill-ts regime cross-tab
	interface CellAgg {
		nPos: number;
		conds: Set<string>;
		notionalUsd: number;
		pnlUsd: number;
		trap13: Trap13Accumulator;
	}
	const mkCell = (): CellAgg => ({
		nPos: 0,
		conds: new Set(),
		notionalUsd: 0,
		pnlUsd: 0,
		trap13: emptyTrap13(),
	});
	const crossTab = new Map<string, CellAgg>();
	const midbandPositions: ClassifiedPosition[] = [];
	const posFirstBuyTs = new Map<string, number>();
	const posFillTrap13 = new Map<
		string,
		{ reg: FeeDateRegime; isMaker: boolean; size: number; notional: number }[]
	>();

	const trap13Verified = !trTakerRes.truncated;
	for (const [cid, list] of tradesByCond) {
		const tCounts = new Map(takerCountsByCond.get(cid) ?? []);
		for (const t of list) {
			const tok = String(t.token_id ?? "");
			const side = String(t.side ?? "").toUpperCase();
			const sz = num(t.size);
			const px = num(t.price);
			if (!tok || sz <= 0 || px <= 0) continue;
			const ts = toTsSec(t.timestamp);
			const pk = `${tok}:${cid}`;
			if (side === "BUY" && ts > 0) {
				const prev = posFirstBuyTs.get(pk);
				if (prev === undefined || ts < prev) posFirstBuyTs.set(pk, ts);
			}
			if (!trap13Verified) continue;
			const reg = classifyFeeDateRegime(ts);
			const mk = tradeMatchKey(t);
			const rem = tCounts.get(mk) ?? 0;
			let isMaker = true;
			if (rem > 0) {
				isMaker = false;
				tCounts.set(mk, rem - 1);
			}
			const arr = posFillTrap13.get(pk);
			const entry = { reg, isMaker, size: sz, notional: sz * px };
			if (arr) arr.push(entry);
			else posFillTrap13.set(pk, [entry]);
		}
	}

	const famTotals = new Map<Go1000Family, CellAgg>();
	const regTotals = new Map<FeeDateRegime, CellAgg>();
	const postDec09BtcEthByCond = new Map<
		string,
		{
			cid: string;
			family: Go1000Family;
			asset: Go1000Asset;
			eventSlug: string;
			absPnl: number;
			notional: number;
			pos: ClassifiedPosition[];
		}
	>();

	for (const p of positions) {
		if (!MIDBAND_SET.has(p.priceBand)) continue;
		midbandPositions.push(p);
		const pk = `${p.tokenId}:${p.conditionId}`;
		const fTs = posFirstBuyTs.get(pk) ?? p.eventTsSec;
		const reg = classifyFeeDateRegime(fTs);
		const ck = `${p.family}|${reg}`;
		let cell = crossTab.get(ck);
		if (!cell) {
			cell = mkCell();
			crossTab.set(ck, cell);
		}
		cell.nPos += 1;
		cell.conds.add(p.conditionId);
		cell.notionalUsd += p.notionalUsd;
		cell.pnlUsd += p.economicPnlUsd;

		let ft = famTotals.get(p.family);
		if (!ft) {
			ft = mkCell();
			famTotals.set(p.family, ft);
		}
		ft.nPos += 1;
		ft.conds.add(p.conditionId);
		ft.notionalUsd += p.notionalUsd;
		ft.pnlUsd += p.economicPnlUsd;

		let rt = regTotals.get(reg);
		if (!rt) {
			rt = mkCell();
			regTotals.set(reg, rt);
		}
		rt.nPos += 1;
		rt.conds.add(p.conditionId);
		rt.notionalUsd += p.notionalUsd;
		rt.pnlUsd += p.economicPnlUsd;

		for (const fe of posFillTrap13.get(pk) ?? []) {
			const fCellKey = `${p.family}|${fe.reg}`;
			let fc = crossTab.get(fCellKey);
			if (!fc) {
				fc = mkCell();
				crossTab.set(fCellKey, fc);
			}
			const add = (acc: Trap13Accumulator) => {
				if (fe.isMaker) {
					acc.makerCount += 1;
					acc.makerShares += fe.size;
					acc.makerNotional += fe.notional;
				} else {
					acc.takerCount += 1;
					acc.takerShares += fe.size;
					acc.takerNotional += fe.notional;
				}
			};
			add(fc.trap13);
			add(ft.trap13);
			let frt = regTotals.get(fe.reg);
			if (!frt) {
				frt = mkCell();
				regTotals.set(fe.reg, frt);
			}
			add(frt.trap13);
		}

		if (
			reg === "post_2026_12_09" &&
			(p.asset === "BTC" || p.asset === "ETH") &&
			p.family !== "non_crypto" &&
			p.family !== "crypto_other"
		) {
			let g = postDec09BtcEthByCond.get(p.conditionId);
			if (!g) {
				g = {
					cid: p.conditionId,
					family: p.family,
					asset: p.asset,
					eventSlug: p.eventSlug,
					absPnl: 0,
					notional: 0,
					pos: [],
				};
				postDec09BtcEthByCond.set(p.conditionId, g);
			}
			g.absPnl += Math.abs(p.economicPnlUsd);
			g.notional += p.notionalUsd;
			g.pos.push(p);
		}
	}

	// Two-stratum deterministic sample of post-2026-12-09 BTC/ETH [0.20, 0.95] conditions
	const capPerStratum = Math.floor(opts.maxForensicsConds / 2);
	const allPost = [...postDec09BtcEthByCond.values()];
	const topSorted = [...allPost].sort((a, b) => b.absPnl - a.absPnl);
	const famPicked = new Map<Go1000Family, number>();
	const sampled: Array<{
		readonly cid: string;
		readonly family: Go1000Family;
		readonly asset: Go1000Asset;
		readonly stratum: "topMaterial" | "randomStratum";
		readonly pos: readonly ClassifiedPosition[];
	}> = [];
	const pickedSet = new Set<string>();
	for (const g of topSorted) {
		if (sampled.length >= capPerStratum) break;
		const cnt = famPicked.get(g.family) ?? 0;
		if (cnt >= 15) continue;
		famPicked.set(g.family, cnt + 1);
		pickedSet.add(g.cid);
		sampled.push({
			cid: g.cid,
			family: g.family,
			asset: g.asset,
			stratum: "topMaterial",
			pos: g.pos,
		});
	}
	const randSorted = allPost
		.filter((g) => !pickedSet.has(g.cid) && g.notional >= 50)
		.sort((a, b) => fnv1a32(a.cid) - fnv1a32(b.cid));
	for (const g of randSorted) {
		if (sampled.length >= opts.maxForensicsConds) break;
		pickedSet.add(g.cid);
		sampled.push({
			cid: g.cid,
			family: g.family,
			asset: g.asset,
			stratum: "randomStratum",
			pos: g.pos,
		});
	}

	// Fetch Gamma meta (closed=true + fallback condition_id), /v2/trades, CLOB fd for sampled conds
	const metaByCond = new Map<string, GammaMarketMeta>();
	const tapeByCond = new Map<string, MarketTradePrint[]>();
	const allCondTapeByCond = new Map<string, MarketTradePrint[]>();
	const fdByCond = new Map<string, VenueFeeDescriptor>();
	const counterpartyNotional = new Map<
		string,
		{ notional: number; count: number }
	>();
	let gammaMissing = 0;
	let sampleMissingCid: string | null = null;
	let counterpartyDiffSkippedTruncated = 0;

	const findExactGamma = (
		raw: unknown,
		cid: string,
	): Record<string, unknown> | null => {
		if (!Array.isArray(raw)) return null;
		for (const item of raw) {
			if (
				item &&
				typeof item === "object" &&
				String(
					(item as Record<string, unknown>).conditionId ?? "",
				).toLowerCase() === cid
			) {
				return item as Record<string, unknown>;
			}
		}
		return null;
	};

	await mapPool(
		sampled,
		4,
		async (s) => {
			const [mktsClosed, fdRes] = await Promise.all([
				fetchJson<Record<string, unknown>[]>(
					`${GAMMA_API}/markets?condition_ids=${encodeURIComponent(s.cid)}&closed=true`,
					rec("gamma"),
					{ minGapMs: 70, maxConc: 4 },
				),
				fetchJson<{ fd?: { r?: number; e?: number; to?: boolean } | null }>(
					`${CLOB_API}/clob-markets/${s.cid}`,
					rec("clobFd"),
					{ minGapMs: 80, maxConc: 4, maxRetries: 1 },
				),
			]);
			let matchedM = findExactGamma(mktsClosed, s.cid);
			if (!matchedM) {
				const mktsAny = await fetchJson<Record<string, unknown>[]>(
					`${GAMMA_API}/markets?condition_ids=${encodeURIComponent(s.cid)}`,
					rec("gamma"),
					{ minGapMs: 70, maxConc: 4 },
				);
				matchedM = findExactGamma(mktsAny, s.cid);
			}
			if (!matchedM) {
				const mktsSing = await fetchJson<Record<string, unknown>[]>(
					`${GAMMA_API}/markets?condition_id=${encodeURIComponent(s.cid)}&closed=true`,
					rec("gamma"),
					{ minGapMs: 70, maxConc: 4 },
				);
				matchedM = findExactGamma(mktsSing, s.cid);
			}
			const meta = matchedM ? parseGammaMarket(matchedM) : null;
			if (!meta) {
				gammaMissing += 1;
				if (sampleMissingCid === null) sampleMissingCid = s.cid;
				return;
			}
			metaByCond.set(s.cid, meta);
			const parsedFd = parseClobFeeResponse(fdRes);
			const firstP = s.pos[0] as ClassifiedPosition;
			fdByCond.set(
				s.cid,
				parsedFd?.fd ??
					defaultFdForKey(firstP.family, firstP.asset, firstP.cadence),
			);
			const yesToken = meta.yesTokenId;
			if (!yesToken) return;

			// Up to 4 pages taker_only=true + 1 page taker_only=false for resting makers
			const takerPages: Array<Record<string, unknown>[]> = [];
			let takerPagesComplete = false;
			let cursor: string | null = null;
			for (let pg = 0; pg < 4; pg += 1) {
				if (timeLeft() <= 45_000) break;
				const qs = new URLSearchParams({
					condition: s.cid,
					taker_only: "true",
					limit: "1000",
				});
				if (cursor) qs.set("cursor", cursor);
				const page = await fetchJson<PaginatedV2<Record<string, unknown>>>(
					`${DATA_API}/v2/trades?${qs}`,
					rec("trades"),
					{ minGapMs: 75, maxConc: 4, maxRetries: 2 },
				);
				if (page === null) break;
				const rows = Array.isArray(page.data) ? page.data : [];
				if (rows.length > 0) takerPages.push(rows);
				const next = extractNextCursor(page);
				if (!next || rows.length === 0) {
					takerPagesComplete = true;
					break;
				}
				cursor = next;
			}
			const allPage = await fetchJson<PaginatedV2<Record<string, unknown>>>(
				`${DATA_API}/v2/trades?condition=${s.cid}&taker_only=false&limit=1000`,
				rec("trades"),
				{ minGapMs: 75, maxConc: 4, maxRetries: 2 },
			);
			const takerPrints = normalizeAndDedupeMarketTradePages(
				takerPages,
				yesToken,
			);
			tapeByCond.set(s.cid, takerPrints);
			const allPrints = normalizeAndDedupeMarketTradePages(
				Array.isArray(allPage?.data) ? [allPage.data] : [],
				yesToken,
			);
			allCondTapeByCond.set(s.cid, allPrints);

			// Multiset diff including wallet: all \ taker = resting maker counterparties
			const diffed = accumulateRestingCounterparties({
				takerPrints,
				allPrints,
				takerComplete: takerPagesComplete && allPage !== null,
				excludeWallet: opts.wallet,
				target: counterpartyNotional,
			});
			if (!diffed) counterpartyDiffSkippedTruncated += 1;
		},
		45_000,
	);

	// Build Binance 1h, 1s (fallback 1m), and perp 1m windows for sampled fills
	const fillWindowsBySym: Record<
		"BTCUSDT" | "ETHUSDT",
		Array<{ s: number; e: number }>
	> = { BTCUSDT: [], ETHUSDT: [] };
	const m1ExtraWinsBySym: Record<
		"BTCUSDT" | "ETHUSDT",
		Array<{ s: number; e: number }>
	> = { BTCUSDT: [], ETHUSDT: [] };
	const perpWindowsBySym: Record<
		"BTCUSDT" | "ETHUSDT",
		Array<{ s: number; e: number }>
	> = { BTCUSDT: [], ETHUSDT: [] };
	let minFillMs = Number.POSITIVE_INFINITY;
	let maxFillMs = Number.NEGATIVE_INFINITY;
	for (const s of sampled) {
		const sym: "BTCUSDT" | "ETHUSDT" =
			s.asset === "BTC" ? "BTCUSDT" : "ETHUSDT";
		const meta = metaByCond.get(s.cid);
		const trs = tradesByCond.get(s.cid) ?? [];
		const midbandFills = trs.filter((t) => {
			const px = num(t.price);
			return px >= 0.2 && px <= 0.95 && toTsMs(t.timestamp) > 0;
		});
		for (const t of midbandFills.slice(0, 6)) {
			const tsMs = toTsMs(t.timestamp);
			if (tsMs < minFillMs) minFillMs = tsMs;
			if (tsMs > maxFillMs) maxFillMs = tsMs;
			fillWindowsBySym[sym].push({ s: tsMs - 120_000, e: tsMs + 310_000 });
			perpWindowsBySym[sym].push({
				s: tsMs - 30 * MIN_MS,
				e: tsMs + 10 * MIN_MS,
			});
		}
		if (meta) {
			const parsed = parseForensicsContract({
				title: meta.question,
				slug: meta.slug,
				eventTitle: meta.eventTitle,
				eventSlug: meta.eventSlug,
				endMs: meta.endMs,
				startMs: meta.startMs,
			});
			if (parsed?.windowStartMs && parsed.windowStartMs > 0) {
				m1ExtraWinsBySym[sym].push({
					s: parsed.windowStartMs - 2 * MIN_MS,
					e: parsed.windowStartMs + 2 * MIN_MS,
				});
			}
			if (meta.startMs > 0) {
				perpWindowsBySym[sym].push({
					s: meta.startMs - 2 * MIN_MS,
					e: meta.startMs + 5 * MIN_MS,
				});
			}
		}
	}

	const h1BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();
	const rvBySym = new Map<"BTCUSDT" | "ETHUSDT", HourlyRealizedVarianceBar[]>();
	const s1BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();
	const m1BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();
	const p1BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();

	if (Number.isFinite(minFillMs) && Number.isFinite(maxFillMs)) {
		for (const sym of ["BTCUSDT", "ETHUSDT"] as const) {
			const k1h = await fetchBinanceKlinesRange(
				BINANCE_API,
				"/api/v3/klines",
				sym,
				"1h",
				minFillMs - 8 * DAY_MS,
				maxFillMs + 2 * HOUR_MS,
				rec("bnSpot"),
				{ maxChunks: 4 },
			);
			h1BySym.set(sym, k1h);
			rvBySym.set(sym, aggregateKlinesToHourlyRv(k1h));

			const merged1s = mergeWindows(fillWindowsBySym[sym], 300_000).slice(
				0,
				120,
			);
			const s1Map = new Map<number, Kline>();
			const m1Map = new Map<number, Kline>();
			await mapPool(
				merged1s,
				4,
				async (w) => {
					const bars1s = await fetchBinanceKlinesRange(
						BINANCE_API,
						"/api/v3/klines",
						sym,
						"1s",
						w.s,
						w.e,
						rec("bnSpot"),
						{ maxChunks: 3, minRemainMs: 35_000 },
					);
					for (const b of bars1s) s1Map.set(b.openMs, b);
					const bars1m = await fetchBinanceKlinesRange(
						BINANCE_API,
						"/api/v3/klines",
						sym,
						"1m",
						w.s - 5 * MIN_MS,
						w.e + 5 * MIN_MS,
						rec("bnSpot"),
						{ maxChunks: 2, minRemainMs: 35_000 },
					);
					for (const b of bars1m) m1Map.set(b.openMs, b);
				},
				35_000,
			);
			const mergedM1Extra = mergeWindows(
				m1ExtraWinsBySym[sym],
				15 * MIN_MS,
			).slice(0, 60);
			await mapPool(
				mergedM1Extra,
				4,
				async (w) => {
					const bars1m = await fetchBinanceKlinesRange(
						BINANCE_API,
						"/api/v3/klines",
						sym,
						"1m",
						w.s,
						w.e,
						rec("bnSpot"),
						{ maxChunks: 2, minRemainMs: 35_000 },
					);
					for (const b of bars1m) m1Map.set(b.openMs, b);
				},
				35_000,
			);
			const mergedPerp = mergeWindows(perpWindowsBySym[sym], 10 * MIN_MS).slice(
				0,
				50,
			);
			const p1Map = new Map<number, Kline>();
			await mapPool(
				mergedPerp,
				3,
				async (w) => {
					const bp = await fetchBinanceKlinesRange(
						BINANCE_FAPI,
						"/fapi/v1/klines",
						sym,
						"1m",
						w.s,
						w.e,
						rec("bnPerp"),
						{ maxChunks: 2, minRemainMs: 30_000 },
					);
					for (const b of bp) p1Map.set(b.openMs, b);
				},
				30_000,
			);
			s1BySym.set(
				sym,
				[...s1Map.values()].sort((a, b) => a.openMs - b.openMs),
			);
			m1BySym.set(
				sym,
				[...m1Map.values()].sort((a, b) => a.openMs - b.openMs),
			);
			p1BySym.set(
				sym,
				[...p1Map.values()].sort((a, b) => a.openMs - b.openMs),
			);
		}
	}

	const analyzed: AnalyzedMidbandFill[] = [];
	let unverifiedMakerFeeFills = 0;
	for (const s of sampled) {
		const meta = metaByCond.get(s.cid);
		if (!meta) continue;
		const sym: "BTCUSDT" | "ETHUSDT" =
			s.asset === "BTC" ? "BTCUSDT" : "ETHUSDT";
		const yesTok = meta.yesTokenId.toLowerCase();
		const s1 = s1BySym.get(sym) ?? [];
		const m1 = m1BySym.get(sym) ?? [];
		const p1 = p1BySym.get(sym) ?? [];
		const rvBars = rvBySym.get(sym) ?? [];
		const tape = tapeByCond.get(s.cid) ?? [];
		const fd = fdByCond.get(s.cid) ?? LIVE_CRYPTO_FD;
		const parsed = parseForensicsContract({
			title: meta.question,
			slug: meta.slug,
			eventTitle: meta.eventTitle,
			eventSlug: meta.eventSlug,
			endMs: meta.endMs,
			startMs: meta.startMs,
		});
		let strikeResolved: number | null = parsed?.strike ?? null;
		if (
			parsed?.kind === "digital_above" &&
			strikeResolved === null &&
			parsed.windowStartMs
		) {
			strikeResolved = resolveOpeningStrikeFrom1mBars(m1, parsed.windowStartMs);
		}
		const settleYes =
			meta.settlePrices && meta.yesTokenId
				? (meta.settlePrices[meta.yesTokenId] ?? null)
				: null;
		const tCounts = new Map(takerCountsByCond.get(s.cid) ?? []);
		const condTrades = (tradesByCond.get(s.cid) ?? []).filter((t) => {
			const px = num(t.price);
			return px >= 0.2 && px <= 0.95 && toTsMs(t.timestamp) > 0;
		});
		for (const t of condTrades.slice(0, 6)) {
			const tsMs = toTsMs(t.timestamp);
			const px = num(t.price);
			const sz = num(t.size);
			const tok = String(t.token_id ?? "").toLowerCase();
			const sideStr = String(t.side ?? "").toUpperCase();
			const isYesTok = tok === yesTok;
			const isBuy = sideStr === "BUY";
			const sideYes: 1 | -1 = (isYesTok === isBuy ? 1 : -1) as 1 | -1;
			const fillPriceYes = isYesTok ? px : 1 - px;
			const mk = tradeMatchKey(t);
			const rem = tCounts.get(mk) ?? 0;
			if (rem > 0) tCounts.set(mk, rem - 1);
			const roleFee = resolveWalletFillRoleAndFee({
				inTakerSet: rem > 0,
				takerTruncated: trTakerRes.truncated,
				price: px,
				fd,
			});
			if (roleFee.role === "unverified") unverifiedMakerFeeFills += 1;
			const feePs = roleFee.feePerShare;
			const rv = computeCausalRvAt(rvBars, tsMs - 60_000);
			const prof = buildDiurnalProfileCausal(rvBars, tsMs);
			const diurnalMult =
				prof && meta.endMs > tsMs
					? computeDiurnalVarianceMultiplier(tsMs, meta.endMs, prof)
					: 1;
			analyzed.push(
				analyzeGo1000MidbandFill({
					conditionId: s.cid,
					family: s.family,
					band: classifyFinePriceBand(px),
					stratum: s.stratum,
					fillTsMs: tsMs,
					sideYes,
					fillPriceYes,
					shares: sz,
					notionalUsd: sz * px,
					feePerShare: feePs,
					settleYes,
					expiryAtMs: meta.endMs,
					contract: parsed,
					strikeResolved,
					spot1s: s1,
					spot1m: m1,
					perp1m: p1,
					tapePrints: tape,
					rv24: rv?.rv24 ?? null,
					rv7: rv?.rv7 ?? null,
					rvObservedAtMs: rv?.obsMs ?? tsMs,
					diurnalMult,
				}),
			);
		}
	}

	// E0 maker peer scan: top 10 non-go1000 resting makers + known benchmarks
	const rankedPeers = [...counterpartyNotional.entries()]
		.sort((a, b) => b[1].notional - a[1].notional)
		.slice(0, 10)
		.map(([w]) => w);
	const peerSet = new Set<string>([
		KNOWN_PEER_BARRIER_MAKER,
		KNOWN_PEER_MIXED_MAKER,
		...rankedPeers,
	]);
	const e0Peers: Array<Record<string, unknown>> = [];
	await mapPool(
		[...peerSet],
		3,
		async (pw) => {
			const [pnlPeer, posP] = await Promise.all([
				fetchJson<{ data?: { points?: UserPnlPoint[] } }>(
					`${DATA_API}/v2/user-pnl?user=${pw}&interval=all&fidelity=1d`,
					rec("peers"),
					{ minGapMs: 80, maxConc: 3, maxRetries: 1 },
				),
				fetchPaginatedWallet<PositionRowV2>(
					`${DATA_API}/v2/positions`,
					{
						user: pw,
						status: "CLOSED",
						sort_by: "TIMESTAMP",
						sort_direction: "DESC",
					},
					2,
					rec("peers"),
					{ minRemainMs: 15_000 },
				),
			]);
			const pCurve = computeUserPnlSummary(pnlPeer?.data?.points ?? []);
			let posMidNot = 0;
			let posTotNot = 0;
			let posMidPnl = 0;
			const famSet = new Map<string, number>();
			const condNotional = new Map<string, number>();
			for (const r of posP.rows) {
				const cp = classifyGo1000Position(r);
				if (!cp) continue;
				posTotNot += cp.notionalUsd;
				famSet.set(cp.family, (famSet.get(cp.family) ?? 0) + cp.notionalUsd);
				condNotional.set(
					cp.conditionId,
					(condNotional.get(cp.conditionId) ?? 0) + cp.notionalUsd,
				);
				if (MIDBAND_SET.has(cp.priceBand)) {
					posMidNot += cp.notionalUsd;
					posMidPnl += cp.economicPnlUsd;
				}
			}
			let candConds = [...condNotional.entries()]
				.sort((a, b) => b[1] - a[1])
				.slice(0, 8)
				.map(([cid]) => cid);
			if (candConds.length === 0) {
				const disc = await fetchPaginatedWallet<TradeRowV2>(
					`${DATA_API}/v2/trades`,
					{ user: pw, taker_only: "false" },
					1,
					rec("peers"),
					{ minRemainMs: 15_000 },
				);
				const seen = new Set<string>();
				for (const t of disc.rows) {
					const cid = String(t.condition_id ?? "").toLowerCase();
					if (!cid || seen.has(cid)) continue;
					seen.add(cid);
					if (seen.size >= 5) break;
				}
				candConds = [...seen];
			}
			const condResults: Array<{
				readonly conditionId: string;
				readonly allPages: readonly (readonly TradeRowV2[])[];
				readonly allTruncated: boolean;
				readonly takerPages: readonly (readonly TradeRowV2[])[];
				readonly takerTruncated: boolean;
			}> = [];
			let verifiedSoFar = 0;
			for (const cid of candConds) {
				if (verifiedSoFar >= 5 || timeLeft() <= 15_000) break;
				const [ca, ct] = await Promise.all([
					fetchPaginatedWallet<TradeRowV2>(
						`${DATA_API}/v2/trades`,
						{ user: pw, condition: cid, taker_only: "false" },
						5,
						rec("peers"),
						{ minRemainMs: 15_000 },
					),
					fetchPaginatedWallet<TradeRowV2>(
						`${DATA_API}/v2/trades`,
						{ user: pw, condition: cid, taker_only: "true" },
						5,
						rec("peers"),
						{ minRemainMs: 15_000 },
					),
				]);
				condResults.push({
					conditionId: cid,
					allPages: ca.pages,
					allTruncated: ca.truncated,
					takerPages: ct.pages,
					takerTruncated: ct.truncated,
				});
				if (!ca.truncated && !ct.truncated && ca.rows.length > 0) {
					verifiedSoFar += 1;
				}
			}
			const peerTrap = aggregatePeerPerConditionTrap13(condResults);
			const midShare = pct(
				posMidNot > 0 ? posMidNot : peerTrap.midbandNotionalUsd,
				posTotNot > 0 ? posTotNot : peerTrap.totalNotionalUsd,
			);
			const topFam =
				[...famSet.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";
			const peerClass = classifyPeerWallet({
				wallet: pw,
				pnlUsd: pCurve.economicPnlUsd,
				makerNotionalPct: peerTrap.trap13.makerNotionalPct,
				midbandSharePct: midShare,
				rebateShareOfPnlPct: pCurve.rebateShareOfPnlPct,
				makerRoleVerified: peerTrap.makerRoleVerified,
			});
			e0Peers.push({
				wallet: pw,
				pnlUsd: pCurve.economicPnlUsd,
				economicPnlUsd: pCurve.economicPnlUsd,
				positionPnlUsd: pCurve.totalPnlUsd,
				walletIncomeUsd: pCurve.walletIncomeUsd,
				rebateShareOfPnlPct: pCurve.rebateShareOfPnlPct,
				rebateShareOfPosPnlPct: pCurve.rebateShareOfPosPnlPct,
				rebatesOnlyShareOfPnlPct: pCurve.rebatesOnlyShareOfPnlPct,
				days: pCurve.days,
				makerRoleScope: peerTrap.makerRoleScope,
				verifiedConds: peerTrap.verifiedConds,
				attemptedConds: peerTrap.attemptedConds,
				truncatedConds: peerTrap.truncatedConds,
				verifiedTradesCount: peerTrap.verifiedTradesCount,
				tradesTruncated: peerTrap.tradesTruncated,
				makerRoleVerified: peerTrap.makerRoleVerified,
				makerCountPct: peerTrap.trap13.makerCountPct,
				makerSharePct: peerTrap.trap13.makerSharePct,
				makerNotionalPct: peerTrap.trap13.makerNotionalPct,
				midbandSharePct: midShare,
				sampledClosedMidbandPnlUsd: r2(posMidPnl),
				topFamily: topFam,
				matchedCounterpartyUsd: r2(counterpartyNotional.get(pw)?.notional ?? 0),
				peerClass,
			});
		},
		15_000,
	);
	e0Peers.sort((a, b) => Number(b.pnlUsd ?? -1e12) - Number(a.pnlUsd ?? -1e12));

	const serializeCell = (c: CellAgg) => {
		const t = finalizeTrap13(c.trap13);
		return {
			nPos: c.nPos,
			nCond: c.conds.size,
			notionalUsd: r2(c.notionalUsd),
			pnlUsd: r2(c.pnlUsd),
			roiPct: pct(c.pnlUsd, c.notionalUsd),
			makerCountPct: t.makerCountPct,
			makerSharePct: t.makerSharePct,
			makerNotionalPct: t.makerNotionalPct,
		};
	};

	const byFamily = Object.fromEntries(
		[...famTotals.entries()]
			.sort((a, b) => Math.abs(b[1].pnlUsd) - Math.abs(a[1].pnlUsd))
			.map(([f, c]) => [f, serializeCell(c)]),
	);
	const byRegime = Object.fromEntries(
		FEE_REGIME_ORDER.filter((r) => regTotals.has(r)).map((r) => [
			r,
			serializeCell(regTotals.get(r) as CellAgg),
		]),
	);
	const famByRegime = [...crossTab.entries()]
		.map(([k, c]) => {
			const [family, regime] = k.split("|");
			return { family, regime, ...serializeCell(c) };
		})
		.sort((a, b) => Math.abs(b.pnlUsd) - Math.abs(a.pnlUsd))
		.slice(0, 28);

	const byStratum = {
		topMaterial: aggregateForensicsFills(
			analyzed.filter((f) => f.stratum === "topMaterial"),
			"topMaterial",
		),
		randomStratum: aggregateForensicsFills(
			analyzed.filter((f) => f.stratum === "randomStratum"),
			"randomStratum",
		),
	};
	const bySampleFamily = Object.fromEntries(
		(
			[
				"daily_above",
				"hourly_above",
				"updown_1h",
				"updown_5m15m",
				"barrier",
				"bucket",
			] as const
		)
			.map((fam) => [
				fam,
				aggregateForensicsFills(
					analyzed.filter((f) => f.family === fam),
					fam,
				),
			])
			.filter(([, v]) => (v as { nFills: number }).nFills > 0),
	);
	const byBand = Object.fromEntries(
		(["0.20_0.50", "0.50_0.85", "0.85_0.95"] as const)
			.map((b) => [
				b,
				aggregateForensicsFills(
					analyzed.filter((f) => f.band === b),
					b,
				),
			])
			.filter(([, v]) => (v as { nFills: number }).nFills > 0),
	);

	return {
		mode: "forensics",
		wallet: opts.wallet,
		elapsedSec: r1((Date.now() - started) / 1000),
		capitalGate: "BLOCK RELEASE",
		userPnlCurve: curve,
		truncation: {
			closedDesc: closedDesc.truncated,
			redeemable: redeemable.truncated,
			open: openRaw.truncated,
			tradesAll: trAllRes.truncated,
			tradesTaker: trTakerRes.truncated,
		},
		trap13Verified,
		counts: {
			positionsTotal: positions.length,
			midbandPositions: midbandPositions.length,
			allTrades: allTrades.length,
			takerTrades: takerTrades.length,
			postDec09BtcEthConds: allPost.length,
			sampledConds: sampled.length,
			gammaMatched: metaByCond.size,
			gammaMissing,
			sampleMissingCid,
			condsWithTape: tapeByCond.size,
			counterpartiesFound: counterpartyNotional.size,
			counterpartyDiffSkippedTruncated,
			unverifiedMakerFeeFills,
			s1BarsBtc: s1BySym.get("BTCUSDT")?.length ?? 0,
			s1BarsEth: s1BySym.get("ETHUSDT")?.length ?? 0,
			m1BarsBtc: m1BySym.get("BTCUSDT")?.length ?? 0,
			m1BarsEth: m1BySym.get("ETHUSDT")?.length ?? 0,
			p1BarsBtc: p1BySym.get("BTCUSDT")?.length ?? 0,
			p1BarsEth: p1BySym.get("ETHUSDT")?.length ?? 0,
			analyzedFills: analyzed.length,
		},
		regimeAttributionRule: "fill_first_buy_ts_fallback_pos_ts",
		midbandByFamily: byFamily,
		midbandByRegime: byRegime,
		midbandFamilyByRegime: famByRegime,
		forensicsSummary: {
			overall: aggregateForensicsFills(analyzed, "overall"),
			byStratum,
			byFamily: bySampleFamily,
			byBand,
		},
		e0Peers,
		errorsBySource: errs,
		httpStats: getHttpStatsSnapshot(),
	};
}

// ---------------------------------------------------------------------------
// Mode 2: Backtest (DEV / VAL / HOLDOUT — Maker vs Taker PAPER ONLY)
// ---------------------------------------------------------------------------

async function fetchMarketTapeStrict(
	conditionId: string,
	yesTokenId: string,
	decisionStartMs: number,
	onErr: () => void,
): Promise<{
	readonly prints: MarketTradePrint[];
	readonly truncated: boolean;
	readonly coversStart: boolean;
}> {
	const pages: Array<Record<string, unknown>[]> = [];
	let cursor: string | null = null;
	let truncated = false;
	let done = false;
	for (let pg = 0; pg < 6; pg += 1) {
		if (timeLeft() <= 35_000) {
			truncated = true;
			break;
		}
		const qs = new URLSearchParams({
			condition: conditionId,
			taker_only: "true",
			limit: "1000",
		});
		if (cursor) qs.set("cursor", cursor);
		const res = await fetchJson<PaginatedV2<Record<string, unknown>>>(
			`${DATA_API}/v2/trades?${qs}`,
			onErr,
			{ minGapMs: 70, maxConc: 5, maxRetries: 2 },
		);
		if (res === null) {
			truncated = true;
			break;
		}
		const batch = Array.isArray(res.data) ? res.data : [];
		if (batch.length > 0) pages.push(batch);
		const next = extractNextCursor(res);
		if (!next || batch.length === 0) {
			done = true;
			break;
		}
		cursor = next;
		if (pg === 5) truncated = true;
	}
	const prints = normalizeAndDedupeMarketTradePages(pages, yesTokenId);
	const earliest = prints[0]?.tsMs ?? Number.POSITIVE_INFINITY;
	const coversStart =
		prints.length > 0 && earliest <= decisionStartMs + 30 * MIN_MS;
	return {
		prints,
		truncated: !done && truncated,
		coversStart: coversStart || done,
	};
}

function parseDescriptionStrikeHint(desc: string): number | null {
	const m =
		/(?:price to beat|opening price|start(?:ing)? price|reference price)[^$\d]{0,40}\$?([\d,]+(?:\.\d+)?)/i.exec(
			desc,
		);
	if (!m) return null;
	const v = Number((m[1] ?? "").replace(/,/g, ""));
	return Number.isFinite(v) && v > 0 ? v : null;
}

async function runBacktestMode(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const started = Date.now();
	const nowMs = Date.now();
	softDeadlineMs = started + opts.softDeadlineSec * 1000;
	const errs: Record<string, number> = {
		gamma: 0,
		trades: 0,
		bnSpot: 0,
		clobFd: 0,
	};
	const rec = (k: keyof typeof errs) => () => {
		errs[k] = (errs[k] ?? 0) + 1;
	};

	const targetDailyPerSym = Math.min(150, Math.ceil(opts.maxEvents * 0.35));
	const target1hClusters = Math.min(250, Math.ceil(opts.maxEvents * 0.55));

	// 1. Discover daily_above events (BTC=45, ETH=42)
	const dailyEvents: Array<{
		eventId: string;
		markets: GammaMarketMeta[];
	}> = [];
	for (const sid of [BTC_DAILY_SERIES_ID, ETH_DAILY_SERIES_ID]) {
		let off = 0;
		let got = 0;
		while (got < targetDailyPerSym && off < targetDailyPerSym * 3) {
			const lim = Math.min(100, Math.max(20, targetDailyPerSym - got));
			const page = await fetchJson<Record<string, unknown>[]>(
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${lim}&offset=${off}&order=endDate&ascending=false`,
				rec("gamma"),
			);
			if (!Array.isArray(page) || page.length === 0) break;
			for (const ev of page) {
				const rawMkts = Array.isArray(ev.markets) ? ev.markets : [];
				const parsedMkts = rawMkts
					.map((m) => parseGammaMarket(m as Record<string, unknown>, ev))
					.filter((m): m is GammaMarketMeta => {
						if (!m?.closed || !m.settlePrices || !m.yesTokenId) {
							return false;
						}
						if (m.endMs <= 0 || m.endMs > nowMs - 2 * HOUR_MS) return false;
						const sp = m.settlePrices[m.yesTokenId];
						if (sp !== 0 && sp !== 1) return false;
						return parseBtcEthDailyAboveTitle(m.question) !== null;
					});
				if (parsedMkts.length > 0) {
					dailyEvents.push({
						eventId: String(ev.id ?? parsedMkts[0]?.eventSlug ?? off),
						markets: parsedMkts,
					});
					got += 1;
				}
			}
			if (page.length < lim) break;
			off += page.length;
		}
	}

	// 2. Discover updown_1h events via tag_slug=up-or-down (>=4h spacing per cluster)
	const updown1hCands: Array<{
		eventId: string;
		clusterId: string;
		symbol: "BTCUSDT" | "ETHUSDT";
		windowStartMs: number;
		windowEndMs: number;
		meta: GammaMarketMeta;
		descStrikeHint: number | null;
	}> = [];
	const seen1hClusterHour = new Set<string>();
	const chosen1hHourSlots: number[] = [];
	const updown1hSampleTitles: string[] = [];
	for (
		let off = 0;
		off < 1500 && updown1hCands.length < target1hClusters * 2;
		off += 100
	) {
		if (timeLeft() <= 120_000) break;
		const page = await fetchJson<Record<string, unknown>[]>(
			`${GAMMA_API}/events?closed=true&tag_slug=up-or-down&limit=100&offset=${off}&order=endDate&ascending=false`,
			rec("gamma"),
		);
		if (!Array.isArray(page) || page.length === 0) break;
		for (const ev of page) {
			const rawMkts = Array.isArray(ev.markets) ? ev.markets : [];
			for (const rawM of rawMkts) {
				const meta = parseGammaMarket(rawM as Record<string, unknown>, ev);
				if (!meta?.closed || !meta.settlePrices || !meta.yesTokenId) {
					continue;
				}
				if (updown1hSampleTitles.length < 5 && meta.question) {
					updown1hSampleTitles.push(meta.question);
				}
				const sp = meta.settlePrices[meta.yesTokenId];
				if (sp !== 0 && sp !== 1) continue;
				const parsed = parseUpdown1hTitleWindow(meta.question, meta.endMs);
				if (!parsed) continue;
				if (
					meta.endMs <= 0 ||
					Math.abs(meta.endMs - parsed.windowEndMs) > 15 * MIN_MS
				) {
					continue;
				}
				if (parsed.windowEndMs > nowMs - 2 * HOUR_MS) continue;
				const hourKey = new Date(parsed.windowStartMs)
					.toISOString()
					.slice(0, 13);
				const clusterKey = `${hourKey}:${parsed.symbol}`;
				if (seen1hClusterHour.has(clusterKey)) continue;
				if (
					!seen1hClusterHour.has(hourKey) &&
					chosen1hHourSlots.some(
						(h) => Math.abs(h - parsed.windowStartMs) < 4 * HOUR_MS,
					)
				) {
					continue;
				}
				if (
					chosen1hHourSlots.length >= target1hClusters &&
					!seen1hClusterHour.has(hourKey)
				) {
					continue;
				}
				if (!seen1hClusterHour.has(hourKey)) {
					seen1hClusterHour.add(hourKey);
					chosen1hHourSlots.push(parsed.windowStartMs);
				}
				seen1hClusterHour.add(clusterKey);
				updown1hCands.push({
					eventId: String(ev.id ?? meta.conditionId),
					clusterId: `updown_1h:${hourKey}`,
					symbol: parsed.symbol,
					windowStartMs: parsed.windowStartMs,
					windowEndMs: parsed.windowEndMs,
					meta,
					descStrikeHint: parseDescriptionStrikeHint(meta.description),
				});
			}
		}
		if (page.length < 100) break;
	}

	// Determine global Binance 1h span
	let minMs = Number.POSITIVE_INFINITY;
	let maxMs = Number.NEGATIVE_INFINITY;
	for (const ev of dailyEvents) {
		for (const m of ev.markets) {
			if (m.endMs - 6 * HOUR_MS < minMs) minMs = m.endMs - 6 * HOUR_MS;
			if (m.endMs > maxMs) maxMs = m.endMs;
		}
	}
	for (const c of updown1hCands) {
		if (c.windowStartMs < minMs) minMs = c.windowStartMs;
		if (c.windowEndMs > maxMs) maxMs = c.windowEndMs;
	}
	if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
		return {
			mode: "backtest",
			verdict: {
				verdict: "UNPROVEN",
				capitalGate: "BLOCK RELEASE",
				reason: "No resolved daily_above or updown_1h markets discovered.",
			},
			discovery: {
				dailyEvents: dailyEvents.length,
				updown1hCands: updown1hCands.length,
			},
			errorsBySource: errs,
		};
	}

	const h1BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();
	const rvBySym = new Map<"BTCUSDT" | "ETHUSDT", HourlyRealizedVarianceBar[]>();
	for (const sym of ["BTCUSDT", "ETHUSDT"] as const) {
		const k1h = await fetchBinanceKlinesRange(
			BINANCE_API,
			"/api/v3/klines",
			sym,
			"1h",
			minMs - 8 * DAY_MS,
			maxMs + 2 * HOUR_MS,
			rec("bnSpot"),
			{ maxChunks: 20 },
		);
		h1BySym.set(sym, k1h);
		rvBySym.set(sym, aggregateKlinesToHourlyRv(k1h));
	}

	// Causally select up to 2 midband daily_above strikes per event near p*=0.45 and p*=0.80
	interface PendingMkt {
		readonly conditionId: string;
		readonly eventId: string;
		readonly clusterId: string;
		readonly family: MidbandFamily;
		readonly symbol: "BTCUSDT" | "ETHUSDT";
		readonly direction: "above" | "below";
		readonly strike: number | null;
		readonly yesTokenId: string;
		readonly decisionStartMs: number;
		readonly endMs: number;
		readonly tickSize: number;
		readonly outcome: 0 | 1;
		readonly descStrikeHint: number | null;
	}
	const pending: PendingMkt[] = [];
	const seenCid = new Set<string>();
	for (const ev of dailyEvents) {
		const cands: Array<{ m: PendingMkt; pApprox: number }> = [];
		for (const meta of ev.markets) {
			if (seenCid.has(meta.conditionId)) continue;
			const spec = parseBtcEthDailyAboveTitle(meta.question);
			if (!spec) continue;
			const decisionStartMs = meta.endMs - 6 * HOUR_MS;
			const k1h = h1BySym.get(spec.symbol) ?? [];
			const rvBars = rvBySym.get(spec.symbol) ?? [];
			const spIdx = causalLastIdx(k1h, decisionStartMs, (b) => b.closeMs);
			const rv = computeCausalRvAt(rvBars, decisionStartMs);
			if (spIdx < 0 || !rv) continue;
			const spotBar = k1h[spIdx] as Kline;
			const res = evaluateCryptoDistributionFairValue(
				{
					contractKind: "digital_above",
					direction: spec.direction,
					strike: spec.strike,
					spot: spotBar.close,
					spotObservedAtMs: spotBar.closeMs,
					sigmaShortAnn: rv.rv24,
					sigmaLongAnn: rv.rv7,
					sigmaObservedAtMs: rv.obsMs,
					expiryAtMs: meta.endMs,
					asOfMs: decisionStartMs,
				},
				{
					...DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
					maxSpotAgeMs: 2 * HOUR_MS,
					maxSigmaAgeMs: 2 * HOUR_MS,
				},
			);
			if (!res.ok) continue;
			const p = res.pStar;
			if (p < 0.2 || p > 0.95) continue;
			const sp = meta.settlePrices?.[meta.yesTokenId];
			if (sp !== 0 && sp !== 1) continue;
			const dayKey = new Date(meta.endMs).toISOString().slice(0, 10);
			cands.push({
				pApprox: p,
				m: {
					conditionId: meta.conditionId,
					eventId: ev.eventId,
					clusterId: `daily_above:${dayKey}`,
					family: "daily_above",
					symbol: spec.symbol,
					direction: spec.direction,
					strike: spec.strike,
					yesTokenId: meta.yesTokenId,
					decisionStartMs,
					endMs: meta.endMs,
					tickSize: meta.tickSize,
					outcome: sp as 0 | 1,
					descStrikeHint: null,
				},
			});
		}
		const near45 = [...cands]
			.filter((c) => c.pApprox >= 0.2 && c.pApprox <= 0.65)
			.sort(
				(a, b) => Math.abs(a.pApprox - 0.45) - Math.abs(b.pApprox - 0.45),
			)[0];
		const near80 = [...cands]
			.filter((c) => c.pApprox > 0.65 && c.pApprox <= 0.95)
			.sort((a, b) => Math.abs(a.pApprox - 0.8) - Math.abs(b.pApprox - 0.8))[0];
		for (const pick of [near45, near80]) {
			if (pick && !seenCid.has(pick.m.conditionId)) {
				seenCid.add(pick.m.conditionId);
				pending.push(pick.m);
			}
		}
	}
	for (const c of updown1hCands) {
		if (seenCid.has(c.meta.conditionId)) continue;
		const sp = c.meta.settlePrices?.[c.meta.yesTokenId];
		if (sp !== 0 && sp !== 1) continue;
		seenCid.add(c.meta.conditionId);
		pending.push({
			conditionId: c.meta.conditionId,
			eventId: c.eventId,
			clusterId: c.clusterId,
			family: "updown_1h",
			symbol: c.symbol,
			direction: "above",
			strike: null,
			yesTokenId: c.meta.yesTokenId,
			decisionStartMs: c.windowStartMs,
			endMs: c.windowEndMs,
			tickSize: c.meta.tickSize,
			outcome: sp as 0 | 1,
			descStrikeHint: c.descStrikeHint,
		});
	}

	// Fetch merged Binance 1m windows covering all pending markets
	const m1Wins: Record<
		"BTCUSDT" | "ETHUSDT",
		Array<{ s: number; e: number }>
	> = {
		BTCUSDT: [],
		ETHUSDT: [],
	};
	for (const pm of pending) {
		m1Wins[pm.symbol].push({
			s: pm.decisionStartMs - 5 * MIN_MS,
			e: pm.endMs + 5 * MIN_MS,
		});
	}
	const m1BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();
	for (const sym of ["BTCUSDT", "ETHUSDT"] as const) {
		const merged = mergeWindows(m1Wins[sym], 15 * MIN_MS);
		const m1Map = new Map<number, Kline>();
		await mapPool(
			merged,
			4,
			async (w) => {
				const bars = await fetchBinanceKlinesRange(
					BINANCE_API,
					"/api/v3/klines",
					sym,
					"1m",
					w.s,
					w.e,
					rec("bnSpot"),
					{ maxChunks: 6, minRemainMs: 40_000 },
				);
				for (const b of bars) m1Map.set(b.openMs, b);
			},
			40_000,
		);
		m1BySym.set(
			sym,
			[...m1Map.values()].sort((a, b) => a.openMs - b.openMs),
		);
	}

	// Probe live CLOB fd per (family, asset) using up to 2 recent markets each
	const fdByFamSym = new Map<string, VenueFeeDescriptor>();
	for (const fam of ["daily_above", "updown_1h"] as const) {
		for (const sym of ["BTCUSDT", "ETHUSDT"] as const) {
			const cands = pending
				.filter((p) => p.family === fam && p.symbol === sym)
				.sort((a, b) => b.endMs - a.endMs)
				.slice(0, 2);
			let found: VenueFeeDescriptor | null = null;
			for (const c of cands) {
				const info = await fetchJson<{
					fd?: { r?: number; e?: number; to?: boolean } | null;
				}>(`${CLOB_API}/clob-markets/${c.conditionId}`, rec("clobFd"), {
					maxRetries: 1,
					minGapMs: 80,
					maxConc: 4,
				});
				const parsed = parseClobFeeResponse(info);
				if (parsed) {
					found = parsed.fd;
					break;
				}
			}
			fdByFamSym.set(`${fam}:${sym}`, found ?? LIVE_CRYPTO_FD);
		}
	}

	// Fetch taker_only=true trades per market & resolve causal strikes for updown_1h
	const markets: BacktestMarket[] = [];
	let excludedTruncated = 0;
	let excludedUncovered = 0;
	let excludedMissingStrike = 0;
	let strikeParityChecked = 0;
	let strikeParityMatched = 0;

	await mapPool(
		pending,
		5,
		async (pm) => {
			let strike = pm.strike;
			if (strike === null) {
				const m1 = m1BySym.get(pm.symbol) ?? [];
				strike = resolveOpeningStrikeFrom1mBars(m1, pm.decisionStartMs);
				if (strike === null) {
					excludedMissingStrike += 1;
					return;
				}
				if (pm.descStrikeHint !== null && pm.descStrikeHint > 0) {
					strikeParityChecked += 1;
					if (
						Math.abs(strike - pm.descStrikeHint) / pm.descStrikeHint <=
						0.002
					) {
						strikeParityMatched += 1;
					}
				}
			}
			const tape = await fetchMarketTapeStrict(
				pm.conditionId,
				pm.yesTokenId,
				pm.decisionStartMs,
				rec("trades"),
			);
			if (tape.truncated) {
				excludedTruncated += 1;
				return;
			}
			if (!tape.coversStart || tape.prints.length < 3) {
				excludedUncovered += 1;
				return;
			}
			markets.push({
				conditionId: pm.conditionId,
				eventId: pm.eventId,
				clusterId: pm.clusterId,
				family: pm.family,
				symbol: pm.symbol,
				direction: pm.direction,
				strike,
				yesTokenId: pm.yesTokenId,
				decisionStartMs: pm.decisionStartMs,
				endMs: pm.endMs,
				tickSize: pm.tickSize,
				fd: fdByFamSym.get(`${pm.family}:${pm.symbol}`) ?? LIVE_CRYPTO_FD,
				outcome: pm.outcome,
				prints: tape.prints,
			});
		},
		35_000,
	);

	// Chronological event-grouped split: DEV 30% / VAL 35% / HOLDOUT 35%
	const clusterMeta = new Map<string, number>();
	for (const m of markets) {
		const prev = clusterMeta.get(m.clusterId);
		if (prev === undefined || m.endMs > prev)
			clusterMeta.set(m.clusterId, m.endMs);
	}
	const splitItems = [...clusterMeta.entries()]
		.sort((a, b) => a[1] - b[1])
		.map(([eventId, eventEndMs]) => ({ eventId, eventEndMs }));
	const splitObs: CalibrationObservation[] = splitItems.map((it) => ({
		eventId: it.eventId,
		marketId: it.eventId,
		eventEndMs: it.eventEndMs,
		modelProb: 0.5,
		marketProb: 0.5,
		outcome: 0 as 0 | 1,
	}));
	const splitRes = assignChronologicalEventSplits(splitObs, {
		dev: 0.3,
		val: 0.35,
		holdout: 0.35,
	});
	const splitOfCluster = new Map<string, "DEV" | "VAL" | "HOLDOUT">();
	for (const row of splitRes.assigned) {
		splitOfCluster.set(row.eventId, row.split);
	}
	const devClusters = splitItems
		.filter((x) => splitOfCluster.get(x.eventId) === "DEV")
		.map((x) => x.eventId);
	const valClusters = splitItems
		.filter((x) => splitOfCluster.get(x.eventId) === "VAL")
		.map((x) => x.eventId);
	const holdoutClusters = splitItems
		.filter((x) => splitOfCluster.get(x.eventId) === "HOLDOUT")
		.map((x) => x.eventId);
	const oosClusters = [...valClusters, ...holdoutClusters];
	const overlapCount =
		splitRes.overlapCount +
		devClusters.filter(
			(c) => valClusters.includes(c) || holdoutClusters.includes(c),
		).length +
		valClusters.filter((c) => holdoutClusters.includes(c)).length;

	const marketsByCluster = new Map<string, BacktestMarket[]>();
	for (const m of markets) {
		const arr = marketsByCluster.get(m.clusterId);
		if (arr) arr.push(m);
		else marketsByCluster.set(m.clusterId, [m]);
	}
	const devStrictCutoffMs = computeDevStrictCutoffMs(markets, splitOfCluster);

	// Helper: causal pricing function parametrized by volScale + optional Platt logit cal
	const makePricer = (
		m: BacktestMarket,
		volScale: number,
		cal: LogitCalParams | null,
		profOverride?: DiurnalVarianceProfile | null,
	) => {
		const rvBars = rvBySym.get(m.symbol) ?? [];
		const prof =
			profOverride !== undefined
				? profOverride
				: buildDiurnalProfileCausal(rvBars, m.decisionStartMs);
		return (tMs: number, spot: number, spotObsMs: number): number | null => {
			if (tMs >= m.endMs || !Number.isFinite(spot) || spot <= 0) return null;
			const rv = computeCausalRvAt(rvBars, tMs);
			if (!rv) return null;
			const dm = prof
				? computeDiurnalVarianceMultiplier(tMs, m.endMs, prof)
				: 1;
			const res = evaluateCryptoDistributionFairValue(
				{
					contractKind: "digital_above",
					direction: m.direction,
					strike: m.strike,
					spot,
					spotObservedAtMs: spotObsMs,
					sigmaShortAnn: Math.max(0.05, rv.rv24 * volScale),
					sigmaLongAnn: Math.max(0.05, rv.rv7 * volScale),
					sigmaObservedAtMs: rv.obsMs,
					expiryAtMs: m.endMs,
					asOfMs: tMs,
					diurnalVarianceMultiplier: dm,
				},
				{
					...DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
					maxSpotAgeMs: 120_000,
					maxSigmaAgeMs: 2 * HOUR_MS,
				},
			);
			if (!res.ok) return null;
			return cal ? priceLogitCalibrated(res.pStar, cal) : res.pStar;
		};
	};

	// DEV calibration: volScaleDev minimizing Brier on DEV snapshots
	const devMarkets = markets.filter(
		(m) =>
			splitOfCluster.get(m.clusterId) === "DEV" && m.endMs <= devStrictCutoffMs,
	);
	const profByCond = new Map<string, DiurnalVarianceProfile | null>();
	for (const m of markets) {
		const rvBars = rvBySym.get(m.symbol) ?? [];
		profByCond.set(
			m.conditionId,
			buildDiurnalProfileCausal(rvBars, m.decisionStartMs),
		);
	}
	let bestVolScale = 1.0;
	let bestBrier = Number.POSITIVE_INFINITY;
	for (const vs of [0.8, 0.9, 1.0, 1.1, 1.25]) {
		let sumSq = 0;
		let cnt = 0;
		for (const m of devMarkets) {
			const bars = m1BySym.get(m.symbol) ?? [];
			const pricer = makePricer(m, vs, null, profByCond.get(m.conditionId));
			const span = m.endMs - m.decisionStartMs;
			for (const frac of [0.25, 0.5, 0.75]) {
				const t = m.decisionStartMs + Math.floor(span * frac);
				const b = getSpotAtOrBefore(bars, t, 120_000);
				if (!b) continue;
				const p = pricer(t, b.close, b.closeMs);
				if (p === null) continue;
				sumSq += (p - m.outcome) ** 2;
				cnt += 1;
			}
		}
		const brier = cnt > 0 ? sumSq / cnt : Number.POSITIVE_INFINITY;
		if (brier < bestBrier) {
			bestBrier = brier;
			bestVolScale = vs;
		}
	}
	const devCalPairs: Array<{ p: number; y: 0 | 1 }> = [];
	for (const m of devMarkets) {
		const bars = m1BySym.get(m.symbol) ?? [];
		const pricer = makePricer(
			m,
			bestVolScale,
			null,
			profByCond.get(m.conditionId),
		);
		const span = m.endMs - m.decisionStartMs;
		for (const frac of [0.25, 0.5, 0.75]) {
			const t = m.decisionStartMs + Math.floor(span * frac);
			const b = getSpotAtOrBefore(bars, t, 120_000);
			if (!b) continue;
			const p = pricer(t, b.close, b.closeMs);
			if (p !== null) devCalPairs.push({ p, y: m.outcome });
		}
	}
	const logitCalDev = fitLogitCalOnDev(devCalPairs);

	// Precompute O(1) causal p* lookup maps once per market (raw & calibrated)
	const rawPMapByCond = new Map<string, Map<number, number>>();
	const calPMapByCond = new Map<string, Map<number, number>>();
	for (const m of markets) {
		const bars = m1BySym.get(m.symbol) ?? [];
		const pricerRaw = makePricer(
			m,
			bestVolScale,
			null,
			profByCond.get(m.conditionId),
		);
		const rawMap = new Map<number, number>();
		const calMap = new Map<number, number>();
		const loBar = firstAtOrAfterIdx(bars, m.decisionStartMs, (b) => b.closeMs);
		const hiBar = causalLastIdx(bars, m.endMs - MIN_MS, (b) => b.closeMs);
		if (loBar >= 0 && hiBar >= loBar) {
			for (let bi = loBar; bi <= hiBar; bi += 1) {
				const b = bars[bi] as Kline;
				const p = pricerRaw(b.closeMs, b.close, b.closeMs);
				if (p !== null) {
					rawMap.set(b.closeMs, p);
					calMap.set(b.closeMs, priceLogitCalibrated(p, logitCalDev));
				}
			}
		}
		rawPMapByCond.set(m.conditionId, rawMap);
		calPMapByCond.set(m.conditionId, calMap);
	}

	const runArmOnClusters = (
		arm: MidbandArmDef,
		clusters: readonly string[],
		stress: {
			readonly notionalMult?: number;
			readonly queueShares?: number;
			readonly tickOverride?: number;
			readonly latencyMs?: number;
			readonly halfSpread?: number;
		} = {},
	): ArmStats => {
		const trades: SimulatedMidbandTrade[] = [];
		for (const cid of clusters) {
			const ms = (marketsByCluster.get(cid) ?? []).filter(
				(m) => arm.familyFilter === "both" || m.family === arm.familyFilter,
			);
			if (ms.length === 0) continue;
			const perMktNotional =
				(DEFAULT_NOTIONAL_USD * (stress.notionalMult ?? 1)) / ms.length;
			for (const m of ms) {
				const bars = m1BySym.get(m.symbol) ?? [];
				const pMap =
					(arm.useCal ? calPMapByCond : rawPMapByCond).get(m.conditionId) ??
					new Map<number, number>();
				const pricer = (tMs: number): number | null => pMap.get(tMs) ?? null;
				const tr =
					arm.kind === "maker"
						? simulateMidbandMakerReprice({
								market: m,
								bars1m: bars,
								priceYesAt: pricer,
								minEdge: arm.minEdge,
								notionalUsd: perMktNotional,
								latencyMs: stress.latencyMs,
								queueShares: stress.queueShares,
								tickOverride: stress.tickOverride,
							})
						: simulateMidbandTakerCross({
								market: m,
								bars1m: bars,
								priceYesAt: pricer,
								minEdge: arm.minEdge,
								minImpulseBps: arm.minImpulseBps,
								notionalUsd: perMktNotional,
								latencyMs: stress.latencyMs,
								halfSpread: stress.halfSpread,
							});
				if (tr) trades.push(tr);
			}
		}
		return computeArmStats(arm, trades, clusters, CUMULATIVE_TRIALS);
	};

	const armsVal = MIDBAND_ARMS.map((a) => runArmOnClusters(a, valClusters));
	const armsHoldout = MIDBAND_ARMS.map((a) =>
		runArmOnClusters(a, holdoutClusters),
	);
	const armsOos = MIDBAND_ARMS.map((a) => runArmOnClusters(a, oosClusters));

	// Strictly select best maker and best taker on VAL ONLY (zero HOLDOUT peek)
	const valMakerPick = selectBestArmOnSplit(
		armsVal.filter((a) => a.kind === "maker"),
		20,
	).bestEligible;
	const valTakerPick = selectBestArmOnSplit(
		armsVal.filter((a) => a.kind === "taker_paper"),
		20,
	).bestEligible;
	const selMakerDef =
		MIDBAND_ARMS.find((a) => a.id === valMakerPick?.armId) ?? null;
	const selTakerDef =
		MIDBAND_ARMS.find((a) => a.id === valTakerPick?.armId) ?? null;
	const holdoutMakerArm =
		armsHoldout.find((a) => a.armId === selMakerDef?.id) ?? null;
	const holdoutTakerArm =
		armsHoldout.find((a) => a.armId === selTakerDef?.id) ?? null;

	// Stress tests on ALL arms on HOLDOUT (and summary OOS)
	const stressByArmHoldout: Record<string, Record<string, number>> = {};
	for (const a of MIDBAND_ARMS) {
		if (a.kind === "maker") {
			stressByArmHoldout[a.id] = {
				size50NetUsd: runArmOnClusters(a, holdoutClusters, {
					notionalMult: 0.5,
				}).netPnlUsd,
				queue200NetUsd: runArmOnClusters(a, holdoutClusters, {
					queueShares: 200,
				}).netPnlUsd,
				lat60sNetUsd: runArmOnClusters(a, holdoutClusters, {
					latencyMs: 60_000,
				}).netPnlUsd,
				tick010NetUsd: runArmOnClusters(a, holdoutClusters, {
					tickOverride: 0.01,
				}).netPnlUsd,
			};
		} else {
			stressByArmHoldout[a.id] = {
				size50NetUsd: runArmOnClusters(a, holdoutClusters, {
					notionalMult: 0.5,
				}).netPnlUsd,
				hs10NetUsd: runArmOnClusters(a, holdoutClusters, { halfSpread: 0.01 })
					.netPnlUsd,
				lat60sNetUsd: runArmOnClusters(a, holdoutClusters, {
					latencyMs: 60_000,
				}).netPnlUsd,
			};
		}
	}

	const buildPboMatrix = (
		arms: readonly ArmStats[],
		clusters: readonly string[],
	) =>
		arms.map((a) => {
			const map = new Map(a.clusterPnls.map((x) => [x.clusterId, x.pnl]));
			return clusters.map((cid) => map.get(cid) ?? 0);
		});
	const pboMakerHoldout = computeCscvPbo(
		buildPboMatrix(
			armsHoldout.filter((a) => a.kind === "maker"),
			holdoutClusters,
		),
		8,
		{ criterion: "tstat", excludeZeroLossInIs: true },
	);
	const pboTakerHoldout = computeCscvPbo(
		buildPboMatrix(
			armsHoldout.filter((a) => a.kind === "taker_paper"),
			holdoutClusters,
		),
		8,
		{ criterion: "tstat", excludeZeroLossInIs: true },
	);

	const mStress = selMakerDef ? (stressByArmHoldout[selMakerDef.id] ?? {}) : {};
	const tStress = selTakerDef ? (stressByArmHoldout[selTakerDef.id] ?? {}) : {};
	const makerVerdict = classifyMidbandVerdict({
		arm: holdoutMakerArm,
		pbo: pboMakerHoldout,
		size50NetUsd: mStress.size50NetUsd ?? Number.NEGATIVE_INFINITY,
		queue200NetUsd: mStress.queue200NetUsd ?? Number.NEGATIVE_INFINITY,
		lat60sNetUsd: mStress.lat60sNetUsd ?? Number.NEGATIVE_INFINITY,
		tick010NetUsd: mStress.tick010NetUsd ?? Number.NEGATIVE_INFINITY,
	});
	const takerPaperVerdict = classifyMidbandVerdict({
		arm: holdoutTakerArm,
		pbo: pboTakerHoldout,
		size50NetUsd: tStress.size50NetUsd ?? Number.NEGATIVE_INFINITY,
		hs10NetUsd: tStress.hs10NetUsd ?? Number.NEGATIVE_INFINITY,
		lat60sNetUsd: tStress.lat60sNetUsd ?? Number.NEGATIVE_INFINITY,
	});

	const compactArm = (a: ArmStats) => ({
		armId: a.armId,
		kind: a.kind,
		nTrades: a.nTrades,
		nEvents: a.nEvents,
		nLossEvents: a.nLossEvents,
		tailCensored: a.tailCensored,
		netPnlUsd: a.netPnlUsd,
		meanEventPnlUsd: a.meanEventPnlUsd,
		roiPct: a.roiPct,
		exBest3Usd: a.exBest3Usd,
		exBest5Usd: a.exBest5Usd,
		h1NetPnlUsd: a.h1NetPnlUsd,
		h2NetPnlUsd: a.h2NetPnlUsd,
		tStat: a.tStat,
		tBonfCum91: a.tBonfCum91,
		passesTBonf: a.passesTBonf,
		dsr: a.dsr,
		totalFeesUsd: a.totalFeesUsd,
		fiveTermPerShare: a.fiveTermPerShare,
	});

	return {
		mode: "backtest",
		elapsedSec: r1((Date.now() - started) / 1000),
		capitalGate: "BLOCK RELEASE",
		trialAccounting: {
			priorCumulativeTrials: PRIOR_CUMULATIVE_TRIALS,
			inRunTrials: IN_RUN_TRIALS,
			cumulativeTrials: CUMULATIVE_TRIALS,
		},
		discovery: {
			dailyEvents: dailyEvents.length,
			updown1hCands: updown1hCands.length,
			pendingMarkets: pending.length,
			includedMarkets: markets.length,
			dailyMarkets: markets.filter((m) => m.family === "daily_above").length,
			updown1hMarkets: markets.filter((m) => m.family === "updown_1h").length,
			excludedTruncated,
			excludedUncovered,
			excludedMissingStrike,
			strikeParityChecked,
			strikeParityMatched,
			strikeParityPct: pct(strikeParityMatched, strikeParityChecked),
			...(updown1hCands.length === 0 ? { updown1hSampleTitles } : {}),
			liveFdByFamSym: Object.fromEntries(
				[...fdByFamSym.entries()].map(([k, v]) => [k, v.rate]),
			),
		},
		splits: {
			nDevClusters: devClusters.length,
			nValClusters: valClusters.length,
			nHoldoutClusters: holdoutClusters.length,
			overlapCount,
			devStrictCutoffMs,
			volScaleDev: bestVolScale,
			devBrierBest: Number.isFinite(bestBrier) ? r4(bestBrier) : null,
			logitCalDev,
		},
		selectedOnVal: {
			maker: selMakerDef?.id ?? null,
			takerPaper: selTakerDef?.id ?? null,
		},
		pboMakerHoldout,
		pboTakerHoldout,
		makerVerdict,
		takerPaperVerdict,
		verdict: makerVerdict,
		armsHoldout: armsHoldout.map(compactArm),
		stressByArmHoldout,
		armsVal: armsVal.map(compactArm),
		armsOosSummary: armsOos.map((a) => ({
			armId: a.armId,
			nEvents: a.nEvents,
			netPnlUsd: a.netPnlUsd,
			tStat: a.tStat,
			dsr: a.dsr,
			totalFeesUsd: a.totalFeesUsd,
		})),
		errorsBySource: errs,
		httpStats: getHttpStatsSnapshot(),
	};
}

// ---------------------------------------------------------------------------
// Offline deterministic fixture mode + bounded serializer
// ---------------------------------------------------------------------------

export function runFixtureMode(): Record<string, unknown> {
	const t0 = Date.UTC(2026, 11, 15, 14, 0, 0);
	const m1Bars: Kline[] = [];
	const s1Bars: Kline[] = [];
	for (let i = -90; i <= 310; i += 1) {
		const spot = i < -5 ? 100_000 : 100_250;
		s1Bars.push({
			openMs: t0 + (i - 1) * 1000,
			open: spot,
			high: spot,
			low: spot,
			close: spot,
			closeMs: t0 + i * 1000,
		});
	}
	for (let i = -10; i <= 10; i += 1) {
		const spot = i < 0 ? 100_000 : 100_250;
		m1Bars.push({
			openMs: t0 + (i - 1) * MIN_MS,
			open: spot,
			high: spot,
			low: spot,
			close: spot,
			closeMs: t0 + i * MIN_MS,
		});
	}
	const sampleFill = analyzeGo1000MidbandFill({
		conditionId: "0xfixture1",
		family: "daily_above",
		band: "0.50_0.85",
		stratum: "topMaterial",
		fillTsMs: t0,
		sideYes: 1,
		fillPriceYes: 0.52,
		shares: 100,
		notionalUsd: 52,
		feePerShare: computePolymarketPerShareFee(0.52, LIVE_CRYPTO_FD, "taker"),
		settleYes: 1,
		expiryAtMs: t0 + 4 * HOUR_MS,
		contract: {
			symbol: "BTCUSDT",
			kind: "digital_above",
			direction: "above",
			strike: 100_100,
		},
		strikeResolved: 100_100,
		spot1s: s1Bars,
		spot1m: m1Bars,
		perp1m: m1Bars,
		tapePrints: [
			{
				tsMs: t0 - 10_000,
				price: 0.51,
				size: 100,
				wallet: "0x1",
				side: "BUY",
				tokenId: "y",
				txHash: "0x1",
				rawPrice: 0.51,
				rawSize: 100,
			},
			{
				tsMs: t0 + 60_000,
				price: 0.62,
				size: 100,
				wallet: "0x2",
				side: "BUY",
				tokenId: "y",
				txHash: "0x2",
				rawPrice: 0.62,
				rawSize: 100,
			},
		],
		rv24: 0.55,
		rv7: 0.55,
		rvObservedAtMs: t0,
		diurnalMult: 1,
	});
	const emptyArm = computeArmStats(
		MIDBAND_ARMS[0] as MidbandArmDef,
		[],
		[],
		CUMULATIVE_TRIALS,
	);
	const v = classifyMidbandVerdict({
		arm: emptyArm,
		pbo: {
			pbo: null,
			nBlocks: 8,
			nCombos: 0,
			nStrategies: 8,
			medianOosLogit: null,
			criterion: "tstat",
		},
		size50NetUsd: 0,
		lat60sNetUsd: 0,
		queue200NetUsd: 0,
		tick010NetUsd: 0,
	});
	return {
		mode: "fixture",
		capitalGate: "BLOCK RELEASE",
		trialAccounting: {
			priorCumulativeTrials: PRIOR_CUMULATIVE_TRIALS,
			inRunTrials: IN_RUN_TRIALS,
			cumulativeTrials: CUMULATIVE_TRIALS,
		},
		sampleFillMechanism: sampleFill.mechanism,
		sampleLeadSec: sampleFill.peakMoveLeadSec,
		verdict: v,
	};
}

export function serializeBounded(
	payload: Record<string, unknown>,
	maxBytes = MAX_RESULT_BYTES,
): string {
	let json = JSON.stringify(payload);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	const c = { ...payload } as Record<string, unknown>;
	delete c.armsOosSummary;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	delete c.armsVal;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	if (
		Array.isArray(c.midbandFamilyByRegime) &&
		c.midbandFamilyByRegime.length > 16
	) {
		c.midbandFamilyByRegime = c.midbandFamilyByRegime.slice(0, 16);
	}
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	if (Array.isArray(c.e0Peers) && c.e0Peers.length > 8) {
		c.e0Peers = c.e0Peers.slice(0, 8);
	}
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	return JSON.stringify({
		mode: payload.mode,
		truncated: true,
		originalBytes: Buffer.byteLength(json, "utf8"),
		verdict: payload.verdict ?? null,
		makerVerdict: payload.makerVerdict ?? null,
		takerPaperVerdict: payload.takerPaperVerdict ?? null,
	});
}

async function main(): Promise<void> {
	const opts = parseCliArgs(process.argv.slice(2));
	const out =
		opts.mode === "fixture"
			? runFixtureMode()
			: opts.mode === "forensics"
				? await runForensicsMode(opts)
				: await runBacktestMode(opts);
	const json = serializeBounded(out);
	const outFile = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outFile) {
		writeFileSync(outFile, json, "utf8");
		console.log(
			`[go1000-midband] wrote ${Buffer.byteLength(json, "utf8")} bytes`,
		);
	} else {
		console.log(json);
	}
	const v = out.verdict as
		| { verdict?: string; capitalGate?: string }
		| undefined;
	console.log(
		`[go1000-midband] done mode=${opts.mode} verdict=${v?.verdict ?? "OK"} gate=${v?.capitalGate ?? "BLOCK RELEASE"}`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	process.argv[1].length > 0 &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (process.env.POLY_RESEARCH_RESULT_FILE || isMain) {
	main().catch((err) => {
		console.error(
			"[go1000-midband] fatal:",
			err instanceof Error ? (err.stack ?? err.message) : String(err),
		);
		process.exit(1);
	});
}
