// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/backtest-calibrations`
 * Purpose: Durable live-vs-backtest calibration fact series read by
 *   `poly.backtest-accuracy@1` (task.1791071327), scoped by `algorithm_id` for
 *   both `poly.market-maker.two-sided` and `poly.rewards-maker`.
 * Scope: Drizzle table definition only. `app/src/adapters/server/db/backtest-calibrations.ts`
 *   owns bounded inserts, lists, and retention deletes;
 *   `backtest-accuracy-reader.ts` owns the single indexed lookup.
 * Data class (poly-database-expert): fact series.
 *   | table                       | class       | retention                      | size                                            |
 *   | poly_backtest_calibrations  | fact series | 180 days from `evaluated_at`   | ~1 KB/row x ~10 rows/day x 180 days = ~1.8 MB   |
 *   |                             |             | (ctid batch delete, LIMIT 500) | including indexes                               |
 * Invariants:
 *   - SERVICE_ONLY: RLS is enabled and forced with no app policy, so the app role
 *     is denied. Only the service role reads and writes this table (`FORCE ROW LEVEL
 *     SECURITY` emitted in migration `0139_poly_backtest_calibrations.sql`).
 *   - ENV_AND_ID_PK: `(environment, calibration_id)` keeps inserts idempotent.
 *   - FINITE_FLOAT8_CHECKS: Postgres `double precision` accepts `NaN`/`Infinity`
 *     under bare `>= 0`; every metric column carries explicit finiteness bounds.
 *   - NO_SILENT_ZERO: nullable ratio/edge columns stay NULL when denominator is 0.
 * Side-effects: none (schema only).
 * Links: https://poly.cognidao.org/knowledge/poly-database-expert,
 *   https://poly.cognidao.org/knowledge/use-backtest, work/items/task.1791071327
 * @public
 */

import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	doublePrecision,
	index,
	integer,
	pgTable,
	primaryKey,
	text,
	timestamp,
} from "drizzle-orm/pg-core";

export const polyBacktestCalibrations = pgTable(
	"poly_backtest_calibrations",
	{
		environment: text("environment").notNull(),
		calibrationId: text("calibration_id").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		cohortId: text("cohort_id").notNull(),
		cohortSha256: text("cohort_sha256").notNull(),
		backtestRunId: text("backtest_run_id"),
		armSpec: text("arm_spec"),
		armHash: text("arm_hash"),
		commitSha: text("commit_sha"),
		policyHash: text("policy_hash").notNull(),
		plannerDigest: text("planner_digest"),
		configHash: text("config_hash"),
		evaluatedAt: timestamp("evaluated_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		windowStart: timestamp("window_start", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		windowEnd: timestamp("window_end", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		overlapMarkets: integer("overlap_markets").notNull(),
		liveSettledMarkets: integer("live_settled_markets").notNull(),
		liveFills: integer("live_fills"),
		backtestFills: integer("backtest_fills"),
		liveCostUsdc: doublePrecision("live_cost_usdc"),
		backtestCostUsdc: doublePrecision("backtest_cost_usdc"),
		liveEdgePct: doublePrecision("live_edge_pct"),
		backtestEdgePct: doublePrecision("backtest_edge_pct"),
		edgeBiasPct: doublePrecision("edge_bias_pct"),
		edgeWmaePct: doublePrecision("edge_wmae_pct"),
		fillRatio: doublePrecision("fill_ratio"),
		liveRewardsUsdc: doublePrecision("live_rewards_usdc"),
		modeledRewardsUsdc: doublePrecision("modeled_rewards_usdc"),
		rewardsRatio: doublePrecision("rewards_ratio"),
		stalePolicy: boolean("stale_policy").notNull().default(false),
		createdAt: timestamp("created_at", {
			withTimezone: true,
			mode: "date",
		})
			.notNull()
			.defaultNow(),
	},
	(t) => [
		primaryKey({
			name: "poly_backtest_calibrations_pk",
			columns: [t.environment, t.calibrationId],
		}),
		index("poly_backtest_calibrations_env_alg_eval_idx").on(
			t.environment,
			t.algorithmId,
			t.evaluatedAt.desc(),
		),
		index("poly_backtest_calibrations_env_alg_cohort_eval_idx").on(
			t.environment,
			t.algorithmId,
			t.cohortId,
			t.evaluatedAt.desc(),
		),
		check(
			"poly_backtest_calibrations_algorithm_check",
			sql`${t.algorithmId} IN ('poly.market-maker.two-sided','poly.rewards-maker')`,
		),
		check(
			"poly_backtest_calibrations_cohort_sha256_check",
			sql`${t.cohortSha256} ~ '^sha256:[a-f0-9]{64}$'`,
		),
		check(
			"poly_backtest_calibrations_window_check",
			sql`${t.windowEnd} >= ${t.windowStart}`,
		),
		check(
			"poly_backtest_calibrations_counts_check",
			sql`${t.overlapMarkets} >= 0 AND ${t.liveSettledMarkets} >= 0 AND ${t.overlapMarkets} <= ${t.liveSettledMarkets} AND (${t.liveFills} IS NULL OR ${t.liveFills} >= 0) AND (${t.backtestFills} IS NULL OR ${t.backtestFills} >= 0)`,
		),
		check(
			"poly_backtest_calibrations_nonneg_finite_check",
			sql`(${t.liveCostUsdc} IS NULL OR (${t.liveCostUsdc} >= 0 AND ${t.liveCostUsdc} < 'Infinity'::double precision)) AND (${t.backtestCostUsdc} IS NULL OR (${t.backtestCostUsdc} >= 0 AND ${t.backtestCostUsdc} < 'Infinity'::double precision)) AND (${t.edgeWmaePct} IS NULL OR (${t.edgeWmaePct} >= 0 AND ${t.edgeWmaePct} < 'Infinity'::double precision)) AND (${t.fillRatio} IS NULL OR (${t.fillRatio} >= 0 AND ${t.fillRatio} < 'Infinity'::double precision)) AND (${t.liveRewardsUsdc} IS NULL OR (${t.liveRewardsUsdc} >= 0 AND ${t.liveRewardsUsdc} < 'Infinity'::double precision)) AND (${t.modeledRewardsUsdc} IS NULL OR (${t.modeledRewardsUsdc} >= 0 AND ${t.modeledRewardsUsdc} < 'Infinity'::double precision)) AND (${t.rewardsRatio} IS NULL OR (${t.rewardsRatio} >= 0 AND ${t.rewardsRatio} < 'Infinity'::double precision))`,
		),
		check(
			"poly_backtest_calibrations_signed_finite_check",
			sql`(${t.liveEdgePct} IS NULL OR (${t.liveEdgePct} > '-Infinity'::double precision AND ${t.liveEdgePct} < 'Infinity'::double precision)) AND (${t.backtestEdgePct} IS NULL OR (${t.backtestEdgePct} > '-Infinity'::double precision AND ${t.backtestEdgePct} < 'Infinity'::double precision)) AND (${t.edgeBiasPct} IS NULL OR (${t.edgeBiasPct} > '-Infinity'::double precision AND ${t.edgeBiasPct} < 'Infinity'::double precision))`,
		),
	],
).enableRLS();

export type PolyBacktestCalibration =
	typeof polyBacktestCalibrations.$inferSelect;
export type NewPolyBacktestCalibration =
	typeof polyBacktestCalibrations.$inferInsert;
