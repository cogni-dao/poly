// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/current-position-write`
 * Purpose: One home for how every tick writer saves `poly_trader_current_positions`
 *          rows: rewrite the payload only when a value changed, and move the
 *          freshness stamp with a narrow UPDATE that names no payload column.
 * Scope: SQL fragments + one stamp statement. No I/O of its own beyond the
 *        stamp. The three writers (observer, copy-target hydration, paper
 *        projection) keep their own raw/active expressions and pass them in.
 * Invariants:
 *   - WRITE_ON_CHANGE (task.1791071029, atom poly-write-on-change): an upsert whose
 *     payload equals the saved row writes no new row version and no new jsonb.
 *   - STAMP_EVERY_TICK: `last_observed_at` still advances on every observed row
 *     every tick. Readers use it as generation proof
 *     (`economic-position-read-model` `generation_authority`; the 10-minute
 *     redeemable window in `current-position-read-model`). It is never skipped.
 *   - STAMP_IS_NARROW: the stamp statement sets only `last_observed_at`, so
 *     Postgres copies the TOAST pointer of `raw` instead of writing jsonb again.
 *   - SET_AND_WHERE_SHARE_ONE_EXPRESSION: the `raw` and `active` expressions
 *     are built once and reused in `SET` and in the changed-payload test.
 * Side-effects: `stampUnchangedCurrentPositions` writes to the database.
 * Links: work/items/task.1791071029, work/items/bug.5434
 * @public
 */

import { polyTraderCurrentPositions as cp } from "@cogni/poly-db-schema/trader-activity";
import { type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

type Db =
  | NodePgDatabase<Record<string, unknown>>
  | PostgresJsDatabase<Record<string, unknown>>;

export interface CurrentPositionUpsertExpressions {
  /** Value written to `active`. A SQL expression over `excluded` and the saved row. */
  active: SQL;
  /** Value written to `raw`. A SQL expression over `excluded` and the saved row. */
  raw: SQL;
}

/**
 * `DO UPDATE SET` list shared by every current-position writer. `lastObservedAt`
 * is the writer's capture time; it is a bound parameter, not `now()`.
 */
export function currentPositionUpsertSet(
  expressions: CurrentPositionUpsertExpressions,
  observedAt: Date
) {
  return {
    active: expressions.active,
    shares: sql`excluded.shares`,
    costBasisUsdc: sql`excluded.cost_basis_usdc`,
    currentValueUsdc: sql`excluded.current_value_usdc`,
    avgPrice: sql`excluded.avg_price`,
    contentHash: sql`excluded.content_hash`,
    lastObservedAt: observedAt,
    raw: expressions.raw,
  };
}

/**
 * True when the saved payload differs from what the upsert would write.
 * Covers every column in {@link currentPositionUpsertSet} except the stamp.
 */
export function currentPositionPayloadChanged(
  expressions: CurrentPositionUpsertExpressions
): SQL {
  return sql`ROW(
    ${cp.active}, ${cp.shares}, ${cp.costBasisUsdc}, ${cp.currentValueUsdc},
    ${cp.avgPrice}, ${cp.contentHash}, ${cp.raw}
  ) IS DISTINCT FROM ROW(
    ${expressions.active}, excluded.shares, excluded.cost_basis_usdc,
    excluded.current_value_usdc, excluded.avg_price, excluded.content_hash,
    ${expressions.raw}
  )`;
}

/** Per-tick counters every writer reports: rows offered, payload rewritten, stamp-only. */
export interface PositionRowWrites {
  offered: number;
  rewritten: number;
  stamped: number;
}

export interface CurrentPositionKey {
  conditionId: string;
  tokenId: string;
}

/**
 * Advance `last_observed_at` on rows the payload upsert skipped. Rows the upsert
 * rewrote already carry `observedAt` and fail the `<` test, so this never
 * touches them twice. Names no payload column (STAMP_IS_NARROW).
 *
 * @returns number of rows stamped
 */
export async function stampUnchangedCurrentPositions(
  db: Db,
  input: {
    traderWalletId: string;
    keys: readonly CurrentPositionKey[];
    observedAt: Date;
  }
): Promise<number> {
  if (input.keys.length === 0) return 0;
  const observedAtIso = input.observedAt.toISOString();
  const keys = JSON.stringify(
    input.keys.map((key) => ({
      condition_id: key.conditionId,
      token_id: key.tokenId,
    }))
  );
  const result = await db.execute(sql`
    UPDATE poly_trader_current_positions p
    SET last_observed_at = ${observedAtIso}::timestamptz
    FROM jsonb_to_recordset(${keys}::jsonb) AS k(condition_id text, token_id text)
    WHERE p.trader_wallet_id = ${input.traderWalletId}::uuid
      AND p.condition_id = k.condition_id
      AND p.token_id = k.token_id
      AND p.last_observed_at < ${observedAtIso}::timestamptz
    RETURNING 1
  `);
  return resultRowCount(result);
}

/** Row count of a `RETURNING` statement for postgres-js and node-postgres. */
export function resultRowCount(result: unknown): number {
  if (Array.isArray(result)) return result.length;
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? rows.length : 0;
}
