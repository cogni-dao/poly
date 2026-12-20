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
