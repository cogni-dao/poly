// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/domain/book-top`
 * Purpose: The BookTop fact — top of one outcome token's CLOB book, rebuilt from market-channel `book` and `price_change` frames — and the pure freshness rule that refuses a stale one.
 * Scope: Pure types and pure functions. No I/O, no clock reads (callers pass `nowMonoMs`), no logging.
 * Invariants:
 *   - UNKNOWN_IS_UNAVAILABLE — a book that is missing, crossed, one-sided, stale, malformed, out of sequence or disagrees with the venue's own best bid/ask is a `BookTopUnavailable` with one named reason, never a zero or empty default (poly-architect §3.5).
 *   - AVAILABLE_IS_COMPLETE — an available BookTop always comes from a full `book` snapshot plus every later level change for that token, in order, on the same connection.
 *   - TWO_CLOCKS — `sourceTimestampMs` is the venue's frame time (wall clock, ms); `receivedAtMonoMs` is the local monotonic receive time used for every age check; `receivedAtWallMs` is kept only to measure venue-to-us lag.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine, https://docs.polymarket.com/market-data/realtime-data, work item task.1791071064
 * @public
 */

/** The book-top input of the pricing engine is stale after 5 s (market-maker-pricing-engine §Inputs). */
export const BOOK_TOP_STALE_AFTER_MS = 5_000;

/** Frame kind that produced a fact. */
export type BookTopTrigger =
  | "book"
  | "price_change"
  | "tick_size_change"
  | "disconnect";

/** Why a token's book is unavailable. One reason per fact. */
export type BookTopUnavailableReason =
  /** No full `book` snapshot has arrived on this connection yet. A book dropped for another reason keeps that reason until its resync snapshot arrives. */
  | "no_snapshot"
  /** The frame failed the wire schema or carried a price outside (0, 1) or a negative size. */
  | "malformed"
  /** One side of the book is empty. */
  | "one_sided"
  /** Best bid is at or above best ask. */
  | "crossed"
  /** The last change is older than the caller's stale bound. */
  | "stale"
  /** The rebuilt top disagrees with the `best_bid`/`best_ask` the venue sent with the change. */
  | "book_desync"
  /** A sequenced change skipped a number or changed publisher epoch (from the NEX cutover). */
  | "sequence_gap"
  /** The socket closed; every book is cleared until the next snapshot. */
  | "disconnected";

export const BOOK_TOP_UNAVAILABLE_REASONS = [
  "no_snapshot",
  "malformed",
  "one_sided",
  "crossed",
  "stale",
  "book_desync",
  "sequence_gap",
  "disconnected",
] as const satisfies readonly BookTopUnavailableReason[];

/** Depth and integrity markers for an available top. */
export interface BookTopQuality {
  /** Price levels with size > 0 on each side of the rebuilt book. */
  readonly bidLevels: number;
  readonly askLevels: number;
  /** True when the venue sent `epoch`/`seq` and the cursor is contiguous. */
  readonly sequenced: boolean;
  /** `true` when the venue's own best bid/ask on this change matched the rebuilt top; `null` when the frame carried none (a snapshot). */
  readonly wireTopMatched: boolean | null;
  /** Levels better than the venue's best bid/ask that this change pruned. The venue's best already reflects every removal at that timestamp, including removals it sends in a later message (matches and cancels); see VENUE_TOP_PRUNES. The size at the new top may stay stale until the next snapshot. */
  readonly prunedLevels: number;
}

/** One resting price level of an outcome token's CLOB book. */
export interface BookLevel {
  readonly price: number;
  readonly size: number;
}

/** Top of one outcome token's book. Prices are probabilities in (0, 1); sizes are shares. */
export interface BookTop {
  readonly tokenId: string;
  readonly conditionId: string;
  readonly bestBid: number;
  readonly bestBidSize: number;
  /** Sum of resting bid sizes where `price >= bestBid - 0.02 - 1e-9` (shadow telemetry). */
  readonly bidDepthWithin2c?: number;
  readonly bestAsk: number;
  readonly bestAskSize: number;
  /** Sum of resting ask sizes where `price <= bestAsk + 0.02 + 1e-9` (story.5071). */
  readonly askDepthWithin2c?: number;
  /** Up to 5 best resting bid levels sorted descending by price (story.5071). */
  readonly topBids?: readonly BookLevel[];
  /** Up to 5 best resting ask levels sorted ascending by price (story.5071). */
  readonly topAsks?: readonly BookLevel[];
  /** Venue tick from the snapshot or a later `tick_size_change`; `null` when the stream never stated it (read token metadata instead). */
  readonly tickSize: number | null;
  /** Venue frame timestamp, epoch ms. */
  readonly sourceTimestampMs: number;
  /** Local monotonic receive time (ms on the client's monotonic clock). */
  readonly receivedAtMonoMs: number;
  /** Local wall-clock receive time, epoch ms. Lag only; never an age check. */
  readonly receivedAtWallMs: number;
  readonly trigger: BookTopTrigger;
  /** Local socket generation: increments on every open. Facts from an older epoch are void. */
  readonly connectionEpoch: number;
  /** Venue publisher epoch and level-change number (NEX, from 2026-12-14); `null` before the cutover and on the subscribe snapshot. */
  readonly venueEpoch: string | null;
  readonly venueSeq: number | null;
  readonly quality: BookTopQuality;
}

export interface BookTopAvailable {
  readonly status: "available";
  readonly top: BookTop;
}

export interface BookTopUnavailable {
  readonly status: "unavailable";
  readonly tokenId: string;
  readonly conditionId: string | null;
  readonly reason: BookTopUnavailableReason;
  /** Short machine detail, e.g. `bid=0.52 ask=0.51`. */
  readonly detail?: string;
  readonly trigger: BookTopTrigger;
  /** Venue frame timestamp when the frame carried one, else `null`. */
  readonly sourceTimestampMs: number | null;
  readonly receivedAtMonoMs: number;
  readonly receivedAtWallMs: number;
  readonly connectionEpoch: number;
}

/** Transport liveness proof for one open `connectionEpoch`. */
export interface BookSocketLiveness {
  readonly connectionEpoch: number;
  readonly lastLiveMonoMs: number;
  readonly lastLiveWallMs: number;
}

/** One BookTop fact: an available top or a named refusal. */
export type BookTopRead = BookTopAvailable | BookTopUnavailable;

/**
 * Apply the stale bound at read time. An available top from the active
 * `connectionEpoch` keeps its freshness across quiet intervals while the
 * transport itself proves alive (`socketLiveness`); any other read passes
 * through or fails closed once older than `staleAfterMs`.
 */
export function assessBookTopFreshness(
  read: BookTopRead,
  nowMonoMs: number,
  staleAfterMs: number = BOOK_TOP_STALE_AFTER_MS,
  socketLiveness?: BookSocketLiveness | null
): BookTopRead {
  if (read.status !== "available") return read;
  const refreshed =
    socketLiveness !== undefined &&
    socketLiveness !== null &&
    socketLiveness.connectionEpoch === read.top.connectionEpoch &&
    Number.isFinite(socketLiveness.lastLiveMonoMs) &&
    Number.isFinite(socketLiveness.lastLiveWallMs) &&
    socketLiveness.lastLiveMonoMs > read.top.receivedAtMonoMs;
  const effectiveMonoMs = refreshed
    ? socketLiveness.lastLiveMonoMs
    : read.top.receivedAtMonoMs;
  const effectiveWallMs = refreshed
    ? Math.max(read.top.receivedAtWallMs, socketLiveness.lastLiveWallMs)
    : read.top.receivedAtWallMs;
  const ageMs = nowMonoMs - effectiveMonoMs;
  if (ageMs <= staleAfterMs) {
    if (!refreshed) return read;
    return {
      status: "available",
      top: {
        ...read.top,
        receivedAtMonoMs: effectiveMonoMs,
        receivedAtWallMs: effectiveWallMs,
      },
    };
  }
  return {
    status: "unavailable",
    tokenId: read.top.tokenId,
    conditionId: read.top.conditionId,
    reason: "stale",
    detail: `age_ms=${Math.round(ageMs)} bound_ms=${staleAfterMs}`,
    trigger: read.top.trigger,
    sourceTimestampMs: read.top.sourceTimestampMs,
    receivedAtMonoMs: effectiveMonoMs,
    receivedAtWallMs: effectiveWallMs,
    connectionEpoch: read.top.connectionEpoch,
  };
}
