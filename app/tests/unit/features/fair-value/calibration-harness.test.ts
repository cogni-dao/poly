// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for proper-scoring OOS calibration harness (`calibration.ts`),
 * anti-false-kill scoped verdicts, and deterministic `evaluate-fair-value-models.ts`
 * fixture benchmark payload budget.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/quant-proof-checklist
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	assignChronologicalEventSplits,
	bonferroniTThreshold,
	type CalibrationObservation,
	computeBrierScore,
	computeBrierSkillScore,
	computeCalibrationBins,
	computeLogLoss,
	evaluateFairValueCalibration,
} from "@/features/fair-value";
import {
	MAX_RESULT_BYTES,
	parseArgs,
	parseCryptoAboveTitle,
	runFixtureBenchmark,
} from "../../../../../scripts/quant/evaluate-fair-value-models";

function makeDeterministicObs(
	eventCount: number,
	modelProbFn: (i: number) => number,
	marketProbFn: (i: number) => number,
	outcomeFn: (i: number) => 0 | 1,
): CalibrationObservation[] {
	const baseMs = 1_760_000_000_000;
	const out: CalibrationObservation[] = [];
	for (let i = 0; i < eventCount; i += 1) {
		out.push({
			eventId: `ev-${String(i).padStart(4, "0")}`,
			marketId: `mkt-${i}`,
			eventEndMs: baseMs + i * 86_400_000,
			modelProb: modelProbFn(i),
			marketProb: marketProbFn(i),
			outcome: outcomeFn(i),
		});
	}
	return out;
}

describe("Proper scoring rules and chronological event-grouped splitting", () => {
	it("computes exact Brier, log-loss (with >=1e-6 floor), BSS, bins, ECE, and Bonferroni t", () => {
		expect(computeBrierScore(0.8, 1)).toBeCloseTo(0.04, 12);
		expect(computeBrierScore(0.8, 0)).toBeCloseTo(0.64, 12);
		expect(computeLogLoss(0.5, 1)).toBeCloseTo(Math.LN2, 12);
		expect(computeLogLoss(0, 1, 1e-12)).toBeCloseTo(-Math.log(1e-6), 8);
		expect(computeBrierSkillScore(0.15, 0.2)).toBeCloseTo(0.25, 12);
		expect(computeBrierSkillScore(0.15, 0)).toBeNull();
		expect(bonferroniTThreshold(1, 2)).toBe(2);
		expect(bonferroniTThreshold(10, 2)).toBeGreaterThan(2.5);

		const { bins, ece } = computeCalibrationBins(
			[0.2, 0.2, 0.8, 0.8],
			[0, 0, 1, 1],
			10,
		);
		expect(bins).toHaveLength(10);
		expect(ece).toBeCloseTo(0.2, 12);
	});

	it("keeps events strictly disjoint across DEV/VAL/HOLDOUT with deterministic tie-break", () => {
		const obs: CalibrationObservation[] = [
			{
				eventId: "ev-b",
				marketId: "m1",
				eventEndMs: 1000,
				modelProb: 0.5,
				marketProb: 0.5,
				outcome: 1,
			},
			{
				eventId: "ev-b",
				marketId: "m2",
				eventEndMs: 2000,
				modelProb: 0.5,
				marketProb: 0.5,
				outcome: 0,
			},
			{
				eventId: "ev-a",
				marketId: "m3",
				eventEndMs: 2000,
				modelProb: 0.6,
				marketProb: 0.5,
				outcome: 1,
			},
			{
				eventId: "ev-c",
				marketId: "m4",
				eventEndMs: 3000,
				modelProb: 0.7,
				marketProb: 0.5,
				outcome: 1,
			},
			{
				eventId: "ev-d",
				marketId: "m5",
				eventEndMs: 4000,
				modelProb: 0.8,
				marketProb: 0.5,
				outcome: 1,
			},
		];
		const { assigned, overlapCount } = assignChronologicalEventSplits(obs);
		expect(overlapCount).toBe(0);
		const evBSplits = new Set(
			assigned.filter((r) => r.eventId === "ev-b").map((r) => r.split),
		);
		expect(evBSplits.size).toBe(1);
		// Tie at 2000: ev-a precedes ev-b chronologically.
		expect(assigned.find((r) => r.eventId === "ev-a")?.split).toBe("DEV");
		expect(assigned.find((r) => r.eventId === "ev-b")?.split).toBe("DEV");
		expect(assigned.find((r) => r.eventId === "ev-d")?.split).toBe("HOLDOUT");
	});
});

describe("Anti-false-kill scoped calibration verdicts", () => {
	it("returns UNPROVEN when holdout events < minEvents, never PARKED or DOMAIN_KILLED", () => {
		const obs = makeDeterministicObs(
			40,
			() => 0.8,
			() => 0.5,
			() => 1,
		);
		const report = evaluateFairValueCalibration(obs, {
			modelId: "crypto-distribution",
			modelSemver: "1.0.0",
			testedScope: "small sample check",
			notTested: "large holdout",
		});
		expect(report.minEvents).toBe(100);
		expect(report.verdict).toBe("UNPROVEN");
		expect(report.tradeEdgeNote).toContain("Layer 1 only");
	});

	it("returns MODEL_BEAT_MARKET when holdout Brier and log-loss both beat market past tBonf", () => {
		const obs = makeDeterministicObs(
			120,
			(i) => (i % 2 === 0 ? 0.82 : 0.18),
			(i) => (i % 2 === 0 ? 0.55 + (i % 5) * 0.02 : 0.45 - (i % 5) * 0.02),
			(i) => (i % 2 === 0 ? 1 : 0),
		);
		const report = evaluateFairValueCalibration(obs, {
			modelId: "weather-metar-distribution",
			modelSemver: "1.0.0",
			testedScope: "synthetic clear signal",
			notTested: "live fills",
			trialCount: 3,
			minEvents: 20,
		});
		expect(report.overlapCount).toBe(0);
		expect(report.verdict).toBe("MODEL_BEAT_MARKET");
		expect(report.splits.HOLDOUT.brierDelta ?? 0).toBeGreaterThan(0);
		expect(report.splits.HOLDOUT.logLossDelta ?? 0).toBeGreaterThan(0);
		expect(report.splits.HOLDOUT.brierEventTStat ?? 0).toBeGreaterThan(
			report.tBonf,
		);
	});

	it("returns strictly scoped BASELINE_REJECTED when tested model trails market on sufficient holdout", () => {
		const obs = makeDeterministicObs(
			120,
			(i) => (i % 2 === 0 ? 0.42 - (i % 3) * 0.03 : 0.58 + (i % 3) * 0.03),
			(i) => (i % 2 === 0 ? 0.82 : 0.18),
			(i) => (i % 2 === 0 ? 1 : 0),
		);
		const report = evaluateFairValueCalibration(obs, {
			modelId: "negrisk-structural-parity",
			modelSemver: "1.0.0",
			testedScope: "uncalibrated proxy",
			notTested: "clause-verified L2 books",
			minEvents: 20,
		});
		expect(report.verdict).toBe("BASELINE_REJECTED");
		expect(report.testedScope).toBe("uncalibrated proxy");
		expect(report.notTested).toBe("clause-verified L2 books");
	});
});

describe("evaluate-fair-value-models CLI & sandbox compatibility", () => {
	it("runs deterministic multi-vertical fixture under 11,800 B result budget and uses relative imports only", () => {
		const cliPath = path.resolve(
			process.cwd(),
			"../scripts/quant/evaluate-fair-value-models.ts",
		);
		const cliSrc = readFileSync(cliPath, "utf8");
		expect(cliSrc).toContain("../../app/src/features/fair-value");
		expect(cliSrc).not.toMatch(/from\s+["']@\//);

		const result = runFixtureBenchmark(600);
		const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
		expect(bytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
		expect(result.summaries).toHaveLength(3);
		for (const summary of result.summaries) {
			expect(summary.overlapCount).toBe(0);
			expect(summary.nHoldoutEvents).toBe(150);
			expect(summary.verdict).toBe("MODEL_BEAT_MARKET");
		}

		expect(
			parseArgs(["--mode", "fixture", "--events-per-vertical", "60"]),
		).toEqual({
			mode: "fixture",
			maxEvents: 40,
			eventsPerVertical: 60,
			outFile: null,
		});
		expect(
			parseCryptoAboveTitle("Will Bitcoin be above $95,000 on Dec 31?"),
		).toEqual({
			symbol: "BTCUSDT",
			strike: 95_000,
			direction: "above",
		});
		expect(parseCryptoAboveTitle("Will ETH drop below $3.2k?")).toEqual({
			symbol: "ETHUSDT",
			strike: 3_200,
			direction: "below",
		});
	});
});
