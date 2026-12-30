// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/research-contract`
 * Purpose: Pure Zod v4 schemas, validation helpers, and sentinel frame parsers for
 *   the hosted zero-CI TS/ESM research runner on `poly-sandbox`
 *   (`POST/GET /api/v1/poly/backtest/research`, `GET .../[runId]`, `POST .../[runId]/stop`).
 * Scope: Zero I/O, zero env/DB/bootstrap/adapter imports.
 * Invariants:
 *   - NODE_PERMISSION_ONLY: admits only `.ts`/`.mjs`/`.js` scripts inside `scripts/quant/`
 *     or bounded `inlineScript <= 64 KiB` (never arbitrary Python on shared non-root UID 10001).
 *   - STRICT_INPUTS: XOR `scriptPath`/`inlineScript`, strict runner denylist, bounded args/heap/timeout.
 *   - NO_SECRETS_IN_OUTPUT: reuses `scrubBacktestOutput` / `scrubJsonSecrets` from `./contract`.
 * Links: scripts/quant/run-sandbox-research.sh, scripts/quant/sandbox_bundle_research.mjs,
 *   app/src/bootstrap/capabilities/sandbox-research.ts, work/items/task.1791071425
 * @public
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import {
	BacktestRunIdSchema,
	extractSentinelJson,
	scrubBacktestOutput,
	scrubJsonSecrets,
} from "./contract";

export {
	BacktestRunIdSchema,
	extractSentinelJson,
	scrubBacktestOutput,
	scrubJsonSecrets,
};

export const MAX_INLINE_RESEARCH_SCRIPT_BYTES = 65_536;
export const MAX_RESEARCH_ARGS = 32;
export const MAX_RESEARCH_ARG_CHARS = 256;
export const MIN_RESEARCH_TIMEOUT_S = 10;
export const MAX_RESEARCH_TIMEOUT_S = 900;
export const DEFAULT_RESEARCH_TIMEOUT_S = 300;
export const MIN_RESEARCH_HEAP_MB = 256;
export const MAX_RESEARCH_HEAP_MB = 2048;
export const DEFAULT_RESEARCH_HEAP_MB = 1024;
export const MAX_RESEARCH_RESULT_JSON_BYTES = 256 * 1024;
export const MAX_RESEARCH_RESULT_GZIP_BYTES =
	MAX_RESEARCH_RESULT_JSON_BYTES + 4096;
export const MAX_RESEARCH_OUTPUT_BYTES = 256 * 1024;
export const MAX_RESEARCH_LOG_TAIL_CHARS = 4096;
export const MAX_RESEARCH_SLOTS = 2;

export const RESEARCH_LAUNCH_SENTINEL = "__POLY_RESEARCH_LAUNCH__";
export const RESEARCH_STATUS_SENTINEL = "__POLY_RESEARCH_STATUS__";
export const RESEARCH_RESULT_SENTINEL = "__POLY_RESEARCH_RESULT__";
export const RESEARCH_LIST_SENTINEL = "__POLY_RESEARCH_LIST__";
export const RESEARCH_STOP_SENTINEL = "__POLY_RESEARCH_STOP__";
export const RESEARCH_OUTPUT_SENTINEL = "__POLY_RESEARCH_OUTPUT__";

export const RESEARCH_NOTE =
	"RESEARCH ONLY: executed on EU-placed poly-sandbox under Node 22 --permission and env -i without S3 or wallet credentials.";

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SCRIPT_PATH_RE = /^scripts\/quant\/[A-Za-z0-9._/-]+\.(?:ts|mjs|js)$/;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export const DISALLOWED_RESEARCH_SCRIPT_PATHS = new Set<string>([
	"scripts/quant/sandbox_bundle_research.mjs",
	"scripts/quant/sandbox_bundle_candidate.mjs",
	"scripts/quant/sandbox-backtest-run.ts",
	"scripts/quant/sandbox-research-run.ts",
	"scripts/quant/catalog-replay.ts",
	"scripts/quant/planner-replay.ts",
	"scripts/quant/capture-game.mjs",
]);

export type ResearchScriptValidationResult =
	| { readonly ok: true; readonly normalizedPath: string }
	| {
			readonly ok: false;
			readonly error: "invalid_input";
			readonly message: string;
	  };

export type InlineScriptValidationResult =
	| { readonly ok: true; readonly sha256: string; readonly bytes: number }
	| {
			readonly ok: false;
			readonly error: "invalid_input";
			readonly message: string;
	  };

/** Validate a committed repo script path strictly inside `scripts/quant/*.{ts,mjs,js}`. */
export function validateResearchScriptPath(
	rawPath: string,
): ResearchScriptValidationResult {
	if (typeof rawPath !== "string" || rawPath.length === 0) {
		return {
			ok: false,
			error: "invalid_input",
			message: "scriptPath must not be empty",
		};
	}
	if (
		rawPath.startsWith("/") ||
		rawPath.includes("..") ||
		rawPath.includes("//") ||
		rawPath.includes("~") ||
		rawPath.includes("\\") ||
		hasControlChar(rawPath)
	) {
		return {
			ok: false,
			error: "invalid_input",
			message: "scriptPath contains disallowed path syntax",
		};
	}
	if (!SCRIPT_PATH_RE.test(rawPath)) {
		return {
			ok: false,
			error: "invalid_input",
			message: "scriptPath must match scripts/quant/<path>.{ts,mjs,js}",
		};
	}
	const segments = rawPath.split("/");
	if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
		return {
			ok: false,
			error: "invalid_input",
			message: "scriptPath contains empty or dot path segments",
		};
	}
	if (segments.some((seg) => seg.includes("__inline_research__"))) {
		return {
			ok: false,
			error: "invalid_input",
			message: "scriptPath must not reference reserved inline entry name",
		};
	}
	if (DISALLOWED_RESEARCH_SCRIPT_PATHS.has(rawPath)) {
		return {
			ok: false,
			error: "invalid_input",
			message: `scriptPath is disallowed (runner internal): ${rawPath}`,
		};
	}
	return { ok: true, normalizedPath: rawPath };
}

/** Validate zero-CI inline TS/ESM script text (UTF-8, non-empty, <= 64 KiB, no NUL bytes). */
export function validateInlineResearchScript(
	source: string,
): InlineScriptValidationResult {
	if (typeof source !== "string") {
		return {
			ok: false,
			error: "invalid_input",
			message: "inlineScript must be a string",
		};
	}
	if (source.includes("\0")) {
		return {
			ok: false,
			error: "invalid_input",
			message: "inlineScript must not contain NUL bytes",
		};
	}
	if (source.trim().length === 0) {
		return {
			ok: false,
			error: "invalid_input",
			message: "inlineScript must not be empty",
		};
	}
	const bytes = Buffer.from(source, "utf8");
	if (bytes.length > MAX_INLINE_RESEARCH_SCRIPT_BYTES) {
		return {
			ok: false,
			error: "invalid_input",
			message: `inlineScript exceeds ${MAX_INLINE_RESEARCH_SCRIPT_BYTES} bytes`,
		};
	}
	return {
		ok: true,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		bytes: bytes.length,
	};
}

export const ResearchModeSchema = z.enum(["repo_script", "inline_script"]);
export type ResearchMode = z.infer<typeof ResearchModeSchema>;

export const ResearchRunStateSchema = z.enum([
	"running",
	"done",
	"failed",
	"stopped",
]);
export type ResearchRunState = z.infer<typeof ResearchRunStateSchema>;

export const ResearchErrorCodeSchema = z.enum([
	"invalid_request",
	"script_not_found",
	"script_policy_violation",
	"bundle_failed",
	"isolation_unavailable",
	"insufficient_memory_headroom",
	"memory_budget_exceeded",
	"timeout",
	"script_exit_nonzero",
	"bootstrap_failed",
	"launch_failed",
	"node_deps_install_failed",
	"process_lost",
	"result_invalid",
	"unknown_error",
]);
export type ResearchErrorCode = z.infer<typeof ResearchErrorCodeSchema>;

export const ResearchStartInputSchema = z
	.object({
		scriptPath: z.string().min(1).max(256).optional(),
		inlineScript: z.string().min(1).optional(),
		args: z
			.array(
				z
					.string()
					.max(MAX_RESEARCH_ARG_CHARS)
					.refine(
						(arg) => !hasControlChar(arg),
						"args must not contain control characters",
					),
			)
			.max(MAX_RESEARCH_ARGS)
			.default([]),
		timeoutSeconds: z
			.number()
			.int()
			.min(MIN_RESEARCH_TIMEOUT_S)
			.max(MAX_RESEARCH_TIMEOUT_S)
			.default(DEFAULT_RESEARCH_TIMEOUT_S),
		heapMb: z
			.number()
			.int()
			.min(MIN_RESEARCH_HEAP_MB)
			.max(MAX_RESEARCH_HEAP_MB)
			.default(DEFAULT_RESEARCH_HEAP_MB),
		commitSha: z
			.string()
			.regex(COMMIT_SHA_RE, "commitSha must be a 40-char lowercase hex SHA")
			.optional(),
		label: z
			.string()
			.trim()
			.min(1)
			.max(128)
			.refine(
				(val) => !hasControlChar(val),
				"label must not contain control characters",
			)
			.optional(),
	})
	.strict()
	.superRefine((val, ctx) => {
		const hasPath = val.scriptPath !== undefined;
		const hasInline = val.inlineScript !== undefined;
		if (hasPath === hasInline) {
			ctx.addIssue({
				code: "custom",
				message: "provide exactly one of scriptPath or inlineScript",
				path: hasPath ? ["inlineScript"] : ["scriptPath"],
			});
			return;
		}
		if (val.scriptPath !== undefined) {
			const res = validateResearchScriptPath(val.scriptPath);
			if (!res.ok) {
				ctx.addIssue({
					code: "custom",
					message: res.message,
					path: ["scriptPath"],
				});
			}
		}
		if (val.inlineScript !== undefined) {
			const res = validateInlineResearchScript(val.inlineScript);
			if (!res.ok) {
				ctx.addIssue({
					code: "custom",
					message: res.message,
					path: ["inlineScript"],
				});
			}
		}
	});

export type ResearchStartInput = z.infer<typeof ResearchStartInputSchema>;

export const ResearchStartResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: ResearchRunStateSchema,
	phase: z.string(),
	mode: ResearchModeSchema,
	scriptPath: z.string().nullable(),
	scriptSha256: z.string().nullable(),
	commitSha: z.string().nullable(),
	slot: z.number().int().min(1).max(MAX_RESEARCH_SLOTS),
	label: z.string().nullable(),
	startedAt: z.string(),
	note: z.string(),
});

export type ResearchStartResponse = z.infer<typeof ResearchStartResponseSchema>;

export const ResearchResultEncodingSchema = z.enum([
	"none",
	"inline_json",
	"inline_gzip",
	"chunked_gzip",
	"oversize",
]);
export type ResearchResultEncoding = z.infer<
	typeof ResearchResultEncodingSchema
>;

export const ResearchStatusResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: ResearchRunStateSchema,
	phase: z.string(),
	mode: ResearchModeSchema.nullable(),
	scriptPath: z.string().nullable(),
	scriptSha256: z.string().nullable(),
	commitSha: z.string().nullable(),
	args: z.array(z.string()).default([]),
	label: z.string().nullable(),
	slot: z.number().int().min(1).max(MAX_RESEARCH_SLOTS).nullable(),
	startedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
	durationSeconds: z.number().nonnegative().nullable(),
	exitCode: z.number().int().nullable(),
	peakRssMb: z.number().nonnegative().nullable(),
	errorCode: ResearchErrorCodeSchema.nullable(),
	message: z.string().nullable(),
	resultJson: z.unknown().nullable(),
	resultBytes: z.number().int().nonnegative().optional(),
	resultTruncated: z.boolean().optional(),
	stdoutTail: z.string().nullable(),
	stderrTail: z.string().nullable(),
	outputFull: z.string().nullable().optional(),
	note: z.string(),
});

export type ResearchStatusResponse = z.infer<
	typeof ResearchStatusResponseSchema
>;

export const ResearchHistoryItemSchema = z.object({
	runId: BacktestRunIdSchema,
	status: ResearchRunStateSchema,
	phase: z.string(),
	mode: ResearchModeSchema.nullable(),
	scriptPath: z.string().nullable(),
	scriptSha256: z.string().nullable(),
	commitSha: z.string().nullable(),
	label: z.string().nullable(),
	slot: z.number().int().min(1).max(MAX_RESEARCH_SLOTS).nullable(),
	startedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	durationSeconds: z.number().nonnegative().nullable(),
	exitCode: z.number().int().nullable(),
	errorCode: ResearchErrorCodeSchema.nullable(),
});

export type ResearchHistoryItem = z.infer<typeof ResearchHistoryItemSchema>;

export const ResearchHistoryResponseSchema = z.object({
	runs: z.array(ResearchHistoryItemSchema),
	note: z.string(),
});

export type ResearchHistoryResponse = z.infer<
	typeof ResearchHistoryResponseSchema
>;

export const ResearchStopResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: ResearchRunStateSchema,
	stopped: z.boolean(),
});

export type ResearchStopResponse = z.infer<typeof ResearchStopResponseSchema>;

export const ResearchLaunchFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("started"),
		runId: BacktestRunIdSchema,
		pid: z.number().int().positive(),
		slot: z.number().int().min(1).max(MAX_RESEARCH_SLOTS),
		startedAt: z.string(),
	}),
	z.object({
		outcome: z.literal("slots_busy"),
		activeRunIds: z.array(z.string()),
	}),
	z.object({
		outcome: z.literal("insufficient_memory_headroom"),
		message: z.string(),
	}),
	z.object({
		outcome: z.literal("launch_failed"),
		message: z.string(),
	}),
]);

export const ResearchStatusFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("not_found"),
	}),
	z.object({
		outcome: z.literal("found"),
		alive: z.boolean(),
		status: z.record(z.string(), z.unknown()).nullable(),
		summary: z.record(z.string(), z.unknown()).nullable(),
		resultJson: z.unknown().nullable().optional(),
		resultEncoding: ResearchResultEncodingSchema.optional(),
		resultGzipB64: z.string().nullable().optional(),
		resultGzipBytes: z.number().int().nonnegative().default(0),
		resultGzipSha256: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.nullable()
			.optional(),
		resultBytes: z.number().int().nonnegative().default(0),
		stdoutBytes: z.number().int().nonnegative().default(0),
		stderrBytes: z.number().int().nonnegative().default(0),
		stdoutTail: z.string().default(""),
		stderrTail: z.string().default(""),
	}),
]);

export const ResearchListFrameSchema = z.object({
	outcome: z.literal("ok"),
	runs: z.array(z.unknown()),
});

export const ResearchStopFrameSchema = z.discriminatedUnion("outcome", [
	z.object({ outcome: z.literal("not_found") }),
	z.object({
		outcome: z.literal("terminal"),
		runId: BacktestRunIdSchema,
		status: z.enum(["done", "failed", "stopped"]),
	}),
	z.object({
		outcome: z.literal("stopped"),
		runId: BacktestRunIdSchema,
	}),
]);

export const ResearchOutputChunkFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("ok"),
		totalBytes: z.number().int().nonnegative(),
		offset: z.number().int().nonnegative(),
		b64: z.string(),
	}),
	z.object({ outcome: z.literal("not_found") }),
	z.object({
		outcome: z.literal("error"),
		message: z.string(),
	}),
]);
