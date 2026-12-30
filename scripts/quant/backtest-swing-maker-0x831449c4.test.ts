// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/backtest-swing-maker-0x831449c4.test.ts
 * Purpose: Pure offline unit tests for spike.5048 swing-maker prototype backtest.
 * Scope: Zero network calls; tests tick rounding, strict trade-through fills, causal
 *   NegRisk simplex & overshoot Layer-2 freeze, DEV-only FLB fit, capital turnover
 *   sweep-line, DSR, Bonferroni t, and non-blanket scoped verdict logic.
 * Links: https://poly.cognidao.org/work/items/spike.5048
 * @internal
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	computeCapitalTurnover,
	computeDeflatedSharpe,
	computeNegRiskSimplexSignals,
	computeOvershootSignals,
	evaluateSpikeVerdict,
	fitDevLogitFlb,
	roundToTick,
	runCausalPairedLockMarket,
	type SimMarket,
	simulateSwingOrder,
	summarizeArm,
	tBonfCrit,
} from "./backtest-swing-maker-0x831449c4";

function mkMarket(
	id: string,
	pts: Array<[number, number]>,
	settleYes: 0 | 1,
	negRisk = false,
): SimMarket {
	return {
		eventId: negRisk ? "nr-ev-1" : `ev-${id}`,
		eventTitle: `Event ${id}`,
		eventEndTs: 400_000,
		conditionId: `cid-${id}`,
		title: `Market ${id}`,
		category: "macro_econ",
		negRisk,
		yesTokenId: `tok-${id}`,
		settleYes,
		startTs: pts[0]?.[0] ?? 0,
		endTs: 400_000,
		pts: pts.map(([timestamp, price]) => ({ timestamp, price })),
		fd: { r: 0.01, e: 1, to: true },
		split: "HOLDOUT",
	};
}

test("roundToTick snaps conservatively and clamps to [0.01, 0.99]", () => {
	assert.equal(roundToTick(0.459, 0.01, "floor"), 0.45);
	assert.equal(roundToTick(0.451, 0.01, "ceil"), 0.46);
	assert.equal(roundToTick(0.002, 0.01, "floor"), 0.01);
	assert.equal(roundToTick(0.998, 0.01, "ceil"), 0.99);
});

test("simulateSwingOrder enforces strict trade-through and $0 maker fee vs taker diagnostic", () => {
	// Touching exactly 0.40 must NOT fill a BUY @ 0.40; 0.398 fills; 0.501 does NOT fill SELL @ 0.50; 0.502 fills!
	const m = mkMarket(
		"m1",
		[
			[1000, 0.42],
			[2000, 0.4], // exact touch: no fill
			[3000, 0.398], // strict trade-through BUY @ 0.40
			[4000, 0.501], // touch/within 0.001: no fill
			[5000, 0.502], // strict trade-through SELL @ 0.50
		],
		0,
	);
	const tr = simulateSwingOrder(
		m,
		{
			t: 1000,
			side: "YES",
			buyLim: 0.4,
			expireTs: 10_000,
			sellTargetDelta: 0.1,
		},
		"test",
	);
	assert.ok(tr);
	assert.equal(tr.entryTs, 3000);
	assert.equal(tr.exitTs, 5000);
	assert.equal(tr.exitType, "passive_sell");
	assert.ok(Math.abs(tr.ret - 0.25) < 1e-6); // (0.50-0.40)/0.40 = +25% maker
	assert.ok(tr.takerRetDiag < tr.ret); // taker pays half-spread + live fd
});

test("computeNegRiskSimplexSignals triggers causal NO edge on S>=1.03 overround", () => {
	const pts1: Array<[number, number]> = [
		[0, 0.45],
		[3600, 0.45],
		[7200, 0.45],
	];
	const pts2: Array<[number, number]> = [
		[0, 0.4],
		[3600, 0.4],
		[7200, 0.4],
	];
	const pts3: Array<[number, number]> = [
		[0, 0.3],
		[3600, 0.3],
		[7200, 0.3],
	];
	// sumYes = 1.15 >= 1.03 -> NO fair value > NO market price
	const b1 = mkMarket("b1", pts1, 0, true);
	const b2 = mkMarket("b2", pts2, 1, true);
	const b3 = mkMarket("b3", pts3, 0, true);
	const sigs = computeNegRiskSimplexSignals([b1, b2, b3], 0.1);
	const s1 = sigs.get("cid-b1") ?? [];
	assert.ok(s1.length >= 1);
	assert.equal(s1[0]?.side, "NO");
});

test("computeOvershootSignals freezes >16c shocks and fires stabilized 8c dip", () => {
	const stablePts: Array<[number, number]> = [];
	for (let t = 0; t <= 80 * 3600; t += 3600) {
		stablePts.push([t, 0.6]);
	}
	// Stabilized 8c dip -> should trigger YES
	stablePts.push([81 * 3600, 0.52]);
	stablePts.push([82 * 3600, 0.52]);
	const good = computeOvershootSignals(mkMarket("good", stablePts, 1));
	assert.ok(good.some((s) => s.side === "YES" && s.t === 82 * 3600));

	// Terminal 25c shock -> Layer-2 freeze blocks entry
	const shockPts = stablePts.slice(0, 81);
	shockPts.push([81 * 3600, 0.35]);
	shockPts.push([82 * 3600, 0.35]);
	const bad = computeOvershootSignals(mkMarket("bad", shockPts, 0));
	assert.ok(!bad.some((s) => s.side === "YES" && s.t === 82 * 3600));
});

test("fitDevLogitFlb, computeCapitalTurnover, DSR, tBonfCrit, and scoped verdicts", () => {
	const samples: Array<{ pNo: number; yNo: 0 | 1 }> = [];
	for (let i = 0; i < 60; i++) {
		samples.push({ pNo: 0.7, yNo: i < 50 ? 1 : 0 });
	}
	const fit = fitDevLogitFlb(samples);
	assert.ok(fit.n === 60 && fit.a > 0);

	const trades = [
		{
			arm: "a",
			eventId: "e1",
			conditionId: "c1",
			split: "HOLDOUT" as const,
			side: "NO" as const,
			entryTs: 0,
			exitTs: 10 * 86_400,
			entryPrice: 0.5,
			exitPrice: 0.6,
			exitType: "passive_sell" as const,
			shares: 200,
			costUsd: 100,
			pnlUsd: 20,
			ret: 0.2,
			takerRetDiag: 0.15,
			halfSpreadC: 1,
			m1hC: 2,
			m24hC: 5,
			macroDriftC: 5,
			mSettleC: 10,
		},
		{
			arm: "a",
			eventId: "e2",
			conditionId: "c2",
			split: "HOLDOUT" as const,
			side: "NO" as const,
			entryTs: 5 * 86_400,
			exitTs: 15 * 86_400,
			entryPrice: 0.5,
			exitPrice: 0.6,
			exitType: "pair_lock" as const,
			shares: 200,
			costUsd: 100,
			pnlUsd: 20,
			ret: 0.2,
			takerRetDiag: 0.15,
			halfSpreadC: 1,
			m1hC: 2,
			m24hC: 5,
			macroDriftC: 5,
			mSettleC: 10,
		},
	];
	const turn = computeCapitalTurnover(trades);
	assert.equal(turn.peakLockedCapitalUsd, 200);
	assert.equal(turn.medianHoldDays, 10);

	const dsr = computeDeflatedSharpe([0.05, 0.06, 0.04, 0.07, 0.05, 0.08], 8);
	assert.ok(dsr !== null && dsr >= 0 && dsr <= 1);
	const crit = tBonfCrit(25, 8);
	assert.ok(crit > 2.4 && crit < 3.2);

	const sum = summarizeArm(trades, 8);
	const v = evaluateSpikeVerdict(sum, -2.44, "test scope");
	assert.equal(v.verdict, "UNPROVEN");
	assert.equal(v.beatBp2a, true);
});

test("runCausalPairedLockMarket enforces <=0.94 pair sum, maxImbalance=1, MERGE lock, and >12c freeze", () => {
	// Baseline pHat = 0.50 -> yesBid=0.46, noBid=0.46 (sum=0.92 <= 0.94).
	// Trades swing 0.44 -> 0.56 -> 0.44 -> 0.56 -> fills YES + NO pairs & merges immediately!
	const pts: Array<[number, number]> = [];
	for (let h = 0; h <= 73; h++) pts.push([h * 3600, 0.5]);
	const pHat = new Map<number, number>();
	pHat.set(74 * 3600, 0.5);
	pts.push([74 * 3600 + 600, 0.44]); // fills YES @ 0.46
	pts.push([74 * 3600 + 1200, 0.44]); // blocked by maxImbalance=1!
	pts.push([74 * 3600 + 1800, 0.56]); // fills NO @ 0.46 -> MERGE pair (+$0.08)!
	const tr = runCausalPairedLockMarket(mkMarket("lock", pts, 1), pHat);
	assert.ok(tr);
	assert.equal(tr.totalLots, 2);
	assert.equal(tr.mergedPairs, 1);
	assert.equal(tr.exitType, "pair_lock");
	assert.ok(Math.abs(tr.ret - 0.08 / 0.92) < 1e-6);

	// >12c jump at t=72h (tStart) triggers 6h Layer-2 freeze (72..78h); 73h/74h prints must be ignored!
	const shockPts: Array<[number, number]> = [];
	for (let h = 0; h <= 71; h++) shockPts.push([h * 3600, 0.5]);
	shockPts.push([72 * 3600, 0.3]); // -20c jump detected at tStart=72h -> freeze 72..78h
	shockPts.push([73 * 3600, 0.44]); // during freeze -> ignored
	shockPts.push([74 * 3600, 0.44]); // during freeze -> ignored
	const frozen = runCausalPairedLockMarket(
		mkMarket("frozen", shockPts, 0),
		new Map([[74 * 3600, 0.5]]),
	);
	assert.equal(frozen, null);
});

test("computeNegRiskSimplexSignals maxLagSec=600 blocks stale brackets and fillBuffer=0.02 rejects 1c dips", () => {
	// b1 stops updating at t=0; at t=3600 b1 lag is 3600s > maxLagSec=600s -> no signal at t=3600
	const b1 = mkMarket("lag1", [[0, 0.45]], 0, true);
	const b2 = mkMarket(
		"lag2",
		[
			[0, 0.4],
			[3600, 0.4],
			[7200, 0.4],
		],
		1,
		true,
	);
	const b3 = mkMarket(
		"lag3",
		[
			[0, 0.3],
			[3600, 0.3],
			[7200, 0.3],
		],
		0,
		true,
	);
	const strict =
		computeNegRiskSimplexSignals([b1, b2, b3], 0.1, 600).get("cid-lag1") ?? [];
	const loose =
		computeNegRiskSimplexSignals([b1, b2, b3], 0.1, 7200).get("cid-lag1") ?? [];
	assert.ok(!strict.some((s) => s.t === 3600 || s.t === 7200));
	assert.ok(loose.some((s) => s.t === 3600));

	// 1c dip below buyLim=0.40 (0.39) must NOT fill with fillBuffer=0.02; 0.37 (<0.38) fills; 0.51 no exit; 0.53 fills
	const m = mkMarket(
		"buf",
		[
			[1000, 0.42],
			[2000, 0.39], // 1c dip: rejected under fillBuffer=0.02
			[3000, 0.37], // 3c trade-through: fills BUY @ 0.40
			[4000, 0.51], // 1c above sellLim=0.50: rejected under fillBuffer=0.02
			[5000, 0.53], // 3c above sellLim=0.50: fills SELL @ 0.50
		],
		0,
	);
	const tr = simulateSwingOrder(
		m,
		{
			t: 1000,
			side: "YES",
			buyLim: 0.4,
			expireTs: 10_000,
			sellTargetDelta: 0.1,
		},
		"buf",
		false,
		0,
		false,
		0.02,
		false,
	);
	assert.ok(tr);
	assert.equal(tr.entryTs, 3000);
	assert.equal(tr.exitTs, 5000);
	assert.equal(tr.exitType, "passive_sell");
});

test("simulateSwingOrder takerEntry=true charges live fd fee (r=0.05, e=1) and exits passively at +10c", () => {
	const m: SimMarket = {
		...mkMarket(
			"taker",
			[
				[1000, 0.4], // enters taker at 0.40 + 0.01 = 0.41
				[2000, 0.515], // passive SELL target = 0.51; 0.515 > 0.511 fills
			],
			0,
		),
		fd: { r: 0.05, e: 1, to: true },
	};
	const tr = simulateSwingOrder(
		m,
		{
			t: 1000,
			side: "YES",
			buyLim: 0.39,
			expireTs: 10_000,
			sellTargetDelta: 0.1,
			sigSumYes: 0.94,
		},
		"taker_arm",
		false,
		0,
		false,
		0.001,
		true,
	);
	assert.ok(tr);
	assert.equal(tr.entryTs, 1000);
	assert.equal(tr.entryPrice, 0.41);
	assert.equal(tr.exitPrice, 0.51);
	assert.equal(tr.exitType, "passive_sell");
	assert.equal(tr.sigSumYes, 0.94);
	// fee rounds to 5 decimals (0.01210); net per share = 0.10 - 0.0121 = 0.0879
	const expectedFee = Math.round(0.05 * 0.41 * 0.59 * 100_000) / 100_000;
	const expectedRet = (0.51 - 0.41 - expectedFee) / (0.41 + expectedFee);
	assert.ok(Math.abs(tr.ret - expectedRet) < 1e-6);
	assert.ok(tr.ret > 0);
});
