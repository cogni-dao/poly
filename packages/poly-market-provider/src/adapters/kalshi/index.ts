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
  KalshiAdapter,
  type KalshiAdapterConfig,
  signKalshiRequest,
} from "./kalshi.adapter.js";
export { normalizeKalshiMarket } from "./kalshi.normalizer.js";
export {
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
  DEFAULT_KALSHI_WS_URL,
  KalshiWsClient,
  type KalshiWsClientConfig,
  type KalshiWsFactory,
  type KalshiWsLike,
  type KalshiWsStateEvent,
  MAX_KALSHI_SUBSCRIBED_TICKERS,
} from "./kalshi-ws.client.js";
