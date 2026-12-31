// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/backtest/contract`
 * Purpose: Unit tests for `validateCandidatePatch` and `BacktestStartInputSchema`
 *   patch allowlisting (`poly-rsi-mvp` M2a, `task.1791071263`).
 * Scope: Pure validation; zero I/O.
 * Invariants: ALLOWLIST_ONLY, NO_SYMLINKS, NO_BINARY, NO_TRAVERSAL, SIZE_BOUNDED.
 * Links: app/src/features/backtest/contract.ts, scripts/quant/sandbox_patch_guard.py
 * @internal
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	BacktestCatalogArmSummarySchema,
	BacktestCatalogEventNetSchema,
	BacktestCatalogFillRowSchema,
	BacktestCatalogHealthSchema,
	BacktestCatalogMarketRowSchema,
	BacktestManifestSchema,
	BacktestReplayEngineSchema,
	BacktestStartInputSchema,
	BacktestStatusResponseSchema,
	BacktestSummarySchema,
	buildBacktestManifest,
	computeIdempotencyKeyHash,
	computeRequestDigest,
	MAX_CANDIDATE_PATCH_BYTES,
	parseBacktestIncludeParam,
	validateCandidatePatch,
} from "@/features/backtest/contract";

const VALID_PLAN_PATH =
	"app/src/features/algorithms/market-maker/planner/plan.ts";

function makePatch(filePath: string, extra = ""): string {
	return [
		`diff --git a/${filePath} b/${filePath}`,
		"index 1111111..2222222 100644",
		extra,
		`--- a/${filePath}`,
		`+++ b/${filePath}`,
		"@@ -1,1 +1,1 @@",
		"-export const x = 1;",
		"+export const x = 2;",
		"",
	]
		.filter((line, i) => !(i === 2 && line === ""))
		.join("\n");
}

describe("validateCandidatePatch", () => {
	it("accepts a valid unified diff inside market-maker/ and computes sha256", () => {
		const patch = makePatch(VALID_PLAN_PATH);
		const res = validateCandidatePatch(patch);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.files).toEqual([VALID_PLAN_PATH]);
			expect(res.sha256).toBe(
				createHash("sha256").update(patch, "utf8").digest("hex"),
			);
		}
		expect(
			BacktestStartInputSchema.safeParse({ candidatePatch: patch }).success,
		).toBe(true);
	});

	it("handles removed code lines starting with -- inside hunks without misreading as file headers", () => {
		const patch = [
			`diff --git a/${VALID_PLAN_PATH} b/${VALID_PLAN_PATH}`,
			`--- a/${VALID_PLAN_PATH}`,
			`+++ b/${VALID_PLAN_PATH}`,
			"@@ -1,1 +1,1 @@",
			"--- sql style comment line",
			"+// ts comment line",
			"",
		].join("\n");
		const res = validateCandidatePatch(patch);
		expect(res.ok).toBe(true);
	});

	it("rejects every disallowed path outside market-maker/ with patch_outside_allowlist", () => {
		const forbidden = [
			"app/src/features/algorithms/market-maker/../../algorithm-net-pnl-read.ts",
			"app/src/features/algorithms/algorithm-net-pnl-read.ts",
			"scripts/quant/planner-replay.ts",
			"app/src/features/assignment-guards/guard.ts",
			"app/src/features/algorithms/selectors/market-ranker/rules.ts",
			"app/src/features/algorithms/contract.ts",
			"app/src/features/algorithms/market-maker/../contract.ts",
			"/app/src/features/algorithms/market-maker/planner/plan.ts",
			"~/app/src/features/algorithms/market-maker/planner/plan.ts",
		];
		for (const bad of forbidden) {
			const res = validateCandidatePatch(makePatch(bad));
			expect(res.ok, bad).toBe(false);
			if (!res.ok) expect(res.error, bad).toBe("patch_outside_allowlist");
		}
	});

	it("rejects symlinks (120000), submodules (160000), index mode 120000, binary patches, NUL, and >64 KB", () => {
		const symlinkPatch = makePatch(VALID_PLAN_PATH, "new file mode 120000");
		const symlinkRes = validateCandidatePatch(symlinkPatch);
		expect(symlinkRes.ok).toBe(false);
		if (!symlinkRes.ok)
			expect(symlinkRes.error).toBe("patch_outside_allowlist");

		const submoduleRes = validateCandidatePatch(
			makePatch(VALID_PLAN_PATH, "new mode 160000"),
		);
		expect(submoduleRes.ok).toBe(false);
		if (!submoduleRes.ok)
			expect(submoduleRes.error).toBe("patch_outside_allowlist");

		const idxSymlinkRes = validateCandidatePatch(
			makePatch(VALID_PLAN_PATH).replace("100644", "120000"),
		);
		expect(idxSymlinkRes.ok).toBe(false);
		if (!idxSymlinkRes.ok)
			expect(idxSymlinkRes.error).toBe("patch_outside_allowlist");

		for (const bypass of [
			makePatch(VALID_PLAN_PATH, "new file mode 120000 "),
			makePatch(VALID_PLAN_PATH, "deleted file mode 120000 "),
			makePatch(VALID_PLAN_PATH).replace("100644\n", "120000 \n"),
			makePatch(VALID_PLAN_PATH).replace("100644\n", "160000 extra\n"),
			makePatch(VALID_PLAN_PATH, "\\ arbitrary garbage"),
			makePatch(VALID_PLAN_PATH).replace(
				"100644\n",
				"100644\r\nnew file mode 120000\r\r\n",
			),
		]) {
			const res = validateCandidatePatch(bypass);
			expect(res.ok, bypass).toBe(false);
			if (!res.ok) expect(res.error, bypass).toBe("patch_outside_allowlist");
		}

		const binaryPatch = [
			`diff --git a/${VALID_PLAN_PATH} b/${VALID_PLAN_PATH}`,
			`Binary files a/${VALID_PLAN_PATH} and b/${VALID_PLAN_PATH} differ`,
			"",
		].join("\n");
		const binaryRes = validateCandidatePatch(binaryPatch);
		expect(binaryRes.ok).toBe(false);
		if (!binaryRes.ok) expect(binaryRes.error).toBe("patch_outside_allowlist");

		const gitBinaryPatch = [
			`diff --git a/${VALID_PLAN_PATH} b/${VALID_PLAN_PATH}`,
			"GIT binary patch",
			"literal 4",
			"",
		].join("\n");
		const gitBinRes = validateCandidatePatch(gitBinaryPatch);
		expect(gitBinRes.ok).toBe(false);
		if (!gitBinRes.ok) expect(gitBinRes.error).toBe("patch_outside_allowlist");

		const nulRes = validateCandidatePatch(`${makePatch(VALID_PLAN_PATH)}\0`);
		expect(nulRes.ok).toBe(false);
		if (!nulRes.ok) expect(nulRes.error).toBe("patch_outside_allowlist");

		const hunkGarbage = validateCandidatePatch(
			makePatch(VALID_PLAN_PATH).replace(
				"+export const x = 2;\n",
				"\\ arbitrary garbage\n+export const x = 2;\n",
			),
		);
		expect(hunkGarbage.ok).toBe(false);
		if (!hunkGarbage.ok) expect(hunkGarbage.error).toBe("invalid_request");

		const oversized = `${makePatch(VALID_PLAN_PATH)}${" ".repeat(MAX_CANDIDATE_PATCH_BYTES)}`;
		const sizeRes = validateCandidatePatch(oversized);
		expect(sizeRes.ok).toBe(false);
		if (!sizeRes.ok) expect(sizeRes.error).toBe("patch_outside_allowlist");
	});

	it("rejects mismatched ---/+++ headers and quoted paths", () => {
		const mismatch = [
			`diff --git a/${VALID_PLAN_PATH} b/${VALID_PLAN_PATH}`,
			`--- a/${VALID_PLAN_PATH}`,
			"+++ b/app/src/features/algorithms/contract.ts",
			"@@ -1,1 +1,1 @@",
			"-1",
			"+2",
			"",
		].join("\n");
		const res = validateCandidatePatch(mismatch);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toBe("patch_outside_allowlist");

		const quoted = `diff --git "a/${VALID_PLAN_PATH}" "b/${VALID_PLAN_PATH}"\n`;
		const qRes = validateCandidatePatch(quoted);
		expect(qRes.ok).toBe(false);
		if (!qRes.ok) expect(qRes.error).toBe("patch_outside_allowlist");
	});
});

describe("trial metadata, requestDigest, and immutable manifest (task.1791071268)", () => {
	it("validates optional trial fields and rejects invalid idempotencyKey or parentTrialId", () => {
		const valid = BacktestStartInputSchema.safeParse({
			trial: {
				idempotencyKey: "trial_key-2026:01.a",
				parentTrialId: "11111111-2222-4333-8444-555555555555",
				hypothesis: "Raise minHalfSpreadCents on high-volatility NBA slates",
				lossTerm: "adverse_markout",
				changedComponent: "algorithm",
			},
		});
		expect(valid.success).toBe(true);

		expect(
			BacktestStartInputSchema.safeParse({
				trial: { idempotencyKey: "../bad" },
			}).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({
				trial: { parentTrialId: "not-a-uuid" },
			}).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({
				trial: { lossTerm: "unknown_term" },
			}).success,
		).toBe(false);
	});

	it("computes deterministic requestDigest, hashed idempotency key, and sealed manifestSha256", () => {
		const a = BacktestStartInputSchema.parse({
			trial: {
				idempotencyKey: "retry-key-1111",
				hypothesis: "test hypothesis",
				lossTerm: "half_spread",
				changedComponent: "config_only",
			},
		});
		const b = BacktestStartInputSchema.parse({
			trial: {
				idempotencyKey: "retry-key-2222",
				hypothesis: "test hypothesis",
				lossTerm: "half_spread",
				changedComponent: "config_only",
			},
		});
		const c = BacktestStartInputSchema.parse({
			sinceHours: 48,
			trial: {
				idempotencyKey: "retry-key-1111",
				hypothesis: "test hypothesis",
				lossTerm: "half_spread",
				changedComponent: "config_only",
			},
		});
		const dA = computeRequestDigest(a, null);
		const dB = computeRequestDigest(b, null);
		const dC = computeRequestDigest(c, null);
		expect(dA).toMatch(/^[0-9a-f]{64}$/);
		expect(dA).toBe(dB);
		expect(dA).not.toBe(dC);
		expect(computeRequestDigest(a, "a".repeat(64))).not.toBe(dA);
		expect(computeIdempotencyKeyHash("../secret")).toMatch(/^[0-9a-f]{64}$/);

		const m1 = buildBacktestManifest({
			runId: "11111111-2222-4333-8444-555555555555",
			createdAt: "2026-12-24T00:00:00Z",
			input: a,
			patchSha256: null,
			patchedFiles: ["b.ts", "a.ts"],
			requestDigest: dA,
		});
		const m2 = buildBacktestManifest({
			runId: "11111111-2222-4333-8444-555555555555",
			createdAt: "2026-12-24T00:00:00Z",
			input: a,
			patchSha256: null,
			patchedFiles: ["a.ts", "b.ts"],
			requestDigest: dA,
		});
		expect(m1.manifestSha256).toBe(m2.manifestSha256);
		expect(m1.patchedFiles).toEqual(["a.ts", "b.ts"]);
		expect(m1.replayEngine).toBe("catalog");
	});
});

describe("replayEngine and catalogHealth contract (task.1791071270, task.1791071328)", () => {
	it("defaults replayEngine to catalog, rejects hosted legacy, and keeps enum read-compat", () => {
		expect(BacktestReplayEngineSchema.parse("legacy")).toBe("legacy");
		expect(BacktestReplayEngineSchema.parse("catalog")).toBe("catalog");
		expect(BacktestReplayEngineSchema.safeParse("other").success).toBe(false);

		const defaulted = BacktestStartInputSchema.parse({
			trial: { idempotencyKey: "engine-key-0001" },
		});
		const explicitCatalog = BacktestStartInputSchema.parse({
			replayEngine: "catalog",
			trial: { idempotencyKey: "engine-key-0001" },
		});
		expect(defaulted.replayEngine).toBe("catalog");
		expect(explicitCatalog.replayEngine).toBe("catalog");
		expect(computeRequestDigest(explicitCatalog, null)).toBe(
			computeRequestDigest(defaulted, null),
		);
		const rejectedLegacy = BacktestStartInputSchema.safeParse({
			replayEngine: "legacy",
			trial: { idempotencyKey: "engine-key-0001" },
		});
		expect(rejectedLegacy.success).toBe(false);
	});

	it("validates cycleMs bounds (1000..60000), defaults to 5000, and omits default from requestDigest", () => {
		const def = BacktestStartInputSchema.parse({});
		expect(def.cycleMs).toBe(5000);
		const explicitDef = BacktestStartInputSchema.parse({ cycleMs: 5000 });
		expect(computeRequestDigest(explicitDef, null)).toBe(
			computeRequestDigest(def, null),
		);
		const fast = BacktestStartInputSchema.parse({ cycleMs: 1000 });
		expect(fast.cycleMs).toBe(1000);
		expect(computeRequestDigest(fast, null)).not.toBe(
			computeRequestDigest(def, null),
		);
		expect(BacktestStartInputSchema.safeParse({ cycleMs: 999 }).success).toBe(
			false,
		);
		expect(BacktestStartInputSchema.safeParse({ cycleMs: 60001 }).success).toBe(
			false,
		);
		expect(
			BacktestStartInputSchema.safeParse({ cycleMs: 1500.5 }).success,
		).toBe(false);
		// Manifest without cycleMs defaults cleanly to 5000.
		const legacyManifest = BacktestManifestSchema.parse({
			schemaVersion: 1,
			requestDigest: "a".repeat(64),
			runId: "11111111-2222-4333-8444-555555555555",
			createdAt: "2026-12-24T00:00:00.000Z",
			commitSha: null,
			patchSha256: null,
			patchedFiles: [],
			config: "R",
			versus: "",
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			maxRoots: 200,
			heapMb: 2048,
			waveMb: 768,
			replayEngine: "catalog",
			skipParity: false,
			forceParity: false,
			trial: null,
			manifestSha256: "b".repeat(64),
		});
		expect(legacyManifest.cycleMs).toBe(5000);
	});

	it("keeps older manifests without replayEngine readable and defaults to legacy", () => {
		const input = BacktestStartInputSchema.parse({});
		const manifest = buildBacktestManifest({
			runId: "11111111-2222-4333-8444-555555555555",
			createdAt: "2026-12-24T00:00:00Z",
			input,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: computeRequestDigest(input, null),
		});
		const { replayEngine: _omit, ...olderManifest } = manifest;
		const parsed = BacktestManifestSchema.parse(olderManifest);
		expect(parsed.replayEngine).toBe("legacy");
	});

	it("validates BacktestCatalogHealthSchema and optional summary fields", () => {
		const health = {
			bootChanges: 1,
			tapeGaps: 2,
			feedGapUnknownEvents: 0,
			readErrors: 0,
			instrumentUpdates: 5,
			bookResets: 1,
			stateLostEvents: 0,
			accountFaults: 0,
			placeRefused: 3,
			placeRefusedByReason: { post_only: 2, min_size: 1 },
		};
		expect(BacktestCatalogHealthSchema.parse(health)).toEqual(health);
		expect(
			BacktestCatalogHealthSchema.parse({
				...health,
				gammaRefreshOk: false,
				gammaRefreshErrors: 3,
			}),
		).toMatchObject({ gammaRefreshOk: false, gammaRefreshErrors: 3 });
		expect(
			BacktestCatalogHealthSchema.parse({
				...health,
				gammaRefreshOk: null,
			}).gammaRefreshOk,
		).toBeNull();
		expect(
			BacktestCatalogHealthSchema.safeParse({
				...health,
				gammaRefreshErrors: -1,
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogHealthSchema.parse({
				...health,
				freeBalanceRejects: 0,
			}),
		).toMatchObject({ freeBalanceRejects: 0 });
		expect(
			BacktestCatalogHealthSchema.safeParse({
				...health,
				freeBalanceRejects: -1,
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogHealthSchema.safeParse({ ...health, readErrors: -1 })
				.success,
		).toBe(false);
		// bug.5349: optional startingBalanceUsdc bounds & digest compatibility.
		const noBal = BacktestStartInputSchema.parse({
			trial: { idempotencyKey: "bal-key-0001" },
		});
		expect(noBal.startingBalanceUsdc).toBeUndefined();
		const withBal = BacktestStartInputSchema.parse({
			startingBalanceUsdc: 5000,
			trial: { idempotencyKey: "bal-key-0001" },
		});
		expect(withBal.startingBalanceUsdc).toBe(5000);
		expect(computeRequestDigest(withBal, null)).not.toBe(
			computeRequestDigest(noBal, null),
		);
		expect(
			BacktestStartInputSchema.safeParse({ startingBalanceUsdc: 99 }).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({ startingBalanceUsdc: 10_000_001 })
				.success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({ startingBalanceUsdc: 500.5 })
				.success,
		).toBe(false);
		const mNoBal = buildBacktestManifest({
			runId: "11111111-2222-4333-8444-555555555555",
			createdAt: "2026-12-26T00:00:00Z",
			input: noBal,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: computeRequestDigest(noBal, null),
		});
		expect("startingBalanceUsdc" in mNoBal).toBe(false);

		const baseSummary = {
			runId: "11111111-2222-4333-8444-555555555555",
			status: "done" as const,
			commitSha: null,
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			config: "R",
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			waves: 1,
			maxWaveBytes: 0,
			convertPeakKb: null,
			replayPeakKb: 1024,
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
		expect(
			BacktestSummarySchema.parse(baseSummary).replayEngine,
		).toBeUndefined();
		const catSummary = BacktestSummarySchema.parse({
			...baseSummary,
			replayEngine: "catalog",
			catalogHealth: health,
		});
		expect(catSummary.replayEngine).toBe("catalog");
		expect(catSummary.catalogHealth).toEqual(health);
		expect(catSummary.sidecarPeakKb).toBeUndefined();
		expect(catSummary.catalogArms).toBeUndefined();

		const arm = {
			spec: "R",
			hash: "a".repeat(64),
			fillsCount: 3,
			marketsWithFills: 2,
			settledMarkets: 2,
			totalMarkets: 3,
			settledNetUsdc: 1.25,
			unsettledMarkets: 1,
			markout60sMeanCents: 0.5,
			markout300sMeanCents: null,
			feesUsdc: 0.1,
			makerRebateUsdc: 0.02,
		};
		expect(BacktestCatalogArmSummarySchema.parse(arm)).toEqual(arm);
		const armWithTelemetry = {
			...arm,
			cycles: 1200,
			postOnlyRejects: 4,
			hedgeCapBound: 17,
			refusedByReason: {
				quoted: 900,
				depth_collapse_pause: 7,
				one_sided_book: 3,
			},
		};
		expect(BacktestCatalogArmSummarySchema.parse(armWithTelemetry)).toEqual(
			armWithTelemetry,
		);
		const tooManyReasons = Object.fromEntries(
			Array.from({ length: 65 }, (_, i) => [`reason_${i}`, 1]),
		);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: tooManyReasons,
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: { "": 1 },
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: { ["r".repeat(65)]: 1 },
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: { quoted: -1 },
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: { quoted: 1.5 },
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: { quoted: Number.MAX_SAFE_INTEGER + 1 },
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: JSON.parse('{"__proto__":1}'),
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				refusedByReason: { constructor: 1 },
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				hedgeCapBound: -1,
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				hedgeCapBound: 1.5,
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...arm,
				settledNetUsdc: Number.POSITIVE_INFINITY,
			}).success,
		).toBe(false);

		const richSummary = BacktestSummarySchema.parse({
			...baseSummary,
			replayEngine: "catalog",
			catalogHealth: health,
			sidecarPeakKb: 512000,
			catalogArms: [arm],
			setupSeconds: 0,
			replaySeconds: 1,
		});
		expect(richSummary.sidecarPeakKb).toBe(512000);
		expect(richSummary.catalogArms).toEqual([arm]);
		expect(richSummary.setupSeconds).toBe(0);
		expect(richSummary.replaySeconds).toBe(1);

		expect(
			BacktestSummarySchema.parse({
				...baseSummary,
				setupSeconds: null,
				replaySeconds: null,
			}),
		).toMatchObject({ setupSeconds: null, replaySeconds: null });
		expect(
			BacktestSummarySchema.safeParse({ ...baseSummary, setupSeconds: -1 })
				.success,
		).toBe(false);
		expect(
			BacktestSummarySchema.safeParse({ ...baseSummary, replaySeconds: 1.5 })
				.success,
		).toBe(false);

		expect(
			BacktestSummarySchema.safeParse({
				...baseSummary,
				catalogArms: Array.from({ length: 21 }, () => arm),
			}).success,
		).toBe(false);

		const statusParsed = BacktestStatusResponseSchema.parse({
			runId: "11111111-2222-4333-8444-555555555555",
			status: "done",
			phase: "done",
			commitSha: null,
			envPrefix: "preview/",
			bootId: "",
			sinceHours: 24,
			startedAt: "2026-12-24T00:00:00Z",
			updatedAt: "2026-12-24T00:00:01Z",
			errorCode: null,
			message: null,
			summary: richSummary,
			logTail: null,
			note: "direction only",
		});
		expect(statusParsed.developmentReadings).toBeUndefined();
	});

	it("validates catalog market/event/fill schemas and parseBacktestIncludeParam", () => {
		const mkt = {
			conditionId: `0x${"a".repeat(64)}`,
			eventSlug: "nba-lal-bos-2026-12-20",
			slug: "nba-lal-bos-2026-12-20",
			sport: "nba",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 12000,
			liquidityUsd: 800,
			settled: true,
			winnerTokenId: "101",
			fills: 2,
			costUsdc: 4.5,
			valueUsdc: 5,
			netUsdc: 0.5,
			feesUsdc: 0.1,
			makerRebateUsdc: 0.25,
			held: [{ tokenId: "101", outcome: "Lakers", shares: 5, costUsdc: 4.5 }],
			markout60sMeanCents: 1.2,
			markout300sMeanCents: null,
		};
		expect(BacktestCatalogMarketRowSchema.parse(mkt)).toEqual(mkt);
		expect(
			BacktestCatalogMarketRowSchema.safeParse({
				...mkt,
				held: [mkt.held[0], mkt.held[0], mkt.held[0]],
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogEventNetSchema.parse({
				eventSlug: "nba-lal-bos-2026-12-20",
				net: null,
				settledMarkets: 0,
				markets: 1,
				fills: 0,
			}).net,
		).toBeNull();
		expect(
			BacktestCatalogFillRowSchema.parse({
				t: 1_766_200_000_000,
				conditionId: `0x${"a".repeat(64)}`,
				tokenId: "101",
				price: 0.45,
				shares: 5,
				markout60sCents: 1.5,
				markout300sCents: null,
			}).price,
		).toBe(0.45);

		expect(parseBacktestIncludeParam(null)).toEqual({
			ok: true,
			includeMarkets: true,
			includeFills: false,
			includeLiveReplay: false,
		});
		expect(parseBacktestIncludeParam([])).toEqual({
			ok: true,
			includeMarkets: true,
			includeFills: false,
			includeLiveReplay: false,
		});
		expect(parseBacktestIncludeParam(["summary"])).toEqual({
			ok: true,
			includeMarkets: false,
			includeFills: false,
			includeLiveReplay: false,
		});
		expect(parseBacktestIncludeParam(["markets"])).toEqual({
			ok: true,
			includeMarkets: true,
			includeFills: false,
			includeLiveReplay: false,
		});
		expect(parseBacktestIncludeParam(["fills"])).toEqual({
			ok: true,
			includeMarkets: false,
			includeFills: true,
			includeLiveReplay: false,
		});
		expect(parseBacktestIncludeParam(["markets,fills"])).toEqual({
			ok: true,
			includeMarkets: true,
			includeFills: true,
			includeLiveReplay: false,
		});
		expect(parseBacktestIncludeParam(["liveReplay"])).toEqual({
			ok: true,
			includeMarkets: false,
			includeFills: false,
			includeLiveReplay: true,
		});
		expect(parseBacktestIncludeParam(["markets,liveReplay"])).toEqual({
			ok: true,
			includeMarkets: true,
			includeFills: false,
			includeLiveReplay: true,
		});
		expect(parseBacktestIncludeParam(["summary,liveReplay"]).ok).toBe(false);
		expect(parseBacktestIncludeParam(["summary,markets"]).ok).toBe(false);
		expect(parseBacktestIncludeParam(["markets,"]).ok).toBe(false);
		expect(parseBacktestIncludeParam(["bogus"]).ok).toBe(false);
		expect(parseBacktestIncludeParam(["markets", "fills"]).ok).toBe(false);
	});

	it("handles algorithmId defaults, legacy rejection, digest compat, rewards summary fields, and expanded allowlist", () => {
		const mmOmitted = BacktestStartInputSchema.parse({});
		const mmExplicit = BacktestStartInputSchema.parse({
			algorithmId: "poly.market-maker.two-sided",
		});
		expect(mmOmitted.config).toBe(mmExplicit.config);
		expect(mmOmitted.versus).toBe(mmExplicit.versus);
		expect(computeRequestDigest(mmOmitted, null)).not.toBe(
			computeRequestDigest(mmExplicit, null),
		);

		const rmDefault = BacktestStartInputSchema.parse({
			algorithmId: "poly.rewards-maker",
		});
		expect(rmDefault.config).toBe("DEFAULT");
		expect(rmDefault.versus).toBe("");
		expect(rmDefault.replayEngine).toBe("catalog");
		expect(
			BacktestStartInputSchema.safeParse({
				algorithmId: "poly.rewards-maker",
				replayEngine: "legacy",
			}).success,
		).toBe(false);

		const manifest = buildBacktestManifest({
			runId: "11111111-1111-4111-8111-111111111111",
			createdAt: "2026-12-26T00:00:00Z",
			input: rmDefault,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: computeRequestDigest(rmDefault, null),
		});
		expect(manifest.algorithmId).toBe("poly.rewards-maker");
		const omittedManifest = buildBacktestManifest({
			runId: "11111111-1111-4111-8111-111111111111",
			createdAt: "2026-12-26T00:00:00Z",
			input: mmOmitted,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: computeRequestDigest(mmOmitted, null),
		});
		expect("algorithmId" in omittedManifest).toBe(false);

		expect(
			BacktestCatalogArmSummarySchema.parse({
				spec: "DEFAULT",
				hash: "a".repeat(64),
				fillsCount: 0,
				marketsWithFills: 0,
				settledMarkets: 0,
				totalMarkets: 1,
				settledNetUsdc: 0,
				unsettledMarkets: 1,
				markout60sMeanCents: null,
				markout300sMeanCents: null,
				feesUsdc: 0,
				makerRebateUsdc: 0,
				modeledRewardsUsdc: 1.5,
				modeledGrossRewardsUsdc: 1.5,
				scoringMinutes: 12,
				quotedMinutes: 15,
			}).modeledRewardsUsdc,
		).toBe(1.5);

		expect(
			BacktestSummarySchema.shape.rewardsParamSourceCounts.parse({
				marker: 5,
				gamma_fallback_non_pit: 2,
				unavailable: 1,
			}),
		).toEqual({ marker: 5, gamma_fallback_non_pit: 2, unavailable: 1 });

		const rmPatch = makePatch(
			"app/src/features/algorithms/rewards-maker/planner/plan.ts",
		);
		const rrPatch = makePatch(
			"app/src/features/algorithms/selectors/rewards-ranker/rules/rank-rewards.ts",
		);
		expect(validateCandidatePatch(rmPatch).ok).toBe(true);
		expect(validateCandidatePatch(rrPatch).ok).toBe(true);

		const mlDefault = BacktestStartInputSchema.parse({
			algorithmId: "poly.metar-lock",
		});
		expect(mlDefault.config).toBe("DEFAULT");
		expect(mlDefault.versus).toBe("");
		expect(mlDefault.replayEngine).toBe("catalog");
		expect(
			BacktestStartInputSchema.safeParse({
				algorithmId: "poly.metar-lock",
				replayEngine: "legacy",
			}).success,
		).toBe(false);
		const mlManifest = buildBacktestManifest({
			runId: "11111111-1111-4111-8111-111111111111",
			createdAt: "2026-12-29T00:00:00Z",
			input: mlDefault,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: computeRequestDigest(mlDefault, null),
		});
		expect(mlManifest.algorithmId).toBe("poly.metar-lock");

		const mlPatch = makePatch(
			"app/src/features/algorithms/metar-lock/planner/plan.ts",
		);
		const mwrPatch = makePatch(
			"app/src/features/algorithms/selectors/metar-weather-ranker/rules/rank-metar-weather.ts",
		);
		expect(validateCandidatePatch(mlPatch).ok).toBe(true);
		expect(validateCandidatePatch(mwrPatch).ok).toBe(true);
		const badSibling = makePatch(
			"app/src/features/algorithms/metar-lock/../contract.ts",
		);
		const badSiblingRes = validateCandidatePatch(badSibling);
		expect(badSiblingRes.ok).toBe(false);
		if (!badSiblingRes.ok) {
			expect(badSiblingRes.error).toBe("patch_outside_allowlist");
		}
	});

	it("validates bootContinuityMode, digest omission on reset, and stitched catalogHealth fields (story.5075 Slice 1A)", () => {
		const omitted = BacktestStartInputSchema.parse({});
		const reset = BacktestStartInputSchema.parse({
			bootContinuityMode: "reset",
		});
		const stitched = BacktestStartInputSchema.parse({
			bootContinuityMode: "stitched",
		});
		expect(
			BacktestStartInputSchema.safeParse({ bootContinuityMode: "stitch" })
				.success,
		).toBe(false);
		expect(computeRequestDigest(reset, null)).toBe(
			computeRequestDigest(omitted, null),
		);
		expect(computeRequestDigest(stitched, null)).not.toBe(
			computeRequestDigest(omitted, null),
		);
		const mReset = buildBacktestManifest({
			runId: "11111111-1111-4111-8111-111111111111",
			createdAt: "2026-12-30T00:00:00Z",
			input: reset,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: computeRequestDigest(reset, null),
		});
		expect("bootContinuityMode" in mReset).toBe(false);
		const mStitched = buildBacktestManifest({
			runId: "11111111-1111-4111-8111-111111111111",
			createdAt: "2026-12-30T00:00:00Z",
			input: stitched,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: computeRequestDigest(stitched, null),
		});
		expect(mStitched.bootContinuityMode).toBe("stitched");

		const baseHealth = {
			bootChanges: 1,
			tapeGaps: 1,
			feedGapUnknownEvents: 0,
			readErrors: 0,
			instrumentUpdates: 4,
			bookResets: 0,
			stateLostEvents: 0,
			accountFaults: 0,
			placeRefused: 0,
		};
		expect(
			BacktestCatalogHealthSchema.parse({
				...baseHealth,
				bootHandoffsSeamless: 3,
				bootHandoffsGapped: 1,
				bootGapCanceledOrders: 2,
			}),
		).toMatchObject({
			bootHandoffsSeamless: 3,
			bootHandoffsGapped: 1,
			bootGapCanceledOrders: 2,
		});
		expect(
			BacktestCatalogHealthSchema.safeParse({
				...baseHealth,
				bootHandoffsSeamless: -1,
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogHealthSchema.safeParse({
				...baseHealth,
				bootGapCanceledOrders: 1.5,
			}).success,
		).toBe(false);
	});

	it("accepts additive quantMetrics on arm summary, cscvPbo on summary only, and legacy payloads", () => {
		const validQm = {
			eventCount: 10,
			orderUsed: "settled_at_ms" as const,
			sharpePerEvent: 0.42,
			deflatedSharpe: { dsr: 0.71, sr: 0.42, sr0: 0.2, skew: -0.3, kurt: 2.8 },
			sortinoPerEvent: 0.65,
			maxDrawdownUsdc: 3.5,
			calmarRatio: 2.1,
			profitFactor: 1.9,
			quarterKellyFraction: 0.12,
			fiveTermMarkoutCents: {
				n: 4,
				t1HalfSpreadCents: 1.0,
				t2IncentivesCents: 0,
				t3InstantToxicityCents: -0.5,
				t4MacroDriftCents: 2.5,
				t5FeesSlipCents: -0.1,
				m60Cents: 0.5,
				netPerShareCents: 2.9,
				maxIdentityErrorCents: 1e-12,
			},
		};
		const baseArm = {
			spec: "R",
			hash: "a".repeat(64),
			fillsCount: 4,
			marketsWithFills: 2,
			settledMarkets: 2,
			totalMarkets: 2,
			settledNetUsdc: 5,
			unsettledMarkets: 0,
			markout60sMeanCents: 0.5,
			markout300sMeanCents: null,
			feesUsdc: 0.1,
			makerRebateUsdc: 0,
		};
		expect(
			BacktestCatalogArmSummarySchema.parse({
				...baseArm,
				quantMetrics: validQm,
			}).quantMetrics,
		).toEqual(validQm);
		expect(
			BacktestCatalogArmSummarySchema.parse(baseArm).quantMetrics,
		).toBeUndefined();
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...baseArm,
				quantMetrics: { ...validQm, quarterKellyFraction: 0.5 },
			}).success,
		).toBe(false);
		expect(
			BacktestCatalogArmSummarySchema.safeParse({
				...baseArm,
				quantMetrics: { ...validQm, maxDrawdownUsdc: -1 },
			}).success,
		).toBe(false);

		const baseSummary = {
			runId: "11111111-1111-4111-8111-111111111111",
			status: "done" as const,
			commitSha: "a".repeat(40),
			envPrefix: "prod",
			bootId: "b1",
			sinceHours: 24,
			config: "R",
			versus: "R,spread=2",
			heapMb: 1024,
			waveMb: 128,
			waves: 1,
			maxWaveBytes: 100,
			convertPeakKb: 100,
			replayPeakKb: 100,
			parityPeakKb: 100,
			parityExit: 0,
			parity: null,
			tapeBytes: 100,
			tapeObjects: 1,
			roots: [],
			plannerSummary: [],
			durationSeconds: 10,
			startedAt: "2026-12-30T00:00:00Z",
			finishedAt: "2026-12-30T00:00:10Z",
		};
		expect(BacktestSummarySchema.parse(baseSummary).cscvPbo).toBeUndefined();
		const validPbo = {
			pbo: 0.25,
			nBlocks: 8,
			nCombos: 70,
			nStrategies: 2,
			medianOosLogit: 0.4,
		};
		expect(
			BacktestSummarySchema.parse({ ...baseSummary, cscvPbo: validPbo })
				.cscvPbo,
		).toEqual(validPbo);
		expect(
			BacktestSummarySchema.safeParse({
				...baseSummary,
				cscvPbo: { ...validPbo, nBlocks: 7 },
			}).success,
		).toBe(false);
	});
});
