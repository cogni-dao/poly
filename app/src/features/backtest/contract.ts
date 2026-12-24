// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/contract`
 * Purpose: Pure Zod v4 schemas, defaults, output scrubbing, and frame parsers for
 *   the hosted sandbox backtest API (`POST /api/v1/poly/backtest`, `GET /api/v1/poly/backtest/:runId`).
 * Scope: Zero I/O, zero env/DB/bootstrap/adapter imports.
 * Invariants:
 *   - REPLAY_CHOOSES_NEVER_JUDGES: outputs label planner replay as direction-only.
 *   - NO_SECRETS_IN_OUTPUT: scrubBacktestOutput redacts token/key shapes and caps length.
 *   - STRICT_INPUTS: every field entering the sandbox launcher is regex- and range-bounded.
 * Links: scripts/quant/run-sandbox-backtest.sh, .github/workflows/poly-backtest.yml
 * @public
 */

import { z } from "zod";

export const DEFAULT_BACKTEST_CONFIG =
	"R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96";

export const DEFAULT_BACKTEST_VERSUS = [
	`${DEFAULT_BACKTEST_CONFIG},maxFairPrice=0.40`,
	`${DEFAULT_BACKTEST_CONFIG},requoteTicks=4`,
	`${DEFAULT_BACKTEST_CONFIG},velocityPauseCents=20`,
	`${DEFAULT_BACKTEST_CONFIG},hedgeCapBasis=unmatched`,
].join(";");

export const BACKTEST_LAUNCH_SENTINEL = "__POLY_BACKTEST_LAUNCH__";
export const BACKTEST_STATUS_SENTINEL = "__POLY_BACKTEST_STATUS__";
export const MAX_OUTPUT_TAIL_CHARS = 4096;

const ENV_PREFIX_RE = /^[A-Za-z0-9._-]+\/$/;
const BOOT_ID_RE = /^[A-Za-z0-9._-]*$/;
const CONFIG_SPEC_RE = /^[A-Za-z0-9.,=_;-]*$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const BacktestRunIdSchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(UUID_RE, "runId must be a UUID");

export const BacktestStartInputSchema = z
	.object({
		envPrefix: z
			.string()
			.regex(ENV_PREFIX_RE, "envPrefix must look like preview/")
			.refine(
				(v) => v !== "./" && !v.includes(".."),
				"envPrefix must not be './' or contain '..'",
			)
			.default("preview/"),
		bootId: z
			.string()
			.regex(BOOT_ID_RE, "bootId contains invalid characters")
			.refine(
				(v) => v !== "." && !v.includes(".."),
				"bootId must not be '.' or contain '..'",
			)
			.default(""),
		sinceHours: z.number().int().min(0).max(720).default(24),
		maxRoots: z.number().int().min(1).max(200).default(200),
		config: z
			.string()
			.min(1)
			.max(512)
			.regex(CONFIG_SPEC_RE, "config contains disallowed characters")
			.default(DEFAULT_BACKTEST_CONFIG),
		versus: z
			.string()
			.max(2048)
			.regex(CONFIG_SPEC_RE, "versus contains disallowed characters")
			.default(DEFAULT_BACKTEST_VERSUS),
		heapMb: z.number().int().min(512).max(2560).default(2048),
		waveMb: z.number().int().min(64).max(1024).default(768),
		skipParity: z.boolean().default(false),
		forceParity: z.boolean().default(false),
		commitSha: z
			.string()
			.regex(COMMIT_SHA_RE, "commitSha must be a 40-char lowercase hex SHA")
			.optional(),
	})
	.strict()
	.refine((v) => !(v.skipParity && v.forceParity), {
		message: "skipParity and forceParity cannot both be true",
		path: ["forceParity"],
	});

export type BacktestStartInput = z.infer<typeof BacktestStartInputSchema>;

export const BacktestErrorCodeSchema = z.enum([
	"sandbox_unavailable",
	"tape_credentials_missing",
	"backtest_already_running",
	"sandbox_request_failed",
	"not_found",
	"process_lost",
	"bootstrap_failed",
	"invalid_request",
	"tape_list_failed",
	"tape_sync_failed",
	"no_tape_roots",
	"tape_budget_exceeded",
	"disk_headroom_low",
	"convert_failed",
	"wave_stalled",
	"replay_failed",
	"unexpected_exit",
]);

export type BacktestErrorCode = z.infer<typeof BacktestErrorCodeSchema>;

export const BacktestStartResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: z.literal("running"),
	phase: z.string(),
	startedAt: z.string(),
	envPrefix: z.string(),
	sinceHours: z.number().int(),
	commitSha: z.string().nullable(),
});

export type BacktestStartResponse = z.infer<typeof BacktestStartResponseSchema>;

export const BacktestRootSummarySchema = z.object({
	root: z.string(),
	objects: z.number().int().nonnegative(),
	bytes: z.number().int().nonnegative(),
	newest: z.string(),
});

export const BacktestSummarySchema = z.object({
	runId: BacktestRunIdSchema,
	status: z.literal("done"),
	commitSha: z.string().nullable(),
	envPrefix: z.string(),
	bootId: z.string(),
	sinceHours: z.number().int(),
	config: z.string(),
	versus: z.string(),
	heapMb: z.number().int(),
	waveMb: z.number().int(),
	waves: z.number().int().nonnegative(),
	maxWaveBytes: z.number().int().nonnegative(),
	convertPeakKb: z.number().int().nonnegative().nullable(),
	replayPeakKb: z.number().int().nonnegative().nullable(),
	parityPeakKb: z.number().int().nonnegative().nullable(),
	parityExit: z.number().int(),
	parityStatus: z
		.enum([
			"skipped_requested",
			"skipped_cached",
			"ran_forced",
			"ran_miss",
			"ran_partial",
		])
		.optional(),
	parityCacheHits: z.number().int().nonnegative().optional(),
	parityBootsChecked: z.number().int().nonnegative().optional(),
	tapeReusedObjects: z.number().int().nonnegative().optional(),
	tapeDownloadedObjects: z.number().int().nonnegative().optional(),
	tapeEvictedRoots: z.number().int().nonnegative().optional(),
	tapeCacheBytes: z.number().int().nonnegative().optional(),
	captureCacheHits: z.number().int().nonnegative().optional(),
	captureCacheMisses: z.number().int().nonnegative().optional(),
	captureCacheBytes: z.number().int().nonnegative().optional(),
	parity: z
		.object({
			orders: z.number().nullable(),
			agree: z.number().nullable(),
			filledLive: z.number().nullable(),
			filledLiveAgree: z.number().nullable(),
			replayOnlyFills: z.number().nullable(),
			refusedLive: z.number().nullable(),
			refusedAgree: z.number().nullable(),
			tapeGapCount: z.number().nullable(),
			readErrorCount: z.number().nullable(),
			faults: z.array(z.unknown()),
		})
		.nullable(),
	tapeBytes: z.number().int().nonnegative(),
	tapeObjects: z.number().int().nonnegative(),
	roots: z.array(BacktestRootSummarySchema),
	plannerSummary: z.array(z.string()),
	durationSeconds: z.number().int().nonnegative(),
	startedAt: z.string(),
	finishedAt: z.string(),
});

export type BacktestSummary = z.infer<typeof BacktestSummarySchema>;

export const BacktestStatusResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: z.enum(["running", "done", "failed"]),
	phase: z.string(),
	commitSha: z.string().nullable(),
	envPrefix: z.string().nullable(),
	bootId: z.string().nullable(),
	sinceHours: z.number().int().nullable(),
	startedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	errorCode: z.string().nullable(),
	message: z.string().nullable(),
	summary: BacktestSummarySchema.nullable(),
	logTail: z.string().nullable(),
	note: z.string(),
});

export type BacktestStatusResponse = z.infer<
	typeof BacktestStatusResponseSchema
>;

export const BACKTEST_NOTE =
	"DIRECTION ONLY: planner replay chooses an experiment and never judges a preset (REPLAY_CHOOSES_NEVER_JUDGES).";

const SECRET_PATTERNS: readonly RegExp[] = [
	/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{30,})\b/g,
	/\bcogni_ag_sk_v1_[A-Za-z0-9_-]{12,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/["']?(?:POLY_TAPE_S3_(?:READ|WRITE)_(?:KEY_ID|SECRET)|SANDBOX_EXECD_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|X-EXECD-ACCESS-TOKEN)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
	/Bearer\s+[A-Za-z0-9._-]{16,}/gi,
];

/** Redact credential shapes and keep only the bounded tail. */
export function scrubBacktestOutput(
	raw: string,
	maxChars: number = MAX_OUTPUT_TAIL_CHARS,
): string {
	let text = raw;
	for (const pattern of SECRET_PATTERNS) {
		text = text.replace(pattern, "[REDACTED]");
	}
	if (text.length <= maxChars) return text;
	return text.slice(-maxChars);
}

/** Extract the JSON payload emitted after a fixed sentinel marker line. */
export function extractSentinelJson(
	output: string,
	sentinel: string,
): unknown {
	const lines = output.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim() ?? "";
		if (!line.startsWith(sentinel)) continue;
		const jsonPart = line.slice(sentinel.length).trim();
		if (!jsonPart) return null;
		try {
			return JSON.parse(jsonPart);
		} catch {
			return null;
		}
	}
	return null;
}

export const LaunchFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("started"),
		runId: BacktestRunIdSchema,
		pid: z.number().int().positive(),
		startedAt: z.string(),
	}),
	z.object({
		outcome: z.literal("tape_credentials_missing"),
		missing: z.array(z.string()),
	}),
	z.object({
		outcome: z.literal("already_running"),
		activeRunId: z.string().nullable(),
	}),
	z.object({
		outcome: z.literal("launch_failed"),
		message: z.string(),
	}),
]);

export type LaunchFrame = z.infer<typeof LaunchFrameSchema>;

export const StatusFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("not_found"),
	}),
	z.object({
		outcome: z.literal("found"),
		alive: z.boolean(),
		status: z.record(z.string(), z.unknown()).nullable(),
		summary: z.unknown().nullable(),
		logTail: z.string(),
	}),
]);

export type StatusFrame = z.infer<typeof StatusFrameSchema>;
