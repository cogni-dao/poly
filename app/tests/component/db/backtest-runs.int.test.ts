// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly_backtest_runs`, `backtest-reconciler.job`,
 * `createBacktestHealthReader`, and `poly.backtest-health@1` (task.1791071317):
 *   - RLS_SERVICE_ONLY: app role cannot read `poly_backtest_runs` (ENABLE + FORCE, no policy).
 *   - UPSERT_GUARDS: idempotent no-op skip, never regresses `done` -> `running`, preserves
 *     stored `replay_engine` when `replayEngineKnown = false`, and never slides `completed_at`
 *     forward on repeat terminal polls.
 *   - RECONCILER_404: `not_found` from sandbox transitions `running` -> `failed` / `process_lost`
 *     so the partial-index head never deadlocks.
 *   - RETENTION: `pruneBacktestRuns` removes rows past cutoff via `COALESCE(completed_at, started_at)`.
 *   - END_TO_END: `createBacktestHealthCalculator` computes `percentile_cont` p50,
 *     arm-normalized `p50_sec_per_100_market_arms`, `bigint` counts, symmetric failure
 *     denominator (excluding passing sub-floor done runs while keeping `total_markets IS NULL`
 *     failures), `stopped_runs`, `below_min_markets_done_runs`, and `tape_gap_runs` against
 *     real PostgreSQL.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import type { CalculatorContext } from "@cogni-dao/metrics";
import { sql as dsql } from "drizzle-orm";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type BacktestRunRowInput,
	getPersistedBacktestRun,
	listPersistedBacktestRuns,
	markBacktestRunStopped,
	pruneBacktestRuns,
	upsertBacktestRun,
} from "@/adapters/server/db/backtest-runs";
import { getAppDb } from "@/adapters/server/db/client";
import {
	BACKTEST_HEALTH_BUDGET,
	createBacktestHealthCalculator,
} from "@/bootstrap/capabilities/backtest-health-calculator";
import { createBacktestHealthReader } from "@/bootstrap/capabilities/backtest-health-reader";
import { startBacktestReconcilerJob } from "@/bootstrap/jobs/backtest-reconciler.job";

const ENV = `test-bt-${randomUUID().slice(0, 8)}`;
const WINDOW_START = "2026-12-24T08:17:00.000Z";
const WINDOW_END = "2026-12-25T08:17:00.000Z";
const T_IN = new Date("2026-12-25T03:00:00.000Z");
const T_LATER = new Date("2026-12-25T05:00:00.000Z");

function row(
	over: Partial<BacktestRunRowInput> & { runId: string },
): BacktestRunRowInput {
	return {
		environment: ENV,
		replayEngine: "catalog",
		replayEngineKnown: true,
		status: "done",
		startedAt: new Date("2026-12-25T02:00:00.000Z"),
		completedAt: T_IN,
		durationSeconds: 2180,
		totalMarkets: 92,
		settledMarkets: 31,
		armCount: 4,
		accountFaults: 0,
		readErrors: 0,
		tapeGaps: 5,
		stateLostEvents: 0,
		feedGapUnknownEvents: 0,
		errorCode: null,
		commitSha: "2e383958b5dec36c058e509afd678200c5117722",
		manifestSha256: null,
		patchSha256: null,
		...over,
	};
}

function makeNoopLogger(): LoggerPort {
	const logger: LoggerPort = {
		info: () => undefined,
		warn: () => undefined,
		error: () => undefined,
		debug: () => undefined,
		child: () => logger,
	};
	return logger;
}

describe("poly_backtest_runs & poly.backtest-health@1 (task.1791071317)", () => {
	let sql: Sql;

	beforeAll(async () => {
		if (!process.env.DATABASE_SERVICE_URL) {
			throw new Error("component PostgreSQL required");
		}
		sql = postgres(process.env.DATABASE_SERVICE_URL, { max: 4 });
	});

	afterAll(async () => {
		await sql?.unsafe("DELETE FROM poly_backtest_runs WHERE environment = $1", [
			ENV,
		]);
		await sql?.end({ timeout: 1 });
	});

	it("enforces ENABLE + FORCE RLS with no policy for the app role", async () => {
		const [rls] = await sql.unsafe<
			Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>
		>(
			`SELECT relrowsecurity, relforcerowsecurity
			 FROM pg_class
			 WHERE relname = 'poly_backtest_runs'`,
		);
		expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
		await upsertBacktestRun(sql, row({ runId: randomUUID() }));
		const appRows = await getAppDb().execute(
			dsql`SELECT count(*)::int AS n FROM poly_backtest_runs WHERE environment = ${ENV}`,
		);
		const rows = Array.isArray(appRows)
			? appRows
			: ((appRows as { rows?: Array<{ n: number }> }).rows ?? []);
		expect(Number((rows[0] as { n: number })?.n ?? -1)).toBe(0);
	});

	it("preserves replay_engine on null-source failure, keeps completed_at pinned, refuses done->running, and preserves stopped lineage", async () => {
		const runDone = randomUUID();
		expect(await upsertBacktestRun(sql, row({ runId: runDone }))).toBe(1);
		// Exact duplicate is a no-op via IS DISTINCT FROM.
		expect(await upsertBacktestRun(sql, row({ runId: runDone }))).toBe(0);
		// Repeat terminal poll with a later completed_at must not slide completed_at forward.
		expect(
			await upsertBacktestRun(
				sql,
				row({ runId: runDone, completedAt: T_LATER }),
			),
		).toBe(0);
		// Attempting to regress done -> running is refused.
		expect(
			await upsertBacktestRun(
				sql,
				row({
					runId: runDone,
					status: "running",
					completedAt: null,
					durationSeconds: null,
				}),
			),
		).toBe(0);
		const [storedDone] = await sql.unsafe<
			Array<{ status: string; completed_at: Date }>
		>(
			"SELECT status, completed_at FROM poly_backtest_runs WHERE environment = $1 AND run_id = $2",
			[ENV, runDone],
		);
		expect(storedDone?.status).toBe("done");
		expect(new Date(storedDone?.completed_at ?? 0).toISOString()).toBe(
			T_IN.toISOString(),
		);

		// Running catalog row failing without summary/manifest (replayEngineKnown=false) keeps 'catalog'.
		const runFail = randomUUID();
		await upsertBacktestRun(
			sql,
			row({
				runId: runFail,
				replayEngine: "catalog",
				replayEngineKnown: true,
				status: "running",
				completedAt: null,
				durationSeconds: null,
				totalMarkets: null,
				settledMarkets: null,
				armCount: null,
				accountFaults: null,
				readErrors: null,
				tapeGaps: null,
				stateLostEvents: null,
				feedGapUnknownEvents: null,
			}),
		);
		await upsertBacktestRun(
			sql,
			row({
				runId: runFail,
				replayEngine: "legacy",
				replayEngineKnown: false,
				status: "failed",
				completedAt: T_IN,
				durationSeconds: null,
				totalMarkets: null,
				settledMarkets: null,
				armCount: null,
				accountFaults: null,
				readErrors: null,
				tapeGaps: null,
				stateLostEvents: null,
				feedGapUnknownEvents: null,
				errorCode: "bootstrap_failed",
			}),
		);
		const [storedFail] = await sql.unsafe<
			Array<{ replay_engine: string; status: string; error_code: string }>
		>(
			"SELECT replay_engine, status, error_code FROM poly_backtest_runs WHERE environment = $1 AND run_id = $2",
			[ENV, runFail],
		);
		expect(storedFail).toEqual({
			replay_engine: "catalog",
			status: "failed",
			error_code: "bootstrap_failed",
		});

		// markBacktestRunStopped preserves replay_engine and ignores terminal rows.
		expect(
			await markBacktestRunStopped(sql, {
				environment: ENV,
				runId: runDone,
				completedAt: T_LATER,
			}),
		).toBe(0);
	});

	it("reconciler converts 404 not_found running row to failed/process_lost and prunes via COALESCE(completed_at, started_at)", async () => {
		await sql.unsafe("DELETE FROM poly_backtest_runs WHERE environment = $1", [
			ENV,
		]);
		const lostId = randomUUID();
		await upsertBacktestRun(
			sql,
			row({
				runId: lostId,
				status: "running",
				startedAt: new Date("2026-12-25T01:00:00.000Z"),
				completedAt: null,
				durationSeconds: null,
				totalMarkets: null,
				settledMarkets: null,
				armCount: null,
				accountFaults: null,
				readErrors: null,
				tapeGaps: null,
				stateLostEvents: null,
				feedGapUnknownEvents: null,
			}),
		);
		const stop = startBacktestReconcilerJob({
			sql,
			environment: ENV,
			logger: makeNoopLogger(),
			firstDelayMs: 0,
			pollMs: 60_000,
			capability: () => ({
				startRun: async () => ({
					ok: false,
					status: 503,
					error: "sandbox_unavailable",
					message: "unused",
				}),
				getRunStatus: async () => ({
					ok: false,
					status: 404,
					error: "not_found",
					message: "missing",
				}),
				listRuns: async () => ({ ok: true, data: { runs: [] } }),
				stopRun: async () => ({
					ok: false,
					status: 404,
					error: "not_found",
					message: "unused",
				}),
			}),
		});
		// Wait briefly for the firstDelayMs=0 tick to finish.
		let rowLost:
			| { status: string; error_code: string | null; completed_at: Date | null }
			| undefined;
		for (let i = 0; i < 40; i += 1) {
			[rowLost] = await sql.unsafe<
				Array<{
					status: string;
					error_code: string | null;
					completed_at: Date | null;
				}>
			>(
				"SELECT status, error_code, completed_at FROM poly_backtest_runs WHERE environment = $1 AND run_id = $2",
				[ENV, lostId],
			);
			if (rowLost?.status === "failed") break;
			await new Promise((r) => setTimeout(r, 50));
		}
		stop();
		expect(rowLost?.status).toBe("failed");
		expect(rowLost?.error_code).toBe("process_lost");
		expect(rowLost?.completed_at).not.toBeNull();

		// Stuck old running row (completed_at NULL) is pruned via COALESCE(completed_at, started_at).
		const oldStuckId = randomUUID();
		await upsertBacktestRun(
			sql,
			row({
				runId: oldStuckId,
				status: "running",
				startedAt: new Date("2026-08-01T00:00:00.000Z"),
				completedAt: null,
				durationSeconds: null,
				totalMarkets: null,
				settledMarkets: null,
				armCount: null,
				accountFaults: null,
				readErrors: null,
				tapeGaps: null,
				stateLostEvents: null,
				feedGapUnknownEvents: null,
			}),
		);
		const pruned = await pruneBacktestRuns(
			sql,
			"2026-09-26T00:00:00.000Z",
			500,
		);
		expect(pruned).toBeGreaterThanOrEqual(1);
		const remaining = await sql.unsafe<Array<{ run_id: string }>>(
			"SELECT run_id FROM poly_backtest_runs WHERE environment = $1 AND run_id IN ($2, $3)",
			[ENV, lostId, oldStuckId],
		);
		expect(remaining.map((r) => r.run_id)).toEqual([lostId]);
	});

	it("computes real percentile_cont, bigint counts, and symmetric failure denominator end-to-end", async () => {
		await sql.unsafe("DELETE FROM poly_backtest_runs WHERE environment = $1", [
			ENV,
		]);
		const durations = [1219, 1742, 2180, 2183, 2222, 2683, 2905, 3213];
		for (const d of durations) {
			await upsertBacktestRun(
				sql,
				row({ runId: randomUUID(), durationSeconds: d, totalMarkets: 92 }),
			);
		}
		// Two failed runs with total_markets = NULL must remain in denominator.
		for (const code of ["replay_failed", "unsupported_candidate"]) {
			await upsertBacktestRun(
				sql,
				row({
					runId: randomUUID(),
					status: "failed",
					errorCode: code,
					durationSeconds: null,
					totalMarkets: null,
					settledMarkets: null,
					armCount: null,
					accountFaults: null,
					readErrors: null,
					tapeGaps: null,
					stateLostEvents: null,
					feedGapUnknownEvents: null,
				}),
			);
		}
		// Sub-floor done run (5 markets < 10) + stopped run + legacy run.
		await upsertBacktestRun(
			sql,
			row({ runId: randomUUID(), totalMarkets: 5, durationSeconds: 10 }),
		);
		await upsertBacktestRun(
			sql,
			row({ runId: randomUUID(), status: "stopped" }),
		);
		await upsertBacktestRun(
			sql,
			row({ runId: randomUUID(), replayEngine: "legacy", durationSeconds: 50 }),
		);

		const reader = createBacktestHealthReader({ sql, environment: ENV });
		const calc = createBacktestHealthCalculator({ read: reader });
		const ctx: CalculatorContext = {
			window: { start: WINDOW_START, end: WINDOW_END },
			signal: new AbortController().signal,
			budget: BACKTEST_HEALTH_BUDGET,
			read: (source) =>
				source(new AbortController().signal, BACKTEST_HEALTH_BUDGET),
		};

		const dur = await calc.compute(
			{ output: "p50_sec_per_100_markets", hours: 24 },
			ctx,
		);
		expect(dur).toMatchObject({ value: 2394, unit: "s", complete: true });

		const durArms = await calc.compute(
			{ output: "p50_sec_per_100_market_arms", hours: 24 },
			ctx,
		);
		expect(durArms).toMatchObject({ value: 598.5, unit: "s", complete: true });

		const cnt = await calc.compute(
			{ output: "completed_runs", hours: 24 },
			ctx,
		);
		expect(cnt).toMatchObject({ value: 8, unit: "runs", complete: true });

		// 8 clean / 10 non-stopped terminal catalog runs (8 done>=10 + 2 failed NULL; 1 done<10 excluded).
		const rate = await calc.compute(
			{ output: "clean_success_rate_pct", hours: 24 },
			ctx,
		);
		expect(rate).toMatchObject({ value: 80, unit: "%", complete: true });
		expect(rate.evidenceRefs).toEqual(
			expect.arrayContaining([
				"counts:completed_runs=8,below_min_markets_done_runs=1,terminal_non_stopped_runs=10,clean_success_runs=8,stopped_runs=1,missing_duration_or_health_runs=0",
				"health_diag:tape_gap_runs=8,state_or_feed_fault_runs=0",
				"p50_sec_per_100_market_arms:598.5",
			]),
		);
	});

	it("persists max-size Unicode arms_summary, blocks quality downgrade, and serves list/get past 10 runs", async () => {
		const runId = randomUUID();
		const hydratedArm = {
			spec: `poly-maker-core-${"λ".repeat(25)}`,
			fillsCount: 12,
			settledMarkets: 4,
			marketsWithFills: 3,
			settledMarketsWithFills: 2,
			settledCostUsdc: 25.5,
			settledNetUsdc: -1.25,
			edgePct: -4.9,
			m60: -0.75,
			m300: -1.1,
			feesUsdc: 0,
			makerRebateUsdc: 0.12,
		};
		const arms = Array.from({ length: 16 }, (_, i) => ({
			...hydratedArm,
			spec: `${i}-${hydratedArm.spec}`,
		}));
		await upsertBacktestRun(
			sql,
			row({
				runId,
				hypothesis: "unicode 🚀 hypothesis",
				bootId: "boot-int-1",
				envPrefix: "preview/",
				bestSettledNetUsdc: -1.25,
				bestM60Cents: -0.75,
				armsSummary: arms,
			}),
		);

		// A later unhydrated/fallback write must NOT overwrite the hydrated summary.
		const downgradeCount = await upsertBacktestRun(
			sql,
			row({
				runId,
				bestSettledNetUsdc: -99,
				bestM60Cents: -99,
				armsSummary: [
					{
						spec: "fallback",
						fillsCount: 1,
						settledMarkets: 1,
						marketsWithFills: 1,
						settledMarketsWithFills: null,
						settledCostUsdc: null,
						settledNetUsdc: -99,
						edgePct: null,
						m60: -99,
						m300: null,
						feesUsdc: null,
						makerRebateUsdc: null,
					},
				],
			}),
		);
		expect(downgradeCount).toBe(0);

		const fetched = await getPersistedBacktestRun(sql, {
			environment: ENV,
			runId,
		});
		expect(fetched?.bestSettledNetUsdc).toBe(-1.25);
		expect(fetched?.armsSummary).toHaveLength(16);
		expect(fetched?.armsSummary?.[0]?.settledCostUsdc).toBe(25.5);

		const listed = await listPersistedBacktestRuns(sql, {
			environment: ENV,
			limit: 50,
		});
		expect(listed.some((r) => r.runId === runId)).toBe(true);
	});

	it("never leaks tier-2 best_* onto a tier-3 row with null bestSettledNetUsdc and upgrades tier-2 -> tier-3 cleanly", async () => {
		const tier3FirstId = randomUUID();
		const tier3Arm = {
			spec: "poly-maker-low-settle",
			fillsCount: 5,
			settledMarkets: 2,
			marketsWithFills: 3,
			settledMarketsWithFills: 0,
			settledCostUsdc: 0,
			settledNetUsdc: 0,
			edgePct: null,
			m60: -0.5,
			m300: null,
			feesUsdc: 0,
			makerRebateUsdc: 0,
		};
		const tier2Arm = {
			spec: "poly-maker-low-settle",
			fillsCount: 5,
			settledMarkets: 2,
			marketsWithFills: 3,
			settledMarketsWithFills: null,
			settledCostUsdc: null,
			settledNetUsdc: 0,
			edgePct: null,
			m60: -0.5,
			m300: null,
			feesUsdc: 0,
			makerRebateUsdc: 0,
		};

		await upsertBacktestRun(
			sql,
			row({
				runId: tier3FirstId,
				bestSettledNetUsdc: null,
				bestM60Cents: -0.5,
				armsSummary: [tier3Arm],
			}),
		);
		const leaked = await upsertBacktestRun(
			sql,
			row({
				runId: tier3FirstId,
				bestSettledNetUsdc: 0,
				bestM60Cents: -0.5,
				armsSummary: [tier2Arm],
			}),
		);
		expect(leaked).toBe(0);
		const afterTier2 = await getPersistedBacktestRun(sql, {
			environment: ENV,
			runId: tier3FirstId,
		});
		expect(afterTier2?.bestSettledNetUsdc).toBeNull();
		expect(afterTier2?.armsSummary?.[0]?.settledMarketsWithFills).toBe(0);

		const tier2FirstId = randomUUID();
		await upsertBacktestRun(
			sql,
			row({
				runId: tier2FirstId,
				bestSettledNetUsdc: 0,
				bestM60Cents: -0.5,
				armsSummary: [tier2Arm],
			}),
		);
		const upgraded = await upsertBacktestRun(
			sql,
			row({
				runId: tier2FirstId,
				bestSettledNetUsdc: null,
				bestM60Cents: -0.5,
				armsSummary: [tier3Arm],
			}),
		);
		expect(upgraded).toBe(1);
		const afterTier3 = await getPersistedBacktestRun(sql, {
			environment: ENV,
			runId: tier2FirstId,
		});
		expect(afterTier3?.bestSettledNetUsdc).toBeNull();
		expect(afterTier3?.armsSummary?.[0]?.settledMarketsWithFills).toBe(0);
	});

	it("enforces CHECK constraints for non-finite metrics and malformed or oversized arms_summary", async () => {
		const invalidCases: {
			label: string;
			bestNetSql: string;
			bestM60Sql: string;
			armsSql: string;
		}[] = [
			{
				label: "best_settled_net_usdc NaN",
				bestNetSql: "'NaN'::double precision",
				bestM60Sql: "NULL",
				armsSql: "NULL",
			},
			{
				label: "best_settled_net_usdc Infinity",
				bestNetSql: "'Infinity'::double precision",
				bestM60Sql: "NULL",
				armsSql: "NULL",
			},
			{
				label: "best_settled_net_usdc -Infinity",
				bestNetSql: "'-Infinity'::double precision",
				bestM60Sql: "NULL",
				armsSql: "NULL",
			},
			{
				label: "best_m60_cents NaN",
				bestNetSql: "NULL",
				bestM60Sql: "'NaN'::double precision",
				armsSql: "NULL",
			},
			{
				label: "arms_summary non-array",
				bestNetSql: "NULL",
				bestM60Sql: "NULL",
				armsSql: "'{}'::jsonb",
			},
			{
				label: "arms_summary > 16 elements",
				bestNetSql: "NULL",
				bestM60Sql: "NULL",
				armsSql: `'${JSON.stringify(Array.from({ length: 17 }, (_, i) => ({ spec: `a${i}` })))}'::jsonb`,
			},
			{
				label: "arms_summary > 8192 bytes",
				bestNetSql: "NULL",
				bestM60Sql: "NULL",
				armsSql: `'${JSON.stringify([{ spec: "x".repeat(8300) }])}'::jsonb`,
			},
		];

		for (const tc of invalidCases) {
			let pgCode: string | undefined;
			try {
				await sql.unsafe(
					`INSERT INTO poly_backtest_runs (environment, run_id, replay_engine, status, started_at, best_settled_net_usdc, best_m60_cents, arms_summary)
					 VALUES ($1, $2, 'catalog', 'done', now(), ${tc.bestNetSql}, ${tc.bestM60Sql}, ${tc.armsSql})`,
					[ENV, randomUUID()],
				);
			} catch (err) {
				pgCode =
					typeof err === "object" && err !== null && "code" in err
						? String((err as { code: unknown }).code)
						: undefined;
			}
			expect(pgCode, tc.label).toBe("23514");
		}
	});
});
