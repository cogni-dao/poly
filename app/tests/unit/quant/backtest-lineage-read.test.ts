// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `scripts/quant/backtest-lineage-read.ts` (`task.1791071275`):
 *   - Source purity: GET-only (no write HTTP verbs, no filesystem writes, no key logging)
 *   - Strict CLI flag parsing and fail-fast validation
 *   - API payload mapping (manifested, legacy without `manifest`, null/invalid readings,
 *     honest `skippedRuns` without fabricating missing SHA-256s or timestamps)
 *   - Deterministic JSON output, `--target` lineage chain, `--parent`/`--child` feedback
 *     (including `referenceBaselineMismatch` and `missing_record`), budget reporting,
 *     `REPLAY_CHOOSES_NEVER_JUDGES` note, and mocked HTTP GET mode without key leakage
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DevelopmentReadingResult } from "@/features/backtest/evaluator";
import {
	buildBacktestLineageReport,
	type FetchGetFn,
	formatHumanReport,
	loadFixtureData,
	mapApiRunsToTrialRecords,
	parseCliArgs,
	runBacktestLineageRead,
} from "../../../../scripts/quant/backtest-lineage-read";

const ID_1 = "11111111-1111-4111-8111-111111111111";
const ID_2 = "22222222-2222-4222-8222-222222222222";
const ID_3 = "33333333-3333-4333-8333-333333333333";
const ID_LEGACY = "44444444-4444-4444-8444-444444444444";
const ID_NO_MANIFEST = "55555555-5555-4555-8555-555555555555";
const ID_MISSING = "99999999-9999-4999-8999-999999999999";
const ID_HEX = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);
const SHA_3 = "3".repeat(64);
const COMMIT_1 = "a".repeat(40);
const SECRET_KEY = "test-secret-api-key-never-print";

function devReading(
	over: Partial<DevelopmentReadingResult> = {},
): DevelopmentReadingResult {
	return {
		reading: "development",
		verdict: "advance_to_paper",
		refusalReasons: [],
		relativeDelta: 5,
		absoluteReferenceNet: -10,
		absoluteChallengerNet: -5,
		challengerStillNegative: true,
		bindingCount: 8,
		coverage: 0.95,
		countermetrics: {
			pairCost: 0.98,
			unmatchedExposure: 8,
			settledNet: -5,
		},
		note: "Development replay is direction-only.",
		...over,
	};
}

function writeTempJson(payload: unknown): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backtest-lineage-test-"));
	const filePath = path.join(dir, "fixture.json");
	fs.writeFileSync(filePath, JSON.stringify(payload), "utf8");
	return filePath;
}

describe("backtest-lineage-read source purity", () => {
	it("contains no mutating HTTP verbs, no filesystem writes, and no secret logging", () => {
		const cliPath = path.resolve(
			process.cwd(),
			"scripts/quant/backtest-lineage-read.ts",
		);
		const altPath = path.resolve(
			process.cwd(),
			"../scripts/quant/backtest-lineage-read.ts",
		);
		const source = fs.readFileSync(
			fs.existsSync(cliPath) ? cliPath : altPath,
			"utf8",
		);
		expect(source).not.toMatch(/from\s+["']zod["']/);
		expect(source).not.toMatch(/\b(?:POST|PATCH|PUT|DELETE)\b/);
		expect(source).not.toMatch(
			/\b(?:writeFileSync|appendFileSync|rmSync|unlinkSync|mkdirSync)\b/,
		);
		expect(source).not.toMatch(
			/(?:console\.(?:log|error|warn)|stdout\.write|stderr\.write)\([^)]*apiKey/i,
		);
		expect(source).toContain('method: "GET"');
	});
});

describe("parseCliArgs", () => {
	it("applies defaults and validates all flags strictly", () => {
		const defaults = parseCliArgs(["--input", "data.json"], {});
		expect(defaults.limit).toBe(20);
		expect(defaults.maxTrials).toBe(20);
		expect(defaults.maxWallSeconds).toBe(86_400);
		expect(defaults.maxUniquePatches).toBeNull();
		expect(defaults.json).toBe(false);

		const full = parseCliArgs(
			[
				"--origin",
				"https://poly.cognidao.org/",
				"--target",
				ID_2.toUpperCase(),
				"--parent",
				ID_1,
				"--child",
				ID_2,
				"--max-trials",
				"5",
				"--max-wall-seconds",
				"3600",
				"--max-unique-patches",
				"3",
				"--limit",
				"50",
				"--json",
			],
			{},
		);
		expect(full.origin).toBe("https://poly.cognidao.org");
		expect(full.targetRunId).toBe(ID_2);
		expect(full.parentRunId).toBe(ID_1);
		expect(full.childRunId).toBe(ID_2);
		expect(full.maxTrials).toBe(5);
		expect(full.maxWallSeconds).toBe(3600);
		expect(full.maxUniquePatches).toBe(3);
		expect(full.limit).toBe(50);
		expect(full.json).toBe(true);

		expect(() => parseCliArgs(["--origin", ""], {})).toThrow(/non-empty/);
		expect(() => parseCliArgs(["--target", "bad-uuid"], {})).toThrow(/UUID/);
		expect(() => parseCliArgs(["--limit", "0"], {})).toThrow(
			/positive integer/,
		);
		expect(() => parseCliArgs(["--limit", "51"], {})).toThrow(/1\.\.50/);
		expect(() => parseCliArgs(["--max-trials", "-1"], {})).toThrow(
			/positive integer/,
		);
		expect(() => parseCliArgs(["--parent", ID_1], {})).toThrow(/together/);
		expect(() =>
			parseCliArgs(["--input", "a.json", "--origin", "https://x.test"], {}),
		).toThrow(/not both/);
		expect(() => parseCliArgs(["--bogus"], {})).toThrow(/Unknown flag/);
		expect(() =>
			parseCliArgs(["--origin", "https://user:pass@poly.test"], {}),
		).toThrow(/credentials/);
		expect(() =>
			parseCliArgs(["--origin", "http://poly.cognidao.org"], {}),
		).toThrow(/non-loopback/);
		expect(() =>
			parseCliArgs(["--origin", "https://poly.cognidao.org?token=x"], {}),
		).toThrow(/query or fragment/);
		expect(() =>
			parseCliArgs(["--origin", "https://poly.cognidao.org#frag"], {}),
		).toThrow(/query or fragment/);
		expect(parseCliArgs(["--origin", "http://localhost:3000"], {}).origin).toBe(
			"http://localhost:3000",
		);
		expect(parseCliArgs(["--origin", "http://127.0.0.1:3000"], {}).origin).toBe(
			"http://127.0.0.1:3000",
		);
		expect(parseCliArgs(["--origin", "http://[::1]:3000"], {}).origin).toBe(
			"http://[::1]:3000",
		);
	});
});

describe("mapApiRunsToTrialRecords", () => {
	it("maps manifested runs, legacy runs without manifest, null readings, invalid readings, and skips unmanifested runs honestly", () => {
		const mapped = mapApiRunsToTrialRecords({
			history: [
				{
					runId: ID_1,
					status: "done",
					startedAt: "2026-12-24T08:00:00Z",
					commitSha: COMMIT_1,
					patchSha256: null,
					manifestSha256: SHA_1,
					parentTrialId: null,
					hypothesis: "Baseline",
					lossTerm: "half_spread",
					changedComponent: "config_only",
				},
				{
					runId: ID_LEGACY,
					status: "done",
					startedAt: "2026-12-24T08:05:00Z",
					commitSha: COMMIT_1,
					patchSha256: SHA_2,
					manifestSha256: SHA_2,
					parentTrialId: ID_1,
					hypothesis: "Legacy without status.manifest",
					lossTerm: "adverse_markout",
					changedComponent: "algorithm",
				},
				{
					runId: ID_NO_MANIFEST,
					status: "failed",
					startedAt: "2026-12-24T08:10:00Z",
					manifestSha256: null,
				},
			],
			statusesByRunId: new Map([
				[
					ID_1,
					{
						runId: ID_1,
						status: "done",
						summary: {
							durationSeconds: 120,
							parity: { faults: [] },
						},
						manifest: {
							createdAt: "2026-12-24T08:00:00Z",
							manifestSha256: SHA_1,
							trial: { hypothesis: "Baseline manifest" },
						},
					},
				],
				[
					ID_LEGACY,
					{
						runId: ID_LEGACY,
						status: "done",
						summary: {
							durationSeconds: 90,
							parity: { faults: ["gap"] },
						},
						manifest: null,
					},
				],
			]),
			readingsByRunId: new Map<string, unknown>([
				[ID_1, devReading({ relativeDelta: 2, absoluteChallengerNet: -8 })],
				[ID_LEGACY, { reading: "development", verdict: "keep" }], // invalid -> null + warning
			]),
		});

		expect(mapped.records.map((r) => r.runId)).toEqual([ID_1, ID_LEGACY]);
		const r1 = mapped.records[0];
		const rLegacy = mapped.records[1];
		expect(r1?.hypothesis).toBe("Baseline manifest");
		expect(r1?.faults).toBe(0);
		expect(r1?.developmentReading?.relativeDelta).toBe(2);
		expect(rLegacy?.manifestSha256).toBe(SHA_2);
		expect(rLegacy?.durationSeconds).toBe(90);
		expect(rLegacy?.faults).toBe(1);
		expect(rLegacy?.developmentReading).toBeNull();
		expect(mapped.skippedRuns).toEqual([
			{ runId: ID_NO_MANIFEST, reason: "missing_manifest_sha256" },
		]);
		expect(mapped.warnings).toEqual([
			`invalid_development_reading:${ID_LEGACY}`,
		]);
	});
});

describe("buildBacktestLineageReport and runBacktestLineageRead", () => {
	it("produces deterministic JSON, lineage chain, baseline-mismatch feedback, and budget exhaustion from fixture", async () => {
		const fixture = {
			history: {
				runs: [
					{
						runId: ID_2,
						status: "done",
						startedAt: "2026-12-24T08:10:00Z",
						manifestSha256: SHA_2,
						patchSha256: SHA_2,
						parentTrialId: ID_1,
						lossTerm: "half_spread",
						changedComponent: "algorithm",
					},
					{
						runId: ID_1,
						status: "done",
						startedAt: "2026-12-24T08:00:00Z",
						manifestSha256: SHA_1,
						patchSha256: SHA_1,
						parentTrialId: null,
						lossTerm: "half_spread",
						changedComponent: "config_only",
					},
				],
			},
			statuses: [
				{
					runId: ID_1,
					status: "done",
					summary: { durationSeconds: 200, parity: { faults: [] } },
				},
				{
					runId: ID_2,
					status: "done",
					summary: { durationSeconds: 300, parity: { faults: [] } },
				},
			],
			developmentReadings: {
				[ID_1]: devReading({
					relativeDelta: 2,
					absoluteReferenceNet: -10,
					absoluteChallengerNet: -8,
				}),
				[ID_2]: devReading({
					relativeDelta: 6,
					absoluteReferenceNet: -12,
					absoluteChallengerNet: -6,
				}),
			},
		};
		const filePath = writeTempJson(fixture);
		const filePathReversed = writeTempJson({
			...fixture,
			history: { runs: [...fixture.history.runs].reverse() },
		});
		try {
			const baseArgs = [
				"--target",
				ID_2,
				"--parent",
				ID_1,
				"--child",
				ID_2,
				"--max-trials",
				"2",
				"--max-wall-seconds",
				"500",
				"--max-unique-patches",
				"2",
				"--json",
			];
			const r1 = await runBacktestLineageRead(
				parseCliArgs(["--input", filePath, ...baseArgs], {}),
			);
			const r2 = await runBacktestLineageRead(
				parseCliArgs(["--input", filePathReversed, ...baseArgs], {}),
			);
			expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
			expect(r1.note).toContain("REPLAY_CHOOSES_NEVER_JUDGES");
			expect(r1.summary.budgetExhausted).toBe(true);
			expect(r1.summary.budgetReasons).toEqual([
				"max_trials",
				"max_unique_patches",
				"max_wall_seconds",
			]);
			expect(r1.summary.bestCandidate?.runId).toBe(ID_2);
			expect(r1.lineage?.status).toBe("ok");
			expect(r1.lineage?.chain.map((r) => r.runId)).toEqual([ID_1, ID_2]);
			expect(r1.feedback?.status).toBe("ok");
			if (r1.feedback?.status === "ok") {
				expect(r1.feedback.result.outcome).toBe("improved_but_still_negative");
				expect(r1.feedback.result.childAbsoluteNet).toBe(-6);
				expect(r1.feedback.result.referenceBaselineMismatch).toBe(true);
			}

			const human = formatHumanReport(r1);
			expect(human).toContain("REPLAY_CHOOSES_NEVER_JUDGES");
			expect(human).toContain("referenceBaselineMismatch=true");
		} finally {
			fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
			fs.rmSync(path.dirname(filePathReversed), {
				recursive: true,
				force: true,
			});
		}
	});

	it("reports missing_record for absent feedback IDs and loads direct TrialRecord[] fixtures", () => {
		const mapped = loadFixtureData([
			{
				runId: ID_1,
				manifestSha256: SHA_1,
				parentTrialId: null,
				createdAt: "2026-12-24T08:00:00Z",
				hypothesis: "Direct record",
				lossTerm: null,
				changedComponent: null,
				commitSha: null,
				patchSha256: null,
				status: "done",
				durationSeconds: 30,
				developmentReading: null,
			},
		]);
		const report = buildBacktestLineageReport({
			source: "fixture",
			origin: null,
			mapped,
			opts: parseCliArgs(
				["--input", "mem.json", "--parent", ID_1, "--child", ID_MISSING],
				{},
			),
		});
		expect(report.feedback).toEqual({
			status: "missing_record",
			missingRunIds: [ID_MISSING],
			result: null,
		});
	});

	it("uses GET-only HTTP requests, fetches extra --target IDs, and never leaks COGNI_NODE_API_KEY in errors", async () => {
		const calls: Array<{ url: string; auth: string | undefined }> = [];
		const fetchGet: FetchGetFn = async (url, headers) => {
			calls.push({ url, auth: headers.Authorization });
			if (url.endsWith("/api/v1/poly/backtest?limit=10")) {
				return {
					ok: true,
					status: 200,
					data: {
						runs: [
							{
								runId: ID_1,
								status: "done",
								startedAt: "2026-12-24T08:00:00Z",
								manifestSha256: SHA_1,
							},
						],
					},
				};
			}
			if (url.endsWith(`/api/v1/poly/backtest/${ID_1}`)) {
				return {
					ok: true,
					status: 200,
					data: {
						runId: ID_1,
						status: "done",
						summary: { durationSeconds: 45 },
					},
				};
			}
			if (url.endsWith(`/api/v1/poly/backtest/${ID_3}`)) {
				return {
					ok: true,
					status: 200,
					data: {
						runId: ID_3,
						status: "done",
						startedAt: "2026-12-24T08:20:00Z",
						manifest: {
							createdAt: "2026-12-24T08:20:00Z",
							manifestSha256: SHA_3,
							trial: { parentTrialId: ID_1 },
						},
						summary: { durationSeconds: 55 },
					},
				};
			}
			return { ok: false, status: 500, data: { echo: SECRET_KEY } };
		};

		const opts = parseCliArgs(
			[
				"--origin",
				"https://poly.cognidao.org",
				"--limit",
				"10",
				"--target",
				ID_3,
			],
			{},
		);
		const report = await runBacktestLineageRead(opts, {
			env: { COGNI_NODE_API_KEY: SECRET_KEY },
			fetchGet,
		});
		expect(calls.map((c) => c.url)).toEqual([
			"https://poly.cognidao.org/api/v1/poly/backtest?limit=10",
			`https://poly.cognidao.org/api/v1/poly/backtest/${ID_1}`,
			`https://poly.cognidao.org/api/v1/poly/backtest/${ID_3}`,
		]);
		expect(calls.every((c) => c.auth === `Bearer ${SECRET_KEY}`)).toBe(true);
		expect(report.lineage?.status).toBe("ok");
		expect(report.lineage?.chain.map((r) => r.runId)).toEqual([ID_1, ID_3]);
		expect(JSON.stringify(report)).not.toContain(SECRET_KEY);

		const failFetch: FetchGetFn = async () => ({
			ok: false,
			status: 500,
			data: { secret: SECRET_KEY },
		});
		await expect(
			runBacktestLineageRead(opts, {
				env: { COGNI_NODE_API_KEY: SECRET_KEY },
				fetchGet: failFetch,
			}),
		).rejects.toThrow(
			"GET /api/v1/poly/backtest?limit=10 failed with HTTP 500",
		);

		await expect(
			runBacktestLineageRead(opts, { env: {}, fetchGet }),
		).rejects.toThrow(/COGNI_NODE_API_KEY/);

		const helpWithBadEnv = parseCliArgs(["--help"], {
			COGNI_NODE_URL: "not-a-url",
		});
		expect(helpWithBadEnv.help).toBe(true);
		expect(helpWithBadEnv.origin).toBeNull();

		const envOrigin = parseCliArgs([], {
			COGNI_NODE_URL: "https://poly.cognidao.org/",
		});
		expect(envOrigin.origin).toBe("https://poly.cognidao.org");

		// Mismatched status.runId is rejected
		const mismatchedStatusFetch: FetchGetFn = async (url) => {
			if (url.includes("?limit=")) {
				return {
					ok: true,
					status: 200,
					data: {
						runs: [
							{
								runId: ID_1,
								status: "done",
								startedAt: "2026-12-24T08:00:00Z",
								manifestSha256: SHA_1,
							},
						],
					},
				};
			}
			return {
				ok: true,
				status: 200,
				data: { runId: ID_2, status: "done" },
			};
		};
		await expect(
			runBacktestLineageRead(
				parseCliArgs(["--origin", "https://poly.cognidao.org"], {}),
				{
					env: { COGNI_NODE_API_KEY: SECRET_KEY },
					fetchGet: mismatchedStatusFetch,
				},
			),
		).rejects.toThrow(/mismatched runId/);

		// Status HTTP 500 never echoes secret body; 404 is skipped cleanly
		const statusErrFetch: FetchGetFn = async (url) => {
			if (url.includes("?limit=")) {
				return { ok: true, status: 200, data: { runs: [] } };
			}
			return { ok: false, status: 500, data: { secret: SECRET_KEY } };
		};
		await expect(
			runBacktestLineageRead(
				parseCliArgs(
					["--origin", "https://poly.cognidao.org", "--target", ID_3],
					{},
				),
				{ env: { COGNI_NODE_API_KEY: SECRET_KEY }, fetchGet: statusErrFetch },
			),
		).rejects.toThrow(`GET /api/v1/poly/backtest/${ID_3} failed with HTTP 500`);

		const notFoundAncestorFetch: FetchGetFn = async (url) => {
			if (url.includes("?limit=")) {
				return { ok: true, status: 200, data: { runs: [] } };
			}
			return { ok: false, status: 404, data: null };
		};
		const missingReport = await runBacktestLineageRead(
			parseCliArgs(
				["--origin", "https://poly.cognidao.org", "--target", ID_3],
				{},
			),
			{
				env: { COGNI_NODE_API_KEY: SECRET_KEY },
				fetchGet: notFoundAncestorFetch,
			},
		);
		expect(missingReport.lineage?.status).toBe("not_found");

		// Transitive ancestor fetch follows parentTrialId beyond --limit
		const ancestorCalls: string[] = [];
		const transitiveFetch: FetchGetFn = async (url) => {
			ancestorCalls.push(url);
			if (url.includes("?limit=")) {
				return { ok: true, status: 200, data: { runs: [] } };
			}
			if (url.endsWith(`/${ID_3}`)) {
				return {
					ok: true,
					status: 200,
					data: {
						runId: ID_3,
						status: "done",
						manifest: {
							createdAt: "2026-12-24T08:20:00Z",
							manifestSha256: SHA_3,
							trial: { parentTrialId: ID_2 },
						},
					},
				};
			}
			if (url.endsWith(`/${ID_2}`)) {
				return {
					ok: true,
					status: 200,
					data: {
						runId: ID_2,
						status: "done",
						manifest: {
							createdAt: "2026-12-24T08:10:00Z",
							manifestSha256: SHA_2,
							trial: { parentTrialId: ID_1 },
						},
					},
				};
			}
			return {
				ok: true,
				status: 200,
				data: {
					runId: ID_1,
					status: "done",
					manifest: {
						createdAt: "2026-12-24T08:00:00Z",
						manifestSha256: SHA_1,
						trial: { parentTrialId: null },
					},
				},
			};
		};
		const transitive = await runBacktestLineageRead(
			parseCliArgs(
				["--origin", "https://poly.cognidao.org", "--target", ID_3],
				{},
			),
			{
				env: { COGNI_NODE_API_KEY: SECRET_KEY },
				fetchGet: transitiveFetch,
			},
		);
		expect(transitive.lineage?.status).toBe("ok");
		expect(transitive.lineage?.chain.map((r) => r.runId)).toEqual([
			ID_1,
			ID_2,
			ID_3,
		]);
		expect(ancestorCalls).toHaveLength(4);
	});
});

describe("backtest-lineage-read fail-closed duplicate & conflict guards", () => {
	it("rejects duplicate runIds in history, statuses (array & map), and invalid/duplicate developmentReadings keys", () => {
		expect(() =>
			mapApiRunsToTrialRecords({
				history: [
					{
						runId: ID_1,
						status: "done",
						startedAt: "2026-12-24T08:00:00Z",
						manifestSha256: SHA_1,
					},
					{
						runId: ID_1,
						status: "failed",
						startedAt: "2026-12-24T08:01:00Z",
						manifestSha256: SHA_2,
					},
				],
				statusesByRunId: new Map(),
			}),
		).toThrow(RangeError);

		expect(() =>
			loadFixtureData({
				history: { runs: [] },
				statuses: [
					{ runId: ID_HEX, status: "done" },
					{ runId: ID_HEX.toUpperCase(), status: "failed" },
				],
			}),
		).toThrow(RangeError);

		expect(() =>
			loadFixtureData({
				history: { runs: [] },
				statuses: { [ID_2]: { runId: ID_1, status: "done" } },
			}),
		).toThrow(RangeError);

		expect(() =>
			loadFixtureData({
				history: { runs: [] },
				developmentReadings: { "not-a-uuid": devReading() },
			}),
		).toThrow(RangeError);

		expect(() =>
			loadFixtureData({
				history: { runs: [] },
				developmentReadings: {
					[ID_HEX]: devReading(),
					[ID_HEX.toUpperCase()]: devReading(),
				},
			}),
		).toThrow(RangeError);
	});

	it("skips corrupt manifest.manifestSha256 without fallback and warns on SHA conflicts, updatedAt fallback, missing_created_at, and explicit null reading override", () => {
		const mapped = mapApiRunsToTrialRecords({
			history: [
				{
					runId: ID_1,
					status: "done",
					startedAt: "2026-12-24T08:00:00Z",
					manifestSha256: SHA_1, // must NOT be used when manifest.manifestSha256 is corrupt
				},
				{
					runId: ID_2,
					status: "done",
					updatedAt: "2026-12-24T08:05:00Z",
					manifestSha256: SHA_1,
					patchSha256: SHA_1,
					commitSha: "b".repeat(40),
					developmentReading: devReading(),
				},
				{
					runId: ID_3,
					status: "done",
					manifestSha256: SHA_3,
					// no startedAt or updatedAt anywhere
				},
			],
			statusesByRunId: new Map([
				[
					ID_1,
					{
						runId: ID_1,
						status: "done",
						manifest: {
							createdAt: "2026-12-24T08:00:00Z",
							manifestSha256: "corrupt-sha",
						},
					},
				],
				[
					ID_2,
					{
						runId: ID_2,
						status: "done",
						commitSha: COMMIT_1,
						developmentReading: null, // overrides history.developmentReading
						manifest: {
							manifestSha256: SHA_2,
							patchSha256: SHA_2,
							trial: {
								parentTrialId: "bad-parent",
								hypothesis: "x".repeat(513),
							},
						},
					},
				],
			]),
		});

		expect(mapped.skippedRuns).toEqual([
			{ runId: ID_1, reason: "invalid_manifest_sha256" },
			{ runId: ID_3, reason: "missing_created_at" },
		]);
		expect(mapped.records.map((r) => r.runId)).toEqual([ID_2]);
		const r2 = mapped.records[0];
		expect(r2?.manifestSha256).toBe(SHA_2);
		expect(r2?.patchSha256).toBe(SHA_2);
		expect(r2?.commitSha).toBe(COMMIT_1);
		expect(r2?.parentTrialId).toBeNull();
		expect(r2?.hypothesis).toBeNull();
		expect(r2?.developmentReading).toBeNull();
		expect(mapped.warnings).toEqual([
			`conflict_commit_sha:${ID_2}`,
			`conflict_manifest_sha256:${ID_2}`,
			`conflict_patch_sha256:${ID_2}`,
			`created_at_from_updated_at:${ID_2}`,
			`hypothesis_too_long:${ID_2}`,
			`invalid_manifest_sha256:${ID_1}`,
			`invalid_parent_trial_id:${ID_2}`,
		]);
	});

	it("handles PR #817 status.developmentReadings array (single, multi, malformed, absent) and always prints feedback summary", () => {
		const mapped = mapApiRunsToTrialRecords({
			history: [
				{
					runId: ID_1,
					status: "done",
					startedAt: "2026-12-24T08:00:00Z",
					manifestSha256: SHA_1,
				},
				{
					runId: ID_2,
					status: "done",
					startedAt: "2026-12-24T08:05:00Z",
					manifestSha256: SHA_2,
				},
				{
					runId: ID_3,
					status: "done",
					startedAt: "2026-12-24T08:10:00Z",
					manifestSha256: SHA_3,
				},
				{
					runId: ID_LEGACY,
					status: "done",
					startedAt: "2026-12-24T08:15:00Z",
					manifestSha256: SHA_1,
				},
			],
			statusesByRunId: new Map([
				[
					ID_1,
					{
						runId: ID_1,
						status: "done",
						developmentReadings: [
							{
								spec: "R,pairSum=0.98",
								hash: "h1",
								reading: devReading({ relativeDelta: 3 }),
							},
						],
					},
				],
				[
					ID_2,
					{
						runId: ID_2,
						status: "done",
						developmentReadings: [
							{ spec: "arm-a", hash: "h1", reading: devReading() },
							{ spec: "arm-b", hash: "h2", reading: devReading() },
						],
					},
				],
				[
					ID_3,
					{
						runId: ID_3,
						status: "done",
						developmentReadings: [{ spec: "", hash: "h1", reading: {} }],
					},
				],
				[
					ID_LEGACY,
					{
						runId: ID_LEGACY,
						status: "done",
					},
				],
			]),
		});

		const byId = new Map(mapped.records.map((r) => [r.runId, r]));
		expect(byId.get(ID_1)?.developmentReading?.relativeDelta).toBe(3);
		expect(byId.get(ID_2)?.developmentReading).toBeNull();
		expect(byId.get(ID_3)?.developmentReading).toBeNull();
		expect(byId.get(ID_LEGACY)?.developmentReading).toBeNull();
		expect(mapped.warnings).toEqual([
			`invalid_development_readings:${ID_3}`,
			`multiple_development_readings:${ID_2}`,
		]);

		// Malformed non-array status.developmentReadings also fails closed with warning
		const nonArray = mapApiRunsToTrialRecords({
			history: [
				{
					runId: ID_1,
					status: "done",
					startedAt: "2026-12-24T08:00:00Z",
					manifestSha256: SHA_1,
				},
			],
			statusesByRunId: new Map([
				[
					ID_1,
					{
						runId: ID_1,
						status: "done",
						developmentReadings: "not-an-array",
					},
				],
			]),
		});
		expect(nonArray.records[0]?.developmentReading).toBeNull();
		expect(nonArray.warnings).toEqual([`invalid_development_readings:${ID_1}`]);

		// formatHumanReport always prints feedback.result.summary even when referenceBaselineMismatch=false
		const human = formatHumanReport(
			buildBacktestLineageReport({
				source: "fixture",
				origin: null,
				mapped,
				opts: parseCliArgs(
					["--input", "mem.json", "--parent", ID_1, "--child", ID_2],
					{},
				),
			}),
		);
		expect(human).toContain("referenceBaselineMismatch=false");
		expect(human).toContain("Incomplete comparison");
	});
});
