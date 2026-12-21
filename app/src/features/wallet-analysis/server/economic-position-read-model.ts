// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * One saved-facts projection for the account's lifetime token legs.
 *
 * A position is identified by `(billing account, mode, condition, token)` and
 * classified exactly once: resolved -> closed, otherwise positive net shares
 * -> live, otherwise a prior BUY at zero net shares -> fully exited/closed.
 * Order/redeem lifecycle is retained for actions, never used as economic
 * closure authority. The query is tenant-driven and returns at most 530 rows.
 *
 * PAGE_LOAD_DB_ONLY. SAVED_FACTS_ONLY. No upstream reads.
 */
import type {
  PolyWalletOverviewInterval,
  WalletExecutionLifecycleState,
  WalletExecutionPosition,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";
import { effectivePayoutSql } from "@/shared/db/market-outcome-payout";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import type { EconomicObservationV1 } from "./economic-observation-recovery";
import { computeRealizedPnl } from "./market-return-math";
import { portfolioWindowStart } from "./portfolio-window";
import {
  type PositionMetadataKey,
  positionMetadataDisplay,
  positionMetadataRequestKey,
  readPositionMetadata,
} from "./position-metadata-read";

type ExecuteDb = { execute(query: SQL): Promise<unknown> };

const LIVE_LIMIT = 500;
const CLOSED_LIMIT = 30;

/** Internal-only timing and bounded error labels; never part of wallet output. */
export type EconomicPositionReadDiagnostics = {
  economicReadPhase?: "projection" | "metadata" | "complete";
  economicProjectionMs?: number;
  economicMetadataMs?: number;
  economicErrorClass?: string | undefined;
  economicErrorCode?: string | undefined;
  economicCauseClass?: string | undefined;
  economicCauseCode?: string | undefined;
};

type EconomicRow = {
  live_count: string | number | null;
  closed_count: string | number | null;
  incomplete_count: string | number | null;
  history_incomplete_count: string | number | null;
  wallet_identity_count: string | number | null;
  fill_identity_conflict_count: string | number | null;
  outcome_identity_conflict_count: string | number | null;
  current_identity_conflict_count: string | number | null;
  missing_mark_count: string | number | null;
  observer_last_success_at: Date | string | null;
  observer_status: string | null;
  observer_complete: boolean | null;
  positions_mtm_usdc: string | number | null;
  target_correlated: boolean | null;
  economic_bucket: "live" | "closed" | null;
  closed_reason: "resolved" | "fully_exited" | null;
  condition_id: string | null;
  token_id: string | null;
  market_outcome: "winner" | "loser" | null;
  /**
   * Effective payout per share of the terminal row (`effectivePayoutSql`; null
   * when the terminal rows disagree), or the observation's 1/0 only when no
   * terminal row exists. Mirrors `market_outcome` (bug.5088).
   */
  market_payout: string | number | null;
  lifecycle_state: string | null;
  opened_at: Date | string | null;
  closed_at: Date | string | null;
  synced_at: Date | string | null;
  total_buy_usdc: string | number | null;
  total_sell_usdc: string | number | null;
  total_buy_shares: string | number | null;
  net_shares: string | number | null;
  current_value_usdc: string | number | null;
  current_price: string | number | null;
  current_shares: string | number | null;
  current_avg_price: string | number | null;
  current_cost_basis_usdc: string | number | null;
  current_unrealized_pnl: string | number | null;
  current_realized_pnl: string | number | null;
  current_last_observed_at: Date | string | null;
  inventory_authoritative: boolean | null;
  inventory_fresh: boolean | null;
  economic_observation: Omit<EconomicObservationV1, "constituents"> | null;
  economic_record_count: string | number | null;
  history_complete: boolean | null;
  observed_lifetime_pnl: string | number | null;
  current_identity_conflict: boolean | null;
  mark_available: boolean | null;
  terminal_zero_valuation: boolean | null;
  title: string | null;
  event_title: string | null;
  market_slug: string | null;
  event_slug: string | null;
  outcome_label: string | null;
  resolves_at: Date | string | null;
};

/** Current inventory and lifetime economics have independent authority. */
export type EconomicPositionFact = {
  mode: "live" | "paper";
  conditionId: string;
  tokenId: string;
  heldShares: number | null;
  currentValueUsdc: number | null;
  remainingBasisUsdc: number | null;
  unrealizedPnlUsdc: number | null;
  realizedPnlUsdc: number | null;
  lifetimePnlUsdc: number | null;
  observedAt: string | null;
  quantitySource: "current_observation" | "paper_ledger" | "unknown";
  basisSource: "vendor_current" | "complete_history" | "unknown";
  inventoryCoverage: "complete" | "stale" | "conflict" | "unavailable";
  economicsCoverage: "complete" | "partial" | "conflict" | "unavailable";
};

export type EconomicPositionRead = {
  positionFacts: readonly EconomicPositionFact[];
  ourOppositeTokenIds: ReadonlyMap<string, string | null>;
  liveCount: number;
  closedCount: number;
  incompleteCount: number;
  historyIncompleteCount: number;
  walletIdentityCount: number;
  fillIdentityConflictCount: number;
  outcomeIdentityConflictCount: number;
  currentIdentityConflictCount: number;
  missingMarkCount: number;
  observerSyncedAt: string | null;
  observerStatus: string | null;
  observerComplete: boolean;
  positionsMtm: number | null;
  targetCorrelatedKeys: ReadonlySet<string>;
  livePositions: WalletExecutionPosition[];
  closedPositions: WalletExecutionPosition[];
};

export type EconomicPositionProjectionQueryInput = {
  billingAccountId: string;
  walletAddress: string;
  connectionKind: "privy_live" | "paper";
  capturedAt: Date;
  interval: PolyWalletOverviewInterval;
};

/** The production projection statement, shared unchanged with bounded plan capture. */
export function buildEconomicPositionProjectionQuery(
  params: EconomicPositionProjectionQueryInput,
): SQL {
  const mode = params.connectionKind === "paper" ? "paper" : "live";
  const walletKind = mode === "paper" ? "paper_wallet" : "cogni_wallet";
  const capturedAtIso = params.capturedAt.toISOString();
  const cutoffUtcDay = capturedAtIso.slice(0, 10);
  const cutoffDayStartIso = `${cutoffUtcDay}T00:00:00.000Z`;
  const windowStart = portfolioWindowStart(params.interval, params.capturedAt);
  const closedWindow = windowStart
    ? sql`closed_at >= ${windowStart.toISOString()}::timestamptz`
    : sql`TRUE`;
  return sql`
    WITH wallet_identity AS MATERIALIZED (
      SELECT w.id, w.updated_at, w.created_at
      FROM poly_trader_wallets w
      WHERE lower(w.wallet_address) = lower(${params.walletAddress})
        AND w.kind = ${walletKind}
    ), eligible_wallet_identity AS MATERIALIZED (
      SELECT w.id
      FROM poly_trader_wallets w
      WHERE lower(w.wallet_address) = lower(${params.walletAddress})
        AND w.kind = ${walletKind}
        AND w.active_for_research = true
        AND w.disabled_at IS NULL
    ), observer_summary AS MATERIALIZED (
      SELECT
        min(c.last_success_at) AS last_success_at,
        max(c.last_success_at) AS latest_generation_at,
        CASE
          WHEN count(w.id) = 0 THEN NULL
          WHEN count(c.trader_wallet_id) < count(w.id) THEN 'partial'
          WHEN bool_and(c.status = 'ok') THEN 'ok'
          WHEN bool_or(c.status = 'partial') THEN 'partial'
          WHEN bool_or(c.status = 'error') THEN 'error'
          WHEN bool_or(c.status = 'stale') THEN 'stale'
          ELSE 'partial'
        END AS status,
        count(w.id) > 0
          AND count(c.trader_wallet_id) = count(w.id)
          AND min(c.last_success_at) IS NOT NULL AS complete
      FROM eligible_wallet_identity w
      LEFT JOIN poly_trader_ingestion_cursors c
        ON c.trader_wallet_id = w.id
       AND c.source = ${mode === "paper" ? "paper-ledger-positions" : "data-api-positions"}
    ), ledger_candidates AS (
      SELECT
        f.target_id,
        f.fill_id,
        lower(NULLIF(COALESCE(
          NULLIF(f.attributes->>'condition_id', ''),
          NULLIF(regexp_replace(f.market_id, '^prediction-market:polymarket:', ''), '')
        ), '')) AS condition_id,
        NULLIF(f.attributes->>'token_id', '') AS token_id,
        f.position_lifecycle,
        f.observed_at,
        f.updated_at,
        row_number() OVER (
          PARTITION BY
            lower(NULLIF(COALESCE(
              NULLIF(f.attributes->>'condition_id', ''),
              NULLIF(regexp_replace(f.market_id, '^prediction-market:polymarket:', ''), '')
            ), '')),
            NULLIF(f.attributes->>'token_id', '')
          ORDER BY f.updated_at DESC, f.observed_at DESC, f.client_order_id DESC
        ) AS metadata_rank
      FROM poly_copy_trade_fills f
      WHERE f.billing_account_id = ${params.billingAccountId}
        AND f.mode = ${mode}
        AND f.observed_at <= ${capturedAtIso}::timestamptz
        AND NULLIF(COALESCE(
          NULLIF(f.attributes->>'condition_id', ''),
          NULLIF(regexp_replace(f.market_id, '^prediction-market:polymarket:', ''), '')
        ), '') IS NOT NULL
        AND NULLIF(f.attributes->>'token_id', '') IS NOT NULL
        /* Discovery is independent of execution/audit success. */
    ), origin_keys AS MATERIALIZED (
      SELECT
        target_id,
        fill_id,
        condition_id,
        token_id,
        position_lifecycle,
        observed_at,
        updated_at
      FROM ledger_candidates
      WHERE metadata_rank = 1
    ), history_facts AS MATERIALIZED (
      SELECT DISTINCT ON (lower(s.condition_id), s.token_id)
        lower(s.condition_id) AS condition_id,
        s.token_id,
        (s.raw->'economicObservationV1') - 'constituents' AS observation,
        CASE
          WHEN jsonb_typeof(s.raw->'economicObservationV1'->'constituents') = 'array'
            THEN jsonb_array_length(s.raw->'economicObservationV1'->'constituents')
        END AS record_count
      FROM poly_trader_position_snapshots s
      JOIN wallet_identity w ON w.id = s.trader_wallet_id
      WHERE s.captured_at <= ${params.capturedAt.toISOString()}::timestamptz
        AND s.raw->'economicObservationV1'->>'version' = '1'
        AND s.raw->'economicObservationV1'->>'tokenId' = s.token_id
        AND lower(s.raw->'economicObservationV1'->>'conditionId') = lower(s.condition_id)
        AND lower(s.raw->'economicObservationV1'->>'wallet') = lower(${params.walletAddress})
      ORDER BY lower(s.condition_id), s.token_id, s.captured_at DESC, s.id
    ), current_ranked AS (
      /* One pass over the wallet's saved current rows: rank each
         (condition, token) group to choose its row AND detect conflicting
         saved facts (min <> max fingerprint == count(DISTINCT) > 1), instead
         of aggregating the table and then joining it back to itself. */
      SELECT
        lower(p.condition_id) AS condition_id,
        p.token_id,
        p.trader_wallet_id AS chosen_wallet_id,
        p.shares,
        p.cost_basis_usdc,
        p.current_value_usdc,
        p.avg_price,
        p.last_observed_at,
        p.first_observed_at,
        p.raw->>'curPrice' AS raw_cur_price,
        p.raw->>'cashPnl' AS raw_cash_pnl,
        p.raw->>'realizedPnl' AS raw_realized_pnl,
        p.raw->>'outcome' AS raw_outcome,
        p.raw->>'endDate' AS raw_end_date,
        p.raw->>'source' AS raw_source,
        p.raw->>'buyUsdc' AS raw_buy_usdc,
        p.raw->>'sellUsdc' AS raw_sell_usdc,
        p.raw->>'buyShares' AS raw_buy_shares,
        (p.raw->'economicObservationV1') - 'constituents' AS observation,
        CASE
          WHEN jsonb_typeof(p.raw->'economicObservationV1'->'constituents') = 'array'
            THEN jsonb_array_length(p.raw->'economicObservationV1'->'constituents')
        END AS record_count,
        min(md5(concat_ws('|',
          p.shares::text, p.cost_basis_usdc::text, p.current_value_usdc::text,
          p.avg_price::text, COALESCE(p.raw->>'curPrice', ''),
          COALESCE(p.raw->>'outcome', ''), COALESCE(p.raw->>'endDate', '')
        ))) OVER (PARTITION BY lower(p.condition_id), p.token_id)
        <> max(md5(concat_ws('|',
          p.shares::text, p.cost_basis_usdc::text, p.current_value_usdc::text,
          p.avg_price::text, COALESCE(p.raw->>'curPrice', ''),
          COALESCE(p.raw->>'outcome', ''), COALESCE(p.raw->>'endDate', '')
        ))) OVER (PARTITION BY lower(p.condition_id), p.token_id)
          AS current_identity_conflict,
        row_number() OVER (
          PARTITION BY lower(p.condition_id), p.token_id
          ORDER BY p.last_observed_at DESC, w.updated_at DESC, w.created_at DESC,
            w.id, p.condition_id
        ) AS group_rank
      FROM poly_trader_current_positions p
      JOIN wallet_identity w ON w.id = p.trader_wallet_id
      WHERE p.last_observed_at <= ${params.capturedAt.toISOString()}::timestamptz
    ), current_facts AS MATERIALIZED (
      SELECT
        condition_id,
        token_id,
        chosen_wallet_id,
        shares,
        cost_basis_usdc,
        current_value_usdc,
        avg_price,
        last_observed_at,
        first_observed_at,
        raw_cur_price,
        raw_cash_pnl,
        raw_realized_pnl,
        raw_outcome,
        raw_end_date,
        raw_source,
        raw_buy_usdc,
        raw_sell_usdc,
        raw_buy_shares,
        observation,
        record_count,
        current_identity_conflict
      FROM current_ranked
      WHERE group_rank = 1
    ), driven_keys AS MATERIALIZED (
      SELECT condition_id, token_id FROM origin_keys
      UNION
      SELECT condition_id, token_id FROM current_facts
      UNION SELECT condition_id, token_id FROM history_facts
      UNION
      SELECT lower(r.condition_id), r.token_id
      FROM poly_trader_fill_rollups_daily r
      JOIN wallet_identity w ON w.id = r.trader_wallet_id
      WHERE r.day <= ${cutoffUtcDay}::date
      UNION
      -- LATERAL makes the per-wallet cursor watermark a parameterized Index Cond
      -- on (trader_wallet_id, created_at, id) instead of a bitmap tail scan.
      SELECT tail.condition_id, tail.token_id
      FROM wallet_identity w
      LEFT JOIN poly_trader_fill_rollup_cursors cursor
        ON cursor.trader_wallet_id = w.id
      CROSS JOIN LATERAL (
        SELECT lower(f.condition_id) AS condition_id, f.token_id
        FROM poly_trader_fills f
        WHERE f.trader_wallet_id = w.id
          AND (f.created_at, f.id) > (
            COALESCE(cursor.last_created_at, 'epoch'::timestamptz),
            COALESCE(cursor.last_fill_id, '00000000-0000-0000-0000-000000000000'::uuid)
          )
          AND f.observed_at <= ${capturedAtIso}::timestamptz
      ) tail
    ), target_correlated_keys AS MATERIALIZED (
      SELECT DISTINCT lower(p.condition_id) AS condition_id, p.token_id
      FROM poly_copy_trade_targets target
      JOIN poly_trader_wallets target_wallet
        ON lower(target_wallet.wallet_address) = lower(target.target_wallet)
       AND target_wallet.kind = 'copy_target'
       AND target_wallet.active_for_research = true
       AND target_wallet.disabled_at IS NULL
      JOIN poly_trader_current_positions p
        ON p.trader_wallet_id = target_wallet.id
      JOIN driven_keys k
        ON k.condition_id = lower(p.condition_id)
       AND k.token_id = p.token_id
      WHERE target.billing_account_id = ${params.billingAccountId}
        AND target.disabled_at IS NULL
    ), single_wallet_fill_parts AS (
      -- Single physical wallet fast path: (trader_wallet_id, source, native_id)
      -- is schema-unique so cross-wallet dedupe & conflict scans cannot trigger.
      SELECT
        lower(r.condition_id) AS condition_id,
        r.token_id,
        r.buy_count::bigint AS buy_count,
        r.buy_usdc::numeric AS buy_usdc,
        r.sell_usdc::numeric AS sell_usdc,
        r.buy_shares::numeric AS buy_shares,
        r.sell_shares::numeric AS sell_shares,
        r.first_buy_observed_at AS first_buy_at,
        r.last_observed_at AS last_flow_at
      FROM wallet_identity w
      JOIN poly_trader_fill_rollups_daily r ON r.trader_wallet_id = w.id
      WHERE (SELECT count(*) FROM wallet_identity) = 1
        AND r.day < ${cutoffUtcDay}::date
      UNION ALL
      SELECT
        lower(tail.condition_id) AS condition_id,
        tail.token_id,
        CASE WHEN tail.side = 'BUY' THEN 1::bigint ELSE 0::bigint END,
        CASE WHEN tail.side = 'BUY' THEN tail.size_usdc ELSE 0::numeric END,
        CASE WHEN tail.side = 'SELL' THEN tail.size_usdc ELSE 0::numeric END,
        CASE WHEN tail.side = 'BUY' THEN tail.shares ELSE 0::numeric END,
        CASE WHEN tail.side = 'SELL' THEN tail.shares ELSE 0::numeric END,
        CASE WHEN tail.side = 'BUY' THEN tail.observed_at END,
        tail.observed_at
      FROM wallet_identity w
      LEFT JOIN poly_trader_fill_rollup_cursors cursor
        ON cursor.trader_wallet_id = w.id
      CROSS JOIN LATERAL (
        SELECT f.condition_id, f.token_id, f.side, f.size_usdc, f.shares, f.observed_at
        FROM poly_trader_fills f
        WHERE f.trader_wallet_id = w.id
          AND (f.created_at, f.id) > (
            COALESCE(cursor.last_created_at, 'epoch'::timestamptz),
            COALESCE(cursor.last_fill_id, '00000000-0000-0000-0000-000000000000'::uuid)
          )
          AND f.observed_at < ${cutoffDayStartIso}::timestamptz
      ) tail
      WHERE (SELECT count(*) FROM wallet_identity) = 1
      UNION ALL
      SELECT
        lower(f.condition_id) AS condition_id,
        f.token_id,
        CASE WHEN f.side = 'BUY' THEN 1::bigint ELSE 0::bigint END,
        CASE WHEN f.side = 'BUY' THEN f.size_usdc ELSE 0::numeric END,
        CASE WHEN f.side = 'SELL' THEN f.size_usdc ELSE 0::numeric END,
        CASE WHEN f.side = 'BUY' THEN f.shares ELSE 0::numeric END,
        CASE WHEN f.side = 'SELL' THEN f.shares ELSE 0::numeric END,
        CASE WHEN f.side = 'BUY' THEN f.observed_at END,
        f.observed_at
      FROM wallet_identity w
      JOIN poly_trader_fills f ON f.trader_wallet_id = w.id
      WHERE (SELECT count(*) FROM wallet_identity) = 1
        AND f.observed_at >= ${cutoffDayStartIso}::timestamptz
        AND f.observed_at <= ${capturedAtIso}::timestamptz
    ), wallet_fill_candidates AS (
      -- Multi-wallet sibling fallback: deduplicate (source, native_id) and
      -- flag conflicting facts when >1 physical wallet row exists for address.
      SELECT
        f.id,
        f.source,
        f.native_id,
        lower(f.condition_id) AS condition_id,
        f.token_id,
        f.side,
        f.shares,
        f.size_usdc,
        f.observed_at,
        md5(concat_ws('|',
          lower(f.condition_id), f.token_id, f.side, f.price::text,
          f.shares::text, f.size_usdc::text, f.observed_at::text
        )) AS fact_hash,
        EXISTS (
          SELECT 1
          FROM driven_keys k
          WHERE k.condition_id = lower(f.condition_id)
            AND k.token_id = f.token_id
        ) AS is_driven,
        row_number() OVER (
          PARTITION BY f.source, f.native_id
          ORDER BY w.updated_at DESC, w.created_at DESC, w.id, f.id
        ) AS fill_rank
      FROM wallet_identity w
      JOIN poly_trader_fills f
        ON f.trader_wallet_id = w.id
       AND f.observed_at <= ${capturedAtIso}::timestamptz
      WHERE (SELECT count(*) FROM wallet_identity) > 1
    ), wallet_fill_groups AS MATERIALIZED (
      SELECT
        condition_id,
        token_id,
        side,
        shares,
        size_usdc,
        observed_at,
        is_driven,
        fill_rank,
        bool_or(is_driven) OVER grp AS group_is_driven,
        (min(fact_hash) OVER grp <> max(fact_hash) OVER grp) AS has_conflict
      FROM wallet_fill_candidates
      WINDOW grp AS (PARTITION BY source, native_id)
    ), fill_conflicted_keys AS (
      SELECT DISTINCT condition_id, token_id
      FROM wallet_fill_groups
      WHERE is_driven AND has_conflict
    ), canonical_fills AS (
      SELECT
        condition_id,
        token_id,
        side,
        shares,
        size_usdc,
        observed_at,
        has_conflict
      FROM wallet_fill_groups
      WHERE group_is_driven AND fill_rank = 1
    ), position_flows AS MATERIALIZED (
      SELECT
        condition_id,
        token_id,
        CASE WHEN SUM(buy_count) > 0 THEN SUM(buy_usdc)::numeric ELSE NULL END AS total_buy_usdc,
        COALESCE(SUM(sell_usdc), 0)::numeric AS total_sell_usdc,
        CASE WHEN SUM(buy_count) > 0 THEN SUM(buy_shares)::numeric ELSE NULL END AS total_buy_shares,
        COALESCE(SUM(sell_shares), 0)::numeric AS total_sell_shares,
        MIN(first_buy_at) AS first_buy_at,
        MAX(last_flow_at) AS last_flow_at,
        false AS fill_identity_conflict
      FROM single_wallet_fill_parts
      WHERE (SELECT count(*) FROM wallet_identity) = 1
      GROUP BY condition_id, token_id
      UNION ALL
      SELECT
        condition_id,
        token_id,
        SUM(size_usdc) FILTER (WHERE side = 'BUY')::numeric AS total_buy_usdc,
        COALESCE(SUM(size_usdc) FILTER (WHERE side = 'SELL'), 0)::numeric AS total_sell_usdc,
        SUM(shares) FILTER (WHERE side = 'BUY')::numeric AS total_buy_shares,
        COALESCE(SUM(shares) FILTER (WHERE side = 'SELL'), 0)::numeric AS total_sell_shares,
        MIN(observed_at) FILTER (WHERE side = 'BUY') AS first_buy_at,
        MAX(observed_at) AS last_flow_at,
        bool_or(has_conflict) AS fill_identity_conflict
      FROM canonical_fills
      WHERE (SELECT count(*) FROM wallet_identity) > 1
      GROUP BY condition_id, token_id
    ), outcome_consensus AS MATERIALIZED (
      SELECT
        lower(o.condition_id) AS condition_id,
        o.token_id,
        count(DISTINCT o.outcome) FILTER (
          WHERE o.outcome IN ('winner', 'loser')
        )::int AS terminal_variants,
        count(DISTINCT o.payout) FILTER (
          WHERE o.outcome IN ('winner', 'loser') AND o.payout IS NOT NULL
        )::int AS payout_variants,
        bool_and(o.payout IS NOT NULL AND (
          (o.outcome = 'loser' AND o.payout = 0) OR
          (o.outcome = 'winner' AND o.payout = 1)
        )) FILTER (WHERE o.outcome IN ('winner', 'loser')) AS payout_consistent,
        max(o.outcome) FILTER (WHERE o.outcome IN ('winner', 'loser')) AS terminal_outcome,
        CASE WHEN count(DISTINCT ${effectivePayoutSql("o")}) FILTER (
          WHERE o.outcome IN ('winner', 'loser')
        ) = 1 THEN max(${effectivePayoutSql("o")}) FILTER (
          WHERE o.outcome IN ('winner', 'loser')
        ) END AS terminal_payout,
        min(o.resolved_at) FILTER (
          WHERE o.outcome IN ('winner', 'loser') AND o.resolved_at IS NOT NULL
        ) AS resolved_at
      FROM poly_market_outcomes o
      JOIN driven_keys k
        ON k.condition_id = lower(o.condition_id)
       AND k.token_id = o.token_id
      WHERE o.updated_at <= ${params.capturedAt.toISOString()}::timestamptz
        AND (o.resolved_at IS NULL OR o.resolved_at <= ${params.capturedAt.toISOString()}::timestamptz)
      GROUP BY lower(o.condition_id), o.token_id
    ), economic_position_base AS (
      SELECT
        k.condition_id,
        k.token_id,
        pf.total_buy_usdc,
        pf.total_sell_usdc,
        pf.total_buy_shares,
        pf.total_sell_shares,
        pf.total_buy_shares - pf.total_sell_shares AS net_shares,
        pf.first_buy_at,
        pf.last_flow_at,
        (COALESCE(pf.fill_identity_conflict, false) OR ck.condition_id IS NOT NULL)
          AS fill_identity_conflict,
        COALESCE(oc.terminal_variants, 0) AS terminal_variants,
        COALESCE(oc.payout_variants, 0) AS payout_variants,
        oc.terminal_outcome,
        oc.terminal_payout,
        (k.condition_id ~ '^0x[0-9a-f]{64}$'
          AND k.token_id ~ '^(0|[1-9][0-9]*)$'
          AND oc.terminal_variants = 1 AND oc.payout_variants = 1
          AND oc.payout_consistent AND oc.terminal_outcome = 'loser'
          AND oc.resolved_at IS NOT NULL) AS terminal_zero_valuation,
        oc.resolved_at,
        cf.chosen_wallet_id,
        cf.shares AS current_shares,
        cf.cost_basis_usdc AS current_cost_basis_usdc,
        cf.current_value_usdc,
        cf.avg_price AS current_avg_price,
        cf.last_observed_at AS current_last_observed_at,
        cf.first_observed_at AS current_first_observed_at,
        cf.raw_cur_price,
        CASE WHEN COALESCE(cf.raw_cash_pnl, '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
          THEN cf.raw_cash_pnl::numeric END AS current_unrealized_pnl,
        CASE WHEN COALESCE(cf.raw_realized_pnl, '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
          THEN cf.raw_realized_pnl::numeric END AS current_realized_pnl,
        cf.raw_outcome AS current_outcome_label,
        cf.raw_end_date AS current_resolves_at,
        cf.raw_source,
        cf.raw_buy_usdc,
        cf.raw_sell_usdc,
        cf.raw_buy_shares,
        cf.current_identity_conflict,
        (cf.observation->>'fetchedAt' >= COALESCE(hf.observation->>'fetchedAt', ''))
          AS obs_from_current,
        CASE WHEN cf.observation->>'fetchedAt' >= COALESCE(hf.observation->>'fetchedAt', '')
          THEN cf.observation->>'fetchedAt' ELSE hf.observation->>'fetchedAt' END AS obs_fetched_at,
        CASE WHEN cf.observation->>'fetchedAt' >= COALESCE(hf.observation->>'fetchedAt', '')
          THEN cf.observation->'closedPosition'->>'last_event_at'
          ELSE hf.observation->'closedPosition'->>'last_event_at' END AS obs_last_event_at,
        CASE WHEN cf.observation->>'fetchedAt' >= COALESCE(hf.observation->>'fetchedAt', '')
          THEN CASE WHEN jsonb_typeof(cf.observation->'settlements') = 'array'
            THEN jsonb_array_length(cf.observation->'settlements') > 0 ELSE false END
          ELSE CASE WHEN jsonb_typeof(hf.observation->'settlements') = 'array'
            THEN jsonb_array_length(hf.observation->'settlements') > 0 ELSE false END
        END AS obs_has_settlements,
        CASE WHEN cf.observation->>'fetchedAt' >= COALESCE(hf.observation->>'fetchedAt', '')
          THEN cf.observation->>'coverage' ELSE hf.observation->>'coverage' END AS obs_coverage,
        CASE WHEN cf.observation->>'fetchedAt' >= COALESCE(hf.observation->>'fetchedAt', '')
          THEN cf.observation->>'windowEnd' ELSE hf.observation->>'windowEnd' END AS obs_window_end
      FROM driven_keys k
      LEFT JOIN position_flows pf USING (condition_id, token_id)
      LEFT JOIN fill_conflicted_keys ck USING (condition_id, token_id)
      LEFT JOIN outcome_consensus oc USING (condition_id, token_id)
      LEFT JOIN current_facts cf USING (condition_id, token_id)
      LEFT JOIN history_facts hf USING (condition_id, token_id)
    ), generation_authority AS (
      SELECT b.*,
        /* A retained positive is not an observation of a newer publication.
           Keep the selected physical cursor association; an eligible sibling
           cannot lend it authority. MAX deliberately includes future clocks:
           overwritten authority cannot reconstruct an earlier capture. */
        (${mode} = 'paper' OR b.current_shares = 0 OR COALESCE((
          b.current_last_observed_at <= ${params.capturedAt.toISOString()}::timestamptz
          AND observer.latest_generation_at <= ${params.capturedAt.toISOString()}::timestamptz
          AND b.current_last_observed_at >= observer.latest_generation_at
          AND NOT EXISTS (
            SELECT 1 FROM poly_trader_current_positions future
            JOIN wallet_identity w ON w.id = future.trader_wallet_id
            WHERE lower(future.condition_id) = b.condition_id
              AND future.token_id = b.token_id
              AND future.last_observed_at > ${params.capturedAt.toISOString()}::timestamptz
          )
          AND EXISTS (
            SELECT 1 FROM eligible_wallet_identity selected
            JOIN poly_trader_ingestion_cursors cursor
              ON cursor.trader_wallet_id = selected.id
             AND cursor.source = 'data-api-positions'
            WHERE selected.id = b.chosen_wallet_id
              AND cursor.status = 'ok'
              AND cursor.last_success_at IS NOT NULL
              AND cursor.last_success_at <= ${params.capturedAt.toISOString()}::timestamptz
              AND b.current_last_observed_at >= cursor.last_success_at
          )
        ), false)) AS live_positive_current_currency
      FROM economic_position_base b
      CROSS JOIN observer_summary observer
    ), event_authority AS (
      SELECT b.*,
        /* Lifetime completeness cannot waive a retained settlement's clock.
           Future envelopes cannot invalidate an earlier snapshot. A
           retained proof without an ordering clock cannot bless positive MTM. */
        CASE
          WHEN b.obs_fetched_at <= ${params.capturedAt.toISOString()} THEN
            CASE WHEN COALESCE(b.obs_last_event_at, '') ~ '^[0-9]+([.][0-9]+)?$' THEN
              CASE WHEN b.obs_last_event_at::numeric
                  <= extract(epoch FROM ${params.capturedAt.toISOString()}::timestamptz)
                THEN b.current_last_observed_at >= to_timestamp(b.obs_last_event_at::numeric)
                ELSE CASE WHEN b.obs_has_settlements
                  THEN b.current_shares = 0 ELSE true END END
            ELSE CASE WHEN b.obs_has_settlements
              THEN b.current_shares = 0
              ELSE true END END
          ELSE true
        END AS current_after_economic_event
      FROM generation_authority b
    ), classified_raw AS (
      SELECT
        b.*,
        (b.current_last_observed_at IS NOT NULL
          AND NOT COALESCE(b.current_identity_conflict, false)
          AND b.current_last_observed_at >= COALESCE(b.last_flow_at, '-infinity'::timestamptz)
          AND b.current_after_economic_event
          AND b.live_positive_current_currency
        ) AS inventory_authoritative,
        (b.live_positive_current_currency AND observer.status = 'ok' AND observer.complete
          AND observer.last_success_at >= ${params.capturedAt.toISOString()}::timestamptz - INTERVAL '10 minutes'
          AND observer.last_success_at <= ${params.capturedAt.toISOString()}::timestamptz
          AND (b.current_shares = 0 OR b.current_last_observed_at >= ${params.capturedAt.toISOString()}::timestamptz - INTERVAL '10 minutes')
        ) AS inventory_fresh,
        (CASE WHEN ${mode} = 'paper' THEN
          b.raw_source = 'paper-ledger'
          AND observer.status = 'ok' AND observer.complete
          AND observer.last_success_at <= ${params.capturedAt.toISOString()}::timestamptz
          AND observer.last_success_at >= b.current_last_observed_at
          AND observer.last_success_at >= COALESCE(b.last_flow_at, '-infinity'::timestamptz)
          AND b.current_last_observed_at >= COALESCE(b.last_flow_at, '-infinity'::timestamptz)
          AND NOT COALESCE(b.current_identity_conflict, false)
          AND NOT b.fill_identity_conflict
          AND b.total_buy_usdc IS NOT NULL AND b.total_buy_shares > 0
          AND b.current_shares = b.net_shares AND b.net_shares >= 0
          AND b.current_value_usdc IS NOT NULL
          AND CASE WHEN COALESCE(b.raw_buy_usdc, '') ~ '^[0-9]+(\\.[0-9]+)?$' THEN b.raw_buy_usdc::numeric END = b.total_buy_usdc
          AND CASE WHEN COALESCE(b.raw_sell_usdc, '') ~ '^[0-9]+(\\.[0-9]+)?$' THEN b.raw_sell_usdc::numeric END = b.total_sell_usdc
          AND CASE WHEN COALESCE(b.raw_buy_shares, '') ~ '^[0-9]+(\\.[0-9]+)?$' THEN b.raw_buy_shares::numeric END = b.total_buy_shares
          ELSE b.obs_coverage = 'complete'
          AND b.obs_fetched_at <= ${params.capturedAt.toISOString()}
          AND b.obs_window_end::timestamptz >= COALESCE(b.last_flow_at, '-infinity'::timestamptz)
          END
        ) AS history_complete,
        (
          b.current_value_usdc IS NOT NULL
          AND NOT COALESCE(b.current_identity_conflict, false)
          AND observer.status = 'ok'
          AND observer.complete
          AND observer.last_success_at >= ${params.capturedAt.toISOString()}::timestamptz - INTERVAL '10 minutes'
          AND b.current_last_observed_at >= ${params.capturedAt.toISOString()}::timestamptz - INTERVAL '10 minutes'
          AND b.current_last_observed_at >= COALESCE(b.last_flow_at, '-infinity'::timestamptz)
          AND b.current_after_economic_event
          AND b.live_positive_current_currency
          AND observer.last_success_at <= ${params.capturedAt.toISOString()}::timestamptz
        ) AS mark_available,
        CASE
          WHEN b.terminal_variants > 1 OR b.payout_variants > 1
            THEN NULL
          WHEN b.obs_coverage = 'complete'
            AND b.obs_fetched_at <= ${params.capturedAt.toISOString()}
            AND b.obs_window_end::timestamptz >= COALESCE(b.last_flow_at, '-infinity'::timestamptz)
            THEN 'closed'
          WHEN b.fill_identity_conflict THEN NULL
          WHEN b.current_identity_conflict AND b.total_buy_shares IS NULL
            THEN NULL
          WHEN b.terminal_variants = 1 AND b.resolved_at IS NOT NULL
            AND COALESCE(b.total_buy_shares, b.current_shares) > 0
            AND COALESCE(b.total_buy_usdc, b.current_cost_basis_usdc) > 0
            THEN 'closed'
          WHEN b.terminal_variants = 0 AND b.total_buy_shares > 0
            AND (b.total_buy_shares - b.total_sell_shares) = 0 THEN 'closed'
          WHEN b.terminal_variants = 0
            AND (b.current_shares > 0 OR
              (b.current_shares IS NULL AND b.total_buy_shares - b.total_sell_shares > 0))
            THEN 'live'
          ELSE NULL
        END AS economic_bucket,
        CASE
          WHEN b.obs_coverage = 'complete' THEN 'resolved'
          WHEN b.terminal_variants = 1 AND b.resolved_at IS NOT NULL THEN 'resolved'
          WHEN b.terminal_variants = 0 AND b.total_buy_shares > 0
            AND (b.total_buy_shares - b.total_sell_shares) = 0 THEN 'fully_exited'
          ELSE NULL
        END AS closed_reason,
        CASE
          WHEN b.obs_coverage = 'complete'
            AND COALESCE(b.obs_last_event_at, '') ~ '^[0-9]+$'
            THEN to_timestamp(b.obs_last_event_at::numeric)
          WHEN b.terminal_variants = 1 THEN b.resolved_at
          WHEN b.terminal_variants = 0 AND b.total_buy_shares > 0
            AND (b.total_buy_shares - b.total_sell_shares) = 0 THEN b.last_flow_at
          ELSE NULL
        END AS closed_at
      FROM event_authority b
      CROSS JOIN observer_summary observer
    ), classified AS MATERIALIZED (
      SELECT c.*,
        CASE WHEN c.terminal_zero_valuation THEN 0::numeric
          WHEN c.mark_available THEN c.current_value_usdc
          WHEN c.inventory_authoritative AND c.current_shares = 0 THEN 0::numeric
          ELSE NULL END AS effective_current_value_usdc
      FROM classified_raw c
    ), windowed AS (
      SELECT * FROM classified
      WHERE economic_bucket = 'live'
        OR (economic_bucket = 'closed' AND ${closedWindow})
    ), ranked AS (
      SELECT
        w.*,
        row_number() OVER (
          PARTITION BY economic_bucket
          ORDER BY
            CASE WHEN economic_bucket = 'closed' THEN closed_at END DESC NULLS LAST,
            CASE WHEN economic_bucket = 'live' THEN EXISTS (
              SELECT 1 FROM target_correlated_keys target_key
              WHERE target_key.condition_id = w.condition_id
                AND target_key.token_id = w.token_id
            ) END DESC NULLS LAST,
            CASE WHEN economic_bucket = 'live' THEN current_value_usdc END DESC NULLS LAST,
            condition_id, token_id
        ) AS bucket_rank
      FROM windowed w
      WHERE economic_bucket IS NOT NULL
    ), preview AS (
      SELECT * FROM ranked
      WHERE (economic_bucket = 'live' AND bucket_rank <= ${LIVE_LIMIT})
         OR (economic_bucket = 'closed' AND bucket_rank <= ${CLOSED_LIMIT})
    )
    SELECT
      (SELECT count(*)::int FROM windowed WHERE economic_bucket = 'live') AS live_count,
      (SELECT count(*)::int FROM windowed WHERE economic_bucket = 'closed') AS closed_count,
      (SELECT count(*)::int FROM classified WHERE economic_bucket IS NULL) AS incomplete_count,
      (SELECT count(*)::int FROM classified WHERE history_complete IS NOT TRUE) AS history_incomplete_count,
      (SELECT count(*)::int FROM wallet_identity) AS wallet_identity_count,
      (SELECT count(*)::int FROM fill_conflicted_keys) AS fill_identity_conflict_count,
      (SELECT count(*)::int FROM outcome_consensus WHERE terminal_variants > 1 OR payout_variants > 1) AS outcome_identity_conflict_count,
      (SELECT count(*)::int FROM current_facts WHERE current_identity_conflict) AS current_identity_conflict_count,
      (SELECT count(*)::int FROM classified
        WHERE NOT COALESCE(terminal_zero_valuation, false) AND (
          ((current_shares > 0 OR economic_bucket = 'live') AND NOT COALESCE(mark_available, false))
          OR (current_shares IS NOT NULL AND NOT inventory_authoritative))) AS missing_mark_count,
      observer.last_success_at AS observer_last_success_at,
      observer.status AS observer_status,
      observer.complete AS observer_complete,
      CASE
        WHEN observer.status = 'ok' AND observer.complete
          AND observer.last_success_at <= ${params.capturedAt.toISOString()}::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM poly_trader_current_positions future
            JOIN wallet_identity w ON w.id = future.trader_wallet_id
            WHERE future.last_observed_at > ${params.capturedAt.toISOString()}::timestamptz
          )
          AND observer.last_success_at >= ${params.capturedAt.toISOString()}::timestamptz - INTERVAL '10 minutes'
          AND NOT EXISTS (
            SELECT 1 FROM classified
            WHERE NOT COALESCE(terminal_zero_valuation, false) AND (
              ((current_shares > 0 OR economic_bucket = 'live') AND NOT COALESCE(mark_available, false))
              OR (current_shares IS NOT NULL AND NOT inventory_authoritative))
          )
        THEN (
          SELECT COALESCE(sum(effective_current_value_usdc), 0)
          FROM classified
          WHERE current_shares > 0 OR terminal_zero_valuation
        )
        ELSE NULL
      END AS positions_mtm_usdc,
      EXISTS (
        SELECT 1 FROM target_correlated_keys target_key
        WHERE target_key.condition_id = p.condition_id
          AND target_key.token_id = p.token_id
      ) AS target_correlated,
      p.economic_bucket,
      p.closed_reason,
      p.condition_id,
      p.token_id,
      COALESCE(p.terminal_outcome, CASE WHEN p.history_complete
        THEN CASE (CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->'closedPosition'->>'current_price' WHEN '1' THEN 'winner' WHEN '0' THEN 'loser' END END) AS market_outcome,
      CASE WHEN p.terminal_outcome IS NOT NULL THEN p.terminal_payout
        WHEN p.history_complete
        THEN CASE (CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->'closedPosition'->>'current_price' WHEN '1' THEN 1::numeric WHEN '0' THEN 0::numeric END END AS market_payout,
      CASE
        WHEN (
          COALESCE(p.total_buy_shares, 0) > 0
          AND COALESCE(p.total_buy_shares - p.total_sell_shares, 0) <= 0
          AND COALESCE(p.current_shares, 0) = 0
        ) OR (
          p.history_complete AND ${mode} = 'live' AND NOT p.obs_has_settlements
          AND COALESCE((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'redeemUsdc', '0') ~ '^[0-9]+(\\.[0-9]+)?$'
          AND ((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'redeemUsdc')::numeric = 0
          AND COALESCE((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->'closedPosition'->>'current_size', '0') ~ '^[0-9]+(\\.[0-9]+)?$'
          AND ((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->'closedPosition'->>'current_size')::numeric = 0
          AND COALESCE((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'lifetimeSellUsdc', '0') ~ '^[0-9]+(\\.[0-9]+)?$'
          AND ((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'lifetimeSellUsdc')::numeric > 0
        )
          THEN COALESCE(r.lifecycle_state, lc.position_lifecycle)
        WHEN p.terminal_outcome = 'winner' AND COALESCE(r.lifecycle_state, '')
          NOT IN ('winner', 'redeem_pending', 'redeemed', 'abandoned') THEN 'winner'
        WHEN p.terminal_outcome = 'loser' AND COALESCE(r.lifecycle_state, '')
          NOT IN ('loser', 'redeemed', 'dust', 'closed') THEN 'loser'
        ELSE COALESCE(r.lifecycle_state, lc.position_lifecycle)
      END AS lifecycle_state,
      COALESCE(p.first_buy_at, p.current_first_observed_at, lc.observed_at,
        CASE WHEN p.history_complete AND COALESCE((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->'closedPosition'->>'first_entry_at','') ~ '^[0-9]+$'
          THEN to_timestamp(((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->'closedPosition'->>'first_entry_at')::numeric) END) AS opened_at,
      p.closed_at,
      COALESCE(p.current_last_observed_at, lc.updated_at, p.last_flow_at) AS synced_at,
      CASE WHEN ${mode} = 'live' AND p.history_complete THEN ((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'lifetimeBuyUsdc')::numeric
        ELSE COALESCE(p.total_buy_usdc, p.current_cost_basis_usdc) END AS total_buy_usdc,
      CASE WHEN ${mode} = 'live' AND p.history_complete THEN ((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'lifetimeSellUsdc')::numeric
        ELSE COALESCE(p.total_sell_usdc, 0) END AS total_sell_usdc,
      CASE WHEN ${mode} = 'live' AND p.history_complete THEN ((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'lifetimeBuyShares')::numeric
        ELSE COALESCE(p.total_buy_shares, p.current_shares) END AS total_buy_shares,
      COALESCE(p.total_buy_shares - p.total_sell_shares, p.current_shares) AS net_shares,
      p.effective_current_value_usdc AS current_value_usdc,
      COALESCE(
        CASE WHEN COALESCE(p.raw_cur_price, '') ~ '^[0-9]+(\\.[0-9]+)?$'
          THEN p.raw_cur_price::numeric END,
        lp.last_price,
        p.current_avg_price
      ) AS current_price,
      p.current_shares,
      p.current_avg_price,
      p.current_cost_basis_usdc,
      p.current_unrealized_pnl,
      p.current_realized_pnl,
      p.current_last_observed_at,
      p.inventory_authoritative,
      p.inventory_fresh,
      CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END AS economic_observation,
      CASE WHEN p.obs_from_current THEN cf.record_count ELSE hf.record_count END AS economic_record_count,
      p.history_complete,
      CASE WHEN ${mode} = 'paper' AND p.history_complete THEN p.total_sell_usdc + p.current_value_usdc - p.total_buy_usdc
        WHEN COALESCE((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'lifetimePnlUsdc', '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
        THEN ((CASE WHEN p.obs_from_current THEN cf.observation ELSE hf.observation END)->>'lifetimePnlUsdc')::numeric END AS observed_lifetime_pnl,
      p.current_identity_conflict,
      (p.mark_available OR p.terminal_zero_valuation) AS mark_available,
      p.terminal_zero_valuation,
      COALESCE(mm.market_title, NULLIF(lcf.attributes->>'title', ''), 'Polymarket') AS title,
      COALESCE(mm.event_title, NULLIF(lcf.attributes->>'event_title', '')) AS event_title,
      COALESCE(mm.market_slug, NULLIF(lcf.attributes->>'market_slug', ''), NULLIF(lcf.attributes->>'slug', '')) AS market_slug,
      COALESCE(mm.event_slug, NULLIF(lcf.attributes->>'event_slug', '')) AS event_slug,
      COALESCE(p.current_outcome_label, NULLIF(lcf.attributes->>'outcome', '')) AS outcome_label,
      COALESCE(
        mm.end_date,
        CASE WHEN COALESCE(p.current_resolves_at, '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
          THEN p.current_resolves_at::timestamptz END
      ) AS resolves_at
    FROM (SELECT 1) seed
    CROSS JOIN observer_summary observer
    LEFT JOIN preview p ON TRUE
    LEFT JOIN current_facts cf ON cf.condition_id = p.condition_id AND cf.token_id = p.token_id
    LEFT JOIN history_facts hf ON hf.condition_id = p.condition_id AND hf.token_id = p.token_id
    LEFT JOIN origin_keys lc ON lc.condition_id = p.condition_id AND lc.token_id = p.token_id
    LEFT JOIN poly_copy_trade_fills lcf
      ON lc.target_id IS NOT NULL
     AND lcf.billing_account_id = ${params.billingAccountId}
     AND lcf.target_id = lc.target_id
     AND lcf.fill_id = lc.fill_id
    LEFT JOIN LATERAL (
      SELECT wf.price::numeric AS last_price
      FROM wallet_identity w
      CROSS JOIN LATERAL (
        SELECT f.price, f.observed_at
        FROM poly_trader_fills f
        WHERE f.trader_wallet_id = w.id
          AND lower(f.condition_id) = p.condition_id
          AND f.token_id = p.token_id
          AND f.observed_at <= ${capturedAtIso}::timestamptz
        ORDER BY f.observed_at DESC, f.id
        LIMIT 1
      ) wf
      WHERE p.condition_id IS NOT NULL
        AND COALESCE(p.raw_cur_price, '') !~ '^[0-9]+(\\.[0-9]+)?$'
      ORDER BY wf.observed_at DESC, w.updated_at DESC, w.created_at DESC, w.id
      LIMIT 1
    ) lp ON TRUE
    LEFT JOIN LATERAL (
      SELECT candidate.lifecycle_state
      FROM poly_redeem_jobs candidate
      WHERE p.condition_id IS NOT NULL
        AND lower(candidate.funder_address) = lower(${params.walletAddress})
        AND lower(candidate.condition_id) = p.condition_id
        AND candidate.position_id = p.token_id
      ORDER BY candidate.updated_at DESC, candidate.id
      LIMIT 1
    ) r ON TRUE
    LEFT JOIN LATERAL (
      SELECT m.market_title, m.event_title, m.market_slug, m.event_slug, m.end_date
      FROM poly_market_metadata m
      WHERE p.condition_id IS NOT NULL
        AND lower(m.condition_id) = p.condition_id
      ORDER BY m.fetched_at DESC, m.condition_id
      LIMIT 1
    ) mm ON TRUE
    ORDER BY p.economic_bucket, p.bucket_rank
  `;
}

export async function readEconomicPositionProjection(params: {
  db: ExecuteDb;
  billingAccountId: string;
  walletAddress: string;
  connectionKind: "privy_live" | "paper";
  capturedAt: Date;
  interval: PolyWalletOverviewInterval;
  diagnostics?: EconomicPositionReadDiagnostics;
}): Promise<EconomicPositionRead> {
  const record = <K extends keyof EconomicPositionReadDiagnostics>(
    key: K,
    value: EconomicPositionReadDiagnostics[K],
  ): void => {
    try {
      if (params.diagnostics) params.diagnostics[key] = value;
    } catch {
      // Diagnostics must never alter saved wallet facts or failure handling.
    }
  };
  const readPhase = async <T>(
    phase: "projection" | "metadata",
    read: () => Promise<T>,
  ): Promise<T> => {
    record("economicReadPhase", phase);
    const startedAt = performance.now();
    try {
      return await read();
    } catch (error) {
      const { err_class, err_code, cause_class, cause_code } = safeErrorDimensions(error);
      record("economicErrorClass", err_class);
      record("economicErrorCode", err_code);
      record("economicCauseClass", cause_class);
      record("economicCauseCode", cause_code);
      throw error;
    } finally {
      record(phase === "projection" ? "economicProjectionMs" : "economicMetadataMs",
        Math.max(0, Math.round(performance.now() - startedAt)));
    }
  };
  const mode = params.connectionKind === "paper" ? "paper" : "live";

  const rows = normalizeRows<EconomicRow>(
    await readPhase("projection", () => params.db.execute(buildEconomicPositionProjectionQuery(params))),
  );

  const metadataKey = (row: EconomicRow): PositionMetadataKey => ({ conditionId: row.condition_id ?? "", tokenId: row.token_id ?? "", walletAddress: params.walletAddress, mode });
  const accountScope = { billingAccountId: params.billingAccountId };
  const metadata = await readPhase("metadata", () => readPositionMetadata({ accountScope, db: params.db, keys: rows.map(metadataKey), capturedAt: params.capturedAt.toISOString() }));
  record("economicReadPhase", "complete");
  const first = rows[0];
  const livePositions: WalletExecutionPosition[] = [];
  const closedPositions: WalletExecutionPosition[] = [];
  const positionFacts: EconomicPositionFact[] = [];
  const ourOppositeTokenIds = new Map<string, string | null>();
  const targetCorrelatedKeys = new Set<string>();
  for (const row of rows) {
    const fact = toEconomicFact(row, mode);
    if (fact) positionFacts.push(fact);
    const reqKey = positionMetadataRequestKey(metadataKey(row), accountScope) ?? "";
    const meta = metadata.get(reqKey);
    if (row.condition_id && row.token_id) {
      ourOppositeTokenIds.set(
        `${row.condition_id.trim().toLowerCase()}:${row.token_id}`,
        meta?.oppositeTokenId ?? null,
      );
    }
    const position = toPosition(row, params.capturedAt, mode);
    if (position === null) continue;
    if (row.target_correlated) targetCorrelatedKeys.add(position.positionId);
    const selectedPosition = { ...position, ...positionMetadataDisplay(meta) };
    if (row.economic_bucket === "live") livePositions.push(selectedPosition);
    if (row.economic_bucket === "closed") closedPositions.push(selectedPosition);
  }
  return {
    positionFacts,
    ourOppositeTokenIds,
    liveCount: nonnegativeInt(first?.live_count),
    closedCount: nonnegativeInt(first?.closed_count),
    incompleteCount: nonnegativeInt(first?.incomplete_count),
    historyIncompleteCount: nonnegativeInt(first?.history_incomplete_count),
    walletIdentityCount: nonnegativeInt(first?.wallet_identity_count),
    fillIdentityConflictCount: nonnegativeInt(first?.fill_identity_conflict_count),
    outcomeIdentityConflictCount: nonnegativeInt(first?.outcome_identity_conflict_count),
    currentIdentityConflictCount: nonnegativeInt(first?.current_identity_conflict_count),
    missingMarkCount: nonnegativeInt(first?.missing_mark_count),
    observerSyncedAt: iso(first?.observer_last_success_at),
    observerStatus: first?.observer_status ?? null,
    observerComplete: first?.observer_complete === true,
    positionsMtm:
      first?.positions_mtm_usdc === null || first?.positions_mtm_usdc === undefined
        ? null
        : round(numberOf(first.positions_mtm_usdc), 2),
    targetCorrelatedKeys,
    livePositions,
    closedPositions,
  };
}

function toEconomicFact(row: EconomicRow, mode: "live" | "paper"): EconomicPositionFact | null {
  if (!row.condition_id || !row.token_id) return null;
  const nullable = (value: string | number | null | undefined): number | null =>
    value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
  const authoritative = row.inventory_authoritative === true;
  const held = authoritative ? nullable(row.current_shares) : null;
  const currentValue = row.terminal_zero_valuation
    ? 0
    : authoritative && held === 0
      ? 0
      : row.mark_available
        ? nullable(row.current_value_usdc)
        : null;
  const basis = authoritative ? nullable(row.current_cost_basis_usdc) : null;
  const unrealized =
    row.mark_available && basis !== null && currentValue !== null
      ? (row.terminal_zero_valuation ? currentValue - basis : nullable(row.current_unrealized_pnl) ?? currentValue - basis)
      : null;
  const lifetime = row.history_complete ? nullable(row.observed_lifetime_pnl) : null;
  const realized = mode === "paper" && held === 0 && row.history_complete
    ? lifetime : nullable(row.current_realized_pnl);
  return {
    mode,
    conditionId: row.condition_id,
    tokenId: row.token_id,
    heldShares: held,
    currentValueUsdc: currentValue,
    remainingBasisUsdc: basis,
    unrealizedPnlUsdc: unrealized,
    realizedPnlUsdc: realized,
    lifetimePnlUsdc: lifetime,
    observedAt: iso(row.current_last_observed_at),
    quantitySource: authoritative
      ? mode === "paper"
        ? "paper_ledger"
        : "current_observation"
      : "unknown",
    basisSource: basis === null ? "unknown" : mode === "paper"
      ? row.history_complete ? "complete_history" : "unknown"
      : "vendor_current",
    inventoryCoverage: row.current_identity_conflict
      ? "conflict" : !authoritative ? "unavailable"
      : row.inventory_fresh && (row.mark_available || held === 0) ? "complete" : "stale",
    economicsCoverage: row.current_identity_conflict
      ? "conflict"
      : row.history_complete
        ? "complete"
        : "partial",
  };
}

/** Shared bounded saved-proof shape for previews and exact-condition investigation. */
export function toSavedEconomicProof(
  observation: Omit<EconomicObservationV1, "constituents">,
  complete: boolean,
  recordCount: number,
): NonNullable<WalletExecutionPosition["economicProof"]> {
  return {
    source: "native_activity" as const,
    coverage: complete ? ("complete" as const) : ("partial" as const),
    buyUsdc: observation.lifetimeBuyUsdc,
    buyShares: observation.lifetimeBuyShares,
    sellUsdc: observation.lifetimeSellUsdc,
    redeemUsdc: observation.redeemUsdc,
    lifetimePnlUsdc: complete ? observation.lifetimePnlUsdc : null,
    sourceRecordCount: recordCount,
    windowStart: observation.windowStart,
    windowEnd: observation.windowEnd,
    settlements: observation.settlements.map(
      ({
        txHash,
        blockNumber,
        logIndex,
        collateral,
        atomicAmount,
        conditionId,
        tokenId,
      }) => ({
        txHash,
        blockNumber,
        logIndex,
        collateral,
        atomicAmount,
        conditionId,
        tokenId,
      }),
    ),
  };
}

function toPosition(row: EconomicRow, capturedAt: Date, mode: "live" | "paper"): WalletExecutionPosition | null {
  if (row.economic_bucket === null || row.condition_id === null || row.token_id === null) {
    return null;
  }
  const buyUsdc = numberOf(row.total_buy_usdc);
  const sellUsdc = numberOf(row.total_sell_usdc);
  const buyShares = numberOf(row.total_buy_shares);
  const netShares = row.inventory_authoritative
    ? numberOf(row.current_shares)
    : numberOf(row.net_shares);
  if (buyUsdc <= 0 || buyShares <= 0 || netShares < 0) return null;
  const savedCurrentPrice = Math.max(
    0,
    numberOf(row.current_price) || numberOf(row.current_avg_price),
  );
  const fact = toEconomicFact(row, mode);
  const hasValuation = row.mark_available === true;
  const currentValue = row.terminal_zero_valuation
    ? 0
    : row.economic_bucket === "closed" &&
        row.history_complete &&
        !(numberOf(row.current_shares) > 0)
      ? 0
      : row.inventory_authoritative && numberOf(row.current_shares) === 0
      ? 0
      : hasValuation
        ? Math.max(0, numberOf(row.current_value_usdc))
        : null;
  const realized =
    row.history_complete && hasValuation
      ? computeRealizedPnl({
          totalBuyNotional: buyUsdc,
          realizedCash: sellUsdc,
          currentMarkValue: currentValue ?? 0,
          netShares,
          marketOutcome: row.market_outcome,
          payout:
            row.market_payout === null || row.market_payout === undefined
              ? null
              : numberOf(row.market_payout),
        })
      : null;
  const openedAt = iso(row.opened_at) ?? capturedAt.toISOString();
  const closedAt = row.economic_bucket === "closed" ? iso(row.closed_at) : null;
  const lifecycle = normalizeLifecycle(row.lifecycle_state);
  const provenZeroRedeemExit =
    row.history_complete === true &&
    row.economic_observation?.version === 1 &&
    numberOf(row.economic_observation.redeemUsdc) === 0 &&
    numberOf(row.economic_observation.closedPosition?.current_size) === 0 &&
    row.economic_observation.settlements.length === 0 &&
    numberOf(row.economic_observation.lifetimeSellUsdc) > 0;
  const fullyExited =
    provenZeroRedeemExit ||
    (buyShares > 0 &&
      numberOf(row.net_shares) <= 0 &&
      numberOf(row.current_shares) <= 0);
  const isUnredeemedWinner =
    row.market_outcome === "winner" &&
    lifecycle !== "redeemed" &&
    !fullyExited &&
    !(row.history_complete && numberOf(row.economic_observation?.redeemUsdc) > 0);
  const status =
    row.economic_bucket === "live"
      ? ("open" as const)
      : isUnredeemedWinner
        ? ("redeemable" as const)
        : ("closed" as const);
  const lifetimeEntryPrice = buyShares > 0 ? buyUsdc / buyShares : 0;
  const entryPrice =
    row.economic_bucket === "live"
      ? row.inventory_authoritative &&
        numberOf(row.current_shares) > 0 &&
        row.current_cost_basis_usdc !== null
        ? numberOf(row.current_cost_basis_usdc) / numberOf(row.current_shares)
        : numberOf(row.current_avg_price) || lifetimeEntryPrice
      : lifetimeEntryPrice;
  const currentShares = Math.max(0, numberOf(row.current_shares));
  const pnlUsd =
    row.economic_bucket === "live"
      ? (fact?.unrealizedPnlUsdc ?? null)
      : (fact?.lifetimePnlUsdc ?? realized?.pnlUsd ?? null);
  const size =
    row.economic_bucket === "live" && currentShares > 0
      ? currentShares
      : row.economic_bucket === "live"
        ? netShares
        : buyShares;
  const currentPrice =
    row.economic_bucket === "closed"
      ? row.market_outcome === "winner"
        ? row.market_payout === null || row.market_payout === undefined
          ? savedCurrentPrice
          : numberOf(row.market_payout)
        : row.market_outcome === "loser"
          ? 0
          : savedCurrentPrice
      : hasValuation
        ? savedCurrentPrice
        : null;
  const eventSlug = nonempty(row.event_slug);
  const marketSlug = nonempty(row.market_slug);
  const syncedAt = iso(row.synced_at);
  return {
    positionId: `${row.condition_id}:${row.token_id}`,
    conditionId: row.condition_id,
    asset: row.token_id,
    marketTitle: nonempty(row.title) ?? "Polymarket",
    eventTitle: nonempty(row.event_title),
    marketSlug,
    eventSlug,
    marketUrl: eventSlug
      ? `https://polymarket.com/event/${encodeURIComponent(eventSlug)}`
      : marketSlug
        ? `https://polymarket.com/market/${encodeURIComponent(marketSlug)}`
        : null,
    outcome: nonempty(row.outcome_label) ?? "UNKNOWN",
    status,
    lifecycleState: lifecycle,
    openedAt,
    closedAt,
    resolvesAt: iso(row.resolves_at),
    gameStartTime: null,
    heldMinutes: Math.max(
      0,
      Math.floor(
        ((closedAt ? Date.parse(closedAt) : capturedAt.getTime()) - Date.parse(openedAt)) / 60_000,
      ),
    ),
    entryPrice: round(entryPrice, 8),
    currentPrice: currentPrice === null ? null : round(currentPrice, 8),
    size: round(size, 4),
    currentValue: currentValue === null ? null : round(currentValue, 2),
    pnlUsd: pnlUsd === null ? null : round(pnlUsd, 2),
    pnlPct: pnlUsd === null || !(row.economic_bucket === "closed" ? buyUsdc : numberOf(row.current_cost_basis_usdc))
      ? null : round(pnlUsd / (row.economic_bucket === "closed" ? buyUsdc : numberOf(row.current_cost_basis_usdc)) * 100, 2),
    syncedAt,
    syncAgeMs: syncedAt === null ? null : Math.max(0, capturedAt.getTime() - Date.parse(syncedAt)),
    syncStale: row.economic_bucket === "live" && !hasValuation,
    ...(row.economic_observation?.version === 1 ? {
      economicProof: toSavedEconomicProof(row.economic_observation, row.history_complete === true, numberOf(row.economic_record_count)),
    } : {}),
    timeline: [],
    events: [
      {
        ts: openedAt,
        kind: "entry",
        price: round(entryPrice, 8),
        shares: round(buyShares, 4),
      },
      ...(closedAt === null
        ? []
        : [
            {
              ts: closedAt,
              kind: "close" as const,
              price: round(currentPrice ?? 0, 8),
              shares: round(size, 4),
            },
          ]),
    ],
  };
}

function normalizeLifecycle(value: string | null): WalletExecutionLifecycleState | null {
  const allowed = new Set<WalletExecutionLifecycleState>([
    "unresolved",
    "open",
    "closing",
    "closed",
    "resolving",
    "winner",
    "redeem_pending",
    "redeemed",
    "loser",
    "dust",
    "abandoned",
  ]);
  return value !== null && allowed.has(value as WalletExecutionLifecycleState)
    ? (value as WalletExecutionLifecycleState)
    : null;
}

function normalizeRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (
    result &&
    typeof result === "object" &&
    "rows" in result &&
    Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function numberOf(value: string | number | null | undefined): number {
  const number = value === null || value === undefined ? 0 : Number(value);
  return Number.isFinite(number) ? number : 0;
}

function nonnegativeInt(value: string | number | null | undefined): number {
  return Math.max(0, Math.trunc(numberOf(value)));
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function nonempty(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function round(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}
