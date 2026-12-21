// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/db/pool-utilization`
 * Purpose: bug.5226 — the service-pool utilization summary attributes held and queued time per unit.
 * Scope: Pure unit test over a fake postgres.js client; no database.
 * Links: app/src/adapters/server/db/pool-utilization.ts
 * @internal
 */

import type { Sql } from "postgres";
import { describe, expect, it } from "vitest";

import {
  createPoolUtilization,
  firstTable,
} from "@/adapters/server/db/pool-utilization";
import { asCaller, runAsCaller } from "@/shared/observability/pool-caller";

/** A lazy query that runs on its first `then` and settles when `finish` is called. */
function lazyQuery() {
  let resolve!: (v: unknown) => void;
  const settled = new Promise((r) => {
    resolve = r;
  });
  const q = {
    started: false,
    // biome-ignore lint/suspicious/noThenProperty: models the driver's lazy query.
    then(onF?: (v: unknown) => unknown, onR?: (e: unknown) => unknown) {
      q.started = true;
      return settled.then(onF, onR);
    },
    finish: () => resolve([]),
  };
  return q;
}

function fakeSql() {
  const issued: ReturnType<typeof lazyQuery>[] = [];
  const txTexts: string[] = [];
  let finishTx!: () => void;
  const fn = ((..._args: unknown[]) => {
    const q = lazyQuery();
    issued.push(q);
    return q;
  }) as unknown as Sql;
  Object.assign(fn, {
    unsafe: (_text: string) => {
      const q = lazyQuery();
      issued.push(q);
      return q;
    },
    begin: (cb: (tx: Sql) => Promise<unknown>) => {
      const tx = {
        unsafe: (text: string) => {
          txTexts.push(text);
          return Promise.resolve([]);
        },
      } as unknown as Sql;
      return new Promise((resolve) => {
        finishTx = () => resolve(undefined);
        void cb(tx);
      });
    },
  });
  return { sql: fn, issued, txTexts, finishTx: () => finishTx() };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("firstTable", () => {
  it("names the first from/into/update target without SQL text", () => {
    expect(firstTable('select "id" from "billing_accounts" where "id" = $1')).toBe(
      "billing_accounts",
    );
    expect(firstTable('insert into "poly_maker_entries" ("a") values ($1)')).toBe(
      "poly_maker_entries",
    );
    expect(firstTable('update "public"."poly_orders" set "x" = $1')).toBe(
      "poly_orders",
    );
    expect(firstTable("set local statement_timeout = '2500ms'")).toBeNull();
  });
  it("names the maker table for the batched heartbeat statement, not the controls it reads (task.1791071193)", () => {
    const batched = `insert into poly_algorithm_observations (billing_account_id) select c.billing_account_id from jsonb_to_recordset($1::jsonb) as v(billing_account_id text) join poly_algorithm_controls c on c.billing_account_id = v.billing_account_id`;
    expect(firstTable(batched)).toBe("poly_algorithm_observations");
  });
});

describe("createPoolUtilization", () => {
  it("splits a one-connection pool's elapsed time into held and queued", async () => {
    let t = 0;
    const u = createPoolUtilization({ pool: "service", max: 1, now: () => t });
    const fake = fakeSql();
    const sql = u.instrument(fake.sql);

    // Two statements called at t=0; the first completes at 100, the second at 300.
    const a = sql.unsafe('select 1 from "billing_accounts"');
    const b = sql.unsafe('select 1 from "virtual_keys"');
    void Promise.resolve(a);
    void Promise.resolve(b);
    await tick();
    t = 100;
    fake.issued[0]?.finish();
    await tick();
    t = 300;
    fake.issued[1]?.finish();
    await tick();

    const s = u.flush();
    expect(s).toMatchObject({
      pool: "service",
      max: 1,
      units: 2,
      busy_ms: 300, // 100 + (300 − 100)
      queued_ms: 100, // the second waited for the first
      wait_p50_ms: 0,
      wait_max_ms: 100,
    });
    expect(s?.top).toEqual([
      { table: "virtual_keys", held_ms: 200, units: 1 },
      { table: "billing_accounts", held_ms: 100, units: 1 },
    ]);
    expect(u.flush()).toBeNull();
  });

  it("counts a transaction as one unit named by its first table", async () => {
    let t = 0;
    const u = createPoolUtilization({ pool: "service", max: 1, now: () => t });
    const fake = fakeSql();
    const sql = u.instrument(fake.sql);

    const run = sql.begin(async (tx) => {
      await tx.unsafe("set local statement_timeout = '2500ms'");
      await tx.unsafe('select 1 from "poly_order_ledger"');
      await tx.unsafe('select 1 from "poly_markets"');
    });
    await tick();
    t = 450;
    fake.finishTx();
    await run;
    await tick();

    const s = u.flush();
    expect(s?.units).toBe(1);
    expect(s?.busy_ms).toBe(450);
    expect(s?.top).toEqual([
      { table: "poly_order_ledger", held_ms: 450, units: 1 },
    ]);
    expect(fake.txTexts).toHaveLength(3);
  });

  it("does not track a query that is never awaited", async () => {
    const u = createPoolUtilization({ pool: "service", max: 1, now: () => 0 });
    const fake = fakeSql();
    u.instrument(fake.sql).unsafe('select 1 from "x"');
    await tick();
    expect(fake.issued[0]?.started).toBe(false);
    expect(u.flush()).toBeNull();
  });
});

describe("freeze detection (bug.5227)", () => {
  /** A fake sql whose transaction hands its callback a tx with unsafe + savepoint. */
  function txSql() {
    let finishTx!: () => void;
    let tx!: Sql;
    const issued: ReturnType<typeof lazyQuery>[] = [];
    const sql = (() => lazyQuery()) as unknown as Sql;
    Object.assign(sql, {
      unsafe: () => {
        const q = lazyQuery();
        issued.push(q);
        return q;
      },
      begin: (cb: (tx: Sql) => Promise<unknown>) => {
        const savepointTx = {
          unsafe: () => Promise.resolve([]),
        } as unknown as Sql;
        tx = {
          unsafe: () => Promise.resolve([]),
          savepoint: (...a: unknown[]) =>
            (a[a.length - 1] as (sp: Sql) => unknown)(savepointTx),
        } as unknown as Sql;
        return new Promise((resolve) => {
          finishTx = () => resolve(undefined);
          void cb(tx);
        });
      },
      reserve: () => {
        const reserved = { release: () => Promise.resolve() };
        return Promise.resolve(reserved);
      },
    });
    return { sql, issued, finishTx: () => finishTx() };
  }

  function harness(overrides: { exitOnFreeze?: boolean } = {}) {
    const t = { now: 0 };
    const events: string[] = [];
    const frozenLines: Record<string, unknown>[] = [];
    const exits: number[] = [];
    const u = createPoolUtilization({
      pool: "service",
      max: 1,
      now: () => t.now,
      log: {
        info: () => {},
        error: (obj) => {
          events.push("log");
          frozenLines.push(obj);
        },
      },
      exitOnFreeze: overrides.exitOnFreeze ?? true,
      exit: (code) => {
        events.push("exit");
        exits.push(code);
      },
      freezeAfterMs: 300_000,
      freezeCheckMs: 3_600_000, // the interval never fires in a test; tests call check()
    });
    /** Advance the clock, then run two checks 5 s apart. */
    const advance = (ms: number) => {
      t.now += ms;
    };
    const checkTwice = () => {
      u.check();
      t.now += 5_000;
      u.check();
    };
    return { t, u, events, frozenLines, exits, advance, checkTwice };
  }

  it("never trips on an idle pool, then a first call after a long idle", async () => {
    const h = harness();
    h.advance(900_000);
    h.checkTwice();
    const fake = txSql();
    const sql = h.u.instrument(fake.sql);
    void Promise.resolve(sql.unsafe('select 1 from "a"'));
    await tick();
    h.checkTwice();
    expect(h.exits).toEqual([]);
    h.u.stop();
  });

  it("trips once on a statement pending 300 s on two checks, logging before exit(70)", async () => {
    const h = harness();
    const fake = txSql();
    const sql = h.u.instrument(fake.sql);
    void Promise.resolve(sql.unsafe('select 1 from "poly_markets"'));
    await tick();
    h.advance(300_000);
    h.u.check(); // first stalled check: not yet
    expect(h.exits).toEqual([]);
    h.t.now += 5_000;
    h.u.check(); // second stalled check: freeze
    h.advance(60_000);
    h.checkTwice(); // already reported: no second line, no second exit
    expect(h.exits).toEqual([70]);
    expect(h.events).toEqual(["log", "exit"]);
    expect(h.frozenLines).toHaveLength(1);
    expect(h.frozenLines[0]).toMatchObject({
      event: "adapter.db_pool.frozen",
      kind: "statement",
      table: "poly_markets",
      pending: 1,
      statements: 0,
      exiting: true,
    });
    expect(JSON.stringify(h.frozenLines[0])).not.toContain("select");
    h.u.stop();
  });

  it("only logs when exitOnFreeze is false", async () => {
    const h = harness({ exitOnFreeze: false });
    const fake = txSql();
    void Promise.resolve(h.u.instrument(fake.sql).unsafe('select 1 from "x"'));
    await tick();
    h.advance(300_000);
    h.checkTwice();
    expect(h.exits).toEqual([]);
    expect(h.frozenLines).toHaveLength(1);
    expect(h.frozenLines[0]).toMatchObject({ exiting: false });
    h.u.stop();
  });

  it("a completion resets the clock and re-arms a reported freeze", async () => {
    const h = harness();
    const fake = txSql();
    const sql = h.u.instrument(fake.sql);
    void Promise.resolve(sql.unsafe('select 1 from "a"'));
    await tick();
    h.advance(299_000);
    h.checkTwice();
    expect(h.exits).toEqual([]); // 304 s total but one check short of the clock on the first
    h.advance(10_000);
    h.checkTwice();
    expect(h.exits).toEqual([70]);
    fake.issued[0]?.finish();
    await tick(); // progress: re-armed
    void Promise.resolve(sql.unsafe('select 1 from "b"'));
    await tick();
    h.advance(400_000);
    h.checkTwice();
    expect(h.frozenLines).toHaveLength(2);
    h.u.stop();
  });

  it("a long transaction that keeps issuing statements, savepoints included, is not frozen", async () => {
    const h = harness();
    const fake = txSql();
    const sql = h.u.instrument(fake.sql);
    const run = sql.begin(async (tx) => {
      await tx.unsafe('select 1 from "a"');
      h.advance(200_000);
      await tx.unsafe('select 1 from "a"'); // progress at t=200 s
      h.advance(200_000); // 400 s since the call, 200 s since progress
      h.checkTwice();
      await (tx as unknown as { savepoint: (f: (sp: Sql) => Promise<unknown>) => Promise<unknown> })
        .savepoint(async (sp) => {
          h.advance(200_000);
          await sp.unsafe('select 1 from "a"'); // savepoint statement is progress too
          h.advance(200_000);
          h.checkTwice();
        });
    });
    await tick();
    expect(h.exits).toEqual([]);
    fake.finishTx();
    await run;
    h.u.stop();
  });

  it("a transaction that issues nothing for 300 s freezes and reports its statement count", async () => {
    const h = harness();
    const fake = txSql();
    const sql = h.u.instrument(fake.sql);
    void sql.begin(async (tx) => {
      await tx.unsafe('select 1 from "poly_order_ledger"');
      await new Promise(() => {}); // never settles
    });
    await tick();
    h.advance(300_000);
    h.checkTwice();
    expect(h.exits).toEqual([70]);
    expect(h.frozenLines[0]).toMatchObject({
      kind: "begin",
      table: "poly_order_ledger",
      statements: 1,
    });
    h.u.stop();
  });

  it("a rejected statement completes the unit", async () => {
    const h = harness();
    const rejecting = {
      // biome-ignore lint/suspicious/noThenProperty: models the driver's lazy query.
      then: (_f?: (v: unknown) => unknown, r?: (e: unknown) => unknown) =>
        Promise.reject(new Error("boom")).then(undefined, r),
    };
    const sql = h.u.instrument(
      Object.assign((() => rejecting) as unknown as Sql, {
        unsafe: () => rejecting,
      }),
    );
    await Promise.resolve(sql.unsafe('select 1 from "a"')).catch(() => {});
    await tick();
    h.advance(400_000);
    h.checkTwice();
    expect(h.exits).toEqual([]);
    expect(h.u.flush()?.pending).toBe(0);
    h.u.stop();
  });

  it("tracks a reservation from acquire to release and names it as kind reserve", async () => {
    const h = harness();
    const fake = txSql();
    const sql = h.u.instrument(fake.sql) as unknown as {
      reserve: () => Promise<{ release: () => Promise<void> }>;
    };
    const reserved = await sql.reserve();
    h.advance(300_000);
    h.checkTwice();
    expect(h.frozenLines[0]).toMatchObject({ kind: "reserve" });
    await reserved.release();
    expect(h.u.flush()?.pending).toBe(0);
    h.u.stop();
  });

  it("never freezes a pool larger than one connection", async () => {
    const t = { now: 0 };
    const errors: unknown[] = [];
    const u = createPoolUtilization({
      pool: "x",
      max: 4,
      now: () => t.now,
      log: { info: () => {}, error: (o) => errors.push(o) },
      exitOnFreeze: true,
      exit: () => errors.push("exit"),
      freezeCheckMs: 3_600_000,
    });
    const fake = txSql();
    void Promise.resolve(u.instrument(fake.sql).unsafe('select 1 from "a"'));
    await tick();
    t.now += 900_000;
    u.check();
    t.now += 5_000;
    u.check();
    expect(errors).toEqual([]);
    u.stop();
  });

  it("the utilization summary carries pending and oldest_pending_ms while a unit is pending", async () => {
    const h = harness();
    const fake = txSql();
    void Promise.resolve(h.u.instrument(fake.sql).unsafe('select 1 from "a"'));
    await tick();
    h.advance(42_000);
    expect(h.u.flush()).toMatchObject({
      units: 0,
      pending: 1,
      oldest_pending_ms: 42_000,
    });
    h.u.stop();
  });
});

describe("probe view and window fields (task.1791071193)", () => {
  it("snapshot ages the last success; a rejection and a reservation release are not success", async () => {
    let t = 0;
    const u = createPoolUtilization({ pool: "service", max: 1, now: () => t });
    expect(u.snapshot()).toMatchObject({
      pending: 0,
      oldest_pending_ms: 0,
      last_success_age_ms: null,
    });
    const rejecting = {
      // biome-ignore lint/suspicious/noThenProperty: models the driver's lazy query.
      then: (_f?: (v: unknown) => unknown, r?: (e: unknown) => unknown) =>
        Promise.reject(new Error("boom")).then(undefined, r),
    };
    const sql = u.instrument(
      Object.assign((() => rejecting) as unknown as Sql, {
        unsafe: () => rejecting,
        reserve: () =>
          Promise.resolve({ release: () => Promise.resolve() }),
      }),
    );
    await Promise.resolve(sql.unsafe('select 1 from "a"')).catch(() => {});
    await tick();
    expect(u.snapshot().last_success_age_ms).toBeNull(); // rejected: not success
    const reserved = await (
      sql as unknown as {
        reserve: () => Promise<{ release: () => Promise<void> }>;
      }
    ).reserve();
    await reserved.release();
    expect(u.snapshot().last_success_age_ms).toBeNull(); // release: not a statement
    t = 1_000;
    const fake = fakeSql();
    const ok = u.instrument(fake.sql);
    void Promise.resolve(ok.unsafe('select 1 from "b"'));
    await tick();
    t = 1_400;
    fake.issued[0]?.finish();
    await tick();
    t = 5_400;
    expect(u.snapshot()).toMatchObject({
      pending: 0,
      last_success_age_ms: 4_000,
    });
    u.stop();
  });

  it("snapshot names the oldest pending unit", async () => {
    let t = 0;
    const u = createPoolUtilization({ pool: "service", max: 1, now: () => t });
    const fake = fakeSql();
    void Promise.resolve(u.instrument(fake.sql).unsafe('select 1 from "a"'));
    await tick();
    t = 7_000;
    expect(u.snapshot()).toMatchObject({ pending: 1, oldest_pending_ms: 7_000 });
    u.stop();
  });

  it("the window names every maker table (zero when idle), p95, uptime and build", async () => {
    let t = 0;
    const u = createPoolUtilization({
      pool: "service",
      max: 1,
      now: () => t,
      buildSha: "abc1234",
      uptimeS: () => 42,
    });
    const fake = fakeSql();
    const sql = u.instrument(fake.sql);
    for (let i = 0; i < 20; i++) {
      void Promise.resolve(sql.unsafe('select 1 from "poly_algorithm_observations"'));
    }
    await tick();
    for (let i = 0; i < 20; i++) {
      t += 100 * (i + 1);
      fake.issued[i]?.finish();
      await tick();
    }
    const s = u.flush();
    expect(s?.units).toBe(20);
    expect(s?.build_sha).toBe("abc1234");
    expect(s?.uptime_s).toBe(42);
    expect(s?.wait_p95_ms).toBeGreaterThan(s?.wait_p50_ms ?? 0);
    expect(Object.keys(s?.maker ?? {})).toEqual([
      "poly_algorithm_controls",
      "poly_algorithm_observations",
      "poly_algorithm_input_snapshots",
      "poly_maker_runtime_state",
    ]);
    expect(s?.maker.poly_algorithm_observations?.units).toBe(20);
    expect(s?.maker.poly_algorithm_controls).toEqual({ held_ms: 0, units: 0 });
    u.stop();
  });
});


describe("caller labels (task.1791071195)", () => {
  function setup() {
    let t = 0;
    const u = createPoolUtilization({
      pool: "service",
      max: 1,
      now: () => t,
      uptimeS: () => 1,
    });
    const fake = fakeSql();
    const sql = u.instrument(fake.sql);
    return { u, fake, sql, advance: (ms: number) => (t += ms) };
  }

  it("names held time per caller, a lazy query by the label at its first then", async () => {
    const { u, fake, sql, advance } = setup();
    // Created under no label but first awaited under a job label: the then decides.
    const lazy = sql.unsafe('select 1 from "poly_copy_trade_fills"');
    const run = asCaller("order-reconciler", async () => {
      await lazy;
    });
    const pending = run();
    await tick();
    advance(300);
    fake.issued[0]?.finish();
    await pending;
    // Awaited with no label at all.
    const bare = sql.unsafe('select 1 from "graph_runs"');
    const bareRun = Promise.resolve(bare);
    await tick();
    advance(100);
    fake.issued[1]?.finish();
    await bareRun;
    const s = u.flush();
    expect(s?.callers).toEqual([
      { caller: "order-reconciler", held_ms: 300, units: 1 },
      { caller: "unlabeled", held_ms: 100, units: 1 },
    ]);
    expect(s?.top.map((r) => r.table)).toEqual(["poly_copy_trade_fills", "graph_runs"]);
    u.stop();
  });

  it("a transaction takes the label of its begin", async () => {
    const { u, fake, sql, advance } = setup();
    const done = runAsCaller("maker-control-runtime", () =>
      sql.begin(async (tx) => {
        await tx.unsafe('insert into "poly_algorithm_observations" values (1)');
      }),
    );
    await tick();
    advance(250);
    fake.finishTx();
    await done;
    const s = u.flush();
    expect(s?.callers).toEqual([
      { caller: "maker-control-runtime", held_ms: 250, units: 1 },
    ]);
    u.stop();
  });

  it("keeps the top three callers by held time", async () => {
    const { u, fake, sql, advance } = setup();
    const names = ["a", "b", "c", "d"];
    for (const [i, name] of names.entries()) {
      const p = runAsCaller(name, () =>
        Promise.resolve(sql.unsafe('select 1 from "graph_runs"')),
      );
      await tick();
      advance(100 * (i + 1));
      fake.issued[i]?.finish();
      await p;
    }
    const s = u.flush();
    expect(s?.callers.map((c) => c.caller)).toEqual(["d", "c", "b"]);
    u.stop();
  });

  it("a freeze line names the caller of the oldest pending unit", async () => {
    let t = 0;
    const errors: Record<string, unknown>[] = [];
    const u = createPoolUtilization({
      pool: "service",
      max: 1,
      now: () => t,
      freezeAfterMs: 1000,
      log: { info: () => undefined, error: (o) => void errors.push(o) },
    });
    const fake = fakeSql();
    const sql = u.instrument(fake.sql);
    void runAsCaller("research-prewarm", () =>
      Promise.resolve(sql.unsafe('select 1 from "graph_runs"')),
    );
    await tick();
    t += 1500;
    u.check();
    t += 1500;
    u.check();
    expect(errors[0]?.caller).toBe("research-prewarm");
    u.stop();
  });

  it("a timer started under a label keeps it when it fires later", async () => {
    const { u, fake, sql, advance } = setup();
    const fired = new Promise<void>((resolve) => {
      runAsCaller("paper-projection-job", () => {
        setTimeout(() => {
          void Promise.resolve(sql.unsafe('select 1 from "graph_runs"')).then(
            () => resolve(),
          );
        }, 1);
      });
    });
    await new Promise((r) => setTimeout(r, 10));
    advance(80);
    fake.issued[0]?.finish();
    await fired;
    expect(u.flush()?.callers).toEqual([
      { caller: "paper-projection-job", held_ms: 80, units: 1 },
    ]);
    u.stop();
  });

  it("a reservation takes the label at acquire and the next window starts empty", async () => {
    let t = 0;
    const u = createPoolUtilization({ pool: "service", max: 1, now: () => t });
    const released: string[] = [];
    const raw = Object.assign((() => undefined) as unknown as Sql, {
      reserve: async () => ({ release: () => void released.push("r") }),
    });
    const sql = u.instrument(raw);
    const reserved = await runAsCaller("redeem-pipelines", () => sql.reserve());
    t += 120;
    reserved.release();
    expect(u.flush()?.callers).toEqual([
      { caller: "redeem-pipelines", held_ms: 120, units: 1 },
    ]);
    expect(u.flush()).toBeNull();
    u.stop();
  });
});
