// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	ALGORITHM_DEFINITIONS,
	classifyAlgorithmDecision,
	evaluateAlgorithm,
	projectAlgorithmMarketTrace,
} from "@/features/algorithms";
import {
	buildKalshiCdf,
	ceilToTick,
	DEFAULT_WEATHER_PARITY_CONFIG,
	evalCdf,
	findMatchedBracketHalfSpread,
	floorToTick,
	joinWeatherParityInput,
	MIN_WEATHER_PARITY_BID_DEPTH_SHARES,
	planWeatherParityOrders,
	probShifted,
	splitWeatherParityInput,
	WEATHER_PARITY_ALGORITHM_ID,
	WEATHER_PARITY_CODE_VERSION,
	WEATHER_PARITY_CONFIG_CONTRACT,
	WEATHER_PARITY_CONTROL,
	WEATHER_PARITY_INPUT_CONTRACT,
	WEATHER_PARITY_REASON_CLASSES,
	WEATHER_PARITY_REASONS,
	type WeatherParityConfig,
	WeatherParityConfigSchema,
	type WeatherParityInput,
	WeatherParityInputSchema,
	type WeatherParityLadderBracket,
} from "@/features/algorithms/weather-parity";
import {
	normCdf,
	normInv,
} from "@/features/algorithms/weather-parity/planner/cdf-shift";
import { WEATHER_PARITY_PLANNER_DIGEST } from "@/features/algorithms/weather-parity/runtime";

const IMPLEMENTATION_REVISION = "0123456789abcdef0123456789abcdef01234567";
const DAY_START_MS = Date.UTC(2026, 11, 31, 6, 0, 0);
const PRE_LOCK_END_MS = Date.UTC(2026, 11, 31, 18, 0, 0);
const DAY_END_MS = Date.UTC(2027, 0, 1, 6, 0, 0);
const BASE_NOW_MS = Date.UTC(2026, 11, 31, 14, 0, 0);

function makeStandardBrackets(
	overrides: Partial<Record<number, Partial<WeatherParityLadderBracket>>> = {},
): WeatherParityLadderBracket[] {
	const base: WeatherParityLadderBracket[] = [
		{ lo: null, hi: 69, mid: 0.1, halfSpread: 0.01 },
		{ lo: 70, hi: 71, mid: 0.25, halfSpread: 0.01 },
		{ lo: 72, hi: 73, mid: 0.35, halfSpread: 0.01 },
		{ lo: 74, hi: 75, mid: 0.2, halfSpread: 0.01 },
		{ lo: 76, hi: null, mid: 0.1, halfSpread: 0.01 },
	];
	return base.map((b, idx) => ({ ...b, ...overrides[idx] }));
}

function makeBaseInput(
	overrides: Partial<WeatherParityInput> = {},
): WeatherParityInput {
	return {
		conditionId: `0x${"a".repeat(64)}`,
		eventId: "ev-kaus-20261231",
		eventSlug: "highest-temperature-in-austin-on-december-31-2026",
		bracketLabel: "70-71°F",
		stationIcao: "KAUS",
		temperatureMode: "daily_high",
		unit: "F",
		bracketMinInclusive: 70,
		bracketMaxInclusive: 71,
		yesTokenId: "yes-tok-1",
		noTokenId: "no-tok-1",
		tickSize: 0.01,
		minOrderShares: 5,
		dayStartUtcMs: DAY_START_MS,
		dayEndUtcMs: DAY_END_MS,
		preLockEndUtcMs: PRE_LOCK_END_MS,
		referenceLadder: {
			stationIcao: "KAUS",
			temperatureMode: "daily_high",
			localDateIso: "2026-12-31",
			unit: "F",
			brackets: makeStandardBrackets(),
			observedAtMs: BASE_NOW_MS - 30_000,
			receiptAtMs: BASE_NOW_MS - 10_000,
		},
		heldTokenId: null,
		heldShares: 0,
		yesShares: 0,
		noShares: 0,
		nowMs: BASE_NOW_MS,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		yesBook: { bestBid: 0.2, bestAsk: 0.22 },
		noBook: { bestBid: 0.78, bestAsk: 0.8 },
		yesBookObservedAtMs: BASE_NOW_MS - 2_000,
		noBookObservedAtMs: BASE_NOW_MS - 2_000,
		openOrders: [],
		firstEntryFilledAtMs: null,
		slotCapacityUsd: 100,
		...overrides,
	};
}

describe("weather-parity CDF shift parity and hygiene", () => {
	it("matches monotone Fritsch-Carlson Probit-PCHIP CDF math with +0.8F high and -0.4F low shifts", () => {
		const brackets = makeStandardBrackets();
		const cdf = buildKalshiCdf({ unit: "F", brackets, tailTauF: 1.5 });
		expect(cdf).not.toBeNull();
		if (cdf === null) return;

		// Unshifted probabilities recover normalized bracket masses.
		expect(probShifted(cdf, null, 69, 0)).toBeCloseTo(0.1, 6);
		expect(probShifted(cdf, 70, 71, 0)).toBeCloseTo(0.25, 6);
		expect(probShifted(cdf, 72, 73, 0)).toBeCloseTo(0.35, 6);
		expect(probShifted(cdf, 74, 75, 0)).toBeCloseTo(0.2, 6);
		expect(probShifted(cdf, 76, null, 0)).toBeCloseTo(0.1, 6);

		// Probit-PCHIP shifts (smooth monotone curve vs flat-box linear 0.29).
		const shiftedHigh70_71 = probShifted(cdf, 70, 71, 0.8);
		expect(shiftedHigh70_71).toBeCloseTo(0.316681, 5);
		const shiftedHigh74_75 = probShifted(cdf, 74, 75, 0.8);
		expect(shiftedHigh74_75).toBeCloseTo(0.139073, 5);
		const shiftedLow70_71 = probShifted(cdf, 70, 71, -0.4);
		expect(shiftedLow70_71).toBeCloseTo(0.213599, 5);

		// Total mass across disjoint brackets telescopes to 1 for any deltaF.
		for (const deltaF of [-1.2, -0.4, 0, 0.8, 2.3]) {
			const total =
				(probShifted(cdf, null, 69, deltaF) ?? 0) +
				(probShifted(cdf, 70, 71, deltaF) ?? 0) +
				(probShifted(cdf, 72, 73, deltaF) ?? 0) +
				(probShifted(cdf, 74, 75, deltaF) ?? 0) +
				(probShifted(cdf, 76, null, deltaF) ?? 0);
			expect(total).toBeCloseTo(1, 10);
		}

		// Boundary continuity at knots.
		expect(evalCdf(cdf, 69.5)).toBeCloseTo(0.1, 5);
		expect(evalCdf(cdf, 75.5)).toBeCloseTo(0.9, 5);
		expect(evalCdf(cdf, 10)).toBeGreaterThanOrEqual(0);
		expect(evalCdf(cdf, 150)).toBeLessThanOrEqual(1);

		// Probability clamps to [0.001, 0.999].
		expect(probShifted(cdf, 70, 71, 50)).toBe(0.001);
		expect(probShifted(cdf, null, 69, 50)).toBe(0.999);
	});

	it("preserves the KXHIGHMIA-27JAN01 modal peak without flat-box smearing", () => {
		const miamiBrackets: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 69, mid: 0.005, halfSpread: 0.005 },
			{ lo: 70, hi: 71, mid: 0.005, halfSpread: 0.005 },
			{ lo: 72, hi: 73, mid: 0.095, halfSpread: 0.005 },
			{ lo: 74, hi: 75, mid: 0.655, halfSpread: 0.005 },
			{ lo: 76, hi: 77, mid: 0.225, halfSpread: 0.005 },
			{ lo: 78, hi: null, mid: 0.015, halfSpread: 0.005 },
		];
		const cdf = buildKalshiCdf({ unit: "F", brackets: miamiBrackets });
		expect(cdf).not.toBeNull();
		if (cdf === null) return;

		const peak = probShifted(cdf, 74, 75, 0.8);
		const upper = probShifted(cdf, 76, 77, 0.8);
		expect(peak).not.toBeNull();
		expect(upper).not.toBeNull();
		// Avoids box-smear (0.483) on 74-75 and fake edge (0.141) on 76-77.
		expect(peak as number).toBeGreaterThanOrEqual(0.54);
		expect(peak as number).toBeLessThanOrEqual(0.64);
		expect(upper as number).toBeLessThan(0.09);
	});

	it("interpolates interior knots exactly, stays monotone in [0, 1] across unimodal/skewed/degenerate ladders, and guards non-finite inputs", () => {
		const miamiBrackets: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 69, mid: 0.005, halfSpread: 0.005 },
			{ lo: 70, hi: 71, mid: 0.005, halfSpread: 0.005 },
			{ lo: 72, hi: 73, mid: 0.095, halfSpread: 0.005 },
			{ lo: 74, hi: 75, mid: 0.655, halfSpread: 0.005 },
			{ lo: 76, hi: 77, mid: 0.225, halfSpread: 0.005 },
			{ lo: 78, hi: null, mid: 0.015, halfSpread: 0.005 },
		];
		const skewedBrackets: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 59, mid: 0.002, halfSpread: 0.01 },
			{ lo: 60, hi: 61, mid: 0.008, halfSpread: 0.01 },
			{ lo: 62, hi: 63, mid: 0.04, halfSpread: 0.01 },
			{ lo: 64, hi: 65, mid: 0.15, halfSpread: 0.01 },
			{ lo: 66, hi: 67, mid: 0.72, halfSpread: 0.01 },
			{ lo: 68, hi: 69, mid: 0.075, halfSpread: 0.01 },
			{ lo: 70, hi: null, mid: 0.005, halfSpread: 0.01 },
		];
		const degenerateOneBucket: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 69, mid: 0, halfSpread: 0.01 },
			{ lo: 70, hi: 71, mid: 1, halfSpread: 0.01 },
			{ lo: 72, hi: null, mid: 0, halfSpread: 0.01 },
		];
		const twoProbitKnots: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 69, mid: 0.2, halfSpread: 0.01 },
			{ lo: 70, hi: 71, mid: 0.6, halfSpread: 0.01 },
			{ lo: 72, hi: null, mid: 0.2, halfSpread: 0.01 },
		];
		const allTailMass: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 69, mid: 0.6, halfSpread: 0.01 },
			{ lo: 70, hi: 71, mid: 0, halfSpread: 0.01 },
			{ lo: 72, hi: null, mid: 0.4, halfSpread: 0.01 },
		];

		for (const ladder of [
			makeStandardBrackets(),
			miamiBrackets,
			skewedBrackets,
			degenerateOneBucket,
			twoProbitKnots,
			allTailMass,
		]) {
			const cdf = buildKalshiCdf({ unit: "F", brackets: ladder });
			expect(cdf).not.toBeNull();
			if (cdf === null) continue;

			// Exact knot interpolation on every interior probit knot.
			for (let i = 0; i < cdf.knotsX.length; i += 1) {
				const fi = cdf.knotsF[i] as number;
				if (fi <= 1e-4 || fi >= 1 - 1e-4) continue;
				expect(
					Math.abs(evalCdf(cdf, cdf.knotsX[i] as number) - fi),
				).toBeLessThan(1e-5);
			}

			// Strict monotonicity & [0, 1] bounds across 200+ points from min-5 to max+5.
			const xMin = (cdf.knotsX[0] as number) - 5;
			const xMax = (cdf.knotsX[cdf.knotsX.length - 1] as number) + 5;
			const steps = 240;
			let prev = -1;
			for (let s = 0; s <= steps; s += 1) {
				const x = xMin + ((xMax - xMin) * s) / steps;
				const fx = evalCdf(cdf, x);
				expect(Number.isFinite(fx)).toBe(true);
				expect(fx).toBeGreaterThanOrEqual(0);
				expect(fx).toBeLessThanOrEqual(1);
				expect(fx).toBeGreaterThanOrEqual(prev - 1e-12);
				prev = fx;
			}
		}

		// Confirm degenerate 1-bucket exercises the Gaussian fallback (probitX.length < 2).
		const oneBucketCdf = buildKalshiCdf({
			unit: "F",
			brackets: degenerateOneBucket,
		});
		expect(oneBucketCdf?.probitX.length).toBeLessThan(2);

		// Confirm 2-knot branch exercises n === 2.
		const twoKnotCdf = buildKalshiCdf({
			unit: "F",
			brackets: twoProbitKnots,
		});
		expect(twoKnotCdf?.probitX.length).toBe(2);

		// Confirm all-tail-mass fallback uses sigW = 1.0 when interior wSum = 0.
		const tailCdf = buildKalshiCdf({ unit: "F", brackets: allTailMass });
		expect(tailCdf?.sigG).toBe(1);

		// Non-finite guards and extreme shifts.
		const stdCdf = buildKalshiCdf({
			unit: "F",
			brackets: makeStandardBrackets(),
		});
		expect(stdCdf).not.toBeNull();
		if (stdCdf === null) return;
		expect(evalCdf(stdCdf, Number.NaN)).toBeNaN();
		expect(evalCdf(stdCdf, Number.NEGATIVE_INFINITY)).toBe(0);
		expect(evalCdf(stdCdf, Number.POSITIVE_INFINITY)).toBe(1);
		expect(probShifted(stdCdf, 70, 71, Number.POSITIVE_INFINITY)).toBeNull();
		expect(probShifted(stdCdf, 70, 71, Number.NEGATIVE_INFINITY)).toBeNull();
		expect(probShifted(stdCdf, 70, 71, Number.NaN)).toBeNull();
		expect(probShifted(stdCdf, Number.NEGATIVE_INFINITY, 71, 0)).toBeNull();
		expect(probShifted(stdCdf, 70, Number.POSITIVE_INFINITY, 0)).toBeNull();

		for (const deltaF of [-10, 0, 10]) {
			const p = probShifted(stdCdf, 70, 71, deltaF);
			expect(p).not.toBeNull();
			expect(Number.isFinite(p)).toBe(true);
			expect(p as number).toBeGreaterThanOrEqual(0.001);
			expect(p as number).toBeLessThanOrEqual(0.999);
		}

		// ABSENT_IS_OLD: invalid tailTauF still returns null; valid tailTauF is unused.
		for (const badTau of [0, -1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(
				buildKalshiCdf({
					unit: "F",
					brackets: makeStandardBrackets(),
					tailTauF: badTau,
				}),
			).toBeNull();
		}
		const altTauCdf = buildKalshiCdf({
			unit: "F",
			brackets: makeStandardBrackets(),
			tailTauF: 5.0,
		});
		expect(altTauCdf).not.toBeNull();
		if (altTauCdf !== null) {
			for (const x of [60, 69.5, 72.3, 75.5, 85]) {
				expect(evalCdf(altTauCdf, x)).toBe(evalCdf(stdCdf, x));
			}
		}

		// normCdf(normInv(p)) round-trip accuracy < 1e-6.
		for (const p of [1e-4, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1 - 1e-4]) {
			expect(Math.abs(normCdf(normInv(p)) - p)).toBeLessThan(1e-6);
		}
		expect(normCdf(Number.NaN)).toBeNaN();
		expect(normCdf(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(normCdf(Number.POSITIVE_INFINITY)).toBe(1);
		expect(normInv(0)).toBe(Number.NEGATIVE_INFINITY);
		expect(normInv(1)).toBe(Number.POSITIVE_INFINITY);
		expect(normInv(Number.NaN)).toBeNaN();
	});

	it("normalizes non-unit rawSum inside [0.75, 1.35] and filters invalid mids before requiring >= 3 brackets", () => {
		const scaled = makeStandardBrackets().map((b) => ({
			...b,
			mid: b.mid * 1.2,
		}));
		const cdf = buildKalshiCdf({ unit: "F", brackets: scaled });
		expect(cdf).not.toBeNull();
		expect(probShifted(cdf as NonNullable<typeof cdf>, 72, 73, 0)).toBeCloseTo(
			0.35,
			6,
		);

		// With invalid mids filtered first, only 2 valid brackets remain -> null.
		const tooFewAfterFilter: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 69, mid: Number.NaN, halfSpread: 0.01 },
			{ lo: 70, hi: 71, mid: -0.05, halfSpread: 0.01 },
			{ lo: 72, hi: 73, mid: 0.5, halfSpread: 0.01 },
			{ lo: 74, hi: null, mid: 0.5, halfSpread: 0.01 },
		];
		expect(
			buildKalshiCdf({ unit: "F", brackets: tooFewAfterFilter }),
		).toBeNull();
	});

	it("rejects non-F units, bad rawSum, zero interior, overlaps, inversions, gaps, and missing halfSpread", () => {
		expect(
			buildKalshiCdf({ unit: "C", brackets: makeStandardBrackets() }),
		).toBeNull();
		expect(
			buildKalshiCdf({
				unit: "F",
				brackets: makeStandardBrackets().map((b) => ({
					...b,
					mid: b.mid * 0.74,
				})),
			}),
		).toBeNull();
		expect(
			buildKalshiCdf({
				unit: "F",
				brackets: makeStandardBrackets().map((b) => ({
					...b,
					mid: b.mid * 1.36,
				})),
			}),
		).toBeNull();
		// Zero interior brackets.
		expect(
			buildKalshiCdf({
				unit: "F",
				brackets: [
					{ lo: null, hi: 69, mid: 0.3, halfSpread: 0.01 },
					{ lo: null, hi: 70, mid: 0.3, halfSpread: 0.01 },
					{ lo: 71, hi: null, mid: 0.4, halfSpread: 0.01 },
				],
			}),
		).toBeNull();
		// Overlapping interior brackets.
		expect(
			buildKalshiCdf({
				unit: "F",
				brackets: [
					{ lo: null, hi: 69, mid: 0.1, halfSpread: 0.01 },
					{ lo: 70, hi: 72, mid: 0.4, halfSpread: 0.01 },
					{ lo: 72, hi: 74, mid: 0.4, halfSpread: 0.01 },
					{ lo: 75, hi: null, mid: 0.1, halfSpread: 0.01 },
				],
			}),
		).toBeNull();
		// Inverted interior bracket.
		expect(
			buildKalshiCdf({
				unit: "F",
				brackets: [
					{ lo: null, hi: 69, mid: 0.1, halfSpread: 0.01 },
					{ lo: 73, hi: 71, mid: 0.4, halfSpread: 0.01 },
					{ lo: 74, hi: 75, mid: 0.4, halfSpread: 0.01 },
					{ lo: 76, hi: null, mid: 0.1, halfSpread: 0.01 },
				],
			}),
		).toBeNull();
		// Non-contiguous gapped interior brackets.
		expect(
			buildKalshiCdf({
				unit: "F",
				brackets: [
					{ lo: null, hi: 69, mid: 0.1, halfSpread: 0.01 },
					{ lo: 70, hi: 71, mid: 0.3, halfSpread: 0.01 },
					{ lo: 73, hi: 74, mid: 0.5, halfSpread: 0.01 },
					{ lo: 75, hi: null, mid: 0.1, halfSpread: 0.01 },
				],
			}),
		).toBeNull();
		// Misaligned lower tail.
		expect(
			buildKalshiCdf({
				unit: "F",
				brackets: [
					{ lo: null, hi: 68, mid: 0.1, halfSpread: 0.01 },
					{ lo: 70, hi: 71, mid: 0.4, halfSpread: 0.01 },
					{ lo: 72, hi: 73, mid: 0.4, halfSpread: 0.01 },
					{ lo: 74, hi: null, mid: 0.1, halfSpread: 0.01 },
				],
			}),
		).toBeNull();
		// No 0.01 halfSpread fallback on null / NaN / negative exact matches.
		const nullSpread = makeStandardBrackets({ 1: { halfSpread: null } });
		expect(findMatchedBracketHalfSpread(nullSpread, 70, 71)).toBeNull();
		const negSpread = makeStandardBrackets({ 1: { halfSpread: -0.01 } });
		expect(findMatchedBracketHalfSpread(negSpread, 70, 71)).toBeNull();

		// Parity-offset grid: conservative max(halfSpread) across overlapping brackets.
		const offsetBrackets = makeStandardBrackets({
			1: { halfSpread: 0.005 },
			2: { halfSpread: 0.02 },
		});
		expect(findMatchedBracketHalfSpread(offsetBrackets, 71, 72)).toBe(0.02);
		const offsetPlan = planWeatherParityOrders({
			input: makeBaseInput({
				bracketLabel: "71-72°F",
				bracketMinInclusive: 71,
				bracketMaxInclusive: 72,
				referenceLadder: {
					stationIcao: "KAUS",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: offsetBrackets,
					observedAtMs: BASE_NOW_MS - 1_000,
					receiptAtMs: BASE_NOW_MS - 1_000,
				},
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(offsetPlan.status).toBe("ready");
		expect(offsetPlan.reason).toBe("entry_quote_placed");

		// LA-style 62-63 over Kalshi <=60, 61-62, 63-64, >=65.
		const laBrackets: WeatherParityLadderBracket[] = [
			{ lo: null, hi: 60, mid: 0.1, halfSpread: 0.04 },
			{ lo: 61, hi: 62, mid: 0.4, halfSpread: 0.015 },
			{ lo: 63, hi: 64, mid: 0.35, halfSpread: 0.025 },
			{ lo: 65, hi: null, mid: 0.15, halfSpread: 0.05 },
		];
		expect(findMatchedBracketHalfSpread(laBrackets, 62, 63)).toBe(0.025);
		const laPlan = planWeatherParityOrders({
			input: makeBaseInput({
				bracketLabel: "62-63°F",
				bracketMinInclusive: 62,
				bracketMaxInclusive: 63,
				referenceLadder: {
					stationIcao: "KAUS",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: laBrackets,
					observedAtMs: BASE_NOW_MS - 1_000,
					receiptAtMs: BASE_NOW_MS - 1_000,
				},
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(laPlan.status).toBe("ready");

		// Parity-offset fails closed if either overlapping bracket has null or negative halfSpread.
		expect(
			findMatchedBracketHalfSpread(
				makeStandardBrackets({ 1: { halfSpread: null } }),
				71,
				72,
			),
		).toBeNull();
		expect(
			findMatchedBracketHalfSpread(
				makeStandardBrackets({ 2: { halfSpread: null } }),
				71,
				72,
			),
		).toBeNull();
		expect(
			findMatchedBracketHalfSpread(
				makeStandardBrackets({ 1: { halfSpread: -0.01 } }),
				71,
				72,
			),
		).toBeNull();
		expect(
			findMatchedBracketHalfSpread(
				makeStandardBrackets({ 2: { halfSpread: -0.01 } }),
				71,
				72,
			),
		).toBeNull();

		// Completely outside a finite ladder with no open tails returns null.
		expect(
			findMatchedBracketHalfSpread(
				[
					{ lo: 70, hi: 71, mid: 0.5, halfSpread: 0.01 },
					{ lo: 72, hi: 73, mid: 0.5, halfSpread: 0.01 },
				],
				60,
				61,
			),
		).toBeNull();
		const missingSpreadPlan = planWeatherParityOrders({
			input: makeBaseInput({
				referenceLadder: {
					stationIcao: "KAUS",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: nullSpread,
					observedAtMs: BASE_NOW_MS - 1_000,
					receiptAtMs: BASE_NOW_MS - 1_000,
				},
				openOrders: [
					{
						orderId: "ord-1",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.2,
						shares: 10,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
				],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(missingSpreadPlan.status).toBe("blocked");
		expect(missingSpreadPlan.reason).toBe("reference_cdf_invalid");
		expect(missingSpreadPlan.cancellations).toHaveLength(1);
	});
});

describe("weather-parity tick parity (scale=100 & scale=1000) and state machine", () => {
	it("enforces complement tick parity at both scale=100 and scale=1000 and never emits exit >= 1", () => {
		for (const tick of [0.01, 0.001]) {
			for (const x of [0.05, 0.123, 0.453, 0.4532, 0.5, 0.876, 0.949]) {
				const ceilX = ceilToTick(x, tick);
				const floorComp = floorToTick(1 - x, tick);
				expect(ceilX).not.toBeNull();
				expect(floorComp).not.toBeNull();
				expect(1 - (ceilX as number)).toBeCloseTo(floorComp as number, 10);
			}
		}

		// BUY parity at scale=100 and scale=1000.
		const buy100 = planWeatherParityOrders({
			input: makeBaseInput({
				tickSize: 0.01,
				yesBook: { bestBid: 0.2, bestAsk: 0.22 },
				noBook: { bestBid: 0.78, bestAsk: 0.8 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(buy100.status).toBe("ready");
		expect(buy100.reason).toBe("entry_quote_placed");
		expect(buy100.orders[0]).toMatchObject({
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.21,
			shares: 20,
		});

		const buy1000 = planWeatherParityOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				yesBook: { bestBid: 0.201, bestAsk: 0.206 },
				noBook: { bestBid: 0.794, bestAsk: 0.799 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(buy1000.status).toBe("ready");
		expect(buy1000.orders[0]).toMatchObject({
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.202,
			shares: 20,
		});

		// SELL exit skips cleanly when bid >= 1 - tick so it never emits 1.00 or 1.000.
		for (const [tick, bid, ask] of [
			[0.01, 0.99, 0.995],
			[0.001, 0.999, 0.9995],
		] as const) {
			const skipExit = planWeatherParityOrders({
				input: makeBaseInput({
					tickSize: tick,
					heldTokenId: "yes-tok-1",
					heldShares: 10,
					yesShares: 10,
					noShares: 0,
					yesBook: { bestBid: bid, bestAsk: ask },
					firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
				}),
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			});
			expect(skipExit.orders).toEqual([]);
			expect(skipExit.reason).toBe("already_entered_holding");
			expect(skipExit.diagnostics.detail).toBe(
				"exit_price_at_or_above_one_skipped",
			);
		}

		// Valid scale=1000 post-only SELL at 0.999 when bid=0.998, ask=0.999.
		const valid1000Sell = planWeatherParityOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				heldTokenId: "yes-tok-1",
				heldShares: 10,
				yesShares: 10,
				noShares: 0,
				yesBook: { bestBid: 0.998, bestAsk: 0.999 },
				firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(valid1000Sell.status).toBe("ready");
		expect(valid1000Sell.reason).toBe("exit_quote_placed");
		expect(valid1000Sell.orders[0]?.limitPrice).toBe(0.999);
	});

	it("enforces midnight-wrap post_lock_window cancellation when nowMs >= dayEndUtcMs or >= preLockEndUtcMs", () => {
		const openOrder = {
			orderId: "buy-open-1",
			tokenId: "yes-tok-1",
			side: "BUY" as const,
			price: 0.21,
			shares: 20,
			placedAtMs: BASE_NOW_MS - 60_000,
		};
		// Midnight wrap: station local time is 0.02h (just past midnight after day end).
		const afterDayEnd = planWeatherParityOrders({
			input: makeBaseInput({
				nowMs: DAY_END_MS + 72_000,
				openOrders: [openOrder],
				referenceLadder: {
					stationIcao: "KAUS",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: makeStandardBrackets(),
					observedAtMs: DAY_END_MS + 60_000,
					receiptAtMs: DAY_END_MS + 60_000,
				},
				yesBookObservedAtMs: DAY_END_MS + 70_000,
				noBookObservedAtMs: DAY_END_MS + 70_000,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(afterDayEnd.reason).toBe("post_lock_window");
		expect(afterDayEnd.orders).toEqual([]);
		expect(afterDayEnd.cancellations).toHaveLength(1);

		const afterPreLock = planWeatherParityOrders({
			input: makeBaseInput({
				nowMs: PRE_LOCK_END_MS,
				openOrders: [openOrder],
				referenceLadder: {
					stationIcao: "KAUS",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: makeStandardBrackets(),
					observedAtMs: PRE_LOCK_END_MS - 5_000,
					receiptAtMs: PRE_LOCK_END_MS - 5_000,
				},
				yesBookObservedAtMs: PRE_LOCK_END_MS - 1_000,
				noBookObservedAtMs: PRE_LOCK_END_MS - 1_000,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(afterPreLock.reason).toBe("post_lock_window");
		expect(afterPreLock.cancellations).toHaveLength(1);

		// pre_day (before dayStartUtcMs) is allowed to quote.
		const preDay = planWeatherParityOrders({
			input: makeBaseInput({
				nowMs: DAY_START_MS - 3_600_000,
				referenceLadder: {
					stationIcao: "KAUS",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: makeStandardBrackets(),
					observedAtMs: DAY_START_MS - 3_610_000,
					receiptAtMs: DAY_START_MS - 3_605_000,
				},
				yesBookObservedAtMs: DAY_START_MS - 3_601_000,
				noBookObservedAtMs: DAY_START_MS - 3_601_000,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(preDay.status).toBe("ready");
		expect(preDay.reason).toBe("entry_quote_placed");
	});

	it("cancels all open orders on dispute, non-accepting, dual inventory, missing/stale ref, and mode mismatch", () => {
		const resting = [
			{
				orderId: "ord-b",
				tokenId: "yes-tok-1",
				side: "BUY" as const,
				price: 0.2,
				shares: 10,
				placedAtMs: BASE_NOW_MS - 1_000,
			},
			{
				orderId: "ord-a",
				tokenId: "no-tok-1",
				side: "SELL" as const,
				price: 0.8,
				shares: 10,
				placedAtMs: BASE_NOW_MS - 1_000,
			},
		];
		const dispute = planWeatherParityOrders({
			input: makeBaseInput({ umaDisputed: true, openOrders: resting }),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(dispute.reason).toBe("pending_dispute_review");
		expect(dispute.cancellations.map((c) => c.orderId)).toEqual([
			"ord-a",
			"ord-b",
		]);

		const notAccepting = planWeatherParityOrders({
			input: makeBaseInput({ acceptingOrders: false, openOrders: resting }),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(notAccepting.reason).toBe("market_not_accepting");
		expect(notAccepting.cancellations).toHaveLength(2);

		const bothHeld = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "yes-tok-1",
				heldShares: 5,
				yesShares: 5,
				noShares: 5,
				openOrders: resting,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(bothHeld.reason).toBe("invalid_input");
		expect(bothHeld.cancellations).toHaveLength(2);

		const missingRef = planWeatherParityOrders({
			input: makeBaseInput({ referenceLadder: null, openOrders: resting }),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(missingRef.reason).toBe("reference_feed_missing");
		expect(missingRef.cancellations).toHaveLength(2);

		const staleRef = planWeatherParityOrders({
			input: makeBaseInput({
				openOrders: resting,
				referenceLadder: {
					stationIcao: "KAUS",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: makeStandardBrackets(),
					observedAtMs: BASE_NOW_MS - 601_000,
					receiptAtMs: BASE_NOW_MS - 1_000,
				},
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(staleRef.reason).toBe("reference_feed_stale");
		expect(staleRef.cancellations).toHaveLength(2);

		const stationMismatch = planWeatherParityOrders({
			input: makeBaseInput({
				openOrders: resting,
				referenceLadder: {
					stationIcao: "KLAX",
					temperatureMode: "daily_high",
					localDateIso: "2026-12-31",
					unit: "F",
					brackets: makeStandardBrackets(),
					observedAtMs: BASE_NOW_MS - 1_000,
					receiptAtMs: BASE_NOW_MS - 1_000,
				},
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(stationMismatch.reason).toBe("reference_cdf_invalid");
		expect(stationMismatch.cancellations).toHaveLength(2);
	});

	it("manages held positions: cancels residual BUY, holds dust, enforces 12h expiry, and emits symmetric native SELL", () => {
		const residualBuy = {
			orderId: "res-buy-1",
			tokenId: "yes-tok-1",
			side: "BUY" as const,
			price: 0.21,
			shares: 10,
			placedAtMs: BASE_NOW_MS - 10_000,
		};

		// Dust holding (< minOrderShares): cancel residual BUY, do not stack second BUY.
		const dust = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "yes-tok-1",
				heldShares: 2,
				yesShares: 2,
				openOrders: [residualBuy],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(dust.orders).toEqual([]);
		expect(dust.reason).toBe("already_entered_holding");
		expect(dust.cancellations).toEqual([
			{
				orderId: "res-buy-1",
				reason: "already_entered_holding",
				tokenId: "yes-tok-1",
			},
		]);

		// Missing firstEntryFilledAtMs fails closed and cancels open orders.
		const noFirstFill = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "yes-tok-1",
				heldShares: 10,
				yesShares: 10,
				firstEntryFilledAtMs: null,
				openOrders: [residualBuy],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(noFirstFill.status).toBe("blocked");
		expect(noFirstFill.reason).toBe("invalid_input");
		expect(noFirstFill.cancellations).toHaveLength(1);

		// 12h expiry cancels resting SELLs and holds.
		const expiredExit = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "yes-tok-1",
				heldShares: 10,
				yesShares: 10,
				firstEntryFilledAtMs: BASE_NOW_MS - 43_201_000,
				openOrders: [
					{
						orderId: "sell-1",
						tokenId: "yes-tok-1",
						side: "SELL",
						price: 0.28,
						shares: 10,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
				],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(expiredExit.reason).toBe("exit_window_expired_hold");
		expect(expiredExit.orders).toEqual([]);
		expect(expiredExit.cancellations).toHaveLength(1);

		// Symmetric exit sells even when native fair < mid (no profit-only floor).
		// pStar ≈ 0.3167 (daily_high +0.8F on 70-71), native YES mid = 0.40 -> SELL @ 0.40.
		const symYesSell = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "yes-tok-1",
				heldShares: 10,
				yesShares: 10,
				yesBook: { bestBid: 0.38, bestAsk: 0.42 },
				firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
				openOrders: [residualBuy],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(symYesSell.status).toBe("ready");
		expect(symYesSell.reason).toBe("exit_quote_placed");
		expect(symYesSell.orders[0]).toMatchObject({
			tokenId: "yes-tok-1",
			outcome: "YES",
			side: "SELL",
			limitPrice: 0.4,
			shares: 10,
			positionBranch: "exit_yes",
		});
		expect(symYesSell.cancellations).toEqual([
			{
				orderId: "res-buy-1",
				reason: "already_entered_holding",
				tokenId: "yes-tok-1",
			},
		]);

		// Native NO exit uses p = 1 - pStar ≈ 0.6833 and noBook.
		// noBook mid = 0.60, floor(p - off) = 0.67 -> SELL NO @ 0.67.
		const symNoSell = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "no-tok-1",
				heldShares: 10,
				noShares: 10,
				noBook: { bestBid: 0.58, bestAsk: 0.62 },
				firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(symNoSell.reason).toBe("exit_quote_placed");
		expect(symNoSell.orders[0]).toMatchObject({
			tokenId: "no-tok-1",
			outcome: "NO",
			side: "SELL",
			limitPrice: 0.67,
			shares: 10,
			positionBranch: "exit_no",
		});

		// enablePassiveExit: false cancels SELLs and holds.
		const exitDisabled = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "yes-tok-1",
				heldShares: 10,
				yesShares: 10,
				firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
				openOrders: [
					{
						orderId: "sell-1",
						tokenId: "yes-tok-1",
						side: "SELL",
						price: 0.28,
						shares: 10,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
				],
			}),
			config: { ...DEFAULT_WEATHER_PARITY_CONFIG, enablePassiveExit: false },
		});
		expect(exitDisabled.reason).toBe("already_entered_holding");
		expect(exitDisabled.orders).toEqual([]);
		expect(exitDisabled.cancellations).toHaveLength(1);
	});

	it("supports native NO entry, edge ranking, band refusal, and slot capacity sizing", () => {
		// pStar ≈ 0.3167, hSpd = 0.01 -> kA ≈ 0.3267, NO fair ≈ 0.6733.
		// NO book bid=0.58, ask=0.62 -> mid=0.60, limN=min(0.60, 0.59, 0.61)=0.59, edge≈0.0833 >= 0.05.
		const noEntry = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.38, bestAsk: 0.42 },
				noBook: { bestBid: 0.58, bestAsk: 0.62 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(noEntry.reason).toBe("entry_quote_placed");
		expect(noEntry.orders[0]).toMatchObject({
			outcome: "NO",
			side: "BUY",
			limitPrice: 0.59,
			shares: 20,
			positionBranch: "entry_no",
		});

		// Capacity shrinks shares cleanly.
		const capped = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.38, bestAsk: 0.42 },
				noBook: { bestBid: 0.58, bestAsk: 0.62 },
				slotCapacityUsd: 5.9,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(capped.orders[0]?.shares).toBe(10);
		expect(capped.orders[0]?.sizeUsdc).toBe(5.9);

		// Null or insufficient capacity refuses entry.
		expect(
			planWeatherParityOrders({
				input: makeBaseInput({ slotCapacityUsd: null }),
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			}).reason,
		).toBe("insufficient_slot_capacity");
		expect(
			planWeatherParityOrders({
				input: makeBaseInput({ slotCapacityUsd: 0.5 }),
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			}).reason,
		).toBe("insufficient_slot_capacity");

		// Price out of band when edge clears minEdgeCents.
		const outOfBand = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.02, bestAsk: 0.04 },
				noBook: { bestBid: 0.96, bestAsk: 0.98 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(outOfBand.reason).toBe("price_out_of_band");

		// No edge when book is at fair value.
		const noEdge = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.28, bestAsk: 0.3 },
				noBook: { bestBid: 0.7, bestAsk: 0.72 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(noEdge.reason).toBe("no_edge");
	});

	it("rejects wide >0.18 entry spreads per side without blocking tight NO or held exits, and caps entry bids at bestBid + 1 tick", () => {
		// (a1) Wide 0.001/0.739 on YES and wide on NO -> book_one_sided.
		const bothWide = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.001, bestAsk: 0.739 },
				noBook: { bestBid: 0.261, bestAsk: 0.999 },
				openOrders: [
					{
						orderId: "stale-buy-1",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.2,
						shares: 10,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
				],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(bothWide.status).toBe("skipped");
		expect(bothWide.reason).toBe("book_one_sided");
		expect(bothWide.orders).toEqual([]);
		expect(bothWide.cancellations).toHaveLength(1);

		// (a2) Wide 0.001/0.739 on YES does NOT block a tight NO book.
		const wideYesTightNo = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.001, bestAsk: 0.739 },
				noBook: { bestBid: 0.58, bestAsk: 0.62 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(wideYesTightNo.status).toBe("ready");
		expect(wideYesTightNo.reason).toBe("entry_quote_placed");
		expect(wideYesTightNo.orders[0]).toMatchObject({
			outcome: "NO",
			side: "BUY",
			limitPrice: 0.59,
			positionBranch: "entry_no",
		});

		// (a3) Wide 0.001/0.739 on YES with NO entry disabled -> book_one_sided.
		const wideYesOnly = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.001, bestAsk: 0.739 },
				noBook: { bestBid: 0.58, bestAsk: 0.62 },
			}),
			config: { ...DEFAULT_WEATHER_PARITY_CONFIG, allowNoEntry: false },
		});
		expect(wideYesOnly.status).toBe("skipped");
		expect(wideYesOnly.reason).toBe("book_one_sided");

		// (a4) Held position exit branch (d) stays unrestricted on wide 0.001/0.739 book.
		const heldWideExit = planWeatherParityOrders({
			input: makeBaseInput({
				heldTokenId: "yes-tok-1",
				heldShares: 10,
				yesShares: 10,
				yesBook: { bestBid: 0.001, bestAsk: 0.739 },
				firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(heldWideExit.status).toBe("ready");
		expect(heldWideExit.reason).toBe("exit_quote_placed");
		expect(heldWideExit.orders[0]).toMatchObject({
			outcome: "YES",
			side: "SELL",
			positionBranch: "exit_yes",
		});

		// (b) 0.10/0.24 (spread 0.14 <= 0.18) caps YES BUY bid at 0.11 (bestBid + 1t), NOT 0.17 (floor(mid)).
		const cappedYesBid = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.1, bestAsk: 0.24 },
				noBook: { bestBid: 0.76, bestAsk: 0.9 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(cappedYesBid.status).toBe("ready");
		expect(cappedYesBid.reason).toBe("entry_quote_placed");
		expect(cappedYesBid.orders[0]).toMatchObject({
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.11,
			positionBranch: "entry_yes",
		});

		// Symmetric NO cap: 0.50/0.64 (spread 0.14 <= 0.18) caps NO BUY bid at 0.51, NOT 0.57.
		const cappedNoBid = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.36, bestAsk: 0.5 },
				noBook: { bestBid: 0.5, bestAsk: 0.64 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(cappedNoBid.status).toBe("ready");
		expect(cappedNoBid.reason).toBe("entry_quote_placed");
		expect(cappedNoBid.orders[0]).toMatchObject({
			outcome: "NO",
			side: "BUY",
			limitPrice: 0.51,
			positionBranch: "entry_no",
		});
	});

	it("enforces fail-closed bidQueueAheadSh depth floor on entries, preserves matching resting BUYs, and leaves exits unblocked", () => {
		expect(MIN_WEATHER_PARITY_BID_DEPTH_SHARES).toBe(25);

		// Thin (<25) skips with book_one_sided / thin_bid_depth and serializes absent sibling as null.
		const thinEntry = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.2, bestAsk: 0.22, bidQueueAheadSh: 24.9 },
				noBook: { bestBid: 0.78, bestAsk: 0.8 },
				openOrders: [
					{
						orderId: "open-1",
						tokenId: "no-tok-1",
						side: "BUY",
						price: 0.78,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 1_000,
					},
				],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(thinEntry.status).toBe("skipped");
		expect(thinEntry.reason).toBe("book_one_sided");
		expect(thinEntry.orders).toEqual([]);
		expect(thinEntry.cancellations).toEqual([
			{
				orderId: "open-1",
				reason: "book_one_sided",
				tokenId: "no-tok-1",
			},
		]);
		expect(thinEntry.diagnostics).toEqual({
			detail: "thin_bid_depth",
			requiredDepth: 25,
			yesBidQueueAheadSh: 24.9,
			noBidQueueAheadSh: null,
		});

		// requiredDepth respects minOrderShares when higher than 25.
		const higherMinShares = planWeatherParityOrders({
			input: makeBaseInput({
				minOrderShares: 30,
				yesBook: { bestBid: 0.2, bestAsk: 0.22, bidQueueAheadSh: 28 },
				noBook: { bestBid: 0.78, bestAsk: 0.8, bidQueueAheadSh: 28 },
			}),
			config: { ...DEFAULT_WEATHER_PARITY_CONFIG, sizeShares: 30 },
		});
		expect(higherMinShares.status).toBe("skipped");
		expect(higherMinShares.reason).toBe("book_one_sided");
		expect(higherMinShares.diagnostics).toEqual({
			detail: "thin_bid_depth",
			requiredDepth: 30,
			yesBidQueueAheadSh: 28,
			noBidQueueAheadSh: 28,
		});

		// Deep (>=25) places entry and emits diagnostics.bidQueueAheadSh.
		const deepEntry = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.2, bestAsk: 0.22, bidQueueAheadSh: 25 },
				noBook: { bestBid: 0.78, bestAsk: 0.8, bidQueueAheadSh: 25 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(deepEntry.status).toBe("ready");
		expect(deepEntry.reason).toBe("entry_quote_placed");
		expect(deepEntry.diagnostics.bidQueueAheadSh).toBe(25);

		// ABSENT_IS_OLD: omitted bidQueueAheadSh places entry without diagnostics.bidQueueAheadSh.
		const absentEntry = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.2, bestAsk: 0.22 },
				noBook: { bestBid: 0.78, bestAsk: 0.8 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(absentEntry.status).toBe("ready");
		expect(absentEntry.reason).toBe("entry_quote_placed");
		expect("bidQueueAheadSh" in absentEntry.diagnostics).toBe(false);

		// Self-improved top bid oscillation (CRITICAL #1 regression):
		// pStar = 0.55 (unshifted highShiftF=0), halfSpread = 0.01 -> kBid = 0.54.
		const oscConfig: WeatherParityConfig = {
			...DEFAULT_WEATHER_PARITY_CONFIG,
			highShiftF: 0,
			sizeShares: 20,
		};
		const oscLadder = {
			stationIcao: "KAUS",
			temperatureMode: "daily_high" as const,
			localDateIso: "2026-12-31",
			unit: "F" as const,
			brackets: makeStandardBrackets({
				1: { mid: 0.55 },
				2: { mid: 0.15 },
				3: { mid: 0.1 },
			}),
			observedAtMs: BASE_NOW_MS - 30_000,
			receiptAtMs: BASE_NOW_MS - 10_000,
		};
		const initialQuote = planWeatherParityOrders({
			input: makeBaseInput({
				referenceLadder: oscLadder,
				yesBook: { bestBid: 0.4, bestAsk: 0.44, bidQueueAheadSh: 100 },
				noBook: { bestBid: 0.56, bestAsk: 0.6, bidQueueAheadSh: 100 },
				slotCapacityUsd: 100,
			}),
			config: oscConfig,
		});
		expect(initialQuote.status).toBe("ready");
		expect(initialQuote.orders[0]).toMatchObject({
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.41,
			shares: 20,
		});

		const echoedHold = planWeatherParityOrders({
			input: makeBaseInput({
				referenceLadder: oscLadder,
				yesBook: { bestBid: 0.41, bestAsk: 0.44, bidQueueAheadSh: 20 },
				noBook: { bestBid: 0.56, bestAsk: 0.59, bidQueueAheadSh: 100 },
				slotCapacityUsd: 100,
				openOrders: [
					{
						orderId: "self-buy-1",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.41,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 5_000,
					},
				],
			}),
			config: oscConfig,
		});
		expect(echoedHold.status).toBe("ready");
		expect(echoedHold.reason).toBe("entry_quote_placed");
		expect(echoedHold.orders[0]).toMatchObject({
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.41,
			shares: 20,
		});
		expect(echoedHold.cancellations).toEqual([]);
		expect(echoedHold.diagnostics.bidQueueAheadSh).toBe(20);
		expect(echoedHold.diagnostics.netEdgeCents).toBeCloseTo(13, 2);

		// Proves price tie-break selects 0.41 over 0.40 on a thin book;
		// compareOrderIds is defensive determinism only since WeatherParityPlan does not emit kept orderIds.
		const tieBreakHold = planWeatherParityOrders({
			input: makeBaseInput({
				referenceLadder: oscLadder,
				yesBook: { bestBid: 0.41, bestAsk: 0.44, bidQueueAheadSh: 20 },
				noBook: { bestBid: 0.56, bestAsk: 0.59, bidQueueAheadSh: 100 },
				slotCapacityUsd: 100,
				openOrders: [
					{
						orderId: "self-buy-b",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.41,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 5_000,
					},
					{
						orderId: "self-buy-a",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.41,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 5_000,
					},
					{
						orderId: "self-buy-low",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.4,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 5_000,
					},
				],
			}),
			config: oscConfig,
		});
		expect(tieBreakHold.status).toBe("ready");
		expect(tieBreakHold.orders[0]?.limitPrice).toBe(0.41);
		expect(tieBreakHold.cancellations).toEqual([
			{
				orderId: "self-buy-low",
				reason: "entry_quote_placed",
				tokenId: "yes-tok-1",
			},
		]);

		// Mismatched shares on thin book (MAJOR #2 regression): cancels instead of replacing.
		const mismatchedShares = planWeatherParityOrders({
			input: makeBaseInput({
				referenceLadder: oscLadder,
				yesBook: { bestBid: 0.41, bestAsk: 0.44, bidQueueAheadSh: 20 },
				noBook: { bestBid: 0.56, bestAsk: 0.59, bidQueueAheadSh: 100 },
				slotCapacityUsd: 100,
				openOrders: [
					{
						orderId: "self-buy-1",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.41,
						shares: 10,
						placedAtMs: BASE_NOW_MS - 5_000,
					},
				],
			}),
			config: oscConfig,
		});
		expect(mismatchedShares.status).toBe("skipped");
		expect(mismatchedShares.reason).toBe("book_one_sided");
		expect(mismatchedShares.orders).toEqual([]);
		expect(mismatchedShares.cancellations).toEqual([
			{
				orderId: "self-buy-1",
				reason: "book_one_sided",
				tokenId: "yes-tok-1",
			},
		]);

		// Expired resting order is NOT preserved on a thin book.
		const expiredResting = planWeatherParityOrders({
			input: makeBaseInput({
				referenceLadder: oscLadder,
				yesBook: { bestBid: 0.41, bestAsk: 0.44, bidQueueAheadSh: 20 },
				noBook: { bestBid: 0.56, bestAsk: 0.59, bidQueueAheadSh: 100 },
				slotCapacityUsd: 100,
				openOrders: [
					{
						orderId: "self-buy-old",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.41,
						shares: 20,
						placedAtMs: BASE_NOW_MS - oscConfig.maxQuoteHoldSec * 1_000 - 1,
					},
				],
			}),
			config: oscConfig,
		});
		expect(expiredResting.status).toBe("skipped");
		expect(expiredResting.reason).toBe("book_one_sided");
		expect(expiredResting.diagnostics.detail).toBe("thin_bid_depth");
		expect(expiredResting.cancellations).toHaveLength(1);
		expect(expiredResting.cancellations[0]?.orderId).toBe("self-buy-old");

		// Asymmetric books: thin YES (<25) does not block deep NO (>=25).
		const thinYesDeepNo = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.2, bestAsk: 0.22, bidQueueAheadSh: 5 },
				noBook: { bestBid: 0.58, bestAsk: 0.62, bidQueueAheadSh: 25 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(thinYesDeepNo.status).toBe("ready");
		expect(thinYesDeepNo.reason).toBe("entry_quote_placed");
		expect(thinYesDeepNo.orders[0]).toMatchObject({
			outcome: "NO",
			side: "BUY",
			limitPrice: 0.59,
			positionBranch: "entry_no",
		});
		expect(thinYesDeepNo.diagnostics.bidQueueAheadSh).toBe(25);

		// Asymmetric malformed YES (NaN) + deep NO blocks all (invalid_input).
		const malformedYesDeepNo = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.2, bestAsk: 0.22, bidQueueAheadSh: Number.NaN },
				noBook: { bestBid: 0.58, bestAsk: 0.62, bidQueueAheadSh: 25 },
				openOrders: [
					{
						orderId: "open-no",
						tokenId: "no-tok-1",
						side: "BUY",
						price: 0.59,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 1_000,
					},
				],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(malformedYesDeepNo.status).toBe("blocked");
		expect(malformedYesDeepNo.reason).toBe("invalid_input");
		expect(malformedYesDeepNo.diagnostics.detail).toBe("malformed_entry_book");
		expect(malformedYesDeepNo.cancellations).toHaveLength(1);

		// Precedence: thin book with no edge -> no_edge; thin book out of band -> price_out_of_band.
		const thinNoEdge = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.28, bestAsk: 0.3, bidQueueAheadSh: 5 },
				noBook: { bestBid: 0.7, bestAsk: 0.72, bidQueueAheadSh: 5 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(thinNoEdge.reason).toBe("no_edge");

		const thinOutOfBand = planWeatherParityOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.02, bestAsk: 0.04, bidQueueAheadSh: 5 },
				noBook: { bestBid: 0.96, bestAsk: 0.98, bidQueueAheadSh: 5 },
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
		});
		expect(thinOutOfBand.reason).toBe("price_out_of_band");

		// Exit path unblocked on thin bidQueueAheadSh: 0 or 5; malformed NaN / -1 / Infinity cancels all.
		for (const depth of [0, 5]) {
			const exitThin = planWeatherParityOrders({
				input: makeBaseInput({
					heldTokenId: "yes-tok-1",
					heldShares: 10,
					yesShares: 10,
					yesBook: { bestBid: 0.38, bestAsk: 0.42, bidQueueAheadSh: depth },
					firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
				}),
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			});
			expect(exitThin.status).toBe("ready");
			expect(exitThin.reason).toBe("exit_quote_placed");
			expect(exitThin.orders[0]?.side).toBe("SELL");
		}
		for (const badDepth of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
			const exitMalformed = planWeatherParityOrders({
				input: makeBaseInput({
					heldTokenId: "yes-tok-1",
					heldShares: 10,
					yesShares: 10,
					yesBook: {
						bestBid: 0.38,
						bestAsk: 0.42,
						bidQueueAheadSh: badDepth,
					},
					firstEntryFilledAtMs: BASE_NOW_MS - 60_000,
					openOrders: [
						{
							orderId: "res-buy-1",
							tokenId: "yes-tok-1",
							side: "BUY",
							price: 0.21,
							shares: 10,
							placedAtMs: BASE_NOW_MS - 10_000,
						},
						{
							orderId: "res-sell-1",
							tokenId: "yes-tok-1",
							side: "SELL",
							price: 0.4,
							shares: 10,
							placedAtMs: BASE_NOW_MS - 10_000,
						},
					],
				}),
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			});
			expect(exitMalformed.status).toBe("blocked");
			expect(exitMalformed.reason).toBe("invalid_input");
			expect(exitMalformed.diagnostics.detail).toBe("malformed_exit_book");
			expect(exitMalformed.cancellations.map((c) => c.orderId)).toEqual([
				"res-buy-1",
				"res-sell-1",
			]);
		}
	});
});

describe("weather-parity contract, split/join, digest, trace, and naming", () => {
	it("round-trips split/join losslessly and keeps input_snapshot_id invariant to runFacts churn", () => {
		const input = makeBaseInput();
		const split = splitWeatherParityInput(input);
		expect(joinWeatherParityInput(split.facts, split.runFacts)).toEqual(input);

		const nullRefInput = makeBaseInput({ referenceLadder: null });
		const nullRefSplit = splitWeatherParityInput(nullRefInput);
		expect(
			joinWeatherParityInput(nullRefSplit.facts, nullRefSplit.runFacts),
		).toEqual(nullRefInput);

		const def = ALGORITHM_DEFINITIONS["poly.weather-parity"];
		const evalA = evaluateAlgorithm({
			definition: def,
			input,
			config: DEFAULT_WEATHER_PARITY_CONFIG,
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "asg-1",
			correlationId: `0x${"1".repeat(64)}`,
		});
		const evalB = evaluateAlgorithm({
			definition: def,
			input: makeBaseInput({
				nowMs: BASE_NOW_MS + 15_000,
				acceptingOrders: false,
				umaDisputed: true,
				pendingReview: true,
				referenceLadder: {
					...(input.referenceLadder as NonNullable<
						WeatherParityInput["referenceLadder"]
					>),
					observedAtMs: BASE_NOW_MS + 10_000,
					receiptAtMs: BASE_NOW_MS + 12_000,
				},
				yesBook: { bestBid: 0.19, bestAsk: 0.21 },
				noBook: { bestBid: 0.79, bestAsk: 0.81 },
				yesBookObservedAtMs: BASE_NOW_MS + 14_000,
				noBookObservedAtMs: BASE_NOW_MS + 14_000,
				firstEntryFilledAtMs: BASE_NOW_MS,
				slotCapacityUsd: 50,
				openOrders: [
					{
						orderId: "ord-x",
						tokenId: "yes-tok-1",
						side: "BUY",
						price: 0.2,
						shares: 10,
						placedAtMs: BASE_NOW_MS,
					},
				],
			}),
			config: DEFAULT_WEATHER_PARITY_CONFIG,
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "asg-1",
			correlationId: `0x${"2".repeat(64)}`,
		});
		expect(evalB.lineage.input_snapshot_id).toBe(
			evalA.lineage.input_snapshot_id,
		);
	});

	it("validates strict ABSENT_IS_OLD config defaults, bans >= 0.96, and projects literal_sell traces", () => {
		expect(WeatherParityConfigSchema.parse({})).toEqual(
			DEFAULT_WEATHER_PARITY_CONFIG,
		);
		expect(
			WeatherParityConfigSchema.safeParse({ maxEntryPrice: 0.96 }).success,
		).toBe(false);
		expect(
			WeatherParityConfigSchema.safeParse({
				minEntryPrice: 0.6,
				maxEntryPrice: 0.5,
			}).success,
		).toBe(false);
		expect(
			WeatherParityConfigSchema.safeParse({ allowTaker: true }).success,
		).toBe(false);
		expect(WeatherParityInputSchema.safeParse(makeBaseInput()).success).toBe(
			true,
		);
		expect(
			WeatherParityInputSchema.safeParse(
				makeBaseInput({
					yesBook: { bestBid: 0.2, bestAsk: 0.22, bidQueueAheadSh: 0 },
				}),
			).success,
		).toBe(true);
		for (const badDepth of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(
				WeatherParityInputSchema.safeParse(
					makeBaseInput({
						yesBook: {
							bestBid: 0.2,
							bestAsk: 0.22,
							bidQueueAheadSh: badDepth,
						},
					}),
				).success,
			).toBe(false);
		}

		expect(WEATHER_PARITY_ALGORITHM_ID).toBe("poly.weather-parity");
		expect(WEATHER_PARITY_CODE_VERSION).toBe("weather-parity/kalshi-cdf-shift");
		expect(WEATHER_PARITY_INPUT_CONTRACT).toBe("weather-parity-input-contract");
		expect(WEATHER_PARITY_CONFIG_CONTRACT).toBe(
			"weather-parity-config-contract",
		);
		expect(WEATHER_PARITY_CONTROL).toMatchObject({
			family: "weather-parity",
			controlSurface: "account_algorithm_control",
			supportsAccountWrite: true,
		});

		expect(Object.keys(WEATHER_PARITY_REASON_CLASSES).sort()).toEqual(
			[...WEATHER_PARITY_REASONS].sort(),
		);
		for (const reason of WEATHER_PARITY_REASONS) {
			expect(
				classifyAlgorithmDecision({
					algorithmId: "poly.weather-parity",
					outcome: "skipped",
					reason,
				}),
			).toBe(WEATHER_PARITY_REASON_CLASSES[reason]);
		}

		const trace = projectAlgorithmMarketTrace({
			algorithmId: "poly.weather-parity",
			algorithmVersionId: `sha256:${"0".repeat(64)}`,
			configHash: `sha256:${"1".repeat(64)}`,
			conditionId: `0x${"a".repeat(64)}`,
			marketTitle: "Highest temperature in Austin 70-71°F?",
			outcomes: ["YES", "NO"],
			tokenIds: ["yes-tok-1", "no-tok-1"],
			asOfMs: BASE_NOW_MS,
			effectiveConfig: DEFAULT_WEATHER_PARITY_CONFIG as unknown as Record<
				string,
				unknown
			> &
				WeatherParityConfig,
			priceSeries: [{ tsMs: BASE_NOW_MS - 60_000, mid: 0.21 }],
			fills: [],
			holdings: [],
			restingOrders: [],
			desiredQuotes: [],
			latestDecision: {
				decidedAtMs: BASE_NOW_MS,
				status: "ready",
				outcome: "placed",
				reason: "entry_quote_placed",
				detail: null,
			},
		});
		expect(trace.exitMechanism).toBe("literal_sell");
		expect(trace.summary.configAvailable).toBe(true);
		expect(trace.summary.activeReasonClass).toBe("acting");
	});

	it("pins golden planner digest and complies with naming rules", () => {
		expect(WEATHER_PARITY_PLANNER_DIGEST).toBe(
			"sha256:65c73e3d5bb12420c39c8e2e748d5f86cec7f6ecf5e5aa9a10d7c67eb92262ab",
		);
		const fileNames = [
			...readdirSync(path.resolve("src/features/algorithms/weather-parity")),
			...readdirSync(
				path.resolve("src/features/algorithms/weather-parity/planner"),
			),
			...readdirSync(
				path.resolve("src/features/algorithms/weather-parity/runtime"),
			),
		];
		const banned =
			/(?:^|[-_])(?:v\d+|intelligent|smart|super|advanced|new|final|rn1|mm-[a-e])(?:[-_.]|$)/i;
		for (const name of fileNames) {
			expect(banned.test(name), `banned token in ${name}`).toBe(false);
		}
	});
});
