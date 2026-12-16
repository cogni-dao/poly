// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/polymarket-ws-client`
 * Purpose: Unit tests for the Polymarket Market-channel WebSocket client protocol frames.
 * Scope: Pure fake-WebSocket tests. Does not open network sockets.
 * Invariants: Initial subscription uses `{assets_ids,type:"market"}`; dynamic updates use `{operation,assets_ids}`; heartbeat sends `PING` every 2.5s and disconnects silent sockets that miss `PONG`.
 * Side-effects: fake timers only.
 * Links: docs https://docs.polymarket.com/market-data/websocket/overview
 * @internal
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { createPolymarketWsClient } from "../src/adapters/polymarket/index.js";
import { noopLogger } from "../src/port/observability.port.js";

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
    this.dispatch("close", { code: 1000, reason: "closed" });
  }

  open(): void {
    this.readyState = 1;
    this.dispatch("open", {});
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function lastJson(socket: FakeWebSocket): unknown {
  const last = socket.sent.at(-1);
  if (!last) throw new Error("no frame sent");
  return JSON.parse(last) as unknown;
}

describe("createPolymarketWsClient", () => {
  afterEach(() => {
    vi.useRealTimers();
    FakeWebSocket.instances = [];
  });

  it("sends the documented initial market subscription frame after open", async () => {
    const client = createPolymarketWsClient({
      logger: noopLogger,
      webSocketCtor: FakeWebSocket,
    });
    client.subscribeAsset("asset-a");
    client.subscribeAsset("asset-b");

    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error("socket was not constructed");
    expect(socket.sent).toEqual([]);

    socket.open();

    expect(socket.sent).toHaveLength(1);
    expect(lastJson(socket)).toEqual({
      assets_ids: ["asset-a", "asset-b"],
      type: "market",
    });

    await client.close();
  });

  it("sends documented dynamic subscribe and unsubscribe update frames", async () => {
    const client = createPolymarketWsClient({
      logger: noopLogger,
      webSocketCtor: FakeWebSocket,
    });
    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error("socket was not constructed");
    socket.open();

    client.subscribeAsset("asset-a");
    expect(lastJson(socket)).toEqual({
      assets_ids: ["asset-a"],
      operation: "subscribe",
    });

    client.unsubscribeAsset("asset-a");
    expect(lastJson(socket)).toEqual({
      assets_ids: ["asset-a"],
      operation: "unsubscribe",
    });

    await client.close();
  });

  it("refcounts shared asset subscriptions across multiple callers", async () => {
    // SHARED_ASSET_REFCOUNT — two per-wallet sources owning the same
    // outcome token must not let one wallet's unsubscribe silently kill
    // the other wallet's subscription.
    const client = createPolymarketWsClient({
      logger: noopLogger,
      webSocketCtor: FakeWebSocket,
    });
    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error("socket was not constructed");
    socket.open();

    client.subscribeAsset("asset-shared");
    expect(lastJson(socket)).toEqual({
      assets_ids: ["asset-shared"],
      operation: "subscribe",
    });
    const sentAfterFirstSub = socket.sent.length;

    // Second caller: no remote frame, asset already subscribed.
    client.subscribeAsset("asset-shared");
    expect(socket.sent).toHaveLength(sentAfterFirstSub);
    expect(client.listAssets()).toEqual(["asset-shared"]);

    // First caller releases — still one holder; no remote unsubscribe.
    client.unsubscribeAsset("asset-shared");
    expect(socket.sent).toHaveLength(sentAfterFirstSub);
    expect(client.listAssets()).toEqual(["asset-shared"]);

    // Last holder releases — now the remote unsubscribe fires.
    client.unsubscribeAsset("asset-shared");
    expect(lastJson(socket)).toEqual({
      assets_ids: ["asset-shared"],
      operation: "unsubscribe",
    });
    expect(client.listAssets()).toEqual([]);

    // Extra unsubscribe with refcount already at zero is a no-op.
    const sentAfterFinalUnsub = socket.sent.length;
    client.unsubscribeAsset("asset-shared");
    expect(socket.sent).toHaveLength(sentAfterFinalUnsub);

    await client.close();
  });

  it("does not reconnect when no assets are subscribed (IDLE_NO_RECONNECT)", async () => {
    // Polymarket closes empty-subscription sockets after ~10s. Without this
    // guard, a pod with zero active copy-trade tenants would loop
    // connect→idle-close→reconnect forever and pollute Loki.
    vi.useFakeTimers();
    const client = createPolymarketWsClient({
      logger: noopLogger,
      webSocketCtor: FakeWebSocket,
      initialReconnectDelayMs: 100,
    });
    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error("socket was not constructed");

    // Open + immediate close with empty subscription set — the idle timeout
    // case. The next reconnect must NOT be scheduled.
    socket.open();
    socket.close();

    // Push past any plausible backoff window — no second socket should appear.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Then a subscribe arrives — the client must lazily re-arm the socket.
    client.subscribeAsset("asset-late");
    expect(FakeWebSocket.instances).toHaveLength(2);
    const socket2 = FakeWebSocket.instances[1];
    if (!socket2) throw new Error("socket was not re-armed");
    socket2.open();
    expect(lastJson(socket2)).toEqual({
      assets_ids: ["asset-late"],
      type: "market",
    });

    await client.close();
  });

  it("sends PING on the 2.5s default heartbeat cadence and disconnects silent sockets that miss PONG", async () => {
    vi.useFakeTimers();
    const stateEvents: unknown[] = [];
    const client = createPolymarketWsClient({
      logger: noopLogger,
      webSocketCtor: FakeWebSocket,
    });
    client.onState((state) => stateEvents.push(state));
    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error("socket was not constructed");
    socket.open();

    vi.advanceTimersByTime(2_499);
    expect(socket.sent).not.toContain("PING");

    vi.advanceTimersByTime(1);
    expect(socket.sent).toContain("PING");

    // Silent socket (no PONG within 2s timeout) forces disconnect < 5s stale bound.
    vi.advanceTimersByTime(2_000);
    expect(socket.readyState).toBe(3);
    expect(stateEvents).toContainEqual(
      expect.objectContaining({ phase: "disconnect" })
    );

    await client.close();
  });

  it("keeps PING/PONG sockets alive without false disconnect", async () => {
    vi.useFakeTimers();
    const stateEvents: unknown[] = [];
    const client = createPolymarketWsClient({
      logger: noopLogger,
      webSocketCtor: FakeWebSocket,
    });
    client.onState((state) => stateEvents.push(state));
    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error("socket was not constructed");
    const origSend = socket.send.bind(socket);
    socket.send = (data: string) => {
      origSend(data);
      if (data === "PING") {
        // Trigger message event simulating server PONG.
        const listeners = (
          socket as unknown as { listeners: Map<string, Listener[]> }
        ).listeners.get("message") ?? [];
        for (const l of listeners) l({ data: "PONG" });
      }
    };
    socket.open();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.readyState).toBe(1);
    expect(socket.sent.filter((m) => m === "PING").length).toBeGreaterThanOrEqual(6);
    expect(
      stateEvents.filter(
        (s) => (s as { phase?: string }).phase === "disconnect"
      )
    ).toEqual([]);

    await client.close();
  });

  it("ignores late messages on an async-closing timed-out socket after reconnect", async () => {
    vi.useFakeTimers();
    let mono = 1_000;
    const bookEvents: unknown[] = [];

    class AsyncCloseWebSocket extends FakeWebSocket {
      override close(): void {
        // Deferred close simulates Node/TCP closing state delivering queued frames before 'close'.
        this.readyState = 2;
      }
      emitMessage(data: unknown): void {
        const listeners =
          (
            this as unknown as { listeners: Map<string, Listener[]> }
          ).listeners.get("message") ?? [];
        for (const l of listeners) {
          l({ data: typeof data === "string" ? data : JSON.stringify(data) });
        }
      }
    }

    const client = createPolymarketWsClient({
      logger: noopLogger,
      webSocketCtor: AsyncCloseWebSocket,
      monotonicNow: () => mono,
      initialReconnectDelayMs: 1_000,
    });
    client.onBook((read) => bookEvents.push(read));
    client.subscribeAsset("tok-a");

    const s1 = FakeWebSocket.instances[0] as AsyncCloseWebSocket;
    s1.open();
    s1.emitMessage({
      event_type: "book",
      market: `0x${"ab".repeat(32)}`,
      asset_id: "tok-a",
      timestamp: "1796943610000",
      tick_size: "0.01",
      bids: [{ price: "0.40", size: "10" }],
      asks: [{ price: "0.42", size: "10" }],
    });

    // Trigger pong_timeout at t = 4_500 -> s1 enters CLOSING without synchronous close event.
    mono = 5_500;
    await vi.advanceTimersByTimeAsync(4_500);
    expect(s1.readyState).toBe(2);
    expect(bookEvents.at(-1)).toMatchObject({
      status: "unavailable",
      reason: "disconnected",
    });

    // Reconnects at +1_000 -> socket2 opens at epoch 2.
    mono = 6_500;
    await vi.advanceTimersByTimeAsync(1_000);
    const s2 = FakeWebSocket.instances[1] as AsyncCloseWebSocket;
    s2.open();
    s2.emitMessage({
      event_type: "book",
      market: `0x${"ab".repeat(32)}`,
      asset_id: "tok-a",
      timestamp: "1796943615000",
      tick_size: "0.01",
      bids: [{ price: "0.50", size: "10" }],
      asks: [{ price: "0.52", size: "10" }],
    });

    // Late message + PONG arriving on stale closing s1 must be ignored completely.
    mono = 11_000;
    s1.emitMessage("PONG");
    s1.emitMessage({
      event_type: "book",
      market: `0x${"ab".repeat(32)}`,
      asset_id: "tok-a",
      timestamp: "1796943620000",
      tick_size: "0.01",
      bids: [{ price: "0.11", size: "10" }],
      asks: [{ price: "0.12", size: "10" }],
    });
    expect(bookEvents.at(-1)).toMatchObject({
      status: "available",
      top: { bestBid: 0.5, connectionEpoch: 2 },
    });

    // Advance mono to 11_501 without any s2 frame/PONG -> s2 expires at epoch 2 bound (6_500 + 5_000).
    mono = 11_501;
    expect(client.getBookTop("tok-a")).toMatchObject({
      status: "unavailable",
      reason: "stale",
    });

    await client.close();
  });
});
