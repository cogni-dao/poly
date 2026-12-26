// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.volatility.v1.contract`
 * Purpose: Pure Zod v1 contract for the public Maximum Volatility Radar snapshot
 *   (`GET /api/v1/public/poly/volatility`).
 * Scope: Schema definitions and inferred types only. No DB, IO, or auth.
 * Invariants:
 *   - UNKNOWN_IS_NULL: unobserved oscillationBv, reversalRatio, and jumpShare
 *     (warmup or zero realized variance) are `null`, never `0` or `NaN`.
 *   - PUBLIC_SAFE: contains only public Polymarket event/market data and derived
 *     volatility metrics — never account, wallet, order, or lineage identifiers.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071329
 * @public
 */

import { z } from "zod";
import { PredictionVenueQuoteEnvelopeSchema } from "./poly.venue-envelope.v1.contract";

export const PolyVolatilityMarketClassSchema = z.enum([
	"sports_esports",
	"crypto_short",
]);
export type PolyVolatilityMarketClass = z.infer<
	typeof PolyVolatilityMarketClassSchema
>;

export const PolyVolatilityRegimeSchema = z.enum([
	"chop",
	"balanced",
	"jump",
	"quiet",
]);
export type PolyVolatilityRegime = z.infer<typeof PolyVolatilityRegimeSchema>;

export const PolyVolatilityPhaseSchema = z.enum(["live", "climax_hold"]);
export type PolyVolatilityPhase = z.infer<typeof PolyVolatilityPhaseSchema>;

export const PolyVolatilityPointSchema = z.object({
	tsMs: z.number().finite(),
	mid: z.number().finite().min(0).max(1),
});
export type PolyVolatilityPoint = z.infer<typeof PolyVolatilityPointSchema>;

export const PolyVolatilityMetricsSchema = z.object({
	/** Composite volatility ranking score (`cents / sqrt(min)` scaled by oscillation and liquidity). */
	score: z.number().finite().nonnegative(),
	/** Forward-looking binary martingale pressure: `100 * sqrt(p * (1 - p) / tau_eff)` (`cents / sqrt(min)`). */
	impendingGamma: z.number().finite().nonnegative(),
	/** Bipower-variation oscillation rate (`cents / sqrt(min)`); null during warmup (<2 deltas). */
	oscillationBv: z.number().finite().nonnegative().nullable(),
	/** Dimensionless reversal ratio in `[0, 1]` (`0` = monotonic jump, `1` = pure oscillation); null if flat. */
	reversalRatio: z.number().finite().min(0).max(1).nullable(),
	/** Dimensionless jump share `(RV - BV) / RV` in `[0, 1]`; null when `RV === 0` or `<2` deltas. */
	jumpShare: z.number().finite().min(0).max(1).nullable(),
	/** Estimated minutes remaining until resolution (`tau`). */
	estimatedMinutesRemaining: z.number().finite(),
	/** Top-of-book spread in cents; null when unavailable. */
	spreadCents: z.number().finite().nonnegative().nullable(),
	/** Liquidity adjustment factor in `[0.65, 1.0]`. */
	liquidityFactor: z.number().finite().min(0.65).max(1),
	/** Discrete volatility regime derived from `oscillationBv` and `jumpShare`. */
	regime: PolyVolatilityRegimeSchema,
});
export type PolyVolatilityMetrics = z.infer<typeof PolyVolatilityMetricsSchema>;

export const PolyVolatilityMarketSchema = z.object({
	conditionId: z.string().min(1),
	rank: z.number().int().positive(),
	eventSlug: z.string().min(1),
	marketSlug: z.string().nullable(),
	question: z.string().min(1),
	polymarketUrl: z.string().url(),
	polymarketUsUrl: z.string().url().nullable().optional(),
	marketClass: PolyVolatilityMarketClassSchema,
	sportOrAsset: z.string().min(1),
	marketType: z.string().min(1),
	outcomes: z.tuple([z.string(), z.string()]),
	tokenIds: z.tuple([z.string(), z.string()]),
	mid: z.number().finite().min(0).max(1),
	bestBid: z.number().finite().min(0).max(1),
	bestAsk: z.number().finite().min(0).max(1),
	volumeUsd: z.number().finite().nonnegative().nullable(),
	liquidityUsd: z.number().finite().nonnegative().nullable(),
	phase: PolyVolatilityPhaseSchema,
	climaxRemainingSec: z.number().finite().nonnegative().nullable(),
	period: z.string().nullable(),
	clock: z.string().nullable().optional(),
	score: z.string().nullable(),
	endDateIso: z.string().nullable(),
	startedAtIso: z.string().nullable(),
	metrics: PolyVolatilityMetricsSchema,
	series: z.array(PolyVolatilityPointSchema),
	venues: z.array(PredictionVenueQuoteEnvelopeSchema).optional(),
});
export type PolyVolatilityMarket = z.infer<typeof PolyVolatilityMarketSchema>;

export const PolyVolatilityChallengerSchema = z.object({
	conditionId: z.string().min(1),
	leadPct: z.number().finite(),
	heldSeconds: z.number().finite().nonnegative(),
	requiredSeconds: z.number().finite().positive(),
});
export type PolyVolatilityChallenger = z.infer<
	typeof PolyVolatilityChallengerSchema
>;

export const PolyVolatilityUniverseCountsSchema = z.object({
	sportsEsports: z.number().int().nonnegative().nullable(),
	cryptoShort: z.number().int().nonnegative().nullable(),
	eligible: z.number().int().nonnegative().nullable(),
});
export type PolyVolatilityUniverseCounts = z.infer<
	typeof PolyVolatilityUniverseCountsSchema
>;

export const PolyVolatilitySnapshotStatusSchema = z.enum([
	"ok",
	"warming",
	"degraded",
]);
export type PolyVolatilitySnapshotStatus = z.infer<
	typeof PolyVolatilitySnapshotStatusSchema
>;

export const PolyVolatilityAdmissionThresholdsSchema = z.object({
	minLiquidityByClass: z.object({
		sports_esports: z.number().finite().nonnegative(),
		crypto_short: z.number().finite().nonnegative(),
	}),
	minVolumeByClass: z.object({
		sports_esports: z.number().finite().nonnegative(),
		crypto_short: z.number().finite().nonnegative(),
	}),
	maxSpreadCents: z.number().finite().positive(),
	minMid: z.number().finite().min(0).max(1),
	maxMid: z.number().finite().min(0).max(1),
	climaxHoldSec: z.number().finite().nonnegative(),
	dedupeMode: z.enum(["event", "event_and_type"]),
});
export type PolyVolatilityAdmissionThresholds = z.infer<
	typeof PolyVolatilityAdmissionThresholdsSchema
>;

export const PolyVolatilitySnapshotResponseSchema = z.object({
	version: z.literal("poly.volatility.v1"),
	selectorVersion: z.string().min(1),
	asOfMs: z.number().finite(),
	status: PolyVolatilitySnapshotStatusSchema,
	staleAfterMs: z.number().int().positive(),
	heroConditionId: z.string().nullable(),
	challenger: PolyVolatilityChallengerSchema.nullable(),
	markets: z.array(PolyVolatilityMarketSchema),
	universeCounts: PolyVolatilityUniverseCountsSchema,
	admissionThresholds: PolyVolatilityAdmissionThresholdsSchema.optional(),
	warnings: z.array(z.string()),
});
export type PolyVolatilitySnapshotResponse = z.infer<
	typeof PolyVolatilitySnapshotResponseSchema
>;
