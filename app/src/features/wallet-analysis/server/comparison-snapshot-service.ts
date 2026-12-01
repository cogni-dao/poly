// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/comparison-snapshot-service`
 * Purpose: Persisted read model for the research trader-comparison board
 *   (bug.5070). The comparison's per-fill size/P-L rank histogram is
 *   O(windowed buys) on a power wallet (RN1: hundreds of thousands) and cannot
 *   be pre-bucketed in a rollup because ranks are window-dependent. So the
 *   EXACT aggregate (`computeTraderComparisonWallet`) is computed off the
 *   request path by the research-prewarm job's recurring tick and saved to
 *   `poly_research_comparison_snapshots`; the route answers from one indexed
 *   lookup for all requested wallets.
 * Scope: Read (one statement), write (one upsert), stale-target listing (one
 *   statement) and the refresh step. No HTTP, no upstream calls.
 * Invariants:
 *   - PAGE_LOAD_DB_ONLY / SAVED_FACTS_ONLY: the read path touches only the
 *     snapshot table + wallet ids.
 *   - EXACT_NOT_APPROXIMATE: the stored payload is the output of the same
 *     per-wallet compute the request path used (no sampling, no LIMIT); only
 *     WHEN it was computed changes. Staleness is explicit: the result's
 *     `capturedAt` is the compute time, and a snapshot older than
 *     `COMPARISON_SNAPSHOT_STALE_WARN_MS` carries a `comparison_snapshot_stale`
 *     warning; older than `COMPARISON_SNAPSHOT_MAX_AGE_MS` is a miss.
 *   - NEVER_PERSIST_DEGRADED: a result with a budget/read-failed warning, or
 *     without a trader, is never written (the previous complete snapshot stays).
 *   - PAYLOAD_VALIDATED_ON_READ: payloads are parsed with the contract schemas;
 *     an unparseable payload is a miss, never served.
 *   - SINGLE_WRITER: only the research-prewarm job (service role, leader pod,
 *     pLimit(1)) writes; the request path never does.
 * Side-effects: DB reads/writes via the injected client.
 * Links: src/bootstrap/jobs/research-prewarm.job.ts,
 *   src/features/wallet-analysis/server/research-read-cache.ts, work/items/bug.5070
 * @public
 */

import {
  PolyResearchTraderComparisonTraderSchema,
  PolyResearchTraderComparisonWarningSchema,
  type PolyResearchTraderComparisonWarning,
  type PolyWalletOverviewInterval,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import { serverEnv } from "@/shared/env/server-env";
import {
  computeTraderComparisonWallet,
  TRADER_COMPARISON_BUDGET_WARNING_CODE,
  TRADER_COMPARISON_READ_FAILED_WARNING_CODE,
  type TraderComparisonWalletResult,
} from "./trader-comparison-service";

type Db =
  | NodePgDatabase<Record<string, unknown>>
  | PostgresJsDatabase<Record<string, unknown>>;

/** The intervals the research board offers (TraderComparisonBlock) — the ones snapshotted. */
export const COMPARISON_SNAPSHOT_INTERVALS = ["1D", "1W", "1M", "ALL"] as const;

/** Refresh a snapshot once it is older than this (tick cadence is shorter, so age stays < ~14min). */
export const COMPARISON_SNAPSHOT_REFRESH_MS = 10 * 60 * 1000;
/** Serve with a stale warning beyond this age. */
export const COMPARISON_SNAPSHOT_STALE_WARN_MS = 45 * 60 * 1000;
/** Do not serve beyond this age (miss -> live compute). */
export const COMPARISON_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const COMPARISON_SNAPSHOT_STALE_WARNING_CODE =
  "comparison_snapshot_stale";

const PayloadSchema = z.object({
  trader: PolyResearchTraderComparisonTraderSchema,
  warnings: z.array(PolyResearchTraderComparisonWarningSchema),
});

type SnapshotRow = {
  wallet_address: string;
  payload: unknown;
  computed_at: Date | string;
};

function rowsOf<T>(result: unknown): T[] {
  return Array.isArray(result)
    ? (result as T[])
    : (((result as { rows?: T[] }).rows ?? []) as T[]);
}

/** True when a per-wallet result is complete enough to persist (NEVER_PERSIST_DEGRADED). */
export function isPersistableComparisonResult(
  result: TraderComparisonWalletResult
): boolean {
  return (
    result.trader !== null &&
    result.warnings.every(
      (w) =>
        w.code !== TRADER_COMPARISON_BUDGET_WARNING_CODE &&
        w.code !== TRADER_COMPARISON_READ_FAILED_WARNING_CODE
    )
  );
}

/**
 * ONE indexed statement for every requested wallet: snapshot rows for
 * `(wallet, interval)`. Returns a map keyed by lowercased address containing only
 * servable snapshots (parseable payload, age <= max). Wallets without a
 * servable snapshot are simply absent — the caller computes those live.
 */
export async function readComparisonSnapshots(
  db: Db,
  addresses: readonly string[],
  interval: PolyWalletOverviewInterval,
  opts: { now?: Date } = {}
): Promise<Map<string, TraderComparisonWalletResult>> {
  const out = new Map<string, TraderComparisonWalletResult>();
  const wanted = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (wanted.length === 0) return out;
  const nowMs = (opts.now ?? new Date()).getTime();
  const addressList = sql.join(
    wanted.map((a) => sql`${a}`),
    sql`, `
  );
  const rows = rowsOf<SnapshotRow>(
    await db.execute(sql`
      SELECT w.wallet_address, s.payload, s.computed_at
      FROM poly_trader_wallets w
      JOIN poly_research_comparison_snapshots s
        ON s.trader_wallet_id = w.id
       AND s.interval = ${interval}::text
      WHERE w.wallet_address IN (${addressList})
    `)
  );
  for (const row of rows) {
    const computedAtMs = new Date(row.computed_at).getTime();
    if (!Number.isFinite(computedAtMs)) continue;
    const ageMs = nowMs - computedAtMs;
    if (ageMs > COMPARISON_SNAPSHOT_MAX_AGE_MS) continue;
    const parsed = PayloadSchema.safeParse(row.payload);
    if (!parsed.success) continue;
    const address = row.wallet_address.toLowerCase() as `0x${string}`;
    const warnings: PolyResearchTraderComparisonWarning[] = [
      ...parsed.data.warnings,
    ];
    if (ageMs > COMPARISON_SNAPSHOT_STALE_WARN_MS) {
      warnings.push({
        wallet: address,
        code: COMPARISON_SNAPSHOT_STALE_WARNING_CODE,
        message: `Saved comparison for ${address} was computed ${Math.round(ageMs / 60_000)} minutes ago; the refresh job is behind.`,
      });
    }
    out.set(address, {
      address,
      capturedAt: new Date(computedAtMs).toISOString(),
      trader: parsed.data.trader,
      warnings,
    });
  }
  return out;
}

/**
 * Upsert one wallet's snapshot. No-op (returns false) for a degraded result or a
 * wallet that is not an observed research wallet (no FK target).
 */
export async function writeComparisonSnapshot(
  db: Db,
  result: TraderComparisonWalletResult,
  interval: PolyWalletOverviewInterval,
  computeMs: number
): Promise<boolean> {
  if (!isPersistableComparisonResult(result) || result.trader === null) {
    return false;
  }
  const payload = JSON.stringify({
    trader: result.trader,
    warnings: result.warnings,
  });
  const written = rowsOf<Record<string, unknown>>(
    await db.execute(sql`
      INSERT INTO poly_research_comparison_snapshots
        (trader_wallet_id, interval, payload, computed_at, compute_ms)
      SELECT w.id, ${interval}::text, ${payload}::text::jsonb, ${result.capturedAt}::timestamptz, ${Math.max(0, Math.round(computeMs))}::int
      FROM poly_trader_wallets w
      WHERE w.wallet_address = ${result.address}
      ON CONFLICT (trader_wallet_id, interval) DO UPDATE SET
        payload = EXCLUDED.payload,
        computed_at = EXCLUDED.computed_at,
        compute_ms = EXCLUDED.compute_ms
      RETURNING 1 AS written
    `)
  );
  return written.length > 0;
}

export type SnapshotRefreshTarget = {
  address: string;
  interval: PolyWalletOverviewInterval;
};

/**
 * The (wallet, interval) pairs whose snapshot is missing or older than
 * `refreshAfterMs`: the fixed research targets plus every active Cogni-owned
 * wallet. Missing snapshots first, cheaper intervals first, so a cold deploy
 * fills 1D/1W before the heavy ALL aggregates.
 */
export async function listStaleComparisonSnapshotTargets(
  db: Db,
  params: {
    fixedAddresses: readonly string[];
    refreshAfterMs?: number;
    now?: Date;
  }
): Promise<SnapshotRefreshTarget[]> {
  const nowMs = (params.now ?? new Date()).getTime();
  const cutoffIso = new Date(
    nowMs - (params.refreshAfterMs ?? COMPARISON_SNAPSHOT_REFRESH_MS)
  ).toISOString();
  const fixed = sql.join(
    params.fixedAddresses.map((a) => sql`${a.toLowerCase()}`),
    sql`, `
  );
  const intervals = sql.join(
    COMPARISON_SNAPSHOT_INTERVALS.map((i) => sql`(${i}::text)`),
    sql`, `
  );
  const rows = rowsOf<{ wallet_address: string; interval: string }>(
    await db.execute(sql`
      SELECT w.wallet_address, i.interval
      FROM poly_trader_wallets w
      CROSS JOIN (VALUES ${intervals}) AS i(interval)
      LEFT JOIN poly_research_comparison_snapshots s
        ON s.trader_wallet_id = w.id
       AND s.interval = i.interval
      WHERE w.active_for_research = true
        AND w.disabled_at IS NULL
        AND (w.wallet_address IN (${fixed}) OR w.kind = 'cogni_wallet')
        AND (s.computed_at IS NULL OR s.computed_at < ${cutoffIso}::timestamptz)
      ORDER BY
        (s.computed_at IS NOT NULL),
        CASE i.interval WHEN '1D' THEN 0 WHEN '1W' THEN 1 WHEN '1M' THEN 2 ELSE 3 END,
        w.wallet_address
    `)
  );
  return rows.map((row) => ({
    address: row.wallet_address.toLowerCase(),
    interval: row.interval as PolyWalletOverviewInterval,
  }));
}

export type SnapshotRefreshResult =
  | { status: "written"; computeMs: number }
  | { status: "not_persisted"; computeMs: number; reason: string };

/**
 * Compute one wallet's comparison on the BACKGROUND budget
 * (`POLY_RESEARCH_PREWARM_BUDGET_MS`) and persist it when complete. The caller
 * (the prewarm tick) serializes calls, so at most one aggregate runs at a time.
 */
export async function refreshComparisonSnapshot(
  db: Db,
  address: string,
  interval: PolyWalletOverviewInterval
): Promise<SnapshotRefreshResult> {
  const startedAt = Date.now();
  const result = await computeTraderComparisonWallet(db, address, interval, {
    perWalletBudgetMs: serverEnv().POLY_RESEARCH_PREWARM_BUDGET_MS,
  });
  const computeMs = Date.now() - startedAt;
  if (!isPersistableComparisonResult(result)) {
    return {
      status: "not_persisted",
      computeMs,
      reason: result.warnings.map((w) => w.code).join(",") || "no_trader",
    };
  }
  const written = await writeComparisonSnapshot(db, result, interval, computeMs);
  return written
    ? { status: "written", computeMs }
    : { status: "not_persisted", computeMs, reason: "wallet_not_observed" };
}
