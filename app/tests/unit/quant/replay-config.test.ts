// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { hashCanonical } from "../../../../app/src/features/algorithms/contract";
import {
	RN1_V2_AT_BB_REFERENCE_CONFIG,
	RN1_V2_REFERENCE_CONFIG,
	RN1_V2_REWARDS_REFERENCE_CONFIG,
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
});
