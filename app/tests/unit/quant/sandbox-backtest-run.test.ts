// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/quant/sandbox-backtest-run`
 * Purpose: Unit tests for the hosted zero-CI backtest CLI (`scripts/quant/sandbox-backtest-run.ts`).
 * Scope: Uses injectable fake fetch/stdout/stderr/sleep/gitDiff; zero network calls.
 * Invariants: FAIL_FAST_PREFLIGHT, NO_SECRETS_IN_OUTPUT, STRICT_TRANSPORT, REPLAY_CHOOSES_NEVER_JUDGES.
 * Links: scripts/quant/sandbox-backtest-run.ts, app/src/features/backtest/contract.ts
 * @internal
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	normalizeOrigin,
	parseCliArgs,
	readResponseTextBounded,
	redactSecret,
	runCli,
} from "../../../../scripts/quant/sandbox-backtest-run";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const MANIFEST_SHA = "a".repeat(64);
const API_KEY = "cogni_ag_sk_v1_supersecretapikey123456";

const VALID_PLAN_PATH =
	"app/src/features/algorithms/market-maker/planner/plan.ts";

function makePatch(filePath: string): string {
	return [
		`diff --git a/${filePath} b/${filePath}`,
		`--- a/${filePath}`,
		`+++ b/${filePath}`,
		"@@ -1,1 +1,1 @@",
		"-export const x = 1;",
		"+export const x = 2;",
		"",
	].join("\n");
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeRecorder() {
	const out: string[] = [];
	const err: string[] = [];
	return {
		out,
		err,
		stdout: (line: string) => out.push(line),
		stderr: (line: string) => err.push(line),
	};
}

describe("parseCliArgs & normalizeOrigin", () => {
	it("defaults replayEngine to catalog and allows loopback http only", () => {
		const args = parseCliArgs([]);
		expect(args.replayEngine).toBe("catalog");
		expect(args.mode).toBe("run");
		expect(args.pollMs).toBe(15_000);
		expect(args.timeoutS).toBe(3_600);
		expect(args.include).toBe("summary");

		expect(normalizeOrigin("https://poly.cognidao.org/")).toBe(
			"https://poly.cognidao.org",
		);
		expect(normalizeOrigin("http://localhost:3000")).toBe(
			"http://localhost:3000",
		);
		expect(normalizeOrigin("http://127.0.0.1:4100")).toBe(
			"http://127.0.0.1:4100",
		);
		expect(normalizeOrigin("http://[::1]:4100")).toBe("http://[::1]:4100");
	});

	it("allows empty string --versus '' while still rejecting missing or flag-valued --versus", () => {
		expect(parseCliArgs(["--versus", ""]).versus).toBe("");
		expect(() => parseCliArgs(["--versus"])).toThrow();
		expect(() => parseCliArgs(["--versus", "--json"])).toThrow();
	});

	it("rejects conflicting flags, remote http, query/fragment, creds, empty values, and invalid UUIDs", () => {
		const invalidCases: string[][] = [
			["--patch-file", "a.patch", "--git-diff"],
			["--status", RUN_ID, "--stop", RUN_ID],
			["--dry-run", "--status", RUN_ID],
			["--dry-run", "--stop", RUN_ID],
			["--no-wait", "--dry-run"],
			["--wait", RUN_ID, "--status", RUN_ID],
			["--wait", RUN_ID, "--stop", RUN_ID],
			["--wait", RUN_ID, "--dry-run"],
			["--wait", RUN_ID, "--no-wait"],
			["--wait", "not-a-uuid"],
			["--include", "markets", "--dry-run"],
			["--include", "markets", "--stop", RUN_ID],
			["--include", "markets", "--no-wait"],
			["--include", "summary,markets"],
			["--include", "bogus"],
			["--include", "markets", "--include", "fills"],
			["--dataset-id", "rn1-overlap-v1", "--wait", RUN_ID],
			["--dataset-split", "val", "--status", RUN_ID],
			["--confirm-lockbox", "--stop", RUN_ID],
			["--origin", "http://poly.cognidao.org"],
			["--origin", "https://poly.cognidao.org?foo=1"],
			["--origin", "https://poly.cognidao.org#frag"],
			["--origin", "https://user:pass@poly.cognidao.org"],
			["--origin", "https://poly.cognidao.org/api"],
			["--config", ""],
			["--since-hours", ""],
			["--poll-ms", "0"],
			["--timeout-s", "-5"],
			["--status", "not-a-uuid"],
			["--stop", "../escape"],
			["--replay-engine", "unknown"],
			["--bogus-flag"],
		];
		for (const argv of invalidCases) {
			expect(() => parseCliArgs(argv), argv.join(" ")).toThrow();
		}
	});
});

describe("runCli", () => {
	it("supports --dry-run with valid patch without auth or HTTP calls, and rejects out-of-allowlist patches", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bt-cli-"));
		try {
			const goodPatch = join(dir, "good.patch");
			const badPatch = join(dir, "bad.patch");
			const symPatch = join(dir, "sym.patch");
			writeFileSync(goodPatch, makePatch(VALID_PLAN_PATH), "utf8");
			writeFileSync(
				badPatch,
				makePatch("scripts/quant/planner-replay.ts"),
				"utf8",
			);
			symlinkSync(goodPatch, symPatch);

			const fetchImpl = vi.fn();
			const okRec = makeRecorder();
			const okRes = await runCli(
				[
					"--dry-run",
					"--json",
					"--patch-file",
					goodPatch,
					"--parent-trial",
					RUN_ID,
					"--idempotency-key",
					"trial-key-0001",
					"--hypothesis",
					"Raise minHalfSpreadCents",
					"--loss-term",
					"adverse_markout",
					"--changed-component",
					"algorithm",
				],
				{
					env: {},
					cwd: dir,
					fetchImpl: fetchImpl as unknown as typeof fetch,
					...okRec,
				},
			);
			expect(okRes.exitCode).toBe(0);
			expect(fetchImpl).not.toHaveBeenCalled();
			const parsed = JSON.parse(okRec.out.join("\n")) as {
				dryRun: boolean;
				input: { replayEngine: string; candidatePatch?: string };
				patch: { sha256: string; files: string[] };
				note: string;
			};
			expect(parsed.dryRun).toBe(true);
			expect(parsed.input.replayEngine).toBe("catalog");
			expect(parsed.input.candidatePatch).toBeUndefined();
			expect(parsed.patch.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(parsed.patch.files).toEqual([VALID_PLAN_PATH]);
			expect(parsed.note).toContain("REPLAY_CHOOSES_NEVER_JUDGES");

			const badRec = makeRecorder();
			const badRes = await runCli(["--dry-run", "--patch-file", badPatch], {
				env: {},
				cwd: dir,
				fetchImpl: fetchImpl as unknown as typeof fetch,
				...badRec,
			});
			expect(badRes.exitCode).toBe(1);
			expect(badRec.err.join("\n")).toContain("patch_outside_allowlist");
			expect(fetchImpl).not.toHaveBeenCalled();

			const symRec = makeRecorder();
			const symRes = await runCli(["--dry-run", "--patch-file", symPatch], {
				env: {},
				cwd: dir,
				fetchImpl: fetchImpl as unknown as typeof fetch,
				...symRec,
			});
			expect(symRes.exitCode).toBe(1);
			expect(symRec.err.join("\n")).toContain("symlink");
			expect(fetchImpl).not.toHaveBeenCalled();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("launches via --git-diff, polls running -> done, and prints catalogHealth, peaks, readings, and note", async () => {
		const health = {
			bootChanges: 0,
			tapeGaps: 0,
			feedGapUnknownEvents: 0,
			readErrors: 0,
			instrumentUpdates: 6,
			bookResets: 0,
			stateLostEvents: 0,
			accountFaults: 0,
			placeRefused: 1,
		};
		const fetchImpl = vi
			.fn()
			.mockImplementationOnce(async (url: unknown, init?: RequestInit) => {
				expect(String(url)).toBe(
					"https://poly.cognidao.org/api/v1/poly/backtest",
				);
				expect(init?.redirect).toBe("error");
				const headers = init?.headers as Record<string, string>;
				expect(headers.Authorization).toBe(`Bearer ${API_KEY}`);
				expect(headers["User-Agent"]).toBe("curl/8.7.1");
				const body = JSON.parse(String(init?.body)) as {
					replayEngine: string;
					candidatePatch: string;
				};
				expect(body.replayEngine).toBe("catalog");
				expect(body.candidatePatch).toContain(VALID_PLAN_PATH);
				return jsonResponse(
					{
						runId: RUN_ID,
						status: "running",
						phase: "bootstrapping",
						startedAt: "2026-12-24T00:00:00Z",
						envPrefix: "preview/",
						sinceHours: 24,
						commitSha: null,
						manifestSha256: MANIFEST_SHA,
					},
					202,
				);
			})
			.mockResolvedValueOnce(
				jsonResponse({
					runId: RUN_ID,
					status: "running",
					phase: "catalog_replay",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "",
					sinceHours: 24,
					startedAt: "2026-12-24T00:00:00Z",
					updatedAt: "2026-12-24T00:00:05Z",
					errorCode: null,
					message: null,
					summary: null,
					manifest: null,
					logTail: "",
					note: "direction only",
				}),
			)
			.mockResolvedValueOnce(
				jsonResponse({
					runId: RUN_ID,
					status: "done",
					phase: "done",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "",
					sinceHours: 24,
					startedAt: "2026-12-24T00:00:00Z",
					updatedAt: "2026-12-24T00:00:10Z",
					errorCode: null,
					message: null,
					manifest: {
						schemaVersion: 1,
						manifestSha256: MANIFEST_SHA,
						requestDigest: "b".repeat(64),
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
						replayEngine: "catalog",
						skipParity: true,
						forceParity: false,
						trial: null,
					},
					summary: {
						runId: RUN_ID,
						status: "done",
						commitSha: null,
						envPrefix: "preview/",
						bootId: "",
						sinceHours: 24,
						config: "R",
						versus: "R,requoteTicks=4",
						heapMb: 2048,
						waveMb: 768,
						replayEngine: "catalog",
						catalogHealth: health,
						sidecarPeakKb: 312000,
						waves: 1,
						maxWaveBytes: 0,
						convertPeakKb: null,
						replayPeakKb: 312000,
						parityPeakKb: null,
						parityExit: 0,
						parity: null,
						tapeBytes: 100,
						tapeObjects: 2,
						roots: [],
						plannerSummary: [],
						durationSeconds: 10,
						startedAt: "2026-12-24T00:00:00Z",
						finishedAt: "2026-12-24T00:00:10Z",
					},
					developmentReadings: [
						{
							spec: "R,requoteTicks=4",
							hash: "c".repeat(64),
							reading: {
								reading: "development",
								verdict: "advance_to_paper",
								refusalReasons: [],
								relativeDelta: 1.5,
								absoluteReferenceNet: -2,
								absoluteChallengerNet: -0.5,
								challengerStillNegative: true,
								bindingCount: 4,
								coverage: 1,
								countermetrics: {
									pairCost: null,
									unmatchedExposure: null,
									settledNet: -0.5,
								},
								note: "direction only",
							},
						},
					],
					logTail: "",
					note: "direction only",
				}),
			);

		const rec = makeRecorder();
		const sleepFn = vi.fn(async () => undefined);
		const res = await runCli(["--git-diff", "--poll-ms", "10"], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: fetchImpl as unknown as typeof fetch,
			sleepFn,
			gitDiffFn: () => makePatch(VALID_PLAN_PATH),
			...rec,
		});
		expect(res.exitCode).toBe(0);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(sleepFn).toHaveBeenCalledTimes(1);
		const output = rec.out.join("\n");
		expect(output).toContain(`manifestSha256: ${MANIFEST_SHA}`);
		expect(output).toContain("sidecar=312000 replay=312000");
		expect(output).toContain("catalogHealth:");
		expect(output).toContain("spec=R,requoteTicks=4");
		expect(output).toContain("verdict=advance_to_paper");
		expect(output).toContain("absRefNet=-2 absChalNet=-0.5");
		expect(output).toContain("bindingCount=4 coverage=1");
		expect(output).toContain(
			"countermetrics=pairCost=null,unmatchedExposure=null,settledNet=-0.5",
		);
		expect(output).toContain("challengerStillNegative=true");
		expect(output).toContain("REPLAY_CHOOSES_NEVER_JUDGES");
		expect(output).not.toContain("error: unknown_error");
		expect(output).not.toContain(API_KEY);
	});

	it("handles --status and --stop flows and exits non-zero on failed runs", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({
					runId: RUN_ID,
					status: "failed",
					phase: "failed",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "",
					sinceHours: 24,
					startedAt: "2026-12-24T00:00:00Z",
					updatedAt: "2026-12-24T00:00:02Z",
					errorCode: "replay_failed",
					message: "boom",
					summary: null,
					logTail: "",
					note: "direction only",
				}),
			)
			.mockResolvedValueOnce(
				jsonResponse({
					runId: RUN_ID,
					status: "stopped",
					stopped: true,
				}),
			);

		const stRec = makeRecorder();
		const stRes = await runCli(["--status", RUN_ID], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: fetchImpl as unknown as typeof fetch,
			...stRec,
		});
		expect(stRes.exitCode).toBe(1);
		expect(stRec.out.join("\n")).toContain("replay_failed");

		const stopRec = makeRecorder();
		const stopRes = await runCli(["--stop", RUN_ID, "--json"], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: fetchImpl as unknown as typeof fetch,
			...stopRec,
		});
		expect(stopRes.exitCode).toBe(0);
		expect(JSON.parse(stopRec.out.join("\n"))).toMatchObject({
			runId: RUN_ID,
			status: "stopped",
			stopped: true,
		});
	});

	it("never leaks API key or raw error body on HTTP 401/500 responses", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: "unauthorized",
						debug: `echoed ${API_KEY} secret-trace`,
					}),
					{ status: 401 },
				),
			)
			.mockResolvedValueOnce(
				new Response(`internal failure leaking ${API_KEY}`, { status: 500 }),
			);

		const r401 = makeRecorder();
		const res401 = await runCli(["--status", RUN_ID], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: fetchImpl as unknown as typeof fetch,
			...r401,
		});
		expect(res401.exitCode).toBe(1);
		expect(r401.err.join("\n")).toContain("HTTP 401 (unauthorized)");
		expect(r401.err.join("\n")).not.toContain(API_KEY);
		expect(r401.err.join("\n")).not.toContain("secret-trace");

		const r500 = makeRecorder();
		const res500 = await runCli(["--status", RUN_ID], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: fetchImpl as unknown as typeof fetch,
			...r500,
		});
		expect(res500.exitCode).toBe(1);
		expect(r500.err.join("\n")).toContain("HTTP 500");
		expect(r500.err.join("\n")).not.toContain(API_KEY);
		expect(r500.err.join("\n")).not.toContain("internal failure");
	});

	it("never echoes API key via --json error code, redacts boundary-straddling keys, picks last .env.cogni key, and rejects FIFOs", async () => {
		const fetchImpl = vi.fn().mockResolvedValueOnce(
			new Response(JSON.stringify({ error: API_KEY }), {
				status: 401,
			}),
		);
		const jRec = makeRecorder();
		const jRes = await runCli(["--status", RUN_ID, "--json"], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: fetchImpl as unknown as typeof fetch,
			...jRec,
		});
		expect(jRes.exitCode).toBe(1);
		const combined = `${jRec.out.join("\n")}\n${jRec.err.join("\n")}`;
		expect(combined).not.toContain(API_KEY);
		expect(JSON.parse(jRec.out.join("\n")).error).toBe("http_401");

		// Key straddling the 512-char truncation tail must be redacted before slicing.
		const straddled = redactSecret(`${API_KEY}${"z".repeat(490)}`, API_KEY);
		expect(straddled).not.toContain(API_KEY.slice(-10));
		expect(straddled).toContain("[REDACTED]");

		const dir = mkdtempSync(join(tmpdir(), "bt-cli-env-"));
		try {
			const older = "cogni_ag_sk_v1_olderkeyvalue000000";
			const newest = "cogni_ag_sk_v1_newestkeyvalue111111";
			writeFileSync(
				join(dir, ".env.cogni"),
				[
					`COGNI_NODE_API_KEY=${older}`,
					`export COGNI_NODE_API_KEY="${newest}"`,
					'COGNI_NODE_API_KEY="bad key with spaces"',
					"",
				].join("\n"),
				"utf8",
			);
			const envFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
				const headers = init?.headers as Record<string, string>;
				expect(headers.Authorization).toBe(`Bearer ${newest}`);
				return jsonResponse({
					runId: RUN_ID,
					status: "stopped",
					stopped: false,
				});
			});
			const envRec = makeRecorder();
			const envRes = await runCli(["--stop", RUN_ID], {
				env: {},
				cwd: dir,
				fetchImpl: envFetch as unknown as typeof fetch,
				...envRec,
			});
			expect(envRes.exitCode).toBe(0);
			expect(envFetch).toHaveBeenCalledTimes(1);

			// Non-regular FIFO must fail immediately without hanging.
			const fifoPath = join(dir, "patch.fifo");
			execFileSync("mkfifo", [fifoPath]);
			const fifoRec = makeRecorder();
			const fifoRes = await runCli(["--dry-run", "--patch-file", fifoPath], {
				env: {},
				cwd: dir,
				...fifoRec,
			});
			expect(fifoRes.exitCode).toBe(1);
			expect(fifoRec.err.join("\n")).toContain("not a regular file");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("caps oversized HTTP response bodies and sanitizes non-allowlisted data.errorCode", async () => {
		const oversizedStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(64));
				controller.enqueue(new Uint8Array(64));
				controller.close();
			},
		});
		await expect(
			readResponseTextBounded(new Response(oversizedStream), 100),
		).rejects.toThrow(/exceeds maximum allowed size of 100 bytes/);

		const declaredTooBig = new Response("small", {
			headers: { "content-length": "500" },
		});
		await expect(readResponseTextBounded(declaredTooBig, 100)).rejects.toThrow(
			/exceeds maximum allowed size of 100 bytes/,
		);

		const smallOk = await readResponseTextBounded(
			new Response('{"ok":true}'),
			100,
		);
		expect(smallOk).toBe('{"ok":true}');

		// A status payload whose errorCode carries an unlisted value/secret must never leak it.
		const badCodeFetch = vi.fn().mockResolvedValueOnce(
			jsonResponse({
				runId: RUN_ID,
				status: "failed",
				phase: "failed",
				commitSha: null,
				envPrefix: "preview/",
				bootId: "",
				sinceHours: 24,
				startedAt: "2026-12-24T00:00:00Z",
				updatedAt: "2026-12-24T00:00:02Z",
				errorCode: API_KEY,
				message: `leaked ${API_KEY}`,
				summary: null,
				logTail: "",
				note: "direction only",
			}),
		);
		const rec = makeRecorder();
		const res = await runCli(["--status", RUN_ID, "--json"], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: badCodeFetch as unknown as typeof fetch,
			...rec,
		});
		expect(res.exitCode).toBe(1);
		const combined = `${rec.out.join("\n")}\n${rec.err.join("\n")}`;
		expect(combined).not.toContain(API_KEY);
		expect(JSON.parse(rec.out.join("\n")).errorCode).toBe("unknown_error");
	});

	it("supports --wait with ?include=summary quiet polling, phase-change stderr, transient 502 retry, and final hydrated markets fetch", async () => {
		const arm = {
			spec: "RN1_V2",
			hash: "h1",
			fillsCount: 2,
			marketsWithFills: 1,
			settledMarkets: 1,
			totalMarkets: 1,
			settledNetUsdc: 1.5,
			unsettledMarkets: 0,
			markout60sMeanCents: 0.4,
			markout300sMeanCents: 0.8,
			feesUsdc: 0.1,
			makerRebateUsdc: 0.2,
			markets: [
				{
					conditionId: `0x${"1".repeat(64)}`,
					eventSlug: "ev-a",
					slug: "ev-a",
					sport: "nba",
					marketType: "moneyline",
					negRisk: false,
					volumeUsd: 1000,
					liquidityUsd: 500,
					settled: true,
					winnerTokenId: "tok-a",
					fills: 2,
					costUsdc: 10,
					valueUsdc: 11.5,
					netUsdc: 1.5,
					feesUsdc: 0.1,
					makerRebateUsdc: 0.2,
					held: [],
					markout60sMeanCents: 0.4,
					markout300sMeanCents: 0.8,
				},
			],
			eventNets: [
				{
					eventSlug: "ev-a",
					net: 1.5,
					settledMarkets: 1,
					markets: 1,
					fills: 2,
				},
			],
		};
		const fetchImpl = vi
			.fn()
			.mockImplementationOnce(async (url: unknown) => {
				expect(String(url)).toBe(
					`https://poly.cognidao.org/api/v1/poly/backtest/${RUN_ID}?include=summary`,
				);
				return jsonResponse({
					runId: RUN_ID,
					status: "running",
					phase: "catalog_replay",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "",
					sinceHours: 0,
					startedAt: "2026-12-25T00:00:00Z",
					updatedAt: "2026-12-25T00:00:05Z",
					errorCode: null,
					message: null,
					summary: null,
					manifest: null,
					logTail: "",
					note: "direction only",
				});
			})
			.mockResolvedValueOnce(
				jsonResponse({ error: "sandbox_request_failed" }, 502),
			)
			.mockResolvedValueOnce(
				jsonResponse({
					runId: RUN_ID,
					status: "running",
					phase: "catalog_replay",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "",
					sinceHours: 0,
					startedAt: "2026-12-25T00:00:00Z",
					updatedAt: "2026-12-25T00:00:20Z",
					errorCode: null,
					message: null,
					summary: null,
					manifest: null,
					logTail: "",
					note: "direction only",
				}),
			)
			.mockResolvedValueOnce(
				jsonResponse({
					runId: RUN_ID,
					status: "done",
					phase: "done",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "",
					sinceHours: 0,
					startedAt: "2026-12-25T00:00:00Z",
					updatedAt: "2026-12-25T00:00:35Z",
					errorCode: null,
					message: null,
					summary: {
						runId: RUN_ID,
						status: "done",
						commitSha: null,
						envPrefix: "preview/",
						bootId: "",
						sinceHours: 0,
						config: "RN1_V2",
						versus: "",
						heapMb: 2048,
						waveMb: 768,
						replayEngine: "catalog",
						waves: 1,
						maxWaveBytes: 0,
						convertPeakKb: null,
						replayPeakKb: 1_200_000,
						parityPeakKb: null,
						parityExit: 0,
						parityStatus: "skipped_requested",
						parity: null,
						durationSeconds: 35,
						startedAt: "2026-12-25T00:00:00Z",
						finishedAt: "2026-12-25T00:00:35Z",
						roots: [],
						plannerSummary: [],
						tapeObjects: 1,
						tapeBytes: 100,
						catalogHealth: null,
						sidecarPeakKb: 900_000,
					},
					manifest: null,
					logTail: "",
					note: "direction only",
				}),
			)
			.mockImplementationOnce(async (url: unknown) => {
				expect(String(url)).toBe(
					`https://poly.cognidao.org/api/v1/poly/backtest/${RUN_ID}?include=markets`,
				);
				return jsonResponse({
					runId: RUN_ID,
					status: "done",
					phase: "done",
					commitSha: null,
					envPrefix: "preview/",
					bootId: "",
					sinceHours: 0,
					startedAt: "2026-12-25T00:00:00Z",
					updatedAt: "2026-12-25T00:00:35Z",
					errorCode: null,
					message: null,
					summary: {
						runId: RUN_ID,
						status: "done",
						commitSha: null,
						envPrefix: "preview/",
						bootId: "",
						sinceHours: 0,
						config: "RN1_V2",
						versus: "",
						heapMb: 2048,
						waveMb: 768,
						replayEngine: "catalog",
						waves: 1,
						maxWaveBytes: 0,
						convertPeakKb: null,
						replayPeakKb: 1_200_000,
						parityPeakKb: null,
						parityExit: 0,
						parityStatus: "skipped_requested",
						parity: null,
						durationSeconds: 35,
						startedAt: "2026-12-25T00:00:00Z",
						finishedAt: "2026-12-25T00:00:35Z",
						roots: [],
						plannerSummary: [],
						tapeObjects: 1,
						tapeBytes: 100,
						catalogHealth: null,
						sidecarPeakKb: 900_000,
						catalogDetailStatus: "included",
						catalogFillsStatus: "omitted",
						catalogArms: [arm],
					},
					manifest: null,
					logTail: `tail ${API_KEY}`,
					note: "direction only",
				});
			});

		let now = 0;
		const rec = makeRecorder();
		const res = await runCli(
			["--wait", RUN_ID, "--include", "markets", "--poll-ms", "100", "--json"],
			{
				env: { COGNI_NODE_API_KEY: API_KEY },
				fetchImpl: fetchImpl as unknown as typeof fetch,
				sleepFn: async (ms) => {
					now += ms;
				},
				nowFn: () => now,
				...rec,
			},
		);
		expect(res.exitCode).toBe(0);
		// Emits stderr only on state/phase changes (catalog_replay once, then done once).
		expect(rec.err).toHaveLength(2);
		expect(rec.err[0]).toContain("phase=catalog_replay");
		expect(rec.err[1]).toContain("phase=done");
		const parsed = JSON.parse(rec.out.join("\n"));
		expect(parsed.catalogDetailStatus).toBe("included");
		expect(parsed.catalogArms).toHaveLength(1);
		expect(parsed.logTail).not.toContain(API_KEY);
	});

	it("does not retry HTTP 404 during --wait and supports --dataset-id/--dataset-split/--confirm-lockbox dry-run", async () => {
		const fetch404 = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ error: "not_found" }, 404));
		const rec404 = makeRecorder();
		const res404 = await runCli(["--wait", RUN_ID, "--poll-ms", "10"], {
			env: { COGNI_NODE_API_KEY: API_KEY },
			fetchImpl: fetch404 as unknown as typeof fetch,
			sleepFn: async () => undefined,
			...rec404,
		});
		expect(res404.exitCode).toBe(1);
		expect(fetch404).toHaveBeenCalledTimes(1);

		// Dataset lockbox requires --confirm-lockbox.
		const recBad = makeRecorder();
		const resBad = await runCli(
			[
				"--dry-run",
				"--dataset-id",
				"rn1-overlap-v1",
				"--dataset-split",
				"lockbox",
			],
			recBad,
		);
		expect(resBad.exitCode).toBe(1);

		const recOk = makeRecorder();
		const resOk = await runCli(
			[
				"--dry-run",
				"--dataset-id",
				"rn1-overlap-v1",
				"--dataset-split",
				"all",
				"--confirm-lockbox",
			],
			recOk,
		);
		expect(resOk.exitCode).toBe(0);
		expect(recOk.out.join("\n")).toContain(
			"dataset: id=rn1-overlap-v1 split=all",
		);
	});
});
