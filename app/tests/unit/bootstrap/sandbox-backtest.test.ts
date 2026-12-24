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

import { describe, expect, it, vi } from "vitest";

vi.mock("@/shared/config", () => ({
	getNodeName: () => "poly",
}));

import { createSandboxBacktestCapability } from "@/bootstrap/capabilities/sandbox-backtest";
import {
	BACKTEST_LAUNCH_SENTINEL,
	BACKTEST_LIST_SENTINEL,
	BACKTEST_STATUS_SENTINEL,
	BACKTEST_STOP_SENTINEL,
	BacktestStartInputSchema,
	scrubBacktestOutput,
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

		for (const expectedReason of [
			"replay_faults_present",
			"replay_faults_present",
			"insufficient_settled_markets",
			"missing_lineage",
			"missing_lineage",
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
});
