// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for pure `rewards-ranker/v1` selector (`task.1791071197`).
 * Covers determinism, clamped quadratic scoring, anonymous-L2 pool proxy,
 * payout floor refusal, jump-bomb toxicity refusal, calm weather admission,
 * 1-per-event dedupe, `UNKNOWN_REFUSES`, and `Object.hasOwn` version refusal.
 */

import { describe, expect, it } from "vitest";
import {
	computeAnonymousPoolScoreProxy,
	computeJumpRiskSummary,
	computeQuadraticDistanceFactor,
	REWARDS_RANKER_ABSENT_VERSION,
	REWARDS_RANKER_VERSION,
	type RewardsCandidateInput,
	rankRewardsAtVersion,
	rankRewardsMarkets,
	resolveRewardsRankerVersion,
} from "@/features/algorithms/selectors";

const BASE_NOW = 1_800_000_000_000;

function makeCalmSeries(basePrice = 0.5, count = 480): { tsMs: number; price: number }[] {
	// 8 hours of 1-minute gentle +/- 0.5¢ oscillation (max jump 1¢, 0 jumps >=3¢).
	return Array.from({ length: count }, (_, i) => ({
		tsMs: BASE_NOW - (count - i) * 60_000,
		price: basePrice + (i % 2 === 0 ? -0.005 : 0.005),
	}));
}

function makeToxicSeries(count = 480): { tsMs: number; price: number }[] {
	// Contains a 25¢ headline jump.
	return Array.from({ length: count }, (_, i) => ({
		tsMs: BASE_NOW - (count - i) * 60_000,
		price: i < 200 ? 0.5 : 0.75,
	}));
}

function makeCandidate(
	overrides: Partial<RewardsCandidateInput> = {},
): RewardsCandidateInput {
	return {
		conditionId: "0xweather1",
		eventSlug: "highest-temperature-in-miami-on-december-27-2026",
		marketSlug: "miami-74-75f",
		question: "Highest temperature in Miami 74-75F?",
		category: "weather_daily",
		isSports: false,
		outcomes: ["Yes", "No"],
		tokenIds: ["t-yes-1", "t-no-1"],
		dailyRateUsd: 25,
		maxSpreadCents: 4.5,
		minSizeShares: 20,
		feesEnabled: true,
		closed: false,
		endDateMs: BASE_NOW + 24 * 3_600_000,
		volume24hUsd: 12_000,
		liquidityUsd: 5_000,
		bids: [
			{ price: 0.48, size: 30 },
			{ price: 0.44, size: 500 }, // outside 4.5c band -> must score 0!
		],
		asks: [
			{ price: 0.52, size: 30 },
			{ price: 0.56, size: 500 }, // outside 4.5c band -> must score 0!
		],
		priceHistory: makeCalmSeries(0.5),
		...overrides,
	};
}

describe("rewards-ranker/v1", () => {
	it("resolves pinned absent version and rejects unknown or prototype keys", () => {
		expect(resolveRewardsRankerVersion(undefined)?.id).toBe(
			REWARDS_RANKER_ABSENT_VERSION,
		);
		expect(resolveRewardsRankerVersion(REWARDS_RANKER_VERSION)?.id).toBe(
			REWARDS_RANKER_VERSION,
		);
		expect(resolveRewardsRankerVersion("rewards-ranker/v99")).toBeNull();
		expect(resolveRewardsRankerVersion("toString")).toBeNull();
		expect(resolveRewardsRankerVersion("__proto__")).toBeNull();
		expect(resolveRewardsRankerVersion("constructor")).toBeNull();
	});

	it("clamps quadratic distance factor strictly to 0 at or outside rewardsMaxSpread", () => {
		expect(computeQuadraticDistanceFactor(0, 0.045)).toBeCloseTo(1, 10);
		expect(computeQuadraticDistanceFactor(0.0225, 0.045)).toBeCloseTo(0.25, 10);
		expect(computeQuadraticDistanceFactor(0.045, 0.045)).toBe(0);
		expect(computeQuadraticDistanceFactor(0.08, 0.045)).toBe(0);
		expect(computeQuadraticDistanceFactor(-0.01, 0.045)).toBe(0);

		const proxy = computeAnonymousPoolScoreProxy(
			[
				{ price: 0.48, size: 30 },
				{ price: 0.4, size: 1000 },
			],
			[
				{ price: 0.52, size: 30 },
				{ price: 0.6, size: 1000 },
			],
			0.5,
			0.045,
			true,
		);
		expect(proxy.qBid).toBeCloseTo(((0.045 - 0.02) / 0.045) ** 2 * 30, 6);
		expect(proxy.poolProxy).toBeCloseTo(proxy.qBid, 6);
	});

	it("admits calm weather pool and excludes crowded macro, jump bombs, and sports", () => {
		const calmWeather = makeCandidate();
		const crowdedMacro = makeCandidate({
			conditionId: "0xmacro",
			eventSlug: "fed-jan-2027",
			category: "macro_politics",
			dailyRateUsd: 1_000,
			maxSpreadCents: 3.5,
			bids: [{ price: 0.49, size: 1_000_000 }],
			asks: [{ price: 0.51, size: 1_000_000 }],
		});
		const jumpBomb = makeCandidate({
			conditionId: "0xjump",
			eventSlug: "avengers-box-office",
			category: "culture_tech",
			dailyRateUsd: 150,
			maxSpreadCents: 6.5,
			priceHistory: makeToxicSeries(),
		});
		const sports = makeCandidate({
			conditionId: "0xsports",
			eventSlug: "nba-lal-bos",
			isSports: true,
		});
		const wideSpread = makeCandidate({
			conditionId: "0xwide",
			eventSlug: "wide-pool",
			bids: [{ price: 0.45, size: 20 }],
			asks: [{ price: 0.55, size: 20 }],
		});
		const bigMinSize = makeCandidate({
			conditionId: "0xbigmin",
			eventSlug: "big-min-pool",
			minSizeShares: 200,
		});
		const nearExpiry = makeCandidate({
			conditionId: "0xexp",
			eventSlug: "expiring-soon",
			endDateMs: BASE_NOW + 30 * 60_000,
		});
		const noHistory = makeCandidate({
			conditionId: "0xnohist",
			eventSlug: "missing-hist",
			priceHistory: [],
		});

		const res = rankRewardsMarkets({
			markets: [
				calmWeather,
				crowdedMacro,
				jumpBomb,
				sports,
				wideSpread,
				bigMinSize,
				nearExpiry,
				noHistory,
			],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 50,
		});

		expect(res.ranked.map((r) => r.conditionId)).toEqual(["0xweather1"]);
		expect(res.ranked[0]?.metrics.grossDailyRewardUsd).toBeGreaterThan(10);
		expect(res.ranked[0]?.metrics.netExpectedDailyUsd).toBeGreaterThan(10);
		expect(res.excludedByReason.below_payout_floor).toBe(1);
		expect(res.excludedByReason.jump_toxic).toBe(1);
		expect(res.excludedByReason.sports_excluded).toBe(1);
		expect(res.excludedByReason.spread_exceeds_max_spread).toBe(1);
		expect(res.excludedByReason.min_size_exceeds_cap).toBe(1);
		expect(res.excludedByReason.near_expiry).toBe(1);
		expect(res.excludedByReason.missing_field).toBe(1);
	});

	it("deduplicates to 1 best market per event and is order-independent", () => {
		const worse = makeCandidate({
			conditionId: "0xb",
			dailyRateUsd: 12,
		});
		const better = makeCandidate({
			conditionId: "0xa",
			dailyRateUsd: 25,
		});
		const v = resolveRewardsRankerVersion(undefined);
		if (!v) throw new Error("expected default version");
		const r1 = rankRewardsAtVersion(v, {
			markets: [worse, better],
			nowMs: BASE_NOW,
		});
		const r2 = rankRewardsAtVersion(v, {
			markets: [better, worse],
			nowMs: BASE_NOW,
		});
		expect(r1).toEqual(r2);
		expect(r1.ranked.map((x) => x.conditionId)).toEqual(["0xa"]);
		expect(r1.excludedByReason.secondary_event_market).toBe(1);
	});

	it("emits nulls (never 0 or NaN) for jump summary on fewer than 2 valid points", () => {
		const empty = computeJumpRiskSummary([], 0.015, 50);
		expect(empty).toEqual({
			max1mJumpCents: null,
			jumps3cPerDay: null,
			jumpAdverseCostUsd: null,
		});
	});

	it("counts IEEE-754 exact 3c jumps (0.45->0.48 and 0.55->0.58) without float miss", () => {
		const pts = [
			{ tsMs: BASE_NOW - 86_400_000, price: 0.45 },
			{ tsMs: BASE_NOW - 86_340_000, price: 0.48 },
			{ tsMs: BASE_NOW - 43_200_000, price: 0.55 },
			{ tsMs: BASE_NOW, price: 0.58 },
		];
		const jump = computeJumpRiskSummary(pts, 0.015, 50);
		expect(jump.max1mJumpCents).toBe(7);
		expect(jump.jumps3cPerDay).toBe(3);
		expect(Number.isFinite(jump.jumpAdverseCostUsd)).toBe(true);
	});

	it("falls back safely on out-of-range scoringSlotCapUsd (0.004, 1e-9, 1e307, 1e308)", () => {
		const calm = makeCandidate();
		for (const invalid of [0.004, 1e-9, 1e307, 1e308]) {
			const res = rankRewardsMarkets({
				markets: [calm],
				nowMs: BASE_NOW,
				scoringSlotCapUsd: invalid,
			});
			expect(res.scoringSlotCapUsd).toBe(50);
			expect(Number.isFinite(res.scoringSlotCapUsd)).toBe(true);
			expect(res.ranked).toHaveLength(1);
			expect(
				Number.isFinite(res.ranked[0]?.metrics.modeledSharesPerSide),
			).toBe(true);
			expect(
				Number.isFinite(res.ranked[0]?.metrics.grossDailyRewardUsd),
			).toBe(true);
		}
	});
});
