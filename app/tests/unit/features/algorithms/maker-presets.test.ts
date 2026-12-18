// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Links: https://poly.cognidao.org/work/items/task.1791071126,
 *   https://poly.cognidao.org/work/items/task.1791071145,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hashCanonical, MarketMakerConfigSchema } from "@/features/algorithms";
import {
	getMarketMakerPreset,
	MARKET_MAKER_PRESETS,
	MARKET_MAKER_REFERENCE_CONFIG,
	MARKET_MAKER_REFERENCE_CONFIG_HASH,
	marketMakerPresetDraft,
} from "@/features/algorithms/market-maker";

/** Canonical hash of E0 (R with `engineVersion` v0), pinned like R's. */
const E0_CONFIG_HASH = "sha256:00a7653e29589d754f8fc68da5ff26979d4f37cdabeb2b65b3b1b35b56216e09";

const BY_ID = Object.fromEntries(
	MARKET_MAKER_PRESETS.map((preset) => [preset.id, preset]),
);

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

	it("ships the eight presets with unique names and complete registration text", () => {
		expect(MARKET_MAKER_PRESETS.map((preset) => preset.id)).toEqual([
			"R",
			"I5",
			"U4",
			"H103",
			"F60",
			"S3",
			"V2",
			"E0",
		]);
		expect(new Set(MARKET_MAKER_PRESETS.map((p) => p.name)).size).toBe(8);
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
		const expected: Record<string, [string, number | string]> = {
			I5: ["inventoryCapShares", 5],
			U4: ["maxUnhedgedCostUsd", 4],
			H103: ["maxHedgePairSum", 1.03],
			F60: ["filledLegPauseMs", 60_000],
			S3: ["minHalfSpreadCents", 3],
			V2: ["velocityPauseCents", 2],
			E0: ["engineVersion", "v0"],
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
			const changed = Object.keys({ ...reference, ...config }).filter(
				(key) => reference[key] !== config[key],
			);
			const want = expected[preset.id];
			expect(changed).toEqual([want?.[0]]);
			expect(preset.changedKey).toBe(want?.[0]);
			expect(config[want?.[0] as string]).toBe(want?.[1]);
		}
	});

	it("drafts carry market, maxMarkets 1, risk and the full config, with run-time fields as placeholders", () => {
		for (const preset of MARKET_MAKER_PRESETS) {
			const draft = marketMakerPresetDraft(preset, "g1");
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
			const a = marketMakerPresetDraft(preset, "nba-por-ind");
			const b = marketMakerPresetDraft(preset, "nba-lal-bos");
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
			marketMakerPresetDraft(MARKET_MAKER_PRESETS[0]!, "bad tag"),
		).toThrow();
		expect(() =>
			marketMakerPresetDraft(MARKET_MAKER_PRESETS[0]!, "x".repeat(21)),
		).toThrow();
	});

	it("E0 is R on rules version 0: one key changed and its config hash pinned (task.1791071145)", () => {
		const e0 = getMarketMakerPreset("E0");
		if (!e0) throw new Error("E0 missing");
		expect(getMarketMakerPreset("maker-e0-engine-v0")).toBe(e0);
		expect(e0.changedKey).toBe("engineVersion");
		expect(e0.roadmapRow).toBe("v1 calibration");
		expect(e0.explanatoryReads).toEqual(["refusals by reason", "filled orders"]);
		expect(e0.hypothesis).toContain("R is judged against E0");
		const parsed = MarketMakerConfigSchema.parse(e0.config);
		expect(parsed.engineVersion).toBe("v0");
		expect(e0.config).toEqual({
			...MARKET_MAKER_REFERENCE_CONFIG,
			engineVersion: "v0",
		});
		expect(hashCanonical(parsed)).toBe(E0_CONFIG_HASH);
		expect(hashCanonical(parsed)).not.toBe(MARKET_MAKER_REFERENCE_CONFIG_HASH);
	});

	it("the draft emitter accepts --only E0 and writes only the E0 draft", async () => {
		const out = mkdtempSync(path.join(tmpdir(), "maker-preset-drafts-"));
		const argv = process.argv;
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			process.argv = [
				argv[0] ?? "node",
				"maker-preset-drafts.ts",
				"--out",
				out,
				"--condition",
				"0xcondition",
				"--tokens",
				"1,2",
				"--stop-at",
				new Date(Date.now() + 3_600_000).toISOString(),
				"--run-tag",
				"g1",
				"--build-sha",
				"a".repeat(40),
				"--only",
				"E0",
			];
			await import("../../../../../scripts/quant/maker-preset-drafts");
			expect(existsSync(path.join(out, "draft-r.json"))).toBe(false);
			const draft = JSON.parse(
				readFileSync(path.join(out, "draft-e0.json"), "utf8"),
			);
			expect(draft.arm).toBe("E0");
			expect(draft.config.config.engineVersion).toBe("v0");
		} finally {
			process.argv = argv;
			log.mockRestore();
			rmSync(out, { recursive: true, force: true });
		}
	});
});
