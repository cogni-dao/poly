// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/wallet-archaeology-2026q4.test.ts
 * Purpose: Offline unit tests for Q4 2026 wallet discovery, strict category/ethics classifier,
 *   /v2/user-pnl identity checks, luck/subsidy screen, Trap #12 anomaly detector, and exact
 *   event-level cashflow conservation.
 * Scope: Pure node:test assertions (zero external network I/O).
 * Links: https://poly.cognidao.org/work/items/spike.5051,
 *   https://poly.cognidao.org/knowledge/polymarket-measurement-traps
 * @internal
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	analyzeTrap12Signatures,
	analyzeUserPnlCurve,
	classifyMarketStrict,
	computeGlobalMakerStats,
	isKnownWallet,
	reconstructEventCashflow,
	type SlimPosition,
	screenCurveCandidate,
	type TradeRowV2,
	type UserPnlPoint,
} from "./wallet-archaeology-2026q4";

function makeCurve(
	days: number,
	dailyDelta: number,
	overrides?: Partial<UserPnlPoint>,
): UserPnlPoint[] {
	const baseTs = 1_750_000_000;
	const pts: UserPnlPoint[] = [];
	for (let i = 0; i <= days; i++) {
		const wave = (i % 5 === 0 ? 1 : -0.25) * 40;
		const pos = Math.max(0, i * dailyDelta + wave);
		const realized = pos;
		const unreal = 0;
		const reward = 10;
		const feesPaid = -100;
		const isLast = i === days;
		pts.push({
			timestamp: baseTs + i * 86_400,
			position_pnl: pos,
			realized_pnl: realized,
			realized_market_pnl: realized,
			realized_lp_pnl: 0,
			realized_combo_pnl: 0,
			unrealized_pnl: unreal,
			wallet_income: reward,
			reward_income: reward,
			maker_rebate: 0,
			taker_rebate: 0,
			fees_paid: feesPaid,
			trade_pnl: pos - feesPaid,
			economic_pnl: pos + reward,
			volume_usdc: pos * 10,
			trade_count: i * 5,
			...(isLast ? overrides : {}),
		});
	}
	return pts;
}

describe("wallet-archaeology-2026q4 guards", () => {
	it("excludes all 11 dossiers, RN1, Swisstony, and weather forensics peers", () => {
		assert.equal(
			isKnownWallet("0x331bf91c132af9d921e1908ca0979363fc47193f"),
			true,
		);
		assert.equal(
			isKnownWallet("0x5A218C7Ad04135830a45c41aaed7294df7809318"),
			true,
		);
		assert.equal(
			isKnownWallet("0x66e7ce01c6831b8a2503d09edd6167152ee68bcd"),
			true,
		);
		assert.equal(
			isKnownWallet("0x831449c4b94607dd3367023c61525aea99a90b88"),
			true,
		);
		assert.equal(
			isKnownWallet("0x2005d16a11111111111111111111111111111111"),
			true,
		);
		assert.equal(
			isKnownWallet("0xeb1b3ef211111111111111111111111111111111"),
			true,
		);
		assert.equal(
			isKnownWallet("0x1234567890abcdef1234567890abcdef12345678"),
			false,
		);
	});

	it("classifies NCAA Football as sports (not weather) and enforces ethics/politics/macro/speed blocks", () => {
		const ncaa = classifyMarketStrict("NCAA Football: 2027 National Champion");
		assert.equal(ncaa.category, "sports");
		assert.equal(ncaa.scopeExcluded, true);

		const geo = classifyMarketStrict("US strike on Iran by December 31?");
		assert.equal(geo.category, "geopolitics_conflict");
		assert.equal(geo.ethicsBlocked, true);

		const pol = classifyMarketStrict(
			"Will Candidate A win the 2026 Senate Election?",
		);
		assert.equal(pol.category, "politics");
		assert.equal(pol.scopeExcluded, true);

		const mac = classifyMarketStrict(
			"Fed FOMC interest rate cut 25 bps in December?",
		);
		assert.equal(mac.category, "macro_econ");
		assert.equal(mac.scopeExcluded, true);

		const speed = classifyMarketStrict("Bitcoin Up or Down - 15m");
		assert.equal(speed.category, "crypto_speed_5m15m");
		assert.equal(speed.speedExcluded, true);

		const wx = classifyMarketStrict(
			"Highest temperature in Denver on Dec 29? 50-51°F",
		);
		assert.equal(wx.category, "weather");
		assert.equal(wx.scopeExcluded, false);

		const barrier = classifyMarketStrict(
			"Will Bitcoin hit $120,000 by end of December?",
		);
		assert.equal(barrier.category, "crypto_barrier");
		assert.equal(barrier.scopeExcluded, false);

		const tech = classifyMarketStrict("When will OpenAI release GPT 6.3?");
		assert.equal(tech.category, "tech_ai");
		assert.equal(tech.scopeExcluded, false);

		// Review Finding #2 regressions: vs. sports fixture, snow, silver, Hormuz
		assert.equal(
			classifyMarketStrict("England vs. Argentina").category,
			"sports",
		);
		assert.equal(
			classifyMarketStrict("Where will it snow on Christmas 2026?").category,
			"weather",
		);
		assert.equal(
			classifyMarketStrict("Will Silver (SI) hit__ by end of June?").category,
			"macro_econ",
		);
		const hormuz = classifyMarketStrict(
			"Strait of Hormuz traffic returns to normal by Oct 31?",
		);
		assert.equal(hormuz.category, "geopolitics_conflict");
		assert.equal(hormuz.ethicsBlocked, true);
	});

	it("verifies exact $0.00 /v2/user-pnl accounting identities and screens luck/subsidy illusions", () => {
		const good = analyzeUserPnlCurve(makeCurve(120, 300));
		assert.equal(good.identities.allZeroWithinCent, true);
		assert.equal(good.identities.realizedSplitErr, 0);
		assert.equal(good.identities.positionSumErr, 0);
		assert.equal(good.identities.economicSumErr, 0);
		assert.equal(good.identities.tradeSumErr, 0);
		assert.equal(good.identities.feesPaidSign, "negative");
		assert.equal(screenCurveCandidate(good).passed, true);

		// Reward-subsidy illusion: reward_income dominates economic_pnl
		const rewardHeavyPts = makeCurve(120, 100);
		const last = rewardHeavyPts.at(-1);
		assert.ok(last);
		last.reward_income = 8_000;
		last.wallet_income = 8_000;
		last.economic_pnl = (last.position_pnl ?? 0) + 8_000;
		const rewardHeavy = analyzeUserPnlCurve(rewardHeavyPts);
		assert.equal(screenCurveCandidate(rewardHeavy).passed, false);
		assert.ok(
			screenCurveCandidate(rewardHeavy).failReasons.includes(
				"reward_subsidy_illusion",
			),
		);

		// Short tenure (<2 months)
		const shortCurve = analyzeUserPnlCurve(makeCurve(30, 300));
		assert.equal(screenCurveCandidate(shortCurve).passed, false);
		assert.ok(
			screenCurveCandidate(shortCurve).failReasons.includes(
				"short_tenure_luck",
			),
		);

		// Unrealized-only illusion
		const unrealPts = makeCurve(120, 200);
		const uLast = unrealPts.at(-1);
		assert.ok(uLast);
		uLast.realized_pnl = -1000;
		uLast.realized_market_pnl = -1000;
		uLast.unrealized_pnl = (uLast.position_pnl ?? 0) + 1000;
		const unrealCurve = analyzeUserPnlCurve(unrealPts);
		assert.ok(
			screenCurveCandidate(unrealCurve).failReasons.includes(
				"unrealized_only_illusion",
			),
		);

		// H2-negative lucky curve
		const luckyPts = makeCurve(120, 200);
		const baseMid = luckyPts[64]?.position_pnl ?? 0;
		for (let i = 65; i < luckyPts.length; i++) {
			const pt = luckyPts[i];
			if (pt) {
				pt.position_pnl = baseMid - (i - 64) * 150;
			}
		}
		const luckyCurve = analyzeUserPnlCurve(luckyPts);
		assert.ok(
			screenCurveCandidate(luckyCurve).failReasons.includes("failed_50_50_oos"),
		);
	});

	it("conserves event cashflows across BUY/SPLIT/MERGE/CONVERSION/SELL/REDEEM/OPEN and exposes Trap #12 inflation", () => {
		const openPos: SlimPosition[] = [
			{
				tid: "t-open",
				cid: "c1",
				eid: "e1",
				slug: "ai-release",
				title: "AI model release",
				evTitle: "AI model release",
				status: "OPEN",
				nr: true,
				outcomeIdx: 0,
				avgPx: 0.5,
				sh: 2,
				curSz: 2,
				curPx: 0.75,
				curVal: 1.5,
				totCost: 1.0,
				rp: 0,
				up: 0.5,
				tp: 0.5,
				fees: 0.3,
			},
			{
				tid: "t-redeemable",
				cid: "c1",
				eid: "e1",
				slug: "ai-release",
				title: "AI model release unredeemed",
				evTitle: "AI model release",
				status: "REDEEMABLE",
				nr: true,
				outcomeIdx: 1,
				avgPx: 0.5,
				sh: 4,
				curSz: 4,
				curPx: 1.0,
				curVal: 4.0,
				totCost: 2.0,
				rp: 0,
				up: 2.0,
				tp: 2.0,
				fees: 0.2,
			},
		];
		const res = reconstructEventCashflow({
			eventKey: "e1",
			eventTitle: "AI model release",
			category: "tech_ai",
			ethicsBlocked: false,
			isNegRisk: true,
			conditionsQueried: 3,
			totalConditionsInEvent: 3,
			activityTruncated: false,
			openPositions: openPos,
			// Synthetic raw /v2/positions sum inflated vs true cashflow $18.30
			rawPositionsTotalPnl: 38.32,
			activityRows: [
				{ type: "TRADE", side: "BUY", size: 10, price: 0.4, usdc_size: 4.0 },
				{ type: "SPLIT", size: 5, usdc_size: 0 },
				{ type: "MERGE", size: 2, usdc_size: 0 },
				{ type: "TRADE", side: "SELL", size: 3, price: 0.6, usdc_size: 1.8 },
				{
					type: "CONVERSION",
					condition_id: "c1",
					size: 4,
					usdc_size: 0,
					transaction_hash: "0xconv1",
				},
				{
					type: "CONVERSION",
					condition_id: "c2",
					size: 4,
					usdc_size: 0,
					transaction_hash: "0xconv1",
				},
				{
					type: "CONVERSION",
					condition_id: "c3",
					size: 4,
					usdc_size: 0,
					transaction_hash: "0xconv1",
				},
				{ type: "REDEEM", size: 10, usdc_size: 10.0 },
				{ type: "REWARD", size: 0, usdc_size: 5.0 },
			],
		});
		// -4 - 5 + 2 + 1.8 + (3-1)*4 + 10 + 1.5 (OPEN) + 4.0 (REDEEMABLE) = 18.30; net recorded fees (0.50) = 17.80
		assert.equal(res.cashflowExSubsidyPnl, 18.3);
		assert.equal(res.recordedFeesUsd, 0.5);
		assert.equal(res.cashflowNetRecordedFeesPnl, 17.8);
		assert.equal(res.convReportedUsdc, 0);
		assert.equal(res.convTheoreticalUsdc, 8);
		assert.equal(res.splitZeroUsdcCount, 1);
		assert.equal(res.mergeZeroUsdcCount, 1);
		assert.equal(res.subsidyUsd, 5);
		assert.equal(res.phantomGapUsd, 20.02);
	});

	it("detects Trap #12 paired YES+NO low-cost-basis mint anomalies", () => {
		const mkPos = (
			tid: string,
			cid: string,
			evTitle: string,
			avgPx: number,
			rp: number,
			sh: number,
		): SlimPosition => ({
			tid,
			cid,
			eid: cid,
			slug: evTitle.toLowerCase().replace(/\s+/g, "-"),
			title: evTitle,
			evTitle,
			status: "CLOSED",
			nr: true,
			outcomeIdx: 0,
			avgPx,
			sh,
			curSz: 0,
			curPx: 0,
			curVal: 0,
			totCost: sh * avgPx,
			rp,
			up: 0,
			tp: rp,
			fees: 0,
		});
		const anatomy = analyzeTrap12Signatures([
			mkPos(
				"y1",
				"c-mint",
				"Russian Parliamentary Election",
				0.0294,
				61700,
				70000,
			),
			mkPos(
				"n1",
				"c-mint",
				"Russian Parliamentary Election",
				0.019,
				45900,
				50000,
			),
			mkPos("y2", "c-clean", "NCAA Football: 2027", 0.45, 500, 1000),
			mkPos("n2", "c-clean", "NCAA Football: 2027", 0.52, -200, 1000),
		]);
		assert.equal(anatomy.pairedMintConditions, 1);
		assert.equal(anatomy.pairedMintRawPnlUsd, 107600);
		assert.equal(anatomy.cleanConditions, 1);
		assert.equal(anatomy.ethicsBlockedEvents, 1);
		assert.equal(anatomy.categoryBreakdown.sports?.events, 1);
		assert.equal(anatomy.categoryBreakdown.weather, undefined);

		// Overlapping ethicsBlocked + politics event counted ONCE in blockedAbsEventPnlUsd; tweets_mentions included.
		const overlapAnatomy = analyzeTrap12Signatures([
			{
				...mkPos("p1", "c-pol", "2026 Senate Election", 0.5, 1000, 2000),
				eid: "ev-overlap",
			},
			{
				...mkPos("p2", "c-geo", "US strike on Iran", 0.5, 500, 1000),
				eid: "ev-overlap",
			},
			{
				...mkPos("p3", "c-tw", "Elon Musk # tweets", 0.5, 250, 500),
				eid: "ev-tweets",
			},
		]);
		assert.equal(overlapAnatomy.ethicsBlockedEvents, 1);
		assert.equal(overlapAnatomy.blockedAbsEventPnlUsd, 1750);
		assert.equal(overlapAnatomy.totalAbsEventPnlUsd, 1750);
	});

	it("matches global maker fills via multiset key without dropping recent pure-maker trades", () => {
		const mkT = (
			tx: string,
			ts: number,
			sz: string,
			px: string,
			side = "BUY",
		): TradeRowV2 => ({
			transaction_hash: tx,
			token_id: "tok1",
			side,
			size: sz,
			price: px,
			timestamp: ts,
		});
		// 20 allRows: 18 newer pure-maker rows (ts > max taker ts=100) + 2 duplicate-shape rows at ts=100 (1 taker, 1 maker).
		const allRows: TradeRowV2[] = [];
		for (let i = 0; i < 18; i++) {
			allRows.push(mkT(`0xmk${i}`, 200 + i, "10.0000", "0.5000"));
		}
		allRows.push(mkT("0xdup", 100, "5.0000", "0.4000"));
		allRows.push(mkT("0xdup", 100, "5.0", "0.4"));
		const tkrRows: TradeRowV2[] = [mkT("0xdup", 100, "5", "0.40")];
		const stats = computeGlobalMakerStats(allRows, tkrRows, true, false);
		assert.equal(stats.makerCountPct, 95);
		assert.ok(stats.makerNotionalPct !== null && stats.makerNotionalPct > 90);
	});
});
