// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { sql } from "drizzle-orm";
import {
	check,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";

import { billingAccounts, users } from "./refs";

/** Owner-scoped, immutable experiment identity and durable execution fence. */
export const polyPaperExperiments = pgTable(
	"poly_paper_experiments",
	{
		billingAccountId: text("billing_account_id")
			.primaryKey()
			.references(() => billingAccounts.id, { onDelete: "cascade" }),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		connectionId: uuid("connection_id").notNull(),
		grantId: uuid("grant_id").notNull(),
		grantAuthority: jsonb("grant_authority")
			.$type<{
				perOrderUsdcCap: number;
				dailyUsdcCap: number;
				hourlyFillsCap: number;
				scopes: string[];
			}>()
			.notNull(),
		environment: text("environment").notNull(),
		experimentId: text("experiment_id").notNull(),
		arm: text("arm").notNull(),
		stopPolicy: text("stop_policy").notNull(),
		stopAt: timestamp("stop_at", { withTimezone: true }).notNull(),
		reservedActionKey: text("reserved_action_key"),
		assignmentId: text("assignment_id"),
		retiredAt: timestamp("retired_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		uniqueIndex("poly_paper_experiments_arm_unique").on(
			t.environment,
			t.experimentId,
			t.arm,
		),
		uniqueIndex("poly_paper_experiments_connection_unique").on(t.connectionId),
		check(
			"poly_paper_experiments_environment_check",
			sql`${t.environment} IN ('local', 'preview')`,
		),
		check(
			"poly_paper_experiments_policy_check",
			sql`${t.stopPolicy} IN ('first_order', 'continuous')`,
		),
	],
);
