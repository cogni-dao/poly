// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/presets`
 * Purpose: The maker algorithm library (task.1791071126, task.1791071191):
 *   twelve named presets of `poly.market-maker.two-sided` on one build. Each
 *   is the production revision-16 reference config plus at most one named
 *   change, with its roadmap row, hypothesis and falsifier fixed before any run.
 * Scope: Pure data. No I/O, no clocks, no runtime imports; outside `planner/`,
 *   so `MARKET_MAKER_PLANNER_DIGEST` is untouched. Selection by name needs no
 *   contract change: account controls already accept a full config.
 * Invariants:
 *   - REFERENCE_IS_PRODUCTION_R16 — `R.config` hashes to
 *     `MARKET_MAKER_REFERENCE_CONFIG_HASH` (asserted in the unit test).
 *   - ONE_CHANGE_EACH — every other preset differs from `R.config` in exactly
 *     the key named by its `changedKey`, apart from `neutralKeys` that are
 *     proven plan-neutral at R (L5: `skewSharesPerTick` 5 equals R's lean).
 *   - HYPOTHESES_ARE_DIRECTIONAL — effects are directional only; twelve trials
 *     on few games cannot prove edge (quant-proof-checklist).
 * Side-effects: none
 * Links: https://poly.cognidao.org/work/items/task.1791071126,
 *   https://poly.cognidao.org/work/items/task.1791071191,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   https://poly.cognidao.org/knowledge/market-maker-pricing-engine,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @public
 */

import type { MarketMakerConfig } from "./planner/plan";

/** Canonical hash of the production revision-16 config (read 2026-12-17 22:52 UTC). */
export const MARKET_MAKER_REFERENCE_CONFIG_HASH =
	"sha256:2c3423d56f373d8191d70d572832d2cc59ec71429464b7afb944eecf9f701ed2";

/** Production revision-16 maker config: the reference every preset varies once. */
export const MARKET_MAKER_REFERENCE_CONFIG: MarketMakerConfig = Object.freeze({
	cancelP95Ms: 93,
	engineVersion: "v1",
	filledLegPauseMs: 30_000,
	firstEntryWindowMs: 30_000,
	inventoryCapShares: 10,
	levels: 1,
	lookaheadMs: 3_600_000,
	marketCapUsd: 60,
	maxFairPrice: 0.8,
	maxHedgePairSum: 1.01,
	maxSpreadCents: 10,
	maxUnhedgedCostUsd: 20,
	minFairPrice: 0.2,
	minHalfSpreadCents: 2,
	observationSlots: 20,
	pairSum: 0.96,
	realizedLegCap: false,
	requoteTicks: 2,
	sizeShares: 5,
	velocityPauseCents: 3,
});

export type MarketMakerPresetId =
	| "R"
	| "I5"
	| "U4"
	| "H103"
	| "F60"
	| "S3"
	| "V2"
	| "L5"
	| "T0"
	| "T5"
	| "Q1"
	| "H99";

/** Which pre-registered rule judges the preset: the Verdict rule of poly-algo-experiments. */
export type MarketMakerPresetRule =
	| "control"
	| "net_per_settled_market_not_above_R";

export interface MarketMakerPreset {
	readonly id: MarketMakerPresetId;
	readonly name: string;
	/** Human sentence of the one change; `null` for the reference. */
	readonly change: string | null;
	/** The single config key that differs from the reference; `null` for R. */
	readonly changedKey: keyof MarketMakerConfig | null;
	/**
	 * Keys that also differ from R but are proven plan-neutral at R's other
	 * values (unit test LEAN_NEUTRAL_AT_R); never verdict-bearing.
	 */
	readonly neutralKeys?: readonly (keyof MarketMakerConfig)[];
	/** Roadmap row it tests (market-making-roadmap P3); `null` for R. */
	readonly roadmapRow: string | null;
	readonly hypothesis: string;
	readonly falsifier: string;
	/** Explanatory only, never verdict-bearing: what to read to understand a result. */
	readonly explanatoryReads: readonly string[];
	readonly rule: MarketMakerPresetRule;
	readonly config: MarketMakerConfig;
}

function variant(
	key: keyof MarketMakerConfig,
	value: number,
): MarketMakerConfig {
	return Object.freeze({ ...MARKET_MAKER_REFERENCE_CONFIG, [key]: value });
}

const RESIDUAL = "residual near settlement";
const FALSIFIER = "net per settled market not above R";

export const MARKET_MAKER_PRESETS: readonly MarketMakerPreset[] = Object.freeze(
	[
		{
			id: "R",
			name: "maker-r-reference-r16",
			change: null,
			changedKey: null,
			roadmapRow: null,
			hypothesis: "Control: production revision 16, no change.",
			falsifier: "None; every other preset is judged against this one.",
			explanatoryReads: [],
			rule: "control",
			config: MARKET_MAKER_REFERENCE_CONFIG,
		},
		{
			id: "I5",
			name: "maker-i5-inventory-cap-5",
			change: "inventoryCapShares 10 -> 5",
			changedKey: "inventoryCapShares",
			roadmapRow: RESIDUAL,
			hypothesis:
				"A lower inventory cap leaves fewer unmatched shares at settlement without removing matched pairs.",
			falsifier: FALSIFIER,
			explanatoryReads: ["unmatched shares"],
			rule: "net_per_settled_market_not_above_R",
			config: variant("inventoryCapShares", 5),
		},
		{
			id: "U4",
			name: "maker-u4-unhedged-cost-4",
			change: "maxUnhedgedCostUsd 20 -> 4",
			changedKey: "maxUnhedgedCostUsd",
			roadmapRow: RESIDUAL,
			hypothesis:
				"A lower unhedged-cost ceiling stops quoting a leg sooner when its partner is missing, so fewer shares stay unmatched.",
			falsifier: FALSIFIER,
			explanatoryReads: ["unmatched shares"],
			rule: "net_per_settled_market_not_above_R",
			config: variant("maxUnhedgedCostUsd", 4),
		},
		{
			id: "H103",
			name: "maker-h103-hedge-pair-sum-103",
			change: "maxHedgePairSum 1.01 -> 1.03",
			changedKey: "maxHedgePairSum",
			roadmapRow: RESIDUAL,
			hypothesis:
				"Accepting a slightly dearer hedge completes more pairs after the first leg fills.",
			falsifier: FALSIFIER,
			explanatoryReads: ["pair completion"],
			rule: "net_per_settled_market_not_above_R",
			config: variant("maxHedgePairSum", 1.03),
		},
		{
			id: "F60",
			name: "maker-f60-filled-leg-pause-60s",
			change: "filledLegPauseMs 30000 -> 60000",
			changedKey: "filledLegPauseMs",
			roadmapRow: RESIDUAL,
			hypothesis:
				"A longer pause after a filled leg avoids re-quoting the same side into a moving market, leaving fewer unmatched shares.",
			falsifier: FALSIFIER,
			explanatoryReads: ["unmatched shares"],
			rule: "net_per_settled_market_not_above_R",
			config: variant("filledLegPauseMs", 60_000),
		},
		{
			id: "S3",
			name: "maker-s3-half-spread-3c",
			change: "minHalfSpreadCents 2 -> 3",
			changedKey: "minHalfSpreadCents",
			roadmapRow: "adverse first-fill markout",
			hypothesis:
				"A wider minimum half spread rests further from fair, so first fills see a better 60 s markout.",
			falsifier: FALSIFIER,
			explanatoryReads: ["60 s mid markout"],
			rule: "net_per_settled_market_not_above_R",
			config: variant("minHalfSpreadCents", 3),
		},
		{
			id: "V2",
			name: "maker-v2-velocity-pause-2c",
			change: "velocityPauseCents 3 -> 2",
			changedKey: "velocityPauseCents",
			roadmapRow: "losses around price jumps",
			hypothesis:
				"A tighter velocity pause stops quoting earlier in a fast move, so jump windows cost less.",
			falsifier: FALSIFIER,
			explanatoryReads: [
				"net on 5 s spans with real mid range of at least 2 cents",
			],
			rule: "net_per_settled_market_not_above_R",
			config: variant("velocityPauseCents", 2),
		},
		{
			id: "L5",
			name: "maker-l5-lean-replaces-cap-50",
			change:
				"inventoryCapShares 10 -> 50 at a fixed lean of 5 shares per tick (skewSharesPerTick 5, neutral at R)",
			changedKey: "inventoryCapShares",
			neutralKeys: ["skewSharesPerTick"],
			roadmapRow: RESIDUAL,
			hypothesis:
				"R stops earning pair income once 10 shares are unmatched; a continuous lean keeps two-sided flow without raising residual loss at settlement.",
			falsifier: FALSIFIER,
			explanatoryReads: [
				"unmatched settlement loss",
				"max unmatched shares per market",
				"decisions quoting the heavy leg at unmatched >= 10",
			],
			rule: "net_per_settled_market_not_above_R",
			config: Object.freeze({
				...MARKET_MAKER_REFERENCE_CONFIG,
				skewSharesPerTick: 5,
				inventoryCapShares: 50,
			}),
		},
		{
			id: "T0",
			name: "maker-t0-take-band-0",
			change: "takerHedgeBandShares absent -> 0",
			changedKey: "takerHedgeBandShares",
			roadmapRow: RESIDUAL,
			hypothesis:
				"Buying the light leg as taker whenever 5 or more shares are unmatched cuts settlement residual by more than the taker fee and crossed spread cost (task.1791071183).",
			falsifier: FALSIFIER,
			explanatoryReads: [
				"takes per market",
				"unmatched shares at settlement",
				"pair cost",
				"take fees",
			],
			rule: "net_per_settled_market_not_above_R",
			config: variant("takerHedgeBandShares", 0),
		},
		{
			id: "T5",
			name: "maker-t5-take-band-5",
			change: "takerHedgeBandShares absent -> 5",
			changedKey: "takerHedgeBandShares",
			roadmapRow: RESIDUAL,
			hypothesis:
				"Buying the light leg as taker only at the inventory cap (10 unmatched, down to 5) cuts settlement residual by more than the taker cost (task.1791071183).",
			falsifier: FALSIFIER,
			explanatoryReads: [
				"takes per market",
				"unmatched shares at settlement",
				"pair cost",
				"take fees",
			],
			rule: "net_per_settled_market_not_above_R",
			config: variant("takerHedgeBandShares", 5),
		},
		{
			id: "Q1",
			name: "maker-q1-requote-ticks-1",
			change: "requoteTicks 2 -> 1",
			changedKey: "requoteTicks",
			roadmapRow: "adverse first-fill markout",
			hypothesis:
				"R holds a resting bid through a one-tick fair move; re-pricing after one tick leaves fewer stale bids to be hit, so net per settled market rises, with more cancels and possibly fewer fills (task.1791071191).",
			falsifier: FALSIFIER,
			explanatoryReads: [
				"60 s mid markout",
				"fills per market",
				"cancels per market",
			],
			rule: "net_per_settled_market_not_above_R",
			config: variant("requoteTicks", 1),
		},
		{
			id: "H99",
			name: "maker-h99-hedge-pair-sum-99",
			change: "maxHedgePairSum 1.01 -> 0.99",
			changedKey: "maxHedgePairSum",
			roadmapRow: RESIDUAL,
			hypothesis:
				"Capping each hedge bid so its pair cost against held shares stays at or under 0.99 gives up pairs at 0.99 to 1.01, and wins if the pairs bought above 1.00 lose more than the pairs at 0.99 to 1.00 earn plus the extra unmatched inventory costs (task.1791071191).",
			falsifier: FALSIFIER,
			explanatoryReads: [
				"pair cost",
				"share of pairs above 1.00",
				"unmatched shares at settlement",
			],
			rule: "net_per_settled_market_not_above_R",
			config: variant("maxHedgePairSum", 0.99),
		},
	] satisfies readonly MarketMakerPreset[],
);

/** Look a preset up by id or name. */
export function getMarketMakerPreset(
	idOrName: string,
): MarketMakerPreset | undefined {
	return MARKET_MAKER_PRESETS.find(
		(preset) => preset.id === idOrName || preset.name === idOrName,
	);
}

/**
 * One run (one game) per tag. Keeps `experimentId` (<= 120) and alias (<= 32,
 * runner pattern `[a-zA-Z0-9_-]{1,32}`) valid for every preset; `arm` is the
 * preset id so results compare across games.
 */
export const MARKET_MAKER_RUN_TAG_PATTERN = /^[a-zA-Z0-9_-]{1,20}$/;

/**
 * Draft for the venue owner's `paper-runner.mjs make-spec` (run-time fields left as placeholders).
 * `risk` is the assignment guard's limits (story.5046): the caller supplies them, because
 * guards are owned outside the algorithm.
 */
export function marketMakerPresetDraft<TRisk extends object>(
	preset: MarketMakerPreset,
	runTag: string,
	risk: TRisk,
) {
	if (!MARKET_MAKER_RUN_TAG_PATTERN.test(runTag)) {
		throw new Error("run tag must match [a-zA-Z0-9_-]{1,20}");
	}
	return {
		alias: `${runTag}-${preset.id.toLowerCase()}`,
		experimentId: `maker-preset-${runTag}`,
		arm: preset.id,
		stopPolicy: "continuous" as const,
		stopAt: "STOP_AT_WITHIN_24H_ISO",
		buildSha: "REVIEWED_BUILD_SHA",
		tokenIds: ["TOKEN_ID_A", "TOKEN_ID_B"],
		config: {
			market: { kind: "condition" as const, conditionId: "CONDITION_ID" },
			maxMarkets: 1,
			config: { ...preset.config },
			risk: { ...risk },
		},
	};
}
