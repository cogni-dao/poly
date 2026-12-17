// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { billingAccounts, users } from "@cogni/db-schema/refs";
/** Private account state: one mutable bounded review checkpoint per account and purpose. */
import {
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
} from "drizzle-orm/pg-core";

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
	(t) => [
		primaryKey({ columns: [t.billingAccountId, t.algorithmId, t.purpose] }),
	],
).enableRLS();
