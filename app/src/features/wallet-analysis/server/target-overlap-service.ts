// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/target-overlap-service`
 * Purpose: Aggregate saved RN1/swisstony current positions and fill volume into
 * a shared-vs-solo market research slice.
 * Scope: Read-only service. Caller injects DB; this module does not fetch
 * upstream Polymarket APIs.
 * Invariants:
 *   - ACTIVE_POSITIONS_DEFINE_OVERLAP: a market is shared when both wallets
 *     currently have any active saved position for the same condition_id.
 *   - SOLO_BUCKET_METRICS_ARE_OWNER_ONLY: RN1-only and swisstony-only buckets
 *     aggregate fill volume only for the wallet that currently owns the bucket.
 *   - WINDOW_ONLY_APPLIES_TO_VOLUME: active USDC is a current-position fact;
 *     fill volume is filtered by the selected interval.
 *   - LIVE_POSITION_ONLY: aggregations include only positions that are
 *     `active=true AND shares>0 AND last_observed_at >= NOW() - 6h` —
 *     `liveCurrentPositionSql` from `current-position-staleness.ts`.
 *   - BOUNDED_BY_LIVE_PAIRS (bug.5070): fill volume is read only for the live
 *     (wallet, condition) pairs (rollup primary-key probe per pair + boundary/tail
 *     fills joined to the pairs), in one statement on one connection. Cost scales
 *     with open positions, never with a wallet's lifetime rollup rows.
 *   - NO_BUCKET_PNL: this slice intentionally does not emit per-bucket PnL.
 *     Unrealized P/L on currently-open positions misleads next to the P/L
 *     tab line chart's net (realized + unrealized) cumulative from
 *     `poly_trader_user_pnl_points` — two metrics labeled "PnL" disagreeing
 *     erodes trust in adjacent numbers (bug.5020). Net P/L is per-wallet;
 *     bucketing it by condition_id is structurally meaningless. This
 *     surface reports exposure (USDC, markets, positions) and fill volume
 *     only. Net P/L lives on the P/L tab.
 * Side-effects: DB reads only.
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md, work/items/bug.5020
 * @public
 */

import { polyTraderWallets } from "@cogni/poly-db-schema/trader-activity";
import type {
  PolyResearchTargetOverlapBucket,
  PolyResearchTargetOverlapResponse,
  PolyWalletOverviewInterval,
} from "@cogni/poly-node-contracts";
import { inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { liveCurrentPositionSql } from "./current-position-staleness";
import {
  windowedFillVolumeForPairsSelect,
  withResearchReadTimeout,
} from "./fill-rollup-service";

type Db =
  | NodePgDatabase<Record<string, unknown>>
  | PostgresJsDatabase<Record<string, unknown>>;

const RN1 = {
  label: "RN1" as const,
  address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
};
const SWISSTONY = {
  label: "swisstony" as const,
  address: "0x204f72f35326db932158cba6adff0b9a1da95e14",
};

type BucketKey = PolyResearchTargetOverlapBucket["key"];

type OverlapAggRow = {
  bucket: BucketKey;
  market_count: string | number | null;
  position_count: string | number | null;
  current_value_usdc: string | number | null;
  fill_volume_usdc: string | number | null;
  rn1_market_count: string | number | null;
  rn1_position_count: string | number | null;
  rn1_current_value_usdc: string | number | null;
  rn1_fill_volume_usdc: string | number | null;
  swisstony_market_count: string | number | null;
  swisstony_position_count: string | number | null;
  swisstony_current_value_usdc: string | number | null;
  swisstony_fill_volume_usdc: string | number | null;
};

/**
 * Statement ceiling for the overlap read (bug.5070). The statement is bounded by
 * the live-position pair count, so it should finish well under this; the ceiling
 * only exists so a regression frees its pool connection instead of holding it.
 */
export const TARGET_OVERLAP_READ_TIMEOUT_MS = 5_000;

export async function getTargetOverlapSlice(
  db: Db,
  interval: PolyWalletOverviewInterval
): Promise<PolyResearchTargetOverlapResponse> {
  const windowStartIso = windowStartFor(interval).toISOString();
  // ONE_CONNECTION (bug.5070): wallet resolution and the aggregate share one short
  // transaction (one pooled connection). Resolving the two wallets with two parallel
  // statements took two connections from the 4-slot service pool next to the other
  // research panels' reads.
  const { rn1, swisstony, rows } = await withResearchReadTimeout(
    db,
    async (tx) => {
      const wallets = await readWalletIds(tx, [RN1.address, SWISSTONY.address]);
      const rn1Id = wallets.get(RN1.address) ?? null;
      const swisstonyId = wallets.get(SWISSTONY.address) ?? null;
      const aggRows = await readOverlapRows(
        tx,
        rn1Id,
        swisstonyId,
        windowStartIso
      );
      return { rn1: rn1Id, swisstony: swisstonyId, rows: aggRows };
    },
    TARGET_OVERLAP_READ_TIMEOUT_MS
  );
  const buckets = buildBuckets(rows);
  return {
    window: interval,
    computedAt: new Date().toISOString(),
    wallets: {
      rn1: { ...RN1, observed: rn1 !== null },
      swisstony: { ...SWISSTONY, observed: swisstony !== null },
    },
    buckets,
  };
}

async function readWalletIds(
  db: Db,
  walletAddresses: readonly string[]
): Promise<Map<string, string>> {
  const rows = await db
    .select({
      id: polyTraderWallets.id,
      walletAddress: polyTraderWallets.walletAddress,
    })
    .from(polyTraderWallets)
    .where(inArray(polyTraderWallets.walletAddress, [...walletAddresses]));
  return new Map(rows.map((row) => [row.walletAddress, row.id]));
}

/**
 * ONE bounded statement (bug.5070). The pair set is the live current positions of the
 * two wallets (`wallet_markets`: one row per active (wallet, condition), bounded by the
 * open-position count, not by fill history). Fill volume is then read FOR THOSE PAIRS ONLY
 * (`windowedFillVolumeForPairsSelect`): rolled days are probed per pair through the
 * `poly_trader_fill_rollups_daily` primary key, plus the boundary-day / not-yet-rolled-tail
 * fills joined to the pairs. The previous shape aggregated every (condition, token, day)
 * rollup row both wallets ever wrote and only then joined to the live markets, so the ALL
 * interval walked the lifetime rollup (tens of seconds, then a 500 on prod).
 *
 * Output equivalence with the legacy side-agnostic `SUM(size_usdc)`: a wallet's volume counts
 * toward a bucket only for markets where that wallet is active (rn1_only/shared for RN1,
 * swisstony_only/shared for swisstony) — exactly the pairs in `wallet_markets`.
 * Markets with no windowed fills produce no volume row (COALESCE to 0 below), matching the
 * legacy inner join.
 *
 * @internal — exported for the rollup parity tests only.
 */
export async function readOverlapRows(
  db: Db,
  rn1WalletId: string | null,
  swisstonyWalletId: string | null,
  windowStartIso: string
): Promise<OverlapAggRow[]> {
  const volumeByPair = windowedFillVolumeForPairsSelect({
    pairs: sql`wallet_markets`,
    walletIds: [rn1WalletId, swisstonyWalletId],
    windowStartIso,
  });
  return (await db.execute(sql`
    WITH current_positions AS (
      SELECT
        CASE
          WHEN p.trader_wallet_id = ${rn1WalletId} THEN 'rn1'
          WHEN p.trader_wallet_id = ${swisstonyWalletId} THEN 'swisstony'
        END AS wallet_key,
        p.condition_id,
        p.token_id,
        p.current_value_usdc::numeric AS current_value_usdc
      FROM poly_trader_current_positions p
      WHERE ${liveCurrentPositionSql("p")}
        AND p.trader_wallet_id IN (${rn1WalletId}, ${swisstonyWalletId})
    ),
    markets AS (
      SELECT
        condition_id,
        CASE
          WHEN bool_or(wallet_key = 'rn1') AND bool_or(wallet_key = 'swisstony') THEN 'shared'
          WHEN bool_or(wallet_key = 'rn1') THEN 'rn1_only'
          ELSE 'swisstony_only'
        END AS bucket,
        bool_or(wallet_key = 'rn1') AS rn1_active,
        bool_or(wallet_key = 'swisstony') AS swisstony_active,
        COUNT(*) AS position_count,
        COUNT(*) FILTER (WHERE wallet_key = 'rn1') AS rn1_position_count,
        COUNT(*) FILTER (WHERE wallet_key = 'swisstony') AS swisstony_position_count,
        COALESCE(SUM(current_value_usdc), 0) AS current_value_usdc,
        COALESCE(SUM(current_value_usdc) FILTER (WHERE wallet_key = 'rn1'), 0) AS rn1_current_value_usdc,
        COALESCE(SUM(current_value_usdc) FILTER (WHERE wallet_key = 'swisstony'), 0) AS swisstony_current_value_usdc
      FROM current_positions
      WHERE wallet_key IS NOT NULL
      GROUP BY condition_id
    ),
    wallet_markets AS (
      SELECT ${rn1WalletId}::uuid AS wallet_id, 'rn1' AS wallet_key, condition_id, bucket
      FROM markets
      WHERE rn1_active
      UNION ALL
      SELECT ${swisstonyWalletId}::uuid AS wallet_id, 'swisstony' AS wallet_key, condition_id, bucket
      FROM markets
      WHERE swisstony_active
    ),
    pair_volumes AS (${volumeByPair}),
    volumes AS (
      SELECT
        wm.bucket,
        COALESCE(SUM(pv.volume_usdc), 0) AS fill_volume_usdc,
        COALESCE(SUM(pv.volume_usdc) FILTER (WHERE wm.wallet_key = 'rn1'), 0) AS rn1_fill_volume_usdc,
        COALESCE(SUM(pv.volume_usdc) FILTER (WHERE wm.wallet_key = 'swisstony'), 0) AS swisstony_fill_volume_usdc
      FROM wallet_markets wm
      JOIN pair_volumes pv
        ON pv.wallet_id = wm.wallet_id
       AND pv.condition_id = wm.condition_id
      GROUP BY wm.bucket
    )
    SELECT
      m.bucket,
      COUNT(*) AS market_count,
      COALESCE(SUM(m.position_count), 0) AS position_count,
      COALESCE(SUM(m.current_value_usdc), 0) AS current_value_usdc,
      COALESCE(MAX(v.fill_volume_usdc), 0) AS fill_volume_usdc,
      COUNT(*) FILTER (WHERE m.rn1_active) AS rn1_market_count,
      COALESCE(SUM(m.rn1_position_count), 0) AS rn1_position_count,
      COALESCE(SUM(m.rn1_current_value_usdc), 0) AS rn1_current_value_usdc,
      COALESCE(MAX(v.rn1_fill_volume_usdc), 0) AS rn1_fill_volume_usdc,
      COUNT(*) FILTER (WHERE m.swisstony_active) AS swisstony_market_count,
      COALESCE(SUM(m.swisstony_position_count), 0) AS swisstony_position_count,
      COALESCE(SUM(m.swisstony_current_value_usdc), 0) AS swisstony_current_value_usdc,
      COALESCE(MAX(v.swisstony_fill_volume_usdc), 0) AS swisstony_fill_volume_usdc
    FROM markets m
    LEFT JOIN volumes v ON v.bucket = m.bucket
    GROUP BY m.bucket
  `)) as unknown as OverlapAggRow[];
}

function buildBuckets(
  rows: readonly OverlapAggRow[]
): PolyResearchTargetOverlapBucket[] {
  const byBucket = new Map(rows.map((row) => [row.bucket, row]));
  return (["rn1_only", "shared", "swisstony_only"] as const).map((key) => {
    const row = byBucket.get(key);
    return {
      key,
      label:
        key === "rn1_only"
          ? "RN1 only"
          : key === "shared"
            ? "Shared"
            : "swisstony only",
      marketCount: int(row?.market_count),
      positionCount: int(row?.position_count),
      currentValueUsdc: number(row?.current_value_usdc),
      fillVolumeUsdc: number(row?.fill_volume_usdc),
      rn1: {
        marketCount: int(row?.rn1_market_count),
        positionCount: int(row?.rn1_position_count),
        currentValueUsdc: number(row?.rn1_current_value_usdc),
        fillVolumeUsdc: number(row?.rn1_fill_volume_usdc),
      },
      swisstony: {
        marketCount: int(row?.swisstony_market_count),
        positionCount: int(row?.swisstony_position_count),
        currentValueUsdc: number(row?.swisstony_current_value_usdc),
        fillVolumeUsdc: number(row?.swisstony_fill_volume_usdc),
      },
    };
  });
}

function windowStartFor(interval: PolyWalletOverviewInterval): Date {
  const now = Date.now();
  switch (interval) {
    case "1D":
      return new Date(now - 24 * 60 * 60 * 1000);
    case "1W":
      return new Date(now - 7 * 24 * 60 * 60 * 1000);
    case "1M":
      return new Date(now - 30 * 24 * 60 * 60 * 1000);
    case "1Y":
      return new Date(now - 365 * 24 * 60 * 60 * 1000);
    case "YTD":
      return new Date(new Date().getFullYear(), 0, 1);
    case "ALL":
      return new Date(0);
  }
}

function int(value: string | number | null | undefined): number {
  return Math.round(number(value));
}

function number(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}
