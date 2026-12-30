// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for proper-scoring OOS calibration harness (`calibration.ts`),
 * net-of-fee Polymarket trade evaluation, anti-false-kill scoped verdicts, and
 * `evaluate-fair-value-models.ts` crypto/weather hosted runners.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/quant-proof-checklist
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	assignChronologicalEventSplits,
	blendTotalVariance,
	bonferroniTThreshold,
	type CalibrationObservation,
	computeBrierScore,
	computeBrierSkillScore,
	computeCalibrationBins,
	computeLogLoss,
	computePolymarketPerShareFee,
	evaluateFairValueCalibration,
	evaluateNetOfFeeCalibration,
	fitDevLogOddsBlend,
	fitDevScalarWeightBlend,
	type PairedEnsembleObservation,
} from "@/features/fair-value";
import {
	listDeribitQuarterlyFutures,
	MAX_RESULT_BYTES,
	parseArgs,
	parseCryptoAboveTitle,
	parseCryptoBarrierTitle,
	runCryptoBarrierOos,
	runCryptoDeribitSviLive,
	runCryptoLiveOos,
	runFixtureBenchmark,
	runSportsLiveOos,
	runWeatherLiveOos,
	teamsMatch,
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

describe("Proper scoring rules, NaN guards, fees, and chronological event splitting", () => {
	it("computes exact Brier, log-loss (NaN/floor guards), BSS, bins, ECE, and bounded Bonferroni t", () => {
		expect(computeBrierScore(0.8, 1)).toBeCloseTo(0.04, 12);
		expect(computeBrierScore(0.8, 0)).toBeCloseTo(0.64, 12);
		expect(computeLogLoss(0.5, 1)).toBeCloseTo(Math.LN2, 12);
		expect(computeLogLoss(0, 1, 1e-12)).toBeCloseTo(-Math.log(1e-6), 8);
		expect(computeLogLoss(0, 1, Number.NaN)).toBeCloseTo(-Math.log(1e-6), 8);
		expect(computeBrierSkillScore(0.15, 0.2)).toBeCloseTo(0.25, 12);
		expect(computeBrierSkillScore(0.15, 0)).toBeNull();
		expect(bonferroniTThreshold(1, 2)).toBe(2);
		expect(bonferroniTThreshold(10, 2)).toBeGreaterThan(2.5);
		expect(Number.isFinite(bonferroniTThreshold(1e20, 2))).toBe(true);

		const { bins, ece } = computeCalibrationBins(
			[0.2, 0.2, 0.8, 0.8],
			[0, 0, 1, 1],
			10,
		);
		expect(bins).toHaveLength(10);
		expect(ece).toBeCloseTo(0.2, 12);
		expect(computeCalibrationBins([0.5], [1], Number.NaN).bins).toHaveLength(
			10,
		);
	});

	it("computes exact 5dp Polymarket taker fees vs $0 maker and separates forecast from net trade PnL", () => {
		const fdCrypto = { rate: 0.01, exponent: 1, takerOnly: true };
		const fdSports = { rate: 0.05, exponent: 1, takerOnly: true };
		expect(computePolymarketPerShareFee(0.5, fdCrypto, "taker")).toBe(0.0025);
		expect(computePolymarketPerShareFee(0.5, fdSports, "taker")).toBe(0.0125);
		expect(computePolymarketPerShareFee(0.5, fdSports, "maker")).toBe(0);
		expect(computePolymarketPerShareFee(0.33, fdSports, "taker")).toBe(0.01106);

		// Thin 0.025 edge loses net of 0.0125 sports taker fee + 0.02 spread penalty.
		const thinObs = makeDeterministicObs(
			80,
			() => 0.525,
			() => 0.5,
			(i) => (i % 2 === 0 ? 1 : 0),
		).map((o) => ({ ...o, feeDescriptor: fdSports }));
		const net = evaluateNetOfFeeCalibration(thinObs, {
			minEdge: 0.02,
			takerHalfSpread: 0.02,
		});
		expect(net.overlapCount).toBe(0);
		expect(net.splits.HOLDOUT.taker.nTradedMarkets).toBe(20);
		expect(net.splits.HOLDOUT.taker.meanNetPnl as number).toBeLessThan(0);
		expect(net.splits.HOLDOUT.makerMidReference.meanFee).toBe(0);
	});

	it("keeps events strictly disjoint across DEV/VAL/HOLDOUT and returns UNPROVEN on zero-variance diffs", () => {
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
		expect(assigned.find((r) => r.eventId === "ev-a")?.split).toBe("DEV");
		expect(assigned.find((r) => r.eventId === "ev-d")?.split).toBe("HOLDOUT");

		const flat = makeDeterministicObs(
			120,
			() => 0.7,
			() => 0.5,
			() => 1,
		);
		const flatReport = evaluateFairValueCalibration(flat, {
			modelId: "crypto-distribution",
			modelSemver: "1.0.0",
			testedScope: "zero variance test",
			notTested: "real data",
			minEvents: 20,
		});
		expect(flatReport.verdict).toBe("UNPROVEN");
		expect(flatReport.splits.HOLDOUT.brierEventTStat).toBeNull();
	});
});

describe("Anti-false-kill scoped calibration verdicts", () => {
	it("returns UNPROVEN when holdout events < minEvents, MODEL_BEAT_MARKET when beating tBonf, else scoped BASELINE_REJECTED", () => {
		const small = evaluateFairValueCalibration(
			makeDeterministicObs(
				40,
				() => 0.8,
				() => 0.5,
				() => 1,
			),
			{
				modelId: "crypto-distribution",
				modelSemver: "1.0.0",
				testedScope: "small sample",
				notTested: "large holdout",
			},
		);
		expect(small.minEvents).toBe(100);
		expect(small.verdict).toBe("UNPROVEN");
		expect(small.tradeEdgeNote).toContain("Layer 1 only");

		const win = evaluateFairValueCalibration(
			makeDeterministicObs(
				120,
				(i) => (i % 2 === 0 ? 0.82 : 0.18),
				(i) => (i % 2 === 0 ? 0.55 + (i % 5) * 0.02 : 0.45 - (i % 5) * 0.02),
				(i) => (i % 2 === 0 ? 1 : 0),
			),
			{
				modelId: "weather-metar-distribution",
				modelSemver: "1.0.0",
				testedScope: "synthetic clear signal",
				notTested: "live fills",
				trialCount: 3,
				minEvents: 20,
			},
		);
		expect(win.verdict).toBe("MODEL_BEAT_MARKET");

		const lose = evaluateFairValueCalibration(
			makeDeterministicObs(
				120,
				(i) => (i % 2 === 0 ? 0.42 - (i % 3) * 0.03 : 0.58 + (i % 3) * 0.03),
				(i) => (i % 2 === 0 ? 0.82 : 0.18),
				(i) => (i % 2 === 0 ? 1 : 0),
			),
			{
				modelId: "negrisk-structural-parity",
				modelSemver: "1.0.0",
				testedScope: "uncalibrated proxy",
				notTested: "clause-verified L2 books",
				minEvents: 20,
			},
		);
		expect(lose.verdict).toBe("BASELINE_REJECTED");
		expect(lose.testedScope).toBe("uncalibrated proxy");
	});

	it("fits DEV-only log-odds and scalar blend weights with strict zero VAL/HOLDOUT look-ahead", () => {
		const baseMs = 1_760_000_000_000;
		const makePaired = (flipOos: boolean): PairedEnsembleObservation[] =>
			Array.from({ length: 120 }, (_, i) => {
				const rawY: 0 | 1 = i % 2 === 0 ? 1 : 0;
				const y: 0 | 1 = i >= 60 && flipOos ? (rawY === 1 ? 0 : 1) : rawY;
				const good = rawY === 1 ? 0.85 : 0.15;
				const bad = rawY === 1 ? 0.2 : 0.8;
				return {
					eventId: `ens-${String(i).padStart(4, "0")}`,
					marketId: `m-${i}`,
					eventEndMs: baseMs + i * 86_400_000,
					probA: good,
					probB: i % 10 === 0 ? null : bad,
					marketProb: 0.5,
					outcome: y,
				};
			});

		const fitA1 = fitDevLogOddsBlend(makePaired(false), {
			objective: "log_loss",
			minDevEvents: 20,
			fitTemperature: true,
		});
		const fitA2 = fitDevLogOddsBlend(makePaired(true), {
			objective: "log_loss",
			minDevEvents: 20,
			fitTemperature: true,
		});
		expect(fitA1.overlapCount).toBe(0);
		expect(fitA1.usedFallback).toBe(false);
		expect(fitA1.weightA).toBeGreaterThan(0.8);
		expect(fitA1.weightA).toBe(fitA2.weightA);
		expect(fitA1.temperature).toBe(fitA2.temperature);
		expect(fitA1.fallbackObsCount).toBe(12);

		// Model B dominates -> weightA drops near 0.
		const bDom: PairedEnsembleObservation[] = makePaired(false).map((r) => ({
			...r,
			probA: r.probB ?? 0.5,
			probB: r.probA,
		}));
		const fitB = fitDevLogOddsBlend(bDom, {
			objective: "log_loss",
			minDevEvents: 20,
		});
		expect(fitB.weightA).toBeLessThan(0.2);

		// Insufficient DEV events falls back to 0.5 / temp=1.
		const smallFit = fitDevLogOddsBlend(makePaired(false).slice(0, 12), {
			minDevEvents: 20,
		});
		expect(smallFit.usedFallback).toBe(true);
		expect(smallFit.weightA).toBe(0.5);
		expect(smallFit.temperature).toBe(1);

		// Scalar total-variance fitter zero-look-ahead test.
		const makeScalar = (flipOos: boolean) =>
			Array.from({ length: 120 }, (_, i) => {
				const rawY: 0 | 1 = i % 2 === 0 ? 1 : 0;
				const y: 0 | 1 = i >= 60 && flipOos ? (rawY === 1 ? 0 : 1) : rawY;
				return {
					eventId: `sc-${String(i).padStart(4, "0")}`,
					eventEndMs: baseMs + i * 86_400_000,
					hasSecondary: i % 12 !== 0,
					outcome: y,
					observation: {
						i,
						y,
						varA: rawY === 1 ? 0.01 : 0.09,
						varB: rawY === 1 ? 0.09 : 0.01,
					},
				};
			});
		const evalScalar = (
			obs: { i: number; y: 0 | 1; varA: number; varB: number },
			w: number,
		): CalibrationObservation | null => {
			const v = blendTotalVariance(obs.varA, obs.varB, w);
			if (v === null) return null;
			return {
				eventId: `sc-${String(obs.i).padStart(4, "0")}`,
				marketId: `sm-${obs.i}`,
				eventEndMs: baseMs + obs.i * 86_400_000,
				modelProb: Math.min(0.95, Math.max(0.05, 1 - v * 9)),
				marketProb: 0.5,
				outcome: obs.y,
			};
		};
		const s1 = fitDevScalarWeightBlend(makeScalar(false), evalScalar, {
			objective: "brier",
			minDevEvents: 20,
		});
		const s2 = fitDevScalarWeightBlend(makeScalar(true), evalScalar, {
			objective: "brier",
			minDevEvents: 20,
		});
		expect(s1.overlapCount).toBe(0);
		expect(s1.weightA).toBeGreaterThan(0.8);
		expect(s1.weightA).toBe(s2.weightA);
		expect(s1.fallbackObsCount).toBe(10);

		// Verify evaluateAtWeight non-null probe before counting devEventsUsed / devPairedObsUsed.
		const partialCandidates = Array.from({ length: 60 }, (_, i) => ({
			eventId: `pt-${String(i).padStart(4, "0")}`,
			eventEndMs: baseMs + i * 86_400_000,
			hasSecondary: true,
			outcome: (i % 2 === 0 ? 1 : 0) as 0 | 1,
			observation: { i, y: (i % 2 === 0 ? 1 : 0) as 0 | 1 },
		}));
		const partialFit = fitDevScalarWeightBlend(
			partialCandidates,
			(obs) => {
				if (obs.i < 15) return null;
				return {
					eventId: `pt-${String(obs.i).padStart(4, "0")}`,
					marketId: `pm-${obs.i}`,
					eventEndMs: baseMs + obs.i * 86_400_000,
					modelProb: obs.y === 1 ? 0.7 : 0.3,
					marketProb: 0.5,
					outcome: obs.y,
				};
			},
			{ objective: "log_loss", minDevEvents: 20 },
		);
		expect(partialFit.devEventsUsed).toBe(15);
		expect(partialFit.devPairedObsUsed).toBe(15);
		expect(partialFit.usedFallback).toBe(true);
		expect(partialFit.weightA).toBe(0.5);

		// Non-finite blended modelProb falls back to primary and never pushes NaN.
		const nanFit = fitDevScalarWeightBlend(
			partialCandidates.slice(0, 30),
			(obs, w) => ({
				eventId: `pt-${String(obs.i).padStart(4, "0")}`,
				marketId: `pm-${obs.i}`,
				eventEndMs: baseMs + obs.i * 86_400_000,
				modelProb: w < 1 && obs.i === 20 ? Number.NaN : obs.y === 1 ? 0.7 : 0.3,
				marketProb: 0.5,
				outcome: obs.y,
			}),
			{ objective: "brier", minDevEvents: 10 },
		);
		expect(nanFit.observations.every((o) => Number.isFinite(o.modelProb))).toBe(
			true,
		);
		expect(nanFit.fallbackObsCount).toBeGreaterThanOrEqual(1);
	});
});

describe("evaluate-fair-value-models CLI & hosted sandbox compatibility", () => {
	it("runs 4-vertical fixture under 11,800 B budget and enforces strict positive digital-expiry regex", () => {
		const cliPath = path.resolve(
			process.cwd(),
			"../scripts/quant/evaluate-fair-value-models.ts",
		);
		const cliSrc = readFileSync(cliPath, "utf8");
		expect(cliSrc).toContain("../../app/src/features/fair-value");
		expect(cliSrc).not.toMatch(/from\s+["']@\//);

		const result = runFixtureBenchmark(600);
		expect(
			Buffer.byteLength(JSON.stringify(result), "utf8"),
		).toBeLessThanOrEqual(MAX_RESULT_BYTES);
		expect(result.summaries).toHaveLength(4);
		for (const summary of result.summaries) {
			expect(summary.overlapCount).toBe(0);
			expect(summary.nHoldoutEvents).toBe(150);
			expect(summary.verdict).toBe("MODEL_BEAT_MARKET");
		}

		expect(
			parseArgs(["--mode", "fixture", "--events-per-vertical", "60"]),
		).toEqual({
			mode: "fixture",
			maxEvents: 460,
			eventsPerVertical: 60,
			outFile: null,
		});

		// Positive daily (incl. 2025 short form) & hourly digital-expiry formats.
		expect(
			parseCryptoAboveTitle(
				"Will the price of Bitcoin be above $88,000 on December 28?",
			),
		).toEqual({ symbol: "BTCUSDT", strike: 88_000, direction: "above" });
		expect(
			parseCryptoAboveTitle("Will ETH close below $3.2k on Dec 31?"),
		).toEqual({ symbol: "ETHUSDT", strike: 3_200, direction: "below" });
		expect(parseCryptoAboveTitle("Bitcoin above $103,000 on June 13?")).toEqual(
			{ symbol: "BTCUSDT", strike: 103_000, direction: "above" },
		);
		expect(parseCryptoAboveTitle("Ethereum above $2,800 on June 17?")).toEqual({
			symbol: "ETHUSDT",
			strike: 2_800,
			direction: "above",
		});
		expect(
			parseCryptoAboveTitle("Bitcoin above 50,200 on December 29, 9PM ET?"),
		).toEqual({ symbol: "BTCUSDT", strike: 50_200, direction: "above" });

		// Barrier parser accepts BTC/ETH reach/dip/arrow and rejects cross-pairs/non-barriers.
		expect(
			parseCryptoBarrierTitle("Will Bitcoin reach $56,000 on December 28?"),
		).toEqual({ symbol: "BTCUSDT", barrier: 56_000, touchDir: "up" });
		expect(
			parseCryptoBarrierTitle("Will Ethereum dip to $1,600 December 21-27?"),
		).toEqual({ symbol: "ETHUSDT", barrier: 1_600, touchDir: "down" });
		expect(
			parseCryptoBarrierTitle(
				"What price will Bitcoin hit on December 28?",
				"↓ 41,000",
			),
		).toEqual({ symbol: "BTCUSDT", barrier: 41_000, touchDir: "down" });
		expect(
			parseCryptoBarrierTitle("Will ETH/BTC hit 0.05 in December?"),
		).toBeNull();
		expect(
			parseCryptoBarrierTitle(
				"Will the price of Bitcoin be above $88,000 on December 28?",
			),
		).toBeNull();
		expect(
			parseCryptoBarrierTitle("Will Bitcoin hit $100k or up or down 5m?"),
		).toBeNull();
		expect(
			parseCryptoBarrierTitle("Will Bitcoin hit between $90k and $100k?"),
		).toBeNull();
		expect(
			parseCryptoBarrierTitle("Will Bitcoin dominance reach 60%?"),
		).toBeNull();

		// Negative filters: reject barriers, path phrases, ranges, ratios, and non-spot topics.
		const rejectedTitles = [
			"Will ETH drop below $3.2k?",
			"Will Bitcoin dip below $90,000 before Dec 31?",
			"Will Bitcoin fall below $90,000 by Dec 31?",
			"Will Bitcoin be above $100,000 by Dec 31?",
			"Will Bitcoin ever be below $80,000 on Dec 31?",
			"Will Bitcoin be above $90,000 and below $95,000 on Dec 31?",
			"Will Bitcoin outperform ETH by over $1000 on Dec 31?",
			"Will ETH gas fees go above $10 on Dec 31?",
			"Will Bitcoin crash below $50,000 on Dec 31?",
			"Will Bitcoin plunge below $50,000 on Dec 31?",
			"Will Bitcoin rally above $120,000 on Dec 31?",
			"Will Bitcoin pump above $120,000 on Dec 31?",
			"Will Bitcoin have over 3 green days this week?",
			"Will Bitcoin dominance be above 60%?",
			"Will ETH reach above $4k?",
		];
		for (const title of rejectedTitles) {
			expect(
				parseCryptoAboveTitle(title),
				`should reject: ${title}`,
			).toBeNull();
		}
	});

	it("runs mocked runCryptoLiveOos with Binance 5m RV, diurnal profile, and PIT Deribit bracketing SVI", async () => {
		const endMs = Date.UTC(2026, 11, 15, 17, 0, 0);
		const asOfMs = endMs - 12 * 3_600_000; // 05:00Z
		const asOfSec = Math.floor(asOfMs / 1000);
		const calls: string[] = [];
		const makeExpCode = (ms: number): string => {
			const d = new Date(ms);
			const mons = [
				"JAN",
				"FEB",
				"MAR",
				"APR",
				"MAY",
				"JUN",
				"JUL",
				"AUG",
				"SEP",
				"OCT",
				"NOV",
				"DEC",
			];
			return `${d.getUTCDate()}${mons[d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(-2)}`;
		};
		const lowerExp = makeExpCode(Date.UTC(2026, 11, 15, 8, 0, 0));
		const upperExp = makeExpCode(Date.UTC(2026, 11, 16, 8, 0, 0));
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			calls.push(url);
			if (
				url.includes("gamma-api.polymarket.com/events") &&
				url.includes("series_id=45")
			) {
				return new Response(
					JSON.stringify([
						{
							id: "ev-btc-1",
							endDate: new Date(endMs).toISOString(),
							markets: [
								{
									conditionId: "cid-yes",
									question:
										"Will the price of Bitcoin be above $95,000 on Dec 15?",
									endDate: new Date(endMs).toISOString(),
									outcomes: '["Yes","No"]',
									clobTokenIds: '["tok-yes","tok-no"]',
									outcomePrices: '["1","0"]',
									feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true },
								},
								{
									conditionId: "cid-no-first",
									question:
										"Will the price of Bitcoin be above $90,000 on Dec 15?",
									endDate: new Date(endMs).toISOString(),
									outcomes: '["No","Yes"]',
									clobTokenIds: '["tok-no-2","tok-yes-2"]',
									outcomePrices: '["0","1"]',
								},
							],
						},
					]),
					{ status: 200 },
				);
			}
			if (
				url.includes("gamma-api.polymarket.com/events") &&
				url.includes("series_id=42")
			) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (url.includes("data-api.polymarket.com/v2/prices-history")) {
				if (url.includes("bucket_seconds=300")) {
					return new Response(JSON.stringify({ data: [] }), { status: 200 });
				}
				return new Response(
					JSON.stringify({
						data: [
							null,
							{ timestamp: asOfSec - 600, price: 0.42 },
							{ timestamp: asOfSec + 60, price: 0.99 },
						],
					}),
					{ status: 200 },
				);
			}
			if (url.includes("data-api.binance.vision/api/v3/klines")) {
				const parsed = new URL(url);
				const winStart = Number(parsed.searchParams.get("startTime"));
				const winEnd = Number(parsed.searchParams.get("endTime"));
				const rows: unknown[][] = [];
				const step = 3_600_000;
				let t = Math.ceil(winStart / step) * step;
				let i = 0;
				while (t + step - 1 <= winEnd && i < 120) {
					const close = 94_000 + (i % 2 === 0 ? 150 : -100) + (i % 24) * 15;
					rows.push([
						t,
						close,
						close + 50,
						close - 50,
						close,
						10,
						t + step - 1,
					]);
					t += step;
					i += 1;
				}
				return new Response(JSON.stringify(rows), { status: 200 });
			}
			if (url.includes("deribit.com/api/v2/public/get_volatility_index_data")) {
				const rows = [];
				for (let i = 0; i < 40; i += 1) {
					rows.push([asOfMs - (39 - i) * 3_600_000, 55, 56, 54, 55]);
				}
				return new Response(JSON.stringify({ result: { data: rows } }), {
					status: 200,
				});
			}
			if (url.includes("fapi.binance.com/fapi/v1/fundingRate")) {
				return new Response(
					JSON.stringify([
						{
							fundingTime: asOfMs - 16 * 3_600_000,
							fundingRate: "0.0001",
							markPrice: "94500",
						},
						{
							fundingTime: asOfMs - 8 * 3_600_000,
							fundingRate: "0.00012",
							markPrice: "94700",
						},
						{
							fundingTime: asOfMs,
							fundingRate: "0.00011",
							markPrice: "94850",
						},
						// Future leak row strictly after asOfMs must be ignored.
						{
							fundingTime: asOfMs + 3_600_000,
							fundingRate: "0.05",
							markPrice: "150000",
						},
					]),
					{ status: 200 },
				);
			}
			if (url.includes("fapi.binance.com/fapi/v1/premiumIndexKlines")) {
				const rows = [
					[
						asOfMs - 2 * 3_600_000,
						"0.0004",
						"0.0006",
						"0.0002",
						"0.0005",
						"0",
						asOfMs - 3_600_000,
					],
					[
						asOfMs - 3_600_000,
						"0.0005",
						"0.0007",
						"0.0003",
						"0.0006",
						"0",
						asOfMs,
					],
					// Future leak bar strictly after asOfMs must be ignored.
					[asOfMs, "0.04", "0.04", "0.04", "0.04", "0", asOfMs + 3_600_000],
				];
				return new Response(JSON.stringify(rows), { status: 200 });
			}
			if (url.includes("deribit.com/api/v2/public/get_funding_rate_history")) {
				const rows = [];
				for (let h = 24; h >= 0; h -= 1) {
					rows.push({
						timestamp: asOfMs - h * 3_600_000,
						index_price: 94_800,
						interest_1h: 0.00001,
						interest_8h: 0.00009,
					});
				}
				// Future leak row strictly after asOfMs must be ignored.
				rows.push({
					timestamp: asOfMs + 3_600_000,
					index_price: 180_000,
					interest_1h: 0.01,
					interest_8h: 0.09,
				});
				return new Response(JSON.stringify({ result: rows }), { status: 200 });
			}
			if (
				url.includes("deribit.com/api/v2/public/get_tradingview_chart_data")
			) {
				const isPerp = url.includes("PERPETUAL");
				const ticks: number[] = [];
				const closes: number[] = [];
				// openMs = asOfMs - 2h => closeMs = asOfMs - 1h; openMs = asOfMs - 1h => closeMs = asOfMs.
				for (let h = 3; h >= 1; h -= 1) {
					ticks.push(asOfMs - h * 3_600_000);
					closes.push(isPerp ? 94_840 : 95_600);
				}
				// Bar opening at asOfMs closes at asOfMs + 1h -> MUST be excluded as future leak.
				ticks.push(asOfMs);
				closes.push(isPerp ? 199_000 : 250_000);
				return new Response(
					JSON.stringify({ result: { status: "ok", ticks, close: closes } }),
					{ status: 200 },
				);
			}
			if (
				url.includes(
					"history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time",
				)
			) {
				const strikes = [86000, 90000, 93000, 95000, 97000, 100000, 104000];
				const trades = [
					...strikes.map((k, idx) => ({
						instrument_name: `BTC-${lowerExp}-${k}-C`,
						timestamp: asOfMs - (idx + 1) * 60_000,
						iv: 52 + Math.abs(k - 95000) / 2000,
						index_price: 94_800,
					})),
					...strikes.map((k, idx) => ({
						instrument_name: `BTC-${upperExp}-${k}-C`,
						timestamp: asOfMs - (idx + 1) * 60_000,
						iv: 56 + Math.abs(k - 95000) / 2000,
						index_price: 94_850,
					})),
					// Future leak trade strictly after asOfMs must be ignored.
					{
						instrument_name: `BTC-${lowerExp}-95000-C`,
						timestamp: asOfMs + 5_000,
						iv: 299,
						index_price: 120_000,
					},
				];
				return new Response(
					JSON.stringify({ result: { has_more: false, trades } }),
					{ status: 200 },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const qList = listDeribitQuarterlyFutures(
			"BTC",
			Date.UTC(2025, 8, 1),
			Date.UTC(2026, 11, 30),
		);
		expect(qList.map((q) => q.instrumentName)).toEqual([
			"BTC-26SEP25",
			"BTC-26DEC25",
			"BTC-27MAR26",
			"BTC-26JUN26",
			"BTC-25SEP26",
			"BTC-25DEC26",
			"BTC-26MAR27",
			"BTC-25JUN27",
		]);

		const res = await runCryptoLiveOos(10, {
			fetchImpl: fakeFetch,
			nowMs: endMs + 7_200_000,
		});
		expect(res.matchedMarkets).toBe(1);
		expect(res.httpErrors).toBe(0);
		expect(res.priceTiers.nobucket24h).toBe(1);
		expect(res.pitSviCoverage.bracketedInterp).toBe(1);
		expect(res.carryCoverage).toEqual({
			dated: 1,
			dbFund: 1,
			bnFund: 1,
			dbBasis: 1,
			bnBasis: 1,
			fwdSvi: 1,
			bnFapi: "ok",
		});
		expect(res.forwardDiagnostics.medDatedBps).not.toBeNull();
		// Nearest quarterly >=7d out from 2026-12-15T05:00Z is BTC-25DEC26 (10.125d); ln(95600/94800)/(10.125/365) = 3029.4 bps.
		expect(res.forwardDiagnostics.medDatedBps as number).toBeCloseTo(
			3_029.4,
			0,
		);
		expect(res.forwardDiagnostics.medBnFundBps as number).toBeCloseTo(
			1_204.5,
			0,
		);
		expect(calls.some((u) => u.includes("clob.polymarket.com"))).toBe(false);
		expect(res.summaries).toHaveLength(8);
		expect(res.summaries[0]?.variant).toBe("binance_rv_5m_diurnal_bs_t3");
		expect(res.summaries[1]?.variant).toBe("deribit_dvol_diurnal_svi_bl");
		expect(res.summaries[2]?.variant).toBe("deribit_pit_svi_interp_bl");
		expect(res.summaries[3]?.variant).toBe("rv_svi_log_odds_ensemble");
		expect(res.summaries[4]?.variant).toBe("rv_svi_total_var_ensemble");
		expect(res.summaries[5]?.variant).toBe("pit_svi_forward_carry_bl");
		expect(res.summaries[6]?.variant).toBe("rv_svi_forward_vrp_ensemble");
		expect(res.summaries[7]?.variant).toBe(
			"rv_svi_forward_funding_drift_vrp_ensemble",
		);
		expect(res.summaries[3]?.devFit).toBeDefined();
		expect(res.summaries[4]?.devFit).toBeDefined();
		expect(res.summaries[0]?.val).toBeDefined();
		expect(res.trialAccounting.cumulativeTrials).toBe(11);
		expect(res.trialAccounting.ifRerunsCounted).toBe(19);
		expect(res.summaries[0]?.marketBrier).toBeCloseTo((0.42 - 1) ** 2, 3);
		expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(
			MAX_RESULT_BYTES,
		);
	});

	it("falls back cleanly to Deribit funding/futures when Binance fapi returns HTTP 451 geo-block", async () => {
		const endMs = Date.UTC(2026, 11, 15, 17, 0, 0);
		const asOfMs = endMs - 12 * 3_600_000;
		const asOfSec = Math.floor(asOfMs / 1000);
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("fapi.binance.com")) {
				return new Response(JSON.stringify({ msg: "restricted location" }), {
					status: 451,
				});
			}
			if (
				url.includes("gamma-api.polymarket.com/events") &&
				url.includes("series_id=45")
			) {
				return new Response(
					JSON.stringify([
						{
							id: "ev-geo-1",
							endDate: new Date(endMs).toISOString(),
							markets: [
								{
									conditionId: "cid-geo",
									question:
										"Will the price of Bitcoin be above $95,000 on Dec 15?",
									endDate: new Date(endMs).toISOString(),
									outcomes: '["Yes","No"]',
									clobTokenIds: '["tok-geo-y","tok-geo-n"]',
									outcomePrices: '["1","0"]',
									feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true },
								},
							],
						},
					]),
					{ status: 200 },
				);
			}
			if (url.includes("gamma-api.polymarket.com/events")) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (url.includes("data-api.polymarket.com/v2/prices-history")) {
				return new Response(
					JSON.stringify({
						data: [{ timestamp: asOfSec - 300, price: 0.45 }],
					}),
					{ status: 200 },
				);
			}
			if (url.includes("data-api.binance.vision/api/v3/klines")) {
				const parsed = new URL(url);
				const winStart = Number(parsed.searchParams.get("startTime"));
				const winEnd = Number(parsed.searchParams.get("endTime"));
				const rows: unknown[][] = [];
				let t = Math.ceil(winStart / 3_600_000) * 3_600_000;
				let i = 0;
				while (t + 3_600_000 - 1 <= winEnd && i < 120) {
					const close = 94_200 + (i % 2 === 0 ? 120 : -90);
					rows.push([
						t,
						close,
						close + 40,
						close - 40,
						close,
						10,
						t + 3_599_999,
					]);
					t += 3_600_000;
					i += 1;
				}
				return new Response(JSON.stringify(rows), { status: 200 });
			}
			if (url.includes("deribit.com/api/v2/public/get_volatility_index_data")) {
				return new Response(
					JSON.stringify({
						result: {
							data: Array.from({ length: 24 }, (_, i) => [
								asOfMs - (23 - i) * 3_600_000,
								55,
								55,
								55,
								55,
							]),
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("deribit.com/api/v2/public/get_funding_rate_history")) {
				return new Response(
					JSON.stringify({
						result: [
							{
								timestamp: asOfMs,
								index_price: 94_200,
								interest_1h: 0.00001,
								interest_8h: 0.00008,
							},
						],
					}),
					{ status: 200 },
				);
			}
			if (
				url.includes("deribit.com/api/v2/public/get_tradingview_chart_data")
			) {
				return new Response(
					JSON.stringify({
						result: {
							status: "ok",
							ticks: [asOfMs - 3_600_000],
							close: [url.includes("PERPETUAL") ? 94_230 : 95_000],
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("history.deribit.com")) {
				return new Response(
					JSON.stringify({ result: { has_more: false, trades: [] } }),
					{ status: 200 },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const res = await runCryptoLiveOos(10, {
			fetchImpl: fakeFetch,
			nowMs: endMs + 7_200_000,
		});
		expect(res.matchedMarkets).toBe(1);
		expect(res.carryCoverage.bnFapi).toBe("geo_blocked");
		expect(res.carryCoverage.bnFund).toBe(0);
		expect(res.carryCoverage.bnBasis).toBe(0);
		expect(res.carryCoverage.dated).toBe(1);
		expect(res.carryCoverage.dbFund).toBe(1);
		expect(res.carryCoverage.dbBasis).toBe(1);
		expect(res.summaries).toHaveLength(8);
		expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(
			MAX_RESULT_BYTES,
		);
	});

	it("runs mocked runCryptoBarrierOos with causal Binance 5m high/low touch exclusion and DEV-fit ensembles", async () => {
		const endMs = Date.UTC(2026, 11, 22, 5, 0, 0);
		const asOfMs = endMs - 12 * 3_600_000;
		const makeExpCode = (ms: number): string => {
			const d = new Date(ms);
			const mons = [
				"JAN",
				"FEB",
				"MAR",
				"APR",
				"MAY",
				"JUN",
				"JUL",
				"AUG",
				"SEP",
				"OCT",
				"NOV",
				"DEC",
			];
			return `${d.getUTCDate()}${mons[d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(-2)}`;
		};
		const lowerExp = makeExpCode(Date.UTC(2026, 11, 21, 8, 0, 0));
		const upperExp = makeExpCode(Date.UTC(2026, 11, 22, 8, 0, 0));
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (
				url.includes("gamma-api.polymarket.com/events") &&
				url.includes("series_id=10200")
			) {
				return new Response(
					JSON.stringify([
						{
							id: "bar-ev-1",
							endDate: new Date(endMs).toISOString(),
							markets: [
								{
									conditionId: "bar-touched",
									question: "Will Bitcoin reach $96,000 on December 21?",
									groupItemTitle: "↑ 96,000",
									endDate: new Date(endMs).toISOString(),
									outcomes: '["Yes","No"]',
									clobTokenIds: '["tok-t","tok-t-n"]',
									outcomePrices: '["1","0"]',
								},
								{
									conditionId: "bar-up",
									question: "Will Bitcoin reach $99,000 on December 21?",
									groupItemTitle: "↑ 99,000",
									endDate: new Date(endMs).toISOString(),
									outcomes: '["Yes","No"]',
									clobTokenIds: '["tok-up","tok-up-n"]',
									outcomePrices: '["0","1"]',
								},
								{
									conditionId: "bar-down",
									question: "Will Bitcoin dip to $90,000 on December 21?",
									groupItemTitle: "↓ 90,000",
									endDate: new Date(endMs).toISOString(),
									outcomes: '["Yes","No"]',
									clobTokenIds: '["tok-dn","tok-dn-n"]',
									outcomePrices: '["1","0"]',
								},
							],
						},
					]),
					{ status: 200 },
				);
			}
			if (url.includes("gamma-api.polymarket.com/events")) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (url.includes("data-api.binance.vision/api/v3/klines")) {
				const parsed = new URL(url);
				const winStart = Number(parsed.searchParams.get("startTime"));
				const winEnd = Number(parsed.searchParams.get("endTime"));
				const rows: unknown[][] = [];
				const step = 3_600_000;
				let t = Math.ceil(winStart / step) * step;
				let i = 0;
				while (t + step - 1 <= winEnd && i < 120) {
					const close = 94_000 + (i % 2 === 0 ? 150 : -100);
					// Spike high=96,500 strictly inside [windowStartMs, asOfMs] to trigger causal exclusion of $96k barrier.
					const inTouchWin = t >= endMs - 24 * 3_600_000 && t <= asOfMs;
					const high = inTouchWin ? 96_500 : close + 200;
					const low = close - 200;
					rows.push([t, close, high, low, close, 10, t + step - 1]);
					t += step;
					i += 1;
				}
				return new Response(JSON.stringify(rows), { status: 200 });
			}
			if (
				url.includes(
					"history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time",
				)
			) {
				const strikes = [86000, 90000, 93000, 95000, 97000, 100000, 104000];
				const trades = [
					...strikes.map((k, idx) => ({
						instrument_name: `BTC-${lowerExp}-${k}-C`,
						timestamp: asOfMs - (idx + 1) * 60_000,
						iv: 52 + Math.abs(k - 94000) / 2000,
						index_price: 94_000,
					})),
					...strikes.map((k, idx) => ({
						instrument_name: `BTC-${upperExp}-${k}-C`,
						timestamp: asOfMs - (idx + 1) * 60_000,
						iv: 56 + Math.abs(k - 94000) / 2000,
						index_price: 94_050,
					})),
				];
				return new Response(
					JSON.stringify({ result: { has_more: false, trades } }),
					{ status: 200 },
				);
			}
			if (url.includes("data-api.polymarket.com/v2/prices-history")) {
				const asOfSec = Math.floor(asOfMs / 1000);
				return new Response(
					JSON.stringify({
						data: [{ timestamp: asOfSec - 300, price: 0.28 }],
					}),
					{ status: 200 },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const res = await runCryptoBarrierOos(10, {
			fetchImpl: fakeFetch,
			nowMs: endMs + 7_200_000,
		});
		expect(res.httpErrors).toBe(0);
		expect(res.barrierCoverage.totalParsedMarkets).toBe(3);
		expect(res.barrierCoverage.excludedAlreadyTouched).toBe(1);
		expect(res.barrierCoverage.selectedPreTouch).toBe(2);
		expect(res.barrierCoverage.pricedPreTouch).toBe(2);
		expect(res.horizonBreakdown).toEqual({ dailyEvents: 1, weeklyEvents: 0 });
		expect(res.trialAccounting.cumulativeTrials).toBe(10);
		expect(res.approximations).toContain("BGK");
		expect(res.approximations).toContain("Binance 1m");
		expect(res.summaries).toHaveLength(5);
		expect(res.summaries[0]?.variant).toBe(
			"barrier_binance_rv_5m_diurnal_gbm_t3",
		);
		expect(res.summaries[1]?.variant).toBe(
			"barrier_deribit_pit_svi_reflection",
		);
		expect(res.summaries[2]?.variant).toBe("barrier_svi_iv_drifted_t3_bgk");
		expect(res.summaries[3]?.variant).toBe("barrier_rv_iv_vrp_t3_bgk");
		expect(res.summaries[4]?.variant).toBe("barrier_rv_iv_drifted_vrp_t3_bgk");
		expect(res.barrierDiagnostics.fitVrp).toBeDefined();
		expect(res.barrierDiagnostics.fitDriftedVrp).toBeDefined();
		expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(
			MAX_RESULT_BYTES,
		);
	});

	it("runs mocked runCryptoDeribitSviLive with bracketing variance interpolation, USDT basis, and creation_timestamp", async () => {
		const nowMs = Date.UTC(2026, 11, 20, 4, 0, 0);
		const targetEndMs = Date.UTC(2026, 11, 21, 17, 0, 0);
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("data-api.binance.vision/api/v3/klines")) {
				const sym = url.includes("ETHUSDT") ? "ETH" : "BTC";
				const spot = sym === "BTC" ? 95_100 : 3_205;
				return new Response(
					JSON.stringify([
						[nowMs - 600_000, spot, spot, spot, spot, 1, nowMs - 300_000],
						[nowMs - 300_000, spot, spot, spot, spot, 1, nowMs - 1_000],
					]),
					{ status: 200 },
				);
			}
			if (
				url.includes("deribit.com/api/v2/public/get_book_summary_by_currency")
			) {
				if (url.includes("currency=ETH")) {
					return new Response(JSON.stringify({ result: [] }), { status: 200 });
				}
				const strikes = [86000, 90000, 93000, 95000, 97000, 100000, 104000];
				const rows = [
					...strikes.map((k) => {
						const intrinsic = Math.max(0, 1 - k / 95000);
						const tv = 0.008 * Math.exp(-Math.abs(k - 95000) / 8000);
						const mid = intrinsic + tv;
						return {
							instrument_name: `BTC-21DEC26-${k}-C`,
							bid_price: mid * 0.95,
							ask_price: mid * 1.05,
							underlying_price: 95_000,
							estimated_delivery_price: 95_000,
							creation_timestamp: nowMs - 10_000,
						};
					}),
					...strikes.map((k) => {
						const intrinsic = Math.max(0, 1 - k / 95050);
						const tv = 0.015 * Math.exp(-Math.abs(k - 95050) / 8000);
						const mid = intrinsic + tv;
						return {
							instrument_name: `BTC-22DEC26-${k}-C`,
							bid_price: mid * 0.95,
							ask_price: mid * 1.05,
							underlying_price: 95_050,
							estimated_delivery_price: 95_000,
							creation_timestamp: nowMs - 10_000,
						};
					}),
				];
				return new Response(JSON.stringify({ result: rows }), { status: 200 });
			}
			if (
				url.includes("gamma-api.polymarket.com/events") &&
				url.includes("series_id=45")
			) {
				return new Response(
					JSON.stringify([
						{
							id: "live-btc",
							endDate: new Date(targetEndMs).toISOString(),
							markets: [
								{
									question:
										"Will the price of Bitcoin be above $95,000 on December 21?",
									endDate: new Date(targetEndMs).toISOString(),
									outcomes: '["Yes","No"]',
									bestBid: 0.49,
									bestAsk: 0.51,
								},
							],
						},
					]),
					{ status: 200 },
				);
			}
			if (url.includes("gamma-api.polymarket.com/events")) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		};

		const res = await runCryptoDeribitSviLive({ fetchImpl: fakeFetch, nowMs });
		expect(res.httpErrors).toBe(0);
		expect(res.fittedExpiries).toBe(2);
		expect(res.matchedStrikes).toBe(1);
		expect(res.bracketedStrikes + res.singleScaledStrikes).toBe(1);
		expect(res.verdict).toBe("UNPROVEN");
	});

	it("runs mocked runWeatherLiveOos with maxTempHourIdx, DST fall-back handling, and IEM METAR", async () => {
		// 2026-11-01 is US DST fall-back (America/New_York, 25h day): 15:00 EST = 20:00Z; resDate = 2026-11-02T08:00Z.
		const dayEndUtcMs = Date.UTC(2026, 10, 2, 5, 0, 0);
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("gamma-api.polymarket.com/events")) {
				return new Response(
					JSON.stringify([
						{
							id: "ev-w-dst",
							title: "Highest temperature in New York on November 1?",
							resolutionSource:
								"https://aviationweather.gov/api/data/metar?ids=KLGA&format=raw&date=2026-11-02T08:00:00Z&hours=30",
							markets: [50, 51, 52, 53, 54].map((deg) => ({
								conditionId: `w-cid-${deg}`,
								groupItemTitle:
									deg === 50
										? "50°F or below"
										: deg === 54
											? "54°F or higher"
											: `${deg}°F`,
								outcomes: '["Yes","No"]',
								clobTokenIds: `["w-tok-${deg}","w-no-${deg}"]`,
								outcomePrices: deg === 52 ? '["1","0"]' : '["0","1"]',
								feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true },
							})),
						},
					]),
					{ status: 200 },
				);
			}
			if (url.includes("aviationweather.gov/api/data/stationinfo")) {
				return new Response(
					JSON.stringify([{ icaoId: "KLGA", lat: 40.777, lon: -73.872 }]),
					{ status: 200 },
				);
			}
			if (url.includes("mesonet.agron.iastate.edu")) {
				const lines = ["station,valid,tmpc,metar"];
				for (let h = 4; h <= 20; h += 1) {
					const ts = `2026-11-01 ${String(h).padStart(2, "0")}:51`;
					const t = h < 18 ? 8 + (h - 4) * 0.2 : 11.1 - (h - 18) * 0.3;
					lines.push(`LGA,${ts},${t.toFixed(2)},KLGA 010051Z ${t}`);
				}
				return new Response(lines.join("\n"), { status: 200 });
			}
			if (url.includes("previous-runs-api.open-meteo.com")) {
				return new Response(
					JSON.stringify({
						hourly: {
							time: [
								"2026-11-01T00:00",
								"2026-11-01T01:00",
								"2026-11-01T02:00",
							],
							temperature_2m_previous_day1: [null, 12.0, 9.5],
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("data-api.polymarket.com/v2/prices-history")) {
				// 15:00 EST on Nov 1 = 20:00Z (16h after local midnight EDT 04:00Z).
				const asOfSec = Math.floor(Date.UTC(2026, 10, 1, 20, 0, 0) / 1000);
				return new Response(
					JSON.stringify({
						data: [{ timestamp: asOfSec - 300, price: 0.35 }],
					}),
					{ status: 200 },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const res = await runWeatherLiveOos(10, {
			fetchImpl: fakeFetch,
			nowMs: dayEndUtcMs + 6 * 3_600_000,
		});
		expect(res.matchedEvents).toBe(1);
		expect(res.matchedMarkets).toBe(3);
		expect(res.httpErrors).toBe(0);
		expect(res.summaries).toHaveLength(2);
		expect(res.summaries[1]?.variant).toBe("metar_synoptic_prev_day1");
		// Peak at 01:00 on 25h DST fall-back day stays within maxForecastAgeMs=41h.
		expect(res.summaries[1]?.nHoldoutObs).toBe(3);
	});

	it("rejects same-prefix soccer derby collisions and accepts valid curated aliases", () => {
		const derbyPairs: Array<[string, string]> = [
			["Man United", "Man City"],
			["Real Madrid", "Real Betis"],
			["West Ham", "West Bromwich Albion"],
			["Borussia Dortmund", "Borussia Monchengladbach"],
			["Sheffield Utd", "Sheffield Wed"],
			["Inter Milan", "AC Milan"],
			["Atletico Madrid", "Athletic Club"],
			["Paris FC", "Paris SG"],
			["Paris FC", "PSG"],
			["Paris FC", "Paris Saint-Germain"],
		];
		for (const [a, b] of derbyPairs) {
			expect(teamsMatch(a, b), `should NOT match derby: ${a} vs ${b}`).toBe(
				false,
			);
		}
		const validPairs: Array<[string, string]> = [
			["Arsenal", "Arsenal FC"],
			["Man United", "Manchester United FC"],
			["Man Utd", "Manchester United FC"],
			["Man City", "Manchester City FC"],
			["Wolves", "Wolverhampton Wanderers FC"],
			["Spurs", "Tottenham Hotspur FC"],
			["Inter Milan", "FC Internazionale Milano"],
			["AC Milan", "Milan"],
			["Ath Madrid", "Club Atletico de Madrid"],
			["Ath Bilbao", "Athletic Club"],
			["Paris SG", "Paris Saint-Germain"],
			["Paris FC", "Paris FC"],
		];
		for (const [a, b] of validPairs) {
			expect(teamsMatch(a, b), `should match: ${a} vs ${b}`).toBe(true);
		}
	});

	it("runs mocked runSportsLiveOos with conditionId dedup, post-cap matchedByLeague, and pregame+halftime prices", async () => {
		const koUtcMs = Date.UTC(2026, 7, 22, 14, 0, 0); // 22/08/2026 15:00 BST = 14:00Z
		const koSec = Math.floor(koUtcMs / 1000);
		const csvE0 = [
			"\uFEFFDiv,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,FTR,HTHG,HTAG,BFEH,BFED,BFEA,B365H,B365D,B365A,BFECH,BFECD,BFECA,B365CH,B365CD,B365CA",
			"E0,22/08/2026,15:00,Arsenal,Man United,2,1,H,1,0,2.10,3.60,3.80,2.05,3.50,3.60,2.00,3.70,4.00,1.95,3.60,3.80",
		].join("\n");
		const csvSp1 = [
			"\uFEFFDiv,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,FTR,HTHG,HTAG,BFEH,BFED,BFEA,BFECH,BFECD,BFECA",
			"SP1,22/08/2026,15:00,Real Madrid,Barcelona,1,1,D,0,0,2.20,3.40,3.30,2.15,3.45,3.35",
		].join("\n");
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("football-data.co.uk/mmz4281/2627/E0.csv")) {
				return new Response(csvE0, { status: 200 });
			}
			if (url.includes("football-data.co.uk/mmz4281/2627/SP1.csv")) {
				return new Response(csvSp1, { status: 200 });
			}
			if (url.includes("football-data.co.uk")) {
				return new Response(
					"Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,FTR,HTHG,HTAG\n",
					{
						status: 200,
					},
				);
			}
			if (
				url.includes("gamma-api.polymarket.com/markets") &&
				url.includes("tag_id=82")
			) {
				// Duplicate soc-h row simulates pagination drift; must deduplicate by conditionId.
				return new Response(
					JSON.stringify([
						{
							conditionId: "soc-h",
							question: "Will Arsenal FC win on 2026-08-22?",
							groupItemTitle: "Arsenal FC",
							gameStartTime: "2026-08-22 14:00:00+00",
							outcomes: '["Yes","No"]',
							clobTokenIds: '["tok-h","tok-h-no"]',
							outcomePrices: '["1","0"]',
							feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
							events: [{ id: "ev-soc-1" }],
						},
						{
							conditionId: "soc-h",
							question: "Will Arsenal FC win on 2026-08-22?",
							groupItemTitle: "Arsenal FC",
							gameStartTime: "2026-08-22 14:00:00+00",
							outcomes: '["Yes","No"]',
							clobTokenIds: '["tok-h","tok-h-no"]',
							outcomePrices: '["1","0"]',
							feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
							events: [{ id: "ev-soc-1" }],
						},
						{
							conditionId: "soc-d",
							question:
								"Will Arsenal FC vs. Manchester United FC end in a draw?",
							groupItemTitle: "Draw (Arsenal FC vs. Manchester United FC)",
							gameStartTime: "2026-08-22 14:00:00+00",
							outcomes: '["Yes","No"]',
							clobTokenIds: '["tok-d","tok-d-no"]',
							outcomePrices: '["0","1"]',
							feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
							events: [{ id: "ev-soc-1" }],
						},
						{
							conditionId: "soc-a",
							question: "Will Manchester United FC win on 2026-08-22?",
							groupItemTitle: "Manchester United FC",
							gameStartTime: "2026-08-22 14:00:00+00",
							outcomes: '["Yes","No"]',
							clobTokenIds: '["tok-a","tok-a-no"]',
							outcomePrices: '["0","1"]',
							feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
							events: [{ id: "ev-soc-1" }],
						},
					]),
					{ status: 200 },
				);
			}
			if (
				url.includes("gamma-api.polymarket.com/markets") &&
				url.includes("tag_id=780")
			) {
				return new Response(
					JSON.stringify([
						{
							conditionId: "sp-h",
							question: "Will Real Madrid CF win on 2026-08-22?",
							groupItemTitle: "Real Madrid CF",
							gameStartTime: "2026-08-22 14:00:00+00",
							outcomes: '["Yes","No"]',
							clobTokenIds: '["tok-sh","tok-sh-no"]',
							outcomePrices: '["0","1"]',
							feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
							events: [{ id: "ev-soc-2" }],
						},
						{
							conditionId: "sp-d",
							question: "Will Real Madrid CF vs. FC Barcelona end in a draw?",
							groupItemTitle: "Draw (Real Madrid CF vs. FC Barcelona)",
							gameStartTime: "2026-08-22 14:00:00+00",
							outcomes: '["Yes","No"]',
							clobTokenIds: '["tok-sd","tok-sd-no"]',
							outcomePrices: '["1","0"]',
							feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
							events: [{ id: "ev-soc-2" }],
						},
						{
							conditionId: "sp-a",
							question: "Will FC Barcelona win on 2026-08-22?",
							groupItemTitle: "FC Barcelona",
							gameStartTime: "2026-08-22 14:00:00+00",
							outcomes: '["Yes","No"]',
							clobTokenIds: '["tok-sa","tok-sa-no"]',
							outcomePrices: '["0","1"]',
							feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
							events: [{ id: "ev-soc-2" }],
						},
					]),
					{ status: 200 },
				);
			}
			if (url.includes("gamma-api.polymarket.com/markets")) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (url.includes("data-api.polymarket.com/v2/prices-history")) {
				const parsed = new URL(url);
				const end = Number(parsed.searchParams.get("end"));
				const isHalftime = end > koSec;
				const ts = isHalftime ? koSec + 50 * 60 : koSec - 4000;
				const tok = parsed.searchParams.get("token_id");
				const price =
					tok === "tok-h" || tok === "tok-sh"
						? isHalftime
							? 0.72
							: 0.48
						: tok === "tok-d" || tok === "tok-sd"
							? isHalftime
								? 0.18
								: 0.27
							: isHalftime
								? 0.1
								: 0.25;
				return new Response(
					JSON.stringify({ data: [{ timestamp: ts, price }] }),
					{ status: 200 },
				);
			}
			return new Response("not found", { status: 404 });
		};

		// Cap at 1 event with 2 matched events -> sum(matchedByLeague) must equal capped matchedEvents (=1).
		const resCapped = await runSportsLiveOos(1, {
			fetchImpl: fakeFetch,
			nowMs: koUtcMs + 6 * 3_600_000,
		});
		expect(resCapped.httpErrors).toBe(0);
		expect(resCapped.matchedEvents).toBe(1);
		const leagueSumCapped = Object.values(
			resCapped.publicSourceCoverage.matchedByLeague,
		).reduce((a, b) => a + b, 0);
		expect(leagueSumCapped).toBe(resCapped.matchedEvents);

		const res = await runSportsLiveOos(20, {
			fetchImpl: fakeFetch,
			nowMs: koUtcMs + 6 * 3_600_000,
		});
		expect(res.httpErrors).toBe(0);
		expect(res.matchedEvents).toBe(2);
		expect(res.parityMismatches).toBe(0);
		expect(res.publicSourceCoverage.pregameMatchedEvents).toBe(2);
		expect(res.publicSourceCoverage.halftimeMatchedEvents).toBe(2);
		expect(res.publicSourceCoverage.usSportsStatus).toBe("UNPROVEN");
		const leagueSum = Object.values(
			res.publicSourceCoverage.matchedByLeague,
		).reduce((a, b) => a + b, 0);
		expect(leagueSum).toBe(res.matchedEvents);
		expect(res.summaries).toHaveLength(2);
		expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(
			MAX_RESULT_BYTES,
		);
	});
});
