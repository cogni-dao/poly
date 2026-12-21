// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Links: https://poly.cognidao.org/work/items/task.1791071126,
 *   https://poly.cognidao.org/work/items/task.1791071191,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 */

import { describe, expect, it } from "vitest";
import { hashCanonical, MarketMakerConfigSchema } from "@/features/algorithms";
import {
	getMarketMakerPreset,
	MARKET_MAKER_PRESETS,
	MARKET_MAKER_REFERENCE_CONFIG,
	MARKET_MAKER_REFERENCE_CONFIG_HASH,
	marketMakerPresetDraft,
} from "@/features/algorithms/market-maker";

const BY_ID = Object.fromEntries(
	MARKET_MAKER_PRESETS.map((preset) => [preset.id, preset]),
);

/** Test fixture: the owner supplies risk; no default exists in source. */
const REFERENCE_ASSIGNMENT_GUARD_LIMITS = Object.freeze({
	lossBudgetUsd: 50,
	maxOpenCostUsd: 120,
	nightLossStopUsd: 20,
});

describe("maker preset library (task.1791071126)", () => {
	it("R is production revision 16: its canonical config hash matches", () => {
		const reference = BY_ID.R;
		if (!reference) throw new Error("R missing");
		expect(hashCanonical(MarketMakerConfigSchema.parse(reference.config))).toBe(
			"sha256:2c3423d56f373d8191d70d572832d2cc59ec71429464b7afb944eecf9f701ed2",
		);
		expect(MARKET_MAKER_REFERENCE_CONFIG_HASH).toBe(
			hashCanonical(MarketMakerConfigSchema.parse(reference.config)),
		);
	});

	it("ships the twelve presets with unique names and complete registration text", () => {
		expect(MARKET_MAKER_PRESETS.map((preset) => preset.id)).toEqual([
			"R",
			"I5",
			"U4",
			"H103",
			"F60",
			"S3",
			"V2",
			"L5",
			"T0",
			"T5",
			"Q1",
			"H99",
		]);
		expect(new Set(MARKET_MAKER_PRESETS.map((p) => p.name)).size).toBe(12);
		for (const preset of MARKET_MAKER_PRESETS) {
			expect(preset.hypothesis.length).toBeGreaterThan(10);
			expect(preset.falsifier.length).toBeGreaterThan(10);
			if (preset.id !== "R") {
				expect(preset.falsifier).toBe("net per settled market not above R");
				expect(preset.rule).toBe("net_per_settled_market_not_above_R");
			}
			expect(getMarketMakerPreset(preset.name)).toBe(preset);
		}
	});

	it("every preset config parses with MarketMakerConfigSchema", () => {
		for (const preset of MARKET_MAKER_PRESETS) {
			expect(() => MarketMakerConfigSchema.parse(preset.config)).not.toThrow();
		}
	});

	it("each non-reference preset changes exactly one key, the named one, to the table value", () => {
		const expected: Record<string, [string, number]> = {
			I5: ["inventoryCapShares", 5],
			U4: ["maxUnhedgedCostUsd", 4],
			H103: ["maxHedgePairSum", 1.03],
			F60: ["filledLegPauseMs", 60_000],
			S3: ["minHalfSpreadCents", 3],
			V2: ["velocityPauseCents", 2],
			L5: ["inventoryCapShares", 50],
			T0: ["takerHedgeBandShares", 0],
			T5: ["takerHedgeBandShares", 5],
			Q1: ["requoteTicks", 1],
			H99: ["maxHedgePairSum", 0.99],
		};
		const reference = MARKET_MAKER_REFERENCE_CONFIG as unknown as Record<
			string,
			unknown
		>;
		for (const preset of MARKET_MAKER_PRESETS) {
			if (preset.id === "R") {
				expect(preset.changedKey).toBeNull();
				expect(preset.config).toEqual(MARKET_MAKER_REFERENCE_CONFIG);
				continue;
			}
			const config = preset.config as unknown as Record<string, unknown>;
			const neutral = new Set<string>(preset.neutralKeys ?? []);
			const changed = Object.keys({ ...reference, ...config }).filter(
				(key) => reference[key] !== config[key] && !neutral.has(key),
			);
			const want = expected[preset.id];
			expect(changed).toEqual([want?.[0]]);
			expect(preset.changedKey).toBe(want?.[0]);
			expect(config[want?.[0] as string]).toBe(want?.[1]);
		}
	});

	it("drafts carry market, maxMarkets 1, risk and the full config, with run-time fields as placeholders", () => {
		for (const preset of MARKET_MAKER_PRESETS) {
			const draft = marketMakerPresetDraft(
				preset,
				"g1",
				REFERENCE_ASSIGNMENT_GUARD_LIMITS,
			);
			expect(draft.stopPolicy).toBe("continuous");
			expect(draft.config.maxMarkets).toBe(1);
			expect(draft.config.market.kind).toBe("condition");
			expect(draft.config.risk).toEqual({
				lossBudgetUsd: 50,
				maxOpenCostUsd: 120,
				nightLossStopUsd: 20,
			});
			expect(draft.config.config).toEqual(preset.config);
			expect(draft.alias).toMatch(/^[a-zA-Z0-9_-]{1,32}$/);
			expect(draft.arm).toMatch(/^[a-zA-Z0-9_-]{1,60}$/);
		}
	});

	it("two run tags give distinct experiment ids and aliases that pass the runner checks", () => {
		for (const preset of MARKET_MAKER_PRESETS) {
			const a = marketMakerPresetDraft(
				preset,
				"nba-por-ind",
				REFERENCE_ASSIGNMENT_GUARD_LIMITS,
			);
			const b = marketMakerPresetDraft(
				preset,
				"nba-lal-bos",
				REFERENCE_ASSIGNMENT_GUARD_LIMITS,
			);
			expect(a.experimentId).not.toBe(b.experimentId);
			expect(a.alias).not.toBe(b.alias);
			expect(a.arm).toBe(preset.id);
			expect(a.arm).toBe(b.arm);
			for (const draft of [a, b]) {
				expect(draft.alias).toMatch(/^[a-zA-Z0-9_-]{1,32}$/);
				expect(draft.arm).toMatch(/^[a-zA-Z0-9_-]{1,60}$/);
				expect(draft.experimentId.length).toBeLessThanOrEqual(120);
				expect(draft.experimentId).toBe(
					draft.experimentId.trim().normalize("NFC"),
				);
			}
		}
		expect(() =>
			marketMakerPresetDraft(
				MARKET_MAKER_PRESETS[0]!,
				"bad tag",
				REFERENCE_ASSIGNMENT_GUARD_LIMITS,
			),
		).toThrow();
		expect(() =>
			marketMakerPresetDraft(
				MARKET_MAKER_PRESETS[0]!,
				"x".repeat(21),
				REFERENCE_ASSIGNMENT_GUARD_LIMITS,
			),
		).toThrow();
	});
});
