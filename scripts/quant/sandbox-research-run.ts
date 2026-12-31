#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/sandbox-research-run`
 * Purpose: Thin zero-CPU local CLI for dispatching, polling, listing, and stopping
 *   zero-CI TS/ESM quant research scripts on EU-placed `poly-sandbox`
 *   (`/api/v1/poly/backtest/research`).
 * Scope: HTTP client + local preflight validator reusing `research-contract.ts`.
 * Invariants:
 *   - NO_LOCAL_HEAVY_COMPUTE: executes zero script logic locally; only sends HTTP requests.
 *   - NO_SECRETS_IN_OUTPUT: never prints `COGNI_NODE_API_KEY`, auth headers, or raw error bodies.
 *   - STRICT_TRANSPORT: HTTPS required outside loopback; rejects credentials, query, fragment, redirects.
 * Links: app/src/features/backtest/research-contract.ts, work/items/task.1791071425
 * @internal
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	BacktestRunIdSchema,
	DEFAULT_RESEARCH_HEAP_MB,
	DEFAULT_RESEARCH_TIMEOUT_S,
	MAX_INLINE_RESEARCH_SCRIPT_BYTES,
	ResearchHistoryResponseSchema,
	type ResearchStartInput,
	ResearchStartInputSchema,
	ResearchStartResponseSchema,
	type ResearchStatusResponse,
	ResearchStatusResponseSchema,
	ResearchStopResponseSchema,
	scrubBacktestOutput,
} from "../../app/src/features/backtest/research-contract";

const DEFAULT_ORIGIN = "https://poly.cognidao.org";
const DEFAULT_POLL_MS = 5_000;
const DEFAULT_MAX_WAIT_S = 1_200;
const REQUEST_TIMEOUT_MS = 55_000;
const MAX_HTTP_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const USER_AGENT = "curl/8.7.1";

export interface ParsedResearchCliArgs {
	readonly help: boolean;
	readonly mode: "run" | "dry-run" | "wait" | "status" | "stop" | "list";
	readonly targetRunId: string | null;
	readonly scriptPath: string | null;
	readonly filePath: string | null;
	readonly args: readonly string[];
	readonly timeoutSeconds: number;
	readonly heapMb: number;
	readonly commitSha?: string;
	readonly label?: string;
	readonly workItemId?: string;
	readonly vertical?: string;
	readonly verdict?: string;
	readonly fields?: "meta";
	readonly path?: string;
	readonly limit: number;
	readonly includeOutput: boolean;
	readonly noWait: boolean;
	readonly json: boolean;
	readonly origin: string | null;
	readonly pollMs: number;
	readonly maxWaitS: number;
}

export interface ResearchCliDeps {
	readonly fetchImpl?: typeof fetch;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly stdout?: (line: string) => void;
	readonly stderr?: (line: string) => void;
	readonly sleepFn?: (ms: number) => Promise<void>;
	readonly nowFn?: () => number;
}

class ResearchCliError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ResearchCliError";
	}
}

export function normalizeOrigin(raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new ResearchCliError(`invalid --origin URL: ${raw}`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new ResearchCliError("--origin must not contain credentials");
	}
	if (parsed.search !== "" || parsed.hash !== "") {
		throw new ResearchCliError("--origin must not contain query or fragment");
	}
	if (parsed.pathname !== "/" && parsed.pathname !== "") {
		throw new ResearchCliError("--origin must not contain a path prefix");
	}
	if (parsed.protocol === "https:") return parsed.origin;
	if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
		return parsed.origin;
	}
	throw new ResearchCliError(
		"--origin must use https:// (http:// allowed only for localhost/127.0.0.1/[::1])",
	);
}

function parsePositiveInt(raw: string, flag: string): number {
	if (!POSITIVE_INT_RE.test(raw)) {
		throw new ResearchCliError(`${flag} must be a positive integer`);
	}
	const num = Number(raw);
	if (!Number.isSafeInteger(num)) {
		throw new ResearchCliError(`${flag} is out of safe integer range`);
	}
	return num;
}

function requireVal(
	argv: readonly string[],
	idx: number,
	flag: string,
): string {
	const v = argv[idx];
	if (v === undefined || v.length === 0) {
		throw new ResearchCliError(`${flag} requires a value`);
	}
	return v;
}

export function parseResearchCliArgs(
	argv: readonly string[],
): ParsedResearchCliArgs {
	let help = false;
	let dryRun = false;
	let list = false;
	let waitRunId: string | null = null;
	let statusRunId: string | null = null;
	let stopRunId: string | null = null;
	let scriptPath: string | null = null;
	let filePath: string | null = null;
	const args: string[] = [];
	let timeoutSeconds = DEFAULT_RESEARCH_TIMEOUT_S;
	let heapMb = DEFAULT_RESEARCH_HEAP_MB;
	let commitSha: string | undefined;
	let label: string | undefined;
	let workItemId: string | undefined;
	let vertical: string | undefined;
	let verdict: string | undefined;
	let fields: "meta" | undefined;
	let resultPath: string | undefined;
	let limit = 20;
	let includeOutput = false;
	let noWait = false;
	let json = false;
	let origin: string | null = null;
	let pollMs = DEFAULT_POLL_MS;
	let maxWaitS = DEFAULT_MAX_WAIT_S;

	for (let i = 0; i < argv.length; i += 1) {
		const tok = argv[i] ?? "";
		if (tok === "--") {
			for (let j = i + 1; j < argv.length; j += 1) {
				args.push(argv[j] ?? "");
			}
			break;
		}
		if (tok === "--help" || tok === "-h") help = true;
		else if (tok === "--dry-run") dryRun = true;
		else if (tok === "--list") list = true;
		else if (tok === "--include-output") includeOutput = true;
		else if (tok === "--no-wait") noWait = true;
		else if (tok === "--json") json = true;
		else if (tok === "--script") scriptPath = requireVal(argv, ++i, tok);
		else if (tok === "--file") filePath = requireVal(argv, ++i, tok);
		else if (tok === "--arg") args.push(requireVal(argv, ++i, tok));
		else if (tok === "--timeout-s")
			timeoutSeconds = parsePositiveInt(requireVal(argv, ++i, tok), tok);
		else if (tok === "--heap-mb")
			heapMb = parsePositiveInt(requireVal(argv, ++i, tok), tok);
		else if (tok === "--commit-sha") commitSha = requireVal(argv, ++i, tok);
		else if (tok === "--label") label = requireVal(argv, ++i, tok);
		else if (tok === "--work-item") workItemId = requireVal(argv, ++i, tok);
		else if (tok === "--vertical") vertical = requireVal(argv, ++i, tok);
		else if (tok === "--verdict") verdict = requireVal(argv, ++i, tok);
		else if (tok === "--fields") {
			const val = requireVal(argv, ++i, tok);
			if (val !== "meta") {
				throw new ResearchCliError("--fields must be 'meta'");
			}
			fields = "meta";
		} else if (tok === "--path") resultPath = requireVal(argv, ++i, tok);
		else if (tok === "--limit")
			limit = parsePositiveInt(requireVal(argv, ++i, tok), tok);
		else if (tok === "--origin")
			origin = normalizeOrigin(requireVal(argv, ++i, tok));
		else if (tok === "--poll-ms")
			pollMs = parsePositiveInt(requireVal(argv, ++i, tok), tok);
		else if (tok === "--max-wait-s")
			maxWaitS = parsePositiveInt(requireVal(argv, ++i, tok), tok);
		else if (tok === "--wait") waitRunId = requireVal(argv, ++i, tok);
		else if (tok === "--status") statusRunId = requireVal(argv, ++i, tok);
		else if (tok === "--stop") stopRunId = requireVal(argv, ++i, tok);
		else throw new ResearchCliError(`unknown flag: ${tok}`);
	}

	const modes = [
		list,
		Boolean(waitRunId),
		Boolean(statusRunId),
		Boolean(stopRunId),
	];
	if (modes.filter(Boolean).length > 1) {
		throw new ResearchCliError(
			"pass at most one of --list, --wait, --status, or --stop",
		);
	}
	if (dryRun && modes.some(Boolean)) {
		throw new ResearchCliError(
			"--dry-run applies only when launching a script",
		);
	}
	if (limit < 1 || limit > 100) {
		throw new ResearchCliError("--limit must be between 1 and 100");
	}
	if ((fields !== undefined || resultPath !== undefined) && !statusRunId) {
		throw new ResearchCliError("--fields and --path apply only with --status");
	}
	if (fields !== undefined && resultPath !== undefined) {
		throw new ResearchCliError("pass at most one of --fields or --path");
	}
	if (includeOutput && (fields !== undefined || resultPath !== undefined)) {
		throw new ResearchCliError(
			"cannot combine --include-output with --fields or --path",
		);
	}
	if (pollMs < 500 || pollMs > 60_000) {
		throw new ResearchCliError("--poll-ms must be between 500 and 60000");
	}

	let mode: ParsedResearchCliArgs["mode"] = "run";
	let targetRunId: string | null = null;
	if (list) mode = "list";
	else if (waitRunId) {
		mode = "wait";
		targetRunId = BacktestRunIdSchema.parse(waitRunId);
	} else if (statusRunId) {
		mode = "status";
		targetRunId = BacktestRunIdSchema.parse(statusRunId);
	} else if (stopRunId) {
		mode = "stop";
		targetRunId = BacktestRunIdSchema.parse(stopRunId);
	} else if (dryRun) {
		mode = "dry-run";
	}

	return {
		help,
		mode,
		targetRunId,
		scriptPath,
		filePath,
		args,
		timeoutSeconds,
		heapMb,
		...(commitSha !== undefined ? { commitSha } : {}),
		...(label !== undefined ? { label } : {}),
		...(workItemId !== undefined ? { workItemId } : {}),
		...(vertical !== undefined ? { vertical } : {}),
		...(verdict !== undefined ? { verdict } : {}),
		...(fields !== undefined ? { fields } : {}),
		...(resultPath !== undefined ? { path: resultPath } : {}),
		limit,
		includeOutput,
		noWait,
		json,
		origin,
		pollMs,
		maxWaitS,
	};
}

function readLocalInlineScript(filePath: string): string {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(filePath, flags);
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) {
			throw new ResearchCliError(`--file must be a regular file: ${filePath}`);
		}
		if (st.size <= 0) {
			throw new ResearchCliError(`--file is empty: ${filePath}`);
		}
		if (st.size > MAX_INLINE_RESEARCH_SCRIPT_BYTES) {
			throw new ResearchCliError(
				`--file exceeds ${MAX_INLINE_RESEARCH_SCRIPT_BYTES} bytes`,
			);
		}
		const buf = Buffer.allocUnsafe(st.size);
		let off = 0;
		while (off < st.size) {
			const n = readSync(fd, buf, off, st.size - off, null);
			if (n === 0) break;
			off += n;
		}
		return buf.subarray(0, off).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

async function readBoundedJson(res: Response): Promise<unknown> {
	const lenHeader = res.headers.get("content-length");
	if (lenHeader && Number(lenHeader) > MAX_HTTP_BYTES) {
		throw new ResearchCliError("response body exceeds size cap");
	}
	if (!res.body) {
		const text = await res.text();
		if (Buffer.byteLength(text, "utf8") > MAX_HTTP_BYTES) {
			throw new ResearchCliError("response body exceeds size cap");
		}
		if (text.length === 0) return {};
		try {
			return JSON.parse(text);
		} catch (err) {
			if (!res.ok) {
				return {
					error: `http_${res.status}`,
					message: scrubBacktestOutput(text, 256),
				};
			}
			throw err;
		}
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_HTTP_BYTES) {
				await reader.cancel().catch(() => undefined);
				throw new ResearchCliError("response body exceeds size cap");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const text = Buffer.concat(
		chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
	).toString("utf8");
	if (text.length === 0) return {};
	try {
		return JSON.parse(text);
	} catch (err) {
		if (!res.ok) {
			return {
				error: `http_${res.status}`,
				message: scrubBacktestOutput(text, 256),
			};
		}
		throw err;
	}
}

function extractHttpError(body: unknown, status: number): string {
	if (body !== null && typeof body === "object") {
		const rec = body as Record<string, unknown>;
		const code = typeof rec.error === "string" ? rec.error : `http_${status}`;
		const msg =
			typeof rec.message === "string"
				? scrubBacktestOutput(rec.message, 256)
				: "";
		return msg
			? `HTTP ${status} (${code}): ${msg}`
			: `HTTP ${status} (${code})`;
	}
	return `HTTP ${status}`;
}

function printStatusSummary(
	s: ResearchStatusResponse,
	stdout: (line: string) => void,
	asJson: boolean,
): void {
	if (asJson) {
		stdout(JSON.stringify(s, null, 2));
		return;
	}
	stdout(
		`runId=${s.runId} status=${s.status} phase=${s.phase} slot=${s.slot ?? "-"} exitCode=${s.exitCode ?? "-"} durationS=${s.durationSeconds ?? "-"} peakRssMb=${s.peakRssMb ?? "-"}${s.errorCode ? ` errorCode=${s.errorCode}` : ""}`,
	);
	if (s.message) stdout(`message=${s.message}`);
	if (s.resultTruncated) {
		stdout(`resultTruncated=true resultBytes=${s.resultBytes ?? "-"}`);
	}
	if (s.resultJson !== null && s.resultJson !== undefined) {
		stdout(`resultJson=${JSON.stringify(s.resultJson)}`);
	}
	if (s.stdoutTail) stdout(`--- stdoutTail ---\n${s.stdoutTail}`);
	if (s.stderrTail) stdout(`--- stderrTail ---\n${s.stderrTail}`);
}

const USAGE = `Usage: pnpm exec tsx scripts/quant/sandbox-research-run.ts [options] [-- <script args>]
  --script <scripts/quant/*.ts|mjs|js>   Run a committed repo script remotely
  --file <local-path>                    Upload an inline TS/ESM script (<= 64 KiB)
  --arg <val>                            Append script arg (repeatable)
  --timeout-s <10..900>                  Execution timeout (default ${DEFAULT_RESEARCH_TIMEOUT_S})
  --heap-mb <256..2048>                  Node heap limit (default ${DEFAULT_RESEARCH_HEAP_MB})
  --commit-sha <40-hex>                  Pin repo commit SHA (omit to track main)
  --label <text>                         Short label for run history (or filter with --list)
  --work-item <id>                       Work item id (e.g. task.1791071447; or filter with --list)
  --vertical <name>                      Vertical tag (or filter with --list)
  --verdict <text>                       Verdict tag (or filter with --list)
  --limit <1..100>                       Max runs for --list (default 20)
  --fields meta                          Metadata-only projection (with --status)
  --path <dot.path>                      Dot-path JSON projection (with --status)
  --wait <runId>                         Wait quietly for an existing run
  --status <runId>                       Fetch status once
  --stop <runId>                         Stop a running job
  --list                                 List recent research runs
  --include-output                       Include full scrubbed stdout (<= 256 KiB)
  --no-wait                              Return immediately after launch
  --json                                 Emit JSON output
  --origin <url>                         Node origin (default ${DEFAULT_ORIGIN})
  --poll-ms <500..60000>                 Poll interval (default ${DEFAULT_POLL_MS})`;

export async function runResearchCli(
	argv: readonly string[],
	deps: ResearchCliDeps = {},
): Promise<{ readonly exitCode: number }> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const env = deps.env ?? process.env;
	const stdout = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
	const stderr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
	const sleepFn =
		deps.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
	const nowFn = deps.nowFn ?? Date.now;

	try {
		const opts = parseResearchCliArgs(argv);
		if (opts.help) {
			stdout(USAGE);
			return { exitCode: 0 };
		}

		const origin =
			opts.origin ?? normalizeOrigin(env.POLY_ORIGIN ?? DEFAULT_ORIGIN);
		const apiKey = env.COGNI_NODE_API_KEY?.trim() ?? "";

		let startPayload: ResearchStartInput | null = null;
		if (opts.mode === "run" || opts.mode === "dry-run") {
			const raw: Record<string, unknown> = {
				args: [...opts.args],
				timeoutSeconds: opts.timeoutSeconds,
				heapMb: opts.heapMb,
				...(opts.commitSha !== undefined ? { commitSha: opts.commitSha } : {}),
				...(opts.label !== undefined ? { label: opts.label } : {}),
				...(opts.workItemId !== undefined
					? { workItemId: opts.workItemId }
					: {}),
				...(opts.vertical !== undefined ? { vertical: opts.vertical } : {}),
				...(opts.verdict !== undefined ? { verdict: opts.verdict } : {}),
			};
			if (opts.scriptPath) raw.scriptPath = opts.scriptPath;
			if (opts.filePath)
				raw.inlineScript = readLocalInlineScript(opts.filePath);
			const parsed = ResearchStartInputSchema.safeParse(raw);
			if (!parsed.success) {
				const first = parsed.error.issues[0];
				throw new ResearchCliError(
					first
						? `${first.path.join(".") || "input"}: ${first.message}`
						: "invalid research request",
				);
			}
			startPayload = parsed.data;
			if (opts.mode === "dry-run") {
				stdout(
					JSON.stringify(
						{
							ok: true,
							origin,
							mode: startPayload.inlineScript ? "inline_script" : "repo_script",
							scriptPath: startPayload.scriptPath ?? null,
							inlineBytes: startPayload.inlineScript
								? Buffer.byteLength(startPayload.inlineScript, "utf8")
								: 0,
							args: startPayload.args,
							timeoutSeconds: startPayload.timeoutSeconds,
							heapMb: startPayload.heapMb,
						},
						null,
						2,
					),
				);
				return { exitCode: 0 };
			}
		}

		if (!apiKey) {
			throw new ResearchCliError("COGNI_NODE_API_KEY is required");
		}
		const headers = {
			authorization: `Bearer ${apiKey}`,
			"user-agent": USER_AGENT,
			accept: "application/json",
		};

		const doFetch = async (
			pathStr: string,
			init: RequestInit = {},
		): Promise<unknown> => {
			const res = await fetchImpl(`${origin}${pathStr}`, {
				...init,
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				headers: { ...headers, ...(init.headers ?? {}) },
			});
			const body = await readBoundedJson(res);
			if (!res.ok) {
				throw new ResearchCliError(extractHttpError(body, res.status));
			}
			return body;
		};

		if (opts.mode === "list") {
			const qs = new URLSearchParams({ limit: String(opts.limit) });
			if (opts.label !== undefined) qs.set("label", opts.label);
			if (opts.workItemId !== undefined) qs.set("workItemId", opts.workItemId);
			if (opts.verdict !== undefined) qs.set("verdict", opts.verdict);
			if (opts.vertical !== undefined) qs.set("vertical", opts.vertical);
			const data = ResearchHistoryResponseSchema.parse(
				await doFetch(`/api/v1/poly/backtest/research?${qs.toString()}`),
			);
			if (opts.json) stdout(JSON.stringify(data, null, 2));
			else {
				for (const r of data.runs) {
					stdout(
						`${r.runId} ${r.status} slot=${r.slot ?? "-"} mode=${r.mode ?? "-"} ${r.scriptPath ?? r.label ?? "-"} dur=${r.durationSeconds ?? "-"}s`,
					);
				}
			}
			return { exitCode: 0 };
		}

		if (opts.mode === "stop" && opts.targetRunId) {
			const data = ResearchStopResponseSchema.parse(
				await doFetch(
					`/api/v1/poly/backtest/research/${opts.targetRunId}/stop`,
					{
						method: "POST",
					},
				),
			);
			stdout(
				opts.json
					? JSON.stringify(data, null, 2)
					: `runId=${data.runId} status=${data.status} stopped=${data.stopped}`,
			);
			return { exitCode: 0 };
		}

		if (opts.mode === "status" && opts.targetRunId) {
			const qs = new URLSearchParams();
			if (opts.includeOutput) qs.set("include", "output");
			if (opts.fields !== undefined) qs.set("fields", opts.fields);
			if (opts.path !== undefined) qs.set("path", opts.path);
			const suffix = qs.toString();
			const data = ResearchStatusResponseSchema.parse(
				await doFetch(
					`/api/v1/poly/backtest/research/${opts.targetRunId}${suffix ? `?${suffix}` : ""}`,
				),
			);
			printStatusSummary(data, stdout, opts.json);
			return { exitCode: data.status === "failed" ? 1 : 0 };
		}

		let runId = opts.targetRunId;
		if (opts.mode === "run" && startPayload) {
			const started = ResearchStartResponseSchema.parse(
				await doFetch("/api/v1/poly/backtest/research", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(startPayload),
				}),
			);
			runId = started.runId;
			if (opts.noWait) {
				stdout(
					opts.json
						? JSON.stringify(started, null, 2)
						: `started runId=${started.runId} slot=${started.slot} mode=${started.mode}`,
				);
				return { exitCode: 0 };
			}
			stderr(
				`started runId=${started.runId} slot=${started.slot} mode=${started.mode}`,
			);
		}

		if (!runId) {
			throw new ResearchCliError("missing runId");
		}
		const deadline = nowFn() + opts.maxWaitS * 1000;
		let lastPhase = "";
		while (true) {
			const status = ResearchStatusResponseSchema.parse(
				await doFetch(`/api/v1/poly/backtest/research/${runId}`),
			);
			if (status.phase !== lastPhase) {
				lastPhase = status.phase;
				stderr(`runId=${runId} status=${status.status} phase=${status.phase}`);
			}
			if (status.status !== "running") {
				const finalStatus = opts.includeOutput
					? ResearchStatusResponseSchema.parse(
							await doFetch(
								`/api/v1/poly/backtest/research/${runId}?include=output`,
							),
						)
					: status;
				printStatusSummary(finalStatus, stdout, opts.json);
				return { exitCode: finalStatus.status === "done" ? 0 : 1 };
			}
			if (nowFn() >= deadline) {
				throw new ResearchCliError(
					`timed out waiting for research run ${runId} after ${opts.maxWaitS}s`,
				);
			}
			await sleepFn(opts.pollMs);
		}
	} catch (err) {
		stderr(
			`error: ${scrubBacktestOutput(err instanceof Error ? err.message : String(err), 512)}`,
		);
		return { exitCode: 1 };
	}
}

const isMain =
	process.argv[1] !== undefined &&
	fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
	runResearchCli(process.argv.slice(2)).then((res) => {
		process.exitCode = res.exitCode;
	});
}
