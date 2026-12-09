// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/port`
 * Purpose: MarketProviderPort interface — typed capability for prediction market platforms.
 * Scope: Port interface, credential types, and Run-phase error type. Does not contain implementations or I/O.
 * Invariants:
 *   - ADAPTERS_NOT_IN_CORE, CONNECTION_ID_ONLY, PACKAGES_NO_ENV.
 *   - PORT_IS_EXISTING (task.0315): Run-phase methods extend THIS port; no new port package.
 *   - IDEMPOTENT_BY_CLIENT_ID: `placeOrder` dedupes server-side on `intent.client_order_id`.
 * Side-effects: none
 * @public
 */

import type {
  GetOrderResult,
  OrderIntent,
  OrderReceipt,
} from "../domain/order.js";
import type {
  ListMarketsParams,
  MarketProvider,
  NormalizedMarket,
} from "../domain/schemas.js";

/**
 * Credentials abstraction — resolved from connections table or env shim.
 * Intentionally opaque: adapters interpret per-provider.
 * CONNECTION_ID_ONLY: callers never see raw tokens in the port interface.
 *
 * Polymarket CLOB order signing does NOT flow through here — the Run-phase
 * adapter takes a viem `LocalAccount` (from `@privy-io/node/viem#createViemAccount`)
 * via constructor injection. No raw key material on the port surface.
 */
export interface MarketCredentials {
  /** For API key auth (Kalshi) */
  readonly apiKey?: string;
  /** For RSA signing auth (Kalshi) — PEM-encoded RSA private key */
  readonly apiSecret?: string;
}

/** Config injected at construction — no env loading in adapters (PACKAGES_NO_ENV) */
export interface MarketProviderConfig {
  /** System-level credentials for reads */
  credentials?: MarketCredentials;
  /** Override base URL for testing */
  baseUrl?: string;
}

/**
 * Mechanical constraints for a single market/token, fetched ahead of order
 * placement so callers can right-size intents. Two orthogonal floors today
 * (bug.0342, bug.5013):
 *   - `minShares`: from CLOB order-book `min_order_size`; varies per market
 *     (1–5 shares observed) and applies to limit-GTC orders.
 *   - `minUsdcNotional`: Polymarket platform rule for market-FOK BUY orders;
 *     $1 USDC notional floor regardless of share count. It is absent for a
 *     limit-GTC constraint request.
 *
 * Future fields (tick, fee, negRisk) slot in here without widening the port.
 */
export interface MarketConstraints {
  /** Minimum share count the platform accepts for an order on this token. */
  minShares: number;
  /** Minimum price increment for this token's CLOB market. */
  tickSize?: number;
  /**
   * Minimum USDC notional (`shareSize × price`) for a marketable BUY. Optional
   * because not all providers expose/enforce this; Polymarket returns 1.
   */
  minUsdcNotional?: number;
  /**
   * maker-only-placement: best bid and best ask from the same book read, so
   * the planner can price a BUY below the ask before the ledger row lands.
   * Absent when the adapter reads no book.
   */
  topOfBook?: TopOfBook;
}

/** Best bid and best ask at read time. `null` marks an empty side. */
export interface TopOfBook {
  bestBid: number | null;
  bestAsk: number | null;
}

/**
 * Order form whose mechanical venue floors are being requested. The default
 * preserves the historical market-FOK contract for callers that have not yet
 * made their placement semantics explicit.
 */
export type MarketConstraintPlacement = "market_fok" | "limit";

/**
 * Stable code string attached to errors thrown from `placeOrder` when CLOB
 * rejects an intent whose share count is below the market's share-min.
 * Callers MUST discriminate via `err.code === "BELOW_MARKET_MIN"` rather than
 * `instanceof`: class identity fractures across package boundaries after
 * bundling. bug.0342.
 */
export const BELOW_MARKET_MIN_CODE = "BELOW_MARKET_MIN" as const;

/**
 * Thrown by read-only adapters when a Run-phase method is invoked. Preserves the
 * full port surface at compile time without silently allowing misuse at runtime.
 * Adapters that intentionally do not support order placement (Kalshi, paper stub
 * before Phase 3) throw this from `placeOrder` / `cancelOrder` / `getOrder` /
 * `getMarketConstraints`.
 */
export class OrderNotSupportedError extends Error {
  readonly provider: MarketProvider;
  readonly operation:
    | "placeOrder"
    | "cancelOrder"
    | "getOrder"
    | "getMarketConstraints";

  constructor(
    provider: MarketProvider,
    operation:
      | "placeOrder"
      | "cancelOrder"
      | "getOrder"
      | "getMarketConstraints",
    reason?: string
  ) {
    super(
      reason ??
        `${provider} adapter does not support ${operation} (read-only or not-yet-implemented)`
    );
    this.name = "OrderNotSupportedError";
    this.provider = provider;
    this.operation = operation;
  }
}

/**
 * Market provider port — covers the full provider lifecycle.
 * Crawl: listMarkets().
 * Run: placeOrder(), cancelOrder(), getOrder() — added Phase 1 for copy-trade.
 *
 * Adapters that do not support Run phase (e.g., Kalshi read-only, paper stub
 * before Phase 3) MUST throw `OrderNotSupportedError` from Run methods rather
 * than returning a sentinel — callers rely on the exception surface.
 */
export interface MarketProviderPort {
  readonly provider: MarketProvider;

  /**
   * List active markets from this provider.
   * Uses constructor-injected system credentials by default.
   */
  listMarkets(params?: ListMarketsParams): Promise<NormalizedMarket[]>;

  /**
   * Submit an order. Platform dedupes server-side on `intent.client_order_id`
   * (IDEMPOTENT_BY_CLIENT_ID): a repeat submission of the same id returns the
   * existing order's receipt rather than placing a second order.
   *
   * @throws OrderNotSupportedError if the adapter is read-only (e.g., Kalshi).
   */
  placeOrder(intent: OrderIntent): Promise<OrderReceipt>;

  /**
   * Cancel an open order by platform `order_id`. Idempotent — cancelling an
   * already-cancelled or already-filled order is not an error.
   *
   * @throws OrderNotSupportedError if the adapter is read-only.
   */
  cancelOrder(orderId: string): Promise<void>;

  /**
   * Fetch per-market mechanical constraints for a token. Today returns the
   * share-denominated minimum order size so the copy-trade coordinator can
   * scale (or skip) intents before submission (bug.0342). Future fields —
   * tick size, fee rate, neg-risk flag — can land here without expanding
   * the port surface further.
   *
   * @throws OrderNotSupportedError if the adapter does not support trading.
   */
  getMarketConstraints(
    tokenId: string,
    placement?: MarketConstraintPlacement
  ): Promise<MarketConstraints>;

  /**
   * Look up an order's current status by platform `order_id`.
   *
   * Returns `{ found: receipt }` when the order exists, or `{ status: "not_found" }`
   * when the CLOB returns a 404 / empty body. Network errors still throw.
   * GETORDER_NEVER_NULL invariant (task.0328 CP1): null is never returned.
   *
   * @throws OrderNotSupportedError if the adapter is read-only.
   */
  getOrder(orderId: string): Promise<GetOrderResult>;
}
