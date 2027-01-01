// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
	hashCanonical,
} from "@/features/algorithms";
import {
	buildMacroSurvivalCurve,
	ceilToTick,
	DEFAULT_MACRO_PARITY_CONFIG,
	evalBracketConservative,
	evalBracketFromSurvival,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	joinMacroParityInput,
	MACRO_PARITY_CODE_VERSION,
	MACRO_PARITY_INPUT_CONTRACT,
	MACRO_PARITY_REASON_CLASSES,
	MACRO_PARITY_REASONS,
	type MacroParityConfig,
	MacroParityConfigSchema,
	type MacroParityInput,
	MacroParityInputSchema,
	macroParityDefinition,
	pavNonIncreasing,
	planMacroParityOrders,
	splitMacroParityInput,
	takerFeePerShare,
} from "@/features/algorithms/macro-parity";

const NOW = Date.parse("2026-12-30T15:00:00.000Z");
const CLOSE = NOW + 10 * 24 * 3_600_000;
const IMPL_REV = "0123456789abcdef0123456789abcdef01234567";
const CORR_ID = `0x${"a".repeat(64)}`;

const BASE_STRIKES = [
	{ k10: 24, yesBid: 0.88, yesAsk: 0.92 },
	{ k10: 25, yesBid: 0.68, yesAsk: 0.72 },
	{ k10: 26, yesBid: 0.43, yesAsk: 0.47 },
	{ k10: 27, yesBid: 0.2, yesAsk: 0.24 },
	{ k10: 28, yesBid: 0.08, yesAsk: 0.12 },
] as const;

function baseInput(
	overrides: Partial<MacroParityInput> = {},
): MacroParityInput {
	return {
		conditionId: "0xcond-macro-1",
		eventId: "ev-cpi-2027-01",
		eventSlug: "january-inflation-us-annual-2027",
		bracketLabel: "2.6%",
		seriesTicker: "KXCPIYOY",
		bracket: { op: "eq", lo10: 26, hi10: 26 },
		yesTokenId: "yes-tok-1",
		noTokenId: "no-tok-1",
		tickSize: 0.01,
		minOrderShares: 5,
		polyCloseUtcMs: CLOSE,
		kalshiCloseUtcMs: CLOSE,
		referenceCurve: {
			seriesTicker: "KXCPIYOY",
			eventTicker: "KXCPIYOY-27JAN",
			strikes: BASE_STRIKES.map((s) => ({ ...s })),
			observedAtMs: NOW - 10_000,
			receiptAtMs: NOW - 5_000,
		},
		feeDescriptor: { r: 0.01, e: 1, to: true },
		heldTokenId: null,
		heldShares: 0,
		yesShares: 0,
		noShares: 0,
		nowMs: NOW,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		// For eq 2.6%: a=25 (bid 0.68, ask 0.72), b=26 (bid 0.43, ask 0.47)
		// conservative: pLow = 0.68 - 0.47 = 0.21, pHigh = 0.72 - 0.43 = 0.29
		// mid: p = 0.70 - 0.45 = 0.25, hs = 0.02 + 0.02 = 0.04
		yesBook: {
			bestBid: 0.17,
			bestAsk: 0.19,
			bestBidShares: 40,
			bestAskShares: 40,
		},
		noBook: {
			bestBid: 0.81,
			bestAsk: 0.83,
			bestBidShares: 40,
			bestAskShares: 40,
		},
		yesBookObservedAtMs: NOW - 1_000,
		noBookObservedAtMs: NOW - 1_000,
		openOrders: [],
		firstEntryFilledAtMs: null,
		slotCapacityUsd: 100,
		...overrides,
	};
}

function makeConfig(
	overrides: Partial<MacroParityConfig> = {},
): MacroParityConfig {
	return { ...DEFAULT_MACRO_PARITY_CONFIG, ...overrides };
}

describe("macro-parity PAV survival curve", () => {
	it("smooths violations into a non-increasing curve clamped to [0, 1]", () => {
		const already = pavNonIncreasing([0.9, 0.7, 0.4, 0.1]);
		expect(already.violations).toBe(0);
		expect(already.pav).toEqual([0.9, 0.7, 0.4, 0.1]);

		const noisy = pavNonIncreasing([1.1, 0.5, 0.7, 0.2, -0.1]);
		expect(noisy.violations).toBe(1);
		expect(noisy.pav).toEqual([1, 0.6, 0.6, 0.2, 0]);
		for (let i = 1; i < noisy.pav.length; i += 1) {
			const prev = noisy.pav[i - 1];
			if (prev === undefined) throw new Error("missing pav value");
			expect(noisy.pav[i]).toBeLessThanOrEqual(prev + 1e-12);
		}
		expect(pavNonIncreasing([])).toEqual({ pav: [], violations: 0 });
		expect(pavNonIncreasing([0.42])).toEqual({ pav: [0.42], violations: 0 });
	});

	it("prevents PAV smoothing inversions so sAsk >= sBid and pHigh >= pLow", () => {
		const curve = buildMacroSurvivalCurve([
			{ k10: 20, yesBid: 0.6, yesAsk: 0.61 },
			{ k10: 21, yesBid: 0.68, yesAsk: 0.69 },
			{ k10: 22, yesBid: 0.4, yesAsk: 0.42 },
		]);
		if (!curve) throw new Error("expected survival curve");
		for (const k of [20, 21, 22]) {
			const askVal = curve.sAsk.get(k);
			const bidVal = curve.sBid.get(k);
			if (askVal === undefined || bidVal === undefined) {
				throw new Error(`missing strike ${k}`);
			}
			expect(askVal).toBeGreaterThanOrEqual(bidVal);
		}
		const cons = evalBracketConservative(
			{ op: "eq", lo10: 21, hi10: 21 },
			curve.sBid,
			curve.sAsk,
			curve.spdMap,
		);
		if (!cons) throw new Error("expected conservative eval");
		expect(cons.pHigh).toBeGreaterThanOrEqual(cons.pLow);
		expect(cons.pLow).toBeGreaterThanOrEqual(0);
		expect(cons.pHigh).toBeLessThanOrEqual(1);
	});

	it("evaluates all 6 bracket ops identically to Probe C3 (mid + conservative)", () => {
		const curve = buildMacroSurvivalCurve(BASE_STRIKES, 2);
		if (!curve) throw new Error("expected survival curve");

		const cases = [
			{
				br: { op: "eq" as const, lo10: 26, hi10: 26 },
				expMid: 0.7 - 0.45,
				expHs: 0.04,
				expLow: 0.68 - 0.47,
				expHigh: 0.72 - 0.43,
				expSpd: 0.04,
			},
			{
				br: { op: "between" as const, lo10: 26, hi10: 27 },
				expMid: 0.7 - 0.22,
				expHs: 0.04,
				expLow: 0.68 - 0.24,
				expHigh: 0.72 - 0.2,
				expSpd: 0.04,
			},
			{
				br: { op: "le" as const, lo10: 25, hi10: null },
				expMid: 1 - 0.7,
				expHs: 0.02,
				expLow: 1 - 0.72,
				expHigh: 1 - 0.68,
				expSpd: 0.04,
			},
			{
				br: { op: "lt" as const, lo10: 26, hi10: null },
				expMid: 1 - 0.7,
				expHs: 0.02,
				expLow: 1 - 0.72,
				expHigh: 1 - 0.68,
				expSpd: 0.04,
			},
			{
				br: { op: "ge" as const, lo10: 26, hi10: null },
				expMid: 0.7,
				expHs: 0.02,
				expLow: 0.68,
				expHigh: 0.72,
				expSpd: 0.04,
			},
			{
				br: { op: "gt" as const, lo10: 26, hi10: null },
				expMid: 0.45,
				expHs: 0.02,
				expLow: 0.43,
				expHigh: 0.47,
				expSpd: 0.04,
			},
		];

		for (const tc of cases) {
			const mid = evalBracketFromSurvival(
				tc.br,
				curve.sMid,
				curve.hsMap,
				curve.spdMap,
			);
			const cons = evalBracketConservative(
				tc.br,
				curve.sBid,
				curve.sAsk,
				curve.spdMap,
			);
			if (!mid || !cons) throw new Error(`expected eval for ${tc.br.op}`);
			expect(mid.p).toBeCloseTo(tc.expMid, 10);
			expect(mid.hs).toBeCloseTo(tc.expHs, 10);
			expect(mid.maxSpd).toBeCloseTo(tc.expSpd, 10);
			expect(cons.pLow).toBeCloseTo(tc.expLow, 10);
			expect(cons.pHigh).toBeCloseTo(tc.expHigh, 10);
			expect(cons.maxSpd).toBeCloseTo(tc.expSpd, 10);
		}

		// Missing flanking strike fails closed as null.
		expect(
			evalBracketFromSurvival(
				{ op: "eq", lo10: 24, hi10: 24 },
				curve.sMid,
				curve.hsMap,
				curve.spdMap,
			),
		).toBeNull();
		expect(
			evalBracketConservative(
				{ op: "between", lo10: 25, hi10: 30 },
				curve.sBid,
				curve.sAsk,
				curve.spdMap,
			),
		).toBeNull();
		// Duplicate k10 fails closed.
		expect(
			buildMacroSurvivalCurve([
				{ k10: 25, yesBid: 0.6, yesAsk: 0.64 },
				{ k10: 25, yesBid: 0.58, yesAsk: 0.62 },
			]),
		).toBeNull();
		// Too few usable strikes fails closed after wide raw strikes are dropped.
		expect(
			buildMacroSurvivalCurve(
				[
					{ k10: 25, yesBid: 0.6, yesAsk: 0.64 },
					{ k10: 26, yesBid: 0.2, yesAsk: 0.5 },
				],
				2,
			),
		).toBeNull();
	});

	it("evaluates unit: 'jobs' brackets exactly without lo-1000 fallback and keeps omitted unit as 'tenths'", () => {
		const jobsStrikes = [
			{ k10: -25000, yesBid: 0.9, yesAsk: 0.94 },
			{ k10: 0, yesBid: 0.78, yesAsk: 0.82 },
			{ k10: 25000, yesBid: 0.58, yesAsk: 0.62 },
			{ k10: 50000, yesBid: 0.38, yesAsk: 0.42 },
			{ k10: 250000, yesBid: 0.08, yesAsk: 0.12 },
		];
		const curve = buildMacroSurvivalCurve(jobsStrikes, 2);
		if (!curve) throw new Error("expected jobs survival curve");

		const cases = [
			{
				br: {
					op: "between" as const,
					lo10: -25000,
					hi10: 0,
					unit: "jobs" as const,
				},
				expMid: 0.92 - 0.8,
				expHs: 0.04,
				expLow: 0.9 - 0.82,
				expHigh: 0.94 - 0.78,
			},
			{
				br: {
					op: "between" as const,
					lo10: 0,
					hi10: 25000,
					unit: "jobs" as const,
				},
				expMid: 0.8 - 0.6,
				expHs: 0.04,
				expLow: 0.78 - 0.62,
				expHigh: 0.82 - 0.58,
			},
			{
				br: {
					op: "lt" as const,
					lo10: 0,
					hi10: null,
					unit: "jobs" as const,
				},
				expMid: 1 - 0.8,
				expHs: 0.02,
				expLow: 1 - 0.82,
				expHigh: 1 - 0.78,
			},
			{
				br: {
					op: "le" as const,
					lo10: 0,
					hi10: null,
					unit: "jobs" as const,
				},
				expMid: 1 - 0.8,
				expHs: 0.02,
				expLow: 1 - 0.82,
				expHigh: 1 - 0.78,
			},
			{
				br: {
					op: "ge" as const,
					lo10: 250000,
					hi10: null,
					unit: "jobs" as const,
				},
				expMid: 0.1,
				expHs: 0.02,
				expLow: 0.08,
				expHigh: 0.12,
			},
			{
				br: {
					op: "gt" as const,
					lo10: 250000,
					hi10: null,
					unit: "jobs" as const,
				},
				expMid: 0.1,
				expHs: 0.02,
				expLow: 0.08,
				expHigh: 0.12,
			},
		];

		for (const tc of cases) {
			const mid = evalBracketFromSurvival(
				tc.br,
				curve.sMid,
				curve.hsMap,
				curve.spdMap,
			);
			const cons = evalBracketConservative(
				tc.br,
				curve.sBid,
				curve.sAsk,
				curve.spdMap,
			);
			if (!mid || !cons) throw new Error(`expected jobs eval for ${tc.br.op}`);
			expect(mid.p).toBeCloseTo(tc.expMid, 10);
			expect(mid.hs).toBeCloseTo(tc.expHs, 10);
			expect(cons.pLow).toBeCloseTo(tc.expLow, 10);
			expect(cons.pHigh).toBeCloseTo(tc.expHigh, 10);
		}

		// Missing strike 55000 fails closed (zero +/-5k or +/-50k approximation).
		expect(
			evalBracketFromSurvival(
				{ op: "between", lo10: 50000, hi10: 55000, unit: "jobs" },
				curve.sMid,
				curve.hsMap,
				curve.spdMap,
			),
		).toBeNull();
		expect(
			evalBracketConservative(
				{ op: "between", lo10: 50000, hi10: 55000, unit: "jobs" },
				curve.sBid,
				curve.sAsk,
				curve.spdMap,
			),
		).toBeNull();

		// eq and non-1000 multiples rejected for unit: "jobs".
		expect(
			evalBracketFromSurvival(
				{ op: "eq", lo10: 25000, hi10: 25000, unit: "jobs" },
				curve.sMid,
				curve.hsMap,
				curve.spdMap,
			),
		).toBeNull();
		expect(
			evalBracketConservative(
				{ op: "between", lo10: 25500, hi10: 50000, unit: "jobs" },
				curve.sBid,
				curve.sAsk,
				curve.spdMap,
			),
		).toBeNull();
		expect(
			evalBracketConservative(
				{ op: "between", lo10: 50000, hi10: 25000, unit: "jobs" },
				curve.sBid,
				curve.sAsk,
				curve.spdMap,
			),
		).toBeNull();

		// Omitted unit stays ABSENT_IS_OLD = "tenths" (looks up lo10 - 1 = -1, not 0).
		expect(
			evalBracketFromSurvival(
				{ op: "between", lo10: 0, hi10: 25000 },
				curve.sMid,
				curve.hsMap,
				curve.spdMap,
			),
		).toBeNull();

		// Planner tick parity at scale=100 and scale=1000 for KXPAYROLLS unit: "jobs".
		const payrollInput = (tickSize: number, yesBid: number, yesAsk: number) =>
			baseInput({
				seriesTicker: "KXPAYROLLS",
				eventId: "ev-nfp-2026-12",
				eventSlug: "how-many-jobs-added-in-december-20270108",
				bracketLabel: "0 to 25k",
				bracket: { op: "between", lo10: 0, hi10: 25000, unit: "jobs" },
				tickSize,
				referenceCurve: {
					seriesTicker: "KXPAYROLLS",
					eventTicker: "KXPAYROLLS-26DEC",
					strikes: jobsStrikes.map((s) => ({ ...s })),
					observedAtMs: NOW - 10_000,
					receiptAtMs: NOW - 5_000,
				},
				yesBook: { bestBid: yesBid, bestAsk: yesAsk },
				noBook: { bestBid: 1 - yesAsk, bestAsk: 1 - yesBid },
			});
		// fairYesLow = 0.78 - 0.62 = 0.16, fairYesHigh = 0.82 - 0.58 = 0.24
		const p100 = planMacroParityOrders({
			input: payrollInput(0.01, 0.12, 0.14),
			config: makeConfig(),
		});
		expect(p100).toMatchObject({
			status: "ready",
			reason: "entry_quote_placed",
			orders: [{ outcome: "YES", side: "BUY", limitPrice: 0.12 }],
		});
		const p1000 = planMacroParityOrders({
			input: payrollInput(0.001, 0.139, 0.14),
			config: makeConfig(),
		});
		expect(p1000).toMatchObject({
			status: "ready",
			reason: "entry_quote_placed",
			orders: [{ outcome: "YES", side: "BUY", limitPrice: 0.139 }],
		});

		// Rejects mismatched unit vs seriesTicker in planner.
		expect(
			planMacroParityOrders({
				input: baseInput({
					seriesTicker: "KXPAYROLLS",
					bracket: { op: "between", lo10: 0, hi10: 25000 },
					referenceCurve: {
						seriesTicker: "KXPAYROLLS",
						eventTicker: "KXPAYROLLS-26DEC",
						strikes: jobsStrikes.map((s) => ({ ...s })),
						observedAtMs: NOW - 10_000,
						receiptAtMs: NOW - 5_000,
					},
				}),
				config: makeConfig(),
			}),
		).toMatchObject({ status: "blocked", reason: "invalid_input" });
		expect(
			planMacroParityOrders({
				input: baseInput({
					bracket: { op: "between", lo10: 0, hi10: 25000, unit: "jobs" },
				}),
				config: makeConfig(),
			}),
		).toMatchObject({ status: "blocked", reason: "invalid_input" });

		// Zod schema accepts valid jobs bracket and rejects eq / non-1000.
		const validJobs = MacroParityInputSchema.parse(
			payrollInput(0.01, 0.12, 0.14),
		);
		const splitJobs = splitMacroParityInput(validJobs);
		expect(joinMacroParityInput(splitJobs.facts, splitJobs.runFacts)).toEqual(
			validJobs,
		);
		expect(
			MacroParityInputSchema.safeParse(
				baseInput({
					seriesTicker: "KXPAYROLLS",
					bracket: { op: "eq", lo10: 25000, hi10: 25000, unit: "jobs" },
				}),
			).success,
		).toBe(false);
		expect(
			MacroParityInputSchema.safeParse(
				baseInput({
					seriesTicker: "KXPAYROLLS",
					bracket: { op: "between", lo10: 25500, hi10: 50000, unit: "jobs" },
				}),
			).success,
		).toBe(false);
	});
});

describe("macro-parity planner & contract", () => {
	it("resolves ABSENT_IS_OLD defaults on empty config and rejects >= 0.96", () => {
		const parsed = MacroParityConfigSchema.parse({});
		expect(parsed).toEqual(DEFAULT_MACRO_PARITY_CONFIG);
		expect(Object.keys(parsed)).toHaveLength(20);
		expect(
			MacroParityConfigSchema.safeParse({
				maxEntryPrice: HARD_UPPER_TAIL_BAN_PRICE,
			}).success,
		).toBe(false);
		expect(
			MacroParityConfigSchema.safeParse({
				minEdgeCents: 2,
				cancelEdgeCents: 3,
			}).success,
		).toBe(false);
		expect(MacroParityConfigSchema.safeParse({ unknownKnob: 1 }).success).toBe(
			false,
		);
	});

	it("matches Probe C3 dynamic taker fee formula exactly", () => {
		const fd = { r: 0.01, e: 1, to: true };
		expect(takerFeePerShare(0.5, fd)).toBe(0.0025);
		expect(takerFeePerShare(0.3, fd)).toBe(0.0021);
		expect(takerFeePerShare(0.7, fd)).toBe(0.0021);
		expect(takerFeePerShare(0.23, { r: 0.015, e: 1.5, to: true })).toBe(
			Math.round(0.015 * (0.23 * 0.77) ** 1.5 * 1e5) / 1e5,
		);
		expect(takerFeePerShare(0, fd)).toBe(0);
		expect(takerFeePerShare(1, fd)).toBe(0);
		expect(takerFeePerShare(0.5, null)).toBe(0);
		expect(takerFeePerShare(0.5, { r: 0, e: 1, to: false })).toBe(0);
	});

	it("places passive maker_only quotes strictly below bestAsk at scale=100 and scale=1000", () => {
		// YES side: conservative fairYesLow = 0.21, bestBid = 0.17, bestAsk = 0.18 -> lim = 0.17 < 0.18
		const yesPlan = planMacroParityOrders({
			input: baseInput({
				tickSize: 0.01,
				yesBook: { bestBid: 0.17, bestAsk: 0.18 },
				noBook: { bestBid: 0.82, bestAsk: 0.83 },
				feeDescriptor: null, // maker_only pays $0 fee
			}),
			config: makeConfig({ executionMode: "maker_only" }),
		});
		expect(yesPlan.status).toBe("ready");
		expect(yesPlan.reason).toBe("entry_quote_placed");
		expect(yesPlan.orders).toHaveLength(1);
		expect(yesPlan.orders[0]).toMatchObject({
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.17,
			shares: 25,
			sizeUsdc: 4.25,
			positionBranch: "entry_yes",
		});
		expect(yesPlan.orders[0]?.limitPrice).toBeLessThan(0.18);

		// Symmetric NO side: fairYesHigh = 0.29 -> fairNoLow = 0.71, noBook bid = 0.67 -> edge 4c
		const noPlan = planMacroParityOrders({
			input: baseInput({
				tickSize: 0.001,
				yesBook: { bestBid: 0.329, bestAsk: 0.33 },
				noBook: { bestBid: 0.67, bestAsk: 0.671 },
			}),
			config: makeConfig({ executionMode: "maker_only" }),
		});
		expect(noPlan.status).toBe("ready");
		expect(noPlan.reason).toBe("entry_quote_placed");
		expect(noPlan.orders[0]).toMatchObject({
			outcome: "NO",
			side: "BUY",
			limitPrice: 0.67,
			shares: 25,
			positionBranch: "entry_no",
		});
		expect(noPlan.orders[0]?.limitPrice).toBeLessThan(0.671);

		// Tick helper parity at both scales
		expect(floorToTick(0.2999, 0.01)).toBe(0.29);
		expect(ceilToTick(0.2901, 0.01)).toBe(0.3);
		expect(floorToTick(0.2999, 0.001)).toBe(0.299);
		expect(ceilToTick(0.2901, 0.001)).toBe(0.291);
	});

	it("compares conservative vs midpoint Kalshi bounds accurately", () => {
		// At yesBook bestBid=0.195 (0.001 tick): conservative pLow=0.21 (edge 1.5c < 2c -> skip),
		// midpoint p-hs = 0.25-0.04 = 0.21 (also 1.5c). Use asymmetric spread strikes to separate them!
		const asymStrikes = [
			{ k10: 25, yesBid: 0.68, yesAsk: 0.74 }, // mid 0.71, hs 0.03
			{ k10: 26, yesBid: 0.44, yesAsk: 0.48 }, // mid 0.46, hs 0.02
		];
		// eq 2.6%: cons pLow = 0.68 - 0.48 = 0.20; mid p = 0.25, hs = 0.05 -> mid-hs = 0.20
		// With wider spread inside maxKalshiStrikeSpreadCents=6:
		const asymInput = baseInput({
			referenceCurve: {
				seriesTicker: "KXCPIYOY",
				eventTicker: "KXCPIYOY-27JAN",
				strikes: asymStrikes,
				observedAtMs: NOW - 10_000,
				receiptAtMs: NOW - 5_000,
			},
			// Use between [26..26] eq vs PAV-smoothed curve where bid/ask differ from mid-hs
			yesBook: { bestBid: 0.18, bestAsk: 0.2 },
			noBook: { bestBid: 0.8, bestAsk: 0.82 },
		});
		const consPlan = planMacroParityOrders({
			input: asymInput,
			config: makeConfig({
				useConservativeKalshiBounds: true,
				minEdgeCents: 2,
			}),
		});
		const midPlan = planMacroParityOrders({
			input: asymInput,
			config: makeConfig({
				useConservativeKalshiBounds: false,
				minEdgeCents: 2,
			}),
		});
		expect(consPlan.status).toBe("ready");
		expect(midPlan.status).toBe("ready");
		expect(consPlan.diagnostics.useConservativeKalshiBounds).toBe(true);
		expect(midPlan.diagnostics.useConservativeKalshiBounds).toBe(false);
		expect(consPlan.diagnostics.fairYesLow).toBeCloseTo(0.2, 6);
		expect(consPlan.diagnostics.fairYesHigh).toBeCloseTo(0.3, 6);
	});

	it("enforces dynamic cancels and hysteresis on resting open orders", () => {
		const openOrder = {
			orderId: "ord-1",
			tokenId: "yes-tok-1",
			side: "BUY" as const,
			price: 0.195,
			shares: 25,
			placedAtMs: NOW - 30_000,
		};

		// Hysteresis: fairYesLow = 0.21, order at 0.195 -> remEdge = 1.5c >= cancelEdge (1c) and < minEdge (2c) -> KEEP!
		const kept = planMacroParityOrders({
			input: baseInput({
				tickSize: 0.001,
				yesBook: { bestBid: 0.195, bestAsk: 0.21 },
				noBook: { bestBid: 0.79, bestAsk: 0.805 },
				openOrders: [openOrder],
			}),
			config: makeConfig({ minEdgeCents: 2, cancelEdgeCents: 1 }),
		});
		expect(kept.status).toBe("skipped");
		expect(kept.reason).toBe("no_edge");
		expect(kept.cancellations).toEqual([]);
		expect(kept.diagnostics.keptOpenOrders).toBe(1);

		// Edge collapses below cancelEdgeCents (fairYesLow = 0.21, order at 0.205 -> remEdge = 0.5c < 1c) -> CANCEL!
		const edgeCancel = planMacroParityOrders({
			input: baseInput({
				tickSize: 0.001,
				yesBook: { bestBid: 0.205, bestAsk: 0.22 },
				noBook: { bestBid: 0.78, bestAsk: 0.795 },
				openOrders: [{ ...openOrder, price: 0.205 }],
			}),
			config: makeConfig({ minEdgeCents: 2, cancelEdgeCents: 1 }),
		});
		expect(edgeCancel.status).toBe("ready");
		expect(edgeCancel.reason).toBe("cancel_open_orders");
		expect(edgeCancel.cancellations).toEqual([
			{
				orderId: "ord-1",
				tokenId: "yes-tok-1",
				reason: "cancel_open_orders",
			},
		]);

		// Quote hold expiry -> CANCEL!
		const ageCancel = planMacroParityOrders({
			input: baseInput({
				tickSize: 0.001,
				yesBook: { bestBid: 0.195, bestAsk: 0.21 },
				noBook: { bestBid: 0.79, bestAsk: 0.805 },
				openOrders: [{ ...openOrder, placedAtMs: NOW - 4_000_000 }],
			}),
			config: makeConfig({ maxQuoteHoldSec: 3_600 }),
		});
		expect(ageCancel.status).toBe("ready");
		expect(ageCancel.reason).toBe("cancel_open_orders");
		expect(ageCancel.cancellations).toHaveLength(1);

		// Kalshi flanking spread blowout (> 6c) -> CANCEL!
		const spreadCancel = planMacroParityOrders({
			input: baseInput({
				referenceCurve: {
					seriesTicker: "KXCPIYOY",
					eventTicker: "KXCPIYOY-27JAN",
					strikes: [
						{ k10: 25, yesBid: 0.66, yesAsk: 0.74 }, // 8c spread
						{ k10: 26, yesBid: 0.43, yesAsk: 0.47 },
					],
					observedAtMs: NOW - 10_000,
					receiptAtMs: NOW - 5_000,
				},
				openOrders: [openOrder],
			}),
			config: makeConfig({ maxKalshiStrikeSpreadCents: 6 }),
		});
		expect(spreadCancel.status).toBe("blocked");
		expect(spreadCancel.reason).toBe("kalshi_spread_too_wide");
		expect(spreadCancel.cancellations).toHaveLength(1);

		// Feed missing / stale / invalid -> CANCEL!
		expect(
			planMacroParityOrders({
				input: baseInput({ referenceCurve: null, openOrders: [openOrder] }),
				config: makeConfig(),
			}),
		).toMatchObject({
			status: "blocked",
			reason: "reference_feed_missing",
			cancellations: [{ orderId: "ord-1" }],
		});
		expect(
			planMacroParityOrders({
				input: baseInput({
					referenceCurve: {
						seriesTicker: "KXCPIYOY",
						eventTicker: "KXCPIYOY-27JAN",
						strikes: [...BASE_STRIKES],
						observedAtMs: NOW - 700_000,
						receiptAtMs: NOW - 5_000,
					},
					openOrders: [openOrder],
				}),
				config: makeConfig(),
			}),
		).toMatchObject({
			status: "blocked",
			reason: "reference_feed_stale",
			cancellations: [{ orderId: "ord-1" }],
		});
		expect(
			planMacroParityOrders({
				input: baseInput({
					referenceCurve: {
						seriesTicker: "KXCPIYOY",
						eventTicker: "KXCPIYOY-27JAN",
						strikes: [{ k10: 26, yesBid: 0.43, yesAsk: 0.47 }],
						observedAtMs: NOW - 10_000,
						receiptAtMs: NOW - 5_000,
					},
					openOrders: [openOrder],
				}),
				config: makeConfig(),
			}),
		).toMatchObject({
			status: "blocked",
			reason: "reference_curve_invalid",
			cancellations: [{ orderId: "ord-1" }],
		});

		// Release schedule mismatch (> 48h) -> CANCEL!
		expect(
			planMacroParityOrders({
				input: baseInput({
					kalshiCloseUtcMs: CLOSE + 49 * 3_600_000,
					openOrders: [openOrder],
				}),
				config: makeConfig({ maxCloseDeltaHours: 48 }),
			}),
		).toMatchObject({
			status: "blocked",
			reason: "release_schedule_mismatch",
			cancellations: [{ orderId: "ord-1" }],
		});

		// Release freeze (< 3600s) -> CANCEL!
		expect(
			planMacroParityOrders({
				input: baseInput({
					polyCloseUtcMs: NOW + 1_800_000,
					kalshiCloseUtcMs: NOW + 1_800_000,
					openOrders: [openOrder],
				}),
				config: makeConfig({ minLeadTimeSec: 3_600 }),
			}),
		).toMatchObject({
			status: "skipped",
			reason: "inside_release_freeze",
			cancellations: [{ orderId: "ord-1" }],
		});
	});

	it("handles diagnostic_cross dynamic fee, fee_rate_exceeded, minTopBookShares, slippage, and plain CanonicalAlgorithmOrder", () => {
		// fairYesLow = 0.21, bestAsk = 0.18, slippage = 0, fd={r:0.01,e:1,to:true} -> fee = 0.00148, netEdge = 0.02852 >= 0.02
		const crossEval = evaluateAlgorithm({
			definition: ALGORITHM_DEFINITIONS["poly.macro-parity"],
			input: baseInput({
				yesBook: {
					bestBid: 0.16,
					bestAsk: 0.18,
					bestBidShares: 10,
					bestAskShares: 12,
				},
				noBook: {
					bestBid: 0.82,
					bestAsk: 0.84,
					bestBidShares: 10,
					bestAskShares: 10,
				},
				openOrders: [
					{
						orderId: "ord-old",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.16,
						shares: 10,
						placedAtMs: NOW - 10_000,
					},
				],
			}),
			config: makeConfig({
				executionMode: "diagnostic_cross",
				minTopBookShares: 5,
				sizeShares: 25,
			}),
			implementationRevision: IMPL_REV,
			assignmentId: "asgn-1",
			correlationId: CORR_ID,
		});
		expect(crossEval.decision.status).toBe("ready");
		expect(crossEval.decision.reason).toBe("cross_order_placed");
		expect(crossEval.decision.orders).toHaveLength(1);
		const order = crossEval.decision.orders[0];
		if (!order) throw new Error("expected cross order");
		expect(order).toEqual({
			market_id: "prediction-market:polymarket:0xcond-macro-1",
			condition_id: "0xcond-macro-1",
			token_id: "yes-tok-1",
			outcome: "YES",
			side: "BUY",
			size_usdc: 2.16,
			shares: 12, // capped by top-of-book depth
			limit_price: 0.18,
			position_branch: "entry_yes",
		});
		expect("attributes" in order).toBe(false);
		expect(crossEval.decision.diagnostics.feePerShare).toBe(
			takerFeePerShare(0.18, { r: 0.01, e: 1, to: true }),
		);
		expect(crossEval.decision.cancellations).toHaveLength(1);

		// Missing feeDescriptor in diagnostic_cross -> fee_rate_exceeded
		expect(
			planMacroParityOrders({
				input: baseInput({ feeDescriptor: null }),
				config: makeConfig({ executionMode: "diagnostic_cross" }),
			}),
		).toMatchObject({ status: "blocked", reason: "fee_rate_exceeded" });

		// feeDescriptor.r > maxTakerFeeRate -> fee_rate_exceeded
		expect(
			planMacroParityOrders({
				input: baseInput({ feeDescriptor: { r: 0.03, e: 1, to: true } }),
				config: makeConfig({
					executionMode: "diagnostic_cross",
					maxTakerFeeRate: 0.02,
				}),
			}),
		).toMatchObject({ status: "blocked", reason: "fee_rate_exceeded" });

		// Thin top-of-book (< minTopBookShares) -> insufficient_top_book
		expect(
			planMacroParityOrders({
				input: baseInput({
					yesBook: {
						bestBid: 0.16,
						bestAsk: 0.18,
						bestAskShares: 3,
					},
				}),
				config: makeConfig({
					executionMode: "diagnostic_cross",
					minTopBookShares: 5,
				}),
			}),
		).toMatchObject({ status: "skipped", reason: "insufficient_top_book" });

		// Slippage eats edge below minEdgeCents -> no_edge
		expect(
			planMacroParityOrders({
				input: baseInput({
					yesBook: { bestBid: 0.16, bestAsk: 0.18, bestAskShares: 50 },
				}),
				config: makeConfig({
					executionMode: "diagnostic_cross",
					crossSlippageCents: 2,
				}),
			}),
		).toMatchObject({ status: "skipped", reason: "no_edge" });
	});

	it("enforces hard >= 0.96 upper-tail ban and book/state gates", () => {
		const tailInput = baseInput({
			bracket: { op: "ge", lo10: 25, hi10: null },
			referenceCurve: {
				seriesTicker: "KXCPIYOY",
				eventTicker: "KXCPIYOY-27JAN",
				strikes: [
					{ k10: 24, yesBid: 0.985, yesAsk: 0.995 },
					{ k10: 25, yesBid: 0.96, yesAsk: 0.97 },
				],
				observedAtMs: NOW - 10_000,
				receiptAtMs: NOW - 5_000,
			},
			tickSize: 0.001,
			yesBook: { bestBid: 0.96, bestAsk: 0.965 },
			noBook: { bestBid: 0.035, bestAsk: 0.04 },
		});
		expect(
			planMacroParityOrders({
				input: tailInput,
				config: makeConfig({ maxEntryPrice: 0.959 }),
			}),
		).toMatchObject({ status: "skipped", reason: "price_out_of_band" });

		expect(
			planMacroParityOrders({
				input: baseInput({ umaDisputed: true }),
				config: makeConfig(),
			}),
		).toMatchObject({ status: "blocked", reason: "pending_dispute_review" });

		expect(
			planMacroParityOrders({
				input: baseInput({ acceptingOrders: false }),
				config: makeConfig(),
			}),
		).toMatchObject({ status: "blocked", reason: "market_not_accepting" });

		expect(
			planMacroParityOrders({
				input: baseInput({ yesBookObservedAtMs: NOW - 700_000 }),
				config: makeConfig(),
			}),
		).toMatchObject({ status: "blocked", reason: "book_stale" });

		expect(
			planMacroParityOrders({
				input: baseInput({ yesBook: { bestBid: 0, bestAsk: 0.2 } }),
				config: makeConfig(),
			}),
		).toMatchObject({ status: "skipped", reason: "book_one_sided" });

		expect(
			planMacroParityOrders({
				input: baseInput({
					yesBook: { bestBid: 0.1, bestAsk: 0.4 },
					noBook: { bestBid: 0.6, bestAsk: 0.9 },
				}),
				config: makeConfig({ maxPolySpreadCents: 18 }),
			}),
		).toMatchObject({ status: "skipped", reason: "book_spread_too_wide" });

		expect(
			planMacroParityOrders({
				input: baseInput({ slotCapacityUsd: 0 }),
				config: makeConfig(),
			}),
		).toMatchObject({
			status: "skipped",
			reason: "insufficient_slot_capacity",
		});

		// Held inventory holds by default when enablePassiveExit=false
		expect(
			planMacroParityOrders({
				input: baseInput({
					heldTokenId: "yes-tok-1",
					heldShares: 25,
					yesShares: 25,
				}),
				config: makeConfig(),
			}),
		).toMatchObject({ status: "skipped", reason: "already_entered_holding" });

		// Passive exit quotes SELL when enablePassiveExit=true
		expect(
			planMacroParityOrders({
				input: baseInput({
					heldTokenId: "yes-tok-1",
					heldShares: 25,
					yesShares: 25,
					firstEntryFilledAtMs: NOW - 60_000,
				}),
				config: makeConfig({ enablePassiveExit: true }),
			}),
		).toMatchObject({
			status: "ready",
			reason: "exit_quote_placed",
			orders: [{ side: "SELL", outcome: "YES", shares: 25 }],
		});
	});

	it("round-trips splitInput/joinInput losslessly and keeps facts hash stable across runFacts ticks", () => {
		const input = MacroParityInputSchema.parse(baseInput());
		expect(macroParityDefinition.inputContractVersion).toBe(
			MACRO_PARITY_INPUT_CONTRACT,
		);
		const split = splitMacroParityInput(input);
		expect(joinMacroParityInput(split.facts, split.runFacts)).toEqual(input);

		// Also verify null referenceCurve/feeDescriptor and omitted share fields.
		const bare = MacroParityInputSchema.parse(
			baseInput({
				referenceCurve: null,
				feeDescriptor: null,
				yesBook: { bestBid: 0.17, bestAsk: 0.19 },
				noBook: null,
			}),
		);
		const bareSplit = splitMacroParityInput(bare);
		expect(joinMacroParityInput(bareSplit.facts, bareSplit.runFacts)).toEqual(
			bare,
		);

		const ticked = baseInput({
			nowMs: NOW + 30_000,
			yesBook: { bestBid: 0.16, bestAsk: 0.18, bestAskShares: 99 },
			feeDescriptor: { r: 0.015, e: 1.5, to: true },
			slotCapacityUsd: 500,
		});
		const splitTicked = splitMacroParityInput(ticked);
		expect(hashCanonical(splitTicked.facts)).toBe(hashCanonical(split.facts));
	});

	it("projects market traces honestly and exhaustively classifies every reason code", () => {
		expect(Object.keys(MACRO_PARITY_REASON_CLASSES).sort()).toEqual(
			[...MACRO_PARITY_REASONS].sort(),
		);
		const baseTraceInput = {
			algorithmId: "poly.macro-parity",
			algorithmVersionId: `sha256:${"1".repeat(64)}`,
			configHash: `sha256:${"2".repeat(64)}`,
			conditionId: "0xCond-Macro-1",
			marketTitle: "January US CPI YoY 2.6%",
			outcomes: ["YES", "NO"] as const,
			tokenIds: ["yes-tok-1", "no-tok-1"] as const,
			asOfMs: NOW,
			priceSeries: [{ tsMs: NOW - 60_000, mid: 0.25 }],
			fills: [],
			holdings: [],
			restingOrders: [],
			desiredQuotes: [],
			effectiveConfig: makeConfig() as unknown as Record<string, unknown>,
			latestDecision: {
				reason: "entry_quote_placed",
				detail: "ok",
			},
		};
		const projectTrace = macroParityDefinition.projectMarketTrace;
		if (!projectTrace) throw new Error("expected projectMarketTrace");
		const traceDefault = projectTrace(baseTraceInput);
		expect(traceDefault.engineVersion).toBe(MACRO_PARITY_CODE_VERSION);
		expect(traceDefault.exitMechanism).toBe("none");
		expect(traceDefault.summary.configAvailable).toBe(true);
		expect(traceDefault.summary.activeReasonClass).toBe("acting");

		const traceExit = projectTrace({
			...baseTraceInput,
			effectiveConfig: makeConfig({
				enablePassiveExit: true,
			}) as unknown as Record<string, unknown>,
		});
		expect(traceExit.exitMechanism).toBe("literal_sell");

		const traceInvalid = projectTrace({
			...baseTraceInput,
			effectiveConfig: { invalid: true },
		});
		expect(traceInvalid.summary.configAvailable).toBe(false);
		expect(traceInvalid.exitMechanism).toBe("none");
	});

	it("caps post-only quotes and cancels stale orders via cross-book complement asks", () => {
		// YES book shows 0.17 / 0.22 while NO book bids 0.82 -> effectiveYesAsk = min(0.22, 0.18) = 0.18.
		// Stale YES bid at 0.18 would cross the NO bid complement and must cancel; new YES bid caps at 0.17.
		const desyncedYes = planMacroParityOrders({
			input: baseInput({
				yesBook: { bestBid: 0.17, bestAsk: 0.22 },
				noBook: { bestBid: 0.82, bestAsk: 0.85 },
				openOrders: [
					{
						orderId: "stale-cross-yes",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.18,
						shares: 25,
						placedAtMs: NOW - 10_000,
					},
				],
			}),
			config: makeConfig({ minEdgeCents: 2, cancelEdgeCents: 1 }),
		});
		expect(desyncedYes.status).toBe("ready");
		expect(desyncedYes.orders[0]).toMatchObject({
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.17,
		});
		expect(desyncedYes.cancellations).toEqual([
			{
				orderId: "stale-cross-yes",
				reason: "cancel_open_orders",
				tokenId: "yes-tok-1",
			},
		]);

		// Symmetric NO complement check: NO book shows 0.72 / 0.78 while YES book bids 0.27 -> effectiveNoAsk = 0.73.
		const desyncedNo = planMacroParityOrders({
			input: baseInput({
				// conservative fairYesHigh = 0.29 -> fairNoLow = 0.71
				referenceCurve: {
					seriesTicker: "KXCPIYOY",
					eventTicker: "KXCPIYOY-27JAN",
					strikes: [
						{ k10: 25, yesBid: 0.68, yesAsk: 0.72 },
						{ k10: 26, yesBid: 0.43, yesAsk: 0.47 },
					],
					observedAtMs: NOW - 10_000,
					receiptAtMs: NOW - 5_000,
				},
				yesBook: { bestBid: 0.3, bestAsk: 0.35 },
				noBook: { bestBid: 0.68, bestAsk: 0.75 },
				openOrders: [
					{
						orderId: "stale-cross-no",
						tokenId: "no-tok-1",
						side: "BUY",
						price: 0.7,
						shares: 25,
						placedAtMs: NOW - 10_000,
					},
				],
			}),
			config: makeConfig({
				allowYesEntry: false,
				allowNoEntry: true,
				minEdgeCents: 2,
				cancelEdgeCents: 1,
			}),
		});
		expect(desyncedNo.status).toBe("ready");
		expect(desyncedNo.orders[0]).toMatchObject({
			outcome: "NO",
			side: "BUY",
			limitPrice: 0.68,
		});
		expect(desyncedNo.cancellations).toEqual([
			{
				orderId: "stale-cross-no",
				reason: "cancel_open_orders",
				tokenId: "no-tok-1",
			},
		]);
	});
});
