// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/polymarket.ws.client`
 * Purpose: Thin Polymarket Market-channel WebSocket connection manager. Subscribes to a dynamic set of `asset_id`s, emits normalized `WsTradeEvent`s on every `last_trade_price` frame, and turns every `book` / `price_change` / `tick_size_change` frame into one BookTop fact per affected token (`onBook`, `getBookTop`), with auto-reconnect + heartbeat. No business logic — buffering, dedupe, quoting and Data-API enrichment live in feature-layer consumers.
 * Scope: HTTP-less. Loose Zod parse at the WS boundary so unknown frame types log + drop instead of crashing the connection. Does not load env, does not own a logger schema beyond `LoggerPort`, does not know about wallets (the public Market channel does NOT expose maker/taker addresses — see WS_NO_WALLET_IDENTITY in the consuming source).
 * Invariants:
 *   - PACKAGES_NO_ENV — endpoint and reconnect timings are constructor args.
 *   - WS_LOOSE_PARSE — unknown event_type is logged at debug, never throws.
 *   - HEARTBEAT_LIVENESS — sends `PING` every 2.5 s (under the 5 s book stale bound) and disconnects any silent socket whose `PONG` / inbound frame misses `pongTimeoutMs` (default 2 s).
 *   - SHARED_ASSET_REFCOUNT — a single Polymarket socket is multiplexed across N per-wallet `WalletActivitySource` instances. The asset-subscription set is refcounted: a remote subscribe is sent only when the count goes 0→1 and a remote unsubscribe is sent only when it returns 1→0. Without this, two wallets holding the same outcome token would have one wallet's `unsubscribeAsset` silently kill the other wallet's subscription.
 *   - IDLE_NO_RECONNECT — Polymarket's Market channel closes any socket that has not subscribed to at least one asset (~10s). Without this guard, a pod with zero active copy-trade tenants would loop connect→idle-close→reconnect forever, polluting Loki. So `scheduleReconnect` is a no-op while `assetRefCounts.size === 0`, and `subscribeAsset(first)` re-arms the connection if the socket has gone idle. Behavior with active subscriptions is unchanged.
 *   - BOOK_FACT_PER_FRAME — every book-family frame yields one `BookTopRead` per token it touches (`polymarket.book-tracker.ts`); a crossed, one-sided, malformed, out-of-sequence or desynced book is a named refusal, never a default. A socket close emits `disconnected` for every tracked token and clears every book; a dropped book is resynced with an unsubscribe→subscribe pair that leaves the refcounts untouched.
 *   - BOOK_LOGS_BOUNDED — one `poly.market_data.book.summary` line per subscribed token per summary interval (default 60 s) plus one `poly.market_data.book.refused` line the first time in an interval that a token enters each refusal reason, and at most one `poly.market_data.book.listener_error` per token per interval; resyncs and further listener throws are counted in the summary; never one line per frame.
 *   - TRACKED_TOKENS_ONLY — book state, facts and summaries exist only for tokens with a subscriber; a frame in flight after the last unsubscribe is dropped.
 *   - RESYNC_BUDGET — a dropped book is resynced at most once per per-token cooldown (2 s doubling to 60 s); the cooldown resets only after the book stays consistent for the current cooldown (at most 60 s); a resync whose snapshot never arrives is re-sent when the cooldown ends.
 *   - LISTENER_ISOLATION — every `onBook`, `onState` and `onTrade` listener call is wrapped; a throw is logged (book: once per token per interval; state/trade: `poly.wallet_watch.ws.listener_error` once per kind per minute) and never stops a reconnect, a resync or the rest of a batched message.
 *   - FINAL_SUMMARY — the last unsubscribe of a token, and `close()`, write its summary (`final: true`, with `elapsed_ms` of the partial window) before its state is dropped.
 * Side-effects: opens a single TCP/TLS WS to `wss://ws-subscriptions-clob.polymarket.com/ws/market`; logger emissions; setInterval/setTimeout for heartbeat + backoff.
 * Links: docs https://docs.polymarket.com/market-data/realtime-data , https://docs.polymarket.com/nex/market-feed-sequencing ; task.0322, task.1791071064
 * @public
 */

import { z } from "zod";
import {
  assessBookTopFreshness,
  BOOK_TOP_STALE_AFTER_MS,
  type BookSocketLiveness,
  type BookTopRead,
  type BookTopUnavailableReason,
} from "../../domain/book-top.js";
import type { LoggerPort } from "../../port/observability.port.js";
import {
  type BookFrameContext,
  createPolymarketBookTracker,
  isPolymarketBookEvent,
} from "./polymarket.book-tracker.js";

/** Stable log event for a throwing `onState` / `onTrade` listener. */
export const WS_LISTENER_ERROR_EVENT = "poly.wallet_watch.ws.listener_error";

/** Stable log event names for the book stream. */
export const POLYMARKET_BOOK_EVENTS = {
  summary: "poly.market_data.book.summary",
  refused: "poly.market_data.book.refused",
  listenerError: "poly.market_data.book.listener_error",
} as const;

/**
 * Loose schema for the only event we care about — `last_trade_price`.
 * `passthrough()` so future additions don't break parsing. Wallet identity
 * (maker/taker) is not present in this channel; that is `WS_NO_WALLET_IDENTITY`.
 */
export const WsLastTradePriceSchema = z
  .object({
    event_type: z.literal("last_trade_price"),
    asset_id: z.string(),
    market: z.string().optional().default(""),
    side: z.enum(["BUY", "SELL"]),
    price: z.coerce.number(),
    size: z.coerce.number(),
    timestamp: z.coerce.number(),
    fee_rate_bps: z.coerce.number().optional().default(0),
  })
  .passthrough();
export type WsLastTradePrice = z.infer<typeof WsLastTradePriceSchema>;

export type WsTradeEvent = WsLastTradePrice;

export interface PolymarketWsClientConfig {
  /** Override for tests / staging. Default: production market channel. */
  endpoint?: string;
  /** Heartbeat ping interval (ms). Default 2 500 so healthy sockets stay under the 5 s stale bound. */
  heartbeatIntervalMs?: number;
  /** Max wait (ms) for an inbound frame/PONG after sending PING before reconnecting. Default 2 000 (clamped to `<= heartbeatIntervalMs`). */
  pongTimeoutMs?: number;
  /** Initial reconnect delay (ms). Doubles each failure up to `maxReconnectDelayMs`. */
  initialReconnectDelayMs?: number;
  /** Cap on reconnect backoff (ms). Default 30 000. */
  maxReconnectDelayMs?: number;
  /** Logger sink — wired to pino at the boundary. */
  logger: LoggerPort;
  /** Hook for tests to substitute a fake `WebSocket` constructor. */
  // biome-ignore lint/suspicious/noExplicitAny: WebSocket constructor surface
  webSocketCtor?: new (url: string) => any;
  /** Monotonic clock (ms) for BookTop receive times and age checks. Default `performance.now()`. */
  monotonicNow?: () => number;
  /** Wall clock (ms) for BookTop `receivedAtWallMs`. Default `Date.now()`. */
  wallNow?: () => number;
  /** Per-token book summary log cadence (ms). Default 60 000. */
  bookSummaryIntervalMs?: number;
  /** Stale bound applied by `getBookTop`. Default `BOOK_TOP_STALE_AFTER_MS` (5 000). */
  bookStaleAfterMs?: number;
  /** First resync cooldown (ms); doubles per resync of the same token up to `resyncMaxDelayMs`. Default 2 000. */
  resyncBaseDelayMs?: number;
  /** Resync cooldown cap (ms). Default 60 000. */
  resyncMaxDelayMs?: number;
}

export interface PolymarketWsClientHandle {
  /** Add an asset to the subscription set. Idempotent. Triggers a re-subscribe. */
  subscribeAsset(assetId: string): void;
  /** Remove an asset from the subscription set. Idempotent. */
  unsubscribeAsset(assetId: string): void;
  /** Currently-subscribed asset_ids. */
  listAssets(): readonly string[];
  /** Register a trade-event listener. Returns an unsubscribe fn. */
  onTrade(listener: (event: WsTradeEvent) => void): () => void;
  /** Register a BookTop listener: one fact per token per book-family frame, plus `disconnected` on close. Returns an unsubscribe fn. */
  onBook(listener: (read: BookTopRead) => void): () => void;
  /** Latest BookTop for a token with the stale bound applied; `null` when this client never saw the token. */
  getBookTop(tokenId: string): BookTopRead | null;
  /** Register a connection-state listener (connect/disconnect/reconnect). Returns unsubscribe. */
  onState(listener: (state: WsConnectionState) => void): () => void;
  /** Close socket + cancel timers. Idempotent. */
  close(): Promise<void>;
}

export type WsConnectionState =
  | { phase: "connect" }
  | { phase: "disconnect"; reason: string }
  | { phase: "reconnect"; attempt: number; delayMs: number };

const DEFAULT_ENDPOINT = "wss://ws-subscriptions-clob.polymarket.com/ws/market";

interface BookTokenStats {
  frames: number;
  available: number;
  refused: Partial<Record<BookTopUnavailableReason, number>>;
  ignored: number;
  resyncs: number;
  listenerErrors: number;
  /** Levels pruned as matched or cancelled at the venue (VENUE_TOP_PRUNES). */
  prunedLevels: number;
  /** Monotonic start of this summary window. */
  sinceMono: number;
  /** Refusal reasons already logged this interval (BOOK_LOGS_BOUNDED). */
  loggedReasons: Set<BookTopUnavailableReason>;
}

function emptyStats(sinceMono: number): BookTokenStats {
  return {
    prunedLevels: 0,
    sinceMono,
    frames: 0,
    available: 0,
    refused: {},
    ignored: 0,
    resyncs: 0,
    listenerErrors: 0,
    loggedReasons: new Set(),
  };
}

/** RESYNC_BUDGET — per-token resync state. */
interface ResyncState {
  /** A snapshot is wanted and has not arrived. */
  wanted: boolean;
  /** Resyncs sent since the book last proved consistent. */
  attempts: number;
  /** Cooldown after the last send; on expiry a still-wanted resync is re-sent. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Monotonic receive time of the first consistent change in the current consistent run; `null` after any refusal. */
  consistentSinceMono: number | null;
}

export function createPolymarketWsClient(
  config: PolymarketWsClientConfig
): PolymarketWsClientHandle {
  const endpoint = config.endpoint ?? DEFAULT_ENDPOINT;
  const heartbeatMs = config.heartbeatIntervalMs ?? 2_500;
  const pongTimeoutMs = Math.min(
    heartbeatMs,
    config.pongTimeoutMs ?? Math.min(2_000, Math.max(200, heartbeatMs))
  );
  const initialBackoff = config.initialReconnectDelayMs ?? 1_000;
  const maxBackoff = config.maxReconnectDelayMs ?? 30_000;
  // biome-ignore lint/suspicious/noExplicitAny: ctor injection for tests
  const Ctor = (config.webSocketCtor ?? WebSocket) as any;
  const log = config.logger.child({
    component: "wallet-watch",
    subcomponent: "polymarket-ws-client",
  });
  const bookLog = config.logger.child({
    component: "market-data",
    subcomponent: "polymarket-book",
  });
  const monotonicNow = config.monotonicNow ?? (() => performance.now());
  const wallNow = config.wallNow ?? (() => Date.now());
  const bookSummaryMs = config.bookSummaryIntervalMs ?? 60_000;
  const bookStaleAfterMs = config.bookStaleAfterMs ?? BOOK_TOP_STALE_AFTER_MS;
  const resyncBaseMs = config.resyncBaseDelayMs ?? 2_000;
  const resyncMaxMs = config.resyncMaxDelayMs ?? 60_000;
  // TRACKED_TOKENS_ONLY — book state exists only for subscribed tokens.
  const bookTracker = createPolymarketBookTracker({
    isTracked: (tokenId) => assetRefCounts.has(tokenId),
  });
  const resyncs = new Map<string, ResyncState>();
  const bookListeners = new Set<(read: BookTopRead) => void>();
  const bookStats = new Map<string, BookTokenStats>();
  let bookSummaryTimer: ReturnType<typeof setInterval> | null = null;
  let unattributedMalformed = 0;
  /** BOOK_FACT_PER_FRAME — increments on every socket open; facts carry it. */
  let connectionEpoch = 0;

  // Refcount map per SHARED_ASSET_REFCOUNT — a single socket is multiplexed
  // across many per-wallet sources. Two wallets owning the same outcome token
  // would otherwise see one wallet's unsubscribe silently drop the other.
  const assetRefCounts = new Map<string, number>();
  const tradeListeners = new Set<(event: WsTradeEvent) => void>();
  const stateListeners = new Set<(state: WsConnectionState) => void>();

  // biome-ignore lint/suspicious/noExplicitAny: dynamic ws instance
  let socket: any = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSocketLiveMonoMs: number | null = null;
  let lastSocketLiveWallMs: number | null = null;
  let awaitingPong = false;
  let reconnectAttempts = 0;
  let closed = false;

  /** LISTENER_ISOLATION — throttle state per listener kind for `poly.wallet_watch.ws.listener_error`. */
  const listenerErrorLog = new Map<
    "state" | "trade",
    { lastLoggedMono: number; suppressed: number }
  >();

  function reportListenerError(kind: "state" | "trade", err: unknown) {
    const now = monotonicNow();
    const entry = listenerErrorLog.get(kind);
    if (entry && now - entry.lastLoggedMono < 60_000) {
      entry.suppressed += 1;
      return;
    }
    log.error(
      {
        event: WS_LISTENER_ERROR_EVENT,
        listener: kind,
        err: err instanceof Error ? err.message : String(err),
        suppressed_since_last: entry?.suppressed ?? 0,
      },
      "ws listener threw; further throws within a minute are counted"
    );
    listenerErrorLog.set(kind, { lastLoggedMono: now, suppressed: 0 });
  }

  function emitState(state: WsConnectionState) {
    for (const l of stateListeners) {
      try {
        l(state);
      } catch (err) {
        reportListenerError("state", err);
      }
    }
  }

  function clearPongTimer() {
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  }

  function recordSocketLiveness() {
    if (socket?.readyState !== 1) return;
    lastSocketLiveMonoMs = monotonicNow();
    lastSocketLiveWallMs = wallNow();
    awaitingPong = false;
    clearPongTimer();
  }

  function socketLivenessFor(tokenId: string): BookSocketLiveness | null {
    if (
      socket?.readyState !== 1 ||
      lastSocketLiveMonoMs === null ||
      lastSocketLiveWallMs === null ||
      resyncs.get(tokenId)?.wanted
    ) {
      return null;
    }
    return {
      connectionEpoch,
      lastLiveMonoMs: lastSocketLiveMonoMs,
      lastLiveWallMs: lastSocketLiveWallMs,
    };
  }

  function frameContext(): BookFrameContext {
    return {
      receivedAtMonoMs: monotonicNow(),
      receivedAtWallMs: wallNow(),
      connectionEpoch,
    };
  }

  function statsFor(tokenId: string): BookTokenStats {
    let stats = bookStats.get(tokenId);
    if (!stats) {
      stats = emptyStats(monotonicNow());
      bookStats.set(tokenId, stats);
    }
    return stats;
  }

  function ensureBookSummaryTimer() {
    if (bookSummaryTimer || closed) return;
    const timer = setInterval(logBookSummaries, bookSummaryMs);
    // A summary timer alone must not keep a process alive.
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      timer.unref();
    }
    bookSummaryTimer = timer;
  }

  /** BOOK_LOGS_BOUNDED — one line per tracked token per interval. */
  function logBookSummaries() {
    const now = monotonicNow();
    for (const tokenId of bookTracker.tokens()) logBookSummary(tokenId, now, false);
    if (unattributedMalformed > 0) {
      bookLog.warn(
        {
          event: POLYMARKET_BOOK_EVENTS.refused,
          token_id: null,
          reason: "malformed",
          detail: "unattributed",
          count: unattributedMalformed,
          interval_ms: bookSummaryMs,
        },
        "book frames refused without a token id"
      );
      unattributedMalformed = 0;
    }
  }

  /** One summary line for one token; `final` marks the line written on its last unsubscribe. */
  function logBookSummary(tokenId: string, now: number, final: boolean) {
    {
      const stats = statsFor(tokenId);
      const last = bookTracker.current(tokenId);
      const read = last
        ? assessBookTopFreshness(
            last,
            now,
            bookStaleAfterMs,
            socketLivenessFor(tokenId)
          )
        : null;
      const effectiveMono = read
        ? read.status === "available"
          ? read.top.receivedAtMonoMs
          : read.receivedAtMonoMs
        : null;
      bookLog.info(
        {
          event: POLYMARKET_BOOK_EVENTS.summary,
          token_id: tokenId,
          condition_id:
            read?.status === "available"
              ? read.top.conditionId
              : (read?.conditionId ?? null),
          frames: stats.frames,
          available: stats.available,
          refused: stats.refused,
          ignored: stats.ignored,
          resyncs: stats.resyncs,
          resync_pending: resyncs.get(tokenId)?.wanted ?? false,
          listener_errors: stats.listenerErrors,
          pruned_levels: stats.prunedLevels,
          elapsed_ms: Math.round(now - stats.sinceMono),
          status: read?.status ?? "unseen",
          reason: read?.status === "unavailable" ? read.reason : null,
          best_bid: read?.status === "available" ? read.top.bestBid : null,
          best_ask: read?.status === "available" ? read.top.bestAsk : null,
          best_bid_size: read?.status === "available" ? read.top.bestBidSize : null,
          best_ask_size: read?.status === "available" ? read.top.bestAskSize : null,
          tick_size: read?.status === "available" ? read.top.tickSize : null,
          age_ms:
            effectiveMono !== null ? Math.round(now - effectiveMono) : null,
          connection_epoch: connectionEpoch,
          interval_ms: bookSummaryMs,
          final,
        },
        "book summary"
      );
      bookStats.set(tokenId, emptyStats(now));
    }
  }

  /** Emit one fact: count it, log a refusal transition, fan out to listeners. */
  function publishBookFact(read: BookTopRead, previous: BookTopRead | undefined) {
    const tokenId = read.status === "available" ? read.top.tokenId : read.tokenId;
    const stats = statsFor(tokenId);
    stats.frames += 1;
    if (read.status === "available") {
      stats.available += 1;
      stats.prunedLevels += read.top.quality.prunedLevels;
    } else {
      stats.refused[read.reason] = (stats.refused[read.reason] ?? 0) + 1;
      const transitioned =
        previous === undefined ||
        previous.status === "available" ||
        previous.reason !== read.reason;
      // One line per token per reason per interval; repeats are summary counts.
      if (
        transitioned &&
        read.reason !== "disconnected" &&
        !stats.loggedReasons.has(read.reason)
      ) {
        stats.loggedReasons.add(read.reason);
        bookLog.warn(
          {
            event: POLYMARKET_BOOK_EVENTS.refused,
            token_id: tokenId,
            condition_id: read.conditionId,
            reason: read.reason,
            detail: read.detail ?? null,
            trigger: read.trigger,
            source_ts_ms: read.sourceTimestampMs,
            connection_epoch: read.connectionEpoch,
          },
          "book refused"
        );
      }
    }
    // LISTENER_ISOLATION — a throwing consumer never reaches the socket path.
    for (const l of bookListeners) {
      try {
        l(read);
      } catch (err) {
        stats.listenerErrors += 1;
        if (stats.listenerErrors === 1) {
          bookLog.error(
            {
              event: POLYMARKET_BOOK_EVENTS.listenerError,
              token_id: tokenId,
              err: err instanceof Error ? err.message : String(err),
            },
            "book listener threw; further throws this interval are counted in the summary"
          );
        }
      }
    }
  }

  function resyncStateFor(tokenId: string): ResyncState {
    let state = resyncs.get(tokenId);
    if (!state) {
      state = {
        wanted: false,
        attempts: 0,
        timer: null,
        consistentSinceMono: null,
      };
      resyncs.set(tokenId, state);
    }
    return state;
  }

  function dropResync(tokenId: string) {
    const state = resyncs.get(tokenId);
    if (state?.timer) clearTimeout(state.timer);
    resyncs.delete(tokenId);
  }

  function requestResync(tokenId: string) {
    resyncStateFor(tokenId).wanted = true;
    pumpResync(tokenId);
  }

  /**
   * RESYNC_BUDGET — send unsubscribe→subscribe at most once per cooldown per
   * token. The cooldown doubles with each resync, capped at `resyncMaxMs`, and
   * resets only after the book stays consistent (available level changes, with
   * no refusal in between) for the current cooldown. When the cooldown ends and
   * no snapshot has arrived, the resync is re-sent, so a lost snapshot cannot
   * strand the token.
   */
  function pumpResync(tokenId: string) {
    const state = resyncs.get(tokenId);
    if (!state || !state.wanted || state.timer || closed) return;
    if (!assetRefCounts.has(tokenId)) {
      dropResync(tokenId);
      return;
    }
    if (!socket || socket.readyState !== 1) return; // the next open re-snapshots
    state.attempts += 1;
    statsFor(tokenId).resyncs += 1;
    sendSubscriptionUpdate("unsubscribe", [tokenId], { quiet: true });
    sendSubscriptionUpdate("subscribe", [tokenId], { quiet: true });
    const delay = Math.min(
      resyncBaseMs * 2 ** (state.attempts - 1),
      resyncMaxMs
    );
    const timer = setTimeout(() => {
      state.timer = null;
      pumpResync(tokenId);
    }, delay);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      timer.unref();
    }
    state.timer = timer;
  }

  /** A snapshot or a consistent change settles the token's resync state. */
  function noteBookFact(read: BookTopRead) {
    const tokenId = read.status === "available" ? read.top.tokenId : read.tokenId;
    const state = resyncs.get(tokenId);
    if (!state) return;
    const trigger = read.status === "available" ? read.top.trigger : read.trigger;
    // A crossed or one-sided snapshot still is a snapshot: the resync landed.
    const snapshotLanded =
      trigger === "book" &&
      (read.status === "available" ||
        read.reason === "crossed" ||
        read.reason === "one_sided");
    if (snapshotLanded) state.wanted = false;
    // RESYNC_BUDGET — the cooldown resets only after the book stays consistent
    // for the current cooldown (at most `resyncMaxMs`), not after one change.
    if (read.status === "available" && trigger === "price_change") {
      const at = read.top.receivedAtMonoMs;
      if (state.consistentSinceMono === null) state.consistentSinceMono = at;
      const cooldown =
        state.attempts === 0
          ? 0
          : Math.min(resyncBaseMs * 2 ** (state.attempts - 1), resyncMaxMs);
      if (at - state.consistentSinceMono >= cooldown) state.attempts = 0;
    } else if (read.status !== "available") {
      // An available snapshot does not break the run: the venue sends one after
      // every trade. Only a refusal does.
      state.consistentSinceMono = null;
    }
  }

  function handleBookMessage(msg: unknown, ctx: BookFrameContext) {
    const touched =
      typeof msg === "object" && msg !== null
        ? previousFacts(msg as Record<string, unknown>)
        : new Map<string, BookTopRead | undefined>();
    const result = bookTracker.apply(msg, ctx);
    if (result.unattributedMalformed) {
      if (unattributedMalformed === 0) {
        bookLog.warn(
          {
            event: POLYMARKET_BOOK_EVENTS.refused,
            token_id: null,
            reason: "malformed",
            detail: "unattributed",
            event_type:
              typeof msg === "object" && msg !== null && "event_type" in msg
                ? (msg as { event_type: unknown }).event_type
                : null,
          },
          "book frame refused without a token id"
        );
      }
      unattributedMalformed += 1;
    }
    if (result.facts.length > 0) ensureBookSummaryTimer();
    for (const tokenId of result.ignored) statsFor(tokenId).ignored += 1;
    // Settle and request resyncs before any listener runs (LISTENER_ISOLATION).
    for (const read of result.facts) noteBookFact(read);
    for (const assetId of result.resync) requestResync(assetId);
    for (const read of result.facts) {
      const tokenId = read.status === "available" ? read.top.tokenId : read.tokenId;
      publishBookFact(read, touched.get(tokenId));
    }
  }

  /** Snapshot each touched token's previous fact before the tracker overwrites it. */
  function previousFacts(msg: Record<string, unknown>) {
    const out = new Map<string, BookTopRead | undefined>();
    const ids: unknown[] = Array.isArray(msg.price_changes)
      ? msg.price_changes.map((entry) =>
          typeof entry === "object" && entry !== null
            ? (entry as { asset_id?: unknown }).asset_id
            : undefined
        )
      : [msg.asset_id];
    for (const id of ids) {
      if (typeof id === "string" && !out.has(id)) {
        out.set(id, bookTracker.current(id));
      }
    }
    return out;
  }

  function clearTimers() {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    clearPongTimer();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function sendInitialSubscribeFrame() {
    if (!socket || socket.readyState !== 1 /* OPEN */) return;
    if (assetRefCounts.size === 0) return;
    const frame = JSON.stringify({
      assets_ids: [...assetRefCounts.keys()],
      type: "market",
    });
    try {
      socket.send(frame);
      log.info(
        {
          event: "poly.wallet_watch.ws.subscribe",
          phase: "initial",
          assets_count: assetRefCounts.size,
        },
        "ws subscribe sent"
      );
    } catch (err) {
      log.warn(
        {
          event: "poly.wallet_watch.ws.subscribe",
          phase: "send_failed",
          err: err instanceof Error ? err.message : String(err),
        },
        "ws subscribe send failed"
      );
    }
  }

  function sendSubscriptionUpdate(
    operation: "subscribe" | "unsubscribe",
    assetIds: readonly string[],
    opts: { quiet?: boolean } = {}
  ) {
    if (!socket || socket.readyState !== 1 /* OPEN */) return;
    if (assetIds.length === 0) return;
    const frame = JSON.stringify({
      assets_ids: assetIds,
      operation,
    });
    try {
      socket.send(frame);
      // Resync frames are counted in the book summary instead (BOOK_LOGS_BOUNDED).
      if (opts.quiet) return;
      log.info(
        {
          event: "poly.wallet_watch.ws.subscribe",
          phase: operation,
          assets_count: assetRefCounts.size,
          update_assets_count: assetIds.length,
        },
        "ws subscription update sent"
      );
    } catch (err) {
      log.warn(
        {
          event: "poly.wallet_watch.ws.subscribe",
          phase: `${operation}_failed`,
          err: err instanceof Error ? err.message : String(err),
        },
        "ws subscription update failed"
      );
    }
  }

  function handleMessage(raw: unknown) {
    let text: string;
    if (typeof raw === "string") text = raw;
    else if (raw instanceof ArrayBuffer)
      text = new TextDecoder().decode(raw);
    else if (raw instanceof Uint8Array)
      text = new TextDecoder().decode(raw);
    else return;

    if (text === "PONG" || text === "pong") {
      recordSocketLiveness();
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      log.debug(
        { event: "poly.wallet_watch.ws.message", phase: "non_json" },
        "ws non-JSON frame"
      );
      return;
    }
    recordSocketLiveness();

    const messages = Array.isArray(payload) ? payload : [payload];
    // One receive time for every element of one socket message.
    const ctx = frameContext();
    for (const msg of messages) {
      if (isPolymarketBookEvent(msg)) {
        handleBookMessage(msg, ctx);
        continue;
      }
      const parsed = WsLastTradePriceSchema.safeParse(msg);
      if (!parsed.success) {
        log.debug(
          {
            event: "poly.wallet_watch.ws.message",
            phase: "unhandled_event_type",
            event_type:
              typeof msg === "object" && msg !== null && "event_type" in msg
                ? (msg as { event_type: unknown }).event_type
                : null,
          },
          "ws frame did not match a handled event"
        );
        continue;
      }
      log.debug(
        {
          event: "poly.wallet_watch.ws.message",
          asset_id: parsed.data.asset_id,
          side: parsed.data.side,
        },
        "ws trade frame"
      );
      for (const l of tradeListeners) {
        try {
          l(parsed.data);
        } catch (err) {
          reportListenerError("trade", err);
        }
      }
    }
  }

  function scheduleReconnect() {
    if (closed) return;
    // IDLE_NO_RECONNECT — Polymarket closes empty subscriptions after ~10s.
    // No point reconnecting until something is subscribed; the next
    // `subscribeAsset(first)` call will re-arm the connection.
    if (assetRefCounts.size === 0) {
      reconnectAttempts = 0;
      log.info(
        { event: "poly.wallet_watch.ws.reconnect", phase: "skipped_idle" },
        "ws idle (no subscriptions) — reconnect deferred until next subscribe"
      );
      return;
    }
    reconnectAttempts += 1;
    const delay = Math.min(
      initialBackoff * 2 ** (reconnectAttempts - 1),
      maxBackoff
    );
    emitState({ phase: "reconnect", attempt: reconnectAttempts, delayMs: delay });
    log.warn(
      {
        event: "poly.wallet_watch.ws.reconnect",
        attempt: reconnectAttempts,
        delay_ms: delay,
      },
      "ws reconnect scheduled"
    );
    reconnectTimer = setTimeout(() => connect(), delay);
  }

  /** Every book is void once the socket closes; the next open re-snapshots. */
  function handleBookDisconnect(reason: string) {
    const ctx = frameContext();
    for (const tokenId of [...resyncs.keys()]) dropResync(tokenId);
    const facts = bookTracker.disconnect(ctx);
    if (facts.length === 0) return;
    bookLog.warn(
      {
        event: POLYMARKET_BOOK_EVENTS.refused,
        token_id: null,
        reason: "disconnected",
        detail: reason,
        tokens_count: facts.length,
        connection_epoch: ctx.connectionEpoch,
      },
      "books cleared on disconnect"
    );
    for (const read of facts) publishBookFact(read, undefined);
  }

  function connect() {
    if (closed) return;
    clearTimers();
    log.info({ event: "poly.wallet_watch.ws.connect", endpoint }, "ws connecting");
    const activeSocket = new Ctor(endpoint);
    socket = activeSocket;
    let socketClosed = false;

    function handleSocketClose(code: number | undefined, reasonText: string) {
      if (socketClosed) return;
      socketClosed = true;
      lastSocketLiveMonoMs = null;
      lastSocketLiveWallMs = null;
      awaitingPong = false;
      emitState({
        phase: "disconnect",
        reason: `code=${code} ${reasonText}`,
      });
      log.warn(
        {
          event: "poly.wallet_watch.ws.disconnect",
          code,
          reason: reasonText,
        },
        "ws closed"
      );
      clearTimers();
      if (socket === activeSocket) socket = null;
      // Reconnect first: a throwing book listener must never stop it.
      scheduleReconnect();
      handleBookDisconnect(`code=${code}`);
    }

    activeSocket.addEventListener("open", () => {
      if (socket !== activeSocket || socketClosed || closed) return;
      reconnectAttempts = 0;
      connectionEpoch += 1;
      recordSocketLiveness();
      emitState({ phase: "connect" });
      log.info(
        { event: "poly.wallet_watch.ws.connect", phase: "open" },
        "ws connected"
      );
      sendInitialSubscribeFrame();
      heartbeat = setInterval(() => {
        try {
          if (socket !== activeSocket || activeSocket.readyState !== 1) return;
          awaitingPong = true;
          activeSocket.send("PING");
          if (
            awaitingPong &&
            socket === activeSocket &&
            !socketClosed &&
            pongTimeoutMs > 0 &&
            !pongTimer
          ) {
            pongTimer = setTimeout(() => {
              pongTimer = null;
              if (
                closed ||
                socketClosed ||
                socket !== activeSocket ||
                activeSocket.readyState !== 1
              ) {
                return;
              }
              log.warn(
                {
                  event: "poly.wallet_watch.ws.disconnect",
                  phase: "heartbeat_timeout",
                  pong_timeout_ms: pongTimeoutMs,
                },
                "ws pong timeout; forcing disconnect"
              );
              try {
                activeSocket.close();
              } catch {
                /* ignore */
              }
              handleSocketClose(4000, "pong_timeout");
            }, pongTimeoutMs);
          }
        } catch {
          /* ignore — socket close path will handle */
        }
      }, heartbeatMs);
    });
    activeSocket.addEventListener("message", (ev: { data: unknown }) => {
      if (socket !== activeSocket || socketClosed || closed) return;
      handleMessage(ev.data);
    });
    activeSocket.addEventListener(
      "close",
      (ev: { code: number; reason: string }) => {
        handleSocketClose(ev?.code, ev?.reason ?? "");
      }
    );
    activeSocket.addEventListener("error", (ev: { message?: string }) => {
      if (socket !== activeSocket || socketClosed || closed) return;
      log.warn(
        {
          event: "poly.wallet_watch.ws.disconnect",
          phase: "error",
          err: ev?.message ?? "ws error",
        },
        "ws error"
      );
    });
  }

  connect();

  return {
    subscribeAsset(assetId) {
      const next = (assetRefCounts.get(assetId) ?? 0) + 1;
      assetRefCounts.set(assetId, next);
      // Only emit a remote subscribe on the 0→1 transition; subsequent
      // callers ride the existing subscription per SHARED_ASSET_REFCOUNT.
      if (next !== 1) return;
      // IDLE_NO_RECONNECT — re-arm the socket if it had been idled out.
      // When already open we send the dynamic subscribe immediately; when
      // a connect is in flight (`socket` set, not yet open OR a reconnect
      // timer pending) the next `open` handler will pick this asset up
      // through `sendInitialSubscribeFrame`.
      if (socket && socket.readyState === 1) {
        sendSubscriptionUpdate("subscribe", [assetId]);
      } else if (!socket && !reconnectTimer && !closed) {
        connect();
      }
    },
    unsubscribeAsset(assetId) {
      const current = assetRefCounts.get(assetId);
      if (current === undefined) return;
      if (current > 1) {
        assetRefCounts.set(assetId, current - 1);
        return;
      }
      // P6 — flush this token's partial-minute counts before forgetting it.
      if (bookTracker.current(assetId) !== undefined || bookStats.has(assetId)) {
        logBookSummary(assetId, monotonicNow(), true);
      }
      assetRefCounts.delete(assetId);
      bookTracker.remove(assetId);
      bookStats.delete(assetId);
      dropResync(assetId);
      sendSubscriptionUpdate("unsubscribe", [assetId]);
    },
    listAssets() {
      return [...assetRefCounts.keys()];
    },
    onTrade(listener) {
      tradeListeners.add(listener);
      return () => {
        tradeListeners.delete(listener);
      };
    },
    onBook(listener) {
      bookListeners.add(listener);
      return () => {
        bookListeners.delete(listener);
      };
    },
    getBookTop(tokenId) {
      const last = bookTracker.current(tokenId);
      if (!last) return null;
      return assessBookTopFreshness(
        last,
        monotonicNow(),
        bookStaleAfterMs,
        socketLivenessFor(tokenId)
      );
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      clearTimers();
      if (bookSummaryTimer) {
        clearInterval(bookSummaryTimer);
        bookSummaryTimer = null;
      }
      for (const tokenId of [...resyncs.keys()]) dropResync(tokenId);
      // FINAL_SUMMARY — flush every token's partial-window counts.
      const now = monotonicNow();
      for (const tokenId of bookTracker.tokens()) logBookSummary(tokenId, now, true);
      if (socket) {
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        socket = null;
      }
      lastSocketLiveMonoMs = null;
      lastSocketLiveWallMs = null;
      awaitingPong = false;
    },
  };
}
