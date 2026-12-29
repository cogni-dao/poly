// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/backtest-crypto-expiry-carry.test.ts
 * Purpose: Offline unit tests for the 165d BTC/ETH daily expiry carry falsification CLI.
 * Scope: Runs offline with node:test and node:assert/strict (zero external network calls).
 * Invariants: Verifies daily above-market parsing, variance-matched Student-t CDF, exact
 *   rounded taker fee math, strict PIT causality of vol/spot, normalizeTradeRow complement
 *   parity, conservative FIFO (-shares) queue consumption, cancel-shield tie-breaking,
 *   summarizeSignals caps/telescoping markout, and strict CLI argument validation.
 * Side-effects: None (pure in-memory assertions).
 * Links: https://poly.cognidao.org/work/items/spike.5046,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	causal1mSpotAt,
	computeCausalVols,
	computeTakerFeePerSh,
	deflatedSharpeRatio,
	fitStudentTDfMle,
	floorToTick,
	type Kline,
	type NormalizedPrint,
	normalCdf,
	normalizeTradeRow,
	type ParsedMarket,
	parseAboveStrike,
	parseCarryBacktestArgs,
	simulateMarketForTrial,
	standardizedStudentTCdf,
	studentTCdf,
	summarizeSignals,
	type TrialSpec,
} from "./backtest-crypto-expiry-carry";

function makeHourlySeries(returns: readonly number[], startMs = 0): Kline[] {
	const out: Kline[] = [];
	let price = 100;
	for (let i = 0; i <= returns.length; i++) {
		if (i > 0) {
			price *= Math.exp(returns[i - 1] ?? 0);
		}
		const openTimeMs = startMs + i * 3_600_000;
		out.push({
			openTimeMs,
			closeTimeMs: openTimeMs + 3_599_999,
			open: price,
			high: price,
			low: price,
			close: price,
		});
	}
	return out;
}

function makeBaseMarket(
	endSec: number,
	strike = 100,
	yesOutcome = 1,
): ParsedMarket {
	return {
		dayKey: "2026-10-01",
		asset: "bitcoin",
		sym: "BTCUSDT",
		eventSlug: "bitcoin-above-on-october-1-2026",
		marketSlug: `bitcoin-above-${strike}-on-october-1-2026`,
		question: `Will the price of Bitcoin be above $${strike} on October 1?`,
		conditionId: "0xabc",
		yesTokenId: "yes-tok",
		noTokenId: "no-tok",
		strike,
		endSec,
		yesOutcome,
		tickSize: 0.001,
		minOrderShares: 5,
		takerFeeRate: 0.01,
		takerFeeExponent: 1,
		makerBaseFee: 0,
	};
}

function makeBaseTrial(overrides: Partial<TrialSpec> = {}): TrialSpec {
	return {
		id: "test-trial",
		label: "Test trial",
		horizonSec: 3600,
		volModel: "rv7d",
		distModel: "normal",
		volHaircut: 1.0,
		minZ: 2.0,
		cancelZ: null,
		minPrice: 0.9,
		maxPrice: 0.995,
		minEdge: 0,
		passiveTickOffset: 0,
		queueMode: "strict_through",
		maxStrikesPerAssetDay: 2,
		dailyLossNotionalCapUsd: 100,
		orderNotionalUsd: 50,
		...overrides,
	};
}

test("parseAboveStrike accepts daily above markets (ignoring leading dates) and rejects barriers/ranges/below", () => {
	assert.equal(
		parseAboveStrike(
			"Will the price of Bitcoin be above $78,000 on September 11?",
		),
		78_000,
	);
	assert.equal(
		parseAboveStrike("On Oct 1, will Bitcoin be above $78,000?"),
		78_000,
	);
	assert.equal(
		parseAboveStrike("Ethereum above $2,400.50 on November 4?"),
		2400.5,
	);
	assert.equal(
		parseAboveStrike("Will Bitcoin hit $90,000 in September?"),
		null,
	);
	assert.equal(
		parseAboveStrike("Will Bitcoin dip to $45,000 on Dec 11?"),
		null,
	);
	assert.equal(parseAboveStrike("Will Bitcoin touch $80,000?"), null);
	assert.equal(parseAboveStrike("Will Bitcoin reach $100,000?"), null);
	assert.equal(
		parseAboveStrike("Will Bitcoin be between $50,000 and $52,000?"),
		null,
	);
	assert.equal(parseAboveStrike("Bitcoin range $50k-$52k above floor"), null);
	assert.equal(parseAboveStrike("Will Bitcoin close below $60,000?"), null);
	assert.equal(parseAboveStrike("Will Bitcoin stay under $60,000?"), null);
});

test("normalCdf, studentTCdf, and standardizedStudentTCdf satisfy symmetry, monotonicity, and variance-matched tails", () => {
	assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
	assert.ok(Math.abs(studentTCdf(0, 2.5) - 0.5) < 1e-12);
	assert.ok(Math.abs(standardizedStudentTCdf(0, 2.5) - 0.5) < 1e-12);
	assert.ok(Math.abs(normalCdf(2) + normalCdf(-2) - 1) < 1e-6);
	assert.ok(Math.abs(studentTCdf(2.5, 4) + studentTCdf(-2.5, 4) - 1) < 1e-9);
	assert.ok(
		Math.abs(
			standardizedStudentTCdf(2.5, 2.5) +
				standardizedStudentTCdf(-2.5, 2.5) -
				1,
		) < 1e-9,
	);
	assert.ok(normalCdf(1) < normalCdf(2) && normalCdf(2) < normalCdf(3));
	assert.ok(
		standardizedStudentTCdf(1, 2.5) < standardizedStudentTCdf(2, 2.5) &&
			standardizedStudentTCdf(2, 2.5) < standardizedStudentTCdf(3, 2.5),
	);
	// Variance-matched Student-t (nu=2.5) at z=2.5 is ~0.99097, strictly below Gaussian ~0.99379
	const stStd25 = standardizedStudentTCdf(2.5, 2.5);
	assert.ok(stStd25 > 0.985 && stStd25 < normalCdf(2.5));
	assert.ok(stStd25 > studentTCdf(2.5, 2.5));
});

test("fitStudentTDfMle distinguishes heavy-tailed series from Gaussian-like series", () => {
	let seed = 42;
	const nextU = () => {
		seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
		return (seed + 0.5) / 4_294_967_296;
	};
	const gaussian: number[] = [];
	for (let i = 0; i < 600; i++) {
		const u1 = nextU();
		const u2 = nextU();
		gaussian.push(
			Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * 0.005,
		);
	}
	const heavyTail = gaussian.map((x, idx) => (idx % 40 === 0 ? x * 12 : x));
	const fitHeavy = fitStudentTDfMle(heavyTail);
	const fitGauss = fitStudentTDfMle(gaussian);
	assert.ok(
		fitHeavy.nu <= 4,
		`expected heavy-tail nu <= 4, got ${fitHeavy.nu}`,
	);
	assert.ok(
		fitGauss.nu > fitHeavy.nu,
		`expected gaussian nu (${fitGauss.nu}) > heavy-tail nu (${fitHeavy.nu})`,
	);
	assert.ok(fitHeavy.excessKurtosis > fitGauss.excessKurtosis);
});

test("computeTakerFeePerSh and floorToTick validate rounding, exponents, and non-finite inputs", () => {
	assert.equal(computeTakerFeePerSh(0.98, 0.01), 0.0002);
	assert.equal(computeTakerFeePerSh(0.5, 0.01), 0.0025);
	assert.equal(computeTakerFeePerSh(0.5, 0.04, 2), 0.0025);
	assert.equal(computeTakerFeePerSh(0, 0.01), 0);
	assert.equal(computeTakerFeePerSh(1, 0.01), 0);
	assert.equal(computeTakerFeePerSh(0.98, 0), 0);
	assert.equal(computeTakerFeePerSh(Number.NaN, 0.01), 0);
	assert.equal(computeTakerFeePerSh(0.5, Number.POSITIVE_INFINITY), 0);
	assert.equal(floorToTick(0.9819, 0.001), 0.981);
	assert.equal(floorToTick(0.98, 0.01), 0.98);
	assert.equal(floorToTick(0.98, 0), 0);
});

test("normalizeTradeRow enforces exact complement parity and rejects malformed sides", () => {
	const yesSell = normalizeTradeRow(
		{
			timestamp: 100,
			price: 0.97,
			size: 10,
			side: "SELL",
			token_id: "y",
			transaction_hash: "tx1",
			proxy_wallet: "0xA",
		},
		"y",
		"n",
	);
	assert.deepEqual(yesSell, {
		ts: 100,
		pYes: 0.97,
		size: 10,
		hitsYesBid: true,
		hitsNoBid: false,
		txHash: "tx1",
		wallet: "0xa",
	});

	// Complement: taker BUY NO @ 0.03 hits YES bid @ pYes=0.97
	const noBuy = normalizeTradeRow(
		{
			timestamp: 101,
			price: 0.03,
			size: 15,
			side: "BUY",
			token_id: "n",
			transaction_hash: "tx2",
			proxy_wallet: "0xB",
		},
		"y",
		"n",
	);
	assert.ok(noBuy !== null);
	assert.ok(Math.abs(noBuy.pYes - 0.97) < 1e-12);
	assert.equal(noBuy.hitsYesBid, true);
	assert.equal(noBuy.hitsNoBid, false);

	// Taker SELL NO @ 0.98 hits NO bid @ pNo=0.98 (pYes=0.02)
	const noSell = normalizeTradeRow(
		{
			timestamp: 102,
			price: 0.98,
			size: 20,
			side: "SELL",
			token_id: "n",
			transaction_hash: "tx3",
			proxy_wallet: "0xC",
		},
		"y",
		"n",
	);
	assert.ok(noSell !== null);
	assert.ok(Math.abs(noSell.pYes - 0.02) < 1e-12);
	assert.equal(noSell.hitsYesBid, false);
	assert.equal(noSell.hitsNoBid, true);

	// Reject malformed side
	assert.equal(
		normalizeTradeRow(
			{
				timestamp: 103,
				price: 0.98,
				size: 20,
				side: "UNKNOWN",
				token_id: "y",
			},
			"y",
			"n",
		),
		null,
	);
});

test("computeCausalVols and causal1mSpotAt enforce strict PIT causality and staleness cutoff", () => {
	const returns = Array.from({ length: 200 }, (_, i) =>
		i % 2 === 0 ? 0.003 : -0.0025,
	);
	const base = makeHourlySeries(returns, 1_700_000_000_000);
	const cutoffMs = base[180]?.closeTimeMs;
	assert.ok(cutoffMs !== undefined);
	const before = computeCausalVols(base, cutoffMs);
	assert.ok(before !== null);

	const mutated = base.map((k, i) =>
		i > 180 ? { ...k, close: k.close * 5, high: k.high * 5 } : k,
	);
	const after = computeCausalVols(mutated, cutoffMs);
	assert.deepEqual(after, before);

	const k1m: Kline[] = [
		{
			openTimeMs: 0,
			closeTimeMs: 60_000,
			open: 50_000,
			high: 50_000,
			low: 50_000,
			close: 50_000,
		},
	];
	assert.equal(causal1mSpotAt(k1m, 240_000), 50_000); // exact 180s boundary
	assert.equal(causal1mSpotAt(k1m, 240_001), null); // >180s stale
});

test("simulateMarketForTrial handles YES/NO favorites, conservative FIFO (-shares), print-through wipeout, and cancel-shield tie-breaking", () => {
	const endSec = 1_700_000_000 + 220 * 3600;
	const decSec = endSec - 3600;
	const returns = Array.from({ length: 230 }, (_, i) =>
		i % 2 === 0 ? 0.0005 : -0.0005,
	);
	const klines1h = makeHourlySeries(returns, 1_700_000_000_000);
	const make1m = (
		initClose: number,
		pricesAfter: Array<{ offsetSec: number; close: number }>,
	) => {
		const arr: Kline[] = [
			{
				openTimeMs: (decSec - 60) * 1000,
				closeTimeMs: (decSec - 1) * 1000,
				open: initClose,
				high: initClose,
				low: initClose,
				close: initClose,
			},
		];
		for (const p of pricesAfter) {
			arr.push({
				openTimeMs: (p.offsetSec - 59) * 1000,
				closeTimeMs: p.offsetSec * 1000,
				open: p.close,
				high: p.close,
				low: p.close,
				close: p.close,
			});
		}
		return arr;
	};

	const marketYes = makeBaseMarket(endSec, 90, 1);
	// limP = 0.98, orderNotional = 50 => shares = 51. Conservative FIFO requires <= -51 => >= 195 sh at Q=144.
	const prints: NormalizedPrint[] = [
		{
			ts: decSec - 10,
			pYes: 0.98,
			size: 50,
			hitsYesBid: false,
			hitsNoBid: true,
			txHash: "t0",
			wallet: "w0",
		},
		{
			ts: decSec + 100,
			pYes: 0.98,
			size: 160,
			hitsYesBid: true,
			hitsNoBid: false,
			txHash: "t1",
			wallet: "w1",
		},
		{
			ts: decSec + 200,
			pYes: 0.98,
			size: 50,
			hitsYesBid: true,
			hitsNoBid: false,
			txHash: "t2",
			wallet: "w2",
		},
	];
	const k1mCalm = make1m(100, [{ offsetSec: decSec + 60, close: 100 }]);

	// strict_through ignores at-price prints
	const strictRes = simulateMarketForTrial({
		market: marketYes,
		split: "DEV",
		trial: makeBaseTrial({ queueMode: "strict_through" }),
		klines1h,
		klines1m: k1mCalm,
		prints,
		studentTDf: 2.5,
		queueAheadP50: 144,
		queueAheadP75: 482,
	});
	assert.equal(strictRes?.filled, false);

	// fifo_q50 fills on t2 (160 + 50 = 210 >= 144 + 51 = 195); fifo_q75 (482 + 51 = 533) stays unfilled
	const fifo50 = simulateMarketForTrial({
		market: marketYes,
		split: "DEV",
		trial: makeBaseTrial({ queueMode: "fifo_q50" }),
		klines1h,
		klines1m: k1mCalm,
		prints,
		studentTDf: 2.5,
		queueAheadP50: 144,
		queueAheadP75: 482,
	});
	assert.equal(fifo50?.filled, true);
	assert.equal(fifo50?.fillTs, decSec + 200);

	const fifo75 = simulateMarketForTrial({
		market: marketYes,
		split: "DEV",
		trial: makeBaseTrial({ queueMode: "fifo_q75" }),
		klines1h,
		klines1m: k1mCalm,
		prints,
		studentTDf: 2.5,
		queueAheadP50: 144,
		queueAheadP75: 482,
	});
	assert.equal(fifo75?.filled, false);

	// Print-through wipeout fills even fifo_q75
	const firstPrint = prints[0];
	assert.ok(firstPrint !== undefined);
	const wipeout = simulateMarketForTrial({
		market: marketYes,
		split: "DEV",
		trial: makeBaseTrial({ queueMode: "fifo_q75" }),
		klines1h,
		klines1m: k1mCalm,
		prints: [
			firstPrint,
			{
				ts: decSec + 50,
				pYes: 0.97,
				size: 5,
				hitsYesBid: true,
				hitsNoBid: false,
				txHash: "tw",
				wallet: "ww",
			},
		],
		studentTDf: 2.5,
		queueAheadP50: 144,
		queueAheadP75: 482,
	});
	assert.equal(wipeout?.filled, true);

	// NO-favorite path (spot=100 < strike=110, yesOutcome=0 => NO wins)
	const marketNo = makeBaseMarket(endSec, 110, 0);
	const noPrints: NormalizedPrint[] = [
		{
			ts: decSec - 10,
			pYes: 0.02,
			size: 10,
			hitsYesBid: true,
			hitsNoBid: false,
			txHash: "n0",
			wallet: "w0",
		},
		{
			ts: decSec + 40,
			pYes: 0.03,
			size: 10,
			hitsYesBid: false,
			hitsNoBid: true,
			txHash: "n1",
			wallet: "w1",
		},
	];
	const noRes = simulateMarketForTrial({
		market: marketNo,
		split: "DEV",
		trial: makeBaseTrial({ queueMode: "strict_through" }),
		klines1h,
		klines1m: k1mCalm,
		prints: noPrints,
		studentTDf: 2.5,
		queueAheadP50: 144,
		queueAheadP75: 482,
	});
	assert.equal(noRes?.side, "NO");
	assert.equal(noRes?.filled, true);
	assert.equal(noRes?.won, true);

	// Cancel-shield conservative tie-break: cancelTs = decSec + 62
	// p.ts === cancelTs (decSec + 62) STILL fills; p.ts > cancelTs (decSec + 63) is blocked
	const k1mDrop = make1m(100, [{ offsetSec: decSec + 60, close: 89 }]);
	const tieRes = simulateMarketForTrial({
		market: marketYes,
		split: "DEV",
		trial: makeBaseTrial({ cancelZ: 2.0 }),
		klines1h,
		klines1m: k1mDrop,
		prints: [
			firstPrint,
			{
				ts: decSec + 62,
				pYes: 0.97,
				size: 10,
				hitsYesBid: true,
				hitsNoBid: false,
				txHash: "t-tie",
				wallet: "w3",
			},
		],
		studentTDf: 2.5,
		queueAheadP50: 144,
		queueAheadP75: 482,
	});
	assert.equal(tieRes?.filled, true);
	assert.equal(tieRes?.canceledByShield, false);

	const blockedRes = simulateMarketForTrial({
		market: marketYes,
		split: "DEV",
		trial: makeBaseTrial({ cancelZ: 2.0 }),
		klines1h,
		klines1m: k1mDrop,
		prints: [
			firstPrint,
			{
				ts: decSec + 63,
				pYes: 0.97,
				size: 10,
				hitsYesBid: true,
				hitsNoBid: false,
				txHash: "t-after",
				wallet: "w4",
			},
		],
		studentTDf: 2.5,
		queueAheadP50: 144,
		queueAheadP75: 482,
	});
	assert.equal(blockedRes?.filled, false);
	assert.equal(blockedRes?.canceledByShield, true);
	assert.equal(blockedRes?.cancelTs, decSec + 62);
});

test("summarizeSignals enforces daily caps and telescopes 5-term markout; deflatedSharpeRatio bounds output", () => {
	const endSec = 1_700_000_000 + 220 * 3600;
	const decSec = endSec - 3600;
	const returns = Array.from({ length: 230 }, (_, i) =>
		i % 2 === 0 ? 0.0005 : -0.0005,
	);
	const klines1h = makeHourlySeries(returns, 1_700_000_000_000);
	const k1m: Kline[] = [
		{
			openTimeMs: (decSec - 60) * 1000,
			closeTimeMs: (decSec - 1) * 1000,
			open: 100,
			high: 100,
			low: 100,
			close: 100,
		},
	];
	const mkPrints = (fillPrice: number): NormalizedPrint[] => [
		{
			ts: decSec - 10,
			pYes: 0.98,
			size: 10,
			hitsYesBid: false,
			hitsNoBid: true,
			txHash: "a",
			wallet: "w",
		},
		{
			ts: decSec + 20,
			pYes: fillPrice,
			size: 10,
			hitsYesBid: true,
			hitsNoBid: false,
			txHash: "b",
			wallet: "w",
		},
	];
	const trial = makeBaseTrial({
		maxStrikesPerAssetDay: 1,
		dailyLossNotionalCapUsd: 60,
		orderNotionalUsd: 50,
	});
	const s1 = simulateMarketForTrial({
		market: makeBaseMarket(endSec, 90, 1),
		split: "DEV",
		trial,
		klines1h,
		klines1m: k1m,
		prints: mkPrints(0.97),
		studentTDf: 2.5,
		queueAheadP50: 150,
		queueAheadP75: 500,
	});
	const s2 = simulateMarketForTrial({
		market: makeBaseMarket(endSec, 85, 1),
		split: "DEV",
		trial,
		klines1h,
		klines1m: k1m,
		prints: mkPrints(0.97),
		studentTDf: 2.5,
		queueAheadP50: 150,
		queueAheadP75: 500,
	});
	assert.ok(s1 && s2);
	const stats = summarizeSignals([s1, s2], ["2026-10-01"], trial, 12);
	assert.equal(stats.nMarkets, 1); // capped by maxStrikesPerAssetDay=1
	assert.ok(stats.markout5TermCents !== null);
	const expectedCents = (1 - 0.98) * 100;
	assert.ok(Math.abs(stats.markout5TermCents.netTotal - expectedCents) < 1e-3);

	const dsrZero = deflatedSharpeRatio([0, 0, 0, 0, 0, 0], 12);
	const dsrPos = deflatedSharpeRatio(
		[0.02, 0.021, 0.019, 0.022, 0.02, 0.018, 0.021],
		12,
	);
	assert.equal(dsrZero, 0);
	assert.ok(dsrPos > 0.9 && dsrPos <= 1);
});

test("parseCarryBacktestArgs validates integer bounds, = syntax, missing values, and unknown flags", () => {
	const parsed = parseCarryBacktestArgs([
		"--days=165",
		"--concurrency",
		"8",
		"--skip-peer-audit",
	]);
	assert.equal(parsed.days, 165);
	assert.equal(parsed.concurrency, 8);
	assert.equal(parsed.skipPeerAudit, true);

	assert.throws(() => parseCarryBacktestArgs(["--days", "0"]), /--days/);
	assert.throws(() => parseCarryBacktestArgs(["--days", "366"]), /--days/);
	assert.throws(() => parseCarryBacktestArgs(["--days", "12.5"]), /--days/);
	assert.throws(() => parseCarryBacktestArgs(["--days", "abc"]), /--days/);
	assert.throws(() => parseCarryBacktestArgs(["--days"]), /Missing value/);
	assert.throws(() => parseCarryBacktestArgs(["--days="]), /Missing value/);
	assert.throws(
		() => parseCarryBacktestArgs(["--cache-dir", "--skip-peer-audit"]),
		/Missing value/,
	);
	assert.throws(
		() => parseCarryBacktestArgs(["--concurrency", "0"]),
		/--concurrency/,
	);
	assert.throws(
		() => parseCarryBacktestArgs(["--concurrency", "17"]),
		/--concurrency/,
	);
	assert.throws(() => parseCarryBacktestArgs(["--bogus"]), /Unknown/);
});
