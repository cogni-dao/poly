// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
	type ArmStats,
	accumulateRestingCounterparties,
	aggregateForensicsFills,
	aggregatePeerPerConditionTrap13,
	analyzeGo1000MidbandFill,
	type BacktestMarket,
	CUMULATIVE_TRIALS,
	classifyGo1000Cadence,
	classifyGo1000Family,
	classifyGo1000Position,
	classifyMidbandVerdict,
	classifyPeerWallet,
	computeArmStats,
	computeCscvPbo,
	computeDevStrictCutoffMs,
	computeFiveTermMarkout,
	computeUserPnlSummary,
	dedupeTradePages,
	deflatedSharpeRatio,
	fetchJson,
	fetchPaginatedWallet,
	fitLogitCalOnDev,
	getHttpStatsSnapshot,
	IN_RUN_TRIALS,
	type Kline,
	LIVE_CRYPTO_5M15M_FD,
	LIVE_CRYPTO_FD,
	MAX_RESULT_BYTES,
	type MarketTradePrint,
	MIDBAND_ARMS,
	normalizeAndDedupeMarketTradePages,
	PRIOR_CUMULATIVE_TRIALS,
	parseBtcEthDailyAboveTitle,
	parseCliArgs,
	parseClobFeeResponse,
	parseForensicsContract,
	parseGammaOutcomeSettlePrices,
	parseUpdown1hTitleWindow,
	priceLogitCalibrated,
	resetHttpStateForTests,
	resolveOpeningStrikeFrom1mBars,
	resolveWalletFillRoleAndFee,
	runFixtureMode,
	selectBestArmOnSplit,
	serializeBounded,
	shouldAcceptTier2Backfill,
	simulateMidbandMakerReprice,
	simulateMidbandTakerCross,
	studentTBonfThreshold,
} from "./go1000-midband-alpha-study";

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;

function makeBar(
	openMs: number,
	closeMs: number,
	open: number,
	close: number,
): Kline {
	return {
		openMs,
		open,
		high: Math.max(open, close),
		low: Math.min(open, close),
		close,
		closeMs,
	};
}

function makePrint(tsMs: number, price: number, size = 100): MarketTradePrint {
	return {
		tsMs,
		price,
		size,
		wallet: "0xabc",
		side: "BUY",
		tokenId: "yes-tok",
		txHash: `0xtx${tsMs}`,
		rawPrice: price,
		rawSize: size,
	};
}

describe("go1000-midband-alpha-study", () => {
	it("stays standalone, permission-safe, lockbox-clean, and preserves N_cum=91", () => {
		const src = readFileSync(
			resolve("scripts/quant/go1000-midband-alpha-study.ts"),
			"utf8",
		);
		assert.doesNotMatch(
			src,
			/from\s+["']\.\/(?:go1000-attribution-dynamic-cancel|go1000-barrier-corpus-expand|go1000-vrp-l2-shadow|polymarket-research-lib)/,
		);
		assert.doesNotMatch(
			src,
			/from\s+["'](?:node:)?(?:child_process|worker_threads|inspector|vm|v8|cluster|repl|module|wasi)["']/,
		);
		assert.doesNotMatch(src, /cd7425ab858c/);
		assert.equal(PRIOR_CUMULATIVE_TRIALS, 75);
		assert.equal(IN_RUN_TRIALS, 16);
		assert.equal(CUMULATIVE_TRIALS, 91);
		assert.equal(MIDBAND_ARMS.length, 16);
		assert.equal(MIDBAND_ARMS.filter((a) => a.kind === "maker").length, 8);
		assert.equal(
			MIDBAND_ARMS.filter((a) => a.kind === "taker_paper").length,
			8,
		);
	});

	it("parses CLI args and rejects invalid inputs", () => {
		assert.equal(parseCliArgs([]).mode, "fixture");
		assert.equal(parseCliArgs(["--mode", "forensics"]).maxForensicsConds, 90);
		assert.equal(
			parseCliArgs(["--mode", "backtest", "--max-events", "200"]).maxEvents,
			200,
		);
		assert.throws(() => parseCliArgs(["--mode", "invalid"]));
		assert.throws(() => parseCliArgs(["--wallet", "bad"]));
		assert.throws(() => parseCliArgs(["--max-forensics-conds", "1"]));
	});

	it("flags deadline truncation, lowercases condition_id, and dedupes partial fills with #occ", async () => {
		resetHttpStateForTests();
		const res = await fetchPaginatedWallet<{ id: number }>(
			"https://example.test/v2/trades",
			{ user: "0x1" },
			5,
			() => {},
			{
				deadlineMs: 10_000,
				nowFn: () => 5_000,
				minRemainMs: 20_000,
				fetchImpl: async () => {
					throw new Error("should not call fetch after deadline");
				},
			},
		);
		assert.equal(res.truncated, true);
		assert.equal(res.rows.length, 0);
		assert.equal(
			shouldAcceptTier2Backfill(
				{ rows: [1], truncated: false },
				{ truncated: true },
			),
			false,
		);
		const deduped = dedupeTradePages([
			[
				{
					transaction_hash: "0xAA",
					proxy_wallet: "0xW",
					condition_id: "0xCID",
					token_id: "T1",
					side: "BUY",
					size: 10,
					price: 0.5,
					timestamp: 1700000000,
				},
				{
					transaction_hash: "0xAA",
					proxy_wallet: "0xW",
					condition_id: "0xCID",
					token_id: "T1",
					side: "BUY",
					size: 10,
					price: 0.5,
					timestamp: 1700000000,
				},
			],
			[
				{
					transaction_hash: "0xAA",
					proxy_wallet: "0xW",
					condition_id: "0xCID",
					token_id: "T1",
					side: "BUY",
					size: 10,
					price: 0.5,
					timestamp: 1700000000,
				},
			],
		]);
		assert.equal(deduped.length, 2);
		assert.equal(deduped[0]?.condition_id, "0xcid");

		const mPrints = normalizeAndDedupeMarketTradePages(
			[
				[
					{
						transaction_hash: "0x1",
						proxy_wallet: "0xA",
						token_id: "NO-TOK",
						side: "BUY",
						price: 0.3,
						size: 50,
						timestamp: 1700000000,
					},
					{
						transaction_hash: "0x1",
						proxy_wallet: "0xA",
						token_id: "NO-TOK",
						side: "BUY",
						price: 0.3,
						size: 50,
						timestamp: 1700000000,
					},
				],
			],
			"yes-tok",
		);
		assert.equal(mPrints.length, 2);
		assert.ok(Math.abs((mPrints[0]?.price ?? 0) - 0.7) < 1e-9);
	});

	it("handles CLOB fd null=>0, missing fd=>null, Gamma 50/50 void, and CLOSED ratio cost", () => {
		assert.deepEqual(parseClobFeeResponse({ fd: null }), {
			fd: { rate: 0, exponent: 1, takerOnly: true },
			basis: "live_clob_fd_null_zero",
		});
		assert.equal(parseClobFeeResponse(null), null);
		assert.equal(parseClobFeeResponse({}), null);
		assert.deepEqual(
			parseGammaOutcomeSettlePrices({
				closed: true,
				clobTokenIds: '["t1","t2"]',
				outcomePrices: '["0.5","0.5"]',
			}),
			{ t1: 0.5, t2: 0.5 },
		);
		const pos = classifyGo1000Position(
			{
				token_id: "t1",
				condition_id: "0xABCD",
				status: "CLOSED",
				total_size: 100,
				avg_price: 0.6,
				realized_pnl: -10,
				percent_realized_pnl: -16.6667,
				title: "Will BTC be above $100,000 on December 20?",
			},
			0.5,
		);
		assert.equal(pos?.conditionId, "0xabcd");
		assert.equal(pos?.settlePrice, 0.5);
		assert.equal(pos?.won, null);
		assert.ok(pos && Math.abs(pos.notionalUsd - 60) < 0.05);

		const pnl = computeUserPnlSummary([
			{
				timestamp: 1700000000,
				position_pnl: 1000,
				realized_pnl: 1000,
				unrealized_pnl: 0,
			},
			{
				timestamp: 1700086400,
				position_pnl: 2500,
				realized_pnl: 2400,
				unrealized_pnl: 100,
				maker_rebate: 250,
				reward_income: 50,
				wallet_income: 300,
			},
		]);
		assert.equal(pnl.totalPnlUsd, 2500);
		assert.equal(pnl.economicPnlUsd, 2800);
		assert.equal(pnl.totalRebatesUsd, 300);
		assert.equal(pnl.realizedPnlUsd, 2400);
		assert.equal(pnl.makerRebateUsd, 250);
		assert.equal(pnl.rebateShareOfPnlPct, 10.71);

		const rebatePosPeer = computeUserPnlSummary([
			{
				timestamp: 1700086400,
				position_pnl: -200,
				realized_pnl: -200,
				unrealized_pnl: 0,
				maker_rebate: 500,
				wallet_income: 500,
			},
		]);
		assert.equal(rebatePosPeer.economicPnlUsd, 300);
		assert.equal(rebatePosPeer.rebateShareOfPnlPct, 166.67);
		assert.equal(
			classifyPeerWallet({
				wallet: "0xreb",
				pnlUsd: rebatePosPeer.economicPnlUsd,
				makerNotionalPct: 90,
				midbandSharePct: 50,
				rebateShareOfPnlPct: rebatePosPeer.rebateShareOfPnlPct,
				makerRoleVerified: true,
			}),
			"REBATE_DEPENDENT",
		);

		// Real 0x6916cc00 structure: fees_refunded is NOT in wallet_income
		const peer6916 = computeUserPnlSummary([
			{
				timestamp: 1700086400,
				position_pnl: 532906.96,
				economic_pnl: 595497.87,
				wallet_income: 62590.91,
				maker_rebate: 51037.04,
				taker_rebate: 4474.76,
				reward_income: 5566.07,
				yield_income: 1513.03,
				fees_refunded: 65563.42,
			},
		]);
		assert.equal(peer6916.totalRebatesUsd, 62590.91);
		assert.equal(peer6916.rebateShareOfPnlPct, 10.51);
		assert.equal(peer6916.rebateShareOfPosPnlPct, 11.75);
		assert.equal(peer6916.rebatesOnlyShareOfPnlPct, 9.32);
	});

	it("parses family, cadence, daily_above, and DST-aware updown_1h windows", () => {
		assert.equal(
			classifyGo1000Family({
				title: "Bitcoin Up or Down - December 15, 9AM-10AM ET",
			}),
			"updown_1h",
		);
		assert.equal(
			classifyGo1000Family({
				title: "Bitcoin Up or Down - December 15, 9:00AM-9:15AM ET",
			}),
			"updown_5m15m",
		);
		assert.equal(
			classifyGo1000Cadence({ title: "ETH Up or Down - 4:00PM-5:00PM ET" }),
			"1h",
		);
		const daily = parseBtcEthDailyAboveTitle(
			"Will Bitcoin be above $105,000 on December 20?",
		);
		assert.deepEqual(daily, {
			symbol: "BTCUSDT",
			strike: 105_000,
			direction: "above",
		});

		// Summer EDT (-04:00) vs Winter EST (-05:00)
		const edt = parseUpdown1hTitleWindow(
			"Bitcoin Up or Down - July 15, 9:00AM-10:00AM ET",
			Date.UTC(2026, 6, 15, 14, 0, 0),
		);
		assert.equal(edt?.windowStartMs, Date.UTC(2026, 6, 15, 13, 0, 0));
		assert.equal(edt?.windowEndMs, Date.UTC(2026, 6, 15, 14, 0, 0));

		const est = parseUpdown1hTitleWindow(
			"Ethereum Up or Down - December 15, 9:00AM-10:00AM ET",
			Date.UTC(2026, 11, 15, 15, 0, 0),
		);
		assert.equal(est?.symbol, "ETHUSDT");
		assert.equal(est?.windowStartMs, Date.UTC(2026, 11, 15, 14, 0, 0));
		assert.equal(est?.windowEndMs, Date.UTC(2026, 11, 15, 15, 0, 0));

		const singleHour = parseUpdown1hTitleWindow(
			"Bitcoin Up or Down - December 15, 9AM ET",
			Date.UTC(2026, 11, 15, 15, 0, 0),
		);
		assert.equal(singleHour?.symbol, "BTCUSDT");
		assert.equal(singleHour?.windowStartMs, Date.UTC(2026, 11, 15, 14, 0, 0));
		assert.equal(singleHour?.windowEndMs, Date.UTC(2026, 11, 15, 15, 0, 0));

		assert.equal(
			parseUpdown1hTitleWindow(
				"Bitcoin Up or Down - December 15, 9:00AM-9:15AM ET",
				Date.UTC(2026, 11, 15),
			),
			null,
		);
		const bucket = parseForensicsContract({
			title: "Will BTC be between $98,000 and $100,000 on Dec 20?",
			endMs: Date.UTC(2026, 11, 20),
		});
		assert.equal(bucket?.kind, "digital_bucket");
		assert.equal(bucket?.lowStrike, 98_000);
		assert.equal(bucket?.highStrike, 100_000);
	});

	it("computes 1s spot lead/lag, delta sign, mechanism classification, and exact 5-term markout", () => {
		const t0 = Date.UTC(2026, 11, 15, 14, 0, 0);
		const s1: Kline[] = [];
		const m1: Kline[] = [];
		for (let i = -90; i <= 310; i += 1) {
			const px = i < -5 ? 100_000 : 100_600;
			s1.push(makeBar(t0 + (i - 1) * 1000, t0 + i * 1000, px, px));
		}
		for (let i = -5; i <= 6; i += 1) {
			const px = i < 0 ? 100_000 : 100_600;
			m1.push(makeBar(t0 + (i - 1) * MIN_MS, t0 + i * MIN_MS, px, px));
		}
		const fill = analyzeGo1000MidbandFill({
			conditionId: "0xc1",
			family: "daily_above",
			band: "0.50_0.85",
			stratum: "topMaterial",
			fillTsMs: t0,
			sideYes: 1,
			fillPriceYes: 0.52,
			shares: 100,
			notionalUsd: 52,
			feePerShare: 0.0025,
			settleYes: 1,
			expiryAtMs: t0 + 4 * HOUR_MS,
			contract: {
				symbol: "BTCUSDT",
				kind: "digital_above",
				direction: "above",
				strike: 100_300,
			},
			strikeResolved: 100_300,
			spot1s: s1,
			spot1m: m1,
			perp1m: m1,
			tapePrints: [makePrint(t0 - 10_000, 0.51), makePrint(t0 + 60_000, 0.65)],
			rv24: 0.55,
			rv7: 0.55,
			rvObservedAtMs: t0 - HOUR_MS,
			diurnalMult: 1,
		});
		assert.equal(fill.spotSrc, "1s");
		assert.equal(fill.deltaSign, 1);
		assert.equal(fill.peakMoveLeadSec, 5);
		assert.equal(fill.hadImpulse10Bps10s, true);
		assert.equal(fill.mechanism, "FAST_LATENCY_SNIPE_10S");
		assert.ok((fill.fiveTerm?.identityError ?? 1) < 1e-12);

		const agg = aggregateForensicsFills([fill], "test");
		assert.equal(agg.spot1sCoveragePct, 100);
		assert.equal(agg.leadSec.p50, 5);

		// Below-strike digital flips deltaSign
		const fillBelow = analyzeGo1000MidbandFill({
			conditionId: "0xc2",
			family: "daily_above",
			band: "0.50_0.85",
			stratum: "randomStratum",
			fillTsMs: t0,
			sideYes: 1,
			fillPriceYes: 0.5,
			shares: 50,
			notionalUsd: 25,
			feePerShare: 0,
			settleYes: 0,
			expiryAtMs: t0 + 4 * HOUR_MS,
			contract: {
				symbol: "BTCUSDT",
				kind: "digital_above",
				direction: "below",
				strike: 100_300,
			},
			strikeResolved: 100_300,
			spot1s: s1,
			spot1m: m1,
			perp1m: m1,
			tapePrints: [],
			rv24: 0.55,
			rv7: 0.55,
			rvObservedAtMs: t0 - HOUR_MS,
			diurnalMult: 1,
		});
		assert.equal(fillBelow.deltaSign, -1);

		const mt = computeFiveTermMarkout({
			side: -1,
			midAtDecision: 0.6,
			fillPrice: 0.62,
			midAt60s: 0.55,
			settlementOutcome: 0,
			feePerShare: 0.004,
		});
		assert.ok(mt.identityError < 1e-12);
	});

	it("classifies E0 maker peers cleanly", () => {
		assert.equal(
			classifyPeerWallet({
				wallet: "0x1",
				pnlUsd: 50_000,
				makerNotionalPct: 85,
				midbandSharePct: 60,
				rebateShareOfPnlPct: 5,
			}),
			"CLEAN_MIDBAND_MAKER_PEER",
		);
		assert.equal(
			classifyPeerWallet({
				wallet: "0x2",
				pnlUsd: 533_000,
				makerNotionalPct: 81.5,
				midbandSharePct: 12,
				rebateShareOfPnlPct: 5,
			}),
			"BARRIER_OR_THIN_MAKER",
		);
		assert.equal(
			classifyPeerWallet({
				wallet: "0x3",
				pnlUsd: 100_000,
				makerNotionalPct: 40,
				midbandSharePct: 70,
				rebateShareOfPnlPct: 0,
			}),
			"NET_TAKER_DISGUISED",
		);
		assert.equal(
			classifyPeerWallet({
				wallet: "0x4",
				pnlUsd: 10_000,
				makerNotionalPct: 90,
				midbandSharePct: 60,
				rebateShareOfPnlPct: 70,
			}),
			"REBATE_DEPENDENT",
		);
		assert.equal(
			classifyPeerWallet({
				wallet: "0x5",
				pnlUsd: -500,
				makerNotionalPct: 90,
				midbandSharePct: 60,
				rebateShareOfPnlPct: 0,
			}),
			"LOSING_COUNTERPARTY",
		);
		assert.equal(
			classifyPeerWallet({
				wallet: "0x6",
				pnlUsd: 50_000,
				makerNotionalPct: 95,
				midbandSharePct: 60,
				rebateShareOfPnlPct: 5,
				makerRoleVerified: false,
			}),
			"UNPROVEN_PEER",
		);
		assert.equal(
			classifyPeerWallet({
				wallet: "0x7",
				pnlUsd: 50_000,
				makerNotionalPct: null,
				midbandSharePct: 60,
				rebateShareOfPnlPct: 5,
			}),
			"UNPROVEN_PEER",
		);
	});

	it("fails closed on truncated taker pagination, resolves exact opening strike, guards devStrictCutoffMs, and counts 403/451 errors", async () => {
		// Blocker 2: resolveWalletFillRoleAndFee
		const unv = resolveWalletFillRoleAndFee({
			inTakerSet: false,
			takerTruncated: true,
			price: 0.5,
			fd: LIVE_CRYPTO_FD,
		});
		assert.deepEqual(unv, { role: "unverified", feePerShare: null });
		const tkr = resolveWalletFillRoleAndFee({
			inTakerSet: true,
			takerTruncated: true,
			price: 0.5,
			fd: LIVE_CRYPTO_FD,
		});
		assert.equal(tkr.role, "taker");
		assert.ok(tkr.feePerShare !== null && tkr.feePerShare > 0);
		const mkr = resolveWalletFillRoleAndFee({
			inTakerSet: false,
			takerTruncated: false,
			price: 0.5,
			fd: LIVE_CRYPTO_FD,
		});
		assert.deepEqual(mkr, { role: "maker", feePerShare: 0 });

		// Blocker 2: accumulateRestingCounterparties
		const cpMap = new Map<string, { notional: number; count: number }>();
		const takerP = makePrint(1000, 0.5, 100);
		const makerP: MarketTradePrint = {
			...makePrint(1000, 0.5, 100),
			wallet: "0xmaker",
		};
		const excludedP: MarketTradePrint = {
			...makePrint(1000, 0.5, 100),
			wallet: "0xgo1000",
		};
		assert.equal(
			accumulateRestingCounterparties({
				takerPrints: [takerP],
				allPrints: [takerP, makerP, excludedP],
				takerComplete: false,
				excludeWallet: "0xgo1000",
				target: cpMap,
			}),
			false,
		);
		assert.equal(cpMap.size, 0);
		assert.equal(
			accumulateRestingCounterparties({
				takerPrints: [takerP],
				allPrints: [takerP, makerP, excludedP],
				takerComplete: true,
				excludeWallet: "0xgo1000",
				target: cpMap,
			}),
			true,
		);
		assert.equal(cpMap.size, 1);
		assert.deepEqual(cpMap.get("0xmaker"), { notional: 50, count: 1 });

		// Blocker 3: resolveOpeningStrikeFrom1mBars skips 13:59 open when 14:00 bar exists
		const t14 = Date.UTC(2026, 11, 15, 14, 0, 0);
		const barsContig = [
			makeBar(t14 - MIN_MS, t14 - 1, 100, 105),
			makeBar(t14, t14 + MIN_MS - 1, 105, 107),
			makeBar(t14 + MIN_MS, t14 + 2 * MIN_MS - 1, 107, 108),
		];
		assert.equal(resolveOpeningStrikeFrom1mBars(barsContig, t14), 105);
		// Missing 14:00 falls back to 13:59 close (105), not 13:59 open (100)
		assert.equal(
			resolveOpeningStrikeFrom1mBars(
				[barsContig[0] as Kline, barsContig[2] as Kline],
				t14,
			),
			105,
		);
		// Gap > 1m returns null
		assert.equal(
			resolveOpeningStrikeFrom1mBars(
				[
					makeBar(t14 - 3 * MIN_MS, t14 - 2 * MIN_MS - 1, 99, 100),
					makeBar(t14 + 2 * MIN_MS, t14 + 3 * MIN_MS - 1, 110, 111),
				],
				t14,
			),
			null,
		);

		// Non-blocking: devStrictCutoffMs uses min(VAL/HOLDOUT decisionStartMs)
		const splitMap = new Map<string, "DEV" | "VAL" | "HOLDOUT">([
			["dev", "DEV"],
			["val", "VAL"],
			["hold", "HOLDOUT"],
		]);
		const cutoff = computeDevStrictCutoffMs(
			[
				{ clusterId: "dev", decisionStartMs: t14, endMs: t14 + 5 * HOUR_MS },
				{
					clusterId: "val",
					decisionStartMs: t14 + 2 * HOUR_MS,
					endMs: t14 + 4 * HOUR_MS,
				},
				{
					clusterId: "hold",
					decisionStartMs: t14 + 4 * HOUR_MS,
					endMs: t14 + 6 * HOUR_MS,
				},
			],
			splitMap,
		);
		assert.equal(cutoff, t14 + 2 * HOUR_MS);

		// Non-blocking: fetchJson increments httpStats.err on 403 and 451
		resetHttpStateForTests();
		let errCalls = 0;
		const r403 = await fetchJson(
			"https://example.test/a",
			() => {
				errCalls += 1;
			},
			{
				minGapMs: 0,
				fetchImpl: async () => new Response("forbidden", { status: 403 }),
				sleepFn: async () => {},
			},
		);
		const r451 = await fetchJson(
			"https://example.test/b",
			() => {
				errCalls += 1;
			},
			{
				minGapMs: 0,
				fetchImpl: async () => new Response("legal", { status: 451 }),
				sleepFn: async () => {},
			},
		);
		assert.equal(r403, null);
		assert.equal(r451, null);
		assert.equal(errCalls, 2);
		assert.equal(getHttpStatsSnapshot().err, 2);

		// Addendum: per-condition peer Trap #13 skips truncated conditions & fails closed
		const mkTrade = (tx: string, px = 0.5, sz = 10, cid = "0xc1") => ({
			transaction_hash: tx,
			proxy_wallet: "0xpeer",
			condition_id: cid,
			token_id: "t1",
			side: "BUY",
			price: px,
			size: sz,
			timestamp: 1700000000,
		});
		const mixedPeer = aggregatePeerPerConditionTrap13([
			{
				conditionId: "0xc1",
				allPages: [[mkTrade("0x1"), mkTrade("0x2"), mkTrade("0x3")]],
				allTruncated: false,
				takerPages: [[mkTrade("0x3")]],
				takerTruncated: false,
			},
			{
				conditionId: "0xc2",
				allPages: [
					[
						mkTrade("0x4", 0.5, 10, "0xc2"),
						mkTrade("0x5", 0.5, 10, "0xc2"),
						mkTrade("0x6", 0.5, 10, "0xc2"),
					],
				],
				allTruncated: false,
				takerPages: [],
				takerTruncated: true,
			},
		]);
		assert.equal(mixedPeer.verifiedConds, 1);
		assert.equal(mixedPeer.truncatedConds, 1);
		assert.equal(mixedPeer.tradesTruncated, true);
		assert.equal(mixedPeer.makerRoleVerified, true);
		assert.equal(mixedPeer.makerRoleScope, "per_condition_untruncated");
		assert.equal(mixedPeer.trap13.makerCountPct, 66.67);

		const allTruncPeer = aggregatePeerPerConditionTrap13([
			{
				conditionId: "0xc2",
				allPages: [[mkTrade("0x4", 0.5, 10, "0xc2")]],
				allTruncated: false,
				takerPages: [],
				takerTruncated: true,
			},
		]);
		assert.equal(allTruncPeer.verifiedConds, 0);
		assert.equal(allTruncPeer.makerRoleVerified, false);
		assert.equal(allTruncPeer.makerRoleScope, "unverified");
		assert.equal(allTruncPeer.trap13.makerNotionalPct, null);
		assert.equal(
			classifyPeerWallet({
				wallet: "0xpeer",
				pnlUsd: 50_000,
				makerNotionalPct: allTruncPeer.trap13.makerNotionalPct,
				midbandSharePct: 60,
				rebateShareOfPnlPct: 10,
				makerRoleVerified: allTruncPeer.makerRoleVerified,
			}),
			"UNPROVEN_PEER",
		);
	});

	it("enforces causality, complement parity, $0 fee, and queue200 in maker reprice simulator", () => {
		const start = Date.UTC(2026, 11, 15, 14, 0, 0);
		const bars = [
			makeBar(start - MIN_MS, start, 100, 100),
			makeBar(start, start + MIN_MS, 100, 100),
		];
		const mkt: BacktestMarket = {
			conditionId: "0xm1",
			eventId: "e1",
			clusterId: "daily_above:2026-12-15",
			family: "daily_above",
			symbol: "BTCUSDT",
			direction: "above",
			strike: 100,
			yesTokenId: "yes-tok",
			decisionStartMs: start,
			endMs: start + 10 * MIN_MS,
			tickSize: 0.01,
			fd: LIVE_CRYPTO_5M15M_FD,
			outcome: 1,
			prints: [
				// Before liveFrom (start + 5s) -> must NOT fill
				makePrint(start + 2_000, 0.5, 500),
				// After liveFrom, strictly below YES bid (0.60 - 0.04 = 0.56) -> 150 shares (<200)
				makePrint(start + 8_000, 0.55, 150),
			],
		};
		const baseFill = simulateMidbandMakerReprice({
			market: mkt,
			bars1m: bars,
			priceYesAt: () => 0.6,
			minEdge: 0.04,
			notionalUsd: 100,
			latencyMs: 5_000,
		});
		assert.ok(baseFill);
		assert.equal(baseFill.feePerShare, 0);
		assert.equal(baseFill.fillTsMs, start + 8_000);
		assert.equal(baseFill.fillPriceYes, 0.56);

		// queue200 rejects 150 shares
		const q200Miss = simulateMidbandMakerReprice({
			market: mkt,
			bars1m: bars,
			priceYesAt: () => 0.6,
			minEdge: 0.04,
			notionalUsd: 100,
			latencyMs: 5_000,
			queueShares: 200,
		});
		assert.equal(q200Miss, null);

		// Complement parity: NO bid fills when YES print rises strictly above 1 - bidNo = 0.64
		const noMkt: BacktestMarket = {
			...mkt,
			outcome: 0,
			prints: [makePrint(start + 9_000, 0.65, 250)],
		};
		const noFill = simulateMidbandMakerReprice({
			market: noMkt,
			bars1m: bars,
			priceYesAt: () => 0.4,
			minEdge: 0.04,
			notionalUsd: 100,
			latencyMs: 5_000,
		});
		assert.ok(noFill);
		assert.equal(noFill.sideYes, -1);
		assert.equal(noFill.feePerShare, 0);
		assert.ok(noFill.pnlUsd > 0);
	});

	it("enforces causal tape, latency, limit price, and live fd fees in taker simulator", () => {
		const start = Date.UTC(2026, 11, 15, 14, 0, 0);
		const bars = [
			makeBar(start - MIN_MS, start, 100, 100),
			makeBar(start, start + MIN_MS, 100, 102),
		];
		const mkt: BacktestMarket = {
			conditionId: "0xt1",
			eventId: "e1",
			clusterId: "daily_above:2026-12-15",
			family: "daily_above",
			symbol: "BTCUSDT",
			direction: "above",
			strike: 100,
			yesTokenId: "yes-tok",
			decisionStartMs: start,
			endMs: start + 10 * MIN_MS,
			tickSize: 0.01,
			fd: LIVE_CRYPTO_FD,
			outcome: 1,
			prints: [
				makePrint(start + MIN_MS - 1_000, 0.52, 100),
				makePrint(start + MIN_MS + 7_000, 0.53, 100),
			],
		};
		const fill = simulateMidbandTakerCross({
			market: mkt,
			bars1m: bars,
			priceYesAt: () => 0.62,
			minEdge: 0.03,
			minImpulseBps: 10,
			notionalUsd: 100,
			halfSpread: 0.005,
			latencyMs: 5_000,
		});
		assert.ok(fill);
		assert.equal(fill.kind, "taker_paper");
		assert.ok(fill.feePerShare > 0);
		assert.equal(fill.fillTsMs, start + MIN_MS + 7_000);
		assert.ok(fill.fiveTerm.identityError < 1e-12);

		// Book repriced past limit -> FOK misses cleanly
		const missMkt: BacktestMarket = {
			...mkt,
			prints: [
				makePrint(start + MIN_MS - 1_000, 0.52, 100),
				makePrint(start + MIN_MS + 7_000, 0.61, 100),
			],
		};
		assert.equal(
			simulateMidbandTakerCross({
				market: missMkt,
				bars1m: bars,
				priceYesAt: () => 0.62,
				minEdge: 0.03,
				minImpulseBps: 0,
				notionalUsd: 100,
			}),
			null,
		);
	});

	it("converges Platt Newton-Raphson, CSCV PBO, selection, verdicts, and bounded fixture output", () => {
		const calPairs: Array<{ p: number; y: 0 | 1 }> = [];
		for (let i = 0; i < 80; i += 1) {
			const p = 0.2 + (i / 80) * 0.6;
			calPairs.push({ p, y: p > 0.5 ? 1 : 0 });
		}
		const cal = fitLogitCalOnDev(calPairs);
		assert.ok(Number.isFinite(cal.a) && Number.isFinite(cal.b));
		assert.ok(priceLogitCalibrated(0.7, cal) > priceLogitCalibrated(0.3, cal));

		const t91 = studentTBonfThreshold(100, 91);
		const t75 = studentTBonfThreshold(100, 75);
		assert.ok(t91 > t75);
		assert.ok(
			deflatedSharpeRatio([1, 2, 3, -1, 4, 2, 3, 1, 2, 3], 91).dsr !== null,
		);

		const pbo = computeCscvPbo(
			[
				[-0.5, 6, 4, 7, 5, -0.2, 4, 8, 5, -1, 6, 7],
				[-2, 1, -3, 0, -1, 2, -2, 1, -1, 0, -2, 1],
			],
			8,
			{ criterion: "tstat", excludeZeroLossInIs: true },
		);
		assert.equal(pbo.criterion, "tstat");
		assert.ok(pbo.pbo !== null && pbo.pbo < 0.5);

		const fakeArm = (
			id: string,
			kind: "maker" | "taker_paper",
			nEv: number,
			t: number,
			dsr: number,
		): ArmStats => ({
			...computeArmStats(
				{
					id,
					kind,
					familyFilter: "both",
					minEdge: 0.02,
					useCal: false,
					minImpulseBps: 0,
				},
				[],
				[],
			),
			nEvents: nEv,
			nLossEvents: 5,
			tailCensored: false,
			netPnlUsd: 500,
			exBest3Usd: 300,
			exBest5Usd: 200,
			h1NetPnlUsd: 250,
			h2NetPnlUsd: 250,
			tStat: t,
			tBonfCum91: 3.3,
			passesTBonf: t >= 3.3,
			dsr,
		});
		const picked = selectBestArmOnSplit(
			[
				fakeArm("a", "maker", 50, 2.0, 0.5),
				fakeArm("b", "maker", 50, 4.1, 0.96),
			],
			20,
		);
		assert.equal(picked.bestEligible?.armId, "b");

		const goV = classifyMidbandVerdict({
			arm: fakeArm("b", "maker", 120, 4.1, 0.97),
			pbo: {
				pbo: 0.2,
				nBlocks: 8,
				nCombos: 70,
				nStrategies: 8,
				medianOosLogit: 1,
				criterion: "tstat",
			},
			size50NetUsd: 200,
			lat60sNetUsd: 100,
			queue200NetUsd: 50,
			tick010NetUsd: 80,
		});
		assert.equal(goV.verdict, "GO");
		assert.equal(goV.capitalGate, "BLOCK RELEASE");

		const rejV = classifyMidbandVerdict({
			arm: fakeArm("b", "maker", 120, 4.1, 0.97),
			pbo: {
				pbo: 0.2,
				nBlocks: 8,
				nCombos: 70,
				nStrategies: 8,
				medianOosLogit: 1,
				criterion: "tstat",
			},
			size50NetUsd: 200,
			lat60sNetUsd: 100,
			queue200NetUsd: -10,
			tick010NetUsd: 80,
		});
		assert.equal(rejV.verdict, "BASELINE_REJECTED");
		assert.ok(rejV.failedGates.includes("queue200Ok"));

		const fix = runFixtureMode();
		assert.equal(fix.capitalGate, "BLOCK RELEASE");
		assert.ok(
			Buffer.byteLength(serializeBounded(fix), "utf8") <= MAX_RESULT_BYTES,
		);
	});
});
