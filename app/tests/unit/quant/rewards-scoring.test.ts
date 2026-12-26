// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `scripts/quant/rewards-scoring.ts` (task.1791071351).
 */

import { describe, expect, it } from "vitest";
import {
	finalizeDailyRewards,
	mergeDailyGrossRewards,
	type RewardsMarketMetaLike,
	rewardsParamsAt,
	scoreRewardsMinute,
} from "../../../../scripts/quant/rewards-scoring";

function makeMarket(
	overrides: Partial<RewardsMarketMetaLike> = {},
): RewardsMarketMetaLike {
	return {
		conditionId: `0x${"a".repeat(64)}`,
		tokens: [{ tokenId: "yes-1" }, { tokenId: "no-1" }],
		acceptingOrders: true,
		closed: false,
		endedAtMs: null,
		rewardsParamSource: "marker",
		rewardsDailyRateUsd: 100,
		rewardsMaxSpreadCents: 4,
		rewardsMinSizeShares: 10,
		rewardsParamChanges: [
			{
				atMs: 1_000_000,
				dailyRateUsd: 144,
				maxSpreadCents: 4,
				minSizeShares: 10,
				acceptingOrders: true,
				closed: false,
				takerFeeRate: null,
			},
		],
		...overrides,
	};
}

describe("rewardsParamsAt", () => {
	it("refuses pre-marker lookahead and never falls back to top-level rewards fields or raw closed", () => {
		const m = makeMarket({
			closed: true,
			rewardsDailyRateUsd: 999,
			rewardsMaxSpreadCents: 5,
			rewardsMinSizeShares: 1,
		});
		const pre = rewardsParamsAt(m, 999_999);
		expect(pre).toEqual({
			source: "marker",
			hasParams: false,
			dailyRateUsd: null,
			maxSpreadCents: null,
			minSizeShares: null,
			acceptingOrders: null,
			closed: null,
			takerFeeRate: null,
		});
	});

	it("lets the latest seq win when multiple markers share equal atMs", () => {
		const m = makeMarket({
			rewardsParamChanges: [
				{
					atMs: 1_000,
					dailyRateUsd: 50,
					maxSpreadCents: 4,
					minSizeShares: 10,
					acceptingOrders: true,
					closed: false,
					takerFeeRate: null,
				},
				{
					atMs: 1_000,
					dailyRateUsd: 0,
					maxSpreadCents: 4,
					minSizeShares: 10,
					acceptingOrders: false,
					closed: false,
					takerFeeRate: 0.01,
				},
			],
		});
		const pit = rewardsParamsAt(m, 1_000);
		expect(pit.dailyRateUsd).toBe(0);
		expect(pit.acceptingOrders).toBe(false);
		expect(pit.takerFeeRate).toBe(0.01);
	});

	it("derives closed from endedAtMs on gamma_fallback_non_pit instead of raw closed", () => {
		const m = makeMarket({
			rewardsParamSource: "gamma_fallback_non_pit",
			rewardsParamChanges: [],
			closed: true,
			endedAtMs: 5_000,
			rewardsDailyRateUsd: 80,
			rewardsMaxSpreadCents: 3,
			rewardsMinSizeShares: 5,
		});
		expect(rewardsParamsAt(m, 4_999).closed).toBe(false);
		expect(rewardsParamsAt(m, 5_000).closed).toBe(true);
	});

	it("maps missing or unknown rewardsParamSource to unavailable all-null", () => {
		const missing = rewardsParamsAt(
			makeMarket({ rewardsParamSource: undefined }),
			2_000_000,
		);
		expect(missing.source).toBe("unavailable");
		expect(missing.dailyRateUsd).toBeNull();

		const unknown = rewardsParamsAt(
			makeMarket({ rewardsParamSource: "bogus" }),
			2_000_000,
		);
		expect(unknown.source).toBe("unavailable");
		expect(unknown.hasParams).toBe(false);
	});
});

describe("scoreRewardsMinute & finalizeDailyRewards", () => {
	it("scores quadratic weight with c=3.0 boost inside [0.10, 0.90] and skips boost outside", () => {
		const m = makeMarket();
		const byDayIn: Record<string, number> = {};
		const resIn = scoreRewardsMinute({
			market: m,
			nowMs: Date.UTC(2026, 11, 26, 12, 0, 0),
			yesBook: {
				bid: 0.49,
				ask: 0.51,
				l2_bids: [{ price: 0.49, size: 10 }],
				l2_asks: [{ price: 0.51, size: 10 }],
			},
			// One-sided YES order at 0.48 (distance 0.02 vs maxSpread 0.04 -> weight 0.25 * 20 = 5)
			openOrders: [{ tokenId: "yes-1", side: "BUY", price: 0.48, shares: 20 }],
			dailyGrossByUtcDay: byDayIn,
		});
		expect(resIn.quoted).toBe(true);
		expect(resIn.scoring).toBe(true);
		// qArm = 5 / 3, qBid = qAsk = 0.5625 * 10 = 5.625 -> qPool = minQ + |qBid - qAsk| / 3 = 5.625
		const expectedQArm = 5 / 3;
		const expectedQPool = 0.5625 * 10;
		const expectedMinute =
			(144 / 1440) * (expectedQArm / (expectedQPool + expectedQArm));
		expect(resIn.minuteGrossUsdc).toBeCloseTo(expectedMinute, 10);

		const byDayOut: Record<string, number> = {};
		const resOut = scoreRewardsMinute({
			market: m,
			nowMs: Date.UTC(2026, 11, 26, 12, 0, 0),
			yesBook: {
				bid: 0.05,
				ask: 0.07,
				l2_bids: [{ price: 0.05, size: 10 }],
				l2_asks: [{ price: 0.07, size: 10 }],
			},
			openOrders: [{ tokenId: "yes-1", side: "BUY", price: 0.04, shares: 20 }],
			dailyGrossByUtcDay: byDayOut,
		});
		expect(resOut.quoted).toBe(true);
		expect(resOut.scoring).toBe(false);
		expect(resOut.minuteGrossUsdc).toBe(0);
	});

	it("skips scoring when L2 arrays are absent instead of assuming Q_pool = 0", () => {
		const byDay: Record<string, number> = {};
		const res = scoreRewardsMinute({
			market: makeMarket(),
			nowMs: Date.UTC(2026, 11, 26, 12, 0, 0),
			yesBook: { bid: 0.49, ask: 0.51 },
			openOrders: [
				{ tokenId: "yes-1", side: "BUY", price: 0.49, shares: 20 },
				{ tokenId: "no-1", side: "BUY", price: 0.49, shares: 20 },
			],
			dailyGrossByUtcDay: byDay,
		});
		expect(res.quoted).toBe(true);
		expect(res.scoring).toBe(false);
		expect(byDay).toEqual({});
	});

	it("applies the $1.00/day UTC cliff identically on 1-shard and 3-shard splits", () => {
		const single = finalizeDailyRewards({
			"2026-12-26": 0.99,
			"2026-12-27": 1.25,
		});
		expect(single.modeledGrossRewardsUsdc).toBeCloseTo(2.24, 12);
		expect(single.modeledRewardsUsdc).toBeCloseTo(1.25, 12);

		const merged = mergeDailyGrossRewards([
			{ "2026-12-26": 0.4, "2026-12-27": 0.5 },
			{ "2026-12-26": 0.3, "2026-12-27": 0.4 },
			{ "2026-12-26": 0.29, "2026-12-27": 0.35 },
		]);
		const threeShard = finalizeDailyRewards(merged);
		expect(threeShard.modeledGrossRewardsUsdc).toBeCloseTo(
			single.modeledGrossRewardsUsdc,
			12,
		);
		expect(threeShard.modeledRewardsUsdc).toBeCloseTo(
			single.modeledRewardsUsdc,
			12,
		);
	});
});
