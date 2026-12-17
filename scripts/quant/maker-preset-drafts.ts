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
 *     --tokens <tokenA>,<tokenB> --stop-at <ISO within 24h> --build-sha <40-hex> [--only R,I5]
 * Links: https://poly.cognidao.org/work/items/task.1791071126,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	MARKET_MAKER_PRESETS,
	marketMakerPresetDraft,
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
const only = process.argv.includes("--only") ? arg("only").split(",") : null;
if (tokens.length !== 2 || tokens.some((t) => t === "")) {
	throw new Error("--tokens needs exactly two token ids");
}
if (!Number.isFinite(Date.parse(stopAt))) throw new Error("invalid --stop-at");
mkdirSync(out, { recursive: true });
for (const preset of MARKET_MAKER_PRESETS) {
	if (only && !only.includes(preset.id)) continue;
	const draft = marketMakerPresetDraft(preset);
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
