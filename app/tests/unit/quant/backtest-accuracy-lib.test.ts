// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `scripts/quant/backtest-accuracy-lib.ts` (task.1791071327, Rev 3).
 */
import { describe, expect, it } from "vitest";
import {
	computeBacktestAccuracyMetrics,
	computeCohortSha256,
} from "../../../../scripts/quant/backtest-accuracy-lib";

const WIN_START = "2026-12-20T00:00:00.000Z";
const WIN_END = "2026-12-27T00:00:00.000Z";
const IN_WIN = Date.parse("2026-12-22T12:00:00.000Z") / 1_000;
const OUT_WIN = Date.parse("2026-12-19T23:59:59.000Z") / 1_000;

describe("backtest-accuracy-lib", () => {
	it("computes canonical cohortSha256 independent of input ordering and case", () => {
		const a = computeCohortSha256({
			algorithmId: "poly.rewards-maker",
			windowStart: WIN_START,
			windowEnd: WIN_END,
			conditionIds: ["0xBB", "0xaa", "0xAA"],
		});
		const b = computeCohortSha256({
			algorithmId: "poly.rewards-maker",
			windowStart: "2026-12-20T00:00:00Z",
			windowEnd: "2026-12-27T00:00:00Z",
			conditionIds: ["0xaa", "0xbb"],
		});
		expect(a).toBe(b);
		expect(a).toMatch(/^sha256:[a-f0-9]{64}$/);
	});

	it("separates TRADE condition_id edge join from wallet x UTC REWARD window", () => {
		const res = computeBacktestAccuracyMetrics({
			algorithmId: "poly.rewards-maker",
			windowStart: WIN_START,
			windowEnd: WIN_END,
			backtestMarkets: [
				{
					conditionId: "0xCond1",
					settled: true,
					winnerTokenId: "tok-win",
					fills: 2,
					costUsdc: 100,
					netUsdc: 5,
				},
				{
					conditionId: "0xunsettled",
					settled: false,
					winnerTokenId: "tok-x",
					fills: 5,
					costUsdc: 200,
					netUsdc: 10,
				},
			],
			liveActivities: [
				{
					type: "TRADE",
					condition_id: "0xcond1",
					token_id: "tok-win",
					side: "BUY",
					size: 100,
					usdc_size: 80,
					timestamp: IN_WIN,
				},
				{
					type: "TRADE",
					condition_id: "0xcond1",
					token_id: "tok-win",
					side: "SELL",
					size: 20,
					usdc_size: 18,
					timestamp: IN_WIN + 10,
				},
				{
					// Ignored: unknown side must not inflate liveFills
					type: "TRADE",
					condition_id: "0xcond1",
					token_id: "tok-win",
					side: "UNKNOWN",
					size: 10,
					usdc_size: 10,
					timestamp: IN_WIN + 20,
				},
				{
					// Ignored: REDEEM must never double-count settlement payout
					type: "REDEEM",
					condition_id: "0xcond1",
					token_id: "tok-win",
					side: "SELL",
					size: 80,
					usdc_size: 80,
					timestamp: IN_WIN + 100,
				},
				{
					// Ignored: outside window
					type: "TRADE",
					condition_id: "0xcond1",
					token_id: "tok-win",
					side: "BUY",
					size: 50,
					usdc_size: 50,
					timestamp: OUT_WIN,
				},
			],
			liveRewards: [
				// Data API v2 REWARD rows carry condition_id: ""
				{ type: "REWARD", usdc_size: 4.5, timestamp: IN_WIN },
				{ type: "REWARD", usdc_size: 1.5, timestamp: IN_WIN + 3600 },
				{ type: "REWARD", usdc_size: 99, timestamp: OUT_WIN },
			],
			modeledRewardsUsdc: 5.4,
			includeRewardsWindow: true,
		});

		// live winningShares = 100 - 20 = 80, sellProceeds = 18, buyCost = 80 => net = 18 => edge = 22.5%
		// bt net = 5, cost = 100 => edge = 5%
		// bias = 5 - 22.5 = -17.5%
		expect(res.overlapMarkets).toBe(1);
		expect(res.liveSettledMarkets).toBe(1);
		expect(res.liveFills).toBe(2);
		expect(res.backtestFills).toBe(2);
		expect(res.liveEdgePct).toBe(22.5);
		expect(res.backtestEdgePct).toBe(5);
		expect(res.edgeBiasPct).toBe(-17.5);
		expect(res.edgeWmaePct).toBe(17.5);
		expect(res.fillRatio).toBe(1);
		expect(res.liveRewardsUsdc).toBe(6);
		expect(res.modeledRewardsUsdc).toBe(5.4);
		expect(res.rewardsRatio).toBe(0.9);
	});

	it("returns null on zero denominators and throws on SPLIT/MERGE/CONVERSION", () => {
		const empty = computeBacktestAccuracyMetrics({
			algorithmId: "poly.rewards-maker",
			windowStart: WIN_START,
			windowEnd: WIN_END,
			backtestMarkets: [],
			liveActivities: [],
			liveRewards: [],
			modeledRewardsUsdc: 10,
			includeRewardsWindow: true,
		});
		expect(empty.liveEdgePct).toBeNull();
		expect(empty.edgeBiasPct).toBeNull();
		expect(empty.edgeWmaePct).toBeNull();
		expect(empty.fillRatio).toBeNull();
		expect(empty.liveRewardsUsdc).toBe(0);
		expect(empty.rewardsRatio).toBeNull();

		expect(() =>
			computeBacktestAccuracyMetrics({
				algorithmId: "poly.market-maker.two-sided",
				windowStart: WIN_START,
				windowEnd: WIN_END,
				backtestMarkets: [],
				liveActivities: [
					{
						type: "SPLIT",
						condition_id: "0xabc",
						token_id: "t1",
						side: "BUY",
						size: 10,
						usdc_size: 10,
						timestamp: IN_WIN,
					},
				],
				liveRewards: [],
				modeledRewardsUsdc: null,
				includeRewardsWindow: false,
			}),
		).toThrow("unsupported_live_activity_type:SPLIT");

		expect(() =>
			computeBacktestAccuracyMetrics({
				algorithmId: "poly.market-maker.two-sided",
				windowStart: WIN_START,
				windowEnd: WIN_END,
				backtestMarkets: [],
				liveActivities: [
					{
						type: "TRADE",
						condition_id: "0xabc",
						token_id: "t1",
						side: "BUY",
						size: 10,
						usdc_size: 10,
						timestamp: Number.NaN,
					},
				],
				liveRewards: [],
				modeledRewardsUsdc: null,
				includeRewardsWindow: false,
			}),
		).toThrow("invalid_live_activity_timestamp");

		expect(() =>
			computeBacktestAccuracyMetrics({
				algorithmId: "poly.rewards-maker",
				windowStart: WIN_START,
				windowEnd: WIN_END,
				backtestMarkets: [],
				liveActivities: [],
				liveRewards: [{ type: "REWARD", usdc_size: 1, timestamp: Number.NaN }],
				modeledRewardsUsdc: null,
				includeRewardsWindow: true,
			}),
		).toThrow("invalid_live_reward_timestamp");

		expect(() =>
			computeBacktestAccuracyMetrics({
				algorithmId: "poly.rewards-maker",
				windowStart: WIN_START,
				windowEnd: WIN_END,
				backtestMarkets: [
					{
						conditionId: "0xabc",
						settled: true,
						winnerTokenId: "t1",
						fills: 1,
						costUsdc: 10,
						netUsdc: 1,
					},
				],
				liveActivities: [
					{
						type: "TRADE",
						condition_id: "0xabc",
						token_id: "t1",
						side: "BUY",
						size: -1,
						usdc_size: 10,
						timestamp: IN_WIN,
					},
				],
				liveRewards: [],
				modeledRewardsUsdc: null,
				includeRewardsWindow: false,
			}),
		).toThrow("invalid_live_activity_amounts");

		expect(() =>
			computeBacktestAccuracyMetrics({
				algorithmId: "poly.rewards-maker",
				windowStart: WIN_START,
				windowEnd: WIN_END,
				backtestMarkets: [],
				liveActivities: [],
				liveRewards: [{ type: "REWARD", usdc_size: -1, timestamp: IN_WIN }],
				modeledRewardsUsdc: null,
				includeRewardsWindow: true,
			}),
		).toThrow("invalid_live_reward_amount");
	});
});
