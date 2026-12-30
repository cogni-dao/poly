// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	calcLiveTakerFee,
	classifyL2ShadowVerdict,
	computeMaxDeployableCarryUsd,
	computeModelProbs,
	computePrintVsL2Comparison,
	computeRiskCapSummary,
	evaluateCarrySignal,
	isBarrierAlreadyTouched,
	normalizeBook,
	oneTouchGbmProb,
	oneTouchReflectionProb,
	parseCryptoMarketSpec,
	STRATEGY_FLAG,
	selectStratifiedCarryWatch,
	walkAskNotional,
} from "./shadow-go1000-l2-carry";

describe("shadow-go1000-l2-carry pure math & L2 checks", () => {
	it("carries explicit paper-only taker flag", () => {
		assert.match(STRATEGY_FLAG, /TAKER — PAYS FEE, BLOCKED ON PROD/);
		assert.match(STRATEGY_FLAG, /PAPER ONLY/);
	});

	it("walks multi-level ask books for exact dollar-notional VWAP and dust filter", () => {
		const asks = [
			{ price: 0.96, size: 50 }, // $48
			{ price: 0.97, size: 100 }, // $97
			{ price: 0.996, size: 500 },
		];
		const w100 = walkAskNotional(asks, 100);
		assert.equal(w100.fillable, true);
		assert.equal(w100.levelsUsed, 2);
		assert.equal(w100.meetsDustFilter, true);
		const expectedSh = 50 + (100 - 48) / 0.97;
		assert.ok(Math.abs((w100.vwap ?? 0) - 100 / expectedSh) < 2e-4);

		const wBig = walkAskNotional(asks.slice(0, 2), 200);
		assert.equal(wBig.fillable, false);
		assert.equal(wBig.usdFilled, 145);

		const dust = walkAskNotional([{ price: 0.98, size: 20 }], 15);
		assert.equal(dust.fillable, true);
		assert.equal(dust.meetsDustFilter, false);
	});

	it("stops max deployable carry USD cleanly at 0.995 dust ceiling or edge floor", () => {
		const asks = [
			{ price: 0.97, size: 60 }, // edge ~ 0.99 - 0.97 - 0.00029 = 0.0197
			{ price: 0.985, size: 60 }, // edge ~ 0.99 - 0.985 - 0.00015 = 0.00485 < 0.005
			{ price: 0.996, size: 200 },
		];
		const dep = computeMaxDeployableCarryUsd(
			asks,
			0.99,
			{ r: 0.01, e: 1, to: true },
			0.005,
			0.995,
		);
		assert.ok(Math.abs(dep - 58.2) < 0.05);

		const thin = computeMaxDeployableCarryUsd(
			[{ price: 0.97, size: 30 }],
			0.99,
			{ r: 0.01, e: 1, to: true },
			0.005,
			0.995,
		);
		assert.equal(thin, 0);
	});

	it("computes live Polymarket taker fees for r=0.01, r=0.05, and null fd", () => {
		assert.equal(calcLiveTakerFee(100, 0.5, { r: 0.01, e: 1, to: true }), 0.25);
		assert.equal(calcLiveTakerFee(100, 0.5, { r: 0.05, e: 1, to: true }), 1.25);
		assert.equal(
			calcLiveTakerFee(100, 0.97, { r: 0.01, e: 1, to: true }),
			0.0291,
		);
		assert.equal(calcLiveTakerFee(100, 0.5, null), 0);
	});

	it("detects causal barrier touches and suspect already-touched price anomalies", () => {
		const endDec = Math.floor(Date.UTC(2027, 0, 1, 5, 0, 0) / 1000);
		const startDec = Math.floor(Date.UTC(2026, 11, 1, 0, 0, 0) / 1000);
		const specUp = parseCryptoMarketSpec(
			"What price will Bitcoin hit in December?",
			"btc-hit-100k",
			"ev",
			endDec,
			startDec,
			"↑ $100,000",
		);
		assert.equal(specUp.family, "crypto_barrier");
		assert.equal(specUp.barrier, 100_000);
		assert.equal(specUp.touchDir, "up");
		assert.equal(specUp.windowStartSec, startDec);

		assert.equal(isBarrierAlreadyTouched(specUp, 100_500, []).touched, true);
		assert.equal(
			isBarrierAlreadyTouched(specUp, 95_000, [
				{
					openMs: Date.UTC(2026, 11, 2, 12, 0, 0),
					open: 96_000,
					high: 100_100,
					low: 95_000,
					close: 97_000,
					closeMs: Date.UTC(2026, 11, 2, 13, 0, 0),
				},
			]).touched,
			true,
		);
		const safe = isBarrierAlreadyTouched(specUp, 90_000, [], [], 0.99, 0.12);
		assert.equal(safe.touched, false);
		assert.equal(safe.suspectAlreadyTouched, true);

		const specDown = parseCryptoMarketSpec(
			"Will Solana dip to $120 in December?",
			"sol-dip-120",
			"ev",
			1_800_000_000,
			1_796_000_000,
		);
		assert.equal(specDown.symbol, "SOLUSDT");
		assert.equal(specDown.touchDir, "down");
		assert.equal(isBarrierAlreadyTouched(specDown, 119.5, []).touched, true);
		assert.equal(isBarrierAlreadyTouched(specDown, 140, []).touched, false);
	});

	it("parses BTC/ETH/SOL/XRP families and excludes 5m/15m updown", () => {
		const end = Math.floor(Date.UTC(2026, 11, 30, 17, 0, 0) / 1000);
		const daily = parseCryptoMarketSpec(
			"Will XRP be above $2.50 on December 30?",
			"xrp-above-250",
			"xrp-above-on-december-30",
			end,
		);
		assert.equal(daily.family, "crypto_daily_above");
		assert.equal(daily.symbol, "XRPUSDT");
		assert.equal(daily.strike, 2.5);

		const u5m = parseCryptoMarketSpec(
			"Bitcoin Up or Down 5m",
			"btc-updown-5m",
			"ev",
			end,
		);
		assert.equal(u5m.kind, "unknown");
		assert.equal(u5m.skipReason, "excluded_5m_15m");

		const u4h = parseCryptoMarketSpec(
			"ETH Up or Down - December 30, 12:00PM-4:00PM ET",
			"eth-updown-4h",
			"ev",
			end,
		);
		assert.equal(u4h.kind, "updown");
		assert.equal(u4h.intervalSec, 14_400);
	});

	it("normalizes CLOB books, computes print-vs-L2 mirage, risk caps, and scoped verdicts", () => {
		const bk = normalizeBook({
			market: "0x1",
			asset_id: "tok1",
			tick_size: "0.001",
			bids: [{ price: "0.96", size: "120" }],
			asks: [
				{ price: "0.98", size: "60" },
				{ price: "0.97", size: "60" },
			],
		});
		assert.equal(bk.bestAsk, 0.97);
		assert.equal(bk.bestBid, 0.96);
		assert.equal(bk.spread, 0.01);

		const pv = computePrintVsL2Comparison([
			{
				lastPrint: 0.965,
				printAgeSec: 12,
				bestAsk: 0.975,
				vwap100: 0.985,
				printTriggers: true,
				bestAskTriggers: true,
				vwap100Triggers: false,
			},
			{
				lastPrint: 0.96,
				printAgeSec: 20,
				bestAsk: 0.965,
				vwap100: 0.968,
				printTriggers: true,
				bestAskTriggers: true,
				vwap100Triggers: true,
			},
		]);
		assert.equal(pv.mirageRatePct, 50);
		assert.equal(pv.medianBestAskMinusPrintCents, 0.75);

		const rc = computeRiskCapSummary(
			[
				{
					conditionId: "c1",
					eventId: "e1",
					symbol: "BTCUSDT",
					endDate: "2026-12-31",
					family: "crypto_daily_above",
					outcome: "Yes",
					modelProb: 0.99,
					vwap100: 0.97,
					bestAsk: 0.97,
					feePerSh100: 0.0003,
					maxDeployUsd: 250,
				},
				{
					conditionId: "c2",
					eventId: "e1",
					symbol: "BTCUSDT",
					endDate: "2026-12-31",
					family: "crypto_daily_above",
					outcome: "Yes",
					modelProb: 0.992,
					vwap100: 0.972,
					bestAsk: 0.972,
					feePerSh100: 0.0003,
					maxDeployUsd: 150,
				},
			],
			100,
		);
		assert.equal(rc.uncappedNotionalUsd, 200);
		assert.equal(rc.eventCappedNotionalUsd, 100);
		assert.ok((rc.breakevenWinRatePct ?? 0) > 97);
		assert.ok((rc.medianQuarterKellyPct ?? 0) > 10);

		const vUnp = classifyL2ShadowVerdict({
			liveMarketsScanned: 20,
			printVsL2: pv,
			stillEdgePositive60sPct: null,
			medianVwap100Drift60sCents: null,
			maxTotalDeployableUsd: 0,
		});
		assert.equal(vUnp.verdict, "UNPROVEN");
		assert.equal(vUnp.flag, STRATEGY_FLAG);

		// Sanity: GBM up-barrier is strictly below zero-log-drift reflection.
		const ref = oneTouchReflectionProb(100, 110, 0.8, 0.1, false);
		const gbm = oneTouchGbmProb(100, 110, 0.8, 0.1, "up");
		assert.ok(gbm > 0 && gbm < ref);
		assert.equal(
			evaluateCarrySignal({
				pAsk: 0.997,
				pBs7d: 0.9999,
				pBs24h: 0.9999,
				pT3_7d: 0.9999,
				pT3_24h: 0.9999,
				tRemSec: 3600,
			}).reason,
			"price_out_of_band",
		);
	});

	it("stratifies carry candidates across families so barriers do not starve daily_above", () => {
		const mk = (
			family:
				| "crypto_barrier"
				| "crypto_daily_above"
				| "crypto_hourly_above"
				| "crypto_intraday_updown",
			vol: number,
		) => ({ spec: { family }, volumeUsd: vol });
		const carryBand = [
			...Array.from({ length: 40 }, (_, i) => mk("crypto_barrier", 1000 + i)),
			...Array.from({ length: 30 }, (_, i) =>
				mk("crypto_daily_above", 100 + i),
			),
			...Array.from({ length: 5 }, (_, i) => mk("crypto_hourly_above", 50 + i)),
		];
		const res = selectStratifiedCarryWatch(carryBand, [], 40);
		assert.equal(res.selected.length, 40);
		const nDaily = res.selected.filter(
			(x) => x.spec.family === "crypto_daily_above",
		).length;
		const nBar = res.selected.filter(
			(x) => x.spec.family === "crypto_barrier",
		).length;
		const nHr = res.selected.filter(
			(x) => x.spec.family === "crypto_hourly_above",
		).length;
		assert.ok(nDaily >= 16);
		assert.ok(nBar >= 14);
		assert.equal(nHr, 5);
		assert.equal(res.carryBandCounts.daily_above, 30);
	});

	it("wires computeModelProbs directly into evaluateCarrySignal without missing keys", () => {
		const spec = parseCryptoMarketSpec(
			"Will Bitcoin be above $80,000 on December 30?",
			"btc-above-80k",
			"bitcoin-above-on-december-30",
			Math.floor(Date.UTC(2026, 11, 30, 17, 0, 0) / 1000),
		);
		const probs = computeModelProbs(
			{ favOutcome: "Yes", spec },
			100_000,
			0.5,
			0.45,
			3_600,
		);
		assert.ok(probs !== null);
		const sig = evaluateCarrySignal({
			pAsk: 0.96,
			...probs,
			tRemSec: 3_600,
			fd: { r: 0.01, e: 1, to: true },
			minCarryEdge: 0.005,
		});
		assert.equal(sig.reason, "ok");
		assert.equal(sig.trigger, true);
		assert.ok(sig.edge > 0.005);
	});
});
