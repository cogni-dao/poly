// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/poly/backtest.route`
 * Purpose: Handler-level authz and contract tests for POST /api/v1/poly/backtest
 *   and GET /api/v1/poly/backtest/[runId].
 * Scope: Real route handlers and real `requireBacktestAccess`; session, container,
 *   env, and capability calls are faked.
 * Invariants: GRANT_OR_ADMIN_GATED, REVOCATION_IMMEDIATE, COOKIE_WRITES_ARE_SAME_ORIGIN, STRICT_RUN_ID, FAIL_CLOSED.
 * Links: app/src/app/api/v1/poly/backtest/_auth.ts, app/src/app/api/v1/poly/backtest/route.ts, app/src/app/api/v1/poly/backtest/[runId]/route.ts
 * @internal
 */

import {
	CredentialRateLimitedError,
	CredentialStoreUnavailableError,
	V1SupersededError,
} from "@cogni/agent-grants/credentials";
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
	routeWarn: vi.fn(),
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
				{ log: { error: vi.fn(), info: vi.fn(), warn: io.routeWarn } },
				req,
				undefined,
				routeContext,
			),
}));
vi.mock("@/bootstrap/backtest-runtime", () => ({
	getSharedSandboxBacktestCapability: () =>
		io.hasCap
			? {
					startRun: io.startRun,
					getRunStatus: io.getRunStatus,
					listRuns: io.listRuns,
					stopRun: io.stopRun,
				}
			: null,
	listPersistedBacktestRunsForEnv: (limit: number) => io.listPersisted(limit),
	getPersistedBacktestRunForEnv: (runId: string) => io.getPersisted(runId),
}));
vi.mock("@/shared/env/server-env", () => ({
	serverEnv: () => ({
		SANDBOX_EXECD_TOKEN: "a".repeat(64),
		APP_BASE_URL: "https://poly-test.cognidao.org",
	}),
}));

import { GET } from "@/app/api/v1/poly/backtest/[runId]/route";
import { POST as STOP } from "@/app/api/v1/poly/backtest/[runId]/stop/route";
import { GET as LIST, POST } from "@/app/api/v1/poly/backtest/route";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const postUrl = "http://0.0.0.0:3000/api/v1/poly/backtest";

function makePost(body: string, headers: Record<string, string> = {}) {
	return new Request(postUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer cogni_ag_sk_v1_adminkey",
			...headers,
		},
		body,
	});
}

describe("POST /api/v1/poly/backtest", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		io.hasCap = true;
		io.user.mockResolvedValue({ id: "user-admin" });
		io.adminCheck.mockResolvedValue("allow");
		io.authorizeRoute.mockResolvedValue({
			decision: "deny",
			code: "policy_denied",
			reason: "missing_grant",
		});
		io.listPersisted.mockResolvedValue([]);
		io.getPersisted.mockResolvedValue(null);
	});

	it("rejects unauthenticated requests with 401, non-admin with 403, and unconfigured sandbox with 503", async () => {
		io.user.mockResolvedValueOnce(null);
		expect((await POST(makePost("{}"))).status).toBe(401);
		expect(io.startRun).not.toHaveBeenCalled();

		io.adminCheck.mockResolvedValueOnce("denied");
		expect((await POST(makePost("{}"))).status).toBe(403);
		expect(io.startRun).not.toHaveBeenCalled();

		io.hasCap = false;
		expect((await POST(makePost("{}"))).status).toBe(503);
		io.hasCap = true;
	});

	it("maps credential errors (401 v1_superseded, 429 rate_limited, 503 authz_unavailable) and logs invalid v2 denial", async () => {
		io.user.mockRejectedValueOnce(new V1SupersededError("agent-bt"));
		const superseded = await POST(makePost("{}"));
		expect(superseded.status).toBe(401);
		expect(await superseded.json()).toEqual({ error: "v1_superseded" });

		io.user.mockRejectedValueOnce(new CredentialRateLimitedError());
		const limited = await POST(makePost("{}"));
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("60");

		io.user.mockRejectedValueOnce(
			new CredentialStoreUnavailableError(new Error("boom")),
		);
		const unavailable = await POST(makePost("{}"));
		expect(unavailable.status).toBe(503);
		expect(await unavailable.json()).toEqual({ error: "authz_unavailable" });

		io.warn.mockClear();
		io.user.mockResolvedValueOnce(null);
		const badV2 = await POST(
			makePost("{}", { authorization: "Bearer cogni_ag_sk_v2_invalid" }),
		);
		expect(badV2.status).toBe(401);
		expect(io.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "agent.credential.invalid_denied",
				routeId: "poly.backtest.start",
			}),
			"agent.credential.invalid_denied",
		);
	});

	it("enforces live poly.backtest:run grant lifecycle (deny -> grant -> allow -> revoke -> deny) and 503 on outage", async () => {
		let hasGrant = false;
		io.user.mockResolvedValue({ id: "agent-1" });
		io.adminCheck.mockResolvedValue("denied");
		io.authorizeRoute.mockImplementation(async () =>
			hasGrant
				? { decision: "allow", basis: "node_role" }
				: { decision: "deny", code: "policy_denied", reason: "missing_grant" },
		);
		io.startRun.mockResolvedValue({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "running",
				phase: "bootstrapping",
				startedAt: "2026-12-24T00:00:00Z",
				envPrefix: "preview/",
				sinceHours: 24,
				commitSha: null,
			},
		});

		// 1. Deny without grant
		expect((await POST(makePost("{}"))).status).toBe(403);
		expect(io.authorizeRoute).toHaveBeenCalledWith({
			toolId: "poly.backtest_run",
			routeId: "poly.backtest.start",
			userId: "agent-1",
			via: "bearer",
		});
		expect(io.startRun).not.toHaveBeenCalled();

		// 2. Grant -> allow
		hasGrant = true;
		expect((await POST(makePost("{}"))).status).toBe(202);
		expect(io.startRun).toHaveBeenCalledTimes(1);

		// 3. Revoke -> immediately deny
		hasGrant = false;
		expect((await POST(makePost("{}"))).status).toBe(403);
		expect(io.startRun).toHaveBeenCalledTimes(1);

		// 4. Outage -> 503 fail closed
		io.authorizeRoute.mockResolvedValueOnce({
			decision: "deny",
			code: "authz_unavailable",
			reason: "store_down",
		});
		expect((await POST(makePost("{}"))).status).toBe(503);
	});

	it("requires admin check for human browser sessions (even when non-admin signed in)", async () => {
		io.user.mockResolvedValue({ id: "member-1" });
		io.adminCheck.mockResolvedValue("denied");
		const sameOriginCookiePost = new Request(postUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://poly-test.cognidao.org",
				host: "poly-test.cognidao.org",
			},
			body: "{}",
		});
		expect((await POST(sameOriginCookiePost)).status).toBe(403);
		expect(io.authorizeRoute).not.toHaveBeenCalled();
		expect(io.startRun).not.toHaveBeenCalled();
	});

	it("enforces same-origin on cookie POST writes", async () => {
		const cookieReq = new Request(postUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://evil.example",
				host: "poly-test.cognidao.org",
			},
			body: "{}",
		});
		expect((await POST(cookieReq)).status).toBe(403);
		expect(io.startRun).not.toHaveBeenCalled();
	});

	it("rejects invalid JSON, invalid input, and skipParity+forceParity with 400", async () => {
		expect((await POST(makePost("{bad"))).status).toBe(400);
		expect(
			(await POST(makePost(JSON.stringify({ envPrefix: "preview/;whoami" }))))
				.status,
		).toBe(400);
		expect(
			(
				await POST(
					makePost(JSON.stringify({ skipParity: true, forceParity: true })),
				)
			).status,
		).toBe(400);
		const badPatchRes = await POST(
			makePost(
				JSON.stringify({
					candidatePatch:
						"diff --git a/scripts/quant/planner-replay.ts b/scripts/quant/planner-replay.ts\n--- a/scripts/quant/planner-replay.ts\n+++ b/scripts/quant/planner-replay.ts\n@@ -1,1 +1,1 @@\n-1\n+2\n",
				}),
			),
		);
		expect(badPatchRes.status).toBe(400);
		expect((await badPatchRes.json()).error).toBe("patch_outside_allowlist");
		const badLiveRes = await POST(
			makePost(
				JSON.stringify({
					liveOrdersReplay: {
						liveOrdersGzipB64: Buffer.from("not-gzip").toString("base64"),
					},
				}),
			),
		);
		expect(badLiveRes.status).toBe(400);
		expect((await badLiveRes.json()).error).toBe("invalid_request");
		expect(io.startRun).not.toHaveBeenCalled();
	});

	it("returns 202 on launch, 409 on conflict, and 503 on missing tape secrets", async () => {
		io.startRun.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "running",
				phase: "bootstrapping",
				startedAt: "2026-12-24T00:00:00Z",
				envPrefix: "preview/",
				sinceHours: 24,
				commitSha: null,
			},
		});
		const started = await POST(makePost("{}"));
		expect(started.status).toBe(202);
		expect((await started.json()).runId).toBe(RUN_ID);

		io.startRun.mockResolvedValueOnce({
			ok: false,
			status: 409,
			error: "backtest_already_running",
			activeRunId: RUN_ID,
			message: "busy",
		});
		expect((await POST(makePost("{}"))).status).toBe(409);

		io.startRun.mockResolvedValueOnce({
			ok: false,
			status: 503,
			error: "tape_credentials_missing",
			message: "missing keys",
		});
		expect((await POST(makePost("{}"))).status).toBe(503);
	});
});

describe("GET /api/v1/poly/backtest/[runId]", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		io.hasCap = true;
		io.user.mockResolvedValue({ id: "user-admin" });
		io.adminCheck.mockResolvedValue("allow");
		io.authorizeRoute.mockResolvedValue({
			decision: "deny",
			code: "policy_denied",
			reason: "missing_grant",
		});
		io.listPersisted.mockResolvedValue([]);
		io.getPersisted.mockResolvedValue(null);
	});

	it("enforces live poly.backtest:run grant lifecycle on GET status route", async () => {
		let hasGrant = false;
		io.user.mockResolvedValue({ id: "agent-1" });
		io.adminCheck.mockResolvedValue("denied");
		io.authorizeRoute.mockImplementation(async () =>
			hasGrant
				? { decision: "allow", basis: "node_role" }
				: { decision: "deny", code: "policy_denied", reason: "missing_grant" },
		);
		io.getRunStatus.mockResolvedValue({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "running",
				phase: "syncing",
				commitSha: null,
				envPrefix: "preview/",
				bootId: "",
				sinceHours: 24,
				startedAt: "2026-12-24T00:00:00Z",
				updatedAt: "2026-12-24T00:00:05Z",
				errorCode: null,
				message: null,
				summary: null,
				logTail: null,
				note: "DIRECTION ONLY",
			},
		});
		const req = () =>
			new Request(`${postUrl}/${RUN_ID}`, {
				method: "GET",
				headers: { authorization: "Bearer cogni_ag_sk_v1_agentkey" },
			});
		const ctx = { params: Promise.resolve({ runId: RUN_ID }) };

		expect((await GET(req(), ctx)).status).toBe(403);
		expect(io.authorizeRoute).toHaveBeenCalledWith({
			toolId: "poly.backtest_run",
			routeId: "poly.backtest.status",
			userId: "agent-1",
			via: "bearer",
		});

		hasGrant = true;
		expect((await GET(req(), ctx)).status).toBe(200);

		hasGrant = false;
		expect((await GET(req(), ctx)).status).toBe(403);
	});

	it("rejects non-UUID runIds with 400 and returns 404 when absent", async () => {
		const req = new Request(`${postUrl}/not-a-uuid`, {
			method: "GET",
			headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
		});
		expect(
			(await GET(req, { params: Promise.resolve({ runId: "not-a-uuid" }) }))
				.status,
		).toBe(400);
		expect(io.getRunStatus).not.toHaveBeenCalled();

		io.getRunStatus.mockResolvedValueOnce({
			ok: false,
			status: 404,
			error: "not_found",
			message: "backtest run not found",
		});
		const okReq = new Request(`${postUrl}/${RUN_ID}`, {
			method: "GET",
			headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
		});
		expect(
			(await GET(okReq, { params: Promise.resolve({ runId: RUN_ID }) })).status,
		).toBe(404);
	});

	it("returns 200 with validated status response and 503 when sandbox unconfigured", async () => {
		io.hasCap = false;
		const unconfReq = new Request(`${postUrl}/${RUN_ID}`, {
			method: "GET",
			headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
		});
		expect(
			(await GET(unconfReq, { params: Promise.resolve({ runId: RUN_ID }) }))
				.status,
		).toBe(503);
		io.hasCap = true;

		io.getRunStatus.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "running",
				phase: "planner_wave_1",
				commitSha: null,
				envPrefix: "preview/",
				bootId: "",
				sinceHours: 24,
				startedAt: "2026-12-24T00:00:00Z",
				updatedAt: "2026-12-24T00:01:00Z",
				errorCode: null,
				message: null,
				summary: null,
				logTail: "wave 1 running",
				note: "DIRECTION ONLY",
			},
		});
		const req = new Request(`${postUrl}/${RUN_ID}`, {
			method: "GET",
			headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
		});
		const res = await GET(req, { params: Promise.resolve({ runId: RUN_ID }) });
		expect(res.status).toBe(200);
		expect((await res.json()).phase).toBe("planner_wave_1");
	});

	it("parses ?include= query param and rejects invalid/mixed/repeated values with 400", async () => {
		const ctx = { params: Promise.resolve({ runId: RUN_ID }) };
		for (const bad of [
			"include=bogus",
			"include=summary,markets",
			"include=markets,",
			"include=markets&include=fills",
		]) {
			const res = await GET(
				new Request(`${postUrl}/${RUN_ID}?${bad}`, {
					method: "GET",
					headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
				}),
				ctx,
			);
			expect(res.status).toBe(400);
		}
		expect(io.getRunStatus).not.toHaveBeenCalled();

		io.getRunStatus.mockResolvedValue({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "running",
				phase: "syncing",
				commitSha: null,
				envPrefix: "preview/",
				bootId: "",
				sinceHours: 24,
				startedAt: "2026-12-24T00:00:00Z",
				updatedAt: "2026-12-24T00:00:05Z",
				errorCode: null,
				message: null,
				summary: null,
				logTail: null,
				note: "DIRECTION ONLY",
			},
		});
		expect(
			(
				await GET(
					new Request(`${postUrl}/${RUN_ID}?include=summary`, {
						method: "GET",
						headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
					}),
					ctx,
				)
			).status,
		).toBe(200);
		expect(io.getRunStatus).toHaveBeenLastCalledWith(RUN_ID, {
			includeMarkets: false,
			includeFills: false,
		});

		expect(
			(
				await GET(
					new Request(`${postUrl}/${RUN_ID}?include=markets,fills`, {
						method: "GET",
						headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
					}),
					ctx,
				)
			).status,
		).toBe(200);
		expect(io.getRunStatus).toHaveBeenLastCalledWith(RUN_ID, {
			includeMarkets: true,
			includeFills: true,
		});

		expect(
			(
				await GET(
					new Request(`${postUrl}/${RUN_ID}?include=liveReplay`, {
						method: "GET",
						headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
					}),
					ctx,
				)
			).status,
		).toBe(200);
		expect(io.getRunStatus).toHaveBeenLastCalledWith(RUN_ID, {
			includeMarkets: false,
			includeFills: false,
			includeLiveReplay: true,
		});
	});
});

describe("GET /api/v1/poly/backtest and POST /api/v1/poly/backtest/[runId]/stop (task.1791071268)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		io.hasCap = true;
		io.user.mockResolvedValue({ id: "user-admin" });
		io.adminCheck.mockResolvedValue("allow");
		io.authorizeRoute.mockResolvedValue({
			decision: "deny",
			code: "policy_denied",
			reason: "missing_grant",
		});
		io.listPersisted.mockResolvedValue([]);
		io.getPersisted.mockResolvedValue(null);
	});

	it("returns 200 on deduplicated POST and 409 on idempotency_conflict", async () => {
		io.startRun.mockResolvedValueOnce({
			ok: true,
			data: {
				runId: RUN_ID,
				status: "running",
				phase: "syncing",
				startedAt: "2026-12-24T00:00:00Z",
				envPrefix: "preview/",
				sinceHours: 24,
				commitSha: null,
				deduplicated: true,
			},
		});
		expect((await POST(makePost("{}"))).status).toBe(200);

		io.startRun.mockResolvedValueOnce({
			ok: false,
			status: 409,
			error: "idempotency_conflict",
			activeRunId: RUN_ID,
			existingRunId: RUN_ID,
			message: "conflict",
		});
		const conflict = await POST(makePost("{}"));
		expect(conflict.status).toBe(409);
		expect((await conflict.json()).error).toBe("idempotency_conflict");
	});

	it("validates ?limit=1..100 on GET list, clamps sandbox listRuns<=50, merges DB history numerically, and falls back on evicted [runId]", async () => {
		expect(
			(
				await LIST(
					new Request(`${postUrl}?limit=0`, {
						method: "GET",
						headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
					}),
				)
			).status,
		).toBe(400);
		expect(
			(
				await LIST(
					new Request(`${postUrl}?limit=101`, {
						method: "GET",
						headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
					}),
				)
			).status,
		).toBe(400);

		const evictedId = "22222222-3333-4444-8555-666666666666";
		io.listRuns.mockResolvedValueOnce({
			ok: true,
			data: {
				runs: [
					{
						runId: RUN_ID,
						status: "done",
						phase: "done",
						startedAt: "2026-12-28T20:00:00Z",
						updatedAt: "2026-12-28T20:05:00Z",
						commitSha: null,
						patchSha256: null,
						manifestSha256: null,
						parentTrialId: null,
						hypothesis: null,
						lossTerm: null,
						changedComponent: null,
					},
				],
			},
		});
		io.listPersisted.mockResolvedValueOnce([
			{
				runId: RUN_ID,
				replayEngine: "catalog",
				status: "done",
				startedAt: "2026-12-28T20:00:00.000Z",
				completedAt: "2026-12-28T20:05:00.000Z",
				updatedAt: "2026-12-28T20:05:00.000Z",
				durationSeconds: 300,
				totalMarkets: 50,
				settledMarkets: 40,
				armCount: 1,
				errorCode: null,
				commitSha: null,
				manifestSha256: null,
				patchSha256: null,
				hypothesis: "enriched hyp",
				bootId: "boot-live",
				envPrefix: "preview/",
				bestSettledNetUsdc: -2.5,
				bestM60Cents: -1.1,
				armsSummary: null,
			},
			{
				runId: evictedId,
				replayEngine: "catalog",
				status: "done",
				startedAt: "2026-12-28T20:00:00.500Z",
				completedAt: "2026-12-28T20:04:00.000Z",
				updatedAt: "2026-12-28T20:04:00.000Z",
				durationSeconds: 240,
				totalMarkets: 40,
				settledMarkets: 35,
				armCount: 1,
				errorCode: null,
				commitSha: null,
				manifestSha256: null,
				patchSha256: null,
				hypothesis: "evicted hyp",
				bootId: "boot-old",
				envPrefix: "preview/",
				bestSettledNetUsdc: -4.0,
				bestM60Cents: -1.3,
				armsSummary: null,
			},
		]);
		const ok = await LIST(
			new Request(`${postUrl}?limit=100`, {
				method: "GET",
				headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
			}),
		);
		expect(ok.status).toBe(200);
		expect(io.listRuns).toHaveBeenCalledWith(50);
		expect(io.listPersisted).toHaveBeenCalledWith(100);
		const body = await ok.json();
		expect(body.runs).toHaveLength(2);
		expect(body.runs[0].runId).toBe(evictedId);
		expect(body.runs[0].phase).toBe("evicted_persisted");
		expect(body.runs[0].persistedOnly).toBe(true);
		expect(body.runs[1].runId).toBe(RUN_ID);
		expect(body.runs[1].hypothesis).toBe("enriched hyp");
		expect(body.runs[1].persistedOnly).toBe(false);

		// DB failure fails soft to sandbox list.
		io.listRuns.mockResolvedValueOnce({ ok: true, data: { runs: [] } });
		io.listPersisted.mockRejectedValueOnce(new Error("db down"));
		expect(
			(
				await LIST(
					new Request(`${postUrl}?limit=10`, {
						method: "GET",
						headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
					}),
				)
			).status,
		).toBe(200);

		// Evicted run returns persisted 200 on [runId] route.
		io.getRunStatus.mockResolvedValueOnce({
			ok: false,
			status: 404,
			error: "not_found",
			message: "missing",
		});
		io.getPersisted.mockResolvedValueOnce({
			runId: evictedId,
			replayEngine: "catalog",
			status: "done",
			startedAt: "2026-12-28T19:00:00.000Z",
			completedAt: "2026-12-28T19:05:00.000Z",
			updatedAt: "2026-12-28T19:05:00.000Z",
			durationSeconds: 300,
			totalMarkets: 40,
			settledMarkets: 35,
			armCount: 1,
			errorCode: null,
			commitSha: null,
			manifestSha256: null,
			patchSha256: null,
			hypothesis: "evicted hyp",
			bootId: "boot-old",
			envPrefix: "preview/",
			bestSettledNetUsdc: -4.0,
			bestM60Cents: -1.3,
			armsSummary: null,
		});
		const fallbackRes = await GET(
			new Request(`${postUrl}/${evictedId}`, {
				method: "GET",
				headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
			}),
			{ params: Promise.resolve({ runId: evictedId }) },
		);
		expect(fallbackRes.status).toBe(200);
		const fallbackBody = await fallbackRes.json();
		expect(fallbackBody.persistedOnly).toBe(true);
		expect(fallbackBody.phase).toBe("evicted_persisted");
		expect(fallbackBody.hypothesis).toBe("evicted hyp");
		expect(fallbackBody.bestSettledNetUsdc).toBe(-4);

		// Two runs without parseable startedAt sort deterministically by runId desc (no NaN comparator).
		const runA = "aaaaaaaa-1111-4111-8111-111111111111";
		const runB = "bbbbbbbb-1111-4111-8111-111111111111";
		io.listRuns.mockResolvedValueOnce({
			ok: true,
			data: {
				runs: [
					{
						runId: runA,
						status: "done",
						phase: "done",
						startedAt: null,
						updatedAt: "2026-12-28T20:05:00Z",
						commitSha: null,
						patchSha256: null,
						manifestSha256: null,
						parentTrialId: null,
						hypothesis: null,
						lossTerm: null,
						changedComponent: null,
					},
					{
						runId: runB,
						status: "done",
						phase: "done",
						startedAt: "not-a-date",
						updatedAt: "2026-12-28T20:05:00Z",
						commitSha: null,
						patchSha256: null,
						manifestSha256: null,
						parentTrialId: null,
						hypothesis: null,
						lossTerm: null,
						changedComponent: null,
					},
				],
			},
		});
		io.listPersisted.mockResolvedValueOnce([]);
		const tieRes = await LIST(
			new Request(`${postUrl}?limit=10`, {
				method: "GET",
				headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
			}),
		);
		expect(tieRes.status).toBe(200);
		const tieBody = await tieRes.json();
		expect(tieBody.runs.map((r: { runId: string }) => r.runId)).toEqual([
			runB,
			runA,
		]);

		// [runId] DB lookup error fails soft to sandbox 404 and logs a warning.
		io.routeWarn.mockClear();
		io.getRunStatus.mockResolvedValueOnce({
			ok: false,
			status: 404,
			error: "not_found",
			message: "missing",
		});
		io.getPersisted.mockRejectedValueOnce(new Error("db offline"));
		const failSoftRes = await GET(
			new Request(`${postUrl}/${evictedId}`, {
				method: "GET",
				headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
			}),
			{ params: Promise.resolve({ runId: evictedId }) },
		);
		expect(failSoftRes.status).toBe(404);
		expect(io.routeWarn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.backtest.evicted_db_unavailable",
				runId: evictedId,
				error: "db offline",
			}),
			expect.any(String),
		);
	});

	it("stops a run idempotently and rejects invalid UUIDs / missing runs", async () => {
		const req = () =>
			new Request(`${postUrl}/${RUN_ID}/stop`, {
				method: "POST",
				headers: { authorization: "Bearer cogni_ag_sk_v1_adminkey" },
			});
		expect(
			(
				await STOP(req(), {
					params: Promise.resolve({ runId: "not-a-uuid" }),
				})
			).status,
		).toBe(400);

		io.stopRun.mockResolvedValueOnce({
			ok: false,
			status: 404,
			error: "not_found",
			message: "missing",
		});
		expect(
			(await STOP(req(), { params: Promise.resolve({ runId: RUN_ID }) }))
				.status,
		).toBe(404);

		io.stopRun.mockResolvedValueOnce({
			ok: true,
			data: { runId: RUN_ID, status: "stopped", stopped: true },
		});
		const stopped = await STOP(req(), {
			params: Promise.resolve({ runId: RUN_ID }),
		});
		expect(stopped.status).toBe(200);
		expect((await stopped.json()).stopped).toBe(true);
	});
});
