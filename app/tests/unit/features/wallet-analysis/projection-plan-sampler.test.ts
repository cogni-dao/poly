// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** The plan sampler shapes EXPLAIN ANALYZE into time and buffer counts, runs one plan per run, and skips when unsafe (task.1791071032). */
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAN_SAMPLE_FIRST_DELAY_MS,
  PLAN_SAMPLE_POLL_MS,
  startProjectionPlanSamplerJob,
} from "@/bootstrap/jobs/projection-plan-sampler.job";
import {
  DB_SIZE_GUARD_BYTES,
  PLAN_NODE_LIMIT,
  PLAN_TIMEOUT,
  type PlanDb,
  sampleProjectionPlan,
  summarizeAnalyzedPlan,
} from "@/features/wallet-analysis/server/projection-plan-sampler";
import { EVENT_NAMES } from "@/shared/observability/events";

const dialect = new PgDialect();
const text = (q: SQL): string => dialect.sqlToQuery(q).sql;

const detail = {
  "Planning Time": 1.2,
  "Execution Time": 900,
  Plan: {
    "Node Type": "Aggregate",
    "Actual Total Time": 900,
    "Actual Loops": 1,
    "Actual Rows": 1,
    Plans: [
      {
        "Node Type": "Seq Scan",
        "Relation Name": "poly_copy_trade_fills",
        Filter: "((attributes ->> 'side'::text) = 'SECRET-VALUE'::text)",
        "Actual Total Time": 800,
        "Actual Loops": 1,
        "Actual Rows": 52000,
        "Shared Hit Blocks": 10,
        "Shared Read Blocks": 4000,
      },
      {
        "Node Type": "CTE Scan",
        "CTE Name": "current_ranked",
        "Actual Total Time": 50,
        "Actual Loops": 2,
        "Actual Rows": 400,
      },
    ],
  },
};

describe("summarizeAnalyzedPlan", () => {
  it("orders nodes by their own time and keeps no filter text", () => {
    const summary = summarizeAnalyzedPlan("order_summary", detail);
    expect(summary.executionMs).toBe(900);
    expect(summary.nodes.map((n) => n.node)).toEqual([
      "Seq Scan",
      "CTE Scan",
      "Aggregate",
    ]);
    expect(summary.nodes[0]).toMatchObject({
      relation: "poly_copy_trade_fills",
      exclusiveMs: 800,
      actualRows: 52000,
      sharedRead: 4000,
    });
    // 900 - 800 - (50 ms x 2 loops), floored at 0
    expect(summary.nodes[2]?.exclusiveMs).toBe(0);
    expect(JSON.stringify(summary)).not.toContain("SECRET-VALUE");
  });

  it("charges a CTE definition once, to its subplan, not again to its scan", () => {
    const cte = {
      Plan: {
        "Node Type": "Aggregate",
        "Actual Total Time": 1000,
        "Actual Loops": 1,
        Plans: [
          {
            "Node Type": "Seq Scan",
            "Subplan Name": "CTE ledger_candidates",
            "Relation Name": "poly_copy_trade_fills",
            "Parent Relationship": "InitPlan",
            "Actual Total Time": 900,
            "Actual Loops": 1,
          },
          {
            "Node Type": "CTE Scan",
            "CTE Name": "ledger_candidates",
            "Actual Total Time": 950,
            "Actual Loops": 1,
          },
        ],
      },
    };
    const byNode = summarizeAnalyzedPlan("economic_projection", cte).nodes;
    expect(byNode.find((n) => n.node === "Seq Scan")?.exclusiveMs).toBe(900);
    expect(byNode.find((n) => n.node === "CTE Scan")?.exclusiveMs).toBe(50);
    // 1000 - 950 (the scan, which already holds the definition) = 50; the subplan is not subtracted again
    expect(byNode.find((n) => n.node === "Aggregate")?.exclusiveMs).toBe(50);
  });

  it("caps the node list", () => {
    const wide = {
      Plan: {
        "Node Type": "Append",
        "Actual Total Time": 1,
        Plans: Array.from({ length: 40 }, () => ({
          "Node Type": "Seq Scan",
          "Actual Total Time": 1,
        })),
      },
    };
    expect(summarizeAnalyzedPlan("order_summary", wide).nodes).toHaveLength(
      PLAN_NODE_LIMIT
    );
  });
});

function fakeDb(opts: { bytes?: number; account?: string | null }) {
  const statements: string[] = [];
  const transactionOptions: unknown[] = [];
  const db: PlanDb = {
    async transaction(fn, options) {
      transactionOptions.push(options);
      return fn({
        async execute(q) {
          const t = text(q);
          statements.push(t);
          if (t.includes("pg_database_size"))
            return [{ bytes: String(opts.bytes ?? 1_000_000) }];
          if (t.includes("GROUP BY billing_account_id"))
            return opts.account === null
              ? []
              : [{ billing_account_id: opts.account ?? "acct-1" }];
          if (t.includes("FROM poly_wallet_connections"))
            return [
              {
                address: `0x${"1".repeat(40)}`,
                connection_kind: "privy_live",
                trading_approvals_ready_at: null,
                auto_wrap_consent_at: null,
                auto_wrap_revoked_at: null,
                auto_wrap_floor_usdce_6dp: null,
              },
            ];
          if (t.startsWith("EXPLAIN")) return [{ "QUERY PLAN": [detail] }];
          return [];
        },
      });
    },
  };
  return { db, statements, transactionOptions };
}

describe("sampleProjectionPlan", () => {
  it("explains exactly one statement in a read-only, time-bounded transaction", async () => {
    const { db, statements, transactionOptions } = fakeDb({});
    const run = await sampleProjectionPlan(db, "order_summary");
    expect(run.kind).toBe("sampled");
    expect(transactionOptions).toEqual([{ accessMode: "read only" }]);
    expect(PLAN_TIMEOUT).toBe("10s");
    expect(statements[0]).toContain("statement_timeout = '10s'");
    expect(statements.filter((s) => s.startsWith("EXPLAIN"))).toHaveLength(1);
    expect(statements.find((s) => s.startsWith("EXPLAIN"))).toMatch(
      /^EXPLAIN \(ANALYZE, BUFFERS, FORMAT JSON\)/
    );
  });

  it("does nothing when the database is over the size guard", async () => {
    const { db, statements } = fakeDb({ bytes: DB_SIZE_GUARD_BYTES + 1 });
    expect(await sampleProjectionPlan(db, "economic_projection")).toEqual({
      kind: "skipped",
      reason: "db_size_guard",
    });
    expect(statements.some((s) => s.startsWith("EXPLAIN"))).toBe(false);
    // the guard runs before any user-table read
    expect(statements.some((s) => s.includes("poly_copy_trade_fills"))).toBe(false);
  });

  it("fails closed when the size cannot be read", async () => {
    const { db, statements } = fakeDb({ bytes: Number.NaN });
    expect(await sampleProjectionPlan(db, "order_summary")).toEqual({
      kind: "skipped",
      reason: "db_size_unreadable",
    });
    expect(statements.some((s) => s.startsWith("EXPLAIN"))).toBe(false);
  });

  it("skips when no account has recent fills", async () => {
    const { db, statements } = fakeDb({ account: null });
    expect(await sampleProjectionPlan(db, "trade_activity_1w")).toEqual({
      kind: "skipped",
      reason: "no_active_account",
    });
    expect(statements.some((s) => s.startsWith("EXPLAIN"))).toBe(false);
  });
});

describe("plan sampler job", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function makeLogger() {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
    logger.child.mockReturnValue(logger);
    return logger;
  }

  it("rotates statements, logs skips, and skips one run after a failure", async () => {
    const logger = makeLogger();
    const sample = vi
      .fn()
      .mockResolvedValueOnce({ kind: "sampled", plan: { statement: "economic_projection", nodes: [] } })
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ kind: "skipped", reason: "db_size_guard" });
    const stop = startProjectionPlanSamplerJob({
      db: {} as never,
      // biome-ignore lint/suspicious/noExplicitAny: test logger
      logger: logger as any,
      sample,
      startIndex: 0,
    });
    await vi.advanceTimersByTimeAsync(PLAN_SAMPLE_FIRST_DELAY_MS);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(sample.mock.calls[0]?.[1]).toBe("economic_projection");
    // second run fails
    await vi.advanceTimersByTimeAsync(PLAN_SAMPLE_POLL_MS - PLAN_SAMPLE_FIRST_DELAY_MS);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(sample.mock.calls[1]?.[1]).toBe("order_summary");
    // third tick is skipped because the previous run failed
    await vi.advanceTimersByTimeAsync(PLAN_SAMPLE_POLL_MS);
    expect(sample).toHaveBeenCalledTimes(2);
    // fourth tick runs the next statement and logs the size-guard skip
    await vi.advanceTimersByTimeAsync(PLAN_SAMPLE_POLL_MS);
    expect(sample).toHaveBeenCalledTimes(3);
    expect(sample.mock.calls[2]?.[1]).toBe("trade_activity_1w");
    stop();
    const events = [...logger.info.mock.calls, ...logger.warn.mock.calls].map(
      (call) => (call[0] as { event?: string; reason?: string })
    );
    expect(events.map((e) => e.event)).toEqual([
      EVENT_NAMES.POLY_PROJECTION_PLAN_SAMPLED,
      EVENT_NAMES.POLY_PROJECTION_PLAN_SKIPPED,
      EVENT_NAMES.POLY_PROJECTION_PLAN_SKIPPED,
      EVENT_NAMES.POLY_PROJECTION_PLAN_SAMPLE_FAILED,
    ]);
    expect(events.filter((e) => e.event === EVENT_NAMES.POLY_PROJECTION_PLAN_SKIPPED).map((e) => e.reason)).toEqual(["previous_failure", "db_size_guard"]);
  });
});
