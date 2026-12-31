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

import { readFileSync } from "node:fs";

import { createMakerControlStore } from "@/features/algorithms/market-maker/runtime";
import { createAssignmentRiskReader } from "@/features/assignment-guards";
import { timedLedgerOp } from "@/features/trading/ledger-timing";
import { createMakerReadGate, type MakerReadMinuteSummary } from "@/features/trading";
import {
	createOrderLedger,
	MAX_ACCOUNT_BATCH_MARKETS,
} from "@/features/trading/order-ledger";
import { SELF_MANAGED_QUOTE_ALGORITHM_ID } from "@/features/trading/order-ledger.types";
import {
  SERVICE_READ_TIMEOUT_SINK,
  serviceReadStalledError,
} from "@/shared/db/service-read-stall";

function capturingLogger(): { logger: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const push = (fields: unknown) => {
    if (fields && typeof fields === "object") lines.push(fields as Record<string, unknown>);
  };
  const logger = { debug: push, info: push, warn: push, error: push, child: () => logger };
  return { logger: logger as unknown as Logger, lines };
}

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
function gatedLedger(
  width: number,
  plan: (n: number) => () => Promise<unknown[]>,
  logger: Logger = silentLogger(),
  explain: () => Promise<unknown> = async () => [{ "QUERY PLAN": [PLAN] }]
) {
  const sink = vi.fn();
  let started = 0;
  const select = vi.fn((..._args: unknown[]) => pendingChain(plan(++started)));
  const execute = vi.fn((_query: unknown) => explain());
  const readDb = {
    select,
    execute,
    [SERVICE_READ_TIMEOUT_SINK]: sink,
  } as unknown as PostgresJsDatabase<Record<string, unknown>>;
  const ledger = createOrderLedger({
    db: {} as PostgresJsDatabase<Record<string, unknown>>,
    hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
    readDb,
    makerReadConcurrency: width,
    logger,
    resolveExecutionMode: async () => "paper",
  });
  const session = (account: string) =>
    ledger.readMakerMarketExposure?.({
      billing_account_id: account,
      created_by_user_id: `user-${account}`,
      market_id: "prediction-market:polymarket:0xc0ffee",
    }) as Promise<unknown>;
  const guard = (account: string) =>
    ledger.readMakerAlgorithmExposureWindows?.({
      billing_account_id: account,
      created_by_user_id: `user-${account}`,
      algorithm_id: SELF_MANAGED_QUOTE_ALGORITHM_ID,
      since: new Date(0),
      night_since: new Date(0),
    }) as Promise<unknown>;
  const openRows = (tokenIds: string[]) =>
    ledger.findOpenForMakerMarket?.({
      billing_account_id: "acct",
      created_by_user_id: "user-acct",
      target_id: "11111111-1111-4111-8111-111111111111",
      market_id: "prediction-market:polymarket:0xc0ffee",
      token_ids: tokenIds,
    }) as Promise<unknown[]>;
  return { session, guard, openRows, select, execute, sink, ledger };
}

/** A minimal EXPLAIN (FORMAT JSON) plan: a bitmap scan with created_at only in its filter. */
const ROWS = [
  // Traded only before the night start: total only.
  { marketId: "m1", tokenId: "101", totalShares: "5", totalUsdc: "2.5", nightShares: "0", nightUsdc: "0", ownShares: "5", ownUsdc: "2.5" },
  { marketId: "m1", tokenId: "202", totalShares: "6", totalUsdc: "3", nightShares: "4", nightUsdc: "1.88", ownShares: "6", ownUsdc: "3" },
];

const PLAN = {
  Plan: {
    "Node Type": "Aggregate",
    "Total Cost": 120,
    "Plan Rows": 4,
    "Plan Width": 64,
    Plans: [
      {
        "Node Type": "Bitmap Heap Scan",
        "Relation Name": "poly_copy_trade_fills",
        "Total Cost": 110,
        "Plan Rows": 900,
        "Plan Width": 64,
        "Recheck Cond": "((billing_account_id = 'acct'::text) AND (algorithm_id = 'maker'::text))",
        Filter: "(created_at >= '2026-12-22 00:00:00+00'::timestamp with time zone)",
      },
    ],
  },
};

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
    expect(g.value).toEqual({ night: [], total: [], own_gross_total: [] });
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

const empty = () => Promise.resolve<unknown[]>([]);
const sleep = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("session read statements and the gate minute line (bug.5264)", () => {
  it("reads every token of a session in one statement, and an empty token list in none", async () => {
    const { openRows, select } = gatedLedger(1, () => empty);
    const both = settled(openRows(["1001", "1002"]));
    await vi.advanceTimersByTimeAsync(0);
    expect(both.value).toEqual([]);
    expect(select).toHaveBeenCalledTimes(1);
    expect(await openRows([])).toEqual([]);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("writes one summary per finished minute at the next admission, with since-boot totals", async () => {
    const minutes: MakerReadMinuteSummary[] = [];
    const gate = createMakerReadGate(1, { onMinute: (m) => minutes.push(m) });
    void gate.run("session", { op: "find_open_rows", units: 2, scope: "a:m1" }, sleep(100));
    void gate.run("session", { op: "find_open_rows", units: 2, scope: "a:m2" }, sleep(100));
    void gate.run("session", { op: "account_read", scope: "a:m1" }, sleep(100));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(minutes).toEqual([]);
    // An idle minute writes nothing; the next admission writes the minute that ended.
    vi.setSystemTime(150_000);
    void gate.run("session", { op: "account_read", scope: "a:m2" }, sleep(100));
    await vi.advanceTimersByTimeAsync(100);
    expect(minutes).toHaveLength(1);
    expect(minutes[0]).toMatchObject({
      window_start_ms: 0,
      width: 1,
      ops: {
        find_open_rows: {
          statements: 2,
          members: 4,
          scopes: 2,
          wait_ms_max: 100,
          exec_ms_max: 100,
          statements_total: 2,
          members_total: 4,
        },
        account_read: { statements: 1, members: 1, wait_ms_max: 200, statements_total: 1 },
      },
    });
    vi.setSystemTime(185_000);
    void gate.run("session", { op: "find_open_rows", units: 2 }, sleep(10));
    await vi.advanceTimersByTimeAsync(10);
    expect(minutes).toHaveLength(2);
    expect(minutes[1]).toMatchObject({
      window_start_ms: 120_000,
      ops: { account_read: { statements: 1, statements_total: 2, members_total: 2 } },
    });
    // The 60-120 s minute was idle: no line, and the totals did not move across it.
    expect(minutes[1]?.ops.find_open_rows).toBeUndefined();
  });

  it("names the op that held a slot longest while a guard read waited", async () => {
    const gate = createMakerReadGate(1);
    const idle: unknown[] = [];
    await gate.run("guard", { op: "risk_exposure_since" }, async ({ ahead }) => {
      idle.push(ahead);
    });
    expect(idle).toEqual([{ op: "none", ms: 0, count: 0 }]);

    void gate.run("session", { op: "maker_recovery_page" }, sleep(1_692));
    await vi.advanceTimersByTimeAsync(10);
    void gate.run("guard", { op: "risk_exposure_since" }, sleep(414));
    const seen: unknown[] = [];
    void gate.run("guard", { op: "risk_exposure_since" }, async ({ ahead }) => {
      seen.push(ahead);
    });
    await vi.advanceTimersByTimeAsync(3_000);
    // The second guard read waited behind the page (1,682 ms of its wait) and the
    // first guard read (414 ms): it names the page.
    expect(seen).toEqual([{ op: "maker_recovery_page", ms: 1_682, count: 2 }]);
  });

  it("puts ahead_op on a guard read's ledger_timing line, also when it expires in the queue", async () => {
    const held = deferred<unknown[]>();
    const { session, guard } = gatedLedger(1, (n) => (n === 1 ? () => held.promise : empty));
    void session("a");
    const lines: Record<string, unknown>[] = [];
    const timed = settled(
      timedLedgerOp("risk_exposure_since", () => guard("g"), (fields) => lines.push(fields))
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(timed.error).toMatchObject({ message: "maker_ledger_read_timeout" });
    expect(lines[0]).toMatchObject({
      op: "risk_exposure_since",
      ahead_op: "account_batch",
      ahead_ms: 2_500,
      ahead_count: 1,
    });
    held.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("counts an expired guard read as expired, not as a statement", async () => {
    const minutes: MakerReadMinuteSummary[] = [];
    const gate = createMakerReadGate(1, { onMinute: (m) => minutes.push(m) });
    await gate.run("guard", { op: "risk_exposure_since" }, async ({ skip }) => skip());
    vi.setSystemTime(60_000);
    await gate.run("session", { op: "account_read" }, async () => {});
    expect(minutes[0]?.ops.risk_exposure_since).toMatchObject({
      statements: 0,
      expired: 1,
      statements_total: 0,
    });
  });

  it("keeps the gate pure: it imports nothing and hands its summary to the injected sink", () => {
    const source = readFileSync(
      new URL("../../../../src/features/trading/maker-read-gate.ts", import.meta.url),
      "utf8"
    );
    expect(source).not.toMatch(/^import /m);
    expect(source).not.toMatch(/setTimeout|setInterval|process\.env/);
  });

  it("logs the array scope of a session read as exact_token with requested_token_ids", async () => {
    const { logger, lines } = capturingLogger();
    const { openRows } = gatedLedger(1, () => empty, logger);
    await openRows(["1001", "1002"]);
    const scope = lines.find((line) => line.event === "poly.order.token_scope");
    expect(scope).toMatchObject({
      token_scope: "exact_token",
      requested_token_ids: ["1001", "1002"],
    });
    expect(scope).not.toHaveProperty("requested_token_id");
  });

  it("writes poly.maker_read_gate.minute from the ledger with an ISO window_start", async () => {
    const { logger, lines } = capturingLogger();
    const { session, openRows } = gatedLedger(1, () => empty, logger);
    await openRows(["1001", "1002"]);
    await session("a");
    vi.setSystemTime(61_000);
    await session("a");
    const minute = lines.filter((line) => line.event === "poly.maker_read_gate.minute");
    expect(minute).toHaveLength(1);
    expect(minute[0]).toMatchObject({
      window_start: "1970-01-01T00:00:00.000Z",
      width: 1,
      ops: {
        account_batch: { statements: 2, members: 2 },
      },
    });
  });

  it("counts a joined statement's members, its largest batch and each member's wait (bug.5301)", async () => {
    const minutes: MakerReadMinuteSummary[] = [];
    const gate = createMakerReadGate(1, { onMinute: (summary) => minutes.push(summary) });
    void gate.run("session", { op: "other" }, sleep(300));
    // Three requests queued at 0, 100 and 200 ms behind one slot holder: one statement, admitted at 300 ms.
    const queuedAt = [0, 100, 200];
    void gate.run(
      "session",
      { op: "account_batch", units: () => queuedAt.length, memberEnqueuedAt: () => queuedAt },
      sleep(50)
    );
    await vi.advanceTimersByTimeAsync(400);
    vi.setSystemTime(61_000);
    const last = gate.run("session", { op: "other" }, sleep(1));
    await vi.advanceTimersByTimeAsync(5);
    await last;
    expect(minutes[0]?.ops.account_batch).toMatchObject({
      statements: 1,
      members: 3,
      members_total: 3,
      max_batch: 3,
      member_wait_ms_p50: 200,
      member_wait_ms_p95: 300,
    });
    // A plain read is one member whose wait is its statement's wait.
    expect(minutes[0]?.ops.other).toMatchObject({ max_batch: 1, member_wait_ms_p95: 0 });
  });

  it("counts both slot holders at width 2, the slot-freeing op first on equal hold", async () => {
    const gate = createMakerReadGate(2);
    void gate.run("session", { op: "account_read" }, sleep(300));
    void gate.run("session", { op: "maker_recovery_page" }, sleep(1_000));
    const seen: unknown[] = [];
    void gate.run("guard", { op: "risk_exposure_since" }, async ({ ahead }) => {
      seen.push(ahead);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    // Admitted at 300 ms when account_read freed its slot; the page held the other slot
    // for the same 300 ms (counted at admission), so the tie keeps the settled op.
    expect(seen).toEqual([{ op: "account_read", ms: 300, count: 2 }]);
  });

  it("leaves no tally behind once a guard read whose caller gave up is admitted", async () => {
    const gate = createMakerReadGate(1);
    void gate.run("session", { op: "maker_recovery_page" }, sleep(3_000));
    void gate.run("guard", { op: "risk_exposure_since" }, async ({ skip }) => skip());
    await vi.advanceTimersByTimeAsync(3_000);
    const seen: unknown[] = [];
    await gate.run("guard", { op: "risk_exposure_since" }, async ({ ahead }) => {
      seen.push(ahead);
    });
    expect(seen).toEqual([{ op: "none", ms: 0, count: 0 }]);
  });
});

describe("guard exposure read: one statement, plan once per process (bug.5281)", () => {
  it("reads both windows in one guard statement and splits the rows by window", async () => {
    let statements = 0;
    const { ledger } = gatedLedger(1, () => async () => {
      statements += 1;
      return ROWS;
    });
    const read = await ledger.readMakerAlgorithmExposureWindows?.({
      billing_account_id: "acct",
      created_by_user_id: "user-acct",
      algorithm_id: SELF_MANAGED_QUOTE_ALGORITHM_ID,
      since: new Date(0),
      night_since: new Date(1_000),
    });
    await vi.advanceTimersByTimeAsync(0);
    // One statement ran; the plan probe only explains it.
    expect(statements).toBe(1);
    expect(read).toEqual({
      night: [{ market_id: "m1", token_id: "202", executed_shares: 4, executed_usdc: 1.88 }],
      total: [
        { market_id: "m1", token_id: "101", executed_shares: 5, executed_usdc: 2.5 },
        { market_id: "m1", token_id: "202", executed_shares: 6, executed_usdc: 3 },
      ],
      own_gross_total: [
        { market_id: "m1", token_id: "101", executed_shares: 5, executed_usdc: 2.5 },
        { market_id: "m1", token_id: "202", executed_shares: 6, executed_usdc: 3 },
      ],
    });
  });

  it("refuses a night window that starts before the total window", async () => {
    const { ledger, select } = gatedLedger(1, () => empty);
    await expect(
      ledger.readMakerAlgorithmExposureWindows?.({
        billing_account_id: "acct",
        created_by_user_id: "user-acct",
        algorithm_id: SELF_MANAGED_QUOTE_ALGORITHM_ID,
        since: new Date(1_000),
        night_since: new Date(0),
      })
    ).rejects.toThrow("exposure_window_order");
    expect(select).not.toHaveBeenCalled();
  });

  it("explains the statement once, when the gate is next idle, without ANALYZE, and logs labels only", async () => {
    const { logger, lines } = capturingLogger();
    const held = deferred<unknown[]>();
    const { guard, session, execute } = gatedLedger(
      1,
      (n) => (n === 2 ? () => held.promise : empty),
      logger
    );
    const timing: Record<string, unknown>[] = [];
    const first = settled(
      timedLedgerOp("risk_exposure_since", () => guard("g"), (fields) => timing.push(fields))
    );
    // Queued behind the guard read, this session read holds the slot when the probe arms.
    const busy = settled(session("a"));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.done).toBe(true);
    expect(busy.done).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    held.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(busy.done).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    const explained = execute.mock.calls[0]?.[0] as { queryChunks: Array<{ value?: string[] }> };
    const chunk = explained.queryChunks[0]?.value?.join("");
    expect(chunk).toBe("EXPLAIN (FORMAT JSON) ");
    // The guard read's one timing line is its own: the probe is not timed into it.
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatchObject({ op: "risk_exposure_since", pools: ["service_read"] });
    await guard("g");
    await guard("h");
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledTimes(1);
    const plans = lines.filter((line) => line.event === "poly.maker_guard_read.plan");
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      billing_account_id: "g",
      probe: {
        status: "captured",
        plan: {
          nodes: expect.arrayContaining([
            expect.objectContaining({
              node: "Bitmap Heap Scan",
              relation: "poly_copy_trade_fills",
              indexCondColumns: [],
              recheckCondColumns: ["algorithm_id", "billing_account_id"],
              filterColumns: ["created_at"],
            }),
          ]),
        },
      },
    });
    const text = JSON.stringify(plans[0]);
    expect(text).not.toMatch(/2026-12-22|'acct'|Filter|Recheck Cond/);
    // A session-class gate read with its own op on the minute line.
    vi.setSystemTime(61_000);
    await session("a");
    const minute = lines.filter((line) => line.event === "poly.maker_read_gate.minute");
    expect(minute[0]).toMatchObject({
      ops: { guard_exposure_plan: { statements: 1, members: 1 } },
    });
  });

  it("makes one guard read per check, so a check never waits behind its own pair", async () => {
    const { ledger } = gatedLedger(1, () => empty);
    const timing: Record<string, unknown>[] = [];
    const read = createAssignmentRiskReader({
      limits: { nightLossStopUsd: 30, lossBudgetUsd: 100, maxOpenCostUsd: 100, startMs: 1 },
      algorithmId: SELF_MANAGED_QUOTE_ALGORITHM_ID,
      exposureWindows: (args) =>
        timedLedgerOp(
          "risk_exposure_since",
          async () =>
            (await ledger.readMakerAlgorithmExposureWindows?.({
              billing_account_id: "acct",
              created_by_user_id: "user-acct",
              ...args,
            })) ?? { night: [], total: [] },
          (fields) => timing.push(fields)
        ),
      readMarks: async () => [],
      now: () => Date.parse("2026-12-13T20:00:00Z"),
    });
    await read();
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatchObject({ op: "risk_exposure_since", ahead_op: "none" });
  });

  it("logs a failed probe and leaves the guard result and its timing line alone", async () => {
    const { logger, lines } = capturingLogger();
    const { guard, execute } = gatedLedger(1, () => empty, logger, async () => {
      throw Object.assign(new Error("canceling statement due to statement timeout"), {
        code: "57014",
      });
    });
    const timing: Record<string, unknown>[] = [];
    const value = await timedLedgerOp("risk_exposure_since", () => guard("g"), (fields) =>
      timing.push(fields)
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(value).toEqual({ night: [], total: [], own_gross_total: [] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatchObject({ op: "risk_exposure_since", outcome: "ok" });
    const plans = lines.filter((line) => line.event === "poly.maker_guard_read.plan");
    expect(plans).toEqual([
      expect.objectContaining({ probe: expect.objectContaining({ status: "failed", err_code: "57014" }) }),
    ]);
  });

  it("calls whenIdle at once on an idle gate, else after the release that leaves it idle", async () => {
    const gate = createMakerReadGate(1);
    const calls: string[] = [];
    gate.whenIdle(() => calls.push("idle-now"));
    expect(calls).toEqual(["idle-now"]);
    void gate.run("session", { op: "account_read" }, sleep(100));
    void gate.run("guard", { op: "risk_exposure_since" }, sleep(100));
    gate.whenIdle(() => calls.push("after"));
    await vi.advanceTimersByTimeAsync(100);
    // One task still runs: not idle yet.
    expect(calls).toEqual(["idle-now"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(["idle-now", "after"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual(["idle-now", "after"]);
  });
});

describe("bug.5379 bounded account_batch chunking and GUARD_FIRST preemption", () => {
  it("exports MAX_ACCOUNT_BATCH_MARKETS = 16", () => {
    expect(MAX_ACCOUNT_BATCH_MARKETS).toBe(16);
  });

  it("splits 48 queued distinct markets into 3 chunks of 16 behind a width-1 gate", async () => {
    const { logger, lines } = capturingLogger();
    const held = deferred<unknown[]>();
    const { ledger } = gatedLedger(1, (n) => (n === 1 ? () => held.promise : empty), logger);
    const hold = ledger.readMakerMarketExposure?.({
      billing_account_id: "blocker",
      created_by_user_id: "user-blocker",
      market_id: "prediction-market:polymarket:0xblocker",
    });
    const reads = Array.from({ length: 48 }, (_, i) =>
      ledger.readMakerMarketExposure?.({
        billing_account_id: "acct",
        created_by_user_id: "user-acct",
        market_id: `prediction-market:polymarket:0xm${String(i).padStart(2, "0")}`,
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    held.resolve([]);
    await hold;
    const results = await Promise.all(reads);
    expect(results).toHaveLength(48);
    expect(results.every((r) => Array.isArray(r) && r.length === 0)).toBe(true);
    vi.setSystemTime(61_000);
    await ledger.readMakerMarketExposure?.({
      billing_account_id: "flush",
      created_by_user_id: "user-flush",
      market_id: "prediction-market:polymarket:0xflush",
    });
    const minutes = lines.filter((line) => line.event === "poly.maker_read_gate.minute");
    expect(minutes).toHaveLength(1);
    expect(minutes[0]?.ops).toMatchObject({
      account_batch: {
        statements: 4, // 1 blocker + 3 chunks of 16
        members: 49,
        max_batch: 16,
      },
    });
  });

	it("keeps co-queued exposure and open wants for the same market in one chunk and spills the 17th market", async () => {
		const { logger, lines } = capturingLogger();
		const held = deferred<unknown[]>();
		const delay10 = () =>
			new Promise<unknown[]>((resolve) => setTimeout(() => resolve([]), 10));
		const { ledger } = gatedLedger(
			1,
			(n) => (n === 1 ? () => held.promise : delay10),
			logger,
		);
		const hold = ledger.readMakerMarketExposure?.({
			billing_account_id: "blocker",
			created_by_user_id: "user-blocker",
			market_id: "prediction-market:polymarket:0xblocker",
		});
		const resolvedOrder: string[] = [];
		const reqs: Promise<unknown>[] = [];
		for (let i = 0; i < 17; i++) {
			const mk = `prediction-market:polymarket:0xco${String(i).padStart(2, "0")}`;
			const expReq = ledger.readMakerMarketExposure?.({
				billing_account_id: "acct",
				created_by_user_id: "user-acct",
				market_id: mk,
			});
			if (!expReq) throw new Error("readMakerMarketExposure missing");
			reqs.push(expReq.then(() => resolvedOrder.push(`e:${i}`)));
			const openReq = ledger.findOpenForMakerMarket?.({
				billing_account_id: "acct",
				created_by_user_id: "user-acct",
				target_id: "11111111-1111-4111-8111-111111111111",
				market_id: mk,
				token_ids: ["1001"],
			});
			if (!openReq) throw new Error("findOpenForMakerMarket missing");
			reqs.push(openReq.then(() => resolvedOrder.push(`o:${i}`)));
		}
		await vi.advanceTimersByTimeAsync(0);
		held.resolve([]);
		await hold;
		await vi.advanceTimersByTimeAsync(50);
		await Promise.all(reqs);
		// First 32 completions are both exposure+open of markets 0..15; last 2 are market 16 together.
		expect(resolvedOrder.slice(-2).sort()).toEqual(["e:16", "o:16"]);
		vi.setSystemTime(61_000);
		const flush = ledger.readMakerMarketExposure?.({
			billing_account_id: "flush",
			created_by_user_id: "user-flush",
			market_id: "prediction-market:polymarket:0xflush",
		});
		await vi.advanceTimersByTimeAsync(20);
		await flush;
		const minutes = lines.filter(
			(line) => line.event === "poly.maker_read_gate.minute",
		);
		expect(minutes).toHaveLength(1);
		expect(minutes[0]?.ops).toMatchObject({
			account_batch: {
				statements: 3, // 1 blocker + chunk1 (16 mkts = 32 members) + chunk2 (1 mkt = 2 members)
				members: 35,
				max_batch: 32,
			},
		});
	});

	it("lets a queued guard read preempt chunk 2 immediately after chunk 1 settles (GUARD_FIRST)", async () => {
		const held = deferred<unknown[]>();
		const chunk1 = deferred<unknown[]>();
		const delay20 = () =>
			new Promise<unknown[]>((resolve) => setTimeout(() => resolve([]), 20));
		const { ledger, guard } = gatedLedger(1, (n) => {
			if (n === 1) return () => held.promise;
			if (n === 2) return () => chunk1.promise;
			return delay20;
		});
		const order: string[] = [];
		const hold = ledger.readMakerMarketExposure?.({
			billing_account_id: "blocker",
			created_by_user_id: "user-blocker",
			market_id: "prediction-market:polymarket:0xblocker",
		});
		const reads = Array.from({ length: 48 }, (_, i) => {
			const req = ledger.readMakerMarketExposure?.({
				billing_account_id: "acct",
				created_by_user_id: "user-acct",
				market_id: `prediction-market:polymarket:0xg${String(i).padStart(2, "0")}`,
			});
			if (!req) throw new Error("readMakerMarketExposure missing");
			return req.then(() => {
				if (i === 0) order.push("chunk1");
				if (i === 16) order.push("chunk2");
				if (i === 32) order.push("chunk3");
			});
		});
		await vi.advanceTimersByTimeAsync(0);
		held.resolve([]);
		await hold;
		// Chunk 1 now holds the slot; enqueue the guard read while chunks 2 & 3 wait.
		const g = settled(
			guard("acct").then((v) => {
				order.push("guard");
				return v;
			}),
		);
		await vi.advanceTimersByTimeAsync(100);
		expect(g.done).toBe(false);
		chunk1.resolve([]);
		await vi.advanceTimersByTimeAsync(20);
		expect(g.done).toBe(true);
		expect(g.error).toBeUndefined();
		expect(g.at).toBe(120);
		expect(order.slice(0, 2)).toEqual(["chunk1", "guard"]);
		await vi.advanceTimersByTimeAsync(40);
		await Promise.all(reads);
		expect(order).toEqual(["chunk1", "guard", "chunk2", "chunk3"]);
	});

  it("isolates DB failures to the failing chunk while later chunks succeed", async () => {
    const held = deferred<unknown[]>();
    const { ledger } = gatedLedger(1, (n) => {
      if (n === 1) return () => held.promise;
      if (n === 2) return () => Promise.reject(new Error("chunk1_boom"));
      return empty;
    });
    const hold = ledger.readMakerMarketExposure?.({
      billing_account_id: "blocker",
      created_by_user_id: "user-blocker",
      market_id: "prediction-market:polymarket:0xblocker",
    });
    const reads = Array.from({ length: 33 }, (_, i) =>
      settled(
        ledger.readMakerMarketExposure?.({
          billing_account_id: "acct",
          created_by_user_id: "user-acct",
          market_id: `prediction-market:polymarket:0xe${String(i).padStart(2, "0")}`,
        }) as Promise<unknown>
      )
    );
    await vi.advanceTimersByTimeAsync(0);
    held.resolve([]);
    await hold;
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 16; i++) {
      expect(reads[i]?.error).toMatchObject({ message: "chunk1_boom" });
    }
    for (let i = 16; i < 33; i++) {
      expect(reads[i]?.error).toBeUndefined();
      expect(reads[i]?.value).toEqual([]);
    }
  });

  it("coalesces new arrivals during an in-flight chunk into the pending remainder without extra gate slots", async () => {
    const { logger, lines } = capturingLogger();
    const held = deferred<unknown[]>();
    const chunk1 = deferred<unknown[]>();
    const { ledger } = gatedLedger(
      1,
      (n) => {
        if (n === 1) return () => held.promise;
        if (n === 2) return () => chunk1.promise;
        return empty;
      },
      logger
    );
    const hold = ledger.readMakerMarketExposure?.({
      billing_account_id: "blocker",
      created_by_user_id: "user-blocker",
      market_id: "prediction-market:polymarket:0xblocker",
    });
    const first20 = Array.from({ length: 20 }, (_, i) =>
      ledger.readMakerMarketExposure?.({
        billing_account_id: "acct",
        created_by_user_id: "user-acct",
        market_id: `prediction-market:polymarket:0xc${String(i).padStart(2, "0")}`,
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    held.resolve([]);
    await hold;
    // Chunk 1 (0..15) is running; remainder holds 16..19. Queue 20..24 while chunk 1 is in flight.
    const next5 = Array.from({ length: 5 }, (_, i) =>
      ledger.readMakerMarketExposure?.({
        billing_account_id: "acct",
        created_by_user_id: "user-acct",
        market_id: `prediction-market:polymarket:0xc${String(20 + i).padStart(2, "0")}`,
      })
    );
    chunk1.resolve([]);
    await Promise.all([...first20, ...next5]);
    vi.setSystemTime(61_000);
    await ledger.readMakerMarketExposure?.({
      billing_account_id: "flush",
      created_by_user_id: "user-flush",
      market_id: "prediction-market:polymarket:0xflush",
    });
    const minutes = lines.filter((line) => line.event === "poly.maker_read_gate.minute");
    expect(minutes).toHaveLength(1);
    expect(minutes[0]?.ops).toMatchObject({
      account_batch: {
        statements: 3, // 1 blocker + chunk1 (16) + chunk2 (4 remainder + 5 coalesced = 9)
        members: 26,
        max_batch: 16,
      },
    });
  });
});
