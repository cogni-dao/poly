// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Contract tests for `GET /api/v1/public/poly/rewards-candidates`
 * (required by `tests/meta/public-route-enforcement.test.ts`).
 */

import { PolyRewardsCandidatesResponseSchema } from "@cogni/poly-node-contracts";
import { MOCK_SERVER_ENV } from "@tests/_fixtures/env/base-env";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetCandidates = vi.fn();

vi.mock("@/bootstrap/rewards-scanner", () => ({
	getRewardsScannerService: () => ({
		getCandidates: mockGetCandidates,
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
	publicApiLimiter: { consume: vi.fn(() => true) },
	extractClientIp: vi.fn(() => "test-ip"),
	TokenBucketRateLimiter: vi.fn(),
}));

import { GET } from "@/app/api/v1/public/poly/rewards-candidates/route";

const SAMPLE_OK = {
	version: "poly.rewards-candidates.v1" as const,
	selectorVersion: "rewards-ranker/v1",
	asOfMs: 1_800_000_000_000,
	status: "ok" as const,
	staleAfterMs: 120_000,
	scoringSlotCapUsd: 50,
	universeCounts: {
		scanned: 80,
		scoredWithBook: 40,
		eligible: 1,
		returned: 1,
		excludedByReason: {
			sports_excluded: 0,
			low_daily_rate: 5,
			min_size_exceeds_cap: 4,
			mid_out_of_boost_band: 10,
			spread_exceeds_max_spread: 3,
			below_payout_floor: 8,
			jump_toxic: 7,
			near_expiry: 1,
			missing_field: 1,
			secondary_event_market: 0,
		},
	},
	candidates: [
		{
			conditionId: "0xweather1",
			rank: 1,
			eventSlug: "highest-temperature-in-miami-on-december-27-2026",
			marketSlug: "miami-74-75f",
			question: "Highest temperature in Miami 74-75F?",
			category: "weather_daily" as const,
			polymarketUrl:
				"https://polymarket.com/event/highest-temperature-in-miami-on-december-27-2026/miami-74-75f",
			outcomes: ["Yes", "No"] as [string, string],
			tokenIds: ["t1", "t2"] as [string, string],
			mid: 0.5,
			bestBid: 0.485,
			bestAsk: 0.515,
			feesEnabled: true,
			endDateIso: "2026-12-27T23:59:00.000Z",
			volume24hUsd: 12_000,
			liquidityUsd: 5_000,
			metrics: {
				dailyRateUsd: 25,
				maxSpreadCents: 4.5,
				minSizeShares: 20,
				poolScoreProxy: 24,
				quoteOffsetCents: 1.5,
				modeledSharesPerSide: 51.55,
				grossDailyRewardUsd: 12.12,
				max1mJumpCents: 5,
				jumps3cPerDay: 2,
				jumpAdverseCostUsd: 3.5,
				netExpectedDailyUsd: 8.62,
				spreadCents: 3,
				hoursToExpiry: 24,
			},
		},
	],
	warnings: [],
};

describe("GET /api/v1/public/poly/rewards-candidates", () => {
	beforeEach(() => {
		mockGetCandidates.mockReset();
	});

	it("returns 200 with contract-valid ranked candidates for 10-key legacy, 11-key v4, 12-key v5, and 14-key v6 payloads", async () => {
		mockGetCandidates.mockResolvedValueOnce({ ok: true, snapshot: SAMPLE_OK });
		const res = await GET(
			new NextRequest(
				"http://localhost/api/v1/public/poly/rewards-candidates?version=rewards-ranker/v1&slotCapUsd=50&limit=10",
			),
		);
		expect(res.status).toBe(200);
		const body = PolyRewardsCandidatesResponseSchema.parse(await res.json());
		expect(body.candidates[0]?.conditionId).toBe("0xweather1");
		expect(
			Object.hasOwn(body.universeCounts.excludedByReason, "book_imbalanced"),
		).toBe(false);
		expect(
			Object.hasOwn(
				body.universeCounts.excludedByReason,
				"turnover_ev_negative",
			),
		).toBe(false);
		expect(
			Object.hasOwn(body.candidates[0]?.metrics ?? {}, "evSlotNetDailyUsd"),
		).toBe(false);
		expect(mockGetCandidates).toHaveBeenCalledWith({
			version: "rewards-ranker/v1",
			slotCapUsd: 50,
			limit: 10,
		});

		const sampleV4 = {
			...SAMPLE_OK,
			selectorVersion: "rewards-ranker/v4",
			universeCounts: {
				...SAMPLE_OK.universeCounts,
				excludedByReason: {
					...SAMPLE_OK.universeCounts.excludedByReason,
					book_imbalanced: 2,
				},
			},
		};
		mockGetCandidates.mockResolvedValueOnce({ ok: true, snapshot: sampleV4 });
		const resV4 = await GET(
			new NextRequest(
				"http://localhost/api/v1/public/poly/rewards-candidates?version=rewards-ranker/v4&slotCapUsd=20&limit=10",
			),
		);
		expect(resV4.status).toBe(200);
		const bodyV4 = PolyRewardsCandidatesResponseSchema.parse(
			await resV4.json(),
		);
		expect(bodyV4.selectorVersion).toBe("rewards-ranker/v4");
		expect(bodyV4.universeCounts.excludedByReason.book_imbalanced).toBe(2);
		expect(
			Object.hasOwn(
				bodyV4.universeCounts.excludedByReason,
				"turnover_ev_negative",
			),
		).toBe(false);
		expect(
			Object.hasOwn(bodyV4.candidates[0]?.metrics ?? {}, "evSlotNetDailyUsd"),
		).toBe(false);

		const sampleV5 = {
			...sampleV4,
			selectorVersion: "rewards-ranker/v5",
			universeCounts: {
				...sampleV4.universeCounts,
				eligible: 2,
				returned: 2,
				excludedByReason: {
					...sampleV4.universeCounts.excludedByReason,
					turnover_ev_negative: 4,
				},
			},
			candidates: [
				{
					...SAMPLE_OK.candidates[0],
					metrics: {
						...SAMPLE_OK.candidates[0].metrics,
						turnoverAdverseCostUsd: 1.5,
						evSlotNetDailyUsd: 1.5,
						breakEvenCapturePct: 10,
					},
				},
				{
					...SAMPLE_OK.candidates[0],
					conditionId: "0xweather2",
					rank: 2,
					volume24hUsd: 0,
					metrics: {
						...SAMPLE_OK.candidates[0].metrics,
						turnoverAdverseCostUsd: 0,
						evSlotNetDailyUsd: 3,
						breakEvenCapturePct: null,
					},
				},
			],
		};
		mockGetCandidates.mockResolvedValueOnce({ ok: true, snapshot: sampleV5 });
		const resV5 = await GET(
			new NextRequest(
				"http://localhost/api/v1/public/poly/rewards-candidates?version=rewards-ranker/v5&slotCapUsd=20&limit=10",
			),
		);
		expect(resV5.status).toBe(200);
		const bodyV5 = PolyRewardsCandidatesResponseSchema.parse(
			await resV5.json(),
		);
		expect(bodyV5.selectorVersion).toBe("rewards-ranker/v5");
		expect(bodyV5.universeCounts.excludedByReason.book_imbalanced).toBe(2);
		expect(bodyV5.universeCounts.excludedByReason.turnover_ev_negative).toBe(4);
		expect(bodyV5.candidates[0]?.metrics.turnoverAdverseCostUsd).toBe(1.5);
		expect(bodyV5.candidates[0]?.metrics.evSlotNetDailyUsd).toBe(1.5);
		expect(bodyV5.candidates[0]?.metrics.breakEvenCapturePct).toBe(10);
		expect(bodyV5.candidates[1]?.metrics.breakEvenCapturePct).toBeNull();
		expect(
			Object.hasOwn(bodyV5.universeCounts.excludedByReason, "event_incoherent"),
		).toBe(false);
		expect(
			Object.hasOwn(
				bodyV5.universeCounts.excludedByReason,
				"ethics_or_dispute_blocked",
			),
		).toBe(false);
		expect(
			Object.hasOwn(bodyV5.candidates[0]?.metrics ?? {}, "eventProbSum"),
		).toBe(false);
		expect(Object.hasOwn(bodyV5.candidates[0] ?? {}, "marketProfile")).toBe(
			false,
		);

		const sampleV6 = {
			...sampleV5,
			selectorVersion: "rewards-ranker/v6",
			universeCounts: {
				...sampleV5.universeCounts,
				excludedByReason: {
					...sampleV5.universeCounts.excludedByReason,
					event_incoherent: 3,
					ethics_or_dispute_blocked: 2,
				},
			},
			candidates: [
				{
					...sampleV5.candidates[0],
					metrics: {
						...sampleV5.candidates[0].metrics,
						eventProbSum: 1.01,
					},
					marketProfile: {
						version: "market-classifier/v1",
						vertical: "weather" as const,
						structure: {
							payoffKind: "neg_risk_bracket" as const,
							rewardsEligible: true,
							feeTier: "unknown" as const,
						},
						state: {
							priceBand: "core" as const,
							anchor: "unknown" as const,
							regime: "jump" as const,
						},
					},
				},
				{
					...sampleV5.candidates[1],
					metrics: {
						...sampleV5.candidates[1].metrics,
						eventProbSum: null,
					},
					marketProfile: {
						version: "market-classifier/v1",
						vertical: "weather" as const,
						structure: {
							payoffKind: "unknown" as const,
							rewardsEligible: true,
							feeTier: "unknown" as const,
						},
						state: {
							priceBand: "core" as const,
							anchor: "unknown" as const,
							regime: "quiet" as const,
						},
					},
				},
			],
		};
		mockGetCandidates.mockResolvedValueOnce({ ok: true, snapshot: sampleV6 });
		const resV6 = await GET(
			new NextRequest(
				"http://localhost/api/v1/public/poly/rewards-candidates?version=rewards-ranker/v6&slotCapUsd=20&limit=10",
			),
		);
		expect(resV6.status).toBe(200);
		const bodyV6 = PolyRewardsCandidatesResponseSchema.parse(
			await resV6.json(),
		);
		expect(bodyV6.selectorVersion).toBe("rewards-ranker/v6");
		expect(
			Object.keys(bodyV6.universeCounts.excludedByReason).length,
		).toBe(14);
		expect(bodyV6.universeCounts.excludedByReason.event_incoherent).toBe(3);
		expect(
			bodyV6.universeCounts.excludedByReason.ethics_or_dispute_blocked,
		).toBe(2);
		expect(bodyV6.candidates[0]?.metrics.eventProbSum).toBe(1.01);
		expect(bodyV6.candidates[0]?.marketProfile).toEqual({
			version: "market-classifier/v1",
			vertical: "weather",
			structure: {
				payoffKind: "neg_risk_bracket",
				rewardsEligible: true,
				feeTier: "unknown",
			},
			state: {
				priceBand: "core",
				anchor: "unknown",
				regime: "jump",
			},
		});
		expect(bodyV6.candidates[1]?.metrics.eventProbSum).toBeNull();
	});

	it("returns 400 with no-store on unknown version or invalid query", async () => {
		mockGetCandidates.mockResolvedValueOnce({
			ok: false,
			error: "unknown_selector_version",
		});
		const badVer = await GET(
			new NextRequest(
				"http://localhost/api/v1/public/poly/rewards-candidates?version=bogus",
			),
		);
		expect(badVer.status).toBe(400);
		expect(badVer.headers.get("cache-control")).toBe("no-store");

		const badCap = await GET(
			new NextRequest(
				"http://localhost/api/v1/public/poly/rewards-candidates?slotCapUsd=-5",
			),
		);
		expect(badCap.status).toBe(400);
		expect(badCap.headers.get("cache-control")).toBe("no-store");

		for (const q of [
			"slotCapUsd=0.004",
			"slotCapUsd=0.0049",
			"slotCapUsd=1e-9",
			"slotCapUsd=1e308",
			"slotCapUsd=1000001",
			"limit=0.5",
			"limit=0",
			"limit=51",
		]) {
			const res = await GET(
				new NextRequest(
					`http://localhost/api/v1/public/poly/rewards-candidates?${q}`,
				),
			);
			expect(res.status, q).toBe(400);
			expect(res.headers.get("cache-control"), q).toBe("no-store");
		}
	});

	it("returns 503 with no-store on upstream_unavailable and no-store on degraded", async () => {
		mockGetCandidates.mockResolvedValueOnce({
			ok: false,
			error: "upstream_unavailable",
			warnings: ["rewards_universe_fetch_failed"],
		});
		const down = await GET(
			new NextRequest("http://localhost/api/v1/public/poly/rewards-candidates"),
		);
		expect(down.status).toBe(503);
		expect(down.headers.get("cache-control")).toBe("no-store");

		mockGetCandidates.mockResolvedValueOnce({
			ok: true,
			snapshot: {
				...SAMPLE_OK,
				status: "degraded" as const,
				warnings: ["clob_book_partial_failures:2"],
			},
		});
		const deg = await GET(
			new NextRequest("http://localhost/api/v1/public/poly/rewards-candidates"),
		);
		expect(deg.status).toBe(200);
		expect(deg.headers.get("cache-control")).toBe("no-store");
	});
});
