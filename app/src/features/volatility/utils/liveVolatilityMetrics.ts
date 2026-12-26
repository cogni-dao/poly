// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/utils/liveVolatilityMetrics`
 * Purpose: Pure client-side realized volatility recomputation mirroring frozen
 *   `volatility-ranker/v2` formulas (`Pin γ`, `BPV σ`, `Jump %`, `Eff. σ`,
 *   `Regime`) over merged series points plus raw live WebSocket ticks so the
 *   Hero Spotlight metric strip reacts in real time on short-horizon crypto
 *   and sports markets without waiting for 30s server snapshots.
 * Scope: Pure. Zero I/O, no clock reads, zero imports from other features
 *   (preserves `src/features/volatility/` hexagonal boundary). Mathematical
 *   parity against `computeVolatilityMetrics` is verified in unit tests.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071347
 * @public
 */

import type { PolyVolatilityMarket } from "@cogni/poly-node-contracts";
import type { CanvasProbabilityPoint } from "../components/LiveProbabilityCanvas";

const MIN_DELTA_CENTS = 0.25;
const TAU_FLOOR_MINUTES = 2.0;
const LIQ_FLOOR_FACTOR = 0.65;
const LIQ_SCALE_FACTOR = 0.35;
const LIQ_REFERENCE_USD = 100_000;
const QUIET_OSCILLATION_THRESHOLD = 0.4;
const JUMP_REGIME_THRESHOLD = 0.65;
const CHOP_REGIME_THRESHOLD = 0.35;
const COLD_FALLBACK_MAX_SPAN_MS = 60_000;

export interface LiveVolatilityBucketConfig {
	readonly bucketMs: number;
	readonly lookbackMs: number;
	readonly minSpanMs: number;
}

export interface ComputeLiveVolatilityMetricsInput {
	readonly serverMetrics: PolyVolatilityMarket["metrics"];
	readonly marketClass: PolyVolatilityMarket["marketClass"];
	readonly marketType: string;
	readonly endDateIso: string | null;
	readonly liveMid: number;
	readonly spreadCents: number | null;
	readonly liquidityUsd: number | null;
	readonly seriesPoints: readonly CanvasProbabilityPoint[];
	readonly liveTicks?: readonly CanvasProbabilityPoint[] | undefined;
	readonly liveQuoteUpdatedAtMs?: number | null | undefined;
	readonly nowMs: number;
	readonly bucketOverride?:
		| {
				readonly bucketMs: number;
				readonly lookbackMs: number;
				readonly minSpanMs?: number;
		  }
		| undefined;
}

export interface LiveVolatilityMetricsResult {
	readonly metrics: PolyVolatilityMarket["metrics"];
	readonly bucketSec: number;
	readonly windowMin: number;
	readonly isLiveRealized: boolean;
}

function round(value: number, places: number): number {
	const factor = 10 ** places;
	return Math.round(value * factor) / factor;
}

function clamp(value: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, value));
}

function computeLiquidityFactor(liquidityUsd: number): number {
	const safeLiq = Number.isFinite(liquidityUsd) ? Math.max(0, liquidityUsd) : 0;
	const refRatio = Math.max(1, LIQ_REFERENCE_USD / 1_000);
	const denom = Math.log10(1 + refRatio);
	const scaled =
		denom > 0 ? clamp(Math.log10(1 + safeLiq / 1_000) / denom, 0, 1) : 0;
	return round(LIQ_FLOOR_FACTOR + LIQ_SCALE_FACTOR * scaled, 4);
}

/**
 * Choose a short-horizon resampling bucket so 5m/15m crypto markets react
 * inside seconds while longer markets stay smooth without noise inflation.
 */
export function selectLiveVolatilityBucket(
	_marketClass: PolyVolatilityMarket["marketClass"],
	marketType: string,
): LiveVolatilityBucketConfig {
	if (marketType === "updown_5m") {
		return { bucketMs: 5_000, lookbackMs: 300_000, minSpanMs: 10_000 };
	}
	if (marketType === "updown_15m") {
		return { bucketMs: 5_000, lookbackMs: 600_000, minSpanMs: 10_000 };
	}
	return { bucketMs: 10_000, lookbackMs: 600_000, minSpanMs: 20_000 };
}

function isValidPoint(
	point: CanvasProbabilityPoint,
	minTs: number,
	maxTs: number,
): boolean {
	return (
		Number.isFinite(point.tsMs) &&
		Number.isFinite(point.mid) &&
		point.mid >= 0 &&
		point.mid <= 1 &&
		point.tsMs >= minTs &&
		point.tsMs <= maxTs
	);
}

function resamplePointsWithLiveOverlay(
	seriesPoints: readonly CanvasProbabilityPoint[],
	liveTicks: readonly CanvasProbabilityPoint[],
	liveQuotePoint: CanvasProbabilityPoint | null,
	nowMs: number,
	lookbackMs: number,
	bucketMs: number,
): CanvasProbabilityPoint[] {
	const minTs = nowMs - lookbackMs;
	const byBucket = new Map<number, CanvasProbabilityPoint>();

	// Pass 1: base merged series (Data-API history + server snapshots + trimmed ticks).
	for (const point of seriesPoints) {
		if (!isValidPoint(point, minTs, nowMs)) continue;
		const bucket = Math.floor(point.tsMs / bucketMs);
		const prev = byBucket.get(bucket);
		if (prev === undefined || point.tsMs >= prev.tsMs) {
			byBucket.set(bucket, point);
		}
	}

	// Pass 2: overlay raw live WS ticks so 30s server refreshes never erase
	// prior high-frequency buckets inside the active lookback window.
	const liveBuckets = new Map<number, CanvasProbabilityPoint>();
	for (const point of liveTicks) {
		if (!isValidPoint(point, minTs, nowMs)) continue;
		const bucket = Math.floor(point.tsMs / bucketMs);
		const prev = liveBuckets.get(bucket);
		if (prev === undefined || point.tsMs >= prev.tsMs) {
			liveBuckets.set(bucket, point);
		}
	}
	for (const [bucket, point] of liveBuckets) {
		byBucket.set(bucket, point);
	}

	// Pass 3: include latest live quote timestamp when it is the newest tick.
	if (liveQuotePoint && isValidPoint(liveQuotePoint, minTs, nowMs)) {
		const bucket = Math.floor(liveQuotePoint.tsMs / bucketMs);
		const prev = byBucket.get(bucket);
		if (prev === undefined || liveQuotePoint.tsMs >= prev.tsMs) {
			byBucket.set(bucket, liveQuotePoint);
		}
	}

	return [...byBucket.values()].sort((a, b) => a.tsMs - b.tsMs);
}

/**
 * Pure: recompute live Hero volatility metrics using textbook binary gamma,
 * bipower variation, and jump share formulas aligned with `volatility-ranker/v2`.
 */
export function computeLiveVolatilityMetrics(
	input: ComputeLiveVolatilityMetricsInput,
): LiveVolatilityMetricsResult {
	const baseBucket = selectLiveVolatilityBucket(
		input.marketClass,
		input.marketType,
	);
	const bucketMs = input.bucketOverride?.bucketMs ?? baseBucket.bucketMs;
	const lookbackMs = input.bucketOverride?.lookbackMs ?? baseBucket.lookbackMs;
	const minSpanMs = input.bucketOverride?.minSpanMs ?? baseBucket.minSpanMs;

	let liveTau = input.serverMetrics.estimatedMinutesRemaining;
	if (input.marketClass === "crypto_short" && input.endDateIso) {
		const endMs = Date.parse(input.endDateIso);
		if (Number.isFinite(endMs)) {
			liveTau = (endMs - input.nowMs) / 60_000;
		}
	}

	const p = clamp(Number.isFinite(input.liveMid) ? input.liveMid : 0.5, 0, 1);
	const tauEff = Math.max(
		Number.isFinite(liveTau) ? liveTau : TAU_FLOOR_MINUTES,
		TAU_FLOOR_MINUTES,
	);
	const impendingGammaRaw = 100 * Math.sqrt((p * (1 - p)) / tauEff);

	const liveQuotePoint =
		input.liveQuoteUpdatedAtMs !== null &&
		input.liveQuoteUpdatedAtMs !== undefined &&
		Number.isFinite(input.liveQuoteUpdatedAtMs)
			? { tsMs: input.liveQuoteUpdatedAtMs, mid: p }
			: null;

	const points = resamplePointsWithLiveOverlay(
		input.seriesPoints,
		input.liveTicks ?? [],
		liveQuotePoint,
		input.nowMs,
		lookbackMs,
		bucketMs,
	);

	const deltas: number[] = [];
	for (let i = 1; i < points.length; i++) {
		const prev = points[i - 1] as CanvasProbabilityPoint;
		const curr = points[i] as CanvasProbabilityPoint;
		const d = (curr.mid - prev.mid) * 100;
		if (Math.abs(d) >= MIN_DELTA_CENTS) {
			deltas.push(d);
		}
	}

	let rv = 0;
	let bv = 0;
	let totalAbsPath = 0;
	for (let i = 0; i < deltas.length; i++) {
		const d = deltas[i] as number;
		rv += d * d;
		totalAbsPath += Math.abs(d);
		if (i > 0) {
			const prev = deltas[i - 1] as number;
			bv += Math.abs(d) * Math.abs(prev);
		}
	}
	bv *= Math.PI / 2;

	const firstPoint = points[0];
	const lastPoint = points[points.length - 1];
	const wObsMs =
		firstPoint !== undefined &&
		lastPoint !== undefined &&
		lastPoint.tsMs > firstPoint.tsMs
			? lastPoint.tsMs - firstPoint.tsMs
			: 0;
	const wObsMin = wObsMs / 60_000;
	const hasEnoughSpan = wObsMs >= minSpanMs && wObsMin > 0;

	const liveOscillationBv =
		deltas.length >= 2 && hasEnoughSpan ? Math.sqrt(bv / wObsMin) : null;
	const liveJumpShare =
		deltas.length >= 2 && hasEnoughSpan && rv > 0
			? clamp((rv - bv) / rv, 0, 1)
			: null;
	const netMoveCents =
		firstPoint !== undefined && lastPoint !== undefined
			? Math.abs(lastPoint.mid - firstPoint.mid) * 100
			: 0;
	const liveReversalRatio =
		totalAbsPath > 0 ? clamp(1 - netMoveCents / totalAbsPath, 0, 1) : null;

	let effectiveOscillationBv: number | null;
	let effectiveJumpShare: number | null;
	let effectiveReversalRatio: number | null;
	let isLiveRealized = false;

	if (liveOscillationBv !== null) {
		effectiveOscillationBv = liveOscillationBv;
		effectiveJumpShare = liveJumpShare;
		effectiveReversalRatio = liveReversalRatio;
		isLiveRealized = true;
	} else if (
		wObsMs < COLD_FALLBACK_MAX_SPAN_MS &&
		input.serverMetrics.oscillationBv !== null
	) {
		effectiveOscillationBv = input.serverMetrics.oscillationBv;
		effectiveJumpShare = input.serverMetrics.jumpShare;
		effectiveReversalRatio = input.serverMetrics.reversalRatio;
	} else {
		effectiveOscillationBv = null;
		effectiveJumpShare = null;
		effectiveReversalRatio = liveReversalRatio;
	}

	const liquidityFactor =
		input.liquidityUsd !== null && Number.isFinite(input.liquidityUsd)
			? computeLiquidityFactor(input.liquidityUsd)
			: input.serverMetrics.liquidityFactor;
	const scoreRaw =
		impendingGammaRaw *
		(1 + Math.log(1 + (effectiveOscillationBv ?? 0))) *
		liquidityFactor;

	let regime: PolyVolatilityMarket["metrics"]["regime"];
	if (
		effectiveOscillationBv === null ||
		effectiveOscillationBv < QUIET_OSCILLATION_THRESHOLD
	) {
		regime = "quiet";
	} else if (
		effectiveJumpShare !== null &&
		effectiveJumpShare >= JUMP_REGIME_THRESHOLD
	) {
		regime = "jump";
	} else if (
		effectiveJumpShare !== null &&
		effectiveJumpShare <= CHOP_REGIME_THRESHOLD
	) {
		regime = "chop";
	} else {
		regime = "balanced";
	}

	return {
		metrics: {
			score: Number.isFinite(scoreRaw) ? round(scoreRaw, 4) : 0,
			impendingGamma: Number.isFinite(impendingGammaRaw)
				? round(impendingGammaRaw, 4)
				: 0,
			oscillationBv:
				effectiveOscillationBv !== null &&
				Number.isFinite(effectiveOscillationBv)
					? round(effectiveOscillationBv, 4)
					: null,
			reversalRatio:
				effectiveReversalRatio !== null &&
				Number.isFinite(effectiveReversalRatio)
					? round(effectiveReversalRatio, 3)
					: null,
			jumpShare:
				effectiveJumpShare !== null && Number.isFinite(effectiveJumpShare)
					? round(effectiveJumpShare, 3)
					: null,
			estimatedMinutesRemaining: round(liveTau, 1),
			spreadCents:
				input.spreadCents !== null && Number.isFinite(input.spreadCents)
					? round(input.spreadCents, 2)
					: null,
			liquidityFactor,
			regime,
		},
		bucketSec: Math.round(bucketMs / 1_000),
		windowMin: Math.round(lookbackMs / 60_000),
		isLiveRealized,
	};
}
