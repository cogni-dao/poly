// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/quant-metrics`
 * Purpose: Single pure, zero-I/O calculator for standardized statistical, risk-adjusted,
 *   calibration, overfitting-guard, and 5-term markout metrics shared across
 *   `evaluator.ts`, `catalog-replay-lib.ts`, and `scripts/quant/lib/stats.ts`.
 * Scope: Pure deterministic math only. Zero I/O, zero `node:*`, zero `zod`, zero
 *   `contract.ts`, relative imports only (safe under `sandbox_bundle_research.mjs`).
 * Invariants:
 *   - EXACT_FIVE_TERM_MARKOUT: `t1 + t2 + t3 + t4 + t5 === s * (Y - p) - fee` up to FP rounding.
 *   - FAIL_CLOSED_NULL: invalid, under-sampled, degenerate (`sd <= 1e-12`), non-integer trial,
 *     missing-cost, or unsettled/incomplete markout inputs return `null` (never `0/1` fabrication).
 *   - DIMENSIONLESS_KELLY: `quarterKellyFraction` operates on `netUsdc / costUsdc` only, never raw USDC.
 *   - ZERO_IO_DETERMINISTIC: identical inputs always produce identical outputs.
 * Links: https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/knowledge/poly-rsi-mvp,
 *   work/items/task.1791071450
 * @public
 */

export interface ClusterEventStats {
	nEvents: number;
	nTrades: number;
	meanEvRet: number;
	sdEvRet: number;
	tEv: number;
	totalPnl: number;
	exBest3: number;
	exBest5: number;
	n95: number | null;
}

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

export interface FiveTermMarkoutFillInput {
	readonly side?: 1 | -1 | null;
	readonly midAtDecision?: number | null;
	readonly fillPrice?: number | null;
	readonly midAt60s?: number | null;
	readonly settlementOutcome?: 0 | 1 | null;
	readonly feePerShare?: number | null;
	readonly incentivesPerShare?: number | null;
}

export interface FiveTermMarkoutCentsSummary {
	readonly n: number;
	readonly t1HalfSpreadCents: number;
	readonly t2IncentivesCents: number;
	readonly t3InstantToxicityCents: number;
	readonly t4MacroDriftCents: number;
	readonly t5FeesSlipCents: number;
	readonly m60Cents: number;
	readonly netPerShareCents: number;
	readonly maxIdentityErrorCents: number;
}

export interface DeflatedSharpeResult {
	readonly dsr: number | null;
	readonly sr: number | null;
	readonly sr0: number | null;
	readonly skew: number | null;
	readonly kurt: number | null;
}

export interface PboResult {
	readonly pbo: number | null;
	readonly nBlocks: number;
	readonly nCombos: number;
	readonly nStrategies: number;
	readonly medianOosLogit: number | null;
}

export type QuantEventOrder = "settled_at_ms" | "event_key";

export interface QuantEventSample {
	readonly eventKey: string;
	readonly netUsdc: number;
	readonly costUsdc?: number | null;
	readonly settledAtMs?: number | null;
}

export interface QuantEvaluationMetrics {
	readonly eventCount: number;
	readonly orderUsed: QuantEventOrder;
	readonly sharpePerEvent: number | null;
	readonly deflatedSharpe: DeflatedSharpeResult;
	readonly sortinoPerEvent: number | null;
	readonly maxDrawdownUsdc: number | null;
	readonly calmarRatio: number | null;
	readonly profitFactor: number | null;
	readonly quarterKellyFraction: number | null;
	readonly fiveTermMarkoutCents: FiveTermMarkoutCentsSummary | null;
}

const NULL_DSR: DeflatedSharpeResult = {
	dsr: null,
	sr: null,
	sr0: null,
	skew: null,
	kurt: null,
};

function normZero(v: number): number {
	return Object.is(v, -0) ? 0 : v;
}

function r2(v: number): number {
	return normZero(Math.round(v * 100) / 100);
}

function r4(v: number): number {
	return normZero(Math.round(v * 10_000) / 10_000);
}

function r6(v: number): number {
	return normZero(Math.round(v * 1_000_000) / 1_000_000);
}

function compareAscii(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function logit(p: number): number {
	const clipped = Math.min(0.999, Math.max(0.001, p));
	return Math.log(clipped / (1 - clipped));
}

export function sigmoid(x: number): number {
	return 1 / (1 + Math.exp(-x));
}

export function mean(xs: readonly number[]): number {
	if (xs.length === 0) return 0;
	let sum = 0;
	for (const x of xs) sum += x;
	return sum / xs.length;
}

export function stddev(xs: readonly number[]): number {
	if (xs.length < 2) return 0;
	const m = mean(xs);
	let ss = 0;
	for (const x of xs) ss += (x - m) * (x - m);
	return Math.sqrt(ss / (xs.length - 1));
}

export function median(xs: readonly number[]): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1
		? (s[mid] ?? 0)
		: ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

export function quantile(xs: readonly number[], q: number): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const idx = Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)));
	return s[idx] ?? 0;
}

export function tStat(xs: readonly number[]): number {
	if (xs.length < 2) return 0;
	const sd = stddev(xs);
	if (sd === 0 || !Number.isFinite(sd)) return 0;
	return mean(xs) / (sd / Math.sqrt(xs.length));
}

export function n95Required(sigma: number, r: number): number | null {
	if (r <= 0 || sigma <= 0 || !Number.isFinite(sigma) || !Number.isFinite(r)) {
		return null;
	}
	return Math.ceil(((1.645 * sigma) / r) ** 2);
}

export function brierScore(
	preds: readonly number[],
	outs: readonly number[],
): number {
	if (preds.length !== outs.length) {
		throw new Error(
			`Length mismatch: preds(${preds.length}) !== outs(${outs.length})`,
		);
	}
	if (preds.length === 0) return 0;
	let s = 0;
	for (let i = 0; i < preds.length; i += 1) {
		const d = (preds[i] ?? 0) - (outs[i] ?? 0);
		s += d * d;
	}
	return s / preds.length;
}

export function logLoss(
	preds: readonly number[],
	outs: readonly number[],
): number {
	if (preds.length !== outs.length) {
		throw new Error(
			`Length mismatch: preds(${preds.length}) !== outs(${outs.length})`,
		);
	}
	if (preds.length === 0) return 0;
	let s = 0;
	for (let i = 0; i < preds.length; i += 1) {
		const p = Math.min(1 - 1e-6, Math.max(1e-6, preds[i] ?? 0));
		const y = outs[i] ?? 0;
		s -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
	}
	return s / preds.length;
}

/** Cluster returns by eventId into event-mean returns, then compute t-stat and ex-best-3/5. */
export function clusterEventStats(
	rows: readonly { eventId: string; ret: number; pnlUsd: number }[],
): ClusterEventStats {
	const byEv = new Map<string, { rets: number[]; pnl: number }>();
	for (const r of rows) {
		const g = byEv.get(r.eventId) ?? { rets: [], pnl: 0 };
		g.rets.push(r.ret);
		g.pnl += r.pnlUsd;
		byEv.set(r.eventId, g);
	}
	const evRets = [...byEv.values()].map((g) => mean(g.rets));
	const evPnls = [...byEv.values()].map((g) => g.pnl).sort((a, b) => b - a);
	const totalPnl = evPnls.reduce((a, b) => a + b, 0);
	const exBest3 = evPnls.slice(3).reduce((a, b) => a + b, 0);
	const exBest5 = evPnls.slice(5).reduce((a, b) => a + b, 0);
	const sdEvRet = stddev(evRets);
	const meanEvRet = mean(evRets);
	return {
		nEvents: byEv.size,
		nTrades: rows.length,
		meanEvRet,
		sdEvRet,
		tEv: tStat(evRets),
		totalPnl,
		exBest3,
		exBest5,
		n95: n95Required(sdEvRet, meanEvRet),
	};
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26, error < 1.5e-7). */
export function normCdf(x: number): number {
	const sign = x < 0 ? -1 : 1;
	const z = Math.abs(x) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * z);
	const y =
		1 -
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
			t +
			0.254829592) *
			t *
			Math.exp(-z * z);
	return 0.5 * (1 + sign * y);
}

/** Standard normal PDF. */
export function normPdf(x: number): number {
	return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

/** Inverse standard normal CDF (Acklam rational approximation, |err| < 1.15e-9). */
export function normInv(p: number): number {
	if (Number.isNaN(p)) return Number.NaN;
	if (p <= 0) return Number.NEGATIVE_INFINITY;
	if (p >= 1) return Number.POSITIVE_INFINITY;
	const a = [
		-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
		1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
	] as const;
	const b = [
		-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
		6.680131188771972e1, -1.328068155288572e1,
	] as const;
	const c = [
		-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	] as const;
	const d = [
		7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
		3.754408661907416,
	] as const;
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
	return -(
		(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
		((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
	);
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

/** Exact Student-t CDF for `df >= 1`. */
export function studentTCdf(t: number, df: number): number {
	if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
	const v = Math.max(1, df);
	const x = v / (v + t * t);
	const p = 0.5 * regBetaInc(v / 2, 0.5, x);
	return t >= 0 ? 1 - p : p;
}

/** Exact one-sided Student-t Bonferroni critical value `max(zFloor, t_{df, 1 - 0.05/N})`. */
export function studentTBonfThreshold(
	df: number,
	trialCount: number,
	zFloor = 2,
): number {
	if (
		!Number.isFinite(df) ||
		!Number.isFinite(trialCount) ||
		!Number.isFinite(zFloor)
	) {
		return Number.NaN;
	}
	const v = Math.max(1, Math.floor(df));
	const target = 1 - 0.05 / Math.max(1, Math.floor(trialCount));
	let lo = 0;
	let hi = 20;
	while (studentTCdf(hi, v) < target && hi < 1e6) hi *= 2;
	for (let i = 0; i < 80; i += 1) {
		const mid = 0.5 * (lo + hi);
		if (studentTCdf(mid, v) < target) lo = mid;
		else hi = mid;
	}
	return Math.max(zFloor, 0.5 * (lo + hi));
}

/** Normal-approximation Bonferroni threshold (`sides` = 1 or 2, alpha = 0.05). */
export function bonferroniTThreshold(
	trialCount: number,
	sides: 1 | 2 = 1,
): number {
	const n = Math.max(1, Math.floor(trialCount));
	const alpha = 0.05 / (n * sides);
	return Math.max(2, normInv(1 - alpha));
}

/**
 * Bailey & Lopez de Prado (2014) Deflated Sharpe Ratio on event returns.
 * Uses the single-vector null-variance proxy `V[{SR}] = 1 / n` for `sr0`
 * and population `sdPop` for standardized skewness/kurtosis moments.
 * Fails closed to all-`null` when `n < 5`, `trials` is not a positive integer,
 * any return is non-finite, or `sd <= 1e-12`.
 */
export function deflatedSharpeRatio(
	returns: readonly number[],
	trials: number,
): DeflatedSharpeResult {
	const n = returns.length;
	if (
		n < 5 ||
		!Number.isFinite(trials) ||
		!Number.isInteger(trials) ||
		trials < 1 ||
		!returns.every(Number.isFinite)
	) {
		return { ...NULL_DSR };
	}
	const m = mean(returns);
	const sd = stddev(returns);
	if (!Number.isFinite(sd) || sd <= 1e-12) {
		return { ...NULL_DSR };
	}
	let sumSq = 0;
	for (const x of returns) {
		const d = x - m;
		sumSq += d * d;
	}
	const sdPop = Math.sqrt(sumSq / n);
	let s3 = 0;
	let s4 = 0;
	for (const x of returns) {
		const z = (x - m) / sdPop;
		s3 += z * z * z;
		s4 += z * z * z * z;
	}
	const skew = s3 / n;
	const kurt = s4 / n;
	const sr = m / sd;
	const gamma = 0.5772156649015329;
	const sr0 =
		trials <= 1
			? 0
			: Math.sqrt(1 / n) *
				((1 - gamma) * normInv(1 - 1 / trials) +
					gamma * normInv(1 - 1 / (trials * Math.E)));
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

/**
 * Bailey et al. (2014) CSCV Probability of Backtest Overfitting over S
 * chronological event blocks (default S=8 -> C(8,4)=70 balanced splits, capped at S<=16).
 * Follows the `P(lambda <= 0)` tie convention (identical strategies yield `pbo: 1`).
 */
export function computeCscvPbo(
	eventReturnsByStrat: readonly (readonly number[])[],
	nBlocks = 8,
): PboResult {
	const k = eventReturnsByStrat.length;
	const nEv = eventReturnsByStrat[0]?.length ?? 0;
	const s =
		Number.isInteger(nBlocks) &&
		nBlocks % 2 === 0 &&
		nBlocks >= 4 &&
		nBlocks <= 16
			? nBlocks
			: 8;
	const validMatrix =
		k >= 2 &&
		nEv >= s &&
		eventReturnsByStrat.every(
			(row) => row.length === nEv && row.every(Number.isFinite),
		);
	if (!validMatrix) {
		return {
			pbo: null,
			nBlocks: s,
			nCombos: 0,
			nStrategies: k,
			medianOosLogit: null,
		};
	}
	const blkMean: number[][] = Array.from({ length: k }, () =>
		new Array<number>(s).fill(0),
	);
	for (let b = 0; b < s; b += 1) {
		const lo = Math.floor((b * nEv) / s);
		const hi = Math.floor(((b + 1) * nEv) / s);
		const cnt = Math.max(1, hi - lo);
		for (let i = 0; i < k; i += 1) {
			let sum = 0;
			const row = eventReturnsByStrat[i] as readonly number[];
			for (let e = lo; e < hi; e += 1) sum += row[e] ?? 0;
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
			let bestK = 0;
			let bestIs = Number.NEGATIVE_INFINITY;
			for (let i = 0; i < k; i += 1) {
				const row = blkMean[i] as number[];
				let sIs = 0;
				let sOos = 0;
				for (let b = 0; b < s; b += 1) {
					if (inIs.has(b)) sIs += row[b] ?? 0;
					else sOos += row[b] ?? 0;
				}
				isScores[i] = sIs / half;
				oosScores[i] = sOos / half;
				if ((isScores[i] ?? 0) > bestIs) {
					bestIs = isScores[i] ?? 0;
					bestK = i;
				}
			}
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
	const medL = logits.length > 0 ? median(logits) : null;
	return {
		pbo: logits.length > 0 ? r4(under / logits.length) : null,
		nBlocks: s,
		nCombos: logits.length,
		nStrategies: k,
		medianOosLogit: medL !== null ? r4(medL) : null,
	};
}

/**
 * Exact telescoping 5-term markout decomposition (`s = +1` BUY, `-1` SELL):
 * `s*(mid_t - p) + Incentives - s*(mid_t - mid_{t+60s}) - s*(mid_{t+60s} - Y) - Fees/Slip`.
 */
export function computeFiveTermMarkout(inp: {
	readonly side: 1 | -1;
	readonly midAtDecision: number;
	readonly fillPrice: number;
	readonly midAt60s: number;
	readonly settlementOutcome: 0 | 1;
	readonly feePerShare: number;
	readonly incentivesPerShare?: number;
}): FiveTermMarkout {
	const s = inp.side;
	const t1 = s * (inp.midAtDecision - inp.fillPrice);
	const t2 = inp.incentivesPerShare ?? 0;
	const t3 = -s * (inp.midAtDecision - inp.midAt60s);
	const t4 = -s * (inp.midAt60s - inp.settlementOutcome);
	const t5 = -inp.feePerShare;
	const net = t1 + t2 + t3 + t4 + t5;
	const expected =
		s * (inp.settlementOutcome - inp.fillPrice) + t2 - inp.feePerShare;
	return {
		side: s,
		t1HalfSpread: t1,
		t2Incentives: t2,
		t3InstantToxicity: t3,
		t4MacroDrift: t4,
		t5FeesSlip: t5,
		m60: t1 + t3,
		netPerShare: net,
		identityError: Math.abs(net - expected),
	};
}

/** Non-annualized per-event Sharpe (`mean / sd`), `null` if `n < 5` or `sd <= 1e-12`. */
export function sharpePerEvent(nets: readonly number[]): number | null {
	if (nets.length < 5 || !nets.every(Number.isFinite)) return null;
	const sd = stddev(nets);
	if (!Number.isFinite(sd) || sd <= 1e-12) return null;
	return r4(mean(nets) / sd);
}

/** Downside semi-deviation Sortino (`target = 0`), `null` if `n < 5`, `< 2` negatives, or `dd <= 1e-12`. */
export function sortinoPerEvent(nets: readonly number[]): number | null {
	const n = nets.length;
	if (n < 5 || !nets.every(Number.isFinite)) return null;
	let negCount = 0;
	let downSq = 0;
	for (const x of nets) {
		if (x < 0) {
			negCount += 1;
			downSq += x * x;
		}
	}
	if (negCount < 2) return null;
	const dd = Math.sqrt(downSq / n);
	if (!Number.isFinite(dd) || dd <= 1e-12) return null;
	return r4(mean(nets) / dd);
}

function rawDrawdownStats(
	chronologicalNets: readonly number[],
): { totalNet: number; maxDd: number } | null {
	if (
		chronologicalNets.length === 0 ||
		!chronologicalNets.every(Number.isFinite)
	) {
		return null;
	}
	let eq = 0;
	let peak = 0;
	let maxDd = 0;
	for (const x of chronologicalNets) {
		eq += x;
		if (eq > peak) peak = eq;
		const dd = peak - eq;
		if (dd > maxDd) maxDd = dd;
	}
	if (!Number.isFinite(eq) || !Number.isFinite(maxDd)) return null;
	return { totalNet: eq, maxDd: Math.max(0, maxDd) };
}

/** Non-negative peak-to-trough drawdown magnitude on cumulative chronological event net USDC. */
export function maxDrawdownUsdc(
	chronologicalNets: readonly number[],
): number | null {
	const stats = rawDrawdownStats(chronologicalNets);
	return stats === null ? null : r6(stats.maxDd);
}

/** `totalNetUsdc / maxDrawdownUsdc`, `null` if `n < 5` or `maxDrawdownUsdc <= 1e-12`. */
export function calmarRatio(
	chronologicalNets: readonly number[],
): number | null {
	if (chronologicalNets.length < 5) return null;
	const stats = rawDrawdownStats(chronologicalNets);
	if (stats === null || stats.maxDd <= 1e-12) return null;
	return r4(stats.totalNet / stats.maxDd);
}

/** `grossWinUsdc / grossLossUsdc`, `null` if `n === 0` or `grossLossUsdc <= 1e-12`. */
export function profitFactor(nets: readonly number[]): number | null {
	if (nets.length === 0 || !nets.every(Number.isFinite)) return null;
	let grossWin = 0;
	let grossLoss = 0;
	for (const x of nets) {
		if (x > 0) grossWin += x;
		else if (x < 0) grossLoss += -x;
	}
	if (!Number.isFinite(grossWin) || !Number.isFinite(grossLoss)) return null;
	if (grossLoss <= 1e-12) return null;
	return r4(grossWin / grossLoss);
}

/**
 * Advisory quarter-Kelly cap on dimensionless per-event returns (`netUsdc / costUsdc` only).
 * Fails closed to `null` if `n < 5` or any event lacks a finite positive `costUsdc`.
 */
export function quarterKellyFraction(
	events: readonly Pick<QuantEventSample, "netUsdc" | "costUsdc">[],
): number | null {
	if (events.length < 5) return null;
	const rets: number[] = [];
	for (const ev of events) {
		if (
			!Number.isFinite(ev.netUsdc) ||
			ev.costUsdc === null ||
			ev.costUsdc === undefined ||
			!Number.isFinite(ev.costUsdc) ||
			ev.costUsdc <= 0
		) {
			return null;
		}
		rets.push(ev.netUsdc / ev.costUsdc);
	}
	const meanRet = mean(rets);
	if (!Number.isFinite(meanRet)) return null;
	if (meanRet <= 0) return 0;
	const sdRet = stddev(rets);
	const varRet = sdRet * sdRet;
	if (!Number.isFinite(varRet)) return null;
	return r6(
		Math.min(0.25, Math.max(0, (0.25 * meanRet) / Math.max(varRet, 1e-6))),
	);
}

/**
 * Aggregate 5-term markout decomposition in cents/share (`×100`).
 * Fails closed to `null` if `fills` is empty or ANY fill lacks a required settled/book input.
 */
export function computeFiveTermMarkoutCentsSummary(
	fills: readonly FiveTermMarkoutFillInput[],
): FiveTermMarkoutCentsSummary | null {
	const n = fills.length;
	if (n === 0) return null;
	let s1 = 0;
	let s2 = 0;
	let s3 = 0;
	let s4 = 0;
	let s5 = 0;
	let sm60 = 0;
	let sNet = 0;
	let maxIdentityErrorCents = 0;
	for (const f of fills) {
		if (
			(f.side !== 1 && f.side !== -1) ||
			typeof f.midAtDecision !== "number" ||
			!Number.isFinite(f.midAtDecision) ||
			typeof f.fillPrice !== "number" ||
			!Number.isFinite(f.fillPrice) ||
			typeof f.midAt60s !== "number" ||
			!Number.isFinite(f.midAt60s) ||
			(f.settlementOutcome !== 0 && f.settlementOutcome !== 1) ||
			typeof f.feePerShare !== "number" ||
			!Number.isFinite(f.feePerShare) ||
			(f.incentivesPerShare !== undefined &&
				f.incentivesPerShare !== null &&
				!Number.isFinite(f.incentivesPerShare))
		) {
			return null;
		}
		const m = computeFiveTermMarkout({
			side: f.side,
			midAtDecision: f.midAtDecision,
			fillPrice: f.fillPrice,
			midAt60s: f.midAt60s,
			settlementOutcome: f.settlementOutcome,
			feePerShare: f.feePerShare,
			incentivesPerShare: f.incentivesPerShare ?? 0,
		});
		s1 += m.t1HalfSpread;
		s2 += m.t2Incentives;
		s3 += m.t3InstantToxicity;
		s4 += m.t4MacroDrift;
		s5 += m.t5FeesSlip;
		sm60 += m.m60;
		sNet += m.netPerShare;
		const errCents = m.identityError * 100;
		if (errCents > maxIdentityErrorCents) maxIdentityErrorCents = errCents;
	}
	return {
		n,
		t1HalfSpreadCents: r4((s1 * 100) / n),
		t2IncentivesCents: r4((s2 * 100) / n),
		t3InstantToxicityCents: r4((s3 * 100) / n),
		t4MacroDriftCents: r4((s4 * 100) / n),
		t5FeesSlipCents: r4((s5 * 100) / n),
		m60Cents: r4((sm60 * 100) / n),
		netPerShareCents: r4((sNet * 100) / n),
		maxIdentityErrorCents: normZero(maxIdentityErrorCents),
	};
}

/**
 * Compute standardized event-grouped risk-adjusted and overfitting metrics in one pass.
 * Orders chronologically by `settledAtMs` when every event has a finite timestamp, else ASCII `eventKey`.
 */
export function computeEventQuantMetrics(input: {
	readonly events: readonly QuantEventSample[];
	readonly trialCount?: number;
	readonly fills?: readonly FiveTermMarkoutFillInput[];
	readonly orderOverride?: QuantEventOrder;
}): QuantEvaluationMetrics {
	const events = input.events;
	const allTimestamped =
		events.length > 0 &&
		events.every(
			(ev) =>
				typeof ev.settledAtMs === "number" && Number.isFinite(ev.settledAtMs),
		);
	const orderUsed: QuantEventOrder =
		input.orderOverride ?? (allTimestamped ? "settled_at_ms" : "event_key");
	const ordered = [...events].sort((a, b) => {
		if (orderUsed === "settled_at_ms") {
			const ta = a.settledAtMs as number;
			const tb = b.settledAtMs as number;
			if (ta !== tb) return ta - tb;
		}
		return compareAscii(a.eventKey, b.eventKey);
	});
	const nets = ordered.map((ev) => ev.netUsdc);
	const trials = input.trialCount ?? 1;
	return {
		eventCount: ordered.length,
		orderUsed,
		sharpePerEvent: sharpePerEvent(nets),
		deflatedSharpe: deflatedSharpeRatio(nets, trials),
		sortinoPerEvent: sortinoPerEvent(nets),
		maxDrawdownUsdc: maxDrawdownUsdc(nets),
		calmarRatio: calmarRatio(nets),
		profitFactor: profitFactor(nets),
		quarterKellyFraction: quarterKellyFraction(ordered),
		fiveTermMarkoutCents: input.fills
			? computeFiveTermMarkoutCentsSummary(input.fills)
			: null,
	};
}
