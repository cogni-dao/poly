// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket`
 * Purpose: Barrel export for the Polymarket adapter, config type, and raw market schema.
 * Scope: Re-exports only. Does not contain runtime logic.
 * Invariants: PACKAGES_NO_ENV.
 * Side-effects: none
 * @public
 */

export {
  createPolymarketActivitySource,
  type NextFillsResult,
  POLYMARKET_ACTIVITY_SOURCE_METRICS,
  type PolymarketActivitySourceDeps,
  type WalletActivitySource,
} from "./polymarket.activity-source.js";
export {
  PolymarketAdapter,
  type PolymarketAdapterConfig,
} from "./polymarket.adapter.js";
export {
  type ClobFailureDetails,
  ClobRejectionError,
  FillAccountingPendingError,
  classifyClientError,
  classifyClobFailure,
  coerceNegRiskApiValue,
  extractClobPlacedOrderId,
  installClobSdkDiagnosticSuppression,
  mapOpenOrderToReceipt,
  mapOrderResponseToReceipt,
  normalizePolymarketStatus,
  POLY_CLOB_ERROR_CODES,
  POLY_CLOB_METRICS,
  type PolyClobErrorCode,
  PolymarketClobAdapter,
  type PolymarketClobAdapterConfig,
  sanitizeClobDiagnosticText,
  withSanitizedClobSdkConsoleErrors,
  withSuppressedClobSdkDiagnostics,
} from "./polymarket.clob.adapter.js";
export {
  type ClobConditionMetadata,
  type ClobConditionMetadataResult,
  type ClobMarketResolutionConfig,
  type ClobPriceHistoryParams,
  type ClobPriceHistoryPoint,
  PolymarketClobPublicClient,
  parseClobConditionMetadata,
  type PriceHistoryOutboundLogger,
} from "./polymarket.clob-public.client.js";
export {
  createPolymarketTokenMetadataReader,
  type PolymarketConditionMetadataSource,
  POLYMARKET_TOKEN_METADATA_CACHE_MAX,
  POLYMARKET_TOKEN_METADATA_EVENTS,
  type PolymarketTokenMetadataReader,
  type PolymarketTokenMetadataReaderConfig,
} from "./polymarket.token-metadata.js";
export {
  type BookFrameContext,
  type BookTrackerApplyResult,
  createPolymarketBookTracker,
  isPolymarketBookEvent,
  POLYMARKET_BOOK_EVENT_TYPES,
  type PolymarketBookTracker,
  type WsBookFrame,
  WsBookFrameSchema,
  type WsPriceChangeFrame,
  WsPriceChangeFrameSchema,
  WsTickSizeChangeFrameSchema,
} from "./polymarket.book-tracker.js";
export {
  normalizePolygonConditionId,
  PARENT_COLLECTION_ID_ZERO,
  POLYGON_CONDITIONAL_TOKENS,
  POLYGON_PUSD,
  POLYGON_USDC_E,
  polymarketCtfEventsAbi,
  polymarketCtfPositionIdAbi,
  polymarketCtfRedeemAbi,
} from "./polymarket.ctf.js";
export {
  type GetHoldersParams,
  type GetValueParams,
  type ListActivityParams,
  type ListMarketTradesParams,
  type ListTopTradersParams,
  type ListUserPositionsParams,
  type ListUserPositionsV2Params,
  type PolymarketPositionsV2Walk,
  type PolyDataApiPositionsV2FailureReason,
  type ListUserTradesParams,
  PolyDataApiPositionsV2Error,
  PolyDataApiValidationError,
  PolyDataApiRateLimitedError,
  setPolyDataApiRowRejectionSink,
  type PolyDataApiRowRejection,
  PolyDataApiRequestError,
  POLY_DATA_API_TOKENS_MAX_IDS,
  PolymarketDataApiClient,
  type PolymarketDataApiClientConfig,
  type PolymarketTokenMetadata,
  type ResolveUsernameParams,
} from "./polymarket.data-api.client.js";
export {
  type ActivityEvent,
  type ActivityEventType,
  ActivityEventTypeSchema,
  type DataApiPage,
  type GammaProfile,
  GammaProfileSchema,
  GammaPublicSearchResponseSchema,
  type MarketHolder,
  type PolymarketLeaderboardEntry,
  type PolymarketLeaderboardOrderBy,
  PolymarketLeaderboardOrderBySchema,
  type PolymarketLeaderboardTimePeriod,
  PolymarketLeaderboardTimePeriodSchema,
  type PolymarketUserPosition,
  PolymarketUserPositionSchema,
  type PolymarketUserTrade,
} from "./polymarket.data-api.types.js";
export {
  PolymarketActivityV2Schema,
  PolymarketActivityV2ResponseSchema,
  type PolymarketActivityV2,
  PolymarketDataApiStatusV2Schema,
  type PolymarketDataApiStatusV2,
  PolymarketHoldersV2ResponseSchema,
  PolymarketLeaderboardV2ResponseSchema,
  PolymarketPositionsV2PaginationSchema,
  type PolymarketTradeV2,
  PolymarketTradeV2Schema,
  PolymarketPagedRowsV2Schema,
  PolymarketPositionIdentityV2Schema,
  PolymarketTradeIdentityV2Schema,
  type PolymarketUserPositionV2,
  PolymarketUserPositionV2Schema,
  PolymarketValueV2ResponseSchema,
} from "./polymarket.data-api-v2.types.js";
export {
  createPolymarketTargetBookProviderV1,
  type PolymarketTargetBookDataSourceV1,
  type PolymarketTargetBookProviderV1Config,
} from "./polymarket.target-book.js";
export {
  POLYGON_NEG_RISK_ADAPTER,
  polymarketNegRiskAdapterAbi,
} from "./polymarket.neg-risk-adapter.js";
export {
  POLY_ORDERFILLED_TOPIC0,
  POLY_ORDERFILLED_TOPIC0_COMPUTED,
  POLYGON_POLYMARKET_EXCHANGE_V2,
  POLYGON_POLYMARKET_EXCHANGE_V3,
  POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
  polymarketExchangeOrderFilledAbi,
} from "./polymarket.exchange.js";
export {
  buySpendersFor,
  type ClobMarketVersionResult,
  createPolymarketMarketProtocolResolver,
  findLedgerMismatches,
  ledgerAddressFromPositionId,
  ledgerFromPositionId,
  ledgerFromTokenModule,
  type MarketProtocolResolution,
  type MarketProtocolUnavailableReason,
  POLYGON_POLYMARKET_AUTO_REDEEMER,
  POLYGON_POLYMARKET_BINARY_MODULE,
  POLYGON_POLYMARKET_COMBINATORIAL_MODULE,
  POLYGON_POLYMARKET_NEG_RISK_MODULE,
  POLYGON_POLYMARKET_POSITION_MANAGER,
  POLYGON_POLYMARKET_ROUTER,
  POLYMARKET_MARKET_PROTOCOL_CACHE_MAX,
  POLYMARKET_MARKET_PROTOCOL_EVENTS,
  POLYMARKET_ORDER_FILLED_EMITTERS,
  POLYMARKET_PROTOCOLS,
  type PolymarketLedgerMismatch,
  type PolymarketMarketProtocolLogger,
  type PolymarketMarketProtocolResolver,
  type PolymarketMarketProtocolResolverConfig,
  type PolymarketMarketVersionSource,
  type PolymarketNegRiskSplit,
  type PolymarketProtocol,
  type PolymarketProtocolEntry,
  protocolFromEmitter,
  redeemTargetFor,
  type ResolveMarketProtocolOptions,
  sellOperatorsFor,
} from "./polymarket.protocol.js";
export {
  normalizePolymarketDataApiFill,
  type PolymarketNormalizeResult,
  type PolymarketNormalizeSkipReason,
  polymarketDataApiFillId,
} from "./polymarket.normalize-fill.js";
export {
  createPolymarketWsClient,
  POLYMARKET_BOOK_EVENTS,
  type PolymarketWsClientConfig,
  type PolymarketWsClientHandle,
  type WsConnectionState,
  type WsLastTradePrice,
  WsLastTradePriceSchema,
  type WsTradeEvent,
} from "./polymarket.ws.client.js";
export { normalizePolymarketMarket } from "./polymarket.normalizer.js";
export {
  type PolymarketRawMarket,
  PolymarketRawMarketSchema,
} from "./polymarket.types.js";
export {
  type GetUserPnlParams,
  PolymarketUserPnlClient,
  type PolymarketUserPnlClientConfig,
  type PolymarketUserPnlFidelity,
  PolymarketUserPnlFidelitySchema,
  type PolymarketUserPnlInterval,
  PolymarketUserPnlIntervalSchema,
  type PolymarketUserPnlPoint,
  PolymarketUserPnlPointSchema,
  PolymarketUserPnlResponseSchema,
  type UserPnlOutboundEvent,
  type UserPnlOutboundLogger,
  type UserPnlResultEvent,
} from "./polymarket.user-pnl.client.js";
export {
  ClobBookReplySchema,
  type ClobBookTop,
  type ClosedMoneyline,
  type ClosedMoneylinesRead,
  deriveSportsPendingReview,
  GAMMA_SOCCER_TAG_ID,
  GAMMA_SPORTS_RESULT_SOURCE_ID,
  GammaClosedMoneylinePageSchema,
  GammaEventsReplySchema,
  GammaMoneylinePageSchema,
  MAX_FINISHED_EVENTS,
  MONEYLINE_PAGE_LIMIT,
  type OfficialFinalVerdict,
  officialFinalWinner,
  PolymarketSportsResultsClient,
  parseGammaTimestamp,
  type ResolutionUnreadable,
  resolutionWait,
  SCORE_DECIDES_SPORTS,
  type SportsFinalFact,
  type SportsFinalRefusal,
  type SportsEventState,
  type SportsFinalsRead,
  type SportsMoneylineCandidate,
  type SportsResultsClientConfig,
  translateClosedMoneylines,
  translateSportsFinals,
} from "./polymarket.sports-results.js";
