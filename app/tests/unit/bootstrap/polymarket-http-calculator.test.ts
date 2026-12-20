// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.polymarket-http@1`: Polymarket API errors (4xx, 429, 5xx, network) or responses over 1 or 24 hours, from one
 * `sum by (api, status_class)` instant read of `poly_polymarket_http_responses_total`, through a fake Prometheus reader. No network.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { createGoalMetrics } from "@/bootstrap/capabilities/goal-metrics";
import {
  createPolymarketHttpCalculator,
  POLYMARKET_HTTP_BUDGET,
  PolymarketHttpParamsSchema,
  type PolymarketHttpReader,
  polymarketHttpQuery,
} from "@/bootstrap/capabilities/polymarket-http-calculator";

vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const END = "2026-12-19T12:00:00.000Z";
const ctx = (): CalculatorContext => ({
  window: { start: "2026-12-18T12:00:00.000Z", end: END },
  signal: new AbortController().signal,
  budget: POLYMARKET_HTTP_BUDGET,
  read: (source) =>
    source(new AbortController().signal, POLYMARKET_HTTP_BUDGET),
});

function reader(result: unknown[] | Error, resultType = "vector") {
  const fn = vi.fn(
    async (_: {
      query: string;
      time: Date;
      signal?: AbortSignal;
      maxResponseBytes?: number;
    }) => {
      if (result instanceof Error) throw result;
      return { resultType, result } as Awaited<
        ReturnType<PolymarketHttpReader["queryInstant"]>
      >;
    }
  );
  return { query: { queryInstant: fn } as PolymarketHttpReader, fn };
}
const calc = (r?: PolymarketHttpReader) =>
  createPolymarketHttpCalculator({
    node: "4b06359a-a859-4399-888e-a8c7a6696f7e",
    environment: "production",
    ...(r ? { prometheus: { query: r } } : {}),
  });
const cell = (api: string, status_class: string, v: string | number) => ({
  metric: { api, status_class },
  value: [1, String(v)] as const,
});
/** Worked example: 1000 responses, 20 errors (10 clob 4xx + 5 clob 429 + 3 gamma 5xx + 2 data network). */
const DAY_OF_TRAFFIC = [
  cell("clob", "2xx", 900),
  cell("clob", "4xx", 10),
  cell("clob", "429", 5),
  cell("gamma", "5xx", 3),
  cell("data", "network", 2),
  cell("ws", "2xx", 80),
  cell("web", "3xx", 0),
];
const ERRORS_24H = { output: "errors", hours: 24, min_responses: 50 } as const;

describe("poly.polymarket-http@1 compute", () => {
  it("errors: sums 4xx, 429, 5xx and network from one scoped call", async () => {
    const r = reader(DAY_OF_TRAFFIC);
    const out = await calc(r.query).compute(ERRORS_24H, ctx());
    expect(out).toMatchObject({ value: 20, unit: "errors", complete: true });
    expect(r.fn).toHaveBeenCalledTimes(1);
    const call = r.fn.mock.calls[0]?.[0];
    expect(call?.query).toBe(
      'sum by (api, status_class) (increase(poly_polymarket_http_responses_total{env="production",node="4b06359a-a859-4399-888e-a8c7a6696f7e"}[24h]))'
    );
    expect(call?.time).toEqual(new Date(END));
    expect(call?.maxResponseBytes).toBe(64 * 1024);
    expect(call?.signal).toBeInstanceOf(AbortSignal);
    expect(out.evidenceRefs).toEqual(
      expect.arrayContaining([
        "query:poly.polymarket-http@1",
        "window:24h",
        "responses:1000",
        "errors:20",
        "class:2xx=980",
        "class:3xx=0",
        "class:4xx=10",
        "class:429=5",
        "class:5xx=3",
        "class:network=2",
        "error:clob:4xx=10",
        "error:gamma:5xx=3",
      ])
    );
    // No URL, wallet or order id can reach evidence: only closed labels and counts.
    expect(out.evidenceRefs.join(" ")).not.toMatch(/https?:|0x[0-9a-f]{8}/i);
  });

  it("responses: counts every response, success or not; hours 1 reads a 1h range", async () => {
    const r = reader(DAY_OF_TRAFFIC);
    const out = await calc(r.query).compute(
      { output: "responses", hours: 1 },
      ctx()
    );
    expect(out).toMatchObject({
      value: 1000,
      unit: "responses",
      complete: true,
    });
    expect(r.fn.mock.calls[0]?.[0].query).toContain("[1h]");
  });

  it("zero errors above the floor is a real 0", async () => {
    const r = reader([cell("clob", "2xx", 60), cell("clob", "4xx", 0)]);
    const out = await calc(r.query).compute(ERRORS_24H, ctx());
    expect(out).toMatchObject({ value: 0, complete: true });
  });

  it("below min_responses is zero_denominator, never 0", async () => {
    const r = reader([cell("clob", "2xx", 40), cell("clob", "5xx", 9)]);
    const out = await calc(r.query).compute(ERRORS_24H, ctx());
    expect(out).toMatchObject({
      complete: false,
      reason: "zero_denominator",
    });
    expect(out.evidenceRefs).toEqual(
      expect.arrayContaining(["responses:49", "below_min_responses"])
    );
  });

  it("min_responses defaults to 50", async () => {
    const r = reader([cell("clob", "2xx", 49.6)]);
    const out = await calc(r.query).compute(
      { output: "responses", hours: 24 },
      ctx()
    );
    expect(out).toMatchObject({ complete: false, reason: "zero_denominator" });
    expect(out.evidenceRefs).toContain("min_responses:50");
  });

  it("no series (dead or never-started exporter) is history_unavailable, never 0", async () => {
    const out = await calc(reader([]).query).compute(ERRORS_24H, ctx());
    expect(out).toMatchObject({
      complete: false,
      reason: "history_unavailable",
    });
    expect(out.evidenceRefs).toContain("series_absent");
  });

  it("a label outside the closed sets, a duplicate cell, a bad value or a non-vector is incomplete_or_invalid_source", async () => {
    for (const bad of [
      [cell("clob", "2xx", 100), cell("polygon", "4xx", 1)],
      [cell("clob", "2xx", 100), cell("clob", "418", 1)],
      [cell("clob", "2xx", 100), cell("clob", "2xx", 1)],
      [cell("clob", "2xx", "NaN")],
      [cell("clob", "2xx", -1)],
    ]) {
      const out = await calc(reader(bad).query).compute(ERRORS_24H, ctx());
      expect(out).toMatchObject({
        complete: false,
        reason: "incomplete_or_invalid_source",
      });
    }
    const matrix = await calc(reader([], "matrix").query).compute(
      ERRORS_24H,
      ctx()
    );
    expect(matrix.reason).toBe("incomplete_or_invalid_source");
  });

  it("no reader configured reads source_failed with prometheus:not_configured", async () => {
    const out = await calc().compute(ERRORS_24H, ctx());
    expect(out).toMatchObject({ complete: false, reason: "source_failed" });
    expect(out.evidenceRefs).toContain("prometheus:not_configured");
  });

  it("a failed read throws (surfaces as source_failed), never a value", async () => {
    await expect(
      calc(reader(new Error("boom")).query).compute(ERRORS_24H, ctx())
    ).rejects.toThrow("boom");
  });
});

describe("poly.polymarket-http@1 params and registration", () => {
  it("output errors|responses, hours 1|24, min_responses a positive integer defaulting to 50, strict", () => {
    expect(
      PolymarketHttpParamsSchema.parse({ output: "errors", hours: 24 })
    ).toEqual({ output: "errors", hours: 24, min_responses: 50 });
    for (const bad of [
      { output: "ratio", hours: 24 },
      { output: "errors", hours: 168 },
      { output: "errors", hours: 24, min_responses: 0 },
      { output: "errors", hours: 24, min_responses: 1.5 },
      { output: "errors", hours: 24, extra: 1 },
    ])
      expect(PolymarketHttpParamsSchema.safeParse(bad).success).toBe(false);
  });

  it("polymarketHttpQuery pins the series, the matchers and the range", () => {
    expect(polymarketHttpQuery('env="preview",node="n"', 1)).toBe(
      'sum by (api, status_class) (increase(poly_polymarket_http_responses_total{env="preview",node="n"}[1h]))'
    );
  });

  it("registers through createGoalMetrics beside poly.db-runway@1 with the metrics reader injected", async () => {
    const empty = Object.assign(async () => [], {
      unsafe: async () => [],
    }) as unknown as Sql;
    const queries: string[] = [];
    const service = createGoalMetrics({
      knowledgeSql: empty,
      observationsSql: empty,
      environment: "production",
      log: () => undefined,
      metricsQuery: {
        queryInstant: async ({ query }: { query: string }) => {
          queries.push(query);
          return { resultType: "vector", result: DAY_OF_TRAFFIC };
        },
      } as never,
    });
    const c = service.registry.get("poly.polymarket-http@1");
    expect(c.unitFor?.(ERRORS_24H)).toBe("errors");
    expect(c.windowSeconds?.(ERRORS_24H)).toBe(86_400);
    expect(c.windowSeconds?.({ output: "errors", hours: 1 })).toBe(3_600);
    expect(c.budget).toMatchObject({
      timeoutMs: 10_000,
      maxSourceCalls: 1,
      maxResponseBytes: 64 * 1024,
    });
    const out = await c.compute(ERRORS_24H, ctx());
    expect(out).toMatchObject({ value: 20, complete: true });
    expect(queries[0]).toContain('node="test-node"');
    expect(queries[0]).toContain('env="production"');
    expect(service.registry.get("poly.db-runway@1").id).toBe(
      "poly.db-runway@1"
    );
  });
});
