// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/polymarket.clob-public.client`
 * Purpose: Read-only client for the public, unauthenticated Polymarket CLOB endpoints — market resolution (`/markets/{conditionId}`), market protocol version (`/clob-markets/{conditionId}` field `v`), condition quoting metadata (`/markets/{conditionId}` + `/clob-markets/{conditionId}` `fd`), price history (`/prices-history`), token midpoint (`/midpoint`), last trade (`/last-trade-price`), and authoritative open-or-settled marks.
 * Scope: Public reads only. Does not place orders, does not require auth, does not load env. Distinct from `polymarket.clob.adapter.ts` (which signs orders) — this is a public-read sibling.
 * Invariants:
 *   - PACKAGES_NO_ENV, READ_ONLY.
 *   - UNAVAILABLE_IS_NOT_ZERO: every method returns a typed empty (`null` / `[]`)
 *     when the upstream fails, is unparseable, or returns an out-of-range value.
 *     It never substitutes 0 for "we could not read it" — callers (wallet-metrics
 *     treats a missing resolution as still-open; the paper fact source refuses to
 *     mark a position it cannot price) depend on being able to tell those apart.
 * Side-effects: IO (HTTP fetch to https://clob.polymarket.com)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/design/wallet-analysis-components.md, nodes/poly/packages/market-provider/src/analysis/wallet-metrics.ts
 * @public
 */

import { uniqueWinnerTokenId } from "../../analysis/market-resolution.js";
import type { MarketResolutionInput } from "../../analysis/wallet-metrics.js";
import type {
  PolymarketFeeSchedule,
  TokenMetadataUnavailableReason,
} from "../../domain/token-metadata.js";
import type { ClobMarketVersionResult } from "./polymarket.protocol.js";

/** Quoting rules of one condition, shared by its outcome tokens. */
export interface ClobConditionMetadata {
  readonly conditionId: string;
  readonly tickSize: number;
  readonly minOrderSize: number;
  readonly negRisk: boolean;
  readonly acceptingOrders: boolean;
  readonly closed: boolean;
  /** `null` = the venue reports fees disabled (`fd: null`). */
  readonly feeSchedule: PolymarketFeeSchedule | null;
  readonly tokens: ReadonlyArray<{ readonly tokenId: string; readonly outcome: string }>;
}

export type ClobConditionMetadataResult =
  | { readonly ok: true; readonly value: ClobConditionMetadata }
  | {
      readonly ok: false;
      readonly reason: Exclude<TokenMetadataUnavailableReason, "token_not_in_market">;
      readonly detail?: string;
    };

const CONDITION_ID_RE = /^0x[0-9a-fA-F]{64}$/;

function openUnitInterval(raw: unknown): number | null {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  if (raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value < 1 ? value : null;
}

/**
 * Parse `/markets/{conditionId}` plus `/clob-markets/{conditionId}` into one
 * condition's quoting rules. Exported for unit tests. Every field is required;
 * a missing or out-of-range one is `malformed`, never a default.
 */
export function parseClobConditionMetadata(
  conditionId: string,
  market: unknown,
  clobMarket: unknown
): ClobConditionMetadataResult {
  const malformed = (detail: string): ClobConditionMetadataResult => ({
    ok: false,
    reason: "malformed",
    detail,
  });
  if (typeof market !== "object" || market === null) return malformed("markets_body");
  if (typeof clobMarket !== "object" || clobMarket === null) {
    return malformed("clob_markets_body");
  }
  const m = market as Record<string, unknown>;
  const c = clobMarket as Record<string, unknown>;
  const want = conditionId.toLowerCase();
  if (typeof m.condition_id !== "string" || m.condition_id.toLowerCase() !== want) {
    return malformed("markets_condition_id");
  }
  if (typeof c.c !== "string" || c.c.toLowerCase() !== want) {
    return malformed("clob_markets_condition_id");
  }
  const tickSize = openUnitInterval(m.minimum_tick_size);
  if (tickSize === null) return malformed("minimum_tick_size");
  const minOrderSize = Number(m.minimum_order_size);
  if (
    (typeof m.minimum_order_size !== "number" &&
      typeof m.minimum_order_size !== "string") ||
    !Number.isFinite(minOrderSize) ||
    minOrderSize <= 0
  ) {
    return malformed("minimum_order_size");
  }
  if (typeof m.neg_risk !== "boolean") return malformed("neg_risk");
  if (typeof m.accepting_orders !== "boolean") return malformed("accepting_orders");
  if (typeof m.closed !== "boolean") return malformed("closed");
  if (!Array.isArray(m.tokens) || m.tokens.length === 0) return malformed("tokens");
  const tokens: Array<{ tokenId: string; outcome: string }> = [];
  for (const raw of m.tokens) {
    const t = raw as Record<string, unknown> | null;
    if (
      !t ||
      typeof t.token_id !== "string" ||
      t.token_id.length === 0 ||
      typeof t.outcome !== "string"
    ) {
      return malformed("tokens");
    }
    tokens.push({ tokenId: t.token_id, outcome: t.outcome });
  }
  // FEE_FROM_SCHEDULE: `fd` is the rate; `null` = fees disabled; absent = unknown.
  if (!("fd" in c)) return malformed("fd");
  let feeSchedule: PolymarketFeeSchedule | null = null;
  if (c.fd !== null) {
    const fd = c.fd as Record<string, unknown>;
    if (
      typeof fd !== "object" ||
      typeof fd.r !== "number" ||
      !Number.isFinite(fd.r) ||
      fd.r < 0 ||
      typeof fd.e !== "number" ||
      !Number.isFinite(fd.e) ||
      typeof fd.to !== "boolean"
    ) {
      return malformed("fd");
    }
    feeSchedule = { rate: fd.r, exponent: fd.e, takerOnly: fd.to };
  }
  return {
    ok: true,
    value: {
      conditionId: want,
      tickSize,
      minOrderSize,
      negRisk: m.neg_risk,
      acceptingOrders: m.accepting_orders,
      closed: m.closed,
      feeSchedule,
      tokens,
    },
  };
}

const DEFAULT_CLOB_PUBLIC_BASE_URL = "https://clob.polymarket.com";
const DEFAULT_TIMEOUT_MS = 5_000;

export type ClobMarketResolutionConfig = {
  /** CLOB public base URL (default: https://clob.polymarket.com). */
  readonly baseUrl?: string;
  /** Optional fetch implementation for tests. */
  readonly fetch?: typeof fetch;
  /** Hard per-request timeout (default 5000 ms). */
  readonly timeoutMs?: number;
};

export type ClobPriceHistoryPoint = {
  readonly t: number;
  readonly p: number;
};

export type ClobPriceHistoryParams = {
  readonly startTs?: number;
  readonly endTs?: number;
  readonly fidelity?: number;
  readonly interval?: string;
};

/**
 * Optional structured-log hook for `getPriceHistory`. When supplied, the client
 * emits one `poly.market-price-history.outbound` event per fetch — used to
 * assert PAGE_LOAD_DB_ONLY (task.5018) by tagging the caller component
 * (e.g. `trader-price-history`).
 */
export interface PriceHistoryOutboundLogger {
  info(payload: {
    event: "poly.market-price-history.outbound";
    component: string;
    asset: string;
    interval?: string;
    fidelity?: number;
  }): void;
}

export class PolymarketClobPublicClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config?: ClobMarketResolutionConfig) {
    this.baseUrl = config?.baseUrl ?? DEFAULT_CLOB_PUBLIC_BASE_URL;
    this.fetchImpl = config?.fetch ?? fetch;
    this.timeoutMs = config?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Fetch market resolution shape — used by wallet-metrics math.
   * Returns `null` on any error (network, parse, 4xx/5xx); callers treat
   * missing entries as "still open" — see `computeWalletMetrics`.
   */
  async getMarketResolution(
    conditionId: string,
    signal?: AbortSignal
  ): Promise<MarketResolutionInput | null> {
    const url = new URL(`/markets/${conditionId}`, this.baseUrl);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (signal?.aborted) return null;
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const json = (await response.json()) as Record<string, unknown>;
      const rawTokens =
        (json.tokens as Array<Record<string, unknown>> | undefined) ?? [];
      return {
        closed: Boolean(json.closed),
        tokens: rawTokens.map((t) => ({
          token_id: String(t.token_id),
          // Only the literal boolean is authority. String coercion would turn
          // `"false"` into true and could fabricate a settled $1 mark.
          winner: t.winner === true,
        })),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Protocol version of one market: CLOB `/clob-markets/{conditionId}` field
   * `v` (`"v1"` = Conditional Tokens, `"v2"` = Protocol V2). The key is the
   * 66-character condition id (a V2 id is bytes31 right-padded with a zero
   * byte). Never throws: a transport, HTTP, parse or unrecognised-`v` failure is
   * a typed `{ ok: false }`, never a defaulted version
   * (UNKNOWN_PROTOCOL_IS_UNAVAILABLE). Callers cache per condition — see
   * `createPolymarketMarketProtocolResolver`.
   */
  async getMarketVersion(
    conditionId: string,
    signal?: AbortSignal
  ): Promise<ClobMarketVersionResult> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(conditionId)) {
      return { ok: false, reason: "unparseable" };
    }
    const url = new URL(`/clob-markets/${conditionId}`, this.baseUrl);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (signal?.aborted) return { ok: false, reason: "network" };
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
      });
      if (!response.ok) return { ok: false, reason: "http_error" };
      const json = (await response.json()) as Record<string, unknown> | null;
      const version = json?.v;
      if (version === "v1" || version === "v2") return { ok: true, version };
      return {
        ok: false,
        reason: version === undefined ? "unparseable" : "unknown_version",
      };
    } catch {
      return { ok: false, reason: "network" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Quoting rules for one condition: tick, minimum order size, negRisk,
   * accepting orders and closed from `/markets/{conditionId}`, and the fee
   * schedule `fd` from `/clob-markets/{conditionId}`, read in parallel. Never
   * throws; any transport, HTTP or shape failure is a typed `{ ok: false }`.
   * Callers cache per condition — see `createPolymarketTokenMetadataReader`.
   */
  async getConditionMetadata(
    conditionId: string,
    signal?: AbortSignal
  ): Promise<ClobConditionMetadataResult> {
    if (!CONDITION_ID_RE.test(conditionId)) {
      return { ok: false, reason: "invalid_condition_id" };
    }
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const read = async (
      path: string
    ): Promise<{
      ok: boolean;
      status: number;
      body: unknown;
      unparseable?: true;
    }> => {
      const response = await this.fetchImpl(
        new URL(path, this.baseUrl).toString(),
        { signal: controller.signal }
      );
      if (!response.ok) {
        return { ok: false, status: response.status, body: null };
      }
      const text = await response.text();
      try {
        return {
          ok: true,
          status: response.status,
          body: JSON.parse(text) as unknown,
        };
      } catch {
        // A 2xx body that is not JSON is a shape failure, not a transport one.
        return { ok: true, status: response.status, body: null, unparseable: true };
      }
    };
    try {
      if (signal?.aborted) return { ok: false, reason: "network" };
      const [market, clobMarket] = await Promise.all([
        read(`/markets/${conditionId}`),
        read(`/clob-markets/${conditionId}`),
      ]);
      if (market.unparseable || clobMarket.unparseable) {
        return {
          ok: false,
          reason: "malformed",
          detail: market.unparseable ? "markets_not_json" : "clob_markets_not_json",
        };
      }
      // A 2xx JSON `null` body reaches the parser and is `malformed` there;
      // only a non-2xx status is `http_error`.
      if (!market.ok || !clobMarket.ok) {
        return {
          ok: false,
          reason: "http_error",
          detail: `markets=${market.status} clob_markets=${clobMarket.status}`,
        };
      }
      return parseClobConditionMetadata(conditionId, market.body, clobMarket.body);
    } catch {
      return { ok: false, reason: "network" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async getPriceHistory(
    asset: string,
    params?: ClobPriceHistoryParams,
    opts?: { logger?: PriceHistoryOutboundLogger; component?: string }
  ): Promise<ClobPriceHistoryPoint[]> {
    const url = new URL("/prices-history", this.baseUrl);
    url.searchParams.set("market", asset);
    url.searchParams.set("interval", params?.interval ?? "max");
    if (params?.fidelity !== undefined) {
      url.searchParams.set("fidelity", String(params.fidelity));
    }
    if (params?.startTs !== undefined) {
      url.searchParams.set("startTs", String(params.startTs));
    }
    if (params?.endTs !== undefined) {
      url.searchParams.set("endTs", String(params.endTs));
    }

    opts?.logger?.info({
      event: "poly.market-price-history.outbound",
      component: opts.component ?? "unknown",
      asset,
      ...(params?.interval !== undefined ? { interval: params.interval } : {}),
      ...(params?.fidelity !== undefined ? { fidelity: params.fidelity } : {}),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
      });
      if (!response.ok) return [];
      const json = (await response.json()) as {
        history?: Array<{ t?: unknown; p?: unknown }>;
      };
      const history = json.history ?? [];
      return history.flatMap((point) => {
        const t = Number(point.t);
        const p = Number(point.p);
        if (!Number.isFinite(t) || !Number.isFinite(p)) return [];
        return [{ t, p }];
      });
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
  /**
   * Current midpoint price for one CTF token, as a probability in `(0, 1)`.
   *
   * The paper fact source's only live-market read: paper simulates *execution*,
   * never price discovery, so an open paper position is marked to the same mid
   * a live position would be marked to (PAPER_DELEGATES_READS_TO_LIVE).
   *
   * @returns The mid, or `null` when the upstream failed, the body was
   *   unparseable, or the value fell outside `(0, 1)`. `null` means
   *   "unknown" and MUST NOT be coerced to 0 — a 0 mark silently writes an
   *   open position's value off to nothing, which is the exact
   *   NO_FABRICATED_VALUES violation that made paper trading unreadable.
   *   A token that genuinely settled to zero is reported by market resolution,
   *   not by a failed price read.
   */
  async getMidpoint(
    tokenId: string,
    signal?: AbortSignal
  ): Promise<number | null> {
    const url = new URL("/midpoint", this.baseUrl);
    url.searchParams.set("token_id", tokenId);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (signal?.aborted) return null;
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const json = (await response.json()) as Record<string, unknown>;
      // Tolerant on the key only, strict on the value. The documented shape is
      // `{"mid":"0.52"}`; accepting `midpoint` too costs nothing and avoids a
      // silent total outage if the field is ever renamed. An unrecognised body
      // still yields `null`, never a number we made up.
      const raw = json.mid ?? json.midpoint;
      if (typeof raw !== "string" && typeof raw !== "number") return null;
      const mid = Number(raw);
      // Exclusive bounds: a CTF token mid of exactly 0 or 1 is a resolved
      // market, which is `poly_market_outcomes`' job to report, not a mark.
      if (!Number.isFinite(mid) || mid <= 0 || mid >= 1) return null;
      return mid;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Last observed public trade price for one CTF token.
   *
   * Polymarket documents a synthetic `{ price: "0.5", side: "" }` response
   * when the token has never traded. Requiring a literal BUY/SELL side is what
   * keeps that placeholder out of the fact plane: a returned number always
   * belongs to an actual venue trade, never to the endpoint's default.
   */
  async getLastTradePrice(
    tokenId: string,
    signal?: AbortSignal
  ): Promise<number | null> {
    const url = new URL("/last-trade-price", this.baseUrl);
    url.searchParams.set("token_id", tokenId);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (signal?.aborted) return null;
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const json = (await response.json()) as Record<string, unknown>;
      if (json.side !== "BUY" && json.side !== "SELL") return null;
      if (typeof json.price !== "string" && typeof json.price !== "number") {
        return null;
      }
      const price = Number(json.price);
      if (!Number.isFinite(price) || price <= 0 || price >= 1) return null;
      return price;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Authoritative mark for an open or settled CTF token.
   *
   * A live order book supplies the midpoint. A temporarily absent book falls
   * back to the last actual venue trade (never the endpoint's synthetic 0.5).
   * Once a market settles, the CLOB market's unique winner fact takes priority:
   * 1 for the winner and 0 for the loser. Contradictory closed-market evidence
   * remains `null` — a stale trade must never override known settlement state.
   */
  async getMarkPrice(
    conditionId: string,
    tokenId: string,
    signal?: AbortSignal
  ): Promise<number | null> {
    const midpoint = await this.getMidpoint(tokenId, signal);
    if (midpoint !== null) return midpoint;

    const resolution = await this.getMarketResolution(conditionId, signal);
    if (!resolution?.closed) {
      return this.getLastTradePrice(tokenId, signal);
    }

    const winnerTokenId = uniqueWinnerTokenId(resolution);
    if (winnerTokenId === null) return null;

    const token = resolution.tokens.find(
      (candidate) => candidate.token_id === tokenId
    );
    if (!token) return null;
    return token.token_id === winnerTokenId ? 1 : 0;
  }
}
