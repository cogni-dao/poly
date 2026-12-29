// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/polymarket-book-facts`
 * Purpose: Prove the market facts of task.1791071064 — every recorded NBA `book` / `price_change` frame for both outcome tokens becomes a BookTop fact with source and receive time; crossed, one-sided, stale, malformed, desynced and out-of-sequence books refuse with a named reason; logs stay bounded; token metadata reads and caches per condition.
 * Scope: Fake-WebSocket replay of a committed live capture (`fixtures/polymarket-ws-nba-frames.json`, recorded by `scripts/quant/capture-ws-frames.mjs`) plus small inline frames. No network.
 * Invariants: BOOK_FACT_PER_FRAME, UNKNOWN_IS_UNAVAILABLE, BOOK_LOGS_BOUNDED, CACHE_PER_CONDITION, FEE_FROM_SCHEDULE.
 * Side-effects: fake timers only.
 * Links: https://docs.polymarket.com/market-data/realtime-data, https://docs.polymarket.com/nex/market-feed-sequencing, https://poly.cognidao.org/work/items/task.1791071064
 * @internal
 */

import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPolymarketTokenMetadataReader,
  createPolymarketWsClient,
  PolymarketClobPublicClient,
  POLYMARKET_BOOK_EVENTS,
  parseClobConditionMetadata,
  WS_LISTENER_ERROR_EVENT,
} from "../src/adapters/polymarket/index.js";
import {
  assessBookTopFreshness,
  type BookTopRead,
  type LoggerPort,
} from "../src/index.js";

type Listener = (event: unknown) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly sent: string[] = [];
  readonly url: string;
  readyState = 0;

  autoPong = true;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  send(data: string): void {
    this.sent.push(data);
    if (this.autoPong && data === "PING") {
      this.message("PONG");
    }
  }

  close(): void {
    this.readyState = 3;
    this.dispatch("close", { code: 1006, reason: "abnormal" });
  }

  open(): void {
    this.readyState = 1;
    this.dispatch("open", {});
  }

  message(data: unknown): void {
    this.dispatch("message", {
      data: typeof data === "string" ? data : JSON.stringify(data),
    });
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

interface LogLine {
  level: "debug" | "info" | "warn" | "error";
  obj: Record<string, unknown>;
}

function recordingLogger(lines: LogLine[]): LoggerPort {
  const logger: LoggerPort = {
    debug: (obj) => lines.push({ level: "debug", obj }),
    info: (obj) => lines.push({ level: "info", obj }),
    warn: (obj) => lines.push({ level: "warn", obj }),
    error: (obj) => lines.push({ level: "error", obj }),
    child: () => logger,
  };
  return logger;
}

interface RecordedFrame {
  recvWallMs: number;
  recvMonoMs: number;
  data: unknown;
}

interface Fixture {
  market: { conditionId: string; tokenIds: [string, string] };
  frames: RecordedFrame[];
}

const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/polymarket-ws-nba-frames.json", import.meta.url),
    "utf8"
  )
) as Fixture;

const CONDITION = "0x" + "ab".repeat(32);
const TOKEN_A = "1001";
const TOKEN_B = "1002";

function book(
  assetId: string,
  bids: Array<[string, string]>,
  asks: Array<[string, string]>,
  extra: Record<string, unknown> = {}
) {
  return {
    event_type: "book",
    market: CONDITION,
    asset_id: assetId,
    timestamp: "1796943610000",
    hash: "h",
    tick_size: "0.01",
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    ...extra,
  };
}

function change(
  assetId: string,
  price: string,
  size: string,
  side: "BUY" | "SELL",
  bestBid: string,
  bestAsk: string,
  extra: Record<string, unknown> = {}
) {
  return {
    event_type: "price_change",
    market: CONDITION,
    timestamp: "1796943611000",
    price_changes: [
      {
        asset_id: assetId,
        price,
        size,
        side,
        hash: "h",
        best_bid: bestBid,
        best_ask: bestAsk,
        ...extra,
      },
    ],
  };
}

/** A client wired to a controllable monotonic clock, opened and subscribed. */
function harness(
  tokens: readonly string[] = [TOKEN_A, TOKEN_B],
  lines: LogLine[] = []
) {
  let mono = 1_000;
  let wall = 1_796_943_612_000;
  const facts: BookTopRead[] = [];
  const client = createPolymarketWsClient({
    logger: recordingLogger(lines),
    webSocketCtor: FakeWebSocket,
    monotonicNow: () => mono,
    wallNow: () => wall,
  });
  client.onBook((read) => facts.push(read));
  for (const token of tokens) client.subscribeAsset(token);
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("socket was not constructed");
  socket.open();
  return {
    client,
    socket,
    facts,
    lines,
    setClock(nextMono: number, nextWall = wall) {
      mono = nextMono;
      wall = nextWall;
    },
  };
}

function tokenOf(read: BookTopRead): string {
  return read.status === "available" ? read.top.tokenId : read.tokenId;
}

afterEach(() => {
  vi.useRealTimers();
  FakeWebSocket.instances = [];
});

describe("recorded NBA frames → BookTop facts", () => {
  const [tokenA, tokenB] = fixture.market.tokenIds;

  /** One expected fact per token a frame touches, in first-touch order. */
  const expected = fixture.frames.flatMap((frame) => {
    const messages = Array.isArray(frame.data) ? frame.data : [frame.data];
    return messages.flatMap((raw) => {
      const msg = raw as {
        event_type?: string;
        asset_id?: string;
        timestamp?: string;
        price_changes?: Array<{ asset_id: string }>;
      };
      if (msg.event_type === "book") {
        return [{ tokenId: msg.asset_id, frame, msg }];
      }
      if (msg.event_type === "price_change") {
        const ids = [...new Set(msg.price_changes?.map((c) => c.asset_id))];
        return ids.map((tokenId) => ({ tokenId, frame, msg }));
      }
      return [];
    });
  });

  it("the fixture holds book and price_change frames for both outcome tokens", () => {
    const types = new Set(
      expected.map((e) => (e.msg as { event_type: string }).event_type)
    );
    expect(types).toEqual(new Set(["book", "price_change"]));
    expect(new Set(expected.map((e) => e.tokenId))).toEqual(
      new Set([tokenA, tokenB])
    );
    expect(expected.length).toBeGreaterThan(20);
  });

  it("every frame becomes one available BookTop per token with source and receive time", async () => {
    const { client, socket, facts, setClock } = harness([tokenA, tokenB]);
    for (const frame of fixture.frames) {
      setClock(frame.recvMonoMs, frame.recvWallMs);
      socket.message(frame.data);
    }

    expect(facts).toHaveLength(expected.length);
    facts.forEach((read, i) => {
      const want = expected[i];
      if (!want) throw new Error(`no expectation for fact ${i}`);
      expect(read.status, `fact ${i}`).toBe("available");
      if (read.status !== "available") return;
      const { top } = read;
      expect(top.tokenId).toBe(want.tokenId);
      expect(top.conditionId).toBe(fixture.market.conditionId);
      expect(top.trigger).toBe(
        (want.msg as { event_type: string }).event_type
      );
      expect(top.sourceTimestampMs).toBe(
        Number((want.msg as { timestamp: string }).timestamp)
      );
      expect(top.receivedAtMonoMs).toBe(want.frame.recvMonoMs);
      expect(top.receivedAtWallMs).toBe(want.frame.recvWallMs);
      expect(top.connectionEpoch).toBe(1);
      expect(top.bestBid).toBeLessThan(top.bestAsk);
      expect(top.bestBidSize).toBeGreaterThan(0);
      expect(top.bestAskSize).toBeGreaterThan(0);
      expect(top.tickSize).toBe(0.01);
      expect(top.quality.wireTopMatched).toBe(
        top.trigger === "price_change" ? true : null
      );
    });

    // The last venue best bid/ask per token equals the rebuilt top.
    for (const tokenId of [tokenA, tokenB]) {
      const lastChange = fixture.frames
        .flatMap((f) => (Array.isArray(f.data) ? f.data : [f.data]))
        .flatMap(
          (m) =>
            (m as { price_changes?: Array<Record<string, string>> })
              .price_changes ?? []
        )
        .filter((c) => c.asset_id === tokenId)
        .at(-1);
      const last = facts.filter((f) => tokenOf(f) === tokenId).at(-1);
      expect(lastChange).toBeDefined();
      expect(last).toMatchObject({
        status: "available",
        top: {
          bestBid: Number(lastChange?.best_bid),
          bestAsk: Number(lastChange?.best_ask),
        },
      });
      // getBookTop serves the same fact, subject to the stale bound.
      const served = client.getBookTop(tokenId);
      expect(served).not.toBeNull();
    }

    await client.close();
  });

  it("replay logs no line per frame, then one summary per token per minute", async () => {
    vi.useFakeTimers();
    const lines: LogLine[] = [];
    const { client, socket, setClock } = harness([tokenA, tokenB], lines);
    const before = lines.length;
    for (const frame of fixture.frames) {
      setClock(frame.recvMonoMs, frame.recvWallMs);
      socket.message(frame.data);
    }
    const bookLines = (from: number) =>
      lines
        .slice(from)
        .filter((l) => String(l.obj.event).startsWith("poly.market_data.book"));
    expect(bookLines(before)).toEqual([]);

    vi.advanceTimersByTime(60_000);
    const summaries = bookLines(before).filter(
      (l) => l.obj.event === POLYMARKET_BOOK_EVENTS.summary
    );
    expect(summaries.map((l) => l.obj.token_id).sort()).toEqual(
      [tokenA, tokenB].sort()
    );
    const total = summaries.reduce((n, l) => n + Number(l.obj.frames), 0);
    expect(total).toBe(expected.length);
    expect(summaries.every((l) => l.level === "info")).toBe(true);

    await client.close();
  });
});

describe("refusals carry a named reason, never a default", () => {
  it("refuses a crossed book", async () => {
    const { client, socket, facts } = harness();
    socket.message(book(TOKEN_A, [["0.55", "10"]], [["0.50", "10"]]));
    expect(facts).toEqual([
      expect.objectContaining({
        status: "unavailable",
        tokenId: TOKEN_A,
        reason: "crossed",
        detail: "bid=0.55 ask=0.5",
        sourceTimestampMs: 1796943610000,
        receivedAtMonoMs: 1_000,
      }),
    ]);
    await client.close();
  });

  it("refuses a one-sided book", async () => {
    const { client, socket, facts } = harness();
    socket.message(book(TOKEN_A, [["0.40", "10"]], []));
    expect(facts[0]).toMatchObject({
      status: "unavailable",
      reason: "one_sided",
    });
    await client.close();
  });

  it("refuses a stale book after the 5 s bound and accepts it at the bound", async () => {
    const { client, socket, facts, setClock } = harness();
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    expect(facts[0]).toMatchObject({
      status: "available",
      top: { bestBid: 0.4, bestBidSize: 10, bestAsk: 0.42, bestAskSize: 7 },
    });

    setClock(6_000);
    expect(client.getBookTop(TOKEN_A)?.status).toBe("available");
    setClock(6_001);
    expect(client.getBookTop(TOKEN_A)).toMatchObject({
      status: "unavailable",
      reason: "stale",
      detail: "age_ms=5001 bound_ms=5000",
    });
    expect(client.getBookTop("never-seen")).toBeNull();
    await client.close();
  });

  it("refuses a malformed change and resyncs without touching refcounts", async () => {
    const { client, socket, facts } = harness();
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    const sentBefore = socket.sent.length;
    socket.message(change(TOKEN_A, "1.5", "3", "BUY", "0.40", "0.42"));

    expect(facts.at(-1)).toMatchObject({
      status: "unavailable",
      reason: "malformed",
      detail: "level",
    });
    expect(socket.sent.slice(sentBefore).map((f) => JSON.parse(f))).toEqual([
      { assets_ids: [TOKEN_A], operation: "unsubscribe" },
      { assets_ids: [TOKEN_A], operation: "subscribe" },
    ]);
    expect(client.listAssets()).toEqual([TOKEN_A, TOKEN_B]);

    // Changes before the resync snapshot keep the drop reason, without a second resync.
    socket.message(change(TOKEN_A, "0.41", "3", "BUY", "0.41", "0.42"));
    expect(facts.at(-1)).toMatchObject({
      reason: "malformed",
      detail: "awaiting_resync_snapshot",
    });
    expect(socket.sent).toHaveLength(sentBefore + 2);

    // The resync snapshot restores the token.
    socket.message(book(TOKEN_A, [["0.41", "3"]], [["0.42", "7"]]));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: { bestBid: 0.41 },
    });
    await client.close();
  });

  it("a size-0 change removes the level and the top moves (valid control)", async () => {
    const { client, socket, facts } = harness();
    socket.message(
      book(TOKEN_A, [["0.39", "4"], ["0.40", "10"]], [["0.42", "7"], ["0.43", "1"]])
    );
    socket.message(change(TOKEN_A, "0.40", "0", "BUY", "0.39", "0.42"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.39,
        bestBidSize: 4,
        bestAsk: 0.42,
        quality: { bidLevels: 1, askLevels: 2, wireTopMatched: true },
      },
    });
    await client.close();
  });

  it("refuses a frame that fails the wire schema", async () => {
    const { client, socket, facts } = harness();
    socket.message({ ...book(TOKEN_A, [], []), bids: "not-an-array" });
    expect(facts[0]).toMatchObject({
      status: "unavailable",
      tokenId: TOKEN_A,
      reason: "malformed",
      detail: "schema",
    });
    await client.close();
  });

  it("refuses a change whose venue best bid disagrees with the rebuilt book", async () => {
    const { client, socket, facts } = harness();
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42"));
    expect(facts.at(-1)).toMatchObject({
      status: "unavailable",
      reason: "book_desync",
      detail: "rebuilt=0.4/0.42 venue=0.41/0.42",
    });
    await client.close();
  });

  it("refuses a change before any snapshot", async () => {
    const { client, socket, facts } = harness();
    socket.message(change(TOKEN_B, "0.39", "5", "BUY", "0.39", "0.42"));
    expect(facts[0]).toMatchObject({
      status: "unavailable",
      tokenId: TOKEN_B,
      reason: "no_snapshot",
    });
    await client.close();
  });

  it("follows the NEX sequence cursor: adopt, apply, drop duplicate, refuse a gap", async () => {
    const { client, socket, facts } = harness();
    const epoch = "019b1a6e-4c2f-7a3d-8e51-3f9c0b7d2a64";
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    socket.message(
      change(TOKEN_A, "0.41", "2", "BUY", "0.41", "0.42", { epoch, seq: 41 })
    );
    socket.message(
      change(TOKEN_A, "0.41", "3", "BUY", "0.41", "0.42", { epoch, seq: 42 })
    );
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.41,
        bestBidSize: 3,
        venueEpoch: epoch,
        venueSeq: 42,
        quality: { sequenced: true },
      },
    });
    const count = facts.length;
    socket.message(
      change(TOKEN_A, "0.41", "9", "BUY", "0.41", "0.42", { epoch, seq: 42 })
    );
    expect(facts).toHaveLength(count);
    socket.message(
      change(TOKEN_A, "0.41", "9", "BUY", "0.41", "0.42", { epoch, seq: 44 })
    );
    expect(facts.at(-1)).toMatchObject({
      status: "unavailable",
      reason: "sequence_gap",
      detail: "expected=43 got=44",
    });
    await client.close();
  });

  it("clears every book on disconnect and stamps the next connection epoch", async () => {
    vi.useFakeTimers();
    const lines: LogLine[] = [];
    const { client, socket, facts } = harness([TOKEN_A, TOKEN_B], lines);
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    socket.message(book(TOKEN_B, [["0.57", "10"]], [["0.59", "7"]]));
    socket.close();

    expect(facts.slice(-2).map((f) => [tokenOf(f), f.status])).toEqual([
      [TOKEN_A, "unavailable"],
      [TOKEN_B, "unavailable"],
    ]);
    expect(client.getBookTop(TOKEN_A)).toMatchObject({ reason: "disconnected" });
    const disconnectLogs = lines.filter(
      (l) =>
        l.obj.event === POLYMARKET_BOOK_EVENTS.refused &&
        l.obj.reason === "disconnected"
    );
    expect(disconnectLogs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    const next = FakeWebSocket.instances.at(-1);
    if (!next || next === socket) throw new Error("no reconnect");
    next.open();
    next.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: { connectionEpoch: 2 },
    });
    await client.close();
  });

  it("logs a refusal once per transition, not once per frame", async () => {
    const lines: LogLine[] = [];
    const { client, socket } = harness([TOKEN_A], lines);
    for (let i = 0; i < 5; i += 1) {
      socket.message(book(TOKEN_A, [["0.55", "10"]], [["0.50", "10"]]));
    }
    socket.message(book(TOKEN_A, [["0.40", "10"]], []));
    const refused = lines.filter(
      (l) => l.obj.event === POLYMARKET_BOOK_EVENTS.refused
    );
    expect(refused.map((l) => l.obj.reason)).toEqual(["crossed", "one_sided"]);
    await client.close();
  });

  it("keeps last_trade_price on onTrade beside book facts in one message", async () => {
    const { client, socket, facts } = harness();
    const trades: unknown[] = [];
    client.onTrade((t) => trades.push(t));
    socket.message([
      book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]),
      {
        event_type: "last_trade_price",
        market: CONDITION,
        asset_id: TOKEN_A,
        price: "0.42",
        size: "5",
        side: "BUY",
        timestamp: "1796943610001",
        fee_rate_bps: "0",
      },
    ]);
    expect(facts).toHaveLength(1);
    expect(trades).toEqual([
      expect.objectContaining({ asset_id: TOKEN_A, price: 0.42, side: "BUY" }),
    ]);
    await client.close();
  });

  it("assessBookTopFreshness passes refusals through unchanged", () => {
    const refusal: BookTopRead = {
      status: "unavailable",
      tokenId: TOKEN_A,
      conditionId: CONDITION,
      reason: "crossed",
      trigger: "book",
      sourceTimestampMs: 1,
      receivedAtMonoMs: 0,
      receivedAtWallMs: 1,
      connectionEpoch: 1,
    };
    expect(assessBookTopFreshness(refusal, 1_000_000)).toBe(refusal);
  });

  it("refreshes quiet available books via matching-epoch PONG liveness, but ignores mismatched epochs or resyncing tokens", async () => {
    vi.useFakeTimers();
    const lines: LogLine[] = [];
    const { client, socket, setClock } = harness([TOKEN_A, TOKEN_B], lines);
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    socket.message(book(TOKEN_B, [["0.58", "10"]], [["0.60", "7"]]));

    // Advance 12s with only PONG frames on an open socket: quiet books stay available.
    setClock(10_500, 1_796_943_621_500);
    socket.message("PONG");
    setClock(13_000, 1_796_943_624_000);
    const liveTop = client.getBookTop(TOKEN_A);
    expect(liveTop).toMatchObject({
      status: "available",
      top: {
        receivedAtMonoMs: 10_500,
        receivedAtWallMs: 1_796_943_621_500,
        connectionEpoch: 1,
      },
    });

    // If the token drops into resyncPending, liveness cannot revive it until resync finishes.
    socket.message(change(TOKEN_B, "1.5", "3", "BUY", "0.58", "0.60"));
    expect(client.getBookTop(TOKEN_B)).toMatchObject({
      status: "unavailable",
      reason: "malformed",
    });

    // Epoch mismatch: pure assessBookTopFreshness refuses liveness from another connectionEpoch.
    if (liveTop?.status === "available") {
      expect(
        assessBookTopFreshness(liveTop, 16_000, 5_000, {
          connectionEpoch: 2,
          lastLiveMonoMs: 15_500,
          lastLiveWallMs: 1_796_943_626_500,
        })
      ).toMatchObject({ status: "unavailable", reason: "stale" });
    }

    // Advance 60s summary interval while PONG keeps TOKEN_A quiet & available.
    await vi.advanceTimersByTimeAsync(60_000);
    const quietSummary = lines.find(
      (l) =>
        l.obj.event === POLYMARKET_BOOK_EVENTS.summary &&
        l.obj.token_id === TOKEN_A
    );
    expect(quietSummary?.obj).toMatchObject({
      status: "available",
      reason: null,
      // setClock holds mono=13_000 while PONG ticks update lastSocketLiveMonoMs -> age_ms=0 (<< 5_000).
      age_ms: 0,
      resync_pending: false,
    });

    // Silent socket past pongTimeout disconnects immediately with reason=disconnected.
    socket.autoPong = false;
    setClock(15_600, 1_796_943_626_600);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.getBookTop(TOKEN_A)).toMatchObject({
      status: "unavailable",
      reason: "disconnected",
    });

    await client.close();
  });
});

describe("review defects (PR #441 Standards: H1, H2, H3)", () => {
  const subscribeFrames = (socket: FakeWebSocket, from = 0) =>
    socket.sent
      .slice(from)
      .filter((f) => f.startsWith("{"))
      .map((f) => JSON.parse(f) as { operation?: string });

  it("H1: a throwing onBook listener neither blocks the resync nor the reconnect", async () => {
    vi.useFakeTimers();
    const lines: LogLine[] = [];
    const { client, socket } = harness([TOKEN_A], lines);
    client.onBook(() => {
      throw new Error("consumer bug");
    });

    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    const sentBefore = socket.sent.length;
    socket.message(change(TOKEN_A, "1.5", "3", "BUY", "0.40", "0.42"));
    expect(subscribeFrames(socket, sentBefore)).toEqual([
      { assets_ids: [TOKEN_A], operation: "unsubscribe" },
      { assets_ids: [TOKEN_A], operation: "subscribe" },
    ]);
    socket.message(book(TOKEN_A, [["0.41", "3"]], [["0.42", "7"]]));
    expect(client.getBookTop(TOKEN_A)).toMatchObject({ status: "available" });
    expect(
      lines.filter((l) => l.obj.event === POLYMARKET_BOOK_EVENTS.listenerError)
    ).toHaveLength(1);

    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await client.close();
  });

  it("H2: frames for an unsubscribed token leave no state, no read and no summary", async () => {
    vi.useFakeTimers();
    const lines: LogLine[] = [];
    const { client, socket, facts } = harness([TOKEN_A, TOKEN_B], lines);
    client.unsubscribeAsset(TOKEN_B);

    // In flight after the unsubscribe, a sibling in a shared change, and a stranger.
    socket.message(book(TOKEN_B, [["0.57", "10"]], [["0.59", "7"]]));
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    socket.message({
      ...change(TOKEN_A, "0.41", "2", "BUY", "0.41", "0.42"),
      price_changes: [
        { asset_id: TOKEN_A, price: "0.41", size: "2", side: "BUY", best_bid: "0.41", best_ask: "0.42" },
        { asset_id: TOKEN_B, price: "0.59", size: "2", side: "SELL", best_bid: "0.57", best_ask: "0.59" },
      ],
    });
    socket.message(book("999", [["0.10", "1"]], [["0.20", "1"]]));

    expect(new Set(facts.map(tokenOf))).toEqual(new Set([TOKEN_A]));
    expect(client.getBookTop(TOKEN_B)).toBeNull();
    expect(client.getBookTop("999")).toBeNull();
    vi.advanceTimersByTime(60_000);
    const summaries = lines.filter(
      (l) => l.obj.event === POLYMARKET_BOOK_EVENTS.summary
    );
    expect(summaries.map((l) => l.obj.token_id)).toEqual([TOKEN_A]);
    await client.close();
  });

  it("H3: a token that desyncs on every snapshot gets bounded resyncs and log lines", async () => {
    vi.useFakeTimers();
    const lines: LogLine[] = [];
    const { client, socket } = harness([TOKEN_A], lines);
    const sentBefore = socket.sent.length;
    const linesBefore = lines.length;

    // 50 cycles over 10 s: a snapshot, then a change the venue disagrees with.
    for (let cycle = 0; cycle < 50; cycle += 1) {
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42"));
      await vi.advanceTimersByTimeAsync(200);
    }

    // Cooldowns 2 s, 4 s, 8 s → resyncs at t=0, ~2 s and ~6 s only.
    const resyncFrames = subscribeFrames(socket, sentBefore);
    expect(resyncFrames.length).toBeLessThanOrEqual(6);
    expect(resyncFrames.length).toBeGreaterThanOrEqual(4);
    const storm = lines
      .slice(linesBefore)
      .filter(
        (l) =>
          String(l.obj.event).startsWith("poly.market_data.book") ||
          l.obj.event === "poly.wallet_watch.ws.subscribe"
      );
    expect(storm.map((l) => l.obj.event)).toEqual([
      POLYMARKET_BOOK_EVENTS.refused,
    ]);
    // Held between resyncs, the token stays refused with the drop reason.
    expect(client.getBookTop(TOKEN_A)).toMatchObject({ reason: "book_desync" });

    await vi.advanceTimersByTimeAsync(60_000);
    const summary = lines.find(
      (l) => l.obj.event === POLYMARKET_BOOK_EVENTS.summary
    );
    // Still wanted after the last desync, the resync keeps retrying on the cooldown.
    // The minute summary carries the resync count instead of a line per resync.
    expect(Number(summary?.obj.resyncs)).toBeGreaterThanOrEqual(resyncFrames.length / 2);
    expect(Number(summary?.obj.resyncs)).toBeLessThanOrEqual(
      subscribeFrames(socket, sentBefore).length / 2
    );
    expect(subscribeFrames(socket, sentBefore).length).toBeLessThanOrEqual(12);
    await client.close();
  });

  it("H3: a resync whose snapshot never arrives is re-sent after the cooldown", async () => {
    vi.useFakeTimers();
    const { client, socket } = harness([TOKEN_A]);
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    const sentBefore = socket.sent.length;
    socket.message(change(TOKEN_A, "1.5", "3", "BUY", "0.40", "0.42"));
    expect(subscribeFrames(socket, sentBefore)).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(subscribeFrames(socket, sentBefore)).toHaveLength(4);

    socket.message(book(TOKEN_A, [["0.41", "3"]], [["0.42", "7"]]));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(subscribeFrames(socket, sentBefore)).toHaveLength(4);
    expect(client.getBookTop(TOKEN_A)).toMatchObject({ status: "available" });
    await client.close();
  });
});

const lopsided = JSON.parse(
  readFileSync(
    new URL("./fixtures/polymarket-ws-nba-lopsided-frames.json", import.meta.url),
    "utf8"
  )
) as Fixture;

describe("book-feed follow-ups (task.1791071069)", () => {
  const sent = (socket: FakeWebSocket, from = 0) =>
    socket.sent
      .slice(from)
      .filter((f) => f.startsWith("{"))
      .map((f) => JSON.parse(f) as { operation?: string });

  it("replays a live lopsided in-game book with zero refusals: matched-away levels are pruned", async () => {
    const [tokenA, tokenB] = lopsided.market.tokenIds;
    const { client, socket, facts, setClock } = harness([tokenA, tokenB]);
    const sentBefore = socket.sent.length;
    for (const frame of lopsided.frames) {
      setClock(frame.recvMonoMs, frame.recvWallMs);
      socket.message(frame.data);
    }
    const refused = facts.filter((f) => f.status === "unavailable");
    expect(refused).toEqual([]);
    const pruned = facts.filter(
      (f) => f.status === "available" && f.top.quality.prunedLevels > 0
    );
    expect(pruned.length).toBeGreaterThanOrEqual(5);
    expect(
      facts.every(
        (f) =>
          f.status === "available" &&
          (f.top.trigger !== "price_change" || f.top.quality.wireTopMatched === true)
      )
    ).toBe(true);
    expect(sent(socket, sentBefore)).toEqual([]);
    await client.close();
  });

  it("an event split across two messages stays available; a venue level we never saw is a desync", async () => {
    const { client, socket, facts } = harness();
    socket.message(book(TOKEN_A, [["0.39", "4"], ["0.40", "10"]], [["0.42", "7"]]));
    // The venue's best bid already reflects removing 0.40, which arrives next.
    socket.message(change(TOKEN_A, "0.38", "5", "BUY", "0.39", "0.42"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: { bestBid: 0.39, bestBidSize: 4, quality: { prunedLevels: 1 } },
    });
    socket.message(change(TOKEN_A, "0.40", "0", "BUY", "0.39", "0.42"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: { bestBid: 0.39, quality: { prunedLevels: 0 } },
    });
    // A venue best above everything we hold is liquidity we never saw.
    socket.message(change(TOKEN_A, "0.38", "6", "BUY", "0.41", "0.42"));
    expect(facts.at(-1)).toMatchObject({
      status: "unavailable",
      reason: "book_desync",
      detail: "rebuilt=0.39/0.42 venue=0.41/0.42",
    });
    await client.close();
  });

  it("J-A: a consistent-then-desync pattern resyncs at most once per cooldown step", async () => {
    vi.useFakeTimers();
    const { client, socket, setClock } = harness([TOKEN_A]);
    const sentBefore = socket.sent.length;
    let mono = 1_000;
    // Every 300 ms for 10 s: a snapshot, one consistent change, then a desync.
    for (let cycle = 0; cycle < 34; cycle += 1) {
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      socket.message(change(TOKEN_A, "0.40", "11", "BUY", "0.40", "0.42"));
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42"));
      mono += 300;
      setClock(mono);
      await vi.advanceTimersByTimeAsync(300);
    }
    // Cooldowns 2 s, 4 s, 8 s → resyncs near t=0, 2 s and 6 s; never one per 2 s.
    const resyncPairs = sent(socket, sentBefore).length / 2;
    expect(resyncPairs).toBeGreaterThanOrEqual(2);
    expect(resyncPairs).toBeLessThanOrEqual(3);
    await client.close();
  });

  it("J-A: the cooldown resets only after the book stays consistent for the current cooldown", async () => {
    const run = async (consistentForMs: number) => {
      vi.useFakeTimers();
      FakeWebSocket.instances = [];
      const { client, socket, setClock } = harness([TOKEN_A]);
      const sentBefore = socket.sent.length;
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42")); // resync 1, cooldown 2 s
      await vi.advanceTimersByTimeAsync(100);
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      setClock(10_000);
      socket.message(change(TOKEN_A, "0.40", "11", "BUY", "0.40", "0.42"));
      setClock(10_000 + consistentForMs);
      socket.message(change(TOKEN_A, "0.40", "12", "BUY", "0.40", "0.42"));
      await vi.advanceTimersByTimeAsync(2_000);
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42")); // resync 2
      await vi.advanceTimersByTimeAsync(100);
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42")); // held
      await vi.advanceTimersByTimeAsync(2_000);
      const pairs = sent(socket, sentBefore).length / 2;
      await client.close();
      vi.useRealTimers();
      return pairs;
    };
    // Consistent for the 2 s cooldown: reset, so resync 3 follows after 2 s.
    expect(await run(2_000)).toBe(3);
    // Consistent for 1 s only: no reset, the cooldown is 4 s, resync 3 is still held.
    expect(await run(1_000)).toBe(2);
  });

  it("J-A: snapshots after trades do not break a consistent run; the next resync follows the 2 s base cooldown", async () => {
    const run = async (snapshotBreaksRun: boolean) => {
      vi.useFakeTimers();
      FakeWebSocket.instances = [];
      const { client, socket, setClock } = harness([TOKEN_A]);
      const sentBefore = socket.sent.length;
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42")); // resync 1, cooldown 2 s
      await vi.advanceTimersByTimeAsync(100);
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      // Consistent changes for 2.1 s with an available post-trade book every 1 s.
      for (let t = 0; t <= 2_100; t += 300) {
        setClock(10_000 + t);
        if (t % 900 === 0 && t > 0) {
          socket.message(
            snapshotBreaksRun
              ? book(TOKEN_A, [["0.40", "10"]], [["0.40", "7"]]) // crossed: a refusal
              : book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]])
          );
        }
        socket.message(change(TOKEN_A, "0.40", String(11 + t), "BUY", "0.40", "0.42"));
      }
      await vi.advanceTimersByTimeAsync(2_000);
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42")); // resync 2
      await vi.advanceTimersByTimeAsync(100);
      socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
      socket.message(change(TOKEN_A, "0.39", "5", "BUY", "0.41", "0.42")); // held until 2 s
      await vi.advanceTimersByTimeAsync(2_000);
      const pairs = sent(socket, sentBefore).length / 2;
      await client.close();
      vi.useRealTimers();
      return pairs;
    };
    // Available snapshots keep the run: reset, resync 3 follows after 2 s.
    expect(await run(false)).toBe(3);
    // A refused snapshot breaks the run: no reset, the 4 s cooldown holds resync 3.
    expect(await run(true)).toBe(2);
  });

  it("a venue side reported empty (0 or 1) prunes that side and refuses one_sided, not book_desync", async () => {
    const { client, socket, facts } = harness();
    socket.message(book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]));
    socket.message(change(TOKEN_A, "0.43", "5", "SELL", "0", "0.42"));
    expect(facts.at(-1)).toMatchObject({ status: "unavailable", reason: "one_sided" });
    socket.message(book(TOKEN_B, [["0.40", "10"]], [["0.42", "7"]]));
    socket.message(change(TOKEN_B, "0.39", "5", "BUY", "0.40", "1"));
    expect(facts.at(-1)).toMatchObject({
      status: "unavailable",
      tokenId: TOKEN_B,
      reason: "one_sided",
      detail: "bid_levels=2 ask_levels=0",
    });
    await client.close();
  });

  it("J-B: a throwing trade listener does not drop book frames in the same message", async () => {
    const lines: LogLine[] = [];
    const { client, socket, facts } = harness([TOKEN_A], lines);
    client.onTrade(() => {
      throw new Error("trade consumer bug");
    });
    socket.message([
      {
        event_type: "last_trade_price",
        market: CONDITION,
        asset_id: TOKEN_A,
        price: "0.42",
        size: "5",
        side: "BUY",
        timestamp: "1796943610001",
      },
      book(TOKEN_A, [["0.40", "10"]], [["0.42", "7"]]),
    ]);
    expect(facts).toHaveLength(1);
    expect(
      lines.filter(
        (l) => l.obj.event === WS_LISTENER_ERROR_EVENT && l.obj.listener === "trade"
      )
    ).toHaveLength(1);
    await client.close();
  });

  it("J-B: a throwing state listener does not stop the reconnect", async () => {
    vi.useFakeTimers();
    const { client, socket } = harness([TOKEN_A]);
    client.onState(() => {
      throw new Error("state consumer bug");
    });
    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    await client.close();
  });

  it("P6: the last unsubscribe writes the token's final summary", async () => {
    vi.useFakeTimers();
    const lines: LogLine[] = [];
    const { client, socket } = harness([TOKEN_A], lines);
    socket.message(book(TOKEN_A, [["0.55", "10"]], [["0.50", "10"]]));
    socket.message(book(TOKEN_A, [["0.55", "10"]], [["0.50", "10"]]));
    client.unsubscribeAsset(TOKEN_A);
    const finals = lines.filter(
      (l) => l.obj.event === POLYMARKET_BOOK_EVENTS.summary
    );
    expect(finals).toEqual([
      expect.objectContaining({
        obj: expect.objectContaining({
          token_id: TOKEN_A,
          final: true,
          frames: 2,
          refused: { crossed: 2 },
        }),
      }),
    ]);
    vi.advanceTimersByTime(60_000);
    expect(
      lines.filter((l) => l.obj.event === POLYMARKET_BOOK_EVENTS.summary)
    ).toHaveLength(1);
    await client.close();
  });

  it("J-C: a 2xx JSON null body is malformed, not http_error", async () => {
    const nullBody = (async () =>
      new Response("null", { status: 200 })) as typeof fetch;
    const client = new PolymarketClobPublicClient({ fetch: nullBody });
    expect(
      await client.getConditionMetadata(
        "0xe5452abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186718"
      )
    ).toMatchObject({ ok: false, reason: "malformed" });
  });
});

// Live shapes read 2026-12-10 from clob.polymarket.com for nba-cle-mia-2026-12-10 (trimmed).
const CLE_MIA = "0xe5452abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186718";
const CLE = "55951334742819832417908353635504101585649649532376881575066367742283377976964";
const MIA = "56700973662201434601100837432812513130261736688561775112734939251238504188637";
const marketsBody = {
  accepting_orders: true,
  closed: false,
  minimum_order_size: 5,
  minimum_tick_size: 0.01,
  condition_id: CLE_MIA,
  maker_base_fee: 1000,
  taker_base_fee: 1000,
  neg_risk: false,
  tokens: [
    { token_id: CLE, outcome: "Cavaliers", price: 0.475, winner: false },
    { token_id: MIA, outcome: "Heat", price: 0.525, winner: false },
  ],
  version: "v1",
};
const clobMarketsBody = {
  c: CLE_MIA,
  mos: 5,
  mts: 0.01,
  mbf: 1000,
  tbf: 1000,
  ao: true,
  fd: { r: 0.05, e: 1, to: true },
  v: "v1",
};

describe("token metadata", () => {
  it("parses tick, min size, negRisk, accepting, closed and the fd fee schedule", () => {
    expect(parseClobConditionMetadata(CLE_MIA, marketsBody, clobMarketsBody)).toEqual({
      ok: true,
      value: {
        conditionId: CLE_MIA,
        tickSize: 0.01,
        minOrderSize: 5,
        negRisk: false,
        acceptingOrders: true,
        closed: false,
        feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
        tokens: [
          { tokenId: CLE, outcome: "Cavaliers" },
          { tokenId: MIA, outcome: "Heat" },
        ],
      },
    });
  });

  it("reads fd null as fees disabled and a missing field as malformed", () => {
    const disabled = parseClobConditionMetadata(CLE_MIA, marketsBody, {
      ...clobMarketsBody,
      fd: null,
    });
    expect(disabled.ok && disabled.value.feeSchedule).toBeNull();

    const { fd: _fd, ...noFd } = clobMarketsBody;
    expect(parseClobConditionMetadata(CLE_MIA, marketsBody, noFd)).toEqual({
      ok: false,
      reason: "malformed",
      detail: "fd",
    });
    const { minimum_tick_size: _t, ...noTick } = marketsBody;
    expect(parseClobConditionMetadata(CLE_MIA, noTick, clobMarketsBody)).toEqual({
      ok: false,
      reason: "malformed",
      detail: "minimum_tick_size",
    });
  });

  it("caches per condition, serves both tokens from one read, and refuses a foreign token", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      const body = url.includes("/clob-markets/") ? clobMarketsBody : marketsBody;
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    let now = 1_000;
    const reader = createPolymarketTokenMetadataReader({
      source: new PolymarketClobPublicClient({ fetch: fetchImpl }),
      now: () => now,
    });

    const [cle, mia] = await Promise.all([
      reader.read(CLE_MIA, CLE),
      reader.read(CLE_MIA, MIA),
    ]);
    expect(cle).toMatchObject({
      status: "available",
      source: "clob",
      metadata: { tokenId: CLE, outcome: "Cavaliers", tickSize: 0.01, minOrderSize: 5 },
    });
    expect(mia).toMatchObject({ status: "available", metadata: { outcome: "Heat" } });
    expect(urls).toHaveLength(2);

    expect(await reader.read(CLE_MIA, MIA)).toMatchObject({ source: "cache" });
    expect(await reader.read(CLE_MIA, "999")).toMatchObject({
      status: "unavailable",
      reason: "token_not_in_market",
    });
    expect(urls).toHaveLength(2);

    now += 600_001;
    expect(await reader.read(CLE_MIA, CLE)).toMatchObject({ source: "clob" });
    expect(urls).toHaveLength(4);
  });

  it("maps a non-JSON 2xx body to malformed and lets one caller abort alone", async () => {
    const notJson = (async () =>
      new Response("<html>cf</html>", { status: 200 })) as typeof fetch;
    const bad = createPolymarketTokenMetadataReader({
      source: new PolymarketClobPublicClient({ fetch: notJson }),
    });
    expect(await bad.read(CLE_MIA, CLE)).toMatchObject({
      status: "unavailable",
      reason: "malformed",
    });

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = (async (input: string | URL) => {
      await gate;
      const body = String(input).includes("/clob-markets/") ? clobMarketsBody : marketsBody;
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const reader = createPolymarketTokenMetadataReader({
      source: new PolymarketClobPublicClient({ fetch: slow }),
    });
    const controller = new AbortController();
    const first = reader.read(CLE_MIA, CLE, controller.signal);
    const second = reader.read(CLE_MIA, MIA);
    controller.abort();
    release?.();
    expect(await first).toMatchObject({ reason: "network", detail: "aborted" });
    expect(await second).toMatchObject({ status: "available" });
  });

  it("returns a named refusal on HTTP failure and does not cache it", async () => {
    let fail = true;
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (fail) return new Response("{}", { status: 503 });
      const body = url.includes("/clob-markets/") ? clobMarketsBody : marketsBody;
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const reader = createPolymarketTokenMetadataReader({
      source: new PolymarketClobPublicClient({ fetch: fetchImpl }),
    });
    expect(await reader.read(CLE_MIA, CLE)).toEqual({
      status: "unavailable",
      conditionId: CLE_MIA,
      tokenId: CLE,
      reason: "http_error",
      detail: "markets=503 clob_markets=503",
    });
    fail = false;
    expect(await reader.read(CLE_MIA, CLE)).toMatchObject({ status: "available" });
    expect(await reader.read("0xnot-a-condition", CLE)).toMatchObject({
      status: "unavailable",
      reason: "invalid_condition_id",
    });
  });
});

describe("bidDepthWithin2c shadow telemetry (task.1791071296)", () => {
  it("scale=100 (bb=0.50): includes 0.48, excludes 0.47, and updates on price_change & VENUE_TOP_PRUNES", async () => {
    const { client, socket, facts, setClock } = harness([TOKEN_A]);
    socket.message(
      book(
        TOKEN_A,
        [
          ["0.50", "10"],
          ["0.49", "20"],
          ["0.48", "30"],
          ["0.47", "100"],
        ],
        [["0.52", "15"]]
      )
    );
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.5,
        bestBidSize: 10,
        bidDepthWithin2c: 60,
      },
    });

    // Updating a level inside 2c recalculates bidDepthWithin2c.
    setClock(1_100);
    socket.message(change(TOKEN_A, "0.48", "5", "BUY", "0.50", "0.52"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.5,
        bidDepthWithin2c: 35,
      },
    });

    // VENUE_TOP_PRUNES removes 0.50 and shifts bestBid to 0.49 -> 0.47 enters the 2c band!
    setClock(1_200);
    socket.message(change(TOKEN_A, "0.46", "7", "BUY", "0.49", "0.52"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.49,
        bestBidSize: 20,
        bidDepthWithin2c: 125, // 0.49 (20) + 0.48 (5) + 0.47 (100); 0.46 excluded
        quality: { prunedLevels: 1 },
      },
    });

    // assessBookTopFreshness with PONG liveness refresh preserves bidDepthWithin2c.
    setClock(1_500);
    socket.message("PONG");
    setClock(1_600);
    expect(client.getBookTop(TOKEN_A)).toMatchObject({
      status: "available",
      top: { bidDepthWithin2c: 125 },
    });

    await client.close();
  });

  it("scale=1000 (bb=0.501): includes 0.481 and excludes 0.480 across updates", async () => {
    const { client, socket, facts, setClock } = harness([TOKEN_A]);
    socket.message(
      book(
        TOKEN_A,
        [
          ["0.501", "11"],
          ["0.490", "12"],
          ["0.481", "13"],
          ["0.480", "200"],
        ],
        [["0.503", "10"]],
        { tick_size: "0.001" }
      )
    );
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.501,
        tickSize: 0.001,
        bidDepthWithin2c: 36,
      },
    });

    // Removing 0.501 moves bestBid to 0.490 -> 0.480 enters the 2c band.
    setClock(1_100);
    socket.message(change(TOKEN_A, "0.501", "0", "BUY", "0.490", "0.503"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.49,
        bidDepthWithin2c: 225, // 0.490 (12) + 0.481 (13) + 0.480 (200)
      },
    });

    // Pruning 0.490 down to 0.481 and removing 0.480 leaves only 0.481 (size 13).
    setClock(1_200);
    socket.message(change(TOKEN_A, "0.480", "0", "BUY", "0.481", "0.503"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.481,
        bidDepthWithin2c: 13,
        quality: { prunedLevels: 1 },
      },
    });

    await client.close();
  });

  it("computes askDepthWithin2c and bounded top-5 sorted levels (story.5071)", async () => {
    const { client, socket, facts, setClock } = harness([TOKEN_A]);
    socket.message(
      book(
        TOKEN_A,
        [
          ["0.44", "9"],
          ["0.49", "20"],
          ["0.50", "10"],
          ["0.47", "100"],
          ["0.48", "30"],
          ["0.45", "8"],
          ["0.46", "7"],
        ],
        [
          ["0.57", "40"],
          ["0.52", "15"],
          ["0.54", "25"],
          ["0.51", "5"],
          ["0.53", "35"],
          ["0.55", "45"],
          ["0.56", "55"],
        ]
      )
    );
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        bestBid: 0.5,
        bestAsk: 0.51,
        bidDepthWithin2c: 60,
        askDepthWithin2c: 55, // 0.51 (5) + 0.52 (15) + 0.53 (35); 0.54 excluded
        topBids: [
          { price: 0.5, size: 10 },
          { price: 0.49, size: 20 },
          { price: 0.48, size: 30 },
          { price: 0.47, size: 100 },
          { price: 0.46, size: 7 },
        ],
        topAsks: [
          { price: 0.51, size: 5 },
          { price: 0.52, size: 15 },
          { price: 0.53, size: 35 },
          { price: 0.54, size: 25 },
          { price: 0.55, size: 45 },
        ],
      },
    });

    setClock(1_100);
    socket.message(change(TOKEN_A, "0.53", "10", "SELL", "0.50", "0.51"));
    expect(facts.at(-1)).toMatchObject({
      status: "available",
      top: {
        askDepthWithin2c: 30, // 0.51 (5) + 0.52 (15) + 0.53 (10)
      },
    });

    await client.close();
  });
});
