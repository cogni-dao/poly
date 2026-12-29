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

import type { MarketMakerEntryConfig } from "./entry-config";
import type { MarketMakerConfig } from "./planner/plan";
import type { RegimeBandConfig } from "./regime-band-maker";
import type { MarketMakerRewardsConfig } from "./rewards-overlay";
import type { MarketMakerV3Config } from "./v3-intelligent";

/** Explicit semver pattern for the profile-catalog label namespace (no version baked into ids/names/titles). */
export const POLY_MAKER_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;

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
	/** Explicit profile-catalog semver separated from `id`/`name`; never replaces `algorithm_version_id` or planner digest. */
	readonly semver: string;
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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
			semver: "1.0.0",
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

/** Combined entry + optional rewards overlay + v3 + regime-band config type for `poly-maker` profiles. */
export type PolyMakerProfileConfig = Omit<
	MarketMakerEntryConfig,
	"engineVersion"
> &
	Pick<MarketMakerRewardsConfig, "rewardsBand" | "weatherFloor"> &
	Pick<
		MarketMakerV3Config,
		| "engineVersion"
		| "gamma"
		| "skewMaxLogit"
		| "maxFeedAgeMs"
		| "queueCostCents"
		| "adverseFreezeCents"
		| "sellUnwindEnabled"
	> &
	Omit<RegimeBandConfig, keyof MarketMakerConfig>;

/**
 * Production `engineVersion: "v2"` baseline (`MARKET_MAKER_PLANNER_DIGEST`).
 * Exact hash-identical replacement for deprecated `RN1_V2` replay alias.
 */
export const POLY_MAKER_CORE_CONFIG: PolyMakerProfileConfig = Object.freeze({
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

/**
 * `at_bb` variant of `POLY_MAKER_CORE_CONFIG` (`MARKET_MAKER_PLANNER_DIGEST`):
 * omits `minHalfSpreadCents` so `pairSum: 0.99` yields `halfSpreadTicks = 0.5`.
 * Exact hash-identical replacement for deprecated `RN1_V2_AT_BB` replay alias.
 */
export const POLY_MAKER_AT_BB_CONFIG: PolyMakerProfileConfig = Object.freeze({
	engineVersion: "v2",
	entryPhase: "live",
	firstEntryWindowMs: 30_000,
	hedgeCapBasis: "unmatched",
	inventoryCapShares: 5,
	levels: 1,
	lookaheadMs: 3_600_000,
	marketCapUsd: 60,
	maxFairPrice: 0.8,
	maxHedgePairSum: 0.99,
	maxSpreadCents: 10,
	maxUnhedgedCostUsd: 20,
	minFairPrice: 0.2,
	observationSlots: 20,
	pairSum: 0.99,
	realizedLegCap: false,
	sizeShares: 5,
});

/**
 * Converged Weather/Rewards profile (`MARKET_MAKER_REWARDS_PLANNER_DIGEST`):
 * enables opt-in `rewardsBand` and `weatherFloor` on `poly.market-maker.two-sided`.
 * Exact hash-identical replacement for deprecated `RN1_V2_REWARDS` replay alias.
 */
export const POLY_MAKER_REWARDS_CONFIG: PolyMakerProfileConfig = Object.freeze({
	engineVersion: "v2",
	entryPhase: "always_open_until_expiry",
	firstEntryWindowMs: 30_000,
	hedgeCapBasis: "unmatched",
	inventoryCapShares: 20,
	levels: 1,
	lookaheadMs: 3_600_000,
	marketCapUsd: 40,
	maxFairPrice: 0.73,
	maxHedgePairSum: 0.98,
	maxSpreadCents: 10,
	maxUnhedgedCostUsd: 20,
	minFairPrice: 0.27,
	minHalfSpreadCents: 1,
	observationSlots: 20,
	pairSum: 0.98,
	realizedLegCap: false,
	rewardsBand: Object.freeze({
		quoteOffsetFraction: 0.35,
		maxQuoteOffsetCents: 1.5,
		staleBookMs: 45_000,
		requoteTicks: 2,
		minHoursToExpiry: 4,
		skewEnabled: true,
	}),
	sizeShares: 20,
	weatherFloor: Object.freeze({
		enabled: true,
	}),
});

/**
 * Opt-in `engineVersion: "v3"` intelligent continuous MM profile
 * (`MARKET_MAKER_V3_PLANNER_DIGEST`). Keeps `sellUnwindEnabled: false` and
 * `adverseFreezeCents: 0` so it parses and runs safely on BUY-only runtimes.
 */
export const POLY_MAKER_INTELLIGENT_CONFIG: PolyMakerProfileConfig =
	Object.freeze({
		engineVersion: "v3",
		entryPhase: "live",
		firstEntryWindowMs: 30_000,
		hedgeCapBasis: "unmatched",
		inventoryCapShares: 15,
		levels: 1,
		lookaheadMs: 3_600_000,
		marketCapUsd: 60,
		maxFairPrice: 0.9,
		maxHedgePairSum: 0.98,
		maxSpreadCents: 10,
		maxUnhedgedCostUsd: 20,
		minFairPrice: 0.1,
		minHalfSpreadCents: 1,
		observationSlots: 20,
		pairSum: 0.98,
		realizedLegCap: false,
		sizeShares: 5,
		gamma: 0.5,
		skewMaxLogit: 0.45,
		maxFeedAgeMs: 1_000,
		queueCostCents: 0,
		adverseFreezeCents: 0,
		sellUnwindEnabled: false,
	});

/**
 * Standalone opt-in Layer 3 logit-space regime-adaptive controller profile
 * (`plannerEngine: "regime_band"`, `spike.5039`). Consumes Layer 1 calibrated
 * `p_hat` (`spike.5025`) or explicit Lane A subsidy, plus Layer 2 causal regime
 * (`spike.5041`), with Logit-AS quoting, pin-gamma scaling, queue-value hold,
 * and bounded overshoot stepping.
 */
export const POLY_MAKER_REGIME_BAND_CONFIG: PolyMakerProfileConfig =
	Object.freeze({
		engineVersion: "v2",
		plannerEngine: "regime_band",
		entryPhase: "live",
		firstEntryWindowMs: 30_000,
		hedgeCapBasis: "unmatched",
		inventoryCapShares: 25,
		levels: 1,
		lookaheadMs: 3_600_000,
		marketCapUsd: 60,
		maxFairPrice: 0.85,
		maxHedgePairSum: 0.99,
		maxSpreadCents: 10,
		maxUnhedgedCostUsd: 30,
		minFairPrice: 0.15,
		observationSlots: 20,
		pairSum: 0.99,
		realizedLegCap: false,
		sizeShares: 5,
		anchorMaxAgeMs: 5_000,
		minAnchorConfidence: 0.5,
		minSigmaLogit: 0.08,
		riskAversionGamma: 0.5,
		baseHalfSpreadLogit: 0.04,
		edgeScaleSigma: 0.5,
		chopLadderEnabled: true,
		reboundSellEdgeCents: 2,
		overshootEntryEdgeCents: 3,
		maxNoiseVelDivCentsPerSec: 0.8,
		shockVelocityCentsPerSec: 2.0,
		shockFreezeProb: 0.65,
		minReversionScore: 0.45,
		maxSteps: 2,
		stepSpacingCents: 3,
		stepSizeMult: 1.5,
		pinGammaCapScale: 0.4,
		terminalTauCutoff: 0.33,
		maxEventProbSum: 1.03,
		queueHoldMinEdgeCents: 0.5,
		takeProfitCents: 2,
		maxMergePairSum: 0.99,
		maxScratchPairSum: 1.02,
		maxMarketLossUsd: 12,
		expectedDurationMin: 135,
	});

export type PolyMakerProfileId =
	| "poly-maker-core"
	| "poly-maker-at-bb"
	| "poly-maker-rewards"
	| "poly-maker-intelligent"
	| "poly-maker-regime-band";

export type PolyMakerLegacyAlias = "RN1_V2" | "RN1_V2_AT_BB" | "RN1_V2_REWARDS";

export interface PolyMakerProfile {
	readonly id: PolyMakerProfileId;
	readonly name: PolyMakerProfileId;
	/** Clean human title with zero version baked in. */
	readonly title: string;
	/** Explicit profile-catalog semver separated from `id`, `name`, and `title`. */
	readonly semver: string;
	/** Short alias suffix keeping `paper-runner` aliases `<= 32` chars for any 1..20-char `runTag`. */
	readonly aliasSuffix: string;
	/** Read-only legacy aliases accepted strictly in replay/config parsers (`ABSENT_IS_OLD`). */
	readonly deprecatedAliases: readonly PolyMakerLegacyAlias[];
	readonly description: string;
	readonly config: PolyMakerProfileConfig;
}

export const POLY_MAKER_PROFILES: readonly PolyMakerProfile[] = Object.freeze([
	{
		id: "poly-maker-core",
		name: "poly-maker-core",
		title: "Poly Maker Core",
		semver: "0.2.0",
		aliasSuffix: "core",
		deprecatedAliases: Object.freeze(["RN1_V2"] as const),
		description:
			"Symmetric v2 floor-quote profile with unmatched FIFO hedge cap and 1c minimum half-spread.",
		config: POLY_MAKER_CORE_CONFIG,
	},
	{
		id: "poly-maker-at-bb",
		name: "poly-maker-at-bb",
		title: "Poly Maker At Best Bid",
		semver: "0.2.1",
		aliasSuffix: "at-bb",
		deprecatedAliases: Object.freeze(["RN1_V2_AT_BB"] as const),
		description:
			"Symmetric v2 profile omitting minHalfSpreadCents with pairSum 0.99 to quote at best bid on 1c books.",
		config: POLY_MAKER_AT_BB_CONFIG,
	},
	{
		id: "poly-maker-rewards",
		name: "poly-maker-rewards",
		title: "Poly Maker Rewards",
		semver: "0.3.0",
		aliasSuffix: "rewards",
		deprecatedAliases: Object.freeze(["RN1_V2_REWARDS"] as const),
		description:
			"Converged v2 Liquidity Rewards profile with always_open_until_expiry, rewardsBand, and weatherFloor.",
		config: POLY_MAKER_REWARDS_CONFIG,
	},
	{
		id: "poly-maker-intelligent",
		name: "poly-maker-intelligent",
		title: "Poly Maker Intelligent",
		semver: "0.4.0",
		aliasSuffix: "intel",
		deprecatedAliases: Object.freeze([] as const),
		description:
			"Opt-in v3 external-fair logit-AS maker profile with queue-value jump defense (sellUnwindEnabled false).",
		config: POLY_MAKER_INTELLIGENT_CONFIG,
	},
	{
		id: "poly-maker-regime-band",
		name: "poly-maker-regime-band",
		title: "Poly Maker Regime Band",
		semver: "0.2.0",
		aliasSuffix: "reg-band",
		deprecatedAliases: Object.freeze([] as const),
		description:
			"Standalone Layer 3 logit-space regime-adaptive controller consuming Layer 1 p_hat and Layer 2 causal regime with queue-value hold and pin-gamma scaling.",
		config: POLY_MAKER_REGIME_BAND_CONFIG,
	},
] satisfies readonly PolyMakerProfile[]);

/** Deprecated read-only legacy alias map (`Object.hasOwn` lookup only). */
export const POLY_MAKER_DEPRECATED_ALIASES: Readonly<
	Record<PolyMakerLegacyAlias, PolyMakerProfileId>
> = Object.freeze({
	RN1_V2: "poly-maker-core",
	RN1_V2_AT_BB: "poly-maker-at-bb",
	RN1_V2_REWARDS: "poly-maker-rewards",
});

/** Canonical-only profile lookup; rejects deprecated `RN1_*` aliases and prototype keys. */
export function getPolyMakerProfile(
	idOrName: string,
): PolyMakerProfile | undefined {
	return POLY_MAKER_PROFILES.find(
		(profile) => profile.id === idOrName || profile.name === idOrName,
	);
}

/**
 * Read-only config/replay resolver supporting canonical `poly-maker-*` ids
 * plus deprecated `RN1_V2*` aliases (`ABSENT_IS_OLD`). Fails closed on unknown
 * and prototype keys.
 */
export function resolvePolyMakerProfile(idOrAlias: string):
	| {
			readonly profile: PolyMakerProfile;
			readonly viaDeprecatedAlias: boolean;
	  }
	| undefined {
	const canonical = getPolyMakerProfile(idOrAlias);
	if (canonical) {
		return { profile: canonical, viaDeprecatedAlias: false };
	}
	if (Object.hasOwn(POLY_MAKER_DEPRECATED_ALIASES, idOrAlias)) {
		const targetId =
			POLY_MAKER_DEPRECATED_ALIASES[idOrAlias as PolyMakerLegacyAlias];
		const profile = getPolyMakerProfile(targetId);
		if (profile) {
			return { profile, viaDeprecatedAlias: true };
		}
	}
	return undefined;
}

/** Display label combining separate `name` and `semver` fields (`<name>@<semver>`). */
export function formatPolyMakerLabel(
	profile: Pick<PolyMakerProfile, "name" | "semver">,
): string {
	return `${profile.name}@${profile.semver}`;
}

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
 * guards are owned outside the algorithm. Top-level `semver` stays outside `config` so
 * `configDigest` remains invariant.
 */
export function marketMakerPresetDraft<TRisk extends object>(
	preset: MarketMakerPreset | PolyMakerProfile,
	runTag: string,
	risk: TRisk,
) {
	if (!MARKET_MAKER_RUN_TAG_PATTERN.test(runTag)) {
		throw new Error("run tag must match [a-zA-Z0-9_-]{1,20}");
	}
	const aliasSuffix =
		"aliasSuffix" in preset ? preset.aliasSuffix : preset.id.toLowerCase();
	return {
		alias: `${runTag}-${aliasSuffix}`,
		experimentId: `maker-preset-${runTag}`,
		arm: preset.id,
		semver: preset.semver,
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
