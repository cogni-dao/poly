// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/sandbox-backtest`
 * Purpose: Dispatch and poll hosted market-tape backtests on Poly's existing
 *   remote OpenSandbox worker (`poly-sandbox[-test|-preview]`).
 * Scope: Thin composition over `ExecdSandboxClient` from `@cogni/sandbox`.
 *   Does NOT run inside the app process, does NOT attach `createSandboxPushTokenEnv`
 *   or `GH_TOKEN`, and never reads or forwards `POLY_TAPE_S3_*` values (those live
 *   only in the sandbox lease via `.cogni/secrets-catalog.yaml`).
 * Invariants:
 *   - NO_SECRETS_IN_APP_OR_LOGS: SANDBOX_EXECD_TOKEN stays in ExecdSandboxClient header only.
 *   - NO_PUSH_TOKEN: public repo clone only; no GitHub credentials passed to sandbox.
 *   - MAX_ONE_ACTIVE_RUN: in-process mutex + sandbox atomic lockdir prevent concurrent overspend.
 *   - FAIL_CLOSED: missing config, missing sandbox tape creds, or dead PID report typed errors.
 *   - NO_SHELL_INTERPOLATION: fixed script templates; all request values travel in `envs`.
 * Side-effects: HTTPS calls to execd `/command` and structured event logs.
 * Links: scripts/quant/run-sandbox-backtest.sh, .cogni/workloads/sandbox.yaml
 * @internal
 */

import { randomUUID } from "node:crypto";
import { ExecdSandboxClient, SandboxRequestError } from "@cogni/sandbox";
import { resolveSandboxWorkspaceOrigin } from "@/bootstrap/capabilities/sandbox-workspace";
import {
	BACKTEST_LAUNCH_SENTINEL,
	BACKTEST_NOTE,
	BACKTEST_STATUS_SENTINEL,
	type BacktestStartInput,
	type BacktestStartResponse,
	type BacktestStatusResponse,
	BacktestSummarySchema,
	extractSentinelJson,
	LaunchFrameSchema,
	StatusFrameSchema,
	scrubBacktestOutput,
	validateCandidatePatch,
} from "@/features/backtest/contract";
import { getNodeName } from "@/shared/config";
import type { ServerEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

const DEFAULT_REPO_URL = "https://github.com/cogni-dao/poly.git";
const LAUNCH_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 15_000;

/**
 * Fixed shell template: user-validated parameters arrive strictly in `envs`.
 * Never rewrites `status.json` after spawn (the child owns it; launcher writes `$RUN_DIR/pid`).
 */
export const LAUNCH_COMMAND = `set -euo pipefail
ROOT="/workspace/.backtest"
LOCK="$ROOT/active.lock"
CACHE="/workspace/.backtest-cache"
REPO="$CACHE/repo"
RUN_DIR="$ROOT/runs/$BT_RUN_ID"
SENTINEL="${BACKTEST_LAUNCH_SENTINEL}"

pid_alive() {
  local p="$1"
  [[ "$p" =~ ^[1-9][0-9]*$ ]] || return 1
  kill -0 "$p" 2>/dev/null || return 1
  local st=""
  if [ -r "/proc/$p/stat" ]; then
    st="$(sed 's/.*) //' "/proc/$p/stat" 2>/dev/null | awk '{print $1}' || true)"
  fi
  [ "$st" != "Z" ]
}

missing=()
for var in POLY_TAPE_S3_ENDPOINT POLY_TAPE_S3_BUCKET POLY_TAPE_S3_READ_KEY_ID POLY_TAPE_S3_READ_SECRET; do
  if [ -z "\${!var:-}" ]; then missing+=("$var"); fi
done
if [ "\${#missing[@]}" -gt 0 ]; then
  jq -nc --argjson m "$(printf '%s\n' "\${missing[@]}" | jq -Rc . | jq -sc .)" '{outcome:"tape_credentials_missing",missing:$m}' | sed "s/^/$SENTINEL/"
  exit 0
fi

mkdir -p "$ROOT/runs" "$CACHE"
if [ -d "$LOCK" ]; then
  holder_pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
  holder_run="$(cat "$LOCK/runId" 2>/dev/null || true)"
  if [ -n "$holder_pid" ]; then
    if pid_alive "$holder_pid"; then
      jq -nc --arg r "$holder_run" '{outcome:"already_running",activeRunId:(if $r=="" then null else $r end)}' | sed "s/^/$SENTINEL/"
      exit 0
    fi
    rm -rf "$LOCK"
  else
    # Grace window so a concurrent launcher creating the lockdir before writing pid is never stolen.
    now_epoch="$(date +%s)"
    lock_mtime="$(stat -c %Y "$LOCK" 2>/dev/null || echo "$now_epoch")"
    if [ $((now_epoch - lock_mtime)) -lt 30 ]; then
      jq -nc --arg r "$holder_run" '{outcome:"already_running",activeRunId:(if $r=="" then null else $r end)}' | sed "s/^/$SENTINEL/"
      exit 0
    fi
    rm -rf "$LOCK"
  fi
fi

if ! mkdir "$LOCK" 2>/dev/null; then
  holder_run="$(cat "$LOCK/runId" 2>/dev/null || true)"
  jq -nc --arg r "$holder_run" '{outcome:"already_running",activeRunId:(if $r=="" then null else $r end)}' | sed "s/^/$SENTINEL/"
  exit 0
fi

umask 077
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "$RUN_DIR"
printf '%s' "$BT_REQUEST_B64" | base64 -d > "$RUN_DIR/request.json"
chmod 600 "$RUN_DIR/request.json"
if [ -n "\${BT_PATCH_B64:-}" ]; then
  install -m 600 /dev/null "$RUN_DIR/candidate.patch"
  printf '%s' "$BT_PATCH_B64" | base64 -d > "$RUN_DIR/candidate.patch"
fi
unset BT_PATCH_B64
printf '%s\n' "$BT_RUN_ID" > "$LOCK/runId"
printf '%s\n' "$started_at" > "$LOCK/startedAt"
tmp_status="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
jq -nc --arg runId "$BT_RUN_ID" --arg startedAt "$started_at" --arg envPrefix "$BT_ENV_PREFIX" --argjson sinceHours "$BT_SINCE_HOURS" --arg commitSha "$BT_COMMIT_SHA" \
  '{runId:$runId,status:"running",phase:"bootstrapping",pid:null,commitSha:(if $commitSha=="" then null else $commitSha end),envPrefix:$envPrefix,bootId:"",sinceHours:$sinceHours,startedAt:$startedAt,updatedAt:$startedAt,errorCode:null,message:null}' \
  > "$tmp_status"
mv "$tmp_status" "$RUN_DIR/status.json"

unset SANDBOX_EXECD_TOKEN GH_TOKEN || true
export BT_REPO_URL="${DEFAULT_REPO_URL}"
nohup setsid bash -c '
  set -euo pipefail
  umask 077
  RUN_DIR="$1"; LOCK="$2"; REPO="$3"; RUN_ID="$4"; COMMIT_SHA="$5"; REPO_URL="$6"; STARTED_AT="$7"
  fail_boot() {
    now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    tmp="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
    jq -nc --arg runId "$RUN_ID" --arg startedAt "$STARTED_AT" --arg now "$now" --arg msg "$1" --arg commitSha "$COMMIT_SHA" --argjson pid "$$" \
      '\\''{runId:$runId,status:"failed",phase:"bootstrapping",pid:$pid,commitSha:(if $commitSha=="" then null else $commitSha end),envPrefix:null,bootId:null,sinceHours:null,startedAt:$startedAt,updatedAt:$now,errorCode:"bootstrap_failed",message:$msg}'\\'' \
      > "$tmp" && mv "$tmp" "$RUN_DIR/status.json"
    if [ "$(cat "$LOCK/runId" 2>/dev/null || true)" = "$RUN_ID" ]; then rm -rf "$LOCK"; fi
    exit 1
  }
  echo "[bootstrap] started runId=$RUN_ID at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  target="\${COMMIT_SHA:-main}"
  if [ ! -d "$REPO/.git" ]; then
    rm -rf "$REPO" "$REPO.tmp"
    git clone --quiet --depth 1 --no-tags "$REPO_URL" "$REPO.tmp" || fail_boot "git clone failed"
    mv "$REPO.tmp" "$REPO"
  fi
  git -C "$REPO" fetch --quiet --depth 1 origin "$target" || fail_boot "git fetch failed for $target"
  git -C "$REPO" checkout --quiet --force --detach FETCH_HEAD || fail_boot "git checkout failed for $target"
  echo "[bootstrap] checked out $(git -C "$REPO" rev-parse HEAD)"
  exec bash "$REPO/scripts/quant/run-sandbox-backtest.sh" "$RUN_DIR/request.json"
' _ "$RUN_DIR" "$LOCK" "$REPO" "$BT_RUN_ID" "$BT_COMMIT_SHA" "$BT_REPO_URL" "$started_at" </dev/null >> "$RUN_DIR/stdout.log" 2>&1 &
pid=$!
printf '%s\n' "$pid" > "$LOCK/pid"
printf '%s\n' "$pid" > "$RUN_DIR/pid"
sleep 0.1
if ! pid_alive "$pid"; then
  if [ ! -f "$RUN_DIR/status.json" ] || [ "$(jq -r '.status // "running"' "$RUN_DIR/status.json" 2>/dev/null || echo running)" = "running" ]; then
    rm -rf "$LOCK"
    jq -nc '{outcome:"launch_failed",message:"detached backtest process exited immediately"}' | sed "s/^/$SENTINEL/"
    exit 0
  fi
fi
jq -nc --arg runId "$BT_RUN_ID" --argjson pid "$pid" --arg startedAt "$started_at" '{outcome:"started",runId:$runId,pid:$pid,startedAt:$startedAt}' | sed "s/^/$SENTINEL/"`;

/** Fixed shell template for status polling: reads status.json, summary.json via slurpfile, PID state, bounded log tail. */
export const STATUS_COMMAND = `set -euo pipefail
RUN_DIR="/workspace/.backtest/runs/$BT_RUN_ID"
SENTINEL="${BACKTEST_STATUS_SENTINEL}"
if [ ! -d "$RUN_DIR" ]; then
  jq -nc '{outcome:"not_found"}' | sed "s/^/$SENTINEL/"
  exit 0
fi
status_file="/dev/null"
if [ -f "$RUN_DIR/status.json" ] && jq -e . "$RUN_DIR/status.json" >/dev/null 2>&1; then
  status_file="$RUN_DIR/status.json"
fi
summary_file="/dev/null"
if [ -f "$RUN_DIR/summary.json" ] && jq -e . "$RUN_DIR/summary.json" >/dev/null 2>&1; then
  summary_file="$RUN_DIR/summary.json"
fi
alive=false
pid=""
if [ "$status_file" != "/dev/null" ]; then
  pid="$(jq -r '.pid // empty' "$status_file" 2>/dev/null || true)"
fi
if [ -z "$pid" ] && [ -f "$RUN_DIR/pid" ]; then
  pid="$(cat "$RUN_DIR/pid" 2>/dev/null || true)"
fi
if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
  st=""
  if [ -r "/proc/$pid/stat" ]; then
    st="$(sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null | awk '{print $1}' || true)"
  fi
  if [ "$st" != "Z" ]; then alive=true; fi
fi
log_tail=""
[ -f "$RUN_DIR/stdout.log" ] && log_tail="$(tail -c 8192 "$RUN_DIR/stdout.log" | LC_ALL=C tr -cd '\\011\\012\\015\\040-\\176' || true)"
jq -nc \
  --argjson alive "$alive" \
  --slurpfile status "$status_file" \
  --slurpfile summary "$summary_file" \
  --arg logTail "$log_tail" \
  '{outcome:"found",alive:$alive,status:($status[0] // null),summary:($summary[0] // null),logTail:$logTail}' | sed "s/^/$SENTINEL/"`;

export type BacktestStartResult =
	| { readonly ok: true; readonly data: BacktestStartResponse }
	| {
			readonly ok: false;
			readonly status: 400 | 409 | 502 | 503;
			readonly error:
				| "invalid_request"
				| "patch_outside_allowlist"
				| "sandbox_unavailable"
				| "tape_credentials_missing"
				| "backtest_already_running"
				| "sandbox_request_failed";
			readonly message: string;
			readonly activeRunId?: string | null;
	  };

export type BacktestStatusResult =
	| { readonly ok: true; readonly data: BacktestStatusResponse }
	| {
			readonly ok: false;
			readonly status: 404 | 502 | 503;
			readonly error:
				| "not_found"
				| "sandbox_unavailable"
				| "sandbox_request_failed";
			readonly message: string;
	  };

export interface SandboxBacktestCapability {
	startRun(input: BacktestStartInput): Promise<BacktestStartResult>;
	getRunStatus(runId: string): Promise<BacktestStatusResult>;
}

export interface SandboxBacktestDeps {
	readonly fetchImpl?: typeof fetch;
	readonly newRunId?: () => string;
	readonly logger?: ReturnType<typeof makeLogger>;
}

type ExecdClientLike = Pick<ExecdSandboxClient, "runCommand">;

function asNullableString(v: unknown): string | null {
	return typeof v === "string" && v.length > 0 ? v : null;
}

function asNullableInt(v: unknown): number | null {
	return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/** Compose the hosted backtest capability, or null when the sandbox token/origin is absent. */
export function createSandboxBacktestCapability(
	env: Pick<
		ServerEnv,
		"SANDBOX_EXECD_TOKEN" | "SANDBOX_BASE_URL" | "APP_BASE_URL"
	>,
	deps: SandboxBacktestDeps = {},
): SandboxBacktestCapability | null {
	const accessToken = env.SANDBOX_EXECD_TOKEN;
	if (!accessToken) return null;
	const baseUrl = resolveSandboxWorkspaceOrigin(env, getNodeName());
	if (!baseUrl) return null;

	const client: ExecdClientLike = new ExecdSandboxClient({
		baseUrl,
		accessToken,
		...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
	});
	const newRunId = deps.newRunId ?? randomUUID;
	const logger = deps.logger ?? makeLogger({ component: "SandboxBacktest" });

	// In-process launch mutex so two simultaneous POSTs cannot race before active.lock exists.
	let launchInFlight = false;

	return {
		async startRun(input: BacktestStartInput): Promise<BacktestStartResult> {
			if (launchInFlight) {
				return {
					ok: false,
					status: 409,
					error: "backtest_already_running",
					message: "another backtest launch is already in flight",
				};
			}
			launchInFlight = true;
			const runId = newRunId();
			try {
				const { candidatePatch, ...requestFields } = input;
				let patchSha256: string | null = null;
				let patchedFiles: string[] = [];
				let patchB64 = "";
				if (candidatePatch !== undefined) {
					const patchCheck = validateCandidatePatch(candidatePatch);
					if (!patchCheck.ok) {
						return {
							ok: false,
							status: 400,
							error: patchCheck.error,
							message: patchCheck.message,
						};
					}
					patchSha256 = patchCheck.sha256;
					patchedFiles = patchCheck.files;
					patchB64 = Buffer.from(candidatePatch, "utf8").toString("base64");
				}
				const requestPayload = {
					runId,
					...requestFields,
					patchSha256,
					patchedFiles,
				};
				const requestB64 = Buffer.from(
					JSON.stringify(requestPayload),
					"utf8",
				).toString("base64");
				const result = await client.runCommand({
					command: LAUNCH_COMMAND,
					timeoutMs: LAUNCH_TIMEOUT_MS,
					envs: {
						BT_RUN_ID: runId,
						BT_REQUEST_B64: requestB64,
						BT_PATCH_B64: patchB64,
						BT_COMMIT_SHA: input.commitSha ?? "",
						BT_ENV_PREFIX: input.envPrefix,
						BT_SINCE_HOURS: String(input.sinceHours),
					},
				});
				const frameRaw = extractSentinelJson(
					result.output,
					BACKTEST_LAUNCH_SENTINEL,
				);
				const parsed = LaunchFrameSchema.safeParse(frameRaw);
				if (!parsed.success) {
					logger.warn(
						{
							event: EVENT_NAMES.POLY_BACKTEST_FAILED,
							runId,
							error_code: "sandbox_request_failed",
							exitCode: result.exitCode,
						},
						EVENT_NAMES.POLY_BACKTEST_FAILED,
					);
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable launch response (exit ${result.exitCode})`,
					};
				}
				const frame = parsed.data;
				if (frame.outcome === "tape_credentials_missing") {
					logger.warn(
						{
							event: EVENT_NAMES.POLY_BACKTEST_FAILED,
							runId,
							error_code: "tape_credentials_missing",
							missing: frame.missing,
						},
						EVENT_NAMES.POLY_BACKTEST_FAILED,
					);
					return {
						ok: false,
						status: 503,
						error: "tape_credentials_missing",
						message: `sandbox is missing required tape secrets: ${frame.missing.join(", ")}`,
					};
				}
				if (frame.outcome === "already_running") {
					return {
						ok: false,
						status: 409,
						error: "backtest_already_running",
						activeRunId: frame.activeRunId,
						message: frame.activeRunId
							? `backtest run ${frame.activeRunId} is already active`
							: "another backtest run is already active",
					};
				}
				if (frame.outcome === "launch_failed") {
					logger.warn(
						{
							event: EVENT_NAMES.POLY_BACKTEST_FAILED,
							runId,
							error_code: "sandbox_request_failed",
						},
						EVENT_NAMES.POLY_BACKTEST_FAILED,
					);
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: scrubBacktestOutput(frame.message, 256),
					};
				}

				logger.info(
					{
						event: EVENT_NAMES.POLY_BACKTEST_STARTED,
						runId: frame.runId,
						envPrefix: input.envPrefix,
						sinceHours: input.sinceHours,
						waveMb: input.waveMb,
						heapMb: input.heapMb,
						skipParity: input.skipParity,
						forceParity: input.forceParity,
						commitSha: input.commitSha ?? null,
						patchSha256,
						patchedFilesCount: patchedFiles.length,
					},
					EVENT_NAMES.POLY_BACKTEST_STARTED,
				);
				return {
					ok: true,
					data: {
						runId: frame.runId,
						status: "running",
						phase: "bootstrapping",
						startedAt: frame.startedAt,
						envPrefix: input.envPrefix,
						sinceHours: input.sinceHours,
						commitSha: input.commitSha ?? null,
						patchSha256,
					},
				};
			} catch (err) {
				const code = err instanceof SandboxRequestError ? err.status : null;
				logger.warn(
					{
						event: EVENT_NAMES.POLY_BACKTEST_FAILED,
						runId,
						error_code: "sandbox_request_failed",
						httpStatus: code,
					},
					EVENT_NAMES.POLY_BACKTEST_FAILED,
				);
				return {
					ok: false,
					status: 502,
					error: "sandbox_request_failed",
					message:
						err instanceof SandboxRequestError
							? scrubBacktestOutput(err.message, 256)
							: "failed to reach sandbox executor",
				};
			} finally {
				launchInFlight = false;
			}
		},

		async getRunStatus(runId: string): Promise<BacktestStatusResult> {
			try {
				const result = await client.runCommand({
					command: STATUS_COMMAND,
					timeoutMs: STATUS_TIMEOUT_MS,
					envs: { BT_RUN_ID: runId },
				});
				const frameRaw = extractSentinelJson(
					result.output,
					BACKTEST_STATUS_SENTINEL,
				);
				const parsed = StatusFrameSchema.safeParse(frameRaw);
				if (!parsed.success) {
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable status response (exit ${result.exitCode})`,
					};
				}
				if (parsed.data.outcome === "not_found") {
					return {
						ok: false,
						status: 404,
						error: "not_found",
						message: "backtest run not found",
					};
				}

				const rawStatus = parsed.data.status ?? {};
				const summaryParsed = parsed.data.summary
					? BacktestSummarySchema.safeParse(parsed.data.summary)
					: null;
				const summary = summaryParsed?.success ? summaryParsed.data : null;

				let status: "running" | "done" | "failed" =
					rawStatus.status === "done"
						? "done"
						: rawStatus.status === "failed"
							? "failed"
							: "running";
				let errorCode = asNullableString(rawStatus.errorCode);
				let message = asNullableString(rawStatus.message);

				// Truthful crash/OOM reporting: if status claims running but the PID is gone, report failed.
				if (status === "running" && !parsed.data.alive) {
					status = "failed";
					errorCode = errorCode ?? "process_lost";
					message =
						message ??
						"backtest process is no longer alive (killed, OOM, or sandbox restarted)";
				}

				return {
					ok: true,
					data: {
						runId,
						status,
						phase: asNullableString(rawStatus.phase) ?? status,
						commitSha:
							asNullableString(rawStatus.commitSha) ??
							summary?.commitSha ??
							null,
						envPrefix:
							asNullableString(rawStatus.envPrefix) ??
							summary?.envPrefix ??
							null,
						bootId: asNullableString(rawStatus.bootId) ?? summary?.bootId ?? null,
						sinceHours:
							asNullableInt(rawStatus.sinceHours) ?? summary?.sinceHours ?? null,
						startedAt:
							asNullableString(rawStatus.startedAt) ??
							summary?.startedAt ??
							null,
						updatedAt: asNullableString(rawStatus.updatedAt),
						errorCode,
						message: message ? scrubBacktestOutput(message, 512) : null,
						summary,
						logTail: parsed.data.logTail
							? scrubBacktestOutput(parsed.data.logTail)
							: null,
						note: BACKTEST_NOTE,
					},
				};
			} catch (err) {
				return {
					ok: false,
					status: 502,
					error: "sandbox_request_failed",
					message:
						err instanceof SandboxRequestError
							? scrubBacktestOutput(err.message, 256)
							: "failed to poll sandbox executor",
				};
			}
		},
	};
}
