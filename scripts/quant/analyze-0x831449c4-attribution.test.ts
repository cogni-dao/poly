// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/analyze-0x831449c4-attribution.test.ts
 * Purpose: Pure offline unit tests for 0x831449c4 Stage-A/B attribution helpers (spike.5048).
 * Scope: Zero network calls; validates dedup priority, OPEN locked cash retention, multiset
 *   maker/taker fill matching, FIFO round-trip accounting, Trap #1 & additive markout identity,
 *   and exact $0.00 waterfall closure.
 * Links: https://poly.cognidao.org/work/items/spike.5048
 * @internal
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildDeltaRepWaterfall,
	computeFiveTermMarkout,
	dedupePositionsPriority,
	type PositionRowV2,
	parseAttributionArgs,
	reconcileLedger,
	reconstructTokenFills,
	type TradeRowV2,
} from "./analyze-0x831449c4-attribution";

test("parseAttributionArgs validates wallet and ranges", () => {
	const parsed = parseAttributionArgs([
		"--top-conditions",
		"80",
		"--markout-conditions",
		"40",
		"--soft-deadline-s",
		"300",
		"--compact",
	]);
	assert.equal(parsed.wallet, "0x831449c4b94607dd3367023c61525aea99a90b88");
	assert.equal(parsed.topConditions, 80);
	assert.equal(parsed.markoutConditions, 40);
	assert.equal(parsed.softDeadlineS, 300);
	assert.equal(parsed.compact, true);
	assert.equal(parseAttributionArgs([]).compact, false);
	assert.throws(() => parseAttributionArgs(["--wallet", "bad"]));
	assert.throws(() => parseAttributionArgs(["--top-conditions", "5"]));
});

test("dedupePositionsPriority enforces REDEEMABLE > OPEN > CLOSED", () => {
	const raw: PositionRowV2[] = [
		{ token_id: "t1", condition_id: "c1", status: "CLOSED", realized_pnl: 10 },
		{ token_id: "t1", condition_id: "c1", status: "OPEN", realized_pnl: 15 },
		{
			token_id: "t1",
			condition_id: "c1",
			status: "REDEEMABLE",
			realized_pnl: 20,
		},
		{ token_id: "t2", condition_id: "c2", status: "OPEN", realized_pnl: 5 },
		{ token_id: "t2", condition_id: "c2", status: "CLOSED", realized_pnl: 1 },
	];
	const res = dedupePositionsPriority(raw);
	assert.equal(res.rows.length, 2);
	assert.equal(res.duplicateCount, 3);
	const t1 = res.rows.find((r) => r.token_id === "t1");
	const t2 = res.rows.find((r) => r.token_id === "t2");
	assert.equal(t1?.status, "REDEEMABLE");
	assert.equal(t2?.status, "OPEN");
});

test("reconcileLedger retains OPEN locked partial-sell realized_pnl without double-subtracting fees", () => {
	const rows: PositionRowV2[] = [
		{
			token_id: "t_open",
			condition_id: "c_open",
			status: "OPEN",
			realized_pnl: 200,
			unrealized_pnl: 50,
			total_cost_usdc: 1000,
			entry_fees_usdc: 12,
			avg_price: 0.4,
			current_size: 2500,
			outcome: "YES",
			title: "US CPI above 3%?",
		},
		{
			token_id: "t_closed",
			condition_id: "c_closed",
			status: "CLOSED",
			realized_pnl: -100,
			total_pnl: -100,
			entry_fees_usdc: 5,
			avg_price: 0.6,
			total_size: 1000,
			current_price: 0,
			outcome: "NO",
			title: "OpenAI release?",
		},
	];
	const res = reconcileLedger(rows, 150);
	assert.equal(res.summedTotalPnl, 150);
	assert.equal(res.driftUsd, 0);
	assert.equal(res.driftPct, 0);
	assert.equal(res.byStatus.OPEN.lockedRealizedPnl, 200);
	assert.equal(res.byStatus.OPEN.unrealizedPnl, 50);
	assert.equal(res.byStatus.OPEN.totalPnl, 250);
	assert.equal(res.byStatus.OPEN.openCostUsdc, 1000);
	assert.equal(res.byStatus.CLOSED.totalPnl, -100);
	assert.equal(res.closedEarlySoldCount, 0);
	// Early-sold CLOSED row (current_price=0.55) must NOT be treated as venue-settled won=true
	const earlySold = reconcileLedger(
		[
			{
				token_id: "es1",
				condition_id: "ces",
				status: "CLOSED",
				realized_pnl: 25,
				current_price: 0.55,
				outcome: "YES",
				title: "CPI early exit?",
			},
		],
		25,
	);
	assert.equal(earlySold.rows[0]?.won, null);
	assert.equal(earlySold.closedEarlySoldCount, 1);
});

test("reconstructTokenFills handles multiset duplicate tx fills and exact FIFO legs", () => {
	const allTrades: TradeRowV2[] = [
		// Two identical BUY fills in same tx: 1 taker, 1 maker
		{
			transaction_hash: "0xaaa",
			token_id: "tok1",
			condition_id: "c1",
			side: "BUY",
			size: 100,
			price: 0.4,
			timestamp: 1000,
		},
		{
			transaction_hash: "0xaaa",
			token_id: "tok1",
			condition_id: "c1",
			side: "BUY",
			size: 100,
			price: 0.4,
			timestamp: 1000,
		},
		// One maker SELL closing 150 shares (matches 100 taker BUY + 50 maker BUY)
		{
			transaction_hash: "0xbbb",
			token_id: "tok1",
			condition_id: "c1",
			side: "SELL",
			size: 150,
			price: 0.55,
			timestamp: 4600,
		},
		// One taker SELL closing remaining 50 maker BUY shares
		{
			transaction_hash: "0xddd",
			token_id: "tok1",
			condition_id: "c1",
			side: "SELL",
			size: 50,
			price: 0.6,
			timestamp: 8200,
		},
		// Pre-window sell-only token
		{
			transaction_hash: "0xccc",
			token_id: "tok2",
			condition_id: "c1",
			side: "SELL",
			size: 50,
			price: 0.7,
			timestamp: 5000,
		},
	];
	const takerTrades: TradeRowV2[] = [
		allTrades[0] as TradeRowV2,
		allTrades[3] as TradeRowV2,
	];
	const recon = reconstructTokenFills("c1", allTrades, takerTrades, 11800);
	const t1 = recon.get("tok1");
	assert.ok(t1);
	assert.equal(t1.takerBuyShares, 100);
	assert.equal(t1.makerBuyShares, 100);
	assert.equal(t1.makerSellShares, 150);
	assert.equal(t1.takerSellShares, 50);
	assert.equal(t1.makerBuyCount, 1);
	assert.equal(t1.takerBuyCount, 1);
	assert.equal(t1.makerSellCount, 1);
	assert.equal(t1.takerSellCount, 1);
	assert.equal(t1.roundTripMatchedShares, 200);
	assert.ok(Math.abs(t1.roundTripPnlUsd - 32.5) < 1e-6);
	assert.equal(t1.rtSharesByLeg.taker_buy_maker_sell, 100);
	assert.equal(t1.rtSharesByLeg.maker_buy_maker_sell, 50);
	assert.equal(t1.rtSharesByLeg.maker_buy_taker_sell, 50);
	assert.equal(t1.rtSharesByLeg.taker_buy_taker_sell, 0);
	assert.ok(Math.abs(t1.rtPnlByLeg.taker_buy_maker_sell - 15) < 1e-6);
	assert.ok(Math.abs(t1.rtPnlByLeg.maker_buy_maker_sell - 7.5) < 1e-6);
	assert.ok(Math.abs(t1.rtPnlByLeg.maker_buy_taker_sell - 10) < 1e-6);
	assert.equal(t1.residualHeldShares, 0);
	assert.ok(Math.abs((t1.rtHoldHoursAvg ?? 0) - 1.25) < 1e-6);
	const t2 = recon.get("tok2");
	assert.ok(t2);
	assert.equal(t2.preWindowSellOnlyShares, 50);
	assert.equal(t2.roundTripMatchedShares, 0);
});

test("computeFiveTermMarkout enforces sign convention, additive identity, and Trap #1 dt gate", () => {
	// Reject coarse 12h bars (Trap #1)
	const coarse = [
		{ timestamp: 0, price: 0.4 },
		{ timestamp: 43200, price: 0.5 },
		{ timestamp: 86400, price: 0.6 },
		{ timestamp: 129600, price: 0.7 },
	];
	const bad = computeFiveTermMarkout([], coarse, 1);
	assert.equal(bad.valid, false);
	assert.ok(bad.reason?.startsWith("trap1_"));

	// Build 300s history from t=0 to t=200000
	const pts: Array<{ timestamp: number; price: number }> = [];
	for (let t = 0; t <= 200_000; t += 300) {
		const px = t < 90_000 ? 0.5 : t < 180_000 ? 0.6 : 0.75;
		pts.push({ timestamp: t, price: px });
	}
	const fills = [
		{
			txHash: "0x1",
			tokenId: "t1",
			conditionId: "c1",
			side: "BUY" as const,
			size: 100,
			price: 0.48,
			ts: 90_000,
			isMaker: true,
		},
		{
			txHash: "0x2",
			tokenId: "t1",
			conditionId: "c1",
			side: "SELL" as const,
			size: 100,
			price: 0.62,
			ts: 90_000,
			isMaker: true,
		},
	];
	const res = computeFiveTermMarkout(fills, pts, 1);
	assert.equal(res.valid, true);
	assert.equal(res.medianDtSec, 300);
	const mb = res.byRole.MAKER_BUY;
	const ms = res.byRole.MAKER_SELL;
	// BUY at 0.48 vs midPre(0.50 at t=89700) => +2c halfSpread
	assert.ok(
		Math.abs(mb.halfSpreadProxy.wShSum / mb.halfSpreadProxy.sh - 2) < 1e-6,
	);
	// BUY m24h (0.60 at t=176400) = +12c; macroDriftAfter24h (1-0.60) = +40c; mSettle = +52c
	const buyM24 = mb.m24h.wShSum / mb.m24h.sh;
	const buyMac = mb.macroDriftAfter24h.wShSum / mb.macroDriftAfter24h.sh;
	const buySet = mb.mSettle.wShSum / mb.mSettle.sh;
	assert.ok(Math.abs(buyM24 - 12) < 1e-6);
	assert.ok(Math.abs(buyMac - 40) < 1e-6);
	assert.ok(Math.abs(buyM24 + buyMac - buySet) < 1e-6);
	// SELL sign flipped: m24h = -(0.60 - 0.62)*100 = +2c; macro = -(1 - 0.60)*100 = -40c; mSettle = -38c
	const sellM24 = ms.m24h.wShSum / ms.m24h.sh;
	const sellMac = ms.macroDriftAfter24h.wShSum / ms.macroDriftAfter24h.sh;
	const sellSet = ms.mSettle.wShSum / ms.mSettle.sh;
	assert.ok(Math.abs(sellM24 - 2) < 1e-6);
	assert.ok(Math.abs(sellMac - -40) < 1e-6);
	assert.ok(Math.abs(sellM24 + sellMac - sellSet) < 1e-6);
});

test("buildDeltaRepWaterfall closes to exact $0.00 across all 7 mutually exclusive buckets", () => {
	const raw: PositionRowV2[] = [
		{
			token_id: "e1",
			condition_id: "ce",
			status: "CLOSED",
			realized_pnl: 100,
			title: "Iran ceasefire?",
		},
		{
			token_id: "pY",
			condition_id: "cp",
			status: "CLOSED",
			realized_pnl: 40,
			outcome: "YES",
			title: "CPI?",
		},
		{
			token_id: "pN",
			condition_id: "cp",
			status: "CLOSED",
			realized_pnl: 10,
			outcome: "NO",
			title: "CPI?",
		},
		{
			token_id: "w1",
			condition_id: "cw",
			status: "CLOSED",
			realized_pnl: 80,
			avg_price: 0.4,
			outcome: "NO",
			title: "Fed rate?",
		},
		{
			token_id: "o1",
			condition_id: "co",
			status: "OPEN",
			realized_pnl: 35,
			unrealized_pnl: 25,
			avg_price: 0.6,
			outcome: "YES",
			title: "Election?",
		},
		{
			token_id: "u1",
			condition_id: "cu",
			status: "OPEN",
			realized_pnl: 15,
			unrealized_pnl: -5,
			avg_price: 0.8,
			outcome: "YES",
			title: "AI model?",
		},
		{
			token_id: "z1",
			condition_id: "cz",
			status: "REDEEMABLE",
			realized_pnl: -20,
			avg_price: 0.96,
			outcome: "NO",
			title: "GDP?",
		},
	];
	const ledger = reconcileLedger(raw, 280);
	const tradesW: TradeRowV2[] = [
		{
			transaction_hash: "0x1",
			token_id: "w1",
			condition_id: "cw",
			side: "BUY",
			size: 100,
			price: 0.4,
			timestamp: 100,
		},
		{
			transaction_hash: "0x2",
			token_id: "w1",
			condition_id: "cw",
			side: "SELL",
			size: 100,
			price: 0.6,
			timestamp: 500,
		},
	];
	const tradesO: TradeRowV2[] = [
		{
			transaction_hash: "0x3",
			token_id: "o1",
			condition_id: "co",
			side: "BUY",
			size: 50,
			price: 0.5,
			timestamp: 100,
		},
		{
			transaction_hash: "0x4",
			token_id: "o1",
			condition_id: "co",
			side: "SELL",
			size: 50,
			price: 0.8,
			timestamp: 500,
		},
	];
	const recon = new Map([
		...reconstructTokenFills("cw", tradesW, [], 1000).entries(),
		...reconstructTokenFills("co", tradesO, [], 1000).entries(),
	]);
	const wf = buildDeltaRepWaterfall(
		ledger.rows,
		recon,
		new Set(["cp"]),
		new Set(["ce"]),
		280,
	);
	assert.equal(wf.closurePass, true);
	assert.ok(Math.abs(wf.waterfallSumErrorUsd) < 1e-6);
	assert.equal(wf.summedTotalPnlUsd, 280);
	assert.equal(wf.waterfallSumUsd, 280);
	assert.equal(wf.rawOpenLockedRealizedUsd, 50);
	assert.equal(wf.rawOpenUnrealizedUsd, 20);
	const byKey = Object.fromEntries(wf.buckets.map((b) => [b.key, b.usd]));
	assert.equal(byKey["1_ETHICS_BLOCKED"], 100);
	assert.equal(byKey["2_SAME_COND_PAIRED_YES_NO"], 50);
	assert.equal(byKey["3_DEEP_ACTIVE_ROUNDTRIP_BUY_SELL"], 35); // w1=20 + o1=15
	assert.equal(byKey["4_DEEP_RESIDUAL_HOLD_TO_SETTLE"], 60); // w1=80-20
	assert.equal(byKey["5_OPEN_LOCKED_PARTIAL_SELL"], 35); // o1=(35-15) + u1=15
	assert.equal(byKey["6_OPEN_UNREALIZED_MTM"], 20); // o1=25 + u1=-5
	assert.equal(byKey["7_UNWALKED_CLOSED_REDEEMABLE"], -20);
});
