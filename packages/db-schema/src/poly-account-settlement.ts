// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/poly-account-settlement`
 * Purpose: Per-account on-chain settlement controls and append-only command
 *   audit ledger for CTF / Protocol V2 (`pm_v2`) merge recycling (task.1791071379).
 * Scope: Single schema source in `packages/db-schema/src/` only. Disjoint from
 *   algorithm policy (`poly_algorithm_controls`) and wallet custody secrets
 *   (`poly_wallet_connections`).
 * Data class (poly-database-expert):
 *   | table                              | class  | retention                              | size                                            |
 *   | poly_account_settlement_controls   | State  | current state (1 row/account/env)      | ~200 B/row x N accounts (< 1 MB)                |
 *   | poly_account_settlement_commands   | Ledger | permanent (append-only audit history)  | ~500 B/row x rare config flips (< 1 MB/yr)      |
 * Invariants:
 *   - DEFAULT_OFF: absent control row means `merge_mode = 'off'`,
 *     `merge_allow_pm_v2 = true`, `merge_min_shares = 5`, `revision = 0`.
 *   - TENANT_SCOPED_RLS: `ENABLE`/`FORCE ROW LEVEL SECURITY` in migration
 *     `0142_poly_account_settlement.sql`. `SELECT` allows owner or
 *     `agent_has_scope(billing_account_id, 'account:read')`; writes require
 *     owner or (`account:read` AND `poly.account:write`).
 *   - APPEND_ONLY_COMMANDS: `poly_account_settlement_commands` rejects UPDATE,
 *     DELETE, and TRUNCATE via `ledger_reject_mutation()` triggers and `REVOKE`.
 *   - ACTOR_BINDING: command `INSERT` policy enforces
 *     `actor_id = current_setting('app.current_user_id', true)`.
 * Side-effects: none (schema only).
 * Links: work/items/task.1791071379, https://poly.cognidao.org/knowledge/algorithm-account-lifecycle
 * @public
 */

import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";

export const polyAccountSettlementControls = pgTable(
	"poly_account_settlement_controls",
	{
		/** Explicitly no FK to `users` (matches `0141_poly_merge_jobs.sql`); protected by RLS. */
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		mergeMode: text("merge_mode").notNull().default("off"),
		mergeAllowPmV2: boolean("merge_allow_pm_v2").notNull().default(true),
		mergeMinShares: integer("merge_min_shares").notNull().default(5),
		revision: integer("revision").notNull().default(0),
		updatedByActorKind: text("updated_by_actor_kind").notNull(),
		updatedByActorId: text("updated_by_actor_id").notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		primaryKey({
			name: "poly_account_settlement_controls_pk",
			columns: [table.billingAccountId, table.environment],
		}),
		check(
			"poly_account_settlement_controls_merge_mode_check",
			sql`${table.mergeMode} IN ('off', 'dry_run', 'live')`,
		),
		check(
			"poly_account_settlement_controls_min_shares_check",
			sql`${table.mergeMinShares} >= 1`,
		),
		check(
			"poly_account_settlement_controls_revision_check",
			sql`${table.revision} >= 0`,
		),
		check(
			"poly_account_settlement_controls_actor_kind_check",
			sql`${table.updatedByActorKind} IN ('user', 'agent')`,
		),
	],
).enableRLS();

export const polyAccountSettlementCommands = pgTable(
	"poly_account_settlement_commands",
	{
		/** Explicitly no FK to `users` (matches `0141_poly_merge_jobs.sql`); protected by RLS. */
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		requestHash: text("request_hash").notNull(),
		revisionAfter: integer("revision_after").notNull(),
		payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
		actorKind: text("actor_kind").notNull(),
		actorId: text("actor_id").notNull(),
		grantId: uuid("grant_id"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		primaryKey({
			name: "poly_account_settlement_commands_pk",
			columns: [table.billingAccountId, table.environment, table.idempotencyKey],
		}),
		check(
			"poly_account_settlement_commands_revision_after_check",
			sql`${table.revisionAfter} >= 0`,
		),
		check(
			"poly_account_settlement_commands_actor_kind_check",
			sql`${table.actorKind} IN ('user', 'agent')`,
		),
	],
).enableRLS();

export type PolyAccountSettlementControlRow =
	typeof polyAccountSettlementControls.$inferSelect;
export type PolyAccountSettlementControlInsert =
	typeof polyAccountSettlementControls.$inferInsert;
export type PolyAccountSettlementCommandRow =
	typeof polyAccountSettlementCommands.$inferSelect;
export type PolyAccountSettlementCommandInsert =
	typeof polyAccountSettlementCommands.$inferInsert;
