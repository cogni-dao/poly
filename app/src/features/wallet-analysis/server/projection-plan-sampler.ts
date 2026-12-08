// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/projection-plan-sampler`
 * Purpose: Read `EXPLAIN (ANALYZE, BUFFERS)` of the three statements behind the portfolio snapshot (economic projection, order summary,
 *   1-week trade activity) at production scale, for the one account with the most recent fills. It gives the plan evidence that
 *   task.1791071032 asks for, because the node cannot hand its database to the operator.
 * Scope: Pure plan shaping, the statement list, and one bounded read-only transaction. No scheduling (the leader job owns cadence), no writes.
 * Invariants:
 *   - OFF_THE_REQUEST_PATH: it runs on the service pool from a leader job, never inside a user request, so a slow plan cannot hold an account connection.
 *   - BOUNDED_READ: `READ ONLY` transaction, `SET LOCAL statement_timeout = '20s'` (it applies to each of the four statements, so 80 s worst case), `jit = off`; the account lookup is bounded to the last 7 days of fills.
 *   - LOWER_BOUND_FOR_APP_ROLE: the service role bypasses row-level security, so these plans omit the policy cost the app role pays. Compare `executionMs` with the logged `economicProjectionMs` of the same hour.
 *   - NO_VALUES_OUT: the shaped output holds node type, relation, index, CTE name, actual rows, actual milliseconds and buffer counts.
 *     It holds no predicate, no filter text, no value, and no account or wallet id.
 *   - TOP_NODES_ONLY: at most `PLAN_NODE_LIMIT` nodes per statement, slowest first by exclusive time.
 * Side-effects: one read-only transaction (it executes the statements once each).
 * Links: work/items/task.1791071032, https://poly.cognidao.org/knowledge/poly-position-label-reads
 * @public
 */

import { type SQL, sql } from "drizzle-orm";
import {
  buildEconomicPositionProjectionQuery,
} from "./economic-position-read-model";
import {
  orderSummarySql,
  readActiveWalletConnection,
  tradeActivityWindowSql,
} from "./tenant-wallet-dashboard-service";
import { portfolioWindowStart } from "./portfolio-window";

export const PLAN_NODE_LIMIT = 12;
export const PLAN_TIMEOUT = "20s";

export type PlanTx = { execute(query: SQL): Promise<unknown> };
export type PlanDb = {
  transaction<T>(
    fn: (tx: PlanTx) => Promise<T>,
    options?: { accessMode?: "read only" | "read write" }
  ): Promise<T>;
};

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };

export type PlanNodeSummary = {
  node: string | null;
  relation: string | null;
  index: string | null;
  cte: string | null;
  actualRows: number | null;
  /** Time spent in this node alone (total minus children), in milliseconds. */
  exclusiveMs: number | null;
  sharedHit: number | null;
  sharedRead: number | null;
};

export type PlanSummary = {
  statement: "economic_projection" | "order_summary" | "trade_activity_1w";
  planningMs: number | null;
  executionMs: number | null;
  nodes: PlanNodeSummary[];
};

const num = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** Only static schema labels survive: a table, an index, a CTE name, a node type. */
const label = (value: unknown): string | null =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_ .-]{0,119}$/.test(value)
    ? value
    : null;

/**
 * Pure: shape one `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` document. Postgres
 * reports `Actual Total Time` per loop, so a node's own time is
 * `(total - sum(children total)) * loops`.
 */
export function summarizeAnalyzedPlan(
  statement: PlanSummary["statement"],
  detail: Record<string, unknown>,
  limit = PLAN_NODE_LIMIT
): PlanSummary {
  const root = detail.Plan as PlanNode | undefined;
  if (!root || typeof root !== "object") throw new Error("Missing analyzed plan");
  const nodes: PlanNodeSummary[] = [];
  const visit = (node: PlanNode): void => {
    const loops = num(node["Actual Loops"]) ?? 1;
    const total = num(node["Actual Total Time"]);
    const childTotal = (node.Plans ?? []).reduce(
      (sum, child) =>
        sum + (num(child["Actual Total Time"]) ?? 0) * (num(child["Actual Loops"]) ?? 1),
      0
    );
    const cte =
      label(node["CTE Name"]) ?? label(node["Subplan Name"])?.replace(/^CTE /, "") ?? null;
    nodes.push({
      node: label(node["Node Type"]),
      relation: label(node["Relation Name"]),
      index: label(node["Index Name"]),
      cte,
      actualRows: num(node["Actual Rows"]),
      exclusiveMs:
        total === null ? null : Math.max(0, Math.round(total * loops - childTotal)),
      sharedHit: num(node["Shared Hit Blocks"]),
      sharedRead: num(node["Shared Read Blocks"]),
    });
    for (const child of node.Plans ?? []) visit(child);
  };
  visit(root);
  nodes.sort((a, b) => (b.exclusiveMs ?? -1) - (a.exclusiveMs ?? -1));
  return {
    statement,
    planningMs: num(detail["Planning Time"]),
    executionMs: num(detail["Execution Time"]),
    nodes: nodes.slice(0, limit),
  };
}

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  Array.isArray(result)
    ? (result as Record<string, unknown>[])
    : (((result as { rows?: Record<string, unknown>[] } | null)?.rows ?? []) as Record<string, unknown>[]);

async function explain(
  tx: PlanTx,
  statement: PlanSummary["statement"],
  query: SQL
): Promise<PlanSummary> {
  const rows = rowsOf(
    await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`)
  );
  const plan = rows[0]?.["QUERY PLAN"] as Array<Record<string, unknown>> | undefined;
  const detail = plan?.[0];
  if (!detail) throw new Error("Missing EXPLAIN detail");
  return summarizeAnalyzedPlan(statement, detail);
}

/**
 * One read-only transaction. Returns `null` when no account has a fill in the
 * last 7 days or the account has no usable wallet address.
 */
export async function sampleProjectionPlans(
  db: PlanDb
): Promise<PlanSummary[] | null> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${PLAN_TIMEOUT}'`));
      await tx.execute(sql.raw("SET LOCAL jit = off"));
      const account = rowsOf(
        await tx.execute(sql`
          SELECT billing_account_id::text AS billing_account_id
          FROM poly_copy_trade_fills
          WHERE observed_at >= now() - interval '7 days'
          GROUP BY billing_account_id
          ORDER BY count(*) DESC
          LIMIT 1`)
      )[0]?.billing_account_id;
      if (typeof account !== "string") return null;
      const connection = await readActiveWalletConnection(tx, account);
      if (!connection?.address) return null;
      const capturedAt = new Date();
      const windowStart = portfolioWindowStart("1W", capturedAt);
      if (!windowStart) return null;
      return [
        await explain(
          tx,
          "economic_projection",
          buildEconomicPositionProjectionQuery({
            billingAccountId: account,
            walletAddress: connection.address,
            connectionKind: connection.connectionKind,
            capturedAt,
            interval: "1W",
          })
        ),
        await explain(tx, "order_summary", orderSummarySql(account)),
        await explain(
          tx,
          "trade_activity_1w",
          tradeActivityWindowSql(account, windowStart, capturedAt, 7, 86_400)
        ),
      ];
    },
    { accessMode: "read only" }
  );
}
