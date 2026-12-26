// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Contract tests for `GET /api/v1/public/poly/volatility`
 * (required by `tests/meta/public-route-enforcement.test.ts`).
 */

import { PolyVolatilitySnapshotResponseSchema } from "@cogni/poly-node-contracts";
import { MOCK_SERVER_ENV } from "@tests/_fixtures/env/base-env";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetSnapshot = vi.fn();

vi.mock("@/bootstrap/volatility", () => ({
	getVolatilityService: () => ({
		getSnapshot: mockGetSnapshot,
	}),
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
		clock: { now: vi.fn(() => new Date("2026-12-26T00:00:00Z")) },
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

vi.mock("@/shared/env", () => ({
	serverEnv: () => MOCK_SERVER_ENV,
}));
vi.mock("@/shared/env/server-env", () => ({
	serverEnv: () => MOCK_SERVER_ENV,
}));

vi.mock("@/bootstrap/http/rateLimiter", () => ({
	publicApiLimiter: {
		consume: vi.fn(() => true),
	},
	extractClientIp: vi.fn(() => "test-ip"),
	TokenBucketRateLimiter: vi.fn(),
}));

import { GET } from "@/app/api/v1/public/poly/volatility/route";

const SAMPLE_OK = {
	version: "poly.volatility.v1" as const,
	selectorVersion: "volatility-ranker/v1",
	asOfMs: 1_800_000_000_000,
	status: "ok" as const,
	staleAfterMs: 60_000,
	heroConditionId: "0xabc",
	challenger: null,
	markets: [
		{
			conditionId: "0xabc",
			rank: 1,
			eventSlug: "nba-okc-min",
			marketSlug: "nba-okc-min",
			question: "Thunder vs. Timberwolves",
			polymarketUrl: "https://polymarket.com/event/nba-okc-min",
			marketClass: "sports_esports" as const,
			sportOrAsset: "nba",
			marketType: "moneyline",
			outcomes: ["Thunder", "Timberwolves"] as [string, string],
			tokenIds: ["t1", "t2"] as [string, string],
			mid: 0.51,
			bestBid: 0.5,
			bestAsk: 0.52,
			volumeUsd: 100_000,
			liquidityUsd: 75_000,
			phase: "live" as const,
			climaxRemainingSec: null,
			period: "Q4",
			score: "100-98",
			endDateIso: null,
			startedAtIso: "2026-12-26T00:00:00.000Z",
			metrics: {
				score: 18.4,
				impendingGamma: 16.5,
				oscillationBv: 0.55,
				reversalRatio: 0.72,
				jumpShare: 0.12,
				estimatedMinutesRemaining: 9.2,
				spreadCents: 2,
				liquidityFactor: 0.94,
				regime: "chop" as const,
			},
			series: [
				{ tsMs: 1_799_999_970_000, mid: 0.49 },
				{ tsMs: 1_800_000_000_000, mid: 0.51 },
			],
		},
	],
	universeCounts: { sportsEsports: 10, cryptoShort: 5, eligible: 1 },
	warnings: [],
};

describe("/api/v1/public/poly/volatility contract tests", () => {
	beforeEach(() => {
		mockGetSnapshot.mockReset();
	});

	it("returns 200 Zod-valid snapshot with public cache headers on ok status", async () => {
		mockGetSnapshot.mockResolvedValue({ ok: true, snapshot: SAMPLE_OK });
		const req = new NextRequest(
			"http://localhost/api/v1/public/poly/volatility",
		);
		const res = await GET(req);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe(
			"public, max-age=10, stale-while-revalidate=20",
		);
		expect(res.headers.get("server-timing")).toContain("volatility;dur=");
		const body = PolyVolatilitySnapshotResponseSchema.parse(await res.json());
		expect(body.markets[0]?.conditionId).toBe("0xabc");
	});

	it("sets Cache-Control: no-store for degraded and warming snapshots", async () => {
		mockGetSnapshot.mockResolvedValue({
			ok: true,
			snapshot: {
				...SAMPLE_OK,
				status: "degraded",
				warnings: ["crypto_universe_error:timeout"],
			},
		});
		const res = await GET(
			new NextRequest("http://localhost/api/v1/public/poly/volatility"),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");

		mockGetSnapshot.mockResolvedValue({
			ok: true,
			snapshot: {
				...SAMPLE_OK,
				status: "warming",
				markets: [],
				heroConditionId: null,
				warnings: ["initial_scan_in_progress"],
			},
		});
		const warmRes = await GET(
			new NextRequest("http://localhost/api/v1/public/poly/volatility"),
		);
		expect(warmRes.status).toBe(200);
		expect(warmRes.headers.get("cache-control")).toBe("no-store");
	});

	it("returns 400 no-store on unknown version and 503 no-store on total upstream failure", async () => {
		mockGetSnapshot.mockResolvedValue({
			ok: false,
			error: "unknown_selector_version",
		});
		const bad = await GET(
			new NextRequest(
				"http://localhost/api/v1/public/poly/volatility?version=bogus",
			),
		);
		expect(bad.status).toBe(400);
		expect(bad.headers.get("cache-control")).toBe("no-store");

		mockGetSnapshot.mockResolvedValue({
			ok: false,
			error: "upstream_unavailable",
			warnings: ["sports_universe_error:down", "crypto_universe_error:down"],
		});
		const down = await GET(
			new NextRequest("http://localhost/api/v1/public/poly/volatility"),
		);
		expect(down.status).toBe(503);
		expect(down.headers.get("cache-control")).toBe("no-store");
	});
});
