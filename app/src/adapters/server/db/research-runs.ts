// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/research-runs`
 * Purpose: Single writer, projection reader, and retention owner for
 *   `poly_research_runs`, the durable 90-day Postgres store for hosted zero-CI
 *   research runs (`task.1791071447`, NO R2).
 * Scope: Bounded SQL helpers over a `postgres.js` service-role client (`serviceDb.$client`).
 *   No scheduling, no sandbox HTTP, no logging (callers own error logging and cadence).
 * Invariants:
 *   - SET_LOCAL_IN_TX: every statement runs inside `sql.begin(...)` after
 *     `SET LOCAL statement_timeout = '2s'`.
 *   - UNIVERSAL_PG_TEXT_SAFE: `stripPgUnsafeChars` strips `\u0000` and lone UTF-16
 *     surrogates (preserving valid surrogate pairs) across every free-form text column,
 *     `args` element, and `result_json`/`summary_json` key and string leaf before binding.
 *   - POSTGRES_JSONB_TEXT_BOUND: `result_json` (<= 262144 B), `summary_json` (object <= 8192 B),
 *     and `args` (array <= 8192 B) are enforced by Postgres `octet_length(...::text)` inside
 *     the `incoming` CTE so formatting expansion never fails with `23514`.
 *   - TERMINAL_STATE_GUARD: `ON CONFLICT (environment, run_id) DO UPDATE` never regresses
 *     `done`, `failed`, or `stopped` back to `running`, preserves non-null fields with
 *     `COALESCE`, ties `result_truncated` and `OVERFLOW_NOTE` dedup to the winning
 *     `result_json`, and skips no-op writes with `IS DISTINCT FROM`.
 *   - BOUNDED_RETENTION: `pruneResearchRuns` deletes rows where
 *     `COALESCE(completed_at, started_at) < cutoff` in `ctid LIMIT 500` batches.
 *   - NO_SECRETS_OR_RAW_LOGS: raw stdout/stderr logs are never stored; strings are scrubbed.
 * Side-effects: short service-pool transactions on `poly_research_runs`.
 * Links: packages/db-schema/src/research-runs.ts,
 *   src/bootstrap/backtest-runtime.ts, work/items/task.1791071447
 * @public
 */

import type { Sql } from "postgres";
import {
	MAX_RESEARCH_LABEL_CHARS,
	MAX_RESEARCH_VERDICT_CHARS,
	MAX_RESEARCH_VERTICAL_CHARS,
	type ResearchErrorCode,
	type ResearchMode,
	type ResearchRunState,
	type ResearchStartInput,
	type ResearchStartResponse,
	type ResearchStatusResponse,
	ResearchWorkItemIdSchema,
	scrubBacktestOutput,
	scrubJsonSecrets,
} from "@/features/backtest/research-contract";

export const RESEARCH_RUN_RETENTION_DAYS = 90;
export const RESEARCH_RUN_RETENTION_BATCH_SIZE = 500;
export const RESEARCH_RESULT_DB_MAX_BYTES = 262_144;
export const RESEARCH_RESULT_OVERFLOW_NOTE =
	"result_json exceeded 262144-byte Postgres jsonb::text cap";

const MAX_ARGS_JS_BYTES = 6_000;
const MAX_SUMMARY_JS_BYTES = 6_000;
const MAX_ARG_CODEPOINTS = 256;
const MAX_SUMMARY_STR_CODEPOINTS = 256;
const MAX_SUMMARY_TOP_KEYS = 16;
const MAX_SUMMARY_KEY_CODEPOINTS = 64;
const MAX_MESSAGE_LEN = 512;
const MAX_PATH_TEXT_LEN = 320;
const MAX_SHA_LEN = 128;
const MAX_ERROR_CODE_LEN = 64;
const MAX_PG_INT = 2_147_483_647;
const MAX_JSON_DEPTH = 32;

const RESERVED_SUMMARY_KEYS = new Set([
	"_resultType",
	"_topKeys",
	"_summaryTruncated",
	"_length",
]);
const EXCLUDED_SUMMARY_KEYS = new Set(["args", "stdoutTail", "stderrTail"]);
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ResearchRunRowInput {
	readonly environment: string;
	readonly runId: string;
	readonly status: ResearchRunState;
	readonly mode: ResearchMode | null;
	readonly scriptPath: string | null;
	readonly scriptSha256: string | null;
	readonly commitSha: string | null;
	readonly label: string | null;
	readonly workItemId: string | null;
	readonly vertical: string | null;
	readonly verdict: string | null;
	/** Mapped to `null` on sparse `onStatus` polls with empty `args: []`. */
	readonly args: string[] | null;
	readonly startedAt: Date;
	readonly completedAt: Date | null;
	readonly durationSeconds: number | null;
	readonly exitCode: number | null;
	readonly peakRssMb: number | null;
	readonly errorCode: string | null;
	readonly message: string | null;
	readonly resultBytes: number | null;
	readonly resultTruncated: boolean;
	readonly resultJson: unknown | null;
	readonly summaryJson: Record<string, unknown> | null;
}

export interface PersistedResearchRunRow {
	readonly runId: string;
	readonly status: ResearchRunState;
	readonly mode: ResearchMode | null;
	readonly scriptPath: string | null;
	readonly scriptSha256: string | null;
	readonly commitSha: string | null;
	readonly label: string | null;
	readonly workItemId: string | null;
	readonly vertical: string | null;
	readonly verdict: string | null;
	readonly args: string[];
	readonly startedAt: string;
	readonly completedAt: string | null;
	readonly updatedAt: string;
	readonly durationSeconds: number | null;
	readonly exitCode: number | null;
	readonly peakRssMb: number | null;
	readonly errorCode: ResearchErrorCode | null;
	readonly message: string | null;
	readonly resultBytes: number | null;
	readonly resultTruncated: boolean;
	readonly resultJson: unknown | null;
	readonly summaryJson: Record<string, unknown> | null;
	readonly projectedFound?: boolean;
}

export interface ResearchRunListFilters {
	readonly environment: string;
	readonly limit?: number;
	readonly label?: string;
	readonly workItemId?: string;
	readonly verdict?: string;
	readonly vertical?: string;
}

export interface ResearchRunGetOptions {
	readonly environment: string;
	readonly runId: string;
	readonly fields?: "meta" | null;
	readonly pathSegments?: readonly string[] | null;
}

const KNOWN_ERROR_CODES = new Set<string>([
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

function stripControlChars(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) continue;
		out += value.charAt(i);
	}
	return out;
}

/**
 * Remove `\u0000` and lone UTF-16 surrogates while preserving valid surrogate pairs.
 * Prevents Postgres `22P05` (`jsonb`) and `22021` (`text`) rejections.
 */
export function stripPgUnsafeChars(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code === 0) continue;
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				out += value.slice(i, i + 2);
				i += 1;
			}
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) {
			continue;
		}
		out += value.charAt(i);
	}
	return out;
}

/** Surrogate-safe slice by UTF-16 length without splitting valid surrogate pairs. */
function sliceCodePoints(value: string, maxLen: number): string {
	if (value.length <= maxLen) return value;
	let out = "";
	for (const ch of value) {
		if (out.length + ch.length > maxLen) break;
		out += ch;
	}
	return out;
}

function sanitizeTextOrNull(
	value: unknown,
	maxLen: number,
	opts?: { readonly scrub?: boolean; readonly stripCtrl?: boolean },
): string | null {
	if (typeof value !== "string") return null;
	let s = value;
	if (opts?.scrub) {
		s = scrubBacktestOutput(s, maxLen);
	}
	if (opts?.stripCtrl) {
		s = stripControlChars(s);
	}
	s = stripPgUnsafeChars(s).trim();
	if (s.length === 0) return null;
	return stripPgUnsafeChars(sliceCodePoints(s, maxLen));
}

function sanitizeWorkItemIdOrNull(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const clean = stripPgUnsafeChars(stripControlChars(value)).trim();
	const parsed = ResearchWorkItemIdSchema.safeParse(clean);
	return parsed.success ? parsed.data : null;
}

function parseDateOrNull(value: string | null | undefined): Date | null {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms) : null;
}

function finiteNonNegOrNull(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return null;
	}
	return Object.is(value, -0) ? 0 : value;
}

function pgIntOrNull(value: unknown): number | null {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < -MAX_PG_INT - 1 ||
		value > MAX_PG_INT
	) {
		return null;
	}
	return Object.is(value, -0) ? 0 : value;
}

function nonNegPgIntOrNull(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		return null;
	}
	return Math.min(value, MAX_PG_INT);
}

/**
 * Recursively sanitize JSON for Postgres `$N::text::jsonb`:
 * strips NULs/lone surrogates from keys and string values, maps non-finite numbers
 * to `null`, `-0` to `0`, drops forbidden prototype keys, and caps depth at 32.
 */
export function sanitizeJsonForPg(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return null;
	if (depth >= MAX_JSON_DEPTH) return null;
	if (typeof value === "string") return stripPgUnsafeChars(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return null;
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value === "boolean") return value;
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeJsonForPg(item, depth + 1));
	}
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			const safeKey = stripPgUnsafeChars(k);
			if (safeKey.length === 0 || FORBIDDEN_JSON_KEYS.has(safeKey)) continue;
			out[safeKey] = sanitizeJsonForPg(v, depth + 1);
		}
		return out;
	}
	return null;
}

/** Scrub, slice, strip PG-unsafe chars, and cap serialized `args` <= 6,000 UTF-8 bytes. */
export function capArgsBytes(rawArgs: readonly string[]): string[] {
	const cleaned: string[] = [];
	for (const raw of rawArgs.slice(0, 32)) {
		if (typeof raw !== "string") continue;
		const scrubbed = scrubBacktestOutput(raw, MAX_ARG_CODEPOINTS);
		const safe = stripPgUnsafeChars(
			sliceCodePoints(stripControlChars(scrubbed), MAX_ARG_CODEPOINTS),
		);
		const candidate = [...cleaned, safe];
		if (
			Buffer.byteLength(JSON.stringify(candidate), "utf8") > MAX_ARGS_JS_BYTES
		) {
			break;
		}
		cleaned.push(safe);
	}
	return cleaned;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeSummaryScalar(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return null;
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value === "string") {
		return stripPgUnsafeChars(
			sliceCodePoints(
				scrubBacktestOutput(value, MAX_SUMMARY_STR_CODEPOINTS),
				MAX_SUMMARY_STR_CODEPOINTS,
			),
		);
	}
	return undefined;
}

/**
 * Extract a bounded JSON object summary (`<= 6000` UTF-8 JSON bytes) from scrubbed
 * `resultJson`. Omits `args`, `stdoutTail`, and `stderrTail`. Always returns an object
 * (or `null` when `resultJson` is `undefined`). Reserved metadata keys are written last.
 */
export function extractCompactResearchSummary(
	resultJson: unknown,
): Record<string, unknown> | null {
	if (resultJson === undefined) return null;
	if (resultJson === null) {
		return { _resultType: "null", value: null, _summaryTruncated: false };
	}
	const scrubbed = sanitizeJsonForPg(scrubJsonSecrets(resultJson));
	if (Array.isArray(scrubbed)) {
		return {
			_resultType: "array",
			_length: scrubbed.length,
			_summaryTruncated: true,
		};
	}
	if (!isPlainObject(scrubbed)) {
		return {
			_resultType: "scalar",
			value: sanitizeSummaryScalar(scrubbed) ?? null,
			_summaryTruncated: false,
		};
	}

	const sanitizeKey = (k: string): string =>
		stripPgUnsafeChars(
			sliceCodePoints(stripControlChars(k), MAX_SUMMARY_KEY_CODEPOINTS),
		);
	const sanitizedEntries: Array<readonly [string, unknown]> = [];
	const seenKeys = new Set<string>();
	for (const [rawKey, rawVal] of Object.entries(scrubbed)) {
		const safeKey = sanitizeKey(rawKey);
		if (
			safeKey.length === 0 ||
			FORBIDDEN_JSON_KEYS.has(safeKey) ||
			RESERVED_SUMMARY_KEYS.has(safeKey) ||
			EXCLUDED_SUMMARY_KEYS.has(safeKey) ||
			seenKeys.has(safeKey)
		) {
			continue;
		}
		seenKeys.add(safeKey);
		sanitizedEntries.push([safeKey, rawVal]);
	}
	const topKeys = sanitizedEntries
		.slice(0, MAX_SUMMARY_TOP_KEYS)
		.map(([k]) => k);
	let truncated = sanitizedEntries.length > MAX_SUMMARY_TOP_KEYS;

	const base: Record<string, unknown> = {};
	const withReserved = (
		target: Record<string, unknown>,
		isTruncated: boolean,
	): Record<string, unknown> => ({
		...target,
		_resultType: "object",
		_topKeys: topKeys,
		_summaryTruncated: isTruncated,
	});

	for (const [safeKey, val] of sanitizedEntries) {
		let entryVal: unknown;
		if (safeKey === "summary" && isPlainObject(val)) {
			const sub: Record<string, unknown> = {};
			for (const [sk, sv] of Object.entries(val)) {
				const safeSubKey = sanitizeKey(sk);
				if (
					safeSubKey.length === 0 ||
					FORBIDDEN_JSON_KEYS.has(safeSubKey) ||
					EXCLUDED_SUMMARY_KEYS.has(safeSubKey)
				) {
					continue;
				}
				const scalar = sanitizeSummaryScalar(sv);
				if (scalar !== undefined) {
					if (
						Buffer.byteLength(
							JSON.stringify({ ...sub, [safeSubKey]: scalar }),
							"utf8",
						) <= 3_000
					) {
						sub[safeSubKey] = scalar;
					} else {
						truncated = true;
					}
				} else {
					truncated = true;
				}
			}
			entryVal = sub;
		} else {
			const scalar = sanitizeSummaryScalar(val);
			if (scalar === undefined) {
				truncated = true;
				continue;
			}
			entryVal = scalar;
		}

		const candidate = { ...base, [safeKey]: entryVal };
		const candidateJson = JSON.stringify(withReserved(candidate, truncated));
		if (Buffer.byteLength(candidateJson, "utf8") <= MAX_SUMMARY_JS_BYTES) {
			base[safeKey] = entryVal;
		} else {
			truncated = true;
		}
	}

	const finalObj = withReserved(base, truncated);
	if (
		Buffer.byteLength(JSON.stringify(finalObj), "utf8") > MAX_SUMMARY_JS_BYTES
	) {
		return {
			_resultType: "object",
			_topKeys: topKeys.slice(0, 8),
			_summaryTruncated: true,
		};
	}
	return finalObj;
}

function fallbackMetaFromResultJson(resultJson: unknown): {
	readonly workItemId: string | null;
	readonly vertical: string | null;
	readonly verdict: string | null;
} {
	if (!isPlainObject(resultJson)) {
		return { workItemId: null, vertical: null, verdict: null };
	}
	return {
		workItemId: sanitizeWorkItemIdOrNull(resultJson.workItemId),
		vertical: sanitizeTextOrNull(
			resultJson.vertical,
			MAX_RESEARCH_VERTICAL_CHARS,
			{
				scrub: true,
				stripCtrl: true,
			},
		),
		verdict: sanitizeTextOrNull(
			resultJson.verdict,
			MAX_RESEARCH_VERDICT_CHARS,
			{
				scrub: true,
				stripCtrl: true,
			},
		),
	};
}

/** Build an initial `running` row when `startRun` launches a fresh sandbox research run. */
export function buildResearchRunRowFromStart(params: {
	readonly environment: string;
	readonly input: ResearchStartInput;
	readonly response: ResearchStartResponse;
	readonly now?: Date;
}): ResearchRunRowInput {
	const now = params.now ?? new Date();
	const cappedArgs = capArgsBytes(params.input.args);
	return {
		environment: params.environment,
		runId: params.response.runId,
		status: "running",
		mode: params.response.mode,
		scriptPath: sanitizeTextOrNull(
			params.response.scriptPath,
			MAX_PATH_TEXT_LEN,
		),
		scriptSha256: sanitizeTextOrNull(params.response.scriptSha256, MAX_SHA_LEN),
		commitSha: sanitizeTextOrNull(params.response.commitSha, MAX_SHA_LEN),
		label: sanitizeTextOrNull(params.response.label, MAX_RESEARCH_LABEL_CHARS, {
			scrub: true,
			stripCtrl: true,
		}),
		workItemId: sanitizeWorkItemIdOrNull(
			params.response.workItemId ?? params.input.workItemId,
		),
		vertical: sanitizeTextOrNull(
			params.response.vertical ?? params.input.vertical,
			MAX_RESEARCH_VERTICAL_CHARS,
			{ scrub: true, stripCtrl: true },
		),
		verdict: sanitizeTextOrNull(
			params.response.verdict ?? params.input.verdict,
			MAX_RESEARCH_VERDICT_CHARS,
			{ scrub: true, stripCtrl: true },
		),
		args: cappedArgs,
		startedAt: parseDateOrNull(params.response.startedAt) ?? now,
		completedAt: null,
		durationSeconds: null,
		exitCode: null,
		peakRssMb: null,
		errorCode: null,
		message: null,
		resultBytes: null,
		resultTruncated: false,
		resultJson: null,
		summaryJson: null,
	};
}

/** Build a row from a polled `ResearchStatusResponse` (terminal or running). */
export function buildResearchRunRowFromStatus(params: {
	readonly environment: string;
	readonly status: ResearchStatusResponse;
	readonly now?: Date;
}): ResearchRunRowInput {
	const now = params.now ?? new Date();
	const s = params.status;
	const hasResultPayload = s.resultJson !== null && s.resultJson !== undefined;
	const sanitizedResult = hasResultPayload
		? sanitizeJsonForPg(scrubJsonSecrets(s.resultJson))
		: null;
	const summaryJson = hasResultPayload
		? extractCompactResearchSummary(sanitizedResult)
		: null;
	const fallback = fallbackMetaFromResultJson(sanitizedResult);
	const startedAt = parseDateOrNull(s.startedAt) ?? now;
	const completedAt =
		s.status === "running"
			? null
			: (parseDateOrNull(s.finishedAt) ?? parseDateOrNull(s.updatedAt) ?? now);
	const rawBytes = nonNegPgIntOrNull(s.resultBytes);
	const resultBytes = rawBytes === 0 && !hasResultPayload ? null : rawBytes;
	// RESEARCH_STATUS_COMMAND drops summary.args = [] under BASE_LIMIT; preserve launch args via NULL.
	const args = s.args.length > 0 ? capArgsBytes(s.args) : null;

	return {
		environment: params.environment,
		runId: s.runId,
		status: s.status,
		mode: s.mode,
		scriptPath: sanitizeTextOrNull(s.scriptPath, MAX_PATH_TEXT_LEN),
		scriptSha256: sanitizeTextOrNull(s.scriptSha256, MAX_SHA_LEN),
		commitSha: sanitizeTextOrNull(s.commitSha, MAX_SHA_LEN),
		label: sanitizeTextOrNull(s.label, MAX_RESEARCH_LABEL_CHARS, {
			scrub: true,
			stripCtrl: true,
		}),
		workItemId: sanitizeWorkItemIdOrNull(s.workItemId) ?? fallback.workItemId,
		vertical:
			sanitizeTextOrNull(s.vertical, MAX_RESEARCH_VERTICAL_CHARS, {
				scrub: true,
				stripCtrl: true,
			}) ?? fallback.vertical,
		verdict:
			sanitizeTextOrNull(s.verdict, MAX_RESEARCH_VERDICT_CHARS, {
				scrub: true,
				stripCtrl: true,
			}) ?? fallback.verdict,
		args,
		startedAt,
		completedAt,
		durationSeconds: finiteNonNegOrNull(s.durationSeconds),
		exitCode: pgIntOrNull(s.exitCode),
		peakRssMb: finiteNonNegOrNull(s.peakRssMb),
		errorCode: sanitizeTextOrNull(s.errorCode, MAX_ERROR_CODE_LEN, {
			stripCtrl: true,
		}),
		message: sanitizeTextOrNull(s.message, MAX_MESSAGE_LEN, {
			scrub: true,
			stripCtrl: true,
		}),
		resultBytes,
		resultTruncated: s.resultTruncated === true,
		resultJson: sanitizedResult,
		summaryJson,
	};
}

const MERGED_RESULT_TRUNCATED_SQL = `CASE
	WHEN EXCLUDED.result_json IS NOT NULL THEN EXCLUDED.result_truncated
	WHEN poly_research_runs.result_json IS NOT NULL THEN poly_research_runs.result_truncated
	ELSE (poly_research_runs.result_truncated OR EXCLUDED.result_truncated)
END`;

const MERGED_UPDATE_MESSAGE_SQL = `CASE
	WHEN poly_research_runs.result_json IS NULL
		AND EXCLUDED.result_json IS NULL
		AND (
			(SELECT result_db_overflow FROM incoming)
			OR position('${RESEARCH_RESULT_OVERFLOW_NOTE}' IN COALESCE(poly_research_runs.message, '')) > 0
		)
		AND position('${RESEARCH_RESULT_OVERFLOW_NOTE}' IN COALESCE(COALESCE($19::text, poly_research_runs.message), '')) = 0
	THEN
		CASE
			WHEN NULLIF(COALESCE($19::text, poly_research_runs.message), '') IS NULL
			THEN '${RESEARCH_RESULT_OVERFLOW_NOTE}'
			ELSE COALESCE($19::text, poly_research_runs.message) || '; ${RESEARCH_RESULT_OVERFLOW_NOTE}'
		END
	ELSE COALESCE($19::text, poly_research_runs.message)
END`;

export const UPSERT_RESEARCH_RUN_SQL = `
WITH incoming AS (
	SELECT
		$1::text AS environment,
		$2::text AS run_id,
		$3::text AS status,
		$4::text AS mode,
		$5::text AS script_path,
		$6::text AS script_sha256,
		$7::text AS commit_sha,
		$8::text AS label,
		$9::text AS work_item_id,
		$10::text AS vertical,
		$11::text AS verdict,
		CASE
			WHEN $12::text::jsonb IS NOT NULL
				AND jsonb_typeof($12::text::jsonb) = 'array'
				AND octet_length($12::text::jsonb::text) <= 8192
			THEN $12::text::jsonb
			ELSE NULL
		END AS args,
		$13::timestamptz AS started_at,
		$14::timestamptz AS completed_at,
		$15::double precision AS duration_seconds,
		$16::integer AS exit_code,
		$17::double precision AS peak_rss_mb,
		$18::text AS error_code,
		$19::text AS base_message,
		$20::integer AS result_bytes,
		$21::boolean AS input_truncated,
		CASE
			WHEN $22::text::jsonb IS NOT NULL
				AND octet_length($22::text::jsonb::text) <= ${RESEARCH_RESULT_DB_MAX_BYTES}
			THEN $22::text::jsonb
			ELSE NULL
		END AS result_json,
		($22::text::jsonb IS NOT NULL AND octet_length($22::text::jsonb::text) > ${RESEARCH_RESULT_DB_MAX_BYTES}) AS result_db_overflow,
		CASE
			WHEN $23::text::jsonb IS NOT NULL
				AND jsonb_typeof($23::text::jsonb) = 'object'
				AND octet_length($23::text::jsonb::text) <= 8192
			THEN $23::text::jsonb
			ELSE NULL
		END AS summary_json
)
INSERT INTO poly_research_runs (
	environment,
	run_id,
	status,
	mode,
	script_path,
	script_sha256,
	commit_sha,
	label,
	work_item_id,
	vertical,
	verdict,
	args,
	started_at,
	completed_at,
	updated_at,
	duration_seconds,
	exit_code,
	peak_rss_mb,
	error_code,
	message,
	result_bytes,
	result_truncated,
	result_json,
	summary_json
)
SELECT
	i.environment,
	i.run_id,
	i.status,
	i.mode,
	i.script_path,
	i.script_sha256,
	i.commit_sha,
	i.label,
	i.work_item_id,
	i.vertical,
	i.verdict,
	i.args,
	i.started_at,
	i.completed_at,
	now(),
	i.duration_seconds,
	i.exit_code,
	i.peak_rss_mb,
	i.error_code,
	CASE
		WHEN i.result_db_overflow THEN
			CASE
				WHEN NULLIF(i.base_message, '') IS NULL THEN '${RESEARCH_RESULT_OVERFLOW_NOTE}'
				WHEN position('${RESEARCH_RESULT_OVERFLOW_NOTE}' IN i.base_message) > 0 THEN i.base_message
				ELSE i.base_message || '; ${RESEARCH_RESULT_OVERFLOW_NOTE}'
			END
		ELSE i.base_message
	END,
	i.result_bytes,
	(i.input_truncated OR i.result_db_overflow),
	i.result_json,
	i.summary_json
FROM incoming i
ON CONFLICT (environment, run_id) DO UPDATE SET
	status = EXCLUDED.status,
	mode = COALESCE(EXCLUDED.mode, poly_research_runs.mode),
	script_path = COALESCE(EXCLUDED.script_path, poly_research_runs.script_path),
	script_sha256 = COALESCE(EXCLUDED.script_sha256, poly_research_runs.script_sha256),
	commit_sha = COALESCE(EXCLUDED.commit_sha, poly_research_runs.commit_sha),
	label = COALESCE(EXCLUDED.label, poly_research_runs.label),
	work_item_id = COALESCE(EXCLUDED.work_item_id, poly_research_runs.work_item_id),
	vertical = COALESCE(EXCLUDED.vertical, poly_research_runs.vertical),
	verdict = COALESCE(EXCLUDED.verdict, poly_research_runs.verdict),
	args = COALESCE(EXCLUDED.args, poly_research_runs.args),
	started_at = LEAST(poly_research_runs.started_at, EXCLUDED.started_at),
	completed_at = COALESCE(poly_research_runs.completed_at, EXCLUDED.completed_at),
	updated_at = now(),
	duration_seconds = COALESCE(EXCLUDED.duration_seconds, poly_research_runs.duration_seconds),
	exit_code = COALESCE(EXCLUDED.exit_code, poly_research_runs.exit_code),
	peak_rss_mb = COALESCE(EXCLUDED.peak_rss_mb, poly_research_runs.peak_rss_mb),
	error_code = COALESCE(EXCLUDED.error_code, poly_research_runs.error_code),
	message = ${MERGED_UPDATE_MESSAGE_SQL},
	result_bytes = COALESCE(EXCLUDED.result_bytes, poly_research_runs.result_bytes),
	result_truncated = ${MERGED_RESULT_TRUNCATED_SQL},
	result_json = COALESCE(EXCLUDED.result_json, poly_research_runs.result_json),
	summary_json = COALESCE(EXCLUDED.summary_json, poly_research_runs.summary_json)
WHERE (
	poly_research_runs.status = 'running'
	OR EXCLUDED.status = poly_research_runs.status
)
AND (
	poly_research_runs.status,
	poly_research_runs.mode,
	poly_research_runs.script_path,
	poly_research_runs.script_sha256,
	poly_research_runs.commit_sha,
	poly_research_runs.label,
	poly_research_runs.work_item_id,
	poly_research_runs.vertical,
	poly_research_runs.verdict,
	poly_research_runs.args,
	poly_research_runs.started_at,
	poly_research_runs.completed_at,
	poly_research_runs.duration_seconds,
	poly_research_runs.exit_code,
	poly_research_runs.peak_rss_mb,
	poly_research_runs.error_code,
	poly_research_runs.message,
	poly_research_runs.result_bytes,
	poly_research_runs.result_truncated,
	poly_research_runs.result_json,
	poly_research_runs.summary_json
) IS DISTINCT FROM (
	EXCLUDED.status,
	COALESCE(EXCLUDED.mode, poly_research_runs.mode),
	COALESCE(EXCLUDED.script_path, poly_research_runs.script_path),
	COALESCE(EXCLUDED.script_sha256, poly_research_runs.script_sha256),
	COALESCE(EXCLUDED.commit_sha, poly_research_runs.commit_sha),
	COALESCE(EXCLUDED.label, poly_research_runs.label),
	COALESCE(EXCLUDED.work_item_id, poly_research_runs.work_item_id),
	COALESCE(EXCLUDED.vertical, poly_research_runs.vertical),
	COALESCE(EXCLUDED.verdict, poly_research_runs.verdict),
	COALESCE(EXCLUDED.args, poly_research_runs.args),
	LEAST(poly_research_runs.started_at, EXCLUDED.started_at),
	COALESCE(poly_research_runs.completed_at, EXCLUDED.completed_at),
	COALESCE(EXCLUDED.duration_seconds, poly_research_runs.duration_seconds),
	COALESCE(EXCLUDED.exit_code, poly_research_runs.exit_code),
	COALESCE(EXCLUDED.peak_rss_mb, poly_research_runs.peak_rss_mb),
	COALESCE(EXCLUDED.error_code, poly_research_runs.error_code),
	${MERGED_UPDATE_MESSAGE_SQL},
	COALESCE(EXCLUDED.result_bytes, poly_research_runs.result_bytes),
	${MERGED_RESULT_TRUNCATED_SQL},
	COALESCE(EXCLUDED.result_json, poly_research_runs.result_json),
	COALESCE(EXCLUDED.summary_json, poly_research_runs.summary_json)
)
`;

export const MARK_RESEARCH_RUN_STOPPED_SQL = `
UPDATE poly_research_runs
SET
	status = 'stopped',
	completed_at = COALESCE(completed_at, $3::timestamptz),
	updated_at = now()
WHERE environment = $1::text
  AND run_id = $2::text
  AND status = 'running'
`;

export const MARK_RESEARCH_RUN_LOST_SQL = `
UPDATE poly_research_runs
SET
	status = 'failed',
	error_code = 'process_lost',
	completed_at = COALESCE(completed_at, $3::timestamptz),
	updated_at = now()
WHERE environment = $1::text
  AND run_id = $2::text
  AND status = 'running'
`;

export const PRUNE_RESEARCH_RUNS_SQL = `
DELETE FROM poly_research_runs
WHERE ctid IN (
	SELECT ctid FROM poly_research_runs
	WHERE COALESCE(completed_at, started_at) < $1::timestamptz
	ORDER BY COALESCE(completed_at, started_at)
	LIMIT $2::integer
)
`;

export const LIST_RUNNING_RESEARCH_RUNS_SQL = `
SELECT run_id
FROM poly_research_runs
WHERE environment = $1::text
  AND status = 'running'
ORDER BY started_at ASC
LIMIT $2::integer
`;

export const HAS_RESEARCH_RUN_FOR_ENV_SQL = `
SELECT 1 AS present
FROM poly_research_runs
WHERE environment = $1::text
LIMIT 1
`;

const LIST_COLS = `
	run_id,
	status,
	mode,
	script_path,
	script_sha256,
	commit_sha,
	label,
	work_item_id,
	vertical,
	verdict,
	args,
	started_at,
	completed_at,
	updated_at,
	duration_seconds,
	exit_code,
	peak_rss_mb,
	error_code,
	message,
	result_bytes,
	result_truncated,
	summary_json
`;

export const GET_PERSISTED_RESEARCH_RUN_META_SQL = `
SELECT
	${LIST_COLS}
FROM poly_research_runs
WHERE environment = $1::text
  AND run_id = $2::text
LIMIT 1
`;

export const GET_PERSISTED_RESEARCH_RUN_FULL_SQL = `
SELECT
	${LIST_COLS},
	result_json
FROM poly_research_runs
WHERE environment = $1::text
  AND run_id = $2::text
LIMIT 1
`;

export const GET_PERSISTED_RESEARCH_RUN_PATH_SQL = `
SELECT
	${LIST_COLS},
	result_json #> $3::text[] AS projected_json,
	(result_json IS NOT NULL AND (result_json #> $3::text[]) IS NOT NULL) AS projected_found
FROM poly_research_runs
WHERE environment = $1::text
  AND run_id = $2::text
LIMIT 1
`;

export function buildListPersistedResearchRunsQuery(
	filters: ResearchRunListFilters,
): { readonly text: string; readonly params: unknown[] } {
	const rawLimit = filters.limit ?? 20;
	const safeLimit = Number.isFinite(rawLimit)
		? Math.max(1, Math.min(Math.trunc(rawLimit), 100))
		: 20;
	const clauses: string[] = ["environment = $1::text"];
	const params: unknown[] = [filters.environment];
	let idx = 2;

	if (filters.workItemId !== undefined) {
		clauses.push(`work_item_id = $${idx}::text`);
		params.push(stripPgUnsafeChars(filters.workItemId));
		idx += 1;
	}
	if (filters.label !== undefined) {
		clauses.push(`label = $${idx}::text`);
		params.push(stripPgUnsafeChars(filters.label));
		idx += 1;
	}
	if (filters.verdict !== undefined) {
		clauses.push(`verdict = $${idx}::text`);
		params.push(stripPgUnsafeChars(filters.verdict));
		idx += 1;
	}
	if (filters.vertical !== undefined) {
		clauses.push(`vertical = $${idx}::text`);
		params.push(stripPgUnsafeChars(filters.vertical));
		idx += 1;
	}

	params.push(safeLimit);
	const text = `
SELECT
	${LIST_COLS}
FROM poly_research_runs
WHERE ${clauses.join("\n  AND ")}
ORDER BY started_at DESC NULLS LAST, run_id DESC
LIMIT $${idx}::integer
`;
	return { text, params };
}

function affectedCount(result: unknown): number {
	const count = result as {
		count?: number | null;
		rowCount?: number | null;
	} | null;
	if (typeof count?.count === "number") return count.count;
	if (typeof count?.rowCount === "number") return count.rowCount;
	return 0;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
	const rows = Array.isArray(result)
		? result
		: (((result as { rows?: unknown[] } | null)?.rows ?? []) as unknown[]);
	return rows.filter(
		(r): r is Record<string, unknown> => r !== null && typeof r === "object",
	);
}

function isoOrNull(value: unknown): string | null {
	if (value instanceof Date && Number.isFinite(value.getTime())) {
		return value.toISOString();
	}
	if (typeof value === "string" && value.length > 0) {
		const ms = Date.parse(value);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	}
	return null;
}

function parseJsonContainer(raw: unknown): unknown {
	if (typeof raw === "string") {
		try {
			return JSON.parse(raw);
		} catch {
			return null;
		}
	}
	return raw ?? null;
}

function mapPersistedRow(
	r: Record<string, unknown>,
	mode: "meta" | "full" | "path",
): PersistedResearchRunRow | null {
	const runId = typeof r.run_id === "string" ? r.run_id : null;
	const startedAt = isoOrNull(r.started_at);
	const updatedAt = isoOrNull(r.updated_at) ?? startedAt;
	const status =
		r.status === "running" ||
		r.status === "done" ||
		r.status === "failed" ||
		r.status === "stopped"
			? r.status
			: null;
	if (!runId || !startedAt || !updatedAt || !status) return null;

	const rawMode =
		r.mode === "repo_script" || r.mode === "inline_script" ? r.mode : null;
	const rawErr =
		typeof r.error_code === "string" && KNOWN_ERROR_CODES.has(r.error_code)
			? (r.error_code as ResearchErrorCode)
			: null;
	const parsedArgs = parseJsonContainer(r.args);
	const args = Array.isArray(parsedArgs)
		? parsedArgs.filter((a): a is string => typeof a === "string")
		: [];
	const parsedSummary = parseJsonContainer(r.summary_json);
	const summaryJson = isPlainObject(parsedSummary) ? parsedSummary : null;

	const base: PersistedResearchRunRow = {
		runId,
		status,
		mode: rawMode,
		scriptPath: typeof r.script_path === "string" ? r.script_path : null,
		scriptSha256: typeof r.script_sha256 === "string" ? r.script_sha256 : null,
		commitSha: typeof r.commit_sha === "string" ? r.commit_sha : null,
		label: typeof r.label === "string" ? r.label : null,
		workItemId: typeof r.work_item_id === "string" ? r.work_item_id : null,
		vertical: typeof r.vertical === "string" ? r.vertical : null,
		verdict: typeof r.verdict === "string" ? r.verdict : null,
		args,
		startedAt,
		completedAt: isoOrNull(r.completed_at),
		updatedAt,
		durationSeconds: finiteNonNegOrNull(r.duration_seconds),
		exitCode: pgIntOrNull(r.exit_code),
		peakRssMb: finiteNonNegOrNull(r.peak_rss_mb),
		errorCode: rawErr,
		message: typeof r.message === "string" ? r.message : null,
		resultBytes: nonNegPgIntOrNull(r.result_bytes),
		resultTruncated: r.result_truncated === true,
		// postgres.js already decodes OID 3802 (jsonb) via JSON.parse; do not double-parse string leaves.
		resultJson:
			mode === "full"
				? (r.result_json ?? null)
				: mode === "path"
					? (r.projected_json ?? null)
					: null,
		summaryJson,
		...(mode === "path" ? { projectedFound: r.projected_found === true } : {}),
	};
	return base;
}

/** Idempotently insert or advance one research run row inside a 2 s bounded transaction. */
export async function upsertResearchRun(
	sql: Sql,
	row: ResearchRunRowInput,
): Promise<number> {
	const safeArgs =
		row.args !== null && row.args.length > 0 ? capArgsBytes(row.args) : null;
	const safeResult =
		row.resultJson !== null && row.resultJson !== undefined
			? sanitizeJsonForPg(row.resultJson)
			: null;
	const safeSummary =
		row.summaryJson !== null && row.summaryJson !== undefined
			? (sanitizeJsonForPg(row.summaryJson) as Record<string, unknown>)
			: null;
	const safeResultBytes = nonNegPgIntOrNull(row.resultBytes);

	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(UPSERT_RESEARCH_RUN_SQL, [
			stripPgUnsafeChars(row.environment),
			stripPgUnsafeChars(row.runId),
			row.status,
			row.mode,
			sanitizeTextOrNull(row.scriptPath, MAX_PATH_TEXT_LEN),
			sanitizeTextOrNull(row.scriptSha256, MAX_SHA_LEN),
			sanitizeTextOrNull(row.commitSha, MAX_SHA_LEN),
			sanitizeTextOrNull(row.label, MAX_RESEARCH_LABEL_CHARS, {
				scrub: true,
				stripCtrl: true,
			}),
			sanitizeWorkItemIdOrNull(row.workItemId),
			sanitizeTextOrNull(row.vertical, MAX_RESEARCH_VERTICAL_CHARS, {
				scrub: true,
				stripCtrl: true,
			}),
			sanitizeTextOrNull(row.verdict, MAX_RESEARCH_VERDICT_CHARS, {
				scrub: true,
				stripCtrl: true,
			}),
			safeArgs !== null ? JSON.stringify(safeArgs) : null,
			row.startedAt.toISOString(),
			row.completedAt ? row.completedAt.toISOString() : null,
			finiteNonNegOrNull(row.durationSeconds),
			pgIntOrNull(row.exitCode),
			finiteNonNegOrNull(row.peakRssMb),
			sanitizeTextOrNull(row.errorCode, MAX_ERROR_CODE_LEN, {
				stripCtrl: true,
			}),
			sanitizeTextOrNull(row.message, MAX_MESSAGE_LEN, {
				scrub: true,
				stripCtrl: true,
			}),
			safeResultBytes,
			row.resultTruncated,
			safeResult !== null ? JSON.stringify(safeResult) : null,
			safeSummary !== null ? JSON.stringify(safeSummary) : null,
		]);
		return affectedCount(res);
	});
}

/** Transition a `running` row to `stopped` without altering lineage columns or terminal rows. */
export async function markResearchRunStopped(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly runId: string;
		readonly completedAt?: Date;
	},
): Promise<number> {
	const completedAt = params.completedAt ?? new Date();
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(MARK_RESEARCH_RUN_STOPPED_SQL, [
			params.environment,
			params.runId,
			completedAt.toISOString(),
		]);
		return affectedCount(res);
	});
}

/** Transition a `running` row whose sandbox dir vanished (`not_found`) to `failed` / `process_lost`. */
export async function markResearchRunLost(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly runId: string;
		readonly completedAt?: Date;
	},
): Promise<number> {
	const completedAt = params.completedAt ?? new Date();
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(MARK_RESEARCH_RUN_LOST_SQL, [
			params.environment,
			params.runId,
			completedAt.toISOString(),
		]);
		return affectedCount(res);
	});
}

/** Delete at most `limit` rows older than `cutoffIso` using `COALESCE(completed_at, started_at)`. */
export async function pruneResearchRuns(
	sql: Sql,
	cutoffIso: string,
	limit: number = RESEARCH_RUN_RETENTION_BATCH_SIZE,
): Promise<number> {
	const safeLimit = Number.isFinite(limit)
		? Math.max(
				1,
				Math.min(Math.trunc(limit), RESEARCH_RUN_RETENTION_BATCH_SIZE),
			)
		: RESEARCH_RUN_RETENTION_BATCH_SIZE;
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(PRUNE_RESEARCH_RUNS_SQL, [
			cutoffIso,
			safeLimit,
		]);
		return affectedCount(res);
	});
}

/** Return up to `limit` oldest `running` runIds for this environment (uses partial index). */
export async function listRunningResearchRunIds(
	sql: Sql,
	environment: string,
	limit = 2,
): Promise<string[]> {
	const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 50));
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(LIST_RUNNING_RESEARCH_RUNS_SQL, [
			environment,
			safeLimit,
		]);
		return rowsOf(res)
			.map((r) => r.run_id)
			.filter((id): id is string => typeof id === "string" && id.length > 0);
	});
}

/** Return true when at least one row already exists for `environment`. */
export async function hasResearchRunForEnv(
	sql: Sql,
	environment: string,
): Promise<boolean> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(HAS_RESEARCH_RUN_FOR_ENV_SQL, [environment]);
		return rowsOf(res).length > 0;
	});
}

/** Return up to `limit` (clamped 1..100) newest persisted research runs (never selects `result_json`). */
export async function listPersistedResearchRuns(
	sql: Sql,
	filters: ResearchRunListFilters,
): Promise<PersistedResearchRunRow[]> {
	const query = buildListPersistedResearchRunsQuery(filters);
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(query.text, query.params as never[]);
		return rowsOf(res)
			.map((r) => mapPersistedRow(r, "meta"))
			.filter((r): r is PersistedResearchRunRow => r !== null);
	});
}

/** Return one persisted research run with full `result_json`, metadata-only, or SQL `#>` projection. */
export async function getPersistedResearchRun(
	sql: Sql,
	opts: ResearchRunGetOptions,
): Promise<PersistedResearchRunRow | null> {
	const hasPath =
		Array.isArray(opts.pathSegments) && opts.pathSegments.length > 0;
	const mode: "meta" | "full" | "path" =
		opts.fields === "meta" ? "meta" : hasPath ? "path" : "full";
	const statement =
		mode === "meta"
			? GET_PERSISTED_RESEARCH_RUN_META_SQL
			: mode === "path"
				? GET_PERSISTED_RESEARCH_RUN_PATH_SQL
				: GET_PERSISTED_RESEARCH_RUN_FULL_SQL;
	const params =
		mode === "path"
			? [opts.environment, opts.runId, [...(opts.pathSegments ?? [])]]
			: [opts.environment, opts.runId];

	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(statement, params as never[]);
		const first = rowsOf(res)[0];
		return first ? mapPersistedRow(first, mode) : null;
	});
}
