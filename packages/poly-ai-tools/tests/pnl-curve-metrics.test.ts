// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-ai-tools/tests/pnl-curve-metrics`
 * Purpose: Unit tests for the poly-internal pnl-curve-metrics reducer that powers `core__poly_data_user_pnl_summary`. Covers numerical robustness gaps surfaced by the chr.poly-wallet-research 50-fresh subagent screen.
 * Scope: Pure-function tests. Does not touch network, filesystem, or any capability.
 * Invariants: NUMERICAL_ROBUSTNESS, PURE.
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/work/charters/POLY_WALLET_RESEARCH.md
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
	buildSparkline,
	computeMetrics,
	deriveVerdict,
	type PnlCurvePoint,
	summarize,
} from "../src/analysis/pnl-curve-metrics";

const NOW = 1777492800; // 2026-04-28T20:00:00Z
const DAY = 86_400;

function smoothUp(months: number, peak: number, n = 100): PnlCurvePoint[] {
	const arr: PnlCurvePoint[] = [];
	const span = months * 30 * DAY;
	for (let i = 0; i < n; i++) {
		arr.push({
			t: NOW - span + (span * i) / (n - 1),
			p: (peak * i) / (n - 1),
		});
	}
	return arr;
}

describe("pnl-curve-metrics — numerical robustness", () => {
	it("empty input → degenerate, all zeros, no throw", () => {
		const m = computeMetrics([]);
		expect(m.degenerate).toBe(true);
		expect(m.totalPnl).toBe(0);
		expect(m.slopeR2).toBe(0);
		expect(Number.isFinite(m.maxDdPctOfPeak)).toBe(true);
	});

	it("NaN / Infinity in input → silently dropped", () => {
		const dirty = [
			{ t: NOW - 3 * DAY, p: 0 },
			{ t: NOW - 2 * DAY, p: Number.NaN },
			{ t: NOW - 1 * DAY, p: Number.POSITIVE_INFINITY },
			{ t: NOW, p: 1000 },
		] as PnlCurvePoint[];
		expect(computeMetrics(dirty).n).toBe(2);
	});

	it("constant series → degenerate, slopeSign=0", () => {
		const flat = Array.from({ length: 50 }, (_, i) => ({
			t: NOW - (50 - i) * DAY,
			p: 1000,
		}));
		const m = computeMetrics(flat);
		expect(m.degenerate).toBe(true);
		expect(m.slopeSign).toBe(0);
	});
});

describe("pnl-curve-metrics — known-good shape", () => {
	it("smooth uptrend over 9 months → swisstony-like profile", () => {
		const m = computeMetrics(smoothUp(9, 6_500_000), NOW);
		expect(m.slopeSign).toBe(1);
		expect(m.slopeR2).toBeGreaterThan(0.99);
		expect(m.totalPnl).toBeCloseTo(6_500_000, 0);
		expect(m.maxDdPctOfPeak).toBe(0);
	});
});

describe("buildSparkline", () => {
	it("smooth uptrend → ascending blocks ending in █", () => {
		const spark = buildSparkline(smoothUp(9, 6_500_000));
		expect(spark.length).toBe(12);
		expect(spark[spark.length - 1]).toBe("█");
	});

	it("self-normalizes — $7M and $100k same shape look identical", () => {
		expect(buildSparkline(smoothUp(9, 7_000_000))).toBe(
			buildSparkline(smoothUp(9, 100_000)),
		);
	});

	it("degenerate input → empty string", () => {
		expect(buildSparkline([])).toBe("");
	});
});

describe("deriveVerdict — charter hard filters", () => {
	it("smooth-uptrend + $6.5M + 9mo → passes in $500K+ tier", () => {
		const m = computeMetrics(smoothUp(9, 6_500_000), NOW);
		const v = deriveVerdict(m);
		expect(m.pnlTier).toBe("$500K+");
		expect(v.passed).toBe(true);
		expect(v.score).toBeGreaterThan(2);
	});

	it("$499K smooth uptrend → passes in $100K-$500K tier (no $500K hard floor)", () => {
		const m = computeMetrics(smoothUp(9, 499_000), NOW);
		const v = deriveVerdict(m);
		expect(m.pnlTier).toBe("$100K-$500K");
		expect(v.passed).toBe(true);
	});

	it("tier boundaries map accurately across <$10K, $10K-$100K, $100K-$500K, $500K+", () => {
		expect(computeMetrics(smoothUp(9, 9_999), NOW).pnlTier).toBe("<$10K");
		expect(computeMetrics(smoothUp(9, 10_000), NOW).pnlTier).toBe("$10K-$100K");
		expect(computeMetrics(smoothUp(9, 99_999), NOW).pnlTier).toBe("$10K-$100K");
		expect(computeMetrics(smoothUp(9, 100_000), NOW).pnlTier).toBe(
			"$100K-$500K",
		);
		expect(computeMetrics(smoothUp(9, 499_999), NOW).pnlTier).toBe(
			"$100K-$500K",
		);
		expect(computeMetrics(smoothUp(9, 500_000), NOW).pnlTier).toBe("$500K+");
	});

	it("PnL under $10k → fails on totalPnl in <$10K tier", () => {
		const m = computeMetrics(smoothUp(9, 9_999), NOW);
		const v = deriveVerdict(m);
		expect(m.pnlTier).toBe("<$10K");
		expect(v.passed).toBe(false);
		expect(v.reasons.some((r) => r.includes("totalPnl"))).toBe(true);
	});

	it("2-month wallet → fails on H1", () => {
		const v = deriveVerdict(computeMetrics(smoothUp(2, 1_000_000), NOW));
		expect(v.passed).toBe(false);
		expect(v.reasons.some((r) => r.includes("monthsActive"))).toBe(true);
	});

	it("degenerate → fails", () => {
		const v = deriveVerdict(computeMetrics([]));
		expect(v.passed).toBe(false);
		expect(v.score).toBe(0);
	});
});

describe("pnl-curve-metrics — active series selection", () => {
	it("uses positionPnl iff every sanitized point carries finite positionPnl, for both metrics and sparkline", () => {
		const n = 20;
		const span = 6 * 30 * DAY;
		const points: PnlCurvePoint[] = Array.from({ length: n }, (_, i) => ({
			t: NOW - span + Math.floor((span * i) / (n - 1)),
			p: 500_000 - i * 10_000,
			positionPnl: i * 10_000,
		}));
		const m = computeMetrics(points, NOW);
		expect(m.totalPnl).toBe((n - 1) * 10_000);
		expect(m.slopeSign).toBe(1);
		expect(m.pnlTier).toBe("$100K-$500K");
		// Sparkline reflects rising positionPnl rather than falling p.
		expect(buildSparkline(points)).toBe(
			buildSparkline(
				points.map((pt) => ({ t: pt.t, p: pt.positionPnl ?? pt.p })),
			),
		);
	});

	it("falls back to p when any sanitized point lacks finite positionPnl", () => {
		const points: PnlCurvePoint[] = [
			{ t: NOW - 10 * DAY, p: 0, positionPnl: 0 },
			{ t: NOW - 5 * DAY, p: 15_000, positionPnl: Number.NaN },
			{ t: NOW, p: 30_000, positionPnl: 1_000 },
		];
		const m = computeMetrics(points, NOW);
		expect(m.totalPnl).toBe(30_000);
		expect(buildSparkline(points)).toBe(
			buildSparkline(points.map((pt) => ({ t: pt.t, p: pt.p }))),
		);
	});
});

describe("pnl-curve-metrics — chronological 50/50 OOS split and subsidy flags", () => {
	it("shares the midpoint boundary point so h1Pnl + h2Pnl === last.v - first.v", () => {
		const points: PnlCurvePoint[] = [
			{ t: NOW - 100 * DAY, p: 100 },
			{ t: NOW - 75 * DAY, p: 400 },
			{ t: NOW - 50 * DAY, p: 1_000 },
			{ t: NOW - 30 * DAY, p: 1_400 },
			{ t: NOW - 15 * DAY, p: 1_200 },
			{ t: NOW, p: 1_900 },
		];
		const m = computeMetrics(points, NOW);
		expect(m.h1Pnl).toBe(900);
		expect(m.h2Pnl).toBe(900);
		expect((m.h1Pnl ?? 0) + (m.h2Pnl ?? 0)).toBe(1_800);
		// H2 increments: +400, -200, +700 (m = 3, mean = 300, ddof = 1)
		const mean = (400 - 200 + 700) / 3;
		const variance =
			((400 - mean) ** 2 + (-200 - mean) ** 2 + (700 - mean) ** 2) / 2;
		// H2 deltas: 20d, 15d, 15d -> sorted [15d, 15d, 20d] -> medianDtSec = 15d
		const expectedSharpe =
			(mean / Math.sqrt(variance)) * Math.sqrt((365 * DAY) / (15 * DAY));
		expect(m.h2Sharpe).toBeCloseTo(expectedSharpe, 10);
		expect(m.h2PositiveDayFraction).toBeCloseTo(2 / 3, 10);
	});

	it("handles clustered h2.length === 2 edge case with non-null h2Pnl and null h2Sharpe", () => {
		const points: PnlCurvePoint[] = [
			{ t: NOW - 100 * DAY, p: 0 },
			{ t: NOW - 90 * DAY, p: 100 },
			{ t: NOW - 80 * DAY, p: 300 },
			{ t: NOW - 70 * DAY, p: 600 },
			{ t: NOW, p: 1_000 },
		];
		const m = computeMetrics(points, NOW);
		expect(m.h1Pnl).toBe(600);
		expect(m.h2Pnl).toBe(400);
		expect(m.h2Sharpe).toBeNull();
		expect(m.h2PositiveDayFraction).toBe(1);
	});

	it("returns null h2Sharpe and h2PositiveDayFraction for zero-variance H2", () => {
		const points: PnlCurvePoint[] = [
			{ t: NOW - 100 * DAY, p: 0 },
			{ t: NOW - 75 * DAY, p: 200 },
			{ t: NOW - 50 * DAY, p: 500 },
			{ t: NOW - 25 * DAY, p: 500 },
			{ t: NOW, p: 500 },
		];
		const m = computeMetrics(points, NOW);
		expect(m.h2Pnl).toBe(0);
		expect(m.h2Sharpe).toBeNull();
		expect(m.h2PositiveDayFraction).toBeNull();
	});

	it("returns null h2Sharpe for zero-variance non-zero constant-step H2 increments", () => {
		// Exact integer increments (std === 0).
		const exact = computeMetrics(smoothUp(9, 90_000, 10), NOW);
		expect(exact.h2Sharpe).toBeNull();
		expect(exact.h2PositiveDayFraction).toBe(1);

		// Repeating-fraction increments (IEEE 754 rounding noise ~1e-16 relative).
		const noisy = computeMetrics(smoothUp(9, 100_000, 10), NOW);
		expect(noisy.h2Sharpe).toBeNull();
		expect(noisy.h2PositiveDayFraction).toBe(1);
	});

	it("skips zero increments when computing h2PositiveDayFraction", () => {
		const points: PnlCurvePoint[] = [
			{ t: NOW - 100 * DAY, p: 0 },
			{ t: NOW - 75 * DAY, p: 100 },
			{ t: NOW - 50 * DAY, p: 200 },
			{ t: NOW - 30 * DAY, p: 200 },
			{ t: NOW - 15 * DAY, p: 300 },
			{ t: NOW, p: 250 },
		];
		const m = computeMetrics(points, NOW);
		expect(m.h2PositiveDayFraction).toBeCloseTo(0.5, 10);
	});

	it("allows un-capped subsidyShare > 1.0 and keeps subsidyFlagged informational only", () => {
		const base = smoothUp(9, 100_000, 10);
		const points: PnlCurvePoint[] = base.map((pt, idx) =>
			idx === base.length - 1
				? {
						...pt,
						positionPnl: -20_000,
						walletIncome: 150_000,
						economicPnl: 100_000,
					}
				: { ...pt, positionPnl: pt.p },
		);
		const m = computeMetrics(points, NOW);
		expect(m.subsidyShare).toBeCloseTo(1.5, 10);
		expect(m.subsidyFlagged).toBe(true);

		// Passing wallet with >=50% subsidy share still passes verdict.passed.
		const passingSubsidized = base.map((pt) => ({
			...pt,
			positionPnl: pt.p,
			walletIncome: 60_000,
			economicPnl: 100_000,
		}));
		const sm = computeMetrics(passingSubsidized, NOW);
		expect(sm.subsidyShare).toBeCloseTo(0.6, 10);
		expect(sm.subsidyFlagged).toBe(true);
		expect(deriveVerdict(sm).passed).toBe(true);
	});

	it("returns null (never 0) for subsidyShare and subsidyFlagged when economicPnl <= 0 or missing", () => {
		const zeroEcon: PnlCurvePoint[] = [
			{ t: NOW - 10 * DAY, p: 0, walletIncome: 50, economicPnl: 0 },
			{ t: NOW, p: 100, walletIncome: 50, economicPnl: 0 },
		];
		expect(computeMetrics(zeroEcon, NOW).subsidyShare).toBeNull();
		expect(computeMetrics(zeroEcon, NOW).subsidyFlagged).toBeNull();

		const negEcon: PnlCurvePoint[] = [
			{ t: NOW - 10 * DAY, p: 0, walletIncome: 50, economicPnl: -10 },
			{ t: NOW, p: 100, walletIncome: 50, economicPnl: -10 },
		];
		expect(computeMetrics(negEcon, NOW).subsidyShare).toBeNull();
		expect(computeMetrics(negEcon, NOW).subsidyFlagged).toBeNull();

		const missing: PnlCurvePoint[] = [
			{ t: NOW - 10 * DAY, p: 0 },
			{ t: NOW, p: 100 },
		];
		expect(computeMetrics(missing, NOW).subsidyShare).toBeNull();
		expect(computeMetrics(missing, NOW).subsidyFlagged).toBeNull();
	});
});

describe("summarize — full pipeline determinism", () => {
	it("same input + same now → identical output", () => {
		const points = smoothUp(6, 1_000_000);
		expect(summarize(points, NOW)).toEqual(summarize(points, NOW));
	});
});
