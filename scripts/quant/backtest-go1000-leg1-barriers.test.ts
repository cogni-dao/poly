// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type BacktestTrade,
	type BarrierMarketCandidate,
	bonferroniTThreshold,
	classifyLeg1Verdict,
	computeEventClusteredStats,
	evaluateBarrierTailVariant,
	isSpotCrossedBarrier,
	oneTouchGbmProb,
	oneTouchReflectionProb,
	pickEventMarketsCausal,
	STRATEGY_FLAG,
} from "./backtest-go1000-leg1-barriers";

describe("backtest-go1000-leg1-barriers pure math & causal gates", () => {
	it("carries explicit paper-only taker flag", () => {
		assert.match(STRATEGY_FLAG, /TAKER — PAYS FEE, BLOCKED ON PROD/);
		assert.match(STRATEGY_FLAG, /PAPER ONLY/);
	});

	it("prices exact GBM martingale one-touch asymmetrically vs zero-drift reflection", () => {
		const refUp = oneTouchReflectionProb(100, 110, 0.8, 0.1, false);
		const gbmUp = oneTouchGbmProb(100, 110, 0.8, 0.1, "up");
		assert.ok(gbmUp > 0 && gbmUp < refUp);

		const refDn = oneTouchReflectionProb(100, 90, 0.8, 0.1, false);
		const gbmDn = oneTouchGbmProb(100, 90, 0.8, 0.1, "down");
		assert.ok(gbmDn > refDn && gbmDn < 1);

		assert.equal(oneTouchGbmProb(110, 110, 0.8, 0.1, "up"), 1);
		assert.equal(oneTouchGbmProb(89, 90, 0.8, 0.1, "down"), 1);
	});

	it("enforces side-consistent conservative vol/t3 on NO buys vs PR #972 clone", () => {
		const base = {
			pAsk: 0.2,
			spot: 100,
			barrier: 112,
			touchDir: "up" as const,
			sigma7d: 0.9,
			sigma24h: 0.5,
			tRemSec: 3 * 86_400,
			alreadyTouched: false,
			isNo: true,
			minEdge: 0.03,
		};
		const cloneNo = evaluateBarrierTailVariant({
			...base,
			mode: "clone_pr972",
		});
		const consNo = evaluateBarrierTailVariant({
			...base,
			mode: "side_consistent_conservative",
		});
		assert.ok(consNo.modelProb < cloneNo.modelProb);

		const yesBase = { ...base, isNo: false, barrier: 120 };
		const cloneYes = evaluateBarrierTailVariant({
			...yesBase,
			mode: "clone_pr972",
		});
		const consYes = evaluateBarrierTailVariant({
			...yesBase,
			mode: "side_consistent_conservative",
		});
		assert.ok(consYes.modelProb <= cloneYes.modelProb);
	});

	it("blocks entries when spot has already crossed barrier even if touchSec is null", () => {
		assert.equal(isSpotCrossedBarrier("up", 100_000, 100_000), true);
		assert.equal(isSpotCrossedBarrier("down", 79_999, 80_000), true);
		const sig = evaluateBarrierTailVariant({
			pAsk: 0.1,
			spot: 100_500,
			barrier: 100_000,
			touchDir: "up",
			sigma7d: 0.8,
			sigma24h: 0.8,
			tRemSec: 2 * 86_400,
			alreadyTouched: false,
			isNo: false,
			mode: "gbm_martingale",
		});
		assert.equal(sig.trigger, false);
		assert.equal(sig.reason, "post_touch_blocked");
	});

	it("picks event markets strictly causally without inspecting winnerIdx", () => {
		const mk = (
			cid: string,
			barrier: number,
			winnerIdx: 0 | 1,
		): BarrierMarketCandidate => ({
			conditionId: cid,
			eventId: "ev1",
			eventSlug: "ev1",
			title: `BTC reach $${barrier}`,
			endSec: 1_800_000_000,
			startSec: 1_799_000_000,
			outcomes: ["Yes", "No"],
			tokenIds: [`t0-${cid}`, `t1-${cid}`],
			winnerIdx,
			spec: {
				family: "crypto_barrier",
				symbol: "BTCUSDT",
				barrier,
				touchDir: "up",
				windowStartSec: 1_799_000_000,
			},
		});
		const mktsA = [
			mk("far", 250_000, 0),
			mk("mid", 112_000, 0),
			mk("near", 100_500, 0),
		];
		const mktsB = [
			mk("far", 250_000, 1),
			mk("mid", 112_000, 1),
			mk("near", 100_500, 1),
		];
		const spots = new Map([
			["far", { spot: 100_000, sigma7d: 0.7 }],
			["mid", { spot: 100_000, sigma7d: 0.7 }],
			["near", { spot: 100_000, sigma7d: 0.7 }],
		]);
		const pickA = pickEventMarketsCausal(mktsA, spots, 1);
		const pickB = pickEventMarketsCausal(mktsB, spots, 1);
		assert.equal(pickA.length, 1);
		assert.equal(pickA[0]?.conditionId, pickB[0]?.conditionId);
		assert.equal(pickA[0]?.conditionId, "mid");
	});

	it("computes Bonferroni t threshold, Brier scores, and scoped verdicts", () => {
		const t12 = bonferroniTThreshold(12, 2);
		assert.ok(t12 > 2.5 && t12 < 2.8);

		const mk = (i: number, pnl: number, won: boolean): BacktestTrade => ({
			conditionId: `c${i}`,
			eventId: `e${i}`,
			symbol: "BTCUSDT",
			outcome: "Yes",
			isNo: false,
			touchDir: "up",
			horizonBucket: "le_7d",
			leg: "L1_cons",
			signalTs: 1_795_000_000 + i * 3600,
			execTs: 1_795_000_060 + i * 3600,
			endSec: 1_795_086_400 + i * 3600,
			pSignal: 0.15,
			pExec: 0.15,
			modelProb: 0.25,
			won,
			notionalUsd: 50,
			feeUsd: 0.06,
			netPnlUsd: pnl,
			title: "t",
		});

		const winners = Array.from({ length: 34 }, (_, i) =>
			mk(i, i % 3 === 0 ? 120 : -50, i % 3 === 0),
		);
		const st = computeEventClusteredStats(winners);
		assert.equal(st.nEvents, 34);
		assert.ok(st.modelBrier !== null && st.mktBrier !== null);

		const strong = Array.from({ length: 34 }, (_, i) =>
			mk(i, i % 2 === 0 ? 20 : 18, true),
		);
		assert.equal(
			classifyLeg1Verdict(
				[{ name: "v1", stats60s: computeEventClusteredStats(strong) }],
				340,
				12,
			).verdict,
			"CONDITIONAL_GO",
		);

		const losers = Array.from({ length: 34 }, (_, i) => mk(i, -10, false));
		assert.equal(
			classifyLeg1Verdict(
				[{ name: "v1", stats60s: computeEventClusteredStats(losers) }],
				340,
				12,
			).verdict,
			"BASELINE_REJECTED",
		);

		assert.equal(
			classifyLeg1Verdict(
				[
					{
						name: "v1",
						stats60s: computeEventClusteredStats([mk(0, 50, true)]),
					},
				],
				340,
				12,
			).verdict,
			"UNPROVEN",
		);
	});
});
