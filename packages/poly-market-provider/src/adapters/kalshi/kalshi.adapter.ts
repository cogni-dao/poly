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
  type KalshiEventMarket,
  KalshiEventsResponseSchema,
  KalshiMarketsResponseSchema,
  type KalshiRawMarket,
} from "./kalshi.types.js";

const DEFAULT_KALSHI_BASE_URL = "https://api.elections.kalshi.com/trade-api/v2";
export const DEFAULT_KALSHI_EVENTS_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_KALSHI_EVENTS_LIMIT = 50;
const MAX_KALSHI_EVENTS_SERIES = 9;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** Typed error raised on HTTP 429 from Kalshi REST endpoints. */
export class KalshiRateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterMs: number | null;

  constructor(retryAfterMs: number | null = null) {
    super("kalshi_rate_limited");
    this.name = "KalshiRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

function parseOptionalIsoMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function parseRetryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.max(
    MIN_RETRY_AFTER_MS,
    Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1_000))
  );
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string
): Promise<Uint8Array> {
  const contentLengthRaw = response.headers.get("content-length");
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${label}_response_exceeds_${maxBytes}`);
    }
  }
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`${label}_response_exceeds_${maxBytes}`);
    }
    return buf;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label}_response_exceeds_${maxBytes}`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface KalshiAdapterConfig extends MarketProviderConfig {
  /** Trading API base URL (default: https://api.elections.kalshi.com/trade-api/v2) */
  baseUrl?: string;
  /** Required — Kalshi requires auth for all endpoints */
  credentials: MarketCredentials;
  /** Optional injected fetch implementation for deterministic unit tests. */
  fetchFn?: typeof fetch;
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
  private readonly fetchFn: typeof fetch | undefined;

  constructor(config: KalshiAdapterConfig) {
    if (!config.credentials.apiKey || !config.credentials.apiSecret) {
      throw new Error(
        "KalshiAdapter requires credentials.apiKey and credentials.apiSecret (RSA PEM)"
      );
    }
    this.baseUrl = config.baseUrl ?? DEFAULT_KALSHI_BASE_URL;
    this.apiKey = config.credentials.apiKey;
    this.apiSecret = config.credentials.apiSecret;
    this.fetchFn = config.fetchFn;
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

  /**
   * Strictly read-only fetch of open events with nested markets for strict
   * sd=1s matching (GET /events?series_ticker=<S>&status=open&with_nested_markets=true).
   * Enforces a hard response body byte cap (default 2 MiB) and throws
   * `KalshiRateLimitError` immediately on HTTP 429 so callers stop remaining series.
   */
  async listSeriesEvents(
    seriesTickers: readonly string[],
    options?: {
      readonly limitPerSeries?: number;
      readonly timeoutMs?: number;
      readonly maxBytes?: number;
      readonly maxSeries?: number;
    }
  ): Promise<KalshiEventMarket[]> {
    const maxSeries = Math.max(
      1,
      Math.min(MAX_KALSHI_EVENTS_SERIES, options?.maxSeries ?? MAX_KALSHI_EVENTS_SERIES)
    );
    const uniqueSeries = [
      ...new Set(
        seriesTickers
          .map((s) => s.trim().toUpperCase())
          .filter((s) => s.length > 0)
      ),
    ].slice(0, maxSeries);
    if (uniqueSeries.length === 0) return [];

    const limit = Math.min(
      200,
      Math.max(1, options?.limitPerSeries ?? DEFAULT_KALSHI_EVENTS_LIMIT)
    );
    const timeoutMs = options?.timeoutMs ?? 10_000;
    const maxBytes = options?.maxBytes ?? DEFAULT_KALSHI_EVENTS_MAX_BYTES;
    const doFetch = this.fetchFn ?? fetch;
    const decoder = new TextDecoder();
    const out: KalshiEventMarket[] = [];

    for (const seriesTicker of uniqueSeries) {
      const url = new URL(`${this.baseUrl}/events`);
      url.searchParams.set("series_ticker", seriesTicker);
      url.searchParams.set("status", "open");
      url.searchParams.set("with_nested_markets", "true");
      url.searchParams.set("limit", String(limit));
      // Sign full path WITHOUT query string.
      const authHeaders = this.buildAuthHeaders("GET", url.pathname);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await doFetch(url.toString(), {
          method: "GET",
          headers: {
            ...authHeaders,
            Accept: "application/json",
          },
          signal: controller.signal,
        });
        if (response.status === 429) {
          await response.body?.cancel().catch(() => {});
          throw new KalshiRateLimitError(parseRetryAfterMs(response.headers));
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`kalshi_http_${response.status}`);
        }
        const bytes = await readBoundedResponseBytes(
          response,
          maxBytes,
          "kalshi_events"
        );
        const json: unknown = JSON.parse(decoder.decode(bytes));
        const parsed = KalshiEventsResponseSchema.parse(json);
        for (const ev of parsed.events) {
          const evTicker = ev.event_ticker.trim().toUpperCase();
          if (!evTicker) continue;
          const evSeries = (ev.series_ticker?.trim() || seriesTicker).toUpperCase();
          const evTitle = ev.title?.trim() ?? "";
          const evSubTitle = ev.sub_title?.trim() ?? "";
          for (const m of ev.markets ?? []) {
            if (m.status !== "active" && m.status !== "open") continue;
            const ticker = m.ticker.trim().toUpperCase();
            if (!ticker) continue;
            out.push({
              ticker,
              eventTicker: evTicker,
              seriesTicker: evSeries,
              status: m.status,
              eventTitle: evTitle,
              eventSubTitle: evSubTitle,
              title: m.title?.trim() ?? "",
              yesSubTitle: m.yes_sub_title?.trim() ?? "",
              floorStrike:
                typeof m.floor_strike === "number" &&
                Number.isFinite(m.floor_strike)
                  ? m.floor_strike
                  : null,
              expectedExpirationMs: parseOptionalIsoMs(
                m.expected_expiration_time
              ),
              closeTimeMs: parseOptionalIsoMs(m.close_time),
            });
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }
    return out;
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
