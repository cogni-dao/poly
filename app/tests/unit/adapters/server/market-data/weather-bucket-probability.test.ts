// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/weather-bucket-probability`
 * Purpose: Unit tests for pure weather bucket parsing, METAR tenths reducer,
 *   exact °C/°F rounding boundaries, conservation invariants, monotonic max
 *   truncation, DST windows, Horizon/UNKNOWN_REFUSES checks, equal model
 *   weighting, logit-space `sigmaModel`, and `WALL_CLOCK_OBSERVED_AT`.
 * Links: app/src/adapters/server/market-data/weather-bucket-probability.ts,
 *   app/src/adapters/server/market-data/metar-weather-parser.ts,
 *   work/items/task.1791071409
 * @internal
 */

import { describe, expect, it } from "vitest";
import {
	computeRoutineMetarHighTenthsC,
	isVerifiedWeatherIcao,
	parseWeatherBucketMarketSpec,
	parseWeatherBucketRange,
	roundTenthsToWhole,
	type WeatherBucketMarketSpec,
} from "@/adapters/server/market-data/metar-weather-parser";
import {
	computeWeatherBucketFair,
	formatWeatherSourceId,
	type WeatherEnsembleModelSeries,
} from "@/adapters/server/market-data/weather-bucket-probability";

const HOUR_MS = 3_600_000;

function metarUrl(icao: string, dateIso: string): string {
	return `https://aviationweather.gov/api/data/metar?ids=${icao}&format=raw&date=${dateIso}&hours=30`;
}

function buildHourlyTimes(startMs: number, count: number): number[] {
	return Array.from({ length: count }, (_, idx) => startMs + idx * HOUR_MS);
}

function buildConstantModel(params: {
	modelId: WeatherEnsembleModelSeries["modelId"];
	runInitTimeMs: number;
	runAvailabilityTimeMs: number;
	hourlyTimesMs: number[];
	memberPeakC: number[];
}): WeatherEnsembleModelSeries {
	return {
		modelId: params.modelId,
		runInitTimeMs: params.runInitTimeMs,
		runAvailabilityTimeMs: params.runAvailabilityTimeMs,
		hourlyTimesMs: params.hourlyTimesMs,
		membersC: params.memberPeakC.map((peak) =>
			params.hourlyTimesMs.map(() => peak),
		),
	};
}

describe("metar-weather-parser weather bucket extensions", () => {
	it("verifies ICAO membership and fails closed for unverified or missing resolutionSource", () => {
		expect(isVerifiedWeatherIcao("KLGA")).toBe(true);
		expect(isVerifiedWeatherIcao("LIMC")).toBe(true);
		expect(isVerifiedWeatherIcao("VHHH")).toBe(false);
		expect(isVerifiedWeatherIcao("ZZZZ")).toBe(false);

		expect(
			parseWeatherBucketMarketSpec({
				resolutionSource: metarUrl("ZZZZ", "2026-12-29T08:00:00Z"),
				groupItemTitle: "40°F to 41°F",
			}),
		).toBeNull();

		// Hong Kong markets with resolutionSource: null must fail closed.
		expect(
			parseWeatherBucketMarketSpec({
				resolutionSource: null,
				groupItemTitle: "12°C or below",
			}),
		).toBeNull();
	});

	it.each([
		{
			input: "4°C or below",
			expected: { unit: "C", minInclusive: null, maxInclusive: 4 },
		},
		{
			input: "5°C",
			expected: { unit: "C", minInclusive: 5, maxInclusive: 5 },
		},
		{
			input: "14°C or higher",
			expected: { unit: "C", minInclusive: 14, maxInclusive: null },
		},
		{
			input: "14°C or above",
			expected: { unit: "C", minInclusive: 14, maxInclusive: null },
		},
		{
			input: "14°C or more",
			expected: { unit: "C", minInclusive: 14, maxInclusive: null },
		},
		{
			input: "14°C+",
			expected: { unit: "C", minInclusive: 14, maxInclusive: null },
		},
		{
			input: "above 14°C",
			expected: { unit: "C", minInclusive: 15, maxInclusive: null },
		},
		{
			input: "over 14°C",
			expected: { unit: "C", minInclusive: 15, maxInclusive: null },
		},
		{
			input: "higher than 14°C",
			expected: { unit: "C", minInclusive: 15, maxInclusive: null },
		},
		{
			input: "39°F or below",
			expected: { unit: "F", minInclusive: null, maxInclusive: 39 },
		},
		{
			input: "40°F to 41°F",
			expected: { unit: "F", minInclusive: 40, maxInclusive: 41 },
		},
		{
			input: "58°F or higher",
			expected: { unit: "F", minInclusive: 58, maxInclusive: null },
		},
		{
			input: "between 70 and 71°F",
			expected: { unit: "F", minInclusive: 70, maxInclusive: 71 },
		},
		{
			input: "below 50°F",
			expected: { unit: "F", minInclusive: null, maxInclusive: 49 },
		},
		{
			input: "−2°C or below",
			expected: { unit: "C", minInclusive: null, maxInclusive: -2 },
		},
		{
			input: "be 14°C higher",
			expected: null,
		},
	])("parses bracket shape: $input", ({ input, expected }) => {
		expect(parseWeatherBucketRange(input)).toEqual(expected);
	});

	it("returns latestRoutineObsMs across history while filtering acceptedHighTenthsC to day window", () => {
		const startMs = Date.parse("2026-12-29T05:00:00Z");
		const endMs = Date.parse("2026-12-30T05:00:00Z");
		const result = computeRoutineMetarHighTenthsC({
			dayStartUtcMs: startMs,
			dayEndUtcMs: endMs,
			records: [
				{
					obsTime: Math.floor((startMs - HOUR_MS) / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 290400Z 20/10 RMK AO2 T02000100",
				},
				{
					obsTime: Math.floor((startMs - 5 * 60_000) / 1_000),
					metarType: "SPECI",
					rawOb: "SPECI KLGA 290455Z 30/10 RMK AO2 T03000100",
				},
				{
					obsTime: Math.floor((endMs + 10 * 60_000) / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 300510Z 05/00 RMK AO2 T00500000",
				},
			],
		});
		expect(result.acceptedHighTenthsC).toBeNull();
		expect(result.latestRoutineObsMs).toBe(endMs + 10 * 60_000);
	});
});

describe("computeWeatherBucketFair", () => {
	const milanUrl = metarUrl("LIMC", "2026-12-29T02:00:00Z");
	const nycUrl = metarUrl("KLGA", "2026-12-29T08:00:00Z");

	it("matches roundTenthsToWhole boundaries for °C, negative °C, and °F", () => {
		expect(roundTenthsToWhole(114, "C")).toBe(11);
		expect(roundTenthsToWhole(115, "C")).toBe(12);
		expect(roundTenthsToWhole(-25, "C")).toBe(-2);
		expect(roundTenthsToWhole(213, "F")).toBe(70); // 70.34°F
		expect(roundTenthsToWhole(214, "F")).toBe(71); // 70.52°F

		const specC = parseWeatherBucketMarketSpec({
			resolutionSource: milanUrl,
			groupItemTitle: "12°C",
		}) as WeatherBucketMarketSpec;
		const timesC = buildHourlyTimes(specC.dayStartUtcMs, 24);
		const modelC = buildConstantModel({
			modelId: "gfs_seamless",
			runInitTimeMs: specC.dayStartUtcMs - 6 * HOUR_MS,
			runAvailabilityTimeMs: specC.dayStartUtcMs - 2 * HOUR_MS,
			hourlyTimesMs: timesC,
			memberPeakC: [11.5],
		});
		// At exact 11.5°C boundary, CDF(11.5 - 11.5) = 0.50 (lower bound of 12°C).
		const belowSpec: WeatherBucketMarketSpec = {
			...specC,
			minInclusive: null,
			maxInclusive: 11,
		};
		const belowEst = computeWeatherBucketFair({
			spec: belowSpec,
			models: [modelC],
			observedHighTenthsC: 114, // rounds to 11°C, not eliminated
			latestMetarObsMs: specC.dayStartUtcMs + HOUR_MS,
		});
		expect(belowEst?.isEliminated).toBe(false);
		expect(belowEst?.pRaw).toBeCloseTo(0.5, 5);

		const eliminatedEst = computeWeatherBucketFair({
			spec: belowSpec,
			models: [modelC],
			observedHighTenthsC: 115, // rounds to 12°C -> eliminated
			latestMetarObsMs: specC.dayStartUtcMs + HOUR_MS,
		});
		expect(eliminatedEst?.isEliminated).toBe(true);
		expect(eliminatedEst?.pRaw).toBe(0);
		expect(eliminatedEst?.pStar).toBe(1e-4);
		expect(eliminatedEst?.sigmaModel).toBe(0.04);

		// °F boundary: 70.5°F === 21.3889°C
		const specF = parseWeatherBucketMarketSpec({
			resolutionSource: nycUrl,
			groupItemTitle: "70°F or below",
		}) as WeatherBucketMarketSpec;
		const timesF = buildHourlyTimes(specF.dayStartUtcMs, 24);
		const modelF = buildConstantModel({
			modelId: "gfs_seamless",
			runInitTimeMs: specF.dayStartUtcMs - 6 * HOUR_MS,
			runAvailabilityTimeMs: specF.dayStartUtcMs - 2 * HOUR_MS,
			hourlyTimesMs: timesF,
			memberPeakC: [((70.5 - 32) * 5) / 9],
		});
		const estF = computeWeatherBucketFair({
			spec: specF,
			models: [modelF],
			observedHighTenthsC: 213, // 70°F
			latestMetarObsMs: specF.dayStartUtcMs + HOUR_MS,
		});
		expect(estF?.isEliminated).toBe(false);
		expect(estF?.pRaw).toBeCloseTo(0.5, 5);
	});

	it("conserves total probability to 1.0 across complete bucket partitions before and after truncation", () => {
		const base = parseWeatherBucketMarketSpec({
			resolutionSource: milanUrl,
			groupItemTitle: "4°C or below",
		}) as WeatherBucketMarketSpec;
		const times = buildHourlyTimes(base.dayStartUtcMs, 24);
		const models: WeatherEnsembleModelSeries[] = [
			buildConstantModel({
				modelId: "gfs_seamless",
				runInitTimeMs: base.dayStartUtcMs - 6 * HOUR_MS,
				runAvailabilityTimeMs: base.dayStartUtcMs - 2 * HOUR_MS,
				hourlyTimesMs: times,
				memberPeakC: [4.2, 5.1, 6.4, 7.0],
			}),
			buildConstantModel({
				modelId: "ecmwf_ifs025",
				runInitTimeMs: base.dayStartUtcMs - 6 * HOUR_MS,
				runAvailabilityTimeMs: base.dayStartUtcMs - 3 * HOUR_MS,
				hourlyTimesMs: times,
				memberPeakC: [3.8, 5.8, 6.2, 7.5],
			}),
		];
		const titles = ["4°C or below", "5°C", "6°C", "7°C", "8°C or higher"];
		for (const observedHighTenthsC of [null, 50, 62, 85]) {
			const total = titles.reduce((sum, title) => {
				const spec = parseWeatherBucketMarketSpec({
					resolutionSource: milanUrl,
					groupItemTitle: title,
				}) as WeatherBucketMarketSpec;
				const est = computeWeatherBucketFair({
					spec,
					models,
					observedHighTenthsC,
					latestMetarObsMs: base.dayStartUtcMs + 4 * HOUR_MS,
				});
				expect(est).not.toBeNull();
				return sum + (est?.pRaw ?? 0);
			}, 0);
			expect(total).toBeCloseTo(1.0, 6);
		}
	});

	it("excludes elapsed peak hours via cutoffMs and handles absorbing bucket mass", () => {
		const spec = parseWeatherBucketMarketSpec({
			resolutionSource: milanUrl,
			groupItemTitle: "10°C",
		}) as WeatherBucketMarketSpec;
		const times = buildHourlyTimes(spec.dayStartUtcMs, 24);
		// Hot 18°C occurred at hour 12, then cooled to 6°C for hours 14..23.
		const temps = times.map((_, idx) => (idx <= 12 ? 18 : 6));
		const model: WeatherEnsembleModelSeries = {
			modelId: "gfs_seamless",
			runInitTimeMs: spec.dayStartUtcMs,
			runAvailabilityTimeMs: spec.dayStartUtcMs + HOUR_MS,
			hourlyTimesMs: times,
			membersC: [temps],
		};

		// After hour 13 with observed high = 10°C, futureMax is 6°C so upper bound
		// 10.5°C is almost certain (~1.0), ignoring elapsed 18°C forecast peak.
		const est = computeWeatherBucketFair({
			spec,
			models: [model],
			observedHighTenthsC: 100,
			latestMetarObsMs: spec.dayStartUtcMs + 13 * HOUR_MS,
		});
		expect(est).not.toBeNull();
		expect(est?.isEliminated).toBe(false);
		expect(est?.remainingHourlySteps).toBe(10);
		expect(est?.pRaw ?? 0).toBeGreaterThan(0.999);
	});

	it("enforces DST-aware 23h spring-forward and 25h fall-back step counts", () => {
		const spring = parseWeatherBucketMarketSpec({
			resolutionSource: metarUrl("KLGA", "2027-03-15T07:00:00Z"),
			groupItemTitle: "45°F to 46°F",
		}) as WeatherBucketMarketSpec;
		const springTimes = buildHourlyTimes(spring.dayStartUtcMs, 23);
		const springEst = computeWeatherBucketFair({
			spec: spring,
			models: [
				buildConstantModel({
					modelId: "gfs_seamless",
					runInitTimeMs: spring.dayStartUtcMs - 6 * HOUR_MS,
					runAvailabilityTimeMs: spring.dayStartUtcMs - 2 * HOUR_MS,
					hourlyTimesMs: springTimes,
					memberPeakC: [7.5],
				}),
			],
			observedHighTenthsC: null,
			latestMetarObsMs: spring.dayStartUtcMs - HOUR_MS,
		});
		expect(springEst?.remainingHourlySteps).toBe(23);

		const fall = parseWeatherBucketMarketSpec({
			resolutionSource: metarUrl("KLGA", "2027-11-08T08:00:00Z"),
			groupItemTitle: "45°F to 46°F",
		}) as WeatherBucketMarketSpec;
		const fallTimes = buildHourlyTimes(fall.dayStartUtcMs, 25);
		const fallEst = computeWeatherBucketFair({
			spec: fall,
			models: [
				buildConstantModel({
					modelId: "gfs_seamless",
					runInitTimeMs: fall.dayStartUtcMs - 6 * HOUR_MS,
					runAvailabilityTimeMs: fall.dayStartUtcMs - 2 * HOUR_MS,
					hourlyTimesMs: fallTimes,
					memberPeakC: [7.5],
				}),
			],
			observedHighTenthsC: null,
			latestMetarObsMs: fall.dayStartUtcMs - HOUR_MS,
		});
		expect(fallEst?.remainingHourlySteps).toBe(25);
	});

	it("handles final-hour sub-hour tail and refuses truncated model horizons or missing completed-day METAR", () => {
		const spec = parseWeatherBucketMarketSpec({
			resolutionSource: milanUrl,
			groupItemTitle: "10°C",
		}) as WeatherBucketMarketSpec;
		const fullTimes = buildHourlyTimes(spec.dayStartUtcMs, 24);
		const fullModel = buildConstantModel({
			modelId: "gfs_seamless",
			runInitTimeMs: spec.dayStartUtcMs,
			runAvailabilityTimeMs: spec.dayStartUtcMs + HOUR_MS,
			hourlyTimesMs: fullTimes,
			memberPeakC: [10.0],
		});

		// Final 30 minutes of the local day: uses single final covering step.
		const tailEst = computeWeatherBucketFair({
			spec,
			models: [fullModel],
			observedHighTenthsC: 90,
			latestMetarObsMs: spec.dayEndUtcMs - 30 * 60_000,
		});
		expect(tailEst).not.toBeNull();
		expect(tailEst?.remainingHourlySteps).toBe(1);

		// Truncated horizon (missing final hour): must return null.
		const truncatedModel = buildConstantModel({
			modelId: "gfs_seamless",
			runInitTimeMs: spec.dayStartUtcMs,
			runAvailabilityTimeMs: spec.dayStartUtcMs + HOUR_MS,
			hourlyTimesMs: buildHourlyTimes(spec.dayStartUtcMs, 22),
			memberPeakC: [10.0],
		});
		expect(
			computeWeatherBucketFair({
				spec,
				models: [truncatedModel],
				observedHighTenthsC: 90,
				latestMetarObsMs: spec.dayStartUtcMs + 10 * HOUR_MS,
			}),
		).toBeNull();

		// Day complete with observedHighTenthsC === null must return null (never pRaw = 0).
		expect(
			computeWeatherBucketFair({
				spec,
				models: [fullModel],
				observedHighTenthsC: null,
				latestMetarObsMs: spec.dayEndUtcMs + 60_000,
			}),
		).toBeNull();

		// Day complete with valid observed high resolves deterministically.
		const doneWin = computeWeatherBucketFair({
			spec,
			models: [fullModel],
			observedHighTenthsC: 102,
			latestMetarObsMs: spec.dayEndUtcMs + 60_000,
		});
		expect(doneWin?.isDayComplete).toBe(true);
		expect(doneWin?.pRaw).toBe(1);
		expect(doneWin?.pStar).toBe(1 - 1e-4);
		expect(doneWin?.sigmaModel).toBe(0.04);
	});

	it("weights models equally regardless of member count and widens sigmaModel on single-model fallback", () => {
		const spec = parseWeatherBucketMarketSpec({
			resolutionSource: milanUrl,
			groupItemTitle: "10°C or higher",
		}) as WeatherBucketMarketSpec;
		const times = buildHourlyTimes(spec.dayStartUtcMs, 24);
		const gfs = buildConstantModel({
			modelId: "gfs_seamless",
			runInitTimeMs: spec.dayStartUtcMs,
			runAvailabilityTimeMs: spec.dayStartUtcMs + 1_000,
			hourlyTimesMs: times,
			memberPeakC: Array.from({ length: 31 }, () => 8.0),
		});
		const ecmwf = buildConstantModel({
			modelId: "ecmwf_ifs025",
			runInitTimeMs: spec.dayStartUtcMs,
			runAvailabilityTimeMs: spec.dayStartUtcMs + 2_000,
			hourlyTimesMs: times,
			memberPeakC: Array.from({ length: 51 }, () => 11.0),
		});
		const gfsOnly = computeWeatherBucketFair({
			spec,
			models: [gfs],
			observedHighTenthsC: null,
			latestMetarObsMs: spec.dayStartUtcMs - HOUR_MS,
		});
		const ecmwfOnly = computeWeatherBucketFair({
			spec,
			models: [ecmwf],
			observedHighTenthsC: null,
			latestMetarObsMs: spec.dayStartUtcMs - HOUR_MS,
		});
		const both = computeWeatherBucketFair({
			spec,
			models: [ecmwf, gfs],
			observedHighTenthsC: null,
			latestMetarObsMs: spec.dayStartUtcMs - HOUR_MS,
		});
		expect(both?.pRaw).toBeCloseTo(
			((gfsOnly?.pRaw ?? 0) + (ecmwfOnly?.pRaw ?? 0)) / 2,
			6,
		);
		expect(both?.sourceId).toBe(
			formatWeatherSourceId(["gfs_seamless", "ecmwf_ifs025"]),
		);
		expect(both?.sourceId).toBe(
			"open_meteo_ensemble:ecmwf_ifs025+gfs_seamless+awc_metar",
		);
		expect(both?.totalMembers).toBe(82);

		// Matching multi-model agreement vs single-model fallback (below 0.60 cap).
		const agreedA = buildConstantModel({
			modelId: "gfs_seamless",
			runInitTimeMs: spec.dayStartUtcMs,
			runAvailabilityTimeMs: spec.dayStartUtcMs + 1_000,
			hourlyTimesMs: times,
			memberPeakC: [9.5],
		});
		const agreedB = buildConstantModel({
			modelId: "ecmwf_ifs025",
			runInitTimeMs: spec.dayStartUtcMs,
			runAvailabilityTimeMs: spec.dayStartUtcMs + 2_000,
			hourlyTimesMs: times,
			memberPeakC: [9.5],
		});
		const multiAgreed = computeWeatherBucketFair({
			spec,
			models: [agreedA, agreedB],
			observedHighTenthsC: null,
			latestMetarObsMs: spec.dayStartUtcMs - HOUR_MS,
			dressingSigmaC: 2.0,
		});
		const singleFallback = computeWeatherBucketFair({
			spec,
			models: [agreedA],
			observedHighTenthsC: null,
			latestMetarObsMs: spec.dayStartUtcMs - HOUR_MS,
			dressingSigmaC: 2.0,
		});
		expect(multiAgreed?.sigmaModel ?? 1).toBeLessThan(0.6);
		expect(singleFallback?.sigmaModel ?? 0).toBeGreaterThan(
			multiAgreed?.sigmaModel ?? 1,
		);
	});

	it("fails closed on empty models, zero valid members, and missing latestMetarObsMs, and honors WALL_CLOCK_OBSERVED_AT", () => {
		const spec = parseWeatherBucketMarketSpec({
			resolutionSource: milanUrl,
			groupItemTitle: "10°C",
		}) as WeatherBucketMarketSpec;
		const times = buildHourlyTimes(spec.dayStartUtcMs, 24);
		const model = buildConstantModel({
			modelId: "gfs_seamless",
			runInitTimeMs: 1_000_000,
			runAvailabilityTimeMs: 2_000_000,
			hourlyTimesMs: times,
			memberPeakC: [10.0],
		});

		expect(
			computeWeatherBucketFair({
				spec,
				models: [],
				observedHighTenthsC: null,
				latestMetarObsMs: spec.dayStartUtcMs,
			}),
		).toBeNull();

		expect(
			computeWeatherBucketFair({
				spec,
				models: [{ ...model, membersC: [times.map(() => null)] }],
				observedHighTenthsC: null,
				latestMetarObsMs: spec.dayStartUtcMs,
			}),
		).toBeNull();

		expect(
			computeWeatherBucketFair({
				spec,
				models: [model],
				observedHighTenthsC: null,
				latestMetarObsMs: null,
			}),
		).toBeNull();

		const oldestAvail = spec.dayStartUtcMs - 4 * HOUR_MS;
		const newerAvail = spec.dayStartUtcMs - 2 * HOUR_MS;
		const metarMs = spec.dayStartUtcMs - 30 * 60_000;
		const est = computeWeatherBucketFair({
			spec,
			models: [
				{ ...model, runAvailabilityTimeMs: oldestAvail },
				{
					...model,
					modelId: "ecmwf_ifs025",
					runAvailabilityTimeMs: newerAvail,
				},
			],
			observedHighTenthsC: null,
			latestMetarObsMs: metarMs,
		});
		expect(est?.observedAtMs).toBe(oldestAvail);

		const olderMetarMs = spec.dayStartUtcMs - 6 * HOUR_MS;
		const estMetarOldest = computeWeatherBucketFair({
			spec,
			models: [
				{ ...model, runAvailabilityTimeMs: oldestAvail },
				{
					...model,
					modelId: "ecmwf_ifs025",
					runAvailabilityTimeMs: newerAvail,
				},
			],
			observedHighTenthsC: null,
			latestMetarObsMs: olderMetarMs,
		});
		expect(estMetarOldest?.observedAtMs).toBe(olderMetarMs);
	});
});
