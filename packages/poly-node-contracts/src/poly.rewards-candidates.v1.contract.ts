// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.rewards-candidates.v1.contract`
 * Purpose: Pure Zod v1 contract for the public MM-A Liquidity Rewards selector
 *   snapshot (`GET /api/v1/public/poly/rewards-candidates`).
 * Scope: Schema definitions and inferred types only. No DB, IO, or auth.
 * Invariants:
 *   - PUBLIC_SAFE: contains only public Polymarket event/market data and
 *     derived selector scoring metrics — never account, wallet, order, or
 *     lineage identifiers.
 *   - UNKNOWN_REFUSES: every excluded pool carries an explicit named reason.
 *   - NOT_A_GUARD_CAP: `scoringSlotCapUsd` is the selector's hypothetical
 *     capital basis for quadratic share math, never a `risk.*` loss/spend cap.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap,
 *   https://poly.cognidao.org/knowledge/polymarket-liquidity-rewards-mm,
 *   work/items/task.1791071197
 * @public
 */

import { z } from "zod";

export const PolyRewardsExclusionReasonSchema = z.enum([
	"sports_excluded",
	"low_daily_rate",
	"min_size_exceeds_cap",
	"mid_out_of_boost_band",
	"spread_exceeds_max_spread",
	"below_payout_floor",
	"jump_toxic",
	"near_expiry",
	"missing_field",
	"secondary_event_market",
	"book_imbalanced",
	"turnover_ev_negative",
	"event_incoherent",
	"ethics_or_dispute_blocked",
]);
export type PolyRewardsExclusionReason = z.infer<
	typeof PolyRewardsExclusionReasonSchema
>;

export const PolyRewardsCandidateCategorySchema = z.enum([
	"weather_daily",
	"macro_politics",
	"culture_tech",
	"crypto",
	"other",
]);
export type PolyRewardsCandidateCategory = z.infer<
	typeof PolyRewardsCandidateCategorySchema
>;

export const PolyRewardsCandidateMetricsSchema = z.object({
	/** Daily USDC.e reward pool allocated to this market. */
	dailyRateUsd: z.number().finite().positive(),
	/** Maximum distance from mid (cents) eligible for quadratic rewards. */
	maxSpreadCents: z.number().finite().positive(),
	/** Minimum resting shares required to score. */
	minSizeShares: z.number().finite().positive(),
	/** Anonymous-L2 aggregate proxy of competing pool score inside `rewardsMaxSpread`. */
	poolScoreProxy: z.number().finite().nonnegative(),
	/** Hypothetical symmetric quote offset from mid (cents), `>= spread/2` and `< maxSpread`. */
	quoteOffsetCents: z.number().finite().nonnegative(),
	/** Hypothetical shares per side funded by `scoringSlotCapUsd`. */
	modeledSharesPerSide: z.number().finite().positive(),
	/** Modeled gross daily reward share (USDC.e/day) before adverse selection. */
	grossDailyRewardUsd: z.number().finite().nonnegative(),
	/** Largest 1-minute absolute price step over the lookback window (cents); null if insufficient points. */
	max1mJumpCents: z.number().finite().nonnegative().nullable(),
	/** Rate of 1-minute steps >= 3¢ per day; null if insufficient points. */
	jumps3cPerDay: z.number().finite().nonnegative().nullable(),
	/** Conservative daily jump adverse-selection cost estimate (USDC.e/day); null if no history. */
	jumpAdverseCostUsd: z.number().finite().nonnegative().nullable(),
	/** Ranking objective: `grossDailyRewardUsd - adverseWeight * (jumpAdverseCostUsd ?? 0)`. */
	netExpectedDailyUsd: z.number().finite(),
	/** Top-of-book bid-ask spread (cents). */
	spreadCents: z.number().finite().nonnegative(),
	/** Hours remaining until event endDate; null when unavailable. */
	hoursToExpiry: z.number().finite().nullable(),
	/** Modeled daily passive turnover adverse-selection + fee cost (`rewards-ranker/v5+`). */
	turnoverAdverseCostUsd: z.number().finite().nonnegative().optional(),
	/** Modeled slot EV after uptime discount and turnover adverse cost (`rewards-ranker/v5+`). */
	evSlotNetDailyUsd: z.number().finite().optional(),
	/** Break-even volume capture percentage (`estRew / unitAdv * 100`, null when `unitAdv === 0`, `rewards-ranker/v5+`). */
	breakEvenCapturePct: z.number().finite().nonnegative().nullable().optional(),
	/** Effective cross-bracket event probability sum (`rewards-ranker/v6+`; null when standalone/unknown). */
	eventProbSum: z.number().finite().nonnegative().nullable().optional(),
});
export type PolyRewardsCandidateMetrics = z.infer<
	typeof PolyRewardsCandidateMetricsSchema
>;

/** Standalone wire schema mirroring the pure 3-axis `MarketProfile` (`market-classifier/v1`). */
export const PolyRewardsMarketProfileSchema = z.object({
	version: z.string().min(1),
	vertical: z.enum([
		"weather",
		"sports",
		"macro_politics",
		"crypto_short",
		"other",
	]),
	structure: z.object({
		payoffKind: z.enum(["binary", "neg_risk_bracket", "unknown"]),
		rewardsEligible: z.boolean().nullable(),
		feeTier: z.enum(["zero", "low", "high", "unknown"]),
	}),
	state: z.object({
		priceBand: z.enum(["core", "shoulder", "extreme", "unknown"]),
		anchor: z.enum([
			"none",
			"kalshi_book",
			"arena_feed",
			"metar_nwp",
			"spot_exchange",
			"unknown",
		]),
		regime: z.enum(["quiet", "chop", "balanced", "jump", "unknown"]),
	}),
});
export type PolyRewardsMarketProfile = z.infer<
	typeof PolyRewardsMarketProfileSchema
>;

export const PolyRewardsCandidateSchema = z.object({
	conditionId: z.string().min(1),
	rank: z.number().int().positive(),
	eventSlug: z.string().min(1),
	marketSlug: z.string().nullable(),
	question: z.string().min(1),
	category: PolyRewardsCandidateCategorySchema,
	polymarketUrl: z.string().url(),
	outcomes: z.tuple([z.string(), z.string()]),
	tokenIds: z.tuple([z.string(), z.string()]),
	mid: z.number().finite().min(0).max(1),
	bestBid: z.number().finite().min(0).max(1),
	bestAsk: z.number().finite().min(0).max(1),
	feesEnabled: z.boolean().nullable(),
	endDateIso: z.string().nullable(),
	resolutionSource: z.string().nullable().optional(),
	groupItemTitle: z.string().nullable().optional(),
	volume24hUsd: z.number().finite().nonnegative().nullable(),
	liquidityUsd: z.number().finite().nonnegative().nullable(),
	metrics: PolyRewardsCandidateMetricsSchema,
	/** Descriptive 3-axis `MarketProfile` (`rewards-ranker/v6+`; omitted on `v1`–`v5`). */
	marketProfile: PolyRewardsMarketProfileSchema.optional(),
});
export type PolyRewardsCandidate = z.infer<typeof PolyRewardsCandidateSchema>;

/**
 * Non-breaking exclusion counts schema (`zod ^4.1.12`): the 10 legacy keys
 * remain required so rolling-deploy SWR payloads stay valid, while
 * `book_imbalanced` (v4+), `turnover_ev_negative` (v5+), `event_incoherent`
 * (v6+), and `ethics_or_dispute_blocked` (v6+) are optional and emitted only
 * when their respective config gates are active.
 */
export const PolyRewardsExclusionCountsSchema = z.object({
	sports_excluded: z.number().int().nonnegative(),
	low_daily_rate: z.number().int().nonnegative(),
	min_size_exceeds_cap: z.number().int().nonnegative(),
	mid_out_of_boost_band: z.number().int().nonnegative(),
	spread_exceeds_max_spread: z.number().int().nonnegative(),
	below_payout_floor: z.number().int().nonnegative(),
	jump_toxic: z.number().int().nonnegative(),
	near_expiry: z.number().int().nonnegative(),
	missing_field: z.number().int().nonnegative(),
	secondary_event_market: z.number().int().nonnegative(),
	book_imbalanced: z.number().int().nonnegative().optional(),
	turnover_ev_negative: z.number().int().nonnegative().optional(),
	event_incoherent: z.number().int().nonnegative().optional(),
	ethics_or_dispute_blocked: z.number().int().nonnegative().optional(),
});

export const PolyRewardsCandidatesStatusSchema = z.enum([
	"ok",
	"warming",
	"degraded",
]);
export type PolyRewardsCandidatesStatus = z.infer<
	typeof PolyRewardsCandidatesStatusSchema
>;

export const PolyRewardsCandidatesResponseSchema = z.object({
	version: z.literal("poly.rewards-candidates.v1"),
	selectorVersion: z.string().min(1),
	asOfMs: z.number().finite(),
	status: PolyRewardsCandidatesStatusSchema,
	staleAfterMs: z.number().int().positive(),
	scoringSlotCapUsd: z.number().finite().positive(),
	universeCounts: z.object({
		scanned: z.number().int().nonnegative(),
		scoredWithBook: z.number().int().nonnegative(),
		eligible: z.number().int().nonnegative(),
		returned: z.number().int().nonnegative(),
		excludedByReason: PolyRewardsExclusionCountsSchema,
	}),
	candidates: z.array(PolyRewardsCandidateSchema),
	warnings: z.array(z.string()),
});
export type PolyRewardsCandidatesResponse = z.infer<
	typeof PolyRewardsCandidatesResponseSchema
>;
