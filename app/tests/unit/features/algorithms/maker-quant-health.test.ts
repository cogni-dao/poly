// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	type CancelHealthInput,
	computeMakerNightStartMs,
	evaluateMakerQuantHealth,
	type MakerControlHealthInput,
	type MakerFillInput,
	type MakerTradePrint,
	type MarketMark,
	sampleDepthMilestone,
} from "@/features/algorithms/market-maker/quant-health";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const NOW_MS = Date.UTC(2026, 11, 15, 4, 0, 0); // 04:00Z -> night started Dec 14 12:00Z
const NIGHT_START_MS = computeMakerNightStartMs(NOW_MS);
const SINCE_MS = NOW_MS - 2 * HOUR_MS;

function cleanControl(
	overrides: Partial<MakerControlHealthInput> = {},
): MakerControlHealthInput {
	return {
		algorithmsEndpointStatus: "available",
		desiredEnabled: false,
		stopStatus: "confirmed",
		observationStatus: "STOPPED",
		resolvedBuildSha: "abcdef1234567890",
		buildShaSource: "version",
		makerOpenOrders: null,
		makerOpenOrdersStatus: "open_orders_unavailable",
		accountWideOpenOrders: 0,
		...overrides,
	};
}

function cleanCancel(
	overrides: Partial<CancelHealthInput> = {},
): CancelHealthInput {
	return {
		status: "available",
		buildSha: "abcdef1234567890",
		expectedBuildSha: "abcdef1234567890",
		observedAtMs: NOW_MS - 30_000,
		n: 0,
		censored: 0,
		p50Ms: null,
		p95Ms: null,
		source: "loki",
		...overrides,
	};
}

describe("evaluateMakerQuantHealth", () => {
	it("computes UTC 12:00Z rollover nightStartMs purely from timestamps", () => {
		expect(NIGHT_START_MS).toBe(Date.UTC(2026, 11, 14, 12, 0, 0));
		expect(computeMakerNightStartMs(Date.UTC(2026, 11, 15, 12, 0, 0))).toBe(
			Date.UTC(2026, 11, 15, 12, 0, 0),
		);
		expect(computeMakerNightStartMs(Date.UTC(2026, 11, 15, 11, 59, 59))).toBe(
			Date.UTC(2026, 11, 14, 12, 0, 0),
		);
		expect(
			computeMakerNightStartMs(Date.UTC(2026, 11, 15, 12, 0, 0)) -
				NIGHT_START_MS,
		).toBe(DAY_MS);
	});

	it("handles zero-fill windows with no NaN or Infinity and tuningAllowed=false", () => {
		const report = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});

		expect(report.tuningAllowed).toBe(false);
		expect(report.milestone).toBe("below_canary");
		expect(report.cohort.cohortMarkets).toBe(0);
		expect(report.cohort.twoSidedMarkets).toBe(0);
		expect(report.cohort.meanPairCost).toBeNull();
		expect(report.cohort.weightedPairCost).toBeNull();
		expect(report.cohort.pctTwoSided).toBeNull();
		expect(report.cohort.matchedPnlUsd).toBe(0);
		expect(report.cohort.residualPnlUsd).toBe(0);
		expect(report.cohort.markedCohortPnlUsd).toBe(0);
		expect(report.markout60s.n).toBe(0);
		expect(report.markout60s.mean).toBeNull();
		expect(report.markout60s.std).toBeNull();
		expect(report.markout60s.tStat).toBeNull();
		expect(report.haltReasons).toEqual([]);
		expect(report.pairVerdict).toBe("insufficient_sample");
		expect(report.markoutVerdict).toBe("insufficient_sample");
	});

	it("preserves exact P&L conservation (matchedPnlUsd + residualPnlUsd === markedCohortPnlUsd) across mixed two-sided and one-sided markets", () => {
		const fills: MakerFillInput[] = [
			// Market 1: two-sided, 100 tokA @ 0.45 + 60 tokB @ 0.51 -> matched=60, pairCost=0.96, excessA=40
			{
				conditionId: "0xCOND1",
				tokenId: "tokA",
				side: "BUY",
				shares: 100,
				price: 0.45,
				timestampMs: SINCE_MS + 10_000,
			},
			{
				conditionId: "0xcond1",
				tokenId: "tokB",
				side: "BUY",
				shares: 60,
				price: 0.51,
				timestampMs: SINCE_MS + 20_000,
			},
			// Market 2: one-sided, 50 tokC @ 0.60
			{
				conditionId: "prediction-market:polymarket:0xcond2",
				tokenId: "tokC",
				side: "BUY",
				shares: 50,
				price: 0.6,
				timestampMs: SINCE_MS + 30_000,
			},
			// Market 3: contaminated by maker SELL -> excluded from cohort
			{
				conditionId: "0xcond3",
				tokenId: "tokE",
				side: "BUY",
				shares: 40,
				price: 0.5,
				timestampMs: SINCE_MS + 10_000,
			},
			{
				conditionId: "0xcond3",
				tokenId: "tokE",
				side: "SELL",
				shares: 10,
				price: 0.55,
				timestampMs: SINCE_MS + 15_000,
			},
		];

		const marks: Record<string, MarketMark> = {
			"0xcond1": {
				closed: true,
				tokenPrices: { tokA: 1, tokB: 0 },
			},
			"0xcond2": {
				closed: true,
				tokenPrices: { tokC: 0.8 },
			},
			"0xcond3": {
				closed: true,
				tokenPrices: { tokE: 1 },
			},
		};

		const report = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills,
			nightFills: fills,
			marks,
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});

		expect(report.cohort.excludedContaminatedConditions).toBe(1);
		expect(report.cohort.cohortMarkets).toBe(2);
		expect(report.cohort.twoSidedMarkets).toBe(1);
		expect(report.cohort.meanPairCost).toBeCloseTo(0.96, 10);
		expect(report.cohort.pctTwoSided).toBeCloseTo(0.5, 10);

		// Cond1: matched = 60*(1 + 0 - 0.96) = +2.40; residual = 40*(1 - 0.45) = +22.00
		// Cond2: matched = 0; residual = 50*(0.8 - 0.6) = +10.00
		expect(report.cohort.matchedPnlUsd).toBeCloseTo(2.4, 10);
		expect(report.cohort.residualPnlUsd).toBeCloseTo(32.0, 10);
		expect(report.cohort.markedCohortPnlUsd).toBeCloseTo(34.4, 10);
		expect(
			(report.cohort.matchedPnlUsd ?? 0) + (report.cohort.residualPnlUsd ?? 0),
		).toBeCloseTo(report.cohort.markedCohortPnlUsd ?? Number.NaN, 10);
	});

	it("sets matchedPnlUsd and residualPnlUsd to null for missing marks, identity_ambiguous, or unknown outcome", () => {
		const fills: MakerFillInput[] = [
			{
				conditionId: "0xambig",
				tokenId: "t1",
				side: "BUY",
				shares: 10,
				price: 0.4,
				timestampMs: SINCE_MS + 1000,
			},
			{
				conditionId: "0xunknown",
				tokenId: "t2",
				side: "BUY",
				shares: 10,
				price: 0.4,
				timestampMs: SINCE_MS + 2000,
			},
		];
		const marks: Record<string, MarketMark> = {
			"0xambig": {
				closed: true,
				identityAmbiguous: true,
				tokenPrices: { t1: 1 },
			},
			"0xunknown": {
				closed: true,
				outcome: "unknown",
				tokenPrices: { t2: 1 },
			},
		};
		const report = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills,
			nightFills: [],
			marks,
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});

		expect(report.cohort.unmarkedMarkets).toBe(2);
		expect(report.cohort.matchedPnlUsd).toBeNull();
		expect(report.cohort.residualPnlUsd).toBeNull();
		expect(report.cohort.markedCohortPnlUsd).toBeNull();
	});

	it("triggers cancel_p95_breach on censored p95Ms:null when n >= 20, and ignores n < 20", () => {
		const lowSample = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel({
				n: 19,
				censored: 3,
				p95Ms: null,
			}),
		});
		expect(lowSample.haltReasons).not.toContain("cancel_p95_breach");

		const censoredBreach = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel({
				n: 20,
				censored: 2,
				p50Ms: 120,
				p95Ms: null,
			}),
		});
		expect(censoredBreach.haltReasons).toContain("cancel_p95_breach");

		const numericBreach = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel({
				n: 25,
				censored: 0,
				p50Ms: 400,
				p95Ms: 2_001,
			}),
		});
		expect(numericBreach.haltReasons).toContain("cancel_p95_breach");

		// Stale prior-night or wrong-build cancel telemetry does not halt
		const staleNight = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel({
				n: 30,
				censored: 2,
				p95Ms: null,
				observedAtMs: NIGHT_START_MS - 1_000,
			}),
		});
		expect(staleNight.haltReasons).not.toContain("cancel_p95_breach");
	});

	it("excludes open markets from conservativeResidualLossUsd and halts only on closed-market residual losses exceeding matched gain", () => {
		// Open game 1 with 0.50 mid vs 0.65 fill (open paper loss) and ZERO closed markets -> NO false halt
		const openOnlyFills: MakerFillInput[] = [
			{
				conditionId: "0xopen1",
				tokenId: "tA",
				side: "BUY",
				shares: 40,
				price: 0.65,
				timestampMs: NIGHT_START_MS + 60_000,
			},
		];
		const openReport = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: openOnlyFills,
			nightFills: openOnlyFills,
			marks: {
				"0xopen1": { closed: false, tokenPrices: { tA: 0.5 } },
			},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});
		expect(openReport.night.closedMarkets).toBe(0);
		expect(openReport.night.conservativeResidualLossUsd).toBe(0);
		expect(openReport.haltReasons).not.toContain("residual_exceeds_matched");

		// Closed market with 10 matched @ 0.95 (+0.50 matched gain) and 20 excess tokB @ 0.45 losing to 0 (-9.00) -> halts
		const closedLossFills: MakerFillInput[] = [
			{
				conditionId: "0xclosed1",
				tokenId: "tA",
				side: "BUY",
				shares: 10,
				price: 0.5,
				timestampMs: NIGHT_START_MS + 60_000,
			},
			{
				conditionId: "0xclosed1",
				tokenId: "tB",
				side: "BUY",
				shares: 30,
				price: 0.45,
				timestampMs: NIGHT_START_MS + 65_000,
			},
		];
		const closedReport = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: closedLossFills,
			nightFills: closedLossFills,
			marks: {
				"0xclosed1": { closed: true, tokenPrices: { tA: 1, tB: 0 } },
			},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});
		expect(closedReport.night.closedMarkets).toBe(1);
		expect(closedReport.night.realizedMatchedGainUsd).toBeCloseTo(0.5, 10);
		expect(closedReport.night.conservativeResidualLossUsd).toBeCloseTo(9.0, 10);
		expect(closedReport.haltReasons).toContain("residual_exceeds_matched");
	});

	it("detects adverse_markout_60s when n >= 30, mean < -0.01, t <= -2, untruncated, and writerGuard=applied", () => {
		const fills: MakerFillInput[] = [];
		const trades: MakerTradePrint[] = [];
		for (let i = 0; i < 32; i += 1) {
			const ts = SINCE_MS + i * 10_000;
			fills.push({
				conditionId: "0xgame1",
				tokenId: "tokA",
				side: "BUY",
				shares: 5,
				price: 0.5,
				timestampMs: ts,
			});
			// Alternate -0.04 and -0.06 markout for non-zero variance with deeply negative t-stat
			const nextPrice = i % 2 === 0 ? 0.46 : 0.44;
			trades.push({
				tokenId: "tokA",
				price: nextPrice,
				timestampMs: ts + 60_500,
			});
		}

		const report = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills,
			nightFills: fills,
			marks: { "0xgame1": { closed: false, tokenPrices: { tokA: 0.45 } } },
			tradesByCondition: { "0xgame1": trades },
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});

		expect(report.markout60s.n).toBe(32);
		expect(report.markout60s.mean).toBeCloseTo(-0.05, 6);
		expect(report.markout60s.tStat).toBeLessThan(-2);
		expect(report.markoutPartial).toBe(false);
		expect(report.haltReasons).toContain("adverse_markout_60s");
		expect(report.markoutVerdict).toBe("halt");

		// If tape is truncated for this condition, markoutPartial blocks the adverse_markout_60s halt
		const partialReport = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills,
			nightFills: fills,
			marks: { "0xgame1": { closed: false, tokenPrices: { tokA: 0.45 } } },
			tradesByCondition: { "0xgame1": trades },
			truncatedTradeConditions: new Set(["0xgame1"]),
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});
		expect(partialReport.markoutPartial).toBe(true);
		expect(partialReport.haltReasons).not.toContain("adverse_markout_60s");
		expect(partialReport.markoutVerdict).toBe("partial");
	});

	it("flags unexpected_maker_open_orders only on makerOpenOrders > 0 when stopped, never on accountWideOpenOrders", () => {
		const copyOrdersOnly = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl({
				stopStatus: "confirmed",
				makerOpenOrders: null,
				makerOpenOrdersStatus: "open_orders_unavailable",
				accountWideOpenOrders: 14,
			}),
			cancel: cleanCancel(),
		});
		expect(copyOrdersOnly.unexpectedMakerOpenOrders).toBe(false);

		const makerRestingWhileStopped = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl({
				stopStatus: "confirmed",
				makerOpenOrders: 2,
				makerOpenOrdersStatus: "available",
				accountWideOpenOrders: 2,
			}),
			cancel: cleanCancel(),
		});
		expect(makerRestingWhileStopped.unexpectedMakerOpenOrders).toBe(true);
		expect(makerRestingWhileStopped.alerts).toContain(
			"unexpected_maker_open_orders",
		);
	});

	it("marks verdicts not_final when writerGuardStatus is unavailable or algorithms endpoint failed", () => {
		const guardUnavailable = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "unavailable",
			writerGuardReason: "recent_attempts_truncated",
			control: cleanControl(),
			cancel: cleanCancel(),
		});
		expect(guardUnavailable.pairVerdict).toBe("not_final");
		expect(guardUnavailable.markoutVerdict).toBe("not_final");

		const algosUnavailable = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl({
				algorithmsEndpointStatus: "unavailable",
				algorithmsEndpointReason: "timeout_5s",
			}),
			cancel: cleanCancel(),
		});
		expect(algosUnavailable.pairVerdict).toBe("not_final");
		expect(algosUnavailable.markoutVerdict).toBe("not_final");
	});

	it("classifies anti-peeking milestones accurately", () => {
		expect(sampleDepthMilestone(0)).toBe("below_canary");
		expect(sampleDepthMilestone(9)).toBe("below_canary");
		expect(sampleDepthMilestone(10)).toBe("canary_10_games");
		expect(sampleDepthMilestone(29)).toBe("canary_10_games");
		expect(sampleDepthMilestone(30)).toBe("first_look_30");
		expect(sampleDepthMilestone(99)).toBe("first_look_30");
		expect(sampleDepthMilestone(100)).toBe("edge_proof_100");
	});

	it("halts on night_loss_budget, resolves Carve-out 1 winnerTokenId, and ignores distant out-of-window trades for 60s markout", () => {
		const fills: MakerFillInput[] = [
			{
				conditionId: "0xc1",
				tokenId: "tWin",
				side: "BUY",
				shares: 20,
				price: 0.45,
				timestampMs: SINCE_MS + 10_000,
			},
			{
				conditionId: "0xc1",
				tokenId: "tLose",
				side: "BUY",
				shares: 20,
				price: 0.5,
				timestampMs: SINCE_MS + 11_000,
			},
		];
		const distantTrade: MakerTradePrint[] = [
			{
				tokenId: "tWin",
				price: 0.2,
				// 90 minutes later (nowhere near t+60s): must not count as 60s markout
				timestampMs: SINCE_MS + 10_000 + 5_400_000,
			},
		];
		const report = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills,
			nightFills: fills,
			marks: {
				"0xc1": {
					closed: true,
					outcome: "winner",
					winnerTokenId: "tWin",
				},
			},
			tradesByCondition: { "0xc1": distantTrade },
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
			nightLossUsd: 50,
			nightLossStopUsd: 50,
		});

		expect(report.haltReasons).toContain("night_loss_budget");
		expect(report.pairVerdict).toBe("halt");
		expect(report.cohort.matchedPnlUsd).toBeCloseTo(1.0, 10);
		expect(report.cohort.residualPnlUsd).toBeCloseTo(0, 10);
		expect(report.markout60s.n).toBe(0);
	});

	it("evaluates pass, warn, and observe pairVerdicts and counts externally contaminated conditions", () => {
		const buildBatch = (
			pairPrices: readonly [number, number],
		): {
			fills: MakerFillInput[];
			marks: Record<string, MarketMark>;
		} => {
			const fills: MakerFillInput[] = [];
			const marks: Record<string, MarketMark> = {};
			for (let i = 0; i < 10; i += 1) {
				const cid = `0xgame_${i}`;
				fills.push(
					{
						conditionId: cid,
						tokenId: `a_${i}`,
						side: "BUY",
						shares: 10,
						price: pairPrices[0],
						timestampMs: SINCE_MS + 1_000,
					},
					{
						conditionId: cid,
						tokenId: `b_${i}`,
						side: "BUY",
						shares: 10,
						price: pairPrices[1],
						timestampMs: SINCE_MS + 2_000,
					},
				);
				marks[cid] = {
					closed: true,
					tokenPrices: { [`a_${i}`]: 1, [`b_${i}`]: 0 },
				};
			}
			// Add an externally contaminated maker condition
			fills.push({
				conditionId: "0xext_contam",
				tokenId: "cx",
				side: "BUY",
				shares: 5,
				price: 0.5,
				timestampMs: SINCE_MS + 3_000,
			});
			marks["0xext_contam"] = { closed: true, tokenPrices: { cx: 1 } };
			return { fills, marks };
		};

		const passBatch = buildBatch([0.48, 0.49]); // pairCost = 0.97 <= 0.985, pnl > 0
		const passReport = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: passBatch.fills,
			nightFills: [],
			marks: passBatch.marks,
			tradesByCondition: {},
			contaminatedConditions: new Set(["0xext_contam"]),
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});
		expect(passReport.cohort.excludedContaminatedConditions).toBe(1);
		expect(passReport.pairVerdict).toBe("pass");

		const observeBatch = buildBatch([0.495, 0.495]); // pairCost = 0.99 -> observe
		const observeReport = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: observeBatch.fills,
			nightFills: [],
			marks: observeBatch.marks,
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});
		expect(observeReport.pairVerdict).toBe("observe");

		const warnBatch = buildBatch([0.51, 0.51]); // pairCost = 1.02 > 1.0 -> warn
		const warnReport = evaluateMakerQuantHealth({
			nowMs: NOW_MS,
			sinceMs: SINCE_MS,
			untilMs: NOW_MS,
			nightStartMs: NIGHT_START_MS,
			fills: warnBatch.fills,
			nightFills: [],
			marks: warnBatch.marks,
			tradesByCondition: {},
			writerGuardStatus: "applied",
			control: cleanControl(),
			cancel: cleanCancel(),
		});
		expect(warnReport.pairVerdict).toBe("warn");
	});
});
