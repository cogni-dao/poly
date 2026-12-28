// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/sandbox-backtest`
 * Purpose: Unit tests for hosted sandbox backtest capability & contract validation.
 * Scope: Uses a fake fetch implementing execd SSE responses; zero network, zero disk state.
 * Invariants: NO_PUSH_TOKEN, FAIL_CLOSED, MAX_ONE_ACTIVE_RUN, NO_SECRETS_IN_OUTPUT.
 * Links: app/src/bootstrap/capabilities/sandbox-backtest.ts, app/src/features/backtest/contract.ts
 * @internal
 */

import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/shared/config", () => ({
	getNodeName: () => "poly",
}));

import { createSandboxBacktestCapability } from "@/bootstrap/capabilities/sandbox-backtest";
import {
	BACKTEST_DETAIL_SENTINEL,
	BACKTEST_LAUNCH_SENTINEL,
	BACKTEST_LIST_SENTINEL,
	BACKTEST_STATUS_SENTINEL,
	BACKTEST_STOP_SENTINEL,
	BacktestStartInputSchema,
	LIVE_ORDERS_REPLAY_NOTE,
	scrubBacktestOutput,
	validateLiveOrdersGzipB64,
} from "@/features/backtest/contract";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const TOKEN = "a".repeat(64);
const ENV = {
	SANDBOX_EXECD_TOKEN: TOKEN,
	SANDBOX_BASE_URL: "https://poly-sandbox-test.cognidao.org",
	APP_BASE_URL: "https://poly-test.cognidao.org",
};

function sseResponse(stdoutText: string): Response {
	const payload = [
		`data: ${JSON.stringify({ type: "stdout", text: stdoutText })}`,
		`data: ${JSON.stringify({ type: "execution_complete" })}`,
		"",
	].join("\n\n");
	return new Response(payload, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

describe("BacktestStartInputSchema", () => {
	it("accepts defaults and rejects shell injection / unknown keys", () => {
		const parsed = BacktestStartInputSchema.parse({});
		expect(parsed.envPrefix).toBe("preview/");
		expect(parsed.maxRoots).toBe(200);
		expect(parsed.config).toContain("maxUnhedgedCostUsd=20");
		expect(parsed.versus).toContain("maxUnhedgedCostUsd=20");
		expect(parsed.waveMb).toBe(768);
		expect(parsed.heapMb).toBe(2048);
		expect(parsed.skipParity).toBe(false);
		expect(parsed.forceParity).toBe(false);

		expect(
			BacktestStartInputSchema.safeParse({
				skipParity: true,
				forceParity: true,
			}).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.parse({ forceParity: true }).forceParity,
		).toBe(true);

		expect(BacktestStartInputSchema.safeParse({ maxRoots: 201 }).success).toBe(
			false,
		);

		expect(
			BacktestStartInputSchema.safeParse({ envPrefix: "preview/;rm -rf /" })
				.success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({ commitSha: "main" }).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({ extraField: true }).success,
		).toBe(false);
		expect(BacktestStartInputSchema.parse({ versus: "" }).versus).toBe("");
	});
});

describe("scrubBacktestOutput", () => {
	it("redacts token and key shapes and enforces tail budget", () => {
		const ghToken = `ghp_${"x".repeat(36)}`;
		const raw = [
			"POLY_TAPE_S3_READ_SECRET=supersecretvalue",
			'{"POLY_TAPE_S3_READ_KEY_ID": "AKIA_JSON_SECRET"}',
			"X-EXECD-ACCESS-TOKEN: execd-secret-val",
			"Authorization: Bearer abcdefghijklmnopqrstuv",
			ghToken,
			"tail-marker",
		].join("\n");
		const scrubbed = scrubBacktestOutput(raw, 500);
		expect(scrubbed).not.toContain("supersecretvalue");
		expect(scrubbed).not.toContain("AKIA_JSON_SECRET");
		expect(scrubbed).not.toContain("execd-secret-val");
		expect(scrubbed).not.toContain("abcdefghijklmnopqrstuv");
		expect(scrubbed).not.toContain("ghp_");
		expect(scrubbed).toContain("tail-marker");
		expect(scrubBacktestOutput("a".repeat(100), 10)).toBe("a".repeat(10));
	});
});

describe("createSandboxBacktestCapability", () => {
	it("returns null when SANDBOX_EXECD_TOKEN or origin is missing", () => {
		expect(
			createSandboxBacktestCapability({
				SANDBOX_EXECD_TOKEN: undefined,
				SANDBOX_BASE_URL: undefined,
				APP_BASE_URL: "https://poly-test.cognidao.org",
			}),
		).toBeNull();
		expect(
			createSandboxBacktestCapability({
				SANDBOX_EXECD_TOKEN: TOKEN,
				SANDBOX_BASE_URL: undefined,
				APP_BASE_URL: undefined,
			}),
		).toBeNull();
	});

	it("launches detached without passing GH_TOKEN or tape secrets in request envs", async () => {
		const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as {
				envs: Record<string, string>;
				command: string;
			};
			const headers = init?.headers as Record<string, string>;
			expect(headers["X-EXECD-ACCESS-TOKEN"]).toBe(TOKEN);
			expect(body.envs.GH_TOKEN).toBeUndefined();
			expect(body.envs.POLY_TAPE_S3_READ_SECRET).toBeUndefined();
			expect(body.envs.SANDBOX_EXECD_TOKEN).toBeUndefined();
			expect(body.envs.BT_RUN_ID).toBe(RUN_ID);
			expect(body.command).toContain("unset SANDBOX_EXECD_TOKEN GH_TOKEN");
			return sseResponse(
				`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
					outcome: "started",
					runId: RUN_ID,
					pid: 4242,
					startedAt: "2026-12-24T00:00:00Z",
				})}`,
			);
		});

		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!cap) throw new Error("expected capability");
		const res = await cap.startRun(BacktestStartInputSchema.parse({}));
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data.runId).toBe(RUN_ID);
			expect(res.data.status).toBe("running");
			expect(res.data.patchSha256).toBeNull();
		}
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("transports valid candidatePatch only in BT_PATCH_B64, never in request.json or logs, and rejects disallowed paths", async () => {
		const validPatch = [
			"diff --git a/app/src/features/algorithms/market-maker/planner/plan.ts b/app/src/features/algorithms/market-maker/planner/plan.ts",
			"--- a/app/src/features/algorithms/market-maker/planner/plan.ts",
			"+++ b/app/src/features/algorithms/market-maker/planner/plan.ts",
			"@@ -1,1 +1,1 @@",
			"-export const a = 1;",
			"+export const a = 2;",
			"",
		].join("\n");
		const logger = { info: vi.fn(), warn: vi.fn() };
		const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as {
				envs: Record<string, string>;
				command: string;
			};
			const reqJson = JSON.parse(
				Buffer.from(body.envs.BT_REQUEST_B64 ?? "", "base64").toString("utf8"),
			) as Record<string, unknown>;
			expect(reqJson.candidatePatch).toBeUndefined();
			expect(typeof reqJson.patchSha256).toBe("string");
			expect(reqJson.patchedFiles).toEqual([
				"app/src/features/algorithms/market-maker/planner/plan.ts",
			]);
			expect(
				Buffer.from(body.envs.BT_PATCH_B64 ?? "", "base64").toString("utf8"),
			).toBe(validPatch);
			expect(body.command).toContain("unset BT_PATCH_B64");
			return sseResponse(
				`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
					outcome: "started",
					runId: RUN_ID,
					pid: 4242,
					startedAt: "2026-12-24T00:00:00Z",
				})}`,
			);
		});

		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: logger as never,
		});
		if (!cap) throw new Error("expected capability");
		const res = await cap.startRun(
			BacktestStartInputSchema.parse({ candidatePatch: validPatch }),
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data.patchSha256).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(JSON.stringify(logger.info.mock.calls)).not.toContain(
			"export const a = 2",
		);

		const badRes = await cap.startRun(
			BacktestStartInputSchema.parse({
				candidatePatch:
					"diff --git a/scripts/quant/planner-replay.ts b/scripts/quant/planner-replay.ts\n--- a/scripts/quant/planner-replay.ts\n+++ b/scripts/quant/planner-replay.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n",
			}),
		);
		expect(badRes.ok).toBe(false);
		if (!badRes.ok) {
			expect(badRes.status).toBe(400);
			expect(badRes.error).toBe("patch_outside_allowlist");
		}
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("fails closed with 503 when sandbox lacks tape credentials", async () => {
		const fetchImpl = vi.fn(async () =>
			sseResponse(
				`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
					outcome: "tape_credentials_missing",
					missing: ["POLY_TAPE_S3_READ_KEY_ID", "POLY_TAPE_S3_READ_SECRET"],
				})}`,
			),
		);
		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!cap) throw new Error("expected capability");
		const res = await cap.startRun(BacktestStartInputSchema.parse({}));
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.status).toBe(503);
			expect(res.error).toBe("tape_credentials_missing");
		}
	});

	it("returns 409 when sandbox reports an active run", async () => {
		const fetchImpl = vi.fn(async () =>
			sseResponse(
				`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
					outcome: "already_running",
					activeRunId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				})}`,
			),
		);
		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!cap) throw new Error("expected capability");
		const res = await cap.startRun(BacktestStartInputSchema.parse({}));
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.status).toBe(409);
			expect(res.error).toBe("backtest_already_running");
			expect(res.activeRunId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
		}
	});

	it("reports process_lost truthfully when running status has dead PID and scrubs logs", async () => {
		const fetchImpl = vi.fn(async () =>
			sseResponse(
				`${BACKTEST_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: {
						runId: RUN_ID,
						status: "running",
						phase: "planner_wave_2",
						commitSha: "a".repeat(40),
						envPrefix: "preview/",
						bootId: "",
						sinceHours: 24,
						startedAt: "2026-12-24T00:00:00Z",
						updatedAt: "2026-12-24T00:05:00Z",
					},
					summary: null,
					logTail: "POLY_TAPE_S3_READ_SECRET=leaked\nOOM killed",
				})}`,
			),
		);
		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!cap) throw new Error("expected capability");
		const res = await cap.getRunStatus(RUN_ID);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data.status).toBe("failed");
			expect(res.data.errorCode).toBe("process_lost");
			expect(res.data.logTail).not.toContain("leaked");
			expect(res.data.logTail).toContain("OOM killed");
		}
	});

	it("handles idempotency replay (deduplicated: true), idempotency conflict (409), listRuns, and stopRun (task.1791071268)", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(
				sseResponse(
					`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
						outcome: "deduplicated",
						runId: RUN_ID,
						status: "done",
						phase: "done",
						startedAt: "2026-12-24T00:00:00Z",
						envPrefix: "preview/",
						sinceHours: 24,
						commitSha: null,
						patchSha256: null,
						manifestSha256: "b".repeat(64),
					})}`,
				),
			)
			.mockResolvedValueOnce(
				sseResponse(
					`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
						outcome: "idempotency_conflict",
						existingRunId: RUN_ID,
					})}`,
				),
			)
			.mockResolvedValueOnce(
				sseResponse(
					`${BACKTEST_LIST_SENTINEL}${JSON.stringify({
						outcome: "ok",
						runs: [
							{
								runId: RUN_ID,
								status: "done",
								phase: "done",
								startedAt: "2026-12-24T00:00:00Z",
								updatedAt: "2026-12-24T00:05:00Z",
								commitSha: null,
								patchSha256: null,
								manifestSha256: "b".repeat(64),
								parentTrialId: null,
								hypothesis: "h1",
								lossTerm: "half_spread",
								changedComponent: "config_only",
							},
						],
					})}`,
				),
			)
			.mockResolvedValueOnce(
				sseResponse(
					`${BACKTEST_STOP_SENTINEL}${JSON.stringify({
						outcome: "stopped",
						runId: RUN_ID,
						status: "stopped",
					})}`,
				),
			)
			.mockResolvedValueOnce(
				sseResponse(
					`${BACKTEST_STOP_SENTINEL}${JSON.stringify({
						outcome: "terminal",
						runId: RUN_ID,
						status: "done",
					})}`,
				),
			)
			.mockResolvedValueOnce(
				sseResponse(
					`${BACKTEST_STOP_SENTINEL}${JSON.stringify({ outcome: "not_found" })}`,
				),
			);

		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			newRunId: () => "22222222-3333-4444-8555-666666666666",
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!cap) throw new Error("expected capability");

		const dedup = await cap.startRun(
			BacktestStartInputSchema.parse({
				trial: { idempotencyKey: "trial-key-0001" },
			}),
		);
		expect(dedup.ok).toBe(true);
		if (dedup.ok) {
			expect(dedup.data.runId).toBe(RUN_ID);
			expect(dedup.data.deduplicated).toBe(true);
		}

		const conflict = await cap.startRun(
			BacktestStartInputSchema.parse({
				sinceHours: 12,
				trial: { idempotencyKey: "trial-key-0001" },
			}),
		);
		expect(conflict.ok).toBe(false);
		if (!conflict.ok) {
			expect(conflict.status).toBe(409);
			expect(conflict.error).toBe("idempotency_conflict");
			expect(conflict.existingRunId).toBe(RUN_ID);
			expect(conflict.activeRunId).toBeUndefined();
		}

		const listed = await cap.listRuns(10);
		expect(listed.ok).toBe(true);
		if (listed.ok) {
			expect(listed.data.runs).toHaveLength(1);
			expect(listed.data.runs[0]?.hypothesis).toBe("h1");
		}
		expect((await cap.listRuns(51)).ok).toBe(false);

		const stopped = await cap.stopRun(RUN_ID);
		expect(stopped).toEqual({
			ok: true,
			data: { runId: RUN_ID, status: "stopped", stopped: true },
		});
		const terminal = await cap.stopRun(RUN_ID);
		expect(terminal).toEqual({
			ok: true,
			data: { runId: RUN_ID, status: "done", stopped: false },
		});
		const missing = await cap.stopRun(RUN_ID);
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.status).toBe(404);
	});

	it("forwards replayEngine: catalog in requestPayload, manifest, and start log (task.1791071270)", async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as {
				envs: Record<string, string>;
			};
			const reqJson = JSON.parse(
				Buffer.from(body.envs.BT_REQUEST_B64 ?? "", "base64").toString("utf8"),
			) as Record<string, unknown>;
			const manifestJson = JSON.parse(
				Buffer.from(body.envs.BT_MANIFEST_B64 ?? "", "base64").toString("utf8"),
			) as Record<string, unknown>;
			expect(reqJson.replayEngine).toBe("catalog");
			expect(manifestJson.replayEngine).toBe("catalog");
			return sseResponse(
				`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
					outcome: "started",
					runId: RUN_ID,
					pid: 4242,
					startedAt: "2026-12-24T00:00:00Z",
				})}`,
			);
		});

		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: logger as never,
		});
		if (!cap) throw new Error("expected capability");

		const res = await cap.startRun(
			BacktestStartInputSchema.parse({ replayEngine: "catalog" }),
		);
		expect(res.ok).toBe(true);
		expect(logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				replayEngine: "catalog",
			}),
			expect.any(String),
		);
	});

	it("evaluates fail-closed developmentReadings on catalog status responses (task.1791071273)", async () => {
		const manifestSha = "c".repeat(64);
		const manifest = {
			schemaVersion: 1 as const,
			manifestSha256: manifestSha,
			requestDigest: "d".repeat(64),
			runId: RUN_ID,
			createdAt: "2026-12-24T00:00:00Z",
			commitSha: null,
			patchSha256: null,
			patchedFiles: [],
			config: "R",
			versus: "R,requoteTicks=4;R,velocityPauseCents=20",
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			maxRoots: 200,
			heapMb: 2048,
			waveMb: 768,
			replayEngine: "catalog" as const,
			skipParity: true,
			forceParity: false,
			trial: null,
		};
		const cleanHealth = {
			bootChanges: 0,
			tapeGaps: 0,
			feedGapUnknownEvents: 0,
			readErrors: 0,
			instrumentUpdates: 4,
			bookResets: 0,
			stateLostEvents: 0,
			accountFaults: 0,
			placeRefused: 0,
		};
		const baseSummary = {
			runId: RUN_ID,
			status: "done" as const,
			commitSha: null,
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			config: "R",
			versus: "R,requoteTicks=4;R,velocityPauseCents=20",
			heapMb: 2048,
			waveMb: 768,
			replayEngine: "catalog" as const,
			sidecarPeakKb: 256000,
			waves: 1,
			maxWaveBytes: 0,
			convertPeakKb: null,
			replayPeakKb: 256000,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 10,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 1,
			startedAt: "2026-12-24T00:00:00Z",
			finishedAt: "2026-12-24T00:00:01Z",
		};
		const refArm = {
			spec: "R",
			hash: "1".repeat(64),
			fillsCount: 10,
			marketsWithFills: 4,
			settledMarkets: 4,
			totalMarkets: 4,
			settledNetUsdc: -2,
			unsettledMarkets: 0,
			markout60sMeanCents: -1,
			markout300sMeanCents: null,
			feesUsdc: 0.2,
			makerRebateUsdc: 0.05,
		};
		const makeStatusResp = (summary: Record<string, unknown>) =>
			sseResponse(
				`${BACKTEST_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: { runId: RUN_ID, status: "done", phase: "done" },
					summary,
					manifest,
					logTail: "",
				})}`,
			);

		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: cleanHealth,
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 1.5 },
						{ ...refArm, spec: "R,velocityPauseCents=20", settledNetUsdc: -3 },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: { ...cleanHealth, tapeGaps: 1 },
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 5 },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: null,
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 5 },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: cleanHealth,
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: null },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: { ...cleanHealth, stateLostEvents: 1 },
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 5 },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: { ...cleanHealth, feedGapUnknownEvents: 2 },
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 5 },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: cleanHealth,
					catalogArms: [
						{ ...refArm, settledMarkets: 0, settledNetUsdc: 0 },
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 5 },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: cleanHealth,
					catalogArms: [
						refArm,
						{
							...refArm,
							spec: "R,requoteTicks=4",
							totalMarkets: 5,
							settledNetUsdc: 5,
						},
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: {
						...cleanHealth,
						accountFaults: Number.MAX_SAFE_INTEGER,
						readErrors: Number.MAX_SAFE_INTEGER,
					},
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 5 },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...baseSummary,
					catalogHealth: {
						...cleanHealth,
						gammaRefreshOk: false,
						gammaRefreshErrors: 0,
					},
					catalogArms: [
						refArm,
						{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: 5 },
					],
				}),
			);

		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!cap) throw new Error("expected capability");

		const cleanRes = await cap.getRunStatus(RUN_ID);
		expect(cleanRes.ok).toBe(true);
		if (cleanRes.ok) {
			expect(cleanRes.data.developmentReadings).toHaveLength(2);
			expect(cleanRes.data.developmentReadings?.[0]?.reading.verdict).toBe(
				"advance_to_paper",
			);
			expect(
				cleanRes.data.developmentReadings?.[0]?.reading.note,
			).not.toContain("feed_gap_unknown");
			expect(cleanRes.data.developmentReadings?.[1]?.reading.verdict).toBe(
				"reject",
			);
		}

		const faultRes = await cap.getRunStatus(RUN_ID);
		expect(faultRes.ok).toBe(true);
		if (faultRes.ok) {
			const r = faultRes.data.developmentReadings?.[0]?.reading;
			expect(r?.verdict).toBe("unavailable");
			expect(r?.refusalReasons).toContain("replay_faults_present");
		}

		const noHealthRes = await cap.getRunStatus(RUN_ID);
		expect(noHealthRes.ok).toBe(true);
		if (noHealthRes.ok) {
			const r = noHealthRes.data.developmentReadings?.[0]?.reading;
			expect(r?.verdict).toBe("unavailable");
			expect(r?.refusalReasons).toContain("missing_lineage");
		}

		const nullNetRes = await cap.getRunStatus(RUN_ID);
		expect(nullNetRes.ok).toBe(true);
		if (nullNetRes.ok) {
			const r = nullNetRes.data.developmentReadings?.[0]?.reading;
			expect(r?.verdict).toBe("unavailable");
			expect(r?.refusalReasons).toContain("insufficient_settled_markets");
		}

		const stateLostRes = await cap.getRunStatus(RUN_ID);
		expect(stateLostRes.ok).toBe(true);
		if (stateLostRes.ok) {
			const r = stateLostRes.data.developmentReadings?.[0]?.reading;
			expect(r?.verdict).toBe("unavailable");
			expect(r?.refusalReasons).toContain("replay_faults_present");
		}

		// Benign live-WS feedGapUnknownEvents alone must not hard-refuse; surface loudly in note.
		const feedGapOnlyRes = await cap.getRunStatus(RUN_ID);
		expect(feedGapOnlyRes.ok).toBe(true);
		if (feedGapOnlyRes.ok) {
			const r = feedGapOnlyRes.data.developmentReadings?.[0]?.reading;
			expect(r?.verdict).toBe("advance_to_paper");
			expect(r?.refusalReasons).toEqual([]);
			expect(r?.relativeDelta).toBe(7);
			expect(r?.absoluteReferenceNet).toBe(-2);
			expect(r?.absoluteChallengerNet).toBe(5);
			expect(r?.note).toContain("feed_gap_unknown");
			expect(r?.note).toContain("2");
		}

		for (const expectedReason of [
			"insufficient_settled_markets",
			"missing_lineage",
			"missing_lineage",
			"replay_faults_present",
		]) {
			const res = await cap.getRunStatus(RUN_ID);
			expect(res.ok).toBe(true);
			if (res.ok) {
				const r = res.data.developmentReadings?.[0]?.reading;
				expect(r?.verdict).toBe("unavailable");
				expect(r?.refusalReasons).toContain(expectedReason);
			}
		}
	});

	it("keeps accountFaults/readErrors/tapeGaps/gammaRefreshErrors fatal and validates feedGapUnknownEvents (bug.5361)", async () => {
		const manifestSha = "c".repeat(64);
		const manifest = {
			schemaVersion: 1 as const,
			manifestSha256: manifestSha,
			requestDigest: "d".repeat(64),
			runId: RUN_ID,
			createdAt: "2026-12-24T00:00:00Z",
			commitSha: null,
			patchSha256: null,
			patchedFiles: [],
			config: "R",
			versus: "R,requoteTicks=4",
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			maxRoots: 200,
			heapMb: 2048,
			waveMb: 768,
			replayEngine: "catalog" as const,
			skipParity: true,
			forceParity: false,
			trial: null,
		};
		const cleanHealth = {
			bootChanges: 0,
			tapeGaps: 0,
			feedGapUnknownEvents: 0,
			readErrors: 0,
			instrumentUpdates: 4,
			bookResets: 0,
			stateLostEvents: 0,
			accountFaults: 0,
			placeRefused: 0,
		};
		const baseSummary = {
			runId: RUN_ID,
			status: "done" as const,
			commitSha: null,
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			config: "R",
			versus: "R,requoteTicks=4",
			heapMb: 2048,
			waveMb: 768,
			replayEngine: "catalog" as const,
			sidecarPeakKb: 256000,
			waves: 1,
			maxWaveBytes: 0,
			convertPeakKb: null,
			replayPeakKb: 256000,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 10,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 1,
			startedAt: "2026-12-24T00:00:00Z",
			finishedAt: "2026-12-24T00:00:01Z",
		};
		const refArm = {
			spec: "R",
			hash: "1".repeat(64),
			fillsCount: 10,
			marketsWithFills: 4,
			settledMarkets: 4,
			totalMarkets: 4,
			settledNetUsdc: -2,
			unsettledMarkets: 0,
			markout60sMeanCents: -1,
			markout300sMeanCents: null,
			feesUsdc: 0.2,
			makerRebateUsdc: 0.05,
		};
		const makeStatusResp = (
			catalogHealth: Record<string, unknown>,
			chalNet = 5,
		) =>
			sseResponse(
				`${BACKTEST_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: { runId: RUN_ID, status: "done", phase: "done" },
					summary: {
						...baseSummary,
						catalogHealth,
						catalogArms: [
							refArm,
							{ ...refArm, spec: "R,requoteTicks=4", settledNetUsdc: chalNet },
						],
					},
					manifest,
					logTail: "",
				})}`,
			);

		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(
				makeStatusResp({ ...cleanHealth, accountFaults: 1 }),
			)
			.mockResolvedValueOnce(makeStatusResp({ ...cleanHealth, readErrors: 1 }))
			.mockResolvedValueOnce(
				makeStatusResp({
					...cleanHealth,
					gammaRefreshOk: true,
					gammaRefreshErrors: 1,
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...cleanHealth,
					tapeGaps: 1,
					feedGapUnknownEvents: 5,
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({ ...cleanHealth, feedGapUnknownEvents: 3 }, -3),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...cleanHealth,
					feedGapUnknownEvents: Number.MAX_SAFE_INTEGER + 1,
				}),
			)
			.mockResolvedValueOnce(
				makeStatusResp({
					...cleanHealth,
					feedGapUnknownEvents: -1,
				}),
			);

		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchImpl as unknown as typeof fetch,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!cap) throw new Error("expected capability");

		// accountFaults=1, readErrors=1, gammaRefreshErrors=1 (with gammaRefreshOk=true) stay fatal.
		for (let i = 0; i < 3; i += 1) {
			const res = await cap.getRunStatus(RUN_ID);
			expect(res.ok).toBe(true);
			if (res.ok) {
				const r = res.data.developmentReadings?.[0]?.reading;
				expect(r?.verdict).toBe("unavailable");
				expect(r?.refusalReasons).toContain("replay_faults_present");
			}
		}

		// Combined tapeGaps + feedGapUnknownEvents stays fatal and still warns in note.
		const comboRes = await cap.getRunStatus(RUN_ID);
		expect(comboRes.ok).toBe(true);
		if (comboRes.ok) {
			const r = comboRes.data.developmentReadings?.[0]?.reading;
			expect(r?.verdict).toBe("unavailable");
			expect(r?.refusalReasons).toContain("replay_faults_present");
			expect(r?.note).toContain("feed_gap_unknown");
			expect(r?.note).toContain("5");
		}

		// Losing challenger with feedGapUnknownEvents still rejects and surfaces warning.
		const rejectRes = await cap.getRunStatus(RUN_ID);
		expect(rejectRes.ok).toBe(true);
		if (rejectRes.ok) {
			const r = rejectRes.data.developmentReadings?.[0]?.reading;
			expect(r?.verdict).toBe("reject");
			expect(r?.refusalReasons).toEqual([]);
			expect(r?.note).toContain("feed_gap_unknown");
			expect(r?.note).toContain("3");
		}

		// Overflow and negative feedGapUnknownEvents are rejected by BacktestSummarySchema (fail closed).
		for (let i = 0; i < 2; i += 1) {
			const invalidRes = await cap.getRunStatus(RUN_ID);
			expect(invalidRes.ok).toBe(true);
			if (invalidRes.ok) {
				expect(invalidRes.data.summary).toBeNull();
				expect(invalidRes.data.developmentReadings).toBeUndefined();
			}
		}
	});

	it("hydrates multi-chunk gzipped markets/eventNets and opt-in fills while failing soft on bad artifacts", async () => {
		const armSpec = "RN1_V2";
		const armHash = "a".repeat(64);
		// Build >15 KiB compressed payload to prove multi-chunk reassembly under 32 KiB execd cap.
		const manyMarkets = Array.from({ length: 400 }, (_, idx) => ({
			conditionId: `0x${((idx + 1) * 0x9e3779b1).toString(16).padStart(16, "0")}${idx.toString(16).padStart(48, "0")}`,
			eventSlug: `nba-team-a-team-b-${idx}-2026-12-20-${((idx + 1) * 2654435761).toString(16)}`,
			slug: `nba-team-a-team-b-${idx}-spread-${((idx + 1) * 97812345).toString(36)}`,
			sport: "nba",
			marketType: "moneyline",
			negRisk: idx % 2 === 0,
			volumeUsd: 1000 + idx * 17.25,
			liquidityUsd: 250 + idx * 3.5,
			settled: true,
			winnerTokenId: `${1000 + idx}`,
			fills: 1,
			costUsdc: 2.5 + idx * 0.001,
			valueUsdc: 5,
			netUsdc: 2.5 - idx * 0.001,
			feesUsdc: 0.05,
			makerRebateUsdc: 0.1,
			held: [
				{
					tokenId: `${1000 + idx}`,
					outcome: "Yes",
					shares: 5,
					costUsdc: 2.5 + idx * 0.001,
				},
			],
			markout60sMeanCents: 1.1,
			markout300sMeanCents: null,
		}));
		const detailGz = gzipSync(
			JSON.stringify({
				schemaVersion: 1,
				arms: [
					{
						spec: armSpec,
						hash: armHash,
						eventNets: [
							{
								eventSlug: "nba-team-a-team-b-0-2026-12-20-0",
								net: 2.5,
								settledMarkets: 1,
								markets: 1,
								fills: 1,
							},
						],
						markets: manyMarkets,
					},
				],
			}),
		);
		expect(detailGz.length).toBeGreaterThan(15_000);

		const fillsGz = gzipSync(
			JSON.stringify({
				schemaVersion: 1,
				arms: [
					{
						spec: armSpec,
						hash: armHash,
						fills: [
							{
								t: 1_766_200_000_000,
								conditionId: `0x${"0".repeat(64)}`,
								tokenId: "1000",
								price: 0.5,
								shares: 5,
								markout60sCents: 1.1,
								markout300sCents: null,
							},
						],
					},
				],
			}),
		);

		const baseSummary = {
			runId: RUN_ID,
			status: "done" as const,
			commitSha: null,
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			config: armSpec,
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			replayEngine: "catalog" as const,
			catalogHealth: null,
			sidecarPeakKb: 1000,
			catalogArms: [
				{
					spec: armSpec,
					hash: armHash,
					fillsCount: 1,
					marketsWithFills: 1,
					settledMarkets: 180,
					totalMarkets: 180,
					settledNetUsdc: 400,
					unsettledMarkets: 0,
					markout60sMeanCents: 1.1,
					markout300sMeanCents: null,
					feesUsdc: 9,
					makerRebateUsdc: 18,
				},
			],
			waves: 1,
			maxWaveBytes: 0,
			convertPeakKb: null,
			replayPeakKb: 1000,
			parityPeakKb: null,
			parityExit: 0,
			parity: null,
			tapeBytes: 10,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 10,
			startedAt: "2026-12-24T00:00:00Z",
			finishedAt: "2026-12-24T00:00:10Z",
		};

		const makeChunkHandler = (
			dBuf: Buffer,
			fBuf: Buffer,
			corruptDetail = false,
		) =>
			vi.fn(async (_url: unknown, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					envs: Record<string, string>;
				};
				if (body.envs.BT_DETAIL_KIND) {
					const src = body.envs.BT_DETAIL_KIND === "fills" ? fBuf : dBuf;
					const off = Number(body.envs.BT_OFFSET);
					const len = Number(body.envs.BT_LENGTH);
					const slice = src.subarray(off, off + len);
					const b64 =
						corruptDetail && body.envs.BT_DETAIL_KIND === "markets"
							? "!!!invalid!!!"
							: slice.toString("base64");
					const line = `${BACKTEST_DETAIL_SENTINEL}${JSON.stringify({
						outcome: "ok",
						totalBytes: src.length,
						offset: off,
						b64,
					})}`;
					expect(line.length).toBeLessThan(32_768);
					return sseResponse(line);
				}
				return sseResponse(
					`${BACKTEST_STATUS_SENTINEL}${JSON.stringify({
						outcome: "found",
						alive: false,
						status: { runId: RUN_ID, status: "done", phase: "done" },
						summary: baseSummary,
						manifest: null,
						detailBytes: dBuf.length,
						fillsBytes: fBuf.length,
						logTail: "",
					})}`,
				);
			});

		// 1. Default includes markets + eventNets across multiple chunks, omits fills.
		const fetchDefault = makeChunkHandler(detailGz, fillsGz);
		const capDefault = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchDefault as unknown as typeof fetch,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!capDefault) throw new Error("expected capability");
		const resDefault = await capDefault.getRunStatus(RUN_ID);
		expect(resDefault.ok).toBe(true);
		if (resDefault.ok) {
			expect(resDefault.data.summary?.catalogDetailStatus).toBe("included");
			expect(resDefault.data.summary?.catalogFillsStatus).toBe("omitted");
			expect(resDefault.data.summary?.catalogArms?.[0]?.markets).toHaveLength(
				400,
			);
			expect(resDefault.data.summary?.catalogArms?.[0]?.eventNets).toHaveLength(
				1,
			);
			expect(resDefault.data.summary?.catalogArms?.[0]?.fills).toBeUndefined();
		}
		expect(fetchDefault.mock.calls.length).toBeGreaterThanOrEqual(3);

		// 2. includeMarkets=false, includeFills=false makes exactly 1 execd call.
		const fetchSummary = makeChunkHandler(detailGz, fillsGz);
		const capSummary = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchSummary as unknown as typeof fetch,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!capSummary) throw new Error("expected capability");
		const resSummary = await capSummary.getRunStatus(RUN_ID, {
			includeMarkets: false,
			includeFills: false,
		});
		expect(fetchSummary).toHaveBeenCalledTimes(1);
		expect(resSummary.ok).toBe(true);
		if (resSummary.ok) {
			expect(resSummary.data.summary?.catalogDetailStatus).toBe("omitted");
			expect(resSummary.data.summary?.catalogFillsStatus).toBe("omitted");
			expect(
				resSummary.data.summary?.catalogArms?.[0]?.markets,
			).toBeUndefined();
		}

		// 3. includeMarkets=true, includeFills=true with corrupt detail fails soft on detail while still loading fills.
		const warn = vi.fn();
		const fetchPartial = makeChunkHandler(detailGz, fillsGz, true);
		const capPartial = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchPartial as unknown as typeof fetch,
			logger: { info: vi.fn(), warn } as never,
		});
		if (!capPartial) throw new Error("expected capability");
		const resPartial = await capPartial.getRunStatus(RUN_ID, {
			includeMarkets: true,
			includeFills: true,
		});
		expect(resPartial.ok).toBe(true);
		if (resPartial.ok) {
			expect(resPartial.data.summary?.catalogDetailStatus).toBe("unavailable");
			expect(resPartial.data.summary?.catalogFillsStatus).toBe("included");
			expect(resPartial.data.summary?.catalogArms?.[0]?.fills).toHaveLength(1);
		}
		expect(warn).toHaveBeenCalled();

		// 4. Oversized compressed payload skips chunk calls and fails soft.
		const fetchOversize = vi.fn(async () =>
			sseResponse(
				`${BACKTEST_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: { runId: RUN_ID, status: "done", phase: "done" },
					summary: baseSummary,
					manifest: null,
					detailBytes: 500 * 1024,
					fillsBytes: 0,
					logTail: "",
				})}`,
			),
		);
		const capOversize = createSandboxBacktestCapability(ENV, {
			fetchImpl: fetchOversize as unknown as typeof fetch,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!capOversize) throw new Error("expected capability");
		const resOversize = await capOversize.getRunStatus(RUN_ID);
		expect(fetchOversize).toHaveBeenCalledTimes(1);
		expect(resOversize.ok).toBe(true);
		if (resOversize.ok) {
			expect(resOversize.data.summary?.catalogDetailStatus).toBe("unavailable");
		}
	});

	it("validates, stages, isolates recorder, and hydrates liveOrdersReplay runs", async () => {
		const validLine = JSON.stringify({
			order_id: "ord-1",
			observed_at: "2026-12-25T10:00:00.000Z",
		});
		const gz = gzipSync(Buffer.from(`${validLine}\n`, "utf8"));
		const b64 = gz.toString("base64");
		expect(validateLiveOrdersGzipB64(b64).ok).toBe(true);
		expect(validateLiveOrdersGzipB64("not-gzip!!!").ok).toBe(false);
		expect(
			validateLiveOrdersGzipB64(Buffer.from("plain").toString("base64")).ok,
		).toBe(false);
		expect(
			validateLiveOrdersGzipB64(
				gzipSync(
					Buffer.from('{"observed_at":"2026-12-25T10:00:00Z"}\n'),
				).toString("base64"),
			).ok,
		).toBe(false);

		// Mutual exclusivity with candidatePatch and datasetId.
		expect(
			BacktestStartInputSchema.safeParse({
				datasetId: "ds-1",
				liveOrdersReplay: { liveOrdersGzipB64: b64 },
			}).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({
				liveOrdersReplay: {
					liveOrdersGzipB64: b64,
					latencyProfiles: [
						{ name: "dup", place_offset_ms: 0, cancel_offset_ms: 0 },
						{ name: "dup", place_offset_ms: 10, cancel_offset_ms: 0 },
					],
				},
			}).success,
		).toBe(false);

		// Bad gzip refuses synchronously with zero execd calls.
		const badFetch = vi.fn();
		const badCap = createSandboxBacktestCapability(ENV, {
			fetchImpl: badFetch as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!badCap) throw new Error("expected capability");
		const badStart = await badCap.startRun(
			BacktestStartInputSchema.parse({
				liveOrdersReplay: {
					liveOrdersGzipB64: Buffer.from("nope").toString("base64"),
				},
			}),
		);
		expect(badStart.ok).toBe(false);
		if (!badStart.ok) expect(badStart.status).toBe(400);
		expect(badFetch).not.toHaveBeenCalled();

		// Valid run stages chunk, strips raw payload from request.json, skips recorder.onStart.
		const onStart = vi.fn(async () => undefined);
		const onStatus = vi.fn(async () => undefined);
		const seenBodies: Array<Record<string, unknown>> = [];
		const okFetch = vi.fn(async (_url: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				envs?: Record<string, string>;
				command?: string;
			};
			seenBodies.push(body);
			if (body.envs?.BT_CHUNK_INDEX !== undefined) {
				return sseResponse("");
			}
			if (body.envs?.BT_LIVE_ORDERS_SHA256) {
				return sseResponse(
					`${BACKTEST_LAUNCH_SENTINEL}${JSON.stringify({
						outcome: "started",
						runId: RUN_ID,
						pid: 4242,
						startedAt: "2026-12-28T00:00:00Z",
					})}`,
				);
			}
			throw new Error("unexpected command");
		});
		const cap = createSandboxBacktestCapability(ENV, {
			fetchImpl: okFetch as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
			recorder: { onStart, onStatus },
		});
		if (!cap) throw new Error("expected capability");
		const started = await cap.startRun(
			BacktestStartInputSchema.parse({
				liveOrdersReplay: { liveOrdersGzipB64: b64 },
			}),
		);
		expect(started.ok).toBe(true);
		expect(onStart).not.toHaveBeenCalled();
		expect(seenBodies).toHaveLength(2);
		const launchEnvs = (seenBodies[1]?.envs ?? {}) as Record<string, string>;
		const reqDecoded = JSON.parse(
			Buffer.from(launchEnvs.BT_REQUEST_B64 ?? "", "base64").toString("utf8"),
		) as Record<string, unknown>;
		expect(reqDecoded.liveOrdersReplay).toMatchObject({
			liveOrdersFile: "live-orders.jsonl.gz",
			liveOrdersLineCount: 1,
		});
		expect(JSON.stringify(reqDecoded)).not.toContain("liveOrdersGzipB64");

		// Chunk failure triggers cleanup and releases launchInFlight.
		let callN = 0;
		const failChunkFetch = vi.fn(async (_url: string, init?: RequestInit) => {
			callN += 1;
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				envs?: Record<string, string>;
			};
			seenBodies.push(body);
			if (callN === 1) {
				return new Response(
					`data: ${JSON.stringify({ type: "error", error: { ename: "CommandExecError", evalue: "1" } })}\n\n`,
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}
			return sseResponse("");
		});
		const failCap = createSandboxBacktestCapability(ENV, {
			fetchImpl: failChunkFetch as unknown as typeof fetch,
			newRunId: () => RUN_ID,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
		});
		if (!failCap) throw new Error("expected capability");
		const failStart = await failCap.startRun(
			BacktestStartInputSchema.parse({
				liveOrdersReplay: { liveOrdersGzipB64: b64 },
			}),
		);
		expect(failStart.ok).toBe(false);
		expect(failChunkFetch).toHaveBeenCalledTimes(2); // stage + cleanup

		// Status on liveOrdersReplay uses LIVE_ORDERS_REPLAY_NOTE, skips recorder.onStatus, hydrates includeLiveReplay.
		const recGz = gzipSync(Buffer.from(`${validLine}\n`, "utf8"));
		const liveSummary = {
			runId: RUN_ID,
			status: "done",
			commitSha: null,
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			config: "R",
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			replayEngine: "catalog",
			waves: 0,
			maxWaveBytes: 0,
			convertPeakKb: null,
			replayPeakKb: null,
			parityPeakKb: null,
			parityExit: 0,
			parityStatus: "skipped",
			parity: null,
			liveOrderReplay: {
				mode: "live_orders",
				live_orders_total: 1,
				dual_bounds: true,
				queue_position: true,
				matrix: [],
			},
			tapeBytes: 100,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 1,
			startedAt: "2026-12-28T00:00:00Z",
			finishedAt: "2026-12-28T00:00:01Z",
		};
		const statusFetch = vi.fn(async (_url: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				envs?: Record<string, string>;
			};
			if (body.envs?.BT_DETAIL_KIND === "liveReplay") {
				return sseResponse(
					`${BACKTEST_DETAIL_SENTINEL}${JSON.stringify({
						outcome: "ok",
						totalBytes: recGz.length,
						offset: 0,
						b64: recGz.toString("base64"),
					})}`,
				);
			}
			return sseResponse(
				`${BACKTEST_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: { runId: RUN_ID, status: "done", phase: "done" },
					summary: liveSummary,
					manifest: null,
					detailBytes: 0,
					fillsBytes: 0,
					liveReplayBytes: recGz.length,
					logTail: "",
				})}`,
			);
		});
		const statusCap = createSandboxBacktestCapability(ENV, {
			fetchImpl: statusFetch as unknown as typeof fetch,
			logger: { info: vi.fn(), warn: vi.fn() } as never,
			recorder: { onStatus },
		});
		if (!statusCap) throw new Error("expected capability");
		const polled = await statusCap.getRunStatus(RUN_ID, {
			includeMarkets: false,
			includeFills: false,
			includeLiveReplay: true,
		});
		expect(polled.ok).toBe(true);
		expect(onStatus).not.toHaveBeenCalled();
		if (polled.ok) {
			expect(polled.data.note).toBe(LIVE_ORDERS_REPLAY_NOTE);
			expect(polled.data.liveReplayRecordsStatus).toBe("included");
			expect(polled.data.liveReplayRecords).toHaveLength(1);
		}
	});
});
