// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { MarketMakerConfigSchema } from "@/features/algorithms/market-maker/definition";
import type { MarketMakerTokenFacts } from "@/features/algorithms/market-maker/planner/plan";
import {
	computeLogitAsQuotes,
	computeMicroPrice,
	computePinGamma,
	EMPTY_REGIME_BAND_STATE,
	logit,
	type MacroProbabilitySignal,
	type MarketFeatureVector,
	type PricingRegimeSignal,
	planRegimeBandMaker,
	type RegimeBandConfig,
	type RegimeBandInput,
	type RegimeBandOwnOrder,
	sigmoid,
	staleOwnedRegimeBandOrders,
} from "@/features/algorithms/market-maker/regime-band-maker";

const NOW = 1_798_500_000_000;
const BASE_CFG: RegimeBandConfig = {
	plannerEngine: "regime_band",
	entryPhase: "live",
	pairSum: 0.99,
	levels: 1,
	sizeShares: 5,
	maxSpreadCents: 10,
	inventoryCapShares: 25,
	marketCapUsd: 60,
	minFairPrice: 0.2,
	maxFairPrice: 0.8,
	expectedDurationMin: 100,
	maxSteps: 2,
	stepSpacingCents: 3,
	stepSizeMult: 1.5,
	overshootEntryEdgeCents: 3,
	terminalTauCutoff: 0.33,
	maxEventProbSum: 1.03,
	queueHoldMinEdgeCents: 0.5,
	takeProfitCents: 2,
	maxMarketLossUsd: 12,
};

function tok(
	tokenId: string,
	outcome: string,
	bid: number,
	ask: number,
	bidShares = 50,
	askShares = 50,
): MarketMakerTokenFacts {
	return {
		tokenId,
		outcome,
		book: {
			bestBid: bid,
			bestBidShares: bidShares,
			bestAsk: ask,
			bestAskShares: askShares,
			observedAtMs: NOW,
		},
		metadata: {
			tickSize: 0.01,
			minOrderShares: 5,
			minOrderUsdc: 1,
			feeRateBps: 0,
			negRisk: false,
			acceptingOrders: true,
			observedAtMs: NOW,
		},
	};
}

function makeInput(
	overrides: Partial<RegimeBandInput> = {},
	bidA = 0.49,
	askA = 0.51,
): RegimeBandInput {
	return {
		nowMs: NOW,
		conditionId: "0xabc",
		tokens: [
			tok("tok-a", "Yes", bidA, askA),
			tok(
				"tok-b",
				"No",
				Number((1 - askA).toFixed(2)),
				Number((1 - bidA).toFixed(2)),
			),
		],
		game: {
			startedAtMs: NOW - 60_000,
			ended: false,
			endedConfirmed: true,
			lifecyclePhase: "live",
			period: "Live",
			observedAtMs: NOW,
		},
		account: {
			holdings: [],
			foreignExposure: [],
			observedAtMs: NOW,
			lastFillAtByToken: {},
		},
		ownOrders: [],
		endDateMs: NOW + 80 * 60_000,
		...overrides,
	};
}

const CHOP_SIG: PricingRegimeSignal = {
	regime: "stationary_chop",
	trendScore: 0.05,
	reversionScore: 0.65,
	shockProb: 0.1,
	confidence: 0.8,
	warmedUp: true,
	externalFairBasisCents: 0,
	observedAtMs: NOW,
};

const PROB_50: MacroProbabilitySignal = {
	pHat: 0.5,
	sigmaModel: 0.12,
	confidence: 0.85,
	observedAtMs: NOW - 500,
	sourceId: "kalshi-delta",
	velocityDivergence: 0.1,
};

describe("Layer 3 logit-regime execution controller (spike.5039)", () => {
	it("computes logit/sigmoid, Stoikov micro-price, Pin-Gamma, and Logit-AS skew accurately", () => {
		expect(sigmoid(logit(0.37))).toBeCloseTo(0.37, 8);
		expect(computePinGamma(0.5, 0.04)).toBeGreaterThan(
			computePinGamma(0.5, 0.8),
		);
		expect(
			computeMicroPrice(
				{
					bestBid: 0.48,
					bestAsk: 0.52,
					bestBidShares: 90,
					bestAskShares: 10,
					observedAtMs: NOW,
				},
				null,
			),
		).toBeCloseTo(0.516, 4);
		const flat = computeLogitAsQuotes({
			pAnchorA: 0.5,
			qNorm: 0,
			sigmaLogit: 0.2,
			tau: 0.8,
			riskAversionGamma: 1,
			baseHalfSpreadLogit: 0.04,
			edgeScaleSigma: 0.5,
		});
		const longA = computeLogitAsQuotes({
			pAnchorA: 0.5,
			qNorm: 0.8,
			sigmaLogit: 0.2,
			tau: 0.8,
			riskAversionGamma: 1,
			baseHalfSpreadLogit: 0.04,
			edgeScaleSigma: 0.5,
		});
		expect(longA.reservationLogitA).toBeLessThan(flat.reservationLogitA);
		expect(longA.rawBidA).toBeLessThan(flat.rawBidA);
	});

	it("fails closed on blind market_mid (missing p_hat and no Lane A subsidy)", () => {
		const ownOrders: RegimeBandOwnOrder[] = [
			{
				orderId: "o1",
				tokenId: "tok-a",
				level: 0,
				limitPrice: 0.48,
				shares: 5,
				placedAtMs: NOW - 1000,
				gameStateKeyAtPlacement: "stationary_chop",
			},
		];
		const dec = planRegimeBandMaker(
			makeInput({ regimeSignal: CHOP_SIG, ownOrders }),
			BASE_CFG,
		);
		expect(dec.plan.status).toBe("blocked");
		expect(dec.plan.reason).toBe("macro_anchor_missing");
		expect(dec.plan.intents).toHaveLength(0);
		expect(dec.plan.cancels.map((c) => c.orderId)).toEqual(["o1"]);
	});

	it("allows Lane A calm-pool subsidy quoting strictly in stationary_chop with coherent eventProbSum", () => {
		const ok = planRegimeBandMaker(
			makeInput({
				regimeSignal: CHOP_SIG,
				subsidyPositiveEv: true,
				features: { eventProbSum: 1.01, calendarHazardActive: false },
			}),
			BASE_CFG,
		);
		expect(ok.plan.status).toBe("quoted");
		expect(ok.plan.reason).toBe("logit_subsidy_quoted");
		expect(ok.plan.diagnostics.anchorSource).toBe("subsidy_micro");
		expect(ok.plan.intents.length).toBeGreaterThan(0);

		const over = planRegimeBandMaker(
			makeInput({
				regimeSignal: CHOP_SIG,
				subsidyPositiveEv: true,
				features: { eventProbSum: 1.05 },
			}),
			BASE_CFG,
		);
		expect(over.plan.status).toBe("blocked");
		expect(over.plan.reason).toBe("macro_anchor_missing");
	});

	it("cancels openings immediately on calendar hazard, unwarmed Layer 2, blowout, or shock velocity", () => {
		const cal = planRegimeBandMaker(
			makeInput({
				probabilityModel: PROB_50,
				regimeSignal: CHOP_SIG,
				features: { calendarHazardActive: true },
			}),
			BASE_CFG,
		);
		expect(cal.plan.reason).toBe("calendar_hazard_freeze");

		const cold = planRegimeBandMaker(
			makeInput({
				probabilityModel: PROB_50,
				regimeSignal: { ...CHOP_SIG, warmedUp: false },
			}),
			BASE_CFG,
		);
		expect(cold.plan.reason).toBe("regime_not_warmed_up");

		const shock = planRegimeBandMaker(
			makeInput({
				probabilityModel: { ...PROB_50, velocityDivergence: 3.5 },
				regimeSignal: CHOP_SIG,
			}),
			BASE_CFG,
		);
		expect(shock.plan.reason).toBe("shock_blowout_freeze");
	});

	it("blocks new openings on eventProbSum > 1.03 coherence overround while permitting MERGE hedge", () => {
		const dec = planRegimeBandMaker(
			makeInput({
				probabilityModel: PROB_50,
				regimeSignal: CHOP_SIG,
				features: { eventProbSum: 1.04 } as MarketFeatureVector,
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 5,
							costUsdc: 2.35,
							lots: [{ shares: 5, costUsdc: 2.35 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			BASE_CFG,
		);
		expect(dec.plan.reason).toBe("event_coherence_overround");
		expect(dec.plan.intents.every((i) => i.tokenId === "tok-b")).toBe(true);
	});

	it("steps into retail noise overshoot with steady p_hat and avoids simultaneous BUY+SELL double exposure", () => {
		const dec = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.56, velocityDivergence: 0.2 },
					regimeSignal: {
						...CHOP_SIG,
						regime: "post_shock_overshoot",
						reversionScore: 0.72,
					},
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
				},
				0.48,
				0.5,
			),
			BASE_CFG,
		);
		expect(dec.plan.status).toBe("quoted");
		expect(dec.plan.reason).toBe("logit_overshoot_stepped");
		expect(dec.plan.diagnostics.heavyStepCount).toBe(2);
		// Single-exit rule: MERGE bid on tok-b placed -> zero simultaneous SELL tok-a
		expect(dec.plan.intents.some((i) => i.tokenId === "tok-b")).toBe(true);
		expect(dec.plan.sellIntents).toHaveLength(0);
	});

	it("pulls losing-side bids during momentum_continuation and reduces without flipping sides", () => {
		const dec = planRegimeBandMaker(
			makeInput({
				probabilityModel: PROB_50,
				regimeSignal: {
					...CHOP_SIG,
					regime: "momentum_continuation",
					trendScore: -0.7,
				},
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
			}),
			BASE_CFG,
		);
		expect(dec.plan.reason).toBe("logit_drift_shield");
		expect(dec.plan.intents.every((i) => i.tokenId === "tok-b")).toBe(true);
		// Single-exit rule: MERGE bid on tok-b placed (0.50 + 0.49 <= 1.02) -> no simultaneous SELL tok-a
		expect(dec.plan.sellIntents).toHaveLength(0);
	});

	it("applies final-1/3 Pin-Gamma compression and asymmetric loser-cut vs winner-hold", () => {
		const late = NOW + 15 * 60_000;
		const loser = planRegimeBandMaker(
			makeInput(
				{
					endDateMs: late,
					probabilityModel: { ...PROB_50, pHat: 0.32 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 10,
								costUsdc: 5.5,
								lots: [{ shares: 10, costUsdc: 5.5 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.31,
				0.33,
			),
			BASE_CFG,
		);
		expect(loser.plan.reason).toBe("terminal_pin_reduce_only");
		expect(loser.plan.diagnostics.effectiveCapShares).toBeLessThan(
			BASE_CFG.inventoryCapShares,
		);
		expect(loser.plan.sellIntents[0]?.positionBranch).toBe(
			"terminal_loser_cut",
		);

		const winner = planRegimeBandMaker(
			makeInput(
				{
					endDateMs: late,
					probabilityModel: { ...PROB_50, pHat: 0.78 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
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
				0.71,
				0.73,
			),
			BASE_CFG,
		);
		expect(winner.plan.reason).toBe("logit_winner_hold");
		expect(winner.plan.sellIntents).toHaveLength(0);
	});

	it("preserves FIFO queue priority via Moallemi-Yuan hold and cancels when edge vanishes", () => {
		const resting: RegimeBandOwnOrder = {
			orderId: "fifo-1",
			tokenId: "tok-a",
			level: 0,
			limitPrice: 0.46,
			shares: 5,
			placedAtMs: NOW - 5_000,
			gameStateKeyAtPlacement: "stationary_chop",
			side: "BUY",
		};
		const keep = planRegimeBandMaker(
			makeInput({
				probabilityModel: { ...PROB_50, pHat: 0.5 },
				regimeSignal: CHOP_SIG,
				ownOrders: [resting],
			}),
			BASE_CFG,
		);
		expect(keep.plan.diagnostics.queueHeldOrderIds).toContain("fifo-1");
		expect(keep.plan.cancels).toHaveLength(0);

		const drop = staleOwnedRegimeBandOrders(
			makeInput({
				probabilityModel: { ...PROB_50, pHat: 0.46 },
				regimeSignal: CHOP_SIG,
				ownOrders: [resting],
			}),
			BASE_CFG,
		);
		expect(drop[0]?.reason).toBe("queue_edge_lost");
	});

	it("enforces hard loss cap, determinism, and ABSENT_IS_OLD config gating", () => {
		const capped = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.25 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 30,
								costUsdc: 21,
								lots: [{ shares: 30, costUsdc: 21 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.24,
				0.26,
			),
			BASE_CFG,
		);
		expect(capped.plan.reason).toBe("blowout_loss_cap");
		expect(capped.plan.sellIntents[0]?.positionBranch).toBe(
			"terminal_loser_cut",
		);

		const a = planRegimeBandMaker(
			makeInput({ probabilityModel: PROB_50, regimeSignal: CHOP_SIG }),
			BASE_CFG,
			EMPTY_REGIME_BAND_STATE,
		);
		const b = planRegimeBandMaker(
			makeInput({ probabilityModel: PROB_50, regimeSignal: CHOP_SIG }),
			BASE_CFG,
			EMPTY_REGIME_BAND_STATE,
		);
		expect(a).toEqual(b);

		expect(() =>
			MarketMakerConfigSchema.parse({
				engineVersion: "v1",
				filledLegPauseMs: 30_000,
				firstEntryWindowMs: 30_000,
				inventoryCapShares: 10,
				levels: 1,
				lookaheadMs: 3_600_000,
				marketCapUsd: 60,
				maxFairPrice: 0.8,
				maxHedgePairSum: 1.01,
				maxSpreadCents: 10,
				maxUnhedgedCostUsd: 20,
				minFairPrice: 0.2,
				minHalfSpreadCents: 2,
				observationSlots: 20,
				pairSum: 0.96,
				realizedLegCap: false,
				requoteTicks: 2,
				sizeShares: 5,
				velocityPauseCents: 3,
				riskAversionGamma: 0.5,
			}),
		).toThrow(/requires plannerEngine/);
	});

	it("bids L1 on hedging leg in stationary_chop and suppresses simultaneous SELL TP", () => {
		const dec = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.5, sigmaModel: 0.12 },
					regimeSignal: CHOP_SIG,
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
				},
				0.49,
				0.5,
			),
			{ ...BASE_CFG, maxMergePairSum: 0.99 },
		);
		expect(dec.plan.status).toBe("quoted");
		expect(dec.plan.reason).toBe("logit_chop_quoted");
		expect(dec.plan.diagnostics.bidB).toBeCloseTo(0.5, 4);
		expect(
			(dec.plan.diagnostics.bidA ?? 0) + (dec.plan.diagnostics.bidB ?? 0),
		).toBeLessThanOrEqual(0.99 + 1e-9);
		expect(dec.plan.sellIntents).toHaveLength(0);
	});

	it("preserves resting hedging-leg bid in FIFO queue when pair sum <= maxMergePairSum", () => {
		const hedgeResting: RegimeBandOwnOrder = {
			orderId: "hedge-q1",
			tokenId: "tok-b",
			level: 0,
			limitPrice: 0.5,
			shares: 5,
			placedAtMs: NOW - 5_000,
			gameStateKeyAtPlacement: "stationary_chop",
			side: "BUY",
		};
		const dec = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.5 },
					regimeSignal: CHOP_SIG,
					ownOrders: [hedgeResting],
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
				},
				0.49,
				0.5,
			),
			{ ...BASE_CFG, maxMergePairSum: 0.99, queueHoldMinEdgeCents: 2 },
		);
		expect(dec.plan.diagnostics.queueHeldOrderIds).toContain("hedge-q1");
		expect(
			dec.plan.cancels.find((c) => c.orderId === "hedge-q1"),
		).toBeUndefined();
	});

	it("records probSig.observedAtMs in lastAnchorAtMs and falls back tau on early endDateMs", () => {
		const dec = planRegimeBandMaker(
			makeInput({
				endDateMs: NOW - 30_000,
				game: {
					startedAtMs: NOW - 60_000,
					ended: false,
					endedConfirmed: true,
					lifecyclePhase: "live",
					period: "Live",
					observedAtMs: NOW,
				},
				probabilityModel: { ...PROB_50, observedAtMs: NOW - 1_234 },
				regimeSignal: CHOP_SIG,
			}),
			BASE_CFG,
		);
		expect(dec.nextState.lastAnchorAtMs).toBe(NOW - 1_234);
		expect(dec.plan.diagnostics.tau).toBeGreaterThan(0.95);
		expect(dec.plan.status).toBe("quoted");
	});

	it("freezes Lane A calm-pool on calendar hazard and refuses sports without macro anchor", () => {
		const haz = planRegimeBandMaker(
			makeInput({
				regimeSignal: CHOP_SIG,
				subsidyPositiveEv: true,
				features: { eventProbSum: 1.01, calendarHazardActive: true },
			}),
			BASE_CFG,
		);
		expect(haz.plan.reason).toBe("calendar_hazard_freeze");
		expect(haz.plan.intents).toHaveLength(0);

		const sportsNoAnchor = planRegimeBandMaker(
			makeInput({
				regimeSignal: CHOP_SIG,
				subsidyPositiveEv: false,
				features: { eventProbSum: 1.01, calendarHazardActive: false },
			}),
			BASE_CFG,
		);
		expect(sportsNoAnchor.plan.status).toBe("blocked");
		expect(sportsNoAnchor.plan.reason).toBe("macro_anchor_missing");
	});

	it("never posts simultaneous BUY light + SELL heavy in terminal_pin_reduce_only", () => {
		const late = NOW + 15 * 60_000;
		const dec = planRegimeBandMaker(
			makeInput(
				{
					endDateMs: late,
					probabilityModel: { ...PROB_50, pHat: 0.34 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 10,
								costUsdc: 3.5,
								lots: [{ shares: 10, costUsdc: 3.5 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.32,
				0.34,
			),
			{ ...BASE_CFG, maxScratchPairSum: 1.02 },
		);
		expect(dec.plan.reason).toBe("terminal_pin_reduce_only");
		// 0.35 + 0.66 = 1.01 <= 1.02 and 0.66 >= 0.20 -> MERGE bid placed, zero SELL tok-a
		expect(dec.plan.intents.some((i) => i.tokenId === "tok-b")).toBe(true);
		expect(dec.plan.sellIntents).toHaveLength(0);
	});

	it("never chases momentum when flat in logit_drift_shield without macro underpricing", () => {
		const flatNoEdge = planRegimeBandMaker(
			makeInput({
				probabilityModel: { ...PROB_50, pHat: 0.5 },
				regimeSignal: {
					...CHOP_SIG,
					regime: "momentum_continuation",
					trendScore: 0.65,
				},
			}),
			BASE_CFG,
		);
		expect(flatNoEdge.plan.reason).toBe("logit_drift_shield");
		expect(flatNoEdge.plan.intents).toHaveLength(0);
		expect(flatNoEdge.plan.sellIntents).toHaveLength(0);

		const flatWithMacroEdge = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.55 },
					regimeSignal: {
						...CHOP_SIG,
						regime: "momentum_continuation",
						trendScore: 0.65,
					},
				},
				0.48,
				0.5,
			),
			BASE_CFG,
		);
		expect(flatWithMacroEdge.plan.reason).toBe("logit_drift_shield");
		expect(
			flatWithMacroEdge.plan.intents.some((i) => i.tokenId === "tok-a"),
		).toBe(true);
	});

	it("recycles risk-free matched pairs without choking on marketCapUsd", () => {
		const dec = planRegimeBandMaker(
			makeInput({
				probabilityModel: PROB_50,
				regimeSignal: CHOP_SIG,
				account: {
					holdings: [
						{
							tokenId: "tok-a",
							shares: 100,
							costUsdc: 49,
							lots: [{ shares: 100, costUsdc: 49 }],
						},
						{
							tokenId: "tok-b",
							shares: 100,
							costUsdc: 49,
							lots: [{ shares: 100, costUsdc: 49 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW,
					lastFillAtByToken: {},
				},
			}),
			{ ...BASE_CFG, marketCapUsd: 60 },
		);
		expect(dec.plan.status).toBe("quoted");
		expect(dec.plan.intents.length).toBeGreaterThanOrEqual(2);
	});

	it("posts bounded stepped dip ladder in calm chop and cancels steps on shock or half-loss cap", () => {
		const laddered = planRegimeBandMaker(
			makeInput({
				probabilityModel: PROB_50,
				regimeSignal: CHOP_SIG,
			}),
			{
				...BASE_CFG,
				chopLadderEnabled: true,
				maxSteps: 2,
				stepSpacingCents: 2,
				stepSizeMult: 1.5,
				inventoryCapShares: 60,
				marketCapUsd: 120,
			},
		);
		expect(laddered.plan.intents.some((i) => i.level === 1)).toBe(true);
		expect(laddered.plan.intents.some((i) => i.level === 2)).toBe(true);
		expect(laddered.plan.diagnostics.heavyStepCount).toBeGreaterThanOrEqual(2);

		// Above 50% of maxMarketLossUsd -> no deeper k>=1 steps on heavy side tok-a
		const guarded = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.42 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 50,
								costUsdc: 29,
								lots: [{ shares: 50, costUsdc: 29 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.41,
				0.43,
			),
			{
				...BASE_CFG,
				chopLadderEnabled: true,
				maxSteps: 2,
				maxMarketLossUsd: 12,
				inventoryCapShares: 120,
				marketCapUsd: 120,
			},
		);
		expect(
			guarded.plan.intents.some((i) => i.tokenId === "tok-a" && i.level >= 1),
		).toBe(false);
	});

	it("prefers rebound SELL TP over MERGE when anchor beats basis + reboundSellEdgeCents", () => {
		const dec = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.59 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 10,
								costUsdc: 4.8,
								lots: [{ shares: 10, costUsdc: 4.8 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.54,
				0.56,
			),
			{
				...BASE_CFG,
				overshootEntryEdgeCents: 6,
				reboundSellEdgeCents: 2,
				maxMergePairSum: 0.99,
			},
		);
		expect(dec.plan.sellIntents).toHaveLength(1);
		expect(dec.plan.sellIntents[0]?.tokenId).toBe("tok-a");
		// Single-exit rule strictly preserved: zero simultaneous BUY light on tok-b
		expect(
			dec.plan.intents.some((i) => i.tokenId === "tok-b" && i.level === 0),
		).toBe(false);
	});

	it("Fix H+I: halts heavy-side adds when underwater and widens light-side hedge to maxScratchPairSum", () => {
		const dec = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.45 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 10,
								costUsdc: 5.2,
								lots: [{ shares: 10, costUsdc: 5.2 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.44,
				0.46,
			),
			{
				...BASE_CFG,
				chopLadderEnabled: true,
				maxSteps: 2,
				overshootEntryEdgeCents: 6,
				maxMergePairSum: 0.985,
				maxScratchPairSum: 1.02,
				maxMarketLossUsd: 50,
				inventoryCapShares: 80,
				marketCapUsd: 120,
			},
		);
		expect(dec.plan.intents.some((i) => i.tokenId === "tok-a")).toBe(false);
		const hedgeB = dec.plan.intents.find(
			(i) => i.tokenId === "tok-b" && i.level === 0,
		);
		expect(hedgeB).toBeDefined();
		expect(hedgeB?.limitPrice).toBeCloseTo(0.5, 4);
	});

	it("Fix H: blocks additional heavy-side L0/stepped buys once stepped budget is exhausted", () => {
		const dec = planRegimeBandMaker(
			makeInput(
				{
					probabilityModel: { ...PROB_50, pHat: 0.5 },
					regimeSignal: CHOP_SIG,
					account: {
						holdings: [
							{
								tokenId: "tok-a",
								shares: 15,
								costUsdc: 7.5,
								lots: [{ shares: 15, costUsdc: 7.5 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW,
						lastFillAtByToken: {},
					},
				},
				0.49,
				0.51,
			),
			{
				...BASE_CFG,
				chopLadderEnabled: true,
				sizeShares: 5,
				maxSteps: 2,
				maxMergePairSum: 0.99,
				maxMarketLossUsd: 50,
				inventoryCapShares: 80,
				marketCapUsd: 120,
			},
		);
		expect(dec.plan.intents.some((i) => i.tokenId === "tok-a")).toBe(false);
		expect(
			dec.plan.intents.some((i) => i.tokenId === "tok-b" && i.level === 0),
		).toBe(true);
	});
});
