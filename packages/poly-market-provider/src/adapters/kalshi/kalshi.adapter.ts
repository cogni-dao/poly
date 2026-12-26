// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi/kalshi.adapter`
 * Purpose: Kalshi Trading API adapter — RSA-PSS signed auth, market listing via GET /markets.
 * Scope: Implements MarketProviderPort for Kalshi. Config via constructor injection. Does not call POST/PUT endpoints or load env vars.
 * Invariants: ADAPTERS_NOT_IN_CORE, PACKAGES_NO_ENV, CONNECTION_ID_ONLY.
 * Side-effects: IO (HTTP fetch to Kalshi Trading API)
 * @public
 */

import { constants, createSign } from "node:crypto";
import type {
  GetOrderResult,
  OrderIntent,
  OrderReceipt,
} from "../../domain/order.js";
import type {
  ListMarketsParams,
  NormalizedMarket,
} from "../../domain/schemas.js";
import {
  type MarketConstraints,
  type MarketCredentials,
  type MarketProviderConfig,
  type MarketProviderPort,
  OrderNotSupportedError,
} from "../../port/market-provider.port.js";
import { normalizeKalshiMarket } from "./kalshi.normalizer.js";
import {
  KalshiMarketsResponseSchema,
  type KalshiRawMarket,
} from "./kalshi.types.js";

const DEFAULT_KALSHI_BASE_URL = "https://api.elections.kalshi.com/trade-api/v2";

export interface KalshiAdapterConfig extends MarketProviderConfig {
  /** Trading API base URL (default: https://api.elections.kalshi.com/trade-api/v2) */
  baseUrl?: string;
  /** Required — Kalshi requires auth for all endpoints */
  credentials: MarketCredentials;
}

/**
 * Sign a Kalshi API request using RSA-PSS with SHA-256.
 * Message format: "{timestamp_ms}{METHOD}{path}"
 * Returns base64-encoded signature.
 */
export function signKalshiRequest(
  rsaPrivateKeyPem: string,
  timestampMs: string,
  method: string,
  path: string
): string {
  const message = `${timestampMs}${method}${path}`;
  const signer = createSign("RSA-SHA256");
  signer.update(message);
  return signer.sign(
    {
      key: rsaPrivateKeyPem,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32, // SHA-256 digest length
    },
    "base64"
  );
}

/**
 * Kalshi adapter — implements MarketProviderPort using Trading API.
 * All endpoints require RSA-PSS signed auth.
 * PACKAGES_NO_ENV: credentials via constructor injection.
 * READ-ONLY: this adapter NEVER calls POST/PUT endpoints.
 */
export class KalshiAdapter implements MarketProviderPort {
  readonly provider = "kalshi" as const;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;

  constructor(config: KalshiAdapterConfig) {
    if (!config.credentials.apiKey || !config.credentials.apiSecret) {
      throw new Error(
        "KalshiAdapter requires credentials.apiKey and credentials.apiSecret (RSA PEM)"
      );
    }
    this.baseUrl = config.baseUrl ?? DEFAULT_KALSHI_BASE_URL;
    this.apiKey = config.credentials.apiKey;
    this.apiSecret = config.credentials.apiSecret;
  }

  private buildAuthHeaders(
    method: string,
    path: string
  ): Record<string, string> {
    const timestampMs = Date.now().toString();
    const signature = signKalshiRequest(this.apiSecret, timestampMs, method, path);
    return {
      "KALSHI-ACCESS-KEY": this.apiKey,
      "KALSHI-ACCESS-TIMESTAMP": timestampMs,
      "KALSHI-ACCESS-SIGNATURE": signature,
    };
  }

  async listMarkets(params?: ListMarketsParams): Promise<NormalizedMarket[]> {
    const url = new URL(`${this.baseUrl}/markets`);
    url.searchParams.set("limit", String(params?.limit ?? 100));

    // Kalshi REST supports optional status filter (e.g. status=open).
    if (params?.cursor) {
      url.searchParams.set("cursor", params.cursor);
    }
    if (params?.category) {
      url.searchParams.set("category", params.category);
    }

    // Auth headers sign the full path WITHOUT query params
    const authHeaders = this.buildAuthHeaders("GET", url.pathname);

    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        ...authHeaders,
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(
        `Kalshi API error: ${response.status} ${response.statusText}`
      );
    }

    const json: unknown = await response.json();
    const parsed = KalshiMarketsResponseSchema.parse(json);

    return parsed.markets.map(normalizeKalshiMarket);
  }

  /**
   * Strictly read-only bounded fetch of open raw markets for specific series
   * tickers (max concurrency 4, 5s timeout per series, limit=100).
   */
  async listSeriesMarkets(
    seriesTickers: readonly string[],
    options?: { readonly limitPerSeries?: number; readonly timeoutMs?: number }
  ): Promise<KalshiRawMarket[]> {
    const uniqueSeries = [...new Set(seriesTickers.filter((s) => s.length > 0))];
    if (uniqueSeries.length === 0) return [];
    const limit = Math.min(200, Math.max(1, options?.limitPerSeries ?? 100));
    const timeoutMs = options?.timeoutMs ?? 5_000;
    const results: KalshiRawMarket[] = [];
    const concurrency = 4;

    for (let i = 0; i < uniqueSeries.length; i += concurrency) {
      const batch = uniqueSeries.slice(i, i + concurrency);
      const settled = await Promise.allSettled(
        batch.map(async (seriesTicker) => {
          const url = new URL(`${this.baseUrl}/markets`);
          url.searchParams.set("series_ticker", seriesTicker);
          url.searchParams.set("status", "open");
          url.searchParams.set("limit", String(limit));
          const authHeaders = this.buildAuthHeaders("GET", url.pathname);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const response = await fetch(url.toString(), {
              method: "GET",
              headers: {
                ...authHeaders,
                Accept: "application/json",
              },
              signal: controller.signal,
            });
            if (!response.ok) {
              throw new Error(`kalshi_http_${response.status}`);
            }
            const json: unknown = await response.json();
            const parsed = KalshiMarketsResponseSchema.parse(json);
            return parsed.markets.map((m) =>
              m.series_ticker ? m : { ...m, series_ticker: seriesTicker }
            );
          } finally {
            clearTimeout(timer);
          }
        })
      );
      for (const item of settled) {
        if (item.status === "fulfilled") {
          results.push(...item.value);
        }
      }
    }
    return results;
  }

  // Kalshi adapter is READ-ONLY by design (AGENTS.md): the Kalshi API key may
  // hold real money and this package MUST NEVER call POST/PUT endpoints. The
  // Run-phase methods are present solely to satisfy the widened port contract
  // and always throw.

  placeOrder(_intent: OrderIntent): Promise<OrderReceipt> {
    return Promise.reject(
      new OrderNotSupportedError(
        "kalshi",
        "placeOrder",
        "KalshiAdapter is read-only by design — no order placement."
      )
    );
  }

  cancelOrder(_orderId: string): Promise<void> {
    return Promise.reject(
      new OrderNotSupportedError(
        "kalshi",
        "cancelOrder",
        "KalshiAdapter is read-only by design."
      )
    );
  }

  getOrder(_orderId: string): Promise<GetOrderResult> {
    return Promise.reject(
      new OrderNotSupportedError(
        "kalshi",
        "getOrder",
        "KalshiAdapter is read-only by design."
      )
    );
  }

  getMarketConstraints(_tokenId: string): Promise<MarketConstraints> {
    return Promise.reject(
      new OrderNotSupportedError(
        "kalshi",
        "getMarketConstraints",
        "KalshiAdapter is read-only by design."
      )
    );
  }
}
