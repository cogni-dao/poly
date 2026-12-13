// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/trading/order-ledger-cap-atomicity.test`
 * Purpose: Prove that bug.5129's round-trip cut on the tenant pending insert keeps
 *   CAP_IS_PER_TOKEN_ID (bug.5004) atomic: inside `withTenantScope` the capped insert
 *   runs advisory lock → cap SUM → INSERT as separate statements on the SAME tenant
 *   transaction, with no SAVEPOINT, and a cap breach writes nothing.
 * Scope: Unit. The db is a statement recorder, not Postgres: it proves statement
 *   ORDER and transaction identity. That the lock serializes real concurrent
 *   inserts is proven against real Postgres in
 *   `tests/component/db/order-ledger-exposure-cap.int.test.ts`.
 * Invariants:
 *   - LOCK_BEFORE_SUM: the SUM is a later statement than the lock, so under READ
 *     COMMITTED its snapshot includes every competitor committed before the lock.
 *   - ONE_TENANT_TX: lock, SUM and INSERT share the tenant transaction (the xact lock
 *     holds to its COMMIT); no nested SAVEPOINT round trips.
 *   - The legacy root path (not in a transaction) still opens its own transaction.
 * Side-effects: none
 * Links: src/features/trading/order-ledger.ts, work/items/bug.5129
 * @internal
 */

import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { describe, expect, it } from "vitest";

import { createOrderLedger } from "@/features/trading/order-ledger";
import {
  type InsertPendingInput,
  PositionCapReachedError,
} from "@/features/trading/order-ledger.types";

const ACCOUNT = "207795de-891c-4791-9f8b-aa0f0bcc4911";
const USER = "3b6496f2-0d6c-4e43-9a43-6f1b6b1b2c11";
const MARKET = "0xmarket";
const TOKEN = "101";

const dialect = new PgDialect();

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

/**
 * Records every statement with the id of the connection-level transaction it ran
 * on. `transaction()` on the root opens tx N; `transaction()` on a tx is a SAVEPOINT.
 */
function recordingDb(reservedUsdc: string) {
  const log: Array<{ tx: number; stmt: string }> = [];
  let nextTx = 0;
  const makeTx = (id: number) => {
    // biome-ignore lint/suspicious/noExplicitAny: duck-typed drizzle tx
    const tx: any = {
      execute: async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
        const text = dialect.sqlToQuery(query).sql;
        log.push({
          tx: id,
          stmt: text.includes("pg_advisory_xact_lock")
            ? "LOCK"
            : text.includes("app.current_user_id")
              ? "SET_TENANT"
              : text,
        });
      },
      select: () => ({
        from: () => ({
          where: async () => {
            log.push({ tx: id, stmt: "CAP_SUM" });
            return [{ sum: reservedUsdc }];
          },
        }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              log.push({ tx: id, stmt: "INSERT" });
              return [{ fillId: "fill-1" }];
            },
          }),
          // A bare awaited insert (the decision row) records itself.
          then: (resolve: (value: unknown) => void) => {
            log.push({ tx: id, stmt: "DECISION_INSERT" });
            resolve(undefined);
          },
        }),
      }),
      transaction: async (fn: (inner: unknown) => Promise<unknown>) => {
        log.push({ tx: id, stmt: "SAVEPOINT" });
        return fn(tx);
      },
    };
    return tx;
  };
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const id = ++nextTx;
      log.push({ tx: id, stmt: "BEGIN" });
      try {
        const out = await fn(makeTx(id));
        log.push({ tx: id, stmt: "COMMIT" });
        return out;
      } catch (err) {
        log.push({ tx: id, stmt: "ROLLBACK" });
        throw err;
      }
    },
  } as unknown as PostgresJsDatabase<Record<string, unknown>>;
  return { db, log };
}

function pending(sizeUsdc: number): InsertPendingInput {
  return {
    billing_account_id: ACCOUNT,
    created_by_user_id: USER,
    target_id: "11111111-1111-4111-8111-111111111111",
    fill_id: "data-api:abc",
    observed_at: new Date("2026-12-11T00:00:00.000Z"),
    max_market_intent_usdc: 5,
    intent: {
      provider: "polymarket",
      market_id: MARKET,
      outcome: "YES",
      side: "BUY",
      size_usdc: sizeUsdc,
      limit_price: 0.5,
      client_order_id: "coid-1",
      attributes: { token_id: TOKEN, placement: "limit" },
    },
  };
}

function tenantLedger(appDb: PostgresJsDatabase<Record<string, unknown>>) {
  const unusedRoot = {} as PostgresJsDatabase<Record<string, unknown>>;
  return createOrderLedger({
    db: unusedRoot,
    appDb,
    logger: silentLogger(),
    resolveExecutionMode: async () => "live",
  }).forTenant({ billing_account_id: ACCOUNT, created_by_user_id: USER });
}

describe("tenant pending insert keeps the per-token cap atomic (bug.5004, bug.5129)", () => {
  it("runs lock → cap SUM → INSERT on the one tenant transaction, without a SAVEPOINT", async () => {
    const { db, log } = recordingDb("3");
    const { billing_account_id: _b, created_by_user_id: _u, ...input } =
      pending(1);

    await tenantLedger(db).insertPending(input);

    expect(log.map((entry) => entry.stmt)).toEqual([
      "BEGIN",
      "SET_TENANT",
      "LOCK",
      "CAP_SUM",
      "INSERT",
      "COMMIT",
    ]);
    // ONE_TENANT_TX: the xact lock and the insert share one transaction.
    expect(new Set(log.map((entry) => entry.tx))).toEqual(new Set([1]));
  });

  it("refuses a breach after the locked SUM and writes nothing", async () => {
    const { db, log } = recordingDb("4.5");
    const { billing_account_id: _b, created_by_user_id: _u, ...input } =
      pending(1);

    await expect(tenantLedger(db).insertPending(input)).rejects.toBeInstanceOf(
      PositionCapReachedError
    );

    expect(log.map((entry) => entry.stmt)).toEqual([
      "BEGIN",
      "SET_TENANT",
      "LOCK",
      "CAP_SUM",
      "ROLLBACK",
    ]);
  });

  it("keeps the legacy root path's own transaction around the lock", async () => {
    const { db, log } = recordingDb("0");
    const ledger = createOrderLedger({
      db,
      logger: silentLogger(),
      resolveExecutionMode: async () => "live",
    });

    await ledger.insertPending(pending(1));

    expect(log.map((entry) => entry.stmt)).toEqual([
      "BEGIN",
      "LOCK",
      "CAP_SUM",
      "INSERT",
      "COMMIT",
    ]);
  });
});

describe("a fixed execution mode skips the per-write venue read (task.1791071082)", () => {
  it("stamps mode_override without resolving; omitted, it resolves as before", async () => {
    const { db } = recordingDb("0");
    let resolved = 0;
    const ledger = createOrderLedger({
      db: {} as PostgresJsDatabase<Record<string, unknown>>,
      appDb: db,
      logger: silentLogger(),
      resolveExecutionMode: async () => {
        resolved += 1;
        return "live";
      },
    }).forTenant({ billing_account_id: ACCOUNT, created_by_user_id: USER });
    const { billing_account_id: _b, created_by_user_id: _u, ...input } =
      pending(1);

    await expect(
      ledger.insertPending({ ...input, mode_override: "paper" })
    ).resolves.toBe("paper");
    await expect(
      ledger.claimPending({ ...input, mode_override: "paper" })
    ).resolves.toEqual({ inserted: true, mode: "paper" });
    expect(resolved).toBe(0);

    await expect(ledger.insertPending(input)).resolves.toBe("live");
    expect(resolved).toBe(1);
  });
});

describe("a decision row can ride in the pending-row transaction (task.1791071082)", () => {
  const decisionRow = {
    target_id: "11111111-1111-4111-8111-111111111111",
    fill_id: "session:decision:1",
    outcome: "placed",
    reason: "quoted",
    intent: { market_id: MARKET },
    receipt: null,
    decided_at: new Date("2026-12-11T00:00:00.000Z"),
  };

  it("writes the decision row first, then lock → cap SUM → INSERT, in ONE transaction", async () => {
    const { db, log } = recordingDb("0");
    const { billing_account_id: _b, created_by_user_id: _u, ...input } =
      pending(1);

    await tenantLedger(db).insertPending({ ...input, with_decision: decisionRow });

    expect(log.map((entry) => entry.stmt)).toEqual([
      "BEGIN",
      "SET_TENANT",
      "DECISION_INSERT",
      "LOCK",
      "CAP_SUM",
      "INSERT",
      "COMMIT",
    ]);
    expect(new Set(log.map((entry) => entry.tx))).toEqual(new Set([1]));
  });

  it("rolls the decision row back with a refused pending row", async () => {
    const { db, log } = recordingDb("4.5");
    const { billing_account_id: _b, created_by_user_id: _u, ...input } =
      pending(1);

    await expect(
      tenantLedger(db).insertPending({ ...input, with_decision: decisionRow })
    ).rejects.toBeInstanceOf(PositionCapReachedError);
    expect(log.map((entry) => entry.stmt).at(-1)).toBe("ROLLBACK");
  });
});

/**
 * story.5039 — the dedup read that drives `already_resting` and the cancel-target read return only
 * orders that can still rest on the book. An `error` row (e.g. a CLOB rejection written by
 * markError with no order id) and a canceled row without a proven final cancellation still
 * RESERVE cash in the cap SUM, but never read as resting. Structural: the db records the SQL each
 * read sends; the predicate semantics run against Postgres in the component suite.
 */
describe("resting reads vs reservations (story.5039)", () => {
  function sqlRecorder() {
    const where: string[] = [];
    const selections: string[] = [];
    const render = (q: unknown) =>
      dialect.sqlToQuery(q as Parameters<PgDialect["sqlToQuery"]>[0]).sql;
    const db = {
      select: (cols?: Record<string, unknown>) => {
        for (const v of Object.values(cols ?? {}))
          if (v && typeof v === "object" && "queryChunks" in v)
            selections.push(render(v));
        const tail = (cond: unknown) => {
          where.push(render(cond));
          const rows = [{ sum: "0" }];
          return Object.assign(Promise.resolve(rows), {
            limit: async () => [],
          });
        };
        return { from: () => ({ where: tail }) };
      },
    } as unknown as PostgresJsDatabase<Record<string, unknown>>;
    return { db, where, selections };
  }
  const ledgerOn = (db: PostgresJsDatabase<Record<string, unknown>>) =>
    createOrderLedger({
      db,
      logger: silentLogger(),
      resolveExecutionMode: async () => "live",
    });
  const args = {
    billing_account_id: ACCOUNT,
    target_id: "11111111-1111-4111-8111-111111111111",
    market_id: MARKET,
    token_id: TOKEN,
  };
  const RESTING = `"poly_copy_trade_fills"."status" IN ('pending','open','partial') AND NOT COALESCE(`;

  it("hasOpenForMarket and findOpenForMarket read only pending/open/partial unresolved orders", async () => {
    const { db, where } = sqlRecorder();
    await ledgerOn(db).hasOpenForMarket(args);
    await ledgerOn(db).findOpenForMarket(args);
    expect(where).toHaveLength(2);
    for (const clause of where) {
      // The status gate is ANDed with unresolvedOrder: an `error` row or a canceled row
      // cannot satisfy it, so neither produces an already_resting skip or a repeated cancel.
      expect(clause).toContain(RESTING);
    }
  });

  it("the cap SUM still reserves error rows and canceled rows without a proven final cancellation", async () => {
    const { db, selections } = sqlRecorder();
    await ledgerOn(db).cumulativeIntentForMarketToken(ACCOUNT, MARKET, TOKEN);
    const reservation = selections.join("\n");
    expect(reservation).toContain(`"poly_copy_trade_fills"."status" IN ('pending','open','partial','error')`);
    expect(reservation).toMatch(/"poly_copy_trade_fills"\."status" = 'canceled' AND NOT COALESCE\(/);
    expect(reservation).not.toContain(RESTING);
  });
});
