// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/poly/backtest-research.route`
 * Purpose: Handler-level authz and contract tests for `/api/v1/poly/backtest/research`,
 *   `/[runId]`, and `/[runId]/stop` (`task.1791071425`).
 * Scope: Real route handlers and real `requireBacktestAccess`; session, container,
 *   and capability calls are faked.
 * Invariants: GRANT_OR_ADMIN_GATED, COOKIE_WRITES_ARE_SAME_ORIGIN, STRICT_RUN_ID, FAIL_CLOSED.
 * Links: app/src/app/api/v1/poly/backtest/research/route.ts
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
	user: vi.fn(),
	adminCheck: vi.fn(),
	authorizeRoute: vi.fn(),
	startRun: vi.fn(),
	getRunStatus: vi.fn(),
	listRuns: vi.fn(),
	stopRun: vi.fn(),
	listPersisted: vi.fn(),
	getPersisted: vi.fn(),
	hasCap: true,
	info: vi.fn(),
	warn: vi.fn(),
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: () => io.user(),
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		agentAuthority: {
			adminCheck: io.adminCheck,
			authorizeRoute: io.authorizeRoute,
		},
		log: { info: io.info, warn: io.warn },
	}),
}));
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_cfg: unknown,
			handler: (
				ctx: unknown,
				req: Request,
				user?: unknown,
				routeContext?: unknown,
			) => Promise<Response>,
		) =>
		(req: Request, routeContext?: unknown) =>
			handler(
				{ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } },
				req,
				undefined,
				routeContext,
			),
}));
vi.mock("@/bootstrap/backtest-runtime", () => ({
	getSharedSandboxResearchCapability: () =>
		io.hasCap
			? {
					startRun: io.startRun,
					getRunStatus: io.getRunStatus,
					listRuns: io.listRuns,
					stopRun: io.stopRun,
				}
			: null,
	listPersistedResearchRunsForEnv: (filters: unknown) =>
		io.listPersisted(filters),
	getPersistedResearchRunForEnv: (runId: string, opts?: unknown) =>
		io.getPersisted(runId, opts),
}));

import { GET as STATUS } from "@/app/api/v1/poly/backtest/research/[runId]/route";
import { POST as STOP } from "@/app/api/v1/poly/backtest/research/[runId]/stop/route";
import {
	GET as LIST,
	POST as START,
} from "@/app/api/v1/poly/backtest/research/route";
import { RESEARCH_NOTE } from "@/features/backtest/research-contract";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const BASE_URL = "https://poly.cognidao.org/api/v1/poly/backtest/research";

function makeBearerReq(
	url: string,
	method: "GET" | "POST",
	body?: string,
	extraHeaders: Record<string, string> = {},
) {
	return new Request(url, {
		method,
		headers: {
			authorization: "Bearer cogni_ag_sk_v1_testkey",
			...(body !== undefined ? { "content-type": "application/json" } : {}),
			...extraHeaders,
		},
		...(body !== undefined ? { body } : {}),
	});
}

describe("poly backtest research routes", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		io.hasCap = true;
		io.user.mockResolvedValue({ id: "agent-1" });
		io.adminCheck.mockResolvedValue("denied");
		io.authorizeRoute.mockResolvedValue({
			decision: "allow",
			basis: "node_role",
		});
		io.listPersisted.mockResolvedValue([]);
		io.getPersisted.mockResolvedValue(null);
	});

	it("enforces 401/403/503 authz, cookie CSRF same-origin, and missing sandbox capability", async () => {
		io.user.mockResolvedValueOnce(null);
		expect((await START(makeBearerReq(BASE_URL, "POST", "{}"))).status).toBe(
			401,
		);

		io.authorizeRoute.mockResolvedValueOnce({
			decision: "deny",
			code: "policy_denied",
			reason: "missing_grant",
		});
		expect((await START(makeBearerReq(BASE_URL, "POST", "{}"))).status).toBe(
			403,
		);

		io.authorizeRoute.mockResolvedValueOnce({
			decision: "deny",
			code: "authz_unavailable",
			reason: "db_down",
		});
		expect((await START(makeBearerReq(BASE_URL, "POST", "{}"))).status).toBe(
			503,
		);

		// Cross-origin cookie POST refused with 403
		const csrfReq = new Request(BASE_URL, {
			method: "POST",
			headers: {
				origin: "https://evil.example.com",
				host: "poly.cognidao.org",
				"content-type": "application/json",
			},
			body: JSON.stringify({ inlineScript: "console.log(1);" }),
		});
		expect((await START(csrfReq)).status).toBe(403);

		io.hasCap = false;
		expect(
			(
				await START(
					makeBearerReq(
						BASE_URL,
						"POST",
						JSON.stringify({ inlineScript: "console.log(1);" }),
					),
				)
			).status,
		).toBe(503);
	});

	it("validates POST input (400), starts run (202), and maps busy slots (409) and low headroom (503)", async () => {
		expect(
			(await START(makeBearerReq(BASE_URL, "POST", "{bad-json"))).status,
		).toBe(400);
		expect(
			(
				await START(
					makeBearerReq(
						BASE_URL,
						"POST",
						JSON.stringify({ inlineScript: "x".repeat(130 * 1024) }),
					),
				)
			).status,
		).toBe(400);
		expect(
			(
				await START(
					makeBearerReq(
						BASE_URL,
						"POST",
						JSON.stringify({ scriptPath: "../etc/passwd" }),
					),
				)
			).status,
		).toBe(400);

		io.startRun.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "running",
				phase: "bootstrapping",
				mode: "inline_script",
				scriptPath: null,
				scriptSha256: "a".repeat(64),
				commitSha: null,
				slot: 1,
				label: "smoke",
				startedAt: "2026-12-29T19:00:00Z",
				note: RESEARCH_NOTE,
			},
		});
		const startedRes = await START(
			makeBearerReq(
				BASE_URL,
				"POST",
				JSON.stringify({ inlineScript: "console.log(1);", label: "smoke" }),
			),
		);
		expect(startedRes.status).toBe(202);
		expect(await startedRes.json()).toMatchObject({ runId: RUN_ID, slot: 1 });
		expect(io.authorizeRoute).toHaveBeenCalledWith({
			toolId: "poly.backtest_run",
			routeId: "poly.backtest.research.start",
			userId: "agent-1",
			via: "bearer",
		});

		io.startRun.mockResolvedValueOnce({
			ok: false,
			status: 409,
			error: "research_slots_busy",
			message: "all research slots are busy",
		});
		expect(
			(
				await START(
					makeBearerReq(
						BASE_URL,
						"POST",
						JSON.stringify({ inlineScript: "console.log(1);" }),
					),
				)
			).status,
		).toBe(409);

		io.startRun.mockResolvedValueOnce({
			ok: false,
			status: 503,
			error: "insufficient_memory_headroom",
			message: "free 512 MiB < required 2048 MiB",
		});
		expect(
			(
				await START(
					makeBearerReq(
						BASE_URL,
						"POST",
						JSON.stringify({ inlineScript: "console.log(1);" }),
					),
				)
			).status,
		).toBe(503);
	});

	it("handles LIST, STATUS (including 400 bad UUID, 400 bad include, 404), and idempotent STOP", async () => {
		expect(
			(await LIST(makeBearerReq(`${BASE_URL}?limit=101`, "GET"))).status,
		).toBe(400);

		io.listRuns.mockResolvedValueOnce({
			ok: true,
			data: { runs: [], note: RESEARCH_NOTE },
		});
		expect(
			(await LIST(makeBearerReq(`${BASE_URL}?limit=5`, "GET"))).status,
		).toBe(200);

		expect(
			(
				await STATUS(makeBearerReq(`${BASE_URL}/not-a-uuid`, "GET"), {
					params: Promise.resolve({ runId: "not-a-uuid" }),
				})
			).status,
		).toBe(400);

		expect(
			(
				await STATUS(
					makeBearerReq(`${BASE_URL}/${RUN_ID}?include=secrets`, "GET"),
					{ params: Promise.resolve({ runId: RUN_ID }) },
				)
			).status,
		).toBe(400);

		io.getRunStatus.mockResolvedValueOnce({
			ok: false,
			status: 404,
			error: "not_found",
			message: "research run not found",
		});
		expect(
			(
				await STATUS(makeBearerReq(`${BASE_URL}/${RUN_ID}`, "GET"), {
					params: Promise.resolve({ runId: RUN_ID }),
				})
			).status,
		).toBe(404);

		io.getRunStatus.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "done",
				phase: "done",
				mode: "inline_script",
				scriptPath: null,
				scriptSha256: "a".repeat(64),
				commitSha: "b".repeat(40),
				args: [],
				label: null,
				slot: 2,
				startedAt: "2026-12-29T19:00:00Z",
				updatedAt: "2026-12-29T19:00:05Z",
				finishedAt: "2026-12-29T19:00:05Z",
				durationSeconds: 5,
				exitCode: 0,
				peakRssMb: 64,
				errorCode: null,
				message: null,
				resultJson: { ok: true },
				resultBytes: 11,
				resultTruncated: false,
				stdoutTail: "done\n",
				stderrTail: null,
				outputFull: "done\n",
				note: RESEARCH_NOTE,
			},
		});
		const stRes = await STATUS(
			makeBearerReq(`${BASE_URL}/${RUN_ID}?include=output`, "GET"),
			{ params: Promise.resolve({ runId: RUN_ID }) },
		);
		expect(stRes.status).toBe(200);
		expect(await stRes.json()).toMatchObject({
			resultJson: { ok: true },
			resultBytes: 11,
			resultTruncated: false,
		});
		expect(io.getRunStatus).toHaveBeenCalledWith(RUN_ID, {
			includeOutput: true,
		});

		io.getRunStatus.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "done",
				phase: "done",
				mode: "inline_script",
				scriptPath: null,
				scriptSha256: "a".repeat(64),
				commitSha: "b".repeat(40),
				args: [],
				label: null,
				slot: 2,
				startedAt: "2026-12-29T19:00:00Z",
				updatedAt: "2026-12-29T19:00:05Z",
				finishedAt: "2026-12-29T19:00:05Z",
				durationSeconds: 5,
				exitCode: 0,
				peakRssMb: 64,
				errorCode: null,
				message: "result.json (280000 bytes) exceeds 262144-byte cap",
				resultJson: null,
				resultBytes: 280_000,
				resultTruncated: true,
				stdoutTail: "done\n",
				stderrTail: null,
				note: RESEARCH_NOTE,
			},
		});
		const truncRes = await STATUS(
			makeBearerReq(`${BASE_URL}/${RUN_ID}`, "GET"),
			{ params: Promise.resolve({ runId: RUN_ID }) },
		);
		expect(truncRes.status).toBe(200);
		expect(await truncRes.json()).toMatchObject({
			resultJson: null,
			resultBytes: 280_000,
			resultTruncated: true,
		});

		io.stopRun.mockResolvedValueOnce({
			ok: true,
			data: { runId: RUN_ID, status: "done", stopped: false },
		});
		const stopRes = await STOP(
			makeBearerReq(`${BASE_URL}/${RUN_ID}/stop`, "POST"),
			{ params: Promise.resolve({ runId: RUN_ID }) },
		);
		expect(stopRes.status).toBe(200);
		expect(await stopRes.json()).toEqual({
			runId: RUN_ID,
			status: "done",
			stopped: false,
		});
	});

	it("merges live sandbox list(50) with persisted rows, enriches before filtering, sorts numerically, and fails soft on DB errors", async () => {
		const liveId = "11111111-2222-4333-8444-555555555501";
		const evictedId = "11111111-2222-4333-8444-555555555502";
		io.listRuns.mockResolvedValueOnce({
			ok: true,
			data: {
				runs: [
					{
						runId: liveId,
						status: "done",
						phase: "done",
						mode: "inline_script",
						scriptPath: null,
						scriptSha256: "a".repeat(64),
						commitSha: null,
						label: null,
						workItemId: null,
						vertical: null,
						verdict: null,
						slot: 1,
						startedAt: "2026-12-31T01:00:00Z",
						updatedAt: "2026-12-31T01:00:05Z",
						durationSeconds: 5,
						exitCode: 0,
						errorCode: null,
					},
				],
				note: RESEARCH_NOTE,
			},
		});
		io.listPersisted.mockResolvedValueOnce([
			{
				runId: liveId,
				status: "done",
				mode: "inline_script",
				scriptPath: null,
				scriptSha256: "a".repeat(64),
				commitSha: null,
				label: "enriched",
				workItemId: "task.1791071447",
				vertical: "infra",
				verdict: "PASS",
				args: [],
				startedAt: "2026-12-31T01:00:00.000Z",
				completedAt: "2026-12-31T01:00:05.000Z",
				updatedAt: "2026-12-31T01:00:05.000Z",
				durationSeconds: 5,
				exitCode: 0,
				peakRssMb: 64,
				errorCode: null,
				message: null,
				resultBytes: 12,
				resultTruncated: false,
				resultJson: null,
				summaryJson: { _resultType: "object", verdict: "PASS" },
			},
			{
				runId: evictedId,
				status: "done",
				mode: "inline_script",
				scriptPath: null,
				scriptSha256: "b".repeat(64),
				commitSha: null,
				label: "evicted",
				workItemId: "task.1791071447",
				vertical: "infra",
				verdict: "PASS",
				args: [],
				startedAt: "2026-12-31T02:00:00.000Z",
				completedAt: "2026-12-31T02:00:04.000Z",
				updatedAt: "2026-12-31T02:00:04.000Z",
				durationSeconds: 4,
				exitCode: 0,
				peakRssMb: 32,
				errorCode: null,
				message: null,
				resultBytes: 99,
				resultTruncated: false,
				resultJson: null,
				summaryJson: { _resultType: "object", verdict: "PASS" },
			},
		]);

		const res = await LIST(
			makeBearerReq(`${BASE_URL}?workItemId=task.1791071447&limit=10`, "GET"),
		);
		expect(res.status).toBe(200);
		expect(io.listRuns).toHaveBeenCalledWith(50);
		const body = (await res.json()) as { runs: Array<Record<string, unknown>> };
		expect(body.runs.map((r) => r.runId)).toEqual([evictedId, liveId]);
		expect(body.runs[0]).toMatchObject({
			persistedOnly: true,
			phase: "evicted_persisted",
			slot: null,
		});
		expect(body.runs[1]).toMatchObject({
			persistedOnly: false,
			workItemId: "task.1791071447",
			label: "enriched",
		});

		io.listRuns.mockResolvedValueOnce({
			ok: true,
			data: { runs: [], note: RESEARCH_NOTE },
		});
		io.listPersisted.mockRejectedValueOnce(new Error("db_down"));
		const failSoftRes = await LIST(makeBearerReq(`${BASE_URL}?limit=5`, "GET"));
		expect(failSoftRes.status).toBe(200);
	});

	it("serves evicted fallback on not_found and result_pruned, live meta/path projections, and 400 mutual-exclusion refusals", async () => {
		const evictedRow = {
			runId: RUN_ID,
			status: "done",
			mode: "inline_script",
			scriptPath: null,
			scriptSha256: "a".repeat(64),
			commitSha: "b".repeat(40),
			label: "smoke",
			workItemId: "task.1791071447",
			vertical: "infra_smoke",
			verdict: "PASS",
			args: ["--x"],
			startedAt: "2026-12-31T01:00:00.000Z",
			completedAt: "2026-12-31T01:00:05.000Z",
			updatedAt: "2026-12-31T01:00:05.000Z",
			durationSeconds: 5,
			exitCode: 0,
			peakRssMb: 48,
			errorCode: null,
			message: null,
			resultBytes: 42,
			resultTruncated: false,
			resultJson: "beta",
			summaryJson: { _resultType: "object", _summaryTruncated: false },
			projectedFound: true,
		};

		for (const sandboxErr of ["not_found", "result_pruned"] as const) {
			io.getRunStatus.mockResolvedValueOnce({
				ok: false,
				status: 404,
				error: sandboxErr,
				message: sandboxErr,
			});
			io.getPersisted.mockResolvedValueOnce(evictedRow);
			const res = await STATUS(
				makeBearerReq(`${BASE_URL}/${RUN_ID}?path=nested.items.1`, "GET"),
				{ params: Promise.resolve({ runId: RUN_ID }) },
			);
			expect(res.status, sandboxErr).toBe(200);
			expect(await res.json()).toMatchObject({
				persistedOnly: true,
				phase: "evicted_persisted",
				resultJson: "beta",
				projectedPath: "nested.items.1",
				projectedFound: true,
				stdoutTail: null,
				stderrTail: null,
			});
		}

		// Evicted with ?include=output -> null tails and null outputFull
		io.getRunStatus.mockResolvedValueOnce({
			ok: false,
			status: 404,
			error: "not_found",
			message: "gone",
		});
		io.getPersisted.mockResolvedValueOnce({
			...evictedRow,
			resultJson: { ok: true },
		});
		const outRes = await STATUS(
			makeBearerReq(`${BASE_URL}/${RUN_ID}?include=output`, "GET"),
			{ params: Promise.resolve({ runId: RUN_ID }) },
		);
		expect(outRes.status).toBe(200);
		expect(await outRes.json()).toMatchObject({
			persistedOnly: true,
			stdoutTail: null,
			stderrTail: null,
			outputFull: null,
		});

		// DB outage degrades evicted fallback to sandbox 404
		io.getRunStatus.mockResolvedValueOnce({
			ok: false,
			status: 404,
			error: "not_found",
			message: "gone",
		});
		io.getPersisted.mockRejectedValueOnce(new Error("db_down"));
		expect(
			(
				await STATUS(makeBearerReq(`${BASE_URL}/${RUN_ID}`, "GET"), {
					params: Promise.resolve({ runId: RUN_ID }),
				})
			).status,
		).toBe(404);

		// Live ?fields=meta skips result transfer and overlays DB summaryJson
		io.getRunStatus.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "done",
				phase: "done",
				mode: "inline_script",
				scriptPath: null,
				scriptSha256: "a".repeat(64),
				commitSha: null,
				args: [],
				label: null,
				slot: 1,
				startedAt: "2026-12-31T01:00:00Z",
				updatedAt: "2026-12-31T01:00:05Z",
				finishedAt: "2026-12-31T01:00:05Z",
				durationSeconds: 5,
				exitCode: 0,
				peakRssMb: 64,
				errorCode: null,
				message: null,
				resultJson: null,
				resultBytes: 42,
				resultTruncated: false,
				stdoutTail: null,
				stderrTail: null,
				note: RESEARCH_NOTE,
			},
		});
		io.getPersisted.mockResolvedValueOnce({ ...evictedRow, resultJson: null });
		const liveMeta = await STATUS(
			makeBearerReq(`${BASE_URL}/${RUN_ID}?fields=meta`, "GET"),
			{ params: Promise.resolve({ runId: RUN_ID }) },
		);
		expect(liveMeta.status).toBe(200);
		expect(io.getRunStatus).toHaveBeenLastCalledWith(RUN_ID, {
			includeOutput: false,
			includeResult: false,
		});
		expect(await liveMeta.json()).toMatchObject({
			persistedOnly: false,
			resultJson: null,
			summaryJson: evictedRow.summaryJson,
		});

		// Live ?path= projects leaf in-memory
		io.getRunStatus.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "done",
				phase: "done",
				mode: "inline_script",
				scriptPath: null,
				scriptSha256: "a".repeat(64),
				commitSha: null,
				args: [],
				label: null,
				slot: 1,
				startedAt: "2026-12-31T01:00:00Z",
				updatedAt: "2026-12-31T01:00:05Z",
				finishedAt: "2026-12-31T01:00:05Z",
				durationSeconds: 5,
				exitCode: 0,
				peakRssMb: 64,
				errorCode: null,
				message: null,
				resultJson: { nested: { items: ["alpha", "beta"] } },
				resultBytes: 36,
				resultTruncated: false,
				stdoutTail: null,
				stderrTail: null,
				note: RESEARCH_NOTE,
			},
		});
		const livePath = await STATUS(
			makeBearerReq(`${BASE_URL}/${RUN_ID}?path=nested.items.1`, "GET"),
			{ params: Promise.resolve({ runId: RUN_ID }) },
		);
		expect(livePath.status).toBe(200);
		expect(await livePath.json()).toMatchObject({
			persistedOnly: false,
			resultJson: "beta",
			projectedPath: "nested.items.1",
			projectedFound: true,
		});

		for (const qs of [
			"fields=meta&path=a",
			"fields=meta&include=output",
			"path=a&include=output",
			"path=__proto__",
			"path=items.-1",
		]) {
			expect(
				(
					await STATUS(makeBearerReq(`${BASE_URL}/${RUN_ID}?${qs}`, "GET"), {
						params: Promise.resolve({ runId: RUN_ID }),
					})
				).status,
				qs,
			).toBe(400);
		}
	});
});
