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
	REWARDS_RANKER_CONFIG,
	REWARDS_RANKER_LATEST_VERSION,
	REWARDS_RANKER_V2_CONFIG,
	REWARDS_RANKER_V2_VERSION,
	REWARDS_RANKER_V3_CONFIG,
	REWARDS_RANKER_V3_VERSION,
	REWARDS_RANKER_V4_CONFIG,
	REWARDS_RANKER_V4_VERSION,
	REWARDS_RANKER_V5_CONFIG,
	REWARDS_RANKER_V5_VERSION,
	REWARDS_RANKER_VERSION,
	type RewardsCandidateInput,
	rankRewardsAtVersion,
	rankRewardsMarkets,
	resolveRewardsRankerVersion,
} from "@/features/algorithms/selectors";

const BASE_NOW = 1_800_000_000_000;

function makeCalmSeries(
	basePrice = 0.5,
	count = 480,
): { tsMs: number; price: number }[] {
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
			expect(Number.isFinite(res.ranked[0]?.metrics.modeledSharesPerSide)).toBe(
				true,
			);
			expect(Number.isFinite(res.ranked[0]?.metrics.grossDailyRewardUsd)).toBe(
				true,
			);
		}
	});
});

describe("rewards-ranker/v2 (append-only recent 6h jump window + adverseWeight 0.25)", () => {
	it("keeps v1 frozen, absent pin on v1, and stamps version id via rankRewardsAtVersion", () => {
		expect(REWARDS_RANKER_ABSENT_VERSION).toBe("rewards-ranker/v1");
		expect(REWARDS_RANKER_LATEST_VERSION).toBe("rewards-ranker/v2");
		expect(Object.hasOwn(REWARDS_RANKER_CONFIG, "jumpLookbackHours")).toBe(
			false,
		);
		expect(REWARDS_RANKER_CONFIG.adverseWeight).toBe(1);
		expect(REWARDS_RANKER_V2_CONFIG.jumpLookbackHours).toBe(6);
		expect(REWARDS_RANKER_V2_CONFIG.adverseWeight).toBe(0.25);

		const v1 = resolveRewardsRankerVersion(undefined);
		const v2 = resolveRewardsRankerVersion(REWARDS_RANKER_V2_VERSION);
		if (!v1 || !v2) throw new Error("expected v1 and v2 versions");
		expect(v1.id).toBe(REWARDS_RANKER_VERSION);
		expect(v2.id).toBe(REWARDS_RANKER_V2_VERSION);

		const calm = makeCandidate();
		expect(
			rankRewardsAtVersion(v1, { markets: [calm], nowMs: BASE_NOW }).version,
		).toBe("rewards-ranker/v1");
		expect(
			rankRewardsAtVersion(v2, { markets: [calm], nowMs: BASE_NOW }).version,
		).toBe("rewards-ranker/v2");
	});

	it("ignores 18h-old 25c opening jump when last 6h are calm while v1 rejects it as jump_toxic", () => {
		const pts: { tsMs: number; price: number }[] = [];
		// 18-24h ago: 25c opening bootstrap jump
		for (let i = 0; i < 60; i += 1) {
			pts.push({
				tsMs: BASE_NOW - 20 * 3_600_000 + i * 60_000,
				price: i < 30 ? 0.35 : 0.6,
			});
		}
		// Last 6h: calm +/- 0.5c oscillation
		for (let i = 0; i <= 360; i += 1) {
			pts.push({
				tsMs: BASE_NOW - (360 - i) * 60_000,
				price: 0.5 + (i % 2 === 0 ? -0.005 : 0.005),
			});
		}
		const cand = makeCandidate({ priceHistory: pts });
		const v1 = resolveRewardsRankerVersion("rewards-ranker/v1");
		const v2 = resolveRewardsRankerVersion("rewards-ranker/v2");
		if (!v1 || !v2) throw new Error("expected v1 and v2");

		const r1 = rankRewardsAtVersion(v1, { markets: [cand], nowMs: BASE_NOW });
		const r2 = rankRewardsAtVersion(v2, { markets: [cand], nowMs: BASE_NOW });
		expect(r1.ranked).toHaveLength(0);
		expect(r1.excludedByReason.jump_toxic).toBe(1);
		expect(r2.ranked).toHaveLength(1);
		expect(r2.ranked[0]?.metrics.max1mJumpCents).toBe(1);
		expect(r2.ranked[0]?.metrics.jumps3cPerDay).toBe(0);
	});

	it("still rejects recent 14c jumps, enforces 3-jump/6h burst cap, and filters tsMs > nowMs", () => {
		const v2 = resolveRewardsRankerVersion("rewards-ranker/v2");
		if (!v2) throw new Error("expected v2");

		// 14c jump inside last 6h must still be rejected.
		const recentBomb = makeCandidate({
			conditionId: "0xrecent",
			priceHistory: [
				{ tsMs: BASE_NOW - 5 * 3_600_000, price: 0.5 },
				{ tsMs: BASE_NOW - 4 * 3_600_000, price: 0.64 },
				{ tsMs: BASE_NOW, price: 0.64 },
			],
		});
		const bombRes = rankRewardsAtVersion(v2, {
			markets: [recentBomb],
			nowMs: BASE_NOW,
		});
		expect(bombRes.ranked).toHaveLength(0);
		expect(bombRes.excludedByReason.jump_toxic).toBe(1);

		// 3 jumps of 3c inside 6h -> 3 / 0.25 = 12/day (passes); 4 jumps -> 16/day (fails).
		const makeBurst = (jumpCount: number) => {
			const arr: { tsMs: number; price: number }[] = [
				{ tsMs: BASE_NOW - 5 * 3_600_000, price: 0.5 },
			];
			for (let i = 1; i <= jumpCount; i += 1) {
				arr.push({
					tsMs: BASE_NOW - 5 * 3_600_000 + i * 60_000,
					price: i % 2 === 1 ? 0.53 : 0.5,
				});
			}
			// Future jump after nowMs must be ignored by the 6h window.
			arr.push({ tsMs: BASE_NOW + 60_000, price: 0.9 });
			return arr;
		};
		const pass3 = rankRewardsAtVersion(v2, {
			markets: [
				makeCandidate({ conditionId: "0xburst3", priceHistory: makeBurst(3) }),
			],
			nowMs: BASE_NOW,
		});
		expect(pass3.ranked).toHaveLength(1);
		expect(pass3.ranked[0]?.metrics.jumps3cPerDay).toBe(12);
		expect(pass3.ranked[0]?.metrics.max1mJumpCents).toBe(3);

		const fail4 = rankRewardsAtVersion(v2, {
			markets: [
				makeCandidate({ conditionId: "0xburst4", priceHistory: makeBurst(4) }),
			],
			nowMs: BASE_NOW,
		});
		expect(fail4.ranked).toHaveLength(0);
		expect(fail4.excludedByReason.jump_toxic).toBe(1);
	});

	it("falls back to full series fail-closed on <2 points in 6h and applies adverseWeight 0.25 to net only", () => {
		const v2 = resolveRewardsRankerVersion("rewards-ranker/v2");
		if (!v2) throw new Error("expected v2");

		// Only 1 point inside last 6h, plus an older 25c jump -> fallback catches bomb.
		const sparse = makeCandidate({
			conditionId: "0xsparse",
			priceHistory: [
				{ tsMs: BASE_NOW - 20 * 3_600_000, price: 0.4 },
				{ tsMs: BASE_NOW - 19 * 3_600_000, price: 0.65 },
				{ tsMs: BASE_NOW - 1 * 3_600_000, price: 0.5 },
			],
		});
		const sparseRes = rankRewardsAtVersion(v2, {
			markets: [sparse],
			nowMs: BASE_NOW,
		});
		expect(sparseRes.ranked).toHaveLength(0);
		expect(sparseRes.excludedByReason.jump_toxic).toBe(1);

		// Single 6c jump inside 6h: raw jumpAdverseCostUsd reflects 4x extrapolation,
		// while netExpectedDailyUsd deducts 0.25x (canceling the 4x floor -> exact 1-jump cost).
		const singleJump = makeCandidate({
			conditionId: "0xsingle",
			priceHistory: [
				{ tsMs: BASE_NOW - 5 * 3_600_000, price: 0.5 },
				{ tsMs: BASE_NOW - 4 * 3_600_000, price: 0.56 },
				{ tsMs: BASE_NOW, price: 0.56 },
			],
		});
		const r2 = rankRewardsAtVersion(v2, {
			markets: [singleJump],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 25,
		});
		expect(r2.ranked).toHaveLength(1);
		const m = r2.ranked[0]?.metrics;
		if (!m || m.jumpAdverseCostUsd === null)
			throw new Error("expected jump metrics");
		expect(m.netExpectedDailyUsd).toBeCloseTo(
			m.grossDailyRewardUsd - 0.25 * m.jumpAdverseCostUsd,
			4,
		);
	});
});

describe("rewards-ranker/v4 (append-only book imbalance <=5x + two-sided gross >=$2.00/d)", () => {
	it("keeps v1-v3 frozen with book_imbalanced omitted and pins absent=v1 / latest=v2", () => {
		expect(REWARDS_RANKER_ABSENT_VERSION).toBe("rewards-ranker/v1");
		expect(REWARDS_RANKER_LATEST_VERSION).toBe("rewards-ranker/v2");
		expect(Object.hasOwn(REWARDS_RANKER_CONFIG, "maxBookImbalanceRatio")).toBe(
			false,
		);
		expect(
			Object.hasOwn(REWARDS_RANKER_V2_CONFIG, "maxBookImbalanceRatio"),
		).toBe(false);
		expect(
			Object.hasOwn(REWARDS_RANKER_V3_CONFIG, "maxBookImbalanceRatio"),
		).toBe(false);
		expect(REWARDS_RANKER_CONFIG.minDailyRewardUsd).toBe(1.5);
		expect(REWARDS_RANKER_V2_CONFIG.minDailyRewardUsd).toBe(1.5);
		expect(REWARDS_RANKER_V3_CONFIG.minDailyRewardUsd).toBe(1.5);
		expect(REWARDS_RANKER_V4_CONFIG.maxBookImbalanceRatio).toBe(5);
		expect(REWARDS_RANKER_V4_CONFIG.minDailyRewardUsd).toBe(2.0);
		expect(REWARDS_RANKER_V4_CONFIG.preselect).toBe(
			REWARDS_RANKER_V3_CONFIG.preselect,
		);

		const skewed = makeCandidate({
			conditionId: "0xskewed",
			dailyRateUsd: 50,
			bids: [{ price: 0.485, size: 1200 }],
			asks: [{ price: 0.515, size: 48 }], // 25x whale skew; clears $1.50 floor on v1-v3
		});

		for (const verId of [
			REWARDS_RANKER_VERSION,
			REWARDS_RANKER_V2_VERSION,
			REWARDS_RANKER_V3_VERSION,
		]) {
			const ver = resolveRewardsRankerVersion(verId);
			if (!ver) throw new Error(`expected ${verId}`);
			const res = rankRewardsAtVersion(ver, {
				markets: [skewed],
				nowMs: BASE_NOW,
				scoringSlotCapUsd: 20,
			});
			expect(Object.hasOwn(res.excludedByReason, "book_imbalanced")).toBe(
				false,
			);
			expect(res.version).toBe(verId);
			expect(res.ranked).toHaveLength(1);
		}
	});

	it("enforces exact 5.0 pass / 5.01 reject, minQ <= 0 reject, and skew precedence over below_payout_floor", () => {
		const v4 = resolveRewardsRankerVersion(REWARDS_RANKER_V4_VERSION);
		if (!v4) throw new Error("expected v4");

		const exact5 = makeCandidate({
			conditionId: "0xratio5",
			eventSlug: "ev-ratio-5",
			dailyRateUsd: 25,
			bids: [{ price: 0.485, size: 50 }],
			asks: [{ price: 0.515, size: 10 }],
		});
		const over5 = makeCandidate({
			conditionId: "0xratio501",
			eventSlug: "ev-ratio-501",
			dailyRateUsd: 25,
			bids: [{ price: 0.485, size: 50.1 }],
			asks: [{ price: 0.515, size: 10 }],
		});
		const whaleSubFloor = makeCandidate({
			conditionId: "0xwhale-low",
			eventSlug: "ev-whale-low",
			dailyRateUsd: 23,
			bids: [{ price: 0.485, size: 1188.6 }],
			asks: [{ price: 0.515, size: 48.9 }], // 24.3x skew & gross < $2/d at cap $20
		});

		const res = rankRewardsAtVersion(v4, {
			markets: [exact5, over5, whaleSubFloor],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 20,
		});
		expect(res.version).toBe("rewards-ranker/v4");
		expect(res.ranked.map((r) => r.conditionId)).toEqual(["0xratio5"]);
		expect(res.excludedByReason.book_imbalanced).toBe(2);
		expect(res.excludedByReason.below_payout_floor).toBe(0);
	});

	it("rejects minQ <= 0 as book_imbalanced when one side has zero scoring depth", () => {
		const v4 = resolveRewardsRankerVersion(REWARDS_RANKER_V4_VERSION);
		if (!v4) throw new Error("expected v4");

		// Float underflow / extreme skewed tiny ask: bestAsk size=Number.MIN_VALUE -> w * size === 0 while valid bestAsk exists.
		const tinyAskZeroQ = makeCandidate({
			conditionId: "0xminqzero",
			eventSlug: "ev-minq-zero",
			dailyRateUsd: 25,
			bids: [{ price: 0.485, size: 40 }],
			asks: [{ price: 0.515, size: Number.MIN_VALUE }],
		});
		const res = rankRewardsAtVersion(v4, {
			markets: [tinyAskZeroQ],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 20,
		});
		expect(res.ranked).toHaveLength(0);
		expect(res.excludedByReason.book_imbalanced).toBe(1);
		expect(res.excludedByReason.below_payout_floor).toBe(0);
	});

	it("enforces $2.00/d two-sided gross yield floor (1.99 reject, 2.00 pass) and guards non-finite/non-positive ratios", () => {
		const v4 = resolveRewardsRankerVersion(REWARDS_RANKER_V4_VERSION);
		if (!v4) throw new Error("expected v4");

		// With cap=$20, mid=0.50, spread=3c (quoteOffset=1.5c), maxSpread=4.5c:
		// modeledSharesPerSide = 20 / 0.97; symmetric size = 3 * modeledSharesPerSide
		// makes poolProxy === 3 * ourScore, so grossDailyRewardUsd === dailyRateUsd * 0.25 exactly.
		const modeledShares = 20 / (1 - 2 * 0.015);
		const balancedSize = 3 * modeledShares;
		const floor199 = makeCandidate({
			conditionId: "0x199",
			eventSlug: "ev-199",
			dailyRateUsd: 7.96,
			bids: [{ price: 0.485, size: balancedSize }],
			asks: [{ price: 0.515, size: balancedSize }],
		});
		const floor200 = makeCandidate({
			conditionId: "0x200",
			eventSlug: "ev-200",
			dailyRateUsd: 8.0,
			bids: [{ price: 0.485, size: balancedSize }],
			asks: [{ price: 0.515, size: balancedSize }],
		});
		const res = rankRewardsAtVersion(v4, {
			markets: [floor199, floor200],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 20,
		});
		expect(res.ranked.map((r) => r.conditionId)).toEqual(["0x200"]);
		expect(res.ranked[0]?.metrics.grossDailyRewardUsd).toBe(2);
		expect(res.excludedByReason.below_payout_floor).toBe(1);
		expect(res.excludedByReason.book_imbalanced).toBe(0);

		const skewed = makeCandidate({
			conditionId: "0xguard",
			dailyRateUsd: 50,
			bids: [{ price: 0.485, size: 1000 }],
			asks: [{ price: 0.515, size: 10 }], // 100x skew; clears $2.00 floor when guard disabled
		});
		for (const disabledRatio of [
			undefined,
			null,
			0,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			const disabled = rankRewardsMarkets(
				{ markets: [skewed], nowMs: BASE_NOW, scoringSlotCapUsd: 20 },
				{ ...REWARDS_RANKER_V4_CONFIG, maxBookImbalanceRatio: disabledRatio },
			);
			expect(
				Object.hasOwn(disabled.excludedByReason, "book_imbalanced"),
				String(disabledRatio),
			).toBe(false);
			expect(disabled.ranked, String(disabledRatio)).toHaveLength(1);
		}
	});
});

describe("rewards-ranker/v5 (append-only calm-pool turnover EV_slot filter & ranking)", () => {
	const v5BalancedSize = 3 * (20 / (1 - 2 * 0.015));

	function makeBalancedPool(
		overrides: Partial<RewardsCandidateInput> = {},
	): RewardsCandidateInput {
		// With cap=$20, mid=0.50, spread=3c (quoteOffset=1.5c), maxSpread=4.5c:
		// poolProxy === 3 * ourScore -> grossDailyRewardUsd === dailyRateUsd * 0.25 exactly.
		// At dailyRateUsd=16: gross=4.0, estRew=3.0.
		// With feesEnabled!=false: unitAdv = vol24 * 0.025, adv@5% = vol24 * 0.00125 (BE@vol=2400).
		return makeCandidate({
			dailyRateUsd: 16,
			bids: [{ price: 0.485, size: v5BalancedSize }],
			asks: [{ price: 0.515, size: v5BalancedSize }],
			...overrides,
		});
	}

	it("keeps v1-v4 frozen with turnover_ev_negative and v5 metrics omitted, and rejects unknown/proto keys", () => {
		expect(REWARDS_RANKER_ABSENT_VERSION).toBe("rewards-ranker/v1");
		expect(REWARDS_RANKER_LATEST_VERSION).toBe("rewards-ranker/v2");
		expect(resolveRewardsRankerVersion("rewards-ranker/v5")?.id).toBe(
			REWARDS_RANKER_V5_VERSION,
		);
		expect(resolveRewardsRankerVersion("rewards-ranker/v99")).toBeNull();
		expect(resolveRewardsRankerVersion("__proto__")).toBeNull();
		expect(resolveRewardsRankerVersion("toString")).toBeNull();

		const v5Keys = [
			"rewardUptimeFactor",
			"turnoverCaptureRate",
			"turnoverAdverseBaseRate",
			"turnoverFeeRateWhenEnabled",
			"minTurnoverEvDailyUsd",
		] as const;
		for (const cfg of [
			REWARDS_RANKER_CONFIG,
			REWARDS_RANKER_V2_CONFIG,
			REWARDS_RANKER_V3_CONFIG,
			REWARDS_RANKER_V4_CONFIG,
		]) {
			for (const key of v5Keys) {
				expect(Object.hasOwn(cfg, key), key).toBe(false);
			}
		}
		expect(REWARDS_RANKER_V5_CONFIG).toMatchObject({
			maxBookImbalanceRatio: 5,
			minDailyRewardUsd: 2.0,
			rewardUptimeFactor: 0.75,
			turnoverCaptureRate: 0.05,
			turnoverAdverseBaseRate: 0.01,
			turnoverFeeRateWhenEnabled: 0.01,
			minTurnoverEvDailyUsd: 0,
		});
		expect(REWARDS_RANKER_V5_CONFIG.preselect).toBe(
			REWARDS_RANKER_V4_CONFIG.preselect,
		);

		const highVolTrap = makeBalancedPool({
			conditionId: "0xtrap",
			volume24hUsd: 25_000,
		});
		for (const verId of [
			REWARDS_RANKER_VERSION,
			REWARDS_RANKER_V2_VERSION,
			REWARDS_RANKER_V3_VERSION,
			REWARDS_RANKER_V4_VERSION,
		]) {
			const ver = resolveRewardsRankerVersion(verId);
			if (!ver) throw new Error(`expected ${verId}`);
			const res = rankRewardsAtVersion(ver, {
				markets: [highVolTrap],
				nowMs: BASE_NOW,
				scoringSlotCapUsd: 20,
			});
			expect(res.version).toBe(verId);
			expect(
				Object.hasOwn(res.excludedByReason, "turnover_ev_negative"),
				verId,
			).toBe(false);
			expect(res.ranked, verId).toHaveLength(1);
			const m = res.ranked[0]?.metrics;
			if (!m) throw new Error(`expected metrics for ${verId}`);
			expect(Object.hasOwn(m, "turnoverAdverseCostUsd"), verId).toBe(false);
			expect(Object.hasOwn(m, "evSlotNetDailyUsd"), verId).toBe(false);
			expect(Object.hasOwn(m, "breakEvenCapturePct"), verId).toBe(false);
		}
	});

	it("filters high-volume traps and enforces exact unrounded evSlot > minTurnoverEvDailyUsd", () => {
		const v5 = resolveRewardsRankerVersion(REWARDS_RANKER_V5_VERSION);
		if (!v5) throw new Error("expected v5");

		const calm = makeBalancedPool({
			conditionId: "0xcalm",
			eventSlug: "ev-calm",
			volume24hUsd: 1_200,
		});
		const trap = makeBalancedPool({
			conditionId: "0xtrap",
			eventSlug: "ev-trap",
			volume24hUsd: 4_000,
		});
		const exactZero = makeBalancedPool({
			conditionId: "0xzero",
			eventSlug: "ev-zero",
			volume24hUsd: 2_400, // estRew=3.0, adv=3.0 -> evSlot=0 (rejected)
		});
		const tinyPos = makeBalancedPool({
			conditionId: "0xtinypos",
			eventSlug: "ev-tinypos",
			volume24hUsd: 2_399.99, // unrounded evSlot=+0.0000125 (rounds to 0 at 4dp, passes)
		});
		const tinyNeg = makeBalancedPool({
			conditionId: "0xtinyneg",
			eventSlug: "ev-tinyneg",
			volume24hUsd: 2_400.01, // unrounded evSlot=-0.0000125 (rejected)
		});

		const res = rankRewardsAtVersion(v5, {
			markets: [calm, trap, exactZero, tinyPos, tinyNeg],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 20,
		});
		expect(res.version).toBe("rewards-ranker/v5");
		expect(res.ranked.map((r) => r.conditionId)).toEqual([
			"0xcalm",
			"0xtinypos",
		]);
		expect(res.excludedByReason.turnover_ev_negative).toBe(3);
		expect(res.excludedByReason.missing_field).toBe(0);

		const calmMetrics = res.ranked[0]?.metrics;
		expect(calmMetrics?.grossDailyRewardUsd).toBe(4);
		expect(calmMetrics?.turnoverAdverseCostUsd).toBe(1.5);
		expect(calmMetrics?.evSlotNetDailyUsd).toBe(1.5);
		expect(calmMetrics?.breakEvenCapturePct).toBe(10);
		expect(calmMetrics?.netExpectedDailyUsd).toBe(1.5);

		const tinyPosMetrics = res.ranked[1]?.metrics;
		expect(tinyPosMetrics?.evSlotNetDailyUsd).toBe(0);
		expect(tinyPosMetrics?.breakEvenCapturePct).toBe(5);
	});

	it("maps missing/NaN/negative vol24 to missing_field and passes vol24=0 with breakEvenCapturePct=null", () => {
		const v5 = resolveRewardsRankerVersion(REWARDS_RANKER_V5_VERSION);
		if (!v5) throw new Error("expected v5");

		const volNull = makeBalancedPool({
			conditionId: "0xvol-null",
			eventSlug: "ev-vol-null",
			volume24hUsd: null,
		});
		const volNaN = makeBalancedPool({
			conditionId: "0xvol-nan",
			eventSlug: "ev-vol-nan",
			volume24hUsd: Number.NaN,
		});
		const volNeg = makeBalancedPool({
			conditionId: "0xvol-neg",
			eventSlug: "ev-vol-neg",
			volume24hUsd: -1,
		});
		const volZero = makeBalancedPool({
			conditionId: "0xvol-zero",
			eventSlug: "ev-vol-zero",
			volume24hUsd: 0,
		});

		const res = rankRewardsAtVersion(v5, {
			markets: [volNull, volNaN, volNeg, volZero],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 20,
		});
		expect(res.excludedByReason.missing_field).toBe(3);
		expect(res.excludedByReason.turnover_ev_negative).toBe(0);
		expect(res.ranked.map((r) => r.conditionId)).toEqual(["0xvol-zero"]);
		const m = res.ranked[0]?.metrics;
		expect(m?.turnoverAdverseCostUsd).toBe(0);
		expect(m?.evSlotNetDailyUsd).toBe(3);
		expect(m?.breakEvenCapturePct).toBeNull();
		expect(m?.netExpectedDailyUsd).toBe(3);
		expect(
			JSON.parse(JSON.stringify(res)).ranked[0].metrics.breakEvenCapturePct,
		).toBeNull();
	});

	it("applies taker fee curve conservatively for feesEnabled true/null and omits it only for false", () => {
		const v5 = resolveRewardsRankerVersion(REWARDS_RANKER_V5_VERSION);
		if (!v5) throw new Error("expected v5");

		const feeFalse = makeBalancedPool({
			conditionId: "0xfee-false",
			eventSlug: "ev-fee-false",
			feesEnabled: false,
			volume24hUsd: 2_400, // unitAdv = 48, adv = 2.4, evSlot = 0.6, BE = 6.25%
		});
		const feeTrueReject = makeBalancedPool({
			conditionId: "0xfee-true",
			eventSlug: "ev-fee-true",
			feesEnabled: true,
			volume24hUsd: 2_400, // evSlot = 0 -> reject
		});
		const feeNullReject = makeBalancedPool({
			conditionId: "0xfee-null",
			eventSlug: "ev-fee-null",
			feesEnabled: null,
			volume24hUsd: 2_400, // treated as enabled -> evSlot = 0 -> reject
		});
		const feeTruePass = makeBalancedPool({
			conditionId: "0xfee-true-ok",
			eventSlug: "ev-fee-true-ok",
			feesEnabled: true,
			volume24hUsd: 1_200,
		});
		const feeNullPass = makeBalancedPool({
			conditionId: "0xfee-null-ok",
			eventSlug: "ev-fee-null-ok",
			feesEnabled: null,
			volume24hUsd: 1_200,
		});

		const res = rankRewardsAtVersion(v5, {
			markets: [
				feeFalse,
				feeTrueReject,
				feeNullReject,
				feeTruePass,
				feeNullPass,
			],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 20,
		});
		expect(res.excludedByReason.turnover_ev_negative).toBe(2);
		const byId = new Map(res.ranked.map((r) => [r.conditionId, r.metrics]));
		expect(byId.get("0xfee-false")).toMatchObject({
			turnoverAdverseCostUsd: 2.4,
			evSlotNetDailyUsd: 0.6,
			breakEvenCapturePct: 6.25,
		});
		expect(byId.get("0xfee-true-ok")).toMatchObject({
			turnoverAdverseCostUsd: 1.5,
			evSlotNetDailyUsd: 1.5,
			breakEvenCapturePct: 10,
		});
		expect(byId.get("0xfee-null-ok")).toMatchObject({
			turnoverAdverseCostUsd: 1.5,
			evSlotNetDailyUsd: 1.5,
			breakEvenCapturePct: 10,
		});
	});

	it("ranks by min(jumpNetExpectedDailyUsd, evSlotNetDailyUsd)", () => {
		const v5 = resolveRewardsRankerVersion(REWARDS_RANKER_V5_VERSION);
		if (!v5) throw new Error("expected v5");

		const highGrossHighVol = makeBalancedPool({
			conditionId: "0xa-high-vol",
			eventSlug: "ev-a",
			dailyRateUsd: 20, // gross=5, estRew=3.75, jumpNet=5.0, evSlot=0.75 -> min=0.75
			volume24hUsd: 2_400,
		});
		const lowerGrossCalmVol = makeBalancedPool({
			conditionId: "0xb-calm-vol",
			eventSlug: "ev-b",
			dailyRateUsd: 16, // gross=4, estRew=3.0, jumpNet=4.0, evSlot=2.5 -> min=2.5
			volume24hUsd: 400,
		});
		const jumpLimited = makeBalancedPool({
			conditionId: "0xc-jump-limited",
			eventSlug: "ev-c",
			dailyRateUsd: 16, // gross=4, estRew=3.0, vol=0 -> evSlot=3.0, single 8c jump -> jumpNet=2.6598
			volume24hUsd: 0,
			priceHistory: [
				{ tsMs: BASE_NOW - 5 * 3_600_000, price: 0.5 },
				{ tsMs: BASE_NOW - 4 * 3_600_000, price: 0.58 },
				{ tsMs: BASE_NOW, price: 0.58 },
			],
		});

		const res = rankRewardsAtVersion(v5, {
			markets: [highGrossHighVol, lowerGrossCalmVol, jumpLimited],
			nowMs: BASE_NOW,
			scoringSlotCapUsd: 20,
		});
		expect(res.ranked.map((r) => r.conditionId)).toEqual([
			"0xc-jump-limited",
			"0xb-calm-vol",
			"0xa-high-vol",
		]);
		const jumpMetrics = res.ranked[0]?.metrics;
		if (!jumpMetrics || jumpMetrics.jumpAdverseCostUsd === null) {
			throw new Error("expected jump metrics");
		}
		expect(jumpMetrics.evSlotNetDailyUsd).toBe(3);
		expect(jumpMetrics.netExpectedDailyUsd).toBeCloseTo(
			jumpMetrics.grossDailyRewardUsd - 0.25 * jumpMetrics.jumpAdverseCostUsd,
			4,
		);
		expect(jumpMetrics.netExpectedDailyUsd).toBeLessThan(
			jumpMetrics.evSlotNetDailyUsd ?? 0,
		);
		expect(res.ranked[1]?.metrics.netExpectedDailyUsd).toBe(2.5);
		expect(res.ranked[2]?.metrics.netExpectedDailyUsd).toBe(0.75);
	});

	it("disables the turnover EV filter and omits keys when any of the 5 knobs is missing or out of domain", () => {
		const highVolTrap = makeBalancedPool({
			conditionId: "0xtrap-disabled",
			volume24hUsd: 25_000,
		});
		const invalidOverrides = [
			{ rewardUptimeFactor: undefined },
			{ rewardUptimeFactor: 0 },
			{ rewardUptimeFactor: -0.5 },
			{ rewardUptimeFactor: Number.NaN },
			{ rewardUptimeFactor: Number.POSITIVE_INFINITY },
			{ turnoverCaptureRate: null },
			{ turnoverCaptureRate: -0.01 },
			{ turnoverAdverseBaseRate: -0.001 },
			{ turnoverFeeRateWhenEnabled: Number.NaN },
			{ minTurnoverEvDailyUsd: Number.POSITIVE_INFINITY },
			{ minTurnoverEvDailyUsd: undefined },
		];
		for (const patch of invalidOverrides) {
			const res = rankRewardsMarkets(
				{ markets: [highVolTrap], nowMs: BASE_NOW, scoringSlotCapUsd: 20 },
				{ ...REWARDS_RANKER_V5_CONFIG, ...patch },
			);
			const label = JSON.stringify(patch);
			expect(
				Object.hasOwn(res.excludedByReason, "turnover_ev_negative"),
				label,
			).toBe(false);
			expect(res.ranked, label).toHaveLength(1);
			const m = res.ranked[0]?.metrics;
			if (!m) throw new Error(`expected metrics for ${label}`);
			expect(Object.hasOwn(m, "turnoverAdverseCostUsd"), label).toBe(false);
			expect(Object.hasOwn(m, "evSlotNetDailyUsd"), label).toBe(false);
			expect(Object.hasOwn(m, "breakEvenCapturePct"), label).toBe(false);
		}
	});
});
