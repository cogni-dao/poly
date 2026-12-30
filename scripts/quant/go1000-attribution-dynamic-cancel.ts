#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/go1000-attribution-dynamic-cancel.ts
 * Purpose: Standalone hosted EU `poly-sandbox` research harness answering two
 *   mechanism questions for `spike.5050` / `story.5074`:
 *     1) `--mode attribution`: 100% fill-level attribution of `trader-go1000`'s
 *        realized ledger (`/v2/user-pnl` anchor, CLOSED+REDEEMABLE+OPEN, Trap #13
 *        maker/taker count/share/notional, FIFO hold-to-settle vs SELL/MERGE,
 *        pre- vs post-fee regime + live CLOB `fd` repricing, Type-II <20% residual).
 *     2) `--mode dynamic-cancel`: PIT-clean BTC/ETH barrier corpus (apples-to-apples
 *        vs PR #1017 Run 8 `8334b52a`) testing causal dynamic Binance 1m/5m
 *        cancel-on-spot-approach (`logDist`/`zDist`/`minEdgeCancel`/15m-move/maxHold)
 *        + jump-calibrated `p_hat` + BTC-only vs ETH jump-regime filter ablation.
 * Scope: Sterile standalone scripts/quant/ CLI (zero imports of sibling research
 *   scripts or `polymarket-research-lib`; pure `../../app/src/features/fair-value`
 *   only). Node 22 `--permission` safe (`node:fs`, `node:path`, `node:url` + fetch).
 *   Zero edits to `app/`, `sidecars/`, or `packages/`.
 * Invariants:
 *   - Trap #2: cursor pagination via `pagination.next_cursor ?? next_cursor`.
 *   - Trap #3: Gamma uses `order=endDate&ascending=false`, never `closedTime`.
 *   - Trap #4: Barrier start strictly from per-market `m.startDate`/title range.
 *   - Trap #5: Full `condition_id` / `conditionId` keys everywhere.
 *   - Trap #7: Persist Gamma `orderPriceMinTickSize`; stress-test `0.01` vs `0.001`.
 *   - Trap #11: Exact finite-df Student-t Bonferroni (`N_cum=75`), DSR, CSCV PBO.
 *   - Trap #12: Anchor wallet totals on `/v2/user-pnl`; flag `|driftPct| > 5%`.
 *   - Trap #13: Separate maker count%, share%, and notional% via multiset match.
 *   - Lockbox tape untouched; live capital stays BLOCK RELEASE.
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/work/items/story.5074,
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
	type CryptoFittedSviExpirySlice,
	clampProb,
	computeAnnualizedForwardCarry,
	computeCarryAnchoredForward,
	computeDiurnalVarianceFraction,
	computeDiurnalVarianceMultiplier,
	computePolymarketPerShareFee,
	computeRealizedVolFromHourlyRv,
	cryptoDistributionFairValueModel,
	type DiurnalVarianceProfile,
	evaluateCryptoDistributionFairValue,
	evaluateFairValueCalibration,
	fitRawSviSlice,
	type HourlyRealizedVarianceBar,
	type HourlyVarianceSample,
	normCdf,
	normInv,
	oneTouchDriftedGbmProb,
	oneTouchReflectionProb,
	type SviFitPoint,
	type SviSliceParams,
	type VenueFeeDescriptor,
} from "../../app/src/features/fair-value";

export const DEFAULT_GO1000_WALLET =
	"0x20f35464cb70c0a0b1c4baa512c119875b1737f8";
export const MAKER_PRIMARY_LABEL = "MAKER_ONLY ($0 FEE, PRIMARY)" as const;
export const TAKER_DIAGNOSTIC_FLAG =
	"🚩 TAKER — PAYS FEE, BLOCKED ON PROD" as const;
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
export const FROZEN_DEV_VRP_RATIO = 0.666;
export const PRIOR_CUMULATIVE_TRIALS = 55;
export const IN_RUN_TRIALS = 20;
export const CUMULATIVE_TRIALS = PRIOR_CUMULATIVE_TRIALS + IN_RUN_TRIALS;
export const DEFAULT_NOTIONAL_USD = 100;

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const BINANCE_FAPI = "https://fapi.binance.com";
const DERIBIT_API = "https://www.deribit.com/api/v2/public";
const DERIBIT_HIST_API = "https://history.deribit.com/api/v2/public";
const SEED_BARRIER_SERIES = [10200, 11297, 10151, 10152] as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;
const ONE_MIN_YEARS = 1 / (365 * 24 * 60);
const CORPUS_START_MS = Date.UTC(2024, 0, 1, 0, 0, 0);
const FEE_REGIME_NOV20_SEC = Math.floor(Date.UTC(2026, 10, 20, 0, 0, 0) / 1000);
const FEE_REGIME_DEC09_SEC = Math.floor(Date.UTC(2026, 11, 9, 0, 0, 0) / 1000);

const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const r6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const sleep = (ms: number): Promise<void> =>
	new Promise((res) => setTimeout(res, ms));
const clampAbs = (v: number, lim: number): number =>
	Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0;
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
const median = (xs: readonly number[]): number | null => {
	const f = xs.filter(Number.isFinite).sort((a, b) => a - b);
	if (f.length === 0) return null;
	const m = f.length >> 1;
	return f.length % 2 === 1 ? (f[m] ?? 0) : ((f[m - 1] ?? 0) + (f[m] ?? 0)) / 2;
};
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

export type CliMode = "fixture" | "attribution" | "dynamic-cancel";
export type AssetScope = "btc_eth" | "core4" | "all";
export type BarrierCadence = "daily" | "weekly" | "monthly" | "quarterly_plus";
export type TickMode = "market" | "fine_001" | "coarse_010";

export interface CliArgs {
	readonly mode: CliMode;
	readonly wallet: string;
	readonly assets: AssetScope;
	readonly maxEvents: number;
	readonly maxBackfillConditions: number;
	readonly softDeadlineSec: number;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
	const get = (flag: string, def: string): string => {
		const i = argv.indexOf(flag);
		if (i === -1) return def;
		const v = argv[i + 1];
		if (!v || v.startsWith("--")) throw new Error(`missing value for ${flag}`);
		return v;
	};
	const mode = get("--mode", "fixture") as CliMode;
	if (
		mode !== "fixture" &&
		mode !== "attribution" &&
		mode !== "dynamic-cancel"
	) {
		throw new Error(`invalid --mode: ${mode}`);
	}
	const wallet = get("--wallet", DEFAULT_GO1000_WALLET).toLowerCase();
	if (!/^0x[a-f0-9]{40}$/.test(wallet)) {
		throw new Error(`invalid --wallet: ${wallet}`);
	}
	const assets = get("--assets", "btc_eth") as AssetScope;
	if (assets !== "btc_eth" && assets !== "core4" && assets !== "all") {
		throw new Error(`invalid --assets: ${assets}`);
	}
	const maxEvents = Math.floor(Number(get("--max-events", "0")));
	if (!Number.isFinite(maxEvents) || maxEvents < 0) {
		throw new Error("invalid --max-events");
	}
	const maxBackfillConditions = Math.floor(
		Number(get("--max-backfill-conditions", "450")),
	);
	if (
		!Number.isFinite(maxBackfillConditions) ||
		maxBackfillConditions < 0 ||
		maxBackfillConditions > 2000
	) {
		throw new Error("invalid --max-backfill-conditions");
	}
	const softDeadlineSec = Math.floor(Number(get("--soft-deadline-s", "780")));
	if (!Number.isFinite(softDeadlineSec) || softDeadlineSec < 30) {
		throw new Error("invalid --soft-deadline-s");
	}
	return {
		mode,
		wallet,
		assets,
		maxEvents,
		maxBackfillConditions,
		softDeadlineSec,
	};
}

// ---------------------------------------------------------------------------
// Shared polite HTTP client & binary search helper
// ---------------------------------------------------------------------------

const hostState = new Map<string, { nextMs: number; inFlight: number }>();
const httpStats = { ok: 0, err: 0, retries: 0, notFound: 0 };
let softDeadlineMs = Date.now() + 780_000;
const timeLeft = (): number => softDeadlineMs - Date.now();

export interface HttpRequestOpts {
	readonly maxRetries?: number;
	readonly minGapMs?: number;
	readonly maxConc?: number;
	readonly timeoutMs?: number;
	readonly ignoreHttp400?: boolean;
	readonly fetchImpl?: typeof fetch;
	readonly sleepFn?: (ms: number) => Promise<void>;
	readonly nowFn?: () => number;
	readonly deadlineMs?: number;
}

export function resetHttpStateForTests(): void {
	hostState.clear();
	httpStats.ok = 0;
	httpStats.err = 0;
	httpStats.retries = 0;
	httpStats.notFound = 0;
}

export function getHttpStatsSnapshot() {
	return { ...httpStats };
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
					headers: { "user-agent": "poly-go1000-attr-dyncancel/1.0" },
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
				if (res.status === 451 || res.status === 403) return null;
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
// Exact statistics: 5-term markout, Student-t Bonferroni, DSR, CSCV PBO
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
	readonly settlementOutcome: 0 | 1;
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
	trialCount: number,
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
	trials: number,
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
	readonly criterion?: "tstat" | "mean";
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
			const row = eventReturnsByStrat[i] as readonly number[];
			const slice = row.slice(lo, hi);
			(blocks[i] as number[][]).push(slice);
			let sum = 0;
			for (let e = 0; e < slice.length; e += 1) sum += slice[e] ?? 0;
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
			const useLossFilter =
				excludeZeroLossInIs && hasLossIs.some((flag) => flag);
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
				const v = oosScores[i] ?? 0;
				if (v < chosenOos - 1e-12) less += 1;
				else if (Math.abs(v - chosenOos) <= 1e-12) eq += 1;
			}
			const rank = less + (eq + 1) / 2;
			const w = Math.max(1e-4, Math.min(1 - 1e-4, rank / (k + 1)));
			logits.push(Math.log(w / (1 - w)));
			return;
		}
		for (let b = start; b <= s - (half - picked.length); b += 1) {
			picked.push(b);
			choose(b + 1, picked);
			picked.pop();
		}
	};
	choose(0, []);
	const under = logits.filter((l) => l <= 0).length;
	const medL = median(logits);
	return {
		pbo: logits.length > 0 ? r4(under / logits.length) : null,
		nBlocks: s,
		nCombos: logits.length,
		nStrategies: k,
		medianOosLogit: medL !== null ? r4(medL) : null,
		criterion,
	};
}

// ---------------------------------------------------------------------------
// STUDY 1: 100% Fill-Level Attribution of trader-go1000
// ---------------------------------------------------------------------------

export type Go1000Family =
	| "barrier"
	| "daily_above"
	| "hourly_above"
	| "updown_1h4h1d"
	| "updown_5m15m"
	| "bucket"
	| "crypto_other"
	| "non_crypto";
export type Go1000Cadence =
	| "5m"
	| "15m"
	| "1h"
	| "4h"
	| "daily"
	| "weekly"
	| "monthly"
	| "other";
export type Go1000Asset = "BTC" | "ETH" | "SOL" | "XRP" | "OTHER";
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
export type ExitModeBucket =
	| "hold_to_settle_only"
	| "partial_sell_plus_settle"
	| "full_early_sell"
	| "merge_involved"
	| "no_fill_backfill_tail";
export type ExecRoleBucket =
	| "taker_only"
	| "maker_only"
	| "mixed_maker_taker"
	| "unreconciled";

export const FINE_PRICE_BAND_ORDER: readonly FinePriceBand[] = [
	"lt_0.05",
	"0.05_0.20",
	"0.20_0.50",
	"0.50_0.85",
	"0.85_0.95",
	"0.95_0.995",
	"gt_0.995",
];

export interface UserPnlPoint {
	readonly timestamp: number;
	readonly realized_pnl?: number;
	readonly percent_realized_pnl?: number | null;
	readonly unrealized_pnl?: number;
	readonly position_pnl?: number;
	readonly fees_refunded?: number;
	readonly maker_rebate?: number;
	readonly taker_rebate?: number;
	readonly reward_income?: number;
	readonly wallet_income?: number;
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
	readonly current_value?: number;
	readonly realized_pnl?: number;
	readonly percent_realized_pnl?: number | null;
	readonly unrealized_pnl?: number;
	readonly status: string;
	readonly redeemable?: boolean;
	readonly negative_risk?: boolean;
	readonly title?: string;
	readonly slug?: string;
	readonly event_id?: string;
	readonly event_slug?: string;
	readonly event_title?: string;
	readonly outcome?: string;
	readonly outcome_index?: number;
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
export interface ActivityRowV2 {
	readonly transaction_hash?: string;
	readonly condition_id?: string;
	readonly token_id?: string;
	readonly type?: string;
	readonly side?: string;
	readonly size?: number;
	readonly usdc_size?: number;
	readonly price?: number;
	readonly timestamp?: number;
}
interface PaginatedV2<T> {
	readonly data?: T[];
	readonly pagination?: { readonly next_cursor?: string | null };
	readonly next_cursor?: string | null;
}

export interface ClassifiedGo1000Position {
	readonly tokenId: string;
	readonly conditionId: string;
	readonly eventId: string;
	readonly status: "CLOSED" | "REDEEMABLE" | "OPEN";
	readonly family: Go1000Family;
	readonly cadence: Go1000Cadence;
	readonly asset: Go1000Asset;
	readonly otherAssetTag: string | null;
	readonly priceBand: FinePriceBand;
	readonly feeDateRegime: FeeDateRegime;
	readonly hasRecordedFee: boolean;
	readonly title: string;
	readonly slug: string;
	readonly eventTsSec: number;
	readonly avgPrice: number;
	readonly shares: number;
	readonly currentSize: number;
	readonly currentPrice: number;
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
	buyMakerShares: number;
	buyTakerShares: number;
	sellMakerShares: number;
	sellTakerShares: number;
}

export function emptyTrap13(): Trap13Accumulator {
	return {
		makerCount: 0,
		takerCount: 0,
		makerShares: 0,
		takerShares: 0,
		makerNotional: 0,
		takerNotional: 0,
		buyMakerShares: 0,
		buyTakerShares: 0,
		sellMakerShares: 0,
		sellTakerShares: 0,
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
	dst.buyMakerShares += src.buyMakerShares;
	dst.buyTakerShares += src.buyTakerShares;
	dst.sellMakerShares += src.sellMakerShares;
	dst.sellTakerShares += src.sellTakerShares;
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
		buyMakerSharePct: pct(
			acc.buyMakerShares,
			acc.buyMakerShares + acc.buyTakerShares,
		),
		sellMakerSharePct: pct(
			acc.sellMakerShares,
			acc.sellMakerShares + acc.sellTakerShares,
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

function parsePosTsSec(r: PositionRowV2): number {
	return (
		toTsSec(r.timestamp) || toTsSec(r.last_event_at) || toTsSec(r.end_date) || 0
	);
}

const CRYPTO_WORD_RE =
	/\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|ripple|dogecoin|doge|bnb|crypto|cardano|ada|sui|avalanche|avax|hyperliquid|hype|chainlink|link|litecoin|ltc|zcash|zec|ethena|ena|uniswap|uni|tron|trx|toncoin|ton|aave|pepe|shib|stellar|xlm|polkadot|dot|arbitrum|arb|optimism|op)\b/i;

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
		if (/\b(5m|15m|5-minute|15-minute|5 min|15 min)\b/.test(text)) {
			return "updown_5m15m";
		}
		const spanMin = parseTitleTimeSpanMinutes(title);
		if (spanMin === 5 || spanMin === 15) return "updown_5m15m";
		return "updown_1h4h1d";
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
}): { readonly asset: Go1000Asset; readonly otherTag: string | null } {
	const text =
		`${row.title ?? ""} ${row.event_title ?? ""} ${row.slug ?? ""} ${row.event_slug ?? ""}`.toLowerCase();
	if (/\b(bitcoin cash|bch)\b/.test(text)) {
		return { asset: "OTHER", otherTag: "BCH" };
	}
	const hits: Go1000Asset[] = [];
	if (/\b(bitcoin|btc)\b/.test(text)) hits.push("BTC");
	if (/\b(ethereum|eth)\b/.test(text)) hits.push("ETH");
	if (/\b(solana|sol)\b/.test(text)) hits.push("SOL");
	if (/\b(xrp|ripple)\b/.test(text)) hits.push("XRP");
	if (hits.length === 1) {
		return { asset: hits[0] as Go1000Asset, otherTag: null };
	}
	if (hits.length > 1) return { asset: "OTHER", otherTag: "MULTI" };
	const others: readonly [RegExp, string][] = [
		[/\b(dogecoin|doge)\b/, "DOGE"],
		[/\b(bnb|binance coin)\b/, "BNB"],
		[/\b(hyperliquid|hype)\b/, "HYPE"],
		[/\b(sui)\b/, "SUI"],
		[/\b(chainlink|link)\b/, "LINK"],
		[/\b(cardano|ada)\b/, "ADA"],
		[/\b(avalanche|avax)\b/, "AVAX"],
		[/\b(litecoin|ltc)\b/, "LTC"],
		[/\b(zcash|zec)\b/, "ZEC"],
		[/\b(tron|trx)\b/, "TRX"],
	];
	for (const [re, tag] of others) {
		if (re.test(text)) return { asset: "OTHER", otherTag: tag };
	}
	return { asset: "OTHER", otherTag: "UNKNOWN" };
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

export function fdKeyForPosition(p: {
	readonly family: Go1000Family;
	readonly asset: Go1000Asset;
	readonly cadence: Go1000Cadence;
}): string {
	return `${p.family}:${p.asset}:${p.cadence}`;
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
	const fd = info.fd;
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
	return {
		fd: { rate: 0, exponent: 1, takerOnly: true },
		basis: "live_clob_fd_null_zero",
	};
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
	const decode = (v: unknown): unknown[] | null => {
		if (Array.isArray(v)) return v;
		if (typeof v !== "string") return null;
		try {
			const p: unknown = JSON.parse(v);
			return Array.isArray(p) ? p : null;
		} catch {
			return null;
		}
	};
	const tokens = decode(market.clobTokenIds);
	const prices = decode(market.outcomePrices);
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
): ClassifiedGo1000Position | null {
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
			won = economicPnlUsd > 0;
			settlePrice = won ? 1 : 0;
		}
	} else {
		shares = currentSize > 0 ? currentSize : totalSize;
		const costBasis = totalCost > 0 ? totalCost : entryCost + entryFees;
		notionalUsd = costBasis > 0 ? costBasis : shares * avgPrice;
		if (status === "REDEEMABLE" && hasGamma) {
			settlePrice = gammaSettlePrice as number;
			economicPnlUsd = currentSize * settlePrice - costBasis;
			won = settlePrice >= 0.99 ? true : settlePrice <= 0.01 ? false : null;
		} else {
			const mktValue =
				currentSize >= 0 && hasCp
					? currentSize * currentPrice
					: num(row.current_value);
			economicPnlUsd = mktValue - costBasis;
			if (status === "OPEN") {
				settlePrice = currentPrice;
				won = null;
			} else if (hasCp && currentPrice >= 0.99) {
				settlePrice = 1;
				won = true;
			} else if (hasCp && currentPrice <= 0.01) {
				settlePrice = 0;
				won = false;
			} else if (hasCp && Math.abs(currentPrice - 0.5) <= 0.02) {
				settlePrice = 0.5;
				won = null;
			} else {
				settlePrice = currentPrice >= 0.5 ? 1 : 0;
				won = settlePrice >= 0.5;
			}
		}
	}
	const { asset, otherTag } = classifyGo1000Asset(row);
	const family = classifyGo1000Family(row);
	const cadence = classifyGo1000Cadence(row);
	const eventTsSec = parsePosTsSec(row);
	return {
		tokenId: row.token_id,
		conditionId,
		eventId: String(row.event_id ?? row.event_slug ?? conditionId),
		status,
		family,
		cadence,
		asset,
		otherAssetTag: otherTag,
		priceBand: classifyFinePriceBand(avgPrice),
		feeDateRegime: classifyFeeDateRegime(eventTsSec),
		hasRecordedFee: entryFees > 1e-6,
		title: String(row.title ?? ""),
		slug: String(row.slug ?? ""),
		eventTsSec,
		avgPrice,
		shares,
		currentSize,
		currentPrice,
		notionalUsd,
		recordedEntryFeeUsd: entryFees,
		economicPnlUsd,
		settlePrice,
		won,
	};
}

export interface ConditionFillRecon {
	readonly conditionId: string;
	readonly fillCount: number;
	readonly buyShares: number;
	readonly sellShares: number;
	readonly buyNotionalUsd: number;
	readonly sellNotionalUsd: number;
	readonly earlySellPnlUsd: number;
	readonly earlySellShares: number;
	readonly mergePnlUsd: number;
	readonly mergedShares: number;
	readonly holdToSettlePnlUsd: number;
	readonly holdShares: number;
	readonly fifoGrossPnlUsd: number;
	readonly fifoNetPnlUsd: number;
	readonly recordedFeeUsd: number;
	readonly liveFdBuyFeeUsd: number;
	readonly liveFdSellFeeUsd: number;
	readonly liveFdRepricedFeeUsd: number;
	readonly positionEconomicPnlUsd: number;
	readonly fillReconResidualUsd: number;
	readonly exitBucket: ExitModeBucket;
	readonly execRole: ExecRoleBucket;
	readonly takerDataUnreconciled: boolean;
	readonly trap13: Trap13Accumulator;
	readonly byBandTrap13: Record<FinePriceBand, Trap13Accumulator>;
	readonly byBandHoldPnl: Record<FinePriceBand, number>;
	readonly byBandSellPnl: Record<FinePriceBand, number>;
	readonly byBandMergePnl: Record<FinePriceBand, number>;
	readonly byBandLiveFdBuyFeeUsd: Record<FinePriceBand, number>;
	readonly byBandLiveFdSellFeeUsd: Record<FinePriceBand, number>;
	readonly byBandLiveFdFeeUsd: Record<FinePriceBand, number>;
	readonly firstFillTsByToken: Record<string, number>;
	readonly multiTokenCondition: boolean;
	readonly hasMergeActivity: boolean;
	readonly hasSplitOrConvActivity: boolean;
}

const tradeKey = (t: TradeRowV2): string =>
	`${String(t.transaction_hash ?? "").toLowerCase()}:${t.token_id ?? ""}:${String(t.side ?? "").toUpperCase()}:${r4(num(t.size))}:${r4(num(t.price))}`;

export function dedupeTradePages(
	pages: readonly (readonly TradeRowV2[])[],
): TradeRowV2[] {
	const rawByKey = new Map<string, TradeRowV2>();
	for (const page of pages) {
		const seenThisPage = new Map<string, number>();
		for (const r of page) {
			if (!r.token_id || !r.condition_id) continue;
			const baseKey = `${String(r.transaction_hash ?? "").toLowerCase()}:${String(r.proxy_wallet ?? "").toLowerCase()}:${r.token_id}:${String(r.side ?? "").toUpperCase()}:${r4(num(r.price))}:${r4(num(r.size))}:${toTsSec(r.timestamp)}`;
			const occ = seenThisPage.get(baseKey) ?? 0;
			seenThisPage.set(baseKey, occ + 1);
			rawByKey.set(`${baseKey}#${occ}`, r);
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

export function reconstructGo1000ConditionFills(inp: {
	readonly conditionId: string;
	readonly positions: readonly ClassifiedGo1000Position[];
	readonly allTrades: readonly TradeRowV2[];
	readonly takerTrades: readonly TradeRowV2[];
	readonly mergeSharesActivity: number;
	readonly hasSplitOrConvActivity: boolean;
	readonly fd: VenueFeeDescriptor;
	readonly feeMode?: "recorded_taker" | "live_fd_taker";
	readonly takerDataUnreconciled?: boolean;
}): ConditionFillRecon {
	const conditionId = inp.conditionId.toLowerCase();
	const takerUnreconciled = inp.takerDataUnreconciled === true;
	const takerCounts = new Map<string, number>();
	if (!takerUnreconciled) {
		for (const t of inp.takerTrades) {
			const k = tradeKey(t);
			takerCounts.set(k, (takerCounts.get(k) ?? 0) + 1);
		}
	}
	const trap13 = emptyTrap13();
	const byBandTrap13 = Object.fromEntries(
		FINE_PRICE_BAND_ORDER.map((b) => [b, emptyTrap13()]),
	) as Record<FinePriceBand, Trap13Accumulator>;
	const byBandHoldPnl = Object.fromEntries(
		FINE_PRICE_BAND_ORDER.map((b) => [b, 0]),
	) as Record<FinePriceBand, number>;
	const byBandSellPnl = Object.fromEntries(
		FINE_PRICE_BAND_ORDER.map((b) => [b, 0]),
	) as Record<FinePriceBand, number>;
	const byBandMergePnl = Object.fromEntries(
		FINE_PRICE_BAND_ORDER.map((b) => [b, 0]),
	) as Record<FinePriceBand, number>;
	const byBandLiveFdBuyFeeUsd = Object.fromEntries(
		FINE_PRICE_BAND_ORDER.map((b) => [b, 0]),
	) as Record<FinePriceBand, number>;
	const byBandLiveFdSellFeeUsd = Object.fromEntries(
		FINE_PRICE_BAND_ORDER.map((b) => [b, 0]),
	) as Record<FinePriceBand, number>;
	const byBandLiveFdFeeUsd = Object.fromEntries(
		FINE_PRICE_BAND_ORDER.map((b) => [b, 0]),
	) as Record<FinePriceBand, number>;
	const posBandByTok = new Map<string, FinePriceBand>();
	for (const p of inp.positions) posBandByTok.set(p.tokenId, p.priceBand);

	const byToken = new Map<
		string,
		Array<{
			side: "BUY" | "SELL";
			size: number;
			price: number;
			ts: number;
			isMaker: boolean;
		}>
	>();
	const firstBuyTsByToken: Record<string, number> = {};
	const firstAnyTsByToken: Record<string, number> = {};
	let fillCount = 0;
	let buyShares = 0;
	let sellShares = 0;
	let buyNotionalUsd = 0;
	let sellNotionalUsd = 0;
	let liveFdBuyFeeUsd = 0;
	let liveFdSellFeeUsd = 0;

	for (const t of inp.allTrades) {
		const tok = String(t.token_id ?? "");
		const side = String(t.side ?? "").toUpperCase();
		const size = num(t.size);
		const price = num(t.price);
		if (
			!tok ||
			(side !== "BUY" && side !== "SELL") ||
			size <= 0 ||
			price <= 0
		) {
			continue;
		}
		const ts = toTsSec(t.timestamp);
		if (ts > 0) {
			const prevAny = firstAnyTsByToken[tok];
			if (prevAny === undefined || ts < prevAny) firstAnyTsByToken[tok] = ts;
			if (side === "BUY") {
				const prevBuy = firstBuyTsByToken[tok];
				if (prevBuy === undefined || ts < prevBuy) firstBuyTsByToken[tok] = ts;
			}
		}
		const not = size * price;
		const band = classifyFinePriceBand(price);
		const bAcc = byBandTrap13[band];
		let isMaker = false;
		if (!takerUnreconciled) {
			const k = tradeKey(t);
			const rem = takerCounts.get(k) ?? 0;
			isMaker = rem <= 0;
			if (rem > 0) takerCounts.set(k, rem - 1);
			if (isMaker) {
				trap13.makerCount += 1;
				trap13.makerShares += size;
				trap13.makerNotional += not;
				bAcc.makerCount += 1;
				bAcc.makerShares += size;
				bAcc.makerNotional += not;
				if (side === "BUY") {
					trap13.buyMakerShares += size;
					bAcc.buyMakerShares += size;
				} else {
					trap13.sellMakerShares += size;
					bAcc.sellMakerShares += size;
				}
			} else {
				trap13.takerCount += 1;
				trap13.takerShares += size;
				trap13.takerNotional += not;
				bAcc.takerCount += 1;
				bAcc.takerShares += size;
				bAcc.takerNotional += not;
				if (side === "BUY") {
					trap13.buyTakerShares += size;
					bAcc.buyTakerShares += size;
				} else {
					trap13.sellTakerShares += size;
					bAcc.sellTakerShares += size;
				}
				const feeThis =
					size * computePolymarketPerShareFee(price, inp.fd, "taker");
				const feeBand = posBandByTok.get(tok) ?? band;
				if (side === "BUY") {
					liveFdBuyFeeUsd += feeThis;
					byBandLiveFdBuyFeeUsd[feeBand] += feeThis;
				} else {
					liveFdSellFeeUsd += feeThis;
					byBandLiveFdSellFeeUsd[feeBand] += feeThis;
				}
				byBandLiveFdFeeUsd[feeBand] += feeThis;
			}
		}
		fillCount += 1;
		if (side === "BUY") {
			buyShares += size;
			buyNotionalUsd += not;
		} else {
			sellShares += size;
			sellNotionalUsd += not;
		}
		const arr = byToken.get(tok) ?? [];
		arr.push({ side, size, price, ts, isMaker });
		byToken.set(tok, arr);
	}
	const firstFillTsByToken: Record<string, number> = { ...firstAnyTsByToken };
	for (const [tok, ts] of Object.entries(firstBuyTsByToken)) {
		firstFillTsByToken[tok] = ts;
	}
	const liveFdRepricedFeeUsd = liveFdBuyFeeUsd + liveFdSellFeeUsd;

	const posByTok = new Map<string, ClassifiedGo1000Position>();
	let recordedFeeUsd = 0;
	let positionEconomicPnlUsd = 0;
	for (const p of inp.positions) {
		posByTok.set(p.tokenId, p);
		recordedFeeUsd += p.recordedEntryFeeUsd;
		positionEconomicPnlUsd += p.economicPnlUsd;
	}

	let earlySellPnlUsd = 0;
	let earlySellShares = 0;
	const residualQueues = new Map<
		string,
		Array<{ rem: number; price: number }>
	>();
	for (const [tok, fills] of byToken.entries()) {
		fills.sort(
			(a, b) =>
				a.ts - b.ts || (a.side === b.side ? 0 : a.side === "BUY" ? -1 : 1),
		);
		const q: Array<{ rem: number; price: number }> = [];
		for (const f of fills) {
			if (f.side === "BUY") {
				q.push({ rem: f.size, price: f.price });
			} else {
				let rem = f.size;
				while (rem > 1e-9 && q.length > 0) {
					const lot = q[0] as { rem: number; price: number };
					const qty = Math.min(lot.rem, rem);
					const pnlPiece = qty * (f.price - lot.price);
					earlySellPnlUsd += pnlPiece;
					earlySellShares += qty;
					const sellBand =
						posBandByTok.get(tok) ?? classifyFinePriceBand(f.price);
					byBandSellPnl[sellBand] += pnlPiece;
					lot.rem -= qty;
					rem -= qty;
					if (lot.rem <= 1e-9) q.shift();
				}
			}
		}
		residualQueues.set(tok, q);
	}

	let mergedShares = 0;
	let mergePnlUsd = 0;
	const tokIds = [...residualQueues.keys()];
	if (inp.mergeSharesActivity > 1e-6 && tokIds.length >= 2) {
		const t0 = tokIds[0] as string;
		const t1 = tokIds[1] as string;
		const q0 = residualQueues.get(t0) ?? [];
		const q1 = residualQueues.get(t1) ?? [];
		const avail0 = q0.reduce((s, l) => s + l.rem, 0);
		const avail1 = q1.reduce((s, l) => s + l.rem, 0);
		let toMerge = Math.min(inp.mergeSharesActivity, avail0, avail1);
		const popCost = (
			q: Array<{ rem: number; price: number }>,
			qtyTotal: number,
		) => {
			let rem = qtyTotal;
			let cost = 0;
			while (rem > 1e-9 && q.length > 0) {
				const lot = q[0] as { rem: number; price: number };
				const qty = Math.min(lot.rem, rem);
				cost += qty * lot.price;
				lot.rem -= qty;
				rem -= qty;
				if (lot.rem <= 1e-9) q.shift();
			}
			return cost;
		};
		if (toMerge > 1e-6) {
			const c0 = popCost(q0, toMerge);
			const c1 = popCost(q1, toMerge);
			mergedShares = toMerge;
			mergePnlUsd = toMerge - (c0 + c1);
			const totC = c0 + c1;
			const w0 = totC > 1e-12 ? c0 / totC : 0.5;
			const w1 = 1 - w0;
			const b0 =
				posBandByTok.get(t0) ??
				classifyFinePriceBand(toMerge > 0 ? c0 / toMerge : 0.5);
			const b1 =
				posBandByTok.get(t1) ??
				classifyFinePriceBand(toMerge > 0 ? c1 / toMerge : 0.5);
			byBandMergePnl[b0] += mergePnlUsd * w0;
			byBandMergePnl[b1] += mergePnlUsd * w1;
			toMerge = 0;
		}
	}

	let holdToSettlePnlUsd = 0;
	let holdShares = 0;
	for (const [tok, q] of residualQueues.entries()) {
		const pos = posByTok.get(tok);
		const sp = pos ? pos.settlePrice : 0;
		const holdBand = pos ? pos.priceBand : null;
		for (const lot of q) {
			const pnlPiece = lot.rem * (sp - lot.price);
			holdShares += lot.rem;
			holdToSettlePnlUsd += pnlPiece;
			const fb = holdBand ?? classifyFinePriceBand(lot.price);
			byBandHoldPnl[fb] += pnlPiece;
		}
	}

	const fifoGrossPnlUsd = earlySellPnlUsd + mergePnlUsd + holdToSettlePnlUsd;
	const feeUsed =
		inp.feeMode === "live_fd_taker" ? liveFdRepricedFeeUsd : recordedFeeUsd;
	const fifoNetPnlUsd = fifoGrossPnlUsd - feeUsed;
	const fillReconResidualUsd = positionEconomicPnlUsd - fifoNetPnlUsd;

	const hasMerge = mergedShares > 1e-6 || inp.mergeSharesActivity > 1e-6;
	const exitBucket: ExitModeBucket =
		fillCount === 0
			? "no_fill_backfill_tail"
			: hasMerge
				? "merge_involved"
				: earlySellShares <= 1e-6
					? "hold_to_settle_only"
					: holdShares <= 1e-6
						? "full_early_sell"
						: "partial_sell_plus_settle";

	const execRole: ExecRoleBucket =
		fillCount === 0 || takerUnreconciled
			? "unreconciled"
			: trap13.makerCount === 0
				? "taker_only"
				: trap13.takerCount === 0
					? "maker_only"
					: "mixed_maker_taker";

	return {
		conditionId,
		fillCount,
		buyShares,
		sellShares,
		buyNotionalUsd,
		sellNotionalUsd,
		earlySellPnlUsd,
		earlySellShares,
		mergePnlUsd,
		mergedShares,
		holdToSettlePnlUsd,
		holdShares,
		fifoGrossPnlUsd,
		fifoNetPnlUsd,
		recordedFeeUsd,
		liveFdBuyFeeUsd,
		liveFdSellFeeUsd,
		liveFdRepricedFeeUsd,
		positionEconomicPnlUsd,
		fillReconResidualUsd,
		exitBucket,
		execRole,
		takerDataUnreconciled: takerUnreconciled,
		trap13,
		byBandTrap13,
		byBandHoldPnl,
		byBandSellPnl,
		byBandMergePnl,
		byBandLiveFdBuyFeeUsd,
		byBandLiveFdSellFeeUsd,
		byBandLiveFdFeeUsd,
		firstFillTsByToken,
		multiTokenCondition: inp.positions.length > 1,
		hasMergeActivity: inp.mergeSharesActivity > 1e-6,
		hasSplitOrConvActivity: inp.hasSplitOrConvActivity,
	};
}

export function computeUserPnlSummary(points: readonly UserPnlPoint[]) {
	const sorted = [...points]
		.filter((p) => Number.isFinite(p.timestamp))
		.sort((a, b) => a.timestamp - b.timestamp);
	if (sorted.length === 0) {
		return {
			days: 0,
			firstDate: null,
			lastDate: null,
			finalPositionPnlUsd: 0,
			finalRealizedPnlUsd: 0,
			finalUnrealizedPnlUsd: 0,
			finalWalletIncomeUsd: 0,
			finalMakerRebateUsd: 0,
			finalTakerRebateUsd: 0,
			finalRewardIncomeUsd: 0,
			finalFeesRefundedUsd: 0,
			identityResidualUsd: 0,
			maxDrawdownUsd: 0,
			h1PnlUsd: 0,
			h2PnlUsd: 0,
		};
	}
	const first = sorted[0] as UserPnlPoint;
	const last = sorted.at(-1) as UserPnlPoint;
	const mid = sorted[Math.floor(sorted.length / 2)] as UserPnlPoint;
	let peak = num(first.position_pnl);
	let maxDd = 0;
	for (const p of sorted) {
		const v = num(p.position_pnl);
		if (v > peak) peak = v;
		if (peak - v > maxDd) maxDd = peak - v;
	}
	const posPnl = num(last.position_pnl);
	const realPnl = num(last.realized_pnl);
	const unrealPnl = num(last.unrealized_pnl);
	const identRes = posPnl - (realPnl + unrealPnl);
	return {
		days: r2(Math.max(1, (last.timestamp - first.timestamp) / 86_400)),
		firstDate: new Date(first.timestamp * 1000).toISOString().slice(0, 10),
		lastDate: new Date(last.timestamp * 1000).toISOString().slice(0, 10),
		finalPositionPnlUsd: r2(posPnl),
		finalRealizedPnlUsd: r2(realPnl),
		finalUnrealizedPnlUsd: r2(unrealPnl),
		finalWalletIncomeUsd: r2(num(last.wallet_income)),
		finalMakerRebateUsd: r2(num(last.maker_rebate)),
		finalTakerRebateUsd: r2(num(last.taker_rebate)),
		finalRewardIncomeUsd: r2(num(last.reward_income)),
		finalFeesRefundedUsd: r2(num(last.fees_refunded)),
		identityResidualUsd: r2(identRes),
		maxDrawdownUsd: r2(maxDd),
		h1PnlUsd: r2(num(mid.position_pnl) - num(first.position_pnl)),
		h2PnlUsd: r2(posPnl - num(mid.position_pnl)),
	};
}

interface AttrAgg {
	posCount: number;
	condIds: Set<string>;
	notionalUsd: number;
	pnlUsd: number;
	recordedFeeUsd: number;
	liveFdBuyFeeUsd: number;
	liveFdSellFeeUsd: number;
	liveFdFeeUsd: number;
	wins: number;
	settled: number;
	trap13: Trap13Accumulator;
	holdPnl: number;
	sellPnl: number;
	mergePnl: number;
}
function mkAttrAgg(): AttrAgg {
	return {
		posCount: 0,
		condIds: new Set<string>(),
		notionalUsd: 0,
		pnlUsd: 0,
		recordedFeeUsd: 0,
		liveFdBuyFeeUsd: 0,
		liveFdSellFeeUsd: 0,
		liveFdFeeUsd: 0,
		wins: 0,
		settled: 0,
		trap13: emptyTrap13(),
		holdPnl: 0,
		sellPnl: 0,
		mergePnl: 0,
	};
}
function fmtAttrAgg(a: AttrAgg, totalNetPnl: number) {
	// `entry_fees_usdc` reflects BUY entry fees only; never double-charge SELL taker fees.
	const liveFdNet = a.pnlUsd - (a.liveFdBuyFeeUsd - a.recordedFeeUsd);
	return {
		nPos: a.posCount,
		nCond: a.condIds.size,
		notionalUsd: r2(a.notionalUsd),
		pnlUsd: r2(a.pnlUsd),
		sharePct:
			Math.abs(totalNetPnl) > 1 ? r2((a.pnlUsd / totalNetPnl) * 100) : null,
		roiPct: a.notionalUsd > 1 ? r2((a.pnlUsd / a.notionalUsd) * 100) : null,
		winRatePct: pct(a.wins, a.settled),
		recFeeUsd: r2(a.recordedFeeUsd),
		liveFdBuyFeeUsd: r2(a.liveFdBuyFeeUsd),
		liveFdSellFeeUsd: r2(a.liveFdSellFeeUsd),
		liveFdFeeUsd: r2(a.liveFdFeeUsd),
		liveFdNetUsd: r2(liveFdNet),
		holdPnlUsd: r2(a.holdPnl),
		sellPnlUsd: r2(a.sellPnl),
		mergePnlUsd: r2(a.mergePnl),
		trap13: finalizeTrap13(a.trap13),
	};
}

export function summarizeAttributionReport(inp: {
	readonly wallet: string;
	readonly curve: ReturnType<typeof computeUserPnlSummary>;
	readonly positions: readonly ClassifiedGo1000Position[];
	readonly recons: ReadonlyMap<string, ConditionFillRecon>;
	readonly truncFlags: Record<string, boolean | number>;
	readonly activityCounts: Record<string, number>;
	readonly activityUsdc: Record<string, number>;
	readonly fdByKey: Record<string, { fd: VenueFeeDescriptor; basis: string }>;
	readonly firstRecordedFeeTsSec: number | null;
	readonly backfilledConditions: number;
	readonly unreconciledTakerConds?: number;
	readonly gammaVoidOrAmbiguousChecked?: number;
	readonly gammaVoidPayoutTokens?: number;
	readonly totalConditions: number;
	readonly elapsedSec: number;
	readonly errs: Record<string, number>;
}) {
	const sumClosed = inp.positions
		.filter((p) => p.status === "CLOSED")
		.reduce((s, p) => s + p.economicPnlUsd, 0);
	const sumRedeemable = inp.positions
		.filter((p) => p.status === "REDEEMABLE")
		.reduce((s, p) => s + p.economicPnlUsd, 0);
	const sumOpen = inp.positions
		.filter((p) => p.status === "OPEN")
		.reduce((s, p) => s + p.economicPnlUsd, 0);
	const sumPos = sumClosed + sumRedeemable + sumOpen;
	const ledgerDriftUsd = sumPos - inp.curve.finalPositionPnlUsd;
	const ledgerDriftPct =
		Math.abs(inp.curve.finalPositionPnlUsd) > 1
			? r2((ledgerDriftUsd / inp.curve.finalPositionPnlUsd) * 100)
			: null;
	const trap12Suspected =
		ledgerDriftPct !== null && Math.abs(ledgerDriftPct) > 5;

	const byFamily = new Map<string, AttrAgg>();
	const byAsset = new Map<string, AttrAgg>();
	const byOtherTag = new Map<string, { nPos: number; pnl: number }>();
	const byBand = new Map<string, AttrAgg>();
	const byFeeDate = new Map<string, AttrAgg>();
	const byFeePosFlag = new Map<string, AttrAgg>();
	const byExit = new Map<
		string,
		{
			nCond: number;
			pnl: number;
			hold: number;
			sell: number;
			merge: number;
			recFee: number;
			res: number;
		}
	>();
	const byExecRole = new Map<
		string,
		{ nCond: number; pnl: number; nFills: number }
	>();
	const globalTrap13 = emptyTrap13();
	const updownRollup = mkAttrAgg();

	const getAgg = (mp: Map<string, AttrAgg>, k: string): AttrAgg => {
		const x = mp.get(k) ?? mkAttrAgg();
		mp.set(k, x);
		return x;
	};
	const addPos = (a: AttrAgg, p: ClassifiedGo1000Position) => {
		a.posCount += 1;
		a.condIds.add(p.conditionId);
		a.notionalUsd += p.notionalUsd;
		a.pnlUsd += p.economicPnlUsd;
		a.recordedFeeUsd += p.recordedEntryFeeUsd;
		if (p.won !== null) {
			a.settled += 1;
			if (p.won) a.wins += 1;
		}
	};

	const condMeta = new Map<
		string,
		{
			family: Go1000Family;
			asset: Go1000Asset;
			feeDate: FeeDateRegime;
			feeTsSec: number;
			hasFee: boolean;
			maxNot: number;
		}
	>();
	let fillTsBucketedPositions = 0;
	let derivedFirstFeeTsSec: number | null = null;
	for (const p of inp.positions) {
		const rec = inp.recons.get(p.conditionId);
		const fillTs = rec?.firstFillTsByToken[p.tokenId] ?? 0;
		const effTs = fillTs > 0 ? fillTs : p.eventTsSec;
		const effFeeDate =
			fillTs > 0 ? classifyFeeDateRegime(fillTs) : p.feeDateRegime;
		if (fillTs > 0) fillTsBucketedPositions += 1;
		if (p.hasRecordedFee && effTs > 0) {
			if (derivedFirstFeeTsSec === null || effTs < derivedFirstFeeTsSec) {
				derivedFirstFeeTsSec = effTs;
			}
		}
		addPos(getAgg(byFamily, p.family), p);
		if (p.family === "updown_1h4h1d" || p.family === "updown_5m15m") {
			addPos(updownRollup, p);
		}
		addPos(getAgg(byAsset, p.asset), p);
		if (p.asset === "OTHER" && p.otherAssetTag) {
			const ot = byOtherTag.get(p.otherAssetTag) ?? { nPos: 0, pnl: 0 };
			ot.nPos += 1;
			ot.pnl += p.economicPnlUsd;
			byOtherTag.set(p.otherAssetTag, ot);
		}
		addPos(getAgg(byBand, p.priceBand), p);
		addPos(getAgg(byFeeDate, effFeeDate), p);
		addPos(
			getAgg(
				byFeePosFlag,
				p.hasRecordedFee ? "positive_recorded_fee" : "zero_recorded_fee",
			),
			p,
		);
		let condMinFillTs = 0;
		if (rec) {
			for (const t of Object.values(rec.firstFillTsByToken)) {
				if (t > 0 && (condMinFillTs === 0 || t < condMinFillTs)) {
					condMinFillTs = t;
				}
			}
		}
		const condEffTs = condMinFillTs > 0 ? condMinFillTs : p.eventTsSec;
		const cm = condMeta.get(p.conditionId);
		if (!cm) {
			condMeta.set(p.conditionId, {
				family: p.family,
				asset: p.asset,
				feeDate:
					condMinFillTs > 0
						? classifyFeeDateRegime(condMinFillTs)
						: p.feeDateRegime,
				feeTsSec: condEffTs,
				hasFee: p.hasRecordedFee,
				maxNot: p.notionalUsd,
			});
		} else {
			const nextFeeTs =
				condEffTs > 0 && (cm.feeTsSec <= 0 || condEffTs < cm.feeTsSec)
					? condEffTs
					: cm.feeTsSec;
			const nextFeeDate =
				nextFeeTs > 0 ? classifyFeeDateRegime(nextFeeTs) : cm.feeDate;
			condMeta.set(p.conditionId, {
				family: p.notionalUsd > cm.maxNot ? p.family : cm.family,
				asset: p.notionalUsd > cm.maxNot ? p.asset : cm.asset,
				feeDate: nextFeeDate,
				feeTsSec: nextFeeTs,
				hasFee: cm.hasFee || p.hasRecordedFee,
				maxNot: Math.max(cm.maxNot, p.notionalUsd),
			});
		}
	}

	let totalAbsPosPnl = 0;
	let reconCoveredAbsPnl = 0;
	let reconCoveredNetPnl = 0;
	let totalFillResidualUsd = 0;
	let totalAbsFillResidualUsd = 0;
	let totalHoldPnl = 0;
	let totalSellPnl = 0;
	let totalMergePnl = 0;
	let totalLiveFdBuyFeeUsd = 0;
	let totalLiveFdSellFeeUsd = 0;
	let totalLiveFdFeeUsd = 0;
	let totalRecordedFeeUsd = 0;
	let unfilledTailNetUsd = 0;
	let unfilledTailAbsUsd = 0;
	let unfilledTailConds = 0;
	let multiTokenConditions = 0;

	for (const rec of inp.recons.values()) {
		if (rec.multiTokenCondition) multiTokenConditions += 1;
		const cm = condMeta.get(rec.conditionId);
		const absP = Math.abs(rec.positionEconomicPnlUsd);
		totalAbsPosPnl += absP;
		totalRecordedFeeUsd += rec.recordedFeeUsd;
		totalLiveFdBuyFeeUsd += rec.liveFdBuyFeeUsd;
		totalLiveFdSellFeeUsd += rec.liveFdSellFeeUsd;
		totalLiveFdFeeUsd += rec.liveFdRepricedFeeUsd;
		if (rec.fillCount > 0) {
			reconCoveredAbsPnl += absP;
			reconCoveredNetPnl += rec.positionEconomicPnlUsd;
			totalFillResidualUsd += rec.fillReconResidualUsd;
			totalAbsFillResidualUsd += Math.abs(rec.fillReconResidualUsd);
		} else {
			unfilledTailNetUsd += rec.positionEconomicPnlUsd;
			unfilledTailAbsUsd += absP;
			unfilledTailConds += 1;
		}
		totalHoldPnl += rec.holdToSettlePnlUsd;
		totalSellPnl += rec.earlySellPnlUsd;
		totalMergePnl += rec.mergePnlUsd;
		mergeTrap13(globalTrap13, rec.trap13);
		if (cm) {
			const fA = getAgg(byFamily, cm.family);
			fA.liveFdBuyFeeUsd += rec.liveFdBuyFeeUsd;
			fA.liveFdSellFeeUsd += rec.liveFdSellFeeUsd;
			fA.liveFdFeeUsd += rec.liveFdRepricedFeeUsd;
			fA.holdPnl += rec.holdToSettlePnlUsd;
			fA.sellPnl += rec.earlySellPnlUsd;
			fA.mergePnl += rec.mergePnlUsd;
			mergeTrap13(fA.trap13, rec.trap13);
			if (cm.family === "updown_1h4h1d" || cm.family === "updown_5m15m") {
				updownRollup.liveFdBuyFeeUsd += rec.liveFdBuyFeeUsd;
				updownRollup.liveFdSellFeeUsd += rec.liveFdSellFeeUsd;
				updownRollup.liveFdFeeUsd += rec.liveFdRepricedFeeUsd;
				updownRollup.holdPnl += rec.holdToSettlePnlUsd;
				updownRollup.sellPnl += rec.earlySellPnlUsd;
				updownRollup.mergePnl += rec.mergePnlUsd;
				mergeTrap13(updownRollup.trap13, rec.trap13);
			}
			const aA = getAgg(byAsset, cm.asset);
			aA.liveFdBuyFeeUsd += rec.liveFdBuyFeeUsd;
			aA.liveFdSellFeeUsd += rec.liveFdSellFeeUsd;
			aA.liveFdFeeUsd += rec.liveFdRepricedFeeUsd;
			aA.holdPnl += rec.holdToSettlePnlUsd;
			aA.sellPnl += rec.earlySellPnlUsd;
			aA.mergePnl += rec.mergePnlUsd;
			mergeTrap13(aA.trap13, rec.trap13);
			const fdA = getAgg(byFeeDate, cm.feeDate);
			fdA.liveFdBuyFeeUsd += rec.liveFdBuyFeeUsd;
			fdA.liveFdSellFeeUsd += rec.liveFdSellFeeUsd;
			fdA.liveFdFeeUsd += rec.liveFdRepricedFeeUsd;
			fdA.holdPnl += rec.holdToSettlePnlUsd;
			fdA.sellPnl += rec.earlySellPnlUsd;
			fdA.mergePnl += rec.mergePnlUsd;
			mergeTrap13(fdA.trap13, rec.trap13);
			const fpA = getAgg(
				byFeePosFlag,
				cm.hasFee ? "positive_recorded_fee" : "zero_recorded_fee",
			);
			fpA.liveFdBuyFeeUsd += rec.liveFdBuyFeeUsd;
			fpA.liveFdSellFeeUsd += rec.liveFdSellFeeUsd;
			fpA.liveFdFeeUsd += rec.liveFdRepricedFeeUsd;
			fpA.holdPnl += rec.holdToSettlePnlUsd;
			fpA.sellPnl += rec.earlySellPnlUsd;
			fpA.mergePnl += rec.mergePnlUsd;
			mergeTrap13(fpA.trap13, rec.trap13);
			for (const b of FINE_PRICE_BAND_ORDER) {
				const bA = getAgg(byBand, b);
				mergeTrap13(bA.trap13, rec.byBandTrap13[b]);
				bA.holdPnl += rec.byBandHoldPnl[b];
				bA.sellPnl += rec.byBandSellPnl[b];
				bA.mergePnl += rec.byBandMergePnl[b];
				bA.liveFdBuyFeeUsd += rec.byBandLiveFdBuyFeeUsd[b];
				bA.liveFdSellFeeUsd += rec.byBandLiveFdSellFeeUsd[b];
				bA.liveFdFeeUsd += rec.byBandLiveFdFeeUsd[b];
			}
		}
		const ex = byExit.get(rec.exitBucket) ?? {
			nCond: 0,
			pnl: 0,
			hold: 0,
			sell: 0,
			merge: 0,
			recFee: 0,
			res: 0,
		};
		ex.nCond += 1;
		ex.pnl += rec.positionEconomicPnlUsd;
		ex.hold += rec.holdToSettlePnlUsd;
		ex.sell += rec.earlySellPnlUsd;
		ex.merge += rec.mergePnlUsd;
		ex.recFee += rec.recordedFeeUsd;
		ex.res += rec.fillReconResidualUsd;
		byExit.set(rec.exitBucket, ex);

		const er = byExecRole.get(rec.execRole) ?? { nCond: 0, pnl: 0, nFills: 0 };
		er.nCond += 1;
		er.pnl += rec.positionEconomicPnlUsd;
		er.nFills += rec.fillCount;
		byExecRole.set(rec.execRole, er);
	}

	const nonCryptoPnl = byFamily.get("non_crypto")?.pnlUsd ?? 0;
	const familyAttributedPct =
		Math.abs(sumPos) > 1 ? r2(((sumPos - nonCryptoPnl) / sumPos) * 100) : null;
	const fillReconCoveredAbsPnlPct = pct(reconCoveredAbsPnl, totalAbsPosPnl);
	const fillReconCoveredNetPnlPct =
		Math.abs(sumPos) > 1 ? r2((reconCoveredNetPnl / sumPos) * 100) : null;
	const unattributedResidualUsd =
		sumPos - reconCoveredNetPnl + totalFillResidualUsd;
	const unattributedResidualPct =
		Math.abs(sumPos) > 1 ? r2((unattributedResidualUsd / sumPos) * 100) : null;
	const absUnattributedResidualUsd =
		unfilledTailAbsUsd + totalAbsFillResidualUsd;
	const absUnattributedResidualPct =
		totalAbsPosPnl > 1
			? r2((absUnattributedResidualUsd / totalAbsPosPnl) * 100)
			: null;
	const passesTypeIIBar =
		ledgerDriftPct !== null &&
		Math.abs(ledgerDriftPct) < 5 &&
		unattributedResidualPct !== null &&
		Math.abs(unattributedResidualPct) < 20 &&
		absUnattributedResidualPct !== null &&
		absUnattributedResidualPct < 20;

	const famObj = Object.fromEntries(
		[...byFamily.entries()]
			.sort((a, b) => Math.abs(b[1].pnlUsd) - Math.abs(a[1].pnlUsd))
			.map(([k, v]) => [k, fmtAttrAgg(v, sumPos)]),
	);
	famObj.updown_all = fmtAttrAgg(updownRollup, sumPos);
	const firstFeeTs = derivedFirstFeeTsSec ?? inp.firstRecordedFeeTsSec;

	return {
		mode: "attribution",
		wallet: inp.wallet,
		elapsedSec: r2(inp.elapsedSec),
		reconciliation: {
			curve: inp.curve,
			sumClosedUsd: r2(sumClosed),
			sumRedeemableUsd: r2(sumRedeemable),
			sumOpenUsd: r2(sumOpen),
			sumPositionsUsd: r2(sumPos),
			ledgerDriftUsd: r2(ledgerDriftUsd),
			ledgerDriftPct,
			trap12Suspected,
			nPositions: inp.positions.length,
			nConditions: inp.totalConditions,
			multiTokenConditions,
			backfilledConditions: inp.backfilledConditions,
			unreconciledTakerConds: inp.unreconciledTakerConds ?? 0,
			fillTsBucketedPositions,
			gammaVoidOrAmbiguousChecked: inp.gammaVoidOrAmbiguousChecked ?? 0,
			gammaVoidPayoutTokens: inp.gammaVoidPayoutTokens ?? 0,
			unfilledTailConds,
			unfilledTailNetUsd: r2(unfilledTailNetUsd),
			unfilledTailAbsUsd: r2(unfilledTailAbsUsd),
			truncFlags: inp.truncFlags,
		},
		attributionClosure: {
			familyAttributedPct,
			fillReconCoveredAbsPnlPct,
			fillReconCoveredNetPnlPct,
			fifoHoldToSettlePnlUsd: r2(totalHoldPnl),
			fifoEarlySellPnlUsd: r2(totalSellPnl),
			fifoMergePnlUsd: r2(totalMergePnl),
			recordedFeeUsd: r2(totalRecordedFeeUsd),
			liveFdBuyFeeUsd: r2(totalLiveFdBuyFeeUsd),
			liveFdSellFeeUsd: r2(totalLiveFdSellFeeUsd),
			liveFdRepricedFeeUsd: r2(totalLiveFdFeeUsd),
			liveFdBuyFeeDeltaUsd: r2(totalLiveFdBuyFeeUsd - totalRecordedFeeUsd),
			liveFdRepricedNetPnlUsd: r2(
				sumPos - (totalLiveFdBuyFeeUsd - totalRecordedFeeUsd),
			),
			fifoResidualOnFilledUsd: r2(totalFillResidualUsd),
			absFifoResidualOnFilledUsd: r2(totalAbsFillResidualUsd),
			unattributedResidualUsd: r2(unattributedResidualUsd),
			unattributedResidualPct,
			absUnattributedResidualUsd: r2(absUnattributedResidualUsd),
			absUnattributedResidualPct,
			passesTypeIIBar,
			firstRecordedFeeDate:
				firstFeeTs !== null
					? new Date(firstFeeTs * 1000).toISOString().slice(0, 10)
					: null,
		},
		globalTrap13: finalizeTrap13(globalTrap13),
		byFamily: famObj,
		byAsset: Object.fromEntries(
			[...byAsset.entries()]
				.sort((a, b) => Math.abs(b[1].pnlUsd) - Math.abs(a[1].pnlUsd))
				.map(([k, v]) => [k, fmtAttrAgg(v, sumPos)]),
		),
		otherAssetTop: Object.fromEntries(
			[...byOtherTag.entries()]
				.sort((a, b) => Math.abs(b[1].pnl) - Math.abs(a[1].pnl))
				.slice(0, 8)
				.map(([k, v]) => [k, { nPos: v.nPos, pnlUsd: r2(v.pnl) }]),
		),
		byPriceBand: Object.fromEntries(
			FINE_PRICE_BAND_ORDER.filter((b) => byBand.has(b)).map((b) => [
				b,
				fmtAttrAgg(byBand.get(b) as AttrAgg, sumPos),
			]),
		),
		byExitBucket: Object.fromEntries(
			[...byExit.entries()].map(([k, v]) => [
				k,
				{
					nCond: v.nCond,
					pnlUsd: r2(v.pnl),
					holdUsd: r2(v.hold),
					sellUsd: r2(v.sell),
					mergeUsd: r2(v.merge),
					recFeeUsd: r2(v.recFee),
					resUsd: r2(v.res),
				},
			]),
		),
		byExecRole: Object.fromEntries(
			[...byExecRole.entries()].map(([k, v]) => [
				k,
				{ nCond: v.nCond, pnlUsd: r2(v.pnl), nFills: v.nFills },
			]),
		),
		byFeeDateRegime: Object.fromEntries(
			[...byFeeDate.entries()].map(([k, v]) => [k, fmtAttrAgg(v, sumPos)]),
		),
		byFeePositiveSplit: Object.fromEntries(
			[...byFeePosFlag.entries()].map(([k, v]) => [k, fmtAttrAgg(v, sumPos)]),
		),
		activityCounts: inp.activityCounts,
		activityUsdc: Object.fromEntries(
			Object.entries(inp.activityUsdc).map(([k, v]) => [k, r2(v)]),
		),
		liveFdByKey: inp.fdByKey,
		verdict: {
			code: !passesTypeIIBar
				? "INCOMPLETE_DATA"
				: "TRANSFERABLE_MECHANISM_UNCOVERED",
			capitalGate: "BLOCK RELEASE",
			reason: passesTypeIIBar
				? `Reconciled ledger (drift=${ledgerDriftPct}%, signedUnattr=${unattributedResidualPct}%, absUnattr=${absUnattributedResidualPct}%, absFillCov=${fillReconCoveredAbsPnlPct}%).`
				: `Incomplete attribution closure (drift=${ledgerDriftPct}%, signedUnattr=${unattributedResidualPct}%, absUnattr=${absUnattributedResidualPct}%).`,
		},
		errorsBySource: inp.errs,
		httpStats,
	};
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
	const minRemainMs = opts.minRemainMs ?? 25_000;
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

function defaultFdForKey(
	family: Go1000Family,
	asset: Go1000Asset,
	cadence: Go1000Cadence,
): VenueFeeDescriptor {
	if (family === "non_crypto") return { rate: 0, exponent: 1, takerOnly: true };
	if (
		family === "updown_5m15m" &&
		((asset === "BTC" && (cadence === "5m" || cadence === "15m")) ||
			(asset === "ETH" && cadence === "5m"))
	) {
		return LIVE_CRYPTO_5M15M_FD;
	}
	return LIVE_CRYPTO_FD;
}

async function runAttributionMode(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const started = Date.now();
	softDeadlineMs = started + opts.softDeadlineSec * 1000;
	const errs: Record<string, number> = {
		userPnl: 0,
		positions: 0,
		activity: 0,
		trades: 0,
		clobFd: 0,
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

	const [closedDesc, redeemable, openRaw] = await Promise.all([
		fetchPaginatedWallet<PositionRowV2>(
			`${DATA_API}/v2/positions`,
			{
				user: opts.wallet,
				status: "CLOSED",
				sort_by: "TIMESTAMP",
				sort_direction: "DESC",
			},
			150,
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
			50,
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
			50,
			rec("positions"),
		),
	]);
	let closedRows = closedDesc.rows;
	let closedTrunc = closedDesc.truncated;
	if (closedDesc.truncated) {
		const descKeys = new Set(
			closedDesc.rows.map(
				(r) => `${r.token_id}:${String(r.condition_id ?? "").toLowerCase()}`,
			),
		);
		const closedAsc = await fetchPaginatedWallet<PositionRowV2>(
			`${DATA_API}/v2/positions`,
			{
				user: opts.wallet,
				status: "CLOSED",
				sort_by: "TIMESTAMP",
				sort_direction: "ASC",
			},
			150,
			rec("positions"),
		);
		const overlap = closedAsc.rows.some((r) =>
			descKeys.has(
				`${r.token_id}:${String(r.condition_id ?? "").toLowerCase()}`,
			),
		);
		closedRows = [...closedDesc.rows, ...closedAsc.rows];
		closedTrunc = !overlap && (closedDesc.truncated || closedAsc.truncated);
	}
	const posMap = new Map<string, PositionRowV2>();
	for (const r of [
		...closedRows,
		...redeemable.rows,
		...openRaw.rows.filter(
			(x) => String(x.status ?? "").toUpperCase() === "OPEN",
		),
	]) {
		if (!r?.token_id || !r?.condition_id) continue;
		const cid = r.condition_id.toLowerCase();
		posMap.set(`${r.token_id}:${cid}`, { ...r, condition_id: cid });
	}
	// Batch-check Gamma outcomePrices for non-OPEN conditions with missing or ambiguous current_price / implied payout.
	const ambiguousCondIds = new Set<string>();
	for (const r of posMap.values()) {
		const rawSt = String(r.status ?? "").toUpperCase();
		const isOpen = rawSt === "OPEN" && r.redeemable !== true;
		if (isOpen) continue;
		const hasCp =
			r.current_price !== null &&
			r.current_price !== undefined &&
			Number.isFinite(Number(r.current_price));
		const cp = hasCp ? Number(r.current_price) : 0;
		const sh = num(r.total_size) > 0 ? num(r.total_size) : num(r.current_size);
		const avg = num(r.avg_price);
		const real = num(r.realized_pnl);
		const pctR = r.percent_realized_pnl;
		const approxCost =
			typeof pctR === "number" &&
			Number.isFinite(pctR) &&
			Math.abs(pctR) >= 10 &&
			(100 * real) / pctR > 0
				? (100 * real) / pctR
				: (avg + 0.00005) * sh;
		const impliedPayout =
			rawSt === "CLOSED" && sh > 0 ? (real + approxCost) / sh : null;
		if (
			!hasCp ||
			(cp > 0.01 && cp < 0.99) ||
			(impliedPayout !== null && impliedPayout > 0.05 && impliedPayout < 0.95)
		) {
			ambiguousCondIds.add(r.condition_id.toLowerCase());
		}
	}
	const gammaSettleByToken = new Map<string, number>();
	const ambList = [...ambiguousCondIds].slice(0, 500);
	const gammaChunks: string[][] = [];
	for (let i = 0; i < ambList.length; i += 20) {
		gammaChunks.push(ambList.slice(i, i + 20));
	}
	let gammaVoidPayoutTokens = 0;
	await mapPool(
		gammaChunks,
		4,
		async (chunk) => {
			const qs = new URLSearchParams();
			for (const cid of chunk) qs.append("condition_ids", cid);
			qs.set("closed", "true");
			qs.set("limit", String(chunk.length));
			const rows = await fetchJson<Array<Record<string, unknown>>>(
				`${GAMMA_API}/markets?${qs}`,
				rec("positions"),
				{ maxRetries: 1, minGapMs: 80, maxConc: 4 },
			);
			for (const m of rows ?? []) {
				const parsed = parseGammaOutcomeSettlePrices({
					conditionId: String(m.conditionId ?? ""),
					closed: m.closed === true,
					clobTokenIds: m.clobTokenIds as string | string[] | null,
					outcomePrices: m.outcomePrices as string | string[] | null,
					resolutionStatus: m.resolutionStatus as string | null,
				});
				if (!parsed) continue;
				for (const [tok, px] of Object.entries(parsed)) {
					gammaSettleByToken.set(tok, px);
					if (px > 0.01 && px < 0.99) gammaVoidPayoutTokens += 1;
				}
			}
		},
		35_000,
	);
	const positions = [...posMap.values()]
		.map((r) =>
			classifyGo1000Position(r, gammaSettleByToken.get(r.token_id) ?? null),
		)
		.filter((x): x is ClassifiedGo1000Position => x !== null);

	let firstRecordedFeeTsSec: number | null = null;
	const posByCond = new Map<string, ClassifiedGo1000Position[]>();
	for (const p of positions) {
		if (p.hasRecordedFee && p.eventTsSec > 0) {
			if (
				firstRecordedFeeTsSec === null ||
				p.eventTsSec < firstRecordedFeeTsSec
			) {
				firstRecordedFeeTsSec = p.eventTsSec;
			}
		}
		const arr = posByCond.get(p.conditionId) ?? [];
		arr.push(p);
		posByCond.set(p.conditionId, arr);
	}

	// Tier 1: global activity (plus explicit structural type walks) & global trades.
	const [actAll, actMerge, actSplit, actConv, actRedeem, trAll, trTaker] =
		await Promise.all([
			fetchPaginatedWallet<ActivityRowV2>(
				`${DATA_API}/v2/activity`,
				{ user: opts.wallet },
				120,
				rec("activity"),
			),
			fetchPaginatedWallet<ActivityRowV2>(
				`${DATA_API}/v2/activity`,
				{ user: opts.wallet, type: "MERGE" },
				40,
				rec("activity"),
			),
			fetchPaginatedWallet<ActivityRowV2>(
				`${DATA_API}/v2/activity`,
				{ user: opts.wallet, type: "SPLIT" },
				40,
				rec("activity"),
			),
			fetchPaginatedWallet<ActivityRowV2>(
				`${DATA_API}/v2/activity`,
				{ user: opts.wallet, type: "CONVERSION" },
				40,
				rec("activity"),
			),
			fetchPaginatedWallet<ActivityRowV2>(
				`${DATA_API}/v2/activity`,
				{ user: opts.wallet, type: "REDEEM" },
				40,
				rec("activity"),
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

	const actCounts: Record<string, number> = {};
	const actUsdc: Record<string, number> = {};
	const actSeen = new Set<string>();
	const mergeShByCond = new Map<string, number>();
	const splitConvConds = new Set<string>();
	for (const r of [
		...actAll.rows,
		...actMerge.rows,
		...actSplit.rows,
		...actConv.rows,
		...actRedeem.rows,
	]) {
		const cid = r.condition_id ? r.condition_id.toLowerCase() : "";
		const k = `${String(r.transaction_hash ?? "").toLowerCase()}:${cid}:${r.type ?? ""}:${r.token_id ?? ""}:${r4(num(r.size))}:${toTsSec(r.timestamp)}`;
		if (actSeen.has(k)) continue;
		actSeen.add(k);
		const t = String(r.type ?? "UNKNOWN").toUpperCase();
		actCounts[t] = (actCounts[t] ?? 0) + 1;
		actUsdc[t] = (actUsdc[t] ?? 0) + num(r.usdc_size);
		if (cid) {
			if (t === "MERGE") {
				mergeShByCond.set(cid, (mergeShByCond.get(cid) ?? 0) + num(r.size));
			} else if (t === "SPLIT" || t === "CONVERSION") {
				splitConvConds.add(cid);
			}
		}
	}

	const groupPagesByCond = (pages: readonly (readonly TradeRowV2[])[]) => {
		const mp = new Map<string, TradeRowV2[][]>();
		for (const page of pages) {
			const pageMap = new Map<string, TradeRowV2[]>();
			for (const t of page) {
				if (!t.condition_id) continue;
				const cid = t.condition_id.toLowerCase();
				const norm = t.condition_id === cid ? t : { ...t, condition_id: cid };
				const arr = pageMap.get(cid) ?? [];
				arr.push(norm);
				pageMap.set(cid, arr);
			}
			for (const [cid, arr] of pageMap.entries()) {
				const ps = mp.get(cid) ?? [];
				ps.push(arr);
				mp.set(cid, ps);
			}
		}
		return mp;
	};
	const allTrPagesByCond = groupPagesByCond(trAll.pages);
	const takTrPagesByCond = groupPagesByCond(trTaker.pages);

	// Probe representative live CLOB fd per (family, asset, cadence).
	const fdByKey: Record<string, { fd: VenueFeeDescriptor; basis: string }> = {};
	const posByFdKey = new Map<string, ClassifiedGo1000Position[]>();
	for (const p of positions) {
		const fk = fdKeyForPosition(p);
		const arr = posByFdKey.get(fk) ?? [];
		arr.push(p);
		posByFdKey.set(fk, arr);
	}
	await mapPool(
		[...posByFdKey.entries()],
		4,
		async ([fk, ps]) => {
			const firstPos = ps[0] as ClassifiedGo1000Position;
			const cands = [...ps].sort(
				(a, b) =>
					(b.status === "OPEN" ? 1 : 0) - (a.status === "OPEN" ? 1 : 0) ||
					b.eventTsSec - a.eventTsSec,
			);
			let parsedFound: { fd: VenueFeeDescriptor; basis: string } | null = null;
			const tried = new Set<string>();
			for (const c of cands) {
				if (tried.size >= 2) break;
				if (tried.has(c.conditionId)) continue;
				tried.add(c.conditionId);
				const info = await fetchJson<{
					fd?: { r?: number; e?: number; to?: boolean } | null;
				}>(`${CLOB_API}/clob-markets/${c.conditionId}`, rec("clobFd"), {
					maxRetries: 1,
					minGapMs: 80,
					maxConc: 4,
				});
				const parsed = parseClobFeeResponse(info);
				if (parsed) {
					parsedFound = parsed;
					break;
				}
			}
			fdByKey[fk] = parsedFound ?? {
				fd: defaultFdForKey(firstPos.family, firstPos.asset, firstPos.cadence),
				basis: "fallback_subtype_fd",
			};
		},
		45_000,
	);

	// Tier 2: Materiality-ordered per-condition backfill; never overwrite with truncated pages.
	const condEntries = [...posByCond.entries()].map(([cid, ps]) => ({
		cid,
		absPnl: ps.reduce((s, p) => s + Math.abs(p.economicPnlUsd), 0),
		posShares: ps.reduce((s, p) => s + p.shares, 0),
		buyCov: (allTrPagesByCond.get(cid) ?? [])
			.flat()
			.filter((t) => String(t.side ?? "").toUpperCase() === "BUY")
			.reduce((s, t) => s + num(t.size), 0),
	}));
	const totalAbsAll = condEntries.reduce((s, c) => s + c.absPnl, 0);
	const unreconciledTakerConds = new Set<string>();
	if (trTaker.truncated) {
		for (const c of condEntries) {
			if (c.posShares > 0 || (allTrPagesByCond.get(c.cid)?.length ?? 0) > 0) {
				unreconciledTakerConds.add(c.cid);
			}
		}
	}
	let coveredAbsNow = trTaker.truncated
		? 0
		: condEntries
				.filter((c) => c.buyCov >= 0.9 * c.posShares && c.posShares > 0)
				.reduce((s, c) => s + c.absPnl, 0);
	const needBackfill = condEntries
		.filter(
			(c) =>
				c.posShares > 0 && (trTaker.truncated || c.buyCov < 0.9 * c.posShares),
		)
		.sort((a, b) => b.absPnl - a.absPnl)
		.slice(0, opts.maxBackfillConditions);

	let backfilledConditions = 0;
	let backfillTruncConds = 0;
	await mapPool(
		needBackfill,
		5,
		async (item) => {
			if (
				!trTaker.truncated &&
				totalAbsAll > 0 &&
				coveredAbsNow / totalAbsAll >= 0.97
			) {
				return;
			}
			const [ca, ct] = await Promise.all([
				fetchPaginatedWallet<TradeRowV2>(
					`${DATA_API}/v2/trades`,
					{ user: opts.wallet, condition: item.cid, taker_only: "false" },
					6,
					rec("trades"),
				),
				fetchPaginatedWallet<TradeRowV2>(
					`${DATA_API}/v2/trades`,
					{ user: opts.wallet, condition: item.cid, taker_only: "true" },
					6,
					rec("trades"),
				),
			]);
			if (!ca.truncated && !ct.truncated) {
				if (shouldAcceptTier2Backfill(ca, ct)) {
					allTrPagesByCond.set(item.cid, ca.pages);
					takTrPagesByCond.set(item.cid, ct.pages);
					coveredAbsNow += item.absPnl;
					backfilledConditions += 1;
				}
				unreconciledTakerConds.delete(item.cid);
			} else {
				backfillTruncConds += 1;
				unreconciledTakerConds.add(item.cid);
			}
		},
		45_000,
	);

	const recons = new Map<string, ConditionFillRecon>();
	for (const [cid, ps] of posByCond.entries()) {
		const p0 = ps[0] as ClassifiedGo1000Position;
		const fk = fdKeyForPosition(p0);
		const fd =
			fdByKey[fk]?.fd ?? defaultFdForKey(p0.family, p0.asset, p0.cadence);
		const allRows = dedupeTradePages(allTrPagesByCond.get(cid) ?? []);
		const takRows = dedupeTradePages(takTrPagesByCond.get(cid) ?? []);
		recons.set(
			cid,
			reconstructGo1000ConditionFills({
				conditionId: cid,
				positions: ps,
				allTrades: allRows,
				takerTrades: takRows,
				mergeSharesActivity: mergeShByCond.get(cid) ?? 0,
				hasSplitOrConvActivity: splitConvConds.has(cid),
				fd,
				takerDataUnreconciled: unreconciledTakerConds.has(cid),
			}),
		);
	}

	return summarizeAttributionReport({
		wallet: opts.wallet,
		curve,
		positions,
		recons,
		truncFlags: {
			closedTrunc,
			redeemableTrunc: redeemable.truncated,
			openTrunc: openRaw.truncated,
			actAllTrunc: actAll.truncated,
			actMergeTrunc: actMerge.truncated,
			actSplitTrunc: actSplit.truncated,
			actConvTrunc: actConv.truncated,
			trAllTrunc: trAll.truncated,
			trTakerTrunc: trTaker.truncated,
			backfillTrunc: backfillTruncConds > 0,
			backfillTruncConds,
		},
		activityCounts: actCounts,
		activityUsdc: actUsdc,
		fdByKey,
		firstRecordedFeeTsSec,
		backfilledConditions,
		unreconciledTakerConds: unreconciledTakerConds.size,
		gammaVoidOrAmbiguousChecked: ambList.length,
		gammaVoidPayoutTokens,
		totalConditions: posByCond.size,
		elapsedSec: (Date.now() - started) / 1000,
		errs,
	});
}

// ---------------------------------------------------------------------------
// STUDY 2: Dynamic Binance Cancel-on-Move + Jump-Calibrated p_hat Ablation
// ---------------------------------------------------------------------------

export interface Kline {
	readonly openMs: number;
	readonly open: number;
	readonly high: number;
	readonly low: number;
	readonly close: number;
	readonly closeMs: number;
}
export interface TradePrint {
	readonly tsMs: number;
	readonly price: number;
	readonly size: number;
}
export interface RawBarrierMarket {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventSlug: string;
	readonly symbol: string;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly cadence: BarrierCadence;
	readonly windowStartMs: number;
	readonly endMs: number;
	readonly asOfMs: number;
	readonly yesTokenId: string;
	readonly outcome: 0 | 1;
	readonly tickSize: number | null;
	readonly fd: VenueFeeDescriptor;
}
export interface JumpParams {
	readonly lambda0: number;
	readonly eta0: number;
}
export interface LogitCalParams {
	readonly a: number;
	readonly b: number;
}
export interface JumpRegimeFeatures {
	readonly rv4h: number;
	readonly rv24: number;
	readonly rv7: number;
	readonly volRatio: number;
	readonly jumpShare: number;
	readonly maxJumpZ24h: number;
}
export interface DynamicCancelPolicy {
	readonly minLogDist: number | null;
	readonly minZDist: number | null;
	readonly minEdgeCancel: number | null;
	readonly maxAdverse15mRet: number | null;
	readonly maxQuoteHoldSec: number | null;
	readonly cancelLatencyMs: number;
	readonly useBarExtrema: boolean;
	readonly entryMinLogDist: number | null;
	readonly entryMinZDist: number | null;
	readonly allowedSymbols: readonly ("BTCUSDT" | "ETHUSDT")[] | null;
	readonly ethMaxVolRatio: number | null;
	readonly ethMaxJumpShare: number | null;
	readonly makerOffset: number;
	readonly minEdge: number;
	readonly minPrice: number;
	readonly maxPrice: number;
	readonly latencyMs: number;
	readonly strictThrough: boolean;
	readonly minFillShares: number;
	readonly minDistinctPrints: number;
	readonly tickMode: TickMode;
	readonly notionalUsd: number;
}
export type CancelReason =
	| "log_dist"
	| "z_dist"
	| "edge_flip"
	| "adverse_15m"
	| "max_hold"
	| null;

export interface SimulatedTrade {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventEndMs: number;
	readonly symbol: string;
	readonly cadence: BarrierCadence;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly outcomeSide: "YES" | "NO";
	readonly executionMode: "maker_only" | "taker_diagnostic";
	readonly signalTsMs: number;
	readonly fillTsMs: number;
	readonly midAtDecision: number;
	readonly fillPrice: number;
	readonly modelProb: number;
	readonly settlementOutcome: 0 | 1;
	readonly notionalUsd: number;
	readonly feePerShare: number;
	readonly netPnlUsd: number;
	readonly hasRealM60: boolean;
	readonly markout: FiveTermMarkout;
}
export interface DynamicCancelSimResult {
	readonly quoted: boolean;
	readonly cancelled: boolean;
	readonly cancelReason: CancelReason;
	readonly cancelTsMs: number | null;
	readonly cancelBarCloseMs: number | null;
	readonly trade: SimulatedTrade | null;
}

export function directionalLogDist(
	spot: number,
	barrier: number,
	touchDir: "up" | "down",
): number {
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(barrier) ||
		spot <= 0 ||
		barrier <= 0
	) {
		return 0;
	}
	return touchDir === "up"
		? Math.log(barrier / spot)
		: Math.log(spot / barrier);
}

/** Causal Barndorff-Nielsen & Shephard (2004) bipower variation jump share <= asOfMs. */
export function computeCausalJumpRegime(inp: {
	readonly k5m: readonly Kline[];
	readonly k1h: readonly Kline[];
	readonly asOfMs: number;
	readonly rv7Fallback: number;
	readonly rv24Fallback: number;
}): JumpRegimeFeatures {
	const i5End = causalLastIdx(inp.k5m, inp.asOfMs, (b) => b.closeMs);
	const start5m = inp.asOfMs - 24 * HOUR_MS;
	const rets5m: number[] = [];
	for (let i = Math.max(1, i5End - 290); i <= i5End; i += 1) {
		const prev = inp.k5m[i - 1];
		const cur = inp.k5m[i];
		if (
			!prev ||
			!cur ||
			cur.closeMs < start5m ||
			prev.close <= 0 ||
			cur.close <= 0
		) {
			continue;
		}
		if (cur.closeMs - prev.closeMs > 10 * 60_000) continue;
		const lr = Math.log(cur.close / prev.close);
		if (Number.isFinite(lr)) rets5m.push(lr);
	}
	let rvSum = 0;
	let bvSum = 0;
	let rv4Sum = 0;
	let rv4Cnt = 0;
	const start4hIdx = Math.max(0, rets5m.length - 48);
	for (let i = 0; i < rets5m.length; i += 1) {
		const r = rets5m[i] as number;
		rvSum += r * r;
		if (i >= start4hIdx) {
			rv4Sum += r * r;
			rv4Cnt += 1;
		}
		if (i >= 1) {
			bvSum += Math.abs(rets5m[i - 1] as number) * Math.abs(r);
		}
	}
	const bvScaled = (Math.PI / 2) * bvSum;
	const jumpShare =
		rvSum > 1e-12 ? Math.max(0, Math.min(1, (rvSum - bvScaled) / rvSum)) : 0;
	const rv4h =
		rv4Cnt >= 12
			? Math.sqrt((rv4Sum / rv4Cnt) * 365 * 24 * 12)
			: inp.rv24Fallback;
	const rv24 =
		rets5m.length >= 24
			? Math.sqrt((rvSum / rets5m.length) * 365 * 24 * 12)
			: inp.rv24Fallback;
	const rv7 = inp.rv7Fallback > 0 ? inp.rv7Fallback : rv24;

	const i1End = causalLastIdx(inp.k1h, inp.asOfMs, (b) => b.closeMs);
	const sigma1h = Math.max(1e-6, rv7 / Math.sqrt(365 * 24));
	let maxJumpZ24h = 0;
	for (let i = Math.max(1, i1End - 24); i <= i1End; i += 1) {
		const prev = inp.k1h[i - 1];
		const cur = inp.k1h[i];
		if (!prev || !cur || prev.close <= 0 || cur.close <= 0) continue;
		if (cur.closeMs - prev.closeMs > 2 * HOUR_MS) continue;
		const z = Math.abs(Math.log(cur.close / prev.close)) / sigma1h;
		if (Number.isFinite(z) && z > maxJumpZ24h) maxJumpZ24h = z;
	}
	return {
		rv4h,
		rv24,
		rv7,
		volRatio: rv7 > 1e-6 ? rv24 / rv7 : 1,
		jumpShare,
		maxJumpZ24h,
	};
}

/**
 * Isolated jump-tail augmented barrier touch probability (`M1 = M0 + single Poisson jump lever`).
 * Uses exact `pricePr1000Barrier` (`M0`) as its diffusion baseline so `jump.lambda0 === 0` reproduces
 * `M0` identically to machine precision.
 */
export function priceJumpAugmentedBarrierYes(inp: {
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly spot: number;
	readonly spotMs: number;
	readonly rv24: number;
	readonly rv7: number;
	readonly sviDev: number | null;
	readonly endMs: number;
	readonly asOfMs: number;
	readonly diurnalMult: number;
	readonly rnCarryAnn: number;
	readonly jump: JumpParams;
	readonly volRatio: number;
	readonly jumpShare: number;
}): number | null {
	const tRem = (inp.endMs - inp.asOfMs) / MS_PER_YEAR;
	if (
		!Number.isFinite(tRem) ||
		tRem <= 0 ||
		inp.spot <= 0 ||
		inp.barrier <= 0
	) {
		return null;
	}
	const logDist = directionalLogDist(inp.spot, inp.barrier, inp.touchDir);
	if (logDist <= 0) return 1;
	const pDiff = pricePr1000Barrier({
		barrier: inp.barrier,
		touchDir: inp.touchDir,
		spot: inp.spot,
		spotMs: inp.spotMs,
		rv24: inp.rv24,
		rv7: inp.rv7,
		endMs: inp.endMs,
		asOfMs: inp.asOfMs,
		diurnalMult: inp.diurnalMult,
		rnCarryAnn: inp.rnCarryAnn,
		sviIvAnn: inp.sviDev,
	});
	if (pDiff === null) return null;
	const regimeBoost = Math.max(
		0.5,
		1 + inp.jumpShare + Math.max(0, inp.volRatio - 1),
	);
	const lambdaEff = Math.max(0, inp.jump.lambda0) * regimeBoost;
	const hazard = lambdaEff * tRem * Math.exp(-inp.jump.eta0 * logDist);
	const pJump = 1 - Math.exp(-Math.max(0, Math.min(50, hazard)));
	return clampProb(1 - (1 - pDiff) * (1 - pJump));
}

export function priceLogitCalibrated(p: number, cal: LogitCalParams): number {
	return clampProb(sigmoid(cal.a + cal.b * logit(p)));
}

function fitJumpParamsOnDev(
	samples: readonly {
		readonly barrier: number;
		readonly touchDir: "up" | "down";
		readonly spot: number;
		readonly spotMs: number;
		readonly rv24: number;
		readonly rv7: number;
		readonly sviDev: number | null;
		readonly endMs: number;
		readonly asOfMs: number;
		readonly diurnalMult: number;
		readonly rnCarryAnn: number;
		readonly volRatio: number;
		readonly jumpShare: number;
		readonly outcome: 0 | 1;
	}[],
): JumpParams {
	if (samples.length < 15) return { lambda0: 6, eta0: 25 };
	const lambdas = [0.5, 2, 6, 15, 35] as const;
	const etas = [15, 25, 40, 60] as const;
	let best: JumpParams = { lambda0: 6, eta0: 25 };
	let bestLl = Number.POSITIVE_INFINITY;
	for (const lambda0 of lambdas) {
		for (const eta0 of etas) {
			let ll = 0;
			let cnt = 0;
			for (const s of samples) {
				const p = priceJumpAugmentedBarrierYes({
					...s,
					jump: { lambda0, eta0 },
				});
				if (p === null) continue;
				const pc = Math.max(1e-6, Math.min(1 - 1e-6, p));
				ll -= s.outcome === 1 ? Math.log(pc) : Math.log(1 - pc);
				cnt += 1;
			}
			const avg = cnt > 0 ? ll / cnt : Number.POSITIVE_INFINITY;
			if (avg < bestLl) {
				bestLl = avg;
				best = { lambda0, eta0 };
			}
		}
	}
	return best;
}

function softplus(z: number): number {
	return z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z));
}

/**
 * Regularized 2x2 damped Newton-Raphson Platt-logit calibration minimizing
 * `(1/n) sum [softplus(a + b*x) - y*(a + b*x)] + (l2/2) * (a^2 + (b - 1)^2)`.
 */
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
		hab = hab / n;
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

function findMidAt60s(
	prints: readonly TradePrint[],
	fillTsMs: number,
	fallback: number,
): { readonly midAt60s: number; readonly hasRealM60: boolean } {
	let before: TradePrint | null = null;
	for (const p of prints) {
		if (p.tsMs <= fillTsMs) continue;
		if (p.tsMs <= fillTsMs + 60_000) before = p;
		else if (p.tsMs <= fillTsMs + 300_000) {
			return before
				? { midAt60s: before.price, hasRealM60: true }
				: { midAt60s: p.price, hasRealM60: true };
		} else break;
	}
	return before
		? { midAt60s: before.price, hasRealM60: true }
		: { midAt60s: fallback, hasRealM60: false };
}

export function floorToTick(price: number, tickSize: number): number {
	if (!Number.isFinite(price) || !Number.isFinite(tickSize) || tickSize <= 0) {
		return 0.01;
	}
	return (
		Math.round(Math.floor((price + 1e-12) / tickSize) * tickSize * 1e4) / 1e4
	);
}

export function resolveTickSize(
	mid: number,
	marketTick: number | null,
	tickMode: TickMode,
): number {
	if (tickMode === "fine_001") return 0.001;
	if (tickMode === "coarse_010") return 0.01;
	if (marketTick !== null && Number.isFinite(marketTick) && marketTick > 0) {
		return marketTick;
	}
	return mid >= 0.95 || mid <= 0.05 ? 0.001 : 0.01;
}

/**
 * Strictly causal intraday cancel-on-spot-approach simulator.
 * Cancel effective time = `firstBreachBar.closeMs + policy.cancelLatencyMs`.
 * Any Polymarket fill print arriving at `p.tsMs < cancelEffectiveMs` STILL
 * executes (zero intra-bar look-ahead).
 */
export function simulateDynamicCancelMakerFill(inp: {
	readonly market: Pick<
		RawBarrierMarket,
		| "eventId"
		| "marketId"
		| "endMs"
		| "symbol"
		| "cadence"
		| "barrier"
		| "touchDir"
		| "tickSize"
		| "asOfMs"
	>;
	readonly outcomeSide: "YES" | "NO";
	readonly midAtDecision: number;
	readonly modelProb: number;
	readonly spotAtDecision: number;
	readonly sigmaEff: number;
	readonly rnCarryAnn: number;
	readonly settlementOutcome: 0 | 1;
	readonly prints: readonly TradePrint[];
	readonly bars: readonly Kline[];
	readonly regime: JumpRegimeFeatures;
	readonly policy: DynamicCancelPolicy;
	readonly priceYesAtBar?: (spot: number, barCloseMs: number) => number | null;
}): DynamicCancelSimResult {
	const { market: m, policy } = inp;
	if (
		policy.allowedSymbols !== null &&
		!policy.allowedSymbols.includes(m.symbol as "BTCUSDT" | "ETHUSDT")
	) {
		return {
			quoted: false,
			cancelled: false,
			cancelReason: null,
			cancelTsMs: null,
			cancelBarCloseMs: null,
			trade: null,
		};
	}
	if (m.symbol === "ETHUSDT") {
		if (
			policy.ethMaxVolRatio !== null &&
			inp.regime.volRatio > policy.ethMaxVolRatio
		) {
			return {
				quoted: false,
				cancelled: false,
				cancelReason: null,
				cancelTsMs: null,
				cancelBarCloseMs: null,
				trade: null,
			};
		}
		if (
			policy.ethMaxJumpShare !== null &&
			inp.regime.jumpShare > policy.ethMaxJumpShare
		) {
			return {
				quoted: false,
				cancelled: false,
				cancelReason: null,
				cancelTsMs: null,
				cancelBarCloseMs: null,
				trade: null,
			};
		}
	}
	const entryLogDist = directionalLogDist(
		inp.spotAtDecision,
		m.barrier,
		m.touchDir,
	);
	const entryT = Math.max(ONE_MIN_YEARS, (m.endMs - m.asOfMs) / MS_PER_YEAR);
	const entryZDist =
		entryLogDist / Math.max(1e-6, inp.sigmaEff * Math.sqrt(entryT));
	if (
		policy.entryMinLogDist !== null &&
		entryLogDist < policy.entryMinLogDist
	) {
		return {
			quoted: false,
			cancelled: false,
			cancelReason: null,
			cancelTsMs: null,
			cancelBarCloseMs: null,
			trade: null,
		};
	}
	if (policy.entryMinZDist !== null && entryZDist < policy.entryMinZDist) {
		return {
			quoted: false,
			cancelled: false,
			cancelReason: null,
			cancelTsMs: null,
			cancelBarCloseMs: null,
			trade: null,
		};
	}

	const tick = resolveTickSize(inp.midAtDecision, m.tickSize, policy.tickMode);
	const pLimit = Math.min(
		policy.maxPrice,
		floorToTick(inp.midAtDecision - policy.makerOffset, tick),
	);
	if (
		pLimit < policy.minPrice ||
		pLimit >= inp.midAtDecision ||
		pLimit > policy.maxPrice
	) {
		return {
			quoted: false,
			cancelled: false,
			cancelReason: null,
			cancelTsMs: null,
			cancelBarCloseMs: null,
			trade: null,
		};
	}
	if (inp.modelProb - pLimit < policy.minEdge) {
		return {
			quoted: false,
			cancelled: false,
			cancelReason: null,
			cancelTsMs: null,
			cancelBarCloseMs: null,
			trade: null,
		};
	}

	const orderLiveAtMs = m.asOfMs + policy.latencyMs;
	let cancelEffectiveMs: number | null =
		policy.maxQuoteHoldSec !== null
			? orderLiveAtMs + policy.maxQuoteHoldSec * 1000
			: null;
	let cancelReason: CancelReason =
		policy.maxQuoteHoldSec !== null ? "max_hold" : null;
	let cancelBarCloseMs: number | null = null;

	const hasBarRule =
		policy.minLogDist !== null ||
		policy.minZDist !== null ||
		policy.minEdgeCancel !== null ||
		policy.maxAdverse15mRet !== null;
	if (hasBarRule && inp.bars.length > 0) {
		const isUp = m.touchDir === "up";
		const startIdx = firstAtOrAfterIdx(inp.bars, m.asOfMs, (b) => b.closeMs);
		for (let i = startIdx; i < inp.bars.length; i += 1) {
			const b = inp.bars[i] as Kline;
			if (b.closeMs > m.endMs) break;
			const eff = b.closeMs + policy.cancelLatencyMs;
			if (cancelEffectiveMs !== null && eff >= cancelEffectiveMs) break;
			const sChk = policy.useBarExtrema ? (isUp ? b.high : b.low) : b.close;
			const ld = directionalLogDist(sChk, m.barrier, m.touchDir);
			const tRem = Math.max(ONE_MIN_YEARS, (m.endMs - b.closeMs) / MS_PER_YEAR);
			const zd = ld / Math.max(1e-6, inp.sigmaEff * Math.sqrt(tRem));
			let reason: CancelReason = null;
			if (policy.minLogDist !== null && ld < policy.minLogDist) {
				reason = "log_dist";
			} else if (policy.minZDist !== null && zd < policy.minZDist) {
				reason = "z_dist";
			} else if (policy.minEdgeCancel !== null) {
				const pYes = inp.priceYesAtBar
					? inp.priceYesAtBar(sChk, b.closeMs)
					: oneTouchDriftedGbmProb(
							sChk,
							m.barrier,
							inp.sigmaEff,
							tRem,
							m.touchDir,
							inp.rnCarryAnn,
							ONE_MIN_YEARS,
						);
				if (pYes !== null && Number.isFinite(pYes)) {
					const pSide = inp.outcomeSide === "NO" ? 1 - pYes : pYes;
					if (pSide - pLimit < policy.minEdgeCancel) reason = "edge_flip";
				}
			}
			if (reason === null && policy.maxAdverse15mRet !== null) {
				const refIdx = causalLastIdx(
					inp.bars,
					b.closeMs - 15 * 60_000,
					(x) => x.closeMs,
				);
				const refBar = refIdx >= 0 ? inp.bars[refIdx] : undefined;
				if (refBar && refBar.close > 0 && sChk > 0) {
					const advRet = isUp
						? Math.log(sChk / refBar.close)
						: Math.log(refBar.close / sChk);
					if (advRet >= policy.maxAdverse15mRet) reason = "adverse_15m";
				}
			}
			if (reason !== null) {
				cancelEffectiveMs = eff;
				cancelReason = reason;
				cancelBarCloseMs = b.closeMs;
				break;
			}
		}
	}

	let cumShares = 0;
	let hitPrints = 0;
	let fillPrint: TradePrint | null = null;
	let cancelledBeforeFill = false;
	for (const p of inp.prints) {
		if (p.tsMs < orderLiveAtMs) continue;
		if (p.tsMs > m.endMs) break;
		if (cancelEffectiveMs !== null && p.tsMs >= cancelEffectiveMs) {
			cancelledBeforeFill = true;
			break;
		}
		const hit = policy.strictThrough ? p.price < pLimit : p.price <= pLimit;
		if (!hit) continue;
		cumShares += p.size;
		hitPrints += 1;
		if (
			cumShares >= policy.minFillShares &&
			hitPrints >= policy.minDistinctPrints
		) {
			fillPrint = p;
			break;
		}
	}
	if (!fillPrint) {
		const cancelled = cancelledBeforeFill || cancelEffectiveMs !== null;
		return {
			quoted: true,
			cancelled,
			cancelReason: cancelled ? cancelReason : null,
			cancelTsMs: cancelled ? cancelEffectiveMs : null,
			cancelBarCloseMs,
			trade: null,
		};
	}
	const { midAt60s, hasRealM60 } = findMidAt60s(
		inp.prints,
		fillPrint.tsMs,
		inp.midAtDecision,
	);
	const markout = computeFiveTermMarkout({
		side: 1,
		midAtDecision: inp.midAtDecision,
		fillPrice: pLimit,
		midAt60s,
		settlementOutcome: inp.settlementOutcome,
		feePerShare: 0,
	});
	const shares = policy.notionalUsd / pLimit;
	return {
		quoted: true,
		cancelled: false,
		cancelReason: null,
		cancelTsMs: cancelEffectiveMs,
		cancelBarCloseMs,
		trade: {
			eventId: m.eventId,
			marketId: m.marketId,
			eventEndMs: m.endMs,
			symbol: m.symbol,
			cadence: m.cadence,
			barrier: m.barrier,
			touchDir: m.touchDir,
			outcomeSide: inp.outcomeSide,
			executionMode: "maker_only",
			signalTsMs: m.asOfMs,
			fillTsMs: fillPrint.tsMs,
			midAtDecision: inp.midAtDecision,
			fillPrice: pLimit,
			modelProb: inp.modelProb,
			settlementOutcome: inp.settlementOutcome,
			notionalUsd: policy.notionalUsd,
			feePerShare: 0,
			netPnlUsd: shares * markout.netPerShare,
			hasRealM60,
			markout,
		},
	};
}

export function simulateTakerDiagnostic(
	m: RawBarrierMarket,
	outcomeSide: "YES" | "NO",
	midAtDecision: number,
	modelProb: number,
	settlementOutcome: 0 | 1,
	prints: readonly TradePrint[],
): { readonly quoted: boolean; readonly trade: SimulatedTrade | null } {
	const hs = 0.005;
	const estAsk = Math.min(0.999, midAtDecision + hs);
	if (estAsk < 0.95 || estAsk > 0.995) return { quoted: false, trade: null };
	const estFee = computePolymarketPerShareFee(estAsk, m.fd, "taker");
	if (modelProb - estAsk - estFee < 0.005)
		return { quoted: false, trade: null };
	const minTs = m.asOfMs + 60_000;
	const maxTs = Math.min(m.endMs, minTs + 30 * 60_000);
	const exec = prints.find((p) => p.tsMs >= minTs && p.tsMs <= maxTs) ?? null;
	if (!exec) return { quoted: true, trade: null };
	const pFill = Math.min(0.999, exec.price + hs);
	if (pFill < 0.95 || pFill > 0.995) return { quoted: true, trade: null };
	const fee = computePolymarketPerShareFee(pFill, m.fd, "taker");
	if (modelProb - pFill - fee < 0) return { quoted: true, trade: null };
	const { midAt60s, hasRealM60 } = findMidAt60s(prints, exec.tsMs, exec.price);
	const markout = computeFiveTermMarkout({
		side: 1,
		midAtDecision,
		fillPrice: pFill,
		midAt60s,
		settlementOutcome,
		feePerShare: fee,
	});
	const shares = DEFAULT_NOTIONAL_USD / pFill;
	return {
		quoted: true,
		trade: {
			eventId: m.eventId,
			marketId: m.marketId,
			eventEndMs: m.endMs,
			symbol: m.symbol,
			cadence: m.cadence,
			barrier: m.barrier,
			touchDir: m.touchDir,
			outcomeSide,
			executionMode: "taker_diagnostic",
			signalTsMs: m.asOfMs,
			fillTsMs: exec.tsMs,
			midAtDecision,
			fillPrice: pFill,
			modelProb,
			settlementOutcome,
			notionalUsd: DEFAULT_NOTIONAL_USD,
			feePerShare: fee,
			netPnlUsd: shares * markout.netPerShare,
			hasRealM60,
			markout,
		},
	};
}

export interface ArmStats {
	readonly armId: string;
	readonly executionMode: "maker_only" | "taker_diagnostic";
	readonly nQuoted: number;
	readonly nCancelled: number;
	readonly nFills: number;
	readonly nEvents: number;
	readonly netPnlUsd: number;
	readonly rawNetPnlUsd: number;
	readonly roiPct: number;
	readonly winRatePct: number | null;
	readonly nLossEvents: number;
	readonly totalLossUsd: number;
	readonly maxDrawdownUsd: number;
	readonly tailCensored: boolean;
	readonly tStat: number | null;
	readonly tBonfInRun20: number;
	readonly tBonfCum75: number;
	readonly passesTBonf: boolean;
	readonly dsr: number | null;
	readonly exBest3Usd: number | null;
	readonly exBest5Usd: number | null;
	readonly h1NetPnlUsd: number;
	readonly h2NetPnlUsd: number;
	readonly avgMarkout: {
		readonly t1: number | null;
		readonly t2: number | null;
		readonly t3: number | null;
		readonly t4: number | null;
		readonly t5: number | null;
		readonly m60: number | null;
		readonly net: number | null;
		readonly maxIdentityErr: number;
		readonly hasRealM60Pct: number | null;
	};
	readonly eventRets: Map<string, number>;
}

export function computeArmStats(
	armId: string,
	trades: readonly SimulatedTrade[],
	opts: {
		readonly executionMode: "maker_only" | "taker_diagnostic";
		readonly nQuoted: number;
		readonly nCancelled: number;
		readonly cumTrials?: number;
	},
): ArmStats {
	const cumTrials = opts.cumTrials ?? CUMULATIVE_TRIALS;
	const cap = DEFAULT_NOTIONAL_USD;
	const eventRets = new Map<string, number>();
	if (trades.length === 0) {
		return {
			armId,
			executionMode: opts.executionMode,
			nQuoted: opts.nQuoted,
			nCancelled: opts.nCancelled,
			nFills: 0,
			nEvents: 0,
			netPnlUsd: 0,
			rawNetPnlUsd: 0,
			roiPct: 0,
			winRatePct: null,
			nLossEvents: 0,
			totalLossUsd: 0,
			maxDrawdownUsd: 0,
			tailCensored: true,
			tStat: null,
			tBonfInRun20: r4(studentTBonfThreshold(1, IN_RUN_TRIALS, 2)),
			tBonfCum75: r4(studentTBonfThreshold(1, cumTrials, 2)),
			passesTBonf: false,
			dsr: null,
			exBest3Usd: null,
			exBest5Usd: null,
			h1NetPnlUsd: 0,
			h2NetPnlUsd: 0,
			avgMarkout: {
				t1: null,
				t2: null,
				t3: null,
				t4: null,
				t5: null,
				m60: null,
				net: null,
				maxIdentityErr: 0,
				hasRealM60Pct: null,
			},
			eventRets,
		};
	}
	const byEv = new Map<string, { endMs: number; pnl: number; not: number }>();
	let rawNet = 0;
	let wins = 0;
	let sT1 = 0;
	let sT2 = 0;
	let sT3 = 0;
	let sT4 = 0;
	let sT5 = 0;
	let sM60 = 0;
	let sNet = 0;
	let maxIdErr = 0;
	let realM60 = 0;
	for (const tr of trades) {
		rawNet += tr.netPnlUsd;
		if (tr.settlementOutcome === 1) wins += 1;
		sT1 += tr.markout.t1HalfSpread;
		sT2 += tr.markout.t2Incentives;
		sT3 += tr.markout.t3InstantToxicity;
		sT4 += tr.markout.t4MacroDrift;
		sT5 += tr.markout.t5FeesSlip;
		sM60 += tr.markout.m60;
		sNet += tr.markout.netPerShare;
		if (tr.markout.identityError > maxIdErr)
			maxIdErr = tr.markout.identityError;
		if (tr.hasRealM60) realM60 += 1;
		const e = byEv.get(tr.eventId) ?? { endMs: tr.eventEndMs, pnl: 0, not: 0 };
		e.endMs = Math.max(e.endMs, tr.eventEndMs);
		e.pnl += tr.netPnlUsd;
		e.not += tr.notionalUsd;
		byEv.set(tr.eventId, e);
	}
	const sorted = [...byEv.entries()]
		.map(([id, e]) => {
			const ret = e.not > 0 ? e.pnl / e.not : 0;
			eventRets.set(id, ret);
			return { id, endMs: e.endMs, ret, pnl: cap * ret };
		})
		.sort((a, b) => a.endMs - b.endMs || (a.id < b.id ? -1 : 1));
	const evPnls = sorted.map((e) => e.pnl);
	const evRets = sorted.map((e) => e.ret);
	const netPnl = evPnls.reduce((s, x) => s + x, 0);
	const nEv = sorted.length;
	const nLossEv = evPnls.filter((x) => x < 0).length;
	const totalLoss = evPnls.filter((x) => x < 0).reduce((s, x) => s + x, 0);
	let eq = 0;
	let peak = 0;
	let maxDd = 0;
	for (const p of evPnls) {
		eq += p;
		if (eq > peak) peak = eq;
		if (peak - eq > maxDd) maxDd = peak - eq;
	}
	const mid = Math.floor(nEv / 2);
	const h1 = evPnls.slice(0, mid).reduce((s, x) => s + x, 0);
	const h2 = evPnls.slice(mid).reduce((s, x) => s + x, 0);
	const trim = (k: number) =>
		nEv <= k
			? null
			: r2(
					[...evPnls]
						.sort((a, b) => b - a)
						.slice(k)
						.reduce((s, x) => s + x, 0),
				);
	const tStat = calcT(evPnls);
	const tBonfInRun20 = studentTBonfThreshold(
		Math.max(1, nEv - 1),
		IN_RUN_TRIALS,
		2,
	);
	const tBonfCum75 = studentTBonfThreshold(Math.max(1, nEv - 1), cumTrials, 2);
	const dsrRes = deflatedSharpeRatio(evRets, cumTrials);
	const nTr = trades.length;
	return {
		armId,
		executionMode: opts.executionMode,
		nQuoted: opts.nQuoted,
		nCancelled: opts.nCancelled,
		nFills: nTr,
		nEvents: nEv,
		netPnlUsd: r2(netPnl),
		rawNetPnlUsd: r2(rawNet),
		roiPct: r2((netPnl / (nEv * cap)) * 100),
		winRatePct: r2((wins / nTr) * 100),
		nLossEvents: nLossEv,
		totalLossUsd: r2(totalLoss),
		maxDrawdownUsd: r2(maxDd),
		tailCensored: nLossEv === 0 && nEv < 150,
		tStat: tStat !== null ? r2(tStat) : null,
		tBonfInRun20: r4(tBonfInRun20),
		tBonfCum75: r4(tBonfCum75),
		passesTBonf:
			nEv >= 30 && netPnl > 0 && tStat !== null && tStat >= tBonfCum75,
		dsr: dsrRes.dsr,
		exBest3Usd: trim(3),
		exBest5Usd: trim(5),
		h1NetPnlUsd: r2(h1),
		h2NetPnlUsd: r2(h2),
		avgMarkout: {
			t1: r4(sT1 / nTr),
			t2: r4(sT2 / nTr),
			t3: r4(sT3 / nTr),
			t4: r4(sT4 / nTr),
			t5: r4(sT5 / nTr),
			m60: r4(sM60 / nTr),
			net: r4(sNet / nTr),
			maxIdentityErr: Number(maxIdErr.toExponential(2)),
			hasRealM60Pct: r1((realM60 / nTr) * 100),
		},
		eventRets,
	};
}

export function pairedDeltaVsBaseline(
	base: ArmStats,
	cand: ArmStats,
): { readonly deltaNetUsd: number; readonly pairedT: number | null } {
	const evs = new Set([...base.eventRets.keys(), ...cand.eventRets.keys()]);
	const diffs: number[] = [];
	let sum = 0;
	for (const id of evs) {
		const d =
			((cand.eventRets.get(id) ?? 0) - (base.eventRets.get(id) ?? 0)) *
			DEFAULT_NOTIONAL_USD;
		diffs.push(d);
		sum += d;
	}
	const t = calcT(diffs);
	return { deltaNetUsd: r2(sum), pairedT: t !== null ? r2(t) : null };
}

export function classifyDynamicCancelVerdict(inp: {
	readonly arm: ArmStats;
	readonly size50NetUsd: number;
	readonly queue200NetUsd: number;
	readonly tick010NetUsd: number;
	readonly pbo: PboResult;
}): {
	readonly verdict:
		| "CONDITIONAL_GO_PREVIEW_PAPER"
		| "BASELINE_REJECTED"
		| "UNPROVEN";
	readonly capitalGate: "BLOCK RELEASE";
	readonly failedGates: readonly string[];
	readonly reason: string;
} {
	const a = inp.arm;
	if (a.nEvents < 30 || a.tailCensored) {
		return {
			verdict: "UNPROVEN",
			capitalGate: "BLOCK RELEASE",
			failedGates: ["sampleOrCensored"],
			reason: `Insufficient or tail-censored OOS sample (nEv=${a.nEvents}, lEv=${a.nLossEvents}).`,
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
		queue200Ok: inp.queue200NetUsd > 0,
		tick010Ok: inp.tick010NetUsd > 0,
	};
	const failedGates = Object.entries(gates)
		.filter(([, ok]) => !ok)
		.map(([k]) => k);
	if (failedGates.length === 0) {
		return {
			verdict: "CONDITIONAL_GO_PREVIEW_PAPER",
			capitalGate: "BLOCK RELEASE",
			failedGates: [],
			reason: `${a.armId} cleared all OOS gates at N_cum=${CUMULATIVE_TRIALS} (nEv=${a.nEvents}, net=$${a.netPnlUsd}, t=${a.tStat}>=${a.tBonfCum75}, DSR=${a.dsr}, PBO=${inp.pbo.pbo}, queue200=$${inp.queue200NetUsd}). Live capital stays BLOCK RELEASE.`,
		};
	}
	return {
		verdict: "BASELINE_REJECTED",
		capitalGate: "BLOCK RELEASE",
		failedGates,
		reason: `${a.armId} failed OOS gate(s): ${failedGates.join(", ")} (nEv=${a.nEvents}, net=$${a.netPnlUsd}, lEv=${a.nLossEvents}, t=${a.tStat ?? "n/a"}/${a.tBonfCum75}, DSR=${a.dsr ?? "n/a"}, PBO=${inp.pbo.pbo ?? "n/a"}, queue200=$${inp.queue200NetUsd}).`,
	};
}

// ---------------------------------------------------------------------------
// Pre-registered 18-arm ablation matrix (A0..A17)
// ---------------------------------------------------------------------------

type ModelKey = "M0" | "M1" | "M2";
interface ArmDef {
	readonly id: string;
	readonly model: ModelKey;
	readonly policy: DynamicCancelPolicy;
}

function basePolicy(
	overrides: Partial<DynamicCancelPolicy> = {},
): DynamicCancelPolicy {
	return {
		minLogDist: null,
		minZDist: null,
		minEdgeCancel: null,
		maxAdverse15mRet: null,
		maxQuoteHoldSec: null,
		cancelLatencyMs: 5_000,
		useBarExtrema: true,
		entryMinLogDist: null,
		entryMinZDist: null,
		allowedSymbols: null,
		ethMaxVolRatio: null,
		ethMaxJumpShare: null,
		makerOffset: 0.005,
		minEdge: 0.005,
		minPrice: 0.95,
		maxPrice: 0.995,
		latencyMs: 60_000,
		strictThrough: true,
		minFillShares: 0,
		minDistinctPrints: 1,
		tickMode: "market",
		notionalUsd: DEFAULT_NOTIONAL_USD,
		...overrides,
	};
}

export const ABLATION_ARMS: readonly ArmDef[] = [
	{ id: "A0_static_base", model: "M0", policy: basePolicy() },
	{ id: "A1_log020", model: "M0", policy: basePolicy({ minLogDist: 0.02 }) },
	{ id: "A2_log030", model: "M0", policy: basePolicy({ minLogDist: 0.03 }) },
	{ id: "A3_log040", model: "M0", policy: basePolicy({ minLogDist: 0.04 }) },
	{ id: "A4_z150", model: "M0", policy: basePolicy({ minZDist: 1.5 }) },
	{ id: "A5_z200", model: "M0", policy: basePolicy({ minZDist: 2.0 }) },
	{ id: "A6_z250", model: "M0", policy: basePolicy({ minZDist: 2.5 }) },
	{
		id: "A7_edge_flip",
		model: "M0",
		policy: basePolicy({ minEdgeCancel: 0.002 }),
	},
	{
		id: "A8_spec_combo",
		model: "M0",
		policy: basePolicy({
			minLogDist: 0.02,
			minZDist: 1.5,
			minEdgeCancel: 0.002,
			maxQuoteHoldSec: 1800,
		}),
	},
	{
		id: "A9_adv15m_10",
		model: "M0",
		policy: basePolicy({ maxAdverse15mRet: 0.01 }),
	},
	{
		id: "A10_adv15m_20",
		model: "M0",
		policy: basePolicy({ maxAdverse15mRet: 0.02 }),
	},
	{
		id: "A11_btc_only_static",
		model: "M0",
		policy: basePolicy({ allowedSymbols: ["BTCUSDT"] }),
	},
	{
		id: "A12_btc_only_log020",
		model: "M0",
		policy: basePolicy({
			allowedSymbols: ["BTCUSDT"],
			minLogDist: 0.02,
			minZDist: 1.5,
		}),
	},
	{
		id: "A13_eth_vol_gate",
		model: "M0",
		policy: basePolicy({
			minLogDist: 0.02,
			minZDist: 1.5,
			ethMaxVolRatio: 1.25,
			ethMaxJumpShare: 0.35,
		}),
	},
	{ id: "A14_m1_jump_static", model: "M1", policy: basePolicy() },
	{
		id: "A15_m1_jump_combo",
		model: "M1",
		policy: basePolicy({
			minLogDist: 0.02,
			minZDist: 1.5,
			minEdgeCancel: 0.002,
		}),
	},
	{
		id: "A16_m2_cal_combo",
		model: "M2",
		policy: basePolicy({
			minLogDist: 0.02,
			minZDist: 1.5,
			minEdgeCancel: 0.002,
		}),
	},
	{
		id: "A17_btc_m1_combo",
		model: "M1",
		policy: basePolicy({
			allowedSymbols: ["BTCUSDT"],
			minLogDist: 0.02,
			minZDist: 1.5,
			minEdgeCancel: 0.002,
		}),
	},
];

// ---------------------------------------------------------------------------
// Corpus discovery & market-data loaders (matching PR #1017 Run 8 PIT hygiene)
// ---------------------------------------------------------------------------

const SYMBOL_PATTERNS: readonly (readonly [RegExp, string])[] = [
	[/\b(?:bitcoin|btc)\b/i, "BTCUSDT"],
	[/\b(?:ethereum|eth)\b/i, "ETHUSDT"],
	[/\b(?:solana|sol)\b/i, "SOLUSDT"],
	[/\b(?:xrp|ripple)\b/i, "XRPUSDT"],
];
const EXCLUDED_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|sol\s*\/\s*eth|sol\s*\/\s*btc|outperform|vs\.?|up or down|updown|5m|15m|5-minute|15-minute|between|dominance|market\s+cap|fdv|etf|gas\s+fees?|green\s+days?|red\s+days?|tvl|holders|transactions?|flip|ath\s+before)\b|%/i;
const BARRIER_TITLE_RE =
	/\b(reach|hit|touch|pump\s+to|climb\s+to|rally\s+to|dip\s+to|dip\s+below|drop\s+to|drop\s+below|fall\s+to|fall\s+below|crash\s+to|plunge\s+to)\s+\$?(\d+(?:\.\d+)?)\s*([km])?\b/i;
const BARRIER_GROUP_RE = /([↑↓])\s*\$?(\d+(?:\.\d+)?)\s*([km])?/i;
const BARRIER_CTX_RE =
	/\b(?:what\s+price\s+will|hit|reach|dip|touch|drop|fall|crash|plunge|pump|climb|rally)\b/i;
const MONTHS_MAP: Readonly<Record<string, number>> = {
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
const MO_ALT = Object.keys(MONTHS_MAP).join("|");
const RANGE_RE = new RegExp(
	`\\b(${MO_ALT})\\s+(\\d{1,2})\\s*[–-]\\s*(?:[a-z]+\\s+)?\\d{1,2}`,
	"i",
);
const IN_MO_RE = new RegExp(`\\bin\\s+(${MO_ALT})(?:\\s+(\\d{4}))?\\b`, "i");
const MONTHS_SHORT: Readonly<Record<string, number>> = {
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

function parseStrList(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const p: unknown = JSON.parse(raw);
			return Array.isArray(p) ? p.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function parseExpandedCryptoBarrier(title: string, groupItemTitle = "") {
	if (EXCLUDED_RE.test(`${title} ${groupItemTitle}`)) return null;
	const cleanTitle = title.replace(/,/g, "");
	const hits: string[] = [];
	for (const [re, sym] of SYMBOL_PATTERNS) {
		if (re.test(cleanTitle)) hits.push(sym);
	}
	if (hits.length !== 1) return null;
	const symbol = hits[0] as string;
	const m =
		BARRIER_TITLE_RE.exec(cleanTitle) ??
		(BARRIER_CTX_RE.test(cleanTitle)
			? BARRIER_GROUP_RE.exec(groupItemTitle.replace(/,/g, ""))
			: null);
	if (!m) return null;
	const verb = (m[1] ?? "").toLowerCase();
	const raw = Number(m[2]);
	if (!Number.isFinite(raw) || raw <= 0) return null;
	const unit = (m[3] ?? "").toLowerCase();
	const barrier = unit === "k" ? raw * 1_000 : unit === "m" ? raw * 1e6 : raw;
	const touchDir: "up" | "down" =
		verb === "↓" ||
		verb.startsWith("dip") ||
		verb.startsWith("drop") ||
		verb.startsWith("fall") ||
		verb.startsWith("crash") ||
		verb.startsWith("plunge")
			? "down"
			: "up";
	return { symbol, barrier, touchDir };
}

function parseMarketCadenceAndStartMs(
	title: string,
	marketStartRaw: unknown,
	eventStartRaw: unknown,
	endMs: number,
): { readonly cadence: BarrierCadence; readonly windowStartMs: number } {
	const mStart = Date.parse(String(marketStartRaw ?? ""));
	const eStart = Date.parse(String(eventStartRaw ?? ""));
	const ed = new Date(endMs);
	const yrFor = (mo: number) =>
		mo > ed.getUTCMonth() + 1 ? ed.getUTCFullYear() - 1 : ed.getUTCFullYear();
	let titleStartMs = Number.NaN;
	const mR = RANGE_RE.exec(title);
	if (mR) {
		const mo = MONTHS_MAP[(mR[1] ?? "").toLowerCase()];
		const day = Number(mR[2]);
		if (mo !== undefined && day >= 1 && day <= 31) {
			titleStartMs = Date.UTC(yrFor(mo), mo, day);
		}
	} else {
		const mM = IN_MO_RE.exec(title);
		if (mM) {
			const mo = MONTHS_MAP[(mM[1] ?? "").toLowerCase()];
			if (mo !== undefined) {
				titleStartMs = Date.UTC(mM[2] ? Number(mM[2]) : yrFor(mo), mo, 1);
			}
		}
	}
	const rawStart = Number.isFinite(mStart)
		? mStart
		: Number.isFinite(titleStartMs)
			? titleStartMs
			: Number.isFinite(eStart)
				? eStart
				: endMs - 7 * DAY_MS;
	const windowStartMs =
		rawStart < endMs - 2 * HOUR_MS
			? Number.isFinite(titleStartMs) &&
				titleStartMs < endMs - 2 * HOUR_MS &&
				titleStartMs >= rawStart - DAY_MS
				? Math.min(rawStart, titleStartMs)
				: rawStart
			: endMs - DAY_MS;
	const durDays = (endMs - windowStartMs) / DAY_MS;
	const cadence: BarrierCadence =
		durDays <= 2.5
			? "daily"
			: durDays <= 10
				? "weekly"
				: durDays <= 45
					? "monthly"
					: "quarterly_plus";
	return { cadence, windowStartMs };
}

function parseFeeDescriptor(raw: unknown): VenueFeeDescriptor {
	if (raw && typeof raw === "object") {
		const o = raw as Record<string, unknown>;
		if (
			typeof o.rate === "number" &&
			Number.isFinite(o.rate) &&
			typeof o.exponent === "number" &&
			Number.isFinite(o.exponent)
		) {
			return {
				rate: o.rate,
				exponent: o.exponent,
				takerOnly: o.takerOnly !== false,
			};
		}
	}
	return LIVE_CRYPTO_FD;
}

function dayFloorMs(ms: number): number {
	return Math.floor(ms / DAY_MS) * DAY_MS;
}

function isBarrierTouchedCausal(
	barrier: number,
	touchDir: "up" | "down",
	windowStartMs: number,
	asOfMs: number,
	spot: number,
	k1h: readonly Kline[],
	k5m: readonly Kline[],
	k1m: readonly Kline[],
): boolean {
	const isUp = touchDir === "up";
	if (spot > 0 && (isUp ? spot >= barrier : spot <= barrier)) return true;
	const scan = (bars: readonly Kline[]) => {
		for (const b of bars) {
			if (b.closeMs < windowStartMs) continue;
			if (b.closeMs > asOfMs) break;
			if (isUp ? b.high >= barrier : b.low <= barrier) return true;
		}
		return false;
	};
	return scan(k1h) || scan(k5m) || scan(k1m);
}

function buildDayFlooredDiurnalProfile(
	rv: readonly HourlyRealizedVarianceBar[],
	asOfMs: number,
): DiurnalVarianceProfile {
	const profAsOfMs = dayFloorMs(asOfMs);
	const hi = causalLastIdx(rv, profAsOfMs, (h) => h.hourStartMs + HOUR_MS);
	const samples: HourlyVarianceSample[] = [];
	for (let j = Math.max(0, hi - 720); j <= hi; j += 1) {
		const h = rv[j];
		if (h && h.hourStartMs >= profAsOfMs - 30 * DAY_MS) {
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
	}
	return buildCausalDiurnalVarianceProfile(samples, profAsOfMs);
}

export function selectBestArmOnSplit(
	arms: readonly ArmStats[],
	minEvents = 30,
): {
	readonly bestAll: ArmStats;
	readonly bestUncensored: ArmStats;
	readonly usedFallback: boolean;
} {
	const sortedAll = [...arms].sort(
		(a, b) => (b.tStat ?? -99) - (a.tStat ?? -99),
	);
	const bestAll = sortedAll[0] as ArmStats;
	const uncensored = arms.filter(
		(a) => a.nEvents >= minEvents && !a.tailCensored,
	);
	if (uncensored.length > 0) {
		const bestUncensored = [...uncensored].sort(
			(a, b) => (b.tStat ?? -99) - (a.tStat ?? -99),
		)[0] as ArmStats;
		return { bestAll, bestUncensored, usedFallback: false };
	}
	return { bestAll, bestUncensored: bestAll, usedFallback: true };
}

export function pricePr1000Barrier(inp: {
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly spot: number;
	readonly spotMs: number;
	readonly rv24: number;
	readonly rv7: number;
	readonly endMs: number;
	readonly asOfMs: number;
	readonly diurnalMult: number;
	readonly rnCarryAnn: number;
	readonly sviIvAnn: number | null;
}): number | null {
	const rawT = (inp.endMs - inp.asOfMs) / MS_PER_YEAR;
	if (!Number.isFinite(rawT) || rawT <= 0) return null;
	const rvAnn = Math.sqrt(0.5 * inp.rv24 * inp.rv24 + 0.5 * inp.rv7 * inp.rv7);
	const dMult =
		Number.isFinite(inp.diurnalMult) && inp.diurnalMult > 0
			? inp.diurnalMult
			: 1;
	const rvVarDiurnal = rvAnn * rvAnn * dMult;
	const iv =
		inp.sviIvAnn !== null && Number.isFinite(inp.sviIvAnn) && inp.sviIvAnn > 0
			? inp.sviIvAnn
			: null;
	const sigmaEff =
		iv !== null
			? Math.sqrt(0.75 * rvVarDiurnal + 0.25 * iv * iv)
			: Math.sqrt(rvVarDiurnal);
	const res = evaluateCryptoDistributionFairValue(
		{
			contractKind: "one_touch_barrier",
			barrier: inp.barrier,
			touchDir: inp.touchDir,
			spot: inp.spot,
			spotObservedAtMs: inp.spotMs,
			sigmaShortAnn: sigmaEff,
			sigmaLongAnn: sigmaEff,
			sigmaObservedAtMs: inp.spotMs,
			expiryAtMs: inp.endMs,
			asOfMs: inp.asOfMs,
			diurnalVarianceMultiplier: 1,
			driftAnn: inp.rnCarryAnn,
			monitoringStepYears: ONE_MIN_YEARS,
			barrierPricingMode: "drifted_sv_t3_bgk",
		},
		{
			...cryptoDistributionFairValueModel.defaultParams,
			maxSpotAgeMs: 4 * HOUR_MS,
			maxSigmaAgeMs: 4 * HOUR_MS,
			blendWeightT3: 0.25,
			barrierVolScale: 0.95,
		},
	);
	return res.ok ? clampProb(res.pStar) : null;
}

interface BinanceFunding {
	readonly tsMs: number;
	readonly rateAnn: number;
}
interface DeribitFunding {
	readonly tsMs: number;
	readonly indexPrice: number;
	readonly interest8h: number;
}
interface HourlyBar {
	readonly closeMs: number;
	readonly close: number;
}
interface DeribitQSeries {
	readonly expiryMs: number;
	readonly bars: readonly HourlyBar[];
}
interface PitSviExpiry extends CryptoFittedSviExpirySlice {
	readonly forwardCarry: number;
	readonly sviForward: SviSliceParams | null;
}

async function discoverBtcEthBarriers(
	onErr: () => void,
): Promise<RawBarrierMarket[]> {
	const nowMs = Date.now();
	const seenM = new Set<string>();
	const markets: RawBarrierMarket[] = [];
	const seriesIds = new Set<number>(SEED_BARRIER_SERIES);

	const ingest = (evs: unknown[], collect: boolean) => {
		for (const rawEv of evs) {
			const ev = rawEv as Record<string, unknown>;
			const eventId = String(ev.id ?? "");
			const evSlug = String(ev.slug ?? "");
			const mkts = Array.isArray(ev.markets) ? ev.markets : [];
			if (!eventId || mkts.length === 0) continue;
			let matched = false;
			for (const rawM of mkts) {
				const m = rawM as Record<string, unknown>;
				const q = String(m.question ?? m.title ?? "");
				const gt = String(m.groupItemTitle ?? "");
				const parsed = parseExpandedCryptoBarrier(q, gt);
				if (!parsed) continue;
				matched = true;
				if (parsed.symbol !== "BTCUSDT" && parsed.symbol !== "ETHUSDT")
					continue;
				const endMs = Date.parse(String(m.endDate ?? ev.endDate ?? ""));
				if (!Number.isFinite(endMs) || endMs > nowMs - HOUR_MS) continue;
				const outcomes = parseStrList(m.outcomes);
				if (
					outcomes.length < 2 ||
					outcomes[0]?.trim().toLowerCase() !== "yes"
				) {
					continue;
				}
				const tokens = parseStrList(m.clobTokenIds);
				const prices = parseStrList(m.outcomePrices).map(Number);
				if (tokens.length < 2 || prices.length < 2) continue;
				const p0 = prices[0] ?? 0.5;
				const p1 = prices[1] ?? 0.5;
				if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01)) {
					continue;
				}
				const mid =
					typeof m.conditionId === "string" ? m.conditionId.trim() : "";
				if (!mid || !tokens[0] || seenM.has(mid)) continue;
				const { cadence, windowStartMs } = parseMarketCadenceAndStartMs(
					q,
					m.startDate ?? m.createdAt,
					ev.startDate,
					endMs,
				);
				const asOfMs =
					cadence === "daily" ? endMs - 12 * HOUR_MS : endMs - 72 * HOUR_MS;
				if (asOfMs < windowStartMs + 2 * HOUR_MS || asOfMs >= endMs - HOUR_MS) {
					continue;
				}
				seenM.add(mid);
				const tk = Number(
					m.orderPriceMinTickSize ?? m.minimum_tick_size ?? m.tickSize,
				);
				markets.push({
					eventId,
					marketId: mid,
					eventSlug: evSlug,
					symbol: parsed.symbol,
					barrier: parsed.barrier,
					touchDir: parsed.touchDir,
					cadence,
					windowStartMs,
					endMs,
					asOfMs,
					yesTokenId: tokens[0],
					outcome: p0 >= 0.99 ? 1 : 0,
					tickSize: Number.isFinite(tk) && tk > 0 && tk <= 0.1 ? tk : null,
					fd: parseFeeDescriptor(m.feeSchedule),
				});
			}
			if (collect && matched) {
				const sid = Number(ev.series_id ?? ev.seriesId);
				if (Number.isInteger(sid) && sid > 0) seriesIds.add(sid);
				if (Array.isArray(ev.series)) {
					for (const s of ev.series) {
						const x = Number((s as Record<string, unknown>)?.id);
						if (Number.isInteger(x) && x > 0) seriesIds.add(x);
					}
				}
			}
		}
	};

	for (let pg = 0; pg < 80 && timeLeft() > 140_000; pg += 1) {
		const page = await fetchJson<unknown[]>(
			`${GAMMA_API}/events?closed=true&tag_slug=hit-price&limit=100&offset=${pg * 100}&order=endDate&ascending=false`,
			onErr,
			{ minGapMs: 65, maxConc: 3 },
		);
		if (!Array.isArray(page) || page.length === 0) break;
		ingest(page, true);
		if (page.length < 100) break;
	}
	await mapPool(
		[...seriesIds].sort((a, b) => a - b),
		3,
		async (sid) => {
			for (let pg = 0; pg < 40 && timeLeft() > 100_000; pg += 1) {
				const page = await fetchJson<unknown[]>(
					`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=100&offset=${pg * 100}&order=endDate&ascending=false`,
					onErr,
					{ minGapMs: 70, maxConc: 3 },
				);
				if (!Array.isArray(page) || page.length === 0) break;
				ingest(page, false);
				if (page.length < 100) break;
			}
		},
		100_000,
	);
	const slices: Array<{ s: string; e: string }> = [];
	for (let t = CORPUS_START_MS; t < nowMs - HOUR_MS; t += 30 * DAY_MS) {
		slices.push({
			s: new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z"),
			e: new Date(Math.min(nowMs - HOUR_MS, t + 30 * DAY_MS))
				.toISOString()
				.replace(/\.\d{3}Z$/, "Z"),
		});
	}
	await mapPool(
		slices,
		3,
		async (sl) => {
			for (let pg = 0; pg < 3 && timeLeft() > 60_000; pg += 1) {
				const qs = new URLSearchParams({
					closed: "true",
					tag_slug: "crypto-prices",
					end_date_min: sl.s,
					end_date_max: sl.e,
					limit: "100",
					offset: String(pg * 100),
					order: "endDate",
					ascending: "false",
				});
				const page = await fetchJson<unknown[]>(
					`${GAMMA_API}/events?${qs}`,
					onErr,
					{ minGapMs: 75, maxConc: 3 },
				);
				if (!Array.isArray(page) || page.length === 0) break;
				ingest(page, false);
				if (page.length < 100) break;
			}
		},
		60_000,
	);
	return markets;
}

async function fetchBinanceKlinesRange(
	symbol: string,
	interval: "1m" | "5m" | "1h",
	startMs: number,
	endMs: number,
	onErr: () => void,
	maxWin: number,
	minRemainMs = 120_000,
): Promise<Kline[]> {
	const unit =
		interval === "1m" ? 60_000 : interval === "5m" ? 300_000 : HOUR_MS;
	const step = 1000 * unit;
	const wins: Array<{ s: number; e: number }> = [];
	const e0 = Math.floor(endMs);
	for (
		let c = Math.max(CORPUS_START_MS - 30 * DAY_MS, Math.floor(startMs));
		c < e0 && wins.length < maxWin;
		c += step
	) {
		wins.push({ s: c, e: Math.min(e0, c + step - 1) });
	}
	const byClose = new Map<number, Kline>();
	await mapPool(
		wins,
		6,
		async (w) => {
			const url = `${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${w.s}&endTime=${w.e}&limit=1000`;
			const raw = await fetchJson<unknown[]>(url, onErr, {
				minGapMs: 45,
				maxConc: 6,
				ignoreHttp400: true,
			});
			if (!Array.isArray(raw)) return;
			for (const k of raw) {
				if (!Array.isArray(k) || k.length < 7) continue;
				const closeMs = num(k[6]);
				const close = num(k[4]);
				if (closeMs <= 0 || closeMs > e0 || close <= 0) continue;
				byClose.set(closeMs, {
					openMs: num(k[0]) || closeMs - unit,
					open: num(k[1]) || close,
					high: num(k[2]) || close,
					low: num(k[3]) || close,
					close,
					closeMs,
				});
			}
		},
		minRemainMs,
	);
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function fetchBinanceFunding(
	symbol: string,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<BinanceFunding[]> {
	let cur = Math.floor(startMs);
	const end = Math.floor(endMs);
	const byTs = new Map<number, number>();
	for (let pg = 0; pg < 10 && cur < end; pg += 1) {
		const arr = await fetchJson<unknown[]>(
			`${BINANCE_FAPI}/fapi/v1/fundingRate?symbol=${symbol}&startTime=${cur}&endTime=${end}&limit=1000`,
			onErr,
			{ minGapMs: 90, maxConc: 3, ignoreHttp400: true },
		);
		if (!Array.isArray(arr) || arr.length === 0) break;
		let maxTs = cur;
		for (const raw of arr) {
			const o = raw as Record<string, unknown>;
			const ts = Number(o.fundingTime);
			const rate = Number(o.fundingRate);
			if (!Number.isFinite(ts) || !Number.isFinite(rate) || ts > end) continue;
			byTs.set(ts, rate);
			if (ts > maxTs) maxTs = ts;
		}
		if (arr.length < 1000 || maxTs <= cur) break;
		cur = maxTs + 1;
	}
	const sorted = [...byTs.entries()].sort((a, b) => a[0] - b[0]);
	return sorted.map(([tsMs, rate], i) => {
		const prev =
			i > 0 ? (sorted[i - 1]?.[0] ?? tsMs - 8 * HOUR_MS) : tsMs - 8 * HOUR_MS;
		const dtH = Math.max(1, Math.min(24, (tsMs - prev) / HOUR_MS));
		return { tsMs, rateAnn: clampAbs(rate * (24 / dtH) * 365, 2.0) };
	});
}

function listQuarterlies(ccy: "BTC" | "ETH", startMs: number, endMs: number) {
	const ms = [
		[2, "MAR"],
		[5, "JUN"],
		[8, "SEP"],
		[11, "DEC"],
	] as const;
	const out: Array<{ name: string; expiryMs: number }> = [];
	for (
		let y = new Date(startMs).getUTCFullYear();
		y <= new Date(endMs).getUTCFullYear() + 1;
		y += 1
	) {
		for (const [mi, code] of ms) {
			const ld = new Date(Date.UTC(y, mi + 1, 0)).getUTCDate();
			const dow = new Date(Date.UTC(y, mi, ld)).getUTCDay();
			const fd = ld - ((dow - 5 + 7) % 7);
			const exp = Date.UTC(y, mi, fd, 8, 0, 0);
			if (exp >= startMs + 7 * DAY_MS && exp <= endMs + 180 * DAY_MS) {
				out.push({
					name: `${ccy}-${fd}${code}${String(y).slice(-2)}`,
					expiryMs: exp,
				});
			}
		}
	}
	return out.sort((a, b) => a.expiryMs - b.expiryMs);
}

function parseDeribitExpMs(code: string): number | null {
	const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(code.toUpperCase());
	if (!m) return null;
	const mon = MONTHS_SHORT[m[2] ?? ""];
	return mon === undefined
		? null
		: Date.UTC(2000 + Number(m[3]), mon, Number(m[1]), 8, 0, 0);
}

async function fetchDeribitFunding(
	ccy: "BTC" | "ETH",
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<DeribitFunding[]> {
	const chunks: Array<{ s: number; e: number }> = [];
	for (
		let c = Math.floor(startMs);
		c < endMs && chunks.length < 32;
		c += 25 * DAY_MS
	) {
		chunks.push({ s: c, e: Math.min(Math.floor(endMs), c + 25 * DAY_MS) });
	}
	const byTs = new Map<number, DeribitFunding>();
	await mapPool(
		chunks,
		2,
		async (ch) => {
			const raw = (
				await fetchJson<{ result?: unknown[] }>(
					`${DERIBIT_API}/get_funding_rate_history?instrument_name=${ccy}-PERPETUAL&start_timestamp=${ch.s}&end_timestamp=${ch.e}`,
					onErr,
					{ minGapMs: 110, maxConc: 2 },
				)
			)?.result;
			if (!Array.isArray(raw)) return;
			for (const it of raw) {
				const o = it as Record<string, unknown>;
				const tsMs = Number(o.timestamp);
				const idx = Number(o.index_price);
				const i8 = Number(o.interest_8h);
				if (
					Number.isFinite(tsMs) &&
					Number.isFinite(idx) &&
					idx > 0 &&
					Number.isFinite(i8) &&
					tsMs <= endMs
				) {
					byTs.set(tsMs, { tsMs, indexPrice: idx, interest8h: i8 });
				}
			}
		},
		120_000,
	);
	return [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs);
}

async function fetchDeribitTv(
	inst: string,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<HourlyBar[]> {
	const byClose = new Map<number, HourlyBar>();
	const chunks: Array<{ s: number; e: number }> = [];
	for (
		let c = Math.floor(startMs);
		c < endMs && chunks.length < 10;
		c += 110 * DAY_MS
	) {
		chunks.push({ s: c, e: Math.min(Math.floor(endMs), c + 110 * DAY_MS) });
	}
	await mapPool(
		chunks,
		2,
		async (ch) => {
			const res = (
				await fetchJson<{
					result?: { status?: string; ticks?: unknown[]; close?: unknown[] };
				}>(
					`${DERIBIT_API}/get_tradingview_chart_data?instrument_name=${inst}&start_timestamp=${ch.s}&end_timestamp=${ch.e}&resolution=60`,
					onErr,
					{ minGapMs: 110, maxConc: 2 },
				)
			)?.result;
			if (!res || res.status === "no_data") return;
			const ts = Array.isArray(res.ticks) ? res.ticks : [];
			const cs = Array.isArray(res.close) ? res.close : [];
			for (let i = 0; i < Math.min(ts.length, cs.length); i += 1) {
				const openMs = Number(ts[i]);
				const close = Number(cs[i]);
				const closeMs = openMs + HOUR_MS;
				if (
					Number.isFinite(openMs) &&
					close > 0 &&
					closeMs >= startMs &&
					closeMs <= endMs
				) {
					byClose.set(closeMs, { closeMs, close });
				}
			}
		},
		120_000,
	);
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function fetchDeribitPitSvi(
	ccy: "BTC" | "ETH",
	asOfMs: number,
	targetEndMs: number,
	datedCarry: number | null,
	onErr: () => void,
): Promise<PitSviExpiry[]> {
	const minTs = asOfMs - 6 * HOUR_MS;
	const byExp = new Map<
		number,
		Map<
			number,
			{ ts: number; strike: number; k: number; w: number; idx: number }
		>
	>();
	let curEnd = Math.floor(asOfMs);
	for (let pg = 0; pg < 2; pg += 1) {
		const res = (
			await fetchJson<{ result?: { has_more?: boolean; trades?: unknown[] } }>(
				`${DERIBIT_HIST_API}/get_last_trades_by_currency_and_time?currency=${ccy}&kind=option&start_timestamp=${Math.floor(minTs)}&end_timestamp=${curEnd}&count=1000&sorting=desc`,
				onErr,
				{ minGapMs: 100, maxConc: 4 },
			)
		)?.result;
		const trades = Array.isArray(res?.trades) ? res.trades : [];
		if (trades.length === 0) break;
		let minSeen = Number.POSITIVE_INFINITY;
		for (const raw of trades) {
			const r = raw as Record<string, unknown>;
			const ts = Number(r.timestamp);
			if (!Number.isFinite(ts) || ts > asOfMs || ts < minTs) continue;
			if (ts < minSeen) minSeen = ts;
			const parts = String(r.instrument_name ?? "").split("-");
			if (parts.length !== 4 || (parts[3] !== "C" && parts[3] !== "P")) {
				continue;
			}
			const expMs = parseDeribitExpMs(parts[1] ?? "");
			if (!expMs || expMs <= asOfMs + 30 * 60_000) continue;
			const strike = Number(parts[2]);
			const iv = Number(r.iv) / 100;
			const idx = Number(r.index_price);
			if (
				!Number.isFinite(strike) ||
				strike <= 0 ||
				!Number.isFinite(idx) ||
				idx <= 0 ||
				iv <= 0.05 ||
				iv >= 3.5
			) {
				continue;
			}
			const k = Math.log(strike / idx);
			if (Math.abs(k) > 0.6) continue;
			const tYr = (expMs - asOfMs) / MS_PER_YEAR;
			const m = byExp.get(expMs) ?? new Map();
			const prev = m.get(strike);
			if (!prev || ts > prev.ts) {
				m.set(strike, { ts, strike, k, w: iv * iv * tYr, idx });
			}
			byExp.set(expMs, m);
		}
		if (
			res?.has_more !== true ||
			!Number.isFinite(minSeen) ||
			minSeen <= minTs
		) {
			break;
		}
		curEnd = Math.floor(minSeen) - 1;
	}
	const out: PitSviExpiry[] = [];
	for (const [expiryMs, mp] of byExp.entries()) {
		if (mp.size < 5) continue;
		const tYears = (expiryMs - asOfMs) / MS_PER_YEAR;
		const pts: SviFitPoint[] = [];
		const ptsF: SviFitPoint[] = [];
		let minObs = Number.POSITIVE_INFINITY;
		let fSum = 0;
		for (const e of mp.values()) {
			pts.push({ k: e.k, w: e.w });
			if (datedCarry !== null && Number.isFinite(datedCarry)) {
				const fwd = computeCarryAnchoredForward(e.idx, datedCarry, tYears);
				if (fwd && fwd > 0) {
					const kf = Math.log(e.strike / fwd);
					if (Number.isFinite(kf) && Math.abs(kf) <= 0.6) {
						ptsF.push({ k: kf, w: e.w });
					}
				}
			}
			if (e.ts < minObs) minObs = e.ts;
			fSum += e.idx;
		}
		const fit = fitRawSviSlice(pts, tYears);
		if (!fit || !Number.isFinite(minObs)) continue;
		const fitF = ptsF.length >= 5 ? fitRawSviSlice(ptsF, tYears) : null;
		out.push({
			expiryMs,
			tYears,
			forward: fSum / pts.length,
			forwardCarry: datedCarry ?? 0,
			observedAtMs: minObs,
			svi: fit.params,
			sviForward: fitF ? fitF.params : null,
		});
	}
	// Keep targetEndMs referenced to mirror PR #1017 signature cleanly.
	void targetEndMs;
	return out.sort((a, b) => a.expiryMs - b.expiryMs);
}

function extractBarrierSviIv(
	slices: readonly PitSviExpiry[],
	barrier: number,
	asOfMs: number,
	endMs: number,
	prof: DiurnalVarianceProfile,
	vrpRatio: number,
): number | null {
	const rawT = (endMs - asOfMs) / MS_PER_YEAR;
	if (rawT <= 0 || slices.length === 0) return null;
	const fwdSlices: CryptoFittedSviExpirySlice[] = slices
		.filter((s) => s.expiryMs > asOfMs)
		.map((s) => ({
			expiryMs: s.expiryMs,
			forward: s.sviForward
				? (computeCarryAnchoredForward(s.forward, s.forwardCarry, s.tYears) ??
					s.forward)
				: s.forward,
			observedAtMs: s.observedAtMs,
			tYears: s.tYears,
			svi: s.sviForward ?? s.svi,
		}));
	const lo = fwdSlices.filter((s) => s.expiryMs <= endMs).at(-1) ?? null;
	const hi = fwdSlices.find((s) => s.expiryMs >= endMs) ?? null;
	const evalW = (s: CryptoFittedSviExpirySlice) => {
		const dk = Math.log(barrier / s.forward) - s.svi.m;
		return (
			s.svi.a +
			s.svi.b *
				(s.svi.rho * dk + Math.sqrt(dk * dk + s.svi.sigma * s.svi.sigma))
		);
	};
	let wSvi: number | null = null;
	if (lo && hi && lo.expiryMs < hi.expiryMs) {
		const a = computeDiurnalVarianceFraction(
			asOfMs,
			lo.expiryMs,
			endMs,
			hi.expiryMs,
			prof,
		);
		const w1 = evalW(lo);
		const w2 = evalW(hi);
		if (w1 > 0 && w2 >= w1 - 1e-9) wSvi = (1 - a) * w1 + a * w2;
	}
	if (wSvi === null && hi && hi.tYears / rawT <= 4.0) {
		const rel =
			computeDiurnalVarianceMultiplier(asOfMs, endMs, prof) /
			Math.max(
				1e-6,
				computeDiurnalVarianceMultiplier(asOfMs, hi.expiryMs, prof),
			);
		const wHi = evalW(hi);
		if (wHi > 0) wSvi = wHi * (rawT / hi.tYears) * rel;
	}
	if (wSvi === null || wSvi <= 0) return null;
	const iv = Math.sqrt((wSvi * vrpRatio) / rawT);
	return Number.isFinite(iv) && iv > 0.05 && iv < 3.5 ? iv : null;
}

export function normalizeAndDedupeMarketTradePages(
	pages: readonly (readonly Record<string, unknown>[])[],
	yesTokenId: string,
): TradePrint[] {
	const yesLower = yesTokenId.toLowerCase();
	const rawByKey = new Map<string, TradePrint>();
	for (const rows of pages) {
		const seenThisPage = new Map<string, number>();
		for (const r of rows) {
			const rawTs = Number(r.timestamp);
			const tsMs =
				Number.isFinite(rawTs) && rawTs > 0
					? rawTs > 1e12
						? Math.floor(rawTs)
						: Math.floor(rawTs * 1000)
					: 0;
			const px = num(r.price);
			const sz = num(r.size);
			if (tsMs <= 0 || px <= 0 || px >= 1 || sz <= 0) continue;
			const tok = String(r.token_id ?? r.asset ?? "").toLowerCase();
			const os = String(r.outcome ?? "").toLowerCase();
			const ypx = tok
				? tok === yesLower
					? px
					: 1 - px
				: os === "yes"
					? px
					: os === "no"
						? 1 - px
						: null;
			if (ypx === null || ypx <= 0 || ypx >= 1) continue;
			const baseKey = `${String(r.transaction_hash ?? "").toLowerCase()}:${String(r.proxy_wallet ?? "").toLowerCase()}:${tok}:${String(r.side ?? "").toUpperCase()}:${r.price ?? ""}:${r.size ?? ""}:${Math.floor(tsMs / 1000)}`;
			const occ = seenThisPage.get(baseKey) ?? 0;
			seenThisPage.set(baseKey, occ + 1);
			rawByKey.set(`${baseKey}#${occ}`, { tsMs, price: ypx, size: sz });
		}
	}
	const out = [...rawByKey.values()];
	out.sort((a, b) => a.tsMs - b.tsMs);
	return out;
}

async function fetchPaginatedTrades(
	conditionId: string,
	yesTokenId: string,
	asOfMs: number,
	onErr: () => void,
): Promise<{
	readonly prints: TradePrint[];
	readonly truncatedBeforeAsOf: boolean;
	readonly coversAsOf: boolean;
}> {
	const pages: Array<Record<string, unknown>[]> = [];
	const cutoffMs = asOfMs - 4 * HOUR_MS;
	let cursor: string | null = null;
	let truncated = false;
	let done = false;
	for (let pg = 0; pg < 8; pg += 1) {
		if (timeLeft() <= 20_000) {
			truncated = true;
			break;
		}
		const qs = new URLSearchParams({
			condition: conditionId,
			taker_only: "true",
			limit: "1000",
		});
		if (cursor) qs.set("cursor", cursor);
		const res = await fetchJson<{
			data?: Array<Record<string, unknown>>;
			pagination?: { next_cursor?: string | null };
			next_cursor?: string | null;
		}>(`${DATA_API}/v2/trades?${qs}`, onErr, { minGapMs: 60, maxConc: 6 });
		if (res === null) {
			truncated = true;
			break;
		}
		const rows = Array.isArray(res.data) ? res.data : [];
		if (rows.length > 0) pages.push(rows);
		let minTs = Number.POSITIVE_INFINITY;
		for (const r of rows) {
			const rawTs = Number(r.timestamp);
			const tsMs =
				Number.isFinite(rawTs) && rawTs > 0
					? rawTs > 1e12
						? Math.floor(rawTs)
						: Math.floor(rawTs * 1000)
					: 0;
			if (tsMs > 0 && tsMs < minTs) minTs = tsMs;
		}
		cursor = res.pagination?.next_cursor ?? res.next_cursor ?? null;
		if (!cursor || rows.length === 0) {
			done = true;
			break;
		}
		if (minTs <= cutoffMs) {
			done = true;
			break;
		}
		if (pg === 7) truncated = true;
	}
	if (!done) truncated = true;
	const out = normalizeAndDedupeMarketTradePages(pages, yesTokenId);
	const firstTs = out[0]?.tsMs ?? Number.POSITIVE_INFINITY;
	return {
		prints: out,
		truncatedBeforeAsOf: truncated,
		coversAsOf: firstTs <= asOfMs,
	};
}

function pickCausalMid(
	prints: readonly TradePrint[],
	asOfMs: number,
): number | null {
	let last: TradePrint | null = null;
	for (const p of prints) {
		if (p.tsMs > asOfMs) break;
		if (p.tsMs >= asOfMs - 4 * HOUR_MS) last = p;
	}
	return last ? last.price : null;
}

async function fetchMidFallback(
	tokenId: string,
	asOfMs: number,
	onErr: () => void,
): Promise<number | null> {
	const endS = Math.floor(asOfMs / 1000);
	const raw = await fetchJson<{
		data?: Array<{ timestamp?: number; price?: number }>;
	}>(
		`${DATA_API}/v2/prices-history?token_id=${tokenId}&start=${endS - 14_400}&end=${endS}&bucket_seconds=300`,
		onErr,
		{ maxRetries: 1, minGapMs: 70, maxConc: 5 },
	);
	let bestTs = 0;
	let bestPx: number | null = null;
	for (const pt of raw?.data ?? []) {
		const ts = toTsSec(pt.timestamp) * 1000;
		const px = num(pt.price);
		if (ts > 0 && ts <= asOfMs && px > 0 && px < 1 && ts >= bestTs) {
			bestTs = ts;
			bestPx = px;
		}
	}
	return bestPx;
}

function compactArm(a: ArmStats, base: ArmStats | null) {
	const pd =
		base && a.armId !== base.armId ? pairedDeltaVsBaseline(base, a) : null;
	return {
		id: a.armId,
		nQ: a.nQuoted,
		nC: a.nCancelled,
		nF: a.nFills,
		nEv: a.nEvents,
		net: a.netPnlUsd,
		raw: a.rawNetPnlUsd,
		roi: a.roiPct,
		wr: a.winRatePct,
		lEv: a.nLossEvents,
		lUsd: a.totalLossUsd,
		dd: a.maxDrawdownUsd,
		t: a.tStat,
		t20: a.tBonfInRun20,
		t75: a.tBonfCum75,
		okT: a.passesTBonf,
		dsr: a.dsr,
		ex3: a.exBest3Usd,
		ex5: a.exBest5Usd,
		h1: a.h1NetPnlUsd,
		h2: a.h2NetPnlUsd,
		dNet: pd?.deltaNetUsd ?? 0,
		pT: pd?.pairedT ?? null,
		m: a.avgMarkout,
	};
}

async function runDynamicCancelMode(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const started = Date.now();
	softDeadlineMs = started + opts.softDeadlineSec * 1000;
	const errs: Record<string, number> = {
		gamma: 0,
		binance1h: 0,
		binance5m: 0,
		binance1m: 0,
		binanceFapi: 0,
		deribitFut: 0,
		deribitHist: 0,
		dataApi: 0,
	};
	const rec = (k: keyof typeof errs) => () => {
		errs[k] = (errs[k] ?? 0) + 1;
	};

	let allMkts = await discoverBtcEthBarriers(rec("gamma"));
	if (opts.maxEvents > 0) {
		const evEnds = new Map<string, number>();
		for (const m of allMkts) {
			evEnds.set(m.eventId, Math.max(evEnds.get(m.eventId) ?? 0, m.endMs));
		}
		const keep = new Set(
			[...evEnds.entries()]
				.sort((a, b) => b[1] - a[1])
				.slice(0, opts.maxEvents)
				.map((x) => x[0]),
		);
		allMkts = allMkts.filter((m) => keep.has(m.eventId));
	}
	const syms: readonly ("BTCUSDT" | "ETHUSDT")[] = ["BTCUSDT", "ETHUSDT"];
	const k1hBySym = new Map<string, Kline[]>();
	const k5mBySym = new Map<string, Kline[]>();
	const rvBySym = new Map<string, HourlyRealizedVarianceBar[]>();
	const bnFundBySym = new Map<string, BinanceFunding[]>();
	const dbFundBySym = new Map<string, DeribitFunding[]>();
	const dbIdxBySym = new Map<string, Map<number, number>>();
	const dbQBySym = new Map<string, DeribitQSeries[]>();

	await mapPool(
		syms,
		2,
		async (sym) => {
			const mList = allMkts.filter((m) => m.symbol === sym);
			if (mList.length === 0) return;
			const sMinW = Math.min(...mList.map((m) => m.windowStartMs)) - 8 * DAY_MS;
			const sMinE = Math.min(...mList.map((m) => m.endMs));
			const sMaxE = Math.max(...mList.map((m) => m.endMs));
			const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
			const qSpecs = listQuarterlies(ccy, sMinE - 10 * DAY_MS, sMaxE);
			const [k1h, bnF, k5, dbF, ...qBars] = await Promise.all([
				fetchBinanceKlinesRange(sym, "1h", sMinW, sMaxE, rec("binance1h"), 45),
				fetchBinanceFunding(
					sym,
					sMinE - 10 * DAY_MS,
					sMaxE,
					rec("binanceFapi"),
				),
				fetchBinanceKlinesRange(
					sym,
					"5m",
					Math.max(sMinE - 31 * DAY_MS, sMaxE - 240 * 1000 * 300_000),
					sMaxE,
					rec("binance5m"),
					240,
				),
				fetchDeribitFunding(ccy, sMinE - 10 * DAY_MS, sMaxE, rec("deribitFut")),
				...qSpecs.map((q) =>
					fetchDeribitTv(q.name, sMinE - 10 * DAY_MS, sMaxE, rec("deribitFut")),
				),
			]);
			k1hBySym.set(sym, k1h);
			k5mBySym.set(sym, k5);
			rvBySym.set(sym, aggregateKlinesToHourlyRv(k5.length > 200 ? k5 : k1h));
			bnFundBySym.set(sym, bnF);
			dbFundBySym.set(sym, dbF);
			dbIdxBySym.set(sym, new Map(dbF.map((r) => [r.tsMs, r.indexPrice])));
			dbQBySym.set(
				sym,
				qSpecs.map((q, i) => ({ expiryMs: q.expiryMs, bars: qBars[i] ?? [] })),
			);
		},
		180_000,
	);

	interface Cand {
		readonly m: RawBarrierMarket;
		spot: number;
		spotMs: number;
		readonly rv7: number;
		readonly rv24: number;
		readonly prof: DiurnalVarianceProfile;
		readonly dMult: number;
		readonly datedCarry: number | null;
		readonly rnCarry: number;
		readonly regime: JumpRegimeFeatures;
		readonly carryRank: number;
		readonly absLogM: number;
	}
	const profCache = new Map<string, DiurnalVarianceProfile>();
	const getProf = (
		sym: string,
		asOfMs: number,
		rv: readonly HourlyRealizedVarianceBar[],
	) => {
		const k = `${sym}:${dayFloorMs(asOfMs)}`;
		const cached = profCache.get(k);
		if (cached) return cached;
		const p = buildDayFlooredDiurnalProfile(rv, asOfMs);
		profCache.set(k, p);
		return p;
	};

	const byEvent = new Map<string, Cand[]>();
	let excludedTouched = 0;
	for (const m of allMkts) {
		const k1h = k1hBySym.get(m.symbol) ?? [];
		const k5m = k5mBySym.get(m.symbol) ?? [];
		const rvAll = rvBySym.get(m.symbol) ?? [];
		const i5 = causalLastIdx(k5m, m.asOfMs, (b) => b.closeMs);
		const i1 = causalLastIdx(k1h, m.asOfMs, (b) => b.closeMs);
		const spBar =
			i5 >= 0 && m.asOfMs - (k5m[i5]?.closeMs ?? 0) <= 4 * HOUR_MS
				? (k5m[i5] as Kline)
				: i1 >= 0 && m.asOfMs - (k1h[i1]?.closeMs ?? 0) <= 4 * HOUR_MS
					? (k1h[i1] as Kline)
					: null;
		if (!spBar) continue;
		if (
			isBarrierTouchedCausal(
				m.barrier,
				m.touchDir,
				m.windowStartMs,
				m.asOfMs,
				spBar.close,
				k1h,
				k5m,
				[],
			)
		) {
			excludedTouched += 1;
			continue;
		}
		const hi = causalLastIdx(rvAll, m.asOfMs, (h) => h.hourStartMs + HOUR_MS);
		if (hi < 12) continue;
		const sl7 = rvAll.slice(Math.max(0, hi - 167), hi + 1);
		const rv7 = computeRealizedVolFromHourlyRv(sl7);
		const rv24 = computeRealizedVolFromHourlyRv(sl7.slice(-24));
		if (!rv7 || !rv24) continue;
		const prof = getProf(m.symbol, m.asOfMs, rvAll);
		const dMult = computeDiurnalVarianceMultiplier(m.asOfMs, m.endMs, prof);

		let datedCarry: number | null = null;
		const dbQ = dbQBySym.get(m.symbol) ?? [];
		const dbIdx = dbIdxBySym.get(m.symbol) ?? new Map<number, number>();
		for (const q of dbQ) {
			if (q.expiryMs - m.asOfMs < 7 * DAY_MS) continue;
			const bi = causalLastIdx(q.bars, m.asOfMs, (b) => b.closeMs);
			if (bi < 0) continue;
			const bar = q.bars[bi] as HourlyBar;
			const ip = dbIdx.get(bar.closeMs);
			if (m.asOfMs - bar.closeMs <= 4 * HOUR_MS && ip && ip > 0) {
				datedCarry = computeAnnualizedForwardCarry(
					ip,
					bar.close,
					(q.expiryMs - bar.closeMs) / MS_PER_YEAR,
					1.5,
				);
				if (datedCarry !== null) break;
			}
		}
		const dfArr = dbFundBySym.get(m.symbol) ?? [];
		const dfi = causalLastIdx(dfArr, m.asOfMs, (r) => r.tsMs);
		let dbFundAnn: number | null = null;
		if (dfi >= 0) {
			let sum = 0;
			let cnt = 0;
			for (
				let j = dfi;
				j >= 0 && (dfArr[j]?.tsMs ?? 0) > m.asOfMs - DAY_MS;
				j -= 1
			) {
				sum += dfArr[j]?.interest8h ?? 0;
				cnt += 1;
			}
			if (cnt > 0) dbFundAnn = clampAbs((sum / cnt) * 3 * 365, 2.0);
		}
		const bnArr = bnFundBySym.get(m.symbol) ?? [];
		const bni = causalLastIdx(bnArr, m.asOfMs, (r) => r.tsMs);
		let bnFundAnn: number | null = null;
		if (bni >= 0) {
			let sum = 0;
			let cnt = 0;
			for (
				let j = bni;
				j >= 0 && (bnArr[j]?.tsMs ?? 0) > m.asOfMs - DAY_MS;
				j -= 1
			) {
				sum += bnArr[j]?.rateAnn ?? 0;
				cnt += 1;
			}
			if (cnt > 0) bnFundAnn = clampAbs(sum / cnt, 2.0);
		}
		const rnCarry =
			meanNonNull([datedCarry, meanNonNull([bnFundAnn, dbFundAnn])]) ?? 0;
		const regime = computeCausalJumpRegime({
			k5m,
			k1h,
			asOfMs: m.asOfMs,
			rv7Fallback: rv7,
			rv24Fallback: rv24,
		});
		const pApprox = oneTouchReflectionProb(
			spBar.close,
			m.barrier,
			rv7,
			(m.endMs - m.asOfMs) / MS_PER_YEAR,
			false,
		);
		const pFav = Math.max(pApprox, 1 - pApprox);
		const list = byEvent.get(m.eventId) ?? [];
		list.push({
			m,
			spot: spBar.close,
			spotMs: spBar.closeMs,
			rv7,
			rv24,
			prof,
			dMult,
			datedCarry,
			rnCarry,
			regime,
			carryRank:
				Math.abs(pFav - 0.975) + (pFav >= 0.8 && pFav <= 0.999 ? 0 : 0.25),
			absLogM: Math.abs(Math.log(m.barrier / spBar.close)),
		});
		byEvent.set(m.eventId, list);
	}

	const tiers: Cand[][] = [[], [], [], []];
	for (const list of byEvent.values()) {
		const byCarry = [...list].sort((a, b) => a.carryRank - b.carryRank);
		const picked: Cand[] = [];
		const used = new Set<string>();
		for (const c of byCarry) {
			if (picked.length >= 3) break;
			picked.push(c);
			used.add(c.m.marketId);
		}
		const close = [...list]
			.sort((a, b) => a.absLogM - b.absLogM)
			.find((c) => !used.has(c.m.marketId));
		if (close) picked.push(close);
		for (let t = 0; t < picked.length; t += 1) {
			(tiers[t] as Cand[]).push(picked[t] as Cand);
		}
	}
	const selectedRaw = tiers.flat().slice(0, 2400);

	// Sub-5m causal 1m touch scan deduped by (symbol, asOfMs).
	const keys1m = new Map<string, { sym: string; asOfMs: number }>();
	for (const c of selectedRaw) {
		const k = `${c.m.symbol}:${c.m.asOfMs}`;
		if (!keys1m.has(k)) keys1m.set(k, { sym: c.m.symbol, asOfMs: c.m.asOfMs });
	}
	const bars1mSnap = new Map<string, Kline[]>();
	await mapPool(
		[...keys1m.entries()],
		6,
		async ([k, v]) => {
			bars1mSnap.set(
				k,
				await fetchBinanceKlinesRange(
					v.sym,
					"1m",
					v.asOfMs - 10 * 60_000,
					v.asOfMs,
					rec("binance1m"),
					1,
					200_000,
				),
			);
		},
		200_000,
	);
	const selected: Cand[] = [];
	for (const c of selectedRaw) {
		const b1 = bars1mSnap.get(`${c.m.symbol}:${c.m.asOfMs}`) ?? [];
		const last1 = b1.at(-1);
		if (last1) {
			c.spot = last1.close;
			c.spotMs = last1.closeMs;
		}
		if (
			isBarrierTouchedCausal(
				c.m.barrier,
				c.m.touchDir,
				c.m.windowStartMs,
				c.m.asOfMs,
				c.spot,
				[],
				[],
				b1,
			)
		) {
			continue;
		}
		selected.push(c);
	}

	// Chronological event-grouped DEV 30% / VAL 35% / HOLDOUT 35%.
	const { assigned, overlapCount } = assignChronologicalEventSplits(
		selected.map((c) => ({
			eventId: c.m.eventId,
			marketId: c.m.marketId,
			eventEndMs: c.m.endMs,
			modelProb: 0.5,
			marketProb: 0.5,
			outcome: c.m.outcome,
		})),
		{ dev: 0.3, val: 0.35, holdout: 0.35 },
	);
	const splitByEv = new Map<string, "DEV" | "VAL" | "HOLDOUT">();
	for (const a of assigned) splitByEv.set(a.eventId, a.split);
	let devStrictCutoffMs = Number.POSITIVE_INFINITY;
	for (const c of selected) {
		const sp = splitByEv.get(c.m.eventId);
		if (sp === "VAL" || sp === "HOLDOUT") {
			if (c.m.asOfMs < devStrictCutoffMs) devStrictCutoffMs = c.m.asOfMs;
		}
	}

	// Exact-asOfMs PIT Deribit SVI snapshots.
	const snapMap = new Map<
		string,
		{ ccy: "BTC" | "ETH"; asOfMs: number; maxEnd: number; dc: number | null }
	>();
	for (const c of selected) {
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const k = `${ccy}:${c.m.asOfMs}`;
		const p = snapMap.get(k);
		if (!p) {
			snapMap.set(k, {
				ccy,
				asOfMs: c.m.asOfMs,
				maxEnd: c.m.endMs,
				dc: c.datedCarry,
			});
		} else if (c.m.endMs > p.maxEnd) p.maxEnd = c.m.endMs;
	}
	const pitSnaps = new Map<string, PitSviExpiry[]>();
	await mapPool(
		[...snapMap.entries()],
		4,
		async ([k, s]) => {
			pitSnaps.set(
				k,
				await fetchDeribitPitSvi(
					s.ccy,
					s.asOfMs,
					s.maxEnd,
					s.dc,
					rec("deribitHist"),
				),
			);
		},
		240_000,
	);

	// Paginated /v2/trades tapes.
	const tradeMap = new Map<
		string,
		{ prints: TradePrint[]; mid: number | null; usable: boolean }
	>();
	let excludedTrunc = 0;
	await mapPool(
		selected,
		6,
		async (c) => {
			const tr = await fetchPaginatedTrades(
				c.m.marketId,
				c.m.yesTokenId,
				c.m.asOfMs,
				rec("dataApi"),
			);
			const usable = !tr.truncatedBeforeAsOf && tr.coversAsOf;
			let mid = usable ? pickCausalMid(tr.prints, c.m.asOfMs) : null;
			if (usable && mid === null && timeLeft() > 90_000) {
				mid = await fetchMidFallback(
					c.m.yesTokenId,
					c.m.asOfMs,
					rec("dataApi"),
				);
			}
			if (!usable) excludedTrunc += 1;
			tradeMap.set(c.m.marketId, { prints: tr.prints, mid, usable });
		},
		90_000,
	);

	// Strict DEV-only VRP ratio (`endMs <= devStrictCutoffMs`).
	const devRatios: number[] = [];
	const devEvs = new Set<string>();
	for (const c of selected) {
		if (splitByEv.get(c.m.eventId) !== "DEV" || c.m.endMs > devStrictCutoffMs) {
			continue;
		}
		const tm = tradeMap.get(c.m.marketId);
		if (!tm?.usable || tm.mid === null) continue;
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const rawIv = extractBarrierSviIv(
			pitSnaps.get(`${ccy}:${c.m.asOfMs}`) ?? [],
			c.m.barrier,
			c.m.asOfMs,
			c.m.endMs,
			c.prof,
			1.0,
		);
		if (rawIv !== null) {
			const rvA = Math.sqrt(0.5 * c.rv24 * c.rv24 + 0.5 * c.rv7 * c.rv7);
			if (rvA > 0) {
				devRatios.push((rvA * rvA * c.dMult) / (rawIv * rawIv));
				devEvs.add(c.m.eventId);
			}
		}
	}
	const rawDevMed = devEvs.size >= 20 ? median(devRatios) : null;
	const vrpDev =
		rawDevMed !== null
			? Math.max(0.35, Math.min(1.25, rawDevMed))
			: FROZEN_DEV_VRP_RATIO;

	// Fetch intraday 1m Binance klines ONLY for candidate markets (midSide in [0.94, 0.995]) with interval merging!
	const winBySym = new Map<string, Array<{ s: number; e: number }>>();
	for (const c of selected) {
		const tm = tradeMap.get(c.m.marketId);
		if (!tm?.usable || tm.mid === null) continue;
		const midSide = tm.mid < 0.5 ? 1 - tm.mid : tm.mid;
		if (midSide < 0.94 || midSide > 0.995) continue;
		const arr = winBySym.get(c.m.symbol) ?? [];
		arr.push({ s: c.m.asOfMs - 20 * 60_000, e: c.m.endMs });
		winBySym.set(c.m.symbol, arr);
	}
	const intraday1mBySym = new Map<string, Kline[]>();
	let total1mWindows = 0;
	for (const [sym, rawWins] of winBySym.entries()) {
		const sortedW = [...rawWins].sort((a, b) => a.s - b.s);
		const merged: Array<{ s: number; e: number }> = [];
		for (const w of sortedW) {
			const prev = merged.at(-1);
			if (prev && w.s <= prev.e + 60_000) prev.e = Math.max(prev.e, w.e);
			else merged.push({ ...w });
		}
		total1mWindows += merged.length;
		const byClose = new Map<number, Kline>();
		await mapPool(
			merged,
			4,
			async (mw) => {
				const bars = await fetchBinanceKlinesRange(
					sym,
					"1m",
					mw.s,
					mw.e,
					rec("binance1m"),
					12,
					25_000,
				);
				for (const b of bars) byClose.set(b.closeMs, b);
			},
			25_000,
		);
		intraday1mBySym.set(
			sym,
			[...byClose.values()].sort((a, b) => a.closeMs - b.closeMs),
		);
	}

	// Precompute M0 and strict DEV jump + Platt-logit calibration.
	const sviByMkt = new Map<string, number | null>();
	const m0YesByMkt = new Map<string, number | null>();
	for (const c of selected) {
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const sviDev = extractBarrierSviIv(
			pitSnaps.get(`${ccy}:${c.m.asOfMs}`) ?? [],
			c.m.barrier,
			c.m.asOfMs,
			c.m.endMs,
			c.prof,
			vrpDev,
		);
		sviByMkt.set(c.m.marketId, sviDev);
		m0YesByMkt.set(
			c.m.marketId,
			pricePr1000Barrier({
				barrier: c.m.barrier,
				touchDir: c.m.touchDir,
				spot: c.spot,
				spotMs: c.spotMs,
				rv24: c.rv24,
				rv7: c.rv7,
				endMs: c.m.endMs,
				asOfMs: c.m.asOfMs,
				diurnalMult: c.dMult,
				rnCarryAnn: c.rnCarry,
				sviIvAnn: sviDev,
			}),
		);
	}

	const jumpBySym: Record<"BTCUSDT" | "ETHUSDT", JumpParams> = {
		BTCUSDT: { lambda0: 6, eta0: 25 },
		ETHUSDT: { lambda0: 6, eta0: 25 },
	};
	for (const sym of syms) {
		const devSamples = selected
			.filter((c) => {
				if (c.m.symbol !== sym) return false;
				if (splitByEv.get(c.m.eventId) !== "DEV") return false;
				if (c.m.endMs > devStrictCutoffMs) return false;
				const tm = tradeMap.get(c.m.marketId);
				return Boolean(tm?.usable && tm.mid !== null);
			})
			.map((c) => ({
				barrier: c.m.barrier,
				touchDir: c.m.touchDir,
				spot: c.spot,
				spotMs: c.spotMs,
				rv24: c.rv24,
				rv7: c.rv7,
				sviDev: sviByMkt.get(c.m.marketId) ?? null,
				endMs: c.m.endMs,
				asOfMs: c.m.asOfMs,
				diurnalMult: c.dMult,
				rnCarryAnn: c.rnCarry,
				volRatio: c.regime.volRatio,
				jumpShare: c.regime.jumpShare,
				outcome: c.m.outcome,
			}));
		jumpBySym[sym] = fitJumpParamsOnDev(devSamples);
	}

	const m1YesByMkt = new Map<string, number | null>();
	const devPairs: Array<{ p: number; y: 0 | 1 }> = [];
	for (const c of selected) {
		const jp = c.m.symbol === "BTCUSDT" ? jumpBySym.BTCUSDT : jumpBySym.ETHUSDT;
		const p1 = priceJumpAugmentedBarrierYes({
			barrier: c.m.barrier,
			touchDir: c.m.touchDir,
			spot: c.spot,
			spotMs: c.spotMs,
			rv24: c.rv24,
			rv7: c.rv7,
			sviDev: sviByMkt.get(c.m.marketId) ?? null,
			endMs: c.m.endMs,
			asOfMs: c.m.asOfMs,
			diurnalMult: c.dMult,
			rnCarryAnn: c.rnCarry,
			jump: jp,
			volRatio: c.regime.volRatio,
			jumpShare: c.regime.jumpShare,
		});
		m1YesByMkt.set(c.m.marketId, p1);
		const tm = tradeMap.get(c.m.marketId);
		if (
			p1 !== null &&
			splitByEv.get(c.m.eventId) === "DEV" &&
			c.m.endMs <= devStrictCutoffMs &&
			tm?.usable &&
			tm.mid !== null
		) {
			devPairs.push({ p: p1, y: c.m.outcome });
		}
	}
	const logitCal = fitLogitCalOnDev(devPairs);

	// Build separate VAL, HOLDOUT, and combined OOS (VAL+HOLDOUT) calibration & 18-arm + stress buckets.
	type SplitKey = "VAL" | "HOLDOUT" | "OOS";
	type BucketSlot = { q: number; c: number; tr: SimulatedTrade[] };
	type StressSlot = {
		size50: BucketSlot;
		queue200: BucketSlot;
		lat60s: BucketSlot;
		tick010: BucketSlot;
		taker: BucketSlot;
	};
	const mkCal = (): Record<ModelKey, CalibrationObservation[]> => ({
		M0: [],
		M1: [],
		M2: [],
	});
	const calBySplit: Record<
		SplitKey,
		Record<ModelKey, CalibrationObservation[]>
	> = {
		VAL: mkCal(),
		HOLDOUT: mkCal(),
		OOS: mkCal(),
	};
	const calBySym: Record<
		"BTCUSDT" | "ETHUSDT",
		Record<ModelKey, CalibrationObservation[]>
	> = {
		BTCUSDT: mkCal(),
		ETHUSDT: mkCal(),
	};
	const mkArmMap = (): Record<string, BucketSlot> =>
		Object.fromEntries(
			ABLATION_ARMS.map((a) => [a.id, { q: 0, c: 0, tr: [] }]),
		);
	const mkStressMap = (): Record<string, StressSlot> =>
		Object.fromEntries(
			ABLATION_ARMS.map((a) => [
				a.id,
				{
					size50: { q: 0, c: 0, tr: [] },
					queue200: { q: 0, c: 0, tr: [] },
					lat60s: { q: 0, c: 0, tr: [] },
					tick010: { q: 0, c: 0, tr: [] },
					taker: { q: 0, c: 0, tr: [] },
				},
			]),
		);
	const armBucketsBySplit: Record<SplitKey, Record<string, BucketSlot>> = {
		VAL: mkArmMap(),
		HOLDOUT: mkArmMap(),
		OOS: mkArmMap(),
	};
	const stressBucketsBySplit: Record<SplitKey, Record<string, StressSlot>> = {
		VAL: mkStressMap(),
		HOLDOUT: mkStressMap(),
		OOS: mkStressMap(),
	};

	const pushSlot = (slot: BucketSlot, res: DynamicCancelSimResult) => {
		if (res.quoted) slot.q += 1;
		if (res.cancelled) slot.c += 1;
		if (res.trade) slot.tr.push(res.trade);
	};

	let bars1mUsed = 0;
	let bars5mFallback = 0;
	const a0Losses: Array<{
		readonly c: Cand;
		readonly split: "VAL" | "HOLDOUT";
		readonly tr: SimulatedTrade;
		readonly m0Prob: number;
		readonly m1Prob: number;
		readonly printsSide: readonly TradePrint[];
		readonly bars: readonly Kline[];
		readonly isNo: boolean;
		readonly outcomeSideVal: 0 | 1;
		readonly midSide: number;
		readonly sigmaEff: number;
		readonly firstTouchMs: number | null;
	}> = [];
	const armResByMkt = new Map<string, Map<string, DynamicCancelSimResult>>();

	for (const c of selected) {
		const sp = splitByEv.get(c.m.eventId) ?? "HOLDOUT";
		if (sp === "DEV") continue;
		const tm = tradeMap.get(c.m.marketId);
		if (!tm?.usable || tm.mid === null) continue;
		const p0Yes = m0YesByMkt.get(c.m.marketId) ?? null;
		const p1Yes = m1YesByMkt.get(c.m.marketId) ?? null;
		const p2Yes = p1Yes !== null ? priceLogitCalibrated(p1Yes, logitCal) : null;
		const symKey = c.m.symbol as "BTCUSDT" | "ETHUSDT";
		for (const [mk, pv] of [
			["M0", p0Yes],
			["M1", p1Yes],
			["M2", p2Yes],
		] as const) {
			if (pv === null) continue;
			const obs: CalibrationObservation = {
				eventId: c.m.eventId,
				marketId: c.m.marketId,
				eventEndMs: c.m.endMs,
				modelProb: pv,
				marketProb: tm.mid,
				outcome: c.m.outcome,
			};
			calBySplit[sp][mk].push(obs);
			calBySplit.OOS[mk].push(obs);
			calBySym[symKey][mk].push(obs);
		}
		const midSide = tm.mid < 0.5 ? 1 - tm.mid : tm.mid;
		if (midSide < 0.94 || midSide > 0.995) continue;

		const isNo = tm.mid < 0.5;
		const outcomeSide: "YES" | "NO" = isNo ? "NO" : "YES";
		const outcomeSideVal: 0 | 1 = isNo
			? c.m.outcome === 0
				? 1
				: 0
			: c.m.outcome;
		const printsSide = isNo
			? tm.prints.map((p) => ({
					tsMs: p.tsMs,
					price: r4(1 - p.price),
					size: p.size,
				}))
			: tm.prints;
		const b1All = intraday1mBySym.get(c.m.symbol) ?? [];
		const iStart = firstAtOrAfterIdx(
			b1All,
			c.m.asOfMs - 20 * 60_000,
			(b) => b.closeMs,
		);
		const iEnd = causalLastIdx(b1All, c.m.endMs, (b) => b.closeMs);
		const b1Slice =
			iStart <= iEnd && iEnd >= 0 ? b1All.slice(iStart, iEnd + 1) : [];
		const hasFull1m =
			b1Slice.length > 0 &&
			(b1Slice[0]?.closeMs ?? Number.POSITIVE_INFINITY) <=
				c.m.asOfMs + 2 * 60_000 &&
			(b1Slice.at(-1)?.closeMs ?? 0) >= c.m.endMs - 5 * 60_000;
		const k5All = k5mBySym.get(c.m.symbol) ?? [];
		const jStart = firstAtOrAfterIdx(
			k5All,
			c.m.asOfMs - 20 * 60_000,
			(b) => b.closeMs,
		);
		const jEnd = causalLastIdx(k5All, c.m.endMs, (b) => b.closeMs);
		const bars = hasFull1m
			? b1Slice
			: jStart <= jEnd && jEnd >= 0
				? k5All.slice(jStart, jEnd + 1)
				: [];
		if (hasFull1m) bars1mUsed += 1;
		else bars5mFallback += 1;

		const rvAnn = Math.sqrt(0.5 * c.rv24 * c.rv24 + 0.5 * c.rv7 * c.rv7);
		const sviDev = sviByMkt.get(c.m.marketId) ?? null;
		const sigmaEff =
			sviDev !== null
				? Math.sqrt(0.75 * rvAnn * rvAnn * c.dMult + 0.25 * sviDev * sviDev)
				: Math.sqrt(rvAnn * rvAnn * c.dMult);
		const jp = c.m.symbol === "BTCUSDT" ? jumpBySym.BTCUSDT : jumpBySym.ETHUSDT;
		const barPriceMemo = new Map<string, number | null>();
		const getBarPriceYes = (
			model: ModelKey,
			spot: number,
			barCloseMs: number,
		): number | null => {
			const memoK = `${model}:${barCloseMs}:${spot}`;
			if (barPriceMemo.has(memoK)) return barPriceMemo.get(memoK) ?? null;
			let v: number | null = null;
			if (model === "M0") {
				v = pricePr1000Barrier({
					barrier: c.m.barrier,
					touchDir: c.m.touchDir,
					spot,
					spotMs: barCloseMs,
					rv24: c.rv24,
					rv7: c.rv7,
					endMs: c.m.endMs,
					asOfMs: barCloseMs,
					diurnalMult: c.dMult,
					rnCarryAnn: c.rnCarry,
					sviIvAnn: sviDev,
				});
			} else if (model === "M1") {
				v = priceJumpAugmentedBarrierYes({
					barrier: c.m.barrier,
					touchDir: c.m.touchDir,
					spot,
					spotMs: barCloseMs,
					rv24: c.rv24,
					rv7: c.rv7,
					sviDev,
					endMs: c.m.endMs,
					asOfMs: barCloseMs,
					diurnalMult: c.dMult,
					rnCarryAnn: c.rnCarry,
					jump: jp,
					volRatio: c.regime.volRatio,
					jumpShare: c.regime.jumpShare,
				});
			} else {
				const p1 = getBarPriceYes("M1", spot, barCloseMs);
				v = p1 !== null ? priceLogitCalibrated(p1, logitCal) : null;
			}
			barPriceMemo.set(memoK, v);
			return v;
		};

		const mResMap = new Map<string, DynamicCancelSimResult>();
		for (const arm of ABLATION_ARMS) {
			const pYes =
				arm.model === "M0" ? p0Yes : arm.model === "M1" ? p1Yes : p2Yes;
			if (pYes === null) continue;
			const mp = clampProb(isNo ? 1 - pYes : pYes);
			const priceYesAtBar = (spot: number, barCloseMs: number) =>
				getBarPriceYes(arm.model, spot, barCloseMs);
			const res = simulateDynamicCancelMakerFill({
				market: c.m,
				outcomeSide,
				midAtDecision: midSide,
				modelProb: mp,
				spotAtDecision: c.spot,
				sigmaEff,
				rnCarryAnn: c.rnCarry,
				settlementOutcome: outcomeSideVal,
				prints: printsSide,
				bars,
				regime: c.regime,
				policy: arm.policy,
				priceYesAtBar,
			});
			pushSlot(armBucketsBySplit[sp][arm.id] as BucketSlot, res);
			pushSlot(armBucketsBySplit.OOS[arm.id] as BucketSlot, res);
			mResMap.set(arm.id, res);

			const sbSplit = stressBucketsBySplit[sp][arm.id] as StressSlot;
			const sbOos = stressBucketsBySplit.OOS[arm.id] as StressSlot;
			const runS = (
				slotKey: "size50" | "queue200" | "lat60s" | "tick010",
				ov: Partial<DynamicCancelPolicy>,
			) => {
				const sr = simulateDynamicCancelMakerFill({
					market: c.m,
					outcomeSide,
					midAtDecision: midSide,
					modelProb: mp,
					spotAtDecision: c.spot,
					sigmaEff,
					rnCarryAnn: c.rnCarry,
					settlementOutcome: outcomeSideVal,
					prints: printsSide,
					bars,
					regime: c.regime,
					policy: { ...arm.policy, ...ov },
					priceYesAtBar,
				});
				pushSlot(sbSplit[slotKey], sr);
				pushSlot(sbOos[slotKey], sr);
			};
			runS("size50", { minFillShares: 50 });
			runS("queue200", { minFillShares: 200, minDistinctPrints: 2 });
			runS("lat60s", { cancelLatencyMs: 60_000 });
			runS("tick010", { tickMode: "coarse_010" });
			const tk = simulateTakerDiagnostic(
				c.m,
				outcomeSide,
				midSide,
				mp,
				outcomeSideVal,
				printsSide,
			);
			if (tk.quoted) {
				sbSplit.taker.q += 1;
				sbOos.taker.q += 1;
			}
			if (tk.trade) {
				sbSplit.taker.tr.push(tk.trade);
				sbOos.taker.tr.push(tk.trade);
			}

			if (
				arm.id === "A0_static_base" &&
				res.trade &&
				res.trade.settlementOutcome === 0
			) {
				let firstTouchMs: number | null = null;
				const isUp = c.m.touchDir === "up";
				for (const b of bars) {
					if (b.closeMs < c.m.asOfMs) continue;
					if (isUp ? b.high >= c.m.barrier : b.low <= c.m.barrier) {
						firstTouchMs = b.closeMs;
						break;
					}
				}
				a0Losses.push({
					c,
					split: sp,
					tr: res.trade,
					m0Prob: mp,
					m1Prob: p1Yes !== null ? clampProb(isNo ? 1 - p1Yes : p1Yes) : mp,
					printsSide,
					bars,
					isNo,
					outcomeSideVal,
					midSide,
					sigmaEff,
					firstTouchMs,
				});
			}
		}
		if (mResMap.size > 0) armResByMkt.set(c.m.marketId, mResMap);
	}

	const buildArmStats = (sp: SplitKey): ArmStats[] =>
		ABLATION_ARMS.map((a) => {
			const bk = armBucketsBySplit[sp][a.id] as BucketSlot;
			return computeArmStats(a.id, bk.tr, {
				executionMode: "maker_only",
				nQuoted: bk.q,
				nCancelled: bk.c,
			});
		});
	const armStatsVal = buildArmStats("VAL");
	const armStatsHoldout = buildArmStats("HOLDOUT");
	const armStatsOos = buildArmStats("OOS");
	const baseStats = armStatsOos[0] as ArmStats;

	const buildPboForSplit = (sp: SplitKey, stats: readonly ArmStats[]) => {
		const evEnd = new Map<string, number>();
		for (const a of ABLATION_ARMS) {
			for (const tr of (armBucketsBySplit[sp][a.id] as BucketSlot).tr) {
				evEnd.set(
					tr.eventId,
					Math.max(evEnd.get(tr.eventId) ?? 0, tr.eventEndMs),
				);
			}
		}
		const orderedEvs = [...evEnd.entries()]
			.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
			.map((x) => x[0]);
		return computeCscvPbo(
			stats.map((s) => orderedEvs.map((id) => s.eventRets.get(id) ?? 0)),
			8,
			{ criterion: "tstat", excludeZeroLossInIs: true },
		);
	};
	const pboVal = buildPboForSplit("VAL", armStatsVal);
	const pbo = buildPboForSplit("OOS", armStatsOos);

	const calSummary = (obs: readonly CalibrationObservation[], id: string) => {
		const r = evaluateFairValueCalibration(obs, {
			modelId: id,
			modelSemver: "1.0.0",
			testedScope: "OOS pre-touch BTC/ETH barriers",
			notTested: "live queue priority",
			trialCount: CUMULATIVE_TRIALS,
			minEvents: 30,
		});
		return {
			nEv: r.overall.nEvents,
			nObs: r.overall.nObservations,
			mBrier: r.overall.modelBrier !== null ? r4(r.overall.modelBrier) : null,
			kBrier: r.overall.marketBrier !== null ? r4(r.overall.marketBrier) : null,
			brT:
				r.overall.brierEventTStat !== null
					? r2(r.overall.brierEventTStat)
					: null,
			mLL: r.overall.modelLogLoss !== null ? r4(r.overall.modelLogLoss) : null,
			kLL:
				r.overall.marketLogLoss !== null ? r4(r.overall.marketLogLoss) : null,
			ece: r.overall.eceModel !== null ? r4(r.overall.eceModel) : null,
		};
	};

	const buildStressStats = (
		sp: SplitKey,
		statsList: readonly ArmStats[],
		pboObj: PboResult,
	) => {
		const out: Record<
			string,
			{
				size50: ArmStats;
				queue200: ArmStats;
				lat60s: ArmStats;
				tick010: ArmStats;
				taker: ArmStats;
				verdict: ReturnType<typeof classifyDynamicCancelVerdict>;
			}
		> = {};
		for (const armS of statsList) {
			const id = armS.armId;
			const sb = stressBucketsBySplit[sp][id] as StressSlot;
			const size50 = computeArmStats(`${id}_size50`, sb.size50.tr, {
				executionMode: "maker_only",
				nQuoted: sb.size50.q,
				nCancelled: sb.size50.c,
			});
			const queue200 = computeArmStats(`${id}_queue200`, sb.queue200.tr, {
				executionMode: "maker_only",
				nQuoted: sb.queue200.q,
				nCancelled: sb.queue200.c,
			});
			const lat60s = computeArmStats(`${id}_lat60s`, sb.lat60s.tr, {
				executionMode: "maker_only",
				nQuoted: sb.lat60s.q,
				nCancelled: sb.lat60s.c,
			});
			const tick010 = computeArmStats(`${id}_tick010`, sb.tick010.tr, {
				executionMode: "maker_only",
				nQuoted: sb.tick010.q,
				nCancelled: sb.tick010.c,
			});
			const taker = computeArmStats(`${id}_taker`, sb.taker.tr, {
				executionMode: "taker_diagnostic",
				nQuoted: sb.taker.q,
				nCancelled: 0,
			});
			out[id] = {
				size50,
				queue200,
				lat60s,
				tick010,
				taker,
				verdict: classifyDynamicCancelVerdict({
					arm: armS,
					size50NetUsd: size50.netPnlUsd,
					queue200NetUsd: queue200.netPnlUsd,
					tick010NetUsd: tick010.netPnlUsd,
					pbo: pboObj,
				}),
			};
		}
		return out;
	};
	const stressHoldout = buildStressStats("HOLDOUT", armStatsHoldout, pbo);
	const stressOos = buildStressStats("OOS", armStatsOos, pbo);

	// Frozen HOLDOUT selection: select strictly on VAL, NEVER peek at HOLDOUT!
	const valSelection = selectBestArmOnSplit(armStatsVal, 30);
	const selectedArmId = valSelection.bestUncensored.armId;
	const holdoutSelectedVerdict = (
		stressHoldout[selectedArmId] as (typeof stressHoldout)[string]
	).verdict;
	const oosSelectedVerdict = (
		stressOos[selectedArmId] as (typeof stressOos)[string]
	).verdict;

	// Diagnostic OOS ranking (passes bestArm directly to its own stress stats; zero A14 fallback).
	const oosBestSel = selectBestArmOnSplit(armStatsOos, 100);
	const oosBestDiagnosticVerdict = (
		stressOos[oosBestSel.bestUncensored.armId] as (typeof stressOos)[string]
	).verdict;

	const detailArmIds = [
		...new Set([
			"A0_static_base",
			"A2_log030",
			"A8_spec_combo",
			"A14_m1_jump_static",
			"A15_m1_jump_combo",
			selectedArmId,
			oosBestSel.bestUncensored.armId,
		]),
	];
	const stressOut = Object.fromEntries(
		detailArmIds.map((id) => {
			const s = stressOos[id] as (typeof stressOos)[string];
			return [
				id,
				{
					size50: compactArm(s.size50, null),
					queue200: compactArm(s.queue200, null),
					lat60s: compactArm(s.lat60s, null),
					tick010: compactArm(s.tick010, null),
					taker: compactArm(s.taker, null),
					verdict: s.verdict,
				},
			];
		}),
	);
	const compactSplitArm = (a: ArmStats) => ({
		id: a.armId,
		nQ: a.nQuoted,
		nC: a.nCancelled,
		nF: a.nFills,
		nEv: a.nEvents,
		net: a.netPnlUsd,
		roi: a.roiPct,
		lEv: a.nLossEvents,
		lUsd: a.totalLossUsd,
		dd: a.maxDrawdownUsd,
		t: a.tStat,
		t75: a.tBonfCum75,
		okT: a.passesTBonf,
		dsr: a.dsr,
		ex3: a.exBest3Usd,
		ex5: a.exBest5Usd,
		h1: a.h1NetPnlUsd,
		h2: a.h2NetPnlUsd,
		m60: a.avgMarkout.m60,
		netC: a.avgMarkout.net,
	});
	const compactStressMap = (mp: typeof stressOos) =>
		Object.fromEntries(
			ABLATION_ARMS.map((a) => {
				const s = mp[a.id] as (typeof stressOos)[string];
				return [
					a.id,
					{
						size50Net: s.size50.netPnlUsd,
						size50T: s.size50.tStat,
						queue200Net: s.queue200.netPnlUsd,
						queue200T: s.queue200.tStat,
						queue200H1: s.queue200.h1NetPnlUsd,
						queue200H2: s.queue200.h2NetPnlUsd,
						lat60sNet: s.lat60s.netPnlUsd,
						tick010Net: s.tick010.netPnlUsd,
						takerNet: s.taker.netPnlUsd,
						verdict: s.verdict.verdict,
						failed: s.verdict.failedGates,
					},
				];
			}),
		);

	// Forensic crash-loss table for every loss fill in A0_static_base.
	const crashForensics = a0Losses
		.sort((a, b) => a.tr.netPnlUsd - b.tr.netPnlUsd)
		.map((l) => {
			const iFill = causalLastIdx(l.bars, l.tr.fillTsMs, (b) => b.closeMs);
			const fillBar = iFill >= 0 ? l.bars[iFill] : undefined;
			const ldDec = directionalLogDist(l.c.spot, l.c.m.barrier, l.c.m.touchDir);
			const zdDec =
				ldDec /
				Math.max(
					1e-6,
					l.sigmaEff *
						Math.sqrt(
							Math.max(
								ONE_MIN_YEARS,
								(l.c.m.endMs - l.c.m.asOfMs) / MS_PER_YEAR,
							),
						),
				);
			const ldFill = fillBar
				? directionalLogDist(fillBar.close, l.c.m.barrier, l.c.m.touchDir)
				: null;
			const zdFill =
				ldFill !== null
					? ldFill /
						Math.max(
							1e-6,
							l.sigmaEff *
								Math.sqrt(
									Math.max(
										ONE_MIN_YEARS,
										(l.c.m.endMs - l.tr.fillTsMs) / MS_PER_YEAR,
									),
								),
						)
					: null;
			const mr = armResByMkt.get(l.c.m.marketId);
			const rA2 = mr?.get("A2_log030");
			const saved = (id: string) => {
				const r = mr?.get(id);
				return r ? r.trade === null : null;
			};
			return {
				ev: l.c.m.eventId,
				sp: l.split,
				dt: new Date(l.c.m.endMs).toISOString().slice(0, 10),
				sym: l.c.m.symbol.replace("USDT", ""),
				cad: l.c.m.cadence,
				bar: l.c.m.barrier,
				dir: l.c.m.touchDir,
				p: r4(l.tr.fillPrice),
				m0: r4(l.m0Prob),
				m1: r4(l.m1Prob),
				pnl: r2(l.tr.netPnlUsd),
				ldDec: r4(ldDec),
				zdDec: r2(zdDec),
				ldFill: ldFill !== null ? r4(ldFill) : null,
				zdFill: zdFill !== null ? r2(zdFill) : null,
				vr: r2(l.c.regime.volRatio),
				js: r2(l.c.regime.jumpShare),
				jz: r2(l.c.regime.maxJumpZ24h),
				leadA2Min:
					rA2?.cancelTsMs !== null && rA2?.cancelTsMs !== undefined
						? r1((l.tr.fillTsMs - rA2.cancelTsMs) / 60_000)
						: null,
				preTouchMin:
					l.firstTouchMs !== null
						? r1((l.firstTouchMs - l.tr.fillTsMs) / 60_000)
						: null,
				sA2: saved("A2_log030"),
				sA8: saved("A8_spec_combo"),
				sA14: saved("A14_m1_jump_static"),
				sA15: saved("A15_m1_jump_combo"),
			};
		});

	const splitCounts = { DEV: 0, VAL: 0, HOLDOUT: 0 };
	for (const s of splitByEv.values()) splitCounts[s] += 1;

	return {
		mode: "dynamic-cancel",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		meta: {
			elapsedSec: r2((Date.now() - started) / 1000),
			corpusMarkets: allMkts.length,
			excludedTouched,
			selectedMarkets: selected.length,
			excludedTrunc,
			queueFillMode: "taker_only=true_deduped_page_occ",
			m1Definition: "M0_pr1000_plus_single_poisson_jump_lever",
			logitCalOptimizer: "regularized_2x2_damped_newton_raphson",
			splitEvents: splitCounts,
			overlapCount,
			devStrictCutoff: Number.isFinite(devStrictCutoffMs)
				? new Date(devStrictCutoffMs).toISOString().slice(0, 10)
				: null,
			vrpDev: r4(vrpDev),
			devSviEvents: devEvs.size,
			jumpParamsDev: jumpBySym,
			logitCalDev: logitCal,
			total1mWindows,
			bars1mUsed,
			bars5mFallback,
			intraday1mCoveragePct: pct(bars1mUsed, bars1mUsed + bars5mFallback),
			trials: {
				prior: PRIOR_CUMULATIVE_TRIALS,
				inRun: IN_RUN_TRIALS,
				cumulative: CUMULATIVE_TRIALS,
			},
			errorsBySource: errs,
			httpStats,
		},
		calibrationVal: {
			M0: calSummary(calBySplit.VAL.M0, "M0_pr1000_val"),
			M1: calSummary(calBySplit.VAL.M1, "M1_jump_val"),
			M2: calSummary(calBySplit.VAL.M2, "M2_cal_val"),
		},
		calibrationHoldout: {
			M0: calSummary(calBySplit.HOLDOUT.M0, "M0_pr1000_holdout"),
			M1: calSummary(calBySplit.HOLDOUT.M1, "M1_jump_holdout"),
			M2: calSummary(calBySplit.HOLDOUT.M2, "M2_cal_holdout"),
		},
		calibrationOos: {
			all: {
				M0: calSummary(calBySplit.OOS.M0, "M0_pr1000"),
				M1: calSummary(calBySplit.OOS.M1, "M1_jump"),
				M2: calSummary(calBySplit.OOS.M2, "M2_cal"),
			},
			btc: {
				M0: calSummary(calBySym.BTCUSDT.M0, "M0_pr1000_btc"),
				M1: calSummary(calBySym.BTCUSDT.M1, "M1_jump_btc"),
				M2: calSummary(calBySym.BTCUSDT.M2, "M2_cal_btc"),
			},
			eth: {
				M0: calSummary(calBySym.ETHUSDT.M0, "M0_pr1000_eth"),
				M1: calSummary(calBySym.ETHUSDT.M1, "M1_jump_eth"),
				M2: calSummary(calBySym.ETHUSDT.M2, "M2_cal_eth"),
			},
		},
		arms: armStatsOos.map((a) => compactArm(a, baseStats)),
		armsVal: armStatsVal.map(compactSplitArm),
		armsHoldout: armStatsHoldout.map(compactSplitArm),
		stressByArmHoldout: compactStressMap(stressHoldout),
		stressByArmOos: compactStressMap(stressOos),
		stress: stressOut,
		pbo,
		pboVal,
		crashForensics,
		selectedArmOnVal: selectedArmId,
		valSelectionUsedFallback: valSelection.usedFallback,
		bestArmByT: oosBestSel.bestAll.armId,
		oosBestUncensoredArmByT: oosBestSel.bestUncensored.armId,
		verdict: holdoutSelectedVerdict,
		oosSelectedVerdict,
		oosBestDiagnosticVerdict,
	};
}

// ---------------------------------------------------------------------------
// Deterministic offline fixture mode (<1s, zero network)
// ---------------------------------------------------------------------------

export function runFixtureMode(): Record<string, unknown> {
	const pos1 = classifyGo1000Position({
		token_id: "y1",
		condition_id: "0xabc1",
		event_id: "ev1",
		status: "CLOSED",
		avg_price: 0.96,
		total_size: 100,
		current_price: 1,
		entry_fees_usdc: 0.04,
		realized_pnl: 3.96,
		title: "Will Bitcoin reach $120k in December?",
		end_date: "2026-12-20T17:00:00Z",
	}) as ClassifiedGo1000Position;
	const recon1 = reconstructGo1000ConditionFills({
		conditionId: "0xabc1",
		positions: [pos1],
		allTrades: [
			{
				transaction_hash: "0xtx1",
				condition_id: "0xabc1",
				token_id: "y1",
				side: "BUY",
				size: 100,
				price: 0.96,
				timestamp: 1766200000,
			},
		],
		takerTrades: [
			{
				transaction_hash: "0xtx1",
				condition_id: "0xabc1",
				token_id: "y1",
				side: "BUY",
				size: 100,
				price: 0.96,
				timestamp: 1766200000,
			},
		],
		mergeSharesActivity: 0,
		hasSplitOrConvActivity: false,
		fd: LIVE_CRYPTO_FD,
	});
	const baseEnd = Date.UTC(2026, 11, 20, 17, 0, 0);
	const baseAsOf = baseEnd - 12 * HOUR_MS;
	const trades: SimulatedTrade[] = [];
	const sRows: number[][] = Array.from({ length: 4 }, () => []);
	for (let i = 0; i < 40; i += 1) {
		const isLoss = i === 15;
		const m = computeFiveTermMarkout({
			side: 1,
			midAtDecision: 0.97,
			fillPrice: 0.965,
			midAt60s: isLoss ? 0.94 : 0.972,
			settlementOutcome: isLoss ? 0 : 1,
			feePerShare: 0,
		});
		const pnl = (DEFAULT_NOTIONAL_USD / 0.965) * m.netPerShare;
		trades.push({
			eventId: `ev_${i}`,
			marketId: `mkt_${i}`,
			eventEndMs: baseEnd + i * HOUR_MS,
			symbol: i % 2 === 0 ? "BTCUSDT" : "ETHUSDT",
			cadence: "daily",
			barrier: 100_000,
			touchDir: "up",
			outcomeSide: "NO",
			executionMode: "maker_only",
			signalTsMs: baseAsOf + i * HOUR_MS,
			fillTsMs: baseAsOf + i * HOUR_MS + 90_000,
			midAtDecision: 0.97,
			fillPrice: 0.965,
			modelProb: 0.985,
			settlementOutcome: isLoss ? 0 : 1,
			notionalUsd: DEFAULT_NOTIONAL_USD,
			feePerShare: 0,
			netPnlUsd: pnl,
			hasRealM60: true,
			markout: m,
		});
		for (let k = 0; k < 4; k += 1) {
			(sRows[k] as number[]).push(
				pnl / DEFAULT_NOTIONAL_USD + ((i + k) % 3) * 0.001,
			);
		}
	}
	const armStats = computeArmStats("A0_static_base", trades, {
		executionMode: "maker_only",
		nQuoted: 60,
		nCancelled: 5,
	});
	const pbo = computeCscvPbo(sRows, 8);
	return {
		mode: "fixture",
		attributionSample: {
			family: pos1.family,
			asset: pos1.asset,
			fifoResidualUsd: r6(recon1.fillReconResidualUsd),
			execRole: recon1.execRole,
			trap13: finalizeTrap13(recon1.trap13),
		},
		dynamicCancelSample: {
			arm: compactArm(armStats, null),
			pbo,
			verdict: classifyDynamicCancelVerdict({
				arm: armStats,
				size50NetUsd: armStats.netPnlUsd,
				queue200NetUsd: -10,
				tick010NetUsd: armStats.netPnlUsd,
				pbo,
			}),
		},
	};
}

export function serializeBounded(
	payload: Record<string, unknown>,
	maxBytes = MAX_RESULT_BYTES,
): string {
	let json = JSON.stringify(payload);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	const c = { ...payload } as Record<string, unknown>;
	delete c.otherAssetTop;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	delete c.activityUsdc;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	if (Array.isArray(c.crashForensics) && c.crashForensics.length > 15) {
		c.crashForensics = c.crashForensics.slice(0, 15);
	}
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	// Preserve armsHoldout, stressByArmHoldout, and verdict before dropping secondary views.
	delete c.armsVal;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	delete c.stressByArmOos;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	delete c.calibrationVal;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	return JSON.stringify({
		mode: payload.mode,
		truncated: true,
		originalBytes: Buffer.byteLength(json, "utf8"),
		verdict: payload.verdict ?? null,
	});
}

async function main(): Promise<void> {
	const opts = parseCliArgs(process.argv.slice(2));
	const out =
		opts.mode === "fixture"
			? runFixtureMode()
			: opts.mode === "attribution"
				? await runAttributionMode(opts)
				: await runDynamicCancelMode(opts);
	const json = serializeBounded(out);
	const outFile = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outFile) {
		writeFileSync(outFile, json, "utf8");
		console.log(
			`[go1000-attr-dyncancel] wrote ${Buffer.byteLength(json, "utf8")} bytes`,
		);
	} else {
		console.log(json);
	}
	const v = out.verdict as
		| { verdict?: string; code?: string; capitalGate?: string }
		| undefined;
	console.log(
		`[go1000-attr-dyncancel] done mode=${opts.mode} verdict=${v?.verdict ?? v?.code ?? "OK"} gate=${v?.capitalGate ?? "BLOCK RELEASE"}`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	process.argv[1].length > 0 &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (process.env.POLY_RESEARCH_RESULT_FILE || isMain) {
	main().catch((err) => {
		console.error(
			"[go1000-attr-dyncancel] fatal:",
			err instanceof Error ? (err.stack ?? err.message) : String(err),
		);
		process.exit(1);
	});
}
