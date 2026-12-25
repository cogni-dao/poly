// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockActorKind, mockAgentMeHttp, mockLogEvent } = vi.hoisted(() => ({
	mockActorKind: vi.fn(),
	mockAgentMeHttp: vi.fn(),
	mockLogEvent: vi.fn(),
}));

vi.mock("@cogni/agent-grants/http", () => ({
	agentMeHttp: mockAgentMeHttp,
}));

vi.mock("@/app/_lib/auth/request-identity", () => ({
	resolveRequestActorKind: mockActorKind,
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(),
}));

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({ agentAuthority: { tag: "authority" } }),
}));

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(_opts: unknown, handler: (...args: unknown[]) => Promise<Response>) =>
		(request: NextRequest) =>
			handler(
				{
					reqId: "req-1",
					log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
				},
				request,
				{
					id: "user-123",
					walletAddress: null,
					displayName: "test-agent",
					avatarColor: null,
				},
			),
}));

vi.mock("@/shared/observability", () => ({
	EVENT_NAMES: {
		AGENT_ME_COMPLETE: "agent.me.complete",
		AGENT_ROLES_UNAVAILABLE: "agent.roles.unavailable",
	},
	failureFields: () => ({}),
	logEvent: mockLogEvent,
}));

import { GET } from "@/app/api/v1/agent/me/route";

describe("GET /api/v1/agent/me", () => {
	beforeEach(() => {
		mockActorKind.mockReset();
		mockAgentMeHttp.mockReset();
		mockLogEvent.mockReset();
	});

	it("maps verified agent actor kind to bearer via and emits AGENT_ME_COMPLETE", async () => {
		mockActorKind.mockResolvedValue("agent");
		mockAgentMeHttp.mockResolvedValue({
			status: 200,
			body: {
				userId: "user-123",
				kind: "agent",
				name: "test-agent",
				via: "bearer",
				isAdmin: false,
				grants: [{ scope: "account:read" }],
				wallets: [],
			},
			headers: { "cache-control": "no-store" },
		});

		const res = await GET(
			new NextRequest("https://poly.example/api/v1/agent/me"),
		);
		expect(res.status).toBe(200);
		expect(mockAgentMeHttp).toHaveBeenCalledWith(
			expect.any(Object),
			expect.objectContaining({ userId: "user-123", via: "bearer" }),
		);
		expect(mockLogEvent).toHaveBeenCalledWith(
			expect.any(Object),
			"agent.me.complete",
			expect.objectContaining({
				reqId: "req-1",
				routeId: "agent.me",
				status: 200,
				outcome: "success",
				via: "bearer",
				grantsCount: 1,
			}),
		);
	});

	it("preserves 503 authz_unavailable and emits error outcome", async () => {
		mockActorKind.mockResolvedValue("user");
		mockAgentMeHttp.mockResolvedValue({
			status: 503,
			body: { error: "authz_unavailable" },
			headers: { "cache-control": "no-store" },
		});

		const res = await GET(
			new NextRequest("https://poly.example/api/v1/agent/me"),
		);
		expect(res.status).toBe(503);
		expect(mockLogEvent).toHaveBeenCalledWith(
			expect.any(Object),
			"agent.me.complete",
			expect.objectContaining({
				status: 503,
				outcome: "error",
				errorCode: "authz_unavailable",
				via: "session",
			}),
		);
	});
});
