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
			(await LIST(makeBearerReq(`${BASE_URL}?limit=99`, "GET"))).status,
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
});
