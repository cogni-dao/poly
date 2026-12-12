// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-maker-pairs-read`
 * Purpose: The bounded ledger read behind `poly.account.market-maker-pairs.v1`
 *   (task.1791071065). Sums the two-sided maker's realized BUY fills per
 *   (market, outcome token) in SQL, then applies the pure pair accounting in
 *   `market-maker-pairs.ts`.
 * Scope: One bounded SELECT on the capability-plane transaction (app role, app
 *   pool) plus a pure composer. No authorization, no HTTP, no container.
 * Invariants:
 *   - PAGE_LOAD_DB_ONLY / SAVED_FACTS_ONLY: reads `poly_copy_trade_fills` only.
 *     No CLOB, Data API or Gamma client is reachable from here.
 *   - ACCOUNT_IS_EXPLICIT: the query filters `billing_account_id = accountId`,
 *     the account the executor authorized. RLS (migration 0074) is the backstop.
 *   - AGGREGATE_IN_SQL (poly-wallet-reads-sql): Σ shares, Σ price × shares,
 *     Σ fees and counts per leg happen in Postgres; V8 sees one row per leg.
 *   - BOUNDED: at most `limit + 1` conditions (the probe detects truncation),
 *     two legs each for a binary market, under a 5 s statement timeout.
 *   - REALIZED_FILLS_ONLY: a row counts when it carries realized `shares > 0`
 *     and a realized `price`, with status `filled`, `partial` or `canceled`. A
 *     cancel after a partial fill keeps its shares
 *     (CAP_COUNTS_REALIZED_ON_CANCEL, features/trading/AGENTS.md), and the
 *     maker cancels and re-quotes constantly, so dropping `canceled` would
 *     drop real fills.
 *   - BUY_ONLY: the maker never sells; a SELL row is excluded, as the oracle
 *     excludes it.
 * Side-effects: DB reads only.
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine,
 *   https://poly.cognidao.org/knowledge/capability-plane-contract,
 *   https://poly.cognidao.org/work/items/task.1791071065
 * @public
 */

import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import {
  POLY_MARKET_MAKER_ALGORITHM_ID,
  POLY_MARKET_MAKER_PAIRS_MAX_LIMIT,
  type PolyAccountMarketMakerPairsQuery,
  type PolyAccountMarketMakerPairsResponse,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";

import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";

import {
  type MarketMakerLegAggregate,
  pairAccounting,
} from "./market-maker-pairs";

const STATEMENT_TIMEOUT_MS = 5_000;
const MARKET_PREFIX = "prediction-market:polymarket:";

/** Statuses whose rows can carry realized shares. */
export const MARKET_MAKER_PAIR_STATUSES = [
  "filled",
  "partial",
  "canceled",
] as const;

type MarketMakerPairsReadQuery = Omit<
  PolyAccountMarketMakerPairsQuery,
  "billing_account_id"
>;

/** One leg as Postgres returns it: numerics as text, timestamps as ISO text. */
export type RawMarketMakerLegRow = {
  market_id: string;
  token_id: string;
  outcome: string | null;
  fills: number | string;
  shares: string;
  cost: string;
  fees_usdc: string;
  fills_missing_fees: number | string;
  first_fill: string | Date;
  last_fill: string | Date;
};

const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result)
    ? (result as T[])
    : (((result as { rows?: T[] }).rows ?? []) as T[]);

const isoOf = (value: string | Date): string =>
  (value instanceof Date ? value : new Date(value)).toISOString();

/** The bare condition id of a ledger `market_id`. */
export function conditionIdOfMarket(marketId: string): string {
  return marketId.startsWith(MARKET_PREFIX)
    ? marketId.slice(MARKET_PREFIX.length)
    : marketId;
}

/**
 * Per-leg sums for the most recent `limit + 1` conditions. The outer
 * `conditions` CTE bounds the output by condition count, never by fill count.
 */
export function marketMakerPairLegsSelect(args: {
  accountId: string;
  conditionId: string | undefined;
  since: string | undefined;
  until: string | undefined;
  limit: number;
}): SQL {
  const f = polyCopyTradeFills;
  const statuses = sql.join(
    MARKET_MAKER_PAIR_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const predicates: SQL[] = [
    sql`${f.billingAccountId} = ${args.accountId}`,
    sql`${f.algorithmId} = ${POLY_MARKET_MAKER_ALGORITHM_ID}`,
    sql`${f.status} IN (${statuses})`,
    sql`${f.shares} > 0`,
    sql`${f.price} IS NOT NULL`,
    sql`${f.attributes}->>'side' = 'BUY'`,
    sql`NULLIF(${f.attributes}->>'token_id', '') IS NOT NULL`,
  ];
  if (args.conditionId !== undefined) {
    // "market_id ends with the condition id": covers the prefixed and bare shapes.
    predicates.push(
      sql`right(lower(${f.marketId}), ${args.conditionId.length}) = ${args.conditionId.toLowerCase()}`,
    );
  }
  if (args.since !== undefined) {
    predicates.push(sql`${f.observedAt} >= ${args.since}::timestamptz`);
  }
  if (args.until !== undefined) {
    predicates.push(sql`${f.observedAt} <= ${args.until}::timestamptz`);
  }
  return sql`
    WITH legs AS (
      SELECT
        ${f.marketId} AS market_id,
        ${f.attributes}->>'token_id' AS token_id,
        max(${f.attributes}->>'outcome') AS outcome,
        count(*)::int AS fills,
        sum(${f.shares})::text AS shares,
        sum(${f.price} * ${f.shares})::text AS cost,
        COALESCE(sum(${f.feesUsdc}), 0)::text AS fees_usdc,
        (count(*) FILTER (WHERE ${f.feesUsdc} IS NULL))::int AS fills_missing_fees,
        min(${f.observedAt}) AS first_fill,
        max(${f.observedAt}) AS last_fill
      FROM ${f}
      WHERE ${sql.join(predicates, sql` AND `)}
      GROUP BY ${f.marketId}, ${f.attributes}->>'token_id'
    ),
    conditions AS (
      SELECT market_id, max(last_fill) AS last_fill
      FROM legs
      GROUP BY market_id
      ORDER BY max(last_fill) DESC, market_id DESC
      LIMIT ${args.limit + 1}
    )
    SELECT
      legs.market_id, legs.token_id, legs.outcome, legs.fills, legs.shares,
      legs.cost, legs.fees_usdc, legs.fills_missing_fees,
      legs.first_fill, legs.last_fill, conditions.last_fill AS condition_last_fill
    FROM legs
    JOIN conditions ON conditions.market_id = legs.market_id
    ORDER BY conditions.last_fill DESC, legs.market_id DESC, legs.token_id ASC
  `;
}

/**
 * Drop the probe condition (the oldest by last fill) and turn text numerics
 * into leg aggregates. Rows arrive ordered by condition recency.
 */
export function composeMarketMakerLegs(
  rows: readonly RawMarketMakerLegRow[],
  limit: number,
): { legs: MarketMakerLegAggregate[]; truncated: boolean } {
  const kept = new Set<string>();
  let truncated = false;
  const legs: MarketMakerLegAggregate[] = [];
  for (const row of rows) {
    if (!kept.has(row.market_id)) {
      if (kept.size >= limit) {
        truncated = true;
        continue;
      }
      kept.add(row.market_id);
    }
    legs.push({
      condition_id: conditionIdOfMarket(row.market_id),
      market_id: row.market_id,
      token_id: row.token_id,
      outcome: row.outcome,
      fills: Number(row.fills),
      shares: Number(row.shares),
      cost: Number(row.cost),
      fees_usdc: Number(row.fees_usdc),
      fills_missing_fees: Number(row.fills_missing_fees),
      first_fill: isoOf(row.first_fill),
      last_fill: isoOf(row.last_fill),
    });
  }
  return { legs, truncated };
}

/**
 * The account's maker pair accounting. An account with no maker fills returns
 * zero conditions: a real answer, not a not-found.
 */
export async function getMarketMakerPairsForAccount(
  tx: AgentGrantTransaction,
  accountId: string,
  query: MarketMakerPairsReadQuery,
): Promise<PolyAccountMarketMakerPairsResponse> {
  await tx.execute(
    sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`),
  );
  const limit = Math.min(query.limit, POLY_MARKET_MAKER_PAIRS_MAX_LIMIT);
  const rows = rowsOf<RawMarketMakerLegRow>(
    await tx.execute(
      marketMakerPairLegsSelect({
        accountId,
        conditionId: query.condition_id,
        since: query.since,
        until: query.until,
        limit,
      }),
    ),
  );
  const { legs, truncated } = composeMarketMakerLegs(rows, limit);
  const { conditions, summary } = pairAccounting(legs);
  return {
    billing_account_id: accountId,
    algorithm_id: POLY_MARKET_MAKER_ALGORITHM_ID,
    condition_id: query.condition_id?.toLowerCase() ?? null,
    since: query.since ?? null,
    until: query.until ?? null,
    limit,
    conditions,
    summary,
    truncated,
    spine: "poly_copy_trade_fills",
  };
}
