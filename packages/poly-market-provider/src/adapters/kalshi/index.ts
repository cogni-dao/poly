// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi`
 * Purpose: Barrel export for the Kalshi adapter, config type, and raw market schema.
 * Scope: Re-exports only. Does not contain runtime logic.
 * Invariants: PACKAGES_NO_ENV.
 * Side-effects: none
 * @public
 */

export {
  DEFAULT_KALSHI_EVENTS_LIMIT,
  DEFAULT_KALSHI_EVENTS_MAX_BYTES,
  KalshiAdapter,
  type KalshiAdapterConfig,
  KalshiRateLimitError,
  signKalshiRequest,
} from "./kalshi.adapter.js";
export { normalizeKalshiMarket } from "./kalshi.normalizer.js";
export {
  type KalshiEventMarket,
  type KalshiEventsResponse,
  KalshiEventsResponseSchema,
  type KalshiRawEvent,
  type KalshiRawEventMarket,
  KalshiRawEventMarketSchema,
  KalshiRawEventSchema,
  type KalshiRawMarket,
  KalshiRawMarketSchema,
} from "./kalshi.types.js";
export {
  KALSHI_SERIES_BY_CRYPTO,
  KALSHI_SERIES_BY_SPORT,
  type KalshiMarketMatch,
  matchPolymarketToKalshi,
  type PolyMatchCandidate,
  requiredKalshiSeriesForCandidates,
} from "./kalshi-matcher.js";
export {
  KALSHI_ORDERBOOK_MAX_LEVELS_PER_SIDE,
  KALSHI_ORDERBOOK_MICRO_EPS,
  KALSHI_ORDERBOOK_PRICE_SCALE,
  KalshiOrderbookBook,
  type KalshiTopOfBook,
} from "./kalshi-orderbook.js";
export {
  ALLOWED_SD1S_SPORTS,
  classifySd1sSport,
  DEFAULT_SD1S_MAX_MARKETS,
  EXCLUDED_SD0S_SPORTS,
  extractPolySd1sCandidate,
  KALSHI_SD1S_SERIES_BY_SPORT,
  type KalshiSd1sMatch,
  matchPolymarketToKalshiSd1s,
  type PolySd1sCandidate,
  type PolySd1sMetaInput,
  type PolySd1sRawInput,
  requiredKalshiSd1sSeriesForCandidates,
  type Sd1sMarketType,
  type Sd1sSport,
  type Sd1sSportClassification,
} from "./kalshi-sd1s-matcher.js";
export {
  DEFAULT_KALSHI_WS_URL,
  type KalshiOrderbookFrame,
  type KalshiWsChannel,
  KalshiWsClient,
  type KalshiWsClientConfig,
  type KalshiWsFactory,
  type KalshiWsLike,
  type KalshiWsLiveness,
  type KalshiWsResyncReason,
  type KalshiWsStateEvent,
  MAX_KALSHI_SUBSCRIBED_TICKERS,
  MAX_KALSHI_WS_FRAME_BYTES,
} from "./kalshi-ws.client.js";
