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
 *     the account the executor authorized. RLS (migration 0093, which rewrote
 *     0074's policy) is the backstop.
 *   - AGGREGATE_IN_SQL (poly-wallet-reads-sql): Σ shares, Σ price × shares,
 *     Σ fees and counts per leg happen in Postgres; V8 sees one row per leg.
 *   - ONE_GROUPING_KEY: SQL and the pure pairing both group on the bare,
 *     lower-case condition id, so a prefixed and a bare `market_id` of one
 *     condition can never become two legs of one token.
 *   - BOUNDED: at most `limit + 1` conditions (the probe detects truncation),
 *     two legs each for a binary market, under a 5 s statement timeout. The
 *     scan is bounded too: without `since` the window starts
 *     `DEFAULT_WINDOW_DAYS` before the read.
 *   - REALIZED_SHARES_DECIDE, NOT STATUS: a row counts when it carries
 *     realized `shares > 0` and a realized `price`, whatever its status.
 *     Polymarket reports a partly filled resting order as LIVE, the adapter
 *     maps that to `open`, and the reconciler still writes its realized price
 *     and shares. A cancel after a partial fill keeps its shares too
 *     (CAP_COUNTS_REALIZED_ON_CANCEL, features/trading/AGENTS.md).
 *   - FEES_UNKNOWN_IS_NULL: live CLOB responses carry no fee, so live rows
 *     hold `fees_usdc` NULL. A leg with any NULL fee reports `fees_usdc: null`
 *     and counts the rows in `fills_missing_fees`; it never reads as 0. Proof
 *     of "0 fees" comes from CLOB trades, not from this read.
 *   - BUY_ONLY: the maker never sells; a SELL row is excluded, as the oracle
 *     excludes it.
 *   - ORDER_TIMES: `observed_at` on a maker row is the quote's placement time,
 *     so the window and `first_order`/`last_order` are order times, not trade
 *     times.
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
const DAY_MS = 86_400_000;

/** Window start when the caller sends no `since`. */
export const DEFAULT_WINDOW_DAYS = 7;

type MarketMakerPairsReadQuery = Omit<
  PolyAccountMarketMakerPairsQuery,
  "billing_account_id"
>;

/** One leg as Postgres returns it: numerics as text, timestamps as ISO text. */
export type RawMarketMakerLegRow = {
  condition_id: string;
  market_id: string;
  token_id: string;
  outcome: string | null;
  fills: number | string;
  shares: string;
  cost: string;
  /** NULL when any row of the leg has no recorded fee. */
  fees_usdc: string | null;
  fills_missing_fees: number | string;
  first_order: string | Date;
  last_order: string | Date;
};

const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result)
    ? (result as T[])
    : (((result as { rows?: T[] }).rows ?? []) as T[]);

const isoOf = (value: string | Date): string =>
  (value instanceof Date ? value : new Date(value)).toISOString();

/** The window the read applies: the caller's, else the last `DEFAULT_WINDOW_DAYS`. */
export function marketMakerPairsWindow(
  query: { since?: string | undefined; until?: string | undefined },
  now: Date,
): { since: string; until: string | undefined } {
  return {
    since:
      query.since ??
      new Date(now.getTime() - DEFAULT_WINDOW_DAYS * DAY_MS).toISOString(),
    until: query.until,
  };
}

/**
 * Per-leg sums for the most recent `limit + 1` conditions. The outer
 * `conditions` CTE bounds the output by condition count, never by fill count.
 */
export function marketMakerPairLegsSelect(args: {
  accountId: string;
  conditionId: string | undefined;
  since: string;
  until: string | undefined;
  limit: number;
}): SQL {
  const f = polyCopyTradeFills;
  // The one grouping key, shared with the pure pairing (ONE_GROUPING_KEY).
  const conditionKey = sql`regexp_replace(lower(${f.marketId}), '^prediction-market:polymarket:', '')`;
  const predicates: SQL[] = [
    sql`${f.billingAccountId} = ${args.accountId}`,
    sql`${f.algorithmId} = ${POLY_MARKET_MAKER_ALGORITHM_ID}`,
    // Realized shares decide, not status (an `open` row can hold a partial fill).
    sql`${f.shares} > 0`,
    sql`${f.price} IS NOT NULL`,
    sql`${f.attributes}->>'side' = 'BUY'`,
    sql`NULLIF(${f.attributes}->>'token_id', '') IS NOT NULL`,
    sql`${f.observedAt} >= ${args.since}::timestamptz`,
  ];
  if (args.conditionId !== undefined) {
    predicates.push(sql`${conditionKey} = ${args.conditionId.toLowerCase()}`);
  }
  if (args.until !== undefined) {
    predicates.push(sql`${f.observedAt} <= ${args.until}::timestamptz`);
  }
  return sql`
    WITH legs AS (
      SELECT
        ${conditionKey} AS condition_id,
        min(${f.marketId}) AS market_id,
        ${f.attributes}->>'token_id' AS token_id,
        max(${f.attributes}->>'outcome') AS outcome,
        count(*)::int AS fills,
        sum(${f.shares})::text AS shares,
        sum(${f.price} * ${f.shares})::text AS cost,
        CASE WHEN count(*) FILTER (WHERE ${f.feesUsdc} IS NULL) > 0 THEN NULL
          ELSE sum(${f.feesUsdc})::text END AS fees_usdc,
        (count(*) FILTER (WHERE ${f.feesUsdc} IS NULL))::int AS fills_missing_fees,
        min(${f.observedAt}) AS first_order,
        max(${f.observedAt}) AS last_order
      FROM ${f}
      WHERE ${sql.join(predicates, sql` AND `)}
      GROUP BY 1, ${f.attributes}->>'token_id'
    ),
    conditions AS (
      SELECT condition_id, max(last_order) AS last_order
      FROM legs
      GROUP BY condition_id
      ORDER BY max(last_order) DESC, condition_id DESC
      LIMIT ${args.limit + 1}
    )
    SELECT
      legs.condition_id, legs.market_id, legs.token_id, legs.outcome,
      legs.fills, legs.shares, legs.cost, legs.fees_usdc,
      legs.fills_missing_fees, legs.first_order, legs.last_order
    FROM legs
    JOIN conditions ON conditions.condition_id = legs.condition_id
    ORDER BY conditions.last_order DESC, legs.condition_id DESC, legs.token_id ASC
  `;
}

/**
 * Drop the probe condition (the oldest by last order) and turn text numerics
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
    if (!kept.has(row.condition_id)) {
      if (kept.size >= limit) {
        truncated = true;
        continue;
      }
      kept.add(row.condition_id);
    }
    legs.push({
      condition_id: row.condition_id,
      market_id: row.market_id,
      token_id: row.token_id,
      outcome: row.outcome,
      fills: Number(row.fills),
      shares: Number(row.shares),
      cost: Number(row.cost),
      fees_usdc: row.fees_usdc === null ? null : Number(row.fees_usdc),
      fills_missing_fees: Number(row.fills_missing_fees),
      first_order: isoOf(row.first_order),
      last_order: isoOf(row.last_order),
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
  now: Date = new Date(),
): Promise<PolyAccountMarketMakerPairsResponse> {
  await tx.execute(
    sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`),
  );
  const limit = Math.min(query.limit, POLY_MARKET_MAKER_PAIRS_MAX_LIMIT);
  const window = marketMakerPairsWindow(query, now);
  const rows = rowsOf<RawMarketMakerLegRow>(
    await tx.execute(
      marketMakerPairLegsSelect({
        accountId,
        conditionId: query.condition_id,
        since: window.since,
        until: window.until,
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
    since: window.since,
    until: window.until ?? null,
    limit,
    conditions,
    summary,
    truncated,
    spine: "poly_copy_trade_fills",
  };
}
