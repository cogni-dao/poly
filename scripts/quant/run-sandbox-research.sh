#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
#
# Hosted zero-CI TS/ESM research runner for the poly-sandbox workload (task.1791071425).
#
# Runs in one of 2 isolated concurrent slots under /workspace/.research/ — completely
# separate from /workspace/.backtest/ (active.lock and tape caches).
# Enforces secret scrubbing (env -i), static esbuild allowlist bundling, fail-closed
# Node 22 --permission isolation check, verify-clean-dirs, repeated --allow-fs-read
# flags, and cgroup working-set RAM watchdog (80% soft 2-poll yield, 90% hard kill).
#
# Usage: bash scripts/quant/run-sandbox-research.sh <request.json>

set -euo pipefail
umask 077

REQUEST_FILE="${1:-}"
if [ -z "$REQUEST_FILE" ] || [ ! -f "$REQUEST_FILE" ]; then
  echo "usage: run-sandbox-research.sh <request.json>" >&2
  exit 1
fi

# Never let bundling, npm/pnpm, or research scripts observe host credentials.
unset SANDBOX_EXECD_TOKEN EXECD_ACCESS_TOKEN NODE_AI_OPERATOR_KEY GH_TOKEN GITHUB_TOKEN \
  COGNI_NODE_API_KEY DATABASE_URL POLY_TAPE_S3_ENDPOINT POLY_TAPE_S3_BUCKET \
  POLY_TAPE_S3_READ_KEY_ID POLY_TAPE_S3_READ_SECRET POLY_TAPE_S3_WRITE_KEY_ID \
  POLY_TAPE_S3_WRITE_SECRET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN || true

RESEARCH_ROOT="${RESEARCH_ROOT:-/workspace/.research}"
CACHE_DIR="${RESEARCH_CACHE_DIR:-${RESEARCH_ROOT}/cache}"
RUNS_DIR="${RESEARCH_ROOT}/runs"
SLOTS_DIR="${RESEARCH_ROOT}/slots"
RUN_DIR="$(cd "$(dirname "$REQUEST_FILE")" && pwd)"
WORK_DIR="${RUN_DIR}/work"
REPO_DIR="${WORK_DIR}/repo"
BUNDLE_DIR="${WORK_DIR}/bundle"
OUT_DIR="${WORK_DIR}/out"
STATUS_FILE="${RUN_DIR}/status.json"
SUMMARY_FILE="${RUN_DIR}/summary.json"
STDOUT_LOG="${RUN_DIR}/script.stdout.log"
STDERR_LOG="${RUN_DIR}/script.stderr.log"
SAFE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
MAX_RETAINED_RUNS=20
MAX_RESULT_BYTES=262144
WATCHDOG_POLL_S="${RESEARCH_WATCHDOG_POLL_S:-2}"
CONTAINER_YIELD_PCT="${RESEARCH_CONTAINER_YIELD_PCT:-80}"
CONTAINER_HARD_PCT="${RESEARCH_CONTAINER_HARD_PCT:-90}"
CONTAINER_SOFT_STREAK_REQUIRED="${RESEARCH_CONTAINER_SOFT_STREAK:-2}"
RESEARCH_PROC_ROOT="${RESEARCH_PROC_ROOT:-/proc}"
RESEARCH_CGROUP_V2_DIR="${RESEARCH_CGROUP_V2_DIR:-/sys/fs/cgroup}"
RESEARCH_CGROUP_V1_DIR="${RESEARCH_CGROUP_V1_DIR:-/sys/fs/cgroup/memory}"
if ! [[ "$CONTAINER_YIELD_PCT" =~ ^[1-9][0-9]*$ ]] || [ "$CONTAINER_YIELD_PCT" -gt 100 ]; then
  CONTAINER_YIELD_PCT=80
fi
if ! [[ "$CONTAINER_HARD_PCT" =~ ^[1-9][0-9]*$ ]] || [ "$CONTAINER_HARD_PCT" -gt 100 ]; then
  CONTAINER_HARD_PCT=90
fi
if [ "$CONTAINER_HARD_PCT" -lt "$CONTAINER_YIELD_PCT" ]; then
  CONTAINER_HARD_PCT="$CONTAINER_YIELD_PCT"
fi
if ! [[ "$CONTAINER_SOFT_STREAK_REQUIRED" =~ ^[1-9][0-9]*$ ]]; then
  CONTAINER_SOFT_STREAK_REQUIRED=2
fi

STARTED_EPOCH="$(date +%s)"
RUN_ID="$(jq -r '.runId // empty' "$REQUEST_FILE")"
MODE="$(jq -r '.mode // "repo_script"' "$REQUEST_FILE")"
SCRIPT_PATH="$(jq -r '.scriptPath // empty' "$REQUEST_FILE")"
SCRIPT_SHA256="$(jq -r '.scriptSha256 // empty' "$REQUEST_FILE")"
RESOLVED_SHA="$(jq -r '.resolvedCommitSha // .commitSha // empty' "$REQUEST_FILE")"
LABEL="$(jq -r '.label // empty' "$REQUEST_FILE")"
WORK_ITEM_ID="$(jq -r '.workItemId // empty' "$REQUEST_FILE")"
VERTICAL="$(jq -r '.vertical // empty' "$REQUEST_FILE")"
VERDICT="$(jq -r '.verdict // empty' "$REQUEST_FILE")"
SLOT="$(jq -r '.slot // 1' "$REQUEST_FILE")"
TIMEOUT_S="$(jq -r '.timeoutSeconds // 300' "$REQUEST_FILE")"
HEAP_MB="$(jq -r '.heapMb // 1024' "$REQUEST_FILE")"
STARTED_AT="$(jq -r '.startedAt // empty' "$REQUEST_FILE")"
[ -n "$STARTED_AT" ] || STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
SLOT_LOCK="${SLOTS_DIR}/slot-${SLOT}.lock"
TERMINAL_WRITTEN=0
CHILD_PID=""
PEAK_RSS_MB=0
NODE_LOCK_HELD=0
NODE_LOCK="${CACHE_DIR}/node.lock"

release_node_lock() {
  if [ "$NODE_LOCK_HELD" -eq 1 ]; then
    rm -rf "$NODE_LOCK" 2>/dev/null || true
    NODE_LOCK_HELD=0
  fi
}

kill_pid_tree() {
  local root_pid="$1" sig_name="$2"
  [[ "$root_pid" =~ ^[1-9][0-9]*$ ]] && [ "$root_pid" -gt 1 ] || return 0
  if [ -n "${PY_BIN:-}" ]; then
    "$PY_BIN" -I - "$root_pid" "$sig_name" <<'PY' 2>/dev/null || true
import os, signal, sys
from pathlib import Path
root = int(sys.argv[1])
sig = getattr(signal, f"SIG{sys.argv[2]}", signal.SIGTERM)
children_map = {}
proc = Path("/proc")
if proc.is_dir():
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            stat_txt = (entry / "stat").read_text(encoding="utf-8")
            ppid = int(stat_txt.rsplit(") ", 1)[-1].split()[1])
        except (OSError, ValueError, IndexError):
            continue
        children_map.setdefault(ppid, []).append(pid)
order = []
stack = [root]
seen = set()
while stack:
    p = stack.pop()
    if p in seen or p <= 1:
        continue
    seen.add(p)
    order.append(p)
    stack.extend(children_map.get(p, ()))
for p in reversed(order):
    try:
        os.kill(p, sig)
    except OSError:
        pass
PY
  else
    kill "-${sig_name}" -- "-${root_pid}" 2>/dev/null || kill "-${sig_name}" "$root_pid" 2>/dev/null || true
  fi
}

is_stopped() {
  [ -f "$STATUS_FILE" ] && [ "$(jq -r '.status // empty' "$STATUS_FILE" 2>/dev/null || true)" = "stopped" ]
}

release_slot_if_owner() {
  if [ -n "$RUN_ID" ] && [ -d "$SLOT_LOCK" ] && [ "$(cat "$SLOT_LOCK/runId" 2>/dev/null || true)" = "$RUN_ID" ]; then
    rm -rf "$SLOT_LOCK" 2>/dev/null || true
  fi
}

write_status() {
  local st="$1" ph="$2" err_code="${3:-}" msg="${4:-}" exit_code="${5:-null}" finished="${6:-null}" dur="${7:-null}" res_bytes="${8:-null}" res_truncated="${9:-false}"
  if is_stopped; then
    TERMINAL_WRITTEN=1
    return 0
  fi
  local now
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local tmp
  tmp="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
  jq -nc \
    --arg runId "$RUN_ID" \
    --arg status "$st" \
    --arg phase "$ph" \
    --argjson pid "$$" \
    --argjson slot "$SLOT" \
    --arg mode "$MODE" \
    --arg scriptPath "$SCRIPT_PATH" \
    --arg scriptSha "$SCRIPT_SHA256" \
    --arg commitSha "$RESOLVED_SHA" \
    --arg label "$LABEL" \
    --arg workItemId "$WORK_ITEM_ID" \
    --arg vertical "$VERTICAL" \
    --arg verdict "$VERDICT" \
    --arg startedAt "$STARTED_AT" \
    --arg updatedAt "$now" \
    --arg finishedAt "$finished" \
    --argjson durationSeconds "$dur" \
    --argjson exitCode "$exit_code" \
    --argjson peakRssMb "$PEAK_RSS_MB" \
    --argjson resultBytes "$res_bytes" \
    --argjson resultTruncated "$res_truncated" \
    --arg errorCode "$err_code" \
    --arg message "$msg" \
    '{
      runId: $runId,
      status: $status,
      phase: $phase,
      pid: $pid,
      slot: $slot,
      mode: $mode,
      scriptPath: (if $scriptPath == "" then null else $scriptPath end),
      scriptSha256: (if $scriptSha == "" then null else $scriptSha end),
      commitSha: (if $commitSha == "" then null else $commitSha end),
      label: (if $label == "" then null else $label end),
      workItemId: (if $workItemId == "" then null else $workItemId end),
      vertical: (if $vertical == "" then null else $vertical end),
      verdict: (if $verdict == "" then null else $verdict end),
      startedAt: $startedAt,
      updatedAt: $updatedAt,
      finishedAt: (if $finishedAt == "null" or $finishedAt == "" then null else $finishedAt end),
      durationSeconds: $durationSeconds,
      exitCode: $exitCode,
      peakRssMb: $peakRssMb,
      resultBytes: $resultBytes,
      resultTruncated: $resultTruncated,
      errorCode: (if $errorCode == "" then null else $errorCode end),
      message: (if $message == "" then null else $message end)
    }' > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$STATUS_FILE"
  if [ "$st" != "running" ]; then
    TERMINAL_WRITTEN=1
  fi
}

write_summary() {
  local st="$1" err_code="${2:-}" msg="${3:-}" exit_code="${4:-null}" finished="$5" dur="$6" res_bytes="${7:-null}" res_truncated="${8:-false}"
  local tmp
  tmp="$(mktemp "$RUN_DIR/summary.XXXXXX.tmp")"
  jq -nc \
    --arg runId "$RUN_ID" \
    --arg status "$st" \
    --arg mode "$MODE" \
    --arg scriptPath "$SCRIPT_PATH" \
    --arg scriptSha "$SCRIPT_SHA256" \
    --arg commitSha "$RESOLVED_SHA" \
    --arg label "$LABEL" \
    --arg workItemId "$WORK_ITEM_ID" \
    --arg vertical "$VERTICAL" \
    --arg verdict "$VERDICT" \
    --argjson slot "$SLOT" \
    --arg startedAt "$STARTED_AT" \
    --arg finishedAt "$finished" \
    --argjson durationSeconds "$dur" \
    --argjson exitCode "$exit_code" \
    --argjson peakRssMb "$PEAK_RSS_MB" \
    --argjson resultBytes "$res_bytes" \
    --argjson resultTruncated "$res_truncated" \
    --arg errorCode "$err_code" \
    --arg message "$msg" \
    --slurpfile req "$REQUEST_FILE" \
    '{
      runId: $runId,
      status: $status,
      mode: $mode,
      scriptPath: (if $scriptPath == "" then null else $scriptPath end),
      scriptSha256: (if $scriptSha == "" then null else $scriptSha end),
      commitSha: (if $commitSha == "" then null else $commitSha end),
      args: ($req[0].args // []),
      label: (if $label == "" then null else $label end),
      workItemId: (if $workItemId == "" then null else $workItemId end),
      vertical: (if $vertical == "" then null else $vertical end),
      verdict: (if $verdict == "" then null else $verdict end),
      slot: $slot,
      startedAt: $startedAt,
      finishedAt: $finishedAt,
      durationSeconds: $durationSeconds,
      exitCode: $exitCode,
      peakRssMb: $peakRssMb,
      resultBytes: $resultBytes,
      resultTruncated: $resultTruncated,
      errorCode: (if $errorCode == "" then null else $errorCode end),
      message: (if $message == "" then null else $message end)
    }' > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$SUMMARY_FILE"
}

prune_old_runs() {
  [ -d "$RUNS_DIR" ] || return 0
  local active1="" active2=""
  [ -f "${SLOTS_DIR}/slot-1.lock/runId" ] && active1="$(cat "${SLOTS_DIR}/slot-1.lock/runId" 2>/dev/null || true)"
  [ -f "${SLOTS_DIR}/slot-2.lock/runId" ] && active2="$(cat "${SLOTS_DIR}/slot-2.lock/runId" 2>/dev/null || true)"
  local idx=0
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [[ "$name" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || continue
    idx=$((idx + 1))
    if [ "$idx" -le "$MAX_RETAINED_RUNS" ]; then continue; fi
    if [ "$name" = "$RUN_ID" ] || [ "$name" = "$active1" ] || [ "$name" = "$active2" ]; then continue; fi
    rm -rf "${RUNS_DIR}/${name}" 2>/dev/null || true
  done < <(ls -1t "$RUNS_DIR" 2>/dev/null || true)
}

fail_with() {
  local code="$1" msg="$2" rc="${3:-1}"
  local now dur
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  dur=$(( $(date +%s) - STARTED_EPOCH ))
  [ "$dur" -ge 0 ] || dur=0
  echo "[research] FAILED code=$code msg=$msg" >&2
  write_summary "failed" "$code" "$msg" "null" "$now" "$dur"
  write_status "failed" "failed" "$code" "$msg" "null" "$now" "$dur"
  exit "$rc"
}

cleanup() {
  local rc=$?
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill_pid_tree "$CHILD_PID" TERM
    sleep 0.2
    kill_pid_tree "$CHILD_PID" KILL
  fi
  release_node_lock
  rm -f "${RUN_DIR}/inline-script.ts" 2>/dev/null || true
  rm -rf "$WORK_DIR" 2>/dev/null || true
  if [ "$TERMINAL_WRITTEN" -ne 1 ]; then
    local now dur
    now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    dur=$(( $(date +%s) - STARTED_EPOCH ))
    [ "$dur" -ge 0 ] || dur=0
    if is_stopped; then
      TERMINAL_WRITTEN=1
    else
      write_summary "failed" "unknown_error" "research runner exited unexpectedly (rc=${rc})" "null" "$now" "$dur" || true
      write_status "failed" "failed" "unknown_error" "research runner exited unexpectedly (rc=${rc})" "null" "$now" "$dur" || true
    fi
  fi
  prune_old_runs || true
  release_slot_if_owner
}
trap cleanup EXIT

if [[ ! "$RUN_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  fail_with "invalid_request" "invalid runId" 1
fi
if [ ! -d "$REPO_DIR" ]; then
  fail_with "bootstrap_failed" "archived repo directory missing" 1
fi

PY_BIN="$(command -v python3 || true)"
NODE_BIN="$(command -v node || true)"
PNPM_BIN="$(command -v pnpm || true)"
[ -n "$PY_BIN" ] || fail_with "isolation_unavailable" "python3 not found" 1
[ -n "$NODE_BIN" ] || fail_with "isolation_unavailable" "node not found" 1

write_status "running" "preparing"

# Materialize inline script into the clean archived repo tree and delete staged copy.
ENTRY_REL=""
if [ "$MODE" = "inline_script" ]; then
  INLINE_SRC="${RUN_DIR}/inline-script.ts"
  if [ ! -f "$INLINE_SRC" ] || [ -L "$INLINE_SRC" ]; then
    fail_with "invalid_request" "inline script file missing" 1
  fi
  ENTRY_REL="scripts/quant/__inline_research__.ts"
  mkdir -p "${REPO_DIR}/scripts/quant"
  cp "$INLINE_SRC" "${REPO_DIR}/${ENTRY_REL}"
  chmod 600 "${REPO_DIR}/${ENTRY_REL}"
  rm -f "$INLINE_SRC"
else
  if [ -z "$SCRIPT_PATH" ] || [ ! -f "${REPO_DIR}/${SCRIPT_PATH}" ] || [ -L "${REPO_DIR}/${SCRIPT_PATH}" ]; then
    fail_with "script_not_found" "script not found in repo: ${SCRIPT_PATH}" 1
  fi
  ENTRY_REL="$SCRIPT_PATH"
  SCRIPT_SHA256="$("$PY_BIN" -I -c 'import hashlib,sys; from pathlib import Path; print(hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest())' "${REPO_DIR}/${ENTRY_REL}")"
fi

# Version-keyed Node runtime cache (zod + tsx) so concurrent slots never replace an active cache dir.
mkdir -p "$CACHE_DIR"
ZOD_VER="$(jq -r '.dependencies.zod // "4.1.12"' "$REPO_DIR/app/package.json" | sed 's/^[^0-9]*//')"
TSX_VER="$(jq -r '.devDependencies.tsx // "4.20.6"' "$REPO_DIR/package.json" | sed 's/^[^0-9]*//')"
CACHE_KEY="zod-${ZOD_VER}-tsx-${TSX_VER}-v1"
NODE_CACHE="${CACHE_DIR}/node-${CACHE_KEY}"
NODE_SENTINEL="${NODE_CACHE}/.deps-${CACHE_KEY}"

if [ ! -f "$NODE_SENTINEL" ]; then
  [ -n "$PNPM_BIN" ] || fail_with "node_deps_install_failed" "pnpm not found for node cache bootstrap" 1
  lock_got=0
  for _try in $(seq 1 120); do
    if mkdir "$NODE_LOCK" 2>/dev/null; then
      lock_got=1
      NODE_LOCK_HELD=1
      date +%s > "$NODE_LOCK/ts"
      break
    fi
    now_ep="$(date +%s)"
    lm="$(stat -c %Y "$NODE_LOCK" 2>/dev/null || echo "$now_ep")"
    if [ $((now_ep - lm)) -ge 120 ]; then
      rm -rf "$NODE_LOCK"
      continue
    fi
    sleep 0.5
  done
  [ "$lock_got" -eq 1 ] || fail_with "node_deps_install_failed" "timed out waiting for node.lock" 1
  if [ ! -f "$NODE_SENTINEL" ]; then
    echo "[research] installing zod@${ZOD_VER} tsx@${TSX_VER} into $NODE_CACHE"
    TMP_NODE="${CACHE_DIR}/node-${CACHE_KEY}.tmp.$$"
    rm -rf "$TMP_NODE"
    mkdir -p "$TMP_NODE"
    printf '{"name":"poly-research-deps","private":true}\n' > "$TMP_NODE/package.json"
    if ! HOME="$CACHE_DIR" "$PNPM_BIN" --dir "$TMP_NODE" add --ignore-scripts --save-exact "zod@${ZOD_VER}" "tsx@${TSX_VER}"; then
      rm -rf "$TMP_NODE"
      release_node_lock
      fail_with "node_deps_install_failed" "failed to install zod/tsx into research cache" 1
    fi
    touch "${TMP_NODE}/.deps-${CACHE_KEY}"
    if [ -d "$NODE_CACHE" ] && [ ! -f "$NODE_SENTINEL" ]; then
      mv "$NODE_CACHE" "${CACHE_DIR}/node-${CACHE_KEY}.stale.$$"
    fi
    if [ ! -d "$NODE_CACHE" ]; then
      mv "$TMP_NODE" "$NODE_CACHE"
    else
      rm -rf "$TMP_NODE"
    fi
  fi
  release_node_lock
fi

# Static pre-bundle inside clean env (blocks banned builtins, symlinks, and imports outside scripts/quant or app/src/features).
write_status "running" "bundling"
mkdir -p "$BUNDLE_DIR" "$OUT_DIR"
BUNDLE_ERR="${RUN_DIR}/bundle.stderr.log"
set +e
env -i PATH="$SAFE_PATH" HOME="$WORK_DIR" TMPDIR="$WORK_DIR" \
  "$NODE_BIN" "${REPO_DIR}/scripts/quant/sandbox_bundle_research.mjs" \
  --repo "$REPO_DIR" \
  --node-cache "$NODE_CACHE" \
  --entry "$ENTRY_REL" \
  --out "${BUNDLE_DIR}/research.mjs" \
  >/dev/null 2>"$BUNDLE_ERR"
bundle_rc=$?
set -e
if [ "$bundle_rc" -ne 0 ]; then
  bmsg="$(cat "$BUNDLE_ERR" 2>/dev/null | head -c 380 | tr '\n' ' ' || echo "bundle failed")"
  rm -f "$BUNDLE_ERR"
  if [ "$bundle_rc" -eq 10 ]; then
    fail_with "script_policy_violation" "$bmsg" 1
  fi
  fail_with "bundle_failed" "$bmsg" 1
fi
rm -f "$BUNDLE_ERR"

# Fail-closed secret-isolation probe + symlink verification on allowed --permission dirs.
ISOLATION_JSON="${WORK_DIR}/isolation.json"
ISOLATION_ERR="${WORK_DIR}/isolation.err"
if ! env -i PATH="$SAFE_PATH" "$PY_BIN" -I "${REPO_DIR}/scripts/quant/sandbox_patch_guard.py" \
  check-isolation --exclude-dir "$CACHE_DIR" --allow-node-permission > "$ISOLATION_JSON" 2> "$ISOLATION_ERR"; then
  imsg="$(cat "$ISOLATION_ERR" 2>/dev/null | head -c 300 | tr '\n' ' ' || echo "isolation check failed")"
  fail_with "isolation_unavailable" "$imsg" 1
fi
ISOLATION_MODE="$(jq -r '.mode // ""' "$ISOLATION_JSON")"
case "$ISOLATION_MODE" in
  drop_uid|node_permission|non_root) ;;
  *) fail_with "isolation_unavailable" "unexpected isolation mode: ${ISOLATION_MODE}" 1 ;;
esac
echo "[research] isolation mode=${ISOLATION_MODE} slot=${SLOT} heapMb=${HEAP_MB} timeoutS=${TIMEOUT_S}"

BUNDLE_DIR_REAL="$("$PY_BIN" -I -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$BUNDLE_DIR")"
OUT_DIR_REAL="$("$PY_BIN" -I -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$OUT_DIR")"
if ! env -i PATH="$SAFE_PATH" "$PY_BIN" -I "${REPO_DIR}/scripts/quant/sandbox_patch_guard.py" \
  verify-clean-dirs "$BUNDLE_DIR_REAL" "$OUT_DIR_REAL" >/dev/null 2>"$ISOLATION_ERR"; then
  vmsg="$(cat "$ISOLATION_ERR" 2>/dev/null | head -c 300 | tr '\n' ' ' || echo "verify-clean-dirs failed")"
  fail_with "isolation_unavailable" "$vmsg" 1
fi

# Extract args safely with NUL delimiters (never interpolated through shell).
ARGS=()
while IFS= read -r -d '' arg; do
  ARGS+=("$arg")
done < <("$PY_BIN" -I -c '
import json, sys
from pathlib import Path
req = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
for a in req.get("args") or []:
    sys.stdout.buffer.write(str(a).encode("utf-8") + b"\x00")
' "$REQUEST_FILE")

write_status "running" "executing"
: > "$STDOUT_LOG"
: > "$STDERR_LOG"
chmod 600 "$STDOUT_LOG" "$STDERR_LOG"

# Repeated --allow-fs-read flags required on Node 22 (comma-separated drops access on both).
# Keep cwd=$OUT_DIR_REAL so scripts using process.cwd()/.context/tmp stay inside --allow-fs-write.
set +e
(
  cd "$OUT_DIR_REAL"
  exec setsid nice -n 19 timeout --foreground --signal=TERM --kill-after=10 "${TIMEOUT_S}s" \
    env -i \
    PATH="$SAFE_PATH" \
    HOME="$OUT_DIR_REAL" \
    TMPDIR="$OUT_DIR_REAL" \
    POLY_RESEARCH_OUT_DIR="$OUT_DIR_REAL" \
    POLY_RESEARCH_RESULT_FILE="${OUT_DIR_REAL}/result.json" \
    "$NODE_BIN" \
    "--max-old-space-size=${HEAP_MB}" \
    --permission \
    "--allow-fs-read=${BUNDLE_DIR_REAL}" \
    "--allow-fs-read=${OUT_DIR_REAL}" \
    "--allow-fs-write=${OUT_DIR_REAL}" \
    "${BUNDLE_DIR_REAL}/research.mjs" \
    "${ARGS[@]}"
) > "$STDOUT_LOG" 2> "$STDERR_LOG" &
CHILD_PID=$!
set -e

# --- watchdog helpers start ---
sample_memory_stats() {
  local root_pid="$1"
  "$PY_BIN" -I - "$root_pid" "$RESEARCH_PROC_ROOT" "$RESEARCH_CGROUP_V2_DIR" "$RESEARCH_CGROUP_V1_DIR" <<'PY'
import json, re, sys
from pathlib import Path

root_pid = int(sys.argv[1])
proc_root = Path(sys.argv[2])
cg_v2_dir = Path(sys.argv[3])
cg_v1_dir = Path(sys.argv[4])

children_map = {}
if proc_root.is_dir():
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            stat_txt = (entry / "stat").read_text(encoding="utf-8")
            ppid = int(stat_txt.rsplit(") ", 1)[-1].split()[1])
        except (OSError, ValueError, IndexError):
            continue
        children_map.setdefault(ppid, []).append(pid)

tree = []
stack = [root_pid]
seen = set()
while stack:
    p = stack.pop()
    if p in seen or p <= 0:
        continue
    seen.add(p)
    tree.append(p)
    stack.extend(children_map.get(p, ()))

total_rss_kb = 0
total_hwm_kb = 0
for p in tree:
    try:
        txt = (proc_root / str(p) / "status").read_text(encoding="utf-8")
    except OSError:
        continue
    p_rss = 0
    p_hwm = 0
    for line in txt.splitlines():
        if line.startswith("VmRSS:"):
            parts = line.split()
            if len(parts) >= 2 and re.fullmatch(r"[0-9]+", parts[1]):
                p_rss = int(parts[1])
        elif line.startswith("VmHWM:"):
            parts = line.split()
            if len(parts) >= 2 and re.fullmatch(r"[0-9]+", parts[1]):
                p_hwm = int(parts[1])
    total_rss_kb += p_rss
    total_hwm_kb += max(p_rss, p_hwm)

rss_mb = total_rss_kb // 1024
hwm_mb = max(total_rss_kb, total_hwm_kb) // 1024

ONE_PIB = 1 << 50
UINT_RE = re.compile(r"^[0-9]+$")
MIB = 1024 * 1024

def read_int(path_obj: Path, allow_zero: bool = False):
    try:
        raw = path_obj.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw or raw == "max" or not UINT_RE.fullmatch(raw):
        return None
    v = int(raw)
    if allow_zero:
        return v if 0 <= v < ONE_PIB else None
    return v if 0 < v < ONE_PIB else None

def read_stat(path_obj: Path):
    out = {}
    try:
        txt = path_obj.read_text(encoding="utf-8")
    except OSError:
        return out
    for line in txt.splitlines():
        parts = line.split()
        if len(parts) >= 2 and UINT_RE.fullmatch(parts[1]):
            v = int(parts[1])
            if 0 <= v < ONE_PIB:
                out[parts[0]] = v
    return out

cg_ver = None
lim = read_int(cg_v2_dir / "memory.max", allow_zero=False)
cur = read_int(cg_v2_dir / "memory.current", allow_zero=True)
inactive_file = None
anon = None
if lim is not None and cur is not None:
    cg_ver = "v2"
    st = read_stat(cg_v2_dir / "memory.stat")
    inactive_file = st.get("inactive_file")
    anon = st.get("anon")
else:
    lim = read_int(cg_v1_dir / "memory.limit_in_bytes", allow_zero=False)
    cur = read_int(cg_v1_dir / "memory.usage_in_bytes", allow_zero=True)
    if lim is not None and cur is not None:
        cg_ver = "v1"
        st = read_stat(cg_v1_dir / "memory.stat")
        inactive_file = st["total_inactive_file"] if "total_inactive_file" in st else st.get("inactive_file")
        anon = st["total_rss"] if "total_rss" in st else st.get("rss")

if lim is not None and cur is not None and lim > 0:
    ws = max(0, cur - inactive_file) if inactive_file is not None else cur
    ws_pct = int((ws * 100) // lim)
    raw_pct = int((cur * 100) // lim)
    ws_mb = ws // MIB
    lim_mb = lim // MIB
    anon_mb = (anon // MIB) if anon is not None else None
    inactive_mb = (inactive_file // MIB) if inactive_file is not None else None
else:
    ws_pct = 0
    raw_pct = 0
    ws_mb = None
    lim_mb = None
    anon_mb = None
    inactive_mb = None

print(json.dumps({
    "rssMb": rss_mb,
    "hwmMb": hwm_mb,
    "workingSetPct": ws_pct,
    "rawPct": raw_pct,
    "workingSetMb": ws_mb,
    "limitMb": lim_mb,
    "anonMb": anon_mb,
    "inactiveFileMb": inactive_mb,
    "cgroupVersion": cg_ver,
}))
PY
}

monitor_child_memory() {
  MEMORY_KILLED=0
  KILL_REASON=""
  KILL_DETAIL=""
  SOFT_WS_STREAK=0
  while kill -0 "$CHILD_PID" 2>/dev/null; do
    if is_stopped; then
      kill_pid_tree "$CHILD_PID" TERM
      sleep 0.5
      kill_pid_tree "$CHILD_PID" KILL
      break
    fi
    local stats parsed cur_rss cur_hwm cur_ws_pct cur_raw_pct cur_anon_mb cur_inactive_file_mb
    stats="$(sample_memory_stats "$CHILD_PID" 2>/dev/null || echo '{}')"
    parsed="$(printf '%s' "$stats" | jq -r '"\(.rssMb // 0) \(.hwmMb // 0) \(.workingSetPct // 0) \(.rawPct // 0) \(.anonMb // "na") \(.inactiveFileMb // "na")"' 2>/dev/null || echo "0 0 0 0 na na")"
    IFS=' ' read -r cur_rss cur_hwm cur_ws_pct cur_raw_pct cur_anon_mb cur_inactive_file_mb <<< "$parsed"
    [[ "${cur_rss:-}" =~ ^[0-9]+$ ]] || cur_rss=0
    [[ "${cur_hwm:-}" =~ ^[0-9]+$ ]] || cur_hwm=0
    [[ "${cur_ws_pct:-}" =~ ^[0-9]+$ ]] || cur_ws_pct=0
    [[ "${cur_raw_pct:-}" =~ ^[0-9]+$ ]] || cur_raw_pct=0
    [ -n "${cur_anon_mb:-}" ] || cur_anon_mb="na"
    [ -n "${cur_inactive_file_mb:-}" ] || cur_inactive_file_mb="na"

    if [ "$cur_rss" -gt "$PEAK_RSS_MB" ]; then
      PEAK_RSS_MB="$cur_rss"
    fi
    if [ "$cur_hwm" -gt "$PEAK_RSS_MB" ]; then
      PEAK_RSS_MB="$cur_hwm"
    fi

    if [ "$cur_rss" -gt "$RSS_KILL_MB" ]; then
      KILL_REASON="process_rss_limit"
    elif [ "$cur_ws_pct" -ge "$CONTAINER_HARD_PCT" ]; then
      KILL_REASON="container_working_set_hard"
    elif [ "$cur_ws_pct" -ge "$CONTAINER_YIELD_PCT" ]; then
      SOFT_WS_STREAK=$((SOFT_WS_STREAK + 1))
      if [ "$SOFT_WS_STREAK" -ge "$CONTAINER_SOFT_STREAK_REQUIRED" ]; then
        KILL_REASON="container_working_set_soft"
      else
        echo "[research] watchdog soft working-set warning pid=${CHILD_PID} streak=${SOFT_WS_STREAK}/${CONTAINER_SOFT_STREAK_REQUIRED} workingSetPct=${cur_ws_pct} rawPct=${cur_raw_pct} anonMb=${cur_anon_mb} inactiveFileMb=${cur_inactive_file_mb} rssMb=${cur_rss}" >&2
      fi
    else
      SOFT_WS_STREAK=0
    fi

    if [ -n "$KILL_REASON" ]; then
      MEMORY_KILLED=1
      KILL_DETAIL="killReason=${KILL_REASON} rssMb=${cur_rss} limitMb=${RSS_KILL_MB} workingSetPct=${cur_ws_pct} yieldPct=${CONTAINER_YIELD_PCT} hardPct=${CONTAINER_HARD_PCT} rawPct=${cur_raw_pct} anonMb=${cur_anon_mb} inactiveFileMb=${cur_inactive_file_mb}"
      echo "[research] watchdog killing child pid=${CHILD_PID} ${KILL_DETAIL}" >&2
      kill_pid_tree "$CHILD_PID" TERM
      sleep 0.5
      kill_pid_tree "$CHILD_PID" KILL
      break
    fi
    sleep "$WATCHDOG_POLL_S"
  done
}

format_memory_kill_message() {
  local peak="$1" detail="${2:-}"
  if [ -n "$detail" ]; then
    printf 'research process exceeded memory budget (peak %s MiB; %s)' "$peak" "$detail"
  else
    printf 'research process exceeded memory budget (peak %s MiB)' "$peak"
  fi
}
# --- watchdog helpers end ---

RSS_KILL_MB=$((HEAP_MB + 512))
monitor_child_memory

set +e
wait "$CHILD_PID"
CHILD_RC=$?
set -e
CHILD_PID=""

# Safely inspect candidate-writable result.json with O_NOFOLLOW + S_ISREG + 256 KiB cap.
RESULT_NOTE=""
RESULT_BYTES_JSON="null"
RESULT_TRUNCATED="false"
if [ -e "${OUT_DIR_REAL}/result.json" ] || [ -L "${OUT_DIR_REAL}/result.json" ]; then
  if "$PY_BIN" -I - "${OUT_DIR_REAL}/result.json" "${RUN_DIR}/result.json" "$MAX_RESULT_BYTES" <<'PY'
import json, os, stat, sys
src, dst, max_b = sys.argv[1], sys.argv[2], int(sys.argv[3])
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(src, flags)
except OSError:
    sys.exit(2)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_size > max_b:
        sys.exit(3)
    chunks = []
    rem = max_b + 1
    while rem > 0:
        b = os.read(fd, rem)
        if not b:
            break
        chunks.append(b)
        rem -= len(b)
    raw = b"".join(chunks)
    if len(raw) > max_b:
        sys.exit(3)
    json.loads(raw.decode("utf-8"))
    tmp_dst = f"{dst}.tmp.{os.getpid()}"
    out_fd = None
    created = False
    try:
        out_fd = os.open(
            tmp_dst,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        created = True
        mv = memoryview(raw)
        w = 0
        while w < len(mv):
            w += os.write(out_fd, mv[w:])
        os.close(out_fd)
        out_fd = None
        os.replace(tmp_dst, dst)
        created = False
    except Exception:
        if out_fd is not None:
            try:
                os.close(out_fd)
            except OSError:
                pass
        if created:
            try:
                os.unlink(tmp_dst)
            except OSError:
                pass
        raise
finally:
    os.close(fd)
PY
  then
    RESULT_BYTES_JSON="$("$PY_BIN" -I -c 'import os,stat,sys; st=os.lstat(sys.argv[1]); print(int(st.st_size) if stat.S_ISREG(st.st_mode) else "null")' "${RUN_DIR}/result.json" 2>/dev/null || echo null)"
  else
    RESULT_TRUNCATED="true"
    RESULT_BYTES_JSON="$("$PY_BIN" -I -c 'import os,stat,sys
try:
    st=os.lstat(sys.argv[1])
    print(int(st.st_size) if stat.S_ISREG(st.st_mode) else "null")
except OSError:
    print("null")' "${OUT_DIR_REAL}/result.json" 2>/dev/null || echo null)"
    RESULT_NOTE="result.json ignored (non-regular file, invalid JSON, or exceeds ${MAX_RESULT_BYTES} bytes)"
    echo "[research] warning: ${RESULT_NOTE}" >> "$STDERR_LOG"
  fi
fi

NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
DURATION_S=$(( $(date +%s) - STARTED_EPOCH ))
[ "$DURATION_S" -ge 0 ] || DURATION_S=0

if is_stopped; then
  TERMINAL_WRITTEN=1
  exit 0
fi

if [ "$MEMORY_KILLED" -eq 1 ]; then
  MEM_MSG="$(format_memory_kill_message "$PEAK_RSS_MB" "$KILL_DETAIL")"
  write_summary "failed" "memory_budget_exceeded" "$MEM_MSG" "$CHILD_RC" "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
  write_status "failed" "failed" "memory_budget_exceeded" "$MEM_MSG" "$CHILD_RC" "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
  exit 0
fi

if [ "$CHILD_RC" -eq 124 ]; then
  write_summary "failed" "timeout" "research script exceeded timeout (${TIMEOUT_S}s)" "$CHILD_RC" "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
  write_status "failed" "failed" "timeout" "research script exceeded timeout (${TIMEOUT_S}s)" "$CHILD_RC" "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
  exit 0
fi

if [ "$CHILD_RC" -ne 0 ]; then
  write_summary "failed" "script_exit_nonzero" "research script exited with code ${CHILD_RC}" "$CHILD_RC" "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
  write_status "failed" "failed" "script_exit_nonzero" "research script exited with code ${CHILD_RC}" "$CHILD_RC" "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
  exit 0
fi

write_summary "done" "" "$RESULT_NOTE" 0 "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
write_status "done" "done" "" "$RESULT_NOTE" 0 "$NOW_ISO" "$DURATION_S" "$RESULT_BYTES_JSON" "$RESULT_TRUNCATED"
echo "[research] completed runId=$RUN_ID slot=$SLOT durationS=$DURATION_S peakRssMb=$PEAK_RSS_MB"
