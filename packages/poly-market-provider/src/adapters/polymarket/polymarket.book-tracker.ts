// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/polymarket.book-tracker`
 * Purpose: Rebuild each subscribed outcome token's CLOB book from Polymarket market-channel `book`, `price_change` and `tick_size_change` frames, and turn every frame into one BookTop fact per affected token.
 * Scope: Pure in-memory state machine. No sockets, no timers, no clock reads (the caller passes receive times), no logging. The WS client owns transport, resync frames and logs.
 * Invariants:
 *   - WIRE_FIELDS_FROM_DOCS — field names are the raw market-channel shape at https://docs.polymarket.com/market-data/realtime-data (API tab): `book {event_type, market, asset_id, timestamp, hash, bids[], asks[], tick_size}`, `price_change {event_type, market, timestamp, price_changes[{asset_id, price, size, side, hash, best_bid, best_ask}]}`, `tick_size_change {asset_id, market, new_tick_size, timestamp}`; plus `epoch`/`seq` from https://docs.polymarket.com/nex/market-feed-sequencing.
 *   - SNAPSHOT_THEN_DELTAS — a token is available only after a full `book`; a `price_change` sets one level (size 0 removes it).
 *   - VENUE_TOP_PRUNES — the venue's `best_bid`/`best_ask` on a change already reflects every removal at that timestamp, including removals it sends in a later message (matches and cancels): a size-0 change in a following message with the same timestamp, or a later `book` snapshot (298–1,442 ms after a trade in the fixture). So after a message's changes for one token are applied, every bid above the venue's best bid and every ask below its best ask is pruned (counted in `quality.prunedLevels`). Live evidence: det-phi 2026-12-11 01:52Z, 3 min, 25,078 token changes — 283 per-message mismatches before pruning, 0 after, 155 levels pruned (task.1791071069).
 *   - WIRE_TOP_CHECK — after pruning, the rebuilt best bid/ask must equal the venue's; a venue best we never saw (our best is worse) is `book_desync` and a resync.
 *   - SEQUENCE_CURSOR — per token `(epoch, seq)` exactly as the NEX sequencing guide prescribes: duplicates drop, a gap or new epoch refuses `sequence_gap` and asks for a resync, an unsequenced snapshot is the baseline.
 *   - TRACKED_TOKENS_ONLY — with `isTracked`, frames for unsubscribed tokens create no state and no fact, so state is bounded by the subscription set.
 *   - DROP_REASON_HOLDS — after a book is dropped, later changes refuse with the drop reason (e.g. `book_desync`) until the next snapshot.
 *   - REFUSE_NEVER_DEFAULT — crossed, one-sided, malformed or out-of-sequence books yield `BookTopUnavailable` with a named reason, never a zero price or an empty book.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine, work item task.1791071064
 * @public
 */

import { z } from "zod";

import type {
  BookLevel,
  BookTop,
  BookTopRead,
  BookTopTrigger,
  BookTopUnavailable,
  BookTopUnavailableReason,
} from "../../domain/book-top.js";

const WireNumberSchema = z.union([z.string(), z.number()]);

const WireLevelSchema = z
  .object({ price: WireNumberSchema, size: WireNumberSchema })
  .passthrough();

/** Raw `book` frame (full snapshot of one token). */
export const WsBookFrameSchema = z
  .object({
    event_type: z.literal("book"),
    asset_id: z.string().min(1),
    market: z.string().min(1),
    timestamp: WireNumberSchema,
    bids: z.array(WireLevelSchema),
    asks: z.array(WireLevelSchema),
    tick_size: WireNumberSchema.optional(),
    hash: z.string().optional(),
    epoch: z.string().optional(),
    seq: z.number().int().optional(),
  })
  .passthrough();
export type WsBookFrame = z.infer<typeof WsBookFrameSchema>;

const WsPriceChangeEntrySchema = z
  .object({
    asset_id: z.string().min(1),
    price: WireNumberSchema,
    size: WireNumberSchema,
    side: z.enum(["BUY", "SELL"]),
    hash: z.string().optional(),
    best_bid: WireNumberSchema.nullable().optional(),
    best_ask: WireNumberSchema.nullable().optional(),
    epoch: z.string().optional(),
    seq: z.number().int().optional(),
  })
  .passthrough();

/** Raw `price_change` frame (one or more level changes, possibly for both tokens). */
export const WsPriceChangeFrameSchema = z
  .object({
    event_type: z.literal("price_change"),
    market: z.string().min(1),
    timestamp: WireNumberSchema,
    price_changes: z.array(WsPriceChangeEntrySchema).min(1),
  })
  .passthrough();
export type WsPriceChangeFrame = z.infer<typeof WsPriceChangeFrameSchema>;

/** Raw `tick_size_change` frame. */
export const WsTickSizeChangeFrameSchema = z
  .object({
    event_type: z.literal("tick_size_change"),
    asset_id: z.string().min(1),
    market: z.string().min(1),
    new_tick_size: WireNumberSchema,
    timestamp: WireNumberSchema,
  })
  .passthrough();

/** Market-channel event types this tracker consumes. */
export const POLYMARKET_BOOK_EVENT_TYPES = [
  "book",
  "price_change",
  "tick_size_change",
] as const;

export function isPolymarketBookEvent(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  const eventType = (message as { event_type?: unknown }).event_type;
  return (
    typeof eventType === "string" &&
    (POLYMARKET_BOOK_EVENT_TYPES as readonly string[]).includes(eventType)
  );
}

/** Receive context for one inbound socket message. */
export interface BookFrameContext {
  readonly receivedAtMonoMs: number;
  readonly receivedAtWallMs: number;
  readonly connectionEpoch: number;
}

export interface BookTrackerApplyResult {
  /** One fact per token the message touched, in first-touch order. */
  readonly facts: readonly BookTopRead[];
  /** Tokens whose book was dropped and need an unsubscribe→subscribe resync. */
  readonly resync: readonly string[];
  /** One token id per level change or snapshot dropped as a duplicate (no fact). */
  readonly ignored: readonly string[];
  /** True when the frame was malformed and no token id could be read from it. */
  readonly unattributedMalformed: boolean;
}

export interface PolymarketBookTracker {
  /** Apply one market-channel message (a single element, not the outer array). */
  apply(message: unknown, ctx: BookFrameContext): BookTrackerApplyResult;
  /** Socket closed: clear every book and return one `disconnected` fact per known token. */
  disconnect(ctx: BookFrameContext): readonly BookTopRead[];
  /** Forget a token entirely (its last subscriber left). */
  remove(tokenId: string): void;
  /** Last fact for a token, without any freshness check. */
  current(tokenId: string): BookTopRead | undefined;
  /** Tokens with tracked state. */
  tokens(): readonly string[];
}

interface Cursor {
  epoch: string;
  seq: number;
}

interface TokenState {
  conditionId: string | null;
  bids: Map<number, number>;
  asks: Map<number, number>;
  tickSize: number | null;
  hasBook: boolean;
  /** A resync was requested for a dropped book and its snapshot has not arrived. */
  resyncRequested: boolean;
  /** Why the book was dropped; later changes refuse with it until the next snapshot. */
  dropReason: BookTopUnavailableReason | null;
  cursor: Cursor;
  last: BookTopRead | undefined;
}

const UNSEQUENCED: Cursor = { epoch: "", seq: 0 };

const EMPTY: BookTrackerApplyResult = {
  facts: [],
  resync: [],
  ignored: [],
  unattributedMalformed: false,
};

function toPrice(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  if (raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value < 1 ? value : null;
}

function toSize(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  if (raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function toTimestamp(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Venue best bid/ask on a change. `undefined` = not sent (skip the check);
 * `null` = side empty (`""`, `0` or `1`); a number in (0, 1) = the price;
 * `"malformed"` otherwise.
 */
function toWireBest(raw: unknown): number | null | undefined | "malformed" {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" && typeof raw !== "number") return "malformed";
  const value = Number(raw);
  if (!Number.isFinite(value)) return "malformed";
  if (value === 0 || value === 1) return null;
  return value > 0 && value < 1 ? value : "malformed";
}

function bestOf(levels: Map<number, number>, pick: "max" | "min") {
  let price: number | null = null;
  for (const p of levels.keys()) {
    if (price === null || (pick === "max" ? p > price : p < price)) price = p;
  }
  if (price === null) return null;
  return { price, size: levels.get(price) ?? 0 };
}

function topLevelsOf(
  levels: Map<number, number>,
  order: "desc" | "asc",
  limit = 5
): BookLevel[] {
  const entries = [...levels.entries()].filter(([, size]) => size > 0);
  entries.sort((a, b) => (order === "desc" ? b[0] - a[0] : a[0] - b[0]));
  return entries.slice(0, limit).map(([price, size]) => ({ price, size }));
}

function freshState(conditionId: string | null): TokenState {
  return {
    conditionId,
    bids: new Map(),
    asks: new Map(),
    tickSize: null,
    hasBook: false,
    resyncRequested: false,
    dropReason: null,
    cursor: { ...UNSEQUENCED },
    last: undefined,
  };
}

export interface PolymarketBookTrackerConfig {
  /**
   * TRACKED_TOKENS_ONLY — state is kept only for tokens this predicate accepts
   * (the client passes "has a subscriber"). Frames for any other token, such as
   * one still in flight after an unsubscribe, are dropped without a fact.
   * Default: every token.
   */
  readonly isTracked?: (tokenId: string) => boolean;
}

export function createPolymarketBookTracker(
  config: PolymarketBookTrackerConfig = {}
): PolymarketBookTracker {
  const states = new Map<string, TokenState>();
  const isTracked = config.isTracked ?? (() => true);

  function stateFor(
    tokenId: string,
    conditionId: string | null
  ): TokenState | null {
    if (!isTracked(tokenId)) {
      states.delete(tokenId);
      return null;
    }
    let state = states.get(tokenId);
    if (!state) {
      state = freshState(conditionId);
      states.set(tokenId, state);
    } else if (conditionId && !state.conditionId) {
      state.conditionId = conditionId;
    }
    return state;
  }

  function refuse(
    tokenId: string,
    state: TokenState,
    reason: BookTopUnavailableReason,
    trigger: BookTopTrigger,
    sourceTimestampMs: number | null,
    ctx: BookFrameContext,
    detail?: string
  ): BookTopUnavailable {
    const fact: BookTopUnavailable = {
      status: "unavailable",
      tokenId,
      conditionId: state.conditionId,
      reason,
      ...(detail === undefined ? {} : { detail }),
      trigger,
      sourceTimestampMs,
      receivedAtMonoMs: ctx.receivedAtMonoMs,
      receivedAtWallMs: ctx.receivedAtWallMs,
      connectionEpoch: ctx.connectionEpoch,
    };
    state.last = fact;
    return fact;
  }

  /** Drop the book and mark it for resync. Returns true when a resync frame should be sent. */
  function dropBook(
    state: TokenState,
    reason: BookTopUnavailableReason
  ): boolean {
    state.dropReason = reason;
    state.bids.clear();
    state.asks.clear();
    state.hasBook = false;
    state.cursor = { ...UNSEQUENCED };
    if (state.resyncRequested) return false;
    state.resyncRequested = true;
    return true;
  }

  function evaluate(
    tokenId: string,
    state: TokenState,
    trigger: BookTopTrigger,
    sourceTimestampMs: number,
    ctx: BookFrameContext,
    wireTopMatched: boolean | null,
    prunedLevels = 0
  ): BookTopRead {
    const conditionId = state.conditionId;
    if (conditionId === null) {
      return refuse(tokenId, state, "malformed", trigger, sourceTimestampMs, ctx, "market");
    }
    const bid = bestOf(state.bids, "max");
    const ask = bestOf(state.asks, "min");
    if (!bid || !ask) {
      return refuse(
        tokenId,
        state,
        "one_sided",
        trigger,
        sourceTimestampMs,
        ctx,
        `bid_levels=${state.bids.size} ask_levels=${state.asks.size}`
      );
    }
    if (bid.price >= ask.price) {
      return refuse(
        tokenId,
        state,
        "crossed",
        trigger,
        sourceTimestampMs,
        ctx,
        `bid=${bid.price} ask=${ask.price}`
      );
    }
    const bidDepthCutoff = bid.price - 0.02 - 1e-9;
    let bidDepthWithin2c = 0;
    for (const [price, size] of state.bids) {
      if (price >= bidDepthCutoff) bidDepthWithin2c += size;
    }
    const askDepthCutoff = ask.price + 0.02 + 1e-9;
    let askDepthWithin2c = 0;
    for (const [price, size] of state.asks) {
      if (price <= askDepthCutoff) askDepthWithin2c += size;
    }
    const topBids = topLevelsOf(state.bids, "desc", 5);
    const topAsks = topLevelsOf(state.asks, "asc", 5);
    const top: BookTop = {
      tokenId,
      conditionId,
      bestBid: bid.price,
      bestBidSize: bid.size,
      bidDepthWithin2c,
      bestAsk: ask.price,
      bestAskSize: ask.size,
      askDepthWithin2c,
      topBids,
      topAsks,
      tickSize: state.tickSize,
      sourceTimestampMs,
      receivedAtMonoMs: ctx.receivedAtMonoMs,
      receivedAtWallMs: ctx.receivedAtWallMs,
      trigger,
      connectionEpoch: ctx.connectionEpoch,
      venueEpoch: state.cursor.epoch === "" ? null : state.cursor.epoch,
      venueSeq: state.cursor.epoch === "" ? null : state.cursor.seq,
      quality: {
        bidLevels: state.bids.size,
        askLevels: state.asks.size,
        sequenced: state.cursor.epoch !== "",
        wireTopMatched,
        prunedLevels,
      },
    };
    const fact: BookTopRead = { status: "available", top };
    state.last = fact;
    return fact;
  }

  function readLevels(
    levels: ReadonlyArray<{ price: unknown; size: unknown }>
  ): Map<number, number> | null {
    const out = new Map<number, number>();
    for (const level of levels) {
      const price = toPrice(level.price);
      const size = toSize(level.size);
      if (price === null || size === null) return null;
      if (size > 0) out.set(price, size);
    }
    return out;
  }

  function applyBook(
    message: unknown,
    ctx: BookFrameContext
  ): BookTrackerApplyResult {
    const parsed = WsBookFrameSchema.safeParse(message);
    const assetId =
      parsed.success
        ? parsed.data.asset_id
        : typeof (message as { asset_id?: unknown }).asset_id === "string"
          ? (message as { asset_id: string }).asset_id
          : null;
    if (!parsed.success || assetId === null) {
      if (assetId === null) {
        return { facts: [], resync: [], ignored: [], unattributedMalformed: true };
      }
      const state = stateFor(assetId, null);
      if (!state) return EMPTY;
      const resync = dropBook(state, "malformed") ? [assetId] : [];
      return {
        facts: [
          refuse(assetId, state, "malformed", "book", null, ctx, "schema"),
        ],
        resync,
        ignored: [],
        unattributedMalformed: false,
      };
    }
    const frame = parsed.data;
    const state = stateFor(frame.asset_id, frame.market);
    if (!state) return EMPTY;
    const sourceTimestampMs = toTimestamp(frame.timestamp);
    const bids = readLevels(frame.bids);
    const asks = readLevels(frame.asks);
    const tick =
      frame.tick_size === undefined ? undefined : toPrice(frame.tick_size);
    if (
      sourceTimestampMs === null ||
      bids === null ||
      asks === null ||
      tick === null
    ) {
      const resync = dropBook(state, "malformed") ? [frame.asset_id] : [];
      return {
        facts: [
          refuse(
            frame.asset_id,
            state,
            "malformed",
            "book",
            sourceTimestampMs,
            ctx,
            sourceTimestampMs === null
              ? "timestamp"
              : tick === null
                ? "tick_size"
                : "level"
          ),
        ],
        resync,
        ignored: [],
        unattributedMalformed: false,
      };
    }
    const incoming: Cursor = {
      epoch: frame.epoch ?? "",
      seq: frame.epoch === undefined ? 0 : (frame.seq ?? 0),
    };
    if (
      state.hasBook &&
      incoming.epoch !== "" &&
      incoming.epoch === state.cursor.epoch &&
      incoming.seq < state.cursor.seq
    ) {
      return {
        facts: [],
        resync: [],
        ignored: [frame.asset_id],
        unattributedMalformed: false,
      };
    }
    state.bids = bids;
    state.asks = asks;
    if (tick !== undefined) state.tickSize = tick;
    state.hasBook = true;
    state.resyncRequested = false;
    state.dropReason = null;
    state.cursor = incoming;
    state.conditionId = frame.market;
    return {
      facts: [
        evaluate(frame.asset_id, state, "book", sourceTimestampMs, ctx, null),
      ],
      resync: [],
      ignored: [],
      unattributedMalformed: false,
    };
  }

  function applyPriceChange(
    message: unknown,
    ctx: BookFrameContext
  ): BookTrackerApplyResult {
    const parsed = WsPriceChangeFrameSchema.safeParse(message);
    if (!parsed.success) {
      const raw = (message as { price_changes?: unknown }).price_changes;
      const assetIds = Array.isArray(raw)
        ? [
            ...new Set(
              raw
                .map((entry) =>
                  typeof entry === "object" && entry !== null
                    ? (entry as { asset_id?: unknown }).asset_id
                    : undefined
                )
                .filter((id): id is string => typeof id === "string")
            ),
          ]
        : [];
      if (assetIds.length === 0) {
        return { facts: [], resync: [], ignored: [], unattributedMalformed: true };
      }
      const facts: BookTopRead[] = [];
      const resync: string[] = [];
      for (const assetId of assetIds) {
        const state = stateFor(assetId, null);
        if (!state) continue;
        if (dropBook(state, "malformed")) resync.push(assetId);
        facts.push(
          refuse(assetId, state, "malformed", "price_change", null, ctx, "schema")
        );
      }
      return { facts, resync, ignored: [], unattributedMalformed: false };
    }

    const frame = parsed.data;
    const sourceTimestampMs = toTimestamp(frame.timestamp);
    const byAsset = new Map<string, typeof frame.price_changes>();
    for (const entry of frame.price_changes) {
      const list = byAsset.get(entry.asset_id);
      if (list) list.push(entry);
      else byAsset.set(entry.asset_id, [entry]);
    }

    const facts: BookTopRead[] = [];
    const resync: string[] = [];
    const ignored: string[] = [];

    for (const [assetId, entries] of byAsset) {
      const state = stateFor(assetId, frame.market);
      if (!state) continue;
      if (sourceTimestampMs === null) {
        if (dropBook(state, "malformed")) resync.push(assetId);
        facts.push(
          refuse(assetId, state, "malformed", "price_change", null, ctx, "timestamp")
        );
        continue;
      }
      // A subscribe (and a requested resync) always answers with a snapshot,
      // so a change before it is refused without asking again.
      if (!state.hasBook) {
        facts.push(
          refuse(
            assetId,
            state,
            state.dropReason ?? "no_snapshot",
            "price_change",
            sourceTimestampMs,
            ctx,
            state.dropReason ? "awaiting_resync_snapshot" : undefined
          )
        );
        continue;
      }

      let applied = 0;
      let lastApplied: (typeof entries)[number] | undefined;
      let refusal: { reason: BookTopUnavailableReason; detail: string } | null =
        null;
      for (const entry of entries) {
        // SEQUENCE_CURSOR — https://docs.polymarket.com/nex/market-feed-sequencing
        const sequenced = entry.epoch !== undefined && entry.seq !== undefined;
        if (!sequenced) {
          if (state.cursor.epoch !== "") {
            refusal = { reason: "sequence_gap", detail: "unsequenced_after_sequenced" };
            break;
          }
        } else if (state.cursor.epoch === "") {
          // Cursor unsequenced (after the snapshot): apply and adopt.
          state.cursor = { epoch: entry.epoch as string, seq: entry.seq as number };
        } else if (entry.epoch !== state.cursor.epoch) {
          refusal = { reason: "sequence_gap", detail: "epoch_changed" };
          break;
        } else if ((entry.seq as number) <= state.cursor.seq) {
          ignored.push(assetId);
          continue;
        } else if ((entry.seq as number) === state.cursor.seq + 1) {
          state.cursor = { epoch: state.cursor.epoch, seq: entry.seq as number };
        } else {
          refusal = {
            reason: "sequence_gap",
            detail: `expected=${state.cursor.seq + 1} got=${entry.seq}`,
          };
          break;
        }

        const price = toPrice(entry.price);
        const size = toSize(entry.size);
        if (price === null || size === null) {
          refusal = { reason: "malformed", detail: "level" };
          break;
        }
        const side = entry.side === "BUY" ? state.bids : state.asks;
        if (size === 0) side.delete(price);
        else side.set(price, size);
        applied += 1;
        lastApplied = entry;
      }

      if (refusal) {
        if (dropBook(state, refusal.reason)) resync.push(assetId);
        facts.push(
          refuse(
            assetId,
            state,
            refusal.reason,
            "price_change",
            sourceTimestampMs,
            ctx,
            refusal.detail
          )
        );
        continue;
      }
      if (applied === 0 || !lastApplied) continue;

      // WIRE_TOP_CHECK — compare after all of this message's changes for the token.
      const wireBid = toWireBest(lastApplied.best_bid);
      const wireAsk = toWireBest(lastApplied.best_ask);
      if (wireBid === "malformed" || wireAsk === "malformed") {
        if (dropBook(state, "malformed")) resync.push(assetId);
        facts.push(
          refuse(assetId, state, "malformed", "price_change", sourceTimestampMs, ctx, "best_bid_ask")
        );
        continue;
      }
      let wireTopMatched: boolean | null = null;
      // VENUE_TOP_PRUNES — drop levels the venue has already removed (matched or cancelled).
      let prunedLevels = 0;
      if (wireBid !== undefined) {
        for (const price of [...state.bids.keys()]) {
          if (wireBid === null || price > wireBid) {
            state.bids.delete(price);
            prunedLevels += 1;
          }
        }
      }
      if (wireAsk !== undefined) {
        for (const price of [...state.asks.keys()]) {
          if (wireAsk === null || price < wireAsk) {
            state.asks.delete(price);
            prunedLevels += 1;
          }
        }
      }
      if (wireBid !== undefined || wireAsk !== undefined) {
        const bid = bestOf(state.bids, "max")?.price ?? null;
        const ask = bestOf(state.asks, "min")?.price ?? null;
        const bidOk = wireBid === undefined || wireBid === bid;
        const askOk = wireAsk === undefined || wireAsk === ask;
        if (!bidOk || !askOk) {
          const detail = `rebuilt=${bid}/${ask} venue=${wireBid}/${wireAsk}`;
          if (dropBook(state, "book_desync")) resync.push(assetId);
          facts.push(
            refuse(assetId, state, "book_desync", "price_change", sourceTimestampMs, ctx, detail)
          );
          continue;
        }
        wireTopMatched = true;
      }
      facts.push(
        evaluate(
          assetId,
          state,
          "price_change",
          sourceTimestampMs,
          ctx,
          wireTopMatched,
          prunedLevels
        )
      );
    }

    return { facts, resync, ignored, unattributedMalformed: false };
  }

  function applyTickSizeChange(
    message: unknown,
    ctx: BookFrameContext
  ): BookTrackerApplyResult {
    const parsed = WsTickSizeChangeFrameSchema.safeParse(message);
    const tick = parsed.success ? toPrice(parsed.data.new_tick_size) : null;
    const sourceTimestampMs = parsed.success
      ? toTimestamp(parsed.data.timestamp)
      : null;
    if (!parsed.success || tick === null || sourceTimestampMs === null) {
      const assetId = (message as { asset_id?: unknown }).asset_id;
      if (typeof assetId !== "string") {
        return { facts: [], resync: [], ignored: [], unattributedMalformed: true };
      }
      const state = stateFor(assetId, null);
      if (!state) return EMPTY;
      const resync = dropBook(state, "malformed") ? [assetId] : [];
      return {
        facts: [
          refuse(assetId, state, "malformed", "tick_size_change", sourceTimestampMs, ctx, "tick_size")
        ],
        resync,
        ignored: [],
        unattributedMalformed: false,
      };
    }
    const state = stateFor(parsed.data.asset_id, parsed.data.market);
    if (!state) return EMPTY;
    state.tickSize = tick;
    if (!state.hasBook) {
      return {
        facts: [
          refuse(
            parsed.data.asset_id,
            state,
            state.dropReason ?? "no_snapshot",
            "tick_size_change",
            sourceTimestampMs,
            ctx
          )
        ],
        resync: [],
        ignored: [],
        unattributedMalformed: false,
      };
    }
    return {
      facts: [
        evaluate(parsed.data.asset_id, state, "tick_size_change", sourceTimestampMs, ctx, null),
      ],
      resync: [],
      ignored: [],
      unattributedMalformed: false,
    };
  }

  return {
    apply(message, ctx) {
      if (typeof message !== "object" || message === null) {
        return { facts: [], resync: [], ignored: [], unattributedMalformed: true };
      }
      const eventType = (message as { event_type?: unknown }).event_type;
      if (eventType === "book") return applyBook(message, ctx);
      if (eventType === "price_change") return applyPriceChange(message, ctx);
      if (eventType === "tick_size_change") return applyTickSizeChange(message, ctx);
      return { facts: [], resync: [], ignored: [], unattributedMalformed: false };
    },
    disconnect(ctx) {
      const facts: BookTopRead[] = [];
      for (const [tokenId, state] of states) {
        facts.push(
          refuse(tokenId, state, "disconnected", "disconnect", null, ctx)
        );
        state.bids.clear();
        state.asks.clear();
        state.hasBook = false;
        // The reconnect's initial subscribe frame re-snapshots every token.
        state.resyncRequested = false;
        state.dropReason = null;
        state.cursor = { ...UNSEQUENCED };
      }
      return facts;
    },
    remove(tokenId) {
      states.delete(tokenId);
    },
    current(tokenId) {
      return states.get(tokenId)?.last;
    },
    tokens() {
      return [...states.keys()];
    },
  };
}
