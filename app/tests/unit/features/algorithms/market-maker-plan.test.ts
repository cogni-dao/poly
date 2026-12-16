// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The market-maker-pricing-engine falsifiers (task.1791071054), the planner
 * purity guard, the run-fact split and the build-time planner digest.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { MarketMakerPlannerConfigSchema } from "@cogni/poly-node-contracts";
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
	MarketMakerConfigSchema,
	type MarketMakerInput,
	type MarketMakerOwnOrder,
	type MarketMakerPlan,
	type MarketMakerTokenFacts,
	marketMakerGameStateKey,
	splitMarketMakerInput,
	staleOwnedBids,
} from "@/features/algorithms/market-maker";
import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";
import {
	createMarketMakerRuntime,
	MARKET_MAKER_PLANNER_DIGEST,
} from "@/features/algorithms/market-maker/runtime";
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
		expect(decision?.lineage.correlation_id).toBe("session-1:frame:1");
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

		// 3 frames: [0.49, 0.49, 0.57 (current spike)] -> median stays 0.49; h=2c -> [0.47, 0.49].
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
			[B, 0.49],
		]);

		// When complementary B simultaneously drops to [0.42, 0.44], smoothed fair keeps bidB=0.49 >= askB=0.44 -> refuses would_cross.
		const crossedSpike = plan(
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
		expect(crossedSpike.reason).toBe("would_cross");
		expect(crossedSpike.intents).toEqual([]);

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

	it("enforces v1 2*size cap floor max(cap, 2*size) and refuses would_cross instead of clamping to ask-1", () => {
		// size=5, inventoryCapShares=5 -> effective cap = max(5, 2*5) = 10.
		const atTen = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 10, costUsdc: 4.7 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 5 },
		);
		expect(atTen.reason).toBe("quoted");
		expect(atTen.diagnostics.inventoryCapShares).toBe(10);
		expect(atTen.quotes.map((quote) => quote.tokenId)).toEqual([A, B]);

		const atEleven = plan(
			input({
				account: {
					holdings: [{ tokenId: A, shares: 11, costUsdc: 5.17 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 5 },
		);
		expect(atEleven.reason).toBe("inventory_cap");
		expect(atEleven.quotes.map((quote) => quote.tokenId)).toEqual([B]);

		// Light leg skew cap keeps B passive at floor(fair - tickSize) when ask sits at fair.
		const tightPassiveAsk = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.4, 0.42), // mid 0.41
					token(B, "Celtics", 0.58, 0.59), // rawFairB = 0.59, h=1c -> 0.58; skew cap keeps <= 0.58 < ask 0.59
				],
				account: {
					holdings: [{ tokenId: A, shares: 10, costUsdc: 4 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V1, cancelP95Ms: 1_500 },
		);
		expect(tightPassiveAsk.reason).toBe("quoted");
		expect(prices(tightPassiveAsk)).toEqual([
			[A, 0.38],
			[B, 0.58],
		]);

		// When smoothed fair lags a fast-dropping ask (bid >= top.ask), refuse would_cross (never clamp to ask-1).
		const smoothedCross = plan(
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
		expect(smoothedCross).toMatchObject({
			status: "ready",
			reason: "would_cross",
			detail: "bid_at_or_above_ask",
			intents: [],
		});
		expect(smoothedCross.cancels).toHaveLength(2);

		// Also refuse would_cross (never 0 / pair_too_dear) when top.ask === 0.02 and smoothed fair keeps bid >= 0.02.
		const tinyAskCross = plan(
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
			{ ...V1, cancelP95Ms: 1_500 }, // fairA=0.05, h=1c -> bidA=0.04 >= askA=0.02 -> would_cross
		);
		expect(tinyAskCross).toMatchObject({
			status: "no_action",
			reason: "would_cross",
			detail: "bid_at_or_above_ask",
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

		// Every bid placed by v1 planner satisfies smoothedFair - bid >= tickSize (never flagged stale on placement).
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

	it("hashes 5s bookHistory and ownOrders placement decision metadata in market-maker-facts-v2 while keeping run facts unhashed and lossless", () => {
		const def = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];
		expect(def.inputContractVersion).toBe("market-maker-facts-v2");
		expect(def.configSchemaVersion).toBe("market-maker-config-v4");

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
				config: V1,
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

describe("poly.market-maker.two-sided version 2 multi-level quote ladder (task.1791071107)", () => {
	const V2: MarketMakerConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		engineVersion: "v2",
		levels: 3,
		levelStepTicks: 1,
		inventoryCapShares: 25,
		marketCapUsd: 100,
		realizedLegCap: true,
		cancelP95Ms: 5_000, // h = 2c
	};
	const ladderSummary = (result: MarketMakerPlan) =>
		result.quotes.map((q) => [q.tokenId, q.level, q.limitPrice, q.shares]);

	it("validates levels, levelStepTicks, and levelSizeShares identically across schemas without affecting v0/v1", () => {
		expect(MarketMakerPlannerConfigSchema.safeParse(V2).success).toBe(true);
		expect(MarketMakerConfigSchema.safeParse(V2).success).toBe(true);
		const withSizes: MarketMakerConfig = {
			...V2,
			levelStepTicks: 2,
			levelSizeShares: [5, 7, 10],
		};
		expect(MarketMakerPlannerConfigSchema.safeParse(withSizes).success).toBe(
			true,
		);
		expect(MarketMakerConfigSchema.safeParse(withSizes).success).toBe(true);

		for (const bad of [
			{ ...DEFAULT_MARKET_MAKER_CONFIG, engineVersion: "v0", levels: 2 },
			{ ...DEFAULT_MARKET_MAKER_CONFIG, engineVersion: "v1", levels: 2 },
			{
				...DEFAULT_MARKET_MAKER_CONFIG,
				engineVersion: "v1",
				levelStepTicks: 1,
			},
			{
				...DEFAULT_MARKET_MAKER_CONFIG,
				engineVersion: "v1",
				levelSizeShares: [5],
			},
			{ ...V2, levelStepTicks: 0 },
			{ ...V2, levelStepTicks: 1.5 },
			{ ...V2, levelSizeShares: [5, 6] },
			{ ...V2, levelSizeShares: [5, 0, 5] },
			{ ...V2, levels: 4 },
		]) {
			expect(MarketMakerPlannerConfigSchema.safeParse(bad).success).toBe(false);
			expect(MarketMakerConfigSchema.safeParse(bad).success).toBe(false);
			expect(plan(input(), bad as MarketMakerConfig)).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				detail: "config",
			});
		}
	});

	it("quotes a 3-level ladder (h, h+step, h+2*step) with uniform or levelSizeShares sizing and enforces pairSum + post-only at every level", () => {
		const sym = [
			token(A, "Lakers", 0.49, 0.51),
			token(B, "Celtics", 0.49, 0.51),
		];
		const uniform = plan(input({ tokens: sym }), V2);
		expect(uniform.reason).toBe("quoted");
		expect(ladderSummary(uniform)).toEqual([
			[A, 0, 0.48, 5],
			[B, 0, 0.48, 5],
			[A, 1, 0.47, 5],
			[B, 1, 0.47, 5],
			[A, 2, 0.46, 5],
			[B, 2, 0.46, 5],
		]);
		expect(uniform.diagnostics.levelsEmitted).toEqual([3, 3]);
		expect(uniform.diagnostics.levelPruneReason).toBeNull();

		const custom = plan(input({ tokens: sym }), {
			...V2,
			levelStepTicks: 2,
			levelSizeShares: [5, 7, 10],
		});
		expect(ladderSummary(custom)).toEqual([
			[A, 0, 0.48, 5],
			[B, 0, 0.48, 5],
			[A, 1, 0.46, 7],
			[B, 1, 0.46, 7],
			[A, 2, 0.44, 10],
			[B, 2, 0.44, 10],
		]);
		for (let k = 0; k < 3; k += 1) {
			const pair = custom.quotes.filter((q) => q.level === k);
			expect(
				(pair[0]?.limitPrice ?? 0) + (pair[1]?.limitPrice ?? 0),
			).toBeLessThanOrEqual(V2.pairSum + 1e-9);
			expect(pair[0]?.limitPrice).toBeLessThan(0.51);
			expect(pair[1]?.limitPrice).toBeLessThan(0.51);
		}
	});

	it("enforces unmatched held VWAP guard across every level even if realizedLegCap=false, and raises cheaper deeper levels to >= $1 venue floor", () => {
		// Unmatched A (5 @ 0.62 -> capB = 0.37): B caps at 0.37, 0.36, 0.35 across levels 0..2; skew=round(2*5/100)=0.
		const heavyBook = [
			token(A, "Spurs", 0.59, 0.61), // mid 0.60, h=1c -> base 0.59
			token(B, "Celtics", 0.39, 0.41), // mid 0.40, h=1c -> base 0.39 -> VWAP cap 0.37
		];
		const vwapGuarded = plan(
			input({
				tokens: heavyBook,
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 3.1 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...V2,
				cancelP95Ms: 1_500, // h = 1c
				inventoryCapShares: 100,
				realizedLegCap: false,
			},
		);
		expect(ladderSummary(vwapGuarded)).toEqual([
			[A, 0, 0.59, 5],
			[B, 0, 0.37, 5],
			[A, 1, 0.58, 5],
			[B, 1, 0.36, 5],
			[A, 2, 0.57, 5],
			[B, 2, 0.35, 5],
		]);
		expect(vwapGuarded.diagnostics.realizedLegCaps).toEqual([null, 0.37]);

		// Venue $1 minimum raises cheaper deeper levels: A mid=0.22, h=1c -> A0=0.21 (5sh), A1=0.20 (5sh), A2=0.19 (6sh).
		const cheapA = [
			token(A, "Underdog", 0.21, 0.23),
			token(B, "Favorite", 0.77, 0.79),
		];
		const floored = plan(input({ tokens: cheapA }), {
			...V2,
			cancelP95Ms: 1_500,
		});
		expect(ladderSummary(floored)).toEqual([
			[A, 0, 0.21, 5],
			[B, 0, 0.77, 5],
			[A, 1, 0.2, 5],
			[B, 1, 0.76, 5],
			[A, 2, 0.19, 6],
			[B, 2, 0.75, 6],
		]);
		for (const q of floored.quotes) {
			expect(q.sizeUsdc).toBeGreaterThanOrEqual(
				MARKET_MAKER_VENUE_MIN_ORDER_USDC - 1e-9,
			);
		}
	});

	it("omits incremental levels >= k deterministically when cumulative marketCapUsd, inventoryCapShares, or below_tick is reached", () => {
		const sym = [
			token(A, "Lakers", 0.49, 0.51),
			token(B, "Celtics", 0.49, 0.51),
		];
		// marketCapUsd = 10: k=0 (4.80) + k=1 (4.70) = 9.50 <= 10; k=2 (+4.60 = 14.10) pruned cleanly.
		const capPruned = plan(input({ tokens: sym }), { ...V2, marketCapUsd: 10 });
		expect(capPruned.reason).toBe("quoted");
		expect(ladderSummary(capPruned)).toEqual([
			[A, 0, 0.48, 5],
			[B, 0, 0.48, 5],
			[A, 1, 0.47, 5],
			[B, 1, 0.47, 5],
		]);
		expect(capPruned.diagnostics).toMatchObject({
			plannedCostUsdc: 9.5,
			levelsEmitted: [2, 2],
			levelPruneReason: "market_cap",
		});

		// Level-size [5, 8, 5] under inventoryCapShares = 10 prunes BOTH k=1 and k=2 deterministically (>= k).
		const monotonicCap = plan(input({ tokens: sym }), {
			...V2,
			inventoryCapShares: 10,
			levelSizeShares: [5, 8, 5],
		});
		expect(ladderSummary(monotonicCap)).toEqual([
			[A, 0, 0.48, 5],
			[B, 0, 0.48, 5],
		]);
		expect(monotonicCap.diagnostics).toMatchObject({
			levelsEmitted: [1, 1],
			levelPruneReason: "inventory_cap",
		});

		// Asymmetric inventoryCapShares = 15 with unmatched A = 5 -> A gets k=0,1 (5+10=15), omits A:2; B gets k=0,1,2.
		const asymInv = plan(
			input({
				tokens: sym,
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.4 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V2, inventoryCapShares: 15 },
		);
		expect(asymInv.reason).toBe("quoted");
		expect(asymInv.quotes.map((q) => [q.tokenId, q.level])).toEqual([
			[A, 0],
			[B, 0],
			[A, 1],
			[B, 1],
			[B, 2],
		]);
		expect(asymInv.diagnostics).toMatchObject({
			levelsEmitted: [2, 3],
			levelPruneReason: "inventory_cap",
		});

		// Paired floor at k=2 (0.19) is 6 shares (breaches both A=5+10+6 and B=0+10+6);
		// solo floor for B (0.74) is 5 shares (0+10+5<=15), so B:2 still emits cleanly!
		const asymmetricFloor = [
			token(A, "Underdog", 0.22, 0.24), // mid 0.23, h=1 -> base 0.22, skew -1 -> A0=0.21, A1=0.20, A2=0.19 (6sh)
			token(B, "Favorite", 0.76, 0.78), // mid 0.77, h=1 -> B0=0.76, B1=0.75, B2=0.74 (5sh)
		];
		const soloFallback = plan(
			input({
				tokens: asymmetricFloor,
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 1.0 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V2, cancelP95Ms: 1_500, inventoryCapShares: 15 },
		);
		expect(
			soloFallback.quotes.map((q) => [q.tokenId, q.level, q.shares]),
		).toEqual([
			[A, 0, 5],
			[B, 0, 5],
			[A, 1, 5],
			[B, 1, 5],
			[B, 2, 5],
		]);
		expect(soloFallback.diagnostics).toMatchObject({
			levelsEmitted: [2, 3],
			levelPruneReason: "inventory_cap",
		});

		// Heavy A past cap at level 0 (unmatched 11 + size 5 = 16 > 15) -> reason="inventory_cap", B keeps 3 levels.
		const fullWithhold = plan(
			input({
				tokens: sym,
				account: {
					holdings: [{ tokenId: A, shares: 11, costUsdc: 5.28 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V2, inventoryCapShares: 15 },
		);
		expect(fullWithhold.reason).toBe("inventory_cap");
		expect(fullWithhold.diagnostics.withheldTokenId).toBe(A);
		expect(fullWithhold.quotes.map((q) => [q.tokenId, q.level])).toEqual([
			[B, 0],
			[B, 1],
			[B, 2],
		]);

		// Level-0 market_cap refusal retains unmatchedShares and cancels all resting multi-level orders.
		const capRefused = plan(
			input({
				tokens: sym,
				account: {
					holdings: [{ tokenId: A, shares: 20, costUsdc: 9 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
				ownOrders: [order("l0", A, 0.48), order("l1", A, 0.47)],
			}),
			{ ...V2, marketCapUsd: 10, inventoryCapShares: 25 },
		);
		expect(capRefused).toMatchObject({
			reason: "market_cap",
			detail: "planned_plus_held",
			intents: [],
		});
		expect(capRefused.diagnostics.unmatchedShares).toEqual([20, 0]);
		expect(capRefused.cancels).toHaveLength(2);

		// Below-tick pruning: bidA0 = 0.02 -> k=0 (0.02), k=1 (0.01), k=2 omitted on A while B continues.
		const nearZero = [
			token(A, "Longshot", 0.02, 0.04, 0.01), // mid 0.03, h=1c -> A0=0.02
			token(B, "Lock", 0.96, 0.98, 0.01), // mid 0.97, h=1c -> B0=0.96
		];
		const tickPruned = plan(input({ tokens: nearZero }), {
			...V2,
			cancelP95Ms: 1_500,
			levels: 3,
			inventoryCapShares: 200,
			marketCapUsd: 500,
		});
		expect(
			tickPruned.quotes.map((q) => [q.tokenId, q.level, q.limitPrice]),
		).toEqual([
			[A, 0, 0.02],
			[B, 0, 0.96],
			[A, 1, 0.01],
			[B, 1, 0.95],
			[B, 2, 0.94],
		]);
		expect(tickPruned.diagnostics).toMatchObject({
			levelsEmitted: [2, 3],
			levelPruneReason: "below_tick",
		});
	});

	it("matches owned orders by (tokenId, level), retires removed levels, and enforces multi-level pause, quote-hold, and Rule 6 stale checks", () => {
		const sym = [
			token(A, "Lakers", 0.49, 0.51),
			token(B, "Celtics", 0.49, 0.51),
		];
		const initial = plan(input({ tokens: sym }), V2);
		const resting: MarketMakerOwnOrder[] = initial.quotes.map((q) => ({
			orderId: `ord-${q.tokenId}-${q.level}`,
			tokenId: q.tokenId,
			level: q.level,
			limitPrice: q.limitPrice,
			shares: q.shares,
		}));

		expect(plan(input({ tokens: sym, ownOrders: resting }), V2)).toMatchObject({
			status: "no_action",
			reason: "quoted",
			intents: [],
			cancels: [],
		});
		expect(
			staleOwnedBids({ nowMs: NOW, tokens: sym, ownOrders: resting }, V2),
		).toEqual([]);

		// Only level 1 size changes (5 -> 7): L0 & L2 keep resting; only L1 replaces.
		const partialDiff = plan(input({ tokens: sym, ownOrders: resting }), {
			...V2,
			levelSizeShares: [5, 7, 5],
		});
		expect(partialDiff.cancels).toEqual([
			{ orderId: "ord-1001-1", tokenId: A, level: 1, reason: "replaced" },
			{ orderId: "ord-1002-1", tokenId: B, level: 1, reason: "replaced" },
		]);
		expect(
			partialDiff.intents.map((q) => [q.tokenId, q.level, q.shares]),
		).toEqual([
			[A, 1, 7],
			[B, 1, 7],
		]);

		// Reducing levels from 3 -> 1 retires levels 1 and 2 cleanly.
		const retired = plan(input({ tokens: sym, ownOrders: resting }), {
			...V2,
			levels: 1,
		});
		expect(retired.cancels).toEqual([
			{ orderId: "ord-1001-1", tokenId: A, level: 1, reason: "replaced" },
			{ orderId: "ord-1001-2", tokenId: A, level: 2, reason: "replaced" },
			{ orderId: "ord-1002-1", tokenId: B, level: 1, reason: "replaced" },
			{ orderId: "ord-1002-2", tokenId: B, level: 2, reason: "replaced" },
		]);
		expect(retired.intents).toEqual([]);

		// Fair drop within 1 tick of A's L0 (0.48) flags A L0 stale immediately while L1 (0.47) & L2 (0.46) wait cleanly unless ask <= bid.
		const droppedSym = [
			token(A, "Lakers", 0.47, 0.49), // mid = 0.48 -> 0.48 - 0.48 = 0 < 0.01 (L0 stale), 0.48 - 0.47 = 0.01 >= 0.01 (L1 safe)
			token(B, "Celtics", 0.51, 0.53),
		];
		expect(
			staleOwnedBids(
				{ nowMs: NOW, tokens: droppedSym, ownOrders: resting },
				V2,
			).map((c) => [c.orderId, c.level, c.reason]),
		).toEqual([["ord-1001-0", 0, "stale_bid"]]);

		// Per-level quote-hold + recent fill pause across multi-level ladder.
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const gameKey = marketMakerGameStateKey(baseGame);
		const ladderCfg: MarketMakerConfig = {
			...V2,
			levels: 2,
			levelStepTicks: 1,
			levelSizeShares: [5, 7],
		};
		const metaResting: MarketMakerOwnOrder[] = [
			{
				orderId: "a0",
				tokenId: A,
				level: 0,
				limitPrice: 0.47,
				shares: 5,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.5,
				gameStateKeyAtPlacement: gameKey,
			},
			{
				orderId: "b0",
				tokenId: B,
				level: 0,
				limitPrice: 0.48,
				shares: 5,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.5,
				gameStateKeyAtPlacement: gameKey,
			},
			{
				orderId: "a1",
				tokenId: A,
				level: 1,
				limitPrice: 0.46,
				shares: 7,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.5,
				gameStateKeyAtPlacement: gameKey,
			},
			{
				orderId: "b1",
				tokenId: B,
				level: 1,
				limitPrice: 0.47,
				shares: 7,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.5,
				gameStateKeyAtPlacement: gameKey,
			},
		];
		// 1-tick fair shift (0.50 -> 0.51): |0.51 - 0.50| = 0.01 < requoteTicks(2) -> holds all 4 resting orders!
		const smallShift = [
			token(A, "Lakers", 0.5, 0.52),
			token(B, "Celtics", 0.48, 0.5),
		];
		expect(
			plan(input({ tokens: smallShift, ownOrders: metaResting }), ladderCfg),
		).toMatchObject({
			status: "no_action",
			reason: "quoted",
			intents: [],
			cancels: [],
		});

		// Recent fill on A cancels ALL A levels (`filled_leg_pause`) and bypasses hold on ALL B levels.
		const paused = plan(
			input({
				tokens: smallShift,
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.35 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					lastFillAtByToken: { [A]: NOW - 5_000 },
				},
				ownOrders: metaResting,
			}),
			{ ...ladderCfg, inventoryCapShares: 25 },
		);
		expect(paused.reason).toBe("filled_leg_pause");
		expect(
			paused.cancels
				.filter((c) => c.tokenId === A)
				.map((c) => [c.orderId, c.level, c.reason]),
		).toEqual([
			["a0", 0, "filled_leg_pause"],
			["a1", 1, "filled_leg_pause"],
		]);
		expect(paused.intents.map((q) => [q.tokenId, q.level])).toEqual([
			[B, 0],
			[B, 1],
		]);

		// staleOwnedBids guards invalid order.level or non-positive levelStepTicks.
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: sym,
					ownOrders: [
						{
							orderId: "bad-neg",
							tokenId: A,
							level: -1,
							limitPrice: 0.5,
							shares: 5,
						},
						{
							orderId: "bad-nan",
							tokenId: A,
							level: 1.5,
							limitPrice: 0.5,
							shares: 5,
						},
					],
				},
				ladderCfg,
			),
		).toEqual([]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: sym,
					ownOrders: [
						{ orderId: "a0", tokenId: A, level: 0, limitPrice: 0.5, shares: 5 },
					],
				},
				{ ...ladderCfg, levelStepTicks: -1 },
			),
		).toEqual([]);
	});

	it("emits multi-level orders and level-segmented decision telemetry through runtime", async () => {
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const runtime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "a-v2",
				billingAccountId: "acct-v2",
				createdByUserId: "user-v2",
				conditionId: CONDITION,
				tokens: [
					{ tokenId: A, outcome: "Lakers" },
					{ tokenId: B, outcome: "Celtics" },
				],
				config: { ...V2, levels: 2, levelStepTicks: 2 },
			},
			targetId: "t-v2",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: {
				current: () => ({
					conditionId: CONDITION,
					tokens: [
						token(A, "Lakers", 0.49, 0.51),
						token(B, "Celtics", 0.49, 0.51),
					],
					game: { ...baseGame, observedAtMs: NOW - 1_000 },
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			now: () => NOW,
		});
		await runtime.refreshAccount();
		const decision = await runtime.decide({
			nowMs: NOW,
			correlationId: "s-v2:1",
			trigger: { reason: "book_change", observedAtMs: NOW },
			ownOrders: [],
		});
		expect(
			decision.orders.map((o) => [o.tokenId, o.level, o.limitPrice]),
		).toEqual([
			[A, 0, 0.48],
			[B, 0, 0.48],
			[A, 1, 0.46],
			[B, 1, 0.46],
		]);
		expect(decision.record).toMatchObject({
			plan: {
				quote_levels: {
					levels_config: 2,
					level_step_ticks: 2,
					levels_emitted: [2, 2],
					prune_reason: null,
				},
			},
		});
	});

	it("never breaches inventoryCap in solo fallback, preserves withheld diagnostics on skewed/paused heavy legs, and refuses active crossing", () => {
		// 1. Level-0 asymmetric floor solo fallback: A needs 5sh (5+5<=10), B needs 7sh (0+7<=10), paired=7sh breaches A (5+7>10).
		const asymL0 = plan(
			input({
				tokens: [token(A, "Fav", 0.83, 0.85), token(B, "Dog", 0.15, 0.17)],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 4.15 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V2, levels: 1, inventoryCapShares: 10, cancelP95Ms: 1_500 },
		);
		expect(asymL0).toMatchObject({
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(asymL0.diagnostics.withheldTokenId).toBe(A);
		expect(asymL0.quotes.map((q) => [q.tokenId, q.level, q.shares])).toEqual([
			[B, 0, 7],
		]);

		// 2. Level-1 asymmetric floor solo fallback: A holds 2; L0 takes 6sh (A: 2+6=8<=13);
		// L1 solo floors A=5 (2+6+5=13<=13), B=7 (0+6+7=13<=13), paired=7 -> A@1 stops at inventory_cap, B@1 emits 7sh.
		const asymL1 = plan(
			input({
				tokens: [token(A, "Fav", 0.81, 0.83), token(B, "Dog", 0.17, 0.19)],
				account: {
					holdings: [{ tokenId: A, shares: 2, costUsdc: 1.62 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V2, levels: 2, inventoryCapShares: 13, cancelP95Ms: 1_500 },
		);
		expect(asymL1.quotes.map((q) => [q.tokenId, q.level, q.shares])).toEqual([
			[A, 0, 6],
			[B, 0, 6],
			[B, 1, 7],
		]);
		expect(asymL1.diagnostics).toMatchObject({
			levelsEmitted: [1, 2],
			levelPruneReason: "inventory_cap",
		});

		// 3. Heavy withheld leg skewed below 1 tick (or with huge $1 floor) still reports inventory_cap & never inflates B's size/cap.
		const skewedBelowTick = plan(
			input({
				tokens: [
					token(A, "Longshot", 0.02, 0.04),
					token(B, "Lock", 0.96, 0.98),
				],
				account: {
					holdings: [{ tokenId: A, shares: 101, costUsdc: 2.02 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{ ...V2, levels: 2, inventoryCapShares: 10, marketCapUsd: 200 },
		);
		expect(skewedBelowTick).toMatchObject({
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(skewedBelowTick.diagnostics).toMatchObject({
			withheldTokenId: A,
			sizeShares: 5,
			inventoryCapShares: 10,
			levelsEmitted: [0, 2],
		});
		expect(
			skewedBelowTick.quotes.map((q) => [q.tokenId, q.level, q.shares]),
		).toEqual([
			[B, 0, 5],
			[B, 1, 5],
		]);

		// 4. Heavy withheld leg under tight pairSum does not trigger false pair_too_dear, and prioritizes inventory_cap over filled_leg_pause.
		const withheldTightPair = plan(
			input({
				tokens: [
					token(A, "Lakers", 0.49, 0.51),
					token(B, "Celtics", 0.49, 0.51),
				],
				account: {
					holdings: [{ tokenId: A, shares: 11, costUsdc: 3.3 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					lastFillAtByToken: { [A]: NOW - 5_000 },
				},
			}),
			{
				...V2,
				levels: 2,
				pairSum: 0.95,
				inventoryCapShares: 10,
				cancelP95Ms: 1_500,
			},
		);
		expect(withheldTightPair).toMatchObject({
			reason: "inventory_cap",
			detail: "unmatched_shares",
		});
		expect(withheldTightPair.diagnostics.withheldTokenId).toBe(A);
		expect(withheldTightPair.quotes.map((q) => [q.tokenId, q.level])).toEqual([
			[B, 0],
			[B, 1],
		]);

		// 5. Fast-dropping ask below lagged 5s smoothed fair refuses would_cross (consistent with v1 NEVER_CROSS).
		const laggedAsk = [
			{
				...token(A, "Lakers", 0.44, 0.46),
				bookHistory: [
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 3_000 },
					{ bestBid: 0.49, bestAsk: 0.51, observedAtMs: NOW - 2_000 },
					{ bestBid: 0.44, bestAsk: 0.46, observedAtMs: NOW - 1_000 },
				],
			},
			token(B, "Celtics", 0.54, 0.56),
		];
		expect(
			plan(input({ tokens: laggedAsk }), { ...V2, cancelP95Ms: 1_500 }),
		).toMatchObject({
			reason: "would_cross",
			detail: "bid_at_or_above_ask",
			intents: [],
		});
	});
});
