// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Falsifiers for the light-leg take (task.1791071183,
 * maker-light-leg-take): band trigger, NEVER_OPEN, ONE_TAKE_IN_FLIGHT,
 * FACTS_GATED, FILLABLE_SIZE, CANCEL_THEN_TAKE, HEDGE_CAP and ABSENT_IS_OLD.
 */

import { describe, expect, it } from "vitest";

import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerTokenFacts,
} from "@/features/algorithms/market-maker";
import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";

const NOW = Date.parse("2026-12-20T01:00:00.000Z");
const A = "2001";
const B = "2002";

const V1: MarketMakerConfig = {
	...DEFAULT_MARKET_MAKER_CONFIG,
	engineVersion: "v1",
	realizedLegCap: false,
	cancelP95Ms: 5_000,
	inventoryCapShares: 50,
	marketCapUsd: 200,
};
const BAND: MarketMakerConfig = { ...V1, takerHedgeBandShares: 10 };

function token(
	tokenId: string,
	outcome: string,
	bid: number | null,
	ask: number | null,
	askShares = 80,
): MarketMakerTokenFacts {
	return {
		tokenId,
		outcome,
		book: {
			bestBid: bid,
			bestBidShares: 120,
			bestAsk: ask,
			bestAskShares: askShares,
			observedAtMs: NOW - 200,
		},
		metadata: {
			tickSize: 0.01,
			minOrderShares: 5,
			minOrderUsdc: 1,
			feeRateBps: 0,
			negRisk: false,
			acceptingOrders: true,
			observedAtMs: NOW - 30_000,
		},
	};
}

function input(
	sharesA: number,
	sharesB: number,
	overrides: Partial<MarketMakerInput> = {},
): MarketMakerInput {
	return {
		nowMs: NOW,
		conditionId: "0xfeed",
		tokens: [token(A, "Home", 0.47, 0.49), token(B, "Away", 0.51, 0.53)],
		game: {
			startedAtMs: NOW - 20 * 60_000,
			ended: false,
			period: "Q2",
			observedAtMs: NOW - 5_000,
		},
		account: {
			holdings: [
				{ tokenId: A, shares: sharesA, costUsdc: sharesA * 0.5 },
				{ tokenId: B, shares: sharesB, costUsdc: sharesB * 0.5 },
			],
			foreignExposure: [],
			observedAtMs: NOW - 3_000,
		},
		ownOrders: [],
		...overrides,
	};
}

describe("maker light-leg take", () => {
	it("ABSENT_IS_OLD: without the band the plan carries no take and equals the quote plan", () => {
		const result = planTwoSidedQuotes(input(40, 0), V1);
		expect(result.takes).toEqual([]);
		const withZeroUnmatched = planTwoSidedQuotes(input(5, 5), BAND);
		expect(withZeroUnmatched).toEqual(planTwoSidedQuotes(input(5, 5), V1));
	});

	it("takes the light leg at its best ask down to the band", () => {
		const result = planTwoSidedQuotes(input(40, 5), BAND);
		expect(result.status).toBe("ready");
		expect(result.takes).toEqual([
			{
				tokenId: B,
				outcome: "Away",
				limitPrice: 0.53,
				shares: 25,
				sizeUsdc: 13.25,
				unmatchedBefore: 35,
			},
		]);
	});

	it("does not take at or inside the band", () => {
		expect(planTwoSidedQuotes(input(15, 5), BAND).takes).toEqual([]);
		expect(planTwoSidedQuotes(input(5, 5), BAND).takes).toEqual([]);
	});

	it("NEVER_OPEN: flat inventory never takes, even with a zero band", () => {
		const zero = { ...V1, takerHedgeBandShares: 0 };
		expect(planTwoSidedQuotes(input(0, 0), zero).takes).toEqual([]);
		const take = planTwoSidedQuotes(input(0, 12), zero).takes[0];
		expect(take?.tokenId).toBe(A);
		expect(take?.shares).toBe(12);
	});

	it("FILLABLE_SIZE: caps at the visible ask size and refuses below the order minimum", () => {
		const thin = input(40, 5, {
			tokens: [token(A, "Home", 0.47, 0.49), token(B, "Away", 0.51, 0.53, 7)],
		});
		expect(planTwoSidedQuotes(thin, BAND).takes[0]?.shares).toBe(7);
		const tiny = input(40, 5, {
			tokens: [token(A, "Home", 0.47, 0.49), token(B, "Away", 0.51, 0.53, 3)],
		});
		expect(planTwoSidedQuotes(tiny, BAND).takes).toEqual([]);
		expect(planTwoSidedQuotes(input(18, 5), BAND).takes).toEqual([]);
	});

	it("ONE_TAKE_IN_FLIGHT: no take while the last one is unresolved", () => {
		const pending = input(40, 5);
		const account = pending.account;
		if (account === null) throw new Error("fixture");
		expect(
			planTwoSidedQuotes(
				{ ...pending, account: { ...account, takeUnresolved: true } },
				BAND,
			).takes,
		).toEqual([]);
	});

	it("FACTS_GATED: no take before the game, after it, on stale books or beside foreign exposure", () => {
		const base = input(40, 5);
		const game = base.game;
		const account = base.account;
		if (game === null || account === null) throw new Error("fixture");
		const cases: MarketMakerInput[] = [
			{ ...base, game: { ...game, startedAtMs: NOW + 60_000 } },
			{ ...base, game: { ...game, ended: true } },
			{
				...base,
				tokens: base.tokens.map((t) =>
					t.book === null
						? t
						: { ...t, book: { ...t.book, observedAtMs: NOW - 60_000 } },
				),
			},
			{
				...base,
				account: {
					...account,
					foreignExposure: [{ tokenId: A, algorithmId: "x", kind: "position" }],
				},
			},
		];
		for (const value of cases) {
			expect(planTwoSidedQuotes(value, BAND).takes).toEqual([]);
		}
	});

	it("refuses a take when the light spread is wider than maxSpreadCents", () => {
		const wide = input(40, 5, {
			tokens: [token(A, "Home", 0.47, 0.49), token(B, "Away", 0.4, 0.53)],
		});
		expect(planTwoSidedQuotes(wide, BAND).takes).toEqual([]);
	});

	it("rejects a negative band as invalid config", () => {
		const result = planTwoSidedQuotes(input(40, 5), {
			...V1,
			takerHedgeBandShares: -1,
		});
		expect(result.status).toBe("blocked");
		expect(result.takes).toEqual([]);
	});

	it("CANCEL_THEN_TAKE: a take frame quotes nothing and cancels every owned order", () => {
		const result = planTwoSidedQuotes(
			input(40, 5, {
				ownOrders: [
					{ orderId: "o-b", tokenId: B, level: 0, limitPrice: 0.5, shares: 5 },
					{ orderId: "o-a", tokenId: A, level: 0, limitPrice: 0.46, shares: 5 },
				],
			}),
			BAND,
		);
		expect(result.reason).toBe("light_leg_take");
		expect(result.quotes).toEqual([]);
		expect(result.intents).toEqual([]);
		expect(result.cancels.map((c) => c.orderId).sort()).toEqual(["o-a", "o-b"]);
		expect(result.cancels.every((c) => c.reason === "light_leg_take")).toBe(
			true,
		);
		expect(result.takes).toHaveLength(1);
	});

	it("HEDGE_CAP: no take that lifts held cost above 2 × marketCapUsd", () => {
		// held cost 22.5 + take 13.25 = 35.75 > 2 × 15
		expect(
			planTwoSidedQuotes(input(40, 5), { ...BAND, marketCapUsd: 15 }).takes,
		).toEqual([]);
		expect(
			planTwoSidedQuotes(input(40, 5), { ...BAND, marketCapUsd: 18 }).takes,
		).toHaveLength(1);
	});

	it("no take during post_score_pause (task.1791071265)", () => {
		const base = input(40, 5);
		const game = base.game;
		if (game === null) throw new Error("fixture");
		const result = planTwoSidedQuotes(
			{
				...base,
				game: { ...game, score: "10-7", scoreChangedAtMs: NOW - 2_000 },
			},
			{ ...BAND, postScorePauseMs: 10_000 },
		);
		expect(result.reason).toBe("post_score_pause");
		expect(result.takes).toEqual([]);
	});

	it("no take during depth_collapse_pause (task.1791071304)", () => {
		const base = input(40, 5);
		const result = planTwoSidedQuotes(
			{
				...base,
				tokens: base.tokens.map((t) => ({
					...t,
					bookHistory: [
						{ bestBid: 0.45, bestAsk: 0.55, observedAtMs: NOW - 1_000, bidDepthWithin2c: 1_000 },
						{ bestBid: 0.45, bestAsk: 0.55, observedAtMs: NOW - 200, bidDepthWithin2c: 100 },
					],
				})),
			},
			{ ...BAND, depthCollapsePauseMs: 2_000 },
		);
		expect(result.reason).toBe("depth_collapse_pause");
		expect(result.takes).toEqual([]);
	});

	it("no take at extreme odds", () => {
		const result = planTwoSidedQuotes(input(40, 5), {
			...BAND,
			minFairPrice: 0.49,
		});
		expect(result.reason).toBe("extreme_odds");
		expect(result.takes).toEqual([]);
	});

	it("the band is valid only under engine v1", () => {
		const result = planTwoSidedQuotes(input(40, 5), {
			...BAND,
			engineVersion: "v0",
		});
		expect(result.status).toBe("blocked");
		expect(result.takes).toEqual([]);
	});

	it("TAKE_RETRY_PAUSE: no take within 30 s of a take that did not fill", () => {
		const base = input(40, 5);
		const account = base.account;
		if (account === null) throw new Error("fixture");
		const at = (ms: number) =>
			planTwoSidedQuotes(
				{ ...base, account: { ...account, lastTakeNoFillAtMs: NOW - ms } },
				BAND,
			).takes;
		expect(at(29_999)).toEqual([]);
		expect(at(30_000)).toHaveLength(1);
	});
});
