// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getSessionUser: vi.fn(),
	resolveAppDb: vi.fn(),
	executeAccountRead: vi.fn(),
	appDb: { role: "app" },
}));
vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: mocks.getSessionUser,
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		config: { unhandledErrorPolicy: "rethrow" },
		log: {},
		clock: {},
	}),
	resolveAppDb: mocks.resolveAppDb,
}));
vi.mock("@/bootstrap/otel", () => ({
	withRootSpan: (
		_name: unknown,
		_attrs: unknown,
		run: (context: unknown) => unknown,
	) => run({ traceId: "trace", span: { setAttribute: vi.fn() } }),
}));
vi.mock("@/shared/observability", () => ({
	createRequestContext: () => ({
		log: {},
		reqId: "request",
		routeId: "poly.account.algorithm_net_pnl",
	}),
	httpRequestDurationMs: { observe: vi.fn() },
	httpRequestsTotal: { inc: vi.fn() },
	logRequestEnd: vi.fn(),
	logRequestError: vi.fn(),
	logRequestStart: vi.fn(),
	makeLogger: vi.fn(),
	statusBucket: vi.fn(),
}));
vi.mock("@/features/capability-plane", () => ({
	ACCOUNT_READ_HTTP_STATUS: {
		ok: 200,
		denied: 404,
		not_found: 404,
		invalid_input: 400,
		invalid_output: 500,
		failed: 500,
	},
	ACCOUNT_READ_TERMINAL_EVENTS: {
		"poly.account.algorithm-net-pnl.v1":
			"feature.poly_account.algorithm_net_pnl.complete",
	},
	algorithmNetPnlAccountReadHandler: vi.fn(),
	algorithmNetPnlExtra: vi.fn(),
	executeAccountRead: mocks.executeAccountRead,
}));

import { GET } from "@/app/api/v1/poly/account/algorithm-net-pnl/route";

const request = () =>
	new NextRequest("http://localhost/api/v1/poly/account/algorithm-net-pnl");

beforeEach(() => {
	vi.clearAllMocks();
	mocks.resolveAppDb.mockReturnValue(mocks.appDb);
});

describe("algorithm net P&L route composition", () => {
	it("rejects an unauthenticated request before resolving the app database", async () => {
		mocks.getSessionUser.mockResolvedValue(null);
		expect((await GET(request())).status).toBe(401);
		expect(mocks.resolveAppDb).not.toHaveBeenCalled();
		expect(mocks.executeAccountRead).not.toHaveBeenCalled();
	});

	it("passes the app-role database and authenticated principal to the account executor", async () => {
		mocks.getSessionUser.mockResolvedValue({ id: "principal-id" });
		mocks.executeAccountRead.mockResolvedValue({ status: "ok", data: {} });
		expect((await GET(request())).status).toBe(200);
		expect(mocks.executeAccountRead).toHaveBeenCalledWith(
			expect.objectContaining({
				db: mocks.appDb,
				principalId: "principal-id",
			}),
		);
	});
});
