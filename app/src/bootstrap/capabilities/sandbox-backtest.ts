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
import { gunzipSync } from "node:zlib";
import { ExecdSandboxClient, SandboxRequestError } from "@cogni/sandbox";
import { resolveSandboxWorkspaceOrigin } from "@/bootstrap/capabilities/sandbox-workspace";
import {
	BACKTEST_DETAIL_SENTINEL,
	BACKTEST_LAUNCH_SENTINEL,
	BACKTEST_LIST_SENTINEL,
	BACKTEST_NOTE,
	BACKTEST_STATUS_SENTINEL,
	BACKTEST_STOP_SENTINEL,
	BacktestCatalogDetailPayloadSchema,
	BacktestCatalogFillsPayloadSchema,
	type BacktestDevelopmentReadingEntry,
	BacktestHistoryItemSchema,
	type BacktestHistoryResponse,
	type BacktestLiveOrdersManifestMeta,
	type BacktestManifest,
	BacktestManifestSchema,
	type BacktestStartInput,
	type BacktestStartResponse,
	type BacktestStatusResponse,
	type BacktestStopResponse,
	type BacktestSummary,
	BacktestSummarySchema,
	buildBacktestManifest,
	computeIdempotencyKeyHash,
	computeRequestDigest,
	DetailChunkFrameSchema,
	extractSentinelJson,
	LaunchFrameSchema,
	LIVE_ORDERS_MAX_DECOMPRESSED_BYTES,
	LIVE_ORDERS_MAX_LINES,
	LIVE_ORDERS_REPLAY_NOTE,
	ListFrameSchema,
	StatusFrameSchema,
	StopFrameSchema,
	scrubBacktestOutput,
	validateCandidatePatch,
	validateLiveOrdersGzipB64,
} from "@/features/backtest/contract";
import { evaluateDevelopmentReading } from "@/features/backtest/evaluator";
import { getNodeName } from "@/shared/config";
import type { ServerEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

const DEFAULT_REPO_URL = "https://github.com/cogni-dao/poly.git";
const LAUNCH_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 15_000;
const DETAIL_CHUNK_TIMEOUT_MS = 10_000;
const DETAIL_FETCH_DEADLINE_MS = 45_000;
const DETAIL_CHUNK_BYTES = 15_000;
const LIVE_ORDERS_STAGE_CHUNK_CHARS = 48 * 1024;
const LIVE_ORDERS_STAGE_TIMEOUT_MS = 10_000;
const LIVE_ORDERS_STAGE_DEADLINE_MS = 60_000;
const MAX_DETAIL_COMPRESSED_BYTES = 480 * 1024;
const MAX_FILLS_COMPRESSED_BYTES = 960 * 1024;
const MAX_LIVE_REPLAY_COMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_FILLS_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const LIST_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 20_000;

export const STAGE_LIVE_ORDERS_CHUNK_COMMAND = `set -euo pipefail
umask 077
python3 -I - "$BT_RUN_ID" "$BT_CHUNK_INDEX" "$BT_CHUNK_B64" <<'PY'
import base64, os, re, stat, sys
run_id, idx_s, b64 = sys.argv[1:4]
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", run_id):
    sys.exit(2)
if not re.fullmatch(r"[0-9]+", idx_s) or len(b64) == 0 or len(b64) > 49152 or len(b64) % 4 != 0:
    sys.exit(2)
data = base64.b64decode(b64, validate=True)
staging_dir = "/workspace/.backtest/staging"
os.makedirs(staging_dir, mode=0o700, exist_ok=True)
if os.path.islink(staging_dir):
    sys.exit(3)
target = os.path.join(staging_dir, f"{run_id}.live-orders.jsonl.gz.part")
idx = int(idx_s)
flags = os.O_WRONLY | os.O_CREAT | (os.O_TRUNC if idx == 0 else os.O_APPEND) | getattr(os, "O_NOFOLLOW", 0)
fd = os.open(target, flags, 0o600)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.exit(3)
    mv = memoryview(data)
    written = 0
    while written < len(mv):
        written += os.write(fd, mv[written:])
finally:
    os.close(fd)
PY`;

export const CLEANUP_STAGED_LIVE_ORDERS_COMMAND = `set -euo pipefail
if [[ "$BT_RUN_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  rm -f "/workspace/.backtest/staging/\${BT_RUN_ID}.live-orders.jsonl.gz.part"
fi`;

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

cleanup_staged() {
  if [ -n "\${BT_LIVE_ORDERS_SHA256:-}" ] && [[ "$BT_RUN_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    rm -f "$ROOT/staging/\${BT_RUN_ID}.live-orders.jsonl.gz.part" 2>/dev/null || true
  fi
}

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
  cleanup_staged
  jq -nc --argjson m "$(printf '%s\n' "\${missing[@]}" | jq -Rc . | jq -sc .)" '{outcome:"tape_credentials_missing",missing:$m}' | sed "s/^/$SENTINEL/"
  exit 0
fi

mkdir -p "$ROOT/runs" "$ROOT/idempotency" "$CACHE"
chmod 700 "$ROOT/idempotency" 2>/dev/null || true

check_idempotency() {
  [ -n "\${BT_IDEM_HASH:-}" ] || return 0
  local idem_file="$ROOT/idempotency/\${BT_IDEM_HASH}.json"
  [ -f "$idem_file" ] && jq -e 'type == "object"' "$idem_file" >/dev/null 2>&1 || return 0
  local existing_digest existing_run live_status live_phase live_started live_env live_hours live_sha live_patch live_manifest
  existing_digest="$(jq -r '.requestDigest // empty' "$idem_file")"
  existing_run="$(jq -r '.runId // empty' "$idem_file")"
  if [ "$existing_digest" != "$BT_REQ_DIGEST" ]; then
    if [ -n "\${BT_LIVE_ORDERS_SHA256:-}" ] && [[ "\${BT_RUN_ID:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
      rm -f "$ROOT/staging/\${BT_RUN_ID}.live-orders.jsonl.gz.part" 2>/dev/null || true
    fi
    jq -nc --arg r "$existing_run" '{outcome:"idempotency_conflict",existingRunId:(if $r=="" then null else $r end)}' | sed "s/^/$SENTINEL/"
    exit 0
  fi
  live_status="$(jq -r '.status // "running"' "$idem_file")"
  live_phase="$(jq -r '.phase // "bootstrapping"' "$idem_file")"
  live_started="$(jq -r '.startedAt // ""' "$idem_file")"
  live_env="$(jq -r '.envPrefix // "preview/"' "$idem_file")"
  live_hours="$(jq -r '.sinceHours // 24' "$idem_file")"
  live_sha="$(jq -r '.commitSha // ""' "$idem_file")"
  live_patch="$(jq -r '.patchSha256 // ""' "$idem_file")"
  live_manifest="$(jq -r '.manifestSha256 // ""' "$idem_file")"
  if [ -n "$existing_run" ] && [ -d "$ROOT/runs/$existing_run" ] && [ -f "$ROOT/runs/$existing_run/status.json" ] && jq -e 'type == "object"' "$ROOT/runs/$existing_run/status.json" >/dev/null 2>&1; then
    live_status="$(jq -r --arg d "$live_status" '.status // $d' "$ROOT/runs/$existing_run/status.json")"
    live_phase="$(jq -r --arg d "$live_phase" '.phase // $d' "$ROOT/runs/$existing_run/status.json")"
  elif [ -n "$existing_run" ] && [ ! -d "$ROOT/runs/$existing_run" ]; then
    live_status="failed"
    live_phase="evicted"
  fi
  if [ -n "\${BT_LIVE_ORDERS_SHA256:-}" ] && [[ "\${BT_RUN_ID:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    rm -f "$ROOT/staging/\${BT_RUN_ID}.live-orders.jsonl.gz.part" 2>/dev/null || true
  fi
  jq -nc \
    --arg runId "$existing_run" \
    --arg status "$live_status" \
    --arg phase "$live_phase" \
    --arg startedAt "$live_started" \
    --arg envPrefix "$live_env" \
    --argjson sinceHours "$live_hours" \
    --arg commitSha "$live_sha" \
    --arg patchSha256 "$live_patch" \
    --arg manifestSha256 "$live_manifest" \
    '{outcome:"deduplicated",runId:$runId,status:$status,phase:$phase,startedAt:$startedAt,envPrefix:$envPrefix,sinceHours:$sinceHours,commitSha:(if $commitSha=="" then null else $commitSha end),patchSha256:(if $patchSha256=="" then null else $patchSha256 end),manifestSha256:(if $manifestSha256=="" then null else $manifestSha256 end)}' | sed "s/^/$SENTINEL/"
  exit 0
}
check_idempotency

if [ -d "$LOCK" ]; then
  holder_pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
  holder_run="$(cat "$LOCK/runId" 2>/dev/null || true)"
  if [ -n "$holder_pid" ]; then
    if pid_alive "$holder_pid"; then
      cleanup_staged
      jq -nc --arg r "$holder_run" '{outcome:"already_running",activeRunId:(if $r=="" then null else $r end)}' | sed "s/^/$SENTINEL/"
      exit 0
    fi
    rm -rf "$LOCK"
  else
    # Grace window so a concurrent launcher creating the lockdir before writing pid is never stolen.
    now_epoch="$(date +%s)"
    lock_mtime="$(stat -c %Y "$LOCK" 2>/dev/null || echo "$now_epoch")"
    if [ $((now_epoch - lock_mtime)) -lt 30 ]; then
      cleanup_staged
      jq -nc --arg r "$holder_run" '{outcome:"already_running",activeRunId:(if $r=="" then null else $r end)}' | sed "s/^/$SENTINEL/"
      exit 0
    fi
    rm -rf "$LOCK"
  fi
fi

if ! mkdir "$LOCK" 2>/dev/null; then
  holder_run="$(cat "$LOCK/runId" 2>/dev/null || true)"
  cleanup_staged
  jq -nc --arg r "$holder_run" '{outcome:"already_running",activeRunId:(if $r=="" then null else $r end)}' | sed "s/^/$SENTINEL/"
  exit 0
fi

# Re-check idempotency while holding active.lock to close any race with a run that just released it.
if [ -n "\${BT_IDEM_HASH:-}" ] && [ -f "$ROOT/idempotency/\${BT_IDEM_HASH}.json" ] && jq -e 'type == "object"' "$ROOT/idempotency/\${BT_IDEM_HASH}.json" >/dev/null 2>&1; then
  rm -rf "$LOCK"
  check_idempotency
fi

umask 077
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "$RUN_DIR"
if [ -d "$ROOT/staging" ]; then
  find "$ROOT/staging" -maxdepth 1 -type f -name '*.live-orders.jsonl.gz.part' -mmin +60 -delete 2>/dev/null || true
fi
if [ -n "\${BT_LIVE_ORDERS_SHA256:-}" ]; then
  staged="$ROOT/staging/\${BT_RUN_ID}.live-orders.jsonl.gz.part"
  if [ ! -f "$staged" ] || [ -L "$staged" ]; then
    cleanup_staged
    rm -rf "$RUN_DIR" "$LOCK"
    jq -nc '{outcome:"live_orders_sha256_mismatch",message:"staged live-orders file missing or symlink"}' | sed "s/^/$SENTINEL/"
    exit 0
  fi
  actual_sha="$(sha256sum "$staged" | awk '{print $1}')"
  if [ "$actual_sha" != "$BT_LIVE_ORDERS_SHA256" ]; then
    cleanup_staged
    rm -rf "$RUN_DIR" "$LOCK"
    jq -nc '{outcome:"live_orders_sha256_mismatch",message:"staged live-orders sha256 mismatch"}' | sed "s/^/$SENTINEL/"
    exit 0
  fi
  mv "$staged" "$RUN_DIR/live-orders.jsonl.gz"
  chmod 600 "$RUN_DIR/live-orders.jsonl.gz"
fi
printf '%s' "$BT_REQUEST_B64" | base64 -d > "$RUN_DIR/request.json"
chmod 600 "$RUN_DIR/request.json"
if [ -n "\${BT_MANIFEST_B64:-}" ]; then
  tmp_manifest="$(mktemp "$RUN_DIR/manifest.XXXXXX.tmp")"
  chmod 600 "$tmp_manifest"
  printf '%s' "$BT_MANIFEST_B64" | base64 -d > "$tmp_manifest"
  mv "$tmp_manifest" "$RUN_DIR/manifest.json"
fi
if [ -n "\${BT_PATCH_B64:-}" ]; then
  install -m 600 /dev/null "$RUN_DIR/candidate.patch"
  printf '%s' "$BT_PATCH_B64" | base64 -d > "$RUN_DIR/candidate.patch"
fi
if [ -n "\${BT_IDEM_HASH:-}" ]; then
  tmp_idem="$(mktemp "$ROOT/idempotency/.XXXXXX.tmp")"
  chmod 600 "$tmp_idem"
  jq -nc \
    --arg runId "$BT_RUN_ID" \
    --arg requestDigest "$BT_REQ_DIGEST" \
    --arg startedAt "$started_at" \
    --arg envPrefix "$BT_ENV_PREFIX" \
    --argjson sinceHours "$BT_SINCE_HOURS" \
    --arg commitSha "$BT_COMMIT_SHA" \
    --arg patchSha256 "\${BT_PATCH_SHA256:-}" \
    --arg manifestSha256 "\${BT_MANIFEST_SHA256:-}" \
    '{runId:$runId,requestDigest:$requestDigest,status:"running",phase:"bootstrapping",startedAt:$startedAt,envPrefix:$envPrefix,sinceHours:$sinceHours,commitSha:(if $commitSha=="" then null else $commitSha end),patchSha256:(if $patchSha256=="" then null else $patchSha256 end),manifestSha256:(if $manifestSha256=="" then null else $manifestSha256 end)}' \
    > "$tmp_idem"
  mv "$tmp_idem" "$ROOT/idempotency/\${BT_IDEM_HASH}.json"
fi
unset BT_PATCH_B64 BT_MANIFEST_B64 BT_REQUEST_B64 BT_IDEM_HASH BT_REQ_DIGEST BT_LIVE_ORDERS_SHA256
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
    if [ "$(jq -r '\\''.status // empty'\\'' "$RUN_DIR/status.json" 2>/dev/null || true)" != "stopped" ]; then
      now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      tmp="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
      jq -nc --arg runId "$RUN_ID" --arg startedAt "$STARTED_AT" --arg now "$now" --arg msg "$1" --arg commitSha "$COMMIT_SHA" --argjson pid "$$" \
        '\\''{runId:$runId,status:"failed",phase:"bootstrapping",pid:$pid,commitSha:(if $commitSha=="" then null else $commitSha end),envPrefix:null,bootId:null,sinceHours:null,startedAt:$startedAt,updatedAt:$now,errorCode:"bootstrap_failed",message:$msg}'\\'' \
        > "$tmp" && mv "$tmp" "$RUN_DIR/status.json"
    fi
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
    now_fail="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    tmp_fail="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
    jq -nc --arg runId "$BT_RUN_ID" --arg startedAt "$started_at" --arg now "$now_fail" --arg envPrefix "$BT_ENV_PREFIX" --argjson sinceHours "$BT_SINCE_HOURS" --arg commitSha "$BT_COMMIT_SHA" --argjson pid "$pid" \
      '{runId:$runId,status:"failed",phase:"failed",pid:$pid,commitSha:(if $commitSha=="" then null else $commitSha end),envPrefix:$envPrefix,bootId:"",sinceHours:$sinceHours,startedAt:$startedAt,updatedAt:$now,errorCode:"launch_failed",message:"detached backtest process exited immediately"}' \
      > "$tmp_fail" && mv "$tmp_fail" "$RUN_DIR/status.json"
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
manifest_file="/dev/null"
if [ -f "$RUN_DIR/manifest.json" ] && jq -e . "$RUN_DIR/manifest.json" >/dev/null 2>&1; then
  manifest_file="$RUN_DIR/manifest.json"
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
detail_bytes=0
if [ -f "$RUN_DIR/catalog-detail.json.gz" ] && [ ! -L "$RUN_DIR/catalog-detail.json.gz" ]; then
  detail_bytes="$(wc -c < "$RUN_DIR/catalog-detail.json.gz" 2>/dev/null | tr -d '[:space:]' || echo 0)"
  [[ "$detail_bytes" =~ ^[0-9]+$ ]] || detail_bytes=0
fi
fills_bytes=0
if [ -f "$RUN_DIR/catalog-fills.json.gz" ] && [ ! -L "$RUN_DIR/catalog-fills.json.gz" ]; then
  fills_bytes="$(wc -c < "$RUN_DIR/catalog-fills.json.gz" 2>/dev/null | tr -d '[:space:]' || echo 0)"
  [[ "$fills_bytes" =~ ^[0-9]+$ ]] || fills_bytes=0
fi
live_replay_bytes=0
if [ -f "$RUN_DIR/live-replay-records.jsonl.gz" ] && [ ! -L "$RUN_DIR/live-replay-records.jsonl.gz" ]; then
  live_replay_bytes="$(wc -c < "$RUN_DIR/live-replay-records.jsonl.gz" 2>/dev/null | tr -d '[:space:]' || echo 0)"
  [[ "$live_replay_bytes" =~ ^[0-9]+$ ]] || live_replay_bytes=0
fi
log_tail=""
[ -f "$RUN_DIR/stdout.log" ] && log_tail="$(tail -c 8192 "$RUN_DIR/stdout.log" | LC_ALL=C tr -cd '\\011\\012\\015\\040-\\176' || true)"
jq -nc \
  --argjson alive "$alive" \
  --slurpfile status "$status_file" \
  --slurpfile summary "$summary_file" \
  --slurpfile manifest "$manifest_file" \
  --argjson detailBytes "$detail_bytes" \
  --argjson fillsBytes "$fills_bytes" \
  --argjson liveReplayBytes "$live_replay_bytes" \
  --arg logTail "$log_tail" \
  '{outcome:"found",alive:$alive,status:($status[0] // null),summary:($summary[0] // null),manifest:($manifest[0] // null),detailBytes:$detailBytes,fillsBytes:$fillsBytes,liveReplayBytes:$liveReplayBytes,logTail:$logTail}' | sed "s/^/$SENTINEL/"`;

/** Fixed shell template for bounded base64 chunk reads of gzipped catalog detail/fills artifacts. */
export const DETAIL_CHUNK_COMMAND = `set -euo pipefail
SENTINEL="${BACKTEST_DETAIL_SENTINEL}"
python3 -I - "$BT_RUN_ID" "$BT_DETAIL_KIND" "$BT_OFFSET" "$BT_LENGTH" <<'PY' 2>/dev/null | sed "s/^/$SENTINEL/"
import base64, json, os, re, stat, sys
run_id, kind, off_s, len_s = sys.argv[1:5]
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", run_id):
    print(json.dumps({"outcome": "error", "message": "invalid_run_id"}))
    sys.exit(0)
filename = {"markets": "catalog-detail.json.gz", "fills": "catalog-fills.json.gz", "liveReplay": "live-replay-records.jsonl.gz"}.get(kind)
if filename is None or not re.fullmatch(r"[0-9]+", off_s) or not re.fullmatch(r"[1-9][0-9]*", len_s):
    print(json.dumps({"outcome": "error", "message": "invalid_chunk_args"}))
    sys.exit(0)
offset = int(off_s)
length = int(len_s)
if length > 15360:
    print(json.dumps({"outcome": "error", "message": "chunk_too_large"}))
    sys.exit(0)
path = os.path.join("/workspace/.backtest/runs", run_id, filename)
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(path, flags)
except FileNotFoundError:
    print(json.dumps({"outcome": "not_found"}))
    sys.exit(0)
except OSError:
    print(json.dumps({"outcome": "error", "message": "open_failed"}))
    sys.exit(0)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        print(json.dumps({"outcome": "error", "message": "not_regular_file"}))
        sys.exit(0)
    total = int(st.st_size)
    if offset > total:
        print(json.dumps({"outcome": "error", "message": "offset_past_eof"}))
        sys.exit(0)
    os.lseek(fd, offset, os.SEEK_SET)
    chunks = []
    remaining = length
    while remaining > 0:
        buf = os.read(fd, remaining)
        if not buf:
            break
        chunks.append(buf)
        remaining -= len(buf)
    data = b"".join(chunks)
    print(json.dumps({"outcome": "ok", "totalBytes": total, "offset": offset, "b64": base64.b64encode(data).decode("ascii")}))
except OSError:
    print(json.dumps({"outcome": "error", "message": "read_failed"}))
finally:
    os.close(fd)
PY`;

/** Fixed shell template for bounded newest-first run history listing (streams NDJSON to avoid argv overflow). */
export const LIST_COMMAND = `set -euo pipefail
ROOT="/workspace/.backtest/runs"
SENTINEL="${BACKTEST_LIST_SENTINEL}"
if [ ! -d "$ROOT" ]; then
  jq -nc '{outcome:"ok",runs:[]}' | sed "s/^/$SENTINEL/"
  exit 0
fi
count=0
runs_json="$(
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [[ "$name" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || continue
    d="$ROOT/$name"
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    sf="/dev/null"
    [ -f "$d/status.json" ] && jq -e . "$d/status.json" >/dev/null 2>&1 && sf="$d/status.json"
    mf="/dev/null"
    [ -f "$d/manifest.json" ] && jq -e . "$d/manifest.json" >/dev/null 2>&1 && mf="$d/manifest.json"
    jq -nc --arg runId "$name" --slurpfile s "$sf" --slurpfile m "$mf" '
      (if ($s[0] | type) == "object" then $s[0] else {} end) as $st |
      (if ($m[0] | type) == "object" then $m[0] else {} end) as $mn |
      (if ($mn.trial | type) == "object" then $mn.trial else {} end) as $tr |
      {
        runId: $runId,
        status: (if ($st.status == "done" or $st.status == "failed" or $st.status == "stopped" or $st.status == "running") then $st.status else "failed" end),
        phase: ($st.phase // $st.status // "unknown"),
        startedAt: ($st.startedAt // $mn.createdAt // null),
        updatedAt: ($st.updatedAt // null),
        commitSha: ($st.commitSha // $mn.commitSha // null),
        patchSha256: ($mn.patchSha256 // null),
        manifestSha256: ($mn.manifestSha256 // null),
        parentTrialId: ($tr.parentTrialId // null),
        hypothesis: ($tr.hypothesis // null),
        lossTerm: ($tr.lossTerm // null),
        changedComponent: ($tr.changedComponent // null)
      }'
    count=$((count + 1))
    if [ "$count" -ge "$BT_LIMIT" ]; then break; fi
  done < <(ls -1t "$ROOT" 2>/dev/null || true) | jq -sc 'sort_by(.startedAt // "") | reverse'
)"
jq -nc --argjson runs "\${runs_json:-[]}" '{outcome:"ok",runs:$runs}' | sed "s/^/$SENTINEL/"`;

/** Fixed shell template for idempotent run stop: writes terminal stopped state BEFORE signaling TERM/KILL. */
export const STOP_COMMAND = `set -euo pipefail
ROOT="/workspace/.backtest"
LOCK="$ROOT/active.lock"
RUN_DIR="$ROOT/runs/$BT_RUN_ID"
SENTINEL="${BACKTEST_STOP_SENTINEL}"
if [ ! -d "$RUN_DIR" ]; then
  jq -nc '{outcome:"not_found"}' | sed "s/^/$SENTINEL/"
  exit 0
fi
sf="/dev/null"
if [ -f "$RUN_DIR/status.json" ] && jq -e . "$RUN_DIR/status.json" >/dev/null 2>&1; then
  sf="$RUN_DIR/status.json"
fi
cur_status="running"
if [ "$sf" != "/dev/null" ]; then
  cur_status="$(jq -r '.status // "running"' "$sf" 2>/dev/null || echo running)"
fi
if [ "$cur_status" = "done" ] || [ "$cur_status" = "failed" ] || [ "$cur_status" = "stopped" ]; then
  jq -nc --arg runId "$BT_RUN_ID" --arg status "$cur_status" '{outcome:"terminal",runId:$runId,status:$status}' | sed "s/^/$SENTINEL/"
  exit 0
fi

pid=""
if [ "$sf" != "/dev/null" ]; then
  pid="$(jq -r '.pid // empty' "$sf" 2>/dev/null || true)"
fi
if [ -z "$pid" ] && [ -f "$RUN_DIR/pid" ]; then
  pid="$(cat "$RUN_DIR/pid" 2>/dev/null || true)"
fi
drop_uid=""
if [ -f "$RUN_DIR/candidate-drop.uid" ]; then
  drop_uid="$(cat "$RUN_DIR/candidate-drop.uid" 2>/dev/null || true)"
fi

umask 077
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
tmp="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
jq -nc --arg runId "$BT_RUN_ID" --arg now "$now" --slurpfile prev "$sf" '
  (if ($prev[0] | type) == "object" then $prev[0] else {} end) as $p |
  {
    runId: $runId,
    status: "stopped",
    phase: "stopped",
    pid: ($p.pid // null),
    commitSha: ($p.commitSha // null),
    envPrefix: ($p.envPrefix // null),
    bootId: ($p.bootId // null),
    sinceHours: ($p.sinceHours // null),
    startedAt: ($p.startedAt // null),
    updatedAt: $now,
    errorCode: null,
    message: "stopped by operator request"
  }' > "$tmp"
mv "$tmp" "$RUN_DIR/status.json"

owns_lock=0
if [ -d "$LOCK" ] && [ "$(cat "$LOCK/runId" 2>/dev/null || true)" = "$BT_RUN_ID" ]; then
  owns_lock=1
fi
if [ "$owns_lock" -eq 1 ] && [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$pid" -gt 1 ]; then
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.1
  done
  if [ -d "$LOCK" ] && [ "$(cat "$LOCK/runId" 2>/dev/null || true)" = "$BT_RUN_ID" ]; then
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
  fi
fi

# Re-read candidate-drop.uid in case the runner wrote it during the TERM/KILL wait window.
if [ -z "$drop_uid" ] && [ -f "$RUN_DIR/candidate-drop.uid" ]; then
  drop_uid="$(cat "$RUN_DIR/candidate-drop.uid" 2>/dev/null || true)"
fi

if [ -d "$LOCK" ] && [ "$(cat "$LOCK/runId" 2>/dev/null || true)" = "$BT_RUN_ID" ] && [[ "$drop_uid" =~ ^[1-9][0-9]*$ ]]; then
  if command -v pkill >/dev/null 2>&1; then
    pkill -KILL -u "$drop_uid" 2>/dev/null || true
  else
    python3 -I -c '
import os, signal, sys
from pathlib import Path
target = sys.argv[1]
proc = Path("/proc")
if not proc.is_dir(): sys.exit(0)
for entry in proc.iterdir():
    if not entry.name.isdigit(): continue
    try:
        for line in (entry / "status").read_text().splitlines():
            if line.startswith("Uid:"):
                if target in line.split()[1:]:
                    os.kill(int(entry.name), signal.SIGKILL)
                break
    except OSError:
        continue
' "$drop_uid" 2>/dev/null || true
  fi
fi

rm -f "$RUN_DIR/candidate-drop.uid"
rm -rf "$RUN_DIR/work"
if [ -d "$LOCK" ] && [ "$(cat "$LOCK/runId" 2>/dev/null || true)" = "$BT_RUN_ID" ]; then
  rm -rf "$LOCK"
fi
jq -nc --arg runId "$BT_RUN_ID" '{outcome:"stopped",runId:$runId,status:"stopped"}' | sed "s/^/$SENTINEL/"`;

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
				| "idempotency_conflict"
				| "sandbox_request_failed";
			readonly message: string;
			readonly activeRunId?: string | null;
			readonly existingRunId?: string | null;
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

export type BacktestListResult =
	| { readonly ok: true; readonly data: BacktestHistoryResponse }
	| {
			readonly ok: false;
			readonly status: 400 | 502 | 503;
			readonly error:
				| "invalid_request"
				| "sandbox_unavailable"
				| "sandbox_request_failed";
			readonly message: string;
	  };

export type BacktestStopResult =
	| { readonly ok: true; readonly data: BacktestStopResponse }
	| {
			readonly ok: false;
			readonly status: 404 | 502 | 503;
			readonly error:
				| "not_found"
				| "sandbox_unavailable"
				| "sandbox_request_failed";
			readonly message: string;
	  };

export interface BacktestStartCallerMeta {
	readonly hasExplicitEnvPrefix?: boolean;
	readonly hasExplicitBootId?: boolean;
}

export interface BacktestStatusOptions {
	readonly includeMarkets?: boolean;
	readonly includeFills?: boolean;
	readonly includeLiveReplay?: boolean;
}

export interface SandboxBacktestCapability {
	startRun(
		input: BacktestStartInput,
		callerMeta?: BacktestStartCallerMeta,
	): Promise<BacktestStartResult>;
	getRunStatus(
		runId: string,
		options?: BacktestStatusOptions,
	): Promise<BacktestStatusResult>;
	listRuns(limit?: number): Promise<BacktestListResult>;
	stopRun(runId: string): Promise<BacktestStopResult>;
}

export interface BacktestRunRecorder {
	onStart?(params: {
		readonly input: BacktestStartInput;
		readonly response: BacktestStartResponse;
	}): Promise<void>;
	onStatus?(params: { readonly status: BacktestStatusResponse }): Promise<void>;
	onStop?(params: { readonly runId: string }): Promise<void>;
}

export interface SandboxBacktestDeps {
	readonly fetchImpl?: typeof fetch;
	readonly newRunId?: () => string;
	readonly logger?: ReturnType<typeof makeLogger>;
	readonly recorder?: BacktestRunRecorder;
}

type ExecdClientLike = Pick<ExecdSandboxClient, "runCommand">;

function asNullableString(v: unknown): string | null {
	return typeof v === "string" && v.length > 0 ? v : null;
}

function asNullableInt(v: unknown): number | null {
	return typeof v === "number" && Number.isInteger(v) ? v : null;
}

function buildCatalogDevelopmentReadings(
	summary: BacktestSummary | null,
	manifest: BacktestManifest | null,
): BacktestDevelopmentReadingEntry[] | undefined {
	if (
		summary?.replayEngine !== "catalog" ||
		!summary.catalogArms ||
		summary.catalogArms.length < 2 ||
		!manifest?.manifestSha256
	) {
		return undefined;
	}
	const ref = summary.catalogArms[0];
	if (!ref) return undefined;
	const entries: BacktestDevelopmentReadingEntry[] = [];
	for (const chal of summary.catalogArms.slice(1)) {
		const bindingCount = Math.min(ref.settledMarkets, chal.settledMarkets);
		const invalidCounts =
			ref.settledMarkets > ref.totalMarkets ||
			chal.settledMarkets > chal.totalMarkets ||
			ref.totalMarkets !== chal.totalMarkets;
		const coverage =
			!invalidCounts && chal.totalMarkets > 0
				? chal.settledMarkets / chal.totalMarkets
				: 0;
		if (
			invalidCounts ||
			summary.catalogHealth === null ||
			summary.catalogHealth === undefined
		) {
			entries.push({
				spec: chal.spec,
				hash: chal.hash,
				reading: {
					reading: "development",
					verdict: "unavailable",
					refusalReasons: ["missing_lineage"],
					relativeDelta: null,
					absoluteReferenceNet: null,
					absoluteChallengerNet: null,
					challengerStillNegative: null,
					bindingCount,
					coverage,
					countermetrics: null,
					note: invalidCounts
						? "Development replay unavailable (missing_lineage): inconsistent settledMarkets/totalMarkets."
						: "Development replay unavailable (missing_lineage): catalogHealth is absent.",
				},
			});
			continue;
		}
		if (
			ref.settledMarkets === 0 ||
			chal.settledMarkets === 0 ||
			ref.settledNetUsdc === null ||
			chal.settledNetUsdc === null
		) {
			entries.push({
				spec: chal.spec,
				hash: chal.hash,
				reading: {
					reading: "development",
					verdict: "unavailable",
					refusalReasons: ["insufficient_settled_markets"],
					relativeDelta: null,
					absoluteReferenceNet: null,
					absoluteChallengerNet: null,
					challengerStillNegative: null,
					bindingCount,
					coverage,
					countermetrics: null,
					note: "Development replay unavailable (insufficient_settled_markets): missing settled markets or settledNetUsdc.",
				},
			});
			continue;
		}
		const gammaFaults =
			summary.catalogHealth.gammaRefreshOk === false ||
			(summary.catalogHealth.gammaRefreshErrors ?? 0) > 0
				? Math.max(1, summary.catalogHealth.gammaRefreshErrors ?? 0)
				: 0;
		const faults =
			summary.catalogHealth.accountFaults +
			summary.catalogHealth.readErrors +
			summary.catalogHealth.tapeGaps +
			summary.catalogHealth.stateLostEvents +
			gammaFaults;
		const feedGapUnknownEvents = summary.catalogHealth.feedGapUnknownEvents;
		if (
			!Number.isSafeInteger(faults) ||
			faults < 0 ||
			!Number.isSafeInteger(feedGapUnknownEvents) ||
			feedGapUnknownEvents < 0
		) {
			entries.push({
				spec: chal.spec,
				hash: chal.hash,
				reading: {
					reading: "development",
					verdict: "unavailable",
					refusalReasons: ["missing_lineage"],
					relativeDelta: null,
					absoluteReferenceNet: null,
					absoluteChallengerNet: null,
					challengerStillNegative: null,
					bindingCount,
					coverage,
					countermetrics: null,
					note: "Development replay unavailable (missing_lineage): fault counter overflow.",
				},
			});
			continue;
		}
		const evaluated = evaluateDevelopmentReading({
			mode: "development",
			referenceManifestSha256: manifest.manifestSha256,
			challengerManifestSha256: manifest.manifestSha256,
			faults,
			coverage,
			bindingCount,
			referenceNet: ref.settledNetUsdc,
			challengerNet: chal.settledNetUsdc,
			countermetrics: {
				pairCost: null,
				unmatchedExposure: null,
				settledNet: chal.settledNetUsdc,
			},
		});
		const feedGapWarning =
			feedGapUnknownEvents > 0
				? ` Warning: observed ${feedGapUnknownEvents} non-fatal live-WS feed_gap_unknown reconnect event(s); best-effort cancels attempted and placements skipped while gap-unknown.`
				: "";
		entries.push({
			spec: chal.spec,
			hash: chal.hash,
			reading: {
				...evaluated,
				refusalReasons: [...evaluated.refusalReasons],
				note: `${evaluated.note}${feedGapWarning}`,
			},
		});
	}
	return entries;
}

async function fetchGzipBytesArtifact(
	client: ExecdClientLike,
	runId: string,
	kind: "markets" | "fills" | "liveReplay",
	expectedBytes: number,
	maxCompressedBytes: number,
	maxDecompressedBytes: number,
	deadlineMs: number,
): Promise<Buffer> {
	if (
		!Number.isInteger(expectedBytes) ||
		expectedBytes <= 0 ||
		expectedBytes > maxCompressedBytes
	) {
		throw new Error(`artifact_${kind}_size_exceeded`);
	}
	const maxChunks = Math.ceil(expectedBytes / DETAIL_CHUNK_BYTES) + 1;
	const parts: Buffer[] = [];
	let offset = 0;
	for (let i = 0; i < maxChunks && offset < expectedBytes; i += 1) {
		if (Date.now() >= deadlineMs) {
			throw new Error(`artifact_${kind}_deadline_exceeded`);
		}
		const reqLen = Math.min(DETAIL_CHUNK_BYTES, expectedBytes - offset);
		const chunkRes = await client.runCommand({
			command: DETAIL_CHUNK_COMMAND,
			timeoutMs: DETAIL_CHUNK_TIMEOUT_MS,
			envs: {
				BT_RUN_ID: runId,
				BT_DETAIL_KIND: kind,
				BT_OFFSET: String(offset),
				BT_LENGTH: String(reqLen),
			},
		});
		const frameRaw = extractSentinelJson(
			chunkRes.output,
			BACKTEST_DETAIL_SENTINEL,
		);
		const parsed = DetailChunkFrameSchema.safeParse(frameRaw);
		if (!parsed.success || parsed.data.outcome !== "ok") {
			throw new Error(`artifact_${kind}_chunk_failed`);
		}
		if (
			parsed.data.totalBytes !== expectedBytes ||
			parsed.data.offset !== offset
		) {
			throw new Error(`artifact_${kind}_offset_mismatch`);
		}
		const b64 = parsed.data.b64;
		if (b64.length % 4 !== 0 || !STRICT_BASE64_RE.test(b64)) {
			throw new Error(`artifact_${kind}_invalid_base64`);
		}
		const decoded = Buffer.from(b64, "base64");
		if (decoded.length === 0 || offset + decoded.length > expectedBytes) {
			throw new Error(`artifact_${kind}_chunk_length_invalid`);
		}
		parts.push(decoded);
		offset += decoded.length;
	}
	if (offset !== expectedBytes) {
		throw new Error(`artifact_${kind}_truncated`);
	}
	const compressed = Buffer.concat(parts, expectedBytes);
	return gunzipSync(compressed, {
		maxOutputLength: maxDecompressedBytes,
	});
}

async function fetchGzipJsonArtifact(
	client: ExecdClientLike,
	runId: string,
	kind: "markets" | "fills",
	expectedBytes: number,
	maxCompressedBytes: number,
	maxDecompressedBytes: number,
	deadlineMs: number,
): Promise<unknown> {
	const raw = await fetchGzipBytesArtifact(
		client,
		runId,
		kind,
		expectedBytes,
		maxCompressedBytes,
		maxDecompressedBytes,
		deadlineMs,
	);
	return JSON.parse(raw.toString("utf8")) as unknown;
}

async function cleanupStagedLiveOrders(
	client: ExecdClientLike,
	runId: string,
): Promise<void> {
	try {
		await client.runCommand({
			command: CLEANUP_STAGED_LIVE_ORDERS_COMMAND,
			timeoutMs: LIVE_ORDERS_STAGE_TIMEOUT_MS,
			envs: { BT_RUN_ID: runId },
		});
	} catch {
		// Best-effort rollback; stale part files are also swept under active.lock.
	}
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
	const recorder = deps.recorder;

	function recordSafe(
		runId: string,
		op: () => Promise<void> | undefined,
	): void {
		if (!recorder) return;
		let pending: Promise<void> | undefined;
		try {
			pending = op();
		} catch (err) {
			const code =
				err && typeof err === "object" && "code" in err
					? String((err as { code?: unknown }).code ?? "persist_error").slice(
							0,
							64,
						)
					: err instanceof Error
						? err.name
						: "persist_error";
			logger.warn(
				{
					event: EVENT_NAMES.POLY_BACKTEST_PERSIST_FAILED,
					runId,
					error_code: code,
				},
				EVENT_NAMES.POLY_BACKTEST_PERSIST_FAILED,
			);
			return;
		}
		if (!pending) return;
		pending.catch((err) => {
			const code =
				err && typeof err === "object" && "code" in err
					? String((err as { code?: unknown }).code ?? "persist_error").slice(
							0,
							64,
						)
					: err instanceof Error
						? err.name
						: "persist_error";
			logger.warn(
				{
					event: EVENT_NAMES.POLY_BACKTEST_PERSIST_FAILED,
					runId,
					error_code: code,
				},
				EVENT_NAMES.POLY_BACKTEST_PERSIST_FAILED,
			);
		});
	}

	// In-process launch mutex so two simultaneous POSTs cannot race before active.lock exists.
	let launchInFlight = false;

	return {
		async startRun(
			input: BacktestStartInput,
			callerMeta?: BacktestStartCallerMeta,
		): Promise<BacktestStartResult> {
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
			let stagedLiveOrders = false;
			try {
				const { candidatePatch, liveOrdersReplay, ...requestFields } = input;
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
				let liveOrdersMeta: BacktestLiveOrdersManifestMeta | null = null;
				let liveOrdersB64ToStage: string | null = null;
				if (liveOrdersReplay !== undefined) {
					const check = validateLiveOrdersGzipB64(
						liveOrdersReplay.liveOrdersGzipB64,
					);
					if (!check.ok) {
						return {
							ok: false,
							status: 400,
							error: check.error,
							message: check.message,
						};
					}
					liveOrdersMeta = {
						liveOrdersSha256: check.sha256,
						liveOrdersBytes: check.compressedBytes,
						liveOrdersLineCount: check.lineCount,
						replayBalanceUsdc: liveOrdersReplay.replayBalanceUsdc,
						dualBounds: liveOrdersReplay.dualBounds,
						latencyProfiles: liveOrdersReplay.latencyProfiles.map((p) => ({
							...p,
						})),
					};
					liveOrdersB64ToStage = liveOrdersReplay.liveOrdersGzipB64;
				}
				const requestDigest = computeRequestDigest(
					input,
					patchSha256,
					liveOrdersMeta,
				);
				const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
				const manifest = buildBacktestManifest({
					runId,
					createdAt,
					input,
					patchSha256,
					patchedFiles,
					requestDigest,
					liveOrdersMeta,
				});
				const idempotencyKeyHash = input.trial?.idempotencyKey
					? computeIdempotencyKeyHash(input.trial.idempotencyKey)
					: "";
				const requestPayload = {
					runId,
					...requestFields,
					replayEngine: input.replayEngine,
					...(input.datasetId !== undefined
						? {
								split: input.split ?? "dev",
								confirmLockbox: input.confirmLockbox === true,
								hasExplicitEnvPrefix: callerMeta?.hasExplicitEnvPrefix === true,
								hasExplicitBootId: callerMeta?.hasExplicitBootId === true,
							}
						: {}),
					...(liveOrdersMeta !== null
						? {
								liveOrdersReplay: {
									liveOrdersFile: "live-orders.jsonl.gz",
									...liveOrdersMeta,
								},
							}
						: {}),
					patchSha256,
					patchedFiles,
					requestDigest,
					manifestSha256: manifest.manifestSha256,
				};
				if (liveOrdersB64ToStage !== null) {
					const stageDeadlineMs = Date.now() + LIVE_ORDERS_STAGE_DEADLINE_MS;
					const totalLen = liveOrdersB64ToStage.length;
					let idx = 0;
					for (
						let offset = 0;
						offset < totalLen;
						offset += LIVE_ORDERS_STAGE_CHUNK_CHARS
					) {
						if (Date.now() >= stageDeadlineMs) {
							await cleanupStagedLiveOrders(client, runId);
							return {
								ok: false,
								status: 502,
								error: "sandbox_request_failed",
								message: "live-orders staging exceeded 60s deadline",
							};
						}
						const chunk = liveOrdersB64ToStage.slice(
							offset,
							offset + LIVE_ORDERS_STAGE_CHUNK_CHARS,
						);
						stagedLiveOrders = true;
						const stageRes = await client.runCommand({
							command: STAGE_LIVE_ORDERS_CHUNK_COMMAND,
							timeoutMs: LIVE_ORDERS_STAGE_TIMEOUT_MS,
							envs: {
								BT_RUN_ID: runId,
								BT_CHUNK_INDEX: String(idx),
								BT_CHUNK_B64: chunk,
							},
						});
						if (stageRes.exitCode !== 0) {
							await cleanupStagedLiveOrders(client, runId);
							stagedLiveOrders = false;
							return {
								ok: false,
								status: 502,
								error: "sandbox_request_failed",
								message: `live-orders staging chunk ${idx} failed (exit ${stageRes.exitCode})`,
							};
						}
						idx += 1;
					}
				}
				const requestB64 = Buffer.from(
					JSON.stringify(requestPayload),
					"utf8",
				).toString("base64");
				const manifestB64 = Buffer.from(
					JSON.stringify(manifest),
					"utf8",
				).toString("base64");
				const result = await client.runCommand({
					command: LAUNCH_COMMAND,
					timeoutMs: LAUNCH_TIMEOUT_MS,
					envs: {
						BT_RUN_ID: runId,
						BT_REQUEST_B64: requestB64,
						BT_MANIFEST_B64: manifestB64,
						BT_PATCH_B64: patchB64,
						BT_IDEM_HASH: idempotencyKeyHash,
						BT_REQ_DIGEST: requestDigest,
						BT_PATCH_SHA256: patchSha256 ?? "",
						BT_MANIFEST_SHA256: manifest.manifestSha256,
						BT_COMMIT_SHA: input.commitSha ?? "",
						BT_ENV_PREFIX: input.envPrefix,
						BT_SINCE_HOURS: String(input.sinceHours),
						BT_LIVE_ORDERS_SHA256: liveOrdersMeta?.liveOrdersSha256 ?? "",
					},
				});
				const frameRaw = extractSentinelJson(
					result.output,
					BACKTEST_LAUNCH_SENTINEL,
				);
				const parsed = LaunchFrameSchema.safeParse(frameRaw);
				if (!parsed.success) {
					if (stagedLiveOrders) {
						await cleanupStagedLiveOrders(client, runId);
						stagedLiveOrders = false;
					}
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
				if (frame.outcome === "live_orders_sha256_mismatch") {
					stagedLiveOrders = false;
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: frame.message ?? "staged live-orders sha256 mismatch",
					};
				}
				if (frame.outcome === "idempotency_conflict") {
					stagedLiveOrders = false;
					return {
						ok: false,
						status: 409,
						error: "idempotency_conflict",
						existingRunId: frame.existingRunId,
						message:
							"idempotencyKey already used with different request inputs",
					};
				}
				if (frame.outcome === "deduplicated") {
					return {
						ok: true,
						data: {
							runId: frame.runId,
							status: frame.status,
							phase: frame.phase,
							startedAt: frame.startedAt,
							envPrefix: frame.envPrefix,
							sinceHours: frame.sinceHours,
							commitSha: frame.commitSha,
							patchSha256: frame.patchSha256,
							manifestSha256: frame.manifestSha256,
							deduplicated: true,
						},
					};
				}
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
					if (stagedLiveOrders) {
						await cleanupStagedLiveOrders(client, runId);
						stagedLiveOrders = false;
					}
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
						cycleMs: input.cycleMs,
						replayEngine: input.replayEngine,
						...(input.bootContinuityMode === "stitched"
							? { bootContinuityMode: input.bootContinuityMode }
							: {}),
						skipParity: input.skipParity,
						forceParity: input.forceParity,
						commitSha: input.commitSha ?? null,
						patchSha256,
						manifestSha256: manifest.manifestSha256,
						patchedFilesCount: patchedFiles.length,
					},
					EVENT_NAMES.POLY_BACKTEST_STARTED,
				);
				const startResponse: BacktestStartResponse = {
					runId: frame.runId,
					status: "running",
					phase: "bootstrapping",
					startedAt: frame.startedAt,
					envPrefix: input.envPrefix,
					sinceHours: input.sinceHours,
					commitSha: input.commitSha ?? null,
					patchSha256,
					manifestSha256: manifest.manifestSha256,
					deduplicated: false,
				};
				stagedLiveOrders = false;
				if (liveOrdersMeta === null) {
					recordSafe(frame.runId, () =>
						recorder?.onStart?.({ input, response: startResponse }),
					);
				}
				return {
					ok: true,
					data: startResponse,
				};
			} catch (err) {
				if (stagedLiveOrders) {
					await cleanupStagedLiveOrders(client, runId);
				}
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

		async getRunStatus(
			runId: string,
			options?: BacktestStatusOptions,
		): Promise<BacktestStatusResult> {
			const includeMarkets = options?.includeMarkets ?? true;
			const includeFills = options?.includeFills ?? false;
			const includeLiveReplay = options?.includeLiveReplay ?? false;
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
				let summary: BacktestSummary | null = summaryParsed?.success
					? summaryParsed.data
					: null;
				const manifestParsed = parsed.data.manifest
					? BacktestManifestSchema.safeParse(parsed.data.manifest)
					: null;
				const manifest = manifestParsed?.success ? manifestParsed.data : null;

				let status: "running" | "done" | "failed" | "stopped" =
					rawStatus.status === "done"
						? "done"
						: rawStatus.status === "failed"
							? "failed"
							: rawStatus.status === "stopped"
								? "stopped"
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

				const detailBytes = parsed.data.detailBytes ?? 0;
				const fillsBytes = parsed.data.fillsBytes ?? 0;
				const liveReplayBytes = parsed.data.liveReplayBytes ?? 0;
				const isLiveOrdersReplay =
					summary?.liveOrderReplay !== undefined ||
					manifest?.liveOrdersReplay !== undefined;
				let liveReplayRecordsStatus:
					| "included"
					| "omitted"
					| "unavailable"
					| undefined;
				let liveReplayRecords: Record<string, unknown>[] | undefined;
				if (status === "done" && isLiveOrdersReplay && liveReplayBytes > 0) {
					if (!includeLiveReplay) {
						liveReplayRecordsStatus = "omitted";
					} else {
						try {
							const rawBuf = await fetchGzipBytesArtifact(
								client,
								runId,
								"liveReplay",
								liveReplayBytes,
								MAX_LIVE_REPLAY_COMPRESSED_BYTES,
								LIVE_ORDERS_MAX_DECOMPRESSED_BYTES,
								Date.now() + DETAIL_FETCH_DEADLINE_MS,
							);
							const lines = rawBuf.toString("utf8").split(/\r?\n/);
							const parsedRecords: Record<string, unknown>[] = [];
							for (const line of lines) {
								const t = line.trim();
								if (!t) continue;
								if (parsedRecords.length >= LIVE_ORDERS_MAX_LINES) {
									throw new Error("artifact_liveReplay_too_many_lines");
								}
								const obj = JSON.parse(t) as unknown;
								if (
									typeof obj !== "object" ||
									obj === null ||
									Array.isArray(obj)
								) {
									throw new Error("artifact_liveReplay_invalid_row");
								}
								parsedRecords.push(obj as Record<string, unknown>);
							}
							liveReplayRecords = parsedRecords;
							liveReplayRecordsStatus = "included";
						} catch (err) {
							liveReplayRecordsStatus = "unavailable";
							logger.warn(
								{
									runId,
									artifact: "liveReplay",
									error_code:
										err instanceof Error ? err.message.slice(0, 64) : "error",
								},
								"failed to load live-replay records artifact; returning summary",
							);
						}
					}
				}
				if (
					status === "done" &&
					summary?.replayEngine === "catalog" &&
					summary.catalogArms &&
					summary.catalogArms.length > 0 &&
					(detailBytes > 0 || fillsBytes > 0)
				) {
					const fetchDeadlineMs = Date.now() + DETAIL_FETCH_DEADLINE_MS;
					let arms = summary.catalogArms.map((a) => ({ ...a }));
					let catalogDetailStatus:
						| "included"
						| "omitted"
						| "unavailable"
						| undefined;
					let catalogFillsStatus:
						| "included"
						| "omitted"
						| "unavailable"
						| undefined;

					if (detailBytes > 0) {
						if (!includeMarkets) {
							catalogDetailStatus = "omitted";
						} else {
							try {
								const rawDetail = await fetchGzipJsonArtifact(
									client,
									runId,
									"markets",
									detailBytes,
									MAX_DETAIL_COMPRESSED_BYTES,
									MAX_DETAIL_DECOMPRESSED_BYTES,
									fetchDeadlineMs,
								);
								const detailParsed =
									BacktestCatalogDetailPayloadSchema.safeParse(rawDetail);
								if (
									!detailParsed.success ||
									detailParsed.data.arms.length !== arms.length
								) {
									throw new Error("artifact_markets_schema_mismatch");
								}
								for (let i = 0; i < arms.length; i += 1) {
									const dArm = detailParsed.data.arms[i];
									const sArm = arms[i];
									if (
										!dArm ||
										!sArm ||
										dArm.spec !== sArm.spec ||
										dArm.hash !== sArm.hash
									) {
										throw new Error("artifact_markets_arm_mismatch");
									}
									arms[i] = {
										...sArm,
										eventNets: dArm.eventNets,
										markets: dArm.markets,
									};
								}
								catalogDetailStatus = "included";
							} catch (err) {
								catalogDetailStatus = "unavailable";
								logger.warn(
									{
										runId,
										artifact: "markets",
										error_code:
											err instanceof Error ? err.message.slice(0, 64) : "error",
									},
									"failed to load catalog detail artifact; returning scalar summary",
								);
							}
						}
					}

					if (fillsBytes > 0) {
						if (!includeFills) {
							catalogFillsStatus = "omitted";
						} else {
							try {
								const rawFills = await fetchGzipJsonArtifact(
									client,
									runId,
									"fills",
									fillsBytes,
									MAX_FILLS_COMPRESSED_BYTES,
									MAX_FILLS_DECOMPRESSED_BYTES,
									fetchDeadlineMs,
								);
								const fillsParsed =
									BacktestCatalogFillsPayloadSchema.safeParse(rawFills);
								if (
									!fillsParsed.success ||
									fillsParsed.data.arms.length !== arms.length
								) {
									throw new Error("artifact_fills_schema_mismatch");
								}
								const nextArms = arms.map((a) => ({ ...a }));
								for (let i = 0; i < nextArms.length; i += 1) {
									const fArm = fillsParsed.data.arms[i];
									const sArm = nextArms[i];
									if (
										!fArm ||
										!sArm ||
										fArm.spec !== sArm.spec ||
										fArm.hash !== sArm.hash
									) {
										throw new Error("artifact_fills_arm_mismatch");
									}
									nextArms[i] = {
										...sArm,
										fills: fArm.fills,
									};
								}
								arms = nextArms;
								catalogFillsStatus = "included";
							} catch (err) {
								catalogFillsStatus = "unavailable";
								logger.warn(
									{
										runId,
										artifact: "fills",
										error_code:
											err instanceof Error ? err.message.slice(0, 64) : "error",
									},
									"failed to load catalog fills artifact; returning scalar summary",
								);
							}
						}
					}

					summary = {
						...summary,
						catalogArms: arms,
						...(catalogDetailStatus !== undefined
							? { catalogDetailStatus }
							: {}),
						...(catalogFillsStatus !== undefined ? { catalogFillsStatus } : {}),
					};
				}

				const developmentReadings = buildCatalogDevelopmentReadings(
					summary,
					manifest,
				);

				const statusData: BacktestStatusResponse = {
					runId,
					status,
					phase: asNullableString(rawStatus.phase) ?? status,
					commitSha:
						asNullableString(rawStatus.commitSha) ??
						summary?.commitSha ??
						manifest?.commitSha ??
						null,
					envPrefix:
						asNullableString(rawStatus.envPrefix) ??
						summary?.envPrefix ??
						manifest?.envPrefix ??
						null,
					bootId:
						asNullableString(rawStatus.bootId) ??
						summary?.bootId ??
						manifest?.bootId ??
						null,
					sinceHours:
						asNullableInt(rawStatus.sinceHours) ??
						summary?.sinceHours ??
						manifest?.sinceHours ??
						null,
					startedAt:
						asNullableString(rawStatus.startedAt) ??
						summary?.startedAt ??
						manifest?.createdAt ??
						null,
					updatedAt: asNullableString(rawStatus.updatedAt),
					errorCode,
					message: message ? scrubBacktestOutput(message, 512) : null,
					summary,
					manifest,
					...(developmentReadings !== undefined ? { developmentReadings } : {}),
					...(liveReplayRecordsStatus !== undefined
						? { liveReplayRecordsStatus }
						: {}),
					...(liveReplayRecords !== undefined ? { liveReplayRecords } : {}),
					logTail: parsed.data.logTail
						? scrubBacktestOutput(parsed.data.logTail)
						: null,
					note: isLiveOrdersReplay ? LIVE_ORDERS_REPLAY_NOTE : BACKTEST_NOTE,
				};
				if (status !== "running" && !isLiveOrdersReplay) {
					recordSafe(runId, () => recorder?.onStatus?.({ status: statusData }));
				}
				return {
					ok: true,
					data: statusData,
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

		async listRuns(limit = 20): Promise<BacktestListResult> {
			if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
				return {
					ok: false,
					status: 400,
					error: "invalid_request",
					message: "limit must be an integer between 1 and 50",
				};
			}
			try {
				const result = await client.runCommand({
					command: LIST_COMMAND,
					timeoutMs: LIST_TIMEOUT_MS,
					envs: { BT_LIMIT: String(limit) },
				});
				const frameRaw = extractSentinelJson(
					result.output,
					BACKTEST_LIST_SENTINEL,
				);
				const parsed = ListFrameSchema.safeParse(frameRaw);
				if (!parsed.success) {
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable list response (exit ${result.exitCode})`,
					};
				}
				const runs = parsed.data.runs
					.map((entry) => BacktestHistoryItemSchema.safeParse(entry))
					.filter((item) => item.success)
					.map((item) => item.data);
				return { ok: true, data: { runs } };
			} catch (err) {
				return {
					ok: false,
					status: 502,
					error: "sandbox_request_failed",
					message:
						err instanceof SandboxRequestError
							? scrubBacktestOutput(err.message, 256)
							: "failed to list sandbox backtest runs",
				};
			}
		},

		async stopRun(runId: string): Promise<BacktestStopResult> {
			try {
				const result = await client.runCommand({
					command: STOP_COMMAND,
					timeoutMs: STOP_TIMEOUT_MS,
					envs: { BT_RUN_ID: runId },
				});
				const frameRaw = extractSentinelJson(
					result.output,
					BACKTEST_STOP_SENTINEL,
				);
				const parsed = StopFrameSchema.safeParse(frameRaw);
				if (!parsed.success) {
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable stop response (exit ${result.exitCode})`,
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
				if (parsed.data.outcome === "terminal") {
					return {
						ok: true,
						data: {
							runId: parsed.data.runId,
							status: parsed.data.status,
							stopped: false,
						},
					};
				}
				const stoppedRunId = parsed.data.runId;
				recordSafe(stoppedRunId, () =>
					recorder?.onStop?.({ runId: stoppedRunId }),
				);
				return {
					ok: true,
					data: {
						runId: stoppedRunId,
						status: "stopped",
						stopped: true,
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
							: "failed to stop sandbox backtest run",
				};
			}
		},
	};
}
