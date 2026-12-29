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
	computeBestMetricsFromArms,
	extractCompactArmsSummary,
	GET_PERSISTED_BACKTEST_RUN_SQL,
	getPersistedBacktestRun,
	LIST_PERSISTED_BACKTEST_RUNS_SQL,
	listPersistedBacktestRuns,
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
		expect(calls[1]?.params).toHaveLength(26);
	});

	it("extracts compact armsSummary from hydrated catalogArms, unhydrated catalogArms, and plannerSummary fallback", () => {
		const hydrated = extractCompactArmsSummary({
			runId: RUN_ID,
			status: "done",
			commitSha: null,
			envPrefix: "preview/",
			bootId: "boot1",
			sinceHours: 0,
			config: "core",
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			catalogDetailStatus: "included",
			catalogArms: [
				{
					spec: "poly-maker-core",
					hash: "h1",
					fillsCount: 10,
					marketsWithFills: 2,
					settledMarkets: 2,
					totalMarkets: 4,
					settledNetUsdc: -5.0,
					unsettledMarkets: 2,
					markout60sMeanCents: -1.5,
					markout300sMeanCents: -2.0,
					feesUsdc: 0,
					makerRebateUsdc: 0.25,
					markets: [
						{
							conditionId: "0x1",
							eventSlug: "e1",
							slug: "s1",
							sport: "nba",
							marketType: "moneyline",
							negRisk: false,
							volumeUsd: 1000,
							liquidityUsd: 100,
							settled: true,
							winnerTokenId: "t1",
							fills: 5,
							costUsdc: 50,
							valueUsdc: 45,
							netUsdc: -5,
							feesUsdc: 0,
							makerRebateUsdc: 0.25,
							held: [],
							markout60sMeanCents: -1.5,
							markout300sMeanCents: -2.0,
						},
						{
							conditionId: "0x2",
							eventSlug: "e2",
							slug: "s2",
							sport: "nba",
							marketType: "moneyline",
							negRisk: false,
							volumeUsd: 1000,
							liquidityUsd: 100,
							settled: true,
							winnerTokenId: "t2",
							fills: 0,
							costUsdc: 0,
							valueUsdc: 0,
							netUsdc: 0,
							feesUsdc: 0,
							makerRebateUsdc: 0,
							held: [],
							markout60sMeanCents: null,
							markout300sMeanCents: null,
						},
					],
				},
			],
			waves: 1,
			maxWaveBytes: 10,
			convertPeakKb: null,
			replayPeakKb: null,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 10,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 10,
			startedAt: STARTED,
			finishedAt: FINISHED,
		});
		expect(hydrated).toHaveLength(1);
		expect(hydrated?.[0]).toMatchObject({
			spec: "poly-maker-core",
			fillsCount: 10,
			settledMarketsWithFills: 1,
			settledCostUsdc: 50,
			settledNetUsdc: -5,
			edgePct: -10,
			m60: -1.5,
			m300: -2,
			feesUsdc: 0,
			makerRebateUsdc: 0.25,
		});

		const unhydrated = extractCompactArmsSummary({
			runId: RUN_ID,
			status: "done",
			commitSha: null,
			envPrefix: "preview/",
			bootId: "boot1",
			sinceHours: 0,
			config: "core",
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			catalogDetailStatus: "omitted",
			catalogArms: [
				{
					spec: "poly-maker-core",
					hash: "h1",
					fillsCount: 4,
					marketsWithFills: 1,
					settledMarkets: 1,
					totalMarkets: 4,
					settledNetUsdc: 0,
					unsettledMarkets: 3,
					markout60sMeanCents: -0.5,
					markout300sMeanCents: null,
					feesUsdc: 0,
					makerRebateUsdc: 0.1,
				},
			],
			waves: 1,
			maxWaveBytes: 10,
			convertPeakKb: null,
			replayPeakKb: null,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 10,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 10,
			startedAt: STARTED,
			finishedAt: FINISHED,
		});
		expect(unhydrated?.[0]?.settledMarketsWithFills).toBeNull();
		expect(unhydrated?.[0]?.settledCostUsdc).toBeNull();
		expect(unhydrated?.[0]?.edgePct).toBeNull();

		const fallback = extractCompactArmsSummary({
			runId: RUN_ID,
			status: "done",
			commitSha: null,
			envPrefix: "preview/",
			bootId: "boot1",
			sinceHours: 0,
			config: "core",
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			catalogArms: [],
			waves: 1,
			maxWaveBytes: 10,
			convertPeakKb: null,
			replayPeakKb: null,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 10,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [
				"summary-pairing poly-maker-core: both-outcomes markets 5 of 10",
				"summary poly-maker-core: fills 67; markout 60s mean -3.42 c/sh (n 42); 300s mean n/a c/sh (n 0); markets with fills 39; settled 45 net -6.10 USDC; unsettled 54",
			],
			durationSeconds: 10,
			startedAt: STARTED,
			finishedAt: FINISHED,
		});
		expect(fallback).toHaveLength(1);
		expect(fallback?.[0]).toEqual({
			spec: "poly-maker-core",
			fillsCount: 67,
			settledMarkets: 45,
			marketsWithFills: 39,
			settledMarketsWithFills: null,
			settledCostUsdc: null,
			settledNetUsdc: -6.1,
			edgePct: null,
			m60: -3.42,
			m300: null,
			feesUsdc: null,
			makerRebateUsdc: null,
		});

		const best = computeBestMetricsFromArms([
			{
				spec: "zero-fill",
				fillsCount: 0,
				settledMarkets: 1,
				marketsWithFills: 0,
				settledMarketsWithFills: 0,
				settledCostUsdc: 0,
				settledNetUsdc: 99,
				edgePct: null,
				m60: 99,
				m300: null,
				feesUsdc: 0,
				makerRebateUsdc: 0,
			},
			{
				spec: "neg-zero",
				fillsCount: 3,
				settledMarkets: 1,
				marketsWithFills: 1,
				settledMarketsWithFills: 1,
				settledCostUsdc: 5,
				settledNetUsdc: Number.NaN,
				edgePct: null,
				m60: -0,
				m300: null,
				feesUsdc: 0,
				makerRebateUsdc: 0,
			},
		]);
		expect(best.bestSettledNetUsdc).toBeNull();
		expect(Object.is(best.bestM60Cents, 0)).toBe(true);

		// SQL must not leak tier-2 best_* onto a tier-3 row when arms_summary is rejected.
		expect(UPSERT_BACKTEST_RUN_SQL).not.toContain(
			"COALESCE(poly_backtest_runs.best_settled_net_usdc",
		);
		expect(UPSERT_BACKTEST_RUN_SQL).not.toContain(
			"COALESCE(poly_backtest_runs.best_m60_cents",
		);
		// Must cast via ::text::jsonb so postgres.js does not double-stringify JSON.stringify(cappedArms) under OID 3802.
		expect(UPSERT_BACKTEST_RUN_SQL).toContain("$26::text::jsonb");

		// Empty catalogArms with plannerSummary fallback populates armCount and strips split low surrogate.
		const splitHypothesis = `${"🚀".repeat(257)}b`;
		expect(splitHypothesis.slice(-512).charCodeAt(0)).toBeGreaterThanOrEqual(
			0xdc00,
		);
		const fallbackRow = buildBacktestRunRowFromStatus({
			environment: "production",
			status: {
				runId: RUN_ID,
				status: "done",
				phase: "done",
				commitSha: null,
				envPrefix: "preview/",
				bootId: "boot1",
				sinceHours: 24,
				startedAt: STARTED,
				updatedAt: FINISHED,
				errorCode: null,
				message: null,
				hypothesis: splitHypothesis,
				summary: {
					runId: RUN_ID,
					status: "done",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "boot1",
					sinceHours: 0,
					config: "core",
					versus: "",
					heapMb: 2048,
					waveMb: 768,
					catalogArms: [],
					waves: 1,
					maxWaveBytes: 10,
					convertPeakKb: null,
					replayPeakKb: null,
					parityPeakKb: null,
					parityExit: 0,
					parity: null,
					tapeBytes: 10,
					tapeObjects: 1,
					roots: [],
					plannerSummary: [
						"summary poly-maker-core: fills 10; markout 60s mean -1.25 c/sh (n 5); 300s mean n/a c/sh (n 0); markets with fills 4; settled 4 net -2.00 USDC; unsettled 0",
					],
					durationSeconds: 10,
					startedAt: STARTED,
					finishedAt: FINISHED,
				},
				manifest: null,
				logTail: null,
				note: "note",
			},
		});
		expect(fallbackRow.armCount).toBe(1);
		expect(fallbackRow.hypothesis).not.toBeNull();
		expect(
			/[\uD800-\uDFFF]/.test(
				(fallbackRow.hypothesis ?? "").replace(
					/[\uD800-\uDBFF][\uDC00-\uDFFF]/g,
					"",
				),
			),
		).toBe(false);
	});

	it("caps serialized armsSummary <= 6500 UTF-8 bytes with surrogate-safe Unicode slicing", () => {
		const emojiSpec = `arm-${"🚀".repeat(150)}`;
		const arms = Array.from({ length: 20 }, (_, i) => ({
			spec: `${i}-${emojiSpec}`,
			hash: `h${i}`,
			fillsCount: 1,
			marketsWithFills: 1,
			settledMarkets: 1,
			totalMarkets: 1,
			settledNetUsdc: -1,
			unsettledMarkets: 0,
			markout60sMeanCents: -1,
			markout300sMeanCents: -1,
			feesUsdc: 0,
			makerRebateUsdc: 0,
		}));
		const out = extractCompactArmsSummary({
			runId: RUN_ID,
			status: "done",
			commitSha: null,
			envPrefix: "preview/",
			bootId: "boot1",
			sinceHours: 0,
			config: "core",
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			catalogArms: arms,
			waves: 1,
			maxWaveBytes: 10,
			convertPeakKb: null,
			replayPeakKb: null,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 10,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 10,
			startedAt: STARTED,
			finishedAt: FINISHED,
		});
		expect(out).not.toBeNull();
		expect(out?.length).toBeLessThanOrEqual(16);
		expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeLessThanOrEqual(
			6500,
		);
		for (const a of out ?? []) {
			expect(
				/[\uD800-\uDFFF]/.test(
					a.spec.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""),
				),
			).toBe(false);
		}
	});

	it("listPersistedBacktestRuns and getPersistedBacktestRun clamp limit and set statement_timeout", async () => {
		const calls: { text: string; params?: unknown[] }[] = [];
		const sql = {
			begin: async (fn: (tx: unknown) => Promise<unknown>) =>
				fn({
					unsafe: async (text: string, params?: unknown[]) => {
						calls.push({ text, params });
						return text === LIST_PERSISTED_BACKTEST_RUNS_SQL ||
							text === GET_PERSISTED_BACKTEST_RUN_SQL
							? [
									{
										run_id: RUN_ID,
										replay_engine: "catalog",
										status: "done",
										started_at: new Date(STARTED),
										completed_at: new Date(FINISHED),
										updated_at: new Date(FINISHED),
										duration_seconds: 12,
										total_markets: 10,
										settled_markets: 5,
										arm_count: 1,
										error_code: null,
										commit_sha: null,
										manifest_sha256: null,
										patch_sha256: null,
										hypothesis: "test hyp",
										boot_id: "boot1",
										env_prefix: "preview/",
										best_settled_net_usdc: -1.5,
										best_m60_cents: -0.5,
										arms_summary: null,
									},
								]
							: [];
					},
				}),
		} as never;

		const list = await listPersistedBacktestRuns(sql, {
			environment: "production",
			limit: 500,
		});
		expect(list).toHaveLength(1);
		expect(calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(calls[1]?.params).toEqual(["production", 100]);

		const one = await getPersistedBacktestRun(sql, {
			environment: "production",
			runId: RUN_ID,
		});
		expect(one?.hypothesis).toBe("test hyp");
		expect(calls[3]?.params).toEqual(["production", RUN_ID]);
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
