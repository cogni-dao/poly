// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { hashCanonical, MarketMakerConfigSchema } from "@/features/algorithms";
import {
	POLY_MAKER_CORE_CONFIG,
	POLY_MAKER_INTELLIGENT_CONFIG,
	POLY_MAKER_OSCILLATOR_CYCLE_CONFIG,
	planLogitOscillatorCycle,
	planV3Intelligent,
	staleOwnedV3Bids,
} from "@/features/algorithms/market-maker";
import {
	MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST,
	MARKET_MAKER_V3_PLANNER_DIGEST,
	plannerDigestForPolicy,
} from "@/features/algorithms/market-maker/runtime/planner-digest";
import type {
	MarketMakerV3Config,
	MarketMakerV3Input,
} from "@/features/algorithms/market-maker/v3-intelligent";

const NOW = 1_798_500_000_000;

function makeInput(
	overrides: Partial<MarketMakerV3Input> = {},
	tickSize = 0.01,
	bidA = 0.49,
	askA = 0.51,
	bidB = 0.49,
	askB = 0.51,
): MarketMakerV3Input {
	return {
		nowMs: NOW,
		conditionId: "0xabc123",
		tokens: [
			{
				tokenId: "tok-a",
				outcome: "YES",
				book: {
					bestBid: bidA,
					bestBidShares: 40,
					bestAsk: askA,
					bestAskShares: 40,
					observedAtMs: NOW,
				},
				bookHistory: [
					{
						bestBid: bidA - 0.01,
						bestAsk: askA - 0.01,
						observedAtMs: NOW - 4_000,
						bidDepthWithin2c: 100,
					},
					{
						bestBid: bidA + 0.01,
						bestAsk: askA + 0.01,
						observedAtMs: NOW - 2_000,
						bidDepthWithin2c: 100,
					},
					{
						bestBid: bidA,
						bestAsk: askA,
						observedAtMs: NOW,
						bidDepthWithin2c: 100,
					},
				],
				metadata: {
					tickSize,
					minOrderShares: 5,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: NOW,
				},
			},
			{
				tokenId: "tok-b",
				outcome: "NO",
				book: {
					bestBid: bidB,
					bestBidShares: 40,
					bestAsk: askB,
					bestAskShares: 40,
					observedAtMs: NOW,
				},
				bookHistory: [
					{
						bestBid: bidB + 0.01,
						bestAsk: askB + 0.01,
						observedAtMs: NOW - 4_000,
						bidDepthWithin2c: 100,
					},
					{
						bestBid: bidB - 0.01,
						bestAsk: askB - 0.01,
						observedAtMs: NOW - 2_000,
						bidDepthWithin2c: 100,
					},
					{
						bestBid: bidB,
						bestAsk: askB,
						observedAtMs: NOW,
						bidDepthWithin2c: 100,
					},
				],
				metadata: {
					tickSize,
					minOrderShares: 5,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: NOW,
				},
			},
		],
		game: {
			startedAtMs: NOW - 1_800_000,
			ended: false,
			period: "Q2",
			observedAtMs: NOW,
		},
		account: {
			holdings: [],
			foreignExposure: [],
			observedAtMs: NOW,
			lastFillAtByToken: {},
		},
		ownOrders: [],
		externalFair: null,
		endDateMs: NOW + 5_400_000,
		...overrides,
	};
}

const BASE_CFG = POLY_MAKER_OSCILLATOR_CYCLE_CONFIG as MarketMakerV3Config;

describe("logit-oscillator-cycle-maker", () => {
	it("parses cleanly with MarketMakerConfigSchema and rejects oscillator knobs outside cycleMode", () => {
		expect(() =>
			MarketMakerConfigSchema.parse(POLY_MAKER_OSCILLATOR_CYCLE_CONFIG),
		).not.toThrow();
		expect(() =>
			MarketMakerConfigSchema.parse({
				...POLY_MAKER_CORE_CONFIG,
				cycleMode: "logit_oscillator",
			}),
		).toThrow();
		expect(() =>
			MarketMakerConfigSchema.parse({
				...POLY_MAKER_INTELLIGENT_CONFIG,
				buyLadderLevels: 2,
			}),
		).toThrow();
	});

	it("is deterministic and byte-stable across repeated calls and order permutations", () => {
		const orders = [
			{
				orderId: "o2",
				tokenId: "tok-b",
				level: 0,
				limitPrice: 0.49,
				shares: 5,
				placedAtMs: NOW - 2_000,
				gameStateKeyAtPlacement: null,
				side: "BUY" as const,
			},
			{
				orderId: "o1",
				tokenId: "tok-a",
				level: 0,
				limitPrice: 0.49,
				shares: 5,
				placedAtMs: NOW - 2_000,
				gameStateKeyAtPlacement: null,
				side: "BUY" as const,
			},
		];
		const a = planV3Intelligent(makeInput({ ownOrders: orders }), BASE_CFG);
		const b = planV3Intelligent(
			makeInput({ ownOrders: [...orders].reverse() }),
			BASE_CFG,
		);
		expect(hashCanonical(a)).toBe(hashCanonical(b));
	});

	it("places two-sided multi-level BUY quotes aligned with rewards band and never crosses", () => {
		const plan = planLogitOscillatorCycle(makeInput(), BASE_CFG);
		expect(plan.status).toBe("quoted");
		expect(plan.takes).toEqual([]);
		expect(plan.intents.length).toBeGreaterThanOrEqual(2);
		for (const q of plan.intents) {
			expect(q.limitPrice).toBeLessThan(0.51);
			expect(q.shares).toBeGreaterThanOrEqual(5);
			expect(q.limitPrice).toBeGreaterThanOrEqual(0.47);
		}
	});

	it("enforces NEVER_SHORT, NO_PING_PONG, and ZERO_SELL_OVER_RESERVATION when repricing open SELLs", () => {
		const heldInput = makeInput({
			account: {
				holdings: [
					{
						tokenId: "tok-a",
						shares: 5,
						costUsdc: 2.25,
						lots: [{ shares: 5, costUsdc: 2.25 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW,
				lastFillAtByToken: {},
			},
			ownOrders: [
				{
					orderId: "s1",
					tokenId: "tok-a",
					level: 0,
					limitPrice: 0.65,
					shares: 5,
					placedAtMs: NOW - 5_000,
					gameStateKeyAtPlacement: null,
					side: "SELL",
				},
			],
		});
		const plan = planLogitOscillatorCycle(heldInput, {
			...BASE_CFG,
			requoteHysteresisTicks: 0,
		});
		expect(plan.cancels.some((c) => c.orderId === "s1")).toBe(true);
		// Cannot place a replacement SELL on this tick while s1 still occupies arm.ownOrders!
		expect(plan.sellIntents).toEqual([]);

		// Once s1 is gone on next cycle, new SELL places cleanly with BUY strictly below SELL.
		const nextPlan = planLogitOscillatorCycle(
			{ ...heldInput, ownOrders: [] },
			BASE_CFG,
		);
		expect(nextPlan.sellIntents.length).toBe(1);
		const sell = nextPlan.sellIntents[0]!;
		expect(sell.shares).toBeLessThanOrEqual(5);
		expect(sell.limitPrice).toBeGreaterThanOrEqual(0.51);
		expect(sell.sizeUsdc / sell.limitPrice).toBeLessThanOrEqual(5 + 1e-9);
		for (const buy of nextPlan.intents.filter((q) => q.tokenId === "tok-a")) {
			expect(buy.limitPrice).toBeLessThan(sell.limitPrice);
		}
	});

	it("maintains exact tick parity at scale=100 and scale=1000", () => {
		for (const tickSize of [0.01, 0.001]) {
			const plan = planLogitOscillatorCycle(
				makeInput(
					{},
					tickSize,
					0.495 === Math.round(0.495 / tickSize) * tickSize ? 0.495 : 0.49,
					0.51,
					0.49,
					0.51,
				),
				BASE_CFG,
			);
			expect(plan.status).toBe("quoted");
			for (const q of plan.intents) {
				expect(
					Math.abs(
						Math.round(q.limitPrice / tickSize) * tickSize - q.limitPrice,
					),
				).toBeLessThan(1e-9);
			}
		}
	});

	it("freezes opening BUYs on jump shocks and directional drifts", () => {
		const jumpInput = makeInput(
			{
				tokens: [
					{
						...makeInput().tokens[0]!,
						bookHistory: [
							{
								bestBid: 0.4,
								bestAsk: 0.42,
								observedAtMs: NOW - 4_000,
								bidDepthWithin2c: 100,
							},
							{
								bestBid: 0.4,
								bestAsk: 0.42,
								observedAtMs: NOW - 2_000,
								bidDepthWithin2c: 100,
							},
							{
								bestBid: 0.55,
								bestAsk: 0.57,
								observedAtMs: NOW,
								bidDepthWithin2c: 100,
							},
						],
					},
					makeInput().tokens[1]!,
				],
				ownOrders: [
					{
						orderId: "b1",
						tokenId: "tok-a",
						level: 0,
						limitPrice: 0.48,
						shares: 5,
						placedAtMs: NOW - 3_000,
						gameStateKeyAtPlacement: null,
						side: "BUY",
					},
				],
			},
			0.01,
			0.55,
			0.57,
			0.43,
			0.45,
		);
		const plan = planLogitOscillatorCycle(jumpInput, {
			...BASE_CFG,
			driftFreezeLogit: 0.08,
		});
		expect(plan.intents).toEqual([]);
		expect(plan.cancels.some((c) => c.orderId === "b1")).toBe(true);
		const stale = staleOwnedV3Bids(jumpInput, {
			...BASE_CFG,
			driftFreezeLogit: 0.08,
		});
		expect(stale.some((c) => c.orderId === "b1")).toBe(true);
	});

	it("withholds opening BUYs on side-specific depth collapse", () => {
		const colInput = makeInput({
			tokens: [
				{
					...makeInput().tokens[0]!,
					bookHistory: [
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW - 3_000,
							bidDepthWithin2c: 200,
						},
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW,
							bidDepthWithin2c: 20,
						},
					],
				},
				makeInput().tokens[1]!,
			],
		});
		const plan = planLogitOscillatorCycle(colInput, BASE_CFG);
		expect(plan.intents.filter((q) => q.tokenId === "tok-a")).toEqual([]);
		expect(
			plan.intents.filter((q) => q.tokenId === "tok-b").length,
		).toBeGreaterThan(0);
	});

	it("builds directional bias toward favored side late in market and reduces unfavored side", () => {
		const lateInput = makeInput(
			{
				endDateMs: NOW + 300_000,
				account: {
					holdings: [
						{
							tokenId: "tok-b",
							shares: 10,
							costUsdc: 4.0,
							lots: [{ shares: 10, costUsdc: 4.0 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			},
			0.01,
			0.75,
			0.77,
			0.23,
			0.25,
		);
		const plan = planLogitOscillatorCycle(lateInput, BASE_CFG);
		expect(plan.status).toBe("quoted");
		expect(plan.intents.filter((q) => q.tokenId === "tok-b")).toEqual([]);
		expect(
			plan.sellIntents.some(
				(s) => s.tokenId === "tok-b" && s.limitPrice === 0.25,
			),
		).toBe(true);
		expect(plan.reason).toBe("osc_late_reduce_unwind");
	});

	it("preserves queue priority within requoteHysteresisTicks", () => {
		const first = planLogitOscillatorCycle(makeInput(), BASE_CFG);
		const resting = first.intents.map((q, i) => ({
			orderId: `r${i}`,
			tokenId: q.tokenId,
			level: q.level,
			limitPrice: q.limitPrice,
			shares: q.shares,
			placedAtMs: NOW - 1_000,
			gameStateKeyAtPlacement: null,
			side: "BUY" as const,
		}));
		const second = planLogitOscillatorCycle(
			makeInput({ ownOrders: resting }),
			BASE_CFG,
		);
		expect(second.cancels).toEqual([]);
		expect(second.intents).toEqual([]);
	});

	it("keeps ABSENT_IS_OLD behavior for poly-maker-intelligent", () => {
		const intelInput = makeInput({
			externalFair: { pStar: 0.5, observedAtMs: NOW, sourceId: "kalshi" },
		});
		const plan = planV3Intelligent(
			intelInput,
			POLY_MAKER_INTELLIGENT_CONFIG as MarketMakerV3Config,
		);
		expect(plan.reason).toBe("quoted_v3_normal");
	});

	it("minObiBuy withholds BUY on heavily ask-imbalanced leg while keeping opposite leg", () => {
		const base = makeInput();
		const obiInput = makeInput({
			tokens: [
				{
					...base.tokens[0]!,
					book: {
						bestBid: 0.49,
						bestBidShares: 5,
						bestAsk: 0.51,
						bestAskShares: 95,
						observedAtMs: NOW,
					},
				},
				base.tokens[1]!,
			],
			ownOrders: [
				{
					orderId: "ba",
					tokenId: "tok-a",
					level: 0,
					limitPrice: 0.49,
					shares: 5,
					placedAtMs: NOW - 1_000,
					gameStateKeyAtPlacement: null,
					side: "BUY",
				},
			],
		});
		const plan = planLogitOscillatorCycle(obiInput, {
			...BASE_CFG,
			minObiBuy: -0.25,
		});
		expect(plan.intents.filter((q) => q.tokenId === "tok-a")).toEqual([]);
		expect(plan.cancels.some((c) => c.orderId === "ba")).toBe(true);
		expect(
			plan.intents.filter((q) => q.tokenId === "tok-b").length,
		).toBeGreaterThan(0);
	});

	it("postFillCooldownMs pauses same-token BUY reload while keeping SELL and opposite BUY active", () => {
		const coolInput = makeInput({
			account: {
				holdings: [
					{
						tokenId: "tok-a",
						shares: 5,
						costUsdc: 2.4,
						lots: [{ shares: 5, costUsdc: 2.4 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW,
				lastFillAtByToken: { "tok-a": NOW - 2_000 },
			},
		});
		const plan = planLogitOscillatorCycle(coolInput, {
			...BASE_CFG,
			postFillCooldownMs: 5_000,
		});
		expect(plan.intents.filter((q) => q.tokenId === "tok-a")).toEqual([]);
		expect(plan.sellIntents.some((s) => s.tokenId === "tok-a")).toBe(true);
		expect(
			plan.intents.filter((q) => q.tokenId === "tok-b").length,
		).toBeGreaterThan(0);
	});

	it("tp_anchored holds for basis+TP on minor adverse drift and cuts to top.ask only on sellStopLossCents", () => {
		const base = makeInput({}, 0.01, 0.45, 0.47, 0.53, 0.55);
		const driftInput = makeInput(
			{
				tokens: [
					{
						...base.tokens[0]!,
						bookHistory: [
							{
								bestBid: 0.49,
								bestAsk: 0.51,
								observedAtMs: NOW - 4_000,
								bidDepthWithin2c: 100,
							},
							{
								bestBid: 0.47,
								bestAsk: 0.49,
								observedAtMs: NOW - 2_000,
								bidDepthWithin2c: 100,
							},
							{
								bestBid: 0.45,
								bestAsk: 0.47,
								observedAtMs: NOW,
								bidDepthWithin2c: 100,
							},
						],
					},
					base.tokens[1]!,
				],
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 5,
							costUsdc: 2.5,
							lots: [{ shares: 5, costUsdc: 2.5 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			},
			0.01,
			0.45,
			0.47,
			0.53,
			0.55,
		);
		const holdPlan = planLogitOscillatorCycle(driftInput, {
			...BASE_CFG,
			sellCycleMode: "tp_anchored",
			takeProfitCents: 2,
			driftFreezeLogit: 0.05,
			sellStopLossCents: 6,
		});
		expect(holdPlan.sellIntents[0]?.limitPrice).toBe(0.52);
		const stopPlan = planLogitOscillatorCycle(driftInput, {
			...BASE_CFG,
			sellCycleMode: "tp_anchored",
			takeProfitCents: 2,
			driftFreezeLogit: 0.05,
			sellStopLossCents: 3,
		});
		expect(stopPlan.sellIntents[0]?.limitPrice).toBe(0.47);
	});

	it("minL1DepthShares skips thin books for openings while allowing SELL unwinds", () => {
		const base = makeInput();
		const thinInput = makeInput({
			tokens: [
				{
					...base.tokens[0]!,
					book: {
						bestBid: 0.49,
						bestBidShares: 10,
						bestAsk: 0.51,
						bestAskShares: 10,
						observedAtMs: NOW,
					},
					bookHistory: [
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW,
							bidDepthWithin2c: 20,
						},
					],
				},
				{
					...base.tokens[1]!,
					book: {
						bestBid: 0.49,
						bestBidShares: 10,
						bestAsk: 0.51,
						bestAskShares: 10,
						observedAtMs: NOW,
					},
					bookHistory: [
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW,
							bidDepthWithin2c: 20,
						},
					],
				},
			],
			account: {
				holdings: [
					{
						tokenId: "tok-a",
						shares: 5,
						costUsdc: 2.4,
						lots: [{ shares: 5, costUsdc: 2.4 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW,
				lastFillAtByToken: {},
			},
		});
		const plan = planLogitOscillatorCycle(thinInput, {
			...BASE_CFG,
			minL1DepthShares: 50,
		});
		expect(plan.intents.filter((q) => q.tokenId === "tok-a")).toEqual([]);
		expect(plan.sellIntents.some((s) => s.tokenId === "tok-a")).toBe(true);
	});

	it("applies linear invSkewLogit on heavy side and prevents rewBand from lifting heavy-side bid", () => {
		const heavyInput = makeInput({
			account: {
				holdings: [
					{
						tokenId: "tok-a",
						shares: 25,
						costUsdc: 12.25,
						lots: [{ shares: 25, costUsdc: 12.25 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW,
				lastFillAtByToken: {},
			},
		});
		const flatPlan = planLogitOscillatorCycle(makeInput(), {
			...BASE_CFG,
			invSkewLogit: 0.5,
			rewardsBandCents: 3,
			inventoryCapShares: 30,
			maxUnhedgedCostUsd: 25,
		});
		const heavyPlan = planLogitOscillatorCycle(heavyInput, {
			...BASE_CFG,
			invSkewLogit: 0.5,
			rewardsBandCents: 3,
			inventoryCapShares: 30,
			maxUnhedgedCostUsd: 25,
		});
		const flatA = flatPlan.intents.find((q) => q.tokenId === "tok-a");
		const heavyA = heavyPlan.intents.find((q) => q.tokenId === "tok-a");
		expect(flatA).toBeDefined();
		expect(heavyA).toBeDefined();
		expect(heavyA!.limitPrice).toBeLessThan(flatA!.limitPrice);
		expect(heavyA!.limitPrice).toBeLessThan(0.47);
	});

	it("enforces pair-protected unmatched cap across both BUY and SELL while permitting matched cycling up to maxGross", () => {
		const cfg = {
			...BASE_CFG,
			inventoryCapShares: 10,
			sizeShares: 5,
			biasHoldCore: false,
		};
		// [10, 0]: blocks BUY tok-a (heavy) and allows BUY tok-b (hedge).
		const oneSided = planLogitOscillatorCycle(
			makeInput({
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 10,
							costUsdc: 4.9,
							lots: [{ shares: 10, costUsdc: 4.9 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			cfg,
		);
		expect(oneSided.intents.filter((q) => q.tokenId === "tok-a")).toEqual([]);
		expect(
			oneSided.intents.filter((q) => q.tokenId === "tok-b").length,
		).toBeGreaterThan(0);

		// [20, 20]: caps SELL tok-a at <= 10 (keeps unmatched <= 10) while still allowing BUY cycling.
		const paired = planLogitOscillatorCycle(
			makeInput({
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 20,
							costUsdc: 9.8,
							lots: [{ shares: 20, costUsdc: 9.8 }],
						},
						{
							tokenId: "tok-b",
							shares: 20,
							costUsdc: 9.8,
							lots: [{ shares: 20, costUsdc: 9.8 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			cfg,
		);
		const sellA = paired.sellIntents.filter((s) => s.tokenId === "tok-a");
		expect(sellA.length).toBeGreaterThan(0);
		expect(sellA.reduce((s, o) => s + o.shares, 0)).toBeLessThanOrEqual(10);
		expect(paired.intents.length).toBeGreaterThan(0);

		// [120, 120]: blocks BUY once held >= maxGross (max(cap*6, 120) = 120).
		const atMaxGross = planLogitOscillatorCycle(
			makeInput({
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 120,
							costUsdc: 58.8,
							lots: [{ shares: 120, costUsdc: 58.8 }],
						},
						{
							tokenId: "tok-b",
							shares: 120,
							costUsdc: 58.8,
							lots: [{ shares: 120, costUsdc: 58.8 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			cfg,
		);
		expect(atMaxGross.intents).toEqual([]);

		// [10, 20]: refuses SELL on light leg tok-a while allowing SELL on heavy leg tok-b.
		const skewed = planLogitOscillatorCycle(
			makeInput({
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 10,
							costUsdc: 4.9,
							lots: [{ shares: 10, costUsdc: 4.9 }],
						},
						{
							tokenId: "tok-b",
							shares: 20,
							costUsdc: 9.8,
							lots: [{ shares: 20, costUsdc: 9.8 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			cfg,
		);
		expect(skewed.sellIntents.filter((s) => s.tokenId === "tok-a")).toEqual([]);
		expect(
			skewed.sellIntents.filter((s) => s.tokenId === "tok-b").length,
		).toBeGreaterThan(0);
	});

	it("biasHoldCore retains favored late-game core shares while cycling excess above coreTarget", () => {
		const coreInput = makeInput(
			{
				endDateMs: NOW + 300_000,
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 20,
							costUsdc: 12.0,
							lots: [{ shares: 20, costUsdc: 12.0 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			},
			0.01,
			0.75,
			0.77,
			0.23,
			0.25,
		);
		const plan = planLogitOscillatorCycle(coreInput, {
			...BASE_CFG,
			biasHoldCore: true,
			biasMaxFrac: 0.45,
			inventoryCapShares: 30,
			maxUnhedgedCostUsd: 25,
			sellLadderLevels: 1,
		});
		const sellA = plan.sellIntents.filter((s) => s.tokenId === "tok-a");
		expect(sellA.length).toBe(1);
		expect(sellA[0]!.shares).toBeLessThan(12);
		expect(sellA[0]!.shares).toBeGreaterThanOrEqual(5);

		const exactCoreInput = makeInput(
			{
				endDateMs: NOW + 300_000,
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 10,
							costUsdc: 6.0,
							lots: [{ shares: 10, costUsdc: 6.0 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			},
			0.01,
			0.75,
			0.77,
			0.23,
			0.25,
		);
		const holdCorePlan = planLogitOscillatorCycle(exactCoreInput, {
			...BASE_CFG,
			biasHoldCore: true,
			biasMaxFrac: 0.45,
			inventoryCapShares: 30,
		});
		expect(
			holdCorePlan.sellIntents.filter((s) => s.tokenId === "tok-a"),
		).toEqual([]);
	});

	it("directional hysteresis cancels stale BUY bid with ot > wt immediately while keeping ot === wt", () => {
		const desired = planLogitOscillatorCycle(makeInput(), {
			...BASE_CFG,
			requoteHysteresisTicks: 2,
		});
		const targetA = desired.intents.find((q) => q.tokenId === "tok-a")!;
		const targetB = desired.intents.find((q) => q.tokenId === "tok-b")!;
		const plan = planLogitOscillatorCycle(
			makeInput({
				ownOrders: [
					{
						orderId: "high-buy",
						tokenId: "tok-a",
						level: 0,
						limitPrice: Number((targetA.limitPrice + 0.01).toFixed(2)),
						shares: targetA.shares,
						placedAtMs: NOW - 1_000,
						gameStateKeyAtPlacement: null,
						side: "BUY",
					},
					{
						orderId: "exact-buy",
						tokenId: "tok-b",
						level: 0,
						limitPrice: targetB.limitPrice,
						shares: targetB.shares,
						placedAtMs: NOW - 1_000,
						gameStateKeyAtPlacement: null,
						side: "BUY",
					},
				],
			}),
			{
				...BASE_CFG,
				requoteHysteresisTicks: 2,
			},
		);
		expect(plan.cancels.some((c) => c.orderId === "high-buy")).toBe(true);
		expect(plan.cancels.some((c) => c.orderId === "exact-buy")).toBe(false);
	});

	it("convex floor guard skips lateUnfav and stop-loss top.ask dumps when pFair < 0.18", () => {
		const cheapTailInput = makeInput(
			{
				endDateMs: NOW + 300_000,
				account: {
					holdings: [
						{
							tokenId: "tok-b",
							shares: 10,
							costUsdc: 5.0,
							lots: [{ shares: 10, costUsdc: 5.0 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			},
			0.01,
			0.87,
			0.89,
			0.11,
			0.13,
		);
		const plan = planLogitOscillatorCycle(cheapTailInput, {
			...BASE_CFG,
			sellCycleMode: "tp_anchored",
			takeProfitCents: 2,
			sellStopLossCents: 6,
			lateReduceRho: 0.5,
		});
		const sellB = plan.sellIntents.find((s) => s.tokenId === "tok-b");
		expect(sellB).toBeDefined();
		expect(sellB!.limitPrice).toBe(0.52);
	});

	it("minOpenPrice quotes close markets two-sided, blocks naked underdog openings, and allows underdog hedging", () => {
		const cfg = { ...BASE_CFG, minOpenPrice: 0.45, biasHoldCore: false };
		// Close market 0.50/0.50: both sides quoted symmetrically.
		const closePlan = planLogitOscillatorCycle(makeInput(), cfg);
		expect(closePlan.intents.some((q) => q.tokenId === "tok-a")).toBe(true);
		expect(closePlan.intents.some((q) => q.tokenId === "tok-b")).toBe(true);

		// Asymmetric market 0.70/0.30 flat: only favorite tok-a opens.
		const favInput = makeInput({}, 0.01, 0.69, 0.71, 0.29, 0.31);
		const flatFavPlan = planLogitOscillatorCycle(favInput, cfg);
		expect(flatFavPlan.intents.some((q) => q.tokenId === "tok-a")).toBe(true);
		expect(flatFavPlan.intents.filter((q) => q.tokenId === "tok-b")).toEqual(
			[],
		);

		// Same market holding favorite tok-a: underdog tok-b IS allowed as hedge (lightIdx).
		const hedgeFavPlan = planLogitOscillatorCycle(
			makeInput(
				{
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 5,
								costUsdc: 3.45,
								lots: [{ shares: 5, costUsdc: 3.45 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.01,
				0.69,
				0.71,
				0.29,
				0.31,
			),
			cfg,
		);
		expect(hedgeFavPlan.intents.some((q) => q.tokenId === "tok-b")).toBe(true);
	});

	it("caps lightIdx hedge BUY at unmatched[heavyIdx] so minClip cannot overshoot past flat", () => {
		const plan = planLogitOscillatorCycle(
			makeInput(
				{
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 5,
								costUsdc: 4.2,
								lots: [{ shares: 5, costUsdc: 4.2 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.01,
				0.84,
				0.86,
				0.14,
				0.16,
			),
			{
				...BASE_CFG,
				inventoryCapShares: 5,
				sizeShares: 5,
				minOpenPrice: 0.45,
			},
		);
		// At tok-b price 0.14, venue minOrderUsdc ($1) requires minClip=8 > unmatched[tok-a]=5.
		expect(plan.intents.filter((q) => q.tokenId === "tok-b")).toEqual([]);
	});

	it("preserveLockedPairs keeps matched pairs intact while allowing unmatched excess SELL", () => {
		const cfg = { ...BASE_CFG, preserveLockedPairs: true, biasHoldCore: false };
		const locked = planLogitOscillatorCycle(
			makeInput({
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 5,
							costUsdc: 2.4,
							lots: [{ shares: 5, costUsdc: 2.4 }],
						},
						{
							tokenId: "tok-b",
							shares: 5,
							costUsdc: 2.4,
							lots: [{ shares: 5, costUsdc: 2.4 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			cfg,
		);
		expect(locked.sellIntents).toEqual([]);

		const excess = planLogitOscillatorCycle(
			makeInput({
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 10,
							costUsdc: 4.8,
							lots: [{ shares: 10, costUsdc: 4.8 }],
						},
						{
							tokenId: "tok-b",
							shares: 5,
							costUsdc: 2.4,
							lots: [{ shares: 5, costUsdc: 2.4 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			cfg,
		);
		const sellA = excess.sellIntents.find((s) => s.tokenId === "tok-a");
		expect(sellA).toBeDefined();
		expect(sellA?.shares).toBe(5);
		expect(excess.sellIntents.filter((s) => s.tokenId === "tok-b")).toEqual([]);
	});

	it("staleUnwindAfterMs relaxes resting SELL to top.ask only after elapsed delay while underwater", () => {
		const cfg = {
			...BASE_CFG,
			sellCycleMode: "tp_anchored" as const,
			takeProfitCents: 2,
			staleUnwindAfterMs: 45_000,
			staleUnwindLossCents: 3,
			biasHoldCore: true,
			biasMaxFrac: 0.5,
			lateReduceRho: 0.99,
		};
		const mk = (lastFillMs: number, costUsdc: number) =>
			makeInput(
				{
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 5,
								costUsdc,
								lots: [{ shares: 5, costUsdc }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: { "tok-a": lastFillMs },
					},
				},
				0.01,
				0.55,
				0.57,
				0.43,
				0.45,
			);
		// Before elapsed delay: holds tp_anchored at 0.62 (cost 0.60 + 2c).
		const early = planLogitOscillatorCycle(mk(NOW - 30_000, 3.0), cfg);
		expect(
			early.sellIntents.find((s) => s.tokenId === "tok-a")?.limitPrice,
		).toBe(0.62);
		// Elapsed but profitable (cost 0.50 < 0.56 mid): stays tp_anchored at 0.57.
		const profit = planLogitOscillatorCycle(mk(NOW - 60_000, 2.5), cfg);
		expect(
			profit.sellIntents.find((s) => s.tokenId === "tok-a")?.limitPrice,
		).toBe(0.57);
		// Elapsed AND underwater >= 3c (0.56 vs 0.60 basis): relaxes resting post-only SELL to top.ask (0.57).
		const stale = planLogitOscillatorCycle(mk(NOW - 60_000, 3.0), cfg);
		const s = stale.sellIntents.find((q) => q.tokenId === "tok-a");
		expect(s).toBeDefined();
		expect(s?.limitPrice).toBe(0.57);
		expect(s?.shares).toBe(5);
	});

	it("maxOpenPrice blocks fresh high-price opening BUY while allowing light-leg hedge BUY", () => {
		const cfg = {
			...BASE_CFG,
			minOpenPrice: 0.45,
			maxOpenPrice: 0.78,
			biasHoldCore: false,
		};
		const highOpen = planLogitOscillatorCycle(
			makeInput({}, 0.01, 0.83, 0.85, 0.15, 0.17),
			cfg,
		);
		expect(highOpen.intents.filter((q) => q.tokenId === "tok-a")).toEqual([]);
		expect(highOpen.intents.filter((q) => q.tokenId === "tok-b")).toEqual([]);

		// Holding tok-b (heavy) allows light-leg hedge BUY on tok-a even above maxOpenPrice.
		const hedge = planLogitOscillatorCycle(
			makeInput(
				{
					account: {
						holdings: [
							{
								tokenId: "tok-b",
								shares: 5,
								costUsdc: 0.85,
								lots: [{ shares: 5, costUsdc: 0.85 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.01,
				0.83,
				0.85,
				0.15,
				0.17,
			),
			cfg,
		);
		expect(hedge.intents.some((q) => q.tokenId === "tok-a")).toBe(true);
	});

	it("rewardsBandCents=0 allows baseHalfSpreadCents=3.0 to quote below top.bid without clamping", () => {
		const noRew = planLogitOscillatorCycle(makeInput(), {
			...BASE_CFG,
			rewardsBandCents: 0,
			baseHalfSpreadCents: 3.0,
		});
		const withRew = planLogitOscillatorCycle(makeInput(), {
			...BASE_CFG,
			rewardsBandCents: 3,
			baseHalfSpreadCents: 3.0,
		});
		const bidNo =
			noRew.intents.find((q) => q.tokenId === "tok-a")?.limitPrice ?? 0;
		const bidRew =
			withRew.intents.find((q) => q.tokenId === "tok-a")?.limitPrice ?? 0;
		expect(bidNo).toBeLessThan(0.47);
		expect(bidNo).toBeLessThan(bidRew);
	});

	it("routes MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST separately from plain v3 (B1)", () => {
		expect(MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST).toMatch(
			/^[a-f0-9]{40}$/,
		);
		expect(MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST).not.toBe(
			MARKET_MAKER_V3_PLANNER_DIGEST,
		);
		expect(
			plannerDigestForPolicy({
				engineVersion: "v3",
				cycleMode: "logit_oscillator",
			}),
		).toBe(MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST);
		expect(plannerDigestForPolicy({ engineVersion: "v3" })).toBe(
			MARKET_MAKER_V3_PLANNER_DIGEST,
		);
	});

	it("caps replacement SELL emissions by sellable minus open SELL under preserveLockedPairs (B2)", () => {
		const cfg = {
			...BASE_CFG,
			preserveLockedPairs: true,
			biasHoldCore: false,
			sellLadderLevels: 1,
		};
		const input = makeInput({
			account: {
				holdings: [
					{
						tokenId: "tok-a",
						shares: 10,
						costUsdc: 5,
						lots: [{ shares: 10, costUsdc: 5 }],
					},
					{
						tokenId: "tok-b",
						shares: 5,
						costUsdc: 2.5,
						lots: [{ shares: 5, costUsdc: 2.5 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW,
				lastFillAtByToken: {},
			},
			ownOrders: [
				{
					orderId: "s1",
					tokenId: "tok-a",
					level: 0,
					limitPrice: 0.7,
					shares: 3,
					placedAtMs: NOW - 5_000,
					gameStateKeyAtPlacement: null,
					side: "SELL",
				},
			],
		});
		const plan = planLogitOscillatorCycle(input, cfg);
		expect(plan.cancels.some((c) => c.orderId === "s1")).toBe(true);
		expect(plan.sellIntents.filter((s) => s.tokenId === "tok-a")).toEqual([]);
	});

	it("clamps oscFav BUY boost to invRoom on the 5/5 preset instead of refusing with inventory_cap (B3)", () => {
		const dipInput = makeInput(
			{
				tokens: [
					{
						...makeInput().tokens[0]!,
						book: {
							bestBid: 0.49,
							bestBidShares: 40,
							bestAsk: 0.51,
							bestAskShares: 40,
							observedAtMs: NOW,
						},
						bookHistory: [
							{
								bestBid: 0.5,
								bestAsk: 0.52,
								observedAtMs: NOW - 2_000,
								bidDepthWithin2c: 100,
							},
							{
								bestBid: 0.49,
								bestAsk: 0.51,
								observedAtMs: NOW,
								bidDepthWithin2c: 100,
							},
						],
					},
					{
						...makeInput().tokens[1]!,
						bookHistory: [
							{
								bestBid: 0.48,
								bestAsk: 0.5,
								observedAtMs: NOW - 2_000,
								bidDepthWithin2c: 100,
							},
							{
								bestBid: 0.49,
								bestAsk: 0.51,
								observedAtMs: NOW,
								bidDepthWithin2c: 100,
							},
						],
					},
				],
			},
			0.01,
			0.49,
			0.51,
			0.49,
			0.51,
		);
		const plan = planLogitOscillatorCycle(dipInput, BASE_CFG);
		const buyA = plan.intents.find(
			(q) => q.tokenId === "tok-a" && q.level === 0,
		);
		expect(buyA).toBeDefined();
		expect(buyA?.shares).toBe(5);
	});

	it("does not falsely jump-freeze on 2-frame 1-tick moves or smooth 3-frame linear drift (B4)", () => {
		const twoFrame = makeInput({
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.5,
						bestBidShares: 40,
						bestAsk: 0.52,
						bestAskShares: 40,
						observedAtMs: NOW,
					},
					bookHistory: [
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW - 2_000,
							bidDepthWithin2c: 100,
						},
						{
							bestBid: 0.5,
							bestAsk: 0.52,
							observedAtMs: NOW,
							bidDepthWithin2c: 100,
						},
					],
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.48,
						bestBidShares: 40,
						bestAsk: 0.5,
						bestAskShares: 40,
						observedAtMs: NOW,
					},
					bookHistory: [
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW - 2_000,
							bidDepthWithin2c: 100,
						},
						{
							bestBid: 0.48,
							bestAsk: 0.5,
							observedAtMs: NOW,
							bidDepthWithin2c: 100,
						},
					],
				},
			],
		});
		const twoPlan = planLogitOscillatorCycle(twoFrame, {
			...BASE_CFG,
			driftFreezeLogit: 0.06,
		});
		expect(twoPlan.status).not.toBe("refused");
		expect(twoPlan.intents.length).toBeGreaterThan(0);

		const threeFrame = makeInput({
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.51,
						bestBidShares: 40,
						bestAsk: 0.53,
						bestAskShares: 40,
						observedAtMs: NOW,
					},
					bookHistory: [
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW - 4_000,
							bidDepthWithin2c: 100,
						},
						{
							bestBid: 0.5,
							bestAsk: 0.52,
							observedAtMs: NOW - 2_000,
							bidDepthWithin2c: 100,
						},
						{
							bestBid: 0.51,
							bestAsk: 0.53,
							observedAtMs: NOW,
							bidDepthWithin2c: 100,
						},
					],
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.47,
						bestBidShares: 40,
						bestAsk: 0.49,
						bestAskShares: 40,
						observedAtMs: NOW,
					},
					bookHistory: [
						{
							bestBid: 0.49,
							bestAsk: 0.51,
							observedAtMs: NOW - 4_000,
							bidDepthWithin2c: 100,
						},
						{
							bestBid: 0.48,
							bestAsk: 0.5,
							observedAtMs: NOW - 2_000,
							bidDepthWithin2c: 100,
						},
						{
							bestBid: 0.47,
							bestAsk: 0.49,
							observedAtMs: NOW,
							bidDepthWithin2c: 100,
						},
					],
				},
			],
		});
		const threePlan = planLogitOscillatorCycle(threeFrame, {
			...BASE_CFG,
			driftFreezeLogit: 0.1,
		});
		expect(threePlan.reason).not.toBe("adverse_freeze");
		expect(threePlan.intents.length).toBeGreaterThan(0);
	});

	it("rejects minOpenPrice >= maxOpenPrice in schema and direct planner calls (B5)", () => {
		expect(
			MarketMakerConfigSchema.safeParse({
				...POLY_MAKER_OSCILLATOR_CYCLE_CONFIG,
				minOpenPrice: 0.7,
				maxOpenPrice: 0.6,
			}).success,
		).toBe(false);
		expect(
			MarketMakerConfigSchema.safeParse({
				...POLY_MAKER_OSCILLATOR_CYCLE_CONFIG,
				minOpenPrice: 0.6,
				maxOpenPrice: 0.6,
			}).success,
		).toBe(false);
		const plan = planLogitOscillatorCycle(makeInput(), {
			...BASE_CFG,
			minOpenPrice: 0.7,
			maxOpenPrice: 0.6,
		});
		expect(plan.status).toBe("blocked");
		expect(plan.reason).toBe("invalid_input");
	});
});
