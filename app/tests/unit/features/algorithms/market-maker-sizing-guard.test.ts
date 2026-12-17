// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Falsifiers for continuous v0.0x parameterization, dynamic equity sizing,
 * residual pair-VWAP guard, and fail-closed equity wiring (task.1791071113).
 */

import { describe, expect, it } from "vitest";

import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/algorithms";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	joinMarketMakerInput,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerOwnOrder,
	type MarketMakerPlan,
	type MarketMakerTokenFacts,
	marketMakerGameStateKey,
	resolveEffectiveMarketMakerParams,
	splitMarketMakerInput,
	staleOwnedBids,
} from "@/features/algorithms/market-maker";
import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";
import {
	createMarketMakerRuntime,
	marketMakerAccountFacts,
} from "@/features/algorithms/market-maker/runtime";

const NOW = Date.parse("2026-12-16T22:00:00.000Z");
const A = "1001";
const B = "1002";
const CONDITION = "0xcafe";
const REVISION = "0123456789abcdef0123456789abcdef01234567";

function token(
	tokenId: string,
	outcome: string,
	bid: number | null,
	ask: number | null,
	opts: {
		bestBidShares?: number | null;
		bestAskShares?: number | null;
		tickSize?: number;
		minOrderShares?: number;
		minOrderUsdc?: number | null;
		bookHistory?: MarketMakerTokenFacts["bookHistory"];
	} = {},
): MarketMakerTokenFacts {
	return {
		tokenId,
		outcome,
		book: {
			bestBid: bid,
			bestBidShares:
				opts.bestBidShares === undefined ? 200 : opts.bestBidShares,
			bestAsk: ask,
			bestAskShares:
				opts.bestAskShares === undefined ? 200 : opts.bestAskShares,
			observedAtMs: NOW - 200,
		},
		...(opts.bookHistory !== undefined
			? { bookHistory: opts.bookHistory }
			: {}),
		metadata: {
			tickSize: opts.tickSize ?? 0.01,
			minOrderShares: opts.minOrderShares ?? 5,
			minOrderUsdc: opts.minOrderUsdc === undefined ? 1 : opts.minOrderUsdc,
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
		tokens: [token(A, "TeamA", 0.49, 0.51), token(B, "TeamB", 0.49, 0.51)],
		game: {
			startedAtMs: NOW - 20 * 60_000,
			ended: false,
			period: "Q2",
			observedAtMs: NOW - 5_000,
		},
		account: {
			holdings: [],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		},
		ownOrders: [],
		...overrides,
	};
}

function order(
	orderId: string,
	tokenId: string,
	limitPrice: number,
	shares = 5,
	extra: Partial<MarketMakerOwnOrder> = {},
): MarketMakerOwnOrder {
	return {
		orderId,
		tokenId,
		level: 0,
		limitPrice,
		shares,
		...extra,
	};
}

const prices = (plan: MarketMakerPlan) =>
	plan.quotes.map((quote) => [quote.tokenId, quote.limitPrice]);

const V1: MarketMakerConfig = {
	...DEFAULT_MARKET_MAKER_CONFIG,
	engineVersion: "v1",
	realizedLegCap: false,
	cancelP95Ms: 5_000,
};

describe("continuous v0.0x parameterization & resolveEffectiveMarketMakerParams", () => {
	it("normalizes v0 and v1 presets and avoids promoting pure v0 or zero-override configs", () => {
		expect(
			resolveEffectiveMarketMakerParams(DEFAULT_MARKET_MAKER_CONFIG),
		).toEqual({
			quoteStyle: "pair_complement",
			fairWindowMs: 0,
			latencyOffsetScale: 0,
			inventorySkewTicks: 0,
			maxCancelP95Ms: null,
			filledLegPauseMs: 0,
			requoteTicks: 0,
			minHalfSpreadCents: 1,
			strictInventoryCap: false,
			asymmetricCancel: false,
			hedgeExemptMarketCap: false,
			applyRealizedLegCap: true,
			residualPairCap: true,
		});

		expect(
			resolveEffectiveMarketMakerParams({
				...DEFAULT_MARKET_MAKER_CONFIG,
				realizedLegCap: false,
				fairWindowMs: 0,
				latencyOffsetScale: 0,
				inventorySkewTicks: 0,
				maxCancelP95Ms: null,
				filledLegPauseMs: 0,
				requoteTicks: 0,
				equitySizing: {
					fractionOfEquity: 0.1,
					maxMarketCapUsd: 25,
					tailGuardGamma: 1,
					bookDepthFraction: 0.25,
					maxFloorMultiplier: 2,
				},
			}),
		).toMatchObject({
			quoteStyle: "pair_complement",
			applyRealizedLegCap: false,
		});

		expect(resolveEffectiveMarketMakerParams(V1)).toEqual({
			quoteStyle: "offset_from_fair",
			fairWindowMs: 5_000,
			latencyOffsetScale: 1,
			inventorySkewTicks: 2,
			maxCancelP95Ms: 30_000,
			filledLegPauseMs: 30_000,
			requoteTicks: 2,
			minHalfSpreadCents: 1,
			strictInventoryCap: true,
			asymmetricCancel: true,
			hedgeExemptMarketCap: true,
			applyRealizedLegCap: false,
			residualPairCap: true,
		});
	});

	it("promotes v0 with continuous pricing overrides to offset_from_fair and drops realizedLegCap", () => {
		const promoted = resolveEffectiveMarketMakerParams({
			...DEFAULT_MARKET_MAKER_CONFIG,
			realizedLegCap: true,
			fairWindowMs: 2_000,
			inventorySkewTicks: 4,
		});
		expect(promoted).toMatchObject({
			quoteStyle: "offset_from_fair",
			fairWindowMs: 2_000,
			inventorySkewTicks: 4,
			maxCancelP95Ms: null,
			applyRealizedLegCap: false,
		});

		// Promoted v0 with minHalfSpreadCents=2 does not require cancelP95Ms when maxCancelP95Ms=null
		// and does not apply v0 realizedLegCap.
		const plan = planTwoSidedQuotes(
			input({
				tokens: [token(A, "TeamA", 0.58, 0.6), token(B, "TeamB", 0.4, 0.42)],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 3.5 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...DEFAULT_MARKET_MAKER_CONFIG,
				realizedLegCap: true,
				minHalfSpreadCents: 2,
			},
		);
		expect(plan.reason).toBe("quoted");
		expect(plan.diagnostics.realizedLegCaps).toEqual([null, null]);
		expect(prices(plan)).toEqual([
			[A, 0.57],
			[B, 0.39],
		]);
	});

	it("applies fairWindowMs, latencyOffsetScale, maxCancelP95Ms, and inventorySkewTicks continuously", () => {
		// 1. fairWindowMs=0 ignores 5s bookHistory (even 3+ spiking frames) and uses latestMid.
		const spikeTokens = [
			token(A, "TeamA", 0.56, 0.58, {
				bookHistory: [
					{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 4_000 },
					{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 2_000 },
					{ bestBid: 0.56, bestAsk: 0.58, observedAtMs: NOW - 200 },
				],
			}),
			token(B, "TeamB", 0.42, 0.44),
		];
		const zeroWindowPlan = planTwoSidedQuotes(input({ tokens: spikeTokens }), {
			...V1,
			fairWindowMs: 0,
			cancelP95Ms: 1_000,
		});
		expect(zeroWindowPlan.diagnostics.fairA).toBe(0.57);
		expect(prices(zeroWindowPlan)).toEqual([
			[A, 0.56],
			[B, 0.42],
		]);

		// fairWindowMs=2_500 includes [NOW - 2500, NOW], ignoring NOW - 4000, so only 2 frames remain -> latestMid = 0.57.
		// With velocityPauseCents=9 (8c < 9c) it quotes, while fairWindowMs=1_500 excludes NOW - 2000 too so velocityPauseCents=6 quotes!
		const narrowWindow = planTwoSidedQuotes(input({ tokens: spikeTokens }), {
			...V1,
			fairWindowMs: 2_500,
			velocityPauseCents: 9,
			cancelP95Ms: 1_000,
		});
		expect(narrowWindow.reason).toBe("quoted");
		expect(narrowWindow.diagnostics.fairA).toBe(0.57);

		const tighterWindow = planTwoSidedQuotes(input({ tokens: spikeTokens }), {
			...V1,
			fairWindowMs: 1_500,
			velocityPauseCents: 6,
			cancelP95Ms: 1_000,
		});
		expect(tighterWindow.reason).toBe("quoted");
		expect(tighterWindow.diagnostics.fairA).toBe(0.57);

		// 2. maxCancelP95Ms=null skips latency refusal and uses minHalfSpreadCents directly;
		//    positive maxCancelP95Ms enforces custom latency ceiling.
		const noLatencyRefusal = planTwoSidedQuotes(input(), {
			...V1,
			cancelP95Ms: null,
			maxCancelP95Ms: null,
			minHalfSpreadCents: 2,
		});
		expect(noLatencyRefusal.reason).toBe("quoted");
		expect(prices(noLatencyRefusal)).toEqual([
			[A, 0.48],
			[B, 0.48],
		]);

		expect(
			planTwoSidedQuotes(input(), {
				...V1,
				cancelP95Ms: 15_001,
				maxCancelP95Ms: 15_000,
			}),
		).toMatchObject({
			status: "no_action",
			reason: "latency_too_slow",
			detail: "cancel_p95_above_max",
		});

		// 3. latencyOffsetScale scales rawH: at cancelP95Ms=30_000 (rawH=4c), scale=0.5 -> h=2c; scale=1.5 -> h=6c.
		expect(
			prices(
				planTwoSidedQuotes(input(), {
					...V1,
					cancelP95Ms: 30_000,
					latencyOffsetScale: 0.5,
				}),
			),
		).toEqual([
			[A, 0.48],
			[B, 0.48],
		]);
		expect(
			prices(
				planTwoSidedQuotes(input(), {
					...V1,
					cancelP95Ms: 30_000,
					latencyOffsetScale: 1.5,
				}),
			),
		).toEqual([
			[A, 0.44],
			[B, 0.44],
		]);

		// 4. inventorySkewTicks=4 with n=5, cap=10 -> skew = round(4*5/10) = 2 ticks!
		const skewed = planTwoSidedQuotes(
			input({
				tokens: [token(A, "TeamA", 0.58, 0.62), token(B, "TeamB", 0.38, 0.42)],
				account: {
					holdings: [{ tokenId: A, shares: 5, costUsdc: 2.9 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
			}),
			{
				...V1,
				cancelP95Ms: 5_000, // base h=2c -> [0.58, 0.38], +/- 2 ticks -> [0.56, 0.39 (capped at fair-1t)]
				inventorySkewTicks: 4,
			},
		);
		expect(prices(skewed)).toEqual([
			[A, 0.56],
			[B, 0.39],
		]);
	});

	it("keeps staleOwnedBids aligned with resolveEffectiveMarketMakerParams across v0.0x and v1 modes", () => {
		const v0PromotedCfg: MarketMakerConfig = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			fairWindowMs: 3_000,
			minHalfSpreadCents: 1,
		};
		const steadyTokens = [
			token(A, "TeamA", 0.52, 0.54, {
				bookHistory: [
					{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 2_000 },
					{ bestBid: 0.48, bestAsk: 0.5, observedAtMs: NOW - 1_000 },
					{ bestBid: 0.52, bestAsk: 0.54, observedAtMs: NOW - 200 },
				],
			}),
			token(B, "TeamB", 0.46, 0.51),
		];
		const promotedPlan = planTwoSidedQuotes(
			input({ tokens: steadyTokens }),
			v0PromotedCfg,
		);
		// asymmetricCancel=false on promoted v0 -> both legs anchor to median 0.49 / 0.51 -> bids [0.48, 0.50]
		expect(prices(promotedPlan)).toEqual([
			[A, 0.48],
			[B, 0.5],
		]);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: steadyTokens,
					ownOrders: promotedPlan.quotes.map((q, i) =>
						order(`p-${i}`, q.tokenId, q.limitPrice),
					),
				},
				v0PromotedCfg,
			),
		).toEqual([]);

		// On v1 with fairWindowMs=0, SAME_RULE_NO_CHURN holds against latestMid directly.
		const zeroWindowV1 = { ...V1, fairWindowMs: 0 };
		const zeroPlan = planTwoSidedQuotes(
			input({ tokens: steadyTokens }),
			zeroWindowV1,
		);
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: steadyTokens,
					ownOrders: zeroPlan.quotes.map((q, i) =>
						order(`z-${i}`, q.tokenId, q.limitPrice),
					),
				},
				zeroWindowV1,
			),
		).toEqual([]);
		// Resting bid at 0.50 on B is stale under latestMidB=0.47 -> stale_bid!
		expect(
			staleOwnedBids(
				{
					nowMs: NOW,
					tokens: steadyTokens,
					ownOrders: [order("stale-b", B, 0.5)],
				},
				zeroWindowV1,
			),
		).toEqual([
			{ orderId: "stale-b", tokenId: B, level: 0, reason: "stale_bid" },
		]);
	});
});

describe("dynamic equity & breadth-first sizing (equitySizing + account.equityUsd)", () => {
	const equitySizing = {
		fractionOfEquity: 0.1,
		maxMarketCapUsd: 25,
		tailGuardGamma: 1,
		bookDepthFraction: 0.25,
		maxFloorMultiplier: 2,
	};

	it("validates account.equityUsd strictly and preserves legacy snapshot hashes when undefined", () => {
		for (const badEquity of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(
				planTwoSidedQuotes(
					input({
						account: {
							holdings: [],
							foreignExposure: [],
							observedAtMs: NOW - 1_000,
							equityUsd: badEquity,
						},
					}),
					{ ...V1, equitySizing },
				),
			).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				detail: "account_equity",
			});
		}

		const def = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];
		const baseInput = input();
		const explicitUndefInput = input({
			account: {
				holdings: [],
				foreignExposure: [],
				observedAtMs: NOW - 1_000,
				equityUsd: undefined,
			},
		});
		const withEquityInput = input({
			account: {
				holdings: [],
				foreignExposure: [],
				observedAtMs: NOW - 1_000,
				equityUsd: 200,
			},
		});

		const splitUndef = splitMarketMakerInput(explicitUndefInput);
		expect(Object.hasOwn(splitUndef.facts.account ?? {}, "equityUsd")).toBe(
			false,
		);
		expect(joinMarketMakerInput(splitUndef.facts, splitUndef.runFacts)).toEqual(
			baseInput,
		);

		const splitEq = splitMarketMakerInput(withEquityInput);
		expect(splitEq.facts.account?.equityUsd).toBe(200);
		expect(joinMarketMakerInput(splitEq.facts, splitEq.runFacts)).toEqual(
			withEquityInput,
		);

		const evalBase = evaluateAlgorithm({
			definition: def,
			input: baseInput,
			config: V1,
			implementationRevision: REVISION,
			assignmentId: "a-1",
			correlationId: "c-1",
		});
		const evalUndef = evaluateAlgorithm({
			definition: def,
			input: explicitUndefInput,
			config: V1,
			implementationRevision: REVISION,
			assignmentId: "a-1",
			correlationId: "c-1",
		});
		const evalEq = evaluateAlgorithm({
			definition: def,
			input: withEquityInput,
			config: V1,
			implementationRevision: REVISION,
			assignmentId: "a-1",
			correlationId: "c-1",
		});
		expect(evalUndef.lineage.input_snapshot_id).toBe(
			evalBase.lineage.input_snapshot_id,
		);
		expect(evalEq.lineage.input_snapshot_id).not.toBe(
			evalBase.lineage.input_snapshot_id,
		);
	});

	it("scales proportionally with equityUsd up to maxMarketCapUsd, attenuates tails, and caps at bookDepthFraction", () => {
		// Fair=0.50 -> bids [0.48, 0.48] (pairBidCost=0.96), attenuation = (4*0.5*0.5)^1 = 1.
		// equity=150 * 0.1 = $15 -> floor(15 / 0.96) = 15 shares.
		const eq150 = planTwoSidedQuotes(
			input({
				account: {
					holdings: [],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					equityUsd: 150,
				},
			}),
			{ ...V1, inventoryCapShares: 50, equitySizing },
		);
		expect(eq150.reason).toBe("quoted");
		expect(eq150.quotes.map((q) => q.shares)).toEqual([15, 15]);

		// equity=1000 * 0.1 = $100 -> capped by maxMarketCapUsd=$25 -> floor(25 / 0.96) = 26 shares.
		const cappedByMaxMarket = planTwoSidedQuotes(
			input({
				account: {
					holdings: [],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					equityUsd: 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 50, equitySizing },
		);
		expect(cappedByMaxMarket.quotes.map((q) => q.shares)).toEqual([26, 26]);

		// Tail attenuation: fair=0.10 -> 4*0.1*0.9 = 0.36; bids [0.08, 0.88] -> pairBidCost=0.96.
		// budget=25 -> rawTarget = (25 / 0.96) * 0.36 = 9.375 -> targetShares=9; venueFloorShares=ceil(1/0.08)=13.
		// 13 <= 2 * 9 (18) -> size = max(9, 13) = 13!
		const tailAtten = planTwoSidedQuotes(
			input({
				tokens: [
					token(A, "Dog", 0.09, 0.11, { bestBidShares: 200 }),
					token(B, "Fav", 0.89, 0.91, { bestBidShares: 200 }),
				],
				account: {
					holdings: [],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					equityUsd: 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 50, equitySizing },
		);
		expect(tailAtten.reason).toBe("quoted");
		expect(tailAtten.quotes.map((q) => q.shares)).toEqual([13, 13]);

		// Book depth cap: minBestBidShares=40 * 0.25 = 10 shares (< rawTarget 26).
		const depthCapped = planTwoSidedQuotes(
			input({
				tokens: [
					token(A, "TeamA", 0.49, 0.51, { bestBidShares: 40 }),
					token(B, "TeamB", 0.49, 0.51, { bestBidShares: 200 }),
				],
				account: {
					holdings: [],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					equityUsd: 1_000,
				},
			}),
			{ ...V1, inventoryCapShares: 50, equitySizing },
		);
		expect(depthCapped.quotes.map((q) => q.shares)).toEqual([10, 10]);

		// tailGuardGamma=0 disables tail attenuation even at extreme odds (0.10/0.90),
		// and config.marketCapUsd bounds budget when smaller than es.maxMarketCapUsd.
		const unattenuatedV0 = planTwoSidedQuotes(
			input({
				tokens: [
					token(A, "Dog", 0.09, 0.11, { bestBidShares: 200 }),
					token(B, "Fav", 0.89, 0.91, { bestBidShares: 200 }),
				],
				account: {
					holdings: [],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					equityUsd: 1_000,
				},
			}),
			{
				...DEFAULT_MARKET_MAKER_CONFIG,
				marketCapUsd: 20,
				inventoryCapShares: 50,
				equitySizing: { ...equitySizing, tailGuardGamma: 0 },
			},
		);
		expect(unattenuatedV0.reason).toBe("quoted");
		// bids [0.09, 0.90], pairBidCost=0.99, budget=min(100, 25, 20)=20 -> floor(20/0.99)=20
		expect(unattenuatedV0.quotes.map((q) => q.shares)).toEqual([20, 20]);
	});

	it("refuses missing_book_depth and min_size_exceeds_budget, and fails closed with missing_facts account_equity when equityUsd is absent", () => {
		// Missing or zero bestBidShares on an active side refuses below_floor (missing_book_depth) & cancels resting orders.
		expect(
			planTwoSidedQuotes(
				input({
					tokens: [
						token(A, "TeamA", 0.49, 0.51, { bestBidShares: null }),
						token(B, "TeamB", 0.49, 0.51, { bestBidShares: 200 }),
					],
					account: {
						holdings: [],
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
						equityUsd: 200,
					},
					ownOrders: [order("o-a", A, 0.47)],
				}),
				{ ...V1, equitySizing },
			),
		).toMatchObject({
			status: "ready",
			reason: "below_floor",
			detail: "missing_book_depth",
			intents: [],
			cancels: [{ orderId: "o-a", tokenId: A, reason: "below_floor" }],
		});

		// Withheld heavy side with 0 bestBidShares does NOT block active hedging side with depth!
		const oneSidedDepth = planTwoSidedQuotes(
			input({
				tokens: [
					token(A, "TeamA", 0.49, 0.51, { bestBidShares: 0 }),
					token(B, "TeamB", 0.49, 0.51, { bestBidShares: 40 }),
				],
				account: {
					holdings: [{ tokenId: A, shares: 10, costUsdc: 4.8 }],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
					equityUsd: 100,
				},
			}),
			{ ...V1, inventoryCapShares: 10, equitySizing },
		);
		expect(oneSidedDepth.reason).toBe("inventory_cap");
		expect(oneSidedDepth.quotes.map((q) => [q.tokenId, q.shares])).toEqual([
			[B, 10],
		]);

		// Small budget where targetShares=2 and venueFloorShares=5 > 1.5*2 -> min_size_exceeds_budget
		expect(
			planTwoSidedQuotes(
				input({
					account: {
						holdings: [],
						foreignExposure: [],
						observedAtMs: NOW - 1_000,
						equityUsd: 20, // 20 * 0.1 = $2 -> floor(2 / 0.96) = 2 shares; venueFloor=5 > 1.5*2=3
					},
					ownOrders: [order("o-a", A, 0.47)],
				}),
				{ ...V1, equitySizing: { ...equitySizing, maxFloorMultiplier: 1.5 } },
			),
		).toMatchObject({
			status: "ready",
			reason: "below_floor",
			detail: "min_size_exceeds_budget",
			intents: [],
			cancels: [{ orderId: "o-a", tokenId: A, reason: "below_floor" }],
		});

		// When equitySizing is set and account.equityUsd is absent, fail closed (zero silent fallback to sizeShares).
		for (const ownOrders of [[], [order("o-a", A, 0.48)]]) {
			expect(
				planTwoSidedQuotes(input({ ownOrders }), {
					...V1,
					sizeShares: 7,
					equitySizing,
				}),
			).toMatchObject({
				status: "blocked",
				reason: "missing_facts",
				detail: "account_equity",
				quotes: [],
				intents: [],
				cancels: [],
			});
		}

		// When equitySizing is omitted, uses config.sizeShares without requiring equityUsd.
		const fixedSize = planTwoSidedQuotes(input(), {
			...V1,
			sizeShares: 7,
		});
		expect(fixedSize.reason).toBe("quoted");
		expect(fixedSize.quotes.map((q) => q.shares)).toEqual([7, 7]);
	});
});

describe("runtime readAccountEquity wiring & fail-closed guarantees", () => {
	const equitySizing = {
		fractionOfEquity: 0.1,
		maxMarketCapUsd: 25,
		tailGuardGamma: 1,
		bookDepthFraction: 0.25,
		maxFloorMultiplier: 2,
	};

	const baseAssignment = {
		assignmentId: "a-equity",
		billingAccountId: "acct-equity",
		createdByUserId: "user-equity",
		conditionId: CONDITION,
		tokens: [
			{ tokenId: A, outcome: "TeamA" },
			{ tokenId: B, outcome: "TeamB" },
		],
	};

	function makeFactsFeed(tokens = input().tokens) {
		return {
			current: () => ({
				conditionId: CONDITION,
				tokens,
				game: input().game,
			}),
			subscribe: () => () => {},
			stop: () => {},
		};
	}

	it("marketMakerAccountFacts attaches equityUsd only for finite positive numbers", () => {
		expect(marketMakerAccountFacts([], "t-mm", NOW).equityUsd).toBeUndefined();
		expect(
			Object.hasOwn(marketMakerAccountFacts([], "t-mm", NOW), "equityUsd"),
		).toBe(false);
		for (const bad of [null, undefined, 0, -10, Number.NaN, Infinity]) {
			const facts = marketMakerAccountFacts([], "t-mm", NOW, bad);
			expect(facts.equityUsd).toBeUndefined();
			expect(Object.hasOwn(facts, "equityUsd")).toBe(false);
		}
		expect(marketMakerAccountFacts([], "t-mm", NOW, 250).equityUsd).toBe(250);
	});

	it("refreshes equity alongside exposure for decide & frameCancels, and fails closed when unavailable or rejected", async () => {
		let equityResponse: number | null | "throw" = 150;
		let equityCalls = 0;
		const runtime = createMarketMakerRuntime({
			assignment: {
				...baseAssignment,
				config: { ...V1, inventoryCapShares: 50, equitySizing },
			},
			targetId: "t-mm",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: makeFactsFeed(),
			readMarketExposure: async () => [],
			readAccountEquity: async () => {
				equityCalls += 1;
				if (equityResponse === "throw") {
					throw new Error("rpc timeout");
				}
				return equityResponse;
			},
			now: () => NOW,
		});

		await runtime.refreshAccount();
		expect(equityCalls).toBe(1);
		const dec150 = await runtime.decide({
			nowMs: NOW,
			correlationId: "eq:1",
			trigger: { reason: "resync", observedAtMs: NOW },
			ownOrders: [],
		});
		expect(dec150.reason).toBe("quoted");
		expect(dec150.orders.map((o) => o.shares)).toEqual([15, 15]);
		expect(
			(
				dec150.inputSnapshot.canonical_input as {
					account?: { equityUsd?: number };
				}
			).account?.equityUsd,
		).toBe(150);

		// Matching 15-share resting orders are kept on frameCancels (same equityUsd passed through).
		expect(
			runtime.frameCancels({
				nowMs: NOW,
				correlationId: "eq:frame:1",
				trigger: { reason: "book_change", observedAtMs: NOW },
				ownOrders: [
					{
						clientOrderId: "c-a",
						fillId: "f-a",
						orderId: "o-a",
						tokenId: A,
						level: 0,
						limitPrice: 0.48,
						shares: 15,
						placedAtMs: NOW - 500,
					},
					{
						clientOrderId: "c-b",
						fillId: "f-b",
						orderId: "o-b",
						tokenId: B,
						level: 0,
						limitPrice: 0.48,
						shares: 15,
						placedAtMs: NOW - 500,
					},
				],
			}),
		).toBeNull();

		// When readAccountEquity rejects on a subsequent refresh, equity resets to null (never keeps stale 150) -> blocked missing_facts/account_equity!
		equityResponse = "throw";
		await runtime.refreshAccount();
		expect(equityCalls).toBe(2);
		const decAfterReject = await runtime.decide({
			nowMs: NOW,
			correlationId: "eq:2",
			trigger: { reason: "resync", observedAtMs: NOW },
			ownOrders: [],
		});
		expect(decAfterReject).toMatchObject({
			status: "blocked",
			reason: "missing_facts",
			detail: "account_equity",
		});
		const frameAfterReject = runtime.frameCancels({
			nowMs: NOW,
			correlationId: "eq:frame:2",
			trigger: { reason: "book_change", observedAtMs: NOW },
			ownOrders: [
				{
					clientOrderId: "c-a",
					fillId: "f-a",
					orderId: "o-a",
					tokenId: A,
					level: 0,
					limitPrice: 0.48,
					shares: 15,
					placedAtMs: NOW - 500,
				},
			],
		});
		expect(frameAfterReject).toMatchObject({
			status: "blocked",
			reason: "missing_facts",
			detail: "account_equity",
		});

		// Null / non-positive equity also fails closed.
		for (const bad of [null, 0, -5, Number.NaN]) {
			equityResponse = bad;
			await runtime.refreshAccount();
			expect(
				await runtime.decide({
					nowMs: NOW,
					correlationId: "eq:bad",
					trigger: { reason: "resync", observedAtMs: NOW },
					ownOrders: [],
				}),
			).toMatchObject({
				status: "blocked",
				reason: "missing_facts",
				detail: "account_equity",
			});
		}
	});

	it("fails closed when equitySizing is set and readAccountEquity is omitted, and skips readAccountEquity when equitySizing is unset", async () => {
		const runtimeMissingReader = createMarketMakerRuntime({
			assignment: {
				...baseAssignment,
				config: { ...V1, equitySizing },
			},
			targetId: "t-mm",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: makeFactsFeed(),
			readMarketExposure: async () => [],
			now: () => NOW,
		});
		await runtimeMissingReader.refreshAccount();
		expect(
			await runtimeMissingReader.decide({
				nowMs: NOW,
				correlationId: "eq:omitted",
				trigger: { reason: "resync", observedAtMs: NOW },
				ownOrders: [],
			}),
		).toMatchObject({
			status: "blocked",
			reason: "missing_facts",
			detail: "account_equity",
		});

		let readCalled = false;
		const runtimeFixed = createMarketMakerRuntime({
			assignment: {
				...baseAssignment,
				config: V1,
			},
			targetId: "t-mm",
			implementationRevision: REVISION,
			plannerDigest: "f".repeat(40),
			facts: makeFactsFeed(),
			readMarketExposure: async () => [],
			readAccountEquity: async () => {
				readCalled = true;
				return 500;
			},
			now: () => NOW,
		});
		await runtimeFixed.refreshAccount();
		expect(readCalled).toBe(false);
		const decFixed = await runtimeFixed.decide({
			nowMs: NOW,
			correlationId: "eq:fixed",
			trigger: { reason: "resync", observedAtMs: NOW },
			ownOrders: [],
		});
		expect(decFixed.reason).toBe("quoted");
		expect(decFixed.orders.map((o) => o.shares)).toEqual([5, 5]);
		expect(
			Object.hasOwn(
				(decFixed.inputSnapshot.canonical_input as { account?: object })
					.account ?? {},
				"equityUsd",
			),
		).toBe(false);
	});
});

describe("residualPairCap cumulative pair-VWAP guard across pricing and Rule 6 quoteHold", () => {
	it("clamps light-leg hedge bids and rejects stale quoteHold orders when prior matched overpay tightens residualCap", () => {
		const baseGame = input().game as NonNullable<MarketMakerInput["game"]>;
		const gameKey = marketMakerGameStateKey(baseGame);
		// Prior fills: 15 A @ 0.60 ($9.00) and 10 B @ 0.45 ($4.50).
		// Unmatched A = 5.
		// averageCap = 1.01 - 0.60 = 0.41.
		// residualCap = (1.01 * 15 - 9.00 - 4.50) / 5 = 1.65 / 5 = 0.33.
		const overpaidAccount = {
			holdings: [
				{ tokenId: A, shares: 15, costUsdc: 9.0 },
				{ tokenId: B, shares: 10, costUsdc: 4.5 },
			],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		};
		// Book fairA = 0.60, fairB = 0.40 -> base bidB = 0.39, skewed up = 0.39.
		// Resting B order at 0.38 has valid fairAtPlacement (within 2 ticks) & gameKey,
		// so quoteHold would hold 0.38 if not blocked by residualPairCap (0.33)!
		const tokens = [
			token(A, "TeamA", 0.59, 0.61),
			token(B, "TeamB", 0.39, 0.41),
		];
		const restingHoldOrders: MarketMakerOwnOrder[] = [
			{
				orderId: "hold-a",
				tokenId: A,
				level: 0,
				limitPrice: 0.58,
				shares: 5,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.6,
				gameStateKeyAtPlacement: gameKey,
			},
			{
				orderId: "hold-b",
				tokenId: B,
				level: 0,
				limitPrice: 0.38,
				shares: 5,
				placedAtMs: NOW - 10_000,
				fairAtPlacement: 0.4,
				gameStateKeyAtPlacement: gameKey,
			},
		];

		// With residualPairCap enabled (default true): drops hold on 0.38 and re-prices B to 0.33!
		const guarded = planTwoSidedQuotes(
			input({
				tokens,
				account: overpaidAccount,
				ownOrders: restingHoldOrders,
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				inventoryCapShares: 10,
				maxHedgePairSum: 1.01,
			},
		);
		expect(guarded.reason).toBe("quoted");
		expect(prices(guarded)).toEqual([
			[A, 0.58],
			[B, 0.33],
		]);
		expect(guarded.cancels).toEqual([
			{ orderId: "hold-b", tokenId: B, level: 0, reason: "replaced" },
		]);
		// Cumulative pair VWAP if B fills 5 @ 0.33: (9.0 + 4.5 + 1.65) / 15 = 15.15 / 15 = 1.01!
		expect((9.0 + 4.5 + 5 * 0.33) / 15).toBeLessThanOrEqual(1.01 + 1e-9);

		// With residualPairCap: false, only averageCap (0.41) applies, so resting B @ 0.38 holds cleanly!
		const unguarded = planTwoSidedQuotes(
			input({
				tokens,
				account: overpaidAccount,
				ownOrders: restingHoldOrders,
			}),
			{
				...V1,
				cancelP95Ms: 1_500,
				inventoryCapShares: 10,
				maxHedgePairSum: 1.01,
				residualPairCap: false,
			},
		);
		expect(unguarded).toMatchObject({
			status: "no_action",
			reason: "quoted",
			intents: [],
			cancels: [],
		});
	});
});
