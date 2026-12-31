// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly_research_runs` and `backtest-reconciler.job`
 * research reconciliation/retention (`task.1791071447`, NO R2):
 *   - RLS_SERVICE_ONLY: app role cannot read `poly_research_runs` (ENABLE + FORCE, no policy).
 *   - UPSERT_GUARDS: idempotent no-op skip, refuses `done -> running`, pins `completed_at`,
 *     preserves launch `args` via COALESCE when sparse status sends `args: null`, and
 *     `markResearchRunStopped` ignores terminal rows.
 *   - PG_TEXT_AND_JSONB_SAFETY: strips `\u0000` and lone surrogates while keeping emoji pairs.
 *   - SQL_262144_OVERFLOW: compact JSON `<= 262144` B expanding past `262144` B in `jsonb::text`
 *     stores `result_json = NULL`, `result_truncated = true`, appends `OVERFLOW_NOTE` once,
 *     is idempotent on repeat poll, and never wipes an already-stored valid `result_json`.
 *   - CHECK_CONSTRAINTS: all 6 CHECK constraints reject invalid rows with SQLSTATE `23514`.
 *   - PROJECTIONS_AND_FILTERS: SQL `#>` handles string leaves verbatim (`"beta"`, `"42"`),
 *     JSON `null` leaf (`projectedFound: true`), missing path (`projectedFound: false`), and
 *     filtered lists apply predicates before `LIMIT`.
 *   - RECONCILER_AND_RETENTION: boot backfill retries transient failures, `not_found` converts
 *     `running` -> `failed`/`process_lost`, and `pruneResearchRuns` deletes old rows in batches.
 * Side-effects: IO (testcontainers Postgres).
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import { sql as dsql } from "drizzle-orm";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	getPersistedResearchRun,
	listPersistedResearchRuns,
	markResearchRunStopped,
	pruneResearchRuns,
	RESEARCH_RESULT_OVERFLOW_NOTE,
	type ResearchRunRowInput,
	upsertResearchRun,
} from "@/adapters/server/db/research-runs";
import { startBacktestReconcilerJob } from "@/bootstrap/jobs/backtest-reconciler.job";

const ENV = `test-rs-${randomUUID().slice(0, 8)}`;
const T0 = new Date("2026-12-30T10:00:00.000Z");
const T1 = new Date("2026-12-30T10:00:05.000Z");
const T_LATER = new Date("2026-12-30T12:00:00.000Z");

function makeRow(
	over: Partial<ResearchRunRowInput> & { runId: string },
): ResearchRunRowInput {
	return {
		environment: ENV,
		status: "done",
		mode: "inline_script",
		scriptPath: null,
		scriptSha256: "a".repeat(64),
		commitSha: "b".repeat(40),
		label: "int-smoke",
		workItemId: "task.1791071447",
		vertical: "infra_smoke",
		verdict: "PASS",
		args: ["--cycles", "1"],
		startedAt: T0,
		completedAt: T1,
		durationSeconds: 5,
		exitCode: 0,
		peakRssMb: 64,
		errorCode: null,
		message: null,
		resultBytes: 64,
		resultTruncated: false,
		resultJson: { ok: true, nested: { items: ["alpha", "beta"] } },
		summaryJson: { _resultType: "object", ok: true, _summaryTruncated: false },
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

describe("poly_research_runs real-Postgres integration (task.1791071447)", () => {
	let sql: Sql;

	beforeAll(async () => {
		if (!process.env.DATABASE_SERVICE_URL) {
			throw new Error("component PostgreSQL required");
		}
		sql = postgres(process.env.DATABASE_SERVICE_URL, { max: 4 });
	});

	afterAll(async () => {
		await sql?.unsafe("DELETE FROM poly_research_runs WHERE environment = $1", [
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
			 WHERE relname = 'poly_research_runs'`,
		);
		expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
		await upsertResearchRun(sql, makeRow({ runId: randomUUID() }));
		const appRows = await getAppDb().execute(
			dsql`SELECT count(*)::int AS n FROM poly_research_runs WHERE environment = ${ENV}`,
		);
		const rows = Array.isArray(appRows)
			? appRows
			: ((appRows as { rows?: Array<{ n: number }> }).rows ?? []);
		expect(Number((rows[0] as { n: number })?.n ?? -1)).toBe(0);
	});

	it("preserves launch args, pins completed_at, blocks done->running, and handles stop transitions", async () => {
		const runId = randomUUID();
		expect(
			await upsertResearchRun(
				sql,
				makeRow({
					runId,
					status: "running",
					completedAt: null,
					durationSeconds: null,
					exitCode: null,
					peakRssMb: null,
					resultBytes: null,
					resultJson: null,
					summaryJson: null,
					args: ["--seed", "7"],
				}),
			),
		).toBe(1);

		// Sparse terminal status poll passing args: null preserves launch args.
		expect(
			await upsertResearchRun(
				sql,
				makeRow({
					runId,
					status: "done",
					args: null,
					completedAt: T1,
				}),
			),
		).toBe(1);

		// Exact repeat is a no-op under IS DISTINCT FROM.
		expect(
			await upsertResearchRun(
				sql,
				makeRow({ runId, status: "done", args: null, completedAt: T1 }),
			),
		).toBe(0);

		// Later completed_at must not slide pinned completed_at forward.
		expect(
			await upsertResearchRun(
				sql,
				makeRow({ runId, status: "done", args: null, completedAt: T_LATER }),
			),
		).toBe(0);

		// Regressing done -> running is refused.
		expect(
			await upsertResearchRun(
				sql,
				makeRow({ runId, status: "running", completedAt: null }),
			),
		).toBe(0);

		// markResearchRunStopped ignores terminal rows.
		expect(
			await markResearchRunStopped(sql, {
				environment: ENV,
				runId,
				completedAt: T_LATER,
			}),
		).toBe(0);

		const fetched = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId,
			fields: "meta",
		});
		expect(fetched?.status).toBe("done");
		expect(fetched?.args).toEqual(["--seed", "7"]);
		expect(fetched?.completedAt).toBe(T1.toISOString());
		expect(fetched?.resultJson).toBeNull();

		// Running row transitions cleanly to stopped without wiping args.
		const stopId = randomUUID();
		await upsertResearchRun(
			sql,
			makeRow({
				runId: stopId,
				status: "running",
				completedAt: null,
				args: ["--keep"],
				resultJson: null,
				summaryJson: null,
			}),
		);
		expect(
			await markResearchRunStopped(sql, {
				environment: ENV,
				runId: stopId,
				completedAt: T1,
			}),
		).toBe(1);
		const stopped = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: stopId,
			fields: "meta",
		});
		expect(stopped?.status).toBe("stopped");
		expect(stopped?.args).toEqual(["--keep"]);
	});

	it("sanitizes NUL/lone surrogates and handles SQL 262144-byte jsonb::text expansion idempotently", async () => {
		const emojiId = randomUUID();
		expect(
			await upsertResearchRun(
				sql,
				makeRow({
					runId: emojiId,
					label: "lbl\u0000\uD800🚀",
					message: "ok\u0000\uDC00msg",
					args: ["arg\u0000🚀"],
					resultJson: { "k\u0000": "val\uD800🚀" },
					summaryJson: {
						_resultType: "object",
						k: "val\u0000🚀",
						_summaryTruncated: false,
					},
				}),
			),
		).toBe(1);
		const emojiRow = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: emojiId,
		});
		expect(emojiRow?.label).toBe("lbl🚀");
		expect(emojiRow?.message).toBe("okmsg");
		expect(emojiRow?.args).toEqual(["arg🚀"]);
		expect(emojiRow?.resultJson).toEqual({ k: "val🚀" });

		// Compact JSON [1,1,...,1] = 180,001 bytes (< 262,144); Postgres jsonb::text adds spaces = 270,000 bytes (> 262,144).
		const expandingArray = Array.from({ length: 90_000 }, () => 1);
		expect(
			Buffer.byteLength(JSON.stringify(expandingArray), "utf8"),
		).toBeLessThan(262_144);
		const overflowId = randomUUID();
		expect(
			await upsertResearchRun(
				sql,
				makeRow({
					runId: overflowId,
					resultJson: expandingArray,
					resultTruncated: false,
					message: "finished",
				}),
			),
		).toBe(1);
		const overflowRow = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: overflowId,
		});
		expect(overflowRow?.resultJson).toBeNull();
		expect(overflowRow?.resultTruncated).toBe(true);
		expect(overflowRow?.message).toBe(
			`finished; ${RESEARCH_RESULT_OVERFLOW_NOTE}`,
		);

		// Repeating the exact overflow write is a no-op (no duplicate note).
		expect(
			await upsertResearchRun(
				sql,
				makeRow({
					runId: overflowId,
					resultJson: expandingArray,
					resultTruncated: false,
					message: "finished",
				}),
			),
		).toBe(0);

		// Sending an overflowing result onto an already-stored valid row must NOT wipe result_json or flip result_truncated.
		const keepId = randomUUID();
		await upsertResearchRun(
			sql,
			makeRow({
				runId: keepId,
				resultJson: { kept: true },
				resultTruncated: false,
				message: "clean",
			}),
		);
		expect(
			await upsertResearchRun(
				sql,
				makeRow({
					runId: keepId,
					resultJson: expandingArray,
					resultTruncated: false,
					message: "clean",
				}),
			),
		).toBe(0);
		const keptRow = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: keepId,
		});
		expect(keptRow?.resultJson).toEqual({ kept: true });
		expect(keptRow?.resultTruncated).toBe(false);
		expect(keptRow?.message).toBe("clean");
	});

	it("enforces all 6 CHECK constraints with SQLSTATE 23514", async () => {
		const bigJson = JSON.stringify({ data: "x".repeat(263_000) });
		const bigSmall = JSON.stringify({ data: "x".repeat(8_500) });
		const bigArgs = JSON.stringify(["x".repeat(8_500)]);
		const cases: Array<{ label: string; cols: string; vals: string }> = [
			{
				label: "invalid status",
				cols: "status",
				vals: "'pending'",
			},
			{
				label: "invalid mode",
				cols: "status, mode",
				vals: "'done', 'python'",
			},
			{
				label: "duration_seconds NaN",
				cols: "status, duration_seconds",
				vals: "'done', 'NaN'::double precision",
			},
			{
				label: "peak_rss_mb Infinity",
				cols: "status, peak_rss_mb",
				vals: "'done', 'Infinity'::double precision",
			},
			{
				label: "result_bytes negative",
				cols: "status, result_bytes",
				vals: "'done', -1",
			},
			{
				label: "args non-array",
				cols: "status, args",
				vals: "'done', '{}'::jsonb",
			},
			{
				label: "args > 8192 bytes",
				cols: "status, args",
				vals: `'done', '${bigArgs}'::jsonb`,
			},
			{
				label: "result_json > 262144 bytes",
				cols: "status, result_json",
				vals: `'done', '${bigJson}'::jsonb`,
			},
			{
				label: "summary_json non-object",
				cols: "status, summary_json",
				vals: "'done', '[]'::jsonb",
			},
			{
				label: "summary_json > 8192 bytes",
				cols: "status, summary_json",
				vals: `'done', '${bigSmall}'::jsonb`,
			},
		];

		for (const tc of cases) {
			let pgCode: string | undefined;
			try {
				await sql.unsafe(
					`INSERT INTO poly_research_runs (environment, run_id, started_at, ${tc.cols})
					 VALUES ($1, $2, now(), ${tc.vals})`,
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

	it("projects SQL #> paths preserving string leaves and null-leaf distinction, and filters list before LIMIT", async () => {
		const projId = randomUUID();
		await upsertResearchRun(
			sql,
			makeRow({
				runId: projId,
				label: "proj-match",
				workItemId: "task.99990001",
				vertical: "proj_vert",
				verdict: "PASS",
				startedAt: new Date("2026-12-30T11:00:00.000Z"),
				resultJson: {
					nested: {
						items: ["alpha", "beta"],
						empty: null,
						numStr: "42",
					},
				},
			}),
		);
		// Newer non-matching row ensures filter runs before LIMIT 1.
		await upsertResearchRun(
			sql,
			makeRow({
				runId: randomUUID(),
				label: "other",
				workItemId: "task.99990002",
				vertical: "other_vert",
				verdict: "FAIL",
				startedAt: new Date("2026-12-30T13:00:00.000Z"),
			}),
		);

		const beta = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: projId,
			pathSegments: ["nested", "items", "1"],
		});
		expect(beta?.projectedFound).toBe(true);
		expect(beta?.resultJson).toBe("beta");

		const numStr = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: projId,
			pathSegments: ["nested", "numStr"],
		});
		expect(numStr?.projectedFound).toBe(true);
		expect(numStr?.resultJson).toBe("42");
		expect(typeof numStr?.resultJson).toBe("string");

		const nullLeaf = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: projId,
			pathSegments: ["nested", "empty"],
		});
		expect(nullLeaf?.projectedFound).toBe(true);
		expect(nullLeaf?.resultJson).toBeNull();

		const missing = await getPersistedResearchRun(sql, {
			environment: ENV,
			runId: projId,
			pathSegments: ["nested", "missing"],
		});
		expect(missing?.projectedFound).toBe(false);
		expect(missing?.resultJson).toBeNull();

		const filtered = await listPersistedResearchRuns(sql, {
			environment: ENV,
			workItemId: "task.99990001",
			label: "proj-match",
			vertical: "proj_vert",
			verdict: "PASS",
			limit: 1,
		});
		expect(filtered).toHaveLength(1);
		expect(filtered[0]?.runId).toBe(projId);
		expect(filtered[0]?.resultJson).toBeNull();
	});

	it("reconciler backfills with retry, converts 404 running rows to process_lost, and prunes expired rows", async () => {
		const isoEnv = `test-rs-rec-${randomUUID().slice(0, 8)}`;
		const okId = randomUUID();
		const retryId = randomUUID();
		const lostId = randomUUID();
		const oldId = randomUUID();
		let retryAttempts = 0;

		try {
			const stop = startBacktestReconcilerJob({
				sql,
				environment: isoEnv,
				logger: makeNoopLogger(),
				firstDelayMs: 0,
				pollMs: 80,
				capability: () => null,
				researchCapability: () => ({
					startRun: async () => ({
						ok: false,
						status: 503,
						error: "sandbox_unavailable",
						message: "unused",
					}),
					listRuns: async () => ({
						ok: true,
						data: {
							runs: [
								{
									runId: okId,
									status: "done",
									phase: "done",
									mode: "inline_script",
									scriptPath: null,
									scriptSha256: null,
									commitSha: null,
									label: "seed-ok",
									slot: 1,
									startedAt: T0.toISOString(),
									updatedAt: T1.toISOString(),
									durationSeconds: 5,
									exitCode: 0,
									errorCode: null,
								},
								{
									runId: retryId,
									status: "done",
									phase: "done",
									mode: "inline_script",
									scriptPath: null,
									scriptSha256: null,
									commitSha: null,
									label: "seed-retry",
									slot: 2,
									startedAt: T0.toISOString(),
									updatedAt: T1.toISOString(),
									durationSeconds: 5,
									exitCode: 0,
									errorCode: null,
								},
							],
							note: "ok",
						},
					}),
					getRunStatus: async (id) => {
						if (id === retryId) {
							retryAttempts += 1;
							if (retryAttempts === 1) {
								return {
									ok: false,
									status: 502,
									error: "sandbox_request_failed",
									message: "transient",
								};
							}
						}
						if (id === lostId) {
							return {
								ok: false,
								status: 404,
								error: "not_found",
								message: "gone",
							};
						}
						return {
							ok: true,
							data: {
								runId: id,
								status: "done",
								phase: "done",
								mode: "inline_script",
								scriptPath: null,
								scriptSha256: null,
								commitSha: null,
								args: [],
								label: id === okId ? "seed-ok" : "seed-retry",
								slot: 1,
								startedAt: T0.toISOString(),
								updatedAt: T1.toISOString(),
								finishedAt: T1.toISOString(),
								durationSeconds: 5,
								exitCode: 0,
								peakRssMb: 32,
								errorCode: null,
								message: null,
								resultJson: { seeded: true },
								stdoutTail: null,
								stderrTail: null,
								note: "ok",
							},
						};
					},
					stopRun: async () => ({
						ok: false,
						status: 404,
						error: "not_found",
						message: "unused",
					}),
				}),
			});

			for (let i = 0; i < 40; i += 1) {
				const r1 = await getPersistedResearchRun(sql, {
					environment: isoEnv,
					runId: okId,
					fields: "meta",
				});
				const r2 = await getPersistedResearchRun(sql, {
					environment: isoEnv,
					runId: retryId,
					fields: "meta",
				});
				if (r1 && r2) break;
				await new Promise((r) => setTimeout(r, 50));
			}
			stop();

			expect(retryAttempts).toBeGreaterThanOrEqual(2);
			expect(
				(
					await getPersistedResearchRun(sql, {
						environment: isoEnv,
						runId: okId,
						fields: "meta",
					})
				)?.status,
			).toBe("done");
			expect(
				(
					await getPersistedResearchRun(sql, {
						environment: isoEnv,
						runId: retryId,
						fields: "meta",
					})
				)?.status,
			).toBe("done");

			await upsertResearchRun(
				sql,
				makeRow({
					environment: isoEnv,
					runId: lostId,
					status: "running",
					completedAt: null,
					resultJson: null,
					summaryJson: null,
				}),
			);
			const stopLost = startBacktestReconcilerJob({
				sql,
				environment: isoEnv,
				logger: makeNoopLogger(),
				firstDelayMs: 0,
				pollMs: 60_000,
				capability: () => null,
				researchCapability: () => ({
					startRun: async () => ({
						ok: false,
						status: 503,
						error: "sandbox_unavailable",
						message: "unused",
					}),
					listRuns: async () => ({ ok: true, data: { runs: [], note: "ok" } }),
					getRunStatus: async () => ({
						ok: false,
						status: 404,
						error: "not_found",
						message: "missing",
					}),
					stopRun: async () => ({
						ok: false,
						status: 404,
						error: "not_found",
						message: "unused",
					}),
				}),
			});
			let lostRow: Awaited<ReturnType<typeof getPersistedResearchRun>> = null;
			for (let i = 0; i < 40; i += 1) {
				lostRow = await getPersistedResearchRun(sql, {
					environment: isoEnv,
					runId: lostId,
					fields: "meta",
				});
				if (lostRow?.status === "failed") break;
				await new Promise((r) => setTimeout(r, 50));
			}
			stopLost();
			expect(lostRow?.status).toBe("failed");
			expect(lostRow?.errorCode).toBe("process_lost");

			await upsertResearchRun(
				sql,
				makeRow({
					environment: isoEnv,
					runId: oldId,
					status: "running",
					startedAt: new Date("2026-08-01T00:00:00.000Z"),
					completedAt: null,
					resultJson: null,
					summaryJson: null,
				}),
			);
			const pruned = await pruneResearchRuns(
				sql,
				"2026-09-26T00:00:00.000Z",
				500,
			);
			expect(pruned).toBeGreaterThanOrEqual(1);
			expect(
				await getPersistedResearchRun(sql, {
					environment: isoEnv,
					runId: oldId,
					fields: "meta",
				}),
			).toBeNull();
			expect(
				await getPersistedResearchRun(sql, {
					environment: isoEnv,
					runId: lostId,
					fields: "meta",
				}),
			).not.toBeNull();
		} finally {
			await sql.unsafe(
				"DELETE FROM poly_research_runs WHERE environment = $1",
				[isoEnv],
			);
		}
	});
});
