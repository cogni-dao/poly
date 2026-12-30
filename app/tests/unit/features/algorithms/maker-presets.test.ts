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
	formatPolyMakerLabel,
	getMarketMakerPreset,
	getPolyMakerProfile,
	MARKET_MAKER_PRESETS,
	MARKET_MAKER_REFERENCE_CONFIG,
	MARKET_MAKER_REFERENCE_CONFIG_HASH,
	marketMakerPresetDraft,
	type POLY_MAKER_DEPRECATED_ALIASES,
	POLY_MAKER_PROFILES,
	POLY_MAKER_SEMVER_PATTERN,
	resolvePolyMakerProfile,
} from "@/features/algorithms/market-maker";
import {
	MARKET_MAKER_PLANNER_DIGEST,
	MARKET_MAKER_REWARDS_PLANNER_DIGEST,
} from "@/features/algorithms/market-maker/runtime/planner-digest";
import { REWARDS_MAKER_PLANNER_DIGEST } from "@/features/algorithms/rewards-maker/runtime/planner-digest";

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

	it("ships explicit semver 1.0.0 on v1 presets and clean poly-maker profiles with read-only aliases (task.1791071398)", () => {
		for (const preset of MARKET_MAKER_PRESETS) {
			expect(preset.semver).toBe("1.0.0");
			expect(preset.semver).toMatch(POLY_MAKER_SEMVER_PATTERN);
		}

		expect(
			POLY_MAKER_PROFILES.map((p) => ({
				id: p.id,
				name: p.name,
				semver: p.semver,
			})),
		).toEqual([
			{ id: "poly-maker-core", name: "poly-maker-core", semver: "0.2.0" },
			{ id: "poly-maker-at-bb", name: "poly-maker-at-bb", semver: "0.2.1" },
			{ id: "poly-maker-rewards", name: "poly-maker-rewards", semver: "0.3.0" },
			{
				id: "poly-maker-intelligent",
				name: "poly-maker-intelligent",
				semver: "0.4.0",
			},
			{
				id: "poly-maker-oscillator-cycle",
				name: "poly-maker-oscillator-cycle",
				semver: "0.5.0",
			},
		]);

		for (const profile of POLY_MAKER_PROFILES) {
			expect(profile.semver).toMatch(POLY_MAKER_SEMVER_PATTERN);
			for (const labelField of [profile.id, profile.name, profile.title]) {
				expect(labelField).not.toMatch(/\bRN1\b/i);
				expect(labelField).not.toMatch(/v?\d+\.\d+/i);
			}
			expect(() => MarketMakerConfigSchema.parse(profile.config)).not.toThrow();
			expect(getPolyMakerProfile(profile.id)).toBe(profile);
			expect(getPolyMakerProfile(profile.name)).toBe(profile);
			expect(resolvePolyMakerProfile(profile.id)).toEqual({
				profile,
				viaDeprecatedAlias: false,
			});
			expect(formatPolyMakerLabel(profile)).toBe(
				`${profile.name}@${profile.semver}`,
			);
			const draft = marketMakerPresetDraft(
				profile,
				"x".repeat(20),
				REFERENCE_ASSIGNMENT_GUARD_LIMITS,
			);
			expect(draft.semver).toBe(profile.semver);
			expect("semver" in draft.config).toBe(false);
			expect("semver" in draft.config.config).toBe(false);
			expect(draft.alias).toMatch(/^[a-zA-Z0-9_-]{1,32}$/);
			expect(draft.arm).toBe(profile.id);
		}

		const aliasEntries: Array<
			[keyof typeof POLY_MAKER_DEPRECATED_ALIASES, string]
		> = [
			["RN1_V2", "poly-maker-core"],
			["RN1_V2_AT_BB", "poly-maker-at-bb"],
			["RN1_V2_REWARDS", "poly-maker-rewards"],
		];
		for (const [legacyAlias, canonicalId] of aliasEntries) {
			expect(getPolyMakerProfile(legacyAlias)).toBeUndefined();
			const resolved = resolvePolyMakerProfile(legacyAlias);
			expect(resolved?.viaDeprecatedAlias).toBe(true);
			expect(resolved?.profile.id).toBe(canonicalId);
		}
		for (const badKey of ["__proto__", "constructor", "toString", "unknown"]) {
			expect(getPolyMakerProfile(badKey)).toBeUndefined();
			expect(resolvePolyMakerProfile(badKey)).toBeUndefined();
		}

		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			"fffc2272a650cf86236268a423902737dba1333d",
		);
		expect(MARKET_MAKER_REWARDS_PLANNER_DIGEST).toBe(
			"853826fa91638f780259428987c0151e03b4f3e0",
		);
		expect(REWARDS_MAKER_PLANNER_DIGEST).toBe(
			"sha256:d5de260a8b320df182f3965d11c6c4470f7f080e71bd33748a408d0d157f94b3",
		);
	});
});
