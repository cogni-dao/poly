// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `app/src/features/backtest/quant-metrics.ts` (`task.1791071450`):
 *   - Risk-adjusted metrics (Sharpe, DSR, Sortino, Max Drawdown, Calmar, Profit Factor)
 *   - Dimensionless event-return quarter-Kelly advisory cap vs fail-closed null
 *   - 5-term markout cents summary (x100) + fail-closed null on incomplete/unsettled fills
 *   - CSCV PBO parity & tie convention
 *   - Chronological (`settled_at_ms`) vs `event_key` ordering + determinism
 *   - Pure sandbox bundler safety (zero `node:*`, zero `zod`, zero `contract`, relative-only)
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	calmarRatio,
	computeCscvPbo,
	computeEventQuantMetrics,
	computeFiveTermMarkoutCentsSummary,
	deflatedSharpeRatio,
	maxDrawdownUsdc,
	profitFactor,
	quarterKellyFraction,
	sharpePerEvent,
	sortinoPerEvent,
} from "@/features/backtest/quant-metrics";

const QUANT_METRICS_PATH = path.resolve(
	__dirname,
	"../../../../src/features/backtest/quant-metrics.ts",
);

describe("quant-metrics purity and import hygiene", () => {
	it("uses zero node:*, zero zod, zero contract, and zero bare/alias imports", () => {
		const raw = readFileSync(QUANT_METRICS_PATH, "utf8");
		const code = raw
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/\/\/[^\n]*/g, "");
		const importMatches = [
			...code.matchAll(
				/(?:import|export)\s+(?:type\s+)?[\s\S]*?from\s+["']([^"']+)["']/g,
			),
			...code.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g),
		].map((m) => m[1] ?? "");
		expect(importMatches).toEqual([]);
		expect(code).not.toMatch(/\bnode:/);
		expect(code).not.toMatch(/\bzod\b/);
		expect(code).not.toMatch(/contract\.ts|from\s+["']\.\/contract["']/);
	});
});

describe("deflatedSharpeRatio and computeCscvPbo", () => {
	it("returns all-null DSR on sd <= 1e-12, short samples, non-finite, or bad trials", () => {
		const allNull = {
			dsr: null,
			sr: null,
			sr0: null,
			skew: null,
			kurt: null,
		};
		expect(deflatedSharpeRatio([1, 1, 1, 1, 1], 1)).toEqual(allNull);
		expect(deflatedSharpeRatio([-2, -2, -2, -2, -2], 5)).toEqual(allNull);
		expect(deflatedSharpeRatio([1, 2, 3, 4], 1)).toEqual(allNull);
		expect(deflatedSharpeRatio([1, 2, 3, 4, 5], 0)).toEqual(allNull);
		expect(deflatedSharpeRatio([1, 2, 3, 4, 5], 1.5)).toEqual(allNull);
		expect(deflatedSharpeRatio([1, 2, 3, 4, 5], Number.NaN)).toEqual(allNull);
		expect(deflatedSharpeRatio([1, Number.NaN, 3, 4, 5], 2)).toEqual(allNull);
	});

	it("handles binary-skewed event returns and penalizes higher trial counts", () => {
		const binarySkewed = Array.from({ length: 40 }, (_, i) =>
			i % 8 === 0 ? -4 : 1,
		);
		const d1 = deflatedSharpeRatio(binarySkewed, 1);
		const d20 = deflatedSharpeRatio(binarySkewed, 20);
		expect(d1.dsr).not.toBeNull();
		expect(d1.skew).not.toBeNull();
		expect((d1.skew ?? 0) < 0).toBe(true);
		expect((d20.sr0 ?? 0) > (d1.sr0 ?? 0)).toBe(true);
		expect((d20.dsr ?? 1) < (d1.dsr ?? 0)).toBe(true);
	});

	it("computes CSCV PBO deterministically with P(lambda <= 0) tie convention", () => {
		const good = Array.from({ length: 16 }, () => 1);
		const bad = Array.from({ length: 16 }, () => -1);
		expect(computeCscvPbo([good, bad], 8)).toMatchObject({
			pbo: 0,
			nBlocks: 8,
			nCombos: 70,
			nStrategies: 2,
		});
		expect(computeCscvPbo([good, good], 8).pbo).toBe(1);
		expect(
			computeCscvPbo([good.slice(0, 7), bad.slice(0, 7)], 8).pbo,
		).toBeNull();
	});
});

describe("risk-adjusted ratios and dimensionless quarter-Kelly", () => {
	it("computes Sharpe, Sortino, Max Drawdown (>= 0), Calmar, and Profit Factor", () => {
		const series = [2, -1, -2, 4, 1, -0.5, 3];
		expect(sharpePerEvent(series)).not.toBeNull();
		expect(sortinoPerEvent(series)).not.toBeNull();
		expect(sortinoPerEvent([1, 2, 3, 4, -1])).toBeNull(); // < 2 negatives
		expect(maxDrawdownUsdc(series)).toBe(3);
		expect(maxDrawdownUsdc([1, 2, 3])).toBe(0);
		expect(maxDrawdownUsdc([])).toBeNull();
		expect(calmarRatio(series)).toBeCloseTo(6.5 / 3, 4);
		expect(calmarRatio([1, 2, 3, 4, 5])).toBeNull();
		expect(profitFactor(series)).toBeCloseTo(10 / 3.5, 4);
		expect(profitFactor([1, 2, 3])).toBeNull();
		expect(sharpePerEvent([5, 5, 5, 5, 5])).toBeNull();
	});

	it("computes quarterKellyFraction on dimensionless returns and fails closed without costUsdc", () => {
		const base = [
			{ netUsdc: 2, costUsdc: 10 },
			{ netUsdc: -1, costUsdc: 10 },
			{ netUsdc: 3, costUsdc: 10 },
			{ netUsdc: -0.5, costUsdc: 10 },
			{ netUsdc: 1.5, costUsdc: 10 },
		];
		const scaled = base.map((e) => ({
			netUsdc: e.netUsdc * 100,
			costUsdc: e.costUsdc * 100,
		}));
		const q1 = quarterKellyFraction(base);
		const q2 = quarterKellyFraction(scaled);
		expect(q1).not.toBeNull();
		expect(q1).toBe(q2);
		expect((q1 ?? 1) <= 0.25 && (q1 ?? -1) >= 0).toBe(true);

		expect(
			quarterKellyFraction(
				base.map((e) => ({ netUsdc: -e.netUsdc, costUsdc: e.costUsdc })),
			),
		).toBe(0);
		expect(
			quarterKellyFraction([
				...base.slice(0, 4),
				{ netUsdc: 1, costUsdc: null },
			]),
		).toBeNull();
		expect(
			quarterKellyFraction([...base.slice(0, 4), { netUsdc: 1, costUsdc: 0 }]),
		).toBeNull();
		expect(quarterKellyFraction(base.slice(0, 4))).toBeNull();
	});
});

describe("fiveTermMarkoutCentsSummary and computeEventQuantMetrics", () => {
	it("converts 5-term markout to cents (x100) and fails closed on missing/unsettled inputs", () => {
		const good = {
			side: 1 as const,
			midAtDecision: 0.5,
			fillPrice: 0.49,
			midAt60s: 0.51,
			settlementOutcome: 1 as const,
			feePerShare: 0.002,
			incentivesPerShare: 0.001,
		};
		const s = computeFiveTermMarkoutCentsSummary([good]);
		expect(s).not.toBeNull();
		expect(s?.n).toBe(1);
		expect(s?.t1HalfSpreadCents).toBeCloseTo(1, 4);
		expect(s?.t2IncentivesCents).toBeCloseTo(0.1, 4);
		expect(s?.t3InstantToxicityCents).toBeCloseTo(1, 4);
		expect(s?.t4MacroDriftCents).toBeCloseTo(49, 4);
		expect(s?.t5FeesSlipCents).toBeCloseTo(-0.2, 4);
		expect(s?.m60Cents).toBeCloseTo(2, 4);
		expect(s?.netPerShareCents).toBeCloseTo(50.9, 4);
		expect(s?.maxIdentityErrorCents).toBeLessThanOrEqual(1e-7);

		expect(computeFiveTermMarkoutCentsSummary([])).toBeNull();
		expect(
			computeFiveTermMarkoutCentsSummary([{ ...good, side: null }]),
		).toBeNull();
		expect(
			computeFiveTermMarkoutCentsSummary([{ ...good, midAtDecision: null }]),
		).toBeNull();
		expect(
			computeFiveTermMarkoutCentsSummary([{ ...good, midAt60s: null }]),
		).toBeNull();
		expect(
			computeFiveTermMarkoutCentsSummary([{ ...good, feePerShare: null }]),
		).toBeNull();
		expect(
			computeFiveTermMarkoutCentsSummary([
				{ ...good, settlementOutcome: null },
			]),
		).toBeNull();
	});

	it("orders chronologically when all events carry settledAtMs and falls back to event_key otherwise", () => {
		const events = [
			{ eventKey: "z-early", netUsdc: -5, costUsdc: 20, settledAtMs: 100 },
			{ eventKey: "a-late", netUsdc: 10, costUsdc: 20, settledAtMs: 200 },
			{ eventKey: "m-mid", netUsdc: -1, costUsdc: 20, settledAtMs: 150 },
			{ eventKey: "b-end", netUsdc: 3, costUsdc: 20, settledAtMs: 300 },
			{ eventKey: "c-last", netUsdc: 2, costUsdc: 20, settledAtMs: 400 },
		];
		const r1 = computeEventQuantMetrics({ events, trialCount: 2 });
		const r2 = computeEventQuantMetrics({
			events: [...events].reverse(),
			trialCount: 2,
		});
		expect(r1).toEqual(r2);
		expect(r1.orderUsed).toBe("settled_at_ms");
		// Chronological: -5, -1, +10, +3, +2 -> max drawdown is 6.
		expect(r1.maxDrawdownUsdc).toBe(6);

		const untimed = events.map(({ settledAtMs: _t, ...rest }) => rest);
		const r3 = computeEventQuantMetrics({ events: untimed, trialCount: 2 });
		expect(r3.orderUsed).toBe("event_key");
	});
});
