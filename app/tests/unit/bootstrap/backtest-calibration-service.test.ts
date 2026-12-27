// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `computeBacktestCalibration` and `fetchLiveActivityUnfiltered`
 * (task.1791071375).
 */
import { describe, expect, it, vi } from "vitest";
import {
	computeBacktestCalibration,
	fetchLiveActivityUnfiltered,
	isUnverifiedWalletAllowedEnv,
} from "@/bootstrap/capabilities/backtest-calibration-service";
import type { BacktestStatusResponse } from "@/features/backtest/contract";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const WALLET = "0x1111111111111111111111111111111111111111";
const COMMIT = "a".repeat(40);
const MANIFEST_SHA = "b".repeat(64);
const WIN_START = "2026-12-20T00:00:00.500Z";
const WIN_END = "2026-12-27T00:00:00.500Z";
const IN_WIN_SEC = Math.floor(Date.parse("2026-12-22T12:00:00.000Z") / 1_000);
const BEFORE_WIN_SEC = Math.floor(
	Date.parse("2026-12-20T00:00:00.000Z") / 1_000,
);

function makeDoneRun(
	overrides: Partial<BacktestStatusResponse> = {},
): BacktestStatusResponse {
	return {
		runId: RUN_ID,
		status: "done",
		phase: "done",
		commitSha: COMMIT,
		envPrefix: "prod/",
		bootId: "boot1",
		sinceHours: 24,
		startedAt: "2026-12-27T00:00:00.000Z",
		updatedAt: "2026-12-27T00:01:00.000Z",
		errorCode: null,
		message: null,
		manifest: {
			schemaVersion: 1,
			requestDigest: "c".repeat(64),
			runId: RUN_ID,
			createdAt: "2026-12-27T00:00:00.000Z",
			commitSha: null,
			patchSha256: null,
			patchedFiles: [],
			config: "",
			versus: "",
			envPrefix: "prod/",
			bootId: "boot1",
			sinceHours: 24,
			maxRoots: 10,
			heapMb: 4096,
			waveMb: 512,
			cycleMs: 5000,
			algorithmId: "poly.rewards-maker",
			replayEngine: "catalog",
			skipParity: false,
			forceParity: false,
			trial: null,
			manifestSha256: MANIFEST_SHA,
		},
		summary: {
			runId: RUN_ID,
			status: "done",
			commitSha: COMMIT,
			envPrefix: "prod/",
			bootId: "boot1",
			sinceHours: 24,
			config: "",
			versus: "",
			heapMb: 4096,
			waveMb: 512,
			replayEngine: "catalog",
			catalogDetailStatus: "included",
			catalogFillsStatus: "omitted",
			catalogArms: [
				{
					spec: "a".repeat(600),
					hash: "arm-hash-1",
					fillsCount: 2,
					marketsWithFills: 1,
					settledMarkets: 1,
					totalMarkets: 1,
					settledNetUsdc: 10,
					unsettledMarkets: 0,
					markout60sMeanCents: null,
					markout300sMeanCents: null,
					feesUsdc: 0,
					makerRebateUsdc: 0,
					modeledRewardsUsdc: 4,
					markets: [
						{
							conditionId: "0xCond1",
							eventSlug: "ev-1",
							slug: "m-1",
							sport: null,
							marketType: null,
							negRisk: false,
							volumeUsd: null,
							liquidityUsd: null,
							settled: true,
							winnerTokenId: "123",
							fills: 2,
							costUsdc: 40,
							valueUsdc: 50,
							netUsdc: 10,
							feesUsdc: 0,
							makerRebateUsdc: 0,
							held: [],
							markout60sMeanCents: null,
							markout300sMeanCents: null,
						},
					],
				},
			],
			waves: 1,
			maxWaveBytes: 100,
			convertPeakKb: null,
			replayPeakKb: null,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 100,
			tapeObjects: 1,
			durationSeconds: 10,
			markets: 1,
			note: "",
		} as BacktestStatusResponse["summary"],
		logTail: null,
		note: "",
		...overrides,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("backtest-calibration-service", () => {
	it("only admits unverified wallets in explicit non-prod envs", () => {
		expect(isUnverifiedWalletAllowedEnv("candidate-a")).toBe(true);
		expect(isUnverifiedWalletAllowedEnv("preview")).toBe(true);
		expect(isUnverifiedWalletAllowedEnv("development")).toBe(true);
		expect(isUnverifiedWalletAllowedEnv("test")).toBe(true);
		expect(isUnverifiedWalletAllowedEnv("production")).toBe(false);
		expect(isUnverifiedWalletAllowedEnv("unknown")).toBe(false);
		expect(isUnverifiedWalletAllowedEnv("local")).toBe(false);
	});

	it("computes multi-page unfiltered calibration, ignores out-of-window SPLIT, and supports >512 char armSpec", async () => {
		const fetchMock = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(String(input));
			expect(url.origin + url.pathname).toBe(
				"https://data-api.polymarket.com/v2/activity",
			);
			expect(url.searchParams.get("type")).toBeNull();
			expect(url.searchParams.get("exclude_deposits_withdrawals")).toBe(
				"false",
			);
			expect(url.searchParams.get("limit")).toBe("1000");

			if (!url.searchParams.get("cursor")) {
				return jsonResponse({
					data: [
						{
							proxy_wallet: WALLET,
							timestamp: BEFORE_WIN_SEC, // floor()-widened out-of-window row must be filtered before SPLIT check
							condition_id: "0xcond1",
							type: "SPLIT",
							transaction_hash: "0xtx0",
							size: 1,
							usdc_size: 1,
						},
						{
							proxy_wallet: WALLET,
							timestamp: IN_WIN_SEC,
							condition_id: "0xcond1",
							type: "TRADE",
							token_id: "123",
							transaction_hash: "0xtx1",
							side: "BUY",
							size: 100,
							usdc_size: 50,
						},
						{
							proxy_wallet: WALLET,
							timestamp: IN_WIN_SEC,
							condition_id: "0xcond1",
							type: "REDEEM",
							transaction_hash: "0xtx2",
							size: 100,
							usdc_size: 100,
						},
					],
					pagination: {
						has_more: true,
						limit: 1000,
						offset: 0,
						next_cursor: "cur-2",
					},
				});
			}
			return jsonResponse({
				data: [
					{
						proxy_wallet: WALLET,
						timestamp: IN_WIN_SEC,
						condition_id: "",
						type: "REWARD",
						transaction_hash: "0xtx3",
						size: 0,
						usdc_size: 5,
					},
					{
						proxy_wallet: WALLET,
						timestamp: IN_WIN_SEC,
						condition_id: "",
						type: "REWARD",
						transaction_hash: "0xtx3",
						size: 0,
						usdc_size: 5,
					},
				],
				pagination: {
					has_more: false,
					limit: 1000,
					offset: 0,
					next_cursor: null,
				},
			});
		});

		const res = await computeBacktestCalibration({
			request: {
				backtestRunId: RUN_ID,
				armIndex: 0,
				wallet: WALLET,
				algorithmId: "poly.rewards-maker",
				windowStart: WIN_START,
				windowEnd: WIN_END,
				includeRewardsWindow: true,
			},
			capability: {
				getRunStatus: async () => ({ ok: true, data: makeDoneRun() }),
			},
			stalePolicy: false,
			fetchImpl: fetchMock,
			now: () => new Date("2026-12-27T18:00:00.000Z"),
		});

		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.input.calibrationId).toMatch(/^cal:[a-f0-9]{64}$/);
		expect(res.input.armSpec).toHaveLength(600);
		expect(res.input.commitSha).toBe(COMMIT);
		expect(res.input.plannerDigest).toBe(`sha256:${MANIFEST_SHA}`);
		expect(res.input.policyHash).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(res.input.policyHash).not.toBe(res.input.plannerDigest);
		expect(res.input.overlapMarkets).toBe(1);
		expect(res.input.liveEdgePct).toBe(100);
		expect(res.input.backtestEdgePct).toBe(25);
		expect(res.input.edgeBiasPct).toBe(-75);
		expect(res.input.liveRewardsUsdc).toBe(10);
		expect(res.input.modeledRewardsUsdc).toBe(4);
		expect(res.input.rewardsRatio).toBe(0.4);
		expect(res.input.stalePolicy).toBe(false);
	});

	it("rejects non-done, patched, algorithm-mismatched, and out-of-bounds runs", async () => {
		const baseReq = {
			backtestRunId: RUN_ID,
			armIndex: 0,
			wallet: WALLET,
			algorithmId: "poly.rewards-maker" as const,
			windowStart: WIN_START,
			windowEnd: WIN_END,
			includeRewardsWindow: false,
		};

		const notDone = await computeBacktestCalibration({
			request: baseReq,
			capability: {
				getRunStatus: async () => ({
					ok: true,
					data: makeDoneRun({ status: "running" }),
				}),
			},
			stalePolicy: true,
		});
		expect(notDone).toMatchObject({
			ok: false,
			status: 409,
			error: "run_not_done",
		});

		const patchedRun = makeDoneRun();
		if (!patchedRun.manifest) throw new Error("expected manifest");
		const patchedManifest = {
			...patchedRun.manifest,
			patchSha256: "d".repeat(64),
		};
		const patched = await computeBacktestCalibration({
			request: baseReq,
			capability: {
				getRunStatus: async () => ({
					ok: true,
					data: {
						...patchedRun,
						manifest: patchedManifest,
					},
				}),
			},
			stalePolicy: true,
		});
		expect(patched).toMatchObject({
			ok: false,
			status: 422,
			error: "patched_run_not_calibratable",
		});

		const algMismatch = await computeBacktestCalibration({
			request: { ...baseReq, algorithmId: "poly.market-maker.two-sided" },
			capability: {
				getRunStatus: async () => ({ ok: true, data: makeDoneRun() }),
			},
			stalePolicy: true,
		});
		expect(algMismatch).toMatchObject({
			ok: false,
			status: 422,
			error: "algorithm_mismatch",
		});

		const badArm = await computeBacktestCalibration({
			request: { ...baseReq, armIndex: 3 },
			capability: {
				getRunStatus: async () => ({ ok: true, data: makeDoneRun() }),
			},
			stalePolicy: true,
		});
		expect(badArm).toMatchObject({
			ok: false,
			status: 422,
			error: "run_markets_unavailable",
		});

		const upstream404 = await computeBacktestCalibration({
			request: baseReq,
			capability: {
				getRunStatus: async () => ({
					ok: false,
					status: 404,
					error: "not_found",
					message: "missing",
				}),
			},
			stalePolicy: true,
		});
		expect(upstream404).toMatchObject({ ok: false, status: 404 });
	});

	it("fails closed on in-window SPLIT, unknown type, truncation, overlap, cycle, wallet mismatch, timeout, and cancels !res.ok body", async () => {
		const baseReq = {
			backtestRunId: RUN_ID,
			armIndex: 0,
			wallet: WALLET,
			algorithmId: "poly.rewards-maker" as const,
			windowStart: WIN_START,
			windowEnd: WIN_END,
			includeRewardsWindow: false,
		};
		const cap = {
			getRunStatus: async () => ({ ok: true as const, data: makeDoneRun() }),
		};

		const splitRes = await computeBacktestCalibration({
			request: baseReq,
			capability: cap,
			stalePolicy: true,
			fetchImpl: async () =>
				jsonResponse({
					data: [
						{
							proxy_wallet: WALLET,
							timestamp: IN_WIN_SEC,
							condition_id: "0xcond1",
							type: "SPLIT",
							transaction_hash: "0xtx1",
							size: 1,
							usdc_size: 1,
						},
					],
					pagination: {
						has_more: false,
						limit: 1000,
						offset: 0,
						next_cursor: null,
					},
				}),
		});
		expect(splitRes).toMatchObject({
			ok: false,
			status: 422,
			error: "unsupported_live_activity_type",
		});

		const unknownType = await computeBacktestCalibration({
			request: baseReq,
			capability: cap,
			stalePolicy: true,
			fetchImpl: async () =>
				jsonResponse({
					data: [
						{
							proxy_wallet: WALLET,
							timestamp: IN_WIN_SEC,
							condition_id: "0xcond1",
							type: "FUTURE_EVENT",
							transaction_hash: "0xtx1",
							size: 1,
							usdc_size: 1,
						},
					],
					pagination: {
						has_more: false,
						limit: 1000,
						offset: 0,
						next_cursor: null,
					},
				}),
		});
		expect(unknownType).toMatchObject({
			ok: false,
			status: 422,
			error: "unsupported_live_activity_type",
		});

		const badWallet = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			fetchImpl: async () =>
				jsonResponse({
					data: [
						{
							proxy_wallet: "0x2222222222222222222222222222222222222222",
							timestamp: IN_WIN_SEC,
							condition_id: "",
							type: "REWARD",
							transaction_hash: "0xtx1",
							size: 0,
							usdc_size: 1,
						},
					],
					pagination: {
						has_more: false,
						limit: 1000,
						offset: 0,
						next_cursor: null,
					},
				}),
		});
		expect(badWallet).toMatchObject({
			ok: false,
			status: 502,
			error: "live_activity_invalid_payload",
		});

		const row = {
			proxy_wallet: WALLET,
			timestamp: IN_WIN_SEC,
			condition_id: "",
			type: "REWARD",
			transaction_hash: "0xdup",
			size: 0,
			usdc_size: 1,
		};
		let pageNum = 0;
		const overlap = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			fetchImpl: async () => {
				pageNum += 1;
				return jsonResponse({
					data: [row],
					pagination: {
						has_more: pageNum === 1,
						limit: 1000,
						offset: 0,
						next_cursor: pageNum === 1 ? "c2" : null,
					},
				});
			},
		});
		expect(overlap).toMatchObject({
			ok: false,
			status: 502,
			error: "live_activity_overlapping_pages",
		});

		const cycle = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			fetchImpl: async () =>
				jsonResponse({
					data: [{ ...row, transaction_hash: `0x${Math.random()}` }],
					pagination: {
						has_more: true,
						limit: 1000,
						offset: 0,
						next_cursor: "same-cursor",
					},
				}),
		});
		expect(cycle).toMatchObject({
			ok: false,
			status: 502,
			error: "live_activity_cursor_cycle",
		});

		const truncated = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			maxPages: 1,
			fetchImpl: async () =>
				jsonResponse({
					data: [row],
					pagination: {
						has_more: true,
						limit: 1000,
						offset: 0,
						next_cursor: "c2",
					},
				}),
		});
		expect(truncated).toMatchObject({
			ok: false,
			status: 422,
			error: "live_activity_truncated",
		});

		const cancelSpy = vi.fn(async () => undefined);
		const http500 = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			fetchImpl: async () =>
				({
					ok: false,
					status: 500,
					body: { cancel: cancelSpy },
				}) as unknown as Response,
		});
		expect(cancelSpy).toHaveBeenCalledOnce();
		expect(http500).toMatchObject({
			ok: false,
			status: 502,
			error: "live_activity_upstream_error",
		});

		const timeoutErr = Object.assign(new Error("timed out"), {
			name: "TimeoutError",
		});
		const timedOut = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			fetchImpl: async () => {
				throw timeoutErr;
			},
		});
		expect(timedOut).toMatchObject({
			ok: false,
			status: 504,
			error: "live_activity_timeout",
		});

		// Frozen `now` snapshot must NOT disable multi-page totalTimeoutMs deadline.
		let tick = 1_000;
		const deadlineHit = await computeBacktestCalibration({
			request: baseReq,
			capability: cap,
			stalePolicy: true,
			now: () => new Date("2026-12-27T18:00:00.000Z"),
			nowMs: () => tick,
			dataApiBounds: { totalTimeoutMs: 5_000, maxPages: 3 },
			fetchImpl: async () => {
				tick += 6_000;
				return jsonResponse({
					data: [{ ...row, transaction_hash: `0xpage-${tick}` }],
					pagination: {
						has_more: true,
						limit: 1000,
						offset: 0,
						next_cursor: `cur-${tick}`,
					},
				});
			},
		});
		expect(deadlineHit).toMatchObject({
			ok: false,
			status: 504,
			error: "live_activity_timeout",
		});

		// Exact maxRows succeeds; maxRows + 1 truncates with 422.
		const exactRows = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			maxRows: 1,
			fetchImpl: async () =>
				jsonResponse({
					data: [row],
					pagination: {
						has_more: false,
						limit: 1000,
						offset: 0,
						next_cursor: null,
					},
				}),
		});
		expect(exactRows.ok).toBe(true);

		const overRows = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			maxRows: 1,
			fetchImpl: async () =>
				jsonResponse({
					data: [row, { ...row, transaction_hash: "0xsecond" }],
					pagination: {
						has_more: false,
						limit: 1000,
						offset: 0,
						next_cursor: null,
					},
				}),
		});
		expect(overRows).toMatchObject({
			ok: false,
			status: 422,
			error: "live_activity_truncated",
		});

		const emptyHasMore = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			fetchImpl: async () =>
				jsonResponse({
					data: [],
					pagination: {
						has_more: true,
						limit: 1000,
						offset: 0,
						next_cursor: "c2",
					},
				}),
		});
		expect(emptyHasMore).toMatchObject({
			ok: false,
			status: 502,
			error: "live_activity_invalid_pagination",
		});

		const longCursor = await fetchLiveActivityUnfiltered({
			wallet: WALLET,
			startSec: IN_WIN_SEC - 10,
			endSec: IN_WIN_SEC + 10,
			fetchImpl: async () =>
				jsonResponse({
					data: [row],
					pagination: {
						has_more: true,
						limit: 1000,
						offset: 0,
						next_cursor: "x".repeat(4_097),
					},
				}),
		});
		expect(longCursor).toMatchObject({
			ok: false,
			status: 502,
			error: "live_activity_invalid_payload",
		});

		// Additional patched-run guards and missing manifest.algorithmId checks.
		const runWithSummaryPatch = makeDoneRun();
		const summaryPatched = await computeBacktestCalibration({
			request: baseReq,
			capability: {
				getRunStatus: async () => ({
					ok: true,
					data: {
						...runWithSummaryPatch,
						summary: runWithSummaryPatch.summary
							? {
									...runWithSummaryPatch.summary,
									patchedFiles: ["app/src/foo.ts"],
								}
							: null,
					},
				}),
			},
			stalePolicy: true,
		});
		expect(summaryPatched).toMatchObject({
			ok: false,
			status: 422,
			error: "patched_run_not_calibratable",
		});
	});
});
