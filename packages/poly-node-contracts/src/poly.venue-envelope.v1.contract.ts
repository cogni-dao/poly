// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.venue-envelope.v1.contract`
 * Purpose: Pure Zod v1 contract for venue-neutral prediction-market quote
 *   envelopes (`poly.venue-quote.v1`) joining Polymarket and Kalshi quotes on
 *   canonical Polymarket `conditionId`.
 * Scope: Schema definitions and inferred types only. Zero DB, IO, or auth.
 * Invariants:
 *   - UNKNOWN_IS_NULL: unobserved prices, spreads, sizes, volumes, liquidity,
 *     timestamps, and match confidence are `null`, never fabricated zeros.
 *   - PUBLIC_SAFE: public venue market quotes and outbound links only.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/kalshi-market-data-grant,
 *   work/items/story.5066, work/items/task.1791071344
 * @public
 */

import { z } from "zod";

export const PredictionVenueIdSchema = z.enum(["polymarket", "kalshi"]);
export type PredictionVenueId = z.infer<typeof PredictionVenueIdSchema>;

export const VenueQuoteStatusSchema = z.enum([
	"live",
	"stale",
	"unmatched",
	"unavailable",
]);
export type VenueQuoteStatus = z.infer<typeof VenueQuoteStatusSchema>;

export const VenueUnavailabilityReasonSchema = z.enum([
	"credentials_missing",
	"stream_disconnected",
	"no_confident_match",
	"stale_quote",
	"invalid_book",
]);
export type VenueUnavailabilityReason = z.infer<
	typeof VenueUnavailabilityReasonSchema
>;

export const VenueAttributionSchema = z.object({
	label: z.string().min(1),
	url: z.string().url(),
	jurisdictionScope: z.enum(["global", "us", "both"]),
	isExactMarketUrl: z.boolean(),
});
export type VenueAttribution = z.infer<typeof VenueAttributionSchema>;

export const PredictionVenueQuoteEnvelopeSchema = z.object({
	envelopeVersion: z.literal("poly.venue-quote.v1"),
	venue: PredictionVenueIdSchema,
	conditionId: z.string().min(1),
	venueMarketId: z.string().min(1).nullable(),
	status: VenueQuoteStatusSchema,
	outcomes: z.tuple([z.string(), z.string()]),
	mid: z.number().finite().min(0).max(1).nullable(),
	bestBid: z.number().finite().min(0).max(1).nullable(),
	bestAsk: z.number().finite().min(0).max(1).nullable(),
	spreadCents: z.number().finite().nonnegative().nullable(),
	volumeUsd: z.number().finite().nonnegative().nullable(),
	liquidityUsd: z.number().finite().nonnegative().nullable(),
	asOfMs: z.number().finite().nullable(),
	invertedFromVenue: z.boolean(),
	matchConfidence: z.number().finite().min(0).max(1).nullable(),
	matchKey: z.string().min(1).nullable(),
	attribution: VenueAttributionSchema,
	unavailabilityReason: VenueUnavailabilityReasonSchema.nullable(),
});
export type PredictionVenueQuoteEnvelope = z.infer<
	typeof PredictionVenueQuoteEnvelopeSchema
>;

export const PolyVolatilityVenueStreamEventSchema = z.discriminatedUnion(
	"type",
	[
		z.object({
			type: z.literal("snapshot"),
			asOfMs: z.number().finite(),
			envelopes: z.array(PredictionVenueQuoteEnvelopeSchema),
		}),
		z.object({
			type: z.literal("quote"),
			conditionId: z.string().min(1),
			envelope: PredictionVenueQuoteEnvelopeSchema,
		}),
	],
);
export type PolyVolatilityVenueStreamEvent = z.infer<
	typeof PolyVolatilityVenueStreamEventSchema
>;
