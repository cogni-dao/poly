#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/maker-preset-drafts`
 * Purpose: Write one runner draft per maker preset (paper-example.json shape) for
 *   `paper-runner.mjs make-spec`, which pins `version` and `configDigest`.
 * Scope: Offline file writer. Condition, tokens, stopAt and build SHA are CLI args.
 * Usage:
 *   pnpm exec tsx scripts/quant/maker-preset-drafts.ts --out <dir> --condition <id> \
 *     --tokens <tokenA>,<tokenB> --stop-at <ISO within 24h> --run-tag <tag> --build-sha <40-hex> [--profiles] [--only R,I5]
 * Links: https://poly.cognidao.org/work/items/task.1791071126,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	MARKET_MAKER_PRESETS,
	MARKET_MAKER_RUN_TAG_PATTERN,
	type MarketMakerPreset,
	marketMakerPresetDraft,
	POLY_MAKER_DEPRECATED_ALIASES,
	POLY_MAKER_PROFILES,
	type PolyMakerLegacyAlias,
	type PolyMakerProfile,
} from "../../app/src/features/algorithms/market-maker/presets";

function arg(name: string): string {
	const index = process.argv.indexOf(`--${name}`);
	const value = index >= 0 ? process.argv[index + 1] : undefined;
	if (!value || value.startsWith("--"))
		throw new Error(`--${name} is required`);
	return value;
}

const out = arg("out");
const condition = arg("condition");
const tokens = arg("tokens").split(",");
const stopAt = arg("stop-at");
const buildSha = arg("build-sha");
const runTag = arg("run-tag");
// ONE_CAP_LAYER: the draft's risk block is the owner's explicit choice, never a default.
function riskArg(name: string): number {
	const value = Number(arg(name));
	if (!Number.isFinite(value) || value <= 0)
		throw new Error(`--${name} must be a positive number`);
	return value;
}
const risk = {
	lossBudgetUsd: riskArg("loss-budget-usd"),
	maxOpenCostUsd: riskArg("max-open-cost-usd"),
	nightLossStopUsd: riskArg("night-loss-stop-usd"),
};
const useProfiles = process.argv.includes("--profiles");
const only = process.argv.includes("--only") ? arg("only").split(",") : null;
if (tokens.length !== 2 || tokens.some((t) => t === "")) {
	throw new Error("--tokens needs exactly two token ids");
}
const stopMs = Date.parse(stopAt);
if (
	!Number.isFinite(stopMs) ||
	stopMs <= Date.now() ||
	stopMs > Date.now() + 86_400_000
) {
	throw new Error("--stop-at must be within 24 hours from now");
}
if (!/^[a-f0-9]{40}$/.test(buildSha))
	throw new Error("--build-sha must be 40 hex");
if (!MARKET_MAKER_RUN_TAG_PATTERN.test(runTag)) {
	throw new Error("--run-tag must match [a-zA-Z0-9_-]{1,20}");
}
const ALL_CANONICAL: readonly (MarketMakerPreset | PolyMakerProfile)[] = [
	...MARKET_MAKER_PRESETS,
	...POLY_MAKER_PROFILES,
];
for (const id of only ?? []) {
	if (Object.hasOwn(POLY_MAKER_DEPRECATED_ALIASES, id)) {
		const canonical = POLY_MAKER_DEPRECATED_ALIASES[id as PolyMakerLegacyAlias];
		throw new Error(`preset "${id}" is deprecated; use "${canonical}"`);
	}
	if (!ALL_CANONICAL.some((entry) => entry.id === id)) {
		throw new Error(`unknown preset id in --only: ${id}`);
	}
}
const selected: readonly (MarketMakerPreset | PolyMakerProfile)[] = only
	? ALL_CANONICAL.filter((entry) => only.includes(entry.id))
	: useProfiles
		? POLY_MAKER_PROFILES
		: MARKET_MAKER_PRESETS;
mkdirSync(out, { recursive: true });
for (const preset of selected) {
	const draft = marketMakerPresetDraft(preset, runTag, risk);
	const file = path.join(out, `draft-${preset.id.toLowerCase()}.json`);
	writeFileSync(
		file,
		`${JSON.stringify(
			{
				...draft,
				stopAt: new Date(stopAt).toISOString(),
				buildSha,
				tokenIds: tokens,
				config: {
					...draft.config,
					market: { kind: "condition", conditionId: condition },
				},
			},
			null,
			"\t",
		)}\n`,
	);
	console.log(file);
}
