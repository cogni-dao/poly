// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The market-maker-pricing-engine falsifiers (task.1791071054), the planner
 * purity guard and the run-fact split (the digest test: market-selector.test.ts).
 */

import { readdirSync, readFileSync } from "node:fs";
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
	marketMakerGameStateKey,
	splitMarketMakerInput,
	staleOwnedBids,
} from "@/features/algorithms/market-maker";
import {
	isDepthCollapsePauseActive,
	isV1BidStale,
	minV1FairOffsetTicks,
	planTwoSidedQuotes,
	v2LegBidTicks,
} from "@/features/algorithms/market-maker/planner/plan";
import { createMarketMakerRuntime } from "@/features/algorithms/market-maker/runtime";
import { createMarketMakerFactsFeed } from "@/features/algorithms/market-maker/runtime/lane/facts-feed";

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

	it("holds twice the common size unmatched and still bids twice; one share more bids once", () => {
		const tokens = complementary(3, 4);
		const holding = (shares: number) => ({
			holdings: [{ tokenId: A, shares, costUsdc: shares * 0.03 }],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		});
		const atCap = plan(input({ tokens, account: holding(68) }));
		expect(atCap.reason).toBe("quoted");
		expect(atCap.diagnostics).toMatchObject({
			sizeShares: 34,
			inventoryCapShares: 68,
		});
		const pastCap = plan(input({ tokens, account: holding(69) }));
		expect(pastCap.reason).toBe("inventory_cap");
		expect(pastCap.quotes.map((quote) => quote.tokenId)).toEqual([B]);
	});

	it("honors optional minFairPrice/maxFairPrice under engineVersion=v0 while keeping absent fields unchanged (task.1791071261)", () => {
		const v0: MarketMakerConfig = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v0",
		};
		const at = (
			bidTicks: number,
			askTicks: number,
			ownOrders = [] as MarketMakerOwnOrder[],
		) =>
			input({
				tokens: complementary(bidTicks, askTicks),
				ownOrders,
			});

		// ABSENT_IS_OLD: without bounds, v0 still quotes at fairA = 0.15 and 0.85.
		for (const [bidTicks, askTicks] of [
			[14, 16],
			[84, 86],
		] as const) {
			const unbanded = plan(at(bidTicks, askTicks), v0);
			expect(unbanded.reason).toBe("quoted");
			expect(unbanded.quotes.map((quote) => quote.tokenId)).toEqual([A, B]);
		}

		// With [0.20, 0.80], outside quotes refuse extreme_odds and cancel resting orders.
		const banded: MarketMakerConfig = {
			...v0,
			minFairPrice: 0.2,
			maxFairPrice: 0.8,
		};
		for (const [bidTicks, askTicks] of [
			[14, 16],
			[84, 86],
		] as const) {
			const refused = plan(
				at(bidTicks, askTicks, [order("o-a", A, 0.14), order("o-b", B, 0.84)]),
				banded,
			);
			expect(refused).toMatchObject({
				status: "ready",
				reason: "extreme_odds",
				detail: "fair_outside_band",
				intents: [],
				quotes: [],
			});
			expect(refused.cancels).toEqual([
				{ orderId: "o-a", tokenId: A, level: 0, reason: "extreme_odds" },
				{ orderId: "o-b", tokenId: B, level: 0, reason: "extreme_odds" },
			]);
		}

		// Exact inclusive boundaries fairA = 0.20 and 0.80 quote normally.
		for (const [bidTicks, askTicks] of [
			[19, 21],
			[79, 81],
		] as const) {
			const onEdge = plan(at(bidTicks, askTicks), banded);
			expect(onEdge.reason).toBe("quoted");
			expect(onEdge.quotes.map((quote) => quote.tokenId)).toEqual([A, B]);
		}

		// Single bounds work independently.
		expect(plan(at(14, 16), { ...v0, minFairPrice: 0.2 })).toMatchObject({
			reason: "extreme_odds",
			detail: "fair_outside_band",
		});
		expect(plan(at(84, 86), { ...v0, minFairPrice: 0.2 }).reason).toBe(
			"quoted",
		);
		expect(plan(at(84, 86), { ...v0, maxFairPrice: 0.8 })).toMatchObject({
			reason: "extreme_odds",
			detail: "fair_outside_band",
		});
		expect(plan(at(14, 16), { ...v0, maxFairPrice: 0.8 }).reason).toBe(
			"quoted",
		);

		// Invalid band (minFairPrice >= maxFairPrice) blocks as invalid_input / config.
		for (const [minFairPrice, maxFairPrice] of [
			[0.5, 0.5],
			[0.6, 0.4],
		] as const) {
			expect(
				plan(at(49, 51), { ...v0, minFairPrice, maxFairPrice }),
			).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				detail: "config",
				intents: [],
			});
		}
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

	it("refuses would_cross when bidB reaches B's ask", () => {
		const result = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.4, 0.42),
					token(B, "Celtics", 0.57, 0.59),
				],
			}),
		);
		expect(result.reason).toBe("would_cross");
		expect(result.intents).toEqual([]);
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
				"would_cross",
				plan(
					input({
						ownOrders: owned,
						tokens: [
							token(A, "Lakers", 0.4, 0.42),
							token(B, "Celtics", 0.57, 0.59),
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

	it("keeps resting quotes that already match and replaces one whose price moved", () => {
		const steady = plan(
			input({ ownOrders: [order("o-a", A, 0.47), order("o-b", B, 0.52)] }),
		);
		expect(steady).toMatchObject({
			status: "no_action",
			reason: "quoted",
			intents: [],
			cancels: [],
		});
		const moved = plan(
			input({
				tokens: [token(A, "Lakers", 0.48, 0.5), token(B, "Celtics", 0.5, 0.52)],
				ownOrders: [order("o-a", A, 0.47), order("o-b", B, 0.52)],
			}),
		);
		expect(moved.cancels).toEqual([
			{ orderId: "o-a", tokenId: A, level: 0, reason: "replaced" },
			{ orderId: "o-b", tokenId: B, level: 0, reason: "replaced" },
		]);
		expect(
			moved.intents.map((quote) => [quote.tokenId, quote.limitPrice]),
		).toEqual([
			[A, 0.48],
			[B, 0.51],
		]);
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

	it("replays 2026-12-12: A fills 5 at 0.6225, fair moves, B bids 0.36 (floor of 0.3675), not 0.41", () => {
		const replay = input({
			tokens: movedBooks(),
			account: holdings([{ tokenId: A, shares: 5, costUsdc: 3.1125 }]),
		});
		expect(prices(plan(replay, VERSION_0))).toEqual([
			[A, 0.58],
			[B, 0.41],
		]);
		const result = plan(replay);
		expect(result.reason).toBe("quoted");
		expect(prices(result)).toEqual([
			[A, 0.58],
			[B, 0.36],
		]);
		expect(result.diagnostics).toMatchObject({
			bidA: 0.58,
			bidB: 0.36,
			realizedLegCaps: [null, 0.36],
		});
		// The realized pair if B fills: 0.6225 + 0.36 = 0.9825 <= pairSum.
		expect(0.6225 + 0.36).toBeLessThanOrEqual(
			DEFAULT_MARKET_MAKER_CONFIG.pairSum,
		);
	});

	it("checks each leg against its opposite when both legs hold fills", () => {
		// A heavy (20 @ 0.6225 vs 15 @ 0.41, tonight's live state): B is capped
		// by the budget term (19.8 - 12.45 - 6.15) / 5 = 0.24, A keeps rule 2.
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
			[A, 0.58],
			[B, 0.24],
		]);
		expect(aHeavy.diagnostics.realizedLegCaps).toEqual([null, 0.24]);
		// A B fill at the cap lands the pair read at pairSum: 0.6225 + 0.3675.
		expect(0.6225 + (6.15 + 5 * 0.24) / 20).toBeLessThanOrEqual(0.99 + 1e-9);
		// B heavy (20 @ 0.45 vs 15 @ 0.58): A is capped at
		// min(0.99 - 0.45, (19.8 - 9 - 8.7) / 5) = 0.42, B keeps rule 2.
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
			[B, 0.41],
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
			[A, 0.58],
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
		// Flag off with an unmatched leg: version 0's quotes, caps reported null.
		const off = plan(
			input({
				tokens: movedBooks(),
				account: holdings([{ tokenId: A, shares: 5, costUsdc: 3.1125 }]),
			}),
			VERSION_0,
		);
		expect(prices(off)).toEqual([
			[A, 0.58],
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

describe("market-maker planner boundary", () => {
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
		// task.1791071082: the eager stale check lives here so the digest covers
		// it; story.5052: the ranker is the market-ranker selector's rule file.
		expect(files.sort()).toEqual([
			"input-split.ts",
			"light-leg-take.ts",
			"plan.ts",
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

	it("an adverse move cancels the stale leg (`stale`) and re-prices the other (`replace`), with lineage", async () => {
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
			{ orderId: "o-b", tokenId: B, reason: "replaced" },
		]);
		expect(decision?.correlation_id).toBe("session-1:frame:1");
		expect(decision?.carry().lineage.correlation_id).toBe("session-1:frame:1");
		expect(decision?.record).toMatchObject({
			frame_cancel: true,
			stale_order_ids: ["o-a"],
		});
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

describe("early LIVE and normalized lifecycle phases before startedAt (bug.5144, bug.5163)", () => {
	it("quotes on explicit LIVE or normalized lifecyclePhase=live with endedConfirmed=true before startedAt, and refuses pre_game otherwise", () => {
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

		// Period-gated 1H normalized to lifecyclePhase="live" with confirmed ended=false quotes before startedAt
		expect(
			plan(
				input({
					game: {
						...baseGame,
						startedAtMs: futureStart,
						period: "1H",
						ended: false,
						endedConfirmed: true,
						lifecyclePhase: "live",
						requiresLivePeriod: true,
						openingLive: true,
					},
				}),
			),
		).toMatchObject({ status: "ready", reason: "quoted" });

		// Non-period-gated 1H (e.g. NCAAB) normalized to lifecyclePhase="pre_start" before startedAt still refuses pre_game
		expect(
			plan(
				input({
					game: {
						...baseGame,
						startedAtMs: futureStart,
						period: "1H",
						ended: false,
						endedConfirmed: true,
						lifecyclePhase: "pre_start",
						requiresLivePeriod: false,
						openingLive: true,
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

	it("round-trips endedConfirmed and normalized lifecycle flags across splitMarketMakerInput and joinMarketMakerInput", () => {
		const sample = input({
			game: {
				startedAtMs: NOW + 60_000,
				ended: false,
				endedConfirmed: true,
				lifecyclePhase: "live",
				requiresLivePeriod: true,
				openingLive: true,
				period: "1H",
				observedAtMs: NOW - 1_000,
			},
		});
		const { facts, runFacts } = splitMarketMakerInput(sample);
		expect(joinMarketMakerInput(facts, runFacts)).toEqual(sample);
	});
});

describe("poly.market-maker.two-sided version 1 (canonical market-maker-pricing-engine)", () => {
	const V1: MarketMakerConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		engineVersion: "v1",
		realizedLegCap: false,
		cancelP95Ms: 5_000,
	};
	const NOOP_LOGGER = {
		debug() {},
		info() {},
		warn() {},
		error() {},
		child() {
			return NOOP_LOGGER;
		},
	};
	const prices = (result: MarketMakerPlan) =>
		result.quotes.map((quote) => [quote.tokenId, quote.limitPrice]);

	it("keeps DEFAULT_MARKET_MAKER_CONFIG explicitly on frozen v0", () => {
		expect(DEFAULT_MARKET_MAKER_CONFIG.engineVersion).toBe("v0");
	});

	it("computes 5 s median fair when >= 3 frames exist in window, ignoring one spiking frame and using latest mid under 3 frames", () => {
		const spikeA = token(A, "Lakers", 0.56, 0.58); // mid 0.57
		const tokenB = token(B, "Celtics", 0.49, 0.51);

		// A spikes up one frame (0.49 -> 0.57) while complement B stays [0.49, 0.51]:
		// diagnostics.fairA stays anchored at 0.49 (no upward chase on A), while asymmetric
		// effectiveFairB = min(0.51, 1 - 0.57) = 0.43 protects B immediately ([0.47, 0.41]).
		const rejectedSpike = plan(
			input({
				tokens: [
					{
						...spikeA,
						bookHistory: [
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 4_000 },
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 2_000 },
							{ bestBid: 0.56, bestAsk: 0.58, observedAtMs: NOW - 200 },
						],
					},
					tokenB,
				],
			}),
			V1,
		);
		expect(rejectedSpike.reason).toBe("quoted");
		expect(rejectedSpike.diagnostics.fairA).toBe(0.49);
		expect(rejectedSpike.diagnostics.bidA).toBe(0.47);
		expect(prices(rejectedSpike)).toEqual([
			[A, 0.47],
			[B, 0.41],
		]);

		// When complementary B simultaneously drops to [0.42, 0.44], asymmetric effectiveFairB
		// drops immediately to 0.43 -> bidB = 0.41 (< ask 0.44), avoiding would_cross and
		// defending B without chasing A upward!
		const asymmetricDropStep = plan(
			input({
				tokens: [
					{
						...spikeA,
						bookHistory: [
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 4_000 },
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 2_000 },
							{ bestBid: 0.56, bestAsk: 0.58, observedAtMs: NOW - 200 },
						],
					},
					token(B, "Celtics", 0.42, 0.44),
				],
			}),
			V1,
		);
		expect(asymmetricDropStep.reason).toBe("quoted");
		expect(asymmetricDropStep.diagnostics.fairA).toBe(0.49);
		expect(prices(asymmetricDropStep)).toEqual([
			[A, 0.47],
			[B, 0.41],
		]);

		// SAME_RULE_NO_CHURN under asymmetric drop/spike: placed bids are never flagged stale.
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: [
						{
							...spikeA,
							bookHistory: [
								{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 4_000 },
								{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 2_000 },
								{ bestBid: 0.56, bestAsk: 0.58, observedAtMs: NOW - 200 },
							],
						},
						token(B, "Celtics", 0.42, 0.44),
					],
					ownOrders: asymmetricDropStep.quotes.map((q, i) =>
						order(`asym-${i}`, q.tokenId, q.limitPrice),
					),
				},
				V1,
			),
		).toEqual([]);

		// Shift holds (>= 2 shifted frames inside 5 s while old 0.49 frames expired): moves fair to 0.57.
		const heldShift = plan(
			input({
				tokens: [
					{
						...spikeA,
						bookHistory: [
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 6_500 },
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 3_500 },
							{ bestBid: 0.56, bestAsk: 0.58, observedAtMs: NOW - 2_000 },
							{ bestBid: 0.56, bestAsk: 0.58, observedAtMs: NOW - 200 },
						],
					},
					token(B, "Celtics", 0.42, 0.44),
				],
			}),
			V1,
		);
		expect(heldShift.diagnostics.fairA).toBe(0.57);
		expect(prices(heldShift)).toEqual([
			[A, 0.55],
			[B, 0.41],
		]);

		// Under 3 frames in the 5 s window: uses latest mid (0.57) immediately.
		const underThree = plan(
			input({
				tokens: [
					{
						...spikeA,
						bookHistory: [
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 2_000 },
							{ bestBid: 0.56, bestAsk: 0.58, observedAtMs: NOW - 200 },
						],
					},
					token(B, "Celtics", 0.42, 0.44),
				],
			}),
			V1,
		);
		expect(underThree.diagnostics.fairA).toBe(0.57);
		expect(prices(underThree)).toEqual([
			[A, 0.55],
			[B, 0.41],
		]);

		const complementMedian = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.35, 0.5),
					{
						...tokenB,
						bookHistory: [
							{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 3_000 },
							{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 1_500 },
							{ bestBid: 0.39, bestAsk: 0.41, observedAtMs: NOW - 200 },
						],
					},
				],
			}),
			V1,
		);
		expect(complementMedian.diagnostics.fairSource).toBe("complement_b");
		expect(complementMedian.diagnostics.fairA).toBe(0.5);

		// Wide-spread buffered frames (> maxSpreadCents) are excluded from smoothedFairTicks,
		// and prior-only bookHistory includes the current tight frame (2 prior + current = 3 frames).
		const filteredWideFrame = plan(
			input({
				tokens: [
					{
						...token(A, "Lakers", 0.48, 0.5), // current mid 0.49
						bookHistory: [
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 4_000 }, // 0.49
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 3_000 }, // 0.49
							{ bestBid: 0.1, bestAsk: 0.9, observedAtMs: NOW - 2_000 }, // spread 80c > 10c -> ignored
							{ bestBid: 0.2, bestAsk: 0.8, observedAtMs: NOW - 1_000 }, // spread 60c > 10c -> ignored
						],
					},
					token(B, "Celtics", 0.5, 0.52),
				],
			}),
			V1,
		);
		expect(filteredWideFrame.diagnostics.fairA).toBe(0.49);

		// 2 prior buffered frames + current book frame = 3 frames -> median rejects single-frame shift!
		const priorPlusCurrent = plan(
			input({
				tokens: [
					{
						...spikeA, // 0.56/0.58 @ NOW - 200 (not duplicated in bookHistory)
						bookHistory: [
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 4_000 },
							{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 2_000 },
						],
					},
					tokenB,
				],
			}),
			V1,
		);
		expect(priorPlusCurrent.diagnostics.fairA).toBe(0.49);
	});

	it("applies cancelP95Ms offset table at 0..2s, 12s, 30s and refuses latency_too_slow with cancels above 30s, negative, or missing (including via evaluateAlgorithm)", () => {
		const symmetric = [
			token(A, "Lakers", 0.49, 0.51),
			token(B, "Celtics", 0.49, 0.51),
		];
		for (const fastLatency of [0, 2_000]) {
			expect(
				prices(
					plan(input({ tokens: symmetric }), {
						...V1,
						cancelP95Ms: fastLatency,
					}),
				),
			).toEqual([
				[A, 0.49],
				[B, 0.49],
			]);
		}
		expect(
			prices(
				plan(input({ tokens: symmetric }), { ...V1, cancelP95Ms: 12_000 }),
			),
		).toEqual([
			[A, 0.48],
			[B, 0.48],
		]);
		expect(
			prices(
				plan(input({ tokens: symmetric }), { ...V1, cancelP95Ms: 30_000 }),
			),
		).toEqual([
			[A, 0.46],
			[B, 0.46],
		]);
		for (const badLatency of [-1, 30_001, null, undefined] as const) {
			const owned = [order("o-a", A, 0.46), order("o-b", B, 0.46)];
			const cfg =
				badLatency === undefined
					? { ...V1, cancelP95Ms: undefined }
					: { ...V1, cancelP95Ms: badLatency };
			const refused = plan(input({ tokens: symmetric, ownOrders: owned }), cfg);
			expect(refused).toMatchObject({
				status: "ready",
				reason: "latency_too_slow",
				intents: [],
			});
			expect(refused.cancels).toHaveLength(2);
			const evalRes = evaluateAlgorithm({
				definition: ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"],
				input: input({ tokens: symmetric, ownOrders: owned }),
				config: cfg,
				implementationRevision: REVISION,
				assignmentId: "assignment-1",
				correlationId: "session-1:lat",
			});
			expect(evalRes.decision.reason).toBe("latency_too_slow");
			expect(evalRes.decision.cancellations).toHaveLength(2);
		}
	});

	it("ignores sunk cost in v1: identical holdings shares differing only in costUsdc produce identical plans", () => {
		const tokens = [
			token(A, "Spurs", 0.58, 0.6),
			token(B, "Celtics", 0.4, 0.42),
		];
		const cheapCost = plan(
			input({
				tokens,
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 1.5 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, realizedLegCap: true },
		);
		const dearCost = plan(
			input({
				tokens,
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 4.25 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, realizedLegCap: true },
		);
		expect(cheapCost.diagnostics.realizedLegCaps).toEqual([null, null]);
		expect(dearCost.diagnostics.realizedLegCaps).toEqual([null, null]);
		expect(dearCost.quotes).toEqual(cheapCost.quotes);
		expect(dearCost.intents).toEqual(cheapCost.intents);
		expect(dearCost.cancels).toEqual(cheapCost.cancels);
	});

	it("skews 1 tick on heavy/light legs at n = cap/2 while keeping light leg >= 1 tick under unrounded fair and aligned with staleOwnedBids", () => {
		const tokens = [
			token(A, "Spurs", 0.58, 0.62), // mid 0.60, base -2c = 0.58
			token(B, "Celtics", 0.38, 0.42), // mid 0.40, base -2c = 0.38
		];
		const account = {
			holdings: [{ tokenId: A, shares: 5, costUsdc: 2.9 }],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		};
		const halfCap = plan(input({ tokens, account }), V1);
		// n = 5 = cap(10)/2 -> skew = 1 tick: A 0.58 -> 0.57, B 0.38 -> 0.39 (<= 0.40 - 0.01).
		expect(prices(halfCap)).toEqual([
			[A, 0.57],
			[B, 0.39],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens,
					account,
					ownOrders: halfCap.quotes.map((q, i) =>
						order(`sk-${i}`, q.tokenId, q.limitPrice),
					),
				},
				V1,
			),
		).toEqual([]);

		// Even when h = 1c on an integer fair, light leg never breaks above unroundedFair - 1 tick.
		const tightOffset = plan(
			input({ tokens, account }),
			{ ...V1, cancelP95Ms: 1_500 }, // h=1c -> base [0.59, 0.39]
		);
		expect(prices(tightOffset)).toEqual([
			[A, 0.58],
			[B, 0.39],
		]);
	});

	it("enforces hard inventoryCapShares bound (unmatched + size > cap + CAP_DUST_SHARES) while tolerating fill dust (bug.5318, bug.5325)", () => {
		const heldA = (shares: number, cap: number) =>
			plan(
				input({
					account: {
						holdings:
							shares > 0
								? [{ tokenId: A, shares, costUsdc: shares * 0.47 }]
								: [],
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
					},
				}),
				{ ...V1, inventoryCapShares: cap },
			);
		// Hard bound withholds the heavy leg whenever filling one full 5-sh order exceeds cap + 1e-4.
		for (const [shares, cap] of [
			[3.7, 5], // bug.5325: 3.70 sh partial fill + 5.0 sh order -> 8.70 > 5
			[4.99, 5],
			[4.999999, 5],
			[5, 5],
			[5.01, 10],
			[9, 10],
			[9.99, 10],
			[9.999999, 10],
			[10, 10],
		] as const) {
			const atCap = heldA(shares, cap);
			expect(atCap.reason, `${shares} of ${cap}`).toBe("inventory_cap");
			expect(atCap.quotes.map((quote) => quote.tokenId)).toEqual([B]);
		}
		// Flat market, exact room for one order, and 1e-6 fill dust past (cap - size) still quote both legs.
		for (const [shares, cap] of [
			[0, 5],
			[0.000001, 5],
			[4.999999, 10],
			[5, 10],
			[5.000001, 10],
		] as const) {
			const underCap = heldA(shares, cap);
			expect(underCap.reason, `${shares} of ${cap}`).toBe("quoted");
			expect(underCap.quotes.map((quote) => quote.tokenId)).toEqual([A, B]);
		}
		// Low-price minOrderUsdc floor raises order size above config.sizeShares (8-9 sh vs 5 sh):
		// heavy leg uses the raised order size, then the hedge leg quotes at its own floor (5 sh).
		const lowPriceTokens = [
			token(A, "Underdog", 0.13, 0.15),
			token(B, "Favorite", 0.85, 0.87),
		];
		const floorWithheld = plan(
			input({
				tokens: lowPriceTokens,
				account: {
					holdings: [{ tokenId: A, shares: 3, costUsdc: 0.39 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, cancelP95Ms: 1_500, inventoryCapShares: 10 },
		);
		expect(floorWithheld.reason).toBe("inventory_cap");
		expect(
			floorWithheld.quotes.map((quote) => [quote.tokenId, quote.shares]),
		).toEqual([[B, 5]]);
		const floorFits = plan(
			input({
				tokens: lowPriceTokens,
				account: {
					holdings: [{ tokenId: A, shares: 2, costUsdc: 0.26 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, cancelP95Ms: 1_500, inventoryCapShares: 10 },
		);
		expect(floorFits.reason).toBe("quoted");
		expect(
			floorFits.quotes.map((quote) => [quote.tokenId, quote.shares]),
		).toEqual([
			[A, 8],
			[B, 8],
		]);

		// Hedge cap raising the common order size settles before pair_too_dear and lean_floor.
		const hedgeCapWithholdsHeavy = plan(
			input({
				tokens: [
					token(A, "Underdog", 0.01, 0.03),
					token(B, "Favorite", 0.97, 0.99),
				],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 4.45 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				pairSum: 0.99,
				inventoryCapShares: 10,
				maxHedgePairSum: 1,
			},
		);
		expect(hedgeCapWithholdsHeavy).toMatchObject({
			status: "ready",
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(
			hedgeCapWithholdsHeavy.quotes.map((q) => [
				q.tokenId,
				q.limitPrice,
				q.shares,
			]),
		).toEqual([[B, 0.11, 10]]);

		const hedgeCapBeatsLeanFloor = plan(
			input({
				tokens: [
					token(A, "Underdog", 0.02, 0.04),
					token(B, "Favorite", 0.96, 0.98),
				],
				account: {
					holdings: [{ tokenId: A, shares: 2, costUsdc: 1.78 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				pairSum: 0.99,
				inventoryCapShares: 10,
				maxHedgePairSum: 1,
				skewSharesPerTick: 1,
			},
		);
		expect(hedgeCapBeatsLeanFloor).toMatchObject({
			status: "ready",
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(
			hedgeCapBeatsLeanFloor.quotes.map((q) => [
				q.tokenId,
				q.limitPrice,
				q.shares,
			]),
		).toEqual([[B, 0.11, 10]]);

		// When pairSumTicks - heavyBid inflates the light-leg floor past cap - unmatched,
		// withholding releases pairSumTicks - heavyBid so the hedge stays monotone.
		const monotoneTokens = [
			token(A, "Favorite", 0.89, 0.91),
			token(B, "Underdog", 0.09, 0.11),
		];
		const atSix = plan(
			input({
				tokens: monotoneTokens,
				account: {
					holdings: [{ tokenId: A, shares: 6, costUsdc: 5.34 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				pairSum: 0.96,
				inventoryCapShares: 18,
			},
		);
		const atSixOhOne = plan(
			input({
				tokens: monotoneTokens,
				account: {
					holdings: [{ tokenId: A, shares: 6.01, costUsdc: 5.3489 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				pairSum: 0.96,
				inventoryCapShares: 18,
			},
		);
		expect(atSix.reason).toBe("inventory_cap");
		expect(
			atSix.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
		).toEqual([[B, 0.09, 12]]);
		expect(
			atSixOhOne.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
		).toEqual([[B, 0.09, 12]]);

		const noFalseBelowFloor = plan(
			input({
				tokens: [
					token(A, "Favorite", 0.87, 0.89),
					token(B, "Underdog", 0.11, 0.13),
				],
				account: {
					holdings: [{ tokenId: A, shares: 6, costUsdc: 5.22 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				pairSum: 0.9,
				inventoryCapShares: 24,
			},
		);
		expect(noFalseBelowFloor).toMatchObject({
			status: "ready",
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(
			noFalseBelowFloor.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
		).toEqual([[B, 0.11, 10]]);
	});

	it("enforces strict v1 inventoryCap (unmatched + size > cap without 2*size inflation), refuses below_floor above cap, and refuses would_cross instead of clamping to ask-1", () => {
		// size=5, inventoryCapShares=10 -> effective cap = 10 (no 2*commonSize inflation); 5 + 5 fits.
		const atFive = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 10 },
		);
		expect(atFive.reason).toBe("quoted");
		expect(atFive.diagnostics.inventoryCapShares).toBe(10);
		expect(atFive.quotes.map((quote) => quote.tokenId)).toEqual([A, B]);

		// Hard bound: at unmatched=9 vs cap=10, stop quoting A so a 5-share fill cannot reach 14.
		const atNine = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 9, costUsdc: 4.23 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 10 },
		);
		expect(atNine.reason).toBe("inventory_cap");
		expect(atNine.diagnostics.inventoryCapShares).toBe(10);
		expect(atNine.quotes.map((quote) => quote.tokenId)).toEqual([B]);

		// At unmatched=10 vs cap=10, stop quoting A so we never add a 3rd 5-share lot -> 15.
		const atTen = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 10, costUsdc: 4.7 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 10 },
		);
		expect(atTen.reason).toBe("inventory_cap");
		expect(atTen.quotes.map((quote) => quote.tokenId)).toEqual([B]);

		// Low-price leg forcing commonSize (ceil($1/0.06)=17) > inventoryCapShares (10) refuses below_floor instead of inflating cap to 34.
		const inflatedFloor = plan(
			input({
				tokens: [
					token(A, "Underdog", 0.06, 0.08),
					token(B, "Favorite", 0.92, 0.94),
				],
			}),
			{ ...V1, cancelP95Ms: 1_500, inventoryCapShares: 10 },
		);
		expect(inflatedFloor).toMatchObject({
			status: "no_action",
			reason: "below_floor",
			detail: "inventory_cap_floor",
			intents: [],
		});

		// Light leg skew cap keeps B passive at floor(fair - tickSize) when ask sits at fair.
		// Hold 5 (5 + 5 = 10 fits cap) so both legs stay active and skew = 1 tick.
		const tightPassiveAsk = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.4, 0.42), // mid 0.41
					token(B, "Celtics", 0.58, 0.59), // rawFairB = 0.59, h=1c -> 0.58; skew cap keeps <= 0.58 < ask 0.59
				],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, cancelP95Ms: 1_500 },
		);
		expect(tightPassiveAsk.reason).toBe("quoted");
		expect(prices(tightPassiveAsk)).toEqual([
			[A, 0.39],
			[B, 0.58],
		]);

		// When smoothed fair lags a fast-dropping ask on an explicit cross (bid >= top.ask),
		// refuse would_cross (never clamp to ask-1). Here A leads at 0.49/0.50 (effectiveFairB = 0.505,
		// bidB = 0.49), while B asks 0.49 -> would_cross.
		const divergentCross = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.5),
					token(B, "Celtics", 0.41, 0.49),
				],
				ownOrders: [order("o-a", A, 0.47), order("o-b", B, 0.48)],
			}),
			{ ...V1, cancelP95Ms: 1_500 },
		);
		expect(divergentCross).toMatchObject({
			status: "ready",
			reason: "would_cross",
			detail: "bid_at_or_above_ask",
			intents: [],
		});
		expect(divergentCross.cancels).toHaveLength(2);

		// When a slow smoothed fair sees A crash to [0.43, 0.45] while history stayed at [0.40, 0.42],
		// asymmetric effectiveFairB = min(0.59, 0.56) = 0.56 drops bidB cleanly to 0.55 (< ask 0.57) instead of crossing.
		const asymDownCross = plan(
			input({
				tokens: [
					{
						...token(A, "Lakers", 0.43, 0.45),
						bookHistory: [
							{ bestBid: 0.4, bestAsk: 0.42, observedAtMs: NOW - 3_000 },
							{ bestBid: 0.4, bestAsk: 0.42, observedAtMs: NOW - 2_000 },
							{ bestBid: 0.43, bestAsk: 0.45, observedAtMs: NOW - 200 },
						],
					},
					token(B, "Celtics", 0.55, 0.57),
				],
				ownOrders: [order("o-a", A, 0.4), order("o-b", B, 0.56)],
			}),
			{ ...V1, cancelP95Ms: 1_500 },
		);
		expect(asymDownCross.reason).toBe("quoted");
		expect(prices(asymDownCross)).toEqual([
			[A, 0.4],
			[B, 0.55],
		]);

		// When top.ask === 0.02 and asymmetric effectiveFairA drops to 0.015, h=1c yields bidA = 0 -> pair_too_dear (safe cancel).
		const tinyAskPairDear = plan(
			input({
				tokens: [
					{
						...token(A, "Lakers", 0.01, 0.02),
						bookHistory: [
							{ bestBid: 0.04, bestAsk: 0.06, observedAtMs: NOW - 3_000 },
							{ bestBid: 0.04, bestAsk: 0.06, observedAtMs: NOW - 2_000 },
							{ bestBid: 0.01, bestAsk: 0.02, observedAtMs: NOW - 200 },
						],
					},
					token(B, "Celtics", 0.94, 0.96),
				],
			}),
			{ ...V1, cancelP95Ms: 1_500 },
		);
		expect(tinyAskPairDear).toMatchObject({
			status: "no_action",
			reason: "pair_too_dear",
			detail: "pair_sum",
			intents: [],
		});
	});

	it("holds passive bids under requoteTicks via fairAtPlacement/gameStateKeyAtPlacement, re-prices on game-state change or resync, keeps hold on post-fill passive orders, and fires eager cancel cleanly", () => {
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const gameKey = marketMakerGameStateKey(baseGame);
		const placedOrder = (
			orderId: string,
			tokenId: string,
			limitPrice: number,
			fairAtPlacement: number,
			placedAtMs = NOW - 10_000,
			gameStateKeyAtPlacement: string | null = gameKey,
		): MarketMakerOwnOrder => ({
			orderId,
			tokenId,
			level: 0,
			limitPrice,
			shares: 5,
			placedAtMs,
			fairAtPlacement,
			gameStateKeyAtPlacement,
		});

		// t0: fairA = 49.5, fairB = 50.5, h=2c -> base [0.47, 0.48].
		const t0 = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.48, 0.51),
					token(B, "Celtics", 0.49, 0.52),
				],
				ownOrders: [
					placedOrder("o-a", A, 0.47, 0.495),
					placedOrder("o-b", B, 0.48, 0.505),
				],
			}),
			V1,
		);
		expect(t0.status).toBe("no_action");

		// t1: 0.5-tick / 1-tick fair move (< 2 ticks): fairA moves 0.495 -> 0.500 (desired 0.48) -> holds both.
		const held = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.48, 0.52),
				],
				ownOrders: [
					placedOrder("o-a", A, 0.47, 0.495),
					placedOrder("o-b", B, 0.48, 0.505),
				],
			}),
			V1,
		);
		expect(held).toMatchObject({
			status: "no_action",
			reason: "quoted",
			intents: [],
			cancels: [],
		});

		// Exact 2-tick fair move (including IEEE-754 0.48 - 0.46 boundary) re-prices at once!
		const twoTickMove = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.47, 0.49), // fairA = 0.48 (desired 0.46)
					token(B, "Celtics", 0.51, 0.53), // fairB = 0.52 (desired 0.50)
				],
				ownOrders: [
					placedOrder("o-a", A, 0.44, 0.46), // |0.48 - 0.46| == 0.02 -> re-price
					placedOrder("o-b", B, 0.52, 0.54),
				],
			}),
			V1,
		);
		expect(twoTickMove.status).toBe("ready");
		expect(prices(twoTickMove)).toEqual([
			[A, 0.46],
			[B, 0.5],
		]);

		// Game-state transition (Q2 -> Q3) forces immediate re-price even with < 2-tick fair move.
		const periodTransition = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.48, 0.52),
				],
				game: { ...baseGame, period: "Q3" },
				ownOrders: [
					placedOrder("o-a", A, 0.47, 0.495, NOW - 10_000, gameKey),
					placedOrder("o-b", B, 0.48, 0.505, NOW - 10_000, gameKey),
				],
			}),
			V1,
		);
		expect(periodTransition.status).toBe("ready");
		expect(periodTransition.cancels).toEqual([
			{ orderId: "o-a", tokenId: A, level: 0, reason: "replaced" },
		]);
		expect(
			periodTransition.intents.map((i) => [i.tokenId, i.limitPrice]),
		).toEqual([[A, 0.48]]);

		// Resync-recovered order missing fairAtPlacement or gameStateKeyAtPlacement re-prices at once.
		const resyncRecovered = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.48, 0.52),
				],
				ownOrders: [
					order("o-a-resync", A, 0.47),
					placedOrder("o-b", B, 0.48, 0.505),
				],
			}),
			V1,
		);
		expect(resyncRecovered.status).toBe("ready");
		expect(resyncRecovered.cancels).toEqual([
			{ orderId: "o-a-resync", tokenId: A, level: 0, reason: "replaced" },
		]);

		// t2: A fills 5 shares at NOW - 5_000 (after o-b placement at NOW - 10_000) ->
		// leg A paused 30s (cancels o-a with filled_leg_pause), AND B re-prices at once with +1 skew to 0.49!
		const filledPause = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.48, 0.52),
				],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					lastFillAtByToken: { [A]: NOW - 5_000 },
				},
				ownOrders: [
					placedOrder("o-a", A, 0.47, 0.495),
					placedOrder("o-b", B, 0.48, 0.505),
				],
			}),
			V1,
		);
		expect(filledPause.reason).toBe("filled_leg_pause");
		expect(filledPause.cancels).toEqual([
			{ orderId: "o-a", tokenId: A, level: 0, reason: "filled_leg_pause" },
			{ orderId: "o-b", tokenId: B, level: 0, reason: "replaced" },
		]);
		expect(prices(filledPause)).toEqual([[B, 0.49]]);

		// Passive order on B placed AFTER the fill (at NOW - 2_000, still inside the 30s fill window)
		// KEEPS quote-hold under requoteTicks when fair moves < 2 ticks!
		const postFillPassiveHold = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.5, 0.52), // fairA=0.51, fairB=0.49 -> desired B with +1 skew = 0.48
					token(B, "Celtics", 0.48, 0.5),
				],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					lastFillAtByToken: { [A]: NOW - 5_000 },
				},
				ownOrders: [placedOrder("o-b-new", B, 0.47, 0.495, NOW - 2_000)],
			}),
			V1,
		);
		expect(postFillPassiveHold).toMatchObject({
			status: "no_action",
			reason: "filled_leg_pause",
			intents: [],
			cancels: [],
		});

		// Rule 6 eager cancel checks `smoothedFair - limitPrice < tickSize - EPS || bestAsk <= limitPrice`.
		const toxicTokens = [
			token(A, "Lakers", 0.52, 0.54), // fairA=0.53 -> smoothedFairB=0.47
			token(B, "Celtics", 0.46, 0.48),
		];
		const toxicAcct = {
			holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
			lastFillAtByToken: { [A]: NOW - 5_000 },
		};
		const toxicPlan = plan(
			input({
				tokens: toxicTokens,
				account: toxicAcct,
				ownOrders: [placedOrder("o-b", B, 0.49, 0.505, NOW - 2_000)],
			}),
			V1,
		);
		expect(toxicPlan.cancels).toEqual([
			{ orderId: "o-b", tokenId: B, level: 0, reason: "replaced" },
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: toxicTokens,
					account: toxicAcct,
					ownOrders: [placedOrder("o-b", B, 0.49, 0.505, NOW - 2_000)],
				},
				V1,
			),
		).toEqual([{ orderId: "o-b", tokenId: B, level: 0, reason: "stale_bid" }]);

		// Exact Rule 6 threshold: smoothedFair - limitPrice = 0.005 < 0.01 cancels even inside hold!
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: [
						token(A, "Lakers", 0.49, 0.5), // mid 0.495 -> smoothedFairA = 0.495
						token(B, "Celtics", 0.5, 0.51),
					],
					ownOrders: [placedOrder("o-a-near", A, 0.49, 0.505, NOW - 2_000)],
				},
				V1,
			),
		).toEqual([
			{ orderId: "o-a-near", tokenId: A, level: 0, reason: "stale_bid" },
		]);

		// Every bid placed by v1 planner satisfies effectiveFair - bid >= tickSize (never flagged stale on placement).
		const freshV1 = plan(input(), V1);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: input().tokens,
					ownOrders: freshV1.quotes.map((q, i) =>
						order(`placed-${i}`, q.tokenId, q.limitPrice),
					),
				},
				V1,
			),
		).toEqual([]);

		// Asymmetric instant-book drop cancels while 5s median lags (and complement_b drops cancel too):
		// A was placed @ 0.49 when smoothedFair = 0.50 (h=1c, requoteTicks=2). A drops 1 tick to 0.48/0.50
		// (latestMid = 0.49) while smoothedFair stays pinned at 0.50 -> effectiveFair = 0.49 ->
		// 0.49 - 0.49 = 0 < 0.01 -> must break quote-hold immediately and fire stale_bid!
		const asymDropTokens = [
			{
				...token(A, "Lakers", 0.48, 0.5),
				bookHistory: [
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 4_000 },
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 2_000 },
					{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 100 },
				],
			},
			token(B, "Celtics", 0.5, 0.52),
		];
		const asymDropPlan = plan(
			input({
				tokens: asymDropTokens,
				ownOrders: [placedOrder("o-a-lag", A, 0.49, 0.5, NOW - 2_000)],
			}),
			{ ...V1, cancelP95Ms: 1_500 },
		);
		expect(asymDropPlan.cancels).toContainEqual({
			orderId: "o-a-lag",
			tokenId: A,
			level: 0,
			reason: "replaced",
		});
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: asymDropTokens,
					ownOrders: [placedOrder("o-a-lag", A, 0.49, 0.5, NOW - 2_000)],
				},
				{ ...V1, cancelP95Ms: 1_500 },
			),
		).toEqual([
			{ orderId: "o-a-lag", tokenId: A, level: 0, reason: "stale_bid" },
		]);

		// Upward 1-frame spike holds rising leg A pinned to smoothed fair, while cancelling exposed leg B!
		const asymUpTokens = [
			{
				...token(A, "Lakers", 0.51, 0.53), // latestMid 0.52, smoothed still 0.50
				bookHistory: [
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 4_000 },
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 2_000 },
					{ bestBid: 0.51, bestAsk: 0.53, observedAtMs: NOW - 100 },
				],
			},
			token(B, "Celtics", 0.47, 0.49),
		];
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: asymUpTokens,
					ownOrders: [
						placedOrder("o-a-up", A, 0.49, 0.5, NOW - 2_000),
						placedOrder("o-b-drop", B, 0.48, 0.5, NOW - 2_000),
					],
				},
				{ ...V1, cancelP95Ms: 1_500 },
			),
		).toEqual([
			{ orderId: "o-b-drop", tokenId: B, level: 0, reason: "stale_bid" },
		]);

		// Complement B path drops cancel immediately under staleOwnedBids and align with SAME_RULE_NO_CHURN:
		const compDropTokens = [
			token(A, "Lakers", 0.35, 0.55), // A wide -> uses complement_b
			{
				...token(B, "Celtics", 0.47, 0.49), // midB 0.48 -> fairA 0.52, smoothedB 0.50
				bookHistory: [
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 4_000 },
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 2_000 },
					{ bestBid: 0.47, bestAsk: 0.49, observedAtMs: NOW - 100 },
				],
			},
		];
		const compPlan = plan(
			input({
				tokens: compDropTokens,
				ownOrders: [placedOrder("o-b-comp", B, 0.48, 0.5, NOW - 2_000)],
			}),
			{ ...V1, cancelP95Ms: 1_500 },
		);
		expect(compPlan.cancels).toContainEqual({
			orderId: "o-b-comp",
			tokenId: B,
			level: 0,
			reason: "replaced",
		});
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: compDropTokens,
					ownOrders: compPlan.quotes.map((q, i) =>
						order(`comp-${i}`, q.tokenId, q.limitPrice),
					),
				},
				{ ...V1, cancelP95Ms: 1_500 },
			),
		).toEqual([]);

		// After 30s elapsed, filled-leg pause expires and both legs quote cleanly.
		const expiredPause = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.48, 0.52),
				],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					lastFillAtByToken: { [A]: NOW - 30_000 },
				},
			}),
			V1,
		);
		expect(expiredPause.reason).toBe("quoted");
		expect(prices(expiredPause)).toEqual([
			[A, 0.47],
			[B, 0.49],
		]);
	});

	it("enforces P000-A v1 profitability guards: minHalfSpreadCents, velocityPauseCents, extreme_odds band, maxUnhedgedCostUsd, hedging-exempt marketCapUsd, and maxHedgePairSum", () => {
		// 1. minHalfSpreadCents forces 2c half-spread even at cancelP95Ms <= 2s
		const minSpreadPlan = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
			}),
			{ ...V1, cancelP95Ms: 1_000, pairSum: 0.96, minHalfSpreadCents: 2 },
		);
		expect(minSpreadPlan.reason).toBe("quoted");
		expect(prices(minSpreadPlan)).toEqual([
			[A, 0.48],
			[B, 0.48],
		]);

		// 2. velocityPauseCents triggers price_velocity_pause on >= 4c mid swing within 5s & cancels resting orders (both mid_a and 2-frame jump)
		const swung = plan(
			input({
				tokens: [
					{
						...token(A, "Lakers", 0.52, 0.54), // latest mid = 0.53
						bookHistory: [
							{ bestBid: 0.47, bestAsk: 0.49, observedAtMs: NOW - 4_000 }, // mid 0.48 (5c swing)
						],
					},
					token(B, "Celtics", 0.46, 0.48),
				],
				ownOrders: [order("o-a", A, 0.46), order("o-b", B, 0.48)],
			}),
			{ ...V1, velocityPauseCents: 4 },
		);
		expect(swung).toMatchObject({
			status: "ready",
			reason: "price_velocity_pause",
			detail: "book_mid_swing",
			intents: [],
		});
		expect(swung.cancels).toHaveLength(2);

		// Expired > 5s frame outside window or < 4c swing stays quoted
		const calm = plan(
			input({
				tokens: [
					{
						...token(A, "Lakers", 0.52, 0.54), // mid 0.53
						bookHistory: [
							{ bestBid: 0.4, bestAsk: 0.42, observedAtMs: NOW - 6_000 }, // stale > 5s
							{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 2_000 }, // mid 0.50 -> 3c < 4c
						],
					},
					token(B, "Celtics", 0.46, 0.48),
				],
			}),
			{ ...V1, velocityPauseCents: 4 },
		);
		expect(calm.reason).toBe("quoted");

		// 3. minFairPrice / maxFairPrice core odds band -> extreme_odds and cancels resting orders; exact inclusive boundary stays valid
		const lowOdds = plan(
			input({
				tokens: [
					token(A, "Longshot", 0.14, 0.16), // fairA = 0.15 < 0.20
					token(B, "Favorite", 0.84, 0.86),
				],
				ownOrders: [order("o-ext", A, 0.13)],
			}),
			{ ...V1, minFairPrice: 0.2, maxFairPrice: 0.8 },
		);
		expect(lowOdds).toMatchObject({
			status: "ready",
			reason: "extreme_odds",
			detail: "fair_outside_band",
			intents: [],
		});
		expect(lowOdds.cancels).toHaveLength(1);

		const highOddsSingleBound = plan(
			input({
				tokens: [
					token(A, "HeavyFav", 0.84, 0.86), // fairA = 0.85 > 0.80
					token(B, "Underdog", 0.14, 0.16),
				],
			}),
			{ ...V1, maxFairPrice: 0.8 },
		);
		expect(highOddsSingleBound.reason).toBe("extreme_odds");

		const atExactBoundary = plan(
			input({
				tokens: [
					token(A, "Bound", 0.19, 0.21), // fairA = 0.20 == minFairPrice
					token(B, "Counter", 0.79, 0.81),
				],
			}),
			{ ...V1, cancelP95Ms: 1_500, minFairPrice: 0.2, maxFairPrice: 0.8 },
		);
		expect(atExactBoundary.reason).toBe("quoted");

		// Invalid paired bounds minFairPrice >= maxFairPrice -> blocked invalid_input
		expect(
			plan(input(), { ...V1, minFairPrice: 0.8, maxFairPrice: 0.2 }),
		).toMatchObject({
			status: "blocked",
			reason: "invalid_input",
			detail: "config",
		});

		// 4. maxUnhedgedCostUsd: matched asymmetric withholding vs full refusal vs protecting light hedge leg
		const matchedAsym = plan(
			input({
				tokens: [
					token(A, "Fav", 0.71, 0.73), // fair 0.72 -> bid 0.70, 5 shares = $3.50 > $3.00
					token(B, "Dog", 0.27, 0.29), // fair 0.28 -> bid 0.26, 5 shares = $1.30 <= $3.00
				],
			}),
			{ ...V1, maxUnhedgedCostUsd: 3 },
		);
		expect(matchedAsym).toMatchObject({
			reason: "inventory_cap",
			detail: "max_unhedged_cost",
		});
		expect(prices(matchedAsym)).toEqual([[B, 0.26]]);
		expect(matchedAsym.diagnostics.withheldTokenId).toBe(A);

		const bothOverUnhedged = plan(input(), { ...V1, maxUnhedgedCostUsd: 2 });
		expect(bothOverUnhedged).toMatchObject({
			status: "no_action",
			reason: "market_cap",
			detail: "max_unhedged_cost",
		});

		const imbalancedHedgeProtected = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 4 }], // $4 unmatched on A
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, maxUnhedgedCostUsd: 5 }, // A quote ($2.30) would push unhedged to $6.30 > $5; B hedge stays quoted!
		);
		expect(imbalancedHedgeProtected).toMatchObject({
			reason: "inventory_cap",
			detail: "max_unhedged_cost",
		});
		expect(imbalancedHedgeProtected.quotes.map((q) => q.tokenId)).toEqual([B]);

		// 5. Smart hedging-exempt marketCapUsd: exempts light leg up to 2*marketCapUsd when unmatched > 0
		const hedgeAllowedOverCap = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 9 }], // held $9, cap $10, heavy $2.35 + light $2.45 + $9 = $13.80 > $10
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, marketCapUsd: 10 },
		);
		expect(hedgeAllowedOverCap).toMatchObject({
			reason: "inventory_cap",
			detail: "market_cap_hedge_only",
		});
		expect(hedgeAllowedOverCap.quotes.map((q) => q.tokenId)).toEqual([B]);
		expect(hedgeAllowedOverCap.diagnostics.plannedCostUsdc).toBe(2.45);

		// Above 2*marketCapUsd still refuses market_cap
		expect(
			plan(
				input({
					account: {
						holdings: [{ tokenId: A, shares: 5, costUsdc: 18 }],
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
					},
				}),
				{ ...V1, marketCapUsd: 10 },
			),
		).toMatchObject({
			reason: "market_cap",
			detail: "planned_plus_held",
		});

		// Empty-hedge refusal when light is paused and heavy is withheld by market_cap_hedge_only
		expect(
			plan(
				input({
					account: {
						holdings: [{ tokenId: A, shares: 5, costUsdc: 9 }],
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
						lastFillAtByToken: { [B]: NOW - 5_000 },
					},
				}),
				{ ...V1, marketCapUsd: 10 },
			),
		).toMatchObject({
			status: "no_action",
			reason: "market_cap",
			detail: "market_cap_hedge_only",
			quotes: [],
		});

		// 6. maxHedgePairSum bounds light-leg bid even when skewTicks == 0, refuses pair_too_dear if heavyVwap >= maxHedgePairSum,
		//    and prevents quoteHold from holding an order above floor(maxHedgePairSum - heavyVwap)
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const gameKey = marketMakerGameStateKey(baseGame);
		const hedgeBounded = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.78, 0.8),
					token(B, "Celtics", 0.2, 0.22), // rawFairB = 0.21, base bidB = 0.20, held A vwap = 0.86 -> maxHedgePairSum 1.01 - 0.86 = 0.15
				],
				account: {
					holdings: [{ tokenId: A, shares: 1, costUsdc: 0.86 }], // skew = round(2/10) = 0 -> tests skewTicks === 0!
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
				ownOrders: [
					{
						orderId: "hold-b",
						tokenId: B,
						level: 0,
						limitPrice: 0.2, // within requoteTicks of placement, but violates maxHedgePairSum (0.15) -> must drop hold and re-price to 0.15!
						shares: 7,
						placedAtMs: NOW - 10_000,
						fairAtPlacement: 0.21,
						gameStateKeyAtPlacement: gameKey,
					},
				],
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				inventoryCapShares: 10,
				maxHedgePairSum: 1.01,
			},
		);
		expect(hedgeBounded.reason).toBe("quoted");
		expect(prices(hedgeBounded)).toEqual([
			[A, 0.78],
			[B, 0.15],
		]);

		// heavyVwap >= maxHedgePairSum -> hedgeCapTicks < 1 -> pair_too_dear
		expect(
			plan(
				input({
					account: {
						holdings: [{ tokenId: A, shares: 5, costUsdc: 5.1 }], // vwap 1.02 > 1.01
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
					},
				}),
				{ ...V1, maxHedgePairSum: 1.01 },
			),
		).toMatchObject({
			status: "no_action",
			reason: "pair_too_dear",
			detail: "pair_sum",
		});
	});

	it("hashes 5s bookHistory and ownOrders placement decision metadata in market-maker-facts-v2 while keeping run facts unhashed and lossless", () => {
		const def = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];
		expect(def.inputContractVersion).toBe("market-maker-facts-v2");
		expect(def.configSchemaVersion).toBe("market-maker-config-v5");

		const evalV1 = (value: MarketMakerInput) =>
			evaluateAlgorithm({
				definition: def,
				input: value,
				config: V1,
				implementationRevision: REVISION,
				assignmentId: "assignment-1",
				correlationId: "session-1:v1",
			});
		const baseTokens = input().tokens;
		const sample = input({
			tokens: [
				{
					...(baseTokens[0] as MarketMakerTokenFacts),
					bookHistory: [
						{ bestBid: 0.47, bestAsk: 0.49, observedAtMs: NOW - 3_000 },
						{ bestBid: 0.47, bestAsk: 0.49, observedAtMs: NOW - 1_000 },
					],
				},
				baseTokens[1] as MarketMakerTokenFacts,
			],
			account: {
				holdings: [],
				foreignExposure: [],
				observedAtMs: NOW - 1_000,
				lastFillAtByToken: { [A]: NOW - 5_000 },
			},
			ownOrders: [
				{
					orderId: "o-1",
					tokenId: A,
					level: 0,
					limitPrice: 0.46,
					shares: 5,
					placedAtMs: NOW - 2_000,
					fairAtPlacement: 0.48,
					gameStateKeyAtPlacement: "k-1",
				},
			],
		});
		const { facts, runFacts } = splitMarketMakerInput(sample);
		expect(joinMarketMakerInput(facts, runFacts)).toEqual(sample);

		// Differing 5s bookHistory prices produce a distinct input_snapshot_id!
		const shiftedHistory = input({
			...sample,
			tokens: [
				{
					...(baseTokens[0] as MarketMakerTokenFacts),
					bookHistory: [
						{ bestBid: 0.55, bestAsk: 0.57, observedAtMs: NOW - 3_000 },
						{ bestBid: 0.55, bestAsk: 0.57, observedAtMs: NOW - 1_000 },
					],
				},
				baseTokens[1] as MarketMakerTokenFacts,
			],
		});
		expect(evalV1(sample).lineage.input_snapshot_id).not.toBe(
			evalV1(shiftedHistory).lineage.input_snapshot_id,
		);
		expect(evalV1(sample).lineage.input_snapshot_id).not.toBe(
			evalV1(input()).lineage.input_snapshot_id,
		);

		// Differing nowMs, observedAtMs, placedAtMs, or lastFillAtByToken keep identical input_snapshot_id!
		const differentRunStamps = input({
			...sample,
			nowMs: NOW + 500,
			tokens: [
				{
					...(baseTokens[0] as MarketMakerTokenFacts),
					bookHistory: [
						{ bestBid: 0.47, bestAsk: 0.49, observedAtMs: NOW - 2_500 },
						{ bestBid: 0.47, bestAsk: 0.49, observedAtMs: NOW - 500 },
					],
				},
				baseTokens[1] as MarketMakerTokenFacts,
			],
			account: {
				holdings: [],
				foreignExposure: [],
				observedAtMs: NOW - 500,
				lastFillAtByToken: { [A]: NOW - 1_000 },
			},
			ownOrders: [
				{
					...(sample.ownOrders[0] as MarketMakerOwnOrder),
					placedAtMs: NOW - 500,
				},
			],
		});
		expect(evalV1(sample).lineage.input_snapshot_id).toBe(
			evalV1(differentRunStamps).lineage.input_snapshot_id,
		);
	});

	it("carries runtime-owned order metadata across decide/frameCancels and reconciles baseline + DB-before-ownFills cleanly", async () => {
		let onBookUpdate: (update: {
			tokenId: string;
			book: MarketMakerTokenFacts["book"];
			unavailableReason: string | null;
			tickSize: number | null;
			observedAtMs: number;
		}) => void = () => {};
		const feed = createMarketMakerFactsFeed({
			assignment: {
				assignmentId: "a-1",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: CONDITION,
				tokens: [
					{ tokenId: A, outcome: "Lakers" },
					{ tokenId: B, outcome: "Celtics" },
				],
				config: V1,
			},
			books: {
				subscribe(_tokenIds, cb) {
					onBookUpdate = cb;
					return () => {};
				},
			},
			readMetadata: async (_c, tokenId) =>
				token(tokenId, "Team", 0.48, 0.5).metadata,
			readGame: async () => null,
			logger: NOOP_LOGGER as never,
			wallNow: () => NOW,
		});
		await feed.refresh();
		onBookUpdate({
			tokenId: A,
			book: {
				bestBid: 0.48,
				bestBidShares: 10,
				bestAsk: 0.5,
				bestAskShares: 10,
				observedAtMs: NOW - 6_500,
			},
			unavailableReason: null,
			tickSize: 0.01,
			observedAtMs: NOW - 6_500,
		});
		onBookUpdate({
			tokenId: A,
			book: {
				bestBid: 0.49,
				bestBidShares: 10,
				bestAsk: 0.51,
				bestAskShares: 10,
				observedAtMs: NOW - 1_000,
			},
			unavailableReason: null,
			tickSize: 0.01,
			observedAtMs: NOW - 1_000,
		});
		expect(feed.current()?.tokens[0]?.bookHistory).toEqual([
			{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 1_000 },
		]);
		feed.stop();

		// 1. Startup baseline holdings do NOT arm filled_leg_pause, and DB reconciler arriving BEFORE ownFills
		//    arms pause once without double-counting or swallowing the next fill.
		let nowMs = NOW;
		let bookPair: [number, number, number, number] = [0.48, 0.51, 0.49, 0.52];
		let exposureRows: {
			condition_id: string;
			target_id: string;
			algorithm_id: string | null;
			token_id: string | null;
			executed_shares: number;
			executed_usdc: number;
			open_orders: number;
		}[] = [
			// Pre-existing startup baseline: 5 shares on A and 5 on B (balanced, from prior session).
			{
				condition_id: CONDITION,
				target_id: "t-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: A,
				executed_shares: 5,
				executed_usdc: 2.4,
				open_orders: 0,
			},
			{
				condition_id: CONDITION,
				target_id: "t-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: B,
				executed_shares: 5,
				executed_usdc: 2.4,
				open_orders: 0,
			},
		];
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const runtime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "a-1",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: CONDITION,
				tokens: [
					{ tokenId: A, outcome: "Lakers" },
					{ tokenId: B, outcome: "Celtics" },
				],
				config: V1,
			},
			targetId: "t-1",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: {
				current: () => {
					const freshToken = (
						tId: string,
						outcome: string,
						bid: number,
						ask: number,
					) => {
						const base = token(tId, outcome, bid, ask);
						return {
							...base,
							book: base.book && { ...base.book, observedAtMs: nowMs },
							metadata: base.metadata && {
								...base.metadata,
								observedAtMs: nowMs,
							},
						};
					};
					return {
						conditionId: CONDITION,
						tokens: [
							freshToken(A, "Lakers", bookPair[0], bookPair[1]),
							freshToken(B, "Celtics", bookPair[2], bookPair[3]),
						],
						game: { ...baseGame, observedAtMs: nowMs },
					};
				},
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => exposureRows,
			now: () => nowMs,
		});

		await runtime.refreshAccount();
		const initial = await runtime.decide({
			nowMs,
			correlationId: "s:init",
			trigger: { reason: "interval", observedAtMs: nowMs },
			ownOrders: [],
		});
		expect(initial.reason).toBe("quoted");
		expect(initial.orders.map((o) => [o.tokenId, o.limitPrice])).toEqual([
			[A, 0.47],
			[B, 0.48],
		]);

		// Runtime binds placement metadata (`fairAtPlacement`, `gameStateKeyAtPlacement`) to acked orders,
		// so a 1-tick move holds both passive orders across both decide() and frameCancels().
		nowMs += 1_000;
		bookPair = [0.49, 0.51, 0.48, 0.52];
		const ackedOrders = [
			{
				clientOrderId: "c-a0",
				fillId: "f-a0",
				orderId: "o-a0",
				tokenId: A,
				level: 0,
				limitPrice: 0.47,
				shares: 5,
				placedAtMs: nowMs - 500,
			},
			{
				clientOrderId: "c-b0",
				fillId: "f-b0",
				orderId: "o-b0",
				tokenId: B,
				level: 0,
				limitPrice: 0.48,
				shares: 5,
				placedAtMs: nowMs - 500,
			},
		];
		expect(
			runtime.frameCancels({
				nowMs,
				correlationId: "s:frame-hold",
				trigger: { reason: "book_change", observedAtMs: nowMs },
				ownOrders: ackedOrders,
			}),
		).toBeNull();
		const heldDecide = await runtime.decide({
			nowMs,
			correlationId: "s:held",
			trigger: { reason: "book_change", observedAtMs: nowMs },
			ownOrders: ackedOrders,
		});
		expect(heldDecide.status).toBe("skipped");
		expect(heldDecide.cancellations).toEqual([]);

		// DB reconciler observes a 5-share fill on A BEFORE ownFills arrives!
		nowMs += 5_000;
		exposureRows = [
			{
				condition_id: CONDITION,
				target_id: "t-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: A,
				executed_shares: 10,
				executed_usdc: 4.75,
				open_orders: 0,
			},
			{
				condition_id: CONDITION,
				target_id: "t-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: B,
				executed_shares: 5,
				executed_usdc: 2.4,
				open_orders: 0,
			},
		];
		await runtime.refreshAccount();
		const dbPauseTs = nowMs;

		// 10s later, quote-session finally observes c-a0 fill in ownFills (observedAtMs = nowMs).
		// Must NOT extend the pause past dbPauseTs + 30s and must NOT leave excess unconsumed shares!
		nowMs = dbPauseTs + 10_000;
		const lateOwnFill = await runtime.decide({
			nowMs,
			correlationId: "s:late-own",
			trigger: { reason: "fill", observedAtMs: nowMs },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "c-a0",
					tokenId: A,
					shares: 5,
					costUsdc: 2.35,
					observedAtMs: nowMs,
					recordedAtMs: dbPauseTs - 100,
				},
			],
		});
		expect(lateOwnFill.reason).toBe("filled_leg_pause");

		// At dbPauseTs + 30_000, the original pause expires cleanly (not extended to dbPauseTs + 40_000!).
		nowMs = dbPauseTs + 30_000;
		const pauseEnded = await runtime.decide({
			nowMs,
			correlationId: "s:pause-ended",
			trigger: { reason: "interval", observedAtMs: nowMs },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "c-a0",
					tokenId: A,
					shares: 5,
					costUsdc: 2.35,
					observedAtMs: dbPauseTs + 10_000,
					recordedAtMs: dbPauseTs - 100,
				},
			],
		});
		expect(pauseEnded.reason).toBe("quoted");

		// And a subsequent DB-only 5-share fill on B is NOT swallowed!
		nowMs += 5_000;
		exposureRows = [
			{
				condition_id: CONDITION,
				target_id: "t-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: A,
				executed_shares: 10,
				executed_usdc: 4.75,
				open_orders: 0,
			},
			{
				condition_id: CONDITION,
				target_id: "t-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: B,
				executed_shares: 10,
				executed_usdc: 4.8,
				open_orders: 0,
			},
		];
		await runtime.refreshAccount();
		const secondPause = await runtime.decide({
			nowMs,
			correlationId: "s:second-db-fill",
			trigger: { reason: "interval", observedAtMs: nowMs },
			ownOrders: [],
		});
		expect(secondPause.reason).toBe("filled_leg_pause");
		expect(secondPause.orders.map((o) => o.tokenId)).toEqual([A]);
	});

	it("enforces post-hold marketCapUsd/pairSum alignment, coarser-tick SAME_RULE_NO_CHURN, and resync-dropped passive fill isolation", async () => {
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const gameKey = marketMakerGameStateKey(baseGame);

		// 1. Coarser tickSize=0.1 with h=1c clamps hTicks >= 1 so staleOwnedBids returns [] on placed v1 quotes.
		const coarseTokens = [
			token(A, "Lakers", 0.4, 0.5, 0.1),
			token(B, "Celtics", 0.5, 0.6, 0.1),
		];
		const coarsePlan = plan(input({ tokens: coarseTokens }), {
			...V1,
			cancelP95Ms: 1_500,
		});
		expect(prices(coarsePlan)).toEqual([
			[A, 0.3],
			[B, 0.4],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: coarseTokens,
					ownOrders: coarsePlan.quotes.map((q, i) =>
						order(`coarse-${i}`, q.tokenId, q.limitPrice),
					),
				},
				{ ...V1, cancelP95Ms: 1_500 },
			),
		).toEqual([]);

		// 2. Post-hold marketCapUsd & pairSum alignment + diagnostics.plannedCostUsdc match settled quotes.
		const capTestOrders: MarketMakerOwnOrder[] = [
			{
				orderId: "o-a",
				tokenId: A,
				level: 0,
				limitPrice: 0.49,
				shares: 5,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.51,
				gameStateKeyAtPlacement: gameKey,
			},
			{
				orderId: "o-b",
				tokenId: B,
				level: 0,
				limitPrice: 0.46,
				shares: 5,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.48,
				gameStateKeyAtPlacement: gameKey,
			},
		];
		// Current fair 0.50 / 0.50 -> balanced holdings ($20.20) give target quotes [0.48 ($2.40), 0.48 ($2.40)] = $4.80.
		// With marketCapUsd = $25.00, holding o-a @ 0.49 ($2.45) would total $25.05 > $25.00.
		// Must decline passive hold and replace at target [0.48, 0.48] within $25.00!
		const balancedHeld = {
			holdings: [
				{ tokenId: A, shares: 5, costUsdc: 10.1 },
				{ tokenId: B, shares: 5, costUsdc: 10.1 },
			],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		};
		const capTight = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
				account: balancedHeld,
				ownOrders: capTestOrders,
			}),
			{ ...V1, marketCapUsd: 25 },
		);
		expect(prices(capTight)).toEqual([
			[A, 0.48],
			[B, 0.48],
		]);
		expect(capTight.diagnostics.plannedCostUsdc).toBe(4.8);
		expect(capTight.cancels).toHaveLength(2);

		// When marketCapUsd has room ($26.00) and o-b matches 0.48, o-a holds @ 0.49 and diagnostics reflects $4.85!
		const capRoom = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
				account: balancedHeld,
				ownOrders: [
					capTestOrders[0] as MarketMakerOwnOrder,
					{
						...(capTestOrders[1] as MarketMakerOwnOrder),
						limitPrice: 0.48,
					},
				],
			}),
			{ ...V1, marketCapUsd: 26 },
		);
		expect(prices(capRoom)).toEqual([
			[A, 0.49],
			[B, 0.48],
		]);
		expect(capRoom.diagnostics.plannedCostUsdc).toBe(4.85);

		// When pairSum=0.95 (h=2c -> target [0.48, 0.47]=0.95), holding o-a@0.49 with o-b@0.47 would exceed 0.95 -> re-prices!
		const pairSumTight = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
				ownOrders: [
					capTestOrders[0] as MarketMakerOwnOrder,
					{
						...(capTestOrders[1] as MarketMakerOwnOrder),
						limitPrice: 0.47,
						fairAtPlacement: 0.49,
					},
				],
			}),
			{ ...V1, pairSum: 0.95 },
		);
		expect(
			pairSumTight.quotes.reduce((s, q) => s + q.limitPrice, 0),
		).toBeLessThanOrEqual(0.95 + 1e-9);

		// 3. Passive fill observed by DB reconciler and dropped by resync() (without ownFills)
		//    must NOT swallow a later new order's ownFills event!
		let nowMs = NOW;
		let rows: {
			condition_id: string;
			target_id: string;
			algorithm_id: string | null;
			token_id: string | null;
			executed_shares: number;
			executed_usdc: number;
			open_orders: number;
		}[] = [];
		const rt = createMarketMakerRuntime({
			assignment: {
				assignmentId: "a-resync",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: CONDITION,
				tokens: [
					{ tokenId: A, outcome: "Lakers" },
					{ tokenId: B, outcome: "Celtics" },
				],
				// Hold 10 + next 5-sh order fits cap=15 so pause isolation (not inventory_cap) is tested.
				config: { ...V1, inventoryCapShares: 15 },
			},
			targetId: "t-1",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: {
				current: () => ({
					conditionId: CONDITION,
					tokens: [
						{
							...token(A, "Lakers", 0.49, 0.51),
							book: {
								...(token(A, "Lakers", 0.49, 0.51).book as NonNullable<
									MarketMakerTokenFacts["book"]
								>),
								observedAtMs: nowMs,
							},
							metadata: {
								...(token(A, "Lakers", 0.49, 0.51).metadata as NonNullable<
									MarketMakerTokenFacts["metadata"]
								>),
								observedAtMs: nowMs,
							},
						},
						{
							...token(B, "Celtics", 0.49, 0.51),
							book: {
								...(token(B, "Celtics", 0.49, 0.51).book as NonNullable<
									MarketMakerTokenFacts["book"]
								>),
								observedAtMs: nowMs,
							},
							metadata: {
								...(token(B, "Celtics", 0.49, 0.51).metadata as NonNullable<
									MarketMakerTokenFacts["metadata"]
								>),
								observedAtMs: nowMs,
							},
						},
					],
					game: { ...baseGame, observedAtMs: nowMs },
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => rows,
			now: () => nowMs,
		});
		await rt.refreshAccount();
		// Resting c-1 is observed by decide()
		await rt.decide({
			nowMs,
			correlationId: "r:1",
			trigger: { reason: "interval", observedAtMs: nowMs },
			ownOrders: [
				{
					clientOrderId: "c-1",
					fillId: "f-1",
					orderId: "o-1",
					tokenId: A,
					level: 0,
					limitPrice: 0.48,
					shares: 5,
					placedAtMs: nowMs - 1_000,
				},
			],
		});
		// c-1 fills passively in DB and resync() drops c-1 without ownFills!
		nowMs += 5_000;
		rows = [
			{
				condition_id: CONDITION,
				target_id: "t-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: A,
				executed_shares: 5,
				executed_usdc: 2.4,
				open_orders: 0,
			},
		];
		await rt.refreshAccount();
		// Next decide() after resync() sees ownOrders: [], ownFills: []
		await rt.decide({
			nowMs,
			correlationId: "r:2",
			trigger: { reason: "resync", observedAtMs: nowMs },
			ownOrders: [],
		});
		// 35s later, new order c-2 fills via ownFills -> MUST arm pause (not swallowed by c-1's ledger debt)!
		nowMs += 35_000;
		const afterNewFill = await rt.decide({
			nowMs,
			correlationId: "r:3",
			trigger: { reason: "fill", observedAtMs: nowMs },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "c-2",
					tokenId: A,
					shares: 5,
					costUsdc: 2.4,
					observedAtMs: nowMs,
					recordedAtMs: null,
				},
			],
		});
		expect(afterNewFill.reason).toBe("filled_leg_pause");
		expect(afterNewFill.orders.map((o) => o.tokenId)).toEqual([B]);
	});
});

describe("poly.market-maker.two-sided v1 inventory lean (skewSharesPerTick)", () => {
	const LEAN: MarketMakerConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		engineVersion: "v1",
		realizedLegCap: false,
		cancelP95Ms: 5_000,
		marketCapUsd: 1_000,
		inventoryCapShares: 1_000,
		skewSharesPerTick: 5,
	};
	const heldA = (shares: number): MarketMakerInput =>
		input({
			account: {
				holdings:
					shares > 0 ? [{ tokenId: A, shares, costUsdc: shares * 0.48 }] : [],
				foreignExposure: [],
				observedAtMs: NOW - 1_000,
			},
		});
	const bidOf = (result: MarketMakerPlan, tokenId: string) =>
		result.quotes.find((quote) => quote.tokenId === tokenId)?.limitPrice ??
		null;

	it("leans by its own step: round(n / skewSharesPerTick) ticks, heavy down and light up", () => {
		const flat = plan(heldA(0), LEAN);
		const leaned = plan(heldA(20), LEAN);
		expect(flat.reason).toBe("quoted");
		expect(bidOf(flat, A)).toBe(0.46);
		expect(bidOf(leaned, A)).toBe(0.42);
		// light leg rises by the lean but never above fair - 1 tick (0.51)
		expect(bidOf(leaned, B)).toBe(0.51);
	});

	it("LEAN_NOT_CAP: below the cap, the cap value never changes a bid", () => {
		// At n = 190, bidA = 0.08 lifts the $1 floor to 13 sh (190 + 13 = 203 > 200).
		for (let n = 0; n <= 185; n += 5) {
			const at200 = plan(heldA(n), { ...LEAN, inventoryCapShares: 200 });
			const at1000 = plan(heldA(n), { ...LEAN, inventoryCapShares: 1_000 });
			expect(at200.quotes).toEqual(at1000.quotes);
		}
	});

	it("MONOTONE: more unmatched shares never raise the heavy bid nor lower the light bid", () => {
		let lastHeavy = Number.POSITIVE_INFINITY;
		let lastLight = Number.NEGATIVE_INFINITY;
		for (let n = 0; n <= 200; n += 5) {
			const result = plan(heldA(n), LEAN);
			const heavy = bidOf(result, A);
			const light = bidOf(result, B);
			if (heavy !== null) {
				expect(heavy).toBeLessThanOrEqual(lastHeavy);
				lastHeavy = heavy;
			}
			expect(light).not.toBeNull();
			expect(light as number).toBeGreaterThanOrEqual(lastLight);
			lastLight = light as number;
		}
	});

	it("a heavy bid leaned below one tick withholds that leg (lean_floor) and keeps the hedge quoted", () => {
		const result = plan(heldA(240), LEAN);
		expect(result).toMatchObject({
			status: "ready",
			reason: "inventory_cap",
			detail: "lean_floor",
		});
		expect(bidOf(result, A)).toBeNull();
		expect(bidOf(result, B)).toBe(0.51);
	});

	it("a leg the hard cap withholds keeps the v1.0.0 detail, not lean_floor", () => {
		const result = plan(heldA(240), { ...LEAN, inventoryCapShares: 200 });
		expect(result).toMatchObject({
			status: "ready",
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(bidOf(result, A)).toBeNull();
	});

	it("absent skewSharesPerTick keeps the v1.0.0 lean round(2n / cap)", () => {
		const { skewSharesPerTick: _omit, ...v100 } = LEAN;
		const result = plan(heldA(20), { ...v100, inventoryCapShares: 40 });
		// round(2 * 20 / 40) = 1 tick
		expect(bidOf(result, A)).toBe(0.45);
	});
});

describe("LEAN_NEUTRAL_AT_R: R + skewSharesPerTick 5 plans exactly as R", () => {
	it("gives identical plans for every unmatched count below R's cap", async () => {
		const { MARKET_MAKER_REFERENCE_CONFIG } = await import(
			"@/features/algorithms/market-maker/presets"
		);
		const R = { ...MARKET_MAKER_REFERENCE_CONFIG, cancelP95Ms: 5_000 };
		for (const shares of [0, 1, 2.5, 3, 5, 7.5, 8, 9, 9.99]) {
			for (const heavy of [A, B]) {
				const value = input({
					account: {
						holdings:
							shares > 0
								? [{ tokenId: heavy, shares, costUsdc: shares * 0.5 }]
								: [],
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
					},
				});
				expect(plan(value, { ...R, skewSharesPerTick: 5 })).toEqual(
					plan(value, R),
				);
			}
		}
	});
});

describe("v0 optional odds band (task.1791071261) and stripped RN1-core engineVersion v2 (task.1791071262)", () => {
	const V2: MarketMakerConfig = {
		observationSlots: 20,
		lookaheadMs: 3_600_000,
		firstEntryWindowMs: 30_000,
		pairSum: 0.98,
		levels: 1,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 5,
		marketCapUsd: 60,
		realizedLegCap: false,
		engineVersion: "v2",
		minFairPrice: 0.2,
		maxFairPrice: 0.8,
		maxUnhedgedCostUsd: 20,
		maxHedgePairSum: 0.98,
		hedgeCapBasis: "unmatched",
	};

	it("v0 honors explicit minFairPrice/maxFairPrice (extreme_odds) while absent leaves v0 unchanged", () => {
		const lowBook = input({
			tokens: [token(A, "Lakers", 0.14, 0.16), token(B, "Celtics", 0.84, 0.86)],
		});
		const highBook = input({
			tokens: [token(A, "Lakers", 0.84, 0.86), token(B, "Celtics", 0.14, 0.16)],
		});
		const v0Base: MarketMakerConfig = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v0",
			realizedLegCap: true,
		};
		const v0Band: MarketMakerConfig = {
			...v0Base,
			minFairPrice: 0.2,
			maxFairPrice: 0.8,
		};
		expect(plan(lowBook, v0Base).reason).toBe("quoted");
		expect(plan(highBook, v0Base).reason).toBe("quoted");
		expect(plan(lowBook, v0Band)).toMatchObject({
			status: "no_action",
			reason: "extreme_odds",
			detail: "fair_outside_band",
			quotes: [],
		});
		expect(plan(highBook, v0Band)).toMatchObject({
			status: "no_action",
			reason: "extreme_odds",
			detail: "fair_outside_band",
			quotes: [],
		});
		const midBook = input({
			tokens: [token(A, "Lakers", 0.49, 0.51), token(B, "Celtics", 0.49, 0.51)],
		});
		expect(plan(midBook, v0Band)).toEqual(plan(midBook, v0Base));
		// Exact inclusive boundaries (0.20 and 0.80) quote under v0.
		for (const [bidA, askA, bidB, askB] of [
			[0.19, 0.21, 0.79, 0.81],
			[0.79, 0.81, 0.19, 0.21],
		] as const) {
			expect(
				plan(
					input({
						tokens: [
							token(A, "Lakers", bidA, askA),
							token(B, "Celtics", bidB, askB),
						],
					}),
					v0Band,
				).reason,
			).toBe("quoted");
		}
		// Single-sided bounds enforce only the supplied edge.
		expect(plan(lowBook, { ...v0Base, minFairPrice: 0.2 }).reason).toBe(
			"extreme_odds",
		);
		expect(plan(highBook, { ...v0Base, minFairPrice: 0.2 }).reason).toBe(
			"quoted",
		);
		expect(plan(highBook, { ...v0Base, maxFairPrice: 0.8 }).reason).toBe(
			"extreme_odds",
		);
		expect(plan(lowBook, { ...v0Base, maxFairPrice: 0.8 }).reason).toBe(
			"quoted",
		);
		// Inverted/equal bounds block as invalid_input.
		for (const badBand of [
			{ minFairPrice: 0.8, maxFairPrice: 0.2 },
			{ minFairPrice: 0.5, maxFairPrice: 0.5 },
		]) {
			expect(plan(midBook, { ...v0Base, ...badBand })).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				detail: "config",
			});
		}
	});

	it("v2 prices directly from v2LegBidTicks without smoothed fair, latency offset, skew, or filled-leg pause", () => {
		const snap = input({
			tokens: [
				{
					...token(A, "Lakers", 0.49, 0.51),
					bookHistory: [
						{ bestBid: 0.4, bestAsk: 0.42, observedAtMs: NOW - 3_000 },
						{ bestBid: 0.4, bestAsk: 0.42, observedAtMs: NOW - 2_000 },
						{ bestBid: 0.6, bestAsk: 0.62, observedAtMs: NOW - 1_000 },
					],
				},
				token(B, "Celtics", 0.49, 0.51),
			],
			account: {
				holdings: [],
				foreignExposure: [],
				observedAtMs: NOW - 500,
				lastFillAtByToken: { [A]: NOW - 1_000 },
			},
		});
		const out = plan(snap, V2);
		expect(out.status).toBe("ready");
		expect(out.reason).toBe("quoted");
		expect(out.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares])).toEqual([
			[A, 0.49, 5],
			[B, 0.49, 5],
		]);
		expect(out.takes).toEqual([]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: snap.tokens,
					ownOrders: out.quotes.map((q, i) =>
						order(`v2-${i}`, q.tokenId, q.limitPrice),
					),
				},
				V2,
			),
		).toEqual([]);
	});

	it("v2 enforces [0.20, 0.80] odds band, hard inventoryCapShares (no 2x inflation), and FIFO unmatched hedge cap", () => {
		const outBand = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.14, 0.16),
					token(B, "Celtics", 0.84, 0.86),
				],
			}),
			V2,
		);
		expect(outBand).toMatchObject({
			reason: "extreme_odds",
			detail: "fair_outside_band",
			quotes: [],
		});

		// Heavy A holds 5 matched @ 0.45 + 5 unmatched @ 0.55 (whole VWAP 0.50, newest unmatched lot 0.55).
		// With maxHedgePairSum 0.98 and hedgeCapBasis "unmatched", light B caps at 0.98 - 0.55 = 0.43 (not 0.48),
		// and heavy A is strictly withheld because unmatched (5) + size (5) > cap (5).
		const capSnap = input({
			tokens: [token(A, "Lakers", 0.49, 0.51), token(B, "Celtics", 0.49, 0.51)],
			account: {
				holdings: [
					{
						tokenId: A,
						shares: 10,
						costUsdc: 5,
						lots: [
							{ shares: 5, costUsdc: 2.25 },
							{ shares: 5, costUsdc: 2.75 },
						],
					},
					{ tokenId: B, shares: 5, costUsdc: 2.25 },
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
		});
		const out = plan(capSnap, V2);
		expect(out).toMatchObject({
			status: "ready",
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(out.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares])).toEqual([
			[B, 0.43, 5],
		]);
		expect(out.diagnostics.hedgeCapBound).toBe(true);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: capSnap.tokens,
					account: capSnap.account,
					ownOrders: out.quotes.map((q, i) =>
						order(`v2-hedge-${i}`, q.tokenId, q.limitPrice),
					),
				},
				V2,
			),
		).toEqual([]);
	});

	it("v2 enforces maxUnhedgedCostUsd and hedging-exempt 2x marketCapUsd ceiling", () => {
		// Flat market with maxUnhedgedCostUsd = 2: 5 shares @ 0.49 = $2.45 > $2.00 refuses max_unhedged_cost.
		const unhedgedRefusal = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
			}),
			{ ...V2, maxUnhedgedCostUsd: 2 },
		);
		expect(unhedgedRefusal).toMatchObject({
			status: "no_action",
			reason: "market_cap",
			detail: "max_unhedged_cost",
		});

		// Heavy A holds 5 sh @ $2.50 with inventoryCapShares=20 (so inventory cap does NOT fire).
		// Against marketCapUsd=4.5: held + both bids = $7.40 > $4.50 triggers market_cap_hedge_only,
		// withholding heavy A while light B ($2.50 + $2.45 = $4.95 > $4.50, <= $9.00) still quotes.
		const hedgeExempt = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.5 }],
					foreignExposure: [],
					observedAtMs: NOW - 500,
				},
			}),
			{
				...V2,
				inventoryCapShares: 20,
				marketCapUsd: 4.5,
				maxHedgePairSum: undefined,
				hedgeCapBasis: undefined,
			},
		);
		expect(hedgeExempt.quotes.map((q) => q.tokenId)).toEqual([B]);
		expect(hedgeExempt.diagnostics.withheldTokenId).toBe(A);
		expect(hedgeExempt).toMatchObject({
			status: "ready",
			reason: "inventory_cap",
			detail: "market_cap_hedge_only",
		});
	});

	it("v2 rejects the 6 remaining purged v1 knobs and accepts minHalfSpreadCents and postScorePauseMs", async () => {
		const { MarketMakerConfigSchema } = await import(
			"@/features/algorithms/market-maker/definition"
		);
		expect(MarketMakerConfigSchema.safeParse(V2).success).toBe(true);
		expect(
			MarketMakerConfigSchema.safeParse({ ...V2, minHalfSpreadCents: 2 })
				.success,
		).toBe(true);
		expect(
			MarketMakerConfigSchema.safeParse({ ...V2, postScorePauseMs: 10_000 })
				.success,
		).toBe(true);
		const purgedCases: readonly Partial<MarketMakerConfig>[] = [
			{ cancelP95Ms: 93 },
			{ filledLegPauseMs: 30_000 },
			{ requoteTicks: 2 },
			{ velocityPauseCents: 3 },
			{ skewSharesPerTick: 5 },
			{ takerHedgeBandShares: 5 },
			{ maxHedgePairSum: 0.98, hedgeCapBasis: undefined },
			{ postScorePauseMs: -1 },
			{ postScorePauseMs: 60_001 },
			{ postScorePauseMs: 1_500.5 },
		];
		for (const extra of purgedCases) {
			const bad = { ...V2, ...extra };
			expect(MarketMakerConfigSchema.safeParse(bad).success).toBe(false);
			expect(plan(input(), bad)).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				detail: "config",
			});
		}
		expect(plan(input(), V2)).toEqual(plan(input(), V2));
	});

	it("v2LegBidTicks prices both legs symmetrically at scale=100 and scale=1000 with optional minHalfSpreadCents (bug.5337)", () => {
		// scale=100, pairSum=0.96 -> 2c symmetric buffer (0.48/0.48)
		expect(
			v2LegBidTicks({ bid: 49, ask: 51 }, { bid: 49, ask: 51 }, 100, {
				pairSum: 0.96,
				maxSpreadCents: 10,
			}),
		).toEqual({
			fairATicks: 50,
			fairSource: "mid_a",
			bidTicks: [48, 48],
		});
		// scale=1000, pairSum=0.96 -> 20 ticks = 2c symmetric buffer (0.480/0.480)
		expect(
			v2LegBidTicks({ bid: 499, ask: 501 }, { bid: 499, ask: 501 }, 1000, {
				pairSum: 0.96,
				maxSpreadCents: 10,
			}),
		).toEqual({
			fairATicks: 500,
			fairSource: "mid_a",
			bidTicks: [480, 480],
		});
		// scale=1000, pairSum=0.98 -> 10 ticks = 1c symmetric (0.490/0.490, eliminating 0.499/0.481 asymmetry!)
		expect(
			v2LegBidTicks({ bid: 499, ask: 501 }, { bid: 499, ask: 501 }, 1000, {
				pairSum: 0.98,
				maxSpreadCents: 10,
			}),
		).toEqual({
			fairATicks: 500,
			fairSource: "mid_a",
			bidTicks: [490, 490],
		});
		// scale=1000, pairSum=0.98 + minHalfSpreadCents=2 -> 0.480/0.480 (sum=0.960 <= 0.980)
		expect(
			v2LegBidTicks({ bid: 499, ask: 501 }, { bid: 499, ask: 501 }, 1000, {
				pairSum: 0.98,
				maxSpreadCents: 10,
				minHalfSpreadCents: 2,
			}),
		).toEqual({
			fairATicks: 500,
			fairSource: "mid_a",
			bidTicks: [480, 480],
		});
		// Half-tick mid on complement_b at scale=1000 stays symmetric and <= pairSum (11c wide -> no clamp).
		const compHalf = v2LegBidTicks(
			{ bid: 495, ask: 605 }, // 11c wide -> falls back to complement_b
			{ bid: 499, ask: 500 }, // midB = 499.5 -> midA = 500.5
			1000,
			{ pairSum: 0.98, maxSpreadCents: 10 },
		);
		expect(compHalf).toEqual({
			fairATicks: 500.5,
			fairSource: "complement_b",
			bidTicks: [490, 489],
		});
		// Wide/asymmetric books clamp each leg to top.bid (bug.5340).
		expect(
			v2LegBidTicks(
				{ bid: 300, ask: 500 }, // 20c wide -> complement_b, raw 490 clamped to 300
				{ bid: 499, ask: 500 },
				1000,
				{ pairSum: 0.98, maxSpreadCents: 10 },
			),
		).toEqual({
			fairATicks: 500.5,
			fairSource: "complement_b",
			bidTicks: [300, 489],
		});
		// Pass #4/#5 egy1 sub-cent book: raw [776, 203] / [766, 193] clamp to [761, 188].
		expect(
			v2LegBidTicks({ bid: 761, ask: 812 }, { bid: 188, ask: 239 }, 1000, {
				pairSum: 0.98,
				maxSpreadCents: 10,
			})?.bidTicks,
		).toEqual([761, 188]);
		expect(
			v2LegBidTicks({ bid: 761, ask: 812 }, { bid: 188, ask: 239 }, 1000, {
				pairSum: 0.98,
				maxSpreadCents: 10,
				minHalfSpreadCents: 2,
			})?.bidTicks,
		).toEqual([761, 188]);
		// scale=100 wide and asymmetric books clamp each leg to top.bid.
		expect(
			v2LegBidTicks({ bid: 47, ask: 52 }, { bid: 48, ask: 53 }, 100, {
				pairSum: 0.98,
				maxSpreadCents: 10,
			})?.bidTicks,
		).toEqual([47, 48]);
		expect(
			v2LegBidTicks({ bid: 30, ask: 50 }, { bid: 49, ask: 51 }, 100, {
				pairSum: 0.98,
				maxSpreadCents: 10,
			})?.bidTicks,
		).toEqual([30, 49]);
		// scale=1000 pairSum=0.99 without vs with minHalfSpreadCents=1
		expect(
			v2LegBidTicks({ bid: 499, ask: 501 }, { bid: 499, ask: 501 }, 1000, {
				pairSum: 0.99,
				maxSpreadCents: 10,
			})?.bidTicks,
		).toEqual([495, 495]);
		expect(
			v2LegBidTicks({ bid: 499, ask: 501 }, { bid: 499, ask: 501 }, 1000, {
				pairSum: 0.99,
				maxSpreadCents: 10,
				minHalfSpreadCents: 1,
			})?.bidTicks,
		).toEqual([490, 490]);

		// End-to-end SAME_RULE_NO_CHURN at scale=1000 with minHalfSpreadCents=2 and stale-bid detection.
		const subCentTokens = complementary(499, 501, 1000);
		const v2Wide: MarketMakerConfig = {
			...V2,
			pairSum: 0.98,
			minHalfSpreadCents: 2,
		};
		const widePlan = plan(input({ tokens: subCentTokens }), v2Wide);
		expect(widePlan.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.48],
			[B, 0.48],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: subCentTokens,
					ownOrders: widePlan.quotes.map((q, i) =>
						order(`v2w-${i}`, q.tokenId, q.limitPrice),
					),
				},
				v2Wide,
			),
		).toEqual([]);
		// A resting bid at 0.481 (1 tick above v2LegBidTicks' 0.480) fires stale_bid immediately.
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: subCentTokens,
					ownOrders: [order("v2w-stale", A, 0.481)],
				},
				v2Wide,
			),
		).toEqual([
			{ orderId: "v2w-stale", tokenId: A, level: 0, reason: "stale_bid" },
		]);
		// v0 legBidTicks parity remains unchanged on scale=1000.
		const v0SubCent = plan(input({ tokens: subCentTokens }), {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v0",
			pairSum: 0.98,
		});
		expect(v0SubCent.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.499],
			[B, 0.481],
		]);
	});

	it("v2 top.bid clamp preserves SAME_RULE_NO_CHURN on scale=100 and scale=1000 (bug.5340)", () => {
		const wideCentTokens = [
			token(A, "Lakers", 0.47, 0.52, 0.01),
			token(B, "Celtics", 0.48, 0.53, 0.01),
		];
		const centPlan = plan(input({ tokens: wideCentTokens }), V2);
		expect(centPlan.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.47],
			[B, 0.48],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: wideCentTokens,
					ownOrders: centPlan.quotes.map((q, i) =>
						order(`v2c-${i}`, q.tokenId, q.limitPrice),
					),
				},
				V2,
			),
		).toEqual([]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: wideCentTokens,
					ownOrders: [order("v2c-a", A, 0.48), order("v2c-b", B, 0.49)],
				},
				V2,
			),
		).toEqual([
			{ orderId: "v2c-a", tokenId: A, level: 0, reason: "stale_bid" },
			{ orderId: "v2c-b", tokenId: B, level: 0, reason: "stale_bid" },
		]);

		const egy1Tokens = [
			token(A, "Lakers", 0.761, 0.812, 0.001),
			token(B, "Celtics", 0.188, 0.239, 0.001),
		];
		// B @ 0.188 bumps common size to 6 sh ($1 min notional), so raise inventoryCapShares above 6.
		const egy1Cfg: MarketMakerConfig = { ...V2, inventoryCapShares: 10 };
		const subPlan = plan(input({ tokens: egy1Tokens }), egy1Cfg);
		expect(subPlan.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.761],
			[B, 0.188],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: egy1Tokens,
					ownOrders: subPlan.quotes.map((q, i) =>
						order(`v2s-${i}`, q.tokenId, q.limitPrice),
					),
				},
				egy1Cfg,
			),
		).toEqual([]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: egy1Tokens,
					ownOrders: [order("v2s-a", A, 0.776), order("v2s-b", B, 0.203)],
				},
				egy1Cfg,
			),
		).toEqual([
			{ orderId: "v2s-a", tokenId: A, level: 0, reason: "stale_bid" },
			{ orderId: "v2s-b", tokenId: B, level: 0, reason: "stale_bid" },
		]);
	});

	it("v2LegBidTicks unlocks RN1 at_bb quoting with 0.5-tick floor on scale=100 and scale=1000 incl. complement_b (task.1791071297)", () => {
		// scale=100 pairSum=0.99 on 1c book -> exact at_bb [50, 49] (sum=99 <= 99, < ask).
		expect(
			v2LegBidTicks({ bid: 50, ask: 51 }, { bid: 49, ask: 50 }, 100, {
				pairSum: 0.99,
				maxSpreadCents: 10,
			}),
		).toEqual({
			fairATicks: 50.5,
			fairSource: "mid_a",
			bidTicks: [50, 49],
		});
		// scale=100 pairSum=0.98 with minHalfSpreadCents=1 stays [49, 48].
		expect(
			v2LegBidTicks({ bid: 50, ask: 51 }, { bid: 49, ask: 50 }, 100, {
				pairSum: 0.98,
				maxSpreadCents: 10,
				minHalfSpreadCents: 1,
			})?.bidTicks,
		).toEqual([49, 48]);
		// scale=100 complement_b fallback with pairSum=0.99.
		expect(
			v2LegBidTicks({ bid: 50, ask: 70 }, { bid: 49, ask: 50 }, 100, {
				pairSum: 0.99,
				maxSpreadCents: 10,
			}),
		).toEqual({
			fairATicks: 50.5,
			fairSource: "complement_b",
			bidTicks: [50, 49],
		});
		// scale=1000 pairSum=1.00 on 1-tick book -> [499, 500]; pairSum=0.99 stays [495, 495].
		expect(
			v2LegBidTicks({ bid: 499, ask: 500 }, { bid: 500, ask: 501 }, 1000, {
				pairSum: 1,
				maxSpreadCents: 10,
			})?.bidTicks,
		).toEqual([499, 500]);
		expect(
			v2LegBidTicks({ bid: 499, ask: 501 }, { bid: 499, ask: 501 }, 1000, {
				pairSum: 0.99,
				maxSpreadCents: 10,
			})?.bidTicks,
		).toEqual([495, 495]);
		// scale=1000 complement_b fallback with pairSum=1.00.
		expect(
			v2LegBidTicks({ bid: 490, ask: 610 }, { bid: 500, ask: 501 }, 1000, {
				pairSum: 1,
				maxSpreadCents: 10,
			}),
		).toEqual({
			fairATicks: 499.5,
			fairSource: "complement_b",
			bidTicks: [490, 500],
		});
		// Flat SAME_RULE_NO_CHURN at both scale=100 (0.99) and scale=1000 (1.00).
		const flat100 = [
			token(A, "Lakers", 0.5, 0.51, 0.01),
			token(B, "Celtics", 0.49, 0.5, 0.01),
		];
		const v2Ps99: MarketMakerConfig = { ...V2, pairSum: 0.99 };
		const flat100Plan = plan(input({ tokens: flat100 }), v2Ps99);
		expect(flat100Plan.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.5],
			[B, 0.49],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: flat100,
					ownOrders: flat100Plan.quotes.map((q, i) =>
						order(`f100-${i}`, q.tokenId, q.limitPrice),
					),
				},
				v2Ps99,
			),
		).toEqual([]);
		const flat1000 = [
			token(A, "Lakers", 0.499, 0.5, 0.001),
			token(B, "Celtics", 0.5, 0.501, 0.001),
		];
		const v2Ps100: MarketMakerConfig = { ...V2, pairSum: 1 };
		const flat1000Plan = plan(input({ tokens: flat1000 }), v2Ps100);
		expect(flat1000Plan.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.499],
			[B, 0.5],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: flat1000,
					ownOrders: flat1000Plan.quotes.map((q, i) =>
						order(`f1000-${i}`, q.tokenId, q.limitPrice),
					),
				},
				v2Ps100,
			),
		).toEqual([]);
		// Drop top.bid 1 tick -> stale_bid immediately.
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: [
						token(A, "Lakers", 0.498, 0.5, 0.001),
						token(B, "Celtics", 0.5, 0.501, 0.001),
					],
					ownOrders: [order("f1000-drop", A, 0.499)],
				},
				v2Ps100,
			),
		).toEqual([
			{ orderId: "f1000-drop", tokenId: A, level: 0, reason: "stale_bid" },
		]);
	});

	it("v2 steps up the light hedge leg to top.bid up to hedgeCapTicks with 2-pass cap safety and SAME_RULE_NO_CHURN (task.1791071297)", () => {
		const heavyA = (
			shares: number,
			price: number,
			withLots = true,
		): MarketMakerInput["account"] => ({
			holdings: [
				{
					tokenId: A,
					shares,
					costUsdc: shares * price,
					...(withLots ? { lots: [{ shares, costUsdc: shares * price }] } : {}),
				},
			],
			foreignExposure: [],
			observedAtMs: NOW - 500,
		});
		const heavyB = (
			shares: number,
			price: number,
		): MarketMakerInput["account"] => ({
			holdings: [
				{
					tokenId: B,
					shares,
					costUsdc: shares * price,
					lots: [{ shares, costUsdc: shares * price }],
				},
			],
			foreignExposure: [],
			observedAtMs: NOW - 500,
		});

		// Both minHalfSpreadCents=1 and minHalfSpreadCents=2 step light B up to topB.bid (0.49), locking 0.98.
		const book100 = [
			token(A, "Lakers", 0.5, 0.51, 0.01),
			token(B, "Celtics", 0.49, 0.5, 0.01),
		];
		for (const minHalfSpreadCents of [1, 2] as const) {
			const cfg: MarketMakerConfig = {
				...V2,
				pairSum: 0.98,
				minHalfSpreadCents,
			};
			const acct = heavyA(5, 0.49);
			const out = plan(input({ tokens: book100, account: acct }), cfg);
			expect(out.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
				[B, 0.49],
			]);
			expect(out.diagnostics.hedgeCapBound).toBeUndefined();
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: book100,
						account: acct,
						ownOrders: [order("h-ok", B, 0.49)],
					},
					cfg,
				),
			).toEqual([]);
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: [
							token(A, "Lakers", 0.5, 0.51, 0.01),
							token(B, "Celtics", 0.48, 0.5, 0.01),
						],
						account: acct,
						ownOrders: [order("h-drop", B, 0.49)],
					},
					cfg,
				),
			).toEqual([
				{ orderId: "h-drop", tokenId: B, level: 0, reason: "stale_bid" },
			]);
		}

		// Favorable move: light B joins topB.bid (0.47), never above topB.bid.
		const favBook = [
			token(A, "Lakers", 0.52, 0.53, 0.01),
			token(B, "Celtics", 0.47, 0.48, 0.01),
		];
		expect(
			plan(input({ tokens: favBook, account: heavyA(5, 0.49) }), {
				...V2,
				minHalfSpreadCents: 2,
			}).quotes.map((q) => [q.tokenId, q.limitPrice]),
		).toEqual([[B, 0.47]]);

		// Adverse move: light B caps at hedgeCapTicks (0.49) with hedgeCapBound=true.
		const advBook = [
			token(A, "Lakers", 0.46, 0.47, 0.01),
			token(B, "Celtics", 0.53, 0.54, 0.01),
		];
		const advOut = plan(
			input({ tokens: advBook, account: heavyA(5, 0.49) }),
			V2,
		);
		expect(advOut.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[B, 0.49],
		]);
		expect(advOut.diagnostics.hedgeCapBound).toBe(true);

		// hedgeCapTicks < 1 refuses pair_too_dear.
		expect(
			plan(input({ tokens: book100, account: heavyA(5, 0.99) }), V2),
		).toMatchObject({ status: "no_action", reason: "pair_too_dear" });

		// Fail-safe: missing lots (hedgeLotsUnknown) does NOT step up above v2LegBidTicks (0.48).
		const noLots = plan(
			input({ tokens: book100, account: heavyA(5, 0.49, false) }),
			V2,
		);
		expect(noLots.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[B, 0.48],
		]);
		expect(noLots.diagnostics.hedgeLotsUnknown).toBe(true);

		// flatForLotCap (1e-6 dust) does NOT step up above v2LegBidTicks.
		const dustAcct: MarketMakerInput["account"] = {
			holdings: [
				{
					tokenId: A,
					shares: 5,
					costUsdc: 2.45,
					lots: [{ shares: 5, costUsdc: 2.45 }],
				},
				{
					tokenId: B,
					shares: 4.999999,
					costUsdc: 2.45,
					lots: [{ shares: 4.999999, costUsdc: 2.45 }],
				},
			],
			foreignExposure: [],
			observedAtMs: NOW - 500,
		};
		expect(
			plan(input({ tokens: book100, account: dustAcct }), {
				...V2,
				minHalfSpreadCents: 2,
			}).quotes.map((q) => [q.tokenId, q.limitPrice]),
		).toEqual([
			[A, 0.48],
			[B, 0.47],
		]);

		// maxHedgePairSum unset (hedgeCapTicks === null) does NOT step up above v2LegBidTicks.
		expect(
			plan(input({ tokens: book100, account: heavyA(5, 0.49) }), {
				...V2,
				minHalfSpreadCents: 2,
				maxHedgePairSum: undefined,
				hedgeCapBasis: undefined,
			}).quotes.map((q) => [q.tokenId, q.limitPrice]),
		).toEqual([[B, 0.47]]);

		// !heavyWithheld (cap=10, size=5, 5 unmatched): light B steps up only within pairSumTicks - heavyBid.
		const openCfg: MarketMakerConfig = {
			...V2,
			inventoryCapShares: 10,
			pairSum: 0.98,
			minHalfSpreadCents: 2,
		};
		expect(
			plan(
				input({ tokens: book100, account: heavyA(5, 0.49) }),
				openCfg,
			).quotes.map((q) => [q.tokenId, q.limitPrice]),
		).toEqual([
			[A, 0.48],
			[B, 0.49],
		]);

		// Bug #1 regression (2-pass inventoryCapShares safety): cap=9, size=5, unmatched A=3 @ 0.83
		// lowers light B to 0.15 -> commonOrderSizeFor rises 5 -> 7 -> 3 + 7 = 10 > 9, so heavy A MUST be withheld!
		for (const [label, tokens, expectedCap] of [
			["scale=100", book100, 0.15],
			[
				"scale=1000",
				[
					token(A, "Lakers", 0.5, 0.51, 0.001),
					token(B, "Celtics", 0.49, 0.5, 0.001),
				],
				0.15,
			],
		] as const) {
			const regOut = plan(input({ tokens, account: heavyA(3, 0.83) }), {
				...V2,
				inventoryCapShares: 9,
				sizeShares: 5,
				pairSum: 0.98,
				maxHedgePairSum: 0.98,
				hedgeCapBasis: "unmatched",
			});
			expect(
				regOut.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
				label,
			).toEqual([[B, expectedCap, 7]]);
			expect(regOut.diagnostics.withheldTokenId, label).toBe(A);
			expect(regOut.diagnostics.hedgeCapBound, label).toBe(true);
		}

		// Symmetric heavyIdx === 1 (B heavy, A light) at scale=1000 ({500,501}/{499,500} & {761,812}/{188,239}).
		const subBook = [
			token(A, "Lakers", 0.5, 0.501, 0.001),
			token(B, "Celtics", 0.499, 0.5, 0.001),
		];
		const subAcct = heavyB(5, 0.48);
		const subCfg: MarketMakerConfig = {
			...V2,
			pairSum: 0.98,
			minHalfSpreadCents: 2,
		};
		const subOut = plan(input({ tokens: subBook, account: subAcct }), subCfg);
		expect(subOut.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.5],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: subBook,
					account: subAcct,
					ownOrders: [order("s-ok", A, 0.5)],
				},
				subCfg,
			),
		).toEqual([]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: [
						token(A, "Lakers", 0.499, 0.501, 0.001),
						token(B, "Celtics", 0.499, 0.5, 0.001),
					],
					account: subAcct,
					ownOrders: [order("s-drop", A, 0.5)],
				},
				subCfg,
			),
		).toEqual([
			{ orderId: "s-drop", tokenId: A, level: 0, reason: "stale_bid" },
		]);
	});

	it("maxUnhedgedCostUsd uses unmatchedHeavyBasis when hedgeCapBasis is unmatched, with VWAP fallback and ABSENT_IS_OLD (bug.5340)", () => {
		// Heavy A holds 5 paired @ 0.30 + 3 unmatched @ 0.70 + 4 newest unmatched @ 0.50 (12 sh, cost $5.60).
		// Whole-token VWAP = 5.60/12 ($0.4667) -> 7 * VWAP + $2.45 = $5.72 <= $6.00 (would allow A).
		// Newest-lot-only = 7 * 0.50 + $2.45 = $5.95 <= $6.00 (would also allow A).
		// unmatchedHeavyBasis max lot price in newest 7 unmatched shares = $0.70 -> 7 * 0.70 + $2.45 = $7.35 > $6.00 (withholds A).
		const cases = [
			{
				label: "scale=100",
				tokens: complementary(49, 51, 100),
				expectedBPrice: 0.28,
			},
			{
				label: "scale=1000",
				tokens: complementary(499, 501, 1000),
				expectedBPrice: 0.28,
			},
		] as const;

		for (const { label, tokens, expectedBPrice } of cases) {
			const cfg: MarketMakerConfig = {
				...V2,
				inventoryCapShares: 20,
				maxUnhedgedCostUsd: 6,
				maxHedgePairSum: 0.98,
				hedgeCapBasis: "unmatched",
			};
			const lotOut = plan(
				input({
					tokens,
					account: {
						holdings: [
							{
								tokenId: A,
								shares: 12,
								costUsdc: 5.6,
								lots: [
									{ shares: 5, costUsdc: 1.5 },
									{ shares: 3, costUsdc: 2.1 },
									{ shares: 4, costUsdc: 2.0 },
								],
							},
							{ tokenId: B, shares: 5, costUsdc: 2.0 },
						],
						foreignExposure: [],
						observedAtMs: NOW - 500,
					},
				}),
				cfg,
			);
			expect(lotOut, label).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "max_unhedged_cost",
			});
			expect(
				lotOut.quotes.map((q) => [q.tokenId, q.limitPrice]),
				label,
			).toEqual([[B, expectedBPrice]]);
			expect(lotOut.diagnostics.withheldTokenId, label).toBe(A);
			expect(lotOut.diagnostics.hedgeCapBound, label).toBe(true);

			// Missing lots fall back to whole-token VWAP ($5.72 <= $6.00 -> both legs quote).
			const missingLotsOut = plan(
				input({
					tokens,
					account: {
						holdings: [
							{ tokenId: A, shares: 12, costUsdc: 5.6 },
							{ tokenId: B, shares: 5, costUsdc: 2.0 },
						],
						foreignExposure: [],
						observedAtMs: NOW - 500,
					},
				}),
				cfg,
			);
			expect(
				missingLotsOut.quotes.map((q) => q.tokenId),
				`${label} missing lots`,
			).toEqual([A, B]);
			expect(missingLotsOut.diagnostics.hedgeLotsUnknown, label).toBe(true);

			// Inconsistent lots (sum 10 != 12) fall back to whole-token VWAP.
			const badLotsOut = plan(
				input({
					tokens,
					account: {
						holdings: [
							{
								tokenId: A,
								shares: 12,
								costUsdc: 5.6,
								lots: [
									{ shares: 5, costUsdc: 1.5 },
									{ shares: 5, costUsdc: 3.5 },
								],
							},
							{ tokenId: B, shares: 5, costUsdc: 2.0 },
						],
						foreignExposure: [],
						observedAtMs: NOW - 500,
					},
				}),
				cfg,
			);
			expect(
				badLotsOut.quotes.map((q) => q.tokenId),
				`${label} inconsistent lots`,
			).toEqual([A, B]);
			expect(badLotsOut.diagnostics.hedgeLotsUnknown, label).toBe(true);

			// ABSENT_IS_OLD: hedgeCapBasis unset keeps whole-token VWAP even when lots exist.
			const absentCfg: MarketMakerConfig = {
				...V2,
				inventoryCapShares: 20,
				maxUnhedgedCostUsd: 6,
				maxHedgePairSum: undefined,
				hedgeCapBasis: undefined,
			};
			const absentOut = plan(
				input({
					tokens,
					account: {
						holdings: [
							{
								tokenId: A,
								shares: 12,
								costUsdc: 5.6,
								lots: [
									{ shares: 5, costUsdc: 1.5 },
									{ shares: 3, costUsdc: 2.1 },
									{ shares: 4, costUsdc: 2.0 },
								],
							},
							{ tokenId: B, shares: 5, costUsdc: 2.0 },
						],
						foreignExposure: [],
						observedAtMs: NOW - 500,
					},
				}),
				absentCfg,
			);
			expect(
				absentOut.quotes.map((q) => q.tokenId),
				`${label} hedgeCapBasis unset`,
			).toEqual([A, B]);
		}
	});

	it("v1 closes the 0.9c scale=1000 staleness drift gap and preserves SAME_RULE_NO_CHURN for flat and skewed orders (bug.5337)", () => {
		expect(minV1FairOffsetTicks(10)).toBe(1);
		expect(minV1FairOffsetTicks(100)).toBe(1);
		expect(minV1FairOffsetTicks(250)).toBe(2);
		expect(minV1FairOffsetTicks(1000)).toBe(10);

		// At scale=1000, fair=0.500: bid 0.491 (0.9c below) is stale; bid 0.490 (1.0c below) holds.
		expect(isV1BidStale(0.5, 0.491, 491, 505, 1000)).toBe(true);
		expect(isV1BidStale(0.5, 0.49, 490, 505, 1000)).toBe(false);

		const subCentTokens = complementary(499, 501, 1000);
		const v1Sub: MarketMakerConfig = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v1",
			realizedLegCap: false,
			cancelP95Ms: 93, // h=1c = 10 ticks at scale=1000
			inventoryCapShares: 10,
		};
		// Flat SAME_RULE_NO_CHURN
		const flatPlan = plan(input({ tokens: subCentTokens }), v1Sub);
		expect(flatPlan.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.49],
			[B, 0.49],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: subCentTokens,
					ownOrders: flatPlan.quotes.map((q, i) =>
						order(`v1f-${i}`, q.tokenId, q.limitPrice),
					),
				},
				v1Sub,
			),
		).toEqual([]);
		// Resting bid at 0.491 (0.9c below fair 0.500) fires stale_bid on scale=1000.
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: subCentTokens,
					ownOrders: [order("v1f-drift", A, 0.491)],
				},
				v1Sub,
			),
		).toEqual([
			{ orderId: "v1f-drift", tokenId: A, level: 0, reason: "stale_bid" },
		]);

		// Skewed light leg at scale=1000 (n=5, cap=10 -> skew=1 tick, and extreme skewSharesPerTick -> lean=10 ticks)
		// must clamp light bid to <= fair - 1c (0.490) so staleOwnedBids returns [].
		const heavyAccount = {
			holdings: [{ tokenId: A, shares: 5, costUsdc: 2.45 }],
			foreignExposure: [],
			observedAtMs: NOW - 500,
		};
		for (const skewCfg of [v1Sub, { ...v1Sub, skewSharesPerTick: 0.5 }]) {
			const skewPlan = plan(
				input({ tokens: subCentTokens, account: heavyAccount }),
				skewCfg,
			);
			const lightQuote = skewPlan.quotes.find((q) => q.tokenId === B);
			expect(lightQuote?.limitPrice).toBeLessThanOrEqual(0.49);
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: subCentTokens,
						account: heavyAccount,
						ownOrders: skewPlan.quotes.map((q, i) =>
							order(`v1s-${i}`, q.tokenId, q.limitPrice),
						),
					},
					skewCfg,
				),
			).toEqual([]);
		}
		// scale=100 skewed SAME_RULE_NO_CHURN with h=2c stays byte-identical (light 0.39 vs mid 0.40).
		const centSkewTokens = [
			token(A, "Spurs", 0.58, 0.62),
			token(B, "Celtics", 0.38, 0.42),
		];
		const centSkewPlan = plan(
			input({
				tokens: centSkewTokens,
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.9 }],
					foreignExposure: [],
					observedAtMs: NOW - 500,
				},
			}),
			{ ...v1Sub, cancelP95Ms: 5_000 },
		);
		expect(centSkewPlan.quotes.map((q) => [q.tokenId, q.limitPrice])).toEqual([
			[A, 0.57],
			[B, 0.39],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: centSkewTokens,
					ownOrders: centSkewPlan.quotes.map((q, i) =>
						order(`v1c-${i}`, q.tokenId, q.limitPrice),
					),
				},
				{ ...v1Sub, cancelP95Ms: 5_000 },
			),
		).toEqual([]);
	});

	it("postScorePauseMs cancels resting bids inside window, expires cleanly, and honors precedence (task.1791071265)", () => {
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const resting = [order("o-a", A, 0.47), order("o-b", B, 0.51)];
		const shieldV2: MarketMakerConfig = { ...V2, postScorePauseMs: 10_000 };

		// Absent or 0 disables pause even with fresh scoreChangedAtMs.
		const recentScoreGame = {
			...baseGame,
			score: "10-7",
			scoreChangedAtMs: NOW - 2_000,
		};
		expect(plan(input({ game: recentScoreGame }), V2).reason).toBe("quoted");
		expect(
			plan(input({ game: recentScoreGame }), { ...V2, postScorePauseMs: 0 })
				.reason,
		).toBe("quoted");

		// Initial score without scoreChangedAtMs does not pause.
		expect(
			plan(input({ game: { ...baseGame, score: "10-7" } }), shieldV2).reason,
		).toBe("quoted");

		// Active window cancels every resting order with post_score_pause / score_changed.
		const paused = plan(
			input({ game: recentScoreGame, ownOrders: resting }),
			shieldV2,
		);
		expect(paused).toMatchObject({
			status: "ready",
			reason: "post_score_pause",
			detail: "score_changed",
			quotes: [],
			intents: [],
			takes: [],
		});
		expect(paused.cancels.map((c) => [c.orderId, c.reason])).toEqual([
			["o-a", "post_score_pause"],
			["o-b", "post_score_pause"],
		]);

		// Exact boundary: elapsed === postScorePauseMs resumes quoting.
		expect(
			plan(
				input({
					game: {
						...baseGame,
						score: "10-7",
						scoreChangedAtMs: NOW - 10_000,
					},
				}),
				shieldV2,
			).reason,
		).toBe("quoted");

		// null / NaN / future scoreChangedAtMs do not trigger pause.
		for (const badTs of [null, Number.NaN, NOW + 500]) {
			expect(
				plan(
					input({
						game: { ...baseGame, score: "10-7", scoreChangedAtMs: badTs },
					}),
					shieldV2,
				).reason,
			).toBe("quoted");
		}

		// Precedence: game_over, pre_game, missing_facts, foreign_exposure, and v1 latency_too_slow win.
		expect(
			plan(input({ game: { ...recentScoreGame, ended: true } }), shieldV2)
				.reason,
		).toBe("game_over");
		expect(
			plan(
				input({ game: { ...recentScoreGame, startedAtMs: NOW + 60_000 } }),
				shieldV2,
			).reason,
		).toBe("pre_game");
		expect(
			plan(input({ game: recentScoreGame, account: null }), shieldV2).reason,
		).toBe("missing_facts");
		expect(
			plan(
				input({
					game: recentScoreGame,
					account: {
						holdings: [],
						foreignExposure: [
							{ tokenId: A, algorithmId: "other", kind: "position" },
						],
						observedAtMs: NOW - 1_000,
					},
				}),
				shieldV2,
			).reason,
		).toBe("other_algorithm_position");
		expect(
			plan(input({ game: recentScoreGame }), {
				...DEFAULT_MARKET_MAKER_CONFIG,
				engineVersion: "v1",
				realizedLegCap: false,
				cancelP95Ms: null,
				postScorePauseMs: 10_000,
			}).reason,
		).toBe("latency_too_slow");

		// input-split round-trip keeps score in facts.game and scoreChangedAtMs in runFacts.
		const withScore = input({ game: recentScoreGame });
		const splitA = splitMarketMakerInput(withScore);
		expect(splitA.facts.game?.score).toBe("10-7");
		expect("scoreChangedAtMs" in (splitA.facts.game ?? {})).toBe(false);
		expect(splitA.runFacts.gameScoreChangedAtMs).toBe(NOW - 2_000);
		expect(joinMarketMakerInput(splitA.facts, splitA.runFacts)).toStrictEqual(
			withScore,
		);
		const withOtherTs = input({
			game: { ...baseGame, score: "10-7", scoreChangedAtMs: NOW - 5_000 },
		});
		const splitB = splitMarketMakerInput(withOtherTs);
		expect(splitB.facts).toStrictEqual(splitA.facts);
		const withNullTs = input({
			game: { ...baseGame, score: "10-7", scoreChangedAtMs: null },
		});
		const splitNull = splitMarketMakerInput(withNullTs);
		expect(splitNull.runFacts.gameScoreChangedAtMs).toBeNull();
		expect(
			joinMarketMakerInput(splitNull.facts, splitNull.runFacts),
		).toStrictEqual(withNullTs);
	});

	it("v2 allows risk-reducing light-leg hedges under extreme_odds and inventory_cap_floor at scale=100 and scale=1000 (task.1791071300)", () => {
		const acctWith = (
			heavyToken: string,
			shares: number,
			price: number,
			withLots = true,
			second?: { tokenId: string; shares: number; price: number },
		): MarketMakerInput["account"] => ({
			holdings: [
				{
					tokenId: heavyToken,
					shares,
					costUsdc: shares * price,
					...(withLots ? { lots: [{ shares, costUsdc: shares * price }] } : {}),
				},
				...(second
					? [
							{
								tokenId: second.tokenId,
								shares: second.shares,
								costUsdc: second.shares * second.price,
								lots: [
									{
										shares: second.shares,
										costUsdc: second.shares * second.price,
									},
								],
							},
						]
					: []),
			],
			foreignExposure: [],
			observedAtMs: NOW - 500,
		});
		const mkBook = (
			bidA: number,
			askA: number,
			bidB: number,
			askB: number,
			tick: number,
			extra?: { wideA?: boolean },
		) => [
			token(A, "Lakers", bidA, extra?.wideA ? Math.min(0.99, askA + 0.2) : askA, tick),
			token(B, "Celtics", bidB, askB, tick),
		];
		const baseCfg: MarketMakerConfig = {
			...V2,
			pairSum: 0.98,
			minHalfSpreadCents: 1,
			sizeShares: 5,
			inventoryCapShares: 5,
			maxHedgePairSum: 0.98,
			hedgeCapBasis: "unmatched",
			minFairPrice: 0.2,
			maxFairPrice: 0.8,
			marketCapUsd: 25,
			maxUnhedgedCostUsd: 20,
		};

		for (const tick of [0.01, 0.001] as const) {
			const favBookA = mkBook(0.84, 0.86, 0.14, 0.16, tick);
			const favBookB = mkBook(0.14, 0.16, 0.84, 0.86, tick);
			// 1. Flat inventory still refuses extreme_odds.
			expect(
				plan(input({ tokens: favBookA }), baseCfg),
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});

			// 2a. Favorable extreme_odds with heavyIdx=0 & heavyIdx=1 quotes ONLY light leg @ top.bid, cancels heavy.
			const favHeavyA = plan(
				input({
					tokens: favBookA,
					account: acctWith(A, 5, 0.78),
					ownOrders: [order("old-a", A, 0.84)],
				}),
				baseCfg,
			);
			expect(favHeavyA).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "extreme_odds_hedge_only",
			});
			expect(favHeavyA.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares])).toEqual([
				[B, 0.14, 8],
			]);
			expect(favHeavyA.cancels).toEqual([
				{ orderId: "old-a", tokenId: A, level: 0, reason: "inventory_cap" },
			]);

			const favHeavyB = plan(
				input({
					tokens: favBookB,
					account: acctWith(B, 5, 0.78),
					ownOrders: [order("old-b", B, 0.84)],
				}),
				baseCfg,
			);
			expect(favHeavyB).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "extreme_odds_hedge_only",
			});
			expect(favHeavyB.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares])).toEqual([
				[A, 0.14, 8],
			]);
			expect(favHeavyB.cancels).toEqual([
				{ orderId: "old-b", tokenId: B, level: 0, reason: "inventory_cap" },
			]);

			// 2b. Adverse extreme_odds caps light leg strictly at hedgeCapTicks (0.20), never chasing 0.84 (heavyIdx=0 & 1).
			const advHeavyA = plan(
				input({ tokens: favBookB, account: acctWith(A, 5, 0.78) }),
				baseCfg,
			);
			expect(advHeavyA).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "extreme_odds_hedge_only",
			});
			expect(advHeavyA.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares])).toEqual([
				[B, 0.2, 5],
			]);
			expect(advHeavyA.diagnostics.hedgeCapBound).toBe(true);
			const advHeavyB = plan(
				input({ tokens: favBookA, account: acctWith(B, 5, 0.78) }),
				baseCfg,
			);
			expect(advHeavyB).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "extreme_odds_hedge_only",
			});
			expect(advHeavyB.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares])).toEqual([
				[A, 0.2, 5],
			]);
			expect(advHeavyB.diagnostics.hedgeCapBound).toBe(true);

			// 2c. complement_b fair source under scale=1000.
			if (tick === 0.001) {
				const compBook = mkBook(0.84, 0.99, 0.14, 0.16, tick, { wideA: true });
				const compOut = plan(
					input({ tokens: compBook, account: acctWith(A, 5, 0.78) }),
					baseCfg,
				);
				expect(compOut).toMatchObject({
					status: "ready",
					reason: "inventory_cap",
					detail: "extreme_odds_hedge_only",
				});
				expect(compOut.diagnostics.fairSource).toBe("complement_b");
				expect(compOut.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares])).toEqual([
					[B, 0.14, 8],
				]);
			}

			// 3. Fail-closed under extreme_odds: missing lots, unset maxHedgePairSum, or flatForLotCap dust.
			expect(
				plan(
					input({ tokens: favBookA, account: acctWith(A, 5, 0.78, false) }),
					baseCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});
			expect(
				plan(input({ tokens: favBookA, account: acctWith(A, 5, 0.78) }), {
					...baseCfg,
					maxHedgePairSum: undefined,
					hedgeCapBasis: undefined,
				}),
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});
			expect(
				plan(
					input({
						tokens: favBookA,
						account: acctWith(A, 5, 0.78, true, {
							tokenId: B,
							shares: 4.99995,
							price: 0.2,
						}),
					}),
					baseCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});

			// 4. hedgeCapTicks < 1 refuses pair_too_dear.
			expect(
				plan(
					input({ tokens: favBookA, account: acctWith(A, 5, 0.99) }),
					baseCfg,
				),
			).toMatchObject({ status: "no_action", reason: "pair_too_dear" });

			// 5. v0 and v1 still refuse extreme_odds with unmatched heavy.
			expect(
				plan(input({ tokens: favBookA, account: acctWith(A, 5, 0.78) }), {
					...DEFAULT_MARKET_MAKER_CONFIG,
					engineVersion: "v0",
					pairSum: 0.98,
					sizeShares: 5,
					inventoryCapShares: 5,
					minFairPrice: 0.2,
					maxFairPrice: 0.8,
					marketCapUsd: 25,
				}),
			).toMatchObject({ status: "no_action", reason: "extreme_odds" });
			expect(
				plan(input({ tokens: favBookA, account: acctWith(A, 5, 0.78) }), {
					...baseCfg,
					engineVersion: "v1",
					cancelP95Ms: 100,
				}),
			).toMatchObject({ status: "no_action", reason: "extreme_odds" });

			// 6. inventory_cap_floor hedge-only exemption (in-band fair where applicable, heavyIdx=0 & 1).
			const floorCfg: MarketMakerConfig = {
				...baseCfg,
				minFairPrice: 0.01,
				maxFairPrice: 0.99,
			};
			// u=5, cap=5, bid=0.19 -> size=6, flipped=1 <= 5, 6*0.19=1.14 <= 5 -> ALLOWED (both legs heavy).
			const book19A = mkBook(0.8, 0.81, 0.19, 0.2, tick);
			const book19B = mkBook(0.19, 0.2, 0.8, 0.81, tick);
			expect(
				plan(input({ tokens: book19A, account: acctWith(A, 5, 0.76) }), floorCfg)
					.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
			).toEqual([[B, 0.19, 6]]);
			expect(
				plan(input({ tokens: book19B, account: acctWith(B, 5, 0.76) }), floorCfg)
					.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
			).toEqual([[A, 0.19, 6]]);

			// u=5, cap=5, bid=0.10 -> size=10, flipped=5 <= 5, 10*0.10=1.00 <= 5 -> ALLOWED.
			const book10 = mkBook(0.89, 0.9, 0.1, 0.11, tick);
			expect(
				plan(input({ tokens: book10, account: acctWith(A, 5, 0.8) }), floorCfg)
					.quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
			).toEqual([[B, 0.1, 10]]);

			// u=5, cap=5, bid=0.09 -> size=12, flipped=7 > 5 -> REFUSED.
			const book09 = mkBook(0.9, 0.91, 0.09, 0.1, tick);
			expect(
				plan(input({ tokens: book09, account: acctWith(A, 5, 0.8) }), floorCfg),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});

			// Sub-cent scale=1000 boundary floors: 0.200->5, 0.199->6 (ok), 0.100->10 (ok), 0.099->11 (refused).
			if (tick === 0.001) {
				expect(
					plan(
						input({
							tokens: mkBook(0.799, 0.8, 0.2, 0.201, tick),
							account: acctWith(A, 5, 0.75),
						}),
						floorCfg,
					).quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
				).toEqual([[B, 0.2, 5]]);
				expect(
					plan(
						input({
							tokens: mkBook(0.8, 0.801, 0.199, 0.2, tick),
							account: acctWith(A, 5, 0.75),
						}),
						floorCfg,
					).quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
				).toEqual([[B, 0.199, 6]]);
				expect(
					plan(
						input({
							tokens: mkBook(0.9, 0.901, 0.099, 0.1, tick),
							account: acctWith(A, 5, 0.8),
						}),
						floorCfg,
					),
				).toMatchObject({
					status: "no_action",
					reason: "below_floor",
					detail: "inventory_cap_floor",
				});
			}

			// u=2, cap=5, bid=0.19 -> size=6, flipped=4 > u=2 -> REFUSED.
			expect(
				plan(input({ tokens: book19A, account: acctWith(A, 2, 0.76) }), floorCfg),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});

			// Flat, dust, unknown lots, unset maxHedgePairSum -> REFUSED inventory_cap_floor.
			expect(plan(input({ tokens: book19A }), floorCfg)).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});
			expect(
				plan(
					input({
						tokens: book19A,
						account: acctWith(A, 5, 0.76, true, {
							tokenId: B,
							shares: 4.99995,
							price: 0.2,
						}),
					}),
					floorCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});
			expect(
				plan(
					input({ tokens: book19A, account: acctWith(A, 5, 0.76, false) }),
					floorCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});
			expect(
				plan(input({ tokens: book19A, account: acctWith(A, 5, 0.76) }), {
					...floorCfg,
					maxHedgePairSum: undefined,
					hedgeCapBasis: undefined,
				}),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});

			// CAP_DUST_SHARES boundary (0.05 sh, bug.5344): for size=10, 10 - u <= u + 0.05 <=> u >= 4.975.
			// u=4.999231 and u=4.98 allowed vs u=4.97 refused.
			expect(
				plan(
					input({ tokens: book10, account: acctWith(A, 4.999231, 0.8) }),
					floorCfg,
				).quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
			).toEqual([[B, 0.1, 10]]);
			expect(
				plan(
					input({ tokens: book10, account: acctWith(A, 4.98, 0.8) }),
					floorCfg,
				).quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
			).toEqual([[B, 0.1, 10]]);
			expect(
				plan(
					input({ tokens: book10, account: acctWith(A, 4.97, 0.8) }),
					floorCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});

			// Dollar-loss monotonicity guard (BOUNDED_LOSS_FIRST):
			// minOrderShares=10, cap=5, u=5, pL=0.68 -> 10*0.68=6.80 > 5 -> REFUSED.
			const book68 = [
				token(A, "Lakers", 0.31, 0.32, tick),
				{
					...token(B, "Celtics", 0.68, 0.69, tick),
					metadata: {
						tickSize: tick,
						minOrderShares: 10,
						minOrderUsdc: 1,
						acceptingOrders: true,
						observedAtMs: NOW - 500,
					},
				},
			];
			expect(
				plan(input({ tokens: book68, account: acctWith(A, 5, 0.3) }), floorCfg),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});
			// Bracket allowed counterpart: minOrderShares=10, cap=5, u=5, pL=0.50 -> 10*0.50=5.00 <= 5 -> ALLOWED.
			const book50 = [
				token(A, "Lakers", 0.49, 0.5, tick),
				{
					...token(B, "Celtics", 0.5, 0.51, tick),
					metadata: {
						tickSize: tick,
						minOrderShares: 10,
						minOrderUsdc: 1,
						acceptingOrders: true,
						observedAtMs: NOW - 500,
					},
				},
			];
			expect(
				plan(
					input({ tokens: book50, account: acctWith(A, 5, 0.48) }),
					floorCfg,
				).quotes.map((q) => [q.tokenId, q.limitPrice, q.shares]),
			).toEqual([[B, 0.5, 10]]);
			// u=1.5, cap=1.5, sizeShares=2, minOrderShares=2, pL=0.90 -> share-flip passes (0.5<=1.5), 2*0.90=1.80 > 1.5 -> REFUSED.
			const book90 = [
				token(A, "Lakers", 0.09, 0.1, tick),
				{
					...token(B, "Celtics", 0.9, 0.91, tick),
					metadata: {
						tickSize: tick,
						minOrderShares: 2,
						minOrderUsdc: 1,
						acceptingOrders: true,
						observedAtMs: NOW - 500,
					},
				},
			];
			expect(
				plan(
					input({ tokens: book90, account: acctWith(A, 1.5, 0.08) }),
					{ ...floorCfg, sizeShares: 2, inventoryCapShares: 1.5 },
				),
			).toMatchObject({
				status: "no_action",
				reason: "below_floor",
				detail: "inventory_cap_floor",
			});

			// 2 * marketCapUsd still refuses an exempted quote.
			expect(
				plan(input({ tokens: book19A, account: acctWith(A, 5, 0.76) }), {
					...floorCfg,
					marketCapUsd: 2,
				}),
			).toMatchObject({ status: "no_action", reason: "market_cap" });

			// 7. staleOwnedBids SAME_RULE_NO_CHURN parity under extreme_odds (+ combined floor).
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: favBookA,
						account: acctWith(A, 5, 0.78),
						ownOrders: [order("ok-comb", B, 0.14)],
					},
					baseCfg,
				),
			).toEqual([]);
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: favBookB,
						account: acctWith(A, 5, 0.78),
						ownOrders: [order("ok-cap", B, 0.2)],
					},
					baseCfg,
				),
			).toEqual([]);
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: favBookB,
						account: acctWith(A, 5, 0.78),
						ownOrders: [order("too-high", B, 0.21)],
					},
					baseCfg,
				),
			).toEqual([
				{ orderId: "too-high", tokenId: B, level: 0, reason: "stale_bid" },
			]);
			// Under cap (u=4, size=5, cap=10): ONLY extremeOddsHedgeOnly forces heavyWithheld and steps B up to 0.14.
			// u=4 satisfies share-flip (8-4=4 <= 4.05) and dollar-loss (8*0.14=1.12 <= 4.05).
			const eoOnlyCfg: MarketMakerConfig = {
				...baseCfg,
				minHalfSpreadCents: 2,
				inventoryCapShares: 10,
			};
			expect(
				plan(
					input({ tokens: favBookA, account: acctWith(A, 1, 0.78) }),
					eoOnlyCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});
			expect(
				plan(
					input({ tokens: favBookB, account: acctWith(A, 2, 0.78) }),
					eoOnlyCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});
			// Also prove extremeOddsHedgeOnly refusal runs BEFORE inventory_cap_floor when size > cap (u=1, cap=5, size=8).
			expect(
				plan(
					input({ tokens: favBookA, account: acctWith(A, 1, 0.78) }),
					baseCfg,
				),
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});
			const eoOnlyOut = plan(
				input({ tokens: favBookA, account: acctWith(A, 4, 0.78) }),
				eoOnlyCfg,
			);
			expect(eoOnlyOut).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "extreme_odds_hedge_only",
			});
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: favBookA,
						account: acctWith(A, 4, 0.78),
						ownOrders: [order("eo-only-ok", B, 0.14)],
					},
					eoOnlyCfg,
				),
			).toEqual([]);
		}
	});

	it("v2 treats live CLOB fill-rounding dust (<= 0.05 sh) as flat across scale=100 & scale=1000 (bug.5344)", () => {
		const acctPair = (
			sharesA: number,
			priceA: number,
			sharesB: number,
			priceB: number,
		): MarketMakerInput["account"] => ({
			holdings: [
				{
					tokenId: A,
					shares: sharesA,
					costUsdc: sharesA * priceA,
					lots: [{ shares: sharesA, costUsdc: sharesA * priceA }],
				},
				{
					tokenId: B,
					shares: sharesB,
					costUsdc: sharesB * priceB,
					lots: [{ shares: sharesB, costUsdc: sharesB * priceB }],
				},
			],
			foreignExposure: [],
			observedAtMs: NOW - 500,
		});
		const cfg: MarketMakerConfig = {
			...V2,
			pairSum: 0.98,
			minHalfSpreadCents: 1,
			sizeShares: 5,
			inventoryCapShares: 5,
			maxHedgePairSum: 0.98,
			hedgeCapBasis: "unmatched",
			minFairPrice: 0.2,
			maxFairPrice: 0.8,
			marketCapUsd: 60,
			maxUnhedgedCostUsd: 20,
		};
		const dustCases = [
			["0x01f1f745", 29.999231, 30], // u = 0.000769
			["0x015da22d", 10.02, 10.03], // u = 0.01
			["0x01dd5a1b", 14.971831, 15], // u = 0.028169
			["0x019c0116", 10.035913, 10], // u = 0.035913
		] as const;

		for (const tick of [0.01, 0.001] as const) {
			const inBand = [
				token(A, "Matsuda", 0.33, 0.35, tick),
				token(B, "Fitriadi", 0.65, 0.67, tick),
			];
			const extreme = [
				token(A, "Matsuda", 0.88, 0.9, tick),
				token(B, "Fitriadi", 0.1, 0.12, tick),
			];

			for (const [label, shA, shB] of dustCases) {
				// 1. In-band quotes BOTH legs with no phantom hedgeCapTicks / inventory_cap.
				const acct = acctPair(shA, 0.33, shB, 0.65);
				const quoted = plan(input({ tokens: inBand, account: acct }), cfg);
				expect(quoted, `${label} tick=${tick} in-band`).toMatchObject({
					status: "ready",
					reason: "quoted",
				});
				expect(quoted.quotes.map((q) => q.tokenId)).toEqual([A, B]);
				expect(quoted.diagnostics.hedgeCapBound).toBeUndefined();
				expect(
					staleOwnedBids(
						{
							nowMs: NOW,
							tokens: inBand,
							account: acct,
							ownOrders: quoted.quotes.map((q, idx) =>
								order(`ok-${idx}`, q.tokenId, q.limitPrice),
							),
						},
						cfg,
					),
					`${label} tick=${tick} stale parity`,
				).toEqual([]);

				// 2. Extreme odds refuses (no phantom extreme_odds_hedge_only).
				expect(
					plan(input({ tokens: extreme, account: acct }), cfg),
					`${label} tick=${tick} extreme`,
				).toMatchObject({
					status: "no_action",
					reason: "extreme_odds",
					detail: "fair_outside_band",
				});

				// 3. Dust does NOT unlock 2*marketCapUsd hedging exemption.
				const nearCap = acctPair(shA, 0.3, shB, 0.4);
				const capUsd = Math.round((shA * 0.3 + shB * 0.4) * 100) / 100 + 3;
				expect(
					plan(input({ tokens: inBand, account: nearCap }), {
						...cfg,
						marketCapUsd: capUsd,
					}),
					`${label} tick=${tick} market_cap`,
				).toMatchObject({
					status: "no_action",
					reason: "market_cap",
					detail: "planned_plus_held",
				});
			}

			// 4. Above-dust boundary (u = 0.06): still withholds heavy leg, applies hedgeCapTicks, refuses extreme odds.
			const aboveDust = acctPair(5.06, 0.65, 5, 0.33);
			const guarded = plan(input({ tokens: inBand, account: aboveDust }), cfg);
			expect(guarded, `u=0.06 tick=${tick}`).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "unmatched_shares",
			});
			expect(guarded.quotes.map((q) => q.tokenId)).toEqual([B]);
			expect(guarded.quotes[0]?.limitPrice).toBe(0.33);
			expect(guarded.diagnostics.hedgeCapBound).toBe(true);
			expect(
				plan(input({ tokens: extreme, account: aboveDust }), cfg),
				`u=0.06 tick=${tick} extreme`,
			).toMatchObject({
				status: "no_action",
				reason: "extreme_odds",
				detail: "fair_outside_band",
			});

			// 5. Valid extreme-odds hedge (u = 4.16 against bidB=0.14 -> size=8, flipped=3.84 <= 4.21, notional=1.12 <= 4.21) keeps SAME_RULE_NO_CHURN parity.
			const validExtreme = [
				token(A, "Matsuda", 0.84, 0.86, tick),
				token(B, "Fitriadi", 0.14, 0.16, tick),
			];
			const validHedge = acctPair(9.16, 0.78, 5, 0.14);
			const validPlan = plan(
				input({ tokens: validExtreme, account: validHedge }),
				cfg,
			);
			expect(validPlan, `u=4.16 tick=${tick}`).toMatchObject({
				status: "ready",
				reason: "inventory_cap",
				detail: "extreme_odds_hedge_only",
			});
			expect(
				staleOwnedBids(
					{
						nowMs: NOW,
						tokens: validExtreme,
						account: validHedge,
						ownOrders: validPlan.quotes.map((q, idx) =>
							order(`hdg-${idx}`, q.tokenId, q.limitPrice),
						),
					},
					cfg,
				),
				`u=4.16 tick=${tick} stale parity`,
			).toEqual([]);
		}
	});
});

describe("opt-in depthCollapsePauseMs (dc2_both) (task.1791071304)", () => {
	const V1: MarketMakerConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		engineVersion: "v1",
		realizedLegCap: false,
		cancelP95Ms: 5_000,
	};
	const V2: MarketMakerConfig = {
		observationSlots: 20,
		lookaheadMs: 3_600_000,
		firstEntryWindowMs: 30_000,
		pairSum: 0.98,
		levels: 1,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 5,
		marketCapUsd: 60,
		realizedLegCap: false,
		engineVersion: "v2",
		minFairPrice: 0.2,
		maxFairPrice: 0.8,
		maxUnhedgedCostUsd: 20,
		maxHedgePairSum: 0.98,
		hedgeCapBasis: "unmatched",
	};
	const NOOP_LOGGER = {
		debug() {},
		info() {},
		warn() {},
		error() {},
		child() {
			return NOOP_LOGGER;
		},
	};
	const mkFrame = (
		ts: number,
		depth?: number,
		bid = 0.45,
		ask = 0.55,
	) => ({
		bestBid: bid,
		bestAsk: ask,
		observedAtMs: ts,
		...(depth !== undefined ? { bidDepthWithin2c: depth } : {}),
	});
	const withDepth = (
		framesA: ReturnType<typeof mkFrame>[],
		framesB: ReturnType<typeof mkFrame>[],
		opts: { nowMs?: number; tickSize?: number; ownOrders?: MarketMakerOwnOrder[] } = {},
	): MarketMakerInput => {
		const nowMs = opts.nowMs ?? NOW;
		const tickSize = opts.tickSize ?? 0.01;
		const bidA = tickSize === 0.001 ? 0.495 : 0.45;
		const askA = tickSize === 0.001 ? 0.505 : 0.55;
		const base = input({ nowMs, ownOrders: opts.ownOrders ?? [] });
		return {
			...base,
			tokens: [
				{
					...base.tokens[0]!,
					book: {
						bestBid: bidA,
						bestBidShares: 10,
						bestAsk: askA,
						bestAskShares: 10,
						observedAtMs: nowMs,
					},
					metadata: { ...base.tokens[0]!.metadata!, tickSize, observedAtMs: nowMs },
					bookHistory: framesA,
				},
				{
					...base.tokens[1]!,
					book: {
						bestBid: bidA,
						bestBidShares: 10,
						bestAsk: askA,
						bestAskShares: 10,
						observedAtMs: nowMs,
					},
					metadata: { ...base.tokens[1]!.metadata!, tickSize, observedAtMs: nowMs },
					bookHistory: framesB,
				},
			],
		};
	};
	const order = (orderId: string, tokenId: string, limitPrice: number): MarketMakerOwnOrder => ({
		clientOrderId: `c-${orderId}`,
		fillId: `f-${orderId}`,
		orderId,
		tokenId,
		level: 0,
		limitPrice,
		shares: 5,
		placedAtMs: NOW - 1_000,
	});
	const collapseA = [mkFrame(NOW - 1_000, 1_000), mkFrame(NOW - 200, 100)];
	const collapseB = [mkFrame(NOW - 1_000, 1_000), mkFrame(NOW - 200, 100)];

	it("1. ABSENT_IS_OLD: absent or 0 is a no-op, makerConfigHash unchanged when omitted, invalid values rejected", async () => {
		const { MarketMakerConfigSchema } = await import(
			"@/features/algorithms/market-maker/definition"
		);
		const { makerConfigHash } = await import(
			"@/features/algorithms/market-maker/twin/version-key"
		);
		const inp = withDepth(collapseA, collapseB);
		expect(plan(inp, V2).status).toBe("ready");
		expect(plan(inp, { ...V2, depthCollapsePauseMs: 0 }).status).toBe("ready");
		expect(makerConfigHash({ ...V2, depthCollapsePauseMs: undefined })).toBe(
			makerConfigHash(V2),
		);
		for (const bad of [-1, 3_001, 1.5]) {
			expect(
				MarketMakerConfigSchema.safeParse({ ...V2, depthCollapsePauseMs: bad })
					.success,
			).toBe(false);
			expect(plan(inp, { ...V2, depthCollapsePauseMs: bad })).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				detail: "config",
			});
		}
	});

	it("2. dual-leg >=70% collapse returns status ready (or no_action flat) and cancels all resting orders via frameCancels", async () => {
		const resting = [order("o-a", A, 0.44), order("o-b", B, 0.44)];
		const flatRes = plan(withDepth(collapseA, collapseB), {
			...V2,
			depthCollapsePauseMs: 2_000,
		});
		expect(flatRes).toMatchObject({
			status: "no_action",
			reason: "depth_collapse_pause",
			detail: "dual_bid_depth_collapse",
			quotes: [],
			cancels: [],
		});
		const holdingRes = plan(withDepth(collapseA, collapseB, { ownOrders: resting }), {
			...V2,
			depthCollapsePauseMs: 2_000,
		});
		expect(holdingRes).toMatchObject({
			status: "ready",
			reason: "depth_collapse_pause",
			detail: "dual_bid_depth_collapse",
			quotes: [],
		});
		expect(holdingRes.cancels.map((c) => c.orderId).sort()).toEqual(["o-a", "o-b"]);

		const inp = withDepth(collapseA, collapseB);
		const runtime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "assignment-dc2",
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				conditionId: CONDITION,
				tokens: [
					{ tokenId: A, outcome: "Lakers" },
					{ tokenId: B, outcome: "Celtics" },
				],
				config: { ...V2, depthCollapsePauseMs: 2_000 },
			},
			targetId: "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: {
				current: () => ({
					conditionId: CONDITION,
					tokens: inp.tokens,
					game: inp.game,
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async (): Promise<[]> => [],
			now: () => NOW,
		});
		await runtime.refreshAccount();
		const fc = runtime.frameCancels({
			nowMs: NOW,
			correlationId: "session-dc2:frame:1",
			trigger: { reason: "book_change", observedAtMs: NOW },
			ownOrders: resting,
		});
		expect(fc).not.toBeNull();
		expect(fc?.status).toBe("ready");
		expect(fc?.cancellations.map((c) => c.orderId).sort()).toEqual(["o-a", "o-b"]);
	});

	it("3. single-leg collapse, 69.9% drop (exact >=0.7), and >2000ms gap do not fire", () => {
		const flat = [mkFrame(NOW - 1_000, 1_000), mkFrame(NOW - 200, 1_000)];
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: collapseA },
				{ bookHistory: flat },
				NOW,
				2_000,
			),
		).toBe(false);
		const drop699 = [mkFrame(NOW - 1_000, 1_000), mkFrame(NOW - 200, 301)];
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: drop699 },
				{ bookHistory: drop699 },
				NOW,
				2_000,
			),
		).toBe(false);
		const exact700 = [mkFrame(NOW - 1_000, 1_000), mkFrame(NOW - 200, 300)];
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: exact700 },
				{ bookHistory: exact700 },
				NOW,
				2_000,
			),
		).toBe(true);
		const tooOld = [mkFrame(NOW - 2_300, 1_000), mkFrame(NOW - 200, 100)];
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: tooOld },
				{ bookHistory: tooOld },
				NOW,
				2_000,
			),
		).toBe(false);
	});

	it("4. sliding pause stays active until lastMatchTs + pauseMs and expires strictly at equality", () => {
		const frames = [
			mkFrame(0, 1_000),
			mkFrame(100, 100),
			mkFrame(1_999, 100),
		];
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: frames },
				{ bookHistory: frames },
				3_998,
				2_000,
			),
		).toBe(true);
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: frames },
				{ bookHistory: frames },
				3_999,
				2_000,
			),
		).toBe(false);
	});

	it("5. no-256-cap window-invariance regression (131a67cc): returns true at both nowMs=5999 and nowMs=6000", () => {
		const legA = [mkFrame(999, 1_000)];
		for (let i = 0; i < 255; i++) {
			legA.push(mkFrame(1_000 + i, 999 - i));
		}
		legA.push(mkFrame(2_000, 744));
		legA.push(mkFrame(3_500, 100));
		const legB = [mkFrame(2_000, 1_000), mkFrame(3_500, 100)];
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: legA },
				{ bookHistory: legB },
				5_999,
				3_000,
			),
		).toBe(true);
		expect(
			isDepthCollapsePauseActive(
				{ bookHistory: legA },
				{ bookHistory: legB },
				6_000,
				3_000,
			),
		).toBe(true);
	});

	it("6. RESET_ON_INVALID in facts-feed.ts replaces prior frames with shallow copies lacking bidDepthWithin2c without mutating current()", async () => {
		let onBookUpdate: (update: {
			tokenId: string;
			book: MarketMakerTokenFacts["book"];
			bidDepthWithin2c?: number | null;
			unavailableReason: string | null;
			tickSize: number | null;
			observedAtMs: number;
		}) => void = () => {};
		const feed = createMarketMakerFactsFeed({
			assignment: {
				assignmentId: "a-dc2",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: CONDITION,
				tokens: [
					{ tokenId: A, outcome: "Lakers" },
					{ tokenId: B, outcome: "Celtics" },
				],
				config: { ...V2, depthCollapsePauseMs: 2_000 },
			},
			books: {
				subscribe(_tokenIds, cb) {
					onBookUpdate = cb;
					return () => {};
				},
			},
			readMetadata: async (_c, tokenId) =>
				token(tokenId, "Team", 0.48, 0.5).metadata,
			readGame: async () => null,
			logger: NOOP_LOGGER as never,
			wallNow: () => NOW,
		});
		await feed.refresh();
		const pushValid = (ts: number, depth?: number | null) =>
			onBookUpdate({
				tokenId: A,
				book: {
					bestBid: 0.48,
					bestBidShares: 10,
					bestAsk: 0.5,
					bestAskShares: 10,
					observedAtMs: ts,
				},
				...(depth !== undefined ? { bidDepthWithin2c: depth } : {}),
				unavailableReason: null,
				tickSize: 0.01,
				observedAtMs: ts,
			});

		// Null book strips prior depth while leaving bestBid/bestAsk/observedAtMs intact and never mutating snapshot.
		pushValid(NOW - 1_000, 1_000);
		const snap1 = feed.current()!.tokens[0]!.bookHistory![0]!;
		expect(snap1.bidDepthWithin2c).toBe(1_000);
		onBookUpdate({
			tokenId: A,
			book: null,
			unavailableReason: "one_sided",
			tickSize: 0.01,
			observedAtMs: NOW - 800,
		});
		const afterNull = feed.current()!.tokens[0]!.bookHistory![0]!;
		expect(snap1.bidDepthWithin2c).toBe(1_000);
		expect(afterNull.bidDepthWithin2c).toBeUndefined();
		expect(afterNull).toMatchObject({
			bestBid: 0.48,
			bestAsk: 0.5,
			observedAtMs: NOW - 1_000,
		});

		// Negative/NaN/missing depth strips prior depth.
		pushValid(NOW - 700, 500);
		pushValid(NOW - 600, -1);
		expect(
			feed.current()!.tokens[0]!.bookHistory!.every(
				(f) => f.bidDepthWithin2c === undefined,
			),
		).toBe(true);
		pushValid(NOW - 500, 500);
		pushValid(NOW - 400, Number.NaN);
		expect(
			feed.current()!.tokens[0]!.bookHistory!.every(
				(f) => f.bidDepthWithin2c === undefined,
			),
		).toBe(true);
		pushValid(NOW - 300, 500);
		pushValid(NOW - 200, undefined);
		expect(
			feed.current()!.tokens[0]!.bookHistory!.every(
				(f) => f.bidDepthWithin2c === undefined,
			),
		).toBe(true);

		// Wall-clock step-back strips prior frames while keeping new valid depth on incoming frame.
		pushValid(NOW - 100, 900);
		pushValid(NOW - 150, 200);
		const histAfterBack = feed.current()!.tokens[0]!.bookHistory!;
		expect(histAfterBack.at(-2)?.bidDepthWithin2c).toBeUndefined();
		expect(histAfterBack.at(-1)?.bidDepthWithin2c).toBe(200);
		feed.stop();
	});

	it("7. input-split: JOIN_INVERTS_SPLIT preserves bidDepthWithin2c while MarketMakerFactsV2 is unchanged", () => {
		const withD = withDepth(collapseA, collapseB);
		const withoutD = withDepth(
			collapseA.map((f) => ({
				bestBid: f.bestBid,
				bestAsk: f.bestAsk,
				observedAtMs: f.observedAtMs,
			})),
			collapseB.map((f) => ({
				bestBid: f.bestBid,
				bestAsk: f.bestAsk,
				observedAtMs: f.observedAtMs,
			})),
		);
		const s1 = splitMarketMakerInput(withD);
		const s2 = splitMarketMakerInput(withoutD);
		expect(s1.facts).toEqual(s2.facts);
		expect(joinMarketMakerInput(s1.facts, s1.runFacts)).toEqual(withD);
	});

	it("9. Gate 5 parity: scale=100 (0.01) and scale=1000 (0.001) match identically", () => {
		for (const tickSize of [0.01, 0.001]) {
			const hit = plan(withDepth(collapseA, collapseB, { tickSize }), {
				...V2,
				depthCollapsePauseMs: 2_000,
			});
			expect(hit).toMatchObject({
				reason: "depth_collapse_pause",
				detail: "dual_bid_depth_collapse",
			});
			const single = plan(
				withDepth(
					collapseA,
					[mkFrame(NOW - 1_000, 1_000), mkFrame(NOW - 200, 1_000)],
					{ tickSize },
				),
				{ ...V2, depthCollapsePauseMs: 2_000 },
			);
			expect(single.status).toBe("ready");
		}
	});

	it("10. uniform v0/v1/v2 enforcement when set > 0, no-op when absent or 0", () => {
		const inp = withDepth(collapseA, collapseB);
		for (const cfg of [DEFAULT_MARKET_MAKER_CONFIG, V1, V2]) {
			expect(plan(inp, cfg).status).toBe("ready");
			expect(plan(inp, { ...cfg, depthCollapsePauseMs: 0 }).status).toBe("ready");
			expect(plan(inp, { ...cfg, depthCollapsePauseMs: 2_000 })).toMatchObject({
				reason: "depth_collapse_pause",
				detail: "dual_bid_depth_collapse",
			});
		}
	});
});

describe("v2 hedge-exempt open-book & elapsed-clock guards (task.1791071314, RN1-D5)", () => {
	const V2: MarketMakerConfig = {
		observationSlots: 20,
		lookaheadMs: 3_600_000,
		firstEntryWindowMs: 30_000,
		pairSum: 0.98,
		levels: 1,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 5,
		marketCapUsd: 60,
		realizedLegCap: false,
		engineVersion: "v2",
		minFairPrice: 0.2,
		maxFairPrice: 0.8,
		maxUnhedgedCostUsd: 20,
		maxHedgePairSum: 0.98,
		hedgeCapBasis: "unmatched",
	};

	const heavyBelowCapAccount = (
		lots = [{ shares: 2, costUsdc: 0.94 }],
	): MarketMakerInput["account"] => ({
		holdings: [{ tokenId: A, shares: 2, costUsdc: 0.94, lots }],
		foreignExposure: [],
		observedAtMs: NOW - 1_000,
	});

	const heavyAtCapAccount = (): MarketMakerInput["account"] => ({
		holdings: [
			{
				tokenId: A,
				shares: 5,
				costUsdc: 2.35,
				lots: [{ shares: 5, costUsdc: 2.35 }],
			},
		],
		foreignExposure: [],
		observedAtMs: NOW - 1_000,
	});

	const withBidShares = (
		bidA: number,
		askA: number,
		bidB: number,
		askB: number,
		bidSharesA: number | null | undefined,
		bidSharesB: number | null | undefined,
		tickSize = 0.01,
		startedAgoMinutes = 20,
	): MarketMakerInput =>
		input({
			game: {
				startedAtMs: NOW - startedAgoMinutes * 60_000,
				ended: false,
				period: "Q2",
				observedAtMs: NOW - 5_000,
			},
			tokens: [
				{
					...token(A, "Lakers", bidA, askA, tickSize),
					book: {
						bestBid: bidA,
						bestBidShares: bidSharesA as number | null,
						bestAsk: askA,
						bestAskShares: 80,
						observedAtMs: NOW - 200,
					},
				},
				{
					...token(B, "Celtics", bidB, askB, tickSize),
					book: {
						bestBid: bidB,
						bestBidShares: bidSharesB as number | null,
						bestAsk: askB,
						bestAskShares: 80,
						observedAtMs: NOW - 200,
					},
				},
			],
		});

	it("ABSENT_IS_OLD: omitting all 3 guards preserves base v2 output identically", () => {
		const tightLateThin = withBidShares(0.49, 0.5, 0.5, 0.51, 10, 10, 0.01, 90);
		const p1 = plan(tightLateThin, V2);
		expect(p1.status).toBe("ready");
		expect(p1.reason).toBe("quoted");
		expect(p1.quotes).toHaveLength(2);
	});

	it("MarketMakerConfigSchema validates v2 bounds, rejects non-v2, and strictly rejects minOpenObi", async () => {
		const { MarketMakerConfigSchema } = await import(
			"@/features/algorithms/market-maker/definition"
		);
		expect(
			MarketMakerConfigSchema.safeParse({
				...V2,
				maxOpenTopBidSum: 0.94,
				minOpenBidDepthUsd: 75,
				maxOpenElapsedMinutes: 45,
			}).success,
		).toBe(true);
		expect(
			MarketMakerConfigSchema.safeParse({
				...V2,
				maxOpenElapsedMinutes: 1_440,
			}).success,
		).toBe(true);

		const v0Cfg = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v0" as const,
		};
		const v1Cfg = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v1" as const,
		};
		for (const base of [v0Cfg, v1Cfg]) {
			for (const extra of [
				{ maxOpenTopBidSum: 0.94 },
				{ minOpenBidDepthUsd: 75 },
				{ maxOpenElapsedMinutes: 45 },
			]) {
				const bad = { ...base, ...extra };
				expect(MarketMakerConfigSchema.safeParse(bad).success).toBe(false);
				expect(plan(input(), bad)).toMatchObject({
					status: "blocked",
					reason: "invalid_input",
					detail: "config",
				});
			}
		}

		for (const extra of [
			{ maxOpenTopBidSum: 0 },
			{ maxOpenTopBidSum: 1 },
			{ maxOpenTopBidSum: -0.1 },
			{ minOpenBidDepthUsd: 0 },
			{ minOpenBidDepthUsd: -5 },
			{ maxOpenElapsedMinutes: 0 },
			{ maxOpenElapsedMinutes: 1_441 },
			{ maxOpenElapsedMinutes: -1 },
			{ minOpenObi: 0.25 } as unknown as Partial<MarketMakerConfig>,
		]) {
			expect(
				MarketMakerConfigSchema.safeParse({ ...V2, ...extra }).success,
			).toBe(false);
		}
		for (const bad of [
			{ ...V2, maxOpenTopBidSum: 0 },
			{ ...V2, maxOpenTopBidSum: 1 },
			{ ...V2, minOpenBidDepthUsd: 0 },
			{ ...V2, maxOpenElapsedMinutes: 1_441 },
		]) {
			expect(plan(input(), bad)).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				detail: "config",
			});
		}
	});

	it("flat markets refuse each guard and minOpenBidDepthUsd fails closed on missing/null/0 bestBidShares", () => {
		const tight = withBidShares(0.48, 0.5, 0.48, 0.5, 200, 200, 0.01, 20);
		expect(plan(tight, { ...V2, maxOpenTopBidSum: 0.94 })).toMatchObject({
			status: "no_action",
			reason: "pair_too_dear",
			detail: "open_top_bid_sum",
			quotes: [],
		});
		expect(plan(tight, { ...V2, maxOpenTopBidSum: 0.96 }).reason).toBe(
			"quoted",
		);

		const late = withBidShares(0.46, 0.49, 0.46, 0.49, 200, 200, 0.01, 46);
		expect(plan(late, { ...V2, maxOpenElapsedMinutes: 45 })).toMatchObject({
			status: "no_action",
			reason: "game_over",
			detail: "open_late_game",
			quotes: [],
		});
		expect(plan(late, { ...V2, maxOpenElapsedMinutes: 46 }).reason).toBe(
			"quoted",
		);

		const thin = withBidShares(0.46, 0.49, 0.46, 0.49, 100, 200, 0.01, 20); // $46 vs $92
		expect(plan(thin, { ...V2, minOpenBidDepthUsd: 50 })).toMatchObject({
			status: "no_action",
			reason: "pair_too_dear",
			detail: "open_bid_depth_thin",
			quotes: [],
		});
		expect(plan(thin, { ...V2, minOpenBidDepthUsd: 46 }).reason).toBe("quoted");

		for (const badSh of [undefined, null, 0, -1, Number.NaN]) {
			const missing = withBidShares(
				0.46,
				0.49,
				0.46,
				0.49,
				badSh,
				200,
				0.01,
				20,
			);
			expect(plan(missing, { ...V2, minOpenBidDepthUsd: 1 })).toMatchObject({
				status: "no_action",
				reason: "pair_too_dear",
				detail: "open_bid_depth_thin",
				quotes: [],
			});
		}
	});

	it("hedge-exempts light leg both below cap and at cap, refuses when hedgeLotsUnknown", () => {
		const cases = [
			{
				label: "late_game",
				inp: withBidShares(0.47, 0.49, 0.49, 0.51, 300, 300, 0.01, 50),
				cfg: { ...V2, maxOpenElapsedMinutes: 45 },
				refuseReason: "game_over",
				refuseDetail: "open_late_game",
				hedgeDetail: "open_late_game_hedge_only",
			},
			{
				label: "top_bid_sum",
				inp: withBidShares(0.48, 0.5, 0.48, 0.5, 300, 300, 0.01, 20),
				cfg: { ...V2, maxOpenTopBidSum: 0.94 },
				refuseReason: "pair_too_dear",
				refuseDetail: "open_top_bid_sum",
				hedgeDetail: "open_top_bid_sum_hedge_only",
			},
			{
				label: "bid_depth_thin",
				inp: withBidShares(0.47, 0.49, 0.49, 0.51, 20, 300, 0.01, 20),
				cfg: { ...V2, minOpenBidDepthUsd: 75 },
				refuseReason: "pair_too_dear",
				refuseDetail: "open_bid_depth_thin",
				hedgeDetail: "open_bid_depth_thin_hedge_only",
			},
		] as const;

		for (const c of cases) {
			// Wait: size=5 at bidB=0.49 -> 5*0.49 = 2.45 > 2 unmatched, so below-cap hedgeReducesRisk uses 3 sh or heavy=3 sh.
			const belowCap3 = {
				holdings: [
					{
						tokenId: A,
						shares: 3,
						costUsdc: 1.41,
						lots: [{ shares: 3, costUsdc: 1.41 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 1_000,
			};
			const belowRes = plan({ ...c.inp, account: belowCap3 }, c.cfg);
			expect(belowRes.status).toBe("ready");
			expect(belowRes.reason).toBe("inventory_cap");
			expect(belowRes.detail).toBe(c.hedgeDetail);
			expect(belowRes.quotes.map((q) => q.tokenId)).toEqual([B]);
			expect(belowRes.quotes[0]?.limitPrice).toBeLessThanOrEqual(0.51);

			// At cap (5 sh unmatched on A) -> hedge-only light leg B quotes.
			const atCapRes = plan({ ...c.inp, account: heavyAtCapAccount() }, c.cfg);
			expect(atCapRes.status).toBe("ready");
			expect(atCapRes.reason).toBe("inventory_cap");
			expect(atCapRes.detail).toBe(c.hedgeDetail);
			expect(atCapRes.quotes.map((q) => q.tokenId)).toEqual([B]);

			// Missing lots (hedgeLotsUnknown) -> cannot verify FIFO cap -> refuses cleanly.
			const unknownLots = {
				holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
				foreignExposure: [],
				observedAtMs: NOW - 1_000,
			};
			expect(plan({ ...c.inp, account: unknownLots }, c.cfg)).toMatchObject({
				status: "no_action",
				reason: c.refuseReason,
				detail: c.refuseDetail,
				quotes: [],
			});

			// Below-cap where size=5 leaves risk > unmatched (2 sh heavy, 5 sh * 0.49 = 2.45 > 2) -> refuses.
			expect(
				plan({ ...c.inp, account: heavyBelowCapAccount() }, c.cfg),
			).toMatchObject({
				status: "no_action",
				reason: c.refuseReason,
				detail: c.refuseDetail,
				quotes: [],
			});
		}
	});

	it("Gate 5 parity: scale=100 (0.01) and scale=1000 (0.001) match identically", () => {
		for (const tickSize of [0.01, 0.001]) {
			const tight = withBidShares(0.48, 0.5, 0.48, 0.5, 200, 200, tickSize, 20);
			expect(plan(tight, { ...V2, maxOpenTopBidSum: 0.94 })).toMatchObject({
				reason: "pair_too_dear",
				detail: "open_top_bid_sum",
			});
			expect(plan(tight, { ...V2, maxOpenTopBidSum: 0.96 }).reason).toBe(
				"quoted",
			);

			const thin = withBidShares(
				0.46,
				0.49,
				0.46,
				0.49,
				100,
				200,
				tickSize,
				20,
			);
			expect(plan(thin, { ...V2, minOpenBidDepthUsd: 50 })).toMatchObject({
				reason: "pair_too_dear",
				detail: "open_bid_depth_thin",
			});
			expect(plan(thin, { ...V2, minOpenBidDepthUsd: 46 }).reason).toBe(
				"quoted",
			);
		}
	});

	it("staleOwnedBids SAME_RULE_NO_CHURN parity for all 3 open guards below inventory cap", () => {
		const belowCap3: MarketMakerInput["account"] = {
			holdings: [
				{
					tokenId: A,
					shares: 3,
					costUsdc: 1.41,
					lots: [{ shares: 3, costUsdc: 1.41 }],
				},
			],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		};
		const cases = [
			{
				inp: {
					...withBidShares(0.47, 0.49, 0.49, 0.51, 300, 300, 0.01, 50),
					account: belowCap3,
				},
				cfg: { ...V2, maxOpenElapsedMinutes: 45 },
			},
			{
				inp: {
					...withBidShares(0.48, 0.5, 0.48, 0.5, 300, 300, 0.01, 20),
					account: belowCap3,
				},
				cfg: { ...V2, maxOpenTopBidSum: 0.94 },
			},
			{
				inp: {
					...withBidShares(0.47, 0.49, 0.49, 0.51, 20, 300, 0.01, 20),
					account: belowCap3,
				},
				cfg: { ...V2, minOpenBidDepthUsd: 75 },
			},
		] as const;

		for (const c of cases) {
			const result = plan(c.inp, c.cfg);
			expect(result.status).toBe("ready");
			expect(result.quotes).toHaveLength(1);
			const placed = result.quotes[0];
			expect(placed).toBeDefined();
			if (!placed) continue;
			expect(
				staleOwnedBids(
					{
						nowMs: c.inp.nowMs,
						tokens: c.inp.tokens,
						account: c.inp.account,
						game: c.inp.game,
						ownOrders: [order("hedge-1", placed.tokenId, placed.limitPrice)],
					},
					c.cfg,
				),
			).toEqual([]);
		}
	});
});
