// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Private account state: one mutable bounded review checkpoint per account and purpose. */
import { sql } from "drizzle-orm";
import {
	jsonb,
	pgPolicy,
	pgTable,
	primaryKey,
	text,
	timestamp,
} from "drizzle-orm/pg-core";
import { billingAccounts, users } from "./refs";

export const polyMakerReviewState = pgTable(
	"poly_maker_review_state",
	{
		billingAccountId: text("billing_account_id")
			.notNull()
			.references(() => billingAccounts.id, { onDelete: "cascade" }),
		algorithmId: text("algorithm_id").notNull(),
		purpose: text("purpose").notNull(),
		createdByUserId: text("created_by_user_id")
			.notNull()
			.references(() => users.id),
		state: jsonb("state"),
		leaseToken: text("lease_token"),
		leaseUntil: timestamp("lease_until", { withTimezone: true }),
		runId: text("run_id").notNull(),
		actingPrincipal: text("acting_principal").notNull(),
		runKind: text("run_kind").notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => {
		const owner = sql`${t.billingAccountId} IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))`;
		const nodeAi = sql`current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND agent_has_scope(${t.billingAccountId}, 'account:read')`;
		return [
			primaryKey({ columns: [t.billingAccountId, t.algorithmId, t.purpose] }),
			pgPolicy("poly_maker_review_select", {
				for: "select",
				using: sql`(${owner}) OR (${nodeAi})`,
			}),
			pgPolicy("poly_maker_review_insert", {
				for: "insert",
				withCheck: nodeAi,
			}),
			pgPolicy("poly_maker_review_update", {
				for: "update",
				using: nodeAi,
				withCheck: nodeAi,
			}),
		];
	},
).enableRLS();
