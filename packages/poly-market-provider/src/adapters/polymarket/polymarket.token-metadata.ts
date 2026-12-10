// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/polymarket.token-metadata`
 * Purpose: Per-token metadata reader (tick, minimum order size, fee schedule, negRisk, accepting orders, closed) over `PolymarketClobPublicClient.getConditionMetadata`, cached per condition.
 * Scope: In-memory cache and lookup only. HTTP happens only through the injected source. Does not read env, does not log per read.
 * Invariants:
 *   - CACHE_PER_CONDITION — one CLOB read serves every outcome token of a condition until `ttlMs` (default `TOKEN_METADATA_STALE_AFTER_MS`, 10 min) passes; concurrent reads of one condition share one request; the cache holds at most `maxEntries` conditions (LRU).
 *   - FAILURES_NOT_CACHED — an unavailable read is returned and retried on the next call; its warning is logged at most once per minute per (condition, reason).
 *   - SHARED_REQUEST_UNABORTABLE — the shared CLOB request takes no caller signal; a caller whose signal aborts gets `network`/`aborted` alone, while other callers keep waiting.
 *   - UNKNOWN_IS_UNAVAILABLE — a token that is not one of the market's outcome tokens is `token_not_in_market`, never a borrowed sibling's metadata.
 * Side-effects: none by itself (in-memory cache; HTTP through the source).
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine, https://poly.cognidao.org/knowledge/poly-copy-data-sources (rate-limit rules: cache market metadata by condition), work item task.1791071064
 * @public
 */

import {
  TOKEN_METADATA_STALE_AFTER_MS,
  type TokenMetadataRead,
} from "../../domain/token-metadata.js";
import type { LoggerPort } from "../../port/observability.port.js";
import type {
  ClobConditionMetadata,
  ClobConditionMetadataResult,
} from "./polymarket.clob-public.client.js";

export const POLYMARKET_TOKEN_METADATA_EVENTS = {
  unavailable: "poly.market_data.token_metadata.unavailable",
} as const;

export const POLYMARKET_TOKEN_METADATA_CACHE_MAX = 1_024;

/** The slice of `PolymarketClobPublicClient` the reader needs. */
export interface PolymarketConditionMetadataSource {
  getConditionMetadata(
    conditionId: string,
    signal?: AbortSignal
  ): Promise<ClobConditionMetadataResult>;
}

export interface PolymarketTokenMetadataReaderConfig {
  readonly source: PolymarketConditionMetadataSource;
  /** Cache lifetime per condition (ms). Default 600 000. */
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  /** Wall clock (ms). Default `Date.now()`. */
  readonly now?: () => number;
  readonly logger?: LoggerPort;
}

export interface PolymarketTokenMetadataReader {
  read(
    conditionId: string,
    tokenId: string,
    signal?: AbortSignal
  ): Promise<TokenMetadataRead>;
}

interface CacheEntry {
  readonly value: ClobConditionMetadata;
  readonly observedAtMs: number;
}

export function createPolymarketTokenMetadataReader(
  config: PolymarketTokenMetadataReaderConfig
): PolymarketTokenMetadataReader {
  const ttlMs = config.ttlMs ?? TOKEN_METADATA_STALE_AFTER_MS;
  const maxEntries =
    config.maxEntries !== undefined && config.maxEntries >= 1
      ? Math.floor(config.maxEntries)
      : POLYMARKET_TOKEN_METADATA_CACHE_MAX;
  const now = config.now ?? (() => Date.now());
  const log = config.logger?.child({
    component: "market-data",
    subcomponent: "polymarket-token-metadata",
  });
  const lastWarnedAt = new Map<string, number>();
  const WARN_EVERY_MS = 60_000;
  const warnUnavailable = (fields: Record<string, unknown>) => {
    if (!log) return;
    const key = `${fields.condition_id}:${fields.reason}`;
    const at = now();
    const last = lastWarnedAt.get(key);
    if (last !== undefined && at - last < WARN_EVERY_MS) return;
    lastWarnedAt.set(key, at);
    if (lastWarnedAt.size > maxEntries) lastWarnedAt.clear();
    log.warn({ event: POLYMARKET_TOKEN_METADATA_EVENTS.unavailable, ...fields });
  };
  /** Insertion-ordered: first key = least recently used. */
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<
    string,
    Promise<{ result: ClobConditionMetadataResult; observedAtMs: number }>
  >();

  const remember = (key: string, entry: CacheEntry) => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  };

  const toRead = (
    entry: CacheEntry,
    tokenId: string,
    source: "clob" | "cache"
  ): TokenMetadataRead => {
    const token = entry.value.tokens.find((t) => t.tokenId === tokenId);
    if (!token) {
      warnUnavailable({
        condition_id: entry.value.conditionId,
        token_id: tokenId,
        reason: "token_not_in_market",
      });
      return {
        status: "unavailable",
        conditionId: entry.value.conditionId,
        tokenId,
        reason: "token_not_in_market",
      };
    }
    const v = entry.value;
    return {
      status: "available",
      source,
      metadata: {
        conditionId: v.conditionId,
        tokenId,
        outcome: token.outcome,
        tickSize: v.tickSize,
        minOrderSize: v.minOrderSize,
        negRisk: v.negRisk,
        acceptingOrders: v.acceptingOrders,
        closed: v.closed,
        feeSchedule: v.feeSchedule,
        observedAtMs: entry.observedAtMs,
      },
    };
  };

  return {
    async read(conditionId, tokenId, signal) {
      const key = conditionId.toLowerCase();
      const cached = cache.get(key);
      if (cached && now() - cached.observedAtMs <= ttlMs) {
        remember(key, cached);
        return toRead(cached, tokenId, "cache");
      }
      let pending = inFlight.get(key);
      if (!pending) {
        const observedAtMs = now();
        pending = config.source
          .getConditionMetadata(conditionId)
          .then((result) => ({ result, observedAtMs }))
          .finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      const aborted = (): TokenMetadataRead => ({
        status: "unavailable",
        conditionId: key,
        tokenId,
        reason: "network",
        detail: "aborted",
      });
      if (signal?.aborted) return aborted();
      let onAbort: (() => void) | undefined;
      const abortedRace = new Promise<null>((resolve) => {
        onAbort = () => resolve(null);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      const settled = await Promise.race([pending, abortedRace]);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      if (settled === null) return aborted();
      const { result, observedAtMs } = settled;
      if (!result.ok) {
        warnUnavailable({
          condition_id: key,
          token_id: tokenId,
          reason: result.reason,
          detail: result.detail ?? null,
        });
        return {
          status: "unavailable",
          conditionId: key,
          tokenId,
          reason: result.reason,
          ...(result.detail === undefined ? {} : { detail: result.detail }),
        };
      }
      const entry: CacheEntry = { value: result.value, observedAtMs };
      remember(key, entry);
      return toRead(entry, tokenId, "clob");
    },
  };
}
