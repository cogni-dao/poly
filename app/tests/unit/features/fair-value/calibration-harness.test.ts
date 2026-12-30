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
	bonferroniTThreshold,
	type CalibrationObservation,
	computeBrierScore,
	computeBrierSkillScore,
	computeCalibrationBins,
	computeLogLoss,
	computePolymarketPerShareFee,
	evaluateFairValueCalibration,
	evaluateNetOfFeeCalibration,
} from "@/features/fair-value";
import {
	MAX_RESULT_BYTES,
	parseArgs,
	parseCryptoAboveTitle,
	runCryptoLiveOos,
	runFixtureBenchmark,
	runWeatherLiveOos,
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

		// Positive daily & hourly digital-expiry formats.
		expect(
			parseCryptoAboveTitle(
				"Will the price of Bitcoin be above $88,000 on December 28?",
			),
		).toEqual({ symbol: "BTCUSDT", strike: 88_000, direction: "above" });
		expect(
			parseCryptoAboveTitle("Will ETH close below $3.2k on Dec 31?"),
		).toEqual({ symbol: "ETHUSDT", strike: 3_200, direction: "below" });
		expect(
			parseCryptoAboveTitle("Bitcoin above 50,200 on December 29, 9PM ET?"),
		).toEqual({ symbol: "BTCUSDT", strike: 50_200, direction: "above" });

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

	it("runs mocked runCryptoLiveOos with series_id pagination, Data API v2 fallback, null entry safety, and Deribit DVOL/SVI", async () => {
		const endMs = 1_765_000_000_000;
		const asOfMs = endMs - 12 * 3_600_000;
		const asOfSec = Math.floor(asOfMs / 1000);
		const calls: string[] = [];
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
										"Will the price of Bitcoin be above $95,000 on Dec 31?",
									endDate: new Date(endMs).toISOString(),
									outcomes: '["Yes","No"]',
									clobTokenIds: '["tok-yes","tok-no"]',
									outcomePrices: '["1","0"]',
									feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true },
								},
								{
									conditionId: "cid-no-first",
									question:
										"Will the price of Bitcoin be above $90,000 on Dec 31?",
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
				// First call (bucket_seconds=300) returns empty to prove fallback.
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
				const rows: unknown[][] = [];
				for (let i = 0; i < 40; i += 1) {
					const closeMs = asOfMs - (39 - i) * 3_600_000;
					const close = 94_000 + (i % 2 === 0 ? 150 : -100) + i * 20;
					rows.push([
						closeMs - 3_600_000,
						close,
						close,
						close,
						close,
						10,
						closeMs,
					]);
				}
				rows.push([asOfMs, 99_999, 99_999, 99_999, 99_999, 10, asOfMs + 1000]);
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
			return new Response("not found", { status: 404 });
		};

		const res = await runCryptoLiveOos(10, {
			fetchImpl: fakeFetch,
			nowMs: endMs + 7_200_000,
		});
		expect(res.matchedMarkets).toBe(1);
		expect(res.httpErrors).toBe(0);
		expect(res.priceTiers.nobucket24h).toBe(1);
		expect(calls.some((u) => u.includes("clob.polymarket.com"))).toBe(false);
		expect(res.summaries).toHaveLength(3);
		expect(res.summaries[0]?.marketBrier).toBeCloseTo((0.42 - 1) ** 2, 3);
		expect(res.summaries[2]?.variant).toBe("deribit_dvol_svi_template_bl");
	});

	it("runs mocked runWeatherLiveOos with IEM METAR, Open-Meteo prev_day1, and Data API v2 fallback", async () => {
		const dayEndUtcMs = Date.UTC(2026, 11, 29, 0, 0, 0);
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("gamma-api.polymarket.com/events")) {
				return new Response(
					JSON.stringify([
						{
							id: "ev-w-1",
							title: "Highest temperature in London on December 28?",
							resolutionSource:
								"https://aviationweather.gov/api/data/metar?ids=EGLC&format=raw&date=2026-12-29T03:00:00Z&hours=30",
							markets: [5, 6, 7, 8, 9].map((deg) => ({
								conditionId: `w-cid-${deg}`,
								groupItemTitle:
									deg === 5
										? "5°C or below"
										: deg === 9
											? "9°C or higher"
											: `${deg}°C`,
								outcomes: '["Yes","No"]',
								clobTokenIds: `["w-tok-${deg}","w-no-${deg}"]`,
								outcomePrices: deg === 7 ? '["1","0"]' : '["0","1"]',
								feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true },
							})),
						},
					]),
					{ status: 200 },
				);
			}
			if (url.includes("aviationweather.gov/api/data/stationinfo")) {
				return new Response(
					JSON.stringify([{ icaoId: "EGLC", lat: 51.505, lon: 0.055 }]),
					{ status: 200 },
				);
			}
			if (url.includes("mesonet.agron.iastate.edu")) {
				const lines = ["station,valid,tmpc,metar"];
				for (let h = 0; h <= 16; h += 1) {
					const ts = `2026-12-28 ${String(h).padStart(2, "0")}:20`;
					const t = h < 12 ? 4 + h * 0.25 : 7.0 - (h - 12) * 0.3;
					lines.push(`EGLC,${ts},${t.toFixed(2)},EGLC 280020Z ${t}`);
				}
				return new Response(lines.join("\n"), { status: 200 });
			}
			if (url.includes("previous-runs-api.open-meteo.com")) {
				return new Response(
					JSON.stringify({
						hourly: {
							time: [
								"2026-12-28T12:00",
								"2026-12-28T13:00",
								"2026-12-28T14:00",
							],
							temperature_2m_previous_day1: [null, 7.2, 6.8],
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("data-api.polymarket.com/v2/prices-history")) {
				const asOfSec = Math.floor((dayEndUtcMs - 9 * 3_600_000) / 1000);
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
	});
});
