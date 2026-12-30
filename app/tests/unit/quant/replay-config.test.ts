// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { parseWeatherDailyLowMarketSpec } from "../../../../app/src/adapters/server/market-data/metar-weather-parser";
import { hashCanonical } from "../../../../app/src/features/algorithms/contract";
import {
	normalizeAndResolveMetarSelectorVersion,
	POLY_MAKER_REWARDS_CONFIG,
	RN1_V2_AT_BB_REFERENCE_CONFIG,
	RN1_V2_REFERENCE_CONFIG,
	RN1_V2_REWARDS_REFERENCE_CONFIG,
	resolveMetarDailyLowReplayConfig,
	resolveMetarLockReplayConfig,
	resolveReplayConfig,
} from "../../../../scripts/quant/replay-config";

describe("scripts/quant/replay-config (task.1791071368)", () => {
	it("keeps RN1_V2 and RN1_V2_AT_BB reference configs untouched and hash-identical", () => {
		const v2 = resolveReplayConfig("RN1_V2");
		const atBb = resolveReplayConfig("RN1_V2_AT_BB");
		expect(v2.config).toEqual(RN1_V2_REFERENCE_CONFIG);
		expect(v2.hash).toBe(hashCanonical(RN1_V2_REFERENCE_CONFIG));
		expect(atBb.config).toEqual(RN1_V2_AT_BB_REFERENCE_CONFIG);
		expect(atBb.hash).toBe(hashCanonical(RN1_V2_AT_BB_REFERENCE_CONFIG));
		expect("rewardsBand" in v2.config).toBe(false);
		expect("weatherFloor" in v2.config).toBe(false);
	});

	it("resolves RN1_V2_REWARDS preset and shorthands cleanly with schema defaults", () => {
		const preset = resolveReplayConfig("RN1_V2_REWARDS");
		expect(preset.config).toEqual(RN1_V2_REWARDS_REFERENCE_CONFIG);
		expect(preset.config.entryPhase).toBe("always_open_until_expiry");
		expect(preset.config.rewardsBand).toEqual({
			quoteOffsetFraction: 0.35,
			maxQuoteOffsetCents: 1.5,
			staleBookMs: 45_000,
			requoteTicks: 2,
			minHoursToExpiry: 4,
			skewEnabled: true,
		});
		expect(preset.config.weatherFloor).toEqual({ enabled: true });

		const shorthand = resolveReplayConfig(
			"RN1_V2,rewardsBand=default,weatherFloor=false,rewardsBand.requoteTicks=3",
		);
		expect(shorthand.config.rewardsBand).toEqual({
			quoteOffsetFraction: 0.35,
			maxQuoteOffsetCents: 1.5,
			staleBookMs: 45_000,
			requoteTicks: 3,
			minHoursToExpiry: 2,
		});
		expect(shorthand.config.weatherFloor).toEqual({ enabled: false });
	});

	it("supports allowlisted dotted overrides and =unset without mutating frozen presets", () => {
		const before = structuredClone(RN1_V2_REWARDS_REFERENCE_CONFIG);
		const updated = resolveReplayConfig(
			"RN1_V2_REWARDS,rewardsBand.quoteOffsetFraction=0.25,rewardsBand.skewEnabled=unset,weatherFloor.enabled=false",
		);
		expect(updated.config.rewardsBand?.quoteOffsetFraction).toBe(0.25);
		expect("skewEnabled" in (updated.config.rewardsBand ?? {})).toBe(false);
		expect(updated.config.weatherFloor).toEqual({ enabled: false });
		expect(RN1_V2_REWARDS_REFERENCE_CONFIG).toEqual(before);
		expect(RN1_V2_REWARDS_REFERENCE_CONFIG.rewardsBand?.skewEnabled).toBe(true);

		const unsetBand = resolveReplayConfig(
			"RN1_V2_REWARDS,rewardsBand=unset,weatherFloor=unset",
		);
		expect("rewardsBand" in unsetBand.config).toBe(false);
		expect("weatherFloor" in unsetBand.config).toBe(false);
	});

	it("rejects prototype pollution segments, unknown dotted keys, depth > 2, and invalid shorthands", () => {
		for (const badSpec of [
			"RN1_V2_REWARDS,rewardsBand.__proto__=1",
			"RN1_V2_REWARDS,rewardsBand.constructor=1",
			"RN1_V2_REWARDS,rewardsBand.prototype=1",
			"RN1_V2_REWARDS,__proto__.polluted=1",
			"RN1_V2_REWARDS,rewardsBand.unknownKey=1",
			"RN1_V2_REWARDS,weatherFloor.other=true",
			"RN1_V2_REWARDS,rewardsBand.a.b=1",
			"RN1_V2_REWARDS,rewardsBand.=1",
			"RN1_V2_REWARDS,rewardsBand=bogus",
			"RN1_V2_REWARDS,weatherFloor=maybe",
			"RN1_V2,rewardsBand=unset",
			"RN1_V2,rewardsBand.skewEnabled=unset",
		]) {
			expect(() => resolveReplayConfig(badSpec), badSpec).toThrow();
		}
	});

	it("allowlists PR #936 rewardsBand/weatherFloor shield keys with schema validation and immutability (task.1791071401)", () => {
		const before = structuredClone(POLY_MAKER_REWARDS_CONFIG);
		const base = resolveReplayConfig("poly-maker-rewards");
		const updated = resolveReplayConfig(
			"poly-maker-rewards,rewardsBand.dropCancelEager=true,rewardsBand.maxEventSumProb=1.03,weatherFloor.failClosed=true",
		);
		expect(updated.config.rewardsBand?.dropCancelEager).toBe(true);
		expect(updated.config.rewardsBand?.maxEventSumProb).toBe(1.03);
		expect(updated.config.weatherFloor?.failClosed).toBe(true);
		expect(updated.hash).toBe(hashCanonical(updated.config));
		expect(updated.hash).not.toBe(base.hash);
		expect(POLY_MAKER_REWARDS_CONFIG).toEqual(before);

		const explicitFalse = resolveReplayConfig(
			"poly-maker-rewards,rewardsBand.dropCancelEager=false,weatherFloor.failClosed=false",
		);
		expect(explicitFalse.config.rewardsBand?.dropCancelEager).toBe(false);
		expect(explicitFalse.config.weatherFloor?.failClosed).toBe(false);

		const combined = resolveReplayConfig(
			"poly-maker-core,rewardsBand=default,rewardsBand.dropCancelEager=true,rewardsBand.maxEventSumProb=1.05,weatherFloor=true,weatherFloor.failClosed=true",
		);
		expect(combined.config.rewardsBand?.dropCancelEager).toBe(true);
		expect(combined.config.rewardsBand?.maxEventSumProb).toBe(1.05);
		expect(combined.config.weatherFloor).toEqual({
			enabled: true,
			failClosed: true,
		});

		for (const badSpec of [
			"poly-maker-rewards,rewardsBand.dropCancelEager=yes",
			"poly-maker-rewards,rewardsBand.maxEventSumProb=0",
			"poly-maker-rewards,rewardsBand.maxEventSumProb=2.01",
			"poly-maker-rewards,weatherFloor.failClosed=1",
			"poly-maker-core,weatherFloor.failClosed=true",
			"poly-maker-rewards,rewardsBand.dropCancelEager=unset",
			"poly-maker-rewards,weatherFloor.failClosed=unset",
		]) {
			expect(() => resolveReplayConfig(badSpec), badSpec).toThrow();
		}
	});

	it("strips replay-only cryptoFairMode with RIGHT_IDENTITY hash invariance and requires v3", () => {
		const base = resolveReplayConfig("poly-maker-intelligent");
		const bs = resolveReplayConfig(
			"poly-maker-intelligent,cryptoFairMode=bs_iv",
		);
		const ens = resolveReplayConfig(
			"poly-maker-intelligent,cryptoFairMode=rv_svi_total_var_ensemble",
		);
		const off = resolveReplayConfig(
			"poly-maker-intelligent,cryptoFairMode=off",
		);
		expect(base.cryptoFairMode).toBeUndefined();
		expect(bs.cryptoFairMode).toBe("bs_iv");
		expect(ens.cryptoFairMode).toBe("rv_svi_total_var_ensemble");
		expect(off.cryptoFairMode).toBeUndefined();
		expect(bs.hash).toBe(base.hash);
		expect(ens.hash).toBe(base.hash);
		expect(off.hash).toBe(base.hash);
		expect("cryptoFairMode" in ens.config).toBe(false);
		expect("cryptoFairMode" in ens.overrides).toBe(false);

		for (const badSpec of [
			"poly-maker-core,cryptoFairMode=bs_iv",
			"poly-maker-rewards,cryptoFairMode=rv_svi_total_var_ensemble",
			"poly-maker-intelligent,cryptoFairMode=bogus",
			"poly-maker-intelligent,cryptoFairMode=unset",
			"poly-maker-intelligent,cryptoFairMode=true",
		]) {
			expect(() => resolveReplayConfig(badSpec), badSpec).toThrow();
		}
	});

	it("resolves isolated metar-weather-ranker/daily-low and enforces maker_only cross-mode separation (story.5076)", () => {
		expect(normalizeAndResolveMetarSelectorVersion("v1")).toBe(
			"metar-weather-ranker/v1",
		);
		expect(normalizeAndResolveMetarSelectorVersion("daily-low")).toBe(
			"metar-weather-ranker/daily-low",
		);
		expect(
			normalizeAndResolveMetarSelectorVersion("metar-weather-ranker-daily-low"),
		).toBe("metar-weather-ranker/daily-low");
		expect(
			normalizeAndResolveMetarSelectorVersion("metar-weather-ranker/daily-low"),
		).toBe("metar-weather-ranker/daily-low");
		for (const bad of [
			"",
			"__proto__",
			"metar-weather-ranker/bogus",
			"metar-weather-ranker-v99",
		]) {
			expect(() => normalizeAndResolveMetarSelectorVersion(bad), bad).toThrow();
		}

		const dl = resolveMetarDailyLowReplayConfig("DAILY_LOW");
		expect(dl.config.temperatureMode).toBe("daily_low");
		expect(dl.config.executionMode).toBe("maker_only");
		expect(dl.config.sizeShares).toBe(5);
		expect(dl.metarSelector?.versionId).toBe("metar-weather-ranker/daily-low");

		for (const badSpec of [
			"DEFAULT",
			"DAILY_LOW,executionMode=diagnostic_cross",
			"DAILY_LOW,crossSlippageCents=1",
			"DAILY_LOW,postPeakMinLocalHour=14",
			"DAILY_LOW,metarSelector=v1",
		]) {
			expect(
				() => resolveMetarDailyLowReplayConfig(badSpec),
				badSpec,
			).toThrow();
		}

		expect(() =>
			resolveMetarLockReplayConfig("DEFAULT,metarSelector=daily-low"),
		).toThrow();
	});

	it("parses isolated daily_low market specs and rejects daily_high, contradictory, and ambiguous contracts", () => {
		const resolutionSource =
			"https://aviationweather.gov/api/data/metar?ids=LIMC&format=raw&date=2026-12-30&hours=30";
		expect(
			parseWeatherDailyLowMarketSpec({
				resolutionSource,
				eventSlug: "lowest-temperature-in-milan-on-december-30-2026",
				marketSlug: "lowest-temperature-in-milan-on-december-30-2026-1c",
				question: "Will the lowest temperature in Milan be 1°C?",
				groupItemTitle: "1°C",
			}),
		).toMatchObject({
			icao: "LIMC",
			unit: "C",
			bracketMinInclusive: 1,
			bracketMaxInclusive: 1,
		});
		for (const bad of [
			{
				eventSlug: "highest-temperature-in-milan-on-december-30-2026",
				question: "Will the highest temperature in Milan be 6°C?",
				groupItemTitle: "6°C",
			},
			{
				eventSlug: "lowest-temperature-in-milan-on-december-30-2026",
				eventTitle: "Highest temperature in Milan?",
				question: "Will the lowest temperature in Milan be 1°C?",
				groupItemTitle: "1°C",
			},
			{
				eventSlug: "temperature-in-milan-on-december-30-2026",
				question: "Will Milan be 2°C?",
				groupItemTitle: "2°C",
			},
		]) {
			expect(
				parseWeatherDailyLowMarketSpec({ resolutionSource, ...bad }),
			).toBeNull();
		}
	});
});
