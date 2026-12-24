// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Shared replay configuration resolver (task.1791071299).
 *
 * Keeps `app/src/features/algorithms/market-maker/presets.ts` (all `v1` frozen
 * presets, including `"V2"` = `velocityPauseCents: 2`) and
 * `MARKET_MAKER_PLANNER_DIGEST` untouched while allowing `catalog-replay.ts`
 * and `planner-replay.ts` to resolve non-colliding `"RN1_V2"` specs cleanly.
 */

import { hashCanonical } from "../../app/src/features/algorithms/contract";
import { MarketMakerConfigSchema } from "../../app/src/features/algorithms/market-maker/definition";
import type { MarketMakerEntryConfig } from "../../app/src/features/algorithms/market-maker/entry-config";
import type { MarketMakerConfig } from "../../app/src/features/algorithms/market-maker/planner/plan";
import { getMarketMakerPreset } from "../../app/src/features/algorithms/market-maker/presets";
import { parseConfigSpec } from "./planner-replay-lib";

/**
 * Production `engineVersion: "v2"` baseline (matches candidate/prod `v2`
 * config with zero purged `v1` keys). Typed as `MarketMakerEntryConfig`
 * because `entryPhase` is lane-only and intentionally omitted from
 * `MarketMakerConfig`.
 */
export const RN1_V2_REFERENCE_CONFIG: MarketMakerEntryConfig = Object.freeze({
	engineVersion: "v2",
	entryPhase: "live",
	firstEntryWindowMs: 30_000,
	hedgeCapBasis: "unmatched",
	inventoryCapShares: 5,
	levels: 1,
	lookaheadMs: 3_600_000,
	marketCapUsd: 60,
	maxFairPrice: 0.8,
	maxHedgePairSum: 0.98,
	maxSpreadCents: 10,
	maxUnhedgedCostUsd: 20,
	minFairPrice: 0.2,
	minHalfSpreadCents: 1,
	observationSlots: 20,
	pairSum: 0.98,
	realizedLegCap: false,
	sizeShares: 5,
});

export interface ResolvedReplayConfig {
	readonly config: MarketMakerConfig;
	readonly hash: string;
	readonly overrides: Record<string, number | boolean | string>;
}

/** Resolve `"RN1_V2[,k=v...]"` or any frozen `presets.ts` id/name + overrides. */
export function resolveReplayConfig(spec: string): ResolvedReplayConfig {
	const { presetId, overrides } = parseConfigSpec(spec);
	const base =
		presetId === "RN1_V2"
			? RN1_V2_REFERENCE_CONFIG
			: getMarketMakerPreset(presetId)?.config;
	if (!base) {
		throw new Error(
			`no preset "${presetId}" in market-maker/presets.ts or RN1_V2`,
		);
	}
	const parsed = MarketMakerConfigSchema.parse({
		...base,
		...overrides,
	});
	return {
		config: parsed as MarketMakerConfig,
		hash: hashCanonical(parsed),
		overrides,
	};
}
