// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	type AlgorithmMarketTraceInput,
	computeAlgorithmTraceDigests,
	formatTraceUtcAxis,
	projectAlgorithmMarketTrace,
	renderAlgorithmMarketTraceSvg,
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
		const trace = projectAlgorithmMarketTrace(baseInput());
		const svg = renderAlgorithmMarketTraceSvg(trace);

		expect(trace.exitMechanism).toBe("paired_opposite_buy_to_settlement");
		expect(trace.summary.hedgeCapBasis).toBe("fifo_unmatched_lots");
		expect(trace.lines.some((l) => l.kind === "desired_sell")).toBe(false);

		// Heavy leg A: 5 sh, unmatched 3 sh. Newest lot is 3 sh @ 1.70/3 = 0.56666...
		// maxOppBuy = 0.98 - 0.56666... = 0.4133
		const hedgeLine = trace.lines.find(
			(l) => l.kind === "desired_hedge_target",
		);
		expect(hedgeLine).toBeDefined();
		expect(hedgeLine?.side).toBe("BUY");
		expect(hedgeLine?.tokenId).toBe(TOKEN_B);
		expect(hedgeLine?.nativePrice).toBeCloseTo(0.4133, 3);

		// Outcome B pill tags clarify leg B and equivalent A probability.
		expect(svg).toContain("REST B 38¢ (≡62¢)");
		expect(svg).toContain("PLAN B 37¢ (≡63¢)");
		expect(svg).not.toContain('opacity="0.0"');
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
		expect(
			mismatch.lines.find((l) => l.kind === "desired_hedge_target")
				?.nativePrice,
		).toBeCloseTo(0.44, 3);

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
			sliverTrace.lines.find((l) => l.kind === "desired_hedge_target")
				?.nativePrice,
		).toBeCloseTo(0.48, 3);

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
		expect(late.lines.some((l) => l.kind === "settlement_target")).toBe(true);
		expect(late.lines.filter((l) => l.kind === "desired_quote")).toHaveLength(
			2,
		);

		const unknown = projectAlgorithmMarketTrace(
			baseInput({ algorithmId: "poly.future-unknown" }),
		);
		expect(unknown.exitMechanism).toBe("none");
		expect(unknown.summary.configAvailable).toBe(false);
		expect(unknown.lines).toEqual([]);

		const rewards = projectAlgorithmMarketTrace(
			baseInput({ algorithmId: "poly.rewards-maker" }),
		);
		expect(rewards.exitMechanism).toBe("none");
		expect(rewards.summary.configAvailable).toBe(false);
		expect(rewards.lines).toEqual([]);
		expect(rewards.zones).toEqual([]);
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
