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
	classifyGo1000Cadence,
	classifyGo1000Family,
	classifyGo1000Position,
	computeArmStats,
	computeCausalJumpRegime,
	computeCscvPbo,
	computeFiveTermMarkout,
	computeUserPnlSummary,
	DEFAULT_NOTIONAL_USD,
	dedupeTradePages,
	dedupeTrades,
	deflatedSharpeRatio,
	directionalLogDist,
	fdKeyForPosition,
	fetchPaginatedWallet,
	finalizeTrap13,
	fitLogitCalOnDev,
	type Kline,
	LIVE_CRYPTO_FD,
	MAX_RESULT_BYTES,
	normalizeAndDedupeMarketTradePages,
	parseCliArgs,
	parseClobFeeResponse,
	parseGammaOutcomeSettlePrices,
	priceJumpAugmentedBarrierYes,
	priceLogitCalibrated,
	pricePr1000Barrier,
	reconstructGo1000ConditionFills,
	resetHttpStateForTests,
	runFixtureMode,
	type SimulatedTrade,
	selectBestArmOnSplit,
	serializeBounded,
	shouldAcceptTier2Backfill,
	simulateDynamicCancelMakerFill,
	studentTBonfThreshold,
	summarizeAttributionReport,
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
		// Proportional mergePnl split across legs by cost: 16/(16+18) and 18/(16+18).
		assert.ok(Math.abs(recon.byBandMergePnl["0.20_0.50"] - 6) < 1e-9);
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

	it("marks fetchPaginatedWallet truncated on deadline exit and guards Tier-2 backfill", async () => {
		resetHttpStateForTests();
		const noop = () => {};
		// Already past deadline before page 0.
		const preExpired = await fetchPaginatedWallet<{ id: string }>(
			"https://example.test/v2/trades",
			{ user: "0xabc" },
			5,
			noop,
			{
				nowFn: () => 100_000,
				deadlineMs: 110_000,
				minRemainMs: 25_000,
				fetchImpl: async () => {
					throw new Error("should not call fetch");
				},
			},
		);
		assert.equal(preExpired.truncated, true);
		assert.equal(preExpired.rows.length, 0);

		// Page 0 succeeds with next_cursor; clock advances past deadline before page 1.
		let now = 0;
		const midExpired = await fetchPaginatedWallet<{ id: string }>(
			"https://example.test/v2/trades",
			{ user: "0xabc" },
			5,
			noop,
			{
				nowFn: () => now,
				deadlineMs: 100_000,
				minRemainMs: 25_000,
				minGapMs: 0,
				fetchImpl: async () => {
					now = 80_000;
					return new Response(
						JSON.stringify({
							data: [{ id: "r1" }],
							pagination: { next_cursor: "cur2" },
						}),
						{ status: 200 },
					);
				},
			},
		);
		assert.equal(midExpired.truncated, true);
		assert.equal(midExpired.rows.length, 1);
		assert.equal(midExpired.pages.length, 1);

		assert.equal(
			shouldAcceptTier2Backfill(
				{ rows: [1], truncated: false },
				{ truncated: true },
			),
			false,
		);
		assert.equal(
			shouldAcceptTier2Backfill(
				{ rows: [1], truncated: true },
				{ truncated: false },
			),
			false,
		);
		assert.equal(
			shouldAcceptTier2Backfill(
				{ rows: [1], truncated: false },
				{ truncated: false },
			),
			true,
		);

		// Unreconciled taker data must NOT emit false makers or $0 maker fees, and lowercases condition_id.
		const pos = classifyGo1000Position({
			token_id: "tok1",
			condition_id: "0xAbCdEf",
			status: "CLOSED",
			avg_price: 0.9,
			total_size: 100,
			current_price: 1,
			entry_fees_usdc: 0.09,
			realized_pnl: 9.91,
			title: "BTC above $90k",
		});
		assert.ok(pos);
		assert.equal(pos.conditionId, "0xabcdef");
		const unrec = reconstructGo1000ConditionFills({
			conditionId: "0xAbCdEf",
			positions: [pos],
			allTrades: [
				{
					transaction_hash: "0x1",
					condition_id: "0xAbCdEf",
					token_id: "tok1",
					side: "BUY",
					size: 100,
					price: 0.9,
					timestamp: 100,
				},
			],
			takerTrades: [],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
			takerDataUnreconciled: true,
		});
		assert.equal(unrec.conditionId, "0xabcdef");
		assert.equal(unrec.execRole, "unreconciled");
		assert.equal(unrec.takerDataUnreconciled, true);
		assert.equal(unrec.trap13.makerCount, 0);
		assert.equal(unrec.trap13.takerCount, 0);
		assert.equal(unrec.liveFdBuyFeeUsd, 0);
		assert.equal(unrec.liveFdSellFeeUsd, 0);
	});

	it("rejects signed-residual cancellation, splits BUY/SELL fd fees, and probes cadence/null fd", () => {
		const p1 = classifyGo1000Position({
			token_id: "t1",
			condition_id: "0xc1",
			status: "CLOSED",
			avg_price: 0.5,
			total_size: 100,
			current_price: 1,
			entry_fees_usdc: 0,
			realized_pnl: 500,
			title: "BTC hit $100k",
			timestamp: Date.UTC(2026, 11, 15) / 1000,
		});
		const p2 = classifyGo1000Position({
			token_id: "t2",
			condition_id: "0xc2",
			status: "CLOSED",
			avg_price: 0.5,
			total_size: 100,
			current_price: 0,
			entry_fees_usdc: 0,
			realized_pnl: -400,
			title: "BTC hit $100k",
			timestamp: Date.UTC(2026, 11, 15) / 1000,
		});
		assert.ok(p1 && p2);
		// Fill timestamps pre-Nov-20 override position timestamps in byFeeDateRegime.
		const preNov20Ts = Date.UTC(2026, 10, 10) / 1000;
		const r1 = reconstructGo1000ConditionFills({
			conditionId: "0xc1",
			positions: [p1],
			allTrades: [
				{
					transaction_hash: "0x1",
					condition_id: "0xc1",
					token_id: "t1",
					side: "BUY",
					size: 100,
					price: 0.5,
					timestamp: preNov20Ts,
				},
			],
			takerTrades: [
				{
					transaction_hash: "0x1",
					condition_id: "0xc1",
					token_id: "t1",
					side: "BUY",
					size: 100,
					price: 0.5,
					timestamp: preNov20Ts,
				},
			],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		const r2 = reconstructGo1000ConditionFills({
			conditionId: "0xc2",
			positions: [p2],
			allTrades: [
				{
					transaction_hash: "0x2",
					condition_id: "0xc2",
					token_id: "t2",
					side: "BUY",
					size: 100,
					price: 0.5,
					timestamp: preNov20Ts,
				},
			],
			takerTrades: [
				{
					transaction_hash: "0x2",
					condition_id: "0xc2",
					token_id: "t2",
					side: "BUY",
					size: 100,
					price: 0.5,
					timestamp: preNov20Ts,
				},
			],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		const curve = computeUserPnlSummary([
			{
				timestamp: 1000,
				position_pnl: 100,
				realized_pnl: 100,
				unrealized_pnl: 0,
			},
			{
				timestamp: 2000,
				position_pnl: 100,
				realized_pnl: 100,
				unrealized_pnl: 0,
			},
		]);
		const rep = summarizeAttributionReport({
			wallet: "0x0",
			curve,
			positions: [p1, p2],
			recons: new Map([
				["0xc1", r1],
				["0xc2", r2],
			]),
			truncFlags: {},
			activityCounts: {},
			activityUsdc: {},
			fdByKey: {},
			firstRecordedFeeTsSec: null,
			backfilledConditions: 0,
			totalConditions: 2,
			elapsedSec: 1,
			errs: {},
		});
		// Signed residual cancels (+450 + -350 = +100 -> Wait: abs is 800/900 = 88.89%).
		assert.ok((rep.attributionClosure.absUnattributedResidualPct ?? 0) > 20);
		assert.equal(rep.attributionClosure.passesTypeIIBar, false);
		assert.equal(rep.reconciliation.fillTsBucketedPositions, 2);
		assert.ok("pre_2026_11_20" in rep.byFeeDateRegime);
		assert.equal("post_2026_12_09" in rep.byFeeDateRegime, false);

		// BUY vs SELL liveFd fee separation: recordedFeeUsd (entry_fees_usdc) compared ONLY to liveFdBuyFeeUsd.
		const pBs = classifyGo1000Position({
			token_id: "tbs",
			condition_id: "0xbs",
			status: "CLOSED",
			avg_price: 0.5,
			total_size: 100,
			current_price: 1,
			entry_fees_usdc: 0.25, // exact 0.01 * 0.5 * 0.5 * 100
			realized_pnl: 19.5,
			title: "BTC hit $100k",
		});
		assert.ok(pBs);
		const rBs = reconstructGo1000ConditionFills({
			conditionId: "0xbs",
			positions: [pBs],
			allTrades: [
				{
					transaction_hash: "0xb1",
					condition_id: "0xbs",
					token_id: "tbs",
					side: "BUY",
					size: 100,
					price: 0.5,
					timestamp: 10,
				},
				{
					transaction_hash: "0xs1",
					condition_id: "0xbs",
					token_id: "tbs",
					side: "SELL",
					size: 100,
					price: 0.7,
					timestamp: 20,
				},
			],
			takerTrades: [
				{
					transaction_hash: "0xb1",
					condition_id: "0xbs",
					token_id: "tbs",
					side: "BUY",
					size: 100,
					price: 0.5,
					timestamp: 10,
				},
				{
					transaction_hash: "0xs1",
					condition_id: "0xbs",
					token_id: "tbs",
					side: "SELL",
					size: 100,
					price: 0.7,
					timestamp: 20,
				},
			],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		assert.ok(Math.abs(rBs.liveFdBuyFeeUsd - 0.25) < 1e-9);
		assert.ok(Math.abs(rBs.liveFdSellFeeUsd - 0.21) < 1e-9);
		assert.ok(Math.abs(rBs.liveFdRepricedFeeUsd - 0.46) < 1e-9);
		const repBs = summarizeAttributionReport({
			wallet: "0x0",
			curve: computeUserPnlSummary([
				{
					timestamp: 1,
					position_pnl: 19.5,
					realized_pnl: 19.5,
					unrealized_pnl: 0,
				},
			]),
			positions: [pBs],
			recons: new Map([["0xbs", rBs]]),
			truncFlags: {},
			activityCounts: {},
			activityUsdc: {},
			fdByKey: {},
			firstRecordedFeeTsSec: null,
			backfilledConditions: 0,
			totalConditions: 1,
			elapsedSec: 1,
			errs: {},
		});
		assert.equal(repBs.attributionClosure.liveFdBuyFeeUsd, 0.25);
		assert.equal(repBs.attributionClosure.liveFdSellFeeUsd, 0.21);
		assert.equal(repBs.attributionClosure.liveFdBuyFeeDeltaUsd, 0);
		assert.equal(repBs.attributionClosure.liveFdRepricedNetPnlUsd, 19.5);

		// Signed-residual exact cancellation (+500 vs -500 -> signed 0, abs 100%).
		const pPlus = classifyGo1000Position({
			token_id: "pp",
			condition_id: "0xp",
			status: "CLOSED",
			avg_price: 0.5,
			total_size: 1000,
			current_price: 1,
			entry_fees_usdc: 0,
			realized_pnl: 1000, // FIFO hold = 500 -> residual +500
			title: "BTC hit $100k",
		});
		const pMinus = classifyGo1000Position({
			token_id: "pm",
			condition_id: "0xm2",
			status: "CLOSED",
			avg_price: 0.5,
			total_size: 1000,
			current_price: 0,
			entry_fees_usdc: 0,
			realized_pnl: -1000, // FIFO hold = -500 -> residual -500
			title: "BTC hit $100k",
		});
		assert.ok(pPlus && pMinus);
		const rP = reconstructGo1000ConditionFills({
			conditionId: "0xp",
			positions: [pPlus],
			allTrades: [
				{
					transaction_hash: "0xa",
					condition_id: "0xp",
					token_id: "pp",
					side: "BUY",
					size: 1000,
					price: 0.5,
					timestamp: 10,
				},
			],
			takerTrades: [],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		const rM = reconstructGo1000ConditionFills({
			conditionId: "0xm2",
			positions: [pMinus],
			allTrades: [
				{
					transaction_hash: "0xb",
					condition_id: "0xm2",
					token_id: "pm",
					side: "BUY",
					size: 1000,
					price: 0.5,
					timestamp: 10,
				},
			],
			takerTrades: [],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		const repCancel = summarizeAttributionReport({
			wallet: "0x0",
			curve: computeUserPnlSummary([
				{ timestamp: 1, position_pnl: 0, realized_pnl: 0, unrealized_pnl: 0 },
			]),
			positions: [pPlus, pMinus],
			recons: new Map([
				["0xp", rP],
				["0xm2", rM],
			]),
			truncFlags: {},
			activityCounts: {},
			activityUsdc: {},
			fdByKey: {},
			firstRecordedFeeTsSec: null,
			backfilledConditions: 0,
			totalConditions: 2,
			elapsedSec: 1,
			errs: {},
		});
		assert.equal(repCancel.attributionClosure.fifoResidualOnFilledUsd, 0);
		assert.equal(repCancel.attributionClosure.absFifoResidualOnFilledUsd, 1000);
		assert.equal(repCancel.attributionClosure.passesTypeIIBar, false);

		// HTTP-200 fd: null means fee rate 0; cadence keys separate btc_5m/eth_5m/btc_15m vs eth_15m.
		assert.deepEqual(parseClobFeeResponse({ fd: null }), {
			fd: { rate: 0, exponent: 1, takerOnly: true },
			basis: "live_clob_fd_null_zero",
		});
		assert.equal(parseClobFeeResponse(null), null);
		assert.equal(
			classifyGo1000Cadence({
				title: "Bitcoin Up or Down - Dec 20, 3:00PM-3:15PM ET",
			}),
			"15m",
		);
		assert.equal(
			classifyGo1000Cadence({
				title: "Ethereum Up or Down - Dec 20, 3:00PM-3:05PM ET",
			}),
			"5m",
		);
		assert.equal(
			fdKeyForPosition({
				family: "updown_5m15m",
				asset: "BTC",
				cadence: "15m",
			}),
			"updown_5m15m:BTC:15m",
		);
		assert.equal(
			fdKeyForPosition({
				family: "updown_5m15m",
				asset: "ETH",
				cadence: "15m",
			}),
			"updown_5m15m:ETH:15m",
		);
		// Tightened family regex must NOT misclassify "above ... in 1 hour" as updown.
		assert.equal(
			classifyGo1000Family({
				title: "Will Bitcoin be above $95,000 in 1 hour?",
			}),
			"daily_above",
		);
	});

	it("computes market-delta ratio cost, Gamma 50/50 void payout, and same-tx #occ dedupe", () => {
		const ratioPos = classifyGo1000Position({
			token_id: "r1",
			condition_id: "0xr",
			status: "CLOSED",
			avg_price: 0.0123, // truncated 4 decimals
			total_size: 1000,
			current_price: 1,
			realized_pnl: 987.65,
			percent_realized_pnl: 8000, // exact cost = 100 * 987.65 / 8000 = 12.345625
			title: "BTC hit $200k",
		});
		assert.ok(ratioPos);
		assert.ok(Math.abs(ratioPos.notionalUsd - (100 * 987.65) / 8000) < 1e-9);

		const midPos = classifyGo1000Position({
			token_id: "r2",
			condition_id: "0xr2",
			status: "CLOSED",
			avg_price: 0.9,
			total_size: 100,
			current_price: 1,
			realized_pnl: 5,
			percent_realized_pnl: 5, // |pct| < 10 -> (avg_price + 0.00005) * total_size
			title: "BTC hit $100k",
		});
		assert.ok(midPos);
		assert.ok(Math.abs(midPos.notionalUsd - 90.005) < 1e-9);

		const voidSettle = parseGammaOutcomeSettlePrices({
			conditionId: "0xvoid",
			closed: true,
			resolutionStatus: "resolved",
			clobTokenIds: JSON.stringify(["vy", "vn"]),
			outcomePrices: JSON.stringify(["0.5", "0.5"]),
		});
		assert.deepEqual(voidSettle, { vy: 0.5, vn: 0.5 });
		const voidPos = classifyGo1000Position(
			{
				token_id: "vy",
				condition_id: "0xvoid",
				status: "CLOSED",
				avg_price: 0.6,
				total_size: 100,
				current_price: 0.5,
				entry_fees_usdc: 0,
				realized_pnl: -10,
				title: "BTC hit $100k",
			},
			voidSettle?.vy ?? null,
		);
		assert.ok(voidPos);
		assert.equal(voidPos.settlePrice, 0.5);
		assert.equal(voidPos.won, null);
		const voidRecon = reconstructGo1000ConditionFills({
			conditionId: "0xvoid",
			positions: [voidPos],
			allTrades: [
				{
					transaction_hash: "0xv1",
					condition_id: "0xvoid",
					token_id: "vy",
					side: "BUY",
					size: 100,
					price: 0.6,
					timestamp: 50,
				},
			],
			takerTrades: [],
			mergeSharesActivity: 0,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		assert.ok(Math.abs(voidRecon.fillReconResidualUsd) < 1e-9);

		// Proportional merge split across two DIFFERENT price bands.
		const mA = classifyGo1000Position({
			token_id: "ma",
			condition_id: "0xmg",
			status: "CLOSED",
			avg_price: 0.25,
			total_size: 100,
			current_price: 1,
			entry_fees_usdc: 0,
			realized_pnl: 25,
			title: "BTC hit $100k",
		});
		const mB = classifyGo1000Position({
			token_id: "mb",
			condition_id: "0xmg",
			status: "CLOSED",
			avg_price: 0.75,
			total_size: 100,
			current_price: 0,
			entry_fees_usdc: 0,
			realized_pnl: -25,
			title: "BTC hit $100k",
		});
		assert.ok(mA && mB);
		const mRec = reconstructGo1000ConditionFills({
			conditionId: "0xmg",
			positions: [mA, mB],
			allTrades: [
				{
					transaction_hash: "0x1",
					condition_id: "0xmg",
					token_id: "ma",
					side: "BUY",
					size: 100,
					price: 0.25,
					timestamp: 10,
				},
				{
					transaction_hash: "0x2",
					condition_id: "0xmg",
					token_id: "mb",
					side: "BUY",
					size: 100,
					price: 0.65,
					timestamp: 12,
				},
			],
			takerTrades: [],
			mergeSharesActivity: 100,
			hasSplitOrConvActivity: false,
			fd: LIVE_CRYPTO_FD,
		});
		// mergePnl = 100 - (25 + 65) = 10; split 25/90 and 65/90 across 0.20_0.50 and 0.50_0.85.
		assert.ok(Math.abs(mRec.mergePnlUsd - 10) < 1e-9);
		assert.ok(
			Math.abs(mRec.byBandMergePnl["0.20_0.50"] - (10 * 25) / 90) < 1e-9,
		);
		assert.ok(
			Math.abs(mRec.byBandMergePnl["0.50_0.85"] - (10 * 65) / 90) < 1e-9,
		);

		// Per-page occurrence suffix keeps 2 identical same-tx partial fills while deduping cross-page overlap.
		const dup = {
			transaction_hash: "0xdup",
			proxy_wallet: "0xw",
			condition_id: "0xc",
			token_id: "y",
			side: "BUY",
			price: 0.5,
			size: 10,
			timestamp: 1000,
		};
		assert.equal(dedupeTrades([dup, dup]).length, 2);
		assert.equal(dedupeTradePages([[dup, dup], [dup]]).length, 2);
		const mktPrints = normalizeAndDedupeMarketTradePages(
			[[dup, dup], [dup]],
			"y",
		);
		assert.equal(mktPrints.length, 2);
	});

	it("isolates M1=M0+jump, matches minEdgeCancel callback, stabilizes Newton-Raphson, and removes A14 fallback", () => {
		const asOfMs = Date.UTC(2026, 11, 1, 12, 0, 0);
		const common = {
			barrier: 3000,
			touchDir: "up" as const,
			spot: 2800,
			spotMs: asOfMs,
			rv24: 0.6,
			rv7: 0.5,
			endMs: asOfMs + 12 * HOUR_MS,
			asOfMs,
			diurnalMult: 1,
			rnCarryAnn: 0,
		};
		const p0 = pricePr1000Barrier({ ...common, sviIvAnn: 0.55 });
		const p1Zero = priceJumpAugmentedBarrierYes({
			...common,
			sviDev: 0.55,
			jump: { lambda0: 0, eta0: 25 },
			volRatio: 1.5,
			jumpShare: 0.5,
		});
		assert.ok(p0 !== null && p1Zero !== null);
		assert.ok(Math.abs(p1Zero - p0) < 1e-12);

		// Model-matched priceYesAtBar callback triggers edge_flip cancel even when spot barely moved.
		const edgeArm = ABLATION_ARMS.find((a) => a.id === "A7_edge_flip")?.policy;
		assert.ok(edgeArm);
		const simEdge = simulateDynamicCancelMakerFill({
			market: {
				eventId: "e_cb",
				marketId: "m_cb",
				endMs: asOfMs + 12 * HOUR_MS,
				symbol: "BTCUSDT",
				cadence: "daily",
				barrier: 3500,
				touchDir: "up",
				tickSize: 0.001,
				asOfMs,
			},
			outcomeSide: "NO",
			midAtDecision: 0.97,
			modelProb: 0.99,
			spotAtDecision: 2800,
			sigmaEff: 0.5,
			rnCarryAnn: 0,
			settlementOutcome: 0,
			prints: [{ tsMs: asOfMs + 10 * 60_000 + 20_000, price: 0.95, size: 500 }],
			bars: [makeBar(asOfMs + 10 * 60_000, 2800, 2805, 2795, 2802)],
			regime: {
				rv4h: 0.5,
				rv24: 0.5,
				rv7: 0.5,
				volRatio: 1,
				jumpShare: 0,
				maxJumpZ24h: 0.5,
			},
			policy: edgeArm,
			priceYesAtBar: () => 0.1, // NO prob = 0.90 < pLimit 0.965 -> edge_flip!
		});
		assert.equal(simEdge.cancelled, true);
		assert.equal(simEdge.cancelReason, "edge_flip");
		assert.equal(simEdge.trade, null);

		// Regularized 2x2 Newton-Raphson stability on extreme probabilities (p=0.9999, |x|>9).
		const pairs = Array.from({ length: 120 }, (_, i) => ({
			p: i % 12 === 0 ? 0.0001 : 0.9999,
			y: (i % 10 === 0 ? 0 : 1) as 0 | 1,
		}));
		const cal = fitLogitCalOnDev(pairs);
		assert.ok(Number.isFinite(cal.a) && Number.isFinite(cal.b));
		assert.ok(cal.a >= -2 && cal.a <= 2 && cal.b >= 0.25 && cal.b <= 2);
		assert.ok(
			priceLogitCalibrated(0.9999, cal) > priceLogitCalibrated(0.5, cal),
		);
		assert.ok(
			priceLogitCalibrated(0.5, cal) > priceLogitCalibrated(0.0001, cal),
		);

		// selectBestArmOnSplit picks non-keyArm directly (e.g. A11_btc_only_static) with zero A14 fallback.
		const mkTrades = (
			prefix: string,
			n: number,
			lossIdx: number[],
		): SimulatedTrade[] =>
			Array.from({ length: n }, (_, i) => {
				const loss = lossIdx.includes(i);
				const mk = computeFiveTermMarkout({
					side: 1,
					midAtDecision: 0.97,
					fillPrice: 0.96,
					midAt60s: loss ? 0.9 : 0.975,
					settlementOutcome: loss ? 0 : 1,
					feePerShare: 0,
				});
				return {
					eventId: `${prefix}_${i}`,
					marketId: `m_${prefix}_${i}`,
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
		const armA11 = computeArmStats(
			"A11_btc_only_static",
			mkTrades("a11", 120, [5]),
			{
				executionMode: "maker_only",
				nQuoted: 150,
				nCancelled: 0,
			},
		);
		const armA14 = computeArmStats(
			"A14_m1_jump_static",
			mkTrades("a14", 120, [5, 10, 15, 20]),
			{
				executionMode: "maker_only",
				nQuoted: 150,
				nCancelled: 0,
			},
		);
		const sel = selectBestArmOnSplit([armA14, armA11], 30);
		assert.equal(sel.bestUncensored.armId, "A11_btc_only_static");
		assert.equal(sel.usedFallback, false);
		const vA11 = classifyDynamicCancelVerdict({
			arm: sel.bestUncensored,
			size50NetUsd: 100,
			queue200NetUsd: -5,
			tick010NetUsd: 100,
			pbo: {
				pbo: 0.2,
				nBlocks: 8,
				nCombos: 70,
				nStrategies: 2,
				medianOosLogit: 0.4,
				criterion: "tstat",
			},
		});
		assert.match(vA11.reason, /^A11_btc_only_static failed/);

		const pboT = computeCscvPbo(
			[
				Array.from({ length: 16 }, (_, i) => (i % 4 === 0 ? -0.5 : 0.02)),
				Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? 0.01 : -0.02)),
			],
			8,
			{ criterion: "tstat", excludeZeroLossInIs: true },
		);
		assert.equal(pboT.criterion, "tstat");
		assert.equal(pboT.nCombos, 70);
	});
});
