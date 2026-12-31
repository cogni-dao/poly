// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/research-runs`
 * Purpose: Pure unit tests for `poly_research_runs` sanitization, byte caps,
 *   summary extraction, SQL shapes, OID-3802 JSONB pass-through, and fail-soft
 *   recorder wiring in `createSandboxResearchCapability` (`task.1791071447`).
 * Scope: Zero DB/network I/O; fake `postgres.js` client and mocked `ExecdSandboxClient`.
 * Invariants: UNIVERSAL_PG_TEXT_SAFE, POSTGRES_JSONB_TEXT_BOUND, TERMINAL_STATE_GUARD, FAIL_SOFT_RECORDER.
 * Links: app/src/adapters/server/db/research-runs.ts,
 *   app/src/bootstrap/capabilities/sandbox-research.ts
 * @internal
 */

import type { Sql } from "postgres";
import { beforeEach, describe, expect, it, vi } from "vitest";

const execdMock = vi.hoisted(() => ({ runCommand: vi.fn() }));
vi.mock("@cogni/sandbox", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cogni/sandbox")>();
	return {
		...actual,
		ExecdSandboxClient: class {
			runCommand = execdMock.runCommand;
		},
		SandboxRequestError: class SandboxRequestError extends Error {},
	};
});
vi.mock("@/shared/config", () => ({
	getNodeName: () => "poly",
}));

import {
	buildListPersistedResearchRunsQuery,
	buildResearchRunRowFromStart,
	buildResearchRunRowFromStatus,
	capArgsBytes,
	extractCompactResearchSummary,
	GET_PERSISTED_RESEARCH_RUN_FULL_SQL,
	GET_PERSISTED_RESEARCH_RUN_META_SQL,
	GET_PERSISTED_RESEARCH_RUN_PATH_SQL,
	getPersistedResearchRun,
	listPersistedResearchRuns,
	MARK_RESEARCH_RUN_LOST_SQL,
	MARK_RESEARCH_RUN_STOPPED_SQL,
	markResearchRunLost,
	markResearchRunStopped,
	PRUNE_RESEARCH_RUNS_SQL,
	pruneResearchRuns,
	RESEARCH_RESULT_OVERFLOW_NOTE,
	sanitizeJsonForPg,
	stripPgUnsafeChars,
	UPSERT_RESEARCH_RUN_SQL,
	upsertResearchRun,
} from "@/adapters/server/db/research-runs";
import { createSandboxResearchCapability } from "@/bootstrap/capabilities/sandbox-research";
import {
	RESEARCH_LAUNCH_SENTINEL,
	RESEARCH_NOTE,
	RESEARCH_STATUS_SENTINEL,
	RESEARCH_STOP_SENTINEL,
	type ResearchStartInput,
	type ResearchStartResponse,
	type ResearchStatusResponse,
} from "@/features/backtest/research-contract";
import { EVENT_NAMES } from "@/shared/observability";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const T0 = "2026-12-31T01:00:00.000Z";
const T1 = "2026-12-31T01:00:05.000Z";

function makeFakeSql(responder: (query: string, params: unknown[]) => unknown) {
	const calls: Array<{ query: string; params: unknown[] }> = [];
	const tx = {
		unsafe: vi.fn(async (query: string, params: unknown[] = []) => {
			calls.push({ query, params });
			return responder(query, params);
		}),
	};
	const sql = {
		begin: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
	} as unknown as Sql;
	return { sql, calls };
}

function makeStartInput(
	over: Partial<ResearchStartInput> = {},
): ResearchStartInput {
	return {
		inlineScript: "console.log('ok');",
		args: ["--flag", "val"],
		timeoutSeconds: 60,
		heapMb: 512,
		label: "probe",
		workItemId: "task.1791071447",
		vertical: "infra_smoke",
		verdict: "PASS",
		...over,
	};
}

function makeStartResponse(
	over: Partial<ResearchStartResponse> = {},
): ResearchStartResponse {
	return {
		runId: RUN_ID,
		status: "running",
		phase: "bootstrapping",
		mode: "inline_script",
		scriptPath: null,
		scriptSha256: "a".repeat(64),
		commitSha: "b".repeat(40),
		slot: 1,
		label: "probe",
		workItemId: "task.1791071447",
		vertical: "infra_smoke",
		verdict: "PASS",
		startedAt: T0,
		note: RESEARCH_NOTE,
		...over,
	};
}

function makeStatusResponse(
	over: Partial<ResearchStatusResponse> = {},
): ResearchStatusResponse {
	return {
		runId: RUN_ID,
		status: "done",
		phase: "done",
		mode: "inline_script",
		scriptPath: null,
		scriptSha256: "a".repeat(64),
		commitSha: "b".repeat(40),
		args: [],
		label: "probe",
		workItemId: null,
		vertical: null,
		verdict: null,
		slot: 1,
		startedAt: T0,
		updatedAt: T1,
		finishedAt: T1,
		durationSeconds: 5,
		exitCode: 0,
		peakRssMb: 64,
		errorCode: null,
		message: null,
		resultJson: { ok: true },
		resultBytes: 11,
		resultTruncated: false,
		stdoutTail: "hello",
		stderrTail: null,
		note: RESEARCH_NOTE,
		...over,
	};
}

describe("research-runs sanitization & compaction", () => {
	it("strips NUL and lone UTF-16 surrogates while preserving valid surrogate pairs", () => {
		const input = "a\u0000b\uD800c\uDC00d🚀e\uD83Df";
		expect(stripPgUnsafeChars(input)).toBe("abcd🚀ef");
	});

	it("sanitizes JSONB keys/leaves, non-finite numbers, -0, forbidden keys, and depth > 32", () => {
		let deep: Record<string, unknown> = { leaf: "ok" };
		for (let i = 0; i < 40; i += 1) {
			deep = { next: deep };
		}
		const cleaned = sanitizeJsonForPg({
			"bad\u0000key": "hi\uD800!",
			"\u0000__proto__": { polluted: true },
			nan: Number.NaN,
			inf: Number.POSITIVE_INFINITY,
			ninf: Number.NEGATIVE_INFINITY,
			negZero: -0,
			emoji: "🚀",
			["__proto__"]: { evil: true },
			constructor: "nope",
			prototype: "nope",
			deep,
		}) as Record<string, unknown>;

		expect(cleaned.badkey).toBe("hi!");
		expect(cleaned.nan).toBeNull();
		expect(cleaned.inf).toBeNull();
		expect(cleaned.ninf).toBeNull();
		expect(Object.is(cleaned.negZero, 0)).toBe(true);
		expect(cleaned.emoji).toBe("🚀");
		expect(Object.hasOwn(cleaned, "__proto__")).toBe(false);
		expect(Object.hasOwn(cleaned, "constructor")).toBe(false);
		expect(Object.hasOwn(cleaned, "prototype")).toBe(false);

		let cur: unknown = cleaned.deep;
		let levels = 0;
		while (cur && typeof cur === "object" && "next" in cur) {
			cur = (cur as Record<string, unknown>).next;
			levels += 1;
		}
		expect(levels).toBeLessThanOrEqual(32);
		expect(cur).toBeNull();
	});

	it("caps 32 x 256 multi-byte UTF-8 args <= 6000 bytes, scrubs secrets, and strips control chars", () => {
		const raw = [
			"COGNI_NODE_API_KEY=cogni_ag_sk_v1_secretvalue999",
			"bad\n\u0000ctrl\x7f",
			...Array.from({ length: 30 }, () => "中".repeat(256)),
		];
		const capped = capArgsBytes(raw);
		expect(
			Buffer.byteLength(JSON.stringify(capped), "utf8"),
		).toBeLessThanOrEqual(6_000);
		expect(capped[0]).toBe("[REDACTED]");
		expect(capped[1]).toBe("badctrl");
		expect(capped.length).toBeLessThan(32);
	});

	it("compacts object/array/scalar/null/undefined summaries without spoofing reserved keys or overflowing 6000 bytes", () => {
		expect(extractCompactResearchSummary(undefined)).toBeNull();
		expect(extractCompactResearchSummary(null)).toEqual({
			_resultType: "null",
			value: null,
			_summaryTruncated: false,
		});
		expect(extractCompactResearchSummary([1, 2, 3])).toEqual({
			_resultType: "array",
			_length: 3,
			_summaryTruncated: true,
		});
		expect(extractCompactResearchSummary("ok\u0000")).toEqual({
			_resultType: "scalar",
			value: "ok",
			_summaryTruncated: false,
		});

		const wideSummary: Record<string, unknown> = {
			args: "sub-secret",
			stdoutTail: "sub-raw",
			stderrTail: "sub-raw",
			"\nconstructor": "evil",
		};
		for (let i = 0; i < 60; i += 1) {
			wideSummary[`k${i}`] = "v".repeat(120);
		}
		const obj = extractCompactResearchSummary({
			_resultType: "spoofed",
			_topKeys: ["spoof"],
			_summaryTruncated: false,
			"\n__proto__": "evil",
			"\u0000constructor": "evil",
			verdict: "PASS",
			args: "secret",
			stdoutTail: "raw",
			stderrTail: "raw",
			nestedArr: [1, 2],
			summary: wideSummary,
		}) as Record<string, unknown>;

		expect(obj._resultType).toBe("object");
		expect(obj._summaryTruncated).toBe(true);
		expect(Array.isArray(obj._topKeys)).toBe(true);
		expect(obj._topKeys).not.toContain("_resultType");
		expect(obj._topKeys).not.toContain("args");
		expect(obj._topKeys).not.toContain("stdoutTail");
		expect(obj._topKeys).not.toContain("stderrTail");
		expect(obj._topKeys).not.toContain("__proto__");
		expect(obj._topKeys).not.toContain("constructor");
		expect(obj).not.toHaveProperty("args");
		expect(obj).not.toHaveProperty("stdoutTail");
		expect(obj).not.toHaveProperty("stderrTail");
		expect(Object.hasOwn(obj, "__proto__")).toBe(false);
		expect(Object.hasOwn(obj, "constructor")).toBe(false);
		expect(obj.verdict).toBe("PASS");
		expect(Buffer.byteLength(JSON.stringify(obj), "utf8")).toBeLessThanOrEqual(
			6_000,
		);
		const summarySub = obj.summary as Record<string, unknown>;
		expect(Object.keys(summarySub).length).toBeGreaterThan(0);
		expect(summarySub).not.toHaveProperty("args");
		expect(summarySub).not.toHaveProperty("stdoutTail");
		expect(summarySub).not.toHaveProperty("stderrTail");
		expect(Object.hasOwn(summarySub, "constructor")).toBe(false);
		expect(
			Buffer.byteLength(JSON.stringify(summarySub), "utf8"),
		).toBeLessThanOrEqual(3_000);
	});

	it("maps sparse onStatus polls cleanly and validates untrusted resultJson metadata fallback", () => {
		const startRow = buildResearchRunRowFromStart({
			environment: "candidate-a",
			input: makeStartInput(),
			response: makeStartResponse(),
		});
		expect(startRow.args).toEqual(["--flag", "val"]);
		expect(startRow.workItemId).toBe("task.1791071447");

		const sparseRow = buildResearchRunRowFromStatus({
			environment: "candidate-a",
			status: makeStatusResponse({
				args: [],
				resultBytes: 0,
				resultJson: null,
				message: "line1\nline2\u0000\x7f",
			}),
		});
		expect(sparseRow.args).toBeNull();
		expect(sparseRow.resultBytes).toBeNull();
		expect(sparseRow.message).toBe("line1line2");

		const untrustedFallback = buildResearchRunRowFromStatus({
			environment: "candidate-a",
			status: makeStatusResponse({
				workItemId: null,
				vertical: null,
				verdict: null,
				resultJson: {
					workItemId: "invalid id!!",
					vertical: "sports\n\x00",
					verdict: "PASS\r\t",
				},
			}),
		});
		expect(untrustedFallback.workItemId).toBeNull();
		expect(untrustedFallback.vertical).toBe("sports");
		expect(untrustedFallback.verdict).toBe("PASS");
	});
});

describe("research-runs SQL contracts & OID-3802 decoding", () => {
	it("enforces SET LOCAL timeout, CTE jsonb caps, scalar overflow subquery, OVERFLOW_NOTE dedup, and ctid prune", async () => {
		expect(UPSERT_RESEARCH_RUN_SQL).toContain("$12::text::jsonb");
		expect(UPSERT_RESEARCH_RUN_SQL).toContain("$22::text::jsonb");
		expect(UPSERT_RESEARCH_RUN_SQL).toContain("$23::text::jsonb");
		expect(UPSERT_RESEARCH_RUN_SQL).toContain(
			"(SELECT result_db_overflow FROM incoming)",
		);
		expect(UPSERT_RESEARCH_RUN_SQL).toContain(RESEARCH_RESULT_OVERFLOW_NOTE);
		expect(UPSERT_RESEARCH_RUN_SQL).toContain("COALESCE($19::text");
		expect(UPSERT_RESEARCH_RUN_SQL).toContain("IS DISTINCT FROM");
		expect(PRUNE_RESEARCH_RUNS_SQL).toContain("ctid IN");
		expect(GET_PERSISTED_RESEARCH_RUN_PATH_SQL).toContain(
			"result_json #> $3::text[] AS projected_json",
		);
		expect(GET_PERSISTED_RESEARCH_RUN_PATH_SQL).toContain("projected_found");
		expect(GET_PERSISTED_RESEARCH_RUN_META_SQL).not.toContain("result_json");
		expect(GET_PERSISTED_RESEARCH_RUN_FULL_SQL).toContain("result_json");

		const listQuery = buildListPersistedResearchRunsQuery({
			environment: "candidate-a",
			workItemId: "task.1791071447",
			label: "lbl\u0000",
			verdict: "PASS",
			vertical: "infra",
			limit: 500,
		});
		expect(listQuery.text).not.toContain("result_json");
		expect(listQuery.text).toContain("work_item_id = $2::text");
		expect(listQuery.text).toContain("label = $3::text");
		expect(listQuery.text).toContain("verdict = $4::text");
		expect(listQuery.text).toContain("vertical = $5::text");
		expect(listQuery.text).toContain("LIMIT $6::integer");
		expect(listQuery.params).toEqual([
			"candidate-a",
			"task.1791071447",
			"lbl",
			"PASS",
			"infra",
			100,
		]);

		const { sql, calls } = makeFakeSql((q) => {
			if (q.includes("UPDATE poly_research_runs")) return { count: 1 };
			if (q.includes("DELETE FROM poly_research_runs")) return { count: 2 };
			if (q.includes("projected_json")) {
				return [
					{
						run_id: RUN_ID,
						status: "done",
						mode: "inline_script",
						args: ["--a"],
						started_at: new Date(T0),
						updated_at: new Date(T1),
						completed_at: new Date(T1),
						summary_json: { _resultType: "object", _summaryTruncated: false },
						projected_json: "beta",
						projected_found: true,
					},
				];
			}
			return { count: 1 };
		});

		await upsertResearchRun(
			sql,
			buildResearchRunRowFromStart({
				environment: "candidate-a",
				input: makeStartInput(),
				response: makeStartResponse(),
			}),
		);
		await markResearchRunStopped(sql, {
			environment: "candidate-a",
			runId: RUN_ID,
		});
		await markResearchRunLost(sql, {
			environment: "candidate-a",
			runId: RUN_ID,
		});
		expect(await pruneResearchRuns(sql, T0, 9999)).toBe(2);
		expect(
			await listPersistedResearchRuns(sql, { environment: "candidate-a" }),
		).toEqual([]);

		// String leaves decoded by postgres.js (OID 3802) must NOT be double-parsed.
		const strLeaf = await getPersistedResearchRun(sql, {
			environment: "candidate-a",
			runId: RUN_ID,
			pathSegments: ["nested", "items", "1"],
		});
		expect(strLeaf?.resultJson).toBe("beta");
		expect(strLeaf?.projectedFound).toBe(true);

		const { sql: numSql } = makeFakeSql(() => [
			{
				run_id: RUN_ID,
				status: "done",
				started_at: new Date(T0),
				updated_at: new Date(T1),
				projected_json: "42",
				projected_found: true,
			},
		]);
		const numStrLeaf = await getPersistedResearchRun(numSql, {
			environment: "candidate-a",
			runId: RUN_ID,
			pathSegments: ["nested", "numStr"],
		});
		expect(numStrLeaf?.resultJson).toBe("42");
		expect(typeof numStrLeaf?.resultJson).toBe("string");

		const timeouts = calls.filter((c) =>
			c.query.includes("SET LOCAL statement_timeout = '2s'"),
		);
		expect(timeouts).toHaveLength(6);
		expect(calls.some((c) => c.query === MARK_RESEARCH_RUN_STOPPED_SQL)).toBe(
			true,
		);
		expect(calls.some((c) => c.query === MARK_RESEARCH_RUN_LOST_SQL)).toBe(
			true,
		);
		expect(
			calls.find((c) => c.query === PRUNE_RESEARCH_RUNS_SQL)?.params,
		).toEqual([T0, 500]);
	});
});

describe("createSandboxResearchCapability fail-soft recorder", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("invokes onStart, onStatus (skipped when includeResult=false), dead-PID process_lost, and onStop; logs persist failures without throwing", async () => {
		const warn = vi.fn();
		const info = vi.fn();
		const onStart = vi.fn().mockRejectedValueOnce(new Error("db_down"));
		const onStatus = vi.fn().mockResolvedValue(undefined);
		const onStop = vi
			.fn()
			.mockRejectedValueOnce(
				Object.assign(new Error("conn_lost"), { code: "57P01" }),
			);

		const cap = createSandboxResearchCapability(
			{
				SANDBOX_EXECD_TOKEN: "a".repeat(64),
				APP_BASE_URL: "https://poly-test.cognidao.org",
			} as never,
			{
				newRunId: () => RUN_ID,
				logger: {
					info,
					warn,
					error: vi.fn(),
					debug: vi.fn(),
					child: vi.fn(),
				} as never,
				recorder: { onStart, onStatus, onStop },
			},
		);
		expect(cap).not.toBeNull();
		if (!cap) return;

		execdMock.runCommand.mockResolvedValueOnce({
			exitCode: 0,
			output: `${RESEARCH_LAUNCH_SENTINEL}${JSON.stringify({
				outcome: "started",
				runId: RUN_ID,
				pid: 1234,
				slot: 1,
				startedAt: T0,
			})}`,
		});
		const started = await cap.startRun(makeStartInput());
		expect(started.ok).toBe(true);
		await Promise.resolve();
		expect(onStart).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
				runId: RUN_ID,
			}),
			EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
		);

		// includeResult: false skips recorder.onStatus even on terminal status
		execdMock.runCommand.mockResolvedValueOnce({
			exitCode: 0,
			output: `${RESEARCH_STATUS_SENTINEL}${JSON.stringify({
				outcome: "found",
				alive: false,
				status: { runId: RUN_ID, status: "done", phase: "done", slot: 1 },
				summary: null,
			})}`,
		});
		const metaRes = await cap.getRunStatus(RUN_ID, { includeResult: false });
		expect(metaRes.ok).toBe(true);
		expect(onStatus).not.toHaveBeenCalled();

		// dead PID while running -> failed / process_lost -> recorded
		execdMock.runCommand.mockResolvedValueOnce({
			exitCode: 0,
			output: `${RESEARCH_STATUS_SENTINEL}${JSON.stringify({
				outcome: "found",
				alive: false,
				status: {
					runId: RUN_ID,
					status: "running",
					phase: "executing",
					slot: 1,
				},
				summary: null,
			})}`,
		});
		const deadRes = await cap.getRunStatus(RUN_ID);
		expect(deadRes.ok).toBe(true);
		if (deadRes.ok) {
			expect(deadRes.data.status).toBe("failed");
			expect(deadRes.data.errorCode).toBe("process_lost");
		}
		expect(onStatus).toHaveBeenCalledTimes(1);

		// stopRun -> outcome stopped invokes onStop and survives rejection
		execdMock.runCommand.mockResolvedValueOnce({
			exitCode: 0,
			output: `${RESEARCH_STOP_SENTINEL}${JSON.stringify({
				outcome: "stopped",
				runId: RUN_ID,
			})}`,
		});
		const stopRes = await cap.stopRun(RUN_ID);
		expect(stopRes.ok).toBe(true);
		await Promise.resolve();
		expect(onStop).toHaveBeenCalledWith({ runId: RUN_ID });
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
				runId: RUN_ID,
				error_code: "57P01",
			}),
			EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
		);
	});
});
