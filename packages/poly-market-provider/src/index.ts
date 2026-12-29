// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider`
 * Purpose: Prediction market provider capability — port, domain types, and pure normalizers.
 * Scope: Root barrel exports port interface, Zod schemas, and normalizers. Does not export adapter implementations (use subpath imports).
 * Invariants: PACKAGES_NO_ENV, PACKAGES_NO_LIFECYCLE, PACKAGES_NO_SRC_IMPORTS.
 * Side-effects: none
 * @public
 */

// Market facts (task.1791071064): BookTop from the market-channel stream and
// per-token quoting metadata. Readers live under the polymarket adapter subpath.
export {
	assessBookTopFreshness,
	BOOK_TOP_STALE_AFTER_MS,
	BOOK_TOP_UNAVAILABLE_REASONS,
	type BookLevel,
	type BookSocketLiveness,
	type BookTop,
	type BookTopAvailable,
	type BookTopQuality,
	type BookTopRead,
	type BookTopTrigger,
	type BookTopUnavailable,
	type BookTopUnavailableReason,
} from "./domain/book-top.js";
// Idempotency-key helper (task.0315 CP3.3) — pinned for executor + WS path.
export { clientOrderIdFor } from "./domain/client-order-id.js";
// Order domain (Run phase — added task.0315 Phase 1)
export {
	type BatchOrderTradeFillsResult,
	type CancelOrderOutcome,
	cancelOutcomeFromResponse,
	type Fill,
	FillSchema,
	type FillSource,
	FillSourceSchema,
	type GetOrderResult,
	type LimitPriceTickNormalization,
	normalizeLimitPriceToTick,
	type OrderIntent,
	OrderIntentSchema,
	type OrderReceipt,
	OrderReceiptSchema,
	type OrderSide,
	OrderSideSchema,
	type OrderStatus,
	OrderStatusSchema,
	type OrderTradeFills,
	type OrderTradeFillsQuery,
	type OwnOrderTrade,
	type PaperSimulatorLost,
	type VenueFillRole,
	VenueFillRoleSchema,
} from "./domain/order.js";
export {
	comparePositionIdentity,
	normalizePositionIdentity,
	type PositionIdentity,
	type PositionIdentityInput,
	type PositionMetadataCandidate,
	type PositionRelation,
	positionIdentityKey,
	type ResolvedPositionMetadata,
	selectPositionMetadata,
} from "./domain/position-comparison.js";
// Domain types
export {
	type ListMarketsParams,
	ListMarketsParamsSchema,
	type MarketOutcome,
	MarketOutcomeSchema,
	type MarketProvider,
	MarketProviderSchema,
	type NormalizedMarket,
	NormalizedMarketSchema,
} from "./domain/schemas.js";
// Immutable target-book seam shared by the Data-API provider and allocator.
export type {
	TargetBookConditionV1,
	TargetBookProviderV1,
	TargetBookRefreshFailureReasonV1,
	TargetBookRefreshOptionsV1,
	TargetBookRefreshResultV1,
	TargetBookRefreshStatsV1,
	TargetBookSnapshotV1,
	TargetBookTokenV1,
} from "./domain/target-book.js";
export {
	type PolymarketFeeSchedule,
	TOKEN_METADATA_STALE_AFTER_MS,
	type TokenMetadata,
	type TokenMetadataAvailable,
	type TokenMetadataRead,
	type TokenMetadataUnavailable,
	type TokenMetadataUnavailableReason,
} from "./domain/token-metadata.js";
// Port interface
export {
	BELOW_MARKET_MIN_CODE,
	type MarketConstraintPlacement,
	type MarketConstraints,
	type MarketCredentials,
	type MarketProviderConfig,
	type MarketProviderPort,
	OrderNotSupportedError,
	type TopOfBook,
} from "./port/market-provider.port.js";
// Observability ports — adapters accept these via constructor; no runtime deps.
export {
	createRecordingMetrics,
	type LoggerPort,
	type MetricsPort,
	noopLogger,
	noopMetrics,
	type RecordedCounter,
	type RecordedDuration,
	type RecordedMetric,
	type RecordingMetricsPort,
} from "./port/observability.port.js";
export {
	buildKalshiVenueEnvelope,
	buildKalshiVenueUrl,
	buildPolymarketVenueEnvelope,
	KALSHI_FALLBACK_URL,
	normalizeBinaryBook,
	type VenueQuoteEnvelope,
	type VenueQuoteUpdateListener,
	type VenueStreamAttribution,
	type VenueStreamId,
	type VenueStreamPort,
	type VenueStreamQuoteStatus,
	type VenueStreamState,
	type VenueStreamUnavailabilityReason,
	type VenueTickerUpdate,
} from "./port/venue-stream.port.js";
