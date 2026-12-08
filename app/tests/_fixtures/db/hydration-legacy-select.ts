// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Frozen production selector from main 7aa9afc for before/after plan evidence (bug.5052). */
import { sql } from "drizzle-orm";
import { liveCurrentPositionSql } from "@/features/wallet-analysis/server/current-position-staleness";
export const legacyHydrationSelect = sql`
    WITH observable_targets AS (
      -- Execution eligibility still lives in dbTargetSource.listAllActive.
      -- This read-side cohort intentionally includes soft-disabled target rows:
      -- the realized lineage join below prevents disable from erasing the
      -- target facts needed to explain holdings the algorithm already created.
      SELECT DISTINCT
        t.billing_account_id,
        lower(t.target_wallet) AS target_wallet,
        lower(c.funder_address) AS local_wallet
      FROM poly_copy_trade_targets t
      JOIN poly_wallet_connections c
        ON c.billing_account_id = t.billing_account_id
        -- Hydration reads REAL on-chain positions for local_wallet. A
        -- kind='paper' row's address is synthetic and has no chain presence,
        -- so without this filter a tenant holding both kinds would produce two
        -- cohorts per target, the second of which can only ever hydrate empty.
       AND c.kind = 'privy_live'
       AND c.revoked_at IS NULL
      JOIN poly_wallet_grants g
        ON g.wallet_connection_id = c.id
       AND g.revoked_at IS NULL
       AND (g.expires_at IS NULL OR g.expires_at > NOW())
    ), realized_copy_lineage_ranked AS (
      SELECT
        f.billing_account_id,
        f.target_id::text AS target_id,
        lower(NULLIF(f.attributes->>'target_wallet', '')) AS target_wallet,
        lower(COALESCE(
          NULLIF(f.attributes->>'condition_id', ''),
          NULLIF(regexp_replace(
            f.market_id,
            '^prediction-market:polymarket:',
            ''
          ), '')
        )) AS condition_id,
        NULLIF(f.attributes->>'token_id', '') AS token_id,
        f.position_lifecycle,
        row_number() OVER (
          PARTITION BY
            f.billing_account_id,
            f.target_id,
            lower(COALESCE(
              NULLIF(f.attributes->>'condition_id', ''),
              NULLIF(regexp_replace(
                f.market_id,
                '^prediction-market:polymarket:',
                ''
              ), '')
            )),
            NULLIF(f.attributes->>'token_id', '')
          ORDER BY f.observed_at DESC, f.updated_at DESC, f.client_order_id DESC
        ) AS identity_rank
      FROM poly_copy_trade_fills f
      WHERE f.order_id IS NOT NULL
        AND f.mode = 'live'
        AND (
          COALESCE(f.attributes->>'position_gap_version', '') <> '3'
          OR f.attributes->>'realized_fill_source' IN ('clob_associated_trades', 'data_api_activity_position')
        )
        AND (
          COALESCE(f.shares, 0) > 0
          OR f.status = 'filled'
          OR (
            COALESCE(f.attributes->>'filled_size_usdc', '')
              ~ '^[0-9]+(\\.[0-9]+)?$'
            AND (f.attributes->>'filled_size_usdc')::numeric > 0
          )
        )
    ), realized_copy_lineage AS (
      SELECT
        billing_account_id,
        target_id,
        target_wallet,
        condition_id,
        token_id,
        position_lifecycle IN ('closed', 'redeemed', 'loser', 'dust') AS terminal
      FROM realized_copy_lineage_ranked
      WHERE identity_rank = 1
    )
    SELECT DISTINCT
      target.target_wallet,
      lineage.target_id,
      lineage.condition_id,
      lineage.token_id
    FROM observable_targets target
    JOIN realized_copy_lineage lineage
      ON lineage.billing_account_id = target.billing_account_id
     AND lineage.target_wallet = target.target_wallet
    JOIN poly_trader_wallets local_wallet
      ON lower(local_wallet.wallet_address) = target.local_wallet
     AND local_wallet.kind = 'cogni_wallet'
     AND local_wallet.active_for_research = true
     AND local_wallet.disabled_at IS NULL
    LEFT JOIN poly_trader_current_positions local_position
      ON local_position.trader_wallet_id = local_wallet.id
     AND lower(local_position.condition_id) = lineage.condition_id
     AND local_position.token_id = lineage.token_id
    WHERE (
      (${liveCurrentPositionSql("local_position")})
      OR lineage.terminal
    )
    ORDER BY target.target_wallet, lineage.condition_id, lineage.token_id
  `;
