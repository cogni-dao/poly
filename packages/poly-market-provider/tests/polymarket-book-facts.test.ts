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

    // Changes before the resync snapshot refuse without a second resync.
    socket.message(change(TOKEN_A, "0.41", "3", "BUY", "0.41", "0.42"));
    expect(facts.at(-1)).toMatchObject({ reason: "no_snapshot" });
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
