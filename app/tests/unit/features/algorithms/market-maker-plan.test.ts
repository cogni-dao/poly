// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The market-maker-pricing-engine falsifiers (task.1791071054), the planner
 * purity guard, the run-fact split and the build-time planner digest.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/algorithms";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	joinMarketMakerInput,
	MARKET_MAKER_VENUE_MIN_ORDER_USDC,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerOwnOrder,
	type MarketMakerPlan,
	type MarketMakerTokenFacts,
	splitMarketMakerInput,
	staleOwnedBids,
} from "@/features/algorithms/market-maker";
import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";
import {
	createMarketMakerRuntime,
	MARKET_MAKER_PLANNER_DIGEST,
} from "@/features/algorithms/market-maker/runtime";

const NOW = Date.parse("2026-12-10T23:00:00.000Z");
const A = "1001";
const B = "1002";
const CONDITION = "0xc0ffee";
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const PLANNER_DIR = path.resolve(
	"src/features/algorithms/market-maker/planner",
);

function token(
	tokenId: string,
	outcome: string,
	bid: number | null,
	ask: number | null,
	tickSize = 0.01,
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
			tickSize,
			minOrderShares: 5,
			minOrderUsdc: 1,
			feeRateBps: 0,
			negRisk: false,
			acceptingOrders: true,
			observedAtMs: NOW - 30_000,
		},
	};
}

function input(overrides: Partial<MarketMakerInput> = {}): MarketMakerInput {
	return {
		nowMs: NOW,
		conditionId: CONDITION,
		tokens: [token(A, "Lakers", 0.47, 0.49), token(B, "Celtics", 0.51, 0.53)],
		game: {
			startedAtMs: NOW - 20 * 60_000,
			ended: false,
			period: "Q2",
			observedAtMs: NOW - 5_000,
		},
		account: { holdings: [], foreignExposure: [], observedAtMs: NOW - 3_000 },
		ownOrders: [],
		...overrides,
	};
}

function plan(
	value: MarketMakerInput,
	config: MarketMakerConfig = DEFAULT_MARKET_MAKER_CONFIG,
): MarketMakerPlan {
	return planTwoSidedQuotes(value, config);
}

function order(
	orderId: string,
	tokenId: string,
	limitPrice: number,
): MarketMakerOwnOrder {
	return { orderId, tokenId, level: 0, limitPrice, shares: 5 };
}

/** Complementary books: B bid = 1 - A ask, B ask = 1 - A bid (in ticks). */
function complementary(bidTicks: number, askTicks: number, scale = 100) {
	const price = (ticks: number) => Number((ticks / scale).toFixed(6));
	return [
		token(A, "Lakers", price(bidTicks), price(askTicks), 1 / scale),
		token(
			B,
			"Celtics",
			price(scale - askTicks),
			price(scale - bidTicks),
			1 / scale,
		),
	];
}

describe("poly.market-maker.two-sided version 0 (engine falsifiers)", () => {
	it("bids on both outcomes when both books are complete and the game is live", () => {
		const result = plan(input());
		expect(result.status).toBe("ready");
		expect(result.reason).toBe("quoted");
		expect(result.intents).toEqual([
			{
				tokenId: A,
				outcome: "Lakers",
				level: 0,
				limitPrice: 0.47,
				shares: 5,
				sizeUsdc: 2.35,
			},
			{
				tokenId: B,
				outcome: "Celtics",
				level: 0,
				limitPrice: 0.52,
				shares: 5,
				sizeUsdc: 2.6,
			},
		]);
		expect(result.cancels).toEqual([]);
	});

	it("keeps bidA + bidB <= pairSum on every tick boundary, 0.01 and 0.99 edges included", () => {
		const configs = [
			DEFAULT_MARKET_MAKER_CONFIG,
			{ ...DEFAULT_MARKET_MAKER_CONFIG, pairSum: 0.97 },
			{ ...DEFAULT_MARKET_MAKER_CONFIG, pairSum: 0.955 },
		];
		let quotedBoth = 0;
		for (const config of configs) {
			for (const spread of [1, 2, 3, 4]) {
				for (let bid = 1; bid + spread <= 99; bid += 1) {
					const result = plan(
						input({ tokens: complementary(bid, bid + spread) }),
						config,
					);
					const prices = result.quotes.map((quote) => quote.limitPrice);
					if (prices.length === 2) {
						quotedBoth += 1;
						expect((prices[0] ?? 0) + (prices[1] ?? 0)).toBeLessThanOrEqual(
							config.pairSum + 1e-9,
						);
					} else {
						expect(result.quotes).toEqual([]);
						expect(["pair_too_dear", "would_cross"]).toContain(result.reason);
					}
				}
			}
		}
		expect(quotedBoth).toBeGreaterThan(500);
		const low = plan(input({ tokens: complementary(1, 2) }));
		const high = plan(input({ tokens: complementary(98, 99) }));
		expect(low.quotes.map((quote) => quote.limitPrice)).toEqual([0.01, 0.98]);
		expect(high.quotes.map((quote) => quote.limitPrice)).toEqual([0.98, 0.01]);
	});

	it("keeps the pair under pairSum on a 0.001 tick grid too", () => {
		for (let bid = 1; bid + 2 <= 999; bid += 37) {
			const result = plan(input({ tokens: complementary(bid, bid + 2, 1000) }));
			const sum = result.quotes.reduce(
				(total, quote) => total + quote.limitPrice,
				0,
			);
			if (result.quotes.length === 2)
				expect(sum).toBeLessThanOrEqual(0.99 + 1e-9);
		}
	});

	it("bids below askA on a one-tick book and keeps the pair complete within one tick", () => {
		const result = plan(input({ tokens: complementary(48, 49) }));
		const [bidA, bidB] = result.quotes.map((quote) => quote.limitPrice) as [
			number,
			number,
		];
		expect(bidA).toBeLessThan(0.49);
		expect(bidA + bidB).toBeLessThanOrEqual(0.99 + 1e-9);
		expect(bidA + bidB).toBeGreaterThanOrEqual(0.99 - 0.01 - 1e-9);
		expect(result.diagnostics.fairSource).toBe("mid_a");
	});

	it.each([
		[
			"crossed",
			[token(A, "Lakers", 0.5, 0.49), token(B, "Celtics", 0.51, 0.53)],
			"blocked",
			"crossed_book",
		],
		[
			"one-sided",
			[token(A, "Lakers", 0.47, null), token(B, "Celtics", 0.51, 0.53)],
			"blocked",
			"one_sided_book",
		],
		[
			"wide",
			[token(A, "Lakers", 0.38, 0.5), token(B, "Celtics", 0.5, 0.62)],
			"no_action",
			"spread_too_wide",
		],
	] as const)("refuses a %s book by name", (_label, tokens, status, reason) => {
		const result = plan(input({ tokens: [...tokens] }));
		expect(result.status).toBe(status);
		expect(result.reason).toBe(reason);
		expect(result.intents).toEqual([]);
	});

	it("blocks a stale book with zero actions, even with owned orders", () => {
		const stale = { ...token(A, "Lakers", 0.47, 0.49) };
		const result = plan(
			input({
				tokens: [
					{
						...stale,
						book: {
							...(stale.book as NonNullable<typeof stale.book>),
							observedAtMs: NOW - 5_001,
						},
					},
					token(B, "Celtics", 0.51, 0.53),
				],
				ownOrders: [order("o-1", A, 0.47)],
			}),
		);
		expect(result).toMatchObject({
			status: "blocked",
			reason: "stale_facts",
			detail: "book",
			intents: [],
			cancels: [],
		});
	});

	it.each([
		["game state", { game: null }, "game_state"],
		["account facts", { account: null }, "account"],
		[
			"token metadata",
			{
				tokens: [
					{ ...token(A, "Lakers", 0.47, 0.49), metadata: null },
					token(B, "Celtics", 0.51, 0.53),
				],
			},
			"metadata",
		],
	] as const)("blocks on missing %s", (_label, overrides, detail) => {
		const result = plan(input(overrides as Partial<MarketMakerInput>));
		expect(result).toMatchObject({
			status: "blocked",
			reason: "missing_facts",
			detail,
		});
	});

	it("gates fair on outcome A's spread in cents: 10c sets fair, 11c falls back to 1 - mid B", () => {
		const at10 = plan(
			input({
				tokens: [token(A, "Lakers", 0.4, 0.5), token(B, "Celtics", 0.53, 0.55)],
			}),
		);
		expect(at10.diagnostics.fairSource).toBe("mid_a");
		const at11 = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.39, 0.5),
					token(B, "Celtics", 0.53, 0.55),
				],
			}),
		);
		expect(at11.diagnostics.fairSource).toBe("complement_b");
		// On a 0.001 tick, 9.9 cents is 99 ticks and still sets fair.
		const fine = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.401, 0.5, 0.001),
					token(B, "Celtics", 0.5, 0.599, 0.001),
				],
			}),
		);
		expect(fine.diagnostics.fairSource).toBe("mid_a");
	});

	it("uses 1 - mid of B when A's spread is too wide", () => {
		const result = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.38, 0.5),
					token(B, "Celtics", 0.53, 0.55),
				],
			}),
		);
		expect(result.diagnostics.fairSource).toBe("complement_b");
		expect(result.quotes.map((quote) => quote.limitPrice)).toEqual([
			0.45, 0.54,
		]);
	});

	it("cancels only when the game ended", () => {
		const owned = [order("o-a", A, 0.47), order("o-b", B, 0.52)];
		const result = plan(
			input({
				game: {
					...(input().game as NonNullable<MarketMakerInput["game"]>),
					ended: true,
				},
				ownOrders: owned,
			}),
		);
		expect(result.reason).toBe("game_over");
		expect(result.intents).toEqual([]);
		expect(result.cancels.map((cancel) => cancel.orderId)).toEqual([
			"o-a",
			"o-b",
		]);
	});

	it("cancels on an ended game even when the book is stale", () => {
		const stale = token(A, "Lakers", 0.47, 0.49);
		const result = plan(
			input({
				tokens: [
					{
						...stale,
						book: {
							...(stale.book as NonNullable<typeof stale.book>),
							observedAtMs: NOW - 60_000,
						},
					},
					token(B, "Celtics", 0.51, 0.53),
				],
				game: {
					...(input().game as NonNullable<MarketMakerInput["game"]>),
					ended: true,
				},
				ownOrders: [order("o-a", A, 0.47)],
			}),
		);
		expect(result.reason).toBe("game_over");
		expect(result.cancels).toHaveLength(1);
	});

	it("treats a market that stopped accepting orders as game over", () => {
		const closed = token(A, "Lakers", 0.47, 0.49);
		const result = plan(
			input({
				tokens: [
					{
						...closed,
						metadata: {
							...(closed.metadata as NonNullable<typeof closed.metadata>),
							acceptingOrders: false,
						},
					},
					token(B, "Celtics", 0.51, 0.53),
				],
				ownOrders: [order("o-b", B, 0.52)],
			}),
		);
		expect(result).toMatchObject({
			reason: "game_over",
			detail: "not_accepting_orders",
			intents: [],
		});
		expect(result.cancels).toHaveLength(1);
	});

	it("refuses pre_game before startedAt", () => {
		const result = plan(
			input({
				game: {
					...(input().game as NonNullable<MarketMakerInput["game"]>),
					startedAtMs: NOW + 60_000,
				},
			}),
		);
		expect(result).toMatchObject({
			status: "no_action",
			reason: "pre_game",
			intents: [],
		});
	});

	it("refuses pre_game while the source still reports period NS after the scheduled start", () => {
		const game = input().game as NonNullable<MarketMakerInput["game"]>;
		const result = plan(input({ game: { ...game, period: "NS" } }));
		expect(result).toMatchObject({
			status: "no_action",
			reason: "pre_game",
			detail: "period_not_started",
			intents: [],
		});
		expect(plan(input({ game: { ...game, period: "Q1" } })).reason).toBe(
			"quoted",
		);
	});

	it("quotes one side when the other side is past the inventory cap", () => {
		const atCap = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 10, costUsdc: 4.7 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
		);
		expect(atCap.quotes).toHaveLength(2);
		const past = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 11, costUsdc: 5.17 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
		);
		expect(past.reason).toBe("inventory_cap");
		expect(past.quotes.map((quote) => quote.tokenId)).toEqual([B]);
		expect(past.diagnostics.withheldTokenId).toBe(A);
	});

	it("scales the single-lot inventory cap floor to max(cap, size) without a 2x multiplier", () => {
		const singleLotCfg = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			inventoryCapShares: 5,
			maxSkewTicks: 0,
		};
		const atFive = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			singleLotCfg,
		);
		expect(atFive.reason).toBe("quoted");
		expect(atFive.diagnostics.inventoryCapShares).toBe(5);
		const pastFive = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 6, costUsdc: 2.82 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			singleLotCfg,
		);
		expect(pastFive.reason).toBe("inventory_cap");
		expect(pastFive.quotes.map((quote) => quote.tokenId)).toEqual([B]);

		const tokens = complementary(3, 4);
		const holding = (shares: number) => ({
			holdings: [{ tokenId: A, shares, costUsdc: shares * 0.03 }],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		});
		const noSkew = { ...DEFAULT_MARKET_MAKER_CONFIG, maxSkewTicks: 0 };
		const atCap = plan(input({ tokens, account: holding(34) }), noSkew);
		expect(atCap.reason).toBe("quoted");
		expect(atCap.diagnostics).toMatchObject({
			sizeShares: 34,
			inventoryCapShares: 34,
		});
		const pastCap = plan(input({ tokens, account: holding(35) }), noSkew);
		expect(pastCap.reason).toBe("inventory_cap");
		expect(pastCap.quotes.map((quote) => quote.tokenId)).toEqual([B]);
	});

	it("refuses other_algorithm_position and withdraws its own quotes", () => {
		const result = plan(
			input({
				account: {
					holdings: [],
					foreignExposure: [
						{
							tokenId: A,
							algorithmId: "poly.copy-mirror.position-gap",
							kind: "position",
						},
					],
					observedAtMs: NOW - 1_000,
				},
				ownOrders: [order("o-a", A, 0.47)],
			}),
		);
		expect(result.reason).toBe("other_algorithm_position");
		expect(result.intents).toEqual([]);
		expect(result.cancels).toEqual([
			{
				orderId: "o-a",
				tokenId: A,
				level: 0,
				reason: "other_algorithm_position",
			},
		]);
	});

	it("refuses pair_too_dear when the tick grid cannot fit pairSum", () => {
		const result = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.4, 0.5, 0.1),
					token(B, "Celtics", 0.5, 0.6, 0.1),
				],
			}),
		);
		expect(result.reason).toBe("pair_too_dear");
	});

	it("clamps a crossed single leg post-only (top.ask - 1) instead of refusing would_cross", () => {
		const result = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.4, 0.42),
					token(B, "Celtics", 0.57, 0.59),
				],
			}),
		);
		expect(result.reason).toBe("quoted");
		expect(
			result.quotes.map((quote) => [quote.tokenId, quote.limitPrice]),
		).toEqual([
			[A, 0.4],
			[B, 0.58],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: [
						token(A, "Lakers", 0.4, 0.42),
						token(B, "Celtics", 0.57, 0.59),
					],
					ownOrders: result.quotes.map((q, i) =>
						order(`q-${i}`, q.tokenId, q.limitPrice),
					),
				},
				DEFAULT_MARKET_MAKER_CONFIG,
			),
		).toEqual([]);
	});

	it("raises both sides to a side's minimum shares, and refuses market_cap past the cap", () => {
		const floor = token(A, "Lakers", 0.47, 0.49);
		const raised = plan(
			input({
				tokens: [
					{
						...floor,
						metadata: {
							...(floor.metadata as NonNullable<typeof floor.metadata>),
							minOrderShares: 10,
						},
					},
					token(B, "Celtics", 0.51, 0.53),
				],
			}),
		);
		expect(raised.quotes.map((quote) => quote.shares)).toEqual([10, 10]);

		expect(
			plan(
				input({
					account: {
						holdings: [
							{ tokenId: A, shares: 100, costUsdc: 47 },
							{ tokenId: B, shares: 100, costUsdc: 52 },
						],
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
					},
				}),
			).reason,
		).toBe("market_cap");
	});

	it("raises both sides to one common size when one side is under the minimum value (0.03 -> 34 shares)", () => {
		const result = plan(input({ tokens: complementary(3, 4) }));
		expect(result.reason).toBe("quoted");
		expect(
			result.quotes.map((quote) => [
				quote.limitPrice,
				quote.shares,
				quote.sizeUsdc,
			]),
		).toEqual([
			[0.03, 34, 1.02],
			[0.96, 34, 32.64],
		]);
		for (const quote of result.quotes)
			expect(quote.sizeUsdc).toBeGreaterThanOrEqual(1);
	});

	it("raises the common size to the venue's $1 minimum on a cheap leg even when the metadata states none (bid 0.06 → 17 shares; bid 0.50 → 5)", () => {
		const live = (tokens: MarketMakerTokenFacts[]) =>
			tokens.map((t) => ({
				...t,
				metadata: t.metadata && { ...t.metadata, minOrderUsdc: null },
			}));
		const cheap = plan(input({ tokens: live(complementary(6, 8)) }));
		expect(cheap.reason).toBe("quoted");
		expect(cheap.quotes.map((q) => [q.limitPrice, q.shares])).toEqual([
			[0.06, 17],
			[0.93, 17],
		]);
		for (const quote of cheap.quotes) {
			expect(quote.limitPrice * quote.shares).toBeGreaterThanOrEqual(1);
		}
		const even = plan(input({ tokens: live(complementary(50, 52)) }));
		expect(even.reason).toBe("quoted");
		expect(even.quotes.map((q) => q.shares)).toEqual([5, 5]);
		expect(MARKET_MAKER_VENUE_MIN_ORDER_USDC).toBe(1);
	});

	it("refuses market_cap when the common size makes the pair too dear for the cap (0.001)", () => {
		const tokens = complementary(1, 2, 1000);
		const result = plan(input({ tokens }));
		expect(result).toMatchObject({
			reason: "market_cap",
			quotes: [],
			intents: [],
		});
		const roomy = plan(input({ tokens }), {
			...DEFAULT_MARKET_MAKER_CONFIG,
			marketCapUsd: 1_000,
		});
		expect(
			roomy.quotes.map((quote) => [quote.limitPrice, quote.shares]),
		).toEqual([
			[0.001, 1000],
			[0.989, 1000],
		]);
	});

	it("yields zero BUY intents for every refusal except the inventory cap", () => {
		const game = input().game as NonNullable<MarketMakerInput["game"]>;
		const owned = [order("o-a", A, 0.47), order("o-b", B, 0.52)];
		const refusals: Array<[string, MarketMakerPlan]> = [
			[
				"spread_too_wide",
				plan(
					input({
						ownOrders: owned,
						tokens: [
							token(A, "Lakers", 0.38, 0.5),
							token(B, "Celtics", 0.5, 0.62),
						],
					}),
				),
			],
			[
				"pair_too_dear",
				plan(
					input({
						ownOrders: owned,
						tokens: [
							token(A, "Lakers", 0.4, 0.5, 0.1),
							token(B, "Celtics", 0.5, 0.6, 0.1),
						],
					}),
				),
			],
			[
				"market_cap",
				plan(input({ ownOrders: owned }), {
					...DEFAULT_MARKET_MAKER_CONFIG,
					marketCapUsd: 1,
				}),
			],
			[
				"game_over",
				plan(input({ ownOrders: owned, game: { ...game, ended: true } })),
			],
			[
				"pre_game",
				plan(input({ ownOrders: owned, game: { ...game, period: "NS" } })),
			],
			[
				"other_algorithm_position",
				plan(
					input({
						ownOrders: owned,
						account: {
							holdings: [],
							foreignExposure: [
								{ tokenId: A, algorithmId: null, kind: "open_order" },
							],
							observedAtMs: NOW - 1_000,
						},
					}),
				),
			],
		];
		for (const [reason, result] of refusals) {
			expect(result.reason).toBe(reason);
			expect(result.intents).toEqual([]);
			expect(result.quotes).toEqual([]);
			expect(result.cancels.map((cancel) => cancel.orderId)).toEqual([
				"o-a",
				"o-b",
			]);
		}
		const capped = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 15, costUsdc: 7.05 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
		);
		expect(capped.reason).toBe("inventory_cap");
		expect(capped.intents).toHaveLength(1);
	});

	it("keeps resting quotes within requoteLagTicks, cancels toxic drops immediately, and replaces >= lag rises", () => {
		const steady = plan(
			input({ ownOrders: [order("o-a", A, 0.47), order("o-b", B, 0.52)] }),
		);
		expect(steady).toMatchObject({
			status: "no_action",
			reason: "quoted",
			intents: [],
			cancels: [],
		});
		// 1-tick shift: B dropped 0.52 -> 0.51 (toxic, cancels immediately);
		// A rose 0.47 -> 0.48 (lag = 1 < requoteLagTicks=2, held safely at 0.47).
		const moved1 = plan(
			input({
				tokens: [token(A, "Lakers", 0.48, 0.5), token(B, "Celtics", 0.5, 0.52)],
				ownOrders: [order("o-a", A, 0.47), order("o-b", B, 0.52)],
			}),
		);
		expect(moved1.cancels).toEqual([
			{ orderId: "o-b", tokenId: B, level: 0, reason: "replaced" },
		]);
		expect(
			moved1.intents.map((quote) => [quote.tokenId, quote.limitPrice]),
		).toEqual([[B, 0.51]]);
		expect(
			moved1.quotes.map((quote) => [quote.tokenId, quote.limitPrice]),
		).toEqual([
			[A, 0.47],
			[B, 0.51],
		]);
		// 2-tick rise on A triggers cancel/replace even with hysteresis enabled.
		const moved2 = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
				ownOrders: [order("o-a", A, 0.47), order("o-b", B, 0.52)],
			}),
		);
		expect(moved2.cancels).toEqual([
			{ orderId: "o-a", tokenId: A, level: 0, reason: "replaced" },
			{ orderId: "o-b", tokenId: B, level: 0, reason: "replaced" },
		]);
		// Disabling hysteresis (requoteLagTicks: 0) replaces on a 1-tick rise too.
		const strict = plan(
			input({
				tokens: [token(A, "Lakers", 0.48, 0.5), token(B, "Celtics", 0.5, 0.52)],
				ownOrders: [order("o-a", A, 0.47), order("o-b", B, 0.52)],
			}),
			{ ...DEFAULT_MARKET_MAKER_CONFIG, requoteLagTicks: 0 },
		);
		expect(strict.cancels).toHaveLength(2);
	});

	it("yields byte-identical plans for three identical snapshots", () => {
		const outputs = [1, 2, 3].map(() => JSON.stringify(plan(input())));
		expect(new Set(outputs).size).toBe(1);
		const evaluations = [1, 2, 3].map(() =>
			JSON.stringify(
				evaluateAlgorithm({
					definition: ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"],
					input: input(),
					config: DEFAULT_MARKET_MAKER_CONFIG,
					implementationRevision: REVISION,
					assignmentId: "assignment-1",
					correlationId: "session-1:1",
				}),
			),
		);
		expect(new Set(evaluations).size).toBe(1);
	});
});

describe("poly.market-maker.two-sided version 1 realized-leg cap (task.1791071074)", () => {
	const VERSION_0: MarketMakerConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		realizedLegCap: false,
	};
	/** After the fair moved: A 0.58/0.60, B 0.40/0.42, so rule 2 bids [0.58, 0.41]. */
	const movedBooks = () => [
		token(A, "Spurs", 0.58, 0.6),
		token(B, "Celtics", 0.4, 0.42),
	];
	const holdings = (
		rows: { tokenId: string; shares: number; costUsdc: number }[],
	) => ({ holdings: rows, foreignExposure: [], observedAtMs: NOW - 1_000 });
	const prices = (result: MarketMakerPlan) =>
		result.quotes.map((quote) => [quote.tokenId, quote.limitPrice]);

	it("is on by default and bumps the algorithm version", () => {
		expect(DEFAULT_MARKET_MAKER_CONFIG.realizedLegCap).toBe(true);
		expect(
			ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"].codeVersion,
		).toBe("market-maker/two-sided-v1");
	});

	it("replays 2026-12-12: A fills 5 at 0.6225, fair moves, A skews down 2 ticks to 0.56 and B caps at 0.36", () => {
		const replay = input({
			tokens: movedBooks(),
			account: holdings([{ tokenId: A, shares: 5, costUsdc: 3.1125 }]),
		});
		expect(prices(plan(replay, { ...VERSION_0, maxSkewTicks: 0 }))).toEqual([
			[A, 0.58],
			[B, 0.41],
		]);
		const result = plan(replay);
		expect(result.reason).toBe("quoted");
		expect(prices(result)).toEqual([
			[A, 0.56],
			[B, 0.36],
		]);
		expect(result.diagnostics).toMatchObject({
			bidA: 0.56,
			bidB: 0.36,
			realizedLegCaps: [null, 0.36],
		});
		// The realized pair if B fills: 0.6225 + 0.36 = 0.9825 <= pairSum.
		expect(0.6225 + 0.36).toBeLessThanOrEqual(
			DEFAULT_MARKET_MAKER_CONFIG.pairSum,
		);
	});

	it("skews heavy leg passively and light leg aggressively within cap and post-only bounds, aligned with staleOwnedBids", () => {
		// Wide spread on B (0.37/0.43) while A holds 5 @ 0.50 (capB = 0.49):
		// base [0.58, 0.41] skews 2 ticks -> heavy A 0.56, light B improves 0.41 -> 0.42 (topB.ask - 1).
		const wideB = [
			token(A, "Spurs", 0.57, 0.6),
			token(B, "Celtics", 0.37, 0.43),
		];
		const acct = holdings([{ tokenId: A, shares: 5, costUsdc: 2.5 }]);
		const skewed = plan(input({ tokens: wideB, account: acct }));
		expect(prices(skewed)).toEqual([
			[A, 0.56],
			[B, 0.42],
		]);
		// Passing the skewed resting quotes + account back to staleOwnedBids emits zero false cancels.
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: wideB,
					account: acct,
					ownOrders: skewed.quotes.map((q, i) =>
						order(`sk-${i}`, q.tokenId, q.limitPrice),
					),
				},
				DEFAULT_MARKET_MAKER_CONFIG,
			),
		).toEqual([]);
	});

	it("checks each leg against its opposite when both legs hold fills", () => {
		// A heavy (20 @ 0.6225 vs 15 @ 0.41): B is capped by budget term (0.24), A skews 2 ticks to 0.56.
		const aHeavy = plan(
			input({
				tokens: movedBooks(),
				account: holdings([
					{ tokenId: A, shares: 20, costUsdc: 12.45 },
					{ tokenId: B, shares: 15, costUsdc: 6.15 },
				]),
			}),
		);
		expect(prices(aHeavy)).toEqual([
			[A, 0.56],
			[B, 0.24],
		]);
		expect(aHeavy.diagnostics.realizedLegCaps).toEqual([null, 0.24]);
		// A B fill at the cap lands the pair read at pairSum: 0.6225 + 0.3675.
		expect(0.6225 + (6.15 + 5 * 0.24) / 20).toBeLessThanOrEqual(0.99 + 1e-9);
		// B heavy (20 @ 0.45 vs 15 @ 0.58): A is capped at
		// min(0.99 - 0.45, (19.8 - 9 - 8.7) / 5) = 0.42, B skews 2 ticks to 0.39.
		const bHeavy = plan(
			input({
				tokens: movedBooks(),
				account: holdings([
					{ tokenId: A, shares: 15, costUsdc: 8.7 },
					{ tokenId: B, shares: 20, costUsdc: 9 },
				]),
			}),
		);
		expect(prices(bHeavy)).toEqual([
			[A, 0.42],
			[B, 0.39],
		]);
		expect(bHeavy.diagnostics.realizedLegCaps).toEqual([0.42, null]);
		// A cap above the rule-2 bid never raises it (0.99 - 0.30 = 0.69 > 0.41).
		const loose = plan(
			input({
				tokens: movedBooks(),
				account: holdings([{ tokenId: A, shares: 5, costUsdc: 1.5 }]),
			}),
		);
		expect(prices(loose)).toEqual([
			[A, 0.56],
			[B, 0.41],
		]);
	});

	it("four steps: a balanced book, a fair move and a new A fill cap B at the unmatched VWAP (0.29), not the held average (0.34)", () => {
		const fills = new Map<string, { shares: number; costUsdc: number }>();
		const fill = (result: MarketMakerPlan, tokenId: string) => {
			const quote = result.quotes.find((row) => row.tokenId === tokenId);
			if (!quote) throw new Error(`no quote on ${tokenId}`);
			const prior = fills.get(tokenId) ?? { shares: 0, costUsdc: 0 };
			fills.set(tokenId, {
				shares: prior.shares + quote.shares,
				costUsdc: prior.costUsdc + quote.sizeUsdc,
			});
			return quote.limitPrice;
		};
		const at = (aBid: number, aAsk: number) =>
			plan(
				input({
					tokens: [
						token(A, "Spurs", aBid, aAsk),
						token(
							B,
							"Celtics",
							Number((1 - aAsk).toFixed(2)),
							Number((1 - aBid).toFixed(2)),
						),
					],
					account: holdings(
						[...fills].map(([tokenId, row]) => ({ tokenId, ...row })),
					),
				}),
			);
		// 1. A fills 5 @ 0.60.
		expect(fill(at(0.6, 0.62), A)).toBe(0.6);
		// 2. B is capped at 0.39 and fills 5 @ 0.39: one pair at 0.99.
		expect(fill(at(0.6, 0.62), B)).toBe(0.39);
		// 3. The fair moves to A; the book is balanced, so no cap. A fills 5 @ 0.70.
		const moved = at(0.7, 0.72);
		expect(moved.diagnostics.realizedLegCaps).toEqual([null, null]);
		expect(fill(moved, A)).toBe(0.7);
		// 4. The fair moves back: rule 2 bids B 0.39, the held average would
		// allow 0.34, the unmatched shares' VWAP (0.70) allows 0.29.
		const back = at(0.6, 0.62);
		expect(back.diagnostics.realizedLegCaps).toEqual([null, 0.29]);
		expect(fill(back, B)).toBe(0.29);
		const a = fills.get(A) as { shares: number; costUsdc: number };
		const b = fills.get(B) as { shares: number; costUsdc: number };
		expect(a.shares).toBe(b.shares);
		// Pair read heavy.vwap + light.vwap: 0.65 + 0.34 = 0.99.
		expect(a.costUsdc / a.shares + b.costUsdc / b.shares).toBeLessThanOrEqual(
			DEFAULT_MARKET_MAKER_CONFIG.pairSum + 1e-9,
		);
	});

	it("with no fills or matched fills, version 1 equals the flag-off plan byte for byte; flag off keeps version 0's quotes and cancels and gains only the realizedLegCaps diagnostics field", () => {
		for (const value of [
			input(),
			input({ tokens: movedBooks() }),
			input({
				tokens: movedBooks(),
				account: holdings([
					{ tokenId: A, shares: 15, costUsdc: 9.3375 },
					{ tokenId: B, shares: 15, costUsdc: 6.15 },
				]),
			}),
		]) {
			expect(JSON.stringify(plan(value))).toBe(
				JSON.stringify(plan(value, VERSION_0)),
			);
		}
		// Flag off with an unmatched leg: skew still leans heavy A (0.56), caps reported null.
		const off = plan(
			input({
				tokens: movedBooks(),
				account: holdings([{ tokenId: A, shares: 5, costUsdc: 3.1125 }]),
			}),
			VERSION_0,
		);
		expect(prices(off)).toEqual([
			[A, 0.56],
			[B, 0.41],
		]);
		expect(off.diagnostics.realizedLegCaps).toEqual([null, null]);
	});

	it("refuses pair_too_dear when the cap falls below one tick, withdrawing every quote", () => {
		const result = plan(
			input({
				tokens: movedBooks(),
				account: holdings([{ tokenId: A, shares: 5, costUsdc: 4.925 }]),
				ownOrders: [order("o-a", A, 0.58), order("o-b", B, 0.41)],
			}),
		);
		expect(result.status).toBe("ready");
		expect(result.reason).toBe("pair_too_dear");
		expect(result.detail).toBe("realized_leg_cap");
		expect(result.intents).toEqual([]);
		expect(result.quotes).toEqual([]);
		expect(result.cancels.map((cancel) => cancel.orderId)).toEqual([
			"o-a",
			"o-b",
		]);
	});

	it("yields byte-identical capped plans for three identical snapshots", () => {
		const replay = () =>
			input({
				tokens: movedBooks(),
				account: holdings([{ tokenId: A, shares: 5, costUsdc: 3.1125 }]),
			});
		const outputs = [1, 2, 3].map(() => JSON.stringify(plan(replay())));
		expect(new Set(outputs).size).toBe(1);
		const evaluations = [1, 2, 3].map(() =>
			JSON.stringify(
				evaluateAlgorithm({
					definition: ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"],
					input: replay(),
					config: DEFAULT_MARKET_MAKER_CONFIG,
					implementationRevision: REVISION,
					assignmentId: "assignment-1",
					correlationId: "session-1:1",
				}),
			),
		);
		expect(new Set(evaluations).size).toBe(1);
	});
});

describe("poly.market-maker.two-sided registry row and run facts", () => {
	const evaluate = (
		value: MarketMakerInput,
		config: unknown = DEFAULT_MARKET_MAKER_CONFIG,
	) =>
		evaluateAlgorithm({
			definition: ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"],
			input: value,
			config,
			implementationRevision: REVISION,
			assignmentId: "assignment-1",
			correlationId: "session-1:1",
		});

	it("registers the book_change trigger and emits BUY-only, venue-blind orders", () => {
		const definition = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];
		expect(definition.nativeTrigger).toBe("book_change");
		const result = evaluate(input());
		expect(result.decision.status).toBe("ready");
		expect(result.decision.orders.map((row) => row.side)).toEqual([
			"BUY",
			"BUY",
		]);
		const serialized = JSON.stringify(result.decision);
		for (const forbidden of [
			"allow_taker",
			"placement",
			"SELL",
			"client_order_id",
		]) {
			expect(serialized).not.toContain(forbidden);
		}
	});

	it("hashes decision facts only: clocks and observed-at stamps leave the snapshot id unchanged", () => {
		const base = evaluate(input());
		const later = input({ nowMs: NOW + 900 });
		const restamped = evaluate({
			...later,
			tokens: later.tokens.map((row) => ({
				...row,
				book: row.book && {
					...row.book,
					observedAtMs: NOW + 700,
					bestAskShares: 999,
				},
			})),
		});
		expect(restamped.lineage.input_snapshot_id).toBe(
			base.lineage.input_snapshot_id,
		);
		const moved = evaluate(
			input({
				tokens: [token(A, "Lakers", 0.48, 0.5), token(B, "Celtics", 0.5, 0.52)],
			}),
		);
		expect(moved.lineage.input_snapshot_id).not.toBe(
			base.lineage.input_snapshot_id,
		);
	});

	it("binds the config into a new immutable version id", () => {
		const base = evaluate(input());
		const changed = evaluate(input(), {
			...DEFAULT_MARKET_MAKER_CONFIG,
			sizeShares: 6,
		});
		expect(changed.lineage.algorithm_version_id).not.toBe(
			base.lineage.algorithm_version_id,
		);
		expect(
			evaluate(input(), { ...DEFAULT_MARKET_MAKER_CONFIG, levels: 2 }).decision,
		).toMatchObject({
			status: "blocked",
			reason: "invalid_input",
		});
	});

	it("joins split facts back to the exact planner input, sub-tick residue included", () => {
		const noisy = input({
			tokens: [
				token(A, "Lakers", 0.47000000000000003, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		});
		for (const value of [
			input(),
			noisy,
			input({ game: null, account: null }),
		]) {
			const { facts, runFacts } = splitMarketMakerInput(value);
			expect(joinMarketMakerInput(facts, runFacts)).toEqual(value);
		}
		expect(splitMarketMakerInput(noisy).facts.tokens[0]?.book?.bestBid).toBe(
			0.47,
		);
	});
});

/** Import specifiers in a planner source file that leave the planner directory or reach I/O. */
function forbiddenPlannerUses(source: string): string[] {
	const found: string[] = [];
	for (const match of source.matchAll(
		/\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g,
	)) {
		const specifier = match[1] ?? match[2] ?? "";
		if (!specifier.startsWith("./")) found.push(specifier);
	}
	for (const pattern of [
		/\bDate\.now\s*\(/,
		/\bprocess\.env\b/,
		/\bMath\.random\s*\(/,
		/\bconsole\./,
		/\bfetch\s*\(/,
		/\bnew Date\s*\(/,
	]) {
		if (pattern.test(source)) found.push(pattern.source);
	}
	return found;
}

/** `git rev-parse HEAD:<dir>` for a flat directory, computed from the files. */
function gitTreeHash(dir: string): string {
	const entries = readdirSync(dir)
		.map((name) => {
			const file = path.join(dir, name);
			const stat = statSync(file);
			if (!stat.isFile())
				throw new Error(`planner dir must stay flat: ${name}`);
			const data = readFileSync(file);
			const blob = createHash("sha1")
				.update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]))
				.digest();
			const mode = stat.mode & 0o111 ? "100755" : "100644";
			return {
				name,
				bytes: Buffer.concat([Buffer.from(`${mode} ${name}\0`), blob]),
			};
		})
		.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
	const body = Buffer.concat(entries.map((entry) => entry.bytes));
	return createHash("sha1")
		.update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]))
		.digest("hex");
}

describe("market-maker planner boundary and digest", () => {
	it("the purity guard rejects I/O and outside imports and accepts relative imports", () => {
		expect(
			forbiddenPlannerUses('import type { X } from "./plan";\nconst a = 1;'),
		).toEqual([]);
		expect(
			forbiddenPlannerUses(
				'import { getDb } from "@/adapters/server/db";\nconst t = Date.now();',
			),
		).toEqual(["@/adapters/server/db", "\\bDate\\.now\\s*\\("]);
	});

	it("the planner directory imports nothing outside itself and does no I/O", () => {
		const files = readdirSync(PLANNER_DIR);
		// task.1791071081: the v0 ranker lives here so the planner digest covers it;
		// task.1791071082: so does the eager stale check.
		expect(files.sort()).toEqual([
			"input-split.ts",
			"plan.ts",
			"rank-markets.ts",
			"stale-bids.ts",
		]);
		for (const file of files) {
			expect(
				forbiddenPlannerUses(
					readFileSync(path.join(PLANNER_DIR, file), "utf8"),
				),
			).toEqual([]);
		}
	});

	it("the committed planner digest is the git tree hash of the planner directory", () => {
		// On drift, paste this value into market-maker-planner-digest.ts.
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(gitTreeHash(PLANNER_DIR));
	});
});

describe("eager stale check, engine version 1 rule 6 (task.1791071082)", () => {
	const own = (orderId: string, tokenId: string, limitPrice: number) => ({
		orderId,
		tokenId,
		level: 0,
		limitPrice,
		shares: 5,
	});
	const check = (
		tokens: MarketMakerTokenFacts[],
		ownOrders: ReturnType<typeof own>[],
	) =>
		staleOwnedBids(
			{ nowMs: NOW, tokens, ownOrders },
			DEFAULT_MARKET_MAKER_CONFIG,
		);
	const planned = [own("o-a", A, 0.47), own("o-b", B, 0.52)];

	it("never names a bid the planner places on the same book (no churn), including a half-tick mid", () => {
		const book = [
			token(A, "Lakers", 0.47, 0.49),
			token(B, "Celtics", 0.51, 0.53),
		];
		const plan = planTwoSidedQuotes(
			input({ tokens: book }),
			DEFAULT_MARKET_MAKER_CONFIG,
		);
		expect(plan.quotes.map((quote) => quote.limitPrice)).toEqual([0.47, 0.52]);
		expect(check(book, planned)).toEqual([]);
		// One-tick spread: mid 0.475 rounds up to 0.48, bid 0.47 = best bid.
		const tight = [
			token(A, "Lakers", 0.47, 0.48),
			token(B, "Celtics", 0.52, 0.53),
		];
		const tightPlan = planTwoSidedQuotes(
			input({ tokens: tight }),
			DEFAULT_MARKET_MAKER_CONFIG,
		);
		expect(
			check(
				tight,
				tightPlan.quotes.map((quote, i) =>
					own(`t${i}`, quote.tokenId, quote.limitPrice),
				),
			),
		).toEqual([]);
	});

	it("names a bid once fair falls within its offset or through it; a rise names nothing", () => {
		// A's mid drops one tick: fair 0.47, A now prices 0.46 < owned 0.47.
		const down = [
			token(A, "Lakers", 0.46, 0.48),
			token(B, "Celtics", 0.52, 0.54),
		];
		expect(check(down, planned)).toEqual([
			{ orderId: "o-a", tokenId: A, level: 0, reason: "stale_bid" },
		]);
		// A rises: A's bid is just less competitive; B prices 0.51 < owned 0.52.
		const up = [token(A, "Lakers", 0.48, 0.5), token(B, "Celtics", 0.5, 0.52)];
		expect(check(up, planned)).toEqual([
			{ orderId: "o-b", tokenId: B, level: 0, reason: "stale_bid" },
		]);
	});

	it("names a bid whose best ask is at or under it", () => {
		const through = [
			token(A, "Lakers", 0.45, 0.47),
			token(B, "Celtics", 0.53, 0.55),
		];
		expect(check(through, [own("o-a", A, 0.47)]).map((c) => c.orderId)).toEqual(
			["o-a"],
		);
	});

	it("names nothing on a missing, stale, one-sided, crossed or too-wide book (the evaluation withdraws)", () => {
		const stale = token(A, "Lakers", 0.4, 0.42);
		const staleBook = {
			...stale,
			book: {
				...(stale.book as NonNullable<typeof stale.book>),
				observedAtMs: NOW - 6_000,
			},
		};
		for (const tokens of [
			[
				{ ...token(A, "Lakers", 0.4, 0.42), book: null },
				token(B, "Celtics", 0.58, 0.6),
			],
			[staleBook, token(B, "Celtics", 0.58, 0.6)],
			[token(A, "Lakers", null, 0.42), token(B, "Celtics", 0.58, 0.6)],
			[token(A, "Lakers", 0.42, 0.42), token(B, "Celtics", 0.58, 0.6)],
			[token(A, "Lakers", 0.2, 0.6), token(B, "Celtics", 0.2, 0.6)],
		]) {
			expect(check(tokens, planned)).toEqual([]);
		}
	});

	it("is deterministic and sorted by order id", () => {
		const crash = [
			token(A, "Lakers", 0.3, 0.32),
			token(B, "Celtics", 0.3, 0.32),
		];
		const orders = [own("z", A, 0.47), own("a", A, 0.47)];
		expect(check(crash, orders).map((c) => c.orderId)).toEqual(["a", "z"]);
		expect(check(crash, orders)).toEqual(check(crash, [...orders].reverse()));
	});
});

describe("per-frame cancels from the pure planner (task.1791071082)", () => {
	const order = (orderId: string, tokenId: string, limitPrice: number) => ({
		clientOrderId: `c-${orderId}`,
		fillId: `f-${orderId}`,
		orderId,
		tokenId,
		level: 0,
		limitPrice,
		shares: 5,
		placedAtMs: NOW - 1_000,
	});
	function runtimeOn(tokens: { current: MarketMakerTokenFacts[] }) {
		return createMarketMakerRuntime(runtimeDeps(tokens));
	}
	function runtimeDeps(tokens: { current: MarketMakerTokenFacts[] }) {
		const base = input();
		return {
			assignment: {
				assignmentId: "assignment-1",
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				conditionId: CONDITION,
				tokens: [
					{ tokenId: A, outcome: "Lakers" },
					{ tokenId: B, outcome: "Celtics" },
				],
				config: DEFAULT_MARKET_MAKER_CONFIG,
			},
			targetId: "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: {
				current: () => ({
					conditionId: CONDITION,
					tokens: tokens.current,
					game: base.game,
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async (): Promise<[]> => [],
			now: () => NOW,
		};
	}
	const frame = (ownOrders: ReturnType<typeof order>[]) => ({
		nowMs: NOW,
		correlationId: "session-1:frame:1",
		trigger: { reason: "book_change", observedAtMs: NOW },
		ownOrders,
	});
	const resting = [order("o-a", A, 0.47), order("o-b", B, 0.52)];

	it("yields nothing while the resting quotes match the plan; no lineage is built", async () => {
		const tokens = { current: input().tokens as MarketMakerTokenFacts[] };
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		expect(runtime.frameCancels(frame(resting))).toBeNull();
		expect(runtime.frameCancels(frame([]))).toBeNull();
	});

	it("an adverse move cancels the stale leg (`stale`) while keeping a safe passive leg within requoteLagTicks, and replaces on 2-tick rise", async () => {
		const tokens = { current: input().tokens as MarketMakerTokenFacts[] };
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		tokens.current = [
			token(A, "Lakers", 0.46, 0.48),
			token(B, "Celtics", 0.52, 0.54),
		];
		const decision = runtime.frameCancels(frame(resting));
		expect(decision?.cancellations).toEqual([
			{ orderId: "o-a", tokenId: A, reason: "replaced", stale: true },
		]);
		expect(decision?.lineage.correlation_id).toBe("session-1:frame:1");
		expect(decision?.record).toMatchObject({
			frame_cancel: true,
			stale_order_ids: ["o-a"],
		});
		// 2-tick move (A drops 0.47 -> 0.45, B rises 0.52 -> 0.54): cancels both.
		tokens.current = [
			token(A, "Lakers", 0.45, 0.47),
			token(B, "Celtics", 0.53, 0.55),
		];
		const movedTwo = runtime.frameCancels(frame(resting));
		expect(movedTwo?.cancellations).toEqual([
			{ orderId: "o-a", tokenId: A, reason: "replaced", stale: true },
			{ orderId: "o-b", tokenId: B, reason: "replaced" },
		]);
	});

	it("decide awaits no database read: it plans on the latest read while a refresh is still open (task.1791071087)", async () => {
		const tokens = { current: input().tokens as MarketMakerTokenFacts[] };
		let reads = 0;
		let land: (rows: []) => void = () => {};
		const runtime = createMarketMakerRuntime({
			...runtimeDeps(tokens),
			readMarketExposure: () => {
				reads += 1;
				return new Promise((resolve) => {
					land = resolve;
				});
			},
		});
		// Before the first read the account is unknown: the planner blocks.
		const unread = await runtime.decide({
			...frame([]),
			correlationId: "session-1:1",
		});
		expect(reads).toBe(0);
		expect(unread.status).toBe("blocked");
		// A read opens; a second caller joins it (one read, not two).
		const first = runtime.refreshAccount();
		const joined = runtime.refreshAccount();
		expect(reads).toBe(1);
		const during = await runtime.decide({
			...frame([]),
			correlationId: "session-1:2",
		});
		expect(during.status).toBe("blocked");
		land([]);
		await Promise.all([first, joined]);
		const after = await runtime.decide({
			...frame([]),
			correlationId: "session-1:3",
		});
		expect(reads).toBe(1);
		expect(after.reason).toBe("quoted");
	});

	it("ages account snapshots from read start, including slow first and pending reads", async () => {
		const tokens = { current: input().tokens as MarketMakerTokenFacts[] };
		let now = NOW;
		const game = input().game;
		if (!game) throw new Error("test requires a game");
		let land: (rows: []) => void = () => {};
		const base = runtimeDeps(tokens);
		const runtime = createMarketMakerRuntime({
			...base,
			now: () => now,
			facts: {
				...base.facts,
				current: () => ({
					conditionId: CONDITION,
					tokens: tokens.current.map((t) => ({
						...t,
						book: t.book && { ...t.book, observedAtMs: now },
						metadata: t.metadata && { ...t.metadata, observedAtMs: now },
					})),
					game: { ...game, observedAtMs: now },
				}),
			},
			readMarketExposure: () =>
				new Promise<[]>((resolve) => {
					land = resolve;
				}),
		});
		const decide = () =>
			runtime.decide({
				...frame([]),
				nowMs: now,
				correlationId: "freshness-test",
			});

		const first = runtime.refreshAccount();
		now += 60_001;
		land([]);
		await first;
		expect(await decide()).toMatchObject({
			status: "blocked",
			reason: "stale_facts",
		});

		const timely = runtime.refreshAccount();
		now += 1_000;
		land([]);
		await timely;
		expect((await decide()).reason).toBe("quoted");

		const pending = runtime.refreshAccount();
		now += 59_000;
		expect((await decide()).reason).toBe("quoted");
		now += 1;
		expect(await decide()).toMatchObject({
			status: "blocked",
			reason: "stale_facts",
		});
		land([]);
		await pending;
		expect((await decide()).reason).toBe("quoted");
	});

	it("a failed refresh rejects and keeps the last read", async () => {
		const tokens = { current: input().tokens as MarketMakerTokenFacts[] };
		let fail = false;
		const runtime = createMarketMakerRuntime({
			...runtimeDeps(tokens),
			readMarketExposure: async () => {
				if (fail) throw new Error("statement timeout");
				return [];
			},
		});
		await runtime.refreshAccount();
		fail = true;
		await expect(runtime.refreshAccount()).rejects.toThrow("statement timeout");
		const decision = await runtime.decide({
			...frame([]),
			correlationId: "session-1:1",
		});
		expect(decision.reason).toBe("quoted");
	});

	it("a stale book blocks: the session withdraws every owned order", async () => {
		const tokens = { current: input().tokens as MarketMakerTokenFacts[] };
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		const old = token(A, "Lakers", 0.47, 0.49);
		tokens.current = [
			{
				...old,
				book: {
					...(old.book as NonNullable<typeof old.book>),
					observedAtMs: NOW - 6_000,
				},
			},
			token(B, "Celtics", 0.51, 0.53),
		];
		expect(runtime.frameCancels(frame(resting))?.status).toBe("blocked");
	});
});

describe("early LIVE and soccer live periods before startedAt (bug.5144)", () => {
	it("quotes on explicit LIVE or soccer live periods with endedConfirmed=true before startedAt, and refuses pre_game otherwise", () => {
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const futureStart = NOW + 10 * 60_000;

		// cricbbl early LIVE with confirmed ended=false quotes immediately
		expect(
			plan(
				input({
					game: {
						...baseGame,
						startedAtMs: futureStart,
						period: "Live",
						ended: false,
						endedConfirmed: true,
					},
				}),
			),
		).toMatchObject({ status: "ready", reason: "quoted" });

		// soccer 1H with soccer=true and confirmed ended=false quotes before startedAt
		expect(
			plan(
				input({
					game: {
						...baseGame,
						startedAtMs: futureStart,
						period: "1H",
						ended: false,
						endedConfirmed: true,
						soccer: true,
					},
				}),
			),
		).toMatchObject({ status: "ready", reason: "quoted" });

		// non-soccer 1H (e.g. NCAAB) before startedAt still refuses pre_game
		expect(
			plan(
				input({
					game: {
						...baseGame,
						startedAtMs: futureStart,
						period: "1H",
						ended: false,
						endedConfirmed: true,
						soccer: false,
					},
				}),
			),
		).toMatchObject({
			status: "no_action",
			reason: "pre_game",
			detail: "not_started",
		});

		// ended=null (endedConfirmed=false) or legacy snapshot (endedConfirmed=undefined) refuses pre_game
		for (const endedConfirmed of [false, undefined] as const) {
			expect(
				plan(
					input({
						game: {
							...baseGame,
							startedAtMs: futureStart,
							period: "Live",
							ended: false,
							...(endedConfirmed === undefined ? {} : { endedConfirmed }),
						},
					}),
				),
			).toMatchObject({
				status: "no_action",
				reason: "pre_game",
				detail: "not_started",
			});
		}
	});

	it("round-trips endedConfirmed and soccer across splitMarketMakerInput and joinMarketMakerInput", () => {
		const sample = input({
			game: {
				startedAtMs: NOW + 60_000,
				ended: false,
				endedConfirmed: true,
				soccer: true,
				period: "1H",
				observedAtMs: NOW - 1_000,
			},
		});
		const { facts, runFacts } = splitMarketMakerInput(sample);
		expect(joinMarketMakerInput(facts, runFacts)).toEqual(sample);
	});
});
