// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/research-runs`
 * Purpose: Durable 90-day Postgres fact series for hosted zero-CI research runs
 *   executed via `/api/v1/poly/backtest/research` (task.1791071447, NO R2).
 * Scope: Drizzle table definition only. `app/src/adapters/server/db/research-runs.ts`
 *   owns bounded upserts, projections, filtered lists, running-ID lookup, and
 *   retention deletes.
 * Data class (poly-database-expert): fact series.
 *   | table              | class       | retention                                       | size                                                |
 *   | poly_research_runs | fact series | 90 days from `COALESCE(completed_at, started_at)` | ~5–25 KB typical (<= 270 KB max TOAST) x 50–100/day |
 *   |                    |             | (bounded ctid batch delete, LIMIT 500)          | x 90 days = ~22–225 MB typical (< 2.4 GB worst-case)|
 * Invariants:
 *   - SERVICE_ONLY: RLS is enabled and forced with no policy, so the app role is denied.
 *     Only the service role writes and reads this table (`FORCE ROW LEVEL SECURITY` is
 *     emitted in migration `0147_poly_research_runs.sql`).
 *   - ENV_AND_RUN_PK: `(environment, run_id)` prevents duplicate rows across retries,
 *     repeated status polls, and boot backfill.
 *   - FINITE_FLOAT8_CHECKS: Postgres `double precision` accepts `NaN`/`Infinity` under
 *     bare `>= 0`; every metric column carries explicit finiteness bounds.
 *   - BOUNDED_JSONB: `args` (array <= 8192 B), `summary_json` (object <= 8192 B),
 *     `result_json` (<= 262144 B).
 *   - NO_SECRETS_OR_RAW_LOGS: raw stdout/stderr logs are never stored; strings are scrubbed.
 * Side-effects: none (schema only).
 * Links: https://poly.cognidao.org/knowledge/poly-database-expert,
 *   https://poly.cognidao.org/knowledge/poly-runtime-budgets, work/items/task.1791071447
 * @public
 */

import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	doublePrecision,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
} from "drizzle-orm/pg-core";

export const polyResearchRuns = pgTable(
	"poly_research_runs",
	{
		environment: text("environment").notNull(),
		runId: text("run_id").notNull(),
		status: text("status").notNull(),
		mode: text("mode"),
		scriptPath: text("script_path"),
		scriptSha256: text("script_sha256"),
		commitSha: text("commit_sha"),
		label: text("label"),
		workItemId: text("work_item_id"),
		vertical: text("vertical"),
		verdict: text("verdict"),
		args: jsonb("args"),
		startedAt: timestamp("started_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		completedAt: timestamp("completed_at", {
			withTimezone: true,
			mode: "date",
		}),
		updatedAt: timestamp("updated_at", {
			withTimezone: true,
			mode: "date",
		})
			.notNull()
			.defaultNow(),
		durationSeconds: doublePrecision("duration_seconds"),
		exitCode: integer("exit_code"),
		peakRssMb: doublePrecision("peak_rss_mb"),
		errorCode: text("error_code"),
		message: text("message"),
		resultBytes: integer("result_bytes"),
		resultTruncated: boolean("result_truncated").notNull().default(false),
		resultJson: jsonb("result_json"),
		summaryJson: jsonb("summary_json"),
	},
	(t) => [
		primaryKey({
			name: "poly_research_runs_pk",
			columns: [t.environment, t.runId],
		}),
		index("poly_research_runs_env_started_idx").on(
			t.environment,
			t.startedAt.desc(),
		),
		index("poly_research_runs_env_running_idx")
			.on(t.environment, t.startedAt)
			.where(sql`${t.status} = 'running'`),
		index("poly_research_runs_env_work_item_idx")
			.on(t.environment, t.workItemId, t.startedAt.desc())
			.where(sql`${t.workItemId} IS NOT NULL`),
		index("poly_research_runs_env_label_idx")
			.on(t.environment, t.label, t.startedAt.desc())
			.where(sql`${t.label} IS NOT NULL`),
		check(
			"poly_research_runs_status_check",
			sql`${t.status} IN ('running','done','failed','stopped')`,
		),
		check(
			"poly_research_runs_mode_check",
			sql`${t.mode} IS NULL OR ${t.mode} IN ('repo_script','inline_script')`,
		),
		check(
			"poly_research_runs_nonneg_finite_check",
			sql`(${t.durationSeconds} IS NULL OR (${t.durationSeconds} >= 0 AND ${t.durationSeconds} < 'Infinity'::double precision)) AND (${t.peakRssMb} IS NULL OR (${t.peakRssMb} >= 0 AND ${t.peakRssMb} < 'Infinity'::double precision)) AND (${t.resultBytes} IS NULL OR ${t.resultBytes} >= 0)`,
		),
		check(
			"poly_research_runs_args_check",
			sql`${t.args} IS NULL OR (jsonb_typeof(${t.args}) = 'array' AND octet_length(${t.args}::text) <= 8192)`,
		),
		check(
			"poly_research_runs_result_json_check",
			sql`${t.resultJson} IS NULL OR octet_length(${t.resultJson}::text) <= 262144`,
		),
		check(
			"poly_research_runs_summary_json_check",
			sql`${t.summaryJson} IS NULL OR (jsonb_typeof(${t.summaryJson}) = 'object' AND octet_length(${t.summaryJson}::text) <= 8192)`,
		),
	],
).enableRLS();

export type PolyResearchRun = typeof polyResearchRuns.$inferSelect;
export type NewPolyResearchRun = typeof polyResearchRuns.$inferInsert;
