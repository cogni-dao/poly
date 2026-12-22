// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/trading/maker-read-deadlines`
 * Purpose: Maker reads fail at their own deadlines on a stalled service-read pool (bug.5200).
 * Scope: Control-store runBoundedRead single join and the one maker read gate (bug.5263):
 *   guard-first admission, guard deadline from enqueue, no caller deadline on session reads,
 *   width = read pool size; fake read pools and fake timers.
 * Invariants: a never-started control read is joined at most once, later callers fail fast
 *   with service_read_stalled; a queued guard read's deadline includes its queue wait and an
 *   expired guard read never runs; a session read waits for a slot and is bounded by the
 *   pool, not by a caller timer; every guard expiry feeds the read watchdog.
 * Side-effects: none
 * Links: src/features/algorithms/market-maker/runtime/maker-control-store.ts,
 *   src/features/trading/order-ledger.ts, work/items/bug.5200, work/items/bug.5263
 * @internal
 */

import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMakerControlStore } from "@/features/algorithms/market-maker/runtime";
import { createOrderLedger } from "@/features/trading/order-ledger";
import { SELF_MANAGED_QUOTE_ALGORITHM_ID } from "@/features/trading/order-ledger.types";
import {
  SERVICE_READ_TIMEOUT_SINK,
  serviceReadStalledError,
} from "@/shared/db/service-read-stall";

function silentLogger(): Logger {
  const logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return logger as unknown as Logger;
}

/** A drizzle-like select chain: every call returns the chain; awaiting it settles with `result`. */
function pendingChain(result: () => Promise<unknown>): unknown {
  const chain: unknown = new Proxy(() => {}, {
    get: (_target, key) =>
      key === "then"
        ? (ok: (value: unknown) => unknown, bad: (error: unknown) => unknown) =>
            result().then(ok, bad)
        : () => chain,
    apply: () => chain,
  });
  return chain;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function settled<T>(p: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown; at?: number } = {
    done: false,
  };
  p.then(
    (value) => Object.assign(state, { done: true, value, at: Date.now() }),
    (error: unknown) => Object.assign(state, { done: true, error, at: Date.now() })
  );
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("control store runBoundedRead on a stalled read pool (bug.5200)", () => {
  it("joins a never-started read once, then fails fast with service_read_stalled", async () => {
    const stuck = deferred<unknown[]>();
    const sink = vi.fn();
    const start = vi.fn(() => stuck.promise);
    const readDb = { $client: start, [SERVICE_READ_TIMEOUT_SINK]: sink };
    const store = createMakerControlStore({} as never, readDb as never);

    const first = settled(store.listMakerControls("preview"));
    await vi.advanceTimersByTimeAsync(2_500);
    expect(first.error).toMatchObject({ code: "57014" });
    expect(first.at).toBe(2_500);

    await vi.advanceTimersByTimeAsync(100);
    const joined = settled(store.listMakerControls("preview"));
    await vi.advanceTimersByTimeAsync(2_499);
    expect(joined.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // The joiner fails at its own deadline, not later.
    expect(joined.error).toMatchObject({ code: "57014" });
    expect(joined.at).toBe(5_100);
    expect(start).toHaveBeenCalledTimes(1);

    const later = settled(store.listMakerControls("preview"));
    await vi.advanceTimersByTimeAsync(0);
    expect(later.error).toMatchObject({ code: "service_read_stalled" });
    expect(later.at).toBe(5_100);
    expect(start).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledTimes(3);

    // The recycle settles the stuck read: the key is free and the next caller starts fresh.
    stuck.reject(serviceReadStalledError());
    await vi.advanceTimersByTimeAsync(0);
    start.mockImplementation(() => Promise.resolve([]));
    await expect(store.listMakerControls("preview")).resolves.toEqual([]);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("lets concurrent callers share an in-flight read before any deadline", async () => {
    const read = deferred<unknown[]>();
    const start = vi.fn(() => read.promise);
    const store = createMakerControlStore({} as never, { $client: start } as never);
    const a = store.listMakerControls("preview");
    const b = store.listMakerControls("preview");
    const c = store.listMakerControls("preview");
    read.resolve([]);
    await expect(Promise.all([a, b, c])).resolves.toEqual([[], [], []]);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

/**
 * A fake service_read pool. Each maker read is one statement (bug.5224, bug.5263);
 * the n-th statement settles per `plan(n)`, measured from its admission.
 */
function gatedLedger(width: number, plan: (n: number) => () => Promise<unknown[]>) {
  const sink = vi.fn();
  let started = 0;
  const select = vi.fn((..._args: unknown[]) => pendingChain(plan(++started)));
  const readDb = {
    select,
    [SERVICE_READ_TIMEOUT_SINK]: sink,
  } as unknown as PostgresJsDatabase<Record<string, unknown>>;
  const ledger = createOrderLedger({
    db: {} as PostgresJsDatabase<Record<string, unknown>>,
    hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
    readDb,
    makerReadConcurrency: width,
    logger: silentLogger(),
    resolveExecutionMode: async () => "paper",
  });
  const session = (account: string) =>
    ledger.readMakerMarketExposure?.({
      billing_account_id: account,
      created_by_user_id: `user-${account}`,
      market_id: "prediction-market:polymarket:0xc0ffee",
    }) as Promise<unknown>;
  const guard = (account: string) =>
    ledger.readMakerAlgorithmExposureSince?.({
      billing_account_id: account,
      created_by_user_id: `user-${account}`,
      algorithm_id: SELF_MANAGED_QUOTE_ALGORITHM_ID,
      since: new Date(0),
    }) as Promise<unknown>;
  return { session, guard, select, sink };
}

const after = (ms: number) => () =>
  new Promise<unknown[]>((resolve) => setTimeout(() => resolve([]), ms));

describe("one maker read gate on every environment (bug.5263)", () => {
  it("counts a guard read's queue wait against its deadline and never runs it once expired", async () => {
    const held = deferred<unknown[]>();
    const { session, guard, select, sink } = gatedLedger(1, (n) =>
      n === 1 ? () => held.promise : after(0)
    );
    const first = settled(session("a"));
    await vi.advanceTimersByTimeAsync(1_000);
    const queued = settled(guard("g"));
    await vi.advanceTimersByTimeAsync(2_499);
    expect(queued.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // Enqueued at 1 s: fails at 3.5 s while the slot is still held.
    expect(queued.error).toMatchObject({ code: "57014", message: "maker_ledger_read_timeout" });
    expect(queued.at).toBe(3_500);
    expect(sink).toHaveBeenCalledTimes(1);
    // The session read holding the slot has no caller deadline.
    expect(first.done).toBe(false);

    held.reject(serviceReadStalledError());
    await vi.advanceTimersByTimeAsync(0);
    expect(first.error).toMatchObject({ code: "service_read_stalled" });
    // The expired guard read never reached the pool.
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("lets a session read wait in the queue and run once a slot frees", async () => {
    const held = deferred<unknown[]>();
    const { session, sink } = gatedLedger(1, (n) => (n === 1 ? () => held.promise : after(200)));
    const first = settled(session("a"));
    const queued = settled(session("b"));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(first.done).toBe(false);
    expect(queued.done).toBe(false);
    held.resolve([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(first.value).toEqual([]);
    expect(queued.value).toEqual([]);
    expect(queued.at).toBe(9_200);
    expect(sink).not.toHaveBeenCalled();
  });

  it("admits a queued guard read ahead of earlier queued session reads", async () => {
    const held = deferred<unknown[]>();
    const { session, guard } = gatedLedger(1, (n) => (n === 1 ? () => held.promise : after(100)));
    void session("a");
    const s1 = settled(session("b"));
    const s2 = settled(session("c"));
    const g = settled(guard("g"));
    await vi.advanceTimersByTimeAsync(500);
    held.resolve([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(g.value).toEqual([]);
    expect(g.at).toBe(600);
    expect(s1.done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(s1.at).toBe(700);
    expect(s2.at).toBe(800);
  });

  it("runs as many maker reads at once as the read pool is wide", async () => {
    const { session, select } = gatedLedger(2, () => after(1_000));
    void session("a");
    void session("b");
    void session("c");
    await vi.advanceTimersByTimeAsync(0);
    expect(select).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(select).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_000);
  });
});
