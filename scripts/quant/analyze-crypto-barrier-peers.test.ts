// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/analyze-crypto-barrier-peers.test.ts
 * Purpose: Offline unit tests for `analyze-crypto-barrier-peers.ts` covering
 *   multi-asset barrier parsing, multiset maker/taker tagging, the full
 *   UP/DOWN × YES/NO × BUY/SELL Binance 1m sign matrix, price buckets,
 *   inventory pairing/MERGE/SPLIT summaries, and payload caps.
 * Scope: Pure `node:test` assertions (zero external network I/O).
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/work/items/story.5074
 * @internal
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	aggregateWalletMechanics,
	type ConditionMeta,
	computeFillMechanics,
	fnv1a32,
	type Kline1m,
	MAX_RESULT_BYTES,
	parseMultiAssetBarrierSpec,
	type SampledConditionResult,
	tagConditionMakerTaker,
} from "./analyze-crypto-barrier-peers";

function makeKlines(
	baseMinMs: number,
	closes: readonly number[],
): Map<number, Kline1m> {
	const map = new Map<number, Kline1m>();
	for (let i = 0; i < closes.length; i += 1) {
		const openMs = baseMinMs + i * 60_000;
		const open = i === 0 ? (closes[0] as number) : (closes[i - 1] as number);
		const close = closes[i] as number;
		map.set(openMs, {
			openMs,
			closeMs: openMs + 59_999,
			open,
			high: Math.max(open, close),
			low: Math.min(open, close),
			close,
		});
	}
	return map;
}

describe("parseMultiAssetBarrierSpec", () => {
	it("parses BTC, ETH, SOL, XRP, DOGE, BNB up/down barriers and k/m suffixes", () => {
		assert.deepEqual(
			parseMultiAssetBarrierSpec("Will Bitcoin reach $105,000 in January?"),
			{ symbol: "BTCUSDT", barrier: 105_000, touchDir: "up" },
		);
		assert.deepEqual(
			parseMultiAssetBarrierSpec("Will Ethereum dip to $2.5k by Friday?"),
			{ symbol: "ETHUSDT", barrier: 2_500, touchDir: "down" },
		);
		assert.deepEqual(
			parseMultiAssetBarrierSpec(
				"What price will Solana hit in Jan?",
				"↑ $260",
			),
			{ symbol: "SOLUSDT", barrier: 260, touchDir: "up" },
		);
		assert.deepEqual(parseMultiAssetBarrierSpec("Will XRP drop below $1.85?"), {
			symbol: "XRPUSDT",
			barrier: 1.85,
			touchDir: "down",
		});
		assert.deepEqual(
			parseMultiAssetBarrierSpec("Will Dogecoin hit $0.45 this month?"),
			{ symbol: "DOGEUSDT", barrier: 0.45, touchDir: "up" },
		);
		assert.deepEqual(
			parseMultiAssetBarrierSpec("What price will BNB reach?", "↓ $550"),
			{ symbol: "BNBUSDT", barrier: 550, touchDir: "down" },
		);
	});

	it("rejects cross-pairs, speed markets, ranges, percentages, and multi-asset titles", () => {
		assert.equal(parseMultiAssetBarrierSpec("Will ETH/BTC reach 0.05?"), null);
		assert.equal(parseMultiAssetBarrierSpec("Bitcoin Up or Down 15m"), null);
		assert.equal(
			parseMultiAssetBarrierSpec("Will BTC be between $90k and $100k?"),
			null,
		);
		assert.equal(
			parseMultiAssetBarrierSpec("Will SOL hit +25% by Friday?"),
			null,
		);
		assert.equal(parseMultiAssetBarrierSpec("Will BTC outperform ETH?"), null);
	});
});

describe("tagConditionMakerTaker", () => {
	it("tags exact multiset matches and fails closed on truncated fetches", () => {
		const t1 = {
			transaction_hash: "0xabc",
			token_id: "yes",
			side: "BUY",
			size: 100,
			price: 0.25,
			timestamp: 1_765_000_000,
		};
		const t2 = { ...t1 }; // duplicate fill in same tx
		const t3 = {
			transaction_hash: "0xdef",
			token_id: "no",
			side: "SELL",
			size: 50,
			price: 0.75,
			timestamp: 1_765_000_060,
		};
		const res = tagConditionMakerTaker([t1, t2, t3], [t1], false, false);
		assert.equal(res.skippedTruncated, false);
		assert.equal(res.tagged.length, 3);
		assert.equal(res.tagged.filter((x) => x.isTaker).length, 1);
		assert.equal(res.tagged.filter((x) => !x.isTaker).length, 2);
		assert.equal(res.makerCountPct, 66.67);

		const trunc = tagConditionMakerTaker([t1, t2, t3], [t1], true, false);
		assert.equal(trunc.skippedTruncated, true);
		assert.equal(trunc.tagged.length, 0);
		assert.equal(trunc.makerCountPct, null);
	});
});

describe("computeFillMechanics sign matrix", () => {
	it("aligns spotSign correctly across all 8 UP/DOWN × YES/NO × BUY/SELL combinations", () => {
		const baseMs = Date.UTC(2026, 11, 20, 12, 0, 0);
		// Monotonically rising prices: minute 0..11 closes = 100, 100.1, 100.2, ...
		// m0 = minute 6 (open = 100.5, close = 100.6), m0-5 = minute 1 (open = 100.0), m0+5 = minute 11 (close = 101.1)
		const closes = [
			100, 100.1, 100.2, 100.3, 100.4, 100.5, 100.6, 100.7, 100.8, 100.9, 101.0,
			101.1,
		];
		const klines = makeKlines(baseMs, closes);
		const fillMs = baseMs + 6 * 60_000 + 25_000;

		const cases: ReadonlyArray<{
			touchDir: "up" | "down";
			isYes: boolean;
			side: "BUY" | "SELL";
			expectedSign: 1 | -1;
			expectedEffPrice: number;
			expectedEffWon: 0 | 1;
		}> = [
			// yesWon = 1 for all rows below
			{
				touchDir: "up",
				isYes: true,
				side: "BUY",
				expectedSign: 1,
				expectedEffPrice: 0.3,
				expectedEffWon: 1,
			},
			{
				touchDir: "up",
				isYes: true,
				side: "SELL",
				expectedSign: -1,
				expectedEffPrice: 0.7,
				expectedEffWon: 0,
			},
			{
				touchDir: "up",
				isYes: false,
				side: "BUY",
				expectedSign: -1,
				expectedEffPrice: 0.3,
				expectedEffWon: 0,
			},
			{
				touchDir: "up",
				isYes: false,
				side: "SELL",
				expectedSign: 1,
				expectedEffPrice: 0.7,
				expectedEffWon: 1,
			},
			{
				touchDir: "down",
				isYes: true,
				side: "BUY",
				expectedSign: -1,
				expectedEffPrice: 0.3,
				expectedEffWon: 1,
			},
			{
				touchDir: "down",
				isYes: true,
				side: "SELL",
				expectedSign: 1,
				expectedEffPrice: 0.7,
				expectedEffWon: 0,
			},
			{
				touchDir: "down",
				isYes: false,
				side: "BUY",
				expectedSign: 1,
				expectedEffPrice: 0.3,
				expectedEffWon: 0,
			},
			{
				touchDir: "down",
				isYes: false,
				side: "SELL",
				expectedSign: -1,
				expectedEffPrice: 0.7,
				expectedEffWon: 1,
			},
		];

		for (const c of cases) {
			const meta: ConditionMeta = {
				cid: "0x1",
				spec: {
					symbol: "BTCUSDT",
					barrier: c.touchDir === "up" ? 110 : 90,
					touchDir: c.touchDir,
				},
				yesTokenId: "yes-tok",
				noTokenId: "no-tok",
				yesWon: 1,
				windowStartMs: baseMs,
				endMs: baseMs + 24 * 3_600_000,
				firstTouchMs: null,
			};
			const row = computeFillMechanics(
				{
					txHash: "0x1",
					tokenId: c.isYes ? "yes-tok" : "no-tok",
					outcome: c.isYes ? "Yes" : "No",
					outcomeIndex: c.isYes ? 0 : 1,
					side: c.side,
					size: 100,
					price: 0.3,
					fillMs,
					isTaker: true,
				},
				meta,
				"random",
				klines,
			);
			assert.ok(row !== null);
			const preStrict = row.pre5mStrictBps as number;
			const sameMin = row.sameMinBps as number;
			const post5 = row.post5mBps as number;
			assert.equal(Math.sign(preStrict), c.expectedSign);
			assert.equal(Math.sign(sameMin), c.expectedSign);
			assert.equal(Math.sign(post5), c.expectedSign);
			assert.ok(Math.abs(row.effPrice - c.expectedEffPrice) < 1e-9);
			assert.equal(row.effWon, c.expectedEffWon);
			assert.equal(row.isPostTouch, false);
		}
	});
});

describe("aggregateWalletMechanics & determinism", () => {
	it("reconciles full-book positions, price buckets, pairing/SPLIT/MERGE, and keeps JSON compact", () => {
		const cond: SampledConditionResult = {
			cid: "0xaaa",
			stratum: "top",
			spec: { symbol: "ETHUSDT", barrier: 4_000, touchDir: "up" },
			tradesTruncated: false,
			hasMeta: true,
			taggedTrades: [
				{
					txHash: "0x1",
					tokenId: "y",
					outcome: "Yes",
					outcomeIndex: 0,
					side: "BUY",
					size: 100,
					price: 0.08,
					fillMs: 1_000_000,
					isTaker: false,
				},
				{
					txHash: "0x2",
					tokenId: "n",
					outcome: "No",
					outcomeIndex: 1,
					side: "BUY",
					size: 100,
					price: 0.89,
					fillMs: 1_000_000 + 3_600_000,
					isTaker: true,
				},
			],
			fillRows: [
				{
					cid: "0xaaa",
					stratum: "top",
					isTaker: false,
					side: "BUY",
					isYesToken: true,
					size: 100,
					notionalUsd: 8,
					rawPrice: 0.08,
					effPrice: 0.08,
					effWon: 0,
					spotAtFill: 3_500,
					absDistPct: 14.28,
					signedDistPct: 14.28,
					isPostTouch: false,
					tteHours: 48,
					pre5mStrictBps: -1.5,
					sameMinBps: 0.2,
					pre5mInclBps: -1.3,
					post5mBps: 0.5,
					pre1mStrictBps: -0.4,
					post1mBps: 0.1,
				},
				{
					cid: "0xaaa",
					stratum: "top",
					isTaker: true,
					side: "BUY",
					isYesToken: false,
					size: 100,
					notionalUsd: 89,
					rawPrice: 0.89,
					effPrice: 0.89,
					effWon: 1,
					spotAtFill: 3_500,
					absDistPct: 14.28,
					signedDistPct: 14.28,
					isPostTouch: false,
					tteHours: 47,
					pre5mStrictBps: 12.0,
					sameMinBps: 3.0,
					pre5mInclBps: 15.0,
					post5mBps: -2.0,
					pre1mStrictBps: 4.0,
					post1mBps: -0.5,
				},
			],
			activityCounts: { MERGE: 2, SPLIT: 1, TRADE: 2 },
			yesBuyShares: 100,
			yesBuyCost: 8,
			noBuyShares: 100,
			noBuyCost: 89,
			firstYesBuyMs: 1_000_000,
			firstNoBuyMs: 1_000_000 + 3_600_000,
			hasSplit: true,
			hasMerge: true,
			hasSell: true,
			hasBuy: true,
		};

		const agg = aggregateWalletMechanics(
			[
				{
					tid: "t1",
					cid: "0xaaa",
					eid: "ev1",
					title: "Will Ethereum reach $4,000?",
					evTitle: "ETH Jan",
					status: "CLOSED",
					outcomeIdx: 0,
					avgPx: 0.08,
					curPx: 0,
					totCost: 80,
					rp: -80,
					tp: -80,
				},
				{
					tid: "t2",
					cid: "0xaaa",
					eid: "ev1",
					title: "Will Ethereum reach $4,000?",
					evTitle: "ETH Jan",
					status: "CLOSED",
					outcomeIdx: 1,
					avgPx: 0.92,
					curPx: 1,
					totCost: 920,
					rp: 180,
					tp: 180,
				},
			],
			[cond],
			{ MERGE: 214, SPLIT: 168, CONVERSION: 0, REDEEM: 50 },
			{
				positionPnl: 100,
				economicPnl: 105,
				volumeUsdc: 1000,
				tradeCount: 2,
				feesPaid: -1,
				maxDdPctOfFinal: 5,
				activeMonths: 1,
			},
		);

		assert.equal(agg.reconciliation.driftPct, 0);
		assert.equal(agg.fullBookBarrier.pnlUsd, 100);
		assert.equal(agg.inventory.bothYesNoBuyConds, 1);
		assert.equal(agg.inventory.medPairedGapH, 1);
		assert.equal(agg.inventory.medCombinedVwapCost, 0.97);
		assert.equal(agg.inventory.splitThenSellConds, 1);
		assert.equal(agg.inventory.buyBothMergeConds, 1);
		assert.equal(agg.byMode.maker.pre5mStrict.med, -1.5);
		assert.equal(agg.byMode.taker.pre5mStrict.med, 12);
		assert.ok(
			Buffer.byteLength(JSON.stringify(agg), "utf8") < MAX_RESULT_BYTES,
		);
		assert.equal(fnv1a32("abc"), fnv1a32("abc"));
		assert.notEqual(fnv1a32("abc"), fnv1a32("abd"));
	});
});
