// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/polymarket-http-calculator`
 * Purpose: Node calculator `poly.polymarket-http@1`: Polymarket API errors (4xx, 429, 5xx, network) or all Polymarket responses over the
 *   last 1 or 24 hours, read from `poly_polymarket_http_responses_total{api,status_class}`, which the process-level diagnostics_channel
 *   subscriber publishes (task.1791071155). A diagnostic serving `maker-net-pnl-7d`: a venue failure shows here before it shows as a
 *   stopped maker. An upstream error count is a cause, not an outcome, so it is not a goal KPI.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })`; the metric definition row
 *   (`polymarket-api-errors-24h`) is a hub contribution, never code. The series is this node's own, so the calculator lives here and not
 *   in `@cogni-dao/metrics` (metrics-oss-boundary).
 * Invariants:
 *   - ONE_SOURCE_CALL: a single PromQL instant read through `MetricsQueryPort`: `sum by (api, status_class)` of the counter's increase
 *     over the window. Errors and responses are both summed from that one vector. The query text is pinned here from code constants, the
 *     validated `hours` enum and validated scope values; no definition row or free-form param reaches a query.
 *   - SCOPE_IN_CODE: the node and env matchers (`promMatchers` from the published package) are on the selector.
 *   - CLOSED_LABELS: every row's `api` and `status_class` must be in the subscriber's closed sets, once each; any other shape is
 *     `incomplete_or_invalid_source`.
 *   - ABSENT_IS_NOT_ZERO: no series reads `history_unavailable`; fewer than `min_responses` responses reads `zero_denominator`. Neither is
 *     ever 0. A failed read throws and surfaces as `source_failed`.
 *   - ERRORS_ARE: status_class ∈ 4xx, 429, 5xx, network. 2xx and 3xx (and a WebSocket 101, counted as 2xx) are successes.
 *   - BUDGET_REACHES_TRANSPORT: the engine's abort signal and the 64 KiB cap pass through to the Mimir adapter.
 * Side-effects: IO (one Prometheus-compatible instant query per compute)
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-9c8a400d,
 *   https://node-template.cognidao.org/knowledge/metrics-expert, work/items/task.1791071155
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { promMatchers, promScope } from "@cogni-dao/metrics/prometheus";
import { z } from "zod";
import {
  POLYMARKET_HTTP_APIS,
  POLYMARKET_HTTP_STATUS_CLASSES,
  type PolymarketHttpApi,
  type PolymarketHttpStatusClass,
} from "@/shared/observability/server/polymarket-http-diagnostics";

export const POLYMARKET_HTTP_CALCULATOR_ID = "poly.polymarket-http@1";

/** Hard bounds (published contract of this calculator; changing one is a version bump). */
export const POLYMARKET_HTTP_BUDGET = {
  timeoutMs: 10_000,
  maxSourceCalls: 1,
  maxRows: POLYMARKET_HTTP_APIS.length * POLYMARKET_HTTP_STATUS_CLASSES.length,
  maxResponseBytes: 64 * 1024,
} as const;

/** The status classes that count as errors. */
export const POLYMARKET_HTTP_ERROR_CLASSES: readonly PolymarketHttpStatusClass[] =
  ["4xx", "429", "5xx", "network"];

const SERIES = "poly_polymarket_http_responses_total";

export const PolymarketHttpParamsSchema = z.strictObject({
  /** `errors`: 4xx + 429 + 5xx + network; `responses`: every counted response. */
  output: z.enum(["errors", "responses"]),
  /** Window: the last hour or the last day. */
  hours: z.union([z.literal(1), z.literal(24)]),
  /** Volume floor: fewer responses in the window read unavailable, never 0. */
  min_responses: z.number().int().min(1).max(1_000_000).default(50),
});
export type PolymarketHttpParams = z.infer<typeof PolymarketHttpParamsSchema>;

/** The slice of `MetricsQueryPort` this calculator needs. */
export interface PolymarketHttpReader {
  queryInstant(params: {
    query: string;
    time: Date;
    /** Calculator cancellation; the transport combines it with its own timeout. */
    signal?: AbortSignal;
    /** Response body cap, enforced while streaming before JSON decoding. */
    maxResponseBytes?: number;
  }): Promise<{
    resultType: string;
    result: ReadonlyArray<{
      metric: Readonly<Record<string, string>>;
      value: readonly [number, string];
    }>;
  }>;
}

/** The pinned query for one scope's matchers and window. */
export function polymarketHttpQuery(
  matchers: string,
  hours: PolymarketHttpParams["hours"]
): string {
  return `sum by (api, status_class) (increase(${SERIES}{${matchers}}[${hours}h]))`;
}

const unitOf = (output: PolymarketHttpParams["output"]): string => output;

type Cell = { api: PolymarketHttpApi; status_class: PolymarketHttpStatusClass; n: number };

/** Parse the vector; null on any shape outside the closed label sets. */
function readCells(result: unknown): Cell[] | null {
  if (!Array.isArray(result) || result.length > POLYMARKET_HTTP_BUDGET.maxRows)
    return null;
  const seen = new Set<string>();
  const cells: Cell[] = [];
  for (const row of result) {
    const api: unknown = row?.metric?.api;
    const statusClass: unknown = row?.metric?.status_class;
    const raw: unknown = row?.value?.[1];
    const n = typeof raw === "string" ? Number(raw) : Number.NaN;
    if (!POLYMARKET_HTTP_APIS.includes(api as PolymarketHttpApi)) return null;
    if (
      !POLYMARKET_HTTP_STATUS_CLASSES.includes(
        statusClass as PolymarketHttpStatusClass
      )
    )
      return null;
    if (!Number.isFinite(n) || n < 0) return null;
    const key = `${api}:${statusClass}`;
    if (seen.has(key)) return null;
    seen.add(key);
    cells.push({
      api: api as PolymarketHttpApi,
      status_class: statusClass as PolymarketHttpStatusClass,
      n,
    });
  }
  return cells;
}

export function createPolymarketHttpCalculator(deps: {
  prometheus?: { query: PolymarketHttpReader };
  node: string;
  environment: string;
}): MetricCalculator {
  return {
    id: POLYMARKET_HTTP_CALCULATOR_ID,
    unit: "errors",
    unitFor: (params) =>
      unitOf(PolymarketHttpParamsSchema.parse(params).output),
    display: "volume",
    windowSeconds: (params) =>
      PolymarketHttpParamsSchema.parse(params).hours * 3600,
    paramsSchema: PolymarketHttpParamsSchema,
    budget: POLYMARKET_HTTP_BUDGET,
    compute: async (params, ctx): Promise<MetricSample> => {
      const p = PolymarketHttpParamsSchema.parse(params);
      const unit = unitOf(p.output);
      const asOf = ctx.window.end;
      const base = [
        "source:prometheus",
        `series:${SERIES}`,
        `query:${POLYMARKET_HTTP_CALCULATOR_ID}`,
        `output:${p.output}`,
        `window:${p.hours}h`,
        `min_responses:${p.min_responses}`,
      ];
      const unavailable = (
        reason: NonNullable<MetricSample["reason"]>,
        refs: string[]
      ): MetricSample => ({
        value: 0, // never read: `complete: false` makes the engine store null + reason
        unit,
        complete: false,
        reason,
        sourceWatermarks: [{ source: `prometheus.${SERIES}`, asOf }],
        evidenceRefs: [...base, ...refs],
      });
      if (!deps.prometheus)
        return unavailable("source_failed", ["prometheus:not_configured"]);
      const end = Date.parse(asOf);
      if (!Number.isFinite(end))
        return unavailable("incomplete_or_invalid_source", ["invalid_window"]);

      // Built per compute: an invalid node or env value fails this reading, never boot.
      const query = polymarketHttpQuery(
        promMatchers(promScope({}), deps.node, deps.environment),
        p.hours
      );
      const reader = deps.prometheus.query;
      const result = await ctx.read((signal, budget) =>
        reader.queryInstant({
          query,
          time: new Date(end),
          signal,
          maxResponseBytes: Math.min(
            budget.maxResponseBytes,
            POLYMARKET_HTTP_BUDGET.maxResponseBytes
          ),
        })
      );

      const cells =
        result.resultType === "vector" ? readCells(result.result) : null;
      if (cells === null)
        return unavailable("incomplete_or_invalid_source", ["invalid_vector"]);
      // A dead or never-started exporter: no series is never "no errors".
      if (cells.length === 0)
        return unavailable("history_unavailable", ["series_absent"]);

      const isError = (c: Cell) =>
        POLYMARKET_HTTP_ERROR_CLASSES.includes(c.status_class);
      const responses = cells.reduce((s, c) => s + c.n, 0);
      const errors = cells.filter(isError).reduce((s, c) => s + c.n, 0);
      const byClass = POLYMARKET_HTTP_STATUS_CLASSES.map(
        (k) =>
          `class:${k}=${Math.round(
            cells
              .filter((c) => c.status_class === k)
              .reduce((s, c) => s + c.n, 0)
          )}`
      );
      const errorCells = cells
        .filter((c) => isError(c) && Math.round(c.n) > 0)
        .sort((a, b) => b.n - a.n || (a.api < b.api ? -1 : 1))
        .map((c) => `error:${c.api}:${c.status_class}=${Math.round(c.n)}`);
      const counts = [
        `responses:${Math.round(responses)}`,
        `errors:${Math.round(errors)}`,
      ];
      if (responses < p.min_responses)
        return unavailable("zero_denominator", [
          ...counts,
          "below_min_responses",
        ]);

      return {
        value: Math.round(p.output === "errors" ? errors : responses),
        unit,
        complete: true,
        sourceWatermarks: [{ source: `prometheus.${SERIES}`, asOf }],
        evidenceRefs: [...base, ...counts, ...byClass, ...errorCells],
      };
    },
  };
}
