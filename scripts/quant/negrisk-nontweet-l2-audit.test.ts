// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/negrisk-nontweet-l2-audit.test.ts
 * Purpose: Pure offline unit tests for spike.5048 non-tweet complete sumSettle=1
 *   NegRisk L2 audit and 0x831449c4 taker-sweep + MERGE diagnostic replay.
 * Scope: Zero network calls; tests tweet/ethics exclusions, complete partition validation,
 *   anti-0.50-mirage active-bracket guard, independent DoubleEntryEventLedger conservation,
 *   exact 5-term markout identity, Trap #13 maker% weighting, trade-through/dust filters,
 *   ARM4 taker-fee + opposite-leg MERGE lock, and non-blanket scoped verdict gating.
 * Links: https://poly.cognidao.org/work/items/spike.5048
 * @internal
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	computeDeflatedSharpe,
	computeMakerStats,
	DoubleEntryEventLedger,
	evaluateArmVerdict,
	isBracketActiveAt,
	isExcludedNonTargetEvent,
	isTweetOrMentionsEvent,
	MAKER_ONLY_TAG,
	type NegRiskEventLike,
	normalizeEventFamilyKey,
	type ReplayEvent,
	roundToTick,
	simulateEventArm,
	summarizeArmOutcomes,
	TAKER_DIAG_TAG,
	type TradeTapePrint,
	tBonfCrit,
	validateCompleteNegRiskPartition,
} from "./negrisk-nontweet-l2-audit";

function mkMarket(
	cid: string,
	yesTok: string,
	noTok: string,
	settleYes: 0 | 1,
	extra?: Record<string, unknown>,
) {
	return {
		conditionId: cid,
		clobTokenIds: JSON.stringify([yesTok, noTok]),
		outcomePrices: JSON.stringify([String(settleYes), String(1 - settleYes)]),
		closed: true,
		active: true,
		enableOrderBook: true,
		negRisk: true,
		question: `Outcome ${cid}`,
		...extra,
	};
}

function mkPrint(
	cid: string,
	ts: number,
	yesPrice: number,
	size: number,
	outcomeIndex: 0 | 1 = 0,
): TradeTapePrint {
	return {
		ts,
		conditionId: cid,
		tokenId: `${cid}-${outcomeIndex}`,
		outcomeIndex,
		price: outcomeIndex === 0 ? yesPrice : 1 - yesPrice,
		yesPrice,
		size,
		side: "BUY",
		txHash: `0x${cid}${ts}`,
	};
}

test("isTweetOrMentionsEvent & isExcludedNonTargetEvent reject tweets/sports/weather/ethics/crypto", () => {
	assert.equal(
		isTweetOrMentionsEvent({
			title: "Elon Musk # tweets Dec 12-19?",
			slug: "elon-musk-tweets-dec-12-19",
		}),
		true,
	);
	assert.equal(
		isTweetOrMentionsEvent({
			title: "Will Powell say inflation?",
			slug: "fed-press-conference",
			tags: [{ slug: "mentions" }],
		}),
		true,
	);
	assert.equal(
		isTweetOrMentionsEvent({
			title: "X post count this week",
			slug: "x-post-count",
		}),
		true,
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "Elon Musk # tweets Dec 12-19?",
			slug: "elon-tweets",
		}).reason,
		"tweet",
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "Highest temperature in Miami Dec 30?",
			slug: "highest-temperature-miami",
		}).reason,
		"other",
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "NBA Lakers vs Celtics",
			slug: "nba-lal-bos-2026-12-30",
			tags: [{ slug: "nba" }],
		}).reason,
		"other",
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "US military strike on Iran?",
			slug: "iran-strike",
		}).reason,
		"other",
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "Who wins the Senate pending Hormuz Agreement?",
			slug: "senate-hormuz",
		}).reason,
		"other",
	);
	assert.equal(
		normalizeEventFamilyKey({
			title: "Sachsen-Anhalt Parliamentary Election: AfD Vote Share?",
		}),
		normalizeEventFamilyKey({
			title: "Sachsen-Anhalt Parliamentary Election: CDU Vote Share?",
		}),
	);
	assert.equal(
		normalizeEventFamilyKey({
			title: "Who wins the Senate pending oil below $85?",
		}),
		normalizeEventFamilyKey({
			title: "Who wins the Senate pending Hormuz Agreement?",
		}),
	);
	assert.equal(
		normalizeEventFamilyKey({
			title: "J.D. Vance 2028 election exact outcome?",
		}),
		normalizeEventFamilyKey({
			title: "Marco Rubio 2028 election exact outcome?",
		}),
	);
	assert.equal(
		normalizeEventFamilyKey({ title: "Fed Decision in January?" }),
		normalizeEventFamilyKey({ title: "Fed Decision in March?" }),
	);
	assert.notEqual(
		normalizeEventFamilyKey({ title: "Fed Decision in January?" }),
		normalizeEventFamilyKey({ title: "ECB Interest Rates: February 2027" }),
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "Fed January 2027 rate decision",
			slug: "fed-decision-january-2027",
		}).excluded,
		false,
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "Best AI model end of Q1 2027",
			slug: "best-ai-model-q1-2027",
		}).excluded,
		false,
	);
	assert.equal(
		isExcludedNonTargetEvent({
			title: "Oscar Best Picture 2027",
			slug: "oscar-best-picture-2027",
		}).excluded,
		false,
	);
});

test("validateCompleteNegRiskPartition enforces non-augmented, unambiguous, non-void sumSettle=1", () => {
	const good: NegRiskEventLike = {
		negRisk: true,
		negRiskAugmented: false,
		markets: [
			mkMarket("c1", "y1", "n1", 0),
			mkMarket("c2", "y2", "n2", 1),
			mkMarket("c3", "y3", "n3", 0),
			mkMarket("c4", "y4", "n4", 0),
		],
	};
	assert.equal(validateCompleteNegRiskPartition(good, true).ok, true);

	assert.equal(
		validateCompleteNegRiskPartition({ ...good, negRiskAugmented: true }, true)
			.reason,
		"augmented",
	);
	assert.equal(
		validateCompleteNegRiskPartition(
			{ ...good, description: "If two or more tie, split payout evenly." },
			true,
		).reason,
		"ambiguous",
	);
	assert.equal(
		validateCompleteNegRiskPartition(
			{ ...good, markets: good.markets?.slice(0, 2) },
			true,
		).reason,
		"incomplete",
	);
	assert.equal(
		validateCompleteNegRiskPartition(
			{
				...good,
				markets: [
					mkMarket("c1", "y1", "n1", 0, { outcomePrices: '["0.5","0.5"]' }),
					mkMarket("c2", "y2", "n2", 1),
					mkMarket("c3", "y3", "n3", 0),
				],
			},
			true,
		).reason,
		"void",
	);
	assert.equal(
		validateCompleteNegRiskPartition(
			{
				...good,
				markets: [
					mkMarket("c1", "y1", "n1", 1),
					mkMarket("c2", "y2", "n2", 1),
					mkMarket("c3", "y3", "n3", 0),
				],
			},
			true,
		).reason,
		"non_unit_settle",
	);
});

test("isBracketActiveAt rejects stale and thin 0.50 placeholder mirages", () => {
	assert.equal(
		isBracketActiveAt(
			{ lastYes: 0.5, lastTs: 1000, priorPrints: 1, priorVolShares: 100 },
			1100,
			600,
		),
		false,
	);
	assert.equal(
		isBracketActiveAt(
			{ lastYes: 0.5, lastTs: 1000, priorPrints: 5, priorVolShares: 10 },
			1100,
			600,
		),
		false,
	);
	assert.equal(
		isBracketActiveAt(
			{ lastYes: 0.5, lastTs: 1000, priorPrints: 5, priorVolShares: 100 },
			2000,
			600,
		),
		false,
	);
	assert.equal(
		isBracketActiveAt(
			{ lastYes: 0.42, lastTs: 1500, priorPrints: 3, priorVolShares: 60 },
			2000,
			600,
		),
		true,
	);
});

test("DoubleEntryEventLedger reconciles cash balance sheet vs FIFO journal & 5-term markout identity", () => {
	const ledger = new DoubleEntryEventLedger(
		1000,
		[
			{ conditionId: "c1", settleYes: 1 },
			{ conditionId: "c2", settleYes: 0 },
		],
		0,
	);
	// Maker BUY 100 YES @ 0.40 ($0 fee)
	assert.equal(
		ledger.buy({
			cid: "c1",
			outcome: "YES",
			shares: 100,
			price: 0.4,
			feeUsd: 0,
			isMaker: true,
			ts: 10,
			midPre: 0.41,
			mid60s: 0.42,
			mid1h: 0.46,
			mid24h: 0.55,
		}),
		true,
	);
	// Partial Maker SELL 40 YES @ 0.50 ($0 fee)
	assert.equal(
		ledger.sell({
			cid: "c1",
			outcome: "YES",
			shares: 40,
			price: 0.5,
			feeUsd: 0,
			isMaker: true,
			ts: 100,
			midPre: 0.49,
			mid60s: 0.51,
			mid1h: 0.52,
			mid24h: 0.6,
		}),
		40,
	);
	// Taker BUY 60 NO @ 0.45 with live fd r=0.04, e=1 fee
	const feeNo = Math.round(60 * 0.04 * 0.45 * 0.55 * 100_000) / 100_000;
	assert.equal(
		ledger.buy({
			cid: "c1",
			outcome: "NO",
			shares: 60,
			price: 0.45,
			feeUsd: feeNo,
			isMaker: false,
			ts: 200,
			midPre: 0.44,
			mid60s: 0.43,
			mid1h: 0.4,
			mid24h: 0.2,
		}),
		true,
	);
	// MERGE 60 matched YES+NO pairs for $60.00
	assert.equal(ledger.mergeCondition("c1", 201), 60);
	// Taker SELL residual test on c2 (BUY then taker SELL)
	assert.equal(
		ledger.buy({
			cid: "c2",
			outcome: "YES",
			shares: 20,
			price: 0.3,
			feeUsd: 0.1,
			isMaker: false,
			ts: 300,
			midPre: 0.29,
			mid60s: 0.31,
			mid1h: 0.32,
			mid24h: null,
		}),
		true,
	);
	assert.equal(
		ledger.sell({
			cid: "c2",
			outcome: "YES",
			shares: 20,
			price: 0.25,
			feeUsd: 0.08,
			isMaker: false,
			ts: 400,
			midPre: 0.26,
			mid60s: 0.24,
			mid1h: 0.2,
			mid24h: null,
		}),
		20,
	);
	const settled = ledger.settle(10_000);
	assert.ok(settled.reconErr < 1e-9, `reconErr=${settled.reconErr}`);
	assert.ok(
		settled.maxMarkoutIdErr < 1e-9,
		`maxMarkoutIdErr=${settled.maxMarkoutIdErr}`,
	);
	for (const f of ledger.fills) {
		assert.equal(f.t2IncentivesC, 0);
		assert.ok(
			Math.abs(f.t5FeeC - -(f.feeUsd / f.shares) * 100) < 1e-9,
			"T5 must equal -fee/sh in cents",
		);
	}
	// Expected PnL: c1 sold 40*(0.50-0.40)=$4 + merged 60*(1-0.40-0.45)=$9 - feeNo; c2: 20*(0.25-0.30)=-$1 - 0.18
	const expected = 4 + 9 - feeNo - 1 - 0.18;
	assert.ok(Math.abs(settled.balanceSheetPnl - expected) < 1e-9);
});

test("Trap #13 computeMakerStats separates fill-count% from share/notional%", () => {
	const stats = computeMakerStats({
		makerCount: 10,
		takerCount: 1,
		makerShares: 100, // 10 * 10sh maker sells
		takerShares: 500, // 1 * 500sh taker buy
		makerNotional: 50,
		takerNotional: 250,
		buyMakerShares: 0,
		buyTakerShares: 500,
		sellMakerShares: 100,
		sellTakerShares: 0,
		totalFeesUsd: 2.5,
		mergeOps: 1,
		mergedShares: 50,
	});
	assert.equal(stats.makerCountPct, 90.91);
	assert.equal(stats.makerSharePct, 16.67);
	assert.equal(stats.makerNotionalPct, 16.67);
	assert.equal(stats.buyMakerSharePct, 0);
	assert.equal(stats.sellMakerSharePct, 100);
});

test("ARM1 vs ARM2 strict sync/dust filter and ARM4 taker sweep + MERGE lock", () => {
	const baseEnd = 50_000;
	// 3-bracket event where sumYes = 0.45 + 0.40 + 0.30 = 1.15 >= 1.03 -> NO signals
	const mkEv = (c1LateLag = false, smallPrintOnly = false): ReplayEvent => ({
		eventId: "ev-sim",
		slug: "sim-event",
		title: "Fed policy decision 2027",
		category: "macro_econ",
		endTs: baseEnd,
		split: "HOLDOUT",
		brackets: [
			{
				conditionId: "c1",
				title: "Cut 25",
				yesTokenId: "y1",
				noTokenId: "n1",
				settleYes: 0,
				tickSize: 0.01,
				fd: { r: 0.04, e: 1, to: true },
				fdLiveVerified: true,
				endTs: baseEnd,
				prints: [
					mkPrint("c1", 100, 0.45, 30),
					mkPrint("c1", 200, 0.45, 30),
					// Later NO print drops below limit (i.e. YES rises to 0.56 -> NO=0.44)
					mkPrint(
						"c1",
						c1LateLag ? 300 : 1200,
						smallPrintOnly ? 0.5 : 0.56,
						smallPrintOnly ? 10 : 40,
					),
					// Later YES drops to 0.35 -> NO=0.65 (triggers +10c passive SELL on NO)
					mkPrint("c1", 1400, 0.35, 50),
				],
				tradesTruncated: false,
				historyPts: [],
				historyMedianDtSec: null,
			},
			{
				conditionId: "c2",
				title: "Hold",
				yesTokenId: "y2",
				noTokenId: "n2",
				settleYes: 1,
				tickSize: 0.01,
				fd: { r: 0.04, e: 1, to: true },
				fdLiveVerified: true,
				endTs: baseEnd,
				prints: [
					mkPrint("c2", 100, 0.4, 30),
					mkPrint("c2", 200, 0.4, 30),
					mkPrint("c2", 1100, 0.4, 30),
					mkPrint("c2", 1300, 0.4, 30),
				],
				tradesTruncated: false,
				historyPts: [],
				historyMedianDtSec: null,
			},
			{
				conditionId: "c3",
				title: "Hike",
				yesTokenId: "y3",
				noTokenId: "n3",
				settleYes: 0,
				tickSize: 0.01,
				fd: { r: 0.04, e: 1, to: true },
				fdLiveVerified: true,
				endTs: baseEnd,
				prints: [
					mkPrint("c3", 100, 0.3, 30),
					mkPrint("c3", 200, 0.3, 30),
					mkPrint("c3", 1100, 0.3, 30),
					mkPrint("c3", 1300, 0.3, 30),
				],
				tradesTruncated: false,
				historyPts: [],
				historyMedianDtSec: null,
			},
		],
	});
	// ARM2 rejects lag=800s > 600s and rejects print.size=10 < 25sh
	const arm2Lag = simulateEventArm(
		mkEv(true, false),
		"ARM2_PIVOT1_STRICT_L2_SYNC",
		{
			halfSpread: 0.01,
			sweepSlip: 0.01,
			minPrintShares: 25,
		},
	);
	assert.equal(arm2Lag.nTrades, 0);
	const arm2Dust = simulateEventArm(
		mkEv(false, true),
		"ARM2_PIVOT1_STRICT_L2_SYNC",
		{
			halfSpread: 0.01,
			sweepSlip: 0.01,
			minPrintShares: 25,
		},
	);
	assert.equal(arm2Dust.nTrades, 0);

	// ARM4 enqueues on triggering print (no same-print fill), executes next print (>= sigTs+1),
	// caps opposite-leg lock + MERGE strictly to nextPr.size (20 sh), and pays live fd fee on both legs.
	const evMerge = mkEv(false, false);
	// yes=0.28 keeps NO=0.72 below the 0.76 resting SELL so opposite-leg MERGE triggers at t=1500
	// and executes at t=1600 strictly capped to nextPr.size=20.
	evMerge.brackets[0]?.prints.push(mkPrint("c1", 1500, 0.28, 100));
	evMerge.brackets[0]?.prints.push(mkPrint("c1", 1600, 0.28, 20));
	const arm4 = simulateEventArm(evMerge, "ARM4_TAKER_SWEEP_SELL_MERGE_DIAG", {
		halfSpread: 0.005,
		sweepSlip: 0.005,
	});
	assert.ok(arm4.nTrades >= 2);
	assert.ok(
		arm4.fills.every((f) => f.ts >= 1100),
		"ARM4 must NOT execute on triggering print t=200",
	);
	assert.ok(
		arm4.mergeOps >= 1,
		"ARM4 must merge opposite-leg lock when sum <= 0.97",
	);
	assert.ok(
		arm4.mergedShares <= 20 + 1e-6,
		`ARM4 mergedShares=${arm4.mergedShares} must be capped by nextPr.size=20`,
	);
	assert.ok(arm4.totalFeesUsd > 0, "ARM4 must pay live fd taker fee");
	assert.ok(arm4.reconErr < 1e-9);
	assert.ok(arm4.maxMarkoutIdErr < 1e-9);
});

test("summarizeArmOutcomes & evaluateArmVerdict enforce BLOCK RELEASE, UNPROVEN <20, and taker tag", () => {
	assert.equal(roundToTick(0.459, 0.01, "floor"), 0.45);
	assert.equal(roundToTick(0.451, 0.01, "ceil"), 0.46);
	assert.ok(tBonfCrit(20, 6) > 2.4 && tBonfCrit(20, 6) < 3.1);
	const dsr = computeDeflatedSharpe([0.05, 0.07, 0.06, 0.08, 0.09, 0.05], 6);
	assert.ok(dsr !== null && dsr >= 0 && dsr <= 1);

	const dummy = {
		eventId: "e1",
		title: "t",
		category: "politics",
		split: "HOLDOUT" as const,
		arm: "ARM1_PIVOT1_MAKER_SWING_10C" as const,
		active: true,
		nBrackets: 4,
		nTrades: 2,
		yesTrades: 0,
		noTrades: 2,
		costDeployedUsd: 100,
		pnlUsd: 10,
		ret: 0.1,
		reconErr: 0,
		maxMarkoutIdErr: 0,
		capitalDays: 5,
		makerCount: 2,
		takerCount: 0,
		makerShares: 200,
		takerShares: 0,
		makerNotional: 100,
		takerNotional: 0,
		buyMakerShares: 100,
		buyTakerShares: 0,
		sellMakerShares: 100,
		sellTakerShares: 0,
		totalFeesUsd: 0,
		mergeOps: 0,
		mergedShares: 0,
		fills: [],
		sumYesSignals: [1.08],
		m60sAvailableCount: 2,
		m1hAvailableCount: 2,
	};
	const sMaker = summarizeArmOutcomes("ARM1_PIVOT1_MAKER_SWING_10C", [dummy]);
	const vMaker = evaluateArmVerdict(sMaker, -5);
	assert.equal(vMaker.verdict, "UNPROVEN");
	assert.equal(vMaker.liveCapitalGate, "BLOCK RELEASE");
	assert.equal(vMaker.execTag, MAKER_ONLY_TAG);

	const sTaker = summarizeArmOutcomes("ARM4_TAKER_SWEEP_SELL_MERGE_DIAG", [
		{ ...dummy, arm: "ARM4_TAKER_SWEEP_SELL_MERGE_DIAG" },
	]);
	const vTaker = evaluateArmVerdict(sTaker, -5);
	assert.equal(vTaker.execTag, TAKER_DIAG_TAG);
	assert.equal(vTaker.liveCapitalGate, "BLOCK RELEASE");
});
