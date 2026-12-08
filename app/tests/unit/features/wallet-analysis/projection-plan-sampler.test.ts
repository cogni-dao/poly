// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** The plan sampler shapes EXPLAIN ANALYZE into time and buffer counts only (task.1791071032). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAN_NODE_LIMIT,
  summarizeAnalyzedPlan,
} from "@/features/wallet-analysis/server/projection-plan-sampler";
import {
  PLAN_SAMPLE_FIRST_DELAY_MS,
  startProjectionPlanSamplerJob,
} from "@/bootstrap/jobs/projection-plan-sampler.job";
import { EVENT_NAMES } from "@/shared/observability/events";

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
    // the aggregate's own time is 900 - 800 - 100 (50 ms x 2 loops), floored at 0
    expect(summary.nodes[2]?.exclusiveMs).toBe(0);
    expect(JSON.stringify(summary)).not.toContain("SECRET-VALUE");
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

describe("plan sampler job", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("logs a sample once, then survives a failure", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
    logger.child.mockReturnValue(logger);
    const sample = vi
      .fn()
      .mockResolvedValueOnce([{ statement: "order_summary", nodes: [] }])
      .mockRejectedValueOnce(new Error("boom"));
    const stop = startProjectionPlanSamplerJob({
      db: {} as never,
      // biome-ignore lint/suspicious/noExplicitAny: test logger
      logger: logger as any,
      sample,
      pollMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(PLAN_SAMPLE_FIRST_DELAY_MS + 1500);
    stop();
    expect(sample).toHaveBeenCalledTimes(2);
    expect(logger.info.mock.calls[0]?.[0]).toMatchObject({
      event: EVENT_NAMES.POLY_PROJECTION_PLAN_SAMPLED,
    });
    expect(logger.warn.mock.calls[0]?.[0]).toMatchObject({
      event: EVENT_NAMES.POLY_PROJECTION_PLAN_SAMPLE_FAILED,
    });
  });
});
