// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
	ABLATION_ARMS,
	CUMULATIVE_TRIALS,
	classifyDynamicCancelVerdict,
	classifyFeeDateRegime,
	classifyFinePriceBand,
	classifyGo1000Asset,
	classifyGo1000Family,
	classifyGo1000Position,
	computeArmStats,
	computeCausalJumpRegime,
	computeCscvPbo,
	computeFiveTermMarkout,
	DEFAULT_NOTIONAL_USD,
	deflatedSharpeRatio,
	directionalLogDist,
	finalizeTrap13,
	type Kline,
	LIVE_CRYPTO_FD,
	MAX_RESULT_BYTES,
	parseCliArgs,
	priceJumpAugmentedBarrierYes,
	reconstructGo1000ConditionFills,
	runFixtureMode,
	type SimulatedTrade,
	serializeBounded,
	simulateDynamicCancelMakerFill,
	studentTBonfThreshold,
	type TradePrint,
} from "./go1000-attribution-dynamic-cancel";

const HOUR_MS = 3_600_000;

function makeBar(
	closeMs: number,
	o: number,
	h: number,
	l: number,
	c: number,
): Kline {
	return {
		openMs: closeMs - 60_000,
		open: o,
		high: h,
		low: l,
		close: c,
		closeMs,
	};
}

describe("go1000-attribution-dynamic-cancel", () => {
	it("stays standalone, permission-safe, and untouched relative to lockbox", () => {
		const src = readFileSync(
			resolve("scripts/quant/go1000-attribution-dynamic-cancel.ts"),
			"utf8",
		);
		assert.doesNotMatch(
			src,
			/from\s+["']\.\/(?:go1000-barrier-corpus-expand|go1000-vrp-l2-shadow|polymarket-research-lib)/,
		);
		assert.doesNotMatch(
			src,
			/from\s+["'](?:node:)?(?:child_process|worker_threads|inspector|vm|v8|cluster|repl|module|wasi)["']/,
		);
		assert.doesNotMatch(src, /cd7425ab858c/);
		assert.equal(ABLATION_ARMS.length, 18);
		assert.equal(CUMULATIVE_TRIALS, 75);
	});

	it("parses CLI args cleanly and rejects invalid flags", () => {
		assert.equal(parseCliArgs([]).mode, "fixture");
		assert.equal(
			parseCliArgs([
				"--mode",
				"attribution",
				"--max-backfill-conditions",
				"200",
			]).maxBackfillConditions,
			200,
		);
		assert.throws(() => parseCliArgs(["--mode", "bad"]));
		assert.throws(() => parseCliArgs(["--wallet", "not-an-address"]));
	});

	it("classifies contract families, assets, price bands, and fee regimes", () => {
		assert.equal(
			classifyGo1000Family({ title: "Will Bitcoin reach $120k in December?" }),
			"barrier",
		);
		assert.equal(
			classifyGo1000Family({
				title: "Will BTC be above $100,000 on December 20?",
			}),
			"daily_above",
		);
		assert.equal(
			classifyGo1000Family({
				title: "Will Bitcoin be above $95,000 at 3pm ET on Dec 20?",
			}),
			"hourly_above",
		);
		assert.equal(
			classifyGo1000Family({ title: "Bitcoin Up or Down 15m" }),
			"updown_5m15m",
		);
		assert.equal(
			classifyGo1000Family({ title: "Ethereum Up or Down 1h" }),
			"updown_1h4h1d",
		);
		assert.equal(
			classifyGo1000Family({ title: "Bitcoin price between $90,000-$92,000?" }),
			"bucket",
		);
		assert.equal(
			classifyGo1000Family({ title: "Will Democrats win Senate?" }),
			"non_crypto",
		);

		assert.equal(
			classifyGo1000Asset({ title: "Will Bitcoin hit $100k?" }).asset,
			"BTC",
		);
		assert.equal(
			classifyGo1000Asset({ title: "Will Ethereum dip to $2,000?" }).asset,
			"ETH",
		);
		assert.equal(
			classifyGo1000Asset({ title: "Will Solana hit $250?" }).asset,
			"SOL",
		);
		assert.equal(
			classifyGo1000Asset({ title: "Will XRP reach $4?" }).asset,
			"XRP",
		);
		assert.deepEqual(
			classifyGo1000Asset({ title: "Will Bitcoin Cash reach $800?" }),
			{ asset: "OTHER", otherTag: "BCH" },
		);

		assert.equal(classifyFinePriceBand(0.02), "lt_0.05");
		assert.equal(classifyFinePriceBand(0.12), "0.05_0.20");
		assert.equal(classifyFinePriceBand(0.35), "0.20_0.50");
		assert.equal(classifyFinePriceBand(0.75), "0.50_0.85");
		assert.equal(classifyFinePriceBand(0.9), "0.85_0.95");
		assert.equal(classifyFinePriceBand(0.97), "0.95_0.995");
		assert.equal(classifyFinePriceBand(0.999), "gt_0.995");

		assert.equal(
			classifyFeeDateRegime(Date.UTC(2026, 10, 19) / 1000),
			"pre_2026_11_20",
		);
		assert.equal(
			classifyFeeDateRegime(Date.UTC(2026, 11, 1) / 1000),
			"2026_11_20_to_12_08",
		);
		assert.equal(
			classifyFeeDateRegime(Date.UTC(2026, 11, 15) / 1000),
			"post_2026_12_09",
		);
	});

	it("separates Trap #13 maker count%, share%, and notional% accurately", () => {
		const pos = classifyGo1000Position({
			token_id: "y",
			condition_id: "0xc1",
			status: "CLOSED",
			avg_price: 0.9,
			total_size: 100,
			current_price: 1,
			entry_fees_usdc: 0.09,
			realized_pnl: 9.91,
			title: "BTC above $90k",
		});
		assert.ok(pos);
		const recon = reconstructGo1000ConditionFills({
			conditionId: "0xc1",
			positions: [pos],
			allTrades: [
				{
					transaction_hash: "0xm1",
					condition_id: "0xc1",
					token_id: "y",
					side: "BUY",
					size: 5,
					price: 0.9,
					timestamp: 100,
				},
				{
					transaction_hash: "0xm2",
					condition_id: "0xc1",
					token_id: "y",
					side: "BUY",
					size: 5,
					price: 0.9,
					timestamp: 101,
				},
				{
					transaction_hash: "0xt1",
					condition_id: "0xc1",
					token_id: "y",
					side: "BUY",
					size: 90,
					price: 0.9,
					timestamp: 102,
				},
			],
			takerTrades: [
				{
					transaction_hash: "0xt1",
					condition_id: "0xc1",
					token_id: "y",
					side: "BUY",
					size: 90,
					price: 0.9,
					timestamp: 102,
				},
			],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		const t13 = finalizeTrap13(recon.trap13);
		assert.equal(t13.makerCountPct, 66.67);
		assert.equal(t13.makerSharePct, 10);
		assert.equal(t13.makerNotionalPct, 10);
		assert.equal(recon.execRole, "mixed_maker_taker");
		assert.ok(Math.abs(recon.fillReconResidualUsd) < 1e-9);
		assert.equal(recon.liveFdRepricedFeeUsd > 0, true);
	});

	it("reconciles exact FIFO hold-to-settle, partial sell, and MERGE with zero residual", () => {
		const pYes = classifyGo1000Position({
			token_id: "yes",
			condition_id: "0xm",
			status: "CLOSED",
			avg_price: 0.4,
			total_size: 100,
			current_price: 1,
			entry_fees_usdc: 0,
			realized_pnl: 26, // 20*0.3 + 40*(1-0.4-0.45)=6 -> 26 total across cond
			title: "BTC hit $100k",
		});
		const pNo = classifyGo1000Position({
			token_id: "no",
			condition_id: "0xm",
			status: "CLOSED",
			avg_price: 0.45,
			total_size: 40,
			current_price: 0,
			entry_fees_usdc: 0,
			realized_pnl: 0,
			title: "BTC hit $100k",
		});
		assert.ok(pYes && pNo);
		const recon = reconstructGo1000ConditionFills({
			conditionId: "0xm",
			positions: [pYes, pNo],
			allTrades: [
				{
					transaction_hash: "0x1",
					condition_id: "0xm",
					token_id: "yes",
					side: "BUY",
					size: 100,
					price: 0.4,
					timestamp: 10,
				},
				{
					transaction_hash: "0x2",
					condition_id: "0xm",
					token_id: "yes",
					side: "SELL",
					size: 20,
					price: 0.7,
					timestamp: 20,
				},
				{
					transaction_hash: "0x3",
					condition_id: "0xm",
					token_id: "no",
					side: "BUY",
					size: 40,
					price: 0.45,
					timestamp: 25,
				},
			],
			takerTrades: [],
			mergeSharesActivity: 40,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		assert.equal(recon.exitBucket, "merge_involved");
		assert.ok(Math.abs(recon.earlySellPnlUsd - 6) < 1e-9);
		assert.ok(Math.abs(recon.mergePnlUsd - 6) < 1e-9);
		assert.ok(Math.abs(recon.holdToSettlePnlUsd - 24) < 1e-9);
		assert.equal(recon.liveFdRepricedFeeUsd, 0);
		assert.equal(recon.multiTokenCondition, true);
		assert.ok(Math.abs(recon.byBandHoldPnl["0.20_0.50"] - 24) < 1e-9);
		assert.ok(Math.abs(recon.byBandSellPnl["0.20_0.50"] - 6) < 1e-9);
	});

	it("keeps per-token holdPnl isolated across price bands on two-sided conditions", () => {
		const pHi = classifyGo1000Position({
			token_id: "hi",
			condition_id: "0x2s",
			status: "CLOSED",
			avg_price: 0.97,
			total_size: 2000,
			current_price: 1,
			entry_fees_usdc: 0,
			realized_pnl: 60,
			title: "BTC hit $100k",
		});
		const pLo = classifyGo1000Position({
			token_id: "lo",
			condition_id: "0x2s",
			status: "CLOSED",
			avg_price: 0.1,
			total_size: 10000,
			current_price: 0,
			entry_fees_usdc: 0,
			realized_pnl: -1000,
			title: "BTC hit $100k",
		});
		assert.ok(pHi && pLo);
		const r = reconstructGo1000ConditionFills({
			conditionId: "0x2s",
			positions: [pHi, pLo],
			allTrades: [
				{
					transaction_hash: "0xa",
					condition_id: "0x2s",
					token_id: "hi",
					side: "BUY",
					size: 2000,
					price: 0.97,
					timestamp: 10,
				},
				{
					transaction_hash: "0xb",
					condition_id: "0x2s",
					token_id: "lo",
					side: "BUY",
					size: 10000,
					price: 0.1,
					timestamp: 20,
				},
			],
			takerTrades: [],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		assert.equal(r.multiTokenCondition, true);
		assert.ok(Math.abs(r.byBandHoldPnl["0.95_0.995"] - 60) < 1e-9);
		assert.ok(Math.abs(r.byBandHoldPnl["0.05_0.20"] - -1000) < 1e-9);
	});

	it("enforces strict causality in dynamic Binance cancel-on-move simulator", () => {
		const asOfMs = Date.UTC(2026, 11, 1, 5, 0, 0);
		const endMs = asOfMs + 12 * HOUR_MS;
		const market = {
			eventId: "e1",
			marketId: "m1",
			endMs,
			symbol: "ETHUSDT",
			cadence: "daily" as const,
			barrier: 3000,
			touchDir: "up" as const,
			tickSize: 0.001,
			asOfMs,
		};
		const regime = {
			rv4h: 0.6,
			rv24: 0.6,
			rv7: 0.6,
			volRatio: 1,
			jumpShare: 0.1,
			maxJumpZ24h: 1.5,
		};
		const basePol = ABLATION_ARMS.find((a) => a.id === "A2_log030")?.policy;
		assert.ok(basePol);

		// Bar closes at asOf + 10m breaching 3% logDist (spot 2930 -> log(3000/2930)=2.36%).
		const bars: Kline[] = [
			makeBar(asOfMs + 10 * 60_000, 2850, 2935, 2845, 2930),
		];
		// Case 1: adverse print arrives AFTER barClose + 5s -> MUST cancel!
		const printsAfter: TradePrint[] = [
			{ tsMs: asOfMs + 10 * 60_000 + 10_000, price: 0.95, size: 500 },
		];
		const resCancel = simulateDynamicCancelMakerFill({
			market,
			outcomeSide: "NO",
			midAtDecision: 0.97,
			modelProb: 0.99,
			spotAtDecision: 2800,
			sigmaEff: 0.6,
			rnCarryAnn: 0,
			settlementOutcome: 0,
			prints: printsAfter,
			bars,
			regime,
			policy: basePol,
		});
		assert.equal(resCancel.cancelled, true);
		assert.equal(resCancel.cancelReason, "log_dist");
		assert.equal(resCancel.trade, null);

		// Case 2: adverse print arrives DURING bar (before close + 5s) -> cancel LOSES race, fill executes!
		const printsIntraBar: TradePrint[] = [
			{ tsMs: asOfMs + 9 * 60_000 + 40_000, price: 0.95, size: 500 },
		];
		const resRaceLost = simulateDynamicCancelMakerFill({
			market,
			outcomeSide: "NO",
			midAtDecision: 0.97,
			modelProb: 0.99,
			spotAtDecision: 2800,
			sigmaEff: 0.6,
			rnCarryAnn: 0,
			settlementOutcome: 0,
			prints: printsIntraBar,
			bars,
			regime,
			policy: basePol,
		});
		assert.equal(resRaceLost.cancelled, false);
		assert.ok(resRaceLost.trade);

		// Case 3: 60s cancel latency pushes cancel past print at close + 10s -> fill executes!
		const resSlowCancel = simulateDynamicCancelMakerFill({
			market,
			outcomeSide: "NO",
			midAtDecision: 0.97,
			modelProb: 0.99,
			spotAtDecision: 2800,
			sigmaEff: 0.6,
			rnCarryAnn: 0,
			settlementOutcome: 0,
			prints: printsAfter,
			bars,
			regime,
			policy: { ...basePol, cancelLatencyMs: 60_000 },
		});
		assert.equal(resSlowCancel.cancelled, false);
		assert.ok(resSlowCancel.trade);
	});

	it("keeps causal bipower jumpShare and M1 jump-tail probabilities monotonic & bounded", () => {
		const asOfMs = Date.UTC(2026, 11, 1, 12, 0, 0);
		const k5m: Kline[] = [];
		let px = 3000;
		for (let i = 0; i < 300; i += 1) {
			const shock = i === 295 ? 0.08 : i % 2 === 0 ? 0.001 : -0.001;
			const next = px * Math.exp(shock);
			k5m.push(makeBar(asOfMs - (299 - i) * 300_000, px, next, px, next));
			px = next;
		}
		const reg = computeCausalJumpRegime({
			k5m,
			k1h: [],
			asOfMs,
			rv7Fallback: 0.5,
			rv24Fallback: 0.6,
		});
		assert.ok(reg.jumpShare > 0.3 && reg.jumpShare <= 1);
		assert.ok(directionalLogDist(2800, 3000, "up") > 0);
		assert.ok(directionalLogDist(3200, 3000, "down") > 0);

		const pLow = priceJumpAugmentedBarrierYes({
			barrier: 3000,
			touchDir: "up",
			spot: 2800,
			spotMs: asOfMs,
			rv24: 0.6,
			rv7: 0.5,
			sviDev: 0.55,
			endMs: asOfMs + 12 * HOUR_MS,
			asOfMs,
			diurnalMult: 1,
			rnCarryAnn: 0,
			jump: { lambda0: 2, eta0: 40 },
			volRatio: 1,
			jumpShare: 0.05,
		});
		const pHigh = priceJumpAugmentedBarrierYes({
			barrier: 3000,
			touchDir: "up",
			spot: 2800,
			spotMs: asOfMs,
			rv24: 0.6,
			rv7: 0.5,
			sviDev: 0.55,
			endMs: asOfMs + 12 * HOUR_MS,
			asOfMs,
			diurnalMult: 1,
			rnCarryAnn: 0,
			jump: { lambda0: 35, eta0: 15 },
			volRatio: 1.5,
			jumpShare: 0.5,
		});
		assert.ok(pLow !== null && pHigh !== null);
		assert.ok(pHigh > pLow && pHigh <= 1 && pLow >= 0);
	});

	it("computes exact 5-term markouts, Bonferroni(75), DSR, CSCV PBO, and strict queue200 verdict", () => {
		const m = computeFiveTermMarkout({
			side: 1,
			midAtDecision: 0.97,
			fillPrice: 0.965,
			midAt60s: 0.955,
			settlementOutcome: 1,
			feePerShare: 0,
		});
		assert.ok(m.identityError < 1e-12);
		assert.ok(studentTBonfThreshold(300, 75, 2) > 3.15);
		const dsr = deflatedSharpeRatio(
			Array(50)
				.fill(0.02)
				.map((v, i) => v - (i === 10 ? 1 : 0)),
			75,
		);
		assert.ok(dsr.dsr !== null && dsr.dsr < 0.95);
		const pbo = computeCscvPbo(
			[
				Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? 0.01 : -0.02)),
				Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? -0.02 : 0.01)),
			],
			8,
		);
		assert.equal(pbo.nCombos, 70);

		const trades: SimulatedTrade[] = Array.from({ length: 110 }, (_, i) => {
			const loss = i === 50;
			const mk = computeFiveTermMarkout({
				side: 1,
				midAtDecision: 0.97,
				fillPrice: 0.96,
				midAt60s: loss ? 0.9 : 0.975,
				settlementOutcome: loss ? 0 : 1,
				feePerShare: 0,
			});
			return {
				eventId: `ev_${i}`,
				marketId: `m_${i}`,
				eventEndMs: 1_700_000_000_000 + i * HOUR_MS,
				symbol: "BTCUSDT",
				cadence: "daily",
				barrier: 100_000,
				touchDir: "up",
				outcomeSide: "NO",
				executionMode: "maker_only",
				signalTsMs: 1_700_000_000_000,
				fillTsMs: 1_700_000_060_000,
				midAtDecision: 0.97,
				fillPrice: 0.96,
				modelProb: 0.99,
				settlementOutcome: loss ? 0 : 1,
				notionalUsd: DEFAULT_NOTIONAL_USD,
				feePerShare: 0,
				netPnlUsd: (DEFAULT_NOTIONAL_USD / 0.96) * mk.netPerShare,
				hasRealM60: true,
				markout: mk,
			};
		});
		const arm = computeArmStats("test", trades, {
			executionMode: "maker_only",
			nQuoted: 150,
			nCancelled: 5,
		});
		const verdict = classifyDynamicCancelVerdict({
			arm,
			size50NetUsd: 10,
			queue200NetUsd: -1,
			tick010NetUsd: 10,
			pbo: {
				pbo: 0.2,
				nBlocks: 8,
				nCombos: 70,
				nStrategies: 2,
				medianOosLogit: 0.5,
			},
		});
		assert.equal(verdict.verdict, "BASELINE_REJECTED");
		assert.ok(verdict.failedGates.includes("queue200Ok"));
		assert.equal(verdict.capitalGate, "BLOCK RELEASE");
	});

	it("runs deterministic offline fixture within MAX_RESULT_BYTES", () => {
		const fx = runFixtureMode();
		const s = serializeBounded(fx);
		assert.ok(Buffer.byteLength(s, "utf8") <= MAX_RESULT_BYTES);
		const parsed = JSON.parse(s) as Record<string, unknown>;
		assert.equal(parsed.mode, "fixture");
	});
});
