// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	type AlgorithmMarketTraceInput,
	computeAlgorithmTraceDigests,
	computeStepNetEntryProbA,
	computeTrackingPnlAtPrice,
	dedupeDesiredQuotesAgainstResting,
	formatPositionDirectionSummary,
	formatTraceUtcAxis,
	projectAlgorithmMarketTrace,
	renderAlgorithmMarketTraceSvg,
	replayPositionTimeline,
} from "@/features/algorithms";

const BASE_MM_CONFIG = {
	pairSum: 0.98,
	levels: 1,
	sizeShares: 5,
	maxSpreadCents: 6,
	inventoryCapShares: 10,
	marketCapUsd: 25,
	realizedLegCap: false,
	engineVersion: "v2",
	maxHedgePairSum: 0.98,
	hedgeCapBasis: "unmatched",
	minHalfSpreadCents: 1,
	minFairPrice: 0.2,
	maxFairPrice: 0.8,
} as const;

const TOKEN_A = "1001";
const TOKEN_B = "1002";

function baseInput(
	overrides: Partial<AlgorithmMarketTraceInput> = {},
): AlgorithmMarketTraceInput {
	return {
		algorithmId: "poly.market-maker.two-sided",
		algorithmVersionId: `sha256:${"a".repeat(64)}`,
		configHash: `sha256:${"b".repeat(64)}`,
		effectiveConfig: { ...BASE_MM_CONFIG },
		asOfMs: 1_766_700_000_000,
		conditionId: `0x${"1".repeat(64)}`,
		marketTitle: "ITF: Player A vs Player B",
		outcomes: ["Player A", "Player B"],
		tokenIds: [TOKEN_A, TOKEN_B],
		priceSeries: [
			{ tsMs: 1_766_696_400_000, mid: 0.55 },
			{ tsMs: 1_766_698_200_000, mid: 0.61 },
			{ tsMs: 1_766_700_000_000, mid: 0.68 },
		],
		fills: [
			{
				id: "fill-1",
				tsMs: 1_766_697_000_000,
				tokenId: TOKEN_A,
				side: "BUY",
				price: 0.54,
				shares: 5,
				role: "maker",
				orderId: "ord-1",
				feeUsdc: 0,
			},
			{
				id: "fill-2",
				tsMs: 1_766_698_000_000,
				tokenId: TOKEN_B,
				side: "BUY",
				price: 0.38,
				shares: 2,
				role: "maker",
				orderId: "ord-2",
				feeUsdc: 0,
			},
		],
		restingOrders: [
			{
				orderId: "ord-rest-b",
				tokenId: TOKEN_B,
				side: "BUY",
				limitPrice: 0.38,
				shares: 3,
				placedAtMs: 1_766_699_000_000,
				status: "open",
			},
		],
		desiredQuotes: [
			{
				tokenId: TOKEN_B,
				outcome: "Player B",
				side: "BUY",
				limitPrice: 0.37,
				shares: 3,
				level: 1,
			},
		],
		holdings: [
			{
				tokenId: TOKEN_A,
				outcome: "Player A",
				shares: 5,
				costUsdc: 2.7,
				vwap: 0.54,
				lots: [
					{ shares: 2, costUsdc: 1.0 },
					{ shares: 3, costUsdc: 1.7 },
				],
			},
			{
				tokenId: TOKEN_B,
				outcome: "Player B",
				shares: 2,
				costUsdc: 0.76,
				vwap: 0.38,
				lots: [{ shares: 2, costUsdc: 0.76 }],
			},
		],
		latestDecision: {
			decidedAtMs: 1_766_700_000_000,
			status: "ready",
			outcome: "placed",
			reason: "quoted",
			detail: null,
		},
		...overrides,
	};
}

describe("algorithm market-trace projection and SVG renderer", () => {
	it("is byte-identical across repeated calls and shuffled input order", () => {
		const a = baseInput();
		const b = baseInput({
			fills: [...a.fills].reverse(),
			priceSeries: [...a.priceSeries].reverse(),
			holdings: [...a.holdings].reverse(),
			desiredQuotes: [
				{
					tokenId: TOKEN_A,
					outcome: "Player A",
					side: "BUY",
					limitPrice: 0.52,
					shares: 5,
					level: 1,
				},
				{
					tokenId: TOKEN_B,
					outcome: "Player B",
					side: "BUY",
					limitPrice: 0.37,
					shares: 3,
					level: 1,
				},
			],
			restingOrders: [
				{
					orderId: "ord-rest-a",
					tokenId: TOKEN_A,
					side: "BUY",
					limitPrice: 0.51,
					shares: 5,
					placedAtMs: 1_766_699_000_000,
					status: "open",
				},
				{
					orderId: "ord-rest-b",
					tokenId: TOKEN_B,
					side: "BUY",
					limitPrice: 0.38,
					shares: 3,
					placedAtMs: 1_766_699_000_000,
					status: "open",
				},
			],
		});
		const aFull = baseInput({
			desiredQuotes: [...b.desiredQuotes].reverse(),
			restingOrders: [...b.restingOrders].reverse(),
		});
		const traceA = projectAlgorithmMarketTrace(aFull);
		const traceB = projectAlgorithmMarketTrace(b);
		const svgA = renderAlgorithmMarketTraceSvg(traceA);
		const svgB = renderAlgorithmMarketTraceSvg(traceB);
		const digestsA = computeAlgorithmTraceDigests(traceA, svgA);
		const digestsB = computeAlgorithmTraceDigests(traceB, svgB);

		expect(traceB).toEqual(traceA);
		expect(svgB).toBe(svgA);
		expect(digestsB).toEqual(digestsA);
		expect(digestsA.traceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(digestsA.imageSha256).toMatch(/^sha256:[a-f0-9]{64}$/);
	});

	it("walks FIFO unmatched lots newest-to-oldest and never fabricates literal SELL orders for buy-only maker", () => {
		const trace = projectAlgorithmMarketTrace(
			baseInput({
				restingOrders: [
					{
						orderId: "ord-rest-a",
						tokenId: TOKEN_A,
						side: "BUY",
						limitPrice: 0.51,
						shares: 5,
						placedAtMs: 1_766_699_000_000,
						status: "open",
					},
					{
						orderId: "ord-rest-b",
						tokenId: TOKEN_B,
						side: "BUY",
						limitPrice: 0.38,
						shares: 3,
						placedAtMs: 1_766_699_000_000,
						status: "open",
					},
				],
			}),
		);
		const svg = renderAlgorithmMarketTraceSvg(trace);

		expect(trace.exitMechanism).toBe("paired_opposite_buy_to_settlement");
		expect(trace.summary.hedgeCapBasis).toBe("fifo_unmatched_lots");
		expect(trace.lines.some((l) => l.kind === "desired_sell")).toBe(false);
		expect(trace.lines.some((l) => l.kind === "desired_hedge_target")).toBe(
			false,
		);
		expect(trace.lines.some((l) => l.kind === "vwap_a")).toBe(false);
		expect(trace.lines.some((l) => l.kind === "vwap_b_equiv")).toBe(false);
		expect(trace.zones).toEqual([]);

		// Outcome B pill tags clarify leg B and equivalent A probability.
		expect(svg).toContain("Bid B 38¢ (≡62¢)");
		expect(svg).toContain("Plan Bid B 37¢ (≡63¢)");
		expect(svg).not.toContain('opacity="0.0"');
		expect(svg).not.toContain("TARGET HEDGE");

		// Directional Polymarket green/red resting-order tones (Outcome A BUY = emerald, Outcome B BUY = rose).
		const restA = trace.lines.find((l) => l.id === "rest:ord-rest-a");
		const restB = trace.lines.find((l) => l.id === "rest:ord-rest-b");
		expect(restA?.tone).toBe("emerald");
		expect(restB?.tone).toBe("rose");
	});

	it("maps resting SELL orders with Polymarket directional polarity (Ask Yes = rose, Ask No = emerald)", () => {
		const trace = projectAlgorithmMarketTrace(
			baseInput({
				restingOrders: [
					{
						orderId: "ord-sell-a",
						tokenId: TOKEN_A,
						side: "SELL",
						limitPrice: 0.61,
						shares: 4,
						placedAtMs: 1_766_699_000_000,
						status: "open",
					},
					{
						orderId: "ord-sell-b",
						tokenId: TOKEN_B,
						side: "SELL",
						limitPrice: 0.39,
						shares: 4,
						placedAtMs: 1_766_699_000_000,
						status: "open",
					},
				],
			}),
		);
		expect(trace.lines.find((l) => l.id === "rest:ord-sell-a")?.tone).toBe(
			"rose",
		);
		expect(trace.lines.find((l) => l.id === "rest:ord-sell-b")?.tone).toBe(
			"emerald",
		);
	});

	it("falls back honestly to whole_token_vwap_upper_bound when lot sums do not match shares or any lot is invalid", () => {
		const mismatch = projectAlgorithmMarketTrace(
			baseInput({
				holdings: [
					{
						tokenId: TOKEN_A,
						outcome: "Player A",
						shares: 5,
						costUsdc: 2.7,
						vwap: 0.54,
						lots: [{ shares: 1, costUsdc: 0.5 }],
					},
				],
			}),
		);
		expect(mismatch.summary.hedgeCapBasis).toBe("whole_token_vwap_upper_bound");
		expect(mismatch.lines.some((l) => l.kind === "desired_hedge_target")).toBe(
			false,
		);

		const corrupt = projectAlgorithmMarketTrace(
			baseInput({
				holdings: [
					{
						tokenId: TOKEN_A,
						outcome: "Player A",
						shares: 5,
						costUsdc: 2.7,
						vwap: 0.54,
						lots: [
							{ shares: 5, costUsdc: 2.7 },
							{ shares: -1, costUsdc: 0.5 },
						],
					},
				],
			}),
		);
		expect(corrupt.summary.hedgeCapBasis).toBe("whole_token_vwap_upper_bound");
	});

	it("omits hedge targets on v2 without maxHedgePairSum, ignores <=0.05 sliver lots, and omits green zone when cap<=0", () => {
		const {
			maxHedgePairSum: _omitted,
			hedgeCapBasis: _basis,
			...v2NoCap
		} = BASE_MM_CONFIG;
		const noCapTrace = projectAlgorithmMarketTrace(
			baseInput({ effectiveConfig: v2NoCap }),
		);
		expect(noCapTrace.summary.hedgeCapBasis).toBe("unavailable");
		expect(
			noCapTrace.lines.some((l) => l.kind === "desired_hedge_target"),
		).toBe(false);

		const sliverTrace = projectAlgorithmMarketTrace(
			baseInput({
				holdings: [
					{
						tokenId: TOKEN_A,
						outcome: "Player A",
						shares: 5,
						costUsdc: 2.508,
						vwap: 0.5016,
						lots: [
							{ shares: 4.98, costUsdc: 2.49 },
							{ shares: 0.02, costUsdc: 0.018 },
						],
					},
					{
						tokenId: TOKEN_B,
						outcome: "Player B",
						shares: 2,
						costUsdc: 0.76,
						vwap: 0.38,
						lots: [{ shares: 2, costUsdc: 0.76 }],
					},
				],
			}),
		);
		expect(sliverTrace.summary.hedgeCapBasis).toBe("fifo_unmatched_lots");
		expect(
			sliverTrace.lines.some((l) => l.kind === "desired_hedge_target"),
		).toBe(false);

		const underwaterTrace = projectAlgorithmMarketTrace(
			baseInput({
				holdings: [
					{
						tokenId: TOKEN_A,
						outcome: "Player A",
						shares: 5,
						costUsdc: 4.95,
						vwap: 0.99,
						lots: [{ shares: 5, costUsdc: 4.95 }],
					},
				],
			}),
		);
		expect(
			underwaterTrace.lines.some((l) => l.kind === "desired_hedge_target"),
		).toBe(false);
		expect(
			underwaterTrace.zones.some((z) => z.kind === "hedge_profit_target"),
		).toBe(false);
	});

	it("withholds derived holdings and hedge targets when fills or trades are truncated", () => {
		for (const flag of [
			{ fillsTruncated: true },
			{ tradesTruncated: true },
		] as const) {
			const trace = projectAlgorithmMarketTrace(baseInput(flag));
			expect(trace.summary.holdingsComplete).toBe(false);
			expect(trace.summary.vwapA).toBeNull();
			expect(trace.summary.vwapB).toBeNull();
			expect(trace.summary.pairVwap).toBeNull();
			expect(trace.summary.lockedEdgeCents).toBeNull();
			expect(trace.lines.some((l) => l.kind === "desired_hedge_target")).toBe(
				false,
			);
		}
	});

	it("fails closed on missing or invalid config without emitting derived bands or targets", () => {
		const trace = projectAlgorithmMarketTrace(
			baseInput({ effectiveConfig: { bogus: true } }),
		);
		expect(trace.summary.configAvailable).toBe(false);
		expect(trace.lines.some((l) => l.kind === "quoting_band_min")).toBe(false);
		expect(trace.lines.some((l) => l.kind === "desired_hedge_target")).toBe(
			false,
		);
	});

	it("projects late-settle as hold_to_settlement targeting $1.00 and fails closed for unknown algorithms", () => {
		const late = projectAlgorithmMarketTrace(
			baseInput({
				algorithmId: "poly.late-settle",
				effectiveConfig: {
					levels: [0.95, 0.97],
					marginPerShare: 0.01,
					perMarketFraction: 0.1,
					allocatedCashUsdc: 100,
					resultMaxAgeSec: 300,
					bookMaxAgeSec: 60,
					maxFinalAgeSec: 600,
					tailStopRate: 0.05,
					pricingLossRate: 0.02,
					forecastResolutionHours: 1,
					forecastProvenance: "unit-test",
				},
			}),
		);
		expect(late.exitMechanism).toBe("hold_to_settlement");
		expect(late.lines.some((l) => l.kind === "settlement_target")).toBe(false);
		expect(late.zones).toEqual([]);
		expect(late.lines.filter((l) => l.kind === "desired_quote")).toHaveLength(
			2,
		);

		const unknown = projectAlgorithmMarketTrace(
			baseInput({ algorithmId: "poly.future-unknown" }),
		);
		expect(unknown.exitMechanism).toBe("none");
		expect(unknown.summary.configAvailable).toBe(false);
		expect(unknown.lines.every((l) => l.kind === "resting_order")).toBe(true);
		expect(unknown.lines.some((l) => l.kind === "desired_quote")).toBe(false);

		const rewards = projectAlgorithmMarketTrace(
			baseInput({
				algorithmId: "poly.rewards-maker",
				effectiveConfig: {
					quoteOffsetFraction: 0.35,
					maxQuoteOffsetCents: 1.5,
					sizeShares: 20,
					marketCapUsd: 50,
					maxInventorySkewShares: 20,
					requoteTicks: 1,
					staleBookMs: 45_000,
					minMid: 0.27,
					maxMid: 0.73,
					minHoursToExpiry: 1.5,
				},
			}),
		);
		expect(rewards.exitMechanism).toBe("paired_opposite_buy_to_settlement");
		expect(rewards.summary.configAvailable).toBe(true);
		expect(rewards.positionTimeline?.length).toBe(2);
		expect(
			rewards.lines.some(
				(l) => l.kind === "quoting_band_min" || l.kind === "quoting_band_max",
			),
		).toBe(false);
		expect(rewards.lines.some((l) => l.kind === "resting_order")).toBe(true);
	});

	it("omits Min/Max quoting bands from market-maker traces and deduplicates desired quotes within 0.5c", () => {
		const trace = projectAlgorithmMarketTrace(
			baseInput({
				restingOrders: [
					{
						orderId: "ord-rest-1",
						tokenId: TOKEN_A,
						side: "BUY",
						limitPrice: 0.34,
						shares: 20,
						placedAtMs: 1_766_699_000_000,
						status: "open",
					},
				],
				desiredQuotes: [
					{
						tokenId: TOKEN_A,
						outcome: "Player A",
						side: "BUY",
						limitPrice: 0.344, // within 0.5c -> suppressed
						shares: 20,
					},
					{
						tokenId: TOKEN_B,
						outcome: "Player B",
						side: "BUY",
						limitPrice: 0.62, // distinct -> kept
						shares: 20,
					},
				],
			}),
		);
		expect(
			trace.lines.some(
				(l) => l.kind === "quoting_band_min" || l.kind === "quoting_band_max",
			),
		).toBe(false);
		expect(trace.zones.some((z) => z.kind === "extreme_odds_no_quote")).toBe(
			false,
		);
		expect(trace.lines.filter((l) => l.kind === "resting_order")).toHaveLength(
			1,
		);
		expect(trace.lines.filter((l) => l.kind === "desired_quote")).toHaveLength(
			1,
		);
		expect(
			dedupeDesiredQuotesAgainstResting(
				[
					{
						orderId: "r1",
						tokenId: TOKEN_A,
						side: "BUY",
						limitPrice: 0.5,
						shares: 10,
						placedAtMs: null,
						status: "open",
					},
				],
				[
					{
						tokenId: TOKEN_A,
						outcome: "A",
						side: "BUY",
						limitPrice: 0.504,
						shares: 10,
					},
					{
						tokenId: TOKEN_A,
						outcome: "A",
						side: "BUY",
						limitPrice: 0.51,
						shares: 10,
					},
				],
			),
		).toHaveLength(1);
	});

	it("replays FIFO positionTimeline with exact Tokyo 7C/10C/8C breakeven, SELL+fees invariant, flips, out-of-range BE, and oversells", () => {
		// Tokyo 7C: 20 NO @ 0.64 + 8 YES @ 0.35 -> net +12 NO, BE ~0.3667, YES->0 gives +$4.40
		const tokyo7 = replayPositionTimeline({
			tokenA: TOKEN_A,
			tokenB: TOKEN_B,
			holdingsComplete: true,
			fills: [
				{
					id: "1",
					tsMs: 1000,
					tokenId: TOKEN_B,
					side: "BUY",
					price: 0.64,
					shares: 20,
					role: "maker",
					orderId: "o1",
					feeUsdc: 0,
				},
				{
					id: "2",
					tsMs: 2000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.35,
					shares: 8,
					role: "maker",
					orderId: "o2",
					feeUsdc: 0,
				},
			],
		});
		const last7 = tokyo7[tokyo7.length - 1];
		if (!last7 || last7.breakevenProbA === null) {
			throw new Error("expected tokyo7 step with breakeven");
		}
		expect(last7.preferredDirection).toBe("down");
		expect(last7.matchedShares).toBe(8);
		expect(last7.netDeltaShares).toBe(-12);
		expect(last7.breakevenProbA).toBeCloseTo((2.8 + 12.8 - 20) / -12, 3);
		expect(computeTrackingPnlAtPrice(last7, 0)).toBeCloseTo(4.4, 2);
		expect(computeTrackingPnlAtPrice(last7, last7.breakevenProbA)).toBeCloseTo(
			0,
			2,
		);

		// Tokyo 10C: 20 NO @ 0.802 + 16.28 YES @ 0.22 -> net +3.72 NO, BE ~0.1025
		const tokyo10 = replayPositionTimeline({
			tokenA: TOKEN_A,
			tokenB: TOKEN_B,
			holdingsComplete: true,
			fills: [
				{
					id: "1",
					tsMs: 1000,
					tokenId: TOKEN_B,
					side: "BUY",
					price: 0.802,
					shares: 20,
					role: "maker",
					orderId: "o1",
					feeUsdc: 0,
				},
				{
					id: "2",
					tsMs: 2000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.22,
					shares: 16.28,
					role: "maker",
					orderId: "o2",
					feeUsdc: 0,
				},
			],
		});
		const last10 = tokyo10[tokyo10.length - 1];
		if (!last10 || last10.breakevenProbA === null) {
			throw new Error("expected tokyo10 step with breakeven");
		}
		expect(last10.preferredDirection).toBe("down");
		expect(last10.breakevenProbA).toBeCloseTo(0.1017, 4);
		expect(
			computeTrackingPnlAtPrice(last10, last10.breakevenProbA),
		).toBeCloseTo(0, 2);

		// SELL + fees basis consistency (gross realized P&L + separate fees)
		const sellFees = replayPositionTimeline({
			tokenA: TOKEN_A,
			tokenB: TOKEN_B,
			holdingsComplete: true,
			fills: [
				{
					id: "1",
					tsMs: 1000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.5,
					shares: 10,
					role: "maker",
					orderId: "o1",
					feeUsdc: 0.1,
				},
				{
					id: "2",
					tsMs: 2000,
					tokenId: TOKEN_A,
					side: "SELL",
					price: 0.7,
					shares: 5,
					role: "maker",
					orderId: "o2",
					feeUsdc: 0.05,
				},
			],
		});
		const sf = sellFees[sellFees.length - 1];
		if (!sf || sf.breakevenProbA === null) {
			throw new Error("expected sellFees step with breakeven");
		}
		expect(sf.realizedPnlUsdc).toBeCloseTo(1.0, 4);
		expect(sf.feesUsdc).toBeCloseTo(0.15, 4);
		expect(sf.feesComplete).toBe(true);
		expect(sf.basisComplete).toBe(true);
		expect(sf.breakevenProbA).toBeCloseTo(0.33, 4);
		expect(computeTrackingPnlAtPrice(sf, sf.breakevenProbA)).toBeCloseTo(0, 4);

		// Direction flip + locked profit
		const flips = replayPositionTimeline({
			tokenA: TOKEN_A,
			tokenB: TOKEN_B,
			holdingsComplete: true,
			fills: [
				{
					id: "1",
					tsMs: 1000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.4,
					shares: 5,
					role: "maker",
					orderId: "o1",
					feeUsdc: 0,
				},
				{
					id: "2",
					tsMs: 2000,
					tokenId: TOKEN_B,
					side: "BUY",
					price: 0.55,
					shares: 10,
					role: "maker",
					orderId: "o2",
					feeUsdc: 0,
				},
				{
					id: "3",
					tsMs: 3000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.44,
					shares: 5,
					role: "maker",
					orderId: "o3",
					feeUsdc: 0,
				},
				{
					id: "4",
					tsMs: 4000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.6,
					shares: 4,
					role: "maker",
					orderId: "o4",
					feeUsdc: 0,
				},
			],
		});
		expect(flips[1]?.preferredDirection).toBe("down");
		expect(flips[1]?.breakevenProbA).toBeCloseTo(0.5, 4);
		expect(flips[2]?.preferredDirection).toBe("locked_profit");
		expect(flips[2]?.breakevenProbA).toBeNull();
		expect(flips[2]?.pnlAtYesWinUsdc).toBeCloseTo(0.3, 2);
		expect(flips[3]?.preferredDirection).toBe("up");
		expect(flips[3]?.breakevenProbA).toBeCloseTo(0.525, 4);

		// Out-of-range breakeven stays raw (never clamped to [0.01, 0.99])
		const alwaysWin = replayPositionTimeline({
			tokenA: TOKEN_A,
			tokenB: TOKEN_B,
			holdingsComplete: true,
			fills: [
				{
					id: "1",
					tsMs: 1000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.3,
					shares: 10,
					role: "maker",
					orderId: "o1",
					feeUsdc: 0,
				},
				{
					id: "2",
					tsMs: 2000,
					tokenId: TOKEN_B,
					side: "BUY",
					price: 0.4,
					shares: 6,
					role: "maker",
					orderId: "o2",
					feeUsdc: 0,
				},
			],
		});
		expect(alwaysWin[1]?.breakevenProbA).toBeCloseTo(-0.15, 4);

		// Nullable fee sets feesComplete=false; oversell sets basisComplete=false; truncation returns []
		const nullFeeOversell = replayPositionTimeline({
			tokenA: TOKEN_A,
			tokenB: TOKEN_B,
			holdingsComplete: true,
			fills: [
				{
					id: "1",
					tsMs: 1000,
					tokenId: TOKEN_A,
					side: "BUY",
					price: 0.5,
					shares: 2,
					role: "maker",
					orderId: "o1",
					feeUsdc: null,
				},
				{
					id: "2",
					tsMs: 2000,
					tokenId: TOKEN_A,
					side: "SELL",
					price: 0.6,
					shares: 5,
					role: "maker",
					orderId: "o2",
					feeUsdc: 0,
				},
			],
		});
		expect(nullFeeOversell[1]?.feesComplete).toBe(false);
		expect(nullFeeOversell[1]?.basisComplete).toBe(false);
		expect(
			replayPositionTimeline({
				tokenA: TOKEN_A,
				tokenB: TOKEN_B,
				holdingsComplete: false,
				fills: [
					{
						id: "1",
						tsMs: 1000,
						tokenId: TOKEN_A,
						side: "BUY",
						price: 0.5,
						shares: 2,
						role: "maker",
						orderId: "o1",
						feeUsdc: 0,
					},
				],
			}),
		).toEqual([]);
	});

	it("renders live non-zero Tracking P&L in SVG when priceSeries ends before fills and unwraps rewards-maker policy envelope", () => {
		const trace = projectAlgorithmMarketTrace(
			baseInput({
				algorithmId: "poly.rewards-maker",
				effectiveConfig: {
					market: { kind: "event" },
					config: {
						quoteOffsetFraction: 0.35,
						maxQuoteOffsetCents: 1.5,
						sizeShares: 20,
						marketCapUsd: 50,
						maxInventorySkewShares: 20,
						requoteTicks: 1,
						staleBookMs: 45_000,
						minMid: 0.27,
						maxMid: 0.73,
						minHoursToExpiry: 1.5,
					},
					maxMarkets: 6,
				},
				priceSeries: [
					{ tsMs: 1_766_700_000_000, mid: 0.4 },
					{ tsMs: 1_766_700_060_000, mid: 0.42 },
				],
				fills: [
					{
						id: "f-late",
						tsMs: 1_766_703_600_000,
						tokenId: TOKEN_A,
						side: "BUY",
						price: 0.4,
						shares: 10,
						role: "maker",
						orderId: "o-late",
						feeUsdc: 0,
					},
				],
			}),
		);
		expect(trace.summary.configAvailable).toBe(true);
		expect(trace.currentMidA).toBeCloseTo(0.42, 4);
		const svg = renderAlgorithmMarketTraceSvg(trace);
		expect(svg).toContain("+$0.20");
		const svgLive = renderAlgorithmMarketTraceSvg({
			...trace,
			currentMidA: 0.65,
			windowEndMs: 1_766_707_200_000,
		});
		expect(svgLive).toContain("+$2.50");
		expect(svgLive).toContain('text-anchor="end">BE 40¢</text>');

		const lossSummary = formatPositionDirectionSummary(
			{
				tsMs: 1_000,
				sharesA: 10,
				sharesB: 6,
				costUsdcA: 8,
				costUsdcB: 5,
				realizedPnlUsdc: 0,
				feesUsdc: 0,
				feesComplete: true,
				basisComplete: true,
				matchedShares: 6,
				netDeltaShares: 4,
				preferredDirection: "up",
				breakevenProbA: 1.75,
				pnlAtYesWinUsdc: -3,
				pnlAtNoWinUsdc: -7,
			},
			"Yes",
			"No",
		);
		expect(lossSummary).toContain("Always -");
	});

	it("separates actual FIFO Avg Entry from pair-subsidized $0 P&L breakeven on paired positions", () => {
		// Miami 80-81°F shape: 25 NO @ 61¢ ($15.25 -> Yes equiv 39¢) + 20 YES @ 32¢ ($6.40)
		// Net = +5 NO (netDelta = -5), 20.0 pairs, breakevenProbA = (6.40 + 15.25 - 25) / -5 = 0.67
		const miamiStep = {
			tsMs: 1_000,
			sharesA: 20,
			sharesB: 25,
			costUsdcA: 6.4,
			costUsdcB: 15.25,
			realizedPnlUsdc: 0,
			feesUsdc: 0,
			feesComplete: true,
			basisComplete: true,
			matchedShares: 20,
			netDeltaShares: -5,
			preferredDirection: "down" as const,
			breakevenProbA: 0.67,
			pnlAtYesWinUsdc: -1.65,
			pnlAtNoWinUsdc: 3.35,
		};
		expect(computeStepNetEntryProbA(miamiStep)).toBeCloseTo(0.39, 4);
		expect(formatPositionDirectionSummary(miamiStep, "Yes", "No")).toBe(
			"+5 No · 20.0 pairs · Avg 39¢ · $0 P&L 67¢ · Wants Yes ↓",
		);

		// Unpaired single-leg position keeps concise Entry summary
		const unpaired = {
			...miamiStep,
			sharesA: 10,
			sharesB: 0,
			costUsdcA: 4.2,
			costUsdcB: 0,
			matchedShares: 0,
			netDeltaShares: 10,
			preferredDirection: "up" as const,
			breakevenProbA: 0.42,
		};
		expect(computeStepNetEntryProbA(unpaired)).toBeCloseTo(0.42, 4);
		expect(formatPositionDirectionSummary(unpaired, "Yes", "No")).toBe(
			"+10 Yes · Entry 42¢ · Wants Yes ↑",
		);

		// Incomplete basis or locked position returns null
		expect(
			computeStepNetEntryProbA({ ...miamiStep, basisComplete: false }),
		).toBeNull();
		expect(
			computeStepNetEntryProbA({ ...miamiStep, netDeltaShares: 0 }),
		).toBeNull();
	});

	it("escapes XML special characters in SVG text and formats UTC axis labels purely", () => {
		const trace = projectAlgorithmMarketTrace(
			baseInput({
				marketTitle: '<script>alert("xss")</script> & More',
				outcomes: ["A<B", "B&C"],
			}),
		);
		const svg = renderAlgorithmMarketTraceSvg(trace);
		expect(svg).not.toContain("<script>");
		expect(svg).toContain("&lt;script&gt;");
		expect(formatTraceUtcAxis(1_766_700_000_000, 3_600_000)).toMatch(
			/^\d{2}:\d{2}Z$/,
		);
		expect(formatTraceUtcAxis(1_766_700_000_000, 48 * 3_600_000)).toMatch(
			/^[A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}$/,
		);
	});
});
