// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-ai-tools/analysis/pnl-curve-metrics`
 * Purpose: Pure-function reducer + 12-cell sparkline + numerical hard-filter verdict for a Polymarket wallet PnL time-series; drives the AI snapshot tool `core__poly_data_user_pnl_summary` per chr.poly-wallet-research §AI snapshot.
 * Scope: Pure deterministic compute. Does not perform I/O, does not load env, does not hit the network, does not persist anywhere — `now` is passed explicitly for replay determinism.
 * Invariants:
 *   - PURE: same input + same `now` → same output, always.
 *   - NUMERICAL_ROBUSTNESS: empty / single-point / constant / NaN / Infinity inputs return clean structured values, never throw.
 *   - SELF_NORMALIZED_SPARKLINE: sparkline maps wallet's own min/max to 8 quantile blocks — magnitude lives in metric strip, not shape.
 * Side-effects: none
 * Notes: Intentional v0 duplication of `packages/market-provider/src/analysis/pnl-curve-metrics.ts` (PR #1120) to keep this PR single-domain (poly-only). Once #1120 merges, this module collapses into the shared one and the tool re-imports.
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/work/charters/POLY_WALLET_RESEARCH.md
 * @public
 */

export type PnlTier = "<$10K" | "$10K-$100K" | "$100K-$500K" | "$500K+";

export interface PnlCurvePoint {
	readonly t: number; // unix seconds
	readonly p: number; // legacy cumulative trade PnL in USDC (gross pre-fee)
	readonly tradePnl?: number;
	readonly positionPnl?: number;
	readonly economicPnl?: number;
	readonly walletIncome?: number;
	readonly feesPaid?: number;
}

export interface PnlCurveMetrics {
	readonly n: number;
	readonly monthsActive: number;
	readonly totalPnl: number;
	readonly peakPnl: number;
	readonly maxDdUsd: number;
	readonly maxDdPctOfPeak: number;
	readonly slope: number;
	readonly slopeR2: number;
	readonly slopeSign: 1 | -1 | 0;
	readonly daysSinceLastChange: number;
	readonly longestUpStreak: number;
	readonly dailyPositiveFraction: number;
	readonly degenerate: boolean;
	readonly pnlTier: PnlTier;
	readonly h1Pnl: number | null;
	readonly h2Pnl: number | null;
	readonly h2Sharpe: number | null;
	readonly h2PositiveDayFraction: number | null;
	readonly subsidyShare: number | null;
	readonly subsidyFlagged: boolean | null;
}

export interface CharterVerdict {
	readonly passed: boolean;
	readonly reasons: readonly string[];
	readonly score: number;
	readonly confidence: number;
}

export interface PnlCurveSummary {
	readonly metrics: PnlCurveMetrics;
	readonly sparkline12: string;
	readonly verdict: CharterVerdict;
	readonly computedAt: string;
}

const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const SPARK_CELLS = 12;

const HARD_FILTERS = {
	monthsActive: 3,
	daysSinceLastTrade: 7,
	totalPnl: 10_000,
	maxDdPctOfPeak: 0.25,
} as const;

const SECONDS_PER_YEAR = 365 * 86_400;

function isFiniteNumber(x: unknown): x is number {
	return typeof x === "number" && Number.isFinite(x);
}

function classifyPnlTier(totalPnl: number): PnlTier {
	if (totalPnl < 10_000) return "<$10K";
	if (totalPnl < 100_000) return "$10K-$100K";
	if (totalPnl < 500_000) return "$100K-$500K";
	return "$500K+";
}

function sanitize(points: readonly PnlCurvePoint[]): PnlCurvePoint[] {
	const seen = new Map<number, PnlCurvePoint>();
	for (const pt of points) {
		if (!pt) continue;
		if (!isFiniteNumber(pt.t) || !isFiniteNumber(pt.p)) continue;
		seen.set(pt.t, {
			t: pt.t,
			p: pt.p,
			...(isFiniteNumber(pt.tradePnl) ? { tradePnl: pt.tradePnl } : {}),
			...(isFiniteNumber(pt.positionPnl)
				? { positionPnl: pt.positionPnl }
				: {}),
			...(isFiniteNumber(pt.economicPnl)
				? { economicPnl: pt.economicPnl }
				: {}),
			...(isFiniteNumber(pt.walletIncome)
				? { walletIncome: pt.walletIncome }
				: {}),
			...(isFiniteNumber(pt.feesPaid) ? { feesPaid: pt.feesPaid } : {}),
		});
	}
	return [...seen.values()].sort((a, b) => a.t - b.t);
}

interface SelectedPoint {
	readonly t: number;
	readonly v: number;
}

/** Prefer net-of-fee ex-subsidy `positionPnl` iff every sanitized point carries it. */
function selectActiveSeries(points: readonly PnlCurvePoint[]): SelectedPoint[] {
	const usePositionPnl =
		points.length > 0 && points.every((pt) => isFiniteNumber(pt.positionPnl));
	return points.map((pt) => ({
		t: pt.t,
		v: usePositionPnl && isFiniteNumber(pt.positionPnl) ? pt.positionPnl : pt.p,
	}));
}

function computeSubsidy(lastPoint: PnlCurvePoint | undefined): {
	subsidyShare: number | null;
	subsidyFlagged: boolean | null;
} {
	if (
		!lastPoint ||
		!isFiniteNumber(lastPoint.walletIncome) ||
		!isFiniteNumber(lastPoint.economicPnl) ||
		lastPoint.economicPnl <= 0
	) {
		return { subsidyShare: null, subsidyFlagged: null };
	}
	const share = lastPoint.walletIncome / lastPoint.economicPnl;
	if (!Number.isFinite(share)) {
		return { subsidyShare: null, subsidyFlagged: null };
	}
	return {
		subsidyShare: share,
		subsidyFlagged: share >= 0.5,
	};
}

export function computeMetrics(
	rawPoints: readonly PnlCurvePoint[],
	now: number = Math.floor(Date.now() / 1000),
): PnlCurveMetrics {
	const points = sanitize(rawPoints);
	const series = selectActiveSeries(points);
	const n = series.length;

	const single = series[0];
	if (n < 2) {
		const singlePnl = single?.v ?? 0;
		const subsidy = computeSubsidy(points[n - 1]);
		return {
			n,
			monthsActive: 0,
			totalPnl: singlePnl,
			peakPnl: singlePnl,
			maxDdUsd: 0,
			maxDdPctOfPeak: 0,
			slope: 0,
			slopeR2: 0,
			slopeSign: 0,
			daysSinceLastChange: 0,
			longestUpStreak: 0,
			dailyPositiveFraction: 0,
			degenerate: true,
			pnlTier: classifyPnlTier(singlePnl),
			h1Pnl: null,
			h2Pnl: null,
			h2Sharpe: null,
			h2PositiveDayFraction: null,
			subsidyShare: subsidy.subsidyShare,
			subsidyFlagged: subsidy.subsidyFlagged,
		};
	}

	const first = series[0];
	const last = series[n - 1];
	if (!first || !last) {
		return computeMetrics([], now);
	}
	const totalPnl = last.v;
	const monthsActive = (last.t - first.t) / (86_400 * 30);

	let peak = -Infinity;
	let maxDd = 0;
	let peakAtMaxDd = 0;
	for (const pt of series) {
		if (pt.v > peak) peak = pt.v;
		const dd = peak - pt.v;
		if (dd > maxDd) {
			maxDd = dd;
			peakAtMaxDd = peak;
		}
	}
	const maxDdPctOfPeak = peakAtMaxDd > 0 ? maxDd / peakAtMaxDd : 0;

	let sumX = 0;
	let sumY = 0;
	for (const pt of series) {
		sumX += pt.t;
		sumY += pt.v;
	}
	const meanX = sumX / n;
	const meanY = sumY / n;
	let ssXY = 0;
	let ssXX = 0;
	let ssYY = 0;
	for (const pt of series) {
		const dx = pt.t - meanX;
		const dy = pt.v - meanY;
		ssXY += dx * dy;
		ssXX += dx * dx;
		ssYY += dy * dy;
	}

	const degenerate = !(ssXX > 0 && ssYY > 0);
	const slope = ssXX > 0 ? ssXY / ssXX : 0;
	const slopeR2 = degenerate ? 0 : (ssXY * ssXY) / (ssXX * ssYY);
	const slopeSign: 1 | -1 | 0 = degenerate
		? 0
		: slope > 0
			? 1
			: slope < 0
				? -1
				: 0;

	const referenceNow = Math.max(now, last.t);
	let lastChangeT = last.t;
	for (let i = n - 1; i > 0; i--) {
		const cur = series[i];
		const prev = series[i - 1];
		if (cur && prev && cur.v !== prev.v) {
			lastChangeT = cur.t;
			break;
		}
	}
	const daysSinceLastChange = (referenceNow - lastChangeT) / 86_400;

	let streak = 0;
	let maxStreak = 0;
	let posSteps = 0;
	let nonZeroSteps = 0;
	for (let i = 1; i < n; i++) {
		const cur = series[i];
		const prev = series[i - 1];
		if (!cur || !prev) continue;
		const d = cur.v - prev.v;
		if (d > 0) {
			streak++;
			maxStreak = Math.max(maxStreak, streak);
			posSteps++;
			nonZeroSteps++;
		} else if (d < 0) {
			streak = 0;
			nonZeroSteps++;
		} else {
			streak = 0;
		}
	}
	const dailyPositiveFraction = nonZeroSteps > 0 ? posSteps / nonZeroSteps : 0;

	// Chronological 50/50 OOS split by timestamp midpoint with boundary point shared.
	const midT = (first.t + last.t) / 2;
	const h1 = series.filter((pt) => pt.t <= midT);
	const h1Last = h1[h1.length - 1];
	const h2 = h1Last ? series.filter((pt) => pt.t >= h1Last.t) : series;

	const h1First = h1[0];
	const h1Pnl =
		h1.length >= 2 && h1First && h1Last ? h1Last.v - h1First.v : null;
	const h2First = h2[0];
	const h2Last = h2[h2.length - 1];
	const h2Pnl =
		h2.length >= 2 && h2First && h2Last ? h2Last.v - h2First.v : null;

	let h2PositiveDayFraction: number | null = null;
	if (h2.length >= 2) {
		let h2PosSteps = 0;
		let h2NonZeroSteps = 0;
		for (let i = 1; i < h2.length; i++) {
			const cur = h2[i];
			const prev = h2[i - 1];
			if (!cur || !prev) continue;
			const d = cur.v - prev.v;
			if (d > 0) {
				h2PosSteps++;
				h2NonZeroSteps++;
			} else if (d < 0) {
				h2NonZeroSteps++;
			}
		}
		if (h2NonZeroSteps > 0) {
			h2PositiveDayFraction = h2PosSteps / h2NonZeroSteps;
		}
	}

	let h2Sharpe: number | null = null;
	if (n >= 4 && h1.length >= 2 && h2.length >= 3) {
		const increments: number[] = [];
		const deltas: number[] = [];
		for (let i = 1; i < h2.length; i++) {
			const cur = h2[i];
			const prev = h2[i - 1];
			if (!cur || !prev) continue;
			increments.push(cur.v - prev.v);
			const dt = cur.t - prev.t;
			if (dt > 0) deltas.push(dt);
		}
		const m = increments.length;
		if (m >= 2 && deltas.length > 0) {
			const mean = increments.reduce((acc, d) => acc + d, 0) / m;
			const variance =
				increments.reduce((acc, d) => acc + (d - mean) ** 2, 0) / (m - 1);
			const std = Math.sqrt(variance);
			const sortedDeltas = [...deltas].sort((a, b) => a - b);
			const mid = Math.floor(sortedDeltas.length / 2);
			const medianDtSec =
				sortedDeltas.length % 2 === 1
					? sortedDeltas[mid]
					: ((sortedDeltas[mid - 1] ?? 0) + (sortedDeltas[mid] ?? 0)) / 2;
			// Guard both exact zero variance and IEEE 754 rounding noise on constant
			// non-zero increments (e.g. `100_000 * i / 9` yields |mean|/std ~ 1e16).
			const hasVariance =
				std > 0 && (mean === 0 || std > 1e-12 * Math.abs(mean));
			if (hasVariance && medianDtSec !== undefined && medianDtSec > 0) {
				const candidate =
					(mean / std) * Math.sqrt(SECONDS_PER_YEAR / medianDtSec);
				h2Sharpe = Number.isFinite(candidate) ? candidate : null;
			}
		}
	}

	const subsidy = computeSubsidy(points[n - 1]);

	return {
		n,
		monthsActive,
		totalPnl,
		peakPnl: peak === -Infinity ? 0 : peak,
		maxDdUsd: maxDd,
		maxDdPctOfPeak,
		slope,
		slopeR2,
		slopeSign,
		daysSinceLastChange: Math.max(0, daysSinceLastChange),
		longestUpStreak: maxStreak,
		dailyPositiveFraction,
		degenerate,
		pnlTier: classifyPnlTier(totalPnl),
		h1Pnl,
		h2Pnl,
		h2Sharpe,
		h2PositiveDayFraction,
		subsidyShare: subsidy.subsidyShare,
		subsidyFlagged: subsidy.subsidyFlagged,
	};
}

export function buildSparkline(rawPoints: readonly PnlCurvePoint[]): string {
	const points = selectActiveSeries(sanitize(rawPoints));
	if (points.length < 2) return "";
	const first = points[0];
	const last = points[points.length - 1];
	if (!first || !last) return "";
	const span = last.t - first.t;
	if (span <= 0) return "";

	const binMedians: number[] = [];
	for (let i = 0; i < SPARK_CELLS; i++) {
		const tStart = first.t + (span * i) / SPARK_CELLS;
		const tEnd = first.t + (span * (i + 1)) / SPARK_CELLS;
		const inBin = points.filter(
			(pt, idx) =>
				pt.t >= tStart &&
				(pt.t < tEnd || (idx === points.length - 1 && i === SPARK_CELLS - 1)),
		);
		const median =
			inBin.length > 0
				? inBin.map((pt) => pt.v).sort((a, b) => a - b)[
						Math.floor(inBin.length / 2)
					]
				: undefined;
		if (median !== undefined) {
			binMedians.push(median);
		} else {
			const lastSeen = binMedians[binMedians.length - 1];
			binMedians.push(lastSeen ?? first.v);
		}
	}

	const minP = Math.min(...binMedians);
	const maxP = Math.max(...binMedians);
	const range = maxP - minP;
	if (range === 0) return SPARK_BLOCKS[3].repeat(SPARK_CELLS);
	return binMedians
		.map((v) => {
			const norm = (v - minP) / range;
			const idx = Math.min(
				SPARK_BLOCKS.length - 1,
				Math.floor(norm * SPARK_BLOCKS.length),
			);
			return SPARK_BLOCKS[idx];
		})
		.join("");
}

export function deriveVerdict(metrics: PnlCurveMetrics): CharterVerdict {
	const reasons: string[] = [];
	if (metrics.degenerate) reasons.push("degenerate-curve");
	if (metrics.monthsActive < HARD_FILTERS.monthsActive) {
		reasons.push(
			`monthsActive=${metrics.monthsActive.toFixed(1)} < ${HARD_FILTERS.monthsActive}`,
		);
	}
	if (metrics.daysSinceLastChange > HARD_FILTERS.daysSinceLastTrade) {
		reasons.push(
			`daysSinceLastChange=${metrics.daysSinceLastChange.toFixed(1)} > ${HARD_FILTERS.daysSinceLastTrade}`,
		);
	}
	if (metrics.totalPnl < HARD_FILTERS.totalPnl) {
		reasons.push(
			`totalPnl=${Math.round(metrics.totalPnl)} < ${HARD_FILTERS.totalPnl}`,
		);
	}
	if (metrics.maxDdPctOfPeak > HARD_FILTERS.maxDdPctOfPeak) {
		reasons.push(
			`maxDdPctOfPeak=${(metrics.maxDdPctOfPeak * 100).toFixed(1)}% > ${HARD_FILTERS.maxDdPctOfPeak * 100}%`,
		);
	}
	if (metrics.slopeSign <= 0) reasons.push("slope-not-positive");

	const curveQuality = Math.max(0, metrics.slopeSign * metrics.slopeR2);
	const magnitudeFactor =
		metrics.totalPnl > 0 ? Math.sqrt(metrics.totalPnl / 1_000_000) : 0;
	const livenessFactor =
		metrics.daysSinceLastChange < 1
			? 1
			: Math.max(0, 1 - metrics.daysSinceLastChange / 14);
	const score = curveQuality * magnitudeFactor * livenessFactor;
	const confidence = Math.min(1, metrics.monthsActive / 12);

	return { passed: reasons.length === 0, reasons, score, confidence };
}

export function summarize(
	rawPoints: readonly PnlCurvePoint[],
	now: number = Math.floor(Date.now() / 1000),
): PnlCurveSummary {
	const metrics = computeMetrics(rawPoints, now);
	return {
		metrics,
		sparkline12: buildSparkline(rawPoints),
		verdict: deriveVerdict(metrics),
		computedAt: new Date(now * 1000).toISOString(),
	};
}
