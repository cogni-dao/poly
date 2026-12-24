// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Read-only hosted backtest trial lineage & budget CLI (`task.1791071275`, `poly-rsi-mvp` M3e).
 * Reads `/api/v1/poly/backtest` and `/api/v1/poly/backtest/<runId>` strictly over HTTP `GET`,
 * or loads an offline `--input <json>` fixture, maps runs into `TrialRecord[]` without
 * fabricating missing manifests or timestamps, and runs `summarizeTrialHistory`,
 * `buildTrialLineageChain` (`--target`), and `composeNextTrialFeedback` (`--parent`/`--child`).
 * Never imports `zod` directly (root workspace does not declare it; reuses exported schemas
 * from `trial-ancestry.ts`), never writes files, never mutates node state, and never prints
 * API keys.
 *
 * Usage:
 *   tsx scripts/quant/backtest-lineage-read.ts (--origin <url> | --input <json>)
 *     [--target <runId>] [--parent <runId> --child <runId>]
 *     [--max-trials 20] [--max-wall-seconds 86400] [--max-unique-patches <n>]
 *     [--limit 20] [--json]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	buildTrialLineageChain,
	composeNextTrialFeedback,
	DevelopmentReadingResultSchema,
	summarizeTrialHistory,
	type TrialChangedComponent,
	TrialChangedComponentSchema,
	type TrialFeedbackResult,
	type TrialHistorySummary,
	type TrialLineageChainResult,
	type TrialLossTerm,
	TrialLossTermSchema,
	type TrialRecord,
	TrialRecordSchema,
	TrialRunIdSchema,
	type TrialStatus,
	TrialStatusSchema,
} from "../../app/src/features/backtest/trial-ancestry";

const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const ISO_OFFSET_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DEFAULT_LIMIT = 20;
const DEFAULT_MAX_TRIALS = 20;
const DEFAULT_MAX_WALL_SECONDS = 86_400;
const REPLAY_DIRECTION_NOTE =
	"REPLAY_CHOOSES_NEVER_JUDGES: development replay selects candidates for paired paper testing only and never judges or promotes.";

interface ApiHistoryItem {
	readonly runId: string;
	readonly status: TrialStatus;
	readonly startedAt?: string | null;
	readonly updatedAt?: string | null;
	readonly commitSha?: string | null;
	readonly patchSha256?: string | null;
	readonly manifestSha256?: string | null;
	readonly parentTrialId?: string | null;
	readonly hypothesis?: string | null;
	readonly lossTerm?: TrialLossTerm | null;
	readonly changedComponent?: TrialChangedComponent | null;
	readonly developmentReading?: unknown;
}

interface ApiTrialMeta {
	readonly parentTrialId?: string | null;
	readonly hypothesis?: string | null;
	readonly lossTerm?: TrialLossTerm | null;
	readonly changedComponent?: TrialChangedComponent | null;
}

interface ApiManifest {
	readonly createdAt?: string | null;
	readonly commitSha?: string | null;
	readonly patchSha256?: string | null;
	readonly manifestSha256?: string | null;
	readonly trial?: ApiTrialMeta | null;
}

interface ApiSummary {
	readonly commitSha?: string | null;
	readonly patchSha256?: string | null;
	readonly durationSeconds?: number | null;
	readonly startedAt?: string | null;
	readonly parity?: { readonly faults?: readonly unknown[] } | null;
}

interface ApiStatusResponse {
	readonly runId: string;
	readonly status: TrialStatus;
	readonly commitSha?: string | null;
	readonly startedAt?: string | null;
	readonly updatedAt?: string | null;
	readonly summary?: ApiSummary | null;
	readonly manifest?: ApiManifest | null;
	readonly developmentReading?: unknown;
	readonly developmentReadings?: unknown;
}

export interface CliOptions {
	readonly inputPath: string | null;
	readonly origin: string | null;
	readonly targetRunId: string | null;
	readonly parentRunId: string | null;
	readonly childRunId: string | null;
	readonly maxTrials: number;
	readonly maxWallSeconds: number;
	readonly maxUniquePatches: number | null;
	readonly limit: number;
	readonly json: boolean;
	readonly help: boolean;
}

export interface SkippedRunEntry {
	readonly runId: string | null;
	readonly reason: string;
}

export type BacktestFeedbackReport =
	| {
			readonly status: "ok";
			readonly result: TrialFeedbackResult;
	  }
	| {
			readonly status: "missing_record";
			readonly missingRunIds: readonly string[];
			readonly result: null;
	  };

export interface BacktestLineageReport {
	readonly schemaVersion: 1;
	readonly source: "fixture" | "api";
	readonly origin: string | null;
	readonly note: string;
	readonly budget: {
		readonly maxTrials: number;
		readonly maxWallSeconds: number;
		readonly maxUniquePatches: number | null;
	};
	readonly recordsCount: number;
	readonly summary: TrialHistorySummary;
	readonly lineage: TrialLineageChainResult | null;
	readonly feedback: BacktestFeedbackReport | null;
	readonly skippedRuns: readonly SkippedRunEntry[];
	readonly warnings: readonly string[];
}

export interface FetchJsonResult {
	readonly ok: boolean;
	readonly status: number;
	readonly data: unknown;
}

export type FetchGetFn = (
	url: string,
	headers: Readonly<Record<string, string>>,
) => Promise<FetchJsonResult>;

function compareAscii(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalNullableString(
	value: unknown,
	label: string,
): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") {
		throw new Error(`Expected ${label} to be string or null`);
	}
	return value;
}

function optionalNullableLossTerm(
	value: unknown,
	label: string,
): TrialLossTerm | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	const parsed = TrialLossTermSchema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`Invalid ${label} enum value`);
	}
	return parsed.data;
}

function optionalNullableChangedComponent(
	value: unknown,
	label: string,
): TrialChangedComponent | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	const parsed = TrialChangedComponentSchema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`Invalid ${label} enum value`);
	}
	return parsed.data;
}

function parseTrialMeta(
	raw: unknown,
	label: string,
): ApiTrialMeta | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	if (!isPlainObject(raw)) {
		throw new Error(`Expected ${label} to be an object or null`);
	}
	const parentTrialId = optionalNullableString(
		raw.parentTrialId,
		`${label}.parentTrialId`,
	);
	const hypothesis = optionalNullableString(
		raw.hypothesis,
		`${label}.hypothesis`,
	);
	const lossTerm = optionalNullableLossTerm(raw.lossTerm, `${label}.lossTerm`);
	const changedComponent = optionalNullableChangedComponent(
		raw.changedComponent,
		`${label}.changedComponent`,
	);
	return {
		...(parentTrialId !== undefined ? { parentTrialId } : {}),
		...(hypothesis !== undefined ? { hypothesis } : {}),
		...(lossTerm !== undefined ? { lossTerm } : {}),
		...(changedComponent !== undefined ? { changedComponent } : {}),
	};
}

function parseApiManifest(
	raw: unknown,
	label: string,
): ApiManifest | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	if (!isPlainObject(raw)) {
		throw new Error(`Expected ${label} to be an object or null`);
	}
	const createdAt = optionalNullableString(raw.createdAt, `${label}.createdAt`);
	const commitSha = optionalNullableString(raw.commitSha, `${label}.commitSha`);
	const patchSha256 = optionalNullableString(
		raw.patchSha256,
		`${label}.patchSha256`,
	);
	const manifestSha256 = optionalNullableString(
		raw.manifestSha256,
		`${label}.manifestSha256`,
	);
	const trial = parseTrialMeta(raw.trial, `${label}.trial`);
	return {
		...(createdAt !== undefined ? { createdAt } : {}),
		...(commitSha !== undefined ? { commitSha } : {}),
		...(patchSha256 !== undefined ? { patchSha256 } : {}),
		...(manifestSha256 !== undefined ? { manifestSha256 } : {}),
		...(trial !== undefined ? { trial } : {}),
	};
}

function parseApiSummary(
	raw: unknown,
	label: string,
): ApiSummary | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	if (!isPlainObject(raw)) {
		throw new Error(`Expected ${label} to be an object or null`);
	}
	const commitSha = optionalNullableString(raw.commitSha, `${label}.commitSha`);
	const patchSha256 = optionalNullableString(
		raw.patchSha256,
		`${label}.patchSha256`,
	);
	const startedAt = optionalNullableString(raw.startedAt, `${label}.startedAt`);
	let durationSeconds: number | null | undefined;
	if (raw.durationSeconds === null) {
		durationSeconds = null;
	} else if (raw.durationSeconds !== undefined) {
		if (
			typeof raw.durationSeconds !== "number" ||
			!Number.isSafeInteger(raw.durationSeconds) ||
			raw.durationSeconds < 0
		) {
			throw new Error(`Invalid ${label}.durationSeconds`);
		}
		durationSeconds = raw.durationSeconds;
	}
	let parity: { readonly faults?: readonly unknown[] } | null | undefined;
	if (raw.parity === null) {
		parity = null;
	} else if (raw.parity !== undefined) {
		if (!isPlainObject(raw.parity)) {
			throw new Error(`Expected ${label}.parity to be an object or null`);
		}
		if (raw.parity.faults !== undefined && !Array.isArray(raw.parity.faults)) {
			throw new Error(`Expected ${label}.parity.faults to be an array`);
		}
		parity =
			raw.parity.faults !== undefined ? { faults: raw.parity.faults } : {};
	}
	return {
		...(commitSha !== undefined ? { commitSha } : {}),
		...(patchSha256 !== undefined ? { patchSha256 } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		...(durationSeconds !== undefined ? { durationSeconds } : {}),
		...(parity !== undefined ? { parity } : {}),
	};
}

function parseApiHistoryItem(raw: unknown, index: number): ApiHistoryItem {
	const label = `runs[${index}]`;
	if (!isPlainObject(raw)) {
		throw new Error(`Expected ${label} to be an object`);
	}
	const runId = TrialRunIdSchema.safeParse(raw.runId);
	if (!runId.success) {
		throw new Error(`Invalid ${label}.runId UUID`);
	}
	const status = TrialStatusSchema.safeParse(raw.status);
	if (!status.success) {
		throw new Error(`Invalid ${label}.status`);
	}
	const startedAt = optionalNullableString(raw.startedAt, `${label}.startedAt`);
	const updatedAt = optionalNullableString(raw.updatedAt, `${label}.updatedAt`);
	const commitSha = optionalNullableString(raw.commitSha, `${label}.commitSha`);
	const patchSha256 = optionalNullableString(
		raw.patchSha256,
		`${label}.patchSha256`,
	);
	const manifestSha256 = optionalNullableString(
		raw.manifestSha256,
		`${label}.manifestSha256`,
	);
	const parentTrialId = optionalNullableString(
		raw.parentTrialId,
		`${label}.parentTrialId`,
	);
	const hypothesis = optionalNullableString(
		raw.hypothesis,
		`${label}.hypothesis`,
	);
	const lossTerm = optionalNullableLossTerm(raw.lossTerm, `${label}.lossTerm`);
	const changedComponent = optionalNullableChangedComponent(
		raw.changedComponent,
		`${label}.changedComponent`,
	);
	return {
		runId: runId.data,
		status: status.data,
		...(startedAt !== undefined ? { startedAt } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		...(commitSha !== undefined ? { commitSha } : {}),
		...(patchSha256 !== undefined ? { patchSha256 } : {}),
		...(manifestSha256 !== undefined ? { manifestSha256 } : {}),
		...(parentTrialId !== undefined ? { parentTrialId } : {}),
		...(hypothesis !== undefined ? { hypothesis } : {}),
		...(lossTerm !== undefined ? { lossTerm } : {}),
		...(changedComponent !== undefined ? { changedComponent } : {}),
		...("developmentReading" in raw
			? { developmentReading: raw.developmentReading }
			: {}),
		...("developmentReadings" in raw
			? { developmentReadings: raw.developmentReadings }
			: {}),
	};
}

function parseApiHistoryResponse(raw: unknown): readonly ApiHistoryItem[] {
	if (!isPlainObject(raw) || !Array.isArray(raw.runs)) {
		throw new Error("Expected API history payload with a `runs` array");
	}
	return raw.runs.map((item, idx) => parseApiHistoryItem(item, idx));
}

function parseApiStatusResponse(raw: unknown): ApiStatusResponse {
	if (!isPlainObject(raw)) {
		throw new Error("Expected API status payload to be an object");
	}
	const runId = TrialRunIdSchema.safeParse(raw.runId);
	if (!runId.success) {
		throw new Error("Invalid status.runId UUID");
	}
	const status = TrialStatusSchema.safeParse(raw.status);
	if (!status.success) {
		throw new Error("Invalid status.status");
	}
	const commitSha = optionalNullableString(raw.commitSha, "status.commitSha");
	const startedAt = optionalNullableString(raw.startedAt, "status.startedAt");
	const updatedAt = optionalNullableString(raw.updatedAt, "status.updatedAt");
	const summary = parseApiSummary(raw.summary, "status.summary");
	const manifest = parseApiManifest(raw.manifest, "status.manifest");
	return {
		runId: runId.data,
		status: status.data,
		...(commitSha !== undefined ? { commitSha } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		...(summary !== undefined ? { summary } : {}),
		...(manifest !== undefined ? { manifest } : {}),
		...("developmentReading" in raw
			? { developmentReading: raw.developmentReading }
			: {}),
		...("developmentReadings" in raw
			? { developmentReadings: raw.developmentReadings }
			: {}),
	};
}

function parseTrialRecordsArray(raw: unknown): TrialRecord[] {
	if (!Array.isArray(raw)) {
		throw new Error("Expected records to be an array");
	}
	return raw.map((item, idx) => {
		const parsed = TrialRecordSchema.safeParse(item);
		if (!parsed.success) {
			throw new Error(`Invalid TrialRecord at index ${idx}`);
		}
		return parsed.data;
	});
}

function requireFlagValue(
	argv: readonly string[],
	index: number,
	flag: string,
): string {
	const value = argv[index + 1];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Flag ${flag} requires a non-empty value`);
	}
	return value.trim();
}

function parsePositiveIntFlag(raw: string, flag: string): number {
	if (!/^[0-9]+$/.test(raw)) {
		throw new Error(`Flag ${flag} must be a positive integer, got "${raw}"`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`Flag ${flag} must be a positive integer, got "${raw}"`);
	}
	return value;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function normalizeOrigin(raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid node origin URL "${raw}"`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new Error(`Origin must use http or https, got "${parsed.protocol}"`);
	}
	if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
		throw new Error(
			`Refusing plaintext http:// origin for non-loopback host "${parsed.hostname}"; use https://`,
		);
	}
	if (parsed.username || parsed.password) {
		throw new Error("Origin URL must not contain embedded credentials");
	}
	if (parsed.search || parsed.hash) {
		throw new Error("Origin URL must not contain query or fragment components");
	}
	return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function loadDotEnvCogniFallback(): Record<string, string> {
	const out: Record<string, string> = {};
	const envPath = path.resolve(process.cwd(), ".env.cogni");
	if (!fs.existsSync(envPath)) return out;
	const raw = fs.readFileSync(envPath, "utf8");
	for (const line of raw.split("\n")) {
		const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
		if (!m) continue;
		const key = m[1];
		const rawVal = m[2];
		if (!key || rawVal === undefined) continue;
		const val = rawVal.replace(/^["']|["']$/g, "");
		if (val) out[key] = val;
	}
	return out;
}

export function parseCliArgs(
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>> = process.env,
): CliOptions {
	let inputPath: string | null = null;
	let originRaw: string | null = null;
	let targetRunId: string | null = null;
	let parentRunId: string | null = null;
	let childRunId: string | null = null;
	let maxTrials = DEFAULT_MAX_TRIALS;
	let maxWallSeconds = DEFAULT_MAX_WALL_SECONDS;
	let maxUniquePatches: number | null = null;
	let limit = DEFAULT_LIMIT;
	let json = false;
	let help = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			help = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--input") {
			inputPath = requireFlagValue(argv, i, arg);
			i += 1;
		} else if (arg === "--origin") {
			originRaw = requireFlagValue(argv, i, arg);
			i += 1;
		} else if (arg === "--target") {
			const raw = requireFlagValue(argv, i, arg);
			const parsed = TrialRunIdSchema.safeParse(raw);
			if (!parsed.success) {
				throw new Error(`Flag --target must be a valid UUID, got "${raw}"`);
			}
			targetRunId = parsed.data;
			i += 1;
		} else if (arg === "--parent") {
			const raw = requireFlagValue(argv, i, arg);
			const parsed = TrialRunIdSchema.safeParse(raw);
			if (!parsed.success) {
				throw new Error(`Flag --parent must be a valid UUID, got "${raw}"`);
			}
			parentRunId = parsed.data;
			i += 1;
		} else if (arg === "--child") {
			const raw = requireFlagValue(argv, i, arg);
			const parsed = TrialRunIdSchema.safeParse(raw);
			if (!parsed.success) {
				throw new Error(`Flag --child must be a valid UUID, got "${raw}"`);
			}
			childRunId = parsed.data;
			i += 1;
		} else if (arg === "--max-trials") {
			maxTrials = parsePositiveIntFlag(requireFlagValue(argv, i, arg), arg);
			i += 1;
		} else if (arg === "--max-wall-seconds") {
			maxWallSeconds = parsePositiveIntFlag(
				requireFlagValue(argv, i, arg),
				arg,
			);
			i += 1;
		} else if (arg === "--max-unique-patches") {
			maxUniquePatches = parsePositiveIntFlag(
				requireFlagValue(argv, i, arg),
				arg,
			);
			i += 1;
		} else if (arg === "--limit") {
			const parsed = parsePositiveIntFlag(requireFlagValue(argv, i, arg), arg);
			if (parsed > 50) {
				throw new Error(`Flag --limit must be an integer 1..50, got ${parsed}`);
			}
			limit = parsed;
			i += 1;
		} else {
			throw new Error(`Unknown flag "${String(arg)}"`);
		}
	}

	if (!help) {
		if ((parentRunId === null) !== (childRunId === null)) {
			throw new Error("Flags --parent and --child must be provided together");
		}
		if (inputPath !== null && originRaw !== null) {
			throw new Error("Provide either --input or --origin, not both");
		}
	}

	const envOrigin = env.COGNI_NODE_URL?.trim() || null;
	const resolvedOriginRaw =
		help || inputPath !== null ? null : (originRaw ?? envOrigin);
	const origin =
		resolvedOriginRaw !== null ? normalizeOrigin(resolvedOriginRaw) : null;

	return {
		inputPath,
		origin,
		targetRunId,
		parentRunId,
		childRunId,
		maxTrials,
		maxWallSeconds,
		maxUniquePatches,
		limit,
		json,
		help,
	};
}

function resolveHexDigest(
	candidates: readonly (string | null | undefined)[],
	re: RegExp,
	warnings: string[],
	warningPrefix: string,
	conflictWarning: string,
): { value: string | null; firstInvalid: boolean } {
	const valids: string[] = [];
	let firstInvalid = false;
	for (let i = 0; i < candidates.length; i += 1) {
		const raw = candidates[i];
		if (raw === undefined || raw === null) continue;
		const norm = raw.trim().toLowerCase();
		if (re.test(norm)) {
			valids.push(norm);
		} else {
			warnings.push(warningPrefix);
			if (i === 0) firstInvalid = true;
		}
	}
	if (new Set(valids).size > 1) {
		warnings.push(conflictWarning);
	}
	return { value: valids[0] ?? null, firstInvalid };
}

function firstValidIsoDateTime(
	candidates: readonly (string | null | undefined)[],
): string | null {
	for (const raw of candidates) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (ISO_OFFSET_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed))) {
			return trimmed;
		}
	}
	return null;
}

function normalizeHypothesis(
	raw: string | null | undefined,
	warnings: string[],
	runId: string,
): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	if (trimmed.length > 512) {
		warnings.push(`hypothesis_too_long:${runId}`);
		return null;
	}
	return trimmed;
}

function normalizeParentId(
	raw: string | null | undefined,
	warnings: string[],
	runId: string,
): string | null {
	if (typeof raw !== "string" || raw.trim().length === 0) return null;
	const parsed = TrialRunIdSchema.safeParse(raw);
	if (!parsed.success) {
		warnings.push(`invalid_parent_trial_id:${runId}`);
		return null;
	}
	return parsed.data;
}

function parseOptionalDevelopmentReading(
	raw: unknown,
	warnings: string[],
	runId: string,
): TrialRecord["developmentReading"] {
	if (raw === undefined || raw === null) return null;
	const parsed = DevelopmentReadingResultSchema.safeParse(raw);
	if (!parsed.success) {
		warnings.push(`invalid_development_reading:${runId}`);
		return null;
	}
	return parsed.data;
}

/**
 * Resolve PR #817 `status.developmentReadings?: Array<{ spec, hash, reading }>`.
 * Accepts a single valid entry; fails closed to `null` with an explicit warning when
 * multiple entries exist (`multiple_development_readings`) or the shape is malformed
 * (`invalid_development_readings`).
 */
function resolveStatusDevelopmentReadings(
	raw: unknown,
	warnings: string[],
	runId: string,
): TrialRecord["developmentReading"] {
	if (!Array.isArray(raw)) {
		warnings.push(`invalid_development_readings:${runId}`);
		return null;
	}
	if (raw.length === 0) return null;
	if (raw.length > 1) {
		warnings.push(`multiple_development_readings:${runId}`);
		return null;
	}
	const entry = raw[0];
	if (
		!isPlainObject(entry) ||
		typeof entry.spec !== "string" ||
		entry.spec.trim().length === 0 ||
		typeof entry.hash !== "string" ||
		entry.hash.trim().length === 0
	) {
		warnings.push(`invalid_development_readings:${runId}`);
		return null;
	}
	const parsed = DevelopmentReadingResultSchema.safeParse(entry.reading);
	if (!parsed.success) {
		warnings.push(`invalid_development_readings:${runId}`);
		return null;
	}
	return parsed.data;
}

export interface MapApiRunsInput {
	readonly history: readonly ApiHistoryItem[];
	readonly statusesByRunId: ReadonlyMap<string, ApiStatusResponse>;
	readonly readingsByRunId?: ReadonlyMap<string, unknown>;
}

export interface MapApiRunsResult {
	readonly records: TrialRecord[];
	readonly skippedRuns: SkippedRunEntry[];
	readonly warnings: string[];
}

/**
 * Map API history + status payloads into validated `TrialRecord[]`.
 * Legacy runs missing `manifest` still map when `manifestSha256` and a valid timestamp exist;
 * runs missing `manifestSha256` or a valid ISO datetime are skipped honestly into `skippedRuns`.
 */
export function mapApiRunsToTrialRecords(
	input: MapApiRunsInput,
): MapApiRunsResult {
	const records: TrialRecord[] = [];
	const skippedRuns: SkippedRunEntry[] = [];
	const warnings: string[] = [];

	const seenIds = new Set<string>();
	const duplicateHistoryIds = new Set<string>();
	const orderedIds: string[] = [];
	const historyById = new Map<string, ApiHistoryItem>();
	for (const item of input.history) {
		if (historyById.has(item.runId)) {
			duplicateHistoryIds.add(item.runId);
		} else {
			historyById.set(item.runId, item);
			seenIds.add(item.runId);
			orderedIds.push(item.runId);
		}
	}
	if (duplicateHistoryIds.size > 0) {
		throw new RangeError(
			`Duplicate runId(s) in history: ${[...duplicateHistoryIds].sort(compareAscii).join(", ")}`,
		);
	}
	for (const runId of [...input.statusesByRunId.keys()].sort(compareAscii)) {
		if (!seenIds.has(runId)) {
			seenIds.add(runId);
			orderedIds.push(runId);
		}
	}

	for (const runId of orderedIds) {
		const history = historyById.get(runId);
		const status = input.statusesByRunId.get(runId);
		const manifest = status?.manifest ?? null;
		const summary = status?.summary ?? null;
		const resolvedStatus = status?.status ?? history?.status;
		if (!resolvedStatus) {
			skippedRuns.push({ runId, reason: "missing_status" });
			continue;
		}

		const manifestShaRes = resolveHexDigest(
			[manifest?.manifestSha256, history?.manifestSha256],
			SHA256_RE,
			warnings,
			`invalid_manifest_sha256:${runId}`,
			`conflict_manifest_sha256:${runId}`,
		);
		if (manifestShaRes.firstInvalid) {
			skippedRuns.push({ runId, reason: "invalid_manifest_sha256" });
			continue;
		}
		const manifestSha256 = manifestShaRes.value;
		if (manifestSha256 === null) {
			skippedRuns.push({ runId, reason: "missing_manifest_sha256" });
			continue;
		}

		const createdAt = firstValidIsoDateTime([
			manifest?.createdAt,
			summary?.startedAt,
			status?.startedAt,
			history?.startedAt,
		]);
		const resolvedCreatedAt =
			createdAt ??
			firstValidIsoDateTime([status?.updatedAt, history?.updatedAt]);
		if (resolvedCreatedAt === null) {
			skippedRuns.push({ runId, reason: "missing_created_at" });
			continue;
		}
		if (createdAt === null) {
			warnings.push(`created_at_from_updated_at:${runId}`);
		}

		const patchSha256 = resolveHexDigest(
			[manifest?.patchSha256, summary?.patchSha256, history?.patchSha256],
			SHA256_RE,
			warnings,
			`invalid_patch_sha256:${runId}`,
			`conflict_patch_sha256:${runId}`,
		).value;
		const commitSha = resolveHexDigest(
			[
				status?.commitSha,
				manifest?.commitSha,
				summary?.commitSha,
				history?.commitSha,
			],
			COMMIT_SHA_RE,
			warnings,
			`invalid_commit_sha:${runId}`,
			`conflict_commit_sha:${runId}`,
		).value;
		const parentTrialId = normalizeParentId(
			manifest?.trial?.parentTrialId ?? history?.parentTrialId,
			warnings,
			runId,
		);
		const hypothesis = normalizeHypothesis(
			manifest?.trial?.hypothesis ?? history?.hypothesis,
			warnings,
			runId,
		);
		const lossTerm = manifest?.trial?.lossTerm ?? history?.lossTerm ?? null;
		const changedComponent =
			manifest?.trial?.changedComponent ?? history?.changedComponent ?? null;
		const durationSeconds = summary?.durationSeconds ?? null;
		const faults = Array.isArray(summary?.parity?.faults)
			? summary.parity.faults.length
			: null;
		let developmentReading: TrialRecord["developmentReading"];
		if (input.readingsByRunId?.has(runId)) {
			developmentReading = parseOptionalDevelopmentReading(
				input.readingsByRunId.get(runId),
				warnings,
				runId,
			);
		} else if (
			status &&
			"developmentReadings" in status &&
			status.developmentReadings !== undefined &&
			status.developmentReadings !== null
		) {
			developmentReading = resolveStatusDevelopmentReadings(
				status.developmentReadings,
				warnings,
				runId,
			);
		} else {
			const rawReading =
				status && "developmentReading" in status
					? status.developmentReading
					: history?.developmentReading;
			developmentReading = parseOptionalDevelopmentReading(
				rawReading,
				warnings,
				runId,
			);
		}

		const parsedRecord = TrialRecordSchema.safeParse({
			runId,
			manifestSha256,
			parentTrialId,
			createdAt: resolvedCreatedAt,
			hypothesis,
			lossTerm,
			changedComponent,
			commitSha,
			patchSha256,
			status: resolvedStatus,
			durationSeconds,
			faults,
			developmentReading,
		});
		if (!parsedRecord.success) {
			skippedRuns.push({ runId, reason: "invalid_trial_record" });
			continue;
		}
		records.push(parsedRecord.data);
	}

	skippedRuns.sort(
		(a, b) =>
			compareAscii(a.runId ?? "", b.runId ?? "") ||
			compareAscii(a.reason, b.reason),
	);
	return {
		records,
		skippedRuns,
		warnings: [...new Set(warnings)].sort(compareAscii),
	};
}

function normalizeReadingsMap(
	raw: unknown,
): ReadonlyMap<string, unknown> | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isPlainObject(raw)) {
		throw new Error("Fixture developmentReadings must be an object map");
	}
	const out = new Map<string, unknown>();
	for (const [k, v] of Object.entries(raw)) {
		const id = TrialRunIdSchema.safeParse(k);
		if (!id.success) {
			throw new RangeError(`Invalid UUID key in developmentReadings: "${k}"`);
		}
		if (out.has(id.data)) {
			throw new RangeError(
				`Duplicate UUID key in developmentReadings: "${id.data}"`,
			);
		}
		out.set(id.data, v);
	}
	return out;
}

export function loadFixtureData(raw: unknown): MapApiRunsResult {
	if (Array.isArray(raw)) {
		return {
			records: parseTrialRecordsArray(raw),
			skippedRuns: [],
			warnings: [],
		};
	}
	if (!isPlainObject(raw)) {
		throw new Error("Fixture JSON must be an array or object");
	}
	if ("records" in raw) {
		return {
			records: parseTrialRecordsArray(raw.records),
			skippedRuns: [],
			warnings: [],
		};
	}
	const historyPayload = "history" in raw ? raw.history : raw;
	const history = parseApiHistoryResponse(historyPayload);

	const statusesByRunId = new Map<string, ApiStatusResponse>();
	if (
		"statuses" in raw &&
		raw.statuses !== undefined &&
		raw.statuses !== null
	) {
		const rawStatuses = raw.statuses;
		if (Array.isArray(rawStatuses)) {
			for (const item of rawStatuses) {
				const parsed = parseApiStatusResponse(item);
				if (statusesByRunId.has(parsed.runId)) {
					throw new RangeError(
						`Duplicate runId in fixture statuses: "${parsed.runId}"`,
					);
				}
				statusesByRunId.set(parsed.runId, parsed);
			}
		} else if (isPlainObject(rawStatuses)) {
			for (const [mapKey, item] of Object.entries(rawStatuses)) {
				const keyParsed = TrialRunIdSchema.safeParse(mapKey);
				if (!keyParsed.success) {
					throw new RangeError(
						`Invalid UUID key in fixture statuses: "${mapKey}"`,
					);
				}
				const parsed = parseApiStatusResponse(item);
				if (parsed.runId !== keyParsed.data) {
					throw new RangeError(
						`Fixture statuses key "${keyParsed.data}" does not match status.runId "${parsed.runId}"`,
					);
				}
				if (statusesByRunId.has(parsed.runId)) {
					throw new RangeError(
						`Duplicate runId in fixture statuses: "${parsed.runId}"`,
					);
				}
				statusesByRunId.set(parsed.runId, parsed);
			}
		} else {
			throw new Error("Fixture statuses must be an array or object map");
		}
	}
	const readingsByRunId = normalizeReadingsMap(raw.developmentReadings);
	return mapApiRunsToTrialRecords({
		history,
		statusesByRunId,
		...(readingsByRunId !== undefined ? { readingsByRunId } : {}),
	});
}

const MAX_ANCESTOR_FETCHES = 64;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

async function defaultFetchGet(
	url: string,
	headers: Readonly<Record<string, string>>,
): Promise<FetchJsonResult> {
	const res = await fetch(url, {
		method: "GET",
		headers: { ...headers },
		redirect: "error",
		signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
	});
	if (!res.ok) {
		return { ok: false, status: res.status, data: null };
	}
	return { ok: true, status: res.status, data: await res.json() };
}

async function fetchBacktestRunsFromApi(
	origin: string,
	apiKey: string,
	opts: CliOptions,
	fetchGet: FetchGetFn,
): Promise<MapApiRunsResult> {
	const headers: Readonly<Record<string, string>> = {
		Authorization: `Bearer ${apiKey}`,
		Accept: "application/json",
		"User-Agent": "curl/8.7.1",
	};
	const listPath = `/api/v1/poly/backtest?limit=${opts.limit}`;
	const listRes = await fetchGet(`${origin}${listPath}`, headers);
	if (!listRes.ok) {
		throw new Error(`GET ${listPath} failed with HTTP ${listRes.status}`);
	}
	const history = parseApiHistoryResponse(listRes.data);

	const queue: string[] = [];
	const scheduled = new Set<string>();
	const enqueue = (rawId: string | null | undefined) => {
		if (!rawId) return;
		const parsed = TrialRunIdSchema.safeParse(rawId);
		if (!parsed.success || scheduled.has(parsed.data)) return;
		scheduled.add(parsed.data);
		queue.push(parsed.data);
	};
	const initialIds = new Set<string>(history.map((r) => r.runId));
	for (const id of [opts.targetRunId, opts.parentRunId, opts.childRunId]) {
		if (id !== null) initialIds.add(id);
	}
	for (const id of [...initialIds].sort(compareAscii)) {
		enqueue(id);
	}

	const statusesByRunId = new Map<string, ApiStatusResponse>();
	let extraAncestorFetches = 0;
	while (queue.length > 0) {
		const rawId = queue.shift();
		if (rawId === undefined) break;
		const runId = TrialRunIdSchema.parse(rawId);
		const statusPath = `/api/v1/poly/backtest/${runId}`;
		const statusRes = await fetchGet(`${origin}${statusPath}`, headers);
		if (statusRes.status === 404) continue;
		if (!statusRes.ok) {
			throw new Error(`GET ${statusPath} failed with HTTP ${statusRes.status}`);
		}
		const parsed = parseApiStatusResponse(statusRes.data);
		if (parsed.runId !== runId) {
			throw new Error(
				`GET ${statusPath} returned mismatched runId "${parsed.runId}"`,
			);
		}
		statusesByRunId.set(parsed.runId, parsed);
		if (
			opts.targetRunId !== null &&
			extraAncestorFetches < MAX_ANCESTOR_FETCHES
		) {
			const parentCandidate = parsed.manifest?.trial?.parentTrialId;
			if (parentCandidate) {
				const before = scheduled.size;
				enqueue(parentCandidate);
				if (scheduled.size > before) extraAncestorFetches += 1;
			}
		}
	}

	return mapApiRunsToTrialRecords({
		history,
		statusesByRunId,
	});
}

export function buildBacktestLineageReport(params: {
	readonly source: "fixture" | "api";
	readonly origin: string | null;
	readonly mapped: MapApiRunsResult;
	readonly opts: CliOptions;
}): BacktestLineageReport {
	const budgetInput = {
		maxTrials: params.opts.maxTrials,
		maxWallSeconds: params.opts.maxWallSeconds,
		...(params.opts.maxUniquePatches !== null
			? { maxUniquePatches: params.opts.maxUniquePatches }
			: {}),
	};
	const summary = summarizeTrialHistory(params.mapped.records, budgetInput);
	const lineage =
		params.opts.targetRunId !== null
			? buildTrialLineageChain(params.mapped.records, params.opts.targetRunId)
			: null;

	let feedback: BacktestFeedbackReport | null = null;
	if (params.opts.parentRunId !== null && params.opts.childRunId !== null) {
		const byId = new Map(params.mapped.records.map((r) => [r.runId, r]));
		const parentRec = byId.get(params.opts.parentRunId);
		const childRec = byId.get(params.opts.childRunId);
		if (!parentRec || !childRec) {
			const missingRunIds: string[] = [];
			if (!parentRec) missingRunIds.push(params.opts.parentRunId);
			if (!childRec) missingRunIds.push(params.opts.childRunId);
			missingRunIds.sort(compareAscii);
			feedback = {
				status: "missing_record",
				missingRunIds,
				result: null,
			};
		} else {
			feedback = {
				status: "ok",
				result: composeNextTrialFeedback(parentRec, childRec),
			};
		}
	}

	return {
		schemaVersion: 1,
		source: params.source,
		origin: params.origin,
		note: REPLAY_DIRECTION_NOTE,
		budget: {
			maxTrials: params.opts.maxTrials,
			maxWallSeconds: params.opts.maxWallSeconds,
			maxUniquePatches: params.opts.maxUniquePatches,
		},
		recordsCount: params.mapped.records.length,
		summary,
		lineage,
		feedback,
		skippedRuns: params.mapped.skippedRuns,
		warnings: params.mapped.warnings,
	};
}

export function formatHumanReport(report: BacktestLineageReport): string {
	const lines: string[] = [
		`Backtest Trial Lineage (${report.source}${report.origin ? ` ${report.origin}` : ""})`,
		`Note: ${report.note}`,
		`Counts: total=${report.summary.total} done=${report.summary.done} running=${report.summary.running} failed=${report.summary.failed} stopped=${report.summary.stopped}`,
		`Wall: ${report.summary.totalWallSeconds}s (missingDuration=${report.summary.missingDurationCount}) | UniquePatches: ${report.summary.uniquePatchCount}`,
		`Budget: exhausted=${report.summary.budgetExhausted} reasons=[${report.summary.budgetReasons.join(", ")}]`,
	];
	if (report.summary.bestCandidate) {
		const b = report.summary.bestCandidate;
		lines.push(
			`BestCandidate (direction-only): runId=${b.runId} relativeDelta=${b.relativeDelta} absoluteChallengerNet=${String(b.absoluteChallengerNet)} challengerStillNegative=${String(b.challengerStillNegative)} coverage=${b.coverage}`,
		);
	} else {
		lines.push("BestCandidate (direction-only): none");
	}
	if (report.lineage) {
		lines.push(
			`Lineage(${report.lineage.targetRunId}): status=${report.lineage.status} chain=[${report.lineage.chain.map((r) => r.runId).join(" -> ")}]`,
		);
		if (report.lineage.missingParentId) {
			lines.push(`  missingParentId=${report.lineage.missingParentId}`);
		}
		if (report.lineage.cycleRunIds.length > 0) {
			lines.push(`  cycleRunIds=[${report.lineage.cycleRunIds.join(", ")}]`);
		}
	}
	if (report.feedback) {
		if (report.feedback.status === "missing_record") {
			lines.push(
				`Feedback: status=missing_record missing=[${report.feedback.missingRunIds.join(", ")}]`,
			);
		} else {
			const f = report.feedback.result;
			lines.push(
				`Feedback(${f.parentRunId} -> ${f.childRunId}): outcome=${f.outcome} relativeDeltaVsParent=${String(f.relativeDeltaVsParent)} childAbsoluteNet=${String(f.childAbsoluteNet)} referenceBaselineMismatch=${String(f.referenceBaselineMismatch)}`,
			);
			lines.push(`  ${f.summary}`);
		}
	}
	if (report.skippedRuns.length > 0) {
		lines.push(
			`Skipped: ${report.skippedRuns.map((s) => `${s.runId ?? "unknown"}:${s.reason}`).join(", ")}`,
		);
	}
	if (report.warnings.length > 0) {
		lines.push(`Warnings: ${report.warnings.join(", ")}`);
	}
	return `${lines.join("\n")}\n`;
}

export async function runBacktestLineageRead(
	opts: CliOptions,
	deps: {
		readonly env?: Readonly<Record<string, string | undefined>>;
		readonly fetchGet?: FetchGetFn;
	} = {},
): Promise<BacktestLineageReport> {
	if (opts.inputPath !== null) {
		const rawText = fs.readFileSync(path.resolve(opts.inputPath), "utf8");
		const parsed = JSON.parse(rawText) as unknown;
		const mapped = loadFixtureData(parsed);
		return buildBacktestLineageReport({
			source: "fixture",
			origin: null,
			mapped,
			opts,
		});
	}
	if (opts.origin === null) {
		throw new Error(
			"Provide --input <json> or --origin <url> / COGNI_NODE_URL",
		);
	}
	const env = deps.env ?? process.env;
	const apiKey = env.COGNI_NODE_API_KEY?.trim();
	if (!apiKey) {
		throw new Error("Missing COGNI_NODE_API_KEY for API mode");
	}
	const mapped = await fetchBacktestRunsFromApi(
		opts.origin,
		apiKey,
		opts,
		deps.fetchGet ?? defaultFetchGet,
	);
	return buildBacktestLineageReport({
		source: "api",
		origin: opts.origin,
		mapped,
		opts,
	});
}

async function main(): Promise<void> {
	const rawArgs = process.argv.slice(2);
	const needsDotEnv =
		!rawArgs.includes("--help") &&
		!rawArgs.includes("-h") &&
		!rawArgs.includes("--input");
	const fallback = needsDotEnv ? loadDotEnvCogniFallback() : {};
	const mergedEnv: Record<string, string | undefined> = {
		...fallback,
		...process.env,
	};
	const opts = parseCliArgs(rawArgs, mergedEnv);
	if (opts.help) {
		process.stdout.write(
			"Usage: tsx scripts/quant/backtest-lineage-read.ts (--origin <url> | --input <json>) [--target <runId>] [--parent <runId> --child <runId>] [--max-trials 20] [--max-wall-seconds 86400] [--max-unique-patches <n>] [--limit 20] [--json]\n",
		);
		return;
	}
	const report = await runBacktestLineageRead(opts, { env: mergedEnv });
	const output = opts.json
		? `${JSON.stringify(report, null, 2)}\n`
		: formatHumanReport(report);
	process.stdout.write(output);
}

function isDirectEntrypoint(): boolean {
	const entry = process.argv[1];
	if (typeof entry !== "string" || entry.length === 0) return false;
	try {
		const entryUrl = pathToFileURL(fs.realpathSync(path.resolve(entry))).href;
		const moduleUrl = pathToFileURL(
			fs.realpathSync(fileURLToPath(import.meta.url)),
		).href;
		return entryUrl === moduleUrl;
	} catch {
		return false;
	}
}

if (isDirectEntrypoint()) {
	main().catch((err) => {
		process.stderr.write(
			`[backtest-lineage-read] failed: ${err instanceof Error ? err.message : String(err)}\n`,
		);
		process.exit(1);
	});
}
