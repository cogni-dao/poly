// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/cognition-route`
 * Purpose: Route unit tests for converged GET /api/v1/cognition (`@cogni/knowledge-store`).
 * Scope: Real GET route over stubbed container + auth/logging wrapper. No DB, no network.
 * Invariants: Uses readCognitionSnapshot, ETag/304, Server-Timing, COGNITION_CACHE_CONTROL,
 *   contractPresent, retryable 503 on cold failure, NO_GOAL_PROGRESS, and retains legacy
 *   `_bundle.ts` toolingInvariants during Slice 1 (subtask.5020 retires them).
 * Side-effects: none
 * Links: src/app/api/v1/cognition/route.ts, cognition-route-convergence, work/items/task.1791071388
 */

import { COGNITION_CACHE_CONTROL } from "@cogni/knowledge-store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_BOOTSTRAP_INVARIANTS } from "@/app/api/v1/cognition/_bundle";

interface MockPort {
	currentCommit: ReturnType<typeof vi.fn>;
	listDomainsFull: ReturnType<typeof vi.fn>;
	listGoverningIndex: ReturnType<typeof vi.fn>;
	getKnowledge: ReturnType<typeof vi.fn>;
	listActiveGoals: ReturnType<typeof vi.fn>;
}

const state = vi.hoisted(() => ({
	sessionUser: { userId: "agent-1" } as { userId: string } | null,
	container: {
		nodeId: "4b06359a-a859-4399-888e-a8c7a6696f7e",
		knowledgeStorePort: undefined as MockPort | undefined,
		goalProgress: vi.fn(),
		doltgresWorkItems: {
			listSummaries: vi.fn(),
		},
	},
	log: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	},
}));

vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => state.container,
}));
vi.mock("@/shared/config", () => ({
	getNodeName: () => "poly",
	getNodeMission: () => "Poly mission",
}));
vi.mock("@/shared/env", () => ({
	serverEnv: () => ({ APP_BUILD_SHA: "deadbeef" }),
}));
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_options: unknown,
			handler: (
				ctx: { log: typeof state.log; reqId: string; routeId: string },
				request: Request,
				user: { userId: string } | null,
			) => Promise<Response>,
		) =>
		(request: Request) =>
			handler(
				{
					log: state.log,
					reqId: "req-cognition-1",
					routeId: "cognition.bundle",
				},
				request,
				state.sessionUser,
			),
}));

import { GET } from "@/app/api/v1/cognition/route";

const ORIENTATION =
	"Orientation map.\n<agent-contract>\nRule 1.\n</agent-contract>\n<status-contract>\nFollowing:\n</status-contract>";

function makePort(overrides?: Partial<MockPort>): MockPort {
	return {
		currentCommit: vi.fn().mockResolvedValue("rev-abc123"),
		listDomainsFull: vi
			.fn()
			.mockResolvedValue([{ id: "meta", description: "Meta", entryCount: 2 }]),
		listGoverningIndex: vi.fn().mockResolvedValue([
			{
				id: "poly-cognition-expert",
				domain: "meta",
				entryType: "skill",
				useWhen: "Changing session cognition",
			},
		]),
		getKnowledge: vi.fn(async (id: string) =>
			id === "poly-agent-orientation" ? { id, content: ORIENTATION } : null,
		),
		listActiveGoals: vi.fn().mockResolvedValue([
			{
				id: "goal-algo-iteration-infra",
				title: "Rapid algo iteration infra",
				evaluateAt: new Date("2026-12-31T07:00:00.000Z"),
				kpiBindings: [],
			},
		]),
		...overrides,
	};
}

function callRoute(
	url = "https://poly.cognidao.org/api/v1/cognition",
	headers?: HeadersInit,
): Promise<Response> {
	return (GET as unknown as (request: Request) => Promise<Response>)(
		new Request(url, { headers }),
	);
}

describe("GET /api/v1/cognition (converged)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.sessionUser = { userId: "agent-1" };
		// Fresh object per test so readCognitionSnapshot's per-port WeakMap cache never leaks.
		state.container.knowledgeStorePort = makePort();
	});

	it("serves revision-cached bundle with ETag, Server-Timing, governingIndex, contractPresent, and NO_GOAL_PROGRESS", async () => {
		const res = await callRoute();
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe(COGNITION_CACHE_CONTROL);
		expect(res.headers.get("ETag")).toMatch(/^W\//);
		expect(res.headers.get("Server-Timing")).toContain("hub;");

		const body = await res.json();
		expect(body.contractPresent).toBe(true);
		expect(body.governingIndex).toEqual([
			{
				id: "poly-cognition-expert",
				domain: "meta",
				entryType: "skill",
				useWhen: "Changing session cognition",
			},
		]);
		expect(body.skillsIndex).toEqual([
			{
				id: "poly-cognition-expert",
				domain: "meta",
				entryType: "skill",
				title: "Changing session cognition",
			},
		]);
		expect(body.toolingInvariants).toEqual([...SESSION_BOOTSTRAP_INVARIANTS]);
		expect(body.markdown).toContain("<agent-contract>");
		expect(body.markdown).not.toContain("### Goal statuses");
		expect(body.markdown).not.toContain("### Top strategy");
		expect(body.markdown).not.toContain("### Active research priors");

		expect(state.container.goalProgress).not.toHaveBeenCalled();
		expect(
			state.container.doltgresWorkItems.listSummaries,
		).not.toHaveBeenCalled();
		expect(state.log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				revision: "rev-abc123",
				contractPresent: true,
				governing: 1,
				skills: 1,
				goalsStatus: "ok",
				hub: true,
			}),
			"cognition.bundle_success",
		);
	});

	it("returns 304 Not Modified with ETag, Cache-Control, and Server-Timing when If-None-Match matches", async () => {
		const first = await callRoute();
		const etag = first.headers.get("ETag");
		expect(etag).toBeTruthy();

		const second = await callRoute(
			"https://poly.cognidao.org/api/v1/cognition",
			{ "If-None-Match": etag as string },
		);
		expect(second.status).toBe(304);
		expect(await second.text()).toBe("");
		expect(second.headers.get("ETag")).toBe(etag);
		expect(second.headers.get("Cache-Control")).toBe(COGNITION_CACHE_CONTROL);
		expect(second.headers.get("Server-Timing")).toContain("hub;");
		expect(state.log.info).toHaveBeenCalledWith(
			expect.objectContaining({ revision: "rev-abc123", notModified: true }),
			"cognition.bundle_not_modified",
		);
	});

	it("omits ETag and uses no-store when hub is unconfigured", async () => {
		state.container.knowledgeStorePort = undefined;

		const res = await callRoute();
		expect(res.status).toBe(200);
		expect(res.headers.get("ETag")).toBeNull();
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(res.headers.get("Server-Timing")).toContain("hub;");

		const body = await res.json();
		expect(body.contractPresent).toBe(false);
		expect(body.governingIndex).toEqual([]);
		expect(state.log.warn).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "knowledge hub not configured" }),
			"cognition.goals_unavailable",
		);
	});

	it("omits ETag and logs goals_unavailable when listActiveGoals degrades", async () => {
		state.container.knowledgeStorePort = makePort({
			listActiveGoals: vi.fn().mockRejectedValue(new Error("goals down")),
		});

		const res = await callRoute();
		expect(res.status).toBe(200);
		expect(res.headers.get("ETag")).toBeNull();
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(state.log.warn).toHaveBeenCalledWith(
			expect.objectContaining({ reason: expect.any(String) }),
			"cognition.goals_unavailable",
		);
	});

	it("returns retryable 503 when cold hub read fails with CognitionUnavailableError", async () => {
		state.container.knowledgeStorePort = makePort({
			currentCommit: vi.fn().mockRejectedValue(new Error("db down")),
		});

		const res = await callRoute();
		expect(res.status).toBe(503);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(res.headers.get("Retry-After")).toBe("1");
		expect(await res.json()).toEqual({
			error: "cognition_unavailable",
			retryable: true,
		});
		expect(state.log.warn).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "cold_failed" }),
			"cognition.bundle_unavailable",
		);
	});

	it("derives origin from forwarded headers and varies ETag by origin", async () => {
		const resA = await callRoute("http://127.0.0.1:3200/api/v1/cognition", {
			"x-forwarded-host": "poly.cognidao.org",
			"x-forwarded-proto": "https",
		});
		const resB = await callRoute("http://127.0.0.1:3200/api/v1/cognition", {
			"x-forwarded-host": "poly-test.cognidao.org",
			"x-forwarded-proto": "https",
		});

		const bodyA = await resA.json();
		expect(bodyA.recallProtocol).toContain(
			"https://poly.cognidao.org/api/v1/knowledge",
		);
		expect(bodyA.markdown).not.toContain("127.0.0.1");
		expect(resA.headers.get("ETag")).not.toBe(resB.headers.get("ETag"));
	});

	it("returns 401 when sessionUser is missing", async () => {
		state.sessionUser = null;
		const res = await callRoute();
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
	});
});
