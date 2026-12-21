// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/contract/app/poly.maker-twin-source`
 * Purpose: Contract tests for the public twin-source stamp, /api/v1/public/poly/maker-twin-source
 *   (task.1791071152, hub atom `production-twin`).
 * Scope: HTTP status per service result, the contract body, the 15 s cache header and the
 *   `?settled=1` switch. The service is mocked; no database.
 * Invariants: no named source → 404; unavailable → 503 no-store; ok → contract body.
 * Side-effects: none (fully mocked)
 * Links: /api/v1/public/poly/maker-twin-source route, poly.maker.twin-source.v1 contract
 * @public
 */

import {
	type PolyMakerArmStamp,
	PolyMakerArmStampSchema,
	type PolyMakerTwinSource,
	PolyMakerTwinSourceSchema,
} from "@cogni/poly-node-contracts";
import { MOCK_SERVER_ENV } from "@tests/_fixtures/env/base-env";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const service = vi.fn();
const armService = vi.fn();
// task.1791071166: only "reference-01" is named; any other alias has no service (route 404s).
const getArmStampService = vi.fn((alias: string) =>
	alias === "reference-01" ? armService : null,
);
vi.mock("@/bootstrap/twin", () => ({
	getTwinSourceService: () => service,
	getArmStampService: (alias: string) => getArmStampService(alias),
}));

vi.mock("@/bootstrap/container", () => ({
	getContainer: vi.fn(() => ({
		log: {
			child: vi.fn(() => ({
				info: vi.fn(),
				error: vi.fn(),
				warn: vi.fn(),
				debug: vi.fn(),
			})),
			info: vi.fn(),
			error: vi.fn(),
			warn: vi.fn(),
			debug: vi.fn(),
		},
		clock: { now: vi.fn(() => new Date("2026-12-18T21:00:00Z")) },
		config: {
			rateLimitBypass: {
				enabled: true,
				headerName: "x-stack-test",
				headerValue: "1",
			},
			DEPLOY_ENVIRONMENT: "test",
			unhandledErrorPolicy: "rethrow",
		},
	})),
}));
vi.mock("@/shared/env", () => ({ serverEnv: () => MOCK_SERVER_ENV }));
vi.mock("@/shared/env/server-env", () => ({
	serverEnv: () => MOCK_SERVER_ENV,
}));
vi.mock("@/bootstrap/http/rateLimiter", () => ({
	publicApiLimiter: { consume: vi.fn(() => true) },
	extractClientIp: vi.fn(() => "test-ip"),
	TokenBucketRateLimiter: vi.fn(),
}));

import { GET } from "@/app/api/v1/public/poly/maker-twin-source/route";

const URL_BASE = "http://localhost:3000/api/v1/public/poly/maker-twin-source";

const body: PolyMakerTwinSource = {
	control: {
		revision: 22,
		desired_enabled: true,
		policy: { maxMarkets: 4 },
	},
	policy_hash: `sha256:${"a".repeat(64)}`,
	version: {
		key: {
			algorithm_id: "poly.market-maker.two-sided",
			planner_digest: "46037dc0cb10916235b0bf6daabd09145b240b58",
			config_hash: `sha256:${"b".repeat(64)}`,
		},
		state: "known",
		reason: null,
	},
	settled: null,
	settled_reason: "not_requested",
};

const armBody: PolyMakerArmStamp = {
	...body,
	arm: {
		alias: "reference-01",
		buy_cost_usdc: 120.5,
		open_markets: 2,
		open_cost_usdc: 8.25,
	},
};

describe("/api/v1/public/poly/maker-twin-source", () => {
	beforeEach(() => {
		service.mockReset();
		armService.mockReset();
		getArmStampService.mockClear();
	});

	it("answers 404 where no source is named", async () => {
		service.mockResolvedValue({ status: "not_configured" });
		const res = await GET(new NextRequest(URL_BASE));
		expect(res.status).toBe(404);
	});

	it("serves the contract body with a 15 s cache", async () => {
		service.mockResolvedValue({ status: "ok", body });
		const res = await GET(new NextRequest(URL_BASE));
		expect(res.status).toBe(200);
		expect(PolyMakerTwinSourceSchema.parse(await res.json())).toEqual(body);
		expect(res.headers.get("Cache-Control")).toBe(
			"public, max-age=15, stale-while-revalidate=15",
		);
		expect(service).toHaveBeenCalledWith({ settled: false });
	});

	it("asks for the settled part only with ?settled=1", async () => {
		service.mockResolvedValue({ status: "ok", body });
		await GET(new NextRequest(`${URL_BASE}?settled=1`));
		expect(service).toHaveBeenCalledWith({ settled: true });
	});

	it("passes ?window=24h to the service and answers 400 for any other value (bug.5237)", async () => {
		armService.mockResolvedValue({ status: "ok", body: armBody });
		const ok = await GET(
			new NextRequest(`${URL_BASE}?arm=reference-01&settled=1&window=24h`),
		);
		expect(ok.status).toBe(200);
		expect(armService).toHaveBeenCalledWith({ settled: true, window: "24h" });
		armService.mockClear();
		for (const bad of ["1h", "30d", "", "24H"]) {
			const res = await GET(
				new NextRequest(`${URL_BASE}?arm=reference-01&settled=1&window=${bad}`),
			);
			expect(res.status).toBe(400);
		}
		expect(armService).not.toHaveBeenCalled();
	});

	it("answers 503 no-store when the source read is unavailable", async () => {
		service.mockResolvedValue({
			status: "unavailable",
			reason: "authority_unavailable",
		});
		const res = await GET(new NextRequest(URL_BASE));
		expect(res.status).toBe(503);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	describe("?arm=<alias> (task.1791071166)", () => {
		it("serves a named arm's stamp and passes ?settled=1 through", async () => {
			armService.mockResolvedValue({ status: "ok", body: armBody });
			const res = await GET(
				new NextRequest(`${URL_BASE}?arm=reference-01&settled=1`),
			);
			expect(res.status).toBe(200);
			expect(PolyMakerArmStampSchema.parse(await res.json())).toEqual(armBody);
			expect(getArmStampService).toHaveBeenCalledWith("reference-01");
			expect(armService).toHaveBeenCalledWith({ settled: true });
			expect(service).not.toHaveBeenCalled();
		});

		it.each(["not-an-arm", "", "__proto__", "constructor"])(
			"answers 404 for alias %j without calling any service",
			async (alias) => {
				const res = await GET(
					new NextRequest(
						`${URL_BASE}?arm=${encodeURIComponent(alias)}&settled=1`,
					),
				);
				expect(res.status).toBe(404);
				expect(armService).not.toHaveBeenCalled();
				expect(service).not.toHaveBeenCalled();
			},
		);

		it("leaves the twin body without an arm when no arm is asked", async () => {
			service.mockResolvedValue({ status: "ok", body });
			const res = await GET(new NextRequest(`${URL_BASE}?settled=1`));
			expect(res.status).toBe(200);
			expect(await res.json()).not.toHaveProperty("arm");
			expect(getArmStampService).not.toHaveBeenCalled();
		});
	});
});
