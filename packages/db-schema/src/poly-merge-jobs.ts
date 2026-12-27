// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/poly-merge-jobs`
 * Purpose: Durable queue and audit ledger for CTF and Protocol V2 (`pm_v2`)
 *   matched YES+NO `mergePositions` / `Router.merge` recycling (task.1791071364).
 * Scope: Single schema source in `packages/db-schema/src/` only (never mirrored
 *   into `packages/poly-db-schema/src/`). Drizzle table definition only; writes
 *   execute on the `BYPASSRLS` service role, reads via owner/delegated RLS `SELECT`.
 * Data class (poly-database-expert):
 *   | table           | class  | retention                              | size                                                |
 *   | poly_merge_jobs | Ledger | permanent (confirmed/abandoned history) | ~380 B/row x ~20 merges/day/account x 365 = 2.8 MB/yr/account |
 * Invariants:
 *   - ONE_ACTIVE_MERGE_PER_FUNDER_COND: partial unique index
 *     `poly_merge_jobs_active_funder_cond_uq` covers `'pending'`, `'claimed'`,
 *     `'submitted'`, and `'failed_transient'` so `claimNextPending` retries can
 *     never collide with a duplicate enqueue (`wia-f6078375` guardrail #2).
 *   - LOWERCASE_HEX: `funder_address`, `condition_id`, and `collateral_token` are
 *     stored and checked strictly lowercase.
 *   - ATOMIC_POSITIVE: `merge_amount_atomic` and `expected_usdc_atomic` match
 *     `^[1-9][0-9]*$` (6-dp integer atomic strings, zero floats).
 *   - TENANT_SCOPED_RLS: `ENABLE`/`FORCE ROW LEVEL SECURITY` in migration
 *     `0141_poly_merge_jobs.sql`; `SELECT` allows owner or
 *     `agent_has_scope(billing_account_id, 'account:read')`. Zero tenant
 *     `INSERT`/`UPDATE` policies (prevents spoofing confirmed merges).
 *   - DRY_RUN_DEFAULT_TRUE: `dry_run` defaults to `true`; PR 2 exposure
 *     subtraction must filter `dry_run = false AND status = 'confirmed'`.
 * Side-effects: none (schema only).
 * Links: work/items/task.1791071364, https://poly.cognidao.org/knowledge/poly-database-expert
 * @public
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const polyMergeJobs = pgTable(
  "poly_merge_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** Explicitly no FK to `users` (matches `0131_poly_order_trades.sql`); protected by RLS. */
    billingAccountId: text("billing_account_id").notNull(),
    funderAddress: text("funder_address").notNull(),
    conditionId: text("condition_id").notNull(),
    yesPositionId: text("yes_position_id").notNull(),
    noPositionId: text("no_position_id").notNull(),
    protocol: text("protocol").notNull(),
    flavor: text("flavor").notNull(),
    collateralToken: text("collateral_token").notNull(),
    mergeAmountAtomic: text("merge_amount_atomic").notNull(),
    expectedUsdcAtomic: text("expected_usdc_atomic").notNull(),
    status: text("status").notNull().default("pending"),
    txHashes: text("tx_hashes")
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    attemptCount: integer("attempt_count").notNull().default(0),
    errorClass: text("error_class"),
    lastError: text("last_error"),
    gasUsdEst: text("gas_usd_est"),
    receiptBurnObserved: boolean("receipt_burn_observed"),
    submittedAtBlock: bigint("submitted_at_block", { mode: "bigint" }),
    dryRun: boolean("dry_run").notNull().default(true),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    abandonedAt: timestamp("abandoned_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "poly_merge_jobs_funder_lower_check",
      sql`${table.funderAddress} ~ '^0x[a-f0-9]{40}$'`,
    ),
    check(
      "poly_merge_jobs_condition_lower_check",
      sql`${table.conditionId} ~ '^0x[a-f0-9]{64}$'`,
    ),
    check(
      "poly_merge_jobs_collateral_lower_check",
      sql`${table.collateralToken} ~ '^0x[a-f0-9]{40}$'`,
    ),
    check(
      "poly_merge_jobs_protocol_check",
      sql`${table.protocol} IN ('ctf', 'pm_v2')`,
    ),
    check(
      "poly_merge_jobs_flavor_check",
      sql`${table.flavor} IN ('ctf-standard', 'ctf-neg-risk', 'pm-v2-router')`,
    ),
    check(
      "poly_merge_jobs_amount_atomic_check",
      sql`${table.mergeAmountAtomic} ~ '^[1-9][0-9]*$'`,
    ),
    check(
      "poly_merge_jobs_expected_usdc_atomic_check",
      sql`${table.expectedUsdcAtomic} ~ '^[1-9][0-9]*$'`,
    ),
    check(
      "poly_merge_jobs_status_check",
      sql`${table.status} IN ('pending', 'claimed', 'submitted', 'confirmed', 'failed_transient', 'abandoned', 'skipped')`,
    ),
    check(
      "poly_merge_jobs_attempt_count_check",
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      "poly_merge_jobs_error_class_check",
      sql`${table.errorClass} IS NULL OR ${table.errorClass} IN ('transient_exhausted', 'malformed')`,
    ),
    uniqueIndex("poly_merge_jobs_active_funder_cond_uq")
      .on(table.funderAddress, table.conditionId)
      .where(
        sql`${table.status} IN ('pending', 'claimed', 'submitted', 'failed_transient')`,
      ),
    index("poly_merge_jobs_pending_idx")
      .on(table.enqueuedAt)
      .where(sql`${table.status} IN ('pending', 'failed_transient')`),
    index("poly_merge_jobs_submitted_finality_idx")
      .on(table.funderAddress, table.submittedAtBlock)
      .where(sql`${table.status} = 'submitted'`),
    index("poly_merge_jobs_account_status_confirmed_idx").on(
      table.billingAccountId,
      table.status,
      table.confirmedAt,
    ),
  ],
).enableRLS();

export type PolyMergeJobRow = typeof polyMergeJobs.$inferSelect;
export type PolyMergeJobInsert = typeof polyMergeJobs.$inferInsert;
