// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	analyzeR2SpreadsRuns,
	bonferroniThreshold,
	brierSkillScore,
	computeTakerFee,
	computeType2Closure,
	decomposeFiveTermMarkout,
	evaluateV3SellDecision,
	eventClusteredStats,
	gaussianSpreadFair,
	IndependentCashLedger,
	normCdf,
	normInv,
	parseSpreadSlug,
	predictSameEventFair,
	shouldFillRestingOrder,
	skellamSpreadFair,
	snapPriceToTick,
	T_BONF_4_ONE_SIDED,
	T_BONF_4_TWO_SIDED,
	updateEwmaBasis,
} from "./same-event-surface-audit";

describe("same-event-surface-audit pure math", () => {
	it("normCdf and normInv invert cleanly", () => {
		for (const p of [0.05, 0.25, 0.5, 0.75, 0.95]) {
			const x = normInv(p);
			assert.ok(Math.abs(normCdf(x) - p) < 1e-6, `p=${p}`);
		}
		assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-7);
	});

	it("gaussianSpreadFair is monotone in line and matches ML at line=0", () => {
		const p0 = gaussianSpreadFair(0.65, 0, 12);
		assert.ok(Math.abs(p0 - 0.65) < 1e-5);
		const pFav = gaussianSpreadFair(0.65, 4.5, 12);
		const pDog = gaussianSpreadFair(0.65, -4.5, 12);
		assert.ok(pFav < p0 && p0 < pDog);
	});

	it("skellamSpreadFair produces valid monotone puck-line probabilities", () => {
		const pMl = 0.6;
		const pMinus15 = skellamSpreadFair(pMl, 1.5, 4.2);
		const pPlus15 = skellamSpreadFair(pMl, -1.5, 4.2);
		assert.ok(pMinus15 > 0.2 && pMinus15 < pMl);
		assert.ok(pPlus15 > pMl && pPlus15 < 0.95);
	});

	it("predictSameEventFair fails closed on mismatched team outcome", () => {
		const bad = predictSameEventFair({
			sport: "nba",
			pMlOutcome0: 0.6,
			mlOutcomes: ["Spurs", "Knicks"],
			spreadOutcome0: "Lakers",
			spreadFavSide: "away",
			line: 2.5,
			basis: 0,
			useBasis: false,
		});
		assert.equal(bad, null);
		const fav = predictSameEventFair({
			sport: "nba",
			pMlOutcome0: 0.6,
			mlOutcomes: ["Spurs", "Knicks"],
			spreadOutcome0: "Spurs",
			spreadFavSide: "away",
			line: 2.5,
			basis: 0,
			useBasis: false,
		});
		const dog = predictSameEventFair({
			sport: "nba",
			pMlOutcome0: 0.6,
			mlOutcomes: ["Spurs", "Knicks"],
			spreadOutcome0: "Knicks",
			spreadFavSide: "away",
			line: 2.5,
			basis: 0,
			useBasis: false,
		});
		assert.ok(fav !== null && dog !== null);
		assert.ok(Math.abs(fav.pRaw + dog.pRaw - 1) < 1e-6);
	});

	it("updateEwmaBasis updates causally with clamping", () => {
		const s1 = updateEwmaBasis({ basis: 0, count: 0 }, 0.55, 0.5, 0.1);
		assert.equal(s1.count, 1);
		assert.ok(s1.basis > 0);
		const s2 = updateEwmaBasis(s1, 0.55, 0.5, 0.1);
		assert.equal(s2.count, 2);
		assert.ok(Math.abs(s2.basis - s1.basis) < 1e-9);
	});

	it("evaluateV3SellDecision suppresses raw churn under tp_anchored + cooldown", () => {
		const raw = evaluateV3SellDecision({
			mode: "raw",
			heldShares: 5,
			entryBasis: 0.6,
			askPrice: 0.58,
			pStar: 0.57,
			adverseFrozen: false,
			sellMinTpCents: 1,
			nowMs: 100_000,
			lastSellMs: 90_000,
			postSellCooldownMs: 60_000,
		});
		assert.equal(raw.emitSell, true);
		const tp = evaluateV3SellDecision({
			mode: "tp_anchored",
			heldShares: 5,
			entryBasis: 0.6,
			askPrice: 0.58,
			pStar: 0.57,
			adverseFrozen: false,
			sellMinTpCents: 1,
			nowMs: 100_000,
			lastSellMs: 90_000,
			postSellCooldownMs: 60_000,
		});
		assert.equal(tp.emitSell, false);
		assert.equal(tp.allowNewBuy, false);
		assert.equal(tp.reason, "post_sell_cooldown");
		const tpHit = evaluateV3SellDecision({
			mode: "tp_anchored",
			heldShares: 5,
			entryBasis: 0.6,
			askPrice: 0.62,
			pStar: 0.61,
			adverseFrozen: false,
			sellMinTpCents: 1,
			nowMs: 200_000,
			lastSellMs: 90_000,
			postSellCooldownMs: 60_000,
		});
		assert.equal(tpHit.emitSell, true);
		assert.equal(tpHit.reason, "tp_anchored_sell");
	});

	it("shouldFillRestingOrder enforces strict trade-through and min queue delay", () => {
		assert.equal(shouldFillRestingOrder("BUY", null, 0, 0.4, 5_000), false);
		assert.equal(shouldFillRestingOrder("BUY", 0.5, 1_000, 0.45, 1_999), false);
		assert.equal(shouldFillRestingOrder("BUY", 0.5, 1_000, 0.5, 2_500), false);
		assert.equal(shouldFillRestingOrder("BUY", 0.5, 1_000, 0.49, 2_000), true);
		assert.equal(shouldFillRestingOrder("SELL", null, 0, 0.6, 5_000), false);
		assert.equal(
			shouldFillRestingOrder("SELL", 0.5, 1_000, 0.55, 1_999),
			false,
		);
		assert.equal(shouldFillRestingOrder("SELL", 0.5, 1_000, 0.5, 2_500), false);
		assert.equal(shouldFillRestingOrder("SELL", 0.5, 1_000, 0.51, 2_000), true);
	});

	it("IndependentCashLedger reconciles BUY, SELL, fees, and settlement", () => {
		const led = new IndependentCashLedger(1000);
		led.buy("tokA", 10, 0.4, 0.02);
		led.buy("tokA", 5, 0.6, 0);
		led.sell("tokA", 12, 0.55, 0);
		led.settle("tokA", 1);
		// Total buy = 4 + 3 = 7, fee = 0.02, sell = 6.6, settle 3sh = 3.0 -> net = +2.58
		assert.ok(Math.abs(led.netPnl() - 2.58) < 1e-9);
		assert.ok(led.reconError() < 1e-9);
	});

	it("computeType2Closure enforces all 4 binary gates", () => {
		const fail = computeType2Closure({
			exemplarNetPnlUsd: 100_000,
			proxyCoveredNetPnlUsd: 4_190,
			attributedNonTransferableUsd: 0,
			nPositions: 423,
			nEvents: 20,
			distinctMechanismPivots: 0,
			demotedFromBaselineRejected: true,
		});
		assert.equal(fail.gate1FaithfulnessPass, false);
		assert.equal(fail.gate2ResidualClosurePass, false);
		assert.equal(fail.gate3PivotCountPass, false);
		assert.equal(fail.gate4NoDemotionPass, false);
		assert.equal(fail.mayDemoteOrPark, false);

		const pass = computeType2Closure({
			exemplarNetPnlUsd: 100_000,
			proxyCoveredNetPnlUsd: 65_000,
			attributedNonTransferableUsd: 25_000,
			nPositions: 500,
			nEvents: 40,
			distinctMechanismPivots: 3,
			demotedFromBaselineRejected: false,
		});
		assert.equal(pass.mayDemoteOrPark, true);
	});

	it("parseSpreadSlug, computeTakerFee, eventClusteredStats, and brierSkillScore", () => {
		assert.deepEqual(
			parseSpreadSlug("nba-sas-nyk-2026-12-25-spread-away-2pt5"),
			{
				ev: "nba-sas-nyk-2026-12-25",
				sport: "nba",
				kind: "spread",
				side: "away",
				line: 2.5,
			},
		);
		assert.equal(
			parseSpreadSlug("nba-sas-nyk-2026-12-25-total-220pt5")?.kind,
			"total",
		);
		assert.equal(computeTakerFee(100, 0.5, 0.05, 1), 1.25);
		const st = eventClusteredStats([10, 8, 6, -2, -1]);
		assert.equal(st.n, 5);
		assert.equal(st.exTop3, -3);
		assert.ok(st.se > 0 && Math.abs(st.t - st.mean / st.se) < 1e-9);
		assert.ok(brierSkillScore([0.8, 0.2], [0.5, 0.5], [1, 0]) > 0.8);
	});

	it("bonferroniThreshold and snapPriceToTick match live rounding", () => {
		assert.ok(
			Math.abs(bonferroniThreshold(4, false) - T_BONF_4_ONE_SIDED) < 1e-3,
		);
		assert.ok(
			Math.abs(bonferroniThreshold(4, true) - T_BONF_4_TWO_SIDED) < 1e-3,
		);
		assert.ok(bonferroniThreshold(5, false) > bonferroniThreshold(4, false));
		assert.equal(snapPriceToTick(0.517, 0.01, "BUY"), 0.51);
		assert.equal(snapPriceToTick(0.511, 0.01, "SELL"), 0.52);
		assert.equal(snapPriceToTick(0.5129, 0.001, "BUY"), 0.512);
		assert.equal(snapPriceToTick(0.5121, 0.001, "SELL"), 0.513);
		assert.equal(snapPriceToTick(0.0, 0.01, "BUY"), 0.01);
		assert.equal(snapPriceToTick(1.0, 0.01, "SELL"), 0.99);
	});

	it("strict_tp_cap_guard blocks adverse-freeze dumps, preserves pairs, and enforces cap", () => {
		const freeze = evaluateV3SellDecision({
			mode: "strict_tp_cap_guard",
			heldShares: 5,
			entryBasis: 0.6,
			askPrice: 0.54,
			pStar: 0.53,
			adverseFrozen: true,
			sellMinTpCents: 2,
			nowMs: 100_000,
			lastSellMs: null,
			postSellCooldownMs: 120_000,
		});
		assert.equal(freeze.emitSell, false);
		assert.equal(freeze.allowNewBuy, false);
		assert.equal(freeze.reason, "adverse_freeze_hold_no_dump");

		const pairHold = evaluateV3SellDecision({
			mode: "strict_tp_cap_guard",
			heldShares: 5,
			entryBasis: 0.55,
			askPrice: 0.58,
			pStar: 0.57,
			adverseFrozen: false,
			sellMinTpCents: 2,
			nowMs: 100_000,
			lastSellMs: null,
			postSellCooldownMs: 120_000,
			lightLegBestBid: 0.43,
			pairSum: 0.99,
		});
		assert.equal(pairHold.emitSell, false);
		assert.equal(pairHold.reason, "pair_first_hold");

		const belowTp = evaluateV3SellDecision({
			mode: "strict_tp_cap_guard",
			heldShares: 5,
			entryBasis: 0.55,
			askPrice: 0.56,
			pStar: 0.55,
			adverseFrozen: false,
			sellMinTpCents: 2,
			nowMs: 100_000,
			lastSellMs: null,
			postSellCooldownMs: 120_000,
			lightLegBestBid: 0.48,
			pairSum: 0.99,
		});
		assert.equal(belowTp.emitSell, false);
		assert.equal(belowTp.reason, "strict_tp_wait");

		const tpSell = evaluateV3SellDecision({
			mode: "strict_tp_cap_guard",
			heldShares: 5,
			entryBasis: 0.55,
			askPrice: 0.57,
			pStar: 0.56,
			adverseFrozen: false,
			sellMinTpCents: 2,
			nowMs: 100_000,
			lastSellMs: null,
			postSellCooldownMs: 120_000,
			lightLegBestBid: 0.48,
			pairSum: 0.99,
		});
		assert.equal(tpSell.emitSell, true);
		assert.equal(tpSell.allowNewBuy, false);
		assert.equal(tpSell.reason, "strict_tp_sell");

		const capBlocked = evaluateV3SellDecision({
			mode: "strict_tp_cap_guard",
			heldShares: 0,
			entryBasis: 0,
			askPrice: 0.5,
			pStar: 0.5,
			adverseFrozen: false,
			sellMinTpCents: 2,
			nowMs: 500_000,
			lastSellMs: 100_000,
			postSellCooldownMs: 120_000,
			cumulativeSoldShares: 15,
			marketCycleCapShares: 15,
		});
		assert.equal(capBlocked.allowNewBuy, false);
		assert.equal(capBlocked.reason, "sell_cap_preserved");
	});

	it("decomposeFiveTermMarkout conserves net PnL exactly across BUY, SELL, settle, fee", () => {
		const led = new IndependentCashLedger(1_000);
		led.buy("tokA", 10, 0.48, 0.02);
		led.sell("tokA", 4, 0.54, 0.01);
		led.settle("tokA", 1);
		const summary = decomposeFiveTermMarkout([
			{
				side: "BUY",
				shares: 10,
				fillPrice: 0.48,
				midAtFill: 0.5,
				mid60s: 0.47,
				settlePayout: 1,
				feeUsd: 0.02,
			},
			{
				side: "SELL",
				shares: 4,
				fillPrice: 0.54,
				midAtFill: 0.52,
				mid60s: 0.53,
				settlePayout: 1,
				feeUsd: 0.01,
			},
		]);
		assert.ok(summary.conservationErrUsd < 1e-9);
		assert.ok(Math.abs(summary.netPnlUsd - led.netPnl()) < 1e-9);
		assert.ok(Math.abs(summary.t1HalfSpreadUsd - 0.28) < 1e-9);
	});

	it("analyzeR2SpreadsRuns verifies spreads purity and inventory_cap collapse", () => {
		const report = analyzeR2SpreadsRuns(
			[
				{
					runId: "r1",
					bootId: "cba2c57e97e9",
					arms: [
						{
							spec: "noSELL",
							fillsCount: 10,
							settledNetUsdc: 2.0,
							refusedByReason: { inventory_cap: 100 },
							markets: [
								{
									slug: "nba-a-spread-home-2pt5",
									eventSlug: "nba-a",
									marketType: "spreads",
									fills: 10,
									costUsdc: 20,
									netUsdc: 2.0,
								},
							],
							fills: [
								{
									t: 1000,
									price: 0.5,
									shares: 5,
									markout60sCents: -1,
									markout300sCents: 0,
								},
							],
						},
						{
							spec: "rawSELL",
							fillsCount: 30,
							settledNetUsdc: -5.0,
							refusedByReason: { inventory_cap: 5, adverse_freeze: 80 },
							markets: [
								{
									slug: "nba-a-spread-home-2pt5",
									eventSlug: "nba-a",
									marketType: "spreads",
									fills: 25,
									costUsdc: 40,
									netUsdc: -4.0,
								},
								{
									slug: "nba-a-total-220pt5",
									eventSlug: "nba-a",
									marketType: "totals",
									fills: 5,
									costUsdc: 10,
									netUsdc: -1.0,
								},
							],
							fills: [
								{
									t: 2000,
									price: 0.5,
									shares: 5,
									markout60sCents: -2,
									markout300sCents: -1.5,
								},
							],
						},
					],
				},
			],
			2,
		);
		const a0 = report.arms[0] as Record<string, unknown>;
		const a1 = report.arms[1] as Record<string, unknown>;
		assert.equal(a0.spreadsOnlyPure, true);
		assert.equal(a1.spreadsOnlyPure, false);
		assert.equal(a1.altTotalsFills, 5);
		assert.equal(a1.fillMultVsArm0, 3);
		assert.equal(a1.inventoryCapDropPctVsArm0, -95);
	});
});
