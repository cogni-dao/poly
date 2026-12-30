// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type BacktestTrade,
	bucketProb,
	calcLiveTakerFee,
	classifyPrototypeVerdict,
	computeEventClusteredStats,
	digitalAboveProb,
	europeanTouchProb,
	evaluateBarrierTailSignal,
	evaluateCarrySignal,
	normCdf,
	oneTouchReflectionProb,
	parseCryptoMarketSpec,
	studentT3Cdf,
} from "./backtest-crypto-barrier-carry";

describe("backtest-crypto-barrier-carry pure math & gates", () => {
	it("computes normal and variance-1 Student-t(nu=3) CDFs with heavier far tails", () => {
		assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-6);
		assert.ok(Math.abs(studentT3Cdf(0) - 0.5) < 1e-6);
		assert.ok(Math.abs(studentT3Cdf(-2.5) + studentT3Cdf(2.5) - 1) < 1e-9);
		assert.ok(1 - studentT3Cdf(3) > 1 - normCdf(3));
	});

	it("prices one-touch reflection at 2x European probability away from the barrier", () => {
		const eu = europeanTouchProb(48_000, 54_000, 0.6, 3 / 365, false);
		const ot = oneTouchReflectionProb(48_000, 54_000, 0.6, 3 / 365, false);
		assert.ok(eu > 0.01 && eu < 0.25);
		assert.ok(Math.abs(ot / eu - 2) < 1e-9);
		assert.ok(
			oneTouchReflectionProb(48_000, 48_001, 0.8, 10 / 365, false) > 0.999,
		);
		assert.ok(
			Math.abs(
				oneTouchReflectionProb(48_000, 48_000, 0.8, 10 / 365, false) - 1,
			) < 1e-6,
		);
	});

	it("prices digital and bucket probabilities consistently", () => {
		const pAbove = digitalAboveProb(50_000, 50_000, 0.6, 1 / 365, "above");
		const pBelow = digitalAboveProb(50_000, 50_000, 0.6, 1 / 365, "below");
		assert.ok(Math.abs(pAbove + pBelow - 1) < 1e-9);
		const pIn = bucketProb(50_000, 48_000, 52_000, 0.6, 2 / 365);
		assert.ok(pIn > 0.3 && pIn < 0.9);
	});

	it("calculates live Polymarket crypto taker fee fd={r:0.01, e:1, to:true}", () => {
		assert.ok(Math.abs(calcLiveTakerFee(100, 0.5) - 0.25) < 1e-9);
		assert.ok(Math.abs(calcLiveTakerFee(100, 0.1) - 0.09) < 1e-9);
		assert.equal(calcLiveTakerFee(100, 0), 0);
		assert.equal(calcLiveTakerFee(100, 1), 0);
	});

	it("parses barrier, daily/hourly above, and 1h/4h/1d updown while excluding 5m/15m", () => {
		const end = Math.floor(Date.UTC(2026, 11, 22, 5, 0, 0) / 1000);
		const bDip = parseCryptoMarketSpec(
			"Will Bitcoin dip to $46,000 November 30-December 6?",
			"btc-dip-46k",
			"ev",
			end,
		);
		assert.equal(bDip.family, "crypto_barrier");
		assert.equal(bDip.symbol, "BTCUSDT");
		assert.equal(bDip.barrier, 46_000);
		assert.equal(bDip.touchDir, "down");

		const bArrow = parseCryptoMarketSpec(
			"Ethereum ↑ $1,650 in December?",
			"eth-hit",
			"ev",
			end,
		);
		assert.equal(bArrow.kind, "barrier");
		assert.equal(bArrow.barrier, 1_650);
		assert.equal(bArrow.touchDir, "up");

		const dAb = parseCryptoMarketSpec(
			"Will the price of Bitcoin be above $50,000 on December 6?",
			"btc-above-50k",
			"ev",
			end,
		);
		assert.equal(dAb.family, "crypto_daily_above");
		assert.equal(dAb.strike, 50_000);

		const hAb = parseCryptoMarketSpec(
			"Bitcoin above 59,000 on November 28, 5PM ET?",
			"bitcoin-above-59000-5pm-et",
			"ev",
			end,
		);
		assert.equal(hAb.family, "crypto_hourly_above");

		const u4h = parseCryptoMarketSpec(
			"SOL Up or Down - December 4, 12:00PM-4:00PM ET",
			"sol-updown-4h-123",
			"ev",
			end,
		);
		assert.equal(u4h.family, "crypto_intraday_updown");
		assert.equal(u4h.kind, "updown");
		assert.equal(u4h.intervalSec, 14_400);

		const u5m = parseCryptoMarketSpec(
			"BTC Up or Down 5m",
			"btc-updown-5m-123",
			"ev",
			end,
		);
		assert.equal(u5m.kind, "unknown");
		assert.equal(u5m.skipReason, "excluded_5m_15m");
	});

	it("gates Leg 1 strictly pre-touch, >=6h remaining, and on reflection discount", () => {
		const blockedTouch = evaluateBarrierTailSignal({
			pAsk: 0.1,
			spot: 51_000,
			barrier: 48_000,
			sigma7d: 0.8,
			sigma24h: 0.75,
			tRemSec: 2 * 86_400,
			alreadyTouched: true,
			isNo: false,
		});
		assert.equal(blockedTouch.trigger, false);
		assert.equal(blockedTouch.reason, "post_touch_blocked");

		const blockedRem = evaluateBarrierTailSignal({
			pAsk: 0.1,
			spot: 51_000,
			barrier: 48_000,
			sigma7d: 0.8,
			sigma24h: 0.75,
			tRemSec: 3600,
			alreadyTouched: false,
			isNo: false,
		});
		assert.equal(blockedRem.trigger, false);
		assert.equal(blockedRem.reason, "rem_lt_6h");

		const ok = evaluateBarrierTailSignal({
			pAsk: 0.04,
			spot: 51_500,
			barrier: 48_000,
			sigma7d: 0.85,
			sigma24h: 0.8,
			tRemSec: 3 * 86_400,
			alreadyTouched: false,
			isNo: false,
			minEdge: 0.03,
		});
		assert.equal(ok.trigger, true);
		assert.ok(ok.modelProb > 0.25);
		assert.ok(ok.edge > 0.2);
	});

	it("gates Leg 2 using conservative min(BS, t3) and bans >0.995 dust", () => {
		const dust = evaluateCarrySignal({
			pAsk: 0.997,
			pBs7d: 0.9999,
			pBs24h: 0.9999,
			pT3_7d: 0.9999,
			pT3_24h: 0.9999,
			tRemSec: 3600,
		});
		assert.equal(dust.trigger, false);
		assert.equal(dust.reason, "price_out_of_band");

		const failMin = evaluateCarrySignal({
			pAsk: 0.96,
			pBs7d: 0.99,
			pBs24h: 0.99,
			pT3_7d: 0.962,
			pT3_24h: 0.99,
			tRemSec: 3600,
			minCarryEdge: 0.005,
		});
		assert.equal(failMin.trigger, false);
		assert.equal(failMin.modelProb, 0.962);

		const pass = evaluateCarrySignal({
			pAsk: 0.96,
			pBs7d: 0.99,
			pBs24h: 0.985,
			pT3_7d: 0.98,
			pT3_24h: 0.978,
			tRemSec: 3600,
			minCarryEdge: 0.005,
		});
		assert.equal(pass.trigger, true);
		assert.equal(pass.modelProb, 0.978);
	});

	it("computes event-clustered H1/H2 stats and classifies all 3 verdicts cleanly", () => {
		const mk = (i: number, pnl: number, endSec: number): BacktestTrade => ({
			conditionId: `c${i}`,
			eventId: `e${i}`,
			family: "crypto_barrier",
			outcome: "Yes",
			leg: "barrier_tail",
			signalTs: endSec - 3600,
			execTs: endSec - 3540,
			endSec,
			pSignal: 0.1,
			pExec: 0.1,
			modelProb: 0.25,
			won: pnl > 0,
			notionalUsd: 50,
			feeUsd: 0.45,
			netPnlUsd: pnl,
			title: "t",
		});
		const trades = Array.from({ length: 24 }, (_, i) =>
			mk(i, i % 3 === 0 ? 40 : 10, 1_795_000_000 + i * 3600),
		);
		const stats = computeEventClusteredStats(trades);
		assert.equal(stats.nEvents, 24);
		assert.ok(stats.h1PnlUsd > 0 && stats.h2PnlUsd > 0);
		assert.ok(stats.exBest3Usd > 0 && stats.eventTStat >= 1.5);
		assert.equal(
			classifyPrototypeVerdict([{ name: "leg1", stats60s: stats }]).verdict,
			"CONDITIONAL_GO",
		);

		const losers = Array.from({ length: 22 }, (_, i) =>
			mk(i, -5, 1_795_000_000 + i * 3600),
		);
		assert.equal(
			classifyPrototypeVerdict([
				{ name: "leg1", stats60s: computeEventClusteredStats(losers) },
			]).verdict,
			"BASELINE_REJECTED",
		);

		const thin = [mk(0, 100, 1_795_000_000)];
		assert.equal(
			classifyPrototypeVerdict([
				{ name: "leg1", stats60s: computeEventClusteredStats(thin) },
			]).verdict,
			"UNPROVEN",
		);
	});
});
