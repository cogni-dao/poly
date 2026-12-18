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

/** The internal principal a paper metric publication consents to (`node-ai`). */
export const PAPER_METRIC_READER_USER_ID =
	"00000000-0000-4000-a000-0000000a0001";

/**
 * Owner consent that the node metric engine (`node-ai`) may read this paper-only
 * account's paper aggregates (task.1791071148, `paper-metric-publication`). One row
 * per account, ever: only `unpublished_at` changes, once. FORCE RLS and the identity,
 * publish and connection guards live in migration 0128.
 */
export const polyPaperMetricPublications = pgTable(
	"poly_paper_metric_publications",
	{
		billingAccountId: text("billing_account_id")
			.primaryKey()
			.references(() => billingAccounts.id, { onDelete: "cascade" }),
		publicationId: uuid("publication_id").notNull().defaultRandom(),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		readerUserId: text("reader_user_id")
			.notNull()
			.references(() => users.id),
		environment: text("environment").notNull(),
		alias: text("alias").notNull(),
		publishedAt: timestamp("published_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		unpublishedAt: timestamp("unpublished_at", { withTimezone: true }),
	},
	(t) => [
		uniqueIndex("poly_paper_metric_publications_publication_unique").on(
			t.publicationId,
		),
		// Never reused: an unpublished row keeps its alias.
		uniqueIndex("poly_paper_metric_publications_alias_unique").on(
			t.environment,
			t.alias,
		),
		check(
			"poly_paper_metric_publications_environment_check",
			sql`${t.environment} IN ('local', 'candidate-a', 'preview')`,
		),
		check(
			"poly_paper_metric_publications_alias_check",
			sql`${t.alias} ~ '^[a-z0-9][a-z0-9-]{0,31}$'`,
		),
		check(
			"poly_paper_metric_publications_reader_check",
			sql`${t.readerUserId} = '00000000-0000-4000-a000-0000000a0001'`,
		),
	],
);
