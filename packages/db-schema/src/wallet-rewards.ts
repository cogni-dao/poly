// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/wallet-rewards`
 * Purpose: Persisted Polymarket Liquidity Rewards payouts (`type=REWARD`) and
 *   per-wallet sync completeness watermarks (task.1791071340).
 * Scope: Drizzle table definitions only. `app/src/adapters/server/db/wallet-rewards-payouts.ts`
 *   owns bounded service-role writes and guard reads; `wallet-rewards-reconciliation-read.ts`
 *   owns tenant-scoped SQL aggregation.
 * Data class (poly-database-expert):
 *   | table                           | class         | retention                  | size                                          |
 *   | poly_wallet_rewards_payouts     | money ledger  | permanent (cash payouts)   | ~0.6 KB/row x ~1-20 rows/wallet/day (<5 MB/yr) |
 *   | poly_wallet_rewards_sync_state  | sync cursor   | permanent (1 row/wallet)   | ~0.3 KB/row x wallets (<100 KB)                |
 * Invariants:
 *   - TENANT_SCOPED_RLS: `ENABLE`/`FORCE ROW LEVEL SECURITY` in migration
 *     `0140_poly_wallet_rewards_payouts.sql`; `SELECT` matches `0115`/`0117`
 *     (owner or `agent_has_scope(billing_account_id, 'account:read')`). Writes
 *     use `getServiceDb()` only (no tenant `INSERT`/`UPDATE` policy).
 *   - LOWERCASE_WALLET: `wallet_address ~ '^0x[0-9a-f]{40}$'` enforced by CHECK.
 *   - ATOMIC_USDC: `usdc_atomic` stores integer 6-dp USDC.e atomic units `>= 0`.
 *   - GENESIS_BOUND: `synced_from` and `synced_through` advance only on complete
 *     contiguous syncs so bounded lookback backfills never mark earlier windows complete.
 * Side-effects: none (schema only).
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/knowledge/poly-database-expert,
 *   work/items/task.1791071340
 * @public
 */

import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";

export const polyWalletRewardsPayouts = pgTable(
	"poly_wallet_rewards_payouts",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		billingAccountId: text("billing_account_id").notNull(),
		walletAddress: text("wallet_address").notNull(),
		payoutKey: text("payout_key").notNull(),
		transactionHash: text("transaction_hash").notNull(),
		logIndex: integer("log_index"),
		externalId: text("external_id"),
		conditionId: text("condition_id").notNull(),
		paidAt: timestamp("paid_at", { withTimezone: true, mode: "date" }).notNull(),
		usdcAtomic: bigint("usdc_atomic", { mode: "bigint" }).notNull(),
		sourcePayload: jsonb("source_payload")
			.$type<Record<string, unknown>>()
			.notNull(),
		observedAt: timestamp("observed_at", { withTimezone: true, mode: "date" })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		uniqueIndex("poly_wallet_rewards_payouts_account_wallet_key_idx").on(
			t.billingAccountId,
			t.walletAddress,
			t.payoutKey,
		),
		index("poly_wallet_rewards_payouts_account_wallet_paid_idx").on(
			t.billingAccountId,
			t.walletAddress,
			t.paidAt,
		),
		check(
			"poly_wallet_rewards_payouts_wallet_lower_check",
			sql`${t.walletAddress} ~ '^0x[0-9a-f]{40}$'`,
		),
		check(
			"poly_wallet_rewards_payouts_usdc_atomic_nonneg_check",
			sql`${t.usdcAtomic} >= 0`,
		),
		check(
			"poly_wallet_rewards_payouts_log_index_nonneg_check",
			sql`${t.logIndex} IS NULL OR ${t.logIndex} >= 0`,
		),
	],
).enableRLS();

export const polyWalletRewardsSyncState = pgTable(
	"poly_wallet_rewards_sync_state",
	{
		billingAccountId: text("billing_account_id").notNull(),
		walletAddress: text("wallet_address").notNull(),
		/** Earliest timestamp covered contiguously (prevents bounded backfill from claiming genesis). */
		syncedFrom: timestamp("synced_from", { withTimezone: true, mode: "date" }),
		/** Latest timestamp covered contiguously by a complete sync run. */
		syncedThrough: timestamp("synced_through", {
			withTimezone: true,
			mode: "date",
		}),
		lastCursor: text("last_cursor"),
		lastRunStatus: text("last_run_status").notNull(),
		lastCompleteAt: timestamp("last_complete_at", {
			withTimezone: true,
			mode: "date",
		}),
		sourceComplete: boolean("source_complete").notNull(),
		rowsScanned: integer("rows_scanned").notNull().default(0),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		primaryKey({
			name: "poly_wallet_rewards_sync_state_pk",
			columns: [t.billingAccountId, t.walletAddress],
		}),
		check(
			"poly_wallet_rewards_sync_state_wallet_lower_check",
			sql`${t.walletAddress} ~ '^0x[0-9a-f]{40}$'`,
		),
		check(
			"poly_wallet_rewards_sync_state_status_check",
			sql`${t.lastRunStatus} IN ('complete','truncated','failed')`,
		),
		check(
			"poly_wallet_rewards_sync_state_rows_scanned_check",
			sql`${t.rowsScanned} >= 0`,
		),
		check(
			"poly_wallet_rewards_sync_state_window_check",
			sql`${t.syncedFrom} IS NULL OR ${t.syncedThrough} IS NULL OR ${t.syncedThrough} >= ${t.syncedFrom}`,
		),
	],
).enableRLS();

export type PolyWalletRewardsPayout =
	typeof polyWalletRewardsPayouts.$inferSelect;
export type NewPolyWalletRewardsPayout =
	typeof polyWalletRewardsPayouts.$inferInsert;
export type PolyWalletRewardsSyncState =
	typeof polyWalletRewardsSyncState.$inferSelect;
export type NewPolyWalletRewardsSyncState =
	typeof polyWalletRewardsSyncState.$inferInsert;
