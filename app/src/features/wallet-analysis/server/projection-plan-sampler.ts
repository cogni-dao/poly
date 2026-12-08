// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/projection-plan-sampler`
 * Purpose: Read `EXPLAIN (ANALYZE, BUFFERS)` of one of the three statements behind the portfolio snapshot (economic projection, order summary,
 *   1-week trade activity) at production scale, for the account with the most fills in the last 7 days. It gives the plan evidence that
 *   task.1791071032 asks for, because the node cannot hand its database to the operator.
 * Scope: Pure plan shaping, the statement list, and one bounded read-only transaction per run. No scheduling (the leader job owns cadence), no writes.
 * Invariants:
 *   - OFF_THE_REQUEST_PATH: it runs on the service pool from a leader job, never inside a user request, so a slow plan cannot hold an account connection.
 *   - ONE_PLAN_PER_RUN: a run explains exactly one statement in its own short transaction. A failed or timed-out statement cannot discard another plan.
 *   - BOUNDED_READ: `READ ONLY` transaction, `SET LOCAL statement_timeout = '10s'` (it applies to each statement; the account lookup, the wallet read and the
 *     explained statement cost 30 s at most), `jit = off`. The account lookup reads only the last 7 days of fills.
 *   - SIZE_GUARD: the run does nothing when `pg_database_size` is above `DB_SIZE_GUARD_BYTES`, because ANALYZE executes the statement and the disk is near full.
 *   - POOL_STALL_AND_OVERLAP: on a lane without injected pool limits the service pool has one connection, so jobs and sign-in queue for up to 30 s while a run holds it.
 *     Only the job leader runs it, so a blue/green overlap adds no second run.
 *   - LOWER_BOUND_FOR_APP_ROLE: the service role bypasses row-level security, so these plans omit the policy cost the app role pays.
 *     Compare `executionMs` with the logged `economicProjectionMs` of the same hour.
 *   - NO_VALUES_OUT: the shaped output holds node type, relation, index, CTE name, actual rows, actual milliseconds and buffer counts.
 *     It holds no predicate, no filter text, no value, and no account or wallet id.
 *   - TOP_NODES_ONLY: at most `PLAN_NODE_LIMIT` nodes per statement, slowest first by exclusive time.
 * Side-effects: one read-only transaction per run (it executes the explained statement once).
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
export const PLAN_TIMEOUT = "10s";
/** ANALYZE executes the statement. Skip it when the database is within reach of the 200 GiB volume. */
export const DB_SIZE_GUARD_BYTES = 195_000_000_000;
export const PLAN_STATEMENTS = [
  "economic_projection",
  "order_summary",
  "trade_activity_1w",
] as const;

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

export type PlanStatement = (typeof PLAN_STATEMENTS)[number];

export type PlanSummary = {
  statement: PlanStatement;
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
  statement: PlanStatement,
  detail: Record<string, unknown>,
  limit = PLAN_NODE_LIMIT
): PlanSummary {
  const root = detail.Plan as PlanNode | undefined;
  if (!root || typeof root !== "object") throw new Error("Missing analyzed plan");
  const walk = (node: PlanNode, each: (n: PlanNode) => void): void => {
    each(node);
    for (const child of node.Plans ?? []) walk(child, each);
  };
  const own = (node: PlanNode): number =>
    (num(node["Actual Total Time"]) ?? 0) * (num(node["Actual Loops"]) ?? 1);
  // A materialized CTE runs inside its first `CTE Scan`, and its definition also
  // appears as a `CTE <name>` subplan. Charge the definition once, to the subplan,
  // by taking it off the longest scan of the same CTE.
  const definitionMs = new Map<string, number>();
  const longestScan = new Map<string, PlanNode>();
  walk(root, (node) => {
    const subplan = label(node["Subplan Name"]);
    if (subplan?.startsWith("CTE ")) definitionMs.set(subplan.slice(4), own(node));
    const cte = label(node["CTE Name"]);
    if (node["Node Type"] === "CTE Scan" && cte) {
      const best = longestScan.get(cte);
      if (!best || own(node) > own(best)) longestScan.set(cte, node);
    }
  });
  const nodes: PlanNodeSummary[] = [];
  walk(root, (node) => {
    const total = num(node["Actual Total Time"]);
    // A `CTE <name>` subplan is charged to the scan that ran it, so the parent does not subtract it twice.
    const children = (node.Plans ?? []).reduce(
      (sum, child) =>
        label(child["Subplan Name"])?.startsWith("CTE ") ? sum : sum + own(child),
      0
    );
    const cte =
      label(node["CTE Name"]) ?? label(node["Subplan Name"])?.replace(/^CTE /, "") ?? null;
    const scanned = cte && longestScan.get(cte) === node ? (definitionMs.get(cte) ?? 0) : 0;
    nodes.push({
      node: label(node["Node Type"]),
      relation: label(node["Relation Name"]),
      index: label(node["Index Name"]),
      cte,
      actualRows: num(node["Actual Rows"]),
      exclusiveMs:
        total === null ? null : Math.max(0, Math.round(own(node) - children - scanned)),
      sharedHit: num(node["Shared Hit Blocks"]),
      sharedRead: num(node["Shared Read Blocks"]),
    });
  });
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
  statement: PlanStatement,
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

export type PlanRun =
  | { kind: "sampled"; plan: PlanSummary }
  | {
      kind: "skipped";
      reason:
        | "db_size_guard"
        | "db_size_unreadable"
        | "no_active_account"
        | "no_wallet_address";
    };

/**
 * One read-only transaction that explains ONE statement. The caller rotates the
 * statement, so one run costs one plan.
 */
export async function sampleProjectionPlan(
  db: PlanDb,
  statement: PlanStatement
): Promise<PlanRun> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${PLAN_TIMEOUT}'`));
      await tx.execute(sql.raw("SET LOCAL jit = off"));
      const bytes = Number(
        rowsOf(
          await tx.execute(
            sql`SELECT pg_database_size(current_database())::text AS bytes`
          )
        )[0]?.bytes
      );
      // Fail closed: an unreadable size skips the run.
      if (!Number.isFinite(bytes))
        return { kind: "skipped", reason: "db_size_unreadable" } as const;
      if (bytes > DB_SIZE_GUARD_BYTES)
        return { kind: "skipped", reason: "db_size_guard" } as const;
      const account = rowsOf(
        await tx.execute(sql`
          SELECT billing_account_id::text AS billing_account_id
          FROM poly_copy_trade_fills
          WHERE observed_at >= now() - interval '7 days'
          GROUP BY billing_account_id
          ORDER BY count(*) DESC
          LIMIT 1`)
      )[0]?.billing_account_id;
      if (typeof account !== "string")
        return { kind: "skipped", reason: "no_active_account" } as const;
      const connection = await readActiveWalletConnection(tx, account);
      if (!connection?.address)
        return { kind: "skipped", reason: "no_wallet_address" } as const;
      const capturedAt = new Date();
      const query: SQL =
        statement === "economic_projection"
          ? buildEconomicPositionProjectionQuery({
              billingAccountId: account,
              walletAddress: connection.address,
              connectionKind: connection.connectionKind,
              capturedAt,
              interval: "1W",
            })
          : statement === "order_summary"
            ? orderSummarySql(account)
            : tradeActivityWindowSql(
                account,
                portfolioWindowStart("1W", capturedAt) ?? capturedAt,
                capturedAt,
                7,
                86_400
              );
      return { kind: "sampled", plan: await explain(tx, statement, query) } as const;
    },
    { accessMode: "read only" }
  );
}
