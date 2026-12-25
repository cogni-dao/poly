// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5273: `config.hedgeCapBasis: "unmatched"` prices the `maxHedgePairSum` hedge cap
 * against the newest unmatched heavy lots (FIFO) instead of the heavy token's whole
 * position. Real state: fleet-t5b W35 Pune Desai vs Milovanova (held Desai 10 sh at
 * 0.20 then 0.29, Milovanova 5 sh at 0.74; the 0.71 hedge locked the pair at 1.00).
 */

import { describe, expect, it } from "vitest";
import { hashCanonical } from "@/features/algorithms/contract";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerConfig,
	MarketMakerConfigSchema,
	type MarketMakerInput,
	type MarketMakerPlan,
	type MarketMakerTokenFacts,
} from "@/features/algorithms/market-maker";
import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";
import { marketMakerAccountFacts } from "@/features/algorithms/market-maker/runtime/runtime";
import type { MarketExposureRow } from "@/features/trading/order-ledger.types";

const NOW = Date.parse("2026-12-22T05:07:30.000Z");
const A = "desai";
const B = "milovanova";

function token(
	tokenId: string,
	outcome: string,
	bid: number,
	ask: number,
): MarketMakerTokenFacts {
	return {
		tokenId,
		outcome,
		book: {
			bestBid: bid,
			bestBidShares: 120,
			bestAsk: ask,
			bestAskShares: 80,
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

// Desai fair 0.25, Milovanova fair 0.75: the hedge bid wants 0.74.
function input(
	holdings: MarketMakerInput["account"] extends infer T
		? T extends { holdings: infer H }
			? H
			: never
		: never,
): MarketMakerInput {
	return {
		nowMs: NOW,
		conditionId: "0x01877b11",
		tokens: [token(A, "Desai", 0.24, 0.26), token(B, "Milovanova", 0.74, 0.76)],
		game: {
			startedAtMs: NOW - 20 * 60_000,
			ended: false,
			period: "S2",
			observedAtMs: NOW - 5_000,
		},
		account: { holdings, foreignExposure: [], observedAtMs: NOW - 1_000 },
		ownOrders: [],
	};
}

const V1: MarketMakerConfig = {
	...DEFAULT_MARKET_MAKER_CONFIG,
	engineVersion: "v1",
	realizedLegCap: false,
	cancelP95Ms: 1_500,
	pairSum: 0.98,
	sizeShares: 5,
	inventoryCapShares: 5,
	minHalfSpreadCents: 1,
	maxHedgePairSum: 0.96,
};
const UNMATCHED: MarketMakerConfig = { ...V1, hedgeCapBasis: "unmatched" };

const bidOf = (plan: MarketMakerPlan, tokenId: string) =>
	plan.quotes.find((quote) => quote.tokenId === tokenId)?.limitPrice;

// Pair 1 matched (Desai 5 at 0.20, Milovanova 5 at 0.74); pair 2: Desai 5 at 0.29.
const T5B_LOTS = [
	{ shares: 5, costUsdc: 1.0 },
	{ shares: 5, costUsdc: 1.45 },
];
const T5B = (withLots: boolean) => [
	{
		tokenId: A,
		shares: 10,
		costUsdc: 2.45,
		...(withLots ? { lots: T5B_LOTS } : {}),
	},
	{
		tokenId: B,
		shares: 5,
		costUsdc: 3.7,
		...(withLots ? { lots: [{ shares: 5, costUsdc: 3.7 }] } : {}),
	},
];

describe("config.hedgeCapBasis unmatched (bug.5273)", () => {
	it("key absent keeps today's whole-token cap: the t5b state hedges at 0.71 and no diagnostic key appears", () => {
		const plan = planTwoSidedQuotes(input(T5B(false)), V1);
		expect(bidOf(plan, B)).toBe(0.71);
		expect(plan.diagnostics).not.toHaveProperty("hedgeLotsUnknown");
		expect(plan.diagnostics).not.toHaveProperty("hedgeCapBound");
		// Lots on the holdings change nothing while the key is absent.
		expect(bidOf(planTwoSidedQuotes(input(T5B(true)), V1), B)).toBe(0.71);
	});

	it("key set caps the hedge against the unmatched 0.29 lot: 0.67, so FIFO pair 2 locks at 0.96", () => {
		const plan = planTwoSidedQuotes(input(T5B(true)), UNMATCHED);
		expect(bidOf(plan, B)).toBe(0.67);
		expect(0.29 + 0.67).toBeCloseTo(0.96, 10);
		expect(plan.diagnostics).not.toHaveProperty("hedgeLotsUnknown");
		// Mechanism read: the lot cap lowered the hedge bid (0.73 base, capped to 0.67).
		expect(plan.diagnostics.hedgeCapBound).toBe(true);
	});

	it("uses the highest lot price inside the unmatched window", () => {
		// Desai 10 sh: 0.20 x 5 matched, then 0.25 x 2.5 and 0.35 x 2.5 unmatched.
		const holdings = [
			{
				tokenId: A,
				shares: 10,
				costUsdc: 1.0 + 0.625 + 0.875,
				lots: [
					{ shares: 5, costUsdc: 1.0 },
					{ shares: 2.5, costUsdc: 0.625 },
					{ shares: 2.5, costUsdc: 0.875 },
				],
			},
			{
				tokenId: B,
				shares: 5,
				costUsdc: 3.7,
				lots: [{ shares: 5, costUsdc: 3.7 }],
			},
		];
		expect(bidOf(planTwoSidedQuotes(input(holdings), UNMATCHED), B)).toBe(0.61);
	});

	it("lots missing or inconsistent: today's cap applies and the plan says lots_unknown", () => {
		const missing = planTwoSidedQuotes(input(T5B(false)), UNMATCHED);
		expect(bidOf(missing, B)).toBe(0.71);
		expect(missing.diagnostics.hedgeLotsUnknown).toBe(true);
		const wrongSum = T5B(true);
		const heavy = wrongSum[0] as {
			lots: { shares: number; costUsdc: number }[];
		};
		heavy.lots = [{ shares: 5, costUsdc: 1.0 }];
		const inconsistent = planTwoSidedQuotes(input(wrongSum), UNMATCHED);
		expect(bidOf(inconsistent, B)).toBe(0.71);
		expect(inconsistent.diagnostics.hedgeLotsUnknown).toBe(true);
	});

	it("float dust never pulls a neighbour lot into the window (light 4.999999)", () => {
		// Desai 10 sh: 0.40 x 5 then 0.20 x 5; Milovanova 4.999999. Unmatched = 5.000001,
		// the 0.20 lot plus a 1e-6 sliver of the 0.40 lot: the basis stays 0.20, cap 0.76.
		const holdings = [
			{
				tokenId: A,
				shares: 10,
				costUsdc: 3.0,
				lots: [
					{ shares: 5, costUsdc: 2.0 },
					{ shares: 5, costUsdc: 1.0 },
				],
			},
			{
				tokenId: B,
				shares: 4.999999,
				costUsdc: 3.7,
				lots: [{ shares: 4.999999, costUsdc: 3.7 }],
			},
		];
		const plan = planTwoSidedQuotes(input(holdings), UNMATCHED);
		expect(bidOf(plan, B)).toBe(0.74);
		const dust2 = [
			{ ...holdings[0] },
			{
				tokenId: B,
				shares: 4.000004,
				costUsdc: 3.0,
				lots: [{ shares: 4.000004, costUsdc: 3.0 }],
			},
		] as typeof holdings;
		// U = 5.999996: the whole 0.20 lot and 0.999996 of the 0.40 lot: basis 0.40, cap 0.56.
		expect(bidOf(planTwoSidedQuotes(input(dust2), UNMATCHED), B)).toBe(0.56);
	});

	it("an unmatched count at dust (heavy 5, light 4.999999) is flat: no cap, a finite plan", () => {
		const holdings = [
			{
				tokenId: A,
				shares: 5,
				costUsdc: 2.5, // vwap 0.50: today's cap would be 0.46
				lots: [{ shares: 5, costUsdc: 2.5 }],
			},
			{
				tokenId: B,
				shares: 4.999999,
				costUsdc: 3.7,
				lots: [{ shares: 4.999999, costUsdc: 3.7 }],
			},
		];
		const absent = planTwoSidedQuotes(input(holdings), V1);
		expect(bidOf(absent, B)).toBe(0.46);
		const flat = planTwoSidedQuotes(input(holdings), UNMATCHED);
		expect(bidOf(flat, B)).toBe(0.74);
		expect(Number.isFinite(bidOf(flat, B) as number)).toBe(true);
		expect(flat.diagnostics).not.toHaveProperty("hedgeLotsUnknown");
	});

	it("falls back to max price across inWindow > EPS lots when U > 0.05 splits across sub-0.05 partial fills (bug.5344)", () => {
		const holdings = [
			{
				tokenId: A,
				shares: 10.06,
				costUsdc: 2.0 + 5.03 * 0.7 + 0.03 * 0.2,
				lots: [
					{ shares: 5, costUsdc: 2.0 },
					{ shares: 5.03, costUsdc: 5.03 * 0.7 },
					{ shares: 0.03, costUsdc: 0.03 * 0.2 },
				],
			},
			{
				tokenId: B,
				shares: 10,
				costUsdc: 7.4,
				lots: [{ shares: 10, costUsdc: 7.4 }],
			},
		];
		// Heavy A 10.06, light B 10: U = 0.06 (> 0.05), split 0.03 @ 0.20 and 0.03 @ 0.70.
		// Neither lot alone exceeds 0.05, so fallback takes max(0.20, 0.70) = 0.70 -> cap 0.26 (never 0.74).
		expect(bidOf(planTwoSidedQuotes(input(holdings), UNMATCHED), B)).toBe(0.26);
	});

	it("CLOB rounding sliver (0.028169 sh) neither pulls in an older expensive lot nor caps a flat market (bug.5344)", () => {
		const sliverWindow = [
			{
				tokenId: A,
				shares: 10,
				costUsdc: 3.0,
				lots: [
					{ shares: 5, costUsdc: 2.0 },
					{ shares: 5, costUsdc: 1.0 },
				],
			},
			{
				tokenId: B,
				shares: 4.971831,
				costUsdc: 4.971831 * 0.74,
				lots: [{ shares: 4.971831, costUsdc: 4.971831 * 0.74 }],
			},
		];
		// u = 5.028169: 0.028169 <= 0.05 does NOT pull the 0.40 lot into the window; basis stays 0.20 -> bid 0.74.
		expect(bidOf(planTwoSidedQuotes(input(sliverWindow), UNMATCHED), B)).toBe(
			0.74,
		);

		const flatDust = [
			{
				tokenId: A,
				shares: 15,
				costUsdc: 15 * 0.5, // vwap 0.50 -> cap would be 0.46 if not flat
				lots: [{ shares: 15, costUsdc: 15 * 0.5 }],
			},
			{
				tokenId: B,
				shares: 14.971831,
				costUsdc: 14.971831 * 0.74,
				lots: [{ shares: 14.971831, costUsdc: 14.971831 * 0.74 }],
			},
		];
		const flatPlan = planTwoSidedQuotes(input(flatDust), UNMATCHED);
		expect(bidOf(flatPlan, B)).toBe(0.74);
		expect(flatPlan.diagnostics).not.toHaveProperty("hedgeLotsUnknown");
	});

	it("works with the heavy token at index 1 (B): cap 0.20 against the unmatched 0.76 lot, today's 0.23", () => {
		const holdings = [
			{
				tokenId: A,
				shares: 5,
				costUsdc: 1.2,
				lots: [{ shares: 5, costUsdc: 1.2 }],
			},
			{
				tokenId: B,
				shares: 10,
				costUsdc: 3.5 + 3.8,
				lots: [
					{ shares: 5, costUsdc: 3.5 },
					{ shares: 5, costUsdc: 3.8 },
				],
			},
		];
		expect(bidOf(planTwoSidedQuotes(input(holdings), V1), A)).toBe(0.23);
		expect(bidOf(planTwoSidedQuotes(input(holdings), UNMATCHED), A)).toBe(0.2);
	});

	it("concatenates the lots of a token held in two rows, in row order", () => {
		const split = [
			{
				tokenId: A,
				shares: 5,
				costUsdc: 1.0,
				lots: [{ shares: 5, costUsdc: 1.0 }],
			},
			{
				tokenId: A,
				shares: 5,
				costUsdc: 1.45,
				lots: [{ shares: 5, costUsdc: 1.45 }],
			},
			{
				tokenId: B,
				shares: 2,
				costUsdc: 1.48,
				lots: [{ shares: 2, costUsdc: 1.48 }],
			},
			{
				tokenId: B,
				shares: 3,
				costUsdc: 2.22,
				lots: [{ shares: 3, costUsdc: 2.22 }],
			},
		];
		expect(bidOf(planTwoSidedQuotes(input(split), UNMATCHED), B)).toBe(0.67);
	});

	it("an unmatched lot priced above maxHedgePairSum leaves no hedge bid: pair_too_dear", () => {
		const holdings = [
			{
				tokenId: A,
				shares: 10,
				costUsdc: 1.0 + 4.85,
				lots: [
					{ shares: 5, costUsdc: 1.0 },
					{ shares: 5, costUsdc: 4.85 },
				],
			},
			{
				tokenId: B,
				shares: 5,
				costUsdc: 3.7,
				lots: [{ shares: 5, costUsdc: 3.7 }],
			},
		];
		expect(planTwoSidedQuotes(input(holdings), V1).reason).not.toBe(
			"pair_too_dear",
		);
		expect(planTwoSidedQuotes(input(holdings), UNMATCHED)).toMatchObject({
			status: "no_action",
			reason: "pair_too_dear",
		});
	});

	it("the config schema validates hedgeCapBasis across v0, v1, and v2", () => {
		const base = { ...V1 } as Record<string, unknown>;
		expect(
			MarketMakerConfigSchema.safeParse({ ...base, hedgeCapBasis: "unmatched" })
				.success,
		).toBe(true);
		const { maxHedgePairSum: _drop, ...noCap } = base;
		expect(
			MarketMakerConfigSchema.safeParse({
				...noCap,
				hedgeCapBasis: "unmatched",
			}).success,
		).toBe(false);
		expect(
			MarketMakerConfigSchema.safeParse({
				...base,
				engineVersion: "v0",
				hedgeCapBasis: "unmatched",
			}).success,
		).toBe(false);
		const { cancelP95Ms: _c, minHalfSpreadCents: _m, ...v2Base } = base;
		expect(
			MarketMakerConfigSchema.safeParse({
				...v2Base,
				engineVersion: "v2",
				hedgeCapBasis: "unmatched",
			}).success,
		).toBe(true);
		expect(
			MarketMakerConfigSchema.safeParse({
				...v2Base,
				engineVersion: "v2",
				hedgeCapBasis: undefined,
			}).success,
		).toBe(false);
		expect(
			MarketMakerConfigSchema.safeParse({ ...base, hedgeCapBasis: "other" })
				.success,
		).toBe(false);
	});
});

describe("marketMakerAccountFacts lots (bug.5273)", () => {
	const row = (over: Partial<MarketExposureRow>): MarketExposureRow => ({
		target_id: "t1",
		algorithm_id: "poly.market-maker.two-sided",
		token_id: A,
		executed_shares: 5,
		executed_usdc: 1,
		open_orders: 0,
		...over,
	});

	it("key absent: holdings are exactly as before, lots never reach the facts", () => {
		const facts = marketMakerAccountFacts(
			[
				row({
					lots: [{ shares: 5, costUsdc: 1, atMs: 1, clientOrderId: "a" }],
				}),
			],
			"t1",
			NOW,
		);
		expect(JSON.stringify(facts)).toBe(
			JSON.stringify({
				holdings: [{ tokenId: A, shares: 5, costUsdc: 1 }],
				foreignExposure: [],
				observedAtMs: NOW,
			}),
		);
	});

	it("key absent: the hashed facts are identical with or without lots on the exposure rows", () => {
		const plain = marketMakerAccountFacts([row({})], "t1", NOW);
		const withLots = marketMakerAccountFacts(
			[
				row({
					lots: [{ shares: 5, costUsdc: 1, atMs: 1, clientOrderId: "a" }],
				}),
			],
			"t1",
			NOW,
		);
		expect(hashCanonical(withLots)).toBe(hashCanonical(plain));
	});

	it("key set: merges the rows of one token, orders by time then client order id (empty last), drops the sort keys", () => {
		const facts = marketMakerAccountFacts(
			[
				row({
					lots: [
						{ shares: 2, costUsdc: 0.6, atMs: 30, clientOrderId: "c" },
						{ shares: 1, costUsdc: 0.2, atMs: 10, clientOrderId: "z" },
					],
					executed_shares: 3,
					executed_usdc: 0.8,
				}),
				row({
					algorithm_id: null,
					lots: [
						{ shares: 1, costUsdc: 0.5, atMs: 30, clientOrderId: "" },
						{ shares: 1, costUsdc: 0.3, atMs: 30, clientOrderId: "a" },
					],
					executed_shares: 2,
					executed_usdc: 0.8,
				}),
			],
			"t1",
			NOW,
			{ hedgeCapBasis: "unmatched" },
		);
		expect(facts.holdings).toEqual([
			{
				tokenId: A,
				shares: 5,
				costUsdc: 1.6,
				lots: [
					{ shares: 1, costUsdc: 0.2 },
					{ shares: 1, costUsdc: 0.3 },
					{ shares: 2, costUsdc: 0.6 },
					{ shares: 1, costUsdc: 0.5 },
				],
			},
		]);
	});

	it("key set: a row without lots leaves the token's lots unknown", () => {
		const facts = marketMakerAccountFacts(
			[
				row({
					lots: [{ shares: 5, costUsdc: 1, atMs: 1, clientOrderId: "a" }],
				}),
				row({ algorithm_id: null }),
			],
			"t1",
			NOW,
			{ hedgeCapBasis: "unmatched" },
		);
		expect(facts.holdings[0]).not.toHaveProperty("lots");
	});
});
