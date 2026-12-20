// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/trading/maker-read-deadlines`
 * Purpose: Maker reads fail at their own deadlines on a stalled service-read pool (bug.5200).
 * Scope: Control-store runBoundedRead single join and the preview pLimit ledger queue
 *   deadline, with fake read pools and fake timers.
 * Invariants: a never-started control read is joined at most once, later callers fail fast
 *   with service_read_stalled; a queued ledger read's deadline includes its queue wait and an
 *   expired read never runs; every expiry feeds the read watchdog.
 * Side-effects: none
 * Links: src/features/algorithms/market-maker/runtime/maker-control-store.ts,
 *   src/features/trading/order-ledger.ts, work/items/bug.5200
 * @internal
 */

import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMakerControlStore } from "@/features/algorithms/market-maker/runtime";
import { createOrderLedger } from "@/features/trading/order-ledger";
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

describe("preview ledger pLimit queue deadline (bug.5200)", () => {
  it("counts queue wait against each read's deadline and never runs an expired read", async () => {
    const gate = deferred<never>();
    const sink = vi.fn();
    // bug.5224: a gated single-SELECT read is one statement, not a transaction.
    const select = vi.fn((..._args: unknown[]) =>
      select.mock.calls.length === 1
        ? pendingChain(() => gate.promise)
        : pendingChain(() => Promise.resolve([]))
    );
    const readDb = {
      select,
      [SERVICE_READ_TIMEOUT_SINK]: sink,
    } as unknown as PostgresJsDatabase<Record<string, unknown>>;
    const ledger = createOrderLedger({
      db: {} as PostgresJsDatabase<Record<string, unknown>>,
      hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
      readDb,
      serializeMakerReads: true,
      logger: silentLogger(),
      resolveExecutionMode: async () => "paper",
    });
    const read = (account: string) =>
      ledger.readMakerMarketExposure?.({
        billing_account_id: account,
        created_by_user_id: `user-${account}`,
        market_id: "prediction-market:polymarket:0xc0ffee",
      }) as Promise<unknown>;

    const first = settled(read("a"));
    await vi.advanceTimersByTimeAsync(1_000);
    const queued = settled(read("b"));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(first.error).toMatchObject({ code: "57014" });
    expect(first.at).toBe(2_500);
    expect(queued.done).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    // Enqueued at 1 s: fails at 3.5 s although the slot is still held.
    expect(queued.error).toMatchObject({
      code: "57014",
      message: "maker_ledger_read_timeout",
    });
    expect(queued.at).toBe(3_500);
    expect(sink).toHaveBeenCalledTimes(2);

    // The held slot frees; the expired queued read must not run.
    gate.reject(serviceReadStalledError());
    await vi.advanceTimersByTimeAsync(0);
    expect(select).toHaveBeenCalledTimes(1);

    await expect(read("c")).resolves.toEqual([]);
    expect(select).toHaveBeenCalledTimes(2);
  });
});
