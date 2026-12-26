// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GEO_HEADERS } from "@/features/geo";

const mockApplyPostHandler = vi.hoisted(() => vi.fn());
const mockPaperOnlyPostHandler = vi.hoisted(() => vi.fn());
const mockCreateAlgorithmApplyHandler = vi.hoisted(() => vi.fn());
const mockGeoInc = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const mockEnv = vi.hoisted<{
	value: string | undefined;
	shouldThrow: boolean;
}>(() => ({
	value: "production",
	shouldThrow: false,
}));
const mockPostBuilderCalls = vi.hoisted<{ count: number }>(() => ({
	count: 0,
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(async () => ({ id: "user-1", email: "u@example.com" })),
}));

vi.mock("@/app/_lib/capability-plane/account-read-route", () => ({
	accountReadGetHandler: () => vi.fn(),
}));

vi.mock("@/app/_lib/capability-plane/account-write-route", () => ({
	accountWritePostHandler: (cfg: {
		handler: (...args: unknown[]) => unknown;
	}) => {
		const idx = mockPostBuilderCalls.count;
		mockPostBuilderCalls.count += 1;
		return (...args: unknown[]) => {
			if (idx === 0) return mockApplyPostHandler(...args);
			// Invoke cfg.handler with harmless probe when needed to verify requirePaperVenue option.
			if (mockCreateAlgorithmApplyHandler.mock.calls.length === 0) {
				try {
					cfg.handler({}, {}, { accountId: "a", principalId: "u", access: {} });
				} catch {
					// Ignore stub call errors.
				}
			}
			return mockPaperOnlyPostHandler(...args);
		};
	},
}));

vi.mock("@/bootstrap/container", () => ({
	resolveAppDb: vi.fn(),
}));

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(_cfg: unknown, handler: (...args: unknown[]) => unknown) =>
		(request: NextRequest) =>
			handler(
				{
					log: { info: mockLogInfo, warn: vi.fn(), error: vi.fn() },
					reqId: "r1",
				},
				request,
				{ id: "user-1" },
			),
}));

vi.mock("@/features/capability-plane/algorithm-control-handler", () => ({
	algorithmInventoryHandler: vi.fn(),
	createAlgorithmApplyHandler: (...args: unknown[]) => {
		mockCreateAlgorithmApplyHandler(...args);
		return () => undefined;
	},
}));

vi.mock("@/shared/env/server-env", () => ({
	serverEnv: () => {
		if (mockEnv.shouldThrow) throw new Error("env_invalid");
		return { DEPLOY_ENVIRONMENT: mockEnv.value };
	},
}));

vi.mock("@/shared/observability", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/shared/observability")>();
	return {
		...actual,
		polyGeoDomainAccessTotal: { inc: mockGeoInc },
	};
});

import { POST } from "@/app/api/v1/poly/account/algorithms/route";

describe("POST /api/v1/poly/account/algorithms geo gate", () => {
	beforeEach(() => {
		mockEnv.value = "production";
		mockEnv.shouldThrow = false;
		mockApplyPostHandler.mockReset();
		mockPaperOnlyPostHandler.mockReset();
		mockCreateAlgorithmApplyHandler.mockReset();
		mockGeoInc.mockReset();
		mockLogInfo.mockReset();
		mockApplyPostHandler.mockImplementation(
			async (_ctx: unknown, req: NextRequest) => {
				const body = await req.json();
				return new Response(JSON.stringify({ forwarded: body }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		);
		mockPaperOnlyPostHandler.mockImplementation(
			async (_ctx: unknown, req: NextRequest) => {
				const body = await req.json();
				return new Response(JSON.stringify({ forwardedPaper: body }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		);
	});

	it("allows action=disable for US visitors and keeps request body intact", async () => {
		const req = new NextRequest(
			"https://poly.cognidao.org/api/v1/poly/account/algorithms",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					[GEO_HEADERS.siteJurisdiction]: "global",
					[GEO_HEADERS.countryClass]: "us",
					[GEO_HEADERS.visitorCountry]: "US",
				},
				body: JSON.stringify({ action: "disable", assignmentId: "a1" }),
			},
		);
		const res = await POST(req);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			forwarded: { action: "disable", assignmentId: "a1" },
		});
		expect(mockApplyPostHandler).toHaveBeenCalledTimes(1);
		expect(mockPaperOnlyPostHandler).not.toHaveBeenCalled();
		expect(mockGeoInc).not.toHaveBeenCalled();
	});

	it("blocks action=enable for US visitors with 451 and records blocked metric", async () => {
		const req = new NextRequest(
			"https://poly.cognidao.org/api/v1/poly/account/algorithms",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					[GEO_HEADERS.siteJurisdiction]: "global",
					[GEO_HEADERS.countryClass]: "us",
					[GEO_HEADERS.visitorCountry]: "US",
				},
				body: JSON.stringify({ action: "enable", assignmentId: "a1" }),
			},
		);
		const res = await POST(req);
		expect(res.status).toBe(451);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.json()).toMatchObject({
			error: "region_restricted",
			country: "US",
			siteJurisdiction: "global",
		});
		expect(mockApplyPostHandler).not.toHaveBeenCalled();
		expect(mockGeoInc).toHaveBeenCalledWith({
			site_jurisdiction: "global",
			alignment: "misaligned_blocked",
			action: "block_451",
		});
	});

	it("blocks action=disable for OFAC restricted_full and fails closed on missing header or malformed JSON", async () => {
		const ofac = await POST(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.siteJurisdiction]: "global",
						[GEO_HEADERS.countryClass]: "restricted_full",
						[GEO_HEADERS.visitorCountry]: "IR",
					},
					body: JSON.stringify({ action: "disable" }),
				},
			),
		);
		expect(ofac.status).toBe(451);

		const missingHeaderEnable = await POST(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "enable" }),
				},
			),
		);
		expect(missingHeaderEnable.status).toBe(451);

		const malformed = await POST(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.countryClass]: "us",
					},
					body: "{bad",
				},
			),
		);
		expect(malformed.status).toBe(451);
		expect(mockApplyPostHandler).not.toHaveBeenCalled();

		const missingHeaderDisable = await POST(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "disable" }),
				},
			),
		);
		expect(missingHeaderDisable.status).toBe(200);
		expect(mockApplyPostHandler).toHaveBeenCalledTimes(1);
	});

	it("routes candidate-a non-OFAC restricted applies through paperOnlyPostHandler with audit log and blocks live/OFAC", async () => {
		mockEnv.value = "candidate-a";

		const paperOk = await POST(
			new NextRequest(
				"https://poly-test.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.siteJurisdiction]: "global",
						[GEO_HEADERS.countryClass]: "restricted_close_only",
						[GEO_HEADERS.visitorCountry]: "DE",
					},
					body: JSON.stringify({ action: "enable", assignmentId: "a1" }),
				},
			),
		);
		expect(paperOk.status).toBe(200);
		expect(mockPaperOnlyPostHandler).toHaveBeenCalledTimes(1);
		expect(mockCreateAlgorithmApplyHandler).toHaveBeenCalledWith(
			"candidate-a",
			{ requirePaperVenue: true },
		);
		expect(mockGeoInc).not.toHaveBeenCalled();
		expect(mockLogInfo).toHaveBeenCalledWith(
			expect.objectContaining({
				status: 200,
				bypass: true,
				venue: "paper",
				environment: "candidate-a",
			}),
			expect.any(String),
		);

		// Live venue refusal (451 from paperOnlyPostHandler) emits metric + standard 451 JSON.
		mockLogInfo.mockReset();
		mockPaperOnlyPostHandler.mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "region_restricted" }), {
				status: 451,
			}),
		);
		const liveBlocked = await POST(
			new NextRequest(
				"https://poly-test.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.siteJurisdiction]: "global",
						[GEO_HEADERS.countryClass]: "us",
						[GEO_HEADERS.visitorCountry]: "US",
					},
					body: JSON.stringify({ action: "configure" }),
				},
			),
		);
		expect(liveBlocked.status).toBe(451);
		expect(liveBlocked.headers.get("cache-control")).toBe("no-store");
		expect(await liveBlocked.json()).toMatchObject({
			error: "region_restricted",
			country: "US",
			tier: "us",
			siteJurisdiction: "global",
		});
		expect(mockGeoInc).toHaveBeenCalledWith({
			site_jurisdiction: "global",
			alignment: "misaligned_blocked",
			action: "block_451",
		});

		// 404 pass-through emits no bypass log and no oracle.
		mockLogInfo.mockReset();
		mockGeoInc.mockReset();
		mockPaperOnlyPostHandler.mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
		);
		const denied = await POST(
			new NextRequest(
				"https://poly-test.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.countryClass]: "us",
					},
					body: JSON.stringify({ action: "enable" }),
				},
			),
		);
		expect(denied.status).toBe(404);
		expect(mockLogInfo).not.toHaveBeenCalled();

		// Malformed JSON on candidate-a passes to paperOnlyPostHandler (returns 400 without bypass log).
		mockPaperOnlyPostHandler.mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "invalid_input" }), { status: 400 }),
		);
		const badJson = await POST(
			new NextRequest(
				"https://poly-test.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.countryClass]: "us",
					},
					body: "{bad",
				},
			),
		);
		expect(badJson.status).toBe(400);
		expect(mockLogInfo).not.toHaveBeenCalled();

		// action=disable on candidate-a routes to standard applyPostHandler without bypass log.
		const disableRes = await POST(
			new NextRequest(
				"https://poly-test.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.countryClass]: "us",
					},
					body: JSON.stringify({ action: "disable" }),
				},
			),
		);
		expect(disableRes.status).toBe(200);
		expect(mockApplyPostHandler).toHaveBeenCalledTimes(1);
		expect(mockLogInfo).not.toHaveBeenCalled();

		// OFAC restricted_full stays blocked at door even on candidate-a.
		const ofac = await POST(
			new NextRequest(
				"https://poly-test.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.countryClass]: "restricted_full",
						[GEO_HEADERS.visitorCountry]: "IR",
					},
					body: JSON.stringify({ action: "enable" }),
				},
			),
		);
		expect(ofac.status).toBe(451);
	});

	it.each([undefined, "", "prod", "staging"])(
		"fails closed with 451 when DEPLOY_ENVIRONMENT=%s",
		async (envValue) => {
			mockEnv.value = envValue;
			const res = await POST(
				new NextRequest(
					"https://poly.cognidao.org/api/v1/poly/account/algorithms",
					{
						method: "POST",
						headers: {
							"content-type": "application/json",
							[GEO_HEADERS.countryClass]: "us",
						},
						body: JSON.stringify({ action: "enable" }),
					},
				),
			);
			expect(res.status).toBe(451);
		},
	);

	it("fails closed with 451 (never 500) when serverEnv() throws", async () => {
		mockEnv.shouldThrow = true;
		const res = await POST(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/poly/account/algorithms",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						[GEO_HEADERS.countryClass]: "us",
					},
					body: JSON.stringify({ action: "enable" }),
				},
			),
		);
		expect(res.status).toBe(451);
	});
});
