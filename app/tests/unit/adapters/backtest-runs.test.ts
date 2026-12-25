// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `adapters/server/db/backtest-runs` SQL shapes and row builders,
 * plus `createSandboxBacktestCapability` recorder integration (task.1791071317).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/shared/config", () => ({ getNodeName: () => "poly" }));

import {
	BACKTEST_RUN_RETENTION_BATCH_SIZE,
	buildBacktestRunRowFromStart,
	buildBacktestRunRowFromStatus,
	MARK_BACKTEST_RUN_LOST_SQL,
	MARK_BACKTEST_RUN_STOPPED_SQL,
	markBacktestRunLost,
	markBacktestRunStopped,
	PRUNE_BACKTEST_RUNS_SQL,
	pruneBacktestRuns,
	UPSERT_BACKTEST_RUN_SQL,
	upsertBacktestRun,
} from "@/adapters/server/db/backtest-runs";
import { createSandboxBacktestCapability } from "@/bootstrap/capabilities/sandbox-backtest";
import {
	BACKTEST_LAUNCH_SENTINEL,
	BACKTEST_STATUS_SENTINEL,
	BACKTEST_STOP_SENTINEL,
	BacktestStartInputSchema,
	type BacktestStatusResponse,
} from "@/features/backtest/contract";

const RUN_ID = "5d67b326-364e-453a-9dab-b725925736c3";
const STARTED = "2026-12-25T03:51:06Z";
const FINISHED = "2026-12-25T04:27:26Z";

function makeFakeSql(count = 1) {
	const calls: { text: string; params?: unknown[] }[] = [];
	const sql = {
		begin: async (fn: (tx: unknown) => Promise<unknown>) =>
			fn({
				unsafe: async (text: string, params?: unknown[]) => {
					calls.push({ text, params });
					return { count };
				},
			}),
	};
	return { sql: sql as never, calls };
}

describe("backtest-runs SQL & row builders", () => {
	it("upsertBacktestRun runs SET LOCAL statement_timeout in transaction with terminal & IS DISTINCT FROM guards", async () => {
		const input = BacktestStartInputSchema.parse({ replayEngine: "catalog" });
		const row = buildBacktestRunRowFromStart({
			environment: "production",
			input,
			response: {
				runId: RUN_ID,
				status: "running",
				phase: "bootstrapping",
				startedAt: STARTED,
				envPrefix: "preview/",
				sinceHours: 24,
				commitSha: null,
				manifestSha256: "a".repeat(64),
				patchSha256: null,
				deduplicated: false,
			},
		});
		const { sql, calls } = makeFakeSql(1);
		const n = await upsertBacktestRun(sql, row);
		expect(n).toBe(1);
		expect(calls).toHaveLength(2);
		expect(calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(calls[1]?.text).toBe(UPSERT_BACKTEST_RUN_SQL);
		expect(UPSERT_BACKTEST_RUN_SQL).toContain(
			"ON CONFLICT (environment, run_id) DO UPDATE",
		);
		expect(UPSERT_BACKTEST_RUN_SQL).toContain(
			"poly_backtest_runs.status = 'running'",
		);
		expect(UPSERT_BACKTEST_RUN_SQL).toContain("IS DISTINCT FROM");
		expect(UPSERT_BACKTEST_RUN_SQL).toContain(
			"completed_at = COALESCE(poly_backtest_runs.completed_at, EXCLUDED.completed_at)",
		);
		expect(UPSERT_BACKTEST_RUN_SQL).toContain(
			"replay_engine = CASE WHEN $20::boolean THEN EXCLUDED.replay_engine ELSE poly_backtest_runs.replay_engine END",
		);
		expect(calls[1]?.params?.slice(0, 4)).toEqual([
			"production",
			RUN_ID,
			"catalog",
			"running",
		]);
		expect(calls[1]?.params?.[19]).toBe(true);
	});

	it("marks replayEngineKnown=false when neither summary nor manifest supplies replayEngine", () => {
		const row = buildBacktestRunRowFromStatus({
			environment: "production",
			status: {
				runId: RUN_ID,
				status: "failed",
				phase: "failed",
				commitSha: null,
				envPrefix: null,
				bootId: null,
				sinceHours: null,
				startedAt: STARTED,
				updatedAt: FINISHED,
				errorCode: "process_lost",
				message: "lost",
				summary: null,
				manifest: null,
				logTail: null,
				note: "note",
			},
		});
		expect(row.replayEngineKnown).toBe(false);
		expect(row.replayEngine).toBe("legacy");
	});

	it("buildBacktestRunRowFromStatus maps catalog arm_count, health counters, and completedAt", () => {
		const status: BacktestStatusResponse = {
			runId: RUN_ID,
			status: "done",
			phase: "done",
			commitSha: "2e383958b5dec36c058e509afd678200c5117722",
			envPrefix: "preview/",
			bootId: "b7b6ed5b4f4a",
			sinceHours: 24,
			startedAt: STARTED,
			updatedAt: FINISHED,
			errorCode: null,
			message: null,
			summary: {
				runId: RUN_ID,
				status: "done",
				commitSha: "2e383958b5dec36c058e509afd678200c5117722",
				envPrefix: "preview/",
				bootId: "b7b6ed5b4f4a",
				sinceHours: 24,
				config: "R",
				versus: "R",
				heapMb: 2048,
				waveMb: 768,
				replayEngine: "catalog",
				catalogHealth: {
					bootChanges: 0,
					tapeGaps: 5,
					feedGapUnknownEvents: 0,
					readErrors: 0,
					instrumentUpdates: 10,
					bookResets: 0,
					stateLostEvents: 0,
					accountFaults: 0,
					placeRefused: 0,
				},
				catalogArms: [
					{
						spec: "R",
						hash: "h1",
						fillsCount: 10,
						marketsWithFills: 5,
						settledMarkets: 31,
						totalMarkets: 92,
						settledNetUsdc: 1.5,
						unsettledMarkets: 61,
						markout60sMeanCents: null,
						markout300sMeanCents: null,
						feesUsdc: 0,
						makerRebateUsdc: 0,
					},
					{
						spec: "R2",
						hash: "h2",
						fillsCount: 8,
						marketsWithFills: 4,
						settledMarkets: 31,
						totalMarkets: 92,
						settledNetUsdc: 0.5,
						unsettledMarkets: 61,
						markout60sMeanCents: null,
						markout300sMeanCents: null,
						feesUsdc: 0,
						makerRebateUsdc: 0,
					},
				],
				waves: 1,
				maxWaveBytes: 1000,
				convertPeakKb: null,
				replayPeakKb: null,
				parityPeakKb: null,
				parityExit: 0,
				parity: null,
				tapeBytes: 100,
				tapeObjects: 1,
				roots: [],
				plannerSummary: [],
				durationSeconds: 2180,
				startedAt: STARTED,
				finishedAt: FINISHED,
			},
			manifest: null,
			logTail: null,
			note: "note",
		};
		const row = buildBacktestRunRowFromStatus({
			environment: "production",
			status,
		});
		expect(row).toMatchObject({
			environment: "production",
			runId: RUN_ID,
			replayEngine: "catalog",
			status: "done",
			durationSeconds: 2180,
			totalMarkets: 92,
			settledMarkets: 31,
			armCount: 2,
			accountFaults: 0,
			readErrors: 0,
			tapeGaps: 5,
			stateLostEvents: 0,
			feedGapUnknownEvents: 0,
			errorCode: null,
		});
		expect(row.completedAt?.toISOString()).toBe("2026-12-25T04:27:26.000Z");
	});

	it("markBacktestRunStopped only updates running rows; pruneBacktestRuns uses COALESCE + ctid LIMIT", async () => {
		const stopSql = makeFakeSql(1);
		await markBacktestRunStopped(stopSql.sql, {
			environment: "production",
			runId: RUN_ID,
			completedAt: new Date(FINISHED),
		});
		expect(stopSql.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(stopSql.calls[1]?.text).toBe(MARK_BACKTEST_RUN_STOPPED_SQL);
		expect(MARK_BACKTEST_RUN_STOPPED_SQL).toContain("AND status = 'running'");

		const lostSql = makeFakeSql(1);
		await markBacktestRunLost(lostSql.sql, {
			environment: "production",
			runId: RUN_ID,
			completedAt: new Date(FINISHED),
		});
		expect(lostSql.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(lostSql.calls[1]?.text).toBe(MARK_BACKTEST_RUN_LOST_SQL);
		expect(MARK_BACKTEST_RUN_LOST_SQL).toContain("error_code = 'process_lost'");
		expect(MARK_BACKTEST_RUN_LOST_SQL).toContain("AND status = 'running'");

		const pruneSql = makeFakeSql(3);
		const deleted = await pruneBacktestRuns(pruneSql.sql, STARTED, 9999);
		expect(deleted).toBe(3);
		expect(pruneSql.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(pruneSql.calls[1]?.text).toBe(PRUNE_BACKTEST_RUNS_SQL);
		expect(PRUNE_BACKTEST_RUNS_SQL).toContain(
			"COALESCE(completed_at, started_at) < $1::timestamptz",
		);
		expect(PRUNE_BACKTEST_RUNS_SQL).toContain("ctid IN");
		expect(pruneSql.calls[1]?.params).toEqual([
			STARTED,
			BACKTEST_RUN_RETENTION_BATCH_SIZE,
		]);
	});
});

describe("SandboxBacktestCapability recorder integration", () => {
	function makeExecdFetch(output: string) {
		const encoder = new TextEncoder();
		return vi.fn(async () => {
			const lines = [
				JSON.stringify({ type: "stdout", text: output }),
				JSON.stringify({ type: "execution_complete", execution_time: 10 }),
			].join("\n");
			return new Response(encoder.encode(`${lines}\n`), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;
	}

	it("invokes recorder on start, terminal status (incl. dead PID -> failed), and stop, failing soft on recorder error", async () => {
		const onStart = vi.fn(async () => {
			throw new Error("db_down");
		});
		const onStatus = vi.fn(async () => undefined);
		const onStop = vi.fn(async () => undefined);

		const capStart = createSandboxBacktestCapability(
			{
				SANDBOX_EXECD_TOKEN: "tok",
				SANDBOX_BASE_URL: "https://sandbox.example",
				APP_BASE_URL: "https://poly.example",
			},
			{
				newRunId: () => RUN_ID,
				fetchImpl: makeExecdFetch(
					`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
						outcome: "started",
						runId: RUN_ID,
						pid: 42,
						startedAt: STARTED,
					})}`,
				),
				recorder: { onStart, onStatus, onStop },
			},
		);
		expect(capStart).not.toBeNull();
		const started = await capStart?.startRun(
			BacktestStartInputSchema.parse({ replayEngine: "catalog" }),
		);
		expect(started?.ok).toBe(true);
		expect(onStart).toHaveBeenCalledTimes(1);

		// Dead PID claiming running converts to failed -> recorder.onStatus fires
		const capStatus = createSandboxBacktestCapability(
			{
				SANDBOX_EXECD_TOKEN: "tok",
				SANDBOX_BASE_URL: "https://sandbox.example",
				APP_BASE_URL: "https://poly.example",
			},
			{
				fetchImpl: makeExecdFetch(
					`${BACKTEST_STATUS_SENTINEL}${JSON.stringify({
						outcome: "found",
						alive: false,
						status: {
							runId: RUN_ID,
							status: "running",
							phase: "replaying",
							startedAt: STARTED,
							updatedAt: FINISHED,
						},
						summary: null,
						manifest: null,
						logTail: "",
					})}`,
				),
				recorder: { onStart, onStatus, onStop },
			},
		);
		const statusRes = await capStatus?.getRunStatus(RUN_ID);
		expect(statusRes?.ok && statusRes.data.status).toBe("failed");
		expect(onStatus).toHaveBeenCalledTimes(1);

		const capStop = createSandboxBacktestCapability(
			{
				SANDBOX_EXECD_TOKEN: "tok",
				SANDBOX_BASE_URL: "https://sandbox.example",
				APP_BASE_URL: "https://poly.example",
			},
			{
				fetchImpl: makeExecdFetch(
					`${BACKTEST_STOP_SENTINEL}${JSON.stringify({
						outcome: "stopped",
						runId: RUN_ID,
						status: "stopped",
					})}`,
				),
				recorder: { onStart, onStatus, onStop },
			},
		);
		const stopRes = await capStop?.stopRun(RUN_ID);
		expect(stopRes?.ok && stopRes.data.stopped).toBe(true);
		expect(onStop).toHaveBeenCalledWith({ runId: RUN_ID });
	});
});
