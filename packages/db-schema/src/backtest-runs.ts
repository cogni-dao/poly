// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/backtest-runs`
 * Purpose: Durable run-lifecycle fact series for hosted sandbox backtests, read by
 *   `poly.backtest-health@1` (`backtest-100m-duration-s`, `backtest-runs-1h`,
 *   `backtest-runs-24h`, `backtest-success-rate-24h`; task.1791071317).
 * Scope: Drizzle table definition only. `app/src/adapters/server/db/backtest-runs.ts`
 *   owns bounded upserts, running-ID lookup, and retention deletes;
 *   `backtest-health-reader.ts` owns the one aggregate read.
 * Data class (poly-database-expert): fact series.
 *   | table              | class       | retention                                       | size                                                |
 *   | poly_backtest_runs | fact series | 90 days from `COALESCE(completed_at, started_at)` | ~1.3–2 KB typical (~9.5 KB max) x ~50 runs/day x   |
 *   |                    |             | (bounded ctid batch delete, LIMIT 500)          | 90 days = ~6–10 MB typical (~43 MB worst-case)     |
 * Invariants:
 *   - SERVICE_ONLY: RLS is enabled and forced with no policy, so the app role is denied.
 *     Only the service role writes and reads this table (`FORCE ROW LEVEL SECURITY` is
 *     emitted in migration `0137_poly_backtest_runs.sql`).
 *   - ENV_AND_RUN_PK: `(environment, run_id)` prevents duplicate rows across retries,
 *     deduplicated relaunches, repeated status polls, and boot backfill.
 *   - NO_SILENT_ZERO: nullable outcome/health columns stay NULL until known.
 *   - NO_SECRETS_OR_STDERR: only typed counters, SHAs, and bounded error codes.
 * Side-effects: none (schema only).
 * Links: https://poly.cognidao.org/knowledge/poly-database-expert,
 *   https://poly.cognidao.org/knowledge/poly-runtime-budgets, work/items/task.1791071317
 * @public
 */

import { sql } from "drizzle-orm";
import {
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

export const polyBacktestRuns = pgTable(
	"poly_backtest_runs",
	{
		environment: text("environment").notNull(),
		runId: text("run_id").notNull(),
		replayEngine: text("replay_engine").notNull(),
		status: text("status").notNull(),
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
		durationSeconds: integer("duration_seconds"),
		totalMarkets: integer("total_markets"),
		settledMarkets: integer("settled_markets"),
		/** Number of catalog replay arms; exposes linear multi-arm runtime scaling. */
		armCount: integer("arm_count"),
		accountFaults: integer("account_faults"),
		readErrors: integer("read_errors"),
		tapeGaps: integer("tape_gaps"),
		stateLostEvents: integer("state_lost_events"),
		feedGapUnknownEvents: integer("feed_gap_unknown_events"),
		errorCode: text("error_code"),
		commitSha: text("commit_sha"),
		manifestSha256: text("manifest_sha256"),
		patchSha256: text("patch_sha256"),
		hypothesis: text("hypothesis"),
		bootId: text("boot_id"),
		envPrefix: text("env_prefix"),
		bestSettledNetUsdc: doublePrecision("best_settled_net_usdc"),
		bestM60Cents: doublePrecision("best_m60_cents"),
		armsSummary: jsonb("arms_summary"),
	},
	(t) => [
		primaryKey({
			name: "poly_backtest_runs_pk",
			columns: [t.environment, t.runId],
		}),
		index("poly_backtest_runs_env_completed_idx")
			.on(t.environment, t.completedAt.desc())
			.where(sql`${t.completedAt} IS NOT NULL`),
		index("poly_backtest_runs_env_running_idx")
			.on(t.environment, t.startedAt)
			.where(sql`${t.status} = 'running'`),
		index("poly_backtest_runs_env_started_idx").on(
			t.environment,
			t.startedAt.desc(),
		),
		check(
			"poly_backtest_runs_replay_engine_check",
			sql`${t.replayEngine} IN ('legacy','catalog')`,
		),
		check(
			"poly_backtest_runs_status_check",
			sql`${t.status} IN ('running','done','failed','stopped')`,
		),
		check(
			"poly_backtest_runs_nonneg_counts_check",
			sql`(${t.durationSeconds} IS NULL OR ${t.durationSeconds} >= 0) AND (${t.totalMarkets} IS NULL OR ${t.totalMarkets} >= 0) AND (${t.settledMarkets} IS NULL OR ${t.settledMarkets} >= 0) AND (${t.armCount} IS NULL OR ${t.armCount} >= 0) AND (${t.accountFaults} IS NULL OR ${t.accountFaults} >= 0) AND (${t.readErrors} IS NULL OR ${t.readErrors} >= 0) AND (${t.tapeGaps} IS NULL OR ${t.tapeGaps} >= 0) AND (${t.stateLostEvents} IS NULL OR ${t.stateLostEvents} >= 0) AND (${t.feedGapUnknownEvents} IS NULL OR ${t.feedGapUnknownEvents} >= 0)`,
		),
		check(
			"poly_backtest_runs_best_metrics_finite_check",
			sql`(${t.bestSettledNetUsdc} IS NULL OR (${t.bestSettledNetUsdc} > '-Infinity'::double precision AND ${t.bestSettledNetUsdc} < 'Infinity'::double precision)) AND (${t.bestM60Cents} IS NULL OR (${t.bestM60Cents} > '-Infinity'::double precision AND ${t.bestM60Cents} < 'Infinity'::double precision))`,
		),
		check(
			"poly_backtest_runs_arms_summary_check",
			sql`${t.armsSummary} IS NULL OR (CASE WHEN jsonb_typeof(${t.armsSummary}) = 'array' THEN jsonb_array_length(${t.armsSummary}) <= 16 AND octet_length(${t.armsSummary}::text) <= 8192 ELSE false END)`,
		),
	],
).enableRLS();

export type PolyBacktestRun = typeof polyBacktestRuns.$inferSelect;
export type NewPolyBacktestRun = typeof polyBacktestRuns.$inferInsert;
