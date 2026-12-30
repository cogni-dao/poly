#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/sandbox-backtest-run`
 * Purpose: One-command CLI for hosted zero-CI backtests on `poly-sandbox`
 *   (`POST /api/v1/poly/backtest`, `GET /api/v1/poly/backtest/:runId`,
 *   `POST /api/v1/poly/backtest/:runId/stop`).
 * Scope: Thin HTTP client and local preflight validator reusing schemas and
 *   `validateCandidatePatch` from `@features/backtest/contract`.
 * Invariants:
 *   - REPLAY_CHOOSES_NEVER_JUDGES: outputs always carry `BACKTEST_NOTE`.
 *   - NO_SECRETS_IN_OUTPUT: never prints `COGNI_NODE_API_KEY`, auth headers, or raw HTTP error bodies.
 *   - FAIL_FAST_PREFLIGHT: validates request schema and candidate patch locally before any HTTP call.
 *   - STRICT_TRANSPORT: HTTPS required outside loopback; rejects credentials, query, fragment, and redirects.
 * Links: https://poly.cognidao.org/work/items/task.1791071277,
 *   https://poly.cognidao.org/work/items/task.1791071242
 * @internal
 */

import { execFileSync } from "node:child_process";
import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	BACKTEST_NOTE,
	BacktestAlgorithmIdSchema,
	BacktestBootContinuityModeSchema,
	BacktestChangedComponentSchema,
	BacktestErrorCodeSchema,
	BacktestLossTermSchema,
	BacktestReplayEngineSchema,
	BacktestRunIdSchema,
	type BacktestStartInput,
	BacktestStartInputSchema,
	BacktestStartResponseSchema,
	type BacktestStatusResponse,
	BacktestStatusResponseSchema,
	BacktestStopResponseSchema,
	CANDIDATE_PATCH_PREFIXES,
	MAX_CANDIDATE_PATCH_BYTES,
	parseBacktestIncludeParam,
	scrubBacktestOutput,
	validateCandidatePatch,
} from "../../app/src/features/backtest/contract";

const DEFAULT_ORIGIN = "https://poly.cognidao.org";
const DEFAULT_POLL_MS = 15_000;
const DEFAULT_TIMEOUT_S = 3_600;
const REQUEST_TIMEOUT_MS = 30_000;
const HYDRATED_REQUEST_TIMEOUT_MS = 75_000;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HYDRATED_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TRANSIENT_RETRIES = 3;
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const USER_AGENT = "curl/8.7.1";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const NON_NEG_INT_RE = /^[0-9]+$/;
const ALLOWED_HTTP_ERROR_CODES = new Set<string>([
	...BacktestErrorCodeSchema.options,
	"memory_budget_exceeded",
	"unauthorized",
	"authz_denied",
	"authz_unavailable",
	"invalid_json",
	"invalid_input",
	"invalid_run_id",
	"invalid_limit",
	"patch_outside_allowlist",
	"backtest_already_running",
	"idempotency_conflict",
	"sandbox_unavailable",
	"tape_credentials_missing",
	"sandbox_request_failed",
	"not_found",
	"invalid_request",
]);

function hasWhitespaceOrControl(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) return true;
	}
	return false;
}

export interface ParsedCliArgs {
	readonly help: boolean;
	readonly mode: "run" | "dry-run" | "status" | "stop" | "wait";
	readonly targetRunId: string | null;
	readonly noWait: boolean;
	readonly json: boolean;
	readonly origin: string | null;
	readonly pollMs: number;
	readonly timeoutS: number;
	readonly include: string;
	readonly includeMarkets: boolean;
	readonly includeFills: boolean;
	readonly patchFile: string | null;
	readonly gitDiff: boolean;
	readonly replayEngine: string;
	readonly bootContinuityMode?: string;
	readonly envPrefix?: string;
	readonly bootId?: string;
	readonly sinceHours?: number;
	readonly maxRoots?: number;
	readonly config?: string;
	readonly versus?: string;
	readonly heapMb?: number;
	readonly waveMb?: number;
	readonly cycleMs?: number;
	readonly startingBalanceUsdc?: number;
	readonly algorithmId?: string;
	readonly skipParity?: boolean;
	readonly forceParity?: boolean;
	readonly commitSha?: string;
	readonly datasetId?: string;
	readonly datasetSplit?: string;
	readonly confirmLockbox?: boolean;
	readonly parentTrialId?: string;
	readonly idempotencyKey?: string;
	readonly hypothesis?: string;
	readonly lossTerm?: string;
	readonly changedComponent?: string;
}

export interface BacktestCliDeps {
	readonly fetchImpl?: typeof fetch;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly cwd?: string;
	readonly stdout?: (line: string) => void;
	readonly stderr?: (line: string) => void;
	readonly sleepFn?: (ms: number) => Promise<void>;
	readonly nowFn?: () => number;
	readonly gitDiffFn?: (cwd: string) => string;
}

export interface BacktestCliResult {
	readonly exitCode: number;
}

class BacktestCliError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BacktestCliError";
	}
}

class BacktestHttpError extends Error {
	readonly status: number;
	readonly errorCode: string | null;

	constructor(status: number, errorCode: string | null) {
		super(
			errorCode
				? `HTTP ${status} (${errorCode})`
				: `HTTP ${status} request failed`,
		);
		this.name = "BacktestHttpError";
		this.status = status;
		this.errorCode = errorCode;
	}
}

function parseStrictInt(raw: string, flag: string, allowZero: boolean): number {
	const re = allowZero ? NON_NEG_INT_RE : POSITIVE_INT_RE;
	if (!re.test(raw)) {
		throw new BacktestCliError(
			`${flag} must be a ${allowZero ? "non-negative" : "positive"} integer`,
		);
	}
	const num = Number(raw);
	if (!Number.isSafeInteger(num)) {
		throw new BacktestCliError(`${flag} is out of safe integer range`);
	}
	return num;
}

function requireValue(
	argv: readonly string[],
	index: number,
	flag: string,
	allowEmpty = false,
): string {
	const value = argv[index];
	if (value === undefined || (!allowEmpty && value.trim().length === 0)) {
		throw new BacktestCliError(
			`${flag} requires a ${allowEmpty ? "value" : "non-empty value"}`,
		);
	}
	if (value.startsWith("--")) {
		throw new BacktestCliError(`${flag} requires a value`);
	}
	return value;
}

/** Normalize and validate the target node origin (HTTPS outside loopback; no creds/query/fragment/path). */
export function normalizeOrigin(raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new BacktestCliError(`invalid --origin URL: ${raw}`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new BacktestCliError(
			"--origin must not contain embedded credentials",
		);
	}
	if (parsed.search !== "" || parsed.hash !== "") {
		throw new BacktestCliError("--origin must not contain a query or fragment");
	}
	if (parsed.pathname !== "/" && parsed.pathname !== "") {
		throw new BacktestCliError("--origin must not contain a path prefix");
	}
	if (parsed.protocol === "https:") {
		return parsed.origin;
	}
	if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
		return parsed.origin;
	}
	throw new BacktestCliError(
		"--origin must use https:// (plaintext http:// is allowed only for localhost/127.0.0.1/[::1])",
	);
}

/** Parse and validate CLI arguments without performing any network or git calls. */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
	let help = false;
	let dryRun = false;
	let statusRunId: string | null = null;
	let stopRunId: string | null = null;
	let waitRunId: string | null = null;
	let noWait = false;
	let json = false;
	let origin: string | null = null;
	let pollMs = DEFAULT_POLL_MS;
	let timeoutS = DEFAULT_TIMEOUT_S;
	let includeRaw: string | null = null;
	let patchFile: string | null = null;
	let gitDiff = false;
	let replayEngine = "catalog";
	let bootContinuityMode: string | undefined;
	let envPrefix: string | undefined;
	let bootId: string | undefined;
	let sinceHours: number | undefined;
	let maxRoots: number | undefined;
	let config: string | undefined;
	let versus: string | undefined;
	let heapMb: number | undefined;
	let waveMb: number | undefined;
	let cycleMs: number | undefined;
	let startingBalanceUsdc: number | undefined;
	let algorithmId: string | undefined;
	let skipParity: boolean | undefined;
	let forceParity: boolean | undefined;
	let commitSha: string | undefined;
	let datasetId: string | undefined;
	let datasetSplit: string | undefined;
	let confirmLockbox: boolean | undefined;
	let parentTrialId: string | undefined;
	let idempotencyKey: string | undefined;
	let hypothesis: string | undefined;
	let lossTerm: string | undefined;
	let changedComponent: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (flag === undefined) continue;
		const next = (allowEmpty = false): string => {
			i += 1;
			return requireValue(argv, i, flag, allowEmpty);
		};
		switch (flag) {
			case "--help":
			case "-h":
				help = true;
				break;
			case "--dry-run":
				dryRun = true;
				break;
			case "--status":
				statusRunId = next();
				break;
			case "--stop":
				stopRunId = next();
				break;
			case "--wait":
				waitRunId = next();
				break;
			case "--no-wait":
				noWait = true;
				break;
			case "--json":
				json = true;
				break;
			case "--origin":
				origin = normalizeOrigin(next());
				break;
			case "--poll-ms":
				pollMs = parseStrictInt(next(), flag, false);
				break;
			case "--timeout-s":
				timeoutS = parseStrictInt(next(), flag, false);
				break;
			case "--include":
				if (includeRaw !== null) {
					throw new BacktestCliError("repeated --include flag is not allowed");
				}
				includeRaw = next();
				break;
			case "--patch-file":
				patchFile = next();
				break;
			case "--git-diff":
				gitDiff = true;
				break;
			case "--replay-engine":
				replayEngine = next();
				break;
			case "--boot-continuity-mode": {
				const rawMode = next();
				const modeParsed = BacktestBootContinuityModeSchema.safeParse(rawMode);
				if (!modeParsed.success) {
					throw new BacktestCliError(
						`--boot-continuity-mode must be one of ${BacktestBootContinuityModeSchema.options.join("|")}`,
					);
				}
				bootContinuityMode = modeParsed.data;
				break;
			}
			case "--env-prefix":
				envPrefix = next();
				break;
			case "--boot-id":
				bootId = next();
				break;
			case "--since-hours":
				sinceHours = parseStrictInt(next(), flag, true);
				break;
			case "--max-roots":
				maxRoots = parseStrictInt(next(), flag, false);
				break;
			case "--config":
				config = next();
				break;
			case "--versus":
				versus = next(true);
				break;
			case "--heap-mb":
				heapMb = parseStrictInt(next(), flag, false);
				break;
			case "--wave-mb":
				waveMb = parseStrictInt(next(), flag, false);
				break;
			case "--cycle-ms":
				cycleMs = parseStrictInt(next(), flag, false);
				break;
			case "--starting-balance-usdc":
				startingBalanceUsdc = parseStrictInt(next(), flag, false);
				break;
			case "--algorithm-id": {
				const rawAlgo = next();
				const algoParsed = BacktestAlgorithmIdSchema.safeParse(rawAlgo);
				if (!algoParsed.success) {
					throw new BacktestCliError(
						`--algorithm-id must be one of ${BacktestAlgorithmIdSchema.options.join("|")}`,
					);
				}
				algorithmId = algoParsed.data;
				break;
			}
			case "--skip-parity":
				skipParity = true;
				break;
			case "--force-parity":
				forceParity = true;
				break;
			case "--commit-sha":
				commitSha = next();
				break;
			case "--dataset-id":
				datasetId = next();
				break;
			case "--dataset-split":
				datasetSplit = next();
				break;
			case "--confirm-lockbox":
				confirmLockbox = true;
				break;
			case "--parent-trial":
				parentTrialId = next();
				break;
			case "--idempotency-key":
				idempotencyKey = next();
				break;
			case "--hypothesis":
				hypothesis = next();
				break;
			case "--loss-term":
				lossTerm = next();
				break;
			case "--changed-component":
				changedComponent = next();
				break;
			default:
				throw new BacktestCliError(`unknown flag: ${flag}`);
		}
	}

	if (patchFile !== null && gitDiff) {
		throw new BacktestCliError("cannot combine --patch-file and --git-diff");
	}
	const modeFlags = [
		statusRunId !== null ? "--status" : null,
		stopRunId !== null ? "--stop" : null,
		waitRunId !== null ? "--wait" : null,
		dryRun ? "--dry-run" : null,
	].filter((x): x is string => x !== null);
	if (modeFlags.length > 1) {
		throw new BacktestCliError(`cannot combine ${modeFlags.join(" and ")}`);
	}
	if (
		noWait &&
		(dryRun || statusRunId !== null || stopRunId !== null || waitRunId !== null)
	) {
		throw new BacktestCliError(
			"--no-wait cannot be combined with --dry-run, --status, --stop, or --wait",
		);
	}
	if (includeRaw !== null && (dryRun || stopRunId !== null || noWait)) {
		throw new BacktestCliError(
			"--include cannot be combined with --dry-run, --stop, or --no-wait",
		);
	}
	const hasDatasetFlags =
		datasetId !== undefined ||
		datasetSplit !== undefined ||
		confirmLockbox !== undefined;
	if (
		hasDatasetFlags &&
		(statusRunId !== null || stopRunId !== null || waitRunId !== null)
	) {
		throw new BacktestCliError(
			"--dataset-id, --dataset-split, and --confirm-lockbox cannot be combined with --status, --stop, or --wait",
		);
	}

	const includeParsed = parseBacktestIncludeParam(includeRaw ?? "summary");
	if (!includeParsed.ok) {
		throw new BacktestCliError(`invalid --include: ${includeParsed.message}`);
	}
	const include =
		includeRaw !== null ? includeRaw.trim().toLowerCase() : "summary";

	const engineParsed = BacktestReplayEngineSchema.safeParse(replayEngine);
	if (!engineParsed.success || engineParsed.data !== "catalog") {
		throw new BacktestCliError(
			"--replay-engine must be catalog (hosted legacy mode is retired)",
		);
	}

	let mode: ParsedCliArgs["mode"] = "run";
	let targetRunId: string | null = null;
	if (statusRunId !== null) {
		const idParsed = BacktestRunIdSchema.safeParse(statusRunId);
		if (!idParsed.success) {
			throw new BacktestCliError("--status requires a valid UUID runId");
		}
		mode = "status";
		targetRunId = idParsed.data;
	} else if (stopRunId !== null) {
		const idParsed = BacktestRunIdSchema.safeParse(stopRunId);
		if (!idParsed.success) {
			throw new BacktestCliError("--stop requires a valid UUID runId");
		}
		mode = "stop";
		targetRunId = idParsed.data;
	} else if (waitRunId !== null) {
		const idParsed = BacktestRunIdSchema.safeParse(waitRunId);
		if (!idParsed.success) {
			throw new BacktestCliError("--wait requires a valid UUID runId");
		}
		mode = "wait";
		targetRunId = idParsed.data;
	} else if (dryRun) {
		mode = "dry-run";
	}

	return {
		help,
		mode,
		targetRunId,
		noWait,
		json,
		origin,
		pollMs,
		timeoutS,
		include,
		includeMarkets: includeParsed.includeMarkets,
		includeFills: includeParsed.includeFills,
		patchFile,
		gitDiff,
		replayEngine: engineParsed.data,
		...(bootContinuityMode !== undefined ? { bootContinuityMode } : {}),
		...(envPrefix !== undefined ? { envPrefix } : {}),
		...(bootId !== undefined ? { bootId } : {}),
		...(sinceHours !== undefined ? { sinceHours } : {}),
		...(maxRoots !== undefined ? { maxRoots } : {}),
		...(config !== undefined ? { config } : {}),
		...(versus !== undefined ? { versus } : {}),
		...(heapMb !== undefined ? { heapMb } : {}),
		...(waveMb !== undefined ? { waveMb } : {}),
		...(cycleMs !== undefined ? { cycleMs } : {}),
		...(startingBalanceUsdc !== undefined ? { startingBalanceUsdc } : {}),
		...(algorithmId !== undefined ? { algorithmId } : {}),
		...(skipParity !== undefined ? { skipParity } : {}),
		...(forceParity !== undefined ? { forceParity } : {}),
		...(commitSha !== undefined ? { commitSha } : {}),
		...(datasetId !== undefined ? { datasetId } : {}),
		...(datasetSplit !== undefined ? { datasetSplit } : {}),
		...(confirmLockbox !== undefined ? { confirmLockbox } : {}),
		...(parentTrialId !== undefined ? { parentTrialId } : {}),
		...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
		...(hypothesis !== undefined ? { hypothesis } : {}),
		...(lossTerm !== undefined ? { lossTerm } : {}),
		...(changedComponent !== undefined ? { changedComponent } : {}),
	};
}

function readRegularFileNoFollow(filePath: string, maxBytes: number): Buffer {
	const flags =
		constants.O_RDONLY |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0);
	let fd: number;
	try {
		fd = openSync(filePath, flags);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ELOOP") {
			throw new BacktestCliError(`refusing symlink path: ${filePath}`);
		}
		throw new BacktestCliError(`unable to open file: ${filePath}`);
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			throw new BacktestCliError(`path is not a regular file: ${filePath}`);
		}
		if (stat.size > maxBytes) {
			throw new BacktestCliError(
				`file exceeds maximum allowed size of ${maxBytes} bytes`,
			);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const chunkSize = Math.min(16_384, maxBytes + 1);
		const buf = Buffer.allocUnsafe(chunkSize);
		while (total <= maxBytes) {
			const bytesRead = readSync(
				fd,
				buf,
				0,
				Math.min(chunkSize, maxBytes + 1 - total),
				null,
			);
			if (bytesRead === 0) break;
			chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
			total += bytesRead;
		}
		if (total > maxBytes) {
			throw new BacktestCliError(
				`file exceeds maximum allowed size of ${maxBytes} bytes`,
			);
		}
		return Buffer.concat(chunks, total);
	} finally {
		closeSync(fd);
	}
}

function readCandidatePatch(
	args: ParsedCliArgs,
	cwd: string,
	gitDiffFn: (cwd: string) => string,
): string | undefined {
	if (args.patchFile !== null) {
		const absPath = path.resolve(cwd, args.patchFile);
		const buf = readRegularFileNoFollow(absPath, MAX_CANDIDATE_PATCH_BYTES);
		const text = buf.toString("utf8");
		if (text.trim().length === 0) {
			throw new BacktestCliError("--patch-file is empty");
		}
		return text;
	}
	if (args.gitDiff) {
		const allowedDesc = CANDIDATE_PATCH_PREFIXES.join(", ");
		let diffText: string;
		try {
			diffText = gitDiffFn(cwd);
		} catch {
			throw new BacktestCliError(
				`failed to collect git diff for ${allowedDesc} (or diff exceeds ${MAX_CANDIDATE_PATCH_BYTES} bytes)`,
			);
		}
		if (diffText.trim().length === 0) {
			throw new BacktestCliError(
				`git diff produced no changes under ${allowedDesc}`,
			);
		}
		return diffText;
	}
	return undefined;
}

function defaultGitDiff(cwd: string): string {
	return execFileSync(
		"git",
		["diff", "--no-ext-diff", "--no-color", "--", ...CANDIDATE_PATCH_PREFIXES],
		{
			cwd,
			encoding: "utf8",
			maxBuffer: MAX_CANDIDATE_PATCH_BYTES + 1_024,
		},
	);
}

function loadApiKey(
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
): string {
	const direct = env.COGNI_NODE_API_KEY?.trim();
	if (direct) {
		if (hasWhitespaceOrControl(direct)) {
			throw new BacktestCliError(
				"COGNI_NODE_API_KEY contains whitespace or control characters",
			);
		}
		return direct;
	}
	const envFile = path.join(cwd, ".env.cogni");
	try {
		const text = readRegularFileNoFollow(envFile, 64 * 1024).toString("utf8");
		let lastVal: string | null = null;
		for (const rawLine of text.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			const match = /^(?:export\s+)?COGNI_NODE_API_KEY\s*=\s*(.+)$/.exec(line);
			if (!match?.[1]) continue;
			let val = match[1].trim();
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1).trim();
			}
			if (val.length > 0 && !hasWhitespaceOrControl(val)) {
				lastVal = val;
			}
		}
		if (lastVal !== null) return lastVal;
	} catch {
		// Fall through to missing-key error without exposing filesystem details.
	}
	throw new BacktestCliError(
		"COGNI_NODE_API_KEY is required (set in env or gitignored .env.cogni)",
	);
}

function buildValidatedStartInput(
	args: ParsedCliArgs,
	candidatePatch: string | undefined,
): {
	readonly input: BacktestStartInput;
	readonly patchMeta: {
		readonly sha256: string;
		readonly files: readonly string[];
		readonly byteLength: number;
	} | null;
} {
	let patchMeta: {
		readonly sha256: string;
		readonly files: readonly string[];
		readonly byteLength: number;
	} | null = null;
	if (candidatePatch !== undefined) {
		const checked = validateCandidatePatch(candidatePatch);
		if (!checked.ok) {
			throw new BacktestCliError(`${checked.error}: ${checked.message}`);
		}
		patchMeta = {
			sha256: checked.sha256,
			files: checked.files,
			byteLength: Buffer.byteLength(candidatePatch, "utf8"),
		};
	}

	const trialRaw: Record<string, unknown> = {};
	if (args.parentTrialId !== undefined) {
		trialRaw.parentTrialId = args.parentTrialId;
	}
	if (args.idempotencyKey !== undefined) {
		trialRaw.idempotencyKey = args.idempotencyKey;
	}
	if (args.hypothesis !== undefined) trialRaw.hypothesis = args.hypothesis;
	if (args.lossTerm !== undefined) trialRaw.lossTerm = args.lossTerm;
	if (args.changedComponent !== undefined) {
		trialRaw.changedComponent = args.changedComponent;
	}

	const raw: Record<string, unknown> = {
		replayEngine: args.replayEngine,
		...(args.bootContinuityMode !== undefined
			? { bootContinuityMode: args.bootContinuityMode }
			: {}),
		...(args.envPrefix !== undefined ? { envPrefix: args.envPrefix } : {}),
		...(args.bootId !== undefined ? { bootId: args.bootId } : {}),
		...(args.sinceHours !== undefined ? { sinceHours: args.sinceHours } : {}),
		...(args.maxRoots !== undefined ? { maxRoots: args.maxRoots } : {}),
		...(args.config !== undefined ? { config: args.config } : {}),
		...(args.versus !== undefined ? { versus: args.versus } : {}),
		...(args.heapMb !== undefined ? { heapMb: args.heapMb } : {}),
		...(args.waveMb !== undefined ? { waveMb: args.waveMb } : {}),
		...(args.cycleMs !== undefined ? { cycleMs: args.cycleMs } : {}),
		...(args.startingBalanceUsdc !== undefined
			? { startingBalanceUsdc: args.startingBalanceUsdc }
			: {}),
		...(args.algorithmId !== undefined
			? { algorithmId: args.algorithmId }
			: {}),
		...(args.skipParity !== undefined ? { skipParity: args.skipParity } : {}),
		...(args.forceParity !== undefined
			? { forceParity: args.forceParity }
			: {}),
		...(args.commitSha !== undefined ? { commitSha: args.commitSha } : {}),
		...(args.datasetId !== undefined ? { datasetId: args.datasetId } : {}),
		...(args.datasetSplit !== undefined ? { split: args.datasetSplit } : {}),
		...(args.confirmLockbox !== undefined
			? { confirmLockbox: args.confirmLockbox }
			: {}),
		...(candidatePatch !== undefined ? { candidatePatch } : {}),
		...(Object.keys(trialRaw).length > 0 ? { trial: trialRaw } : {}),
	};

	const parsed = BacktestStartInputSchema.safeParse(raw);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const field = issue?.path.join(".") || "input";
		const msg = issue?.message ?? "invalid request";
		throw new BacktestCliError(`invalid ${field}: ${msg}`);
	}

	return { input: parsed.data, patchMeta };
}

function sanitizeErrorCode(
	code: string | null | undefined,
	apiKey: string | null,
	fallback: string | null = null,
): string | null {
	if (code === null || code === undefined || code === "") return null;
	return ALLOWED_HTTP_ERROR_CODES.has(code)
		? redactSecret(code, apiKey)
		: fallback;
}

/** Read an HTTP response body up to `maxBytes`, aborting oversized streams before JSON.parse. */
export async function readResponseTextBounded(
	res: Response,
	maxBytes: number = MAX_HTTP_RESPONSE_BYTES,
): Promise<string> {
	const contentLength = res.headers.get("content-length");
	if (contentLength !== null && POSITIVE_INT_RE.test(contentLength.trim())) {
		const declared = Number(contentLength.trim());
		if (Number.isFinite(declared) && declared > maxBytes) {
			if (res.body) {
				await res.body.cancel().catch(() => undefined);
			}
			throw new BacktestCliError(
				`server response exceeds maximum allowed size of ${maxBytes} bytes`,
			);
		}
	}
	if (!res.body) {
		const buf = await res.arrayBuffer();
		if (buf.byteLength > maxBytes) {
			throw new BacktestCliError(
				`server response exceeds maximum allowed size of ${maxBytes} bytes`,
			);
		}
		return Buffer.from(buf).toString("utf8");
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new BacktestCliError(
					`server response exceeds maximum allowed size of ${maxBytes} bytes`,
				);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

async function requestJson(
	fetchImpl: typeof fetch,
	url: string,
	apiKey: string,
	init: {
		method: "GET" | "POST";
		body?: unknown;
		maxBytes?: number;
		timeoutMs?: number;
	},
): Promise<unknown> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${apiKey}`,
		"User-Agent": USER_AGENT,
		Accept: "application/json",
	};
	const reqInit: RequestInit = {
		method: init.method,
		headers,
		redirect: "error",
		signal: AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS),
	};
	if (init.body !== undefined) {
		headers["Content-Type"] = "application/json";
		reqInit.body = JSON.stringify(init.body);
	}
	const res = await fetchImpl(url, reqInit);
	const rawText = await readResponseTextBounded(
		res,
		init.maxBytes ?? MAX_HTTP_RESPONSE_BYTES,
	);
	if (!res.ok) {
		let safeCode: string | null = null;
		try {
			const parsedErr = JSON.parse(rawText) as { error?: unknown };
			if (typeof parsedErr.error === "string") {
				safeCode = sanitizeErrorCode(parsedErr.error, apiKey, null);
			}
		} catch {
			// Ignore non-JSON error body; never echo raw upstream content.
		}
		throw new BacktestHttpError(res.status, safeCode);
	}
	try {
		return JSON.parse(rawText) as unknown;
	} catch {
		throw new BacktestCliError("server returned invalid JSON");
	}
}

function isTransientFetchError(err: unknown): boolean {
	if (err instanceof BacktestHttpError) {
		return TRANSIENT_HTTP_STATUSES.has(err.status);
	}
	if (err instanceof BacktestCliError) {
		return false;
	}
	if (err instanceof TypeError) {
		return true;
	}
	if (
		err instanceof Error &&
		(err.name === "AbortError" || err.name === "TimeoutError")
	) {
		return true;
	}
	return false;
}

async function fetchStatusWithRetry(
	fetchImpl: typeof fetch,
	url: string,
	apiKey: string,
	opts: {
		hydrated: boolean;
		sleepFn: (ms: number) => Promise<void>;
		nowFn: () => number;
		deadlineMs: number | null;
		retryDelayMs: number;
		maxRetries?: number;
	},
): Promise<BacktestStatusResponse> {
	const maxRetries = opts.maxRetries ?? MAX_TRANSIENT_RETRIES;
	let consecutiveErrors = 0;
	for (;;) {
		const baseTimeout = opts.hydrated
			? HYDRATED_REQUEST_TIMEOUT_MS
			: REQUEST_TIMEOUT_MS;
		const timeoutMs =
			opts.deadlineMs !== null
				? Math.max(1, Math.min(baseTimeout, opts.deadlineMs - opts.nowFn()))
				: baseTimeout;
		try {
			const raw = await requestJson(fetchImpl, url, apiKey, {
				method: "GET",
				maxBytes: opts.hydrated
					? MAX_HYDRATED_RESPONSE_BYTES
					: MAX_HTTP_RESPONSE_BYTES,
				timeoutMs,
			});
			return BacktestStatusResponseSchema.parse(raw);
		} catch (err) {
			if (!isTransientFetchError(err) || consecutiveErrors >= maxRetries) {
				throw err;
			}
			if (opts.deadlineMs !== null && opts.deadlineMs - opts.nowFn() <= 0) {
				throw err;
			}
			consecutiveErrors += 1;
			const waitMs =
				opts.deadlineMs !== null
					? Math.min(
							opts.retryDelayMs,
							Math.max(0, opts.deadlineMs - opts.nowFn()),
						)
					: opts.retryDelayMs;
			if (waitMs > 0) {
				await opts.sleepFn(waitMs);
			}
		}
	}
}

/** Redact literal API key BEFORE truncating/scrubbing so boundary-straddling tails never leak. */
export function redactSecret(text: string, apiKey: string | null): string {
	let cleaned = text;
	if (apiKey && apiKey.length >= 4) {
		cleaned = cleaned.split(apiKey).join("[REDACTED]");
	}
	return scrubBacktestOutput(cleaned, 512);
}

function buildStatusSummaryPayload(
	data: BacktestStatusResponse,
	apiKey: string | null,
	includeDetails = false,
) {
	const base = {
		runId: data.runId,
		status: data.status,
		phase: data.phase,
		manifestSha256: data.manifest?.manifestSha256 ?? null,
		replayEngine:
			data.summary?.replayEngine ?? data.manifest?.replayEngine ?? null,
		durationSeconds: data.summary?.durationSeconds ?? null,
		sidecarPeakKb: data.summary?.sidecarPeakKb ?? null,
		replayPeakKb: data.summary?.replayPeakKb ?? null,
		catalogHealth: data.summary?.catalogHealth ?? null,
		developmentReadings: (data.developmentReadings ?? []).map((entry) => ({
			spec: entry.spec,
			hash: entry.hash,
			verdict: entry.reading.verdict,
			relativeDelta: entry.reading.relativeDelta,
			absoluteReferenceNet: entry.reading.absoluteReferenceNet,
			absoluteChallengerNet: entry.reading.absoluteChallengerNet,
			challengerStillNegative: entry.reading.challengerStillNegative,
			bindingCount: entry.reading.bindingCount,
			coverage: entry.reading.coverage,
			countermetrics: entry.reading.countermetrics,
			refusalReasons: entry.reading.refusalReasons,
		})),
		errorCode: sanitizeErrorCode(data.errorCode, apiKey, "unknown_error"),
		message: data.message ? redactSecret(data.message, apiKey) : null,
		note: BACKTEST_NOTE,
	};
	if (!includeDetails) return base;
	return {
		...base,
		catalogDetailStatus: data.summary?.catalogDetailStatus ?? null,
		catalogFillsStatus: data.summary?.catalogFillsStatus ?? null,
		catalogArms: data.summary?.catalogArms ?? null,
		logTail: data.logTail ? redactSecret(data.logTail, apiKey) : "",
	};
}

function formatStatusHuman(
	data: BacktestStatusResponse,
	apiKey: string | null,
	includeDetails = false,
): string {
	const summary = buildStatusSummaryPayload(data, apiKey, includeDetails);
	const lines: string[] = [
		`runId: ${summary.runId}`,
		`status: ${summary.status} (phase: ${summary.phase})`,
		`manifestSha256: ${summary.manifestSha256 ?? "n/a"}`,
		`replayEngine: ${summary.replayEngine ?? "n/a"}`,
		`durationSeconds: ${summary.durationSeconds ?? "n/a"}`,
		`peaksKb: sidecar=${summary.sidecarPeakKb ?? "n/a"} replay=${summary.replayPeakKb ?? "n/a"}`,
	];
	if (summary.errorCode) {
		lines.push(
			`error: ${summary.errorCode}${summary.message ? ` — ${summary.message}` : ""}`,
		);
	}
	if (summary.catalogHealth) {
		const h = summary.catalogHealth;
		const fbr =
			h.freeBalanceRejects !== undefined
				? ` freeBalanceRejects=${h.freeBalanceRejects}`
				: "";
		lines.push(
			`catalogHealth: bootChanges=${h.bootChanges} tapeGaps=${h.tapeGaps} feedGapUnknownEvents=${h.feedGapUnknownEvents} readErrors=${h.readErrors} stateLostEvents=${h.stateLostEvents} accountFaults=${h.accountFaults} placeRefused=${h.placeRefused}${fbr}`,
		);
	}
	if (includeDetails && "catalogArms" in summary) {
		lines.push(
			`catalogArtifacts: detail=${summary.catalogDetailStatus ?? "n/a"} fills=${summary.catalogFillsStatus ?? "n/a"}`,
		);
		const arms = summary.catalogArms ?? [];
		if (arms.length > 0) {
			lines.push("catalogArms:");
			for (const arm of arms) {
				const rec = arm as Record<string, unknown>;
				const name = String(rec.label ?? rec.spec ?? rec.config ?? "arm");
				const marketsCount = Array.isArray(rec.markets)
					? rec.markets.length
					: "n/a";
				const eventNetsCount = Array.isArray(rec.eventNets)
					? rec.eventNets.length
					: "n/a";
				const fillsCount = Array.isArray(rec.fills) ? rec.fills.length : "n/a";
				const rewardsSuffix =
					typeof rec.modeledRewardsUsdc === "number" ||
					typeof rec.scoringMinutes === "number"
						? ` modeledRewards=${rec.modeledRewardsUsdc ?? "null"} scoringMin=${rec.scoringMinutes ?? "n/a"}`
						: "";
				lines.push(
					`  - ${name} markets=${marketsCount} eventNets=${eventNetsCount} fills=${fillsCount}${rewardsSuffix}`,
				);
			}
		}
	}
	if (summary.developmentReadings.length > 0) {
		lines.push("developmentReadings:");
		for (const r of summary.developmentReadings) {
			const reasons =
				r.refusalReasons.length > 0 ? r.refusalReasons.join(",") : "none";
			const cm = r.countermetrics
				? `pairCost=${r.countermetrics.pairCost ?? "null"},unmatchedExposure=${r.countermetrics.unmatchedExposure ?? "null"},settledNet=${r.countermetrics.settledNet ?? "null"}`
				: "null";
			lines.push(
				`  - spec=${r.spec} hash=${r.hash} verdict=${r.verdict} relativeDelta=${r.relativeDelta ?? "null"} absRefNet=${r.absoluteReferenceNet ?? "null"} absChalNet=${r.absoluteChallengerNet ?? "null"} challengerStillNegative=${r.challengerStillNegative ?? "null"} bindingCount=${r.bindingCount} coverage=${r.coverage} countermetrics=${cm} refusalReasons=${reasons}`,
			);
		}
	}
	lines.push(BACKTEST_NOTE);
	return lines.join("\n");
}

function usageText(): string {
	return [
		"Usage: pnpm exec tsx scripts/quant/sandbox-backtest-run.ts [options]",
		"",
		"Options:",
		"  --replay-engine <catalog>         Replay driver (default: catalog; legacy retired)",
		"  --env-prefix <prefix/>            Tape env prefix (default: preview/)",
		"  --boot-id <id>                    Pin a specific boot id",
		"  --since-hours <0..720>            Tape lookback window",
		"  --max-roots <1..200>              Max tape boot roots",
		"  --config <spec>                   Reference config spec",
		"  --versus <specs>                  Semicolon-separated challenger specs",
		"  --heap-mb <512..2560>             Node heap limit in MiB",
		"  --wave-mb <64..1024>              Retained for manifest compat (unused in catalog mode)",
		"  --cycle-ms <1000..60000>          Catalog replay cycle interval in ms (default: 5000)",
		"  --starting-balance-usdc <int>     Total bankroll USD across shards (100..10000000; default: $1000/market)",
		`  --algorithm-id <id>               ${BacktestAlgorithmIdSchema.options.join("|")}`,
		"  --skip-parity                     Skip replay_tape.py parity check",
		"  --force-parity                    Force replay_tape.py parity check",
		"  --commit-sha <40-hex>             Pin repo commit SHA on sandbox",
		"  --dataset-id <id>                 Run against a committed dataset manifest",
		"  --dataset-split <dev|val|lockbox|all> Dataset split (requires --dataset-id)",
		"  --confirm-lockbox                 Confirm one-shot lockbox or all split",
		`  --patch-file <path>               Regular unified diff under ${CANDIDATE_PATCH_PREFIXES.join(", ")}`,
		`  --git-diff                        Diff working tree under ${CANDIDATE_PATCH_PREFIXES.join(", ")}`,
		"  --parent-trial <uuid>             Parent trial UUID",
		"  --idempotency-key <key>           Idempotency key",
		"  --hypothesis <text>               Trial hypothesis (1..512 chars)",
		`  --loss-term <term>                ${BacktestLossTermSchema.options.join("|")}`,
		`  --changed-component <comp>        ${BacktestChangedComponentSchema.options.join("|")}`,
		"  --dry-run                         Validate locally without auth or HTTP calls",
		"  --status <runId>                  Fetch status for an existing run",
		"  --stop <runId>                    Idempotently stop a running backtest",
		"  --wait <runId>                    Attach and wait quietly in one background call",
		"  --include <summary|markets|fills> Final/status payload scope (default: summary)",
		"  --no-wait                         Return immediately after launch",
		"  --poll-ms <ms>                    Poll interval ms (default: 15000)",
		"  --timeout-s <s>                   Poll timeout seconds (default: 3600)",
		`  --origin <url>                    Node origin (default: ${DEFAULT_ORIGIN})`,
		"  --json                            Emit deterministic JSON output",
		"",
		"Background wait pattern (never poll across LLM turns):",
		"  pnpm exec tsx scripts/quant/sandbox-backtest-run.ts --wait <runId> --include summary",
		"",
		BACKTEST_NOTE,
	].join("\n");
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTerminalStatus(params: {
	fetchImpl: typeof fetch;
	origin: string;
	runId: string;
	apiKey: string;
	args: ParsedCliArgs;
	stdout: (line: string) => void;
	stderr: (line: string) => void;
	sleepFn: (ms: number) => Promise<void>;
	nowFn: () => number;
}): Promise<BacktestCliResult> {
	const {
		fetchImpl,
		origin,
		runId,
		apiKey,
		args,
		stdout,
		stderr,
		sleepFn,
		nowFn,
	} = params;
	const startMs = nowFn();
	const deadline = startMs + args.timeoutS * 1_000;
	const retryDelayMs = Math.min(args.pollMs, 5_000);
	const wantsDetails = args.includeMarkets || args.includeFills;
	let lastStateKey: string | null = null;
	let status: BacktestStatusResponse;

	for (;;) {
		try {
			status = await fetchStatusWithRetry(
				fetchImpl,
				`${origin}/api/v1/poly/backtest/${runId}?include=summary`,
				apiKey,
				{
					hydrated: false,
					sleepFn,
					nowFn,
					deadlineMs: deadline,
					retryDelayMs,
				},
			);
		} catch (err) {
			if (isTransientFetchError(err) && deadline - nowFn() <= 0) {
				if (args.json) {
					stdout(
						JSON.stringify(
							{
								error: "poll_timeout",
								runId,
								status: "unknown",
								phase: "unknown",
								note: BACKTEST_NOTE,
							},
							null,
							2,
						),
					);
				} else {
					stderr(`poll timeout after ${args.timeoutS}s (runId=${runId})`);
				}
				return { exitCode: 1 };
			}
			throw err;
		}
		const stateKey = `${status.status}:${status.phase}`;
		if (stateKey !== lastStateKey) {
			lastStateKey = stateKey;
			const elapsedS = Math.max(0, Math.floor((nowFn() - startMs) / 1_000));
			stderr(
				`[backtest] runId=${runId} status=${status.status} phase=${status.phase} elapsed=${elapsedS}s`,
			);
		}
		if (
			status.status === "done" ||
			status.status === "failed" ||
			status.status === "stopped"
		) {
			if (status.status === "done" && wantsDetails) {
				status = await fetchStatusWithRetry(
					fetchImpl,
					`${origin}/api/v1/poly/backtest/${runId}?include=${encodeURIComponent(args.include)}`,
					apiKey,
					{
						hydrated: true,
						sleepFn,
						nowFn,
						deadlineMs: null,
						retryDelayMs,
					},
				);
			}
			stdout(
				args.json
					? JSON.stringify(
							buildStatusSummaryPayload(status, apiKey, wantsDetails),
							null,
							2,
						)
					: formatStatusHuman(status, apiKey, wantsDetails),
			);
			return { exitCode: status.status === "failed" ? 1 : 0 };
		}
		const remaining = deadline - nowFn();
		if (remaining <= 0) {
			if (args.json) {
				stdout(
					JSON.stringify(
						{
							error: "poll_timeout",
							runId,
							status: status.status,
							phase: status.phase,
							note: BACKTEST_NOTE,
						},
						null,
						2,
					),
				);
			} else {
				stderr(
					`poll timeout after ${args.timeoutS}s (runId=${runId}, lastStatus=${status.status}, phase=${status.phase})`,
				);
			}
			return { exitCode: 1 };
		}
		await sleepFn(Math.min(args.pollMs, remaining));
	}
}

/** Run the hosted sandbox backtest CLI with injectable dependencies for tests. */
export async function runCli(
	argv: readonly string[],
	deps: BacktestCliDeps = {},
): Promise<BacktestCliResult> {
	const env = deps.env ?? process.env;
	const cwd = deps.cwd ?? process.cwd();
	const fetchImpl = deps.fetchImpl ?? fetch;
	const stdout = deps.stdout ?? ((line: string) => console.log(line));
	const stderr = deps.stderr ?? ((line: string) => console.error(line));
	const sleepFn = deps.sleepFn ?? defaultSleep;
	const nowFn = deps.nowFn ?? Date.now;
	const gitDiffFn = deps.gitDiffFn ?? defaultGitDiff;

	let apiKey: string | null = null;
	let jsonMode = argv.includes("--json");
	try {
		const args = parseCliArgs(argv);
		jsonMode = args.json;
		if (args.help) {
			stdout(usageText());
			return { exitCode: 0 };
		}

		const origin = normalizeOrigin(
			args.origin ?? env.COGNI_NODE_URL ?? DEFAULT_ORIGIN,
		);

		if (args.mode === "dry-run") {
			const candidatePatch = readCandidatePatch(args, cwd, gitDiffFn);
			const { input, patchMeta } = buildValidatedStartInput(
				args,
				candidatePatch,
			);
			const { candidatePatch: _omitPatch, ...inputSummary } = input;
			const payload = {
				dryRun: true,
				origin,
				input: inputSummary,
				patch: patchMeta,
				note: BACKTEST_NOTE,
			};
			if (args.json) {
				stdout(JSON.stringify(payload, null, 2));
			} else {
				stdout(
					[
						`dry-run OK: origin=${origin}`,
						`replayEngine: ${input.replayEngine}`,
						`envPrefix: ${input.envPrefix} sinceHours=${input.sinceHours} maxRoots=${input.maxRoots}`,
						...(input.datasetId !== undefined
							? [`dataset: id=${input.datasetId} split=${input.split ?? "dev"}`]
							: []),
						`config: ${input.config}`,
						patchMeta
							? `patch: sha256=${patchMeta.sha256} bytes=${patchMeta.byteLength} files=${patchMeta.files.join(",")}`
							: "patch: none",
						BACKTEST_NOTE,
					].join("\n"),
				);
			}
			return { exitCode: 0 };
		}

		if (args.mode === "status") {
			const runId = BacktestRunIdSchema.parse(args.targetRunId);
			apiKey = loadApiKey(env, cwd);
			const wantsDetails = args.includeMarkets || args.includeFills;
			const data = await fetchStatusWithRetry(
				fetchImpl,
				`${origin}/api/v1/poly/backtest/${runId}?include=${encodeURIComponent(args.include)}`,
				apiKey,
				{
					hydrated: wantsDetails,
					sleepFn,
					nowFn,
					deadlineMs: null,
					retryDelayMs: Math.min(args.pollMs, 5_000),
					maxRetries: wantsDetails ? MAX_TRANSIENT_RETRIES : 0,
				},
			);
			stdout(
				args.json
					? JSON.stringify(
							buildStatusSummaryPayload(data, apiKey, wantsDetails),
							null,
							2,
						)
					: formatStatusHuman(data, apiKey, wantsDetails),
			);
			return { exitCode: data.status === "failed" ? 1 : 0 };
		}

		if (args.mode === "wait") {
			const runId = BacktestRunIdSchema.parse(args.targetRunId);
			apiKey = loadApiKey(env, cwd);
			return await waitForTerminalStatus({
				fetchImpl,
				origin,
				runId,
				apiKey,
				args,
				stdout,
				stderr,
				sleepFn,
				nowFn,
			});
		}

		if (args.mode === "stop") {
			const runId = BacktestRunIdSchema.parse(args.targetRunId);
			apiKey = loadApiKey(env, cwd);
			const raw = await requestJson(
				fetchImpl,
				`${origin}/api/v1/poly/backtest/${runId}/stop`,
				apiKey,
				{ method: "POST" },
			);
			const data = BacktestStopResponseSchema.parse(raw);
			stdout(
				args.json
					? JSON.stringify({ ...data, note: BACKTEST_NOTE }, null, 2)
					: `runId: ${data.runId}\nstatus: ${data.status}\nstopped: ${data.stopped}\n${BACKTEST_NOTE}`,
			);
			return { exitCode: 0 };
		}

		// Validate patch and request schema locally BEFORE loading API key or touching the network.
		const candidatePatch = readCandidatePatch(args, cwd, gitDiffFn);
		const { input } = buildValidatedStartInput(args, candidatePatch);
		apiKey = loadApiKey(env, cwd);

		const startRaw = await requestJson(
			fetchImpl,
			`${origin}/api/v1/poly/backtest`,
			apiKey,
			{ method: "POST", body: input },
		);
		const started = BacktestStartResponseSchema.parse(startRaw);
		const runId = BacktestRunIdSchema.parse(started.runId);

		if (args.noWait) {
			stdout(
				args.json
					? JSON.stringify({ ...started, note: BACKTEST_NOTE }, null, 2)
					: `runId: ${runId}\nstatus: ${started.status}\nmanifestSha256: ${started.manifestSha256 ?? "n/a"}\n${BACKTEST_NOTE}`,
			);
			return { exitCode: 0 };
		}

		return await waitForTerminalStatus({
			fetchImpl,
			origin,
			runId,
			apiKey,
			args,
			stdout,
			stderr,
			sleepFn,
			nowFn,
		});
	} catch (err) {
		const rawMessage =
			err instanceof Error ? err.message : "unexpected CLI error";
		const safeMessage = redactSecret(rawMessage, apiKey);
		if (jsonMode) {
			const safeErrCode =
				err instanceof BacktestHttpError
					? (sanitizeErrorCode(err.errorCode, apiKey, `http_${err.status}`) ??
						`http_${err.status}`)
					: "cli_error";
			stdout(
				JSON.stringify(
					{
						error: safeErrCode,
						message: safeMessage,
						note: BACKTEST_NOTE,
					},
					null,
					2,
				),
			);
		} else {
			stderr(`error: ${safeMessage}`);
		}
		return { exitCode: 1 };
	}
}

function isMainEntrypoint(): boolean {
	const arg1 = process.argv[1];
	if (!arg1) return false;
	try {
		return (
			realpathSync(path.resolve(arg1)) ===
			realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
}

if (isMainEntrypoint()) {
	void runCli(process.argv.slice(2)).then((res) => {
		process.exitCode = res.exitCode;
	});
}
