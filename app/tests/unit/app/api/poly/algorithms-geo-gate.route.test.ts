// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GEO_HEADERS } from "@/features/geo";

const mockApplyPostHandler = vi.hoisted(() => vi.fn());
const mockGeoInc = vi.hoisted(() => vi.fn());

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(async () => ({ id: "user-1", email: "u@example.com" })),
}));

vi.mock("@/app/_lib/capability-plane/account-read-route", () => ({
	accountReadGetHandler: () => vi.fn(),
}));

vi.mock("@/app/_lib/capability-plane/account-write-route", () => ({
	accountWritePostHandler: () => mockApplyPostHandler,
}));

vi.mock("@/bootstrap/container", () => ({
	resolveAppDb: vi.fn(),
}));

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(_cfg: unknown, handler: (...args: unknown[]) => unknown) =>
		(request: NextRequest) =>
			handler(
				{ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, reqId: "r1" },
				request,
				{ id: "user-1" },
			),
}));

vi.mock("@/features/capability-plane/algorithm-control-handler", () => ({
	algorithmInventoryHandler: vi.fn(),
	createAlgorithmApplyHandler: vi.fn(),
}));

vi.mock("@/shared/env/server-env", () => ({
	serverEnv: () => ({ DEPLOY_ENVIRONMENT: "candidate-a" }),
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
		mockApplyPostHandler.mockReset();
		mockGeoInc.mockReset();
		mockApplyPostHandler.mockImplementation(
			async (_ctx: unknown, req: NextRequest) => {
				const body = await req.json();
				return new Response(JSON.stringify({ forwarded: body }), {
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
});
