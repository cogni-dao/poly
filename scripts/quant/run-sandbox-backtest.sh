#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
#
# Hosted market-tape backtest runner for the poly-sandbox workload (task.1791071242).
#
# Runs sequentially inside the poly-sandbox workload lease (8 CPU / 16 GiB RAM / 40 GiB disk;
# auto-scales RSS budget and shard count from container cgroups with 4 GiB-safe defaults):
#   1. Fails closed immediately if any POLY_TAPE_S3_* read var is absent (never logs values).
#   2. Unsets all credential env vars immediately after copying read-only S3 vars to unexported
#      locals, so pip, pnpm, replay_tape.py, planner-replay-tape.py (outbound Gamma HTTP), and
#      planner-replay.ts never inherit any secret.
#   3. Lazily installs and caches Python (nautilus_trader[polymarket]==1.231.0, fastapi,
#      uvicorn[standard], pydantic, httpx, s3fs, boto3) and minimal Node deps (tsx + zod
#      pinned from package.json) inside $BACKTEST_CACHE_DIR — keeping the standard
#      node-template-sandbox image unchanged.
#   4. Syncs boot roots into the persistent LRU tape cache ($BACKTEST_CACHE_DIR/tape,
#      capped at 4 GiB) via scripts/quant/sandbox_tape_sync.py, reusing objects by size/ETag.
#   5. Runs sidecars/paper-trader/replay_tape.py only on boots lacking a matching parity
#      marker in $BACKTEST_CACHE_DIR/parity (unless skipParity=true or forceParity=true).
#   6. Reuses per-boot gzipped captures from $BACKTEST_CACHE_DIR/captures (capped at 2 GiB
#      LRU), converting cache misses in sequential waves and replaying in waves at nice 19.
#   7. Writes structured summary.json and status.json, removes run-local $WORK_DIR (preserving
#      persistent caches), and frees lock.
#
# Usage: bash scripts/quant/run-sandbox-backtest.sh <request.json>

set -euo pipefail
umask 077

REQUEST_FILE="${1:-}"
if [ -z "$REQUEST_FILE" ] || [ ! -f "$REQUEST_FILE" ]; then
  echo "usage: run-sandbox-backtest.sh <request.json>" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
RUN_DIR="$(cd "$(dirname "$REQUEST_FILE")" && pwd)"
BACKTEST_ROOT="${BACKTEST_ROOT:-/workspace/.backtest}"
CACHE_DIR="${BACKTEST_CACHE_DIR:-/workspace/.backtest-cache}"
LOCK_DIR="${BACKTEST_ROOT}/active.lock"
WORK_DIR="${RUN_DIR}/work"
STATUS_FILE="${RUN_DIR}/status.json"
SUMMARY_FILE="${RUN_DIR}/summary.json"
PLANNER_OUT="${RUN_DIR}/planner-replay.txt"
REPLAY_JSON="${RUN_DIR}/replay-report.json"
REPLAY_MD="${RUN_DIR}/replay-summary.md"

# Never let child Python/Node processes observe execd, GitHub, API, or DB tokens.
unset SANDBOX_EXECD_TOKEN EXECD_ACCESS_TOKEN NODE_AI_OPERATOR_KEY GH_TOKEN GITHUB_TOKEN COGNI_NODE_API_KEY DATABASE_URL || true

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STARTED_EPOCH="$(date +%s)"
REPLAY_STARTED_EPOCH=""
REPLAY_FINISHED_EPOCH=""
SETUP_SECONDS="null"
REPLAY_SECONDS="null"
MAX_TAPE_MB="${BACKTEST_MAX_TAPE_MB:-3072}"
TAPE_CACHE_MB="${BACKTEST_TAPE_CACHE_MB:-4096}"
CAPTURE_CACHE_MB="${BACKTEST_CAPTURE_CACHE_MB:-2048}"
MIN_FREE_MB="${BACKTEST_MIN_FREE_MB:-1024}"
TAPE_CACHE_DIR="${CACHE_DIR}/tape"
CAPTURE_CACHE_DIR="${CACHE_DIR}/captures"
PARITY_CACHE_DIR="${CACHE_DIR}/parity"
OWNS_LOCK=0
TERMINAL_WRITTEN=0

RUN_ID=""
COMMIT_SHA=""
RESOLVED_SHA=""
ENV_PREFIX="preview/"
BOOT_ID=""
SINCE_HOURS=""
MAX_ROOTS=""
CONFIG=""
VERSUS=""
HEAP_MB=""
WAVE_MB=""
CYCLE_MS="5000"
STARTING_BALANCE_USDC=""
REPLAY_ENGINE="catalog"
BOOT_CONTINUITY_MODE="reset"
SKIPPED_OVER_BUDGET_ROOTS=0
DATASET_ID=""
DATASET_SPLIT=""
CONFIRM_LOCKBOX="false"
HAS_EXPLICIT_ENV_PREFIX="false"
HAS_EXPLICIT_BOOT_ID="false"
CONDITIONS_FILE=""
DATASET_MANIFEST_SHA256=""
SKIP_PARITY=""
FORCE_PARITY=""
CATALOG_SIDECAR_PIDS=()
CATALOG_BASE_SIDECAR_MB=300
CATALOG_MB_PER_MARKET=6
CATALOG_TS_CLIENT_MB=350
CATALOG_RSS_PRELAUNCH_LIMIT_MB=3072
CATALOG_RSS_RUNTIME_KILL_MB=3328
CATALOG_WORKERS_ENV="${BACKTEST_CATALOG_WORKERS:-}"
RSS_POLL_SECONDS="${BACKTEST_RSS_POLL_SECONDS:-5}"
CATALOG_HEALTH_JSON="null"
SIDECAR_PEAK_KB="null"
CATALOG_ARMS_FILE="${WORK_DIR}/catalog-arms.json"
CATALOG_EXEC_MODEL_FILE="${WORK_DIR}/catalog-execution-model.json"
CATALOG_CSCV_PBO_FILE="${WORK_DIR}/catalog-cscv-pbo.json"
CATALOG_DETAIL_GZ="${RUN_DIR}/catalog-detail.json.gz"
CATALOG_FILLS_GZ="${RUN_DIR}/catalog-fills.json.gz"
SKIP_GAMMA_REFRESH="${BACKTEST_SKIP_GAMMA_REFRESH:-0}"
PATCH_SHA256=""
PATCHED_FILES_JSON="[]"
PATCH_FILE="${RUN_DIR}/candidate.patch"
CANDIDATE_ACTIVE=0
CANDIDATE_REPO=""
CANDIDATE_OUT=""
CANDIDATE_DROP_PREFIX=()
CANDIDATE_DROP_UID=""
CANDIDATE_DROP_GID=""
CANDIDATE_ISOLATION_MODE=""
CANDIDATE_NODE_BIN=""
CANDIDATE_BUNDLE_DIR=""
CANDIDATE_CATALOG_TIMEOUT_OVERRIDE_S="${BACKTEST_CANDIDATE_CATALOG_TIMEOUT_S:-}"
CANDIDATE_CATALOG_TIMEOUT_S=""
CANDIDATE_CATALOG_TIMEOUT_MIN_S=900
CANDIDATE_CATALOG_TIMEOUT_MAX_S=5400

exit_if_stopped() {
  if [ -f "$STATUS_FILE" ] && [ "$(jq -r '.status // empty' "$STATUS_FILE" 2>/dev/null || true)" = "stopped" ]; then
    TERMINAL_WRITTEN=1
    exit 0
  fi
}

write_status() {
  local status="$1" phase="$2" error_code="${3:-}" message="${4:-}"
  local now tmp hours_json existing_status
  # Preserve terminal "stopped" written by POST /api/v1/poly/backtest/[runId]/stop.
  if [ "$status" != "stopped" ] && [ -f "$STATUS_FILE" ]; then
    existing_status="$(jq -r '.status // empty' "$STATUS_FILE" 2>/dev/null || true)"
    if [ "$existing_status" = "stopped" ]; then
      TERMINAL_WRITTEN=1
      if [ "${IN_CLEANUP:-0}" -eq 0 ]; then
        exit 0
      fi
      return 0
    fi
  fi
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  hours_json="null"
  if [[ "$SINCE_HOURS" =~ ^[0-9]+$ ]]; then
    hours_json="$SINCE_HOURS"
  fi
  tmp="$(mktemp "${STATUS_FILE}.XXXXXX.tmp")"
  jq -nc \
    --arg runId "$RUN_ID" \
    --arg status "$status" \
    --arg phase "$phase" \
    --arg pid "$$" \
    --arg commitSha "${RESOLVED_SHA:-$COMMIT_SHA}" \
    --arg envPrefix "$ENV_PREFIX" \
    --arg bootId "$BOOT_ID" \
    --argjson sinceHours "$hours_json" \
    --arg startedAt "$STARTED_AT" \
    --arg updatedAt "$now" \
    --arg errorCode "$error_code" \
    --arg message "$message" \
    '{
      runId: $runId,
      status: $status,
      phase: $phase,
      pid: ($pid | tonumber),
      commitSha: (if $commitSha == "" then null else $commitSha end),
      envPrefix: $envPrefix,
      bootId: $bootId,
      sinceHours: $sinceHours,
      startedAt: $startedAt,
      updatedAt: $updatedAt,
      errorCode: (if $errorCode == "" then null else $errorCode end),
      message: (if $message == "" then null else $message end)
    }' > "$tmp"
  mv "$tmp" "$STATUS_FILE"
  if [ "$status" = "done" ] || [ "$status" = "failed" ]; then
    TERMINAL_WRITTEN=1
  fi
}

fail_with() {
  local code="$1" msg="$2" exit_code="${3:-1}"
  echo "[backtest] ERROR ($code): $msg" >&2
  write_status "failed" "failed" "$code" "$msg"
  exit "$exit_code"
}

reap_candidate_uid() {
  if [ "$CANDIDATE_ACTIVE" -ne 1 ] || [[ ! "$CANDIDATE_DROP_UID" =~ ^[1-9][0-9]*$ ]]; then
    return 0
  fi
  if command -v pkill >/dev/null 2>&1; then
    pkill -KILL -u "$CANDIDATE_DROP_UID" 2>/dev/null || true
    return 0
  fi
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
                uids = line.split()[1:]
                if target in uids:
                    os.kill(int(entry.name), signal.SIGKILL)
                break
    except OSError:
        continue
' "$CANDIDATE_DROP_UID" 2>/dev/null || true
}

sample_sidecar_hwm_kb() {
  local proc_root="${BACKTEST_PROC_ROOT:-/proc}"
  local spid status_file val
  local total=0 found=0
  for spid in "$@"; do
    if [[ ! "$spid" =~ ^[1-9][0-9]*$ ]]; then
      continue
    fi
    status_file="${proc_root}/${spid}/status"
    if [ ! -r "$status_file" ]; then
      continue
    fi
    val="$(awk '/^VmHWM:/ {print $2; exit}' "$status_file" 2>/dev/null || true)"
    if [[ "$val" =~ ^[0-9]+$ ]]; then
      total=$((total + val))
      found=1
    fi
  done
  if [ "$found" -eq 1 ]; then
    echo "$total"
  else
    echo "null"
  fi
}

sample_rss_sum_kb() {
  local proc_root="${BACKTEST_PROC_ROOT:-/proc}"
  local client_pid="${1:-}"
  shift || true
  python3 -I -c '
import os, sys
from pathlib import Path

proc = Path(sys.argv[1])
if not proc.is_dir():
    print("0")
    sys.exit(0)
client_raw = sys.argv[2]
sidecar_pids = {int(x) for x in sys.argv[3:] if x.isdigit() and int(x) > 0}
targets = set(sidecar_pids)
if client_raw.isdigit() and int(client_raw) > 0:
    root_client = int(client_raw)
    children = {}
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            stat_txt = (entry / "stat").read_text()
            rp = stat_txt.rfind(")")
            if rp < 0:
                continue
            fields = stat_txt[rp + 2:].split()
            if len(fields) >= 2 and fields[1].isdigit():
                ppid = int(fields[1])
                children.setdefault(ppid, []).append(pid)
        except OSError:
            continue
    stack = [root_client]
    while stack:
        cur = stack.pop()
        if cur in targets:
            continue
        targets.add(cur)
        stack.extend(children.get(cur, ()))
total = 0
for pid in targets:
    try:
        for line in (proc / str(pid) / "status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    total += int(parts[1])
                break
    except OSError:
        continue
print(total)
' "$proc_root" "$client_pid" "$@" 2>/dev/null || echo "0"
}

stop_catalog_sidecar() {
  if [ "${#CATALOG_SIDECAR_PIDS[@]}" -eq 0 ]; then
    return 0
  fi
  local spids=("${CATALOG_SIDECAR_PIDS[@]}")
  CATALOG_SIDECAR_PIDS=()
  local spid alive _i
  for spid in "${spids[@]}"; do
    if [[ "$spid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$spid" 2>/dev/null; then
      kill -TERM "$spid" 2>/dev/null || true
    fi
  done
  for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    alive=0
    for spid in "${spids[@]}"; do
      if [[ "$spid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$spid" 2>/dev/null; then
        alive=1
        break
      fi
    done
    if [ "$alive" -eq 0 ]; then
      break
    fi
    sleep 0.1
  done
  for spid in "${spids[@]}"; do
    if [[ "$spid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$spid" 2>/dev/null; then
      kill -KILL "$spid" 2>/dev/null || true
    fi
  done
  for spid in "${spids[@]}"; do
    if [[ "$spid" =~ ^[1-9][0-9]*$ ]]; then
      wait "$spid" 2>/dev/null || true
    fi
  done
}

scrub_tail() {
  local file="$1"
  [ -f "$file" ] || return 0
  python3 -I - "$file" <<'PY' 2>/dev/null || true
import os, re, sys
path = sys.argv[1]
try:
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        if size <= 1024:
            raw = f.read().decode("utf-8", "replace")
            head, tail = raw, raw
        else:
            head = f.read(512).decode("utf-8", "replace")
            f.seek(-512, os.SEEK_END)
            tail = f.read(512).decode("utf-8", "replace")
except OSError:
    sys.exit(0)
err_line = ""
code_line = ""
for ln in (head + "\n" + tail).splitlines():
    s = ln.strip()
    if not s:
        continue
    if not err_line and ("ERR_" in s or "Error" in s or "Exception" in s) and not s.startswith("at "):
        err_line = s
    if not code_line and s.startswith("code:") and "ERR_" in s:
        code_line = s
if err_line and code_line and code_line not in err_line:
    text = f"{err_line[:180]} ({code_line[:60]})"
elif err_line and err_line not in tail:
    text = f"{err_line[:200]} | {tail[-120:]}"
else:
    text = tail
for pat in (
    r"\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{30,})\b",
    r"\bAKIA[0-9A-Z]{16}\b",
    r"(?i)(?:POLY_TAPE_S3_(?:READ|WRITE)_(?:KEY_ID|SECRET)|SANDBOX_EXECD_TOKEN|EXECD_ACCESS_TOKEN|NODE_AI_OPERATOR_KEY|GH_TOKEN|GITHUB_TOKEN|COGNI_NODE_API_KEY|DATABASE_URL|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN)[\"']?\s*[:=]\s*\S+",
    r"(?i)Bearer\s+[A-Za-z0-9._-]{16,}",
):
    text = re.sub(pat, "[REDACTED]", text)
sys.stdout.write(" ".join(text.split())[:300])
PY
}

# Safely restore owner rwx on non-symlink dirs/files before rm -rf so a same-UID
# candidate doing `chmod 000` inside $CANDIDATE_OUT cannot wedge cleanup() or stale_work.
safe_rm_tree() {
  local target="$1"
  [ -e "$target" ] || [ -L "$target" ] || return 0
  python3 -I - "$target" <<'PY' 2>/dev/null || true
import os, stat, sys
def unlock(path):
    try:
        st = os.lstat(path)
    except OSError:
        return
    if stat.S_ISLNK(st.st_mode):
        return
    if stat.S_ISDIR(st.st_mode):
        try:
            os.chmod(path, stat.S_IMODE(st.st_mode) | 0o700)
        except OSError:
            return
        try:
            with os.scandir(path) as it:
                for entry in it:
                    unlock(entry.path)
        except OSError:
            pass
    elif stat.S_ISREG(st.st_mode):
        try:
            os.chmod(path, stat.S_IMODE(st.st_mode) | 0o600)
        except OSError:
            pass
unlock(sys.argv[1])
PY
  rm -rf -- "$target"
}

cleanup() {
  local rc=$?
  IN_CLEANUP=1
  stop_catalog_sidecar || true
  reap_candidate_uid || true
  rm -f "${RUN_DIR}/candidate-drop.uid" || true
  safe_rm_tree "$WORK_DIR" || true
  if [ "$OWNS_LOCK" -eq 1 ] && [ -d "$LOCK_DIR" ]; then
    local lock_run
    lock_run="$(cat "$LOCK_DIR/runId" 2>/dev/null || true)"
    if [ "$lock_run" = "$RUN_ID" ]; then
      rm -rf "$LOCK_DIR" || true
    fi
  fi
  if [ -f "$STATUS_FILE" ] && [ "$(jq -r '.status // empty' "$STATUS_FILE" 2>/dev/null || true)" = "stopped" ]; then
    TERMINAL_WRITTEN=1
  fi
  if [ "$rc" -ne 0 ] && [ "$TERMINAL_WRITTEN" -eq 0 ]; then
    write_status "failed" "failed" "unexpected_exit" "runner exited with code ${rc}" || true
  fi
  return "$rc"
}
trap cleanup EXIT

jq -e . "$REQUEST_FILE" >/dev/null 2>&1 || fail_with "invalid_request" "request.json is not valid JSON" 1

RUN_ID="$(jq -r '.runId // empty' "$REQUEST_FILE")"
COMMIT_SHA="$(jq -r '.commitSha // empty' "$REQUEST_FILE")"
ENV_PREFIX="$(jq -r '.envPrefix // "preview/"' "$REQUEST_FILE")"
BOOT_ID="$(jq -r '.bootId // ""' "$REQUEST_FILE")"
SINCE_HOURS="$(jq -r '.sinceHours // 24' "$REQUEST_FILE")"
MAX_ROOTS="$(jq -r '.maxRoots // 200' "$REQUEST_FILE")"
ALGORITHM_ID="$(jq -r 'if has("algorithmId") and .algorithmId != null then .algorithmId else "poly.market-maker.two-sided" end' "$REQUEST_FILE")"
DEFAULT_CONFIG_MM="R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96"
DEFAULT_VERSUS_MM="R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,maxFairPrice=0.40;R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,requoteTicks=4;R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,velocityPauseCents=20;R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,hedgeCapBasis=unmatched"
if [ "$ALGORITHM_ID" = "poly.rewards-maker" ] || [ "$ALGORITHM_ID" = "poly.metar-lock" ]; then
  CONFIG="$(jq -r 'if has("config") and .config != null then .config else "DEFAULT" end' "$REQUEST_FILE")"
  VERSUS="$(jq -r 'if has("versus") and .versus != null then .versus else "" end' "$REQUEST_FILE")"
else
  CONFIG="$(jq -r --arg d "$DEFAULT_CONFIG_MM" 'if has("config") and .config != null then .config else $d end' "$REQUEST_FILE")"
  VERSUS="$(jq -r --arg d "$DEFAULT_VERSUS_MM" 'if has("versus") and .versus != null then .versus else $d end' "$REQUEST_FILE")"
fi
HEAP_MB="$(jq -r '.heapMb // 2048' "$REQUEST_FILE")"
WAVE_MB="$(jq -r '.waveMb // 768' "$REQUEST_FILE")"
CYCLE_MS="$(jq -r '.cycleMs // 5000' "$REQUEST_FILE")"
STARTING_BALANCE_USDC="$(jq -r 'if has("startingBalanceUsdc") and .startingBalanceUsdc != null then (.startingBalanceUsdc | tostring) else "" end' "$REQUEST_FILE")"
REPLAY_ENGINE="$(jq -r 'if has("replayEngine") and .replayEngine != null then .replayEngine else "catalog" end' "$REQUEST_FILE")"
BOOT_CONTINUITY_MODE="$(jq -r 'if has("bootContinuityMode") and .bootContinuityMode != null then .bootContinuityMode else "reset" end' "$REQUEST_FILE")"
DATASET_ID="$(jq -r '.datasetId // ""' "$REQUEST_FILE")"
DATASET_SPLIT="$(jq -r '.split // ""' "$REQUEST_FILE")"
CONFIRM_LOCKBOX="$(jq -r '.confirmLockbox // false' "$REQUEST_FILE")"
HAS_EXPLICIT_ENV_PREFIX="$(jq -r '.hasExplicitEnvPrefix // false' "$REQUEST_FILE")"
HAS_EXPLICIT_BOOT_ID="$(jq -r '.hasExplicitBootId // false' "$REQUEST_FILE")"
SKIP_PARITY="$(jq -r '.skipParity // false' "$REQUEST_FILE")"
FORCE_PARITY="$(jq -r '.forceParity // false' "$REQUEST_FILE")"
PATCH_SHA256="$(jq -r '.patchSha256 // ""' "$REQUEST_FILE")"
PATCHED_FILES_JSON="$(jq -c '.patchedFiles // []' "$REQUEST_FILE")"
LIVE_ORDERS_FILE="$(jq -r '.liveOrdersReplay.liveOrdersFile // ""' "$REQUEST_FILE")"
LIVE_REPLAY_BALANCE_USDC="$(jq -r 'if (.liveOrdersReplay | type) == "object" and (.liveOrdersReplay.replayBalanceUsdc != null) then (.liveOrdersReplay.replayBalanceUsdc | tostring) else "" end' "$REQUEST_FILE")"
LIVE_DUAL_BOUNDS="$(jq -r 'if (.liveOrdersReplay | type) == "object" and (.liveOrdersReplay.dualBounds != null) then (.liveOrdersReplay.dualBounds | tostring) else "true" end' "$REQUEST_FILE")"
LIVE_LATENCY_PROFILES_JSON="$(jq -c 'if (.liveOrdersReplay | type) == "object" and (.liveOrdersReplay.latencyProfiles != null) then .liveOrdersReplay.latencyProfiles else [] end' "$REQUEST_FILE")"

# Strict parameter validation before touching disk or lock.
[[ "$RUN_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || fail_with "invalid_request" "runId must be a lowercase UUID" 1
[ -z "$COMMIT_SHA" ] || [[ "$COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]] || fail_with "invalid_request" "commitSha must be a 40-char hex SHA" 1
[ -z "$PATCH_SHA256" ] || [[ "$PATCH_SHA256" =~ ^[0-9a-f]{64}$ ]] || fail_with "invalid_request" "patchSha256 must be a 64-char hex SHA" 1
[[ "$ENV_PREFIX" =~ ^[A-Za-z0-9._-]+/$ ]] && [ "$ENV_PREFIX" != "./" ] && [[ "$ENV_PREFIX" != *..* ]] || fail_with "invalid_request" "envPrefix must match ^[A-Za-z0-9._-]+/$ without '.' or '..'" 1
[[ "$BOOT_ID" =~ ^[A-Za-z0-9._-]*$ ]] && [ "$BOOT_ID" != "." ] && [[ "$BOOT_ID" != *..* ]] || fail_with "invalid_request" "bootId has invalid characters" 1
[[ "$SINCE_HOURS" =~ ^[0-9]+$ ]] && [ "$SINCE_HOURS" -ge 0 ] && [ "$SINCE_HOURS" -le 720 ] || fail_with "invalid_request" "sinceHours must be 0..720" 1
[[ "$MAX_ROOTS" =~ ^[0-9]+$ ]] && [ "$MAX_ROOTS" -ge 1 ] && [ "$MAX_ROOTS" -le 200 ] || fail_with "invalid_request" "maxRoots must be 1..200" 1
[ "$ALGORITHM_ID" = "poly.market-maker.two-sided" ] || [ "$ALGORITHM_ID" = "poly.rewards-maker" ] || [ "$ALGORITHM_ID" = "poly.metar-lock" ] || fail_with "invalid_request" "algorithmId must be poly.market-maker.two-sided, poly.rewards-maker, or poly.metar-lock" 1
[ -n "$CONFIG" ] && [[ "$CONFIG;$VERSUS" =~ ^[A-Za-z0-9.,=_\;-]+$ ]] || fail_with "invalid_request" "config/versus contain disallowed characters" 1
[[ "$HEAP_MB" =~ ^[0-9]+$ ]] && [ "$HEAP_MB" -ge 512 ] && [ "$HEAP_MB" -le 2560 ] || fail_with "invalid_request" "heapMb must be 512..2560" 1
[[ "$WAVE_MB" =~ ^[0-9]+$ ]] && [ "$WAVE_MB" -ge 64 ] && [ "$WAVE_MB" -le 1024 ] || fail_with "invalid_request" "waveMb must be 64..1024" 1
[[ "$CYCLE_MS" =~ ^[0-9]+$ ]] && [ "$CYCLE_MS" -ge 1000 ] && [ "$CYCLE_MS" -le 60000 ] || fail_with "invalid_request" "cycleMs must be 1000..60000" 1
if [ -n "$STARTING_BALANCE_USDC" ]; then
  [[ "$STARTING_BALANCE_USDC" =~ ^[0-9]+$ ]] && [ "$STARTING_BALANCE_USDC" -ge 100 ] && [ "$STARTING_BALANCE_USDC" -le 10000000 ] || fail_with "invalid_request" "startingBalanceUsdc must be an integer in 100..10000000" 1
fi
[ "$REPLAY_ENGINE" = "catalog" ] || fail_with "invalid_request" "hosted legacy replayEngine is retired; use catalog" 1
[ "$BOOT_CONTINUITY_MODE" = "reset" ] || [ "$BOOT_CONTINUITY_MODE" = "stitched" ] || fail_with "invalid_request" "bootContinuityMode must be reset or stitched" 1
[ "$SKIP_PARITY" = "true" ] || [ "$SKIP_PARITY" = "false" ] || fail_with "invalid_request" "skipParity must be boolean" 1
[ "$FORCE_PARITY" = "true" ] || [ "$FORCE_PARITY" = "false" ] || fail_with "invalid_request" "forceParity must be boolean" 1
if [ "$SKIP_PARITY" = "true" ] && [ "$FORCE_PARITY" = "true" ]; then
  fail_with "invalid_request" "skipParity and forceParity cannot both be true" 1
fi
if [ -n "$DATASET_ID" ]; then
  [[ "$DATASET_ID" =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]] || fail_with "invalid_request" "datasetId must match ^[a-z0-9][a-z0-9-]{0,63}$" 1
  [ -n "$DATASET_SPLIT" ] || DATASET_SPLIT="dev"
  [ "$DATASET_SPLIT" = "dev" ] || [ "$DATASET_SPLIT" = "val" ] || [ "$DATASET_SPLIT" = "lockbox" ] || [ "$DATASET_SPLIT" = "all" ] || fail_with "invalid_request" "split must be dev, val, lockbox, or all" 1
  [ "$CONFIRM_LOCKBOX" = "true" ] || [ "$CONFIRM_LOCKBOX" = "false" ] || fail_with "invalid_request" "confirmLockbox must be boolean" 1
  if { [ "$DATASET_SPLIT" = "lockbox" ] || [ "$DATASET_SPLIT" = "all" ]; } && [ "$CONFIRM_LOCKBOX" != "true" ]; then
    fail_with "invalid_request" "confirmLockbox=true is required for split=${DATASET_SPLIT}" 1
  fi
fi
if [ -n "$LIVE_ORDERS_FILE" ]; then
  [ "$LIVE_ORDERS_FILE" = "live-orders.jsonl.gz" ] || fail_with "invalid_request" "liveOrdersFile must be live-orders.jsonl.gz" 1
  [ -z "$DATASET_ID" ] && [ -z "$PATCH_SHA256" ] || fail_with "invalid_request" "liveOrdersReplay cannot be combined with datasetId or candidatePatch" 1
  [ -f "$RUN_DIR/$LIVE_ORDERS_FILE" ] && [ ! -L "$RUN_DIR/$LIVE_ORDERS_FILE" ] || fail_with "invalid_request" "staged live-orders file missing or symlink" 1
  [ "$LIVE_DUAL_BOUNDS" = "true" ] || [ "$LIVE_DUAL_BOUNDS" = "false" ] || fail_with "invalid_request" "liveOrdersReplay.dualBounds must be boolean" 1
  if ! python3 -I - "$LIVE_REPLAY_BALANCE_USDC" "$LIVE_LATENCY_PROFILES_JSON" <<'PY' >/dev/null 2>&1; then
import json, math, re, sys
bal = float(sys.argv[1])
if not math.isfinite(bal) or bal <= 0 or bal > 10_000_000:
    sys.exit(1)
profs = json.loads(sys.argv[2])
if not isinstance(profs, list) or not (1 <= len(profs) <= 6):
    sys.exit(1)
seen = set()
for p in profs:
    if not isinstance(p, dict):
        sys.exit(1)
    name = p.get("name")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", name) or name in seen:
        sys.exit(1)
    seen.add(name)
    for k in ("place_offset_ms", "cancel_offset_ms"):
        v = p.get(k)
        if isinstance(v, bool) or not isinstance(v, int) or v < -5000 or v > 5000:
            sys.exit(1)
PY
    fail_with "invalid_request" "liveOrdersReplay balance or latencyProfiles invalid" 1
  fi
fi

# Fail closed before installing if any read-only tape credential is absent.
missing_vars=()
for var in POLY_TAPE_S3_ENDPOINT POLY_TAPE_S3_BUCKET POLY_TAPE_S3_READ_KEY_ID POLY_TAPE_S3_READ_SECRET; do
  if [ -z "${!var:-}" ]; then
    missing_vars+=("$var")
  fi
done
if [ "${#missing_vars[@]}" -gt 0 ]; then
  fail_with "tape_credentials_missing" "missing required tape env vars: ${missing_vars[*]}" 2
fi

# Keep read-only S3 credentials unexported so only sandbox_tape_sync.py ever receives them.
S3_ENDPOINT="$POLY_TAPE_S3_ENDPOINT"
S3_BUCKET="$POLY_TAPE_S3_BUCKET"
S3_READ_KEY_ID="$POLY_TAPE_S3_READ_KEY_ID"
S3_READ_SECRET="$POLY_TAPE_S3_READ_SECRET"
unset POLY_TAPE_S3_ENDPOINT POLY_TAPE_S3_BUCKET POLY_TAPE_S3_READ_KEY_ID POLY_TAPE_S3_READ_SECRET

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

free_mb() {
  local target="$1"
  mkdir -p "$target"
  df -Pm "$target" | awk 'NR==2 {print $4}'
}

check_disk() {
  local target="$1" needed_mb="$2" label="$3"
  local avail
  avail="$(free_mb "$target")"
  if [[ ! "$avail" =~ ^[0-9]+$ ]]; then
    fail_with "disk_headroom_low" "${label}: unable to determine free disk space" 1
  fi
  if [ "$avail" -lt "$needed_mb" ]; then
    fail_with "disk_headroom_low" "${label}: ${avail} MiB free, need at least ${needed_mb} MiB" 1
  fi
}

# Respect an existing lock held by the launcher for this exact runId, or acquire one for CLI runs.
mkdir -p "$BACKTEST_ROOT" "$CACHE_DIR" "$WORK_DIR"
acquire_lock() {
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    fail_with "backtest_already_running" "another backtest run acquired the lock" 3
  fi
  echo "$$" > "$LOCK_DIR/pid"
  echo "$RUN_ID" > "$LOCK_DIR/runId"
  echo "$STARTED_AT" > "$LOCK_DIR/startedAt"
  OWNS_LOCK=1
}
if [ -d "$LOCK_DIR" ]; then
  holder_run="$(cat "$LOCK_DIR/runId" 2>/dev/null || true)"
  holder_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ "$holder_run" = "$RUN_ID" ]; then
    echo "$$" > "$LOCK_DIR/pid"
    OWNS_LOCK=1
  elif [ -n "$holder_pid" ] && pid_alive "$holder_pid"; then
    fail_with "backtest_already_running" "another backtest run is active (${holder_run:-unknown})" 3
  elif [ -z "$holder_pid" ]; then
    now_epoch="$(date +%s)"
    lock_mtime="$(stat -c %Y "$LOCK_DIR" 2>/dev/null || stat -f %m "$LOCK_DIR" 2>/dev/null || echo "$now_epoch")"
    if [ $((now_epoch - lock_mtime)) -lt 30 ]; then
      fail_with "backtest_already_running" "another backtest run is initializing (${holder_run:-unknown})" 3
    fi
    rm -rf "$LOCK_DIR"
    acquire_lock
  else
    rm -rf "$LOCK_DIR"
    acquire_lock
  fi
else
  acquire_lock
fi

# Close pre-PID-write stop race: if stopped before runner acquired the lock, exit cleanly without running.
exit_if_stopped

# Reclaim temp tape/captures stranded by SIGKILL/OOM runs (trap cleanup EXIT does not run on SIGKILL).
# Safe here because active.lock guarantees no other run is active.
if [ -d "${BACKTEST_ROOT}/runs" ]; then
  for stale_work in "${BACKTEST_ROOT}/runs"/*/work; do
    [ -e "$stale_work" ] || [ -L "$stale_work" ] || continue
    stale_run="$(basename "$(dirname "$stale_work")")"
    if [ "$stale_run" = "$RUN_ID" ] || [ "$stale_work" = "$WORK_DIR" ]; then
      continue
    fi
    safe_rm_tree "$stale_work" || true
  done
fi

RESOLVED_SHA="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || echo "")"
write_status "running" "installing"

# Retain only the newest 10 run directories to bound ephemeral disk usage.
if [ -d "${BACKTEST_ROOT}/runs" ]; then
  mapfile -t old_runs < <(ls -1t "${BACKTEST_ROOT}/runs" 2>/dev/null | tail -n +11)
  if [ "${#old_runs[@]}" -gt 0 ]; then
    for old in "${old_runs[@]}"; do
      [ -n "$old" ] || continue
      [ "$old" = "$RUN_ID" ] && continue
      safe_rm_tree "${BACKTEST_ROOT}/runs/${old}" || true
    done
  fi
fi

# Cached Python venv (same pinned runtime deps as sidecars/paper-trader/Dockerfile, incl. catalog server).
VENV_DIR="${CACHE_DIR}/venv"
PY_SENTINEL="${VENV_DIR}/.deps-nautilus-1.231.0-v2"
if [ ! -f "$PY_SENTINEL" ]; then
  check_disk "$CACHE_DIR" 2048 "python venv install"
  echo "[backtest] installing python deps into $VENV_DIR"
  rm -rf "$VENV_DIR"
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --quiet --no-cache-dir \
    "nautilus_trader[polymarket]==1.231.0" \
    "fastapi>=0.115,<0.116" \
    "uvicorn[standard]>=0.32,<0.33" \
    "pydantic>=2.9,<3" \
    "httpx>=0.27,<1" \
    "s3fs>=2024.6,<2027" \
    "boto3>=1.34,<2"
  touch "$PY_SENTINEL"
fi
PY_BIN="${VENV_DIR}/bin/python"

if [ -z "$LIVE_ORDERS_FILE" ]; then
  # Cached minimal JS runtime for planner-replay.ts (12 local TS files + zod + tsx).
  ZOD_VER="$(jq -r '.dependencies.zod // "4.1.12"' "$REPO_DIR/app/package.json" | sed 's/^[^0-9]*//')"
  TSX_VER="$(jq -r '.devDependencies.tsx // "4.20.6"' "$REPO_DIR/package.json" | sed 's/^[^0-9]*//')"
  NODE_CACHE="${CACHE_DIR}/node"
  NODE_SENTINEL="${NODE_CACHE}/.deps-zod-${ZOD_VER}-tsx-${TSX_VER}-v1"
  if [ ! -f "$NODE_SENTINEL" ]; then
    check_disk "$CACHE_DIR" 512 "node deps install"
    echo "[backtest] installing zod@${ZOD_VER} tsx@${TSX_VER} into $NODE_CACHE"
    rm -rf "$NODE_CACHE"
    mkdir -p "$NODE_CACHE"
    printf '{"name":"poly-backtest-deps","private":true}\n' > "$NODE_CACHE/package.json"
    pnpm --dir "$NODE_CACHE" add --ignore-scripts --save-exact "zod@${ZOD_VER}" "tsx@${TSX_VER}"
    touch "$NODE_SENTINEL"
  fi
  TSX_BIN="${NODE_CACHE}/node_modules/.bin/tsx"
  # Link minimal node_modules at repo root so ESM bare specifier `zod` resolves from app/src/...
  if [ ! -d "$REPO_DIR/node_modules" ] || [ -L "$REPO_DIR/node_modules" ]; then
    ln -sfn "${NODE_CACHE}/node_modules" "$REPO_DIR/node_modules"
  fi
fi

run_timed() {
  local rss_file="$1"
  shift
  if [ -x /usr/bin/time ] && /usr/bin/time -v true >/dev/null 2>&1; then
    /usr/bin/time -v -o "$rss_file" nice -n 19 "$@"
  else
    : > "$rss_file"
    nice -n 19 "$@"
  fi
}

peak_kb() {
  local val
  val="$(cat "$@" 2>/dev/null | awk '/Maximum resident set size/ {print $NF}' | sort -n | tail -1 || true)"
  if [[ "$val" =~ ^[0-9]+$ ]]; then echo "$val"; else echo "null"; fi
}

write_status "running" "syncing"
mkdir -p "$TAPE_CACHE_DIR" "$CAPTURE_CACHE_DIR" "$PARITY_CACHE_DIR"
SYNC_JSON="${WORK_DIR}/sync.json"
SYNC_ERR="${WORK_DIR}/sync.err"
DATASET_ROOTS_JSON="${WORK_DIR}/dataset-roots.json"
if [ -n "$DATASET_ID" ]; then
  CONDITIONS_FILE="${WORK_DIR}/conditions.json"
  DATASET_ERR="${WORK_DIR}/dataset.err"
  # Resolve strictly from pinned $REPO_DIR/datasets/manifests/ before candidate isolation.
  if ! DATASET_MANIFEST_SHA256="$("$PY_BIN" -I -c '
import hashlib, json, os, re, stat, sys
manifests_dir, dataset_id, split, confirm_lockbox, env_prefix, boot_id, exp_env, exp_boot, out_cond, out_roots = sys.argv[1:]
def fail(code, msg):
    sys.stderr.write(json.dumps({"errorCode": code, "message": msg}) + "\n")
    sys.exit(1)
if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", dataset_id):
    fail("invalid_request", "datasetId slug invalid")
if split in ("lockbox", "all") and confirm_lockbox != "true":
    fail("invalid_request", f"confirmLockbox=true is required for split={split}")
if not os.path.isdir(manifests_dir):
    fail("not_found", f"manifests directory missing for {dataset_id}")
root_real = os.path.realpath(manifests_dir)
matches = []
for entry in sorted(os.scandir(root_real), key=lambda e: e.name):
    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
        continue
    fam_real = os.path.realpath(entry.path)
    if not fam_real.startswith(root_real + os.sep):
        continue
    cand = os.path.join(fam_real, f"{dataset_id}.json")
    if os.path.lexists(cand):
        cand_real = os.path.realpath(cand)
        if not cand_real.startswith(root_real + os.sep):
            fail("invalid_request", "manifest path escaped manifests root")
        matches.append(cand)
if len(matches) == 0:
    fail("not_found", f"dataset manifest {dataset_id} not found")
if len(matches) > 1:
    fail("invalid_request", f"datasetId {dataset_id} is ambiguous across families")
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(matches[0], flags)
except OSError:
    fail("invalid_request", "refusing symlink or unreadable manifest")
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_size > 16 * 1024 * 1024:
        fail("invalid_request", "manifest is not a bounded regular file")
    chunks, total = [], 0
    while True:
        b = os.read(fd, 65536)
        if not b:
            break
        total += len(b)
        if total > 16 * 1024 * 1024:
            fail("invalid_request", "manifest exceeds 16 MiB")
        chunks.append(b)
finally:
    os.close(fd)
try:
    data = json.loads(b"".join(chunks).decode("utf-8"))
except Exception:
    fail("invalid_request", "manifest is not valid JSON")
if not isinstance(data, dict) or data.get("schemaVersion") != 1 or data.get("datasetId") != dataset_id:
    fail("invalid_request", "manifest schema/datasetId mismatch")
prov = data.get("provenance")
if not isinstance(prov, dict) or prov.get("pnlFiltering") is not False:
    fail("invalid_request", "manifest pnlFiltering must be false")
claimed = data.get("manifestSha256")
body = {k: v for k, v in data.items() if k != "manifestSha256"}
def canon(v):
    if isinstance(v, list):
        return [canon(x) for x in v]
    if isinstance(v, dict):
        return {k: canon(v[k]) for k in sorted(v) if v[k] is not None or k in v}
    return v
computed = hashlib.sha256(json.dumps(canon(body), separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()
if not isinstance(claimed, str) or claimed != computed:
    fail("invalid_request", "manifestSha256 mismatch")
roots = data.get("roots") or []
if not isinstance(roots, list) or not roots:
    fail("invalid_request", "manifest roots[] must be non-empty")
norm_roots = []
seen_roots = set()
for r in roots:
    if not isinstance(r, dict):
        fail("invalid_request", "manifest roots[] entry must be an object")
    ep, bi = r.get("envPrefix"), r.get("bootId")
    if not isinstance(ep, str) or not re.fullmatch(r"[A-Za-z0-9._-]+/", ep) or ep == "./" or ".." in ep:
        fail("invalid_request", "manifest root envPrefix invalid")
    if not isinstance(bi, str) or not re.fullmatch(r"[A-Za-z0-9._-]+", bi) or bi in (".", "..") or ".." in bi:
        fail("invalid_request", "manifest root bootId invalid")
    pair = (ep, bi)
    if pair in seen_roots:
        fail("invalid_request", f"duplicate tape root {ep}{bi} in manifest roots[]")
    seen_roots.add(pair)
    norm_roots.append({"envPrefix": ep, "bootId": bi})
if exp_env == "true" and exp_boot == "true" and boot_id:
    if (env_prefix, boot_id) not in seen_roots:
        fail("invalid_request", f"root pair {env_prefix}{boot_id} conflicts with manifest roots[]")
else:
    if exp_env == "true" and env_prefix not in {ep for ep, _ in seen_roots}:
        fail("invalid_request", f"envPrefix {env_prefix} conflicts with manifest roots[]")
    if exp_boot == "true" and boot_id and boot_id not in {bi for _, bi in seen_roots}:
        fail("invalid_request", f"bootId {boot_id} conflicts with manifest roots[]")
ev_split = {}
filtered = []
used_boots = set()
for row in data.get("conditions") or []:
    if not isinstance(row, dict):
        fail("invalid_request", "manifest condition entry must be an object")
    ev, sp, cid = row.get("eventSlug"), row.get("split"), row.get("conditionId")
    if not isinstance(ev, str) or not ev:
        fail("invalid_request", "manifest contains invalid eventSlug")
    if sp not in ("dev", "val", "lockbox"):
        fail("invalid_request", "manifest contains invalid split")
    if not isinstance(cid, str) or not re.fullmatch(r"0x[0-9a-f]{64}", cid):
        fail("invalid_request", "manifest contains invalid conditionId")
    if ev in ev_split and ev_split[ev] != sp:
        fail("invalid_request", "eventSlug leaks across splits")
    ev_split[ev] = sp
    tags = row.get("statusTags") or []
    if (row.get("gameStartTime") is None or "missing_start_time" in tags) and sp != "dev":
        fail("invalid_request", "missing_start_time row outside dev")
    if split == "all" or sp == split:
        filtered.append(cid)
        for bid in row.get("bootIds") or []:
            if isinstance(bid, str) and bid:
                used_boots.add(bid)
filtered = sorted(set(filtered))
if not filtered:
    fail("invalid_request", f"dataset {dataset_id} split {split} is empty")
with open(out_cond, "w", encoding="utf-8") as fh:
    json.dump({"schemaVersion": 1, "datasetId": dataset_id, "split": split, "manifestSha256": claimed, "conditions": filtered}, fh, indent=2)
    fh.write("\n")
os.chmod(out_cond, 0o644)
if used_boots:
    pruned_roots = [r for r in norm_roots if r["bootId"] in used_boots]
    if not pruned_roots:
        fail("invalid_request", f"dataset {dataset_id} split {split} references zero declared roots")
    norm_roots = pruned_roots
norm_roots.sort(key=lambda x: (x["envPrefix"], x["bootId"]))
with open(out_roots, "w", encoding="utf-8") as fh:
    json.dump(norm_roots, fh)
print(claimed)
' "$REPO_DIR/datasets/manifests" "$DATASET_ID" "$DATASET_SPLIT" "$CONFIRM_LOCKBOX" "$ENV_PREFIX" "$BOOT_ID" "$HAS_EXPLICIT_ENV_PREFIX" "$HAS_EXPLICIT_BOOT_ID" "$CONDITIONS_FILE" "$DATASET_ROOTS_JSON" 2> "$DATASET_ERR")"; then
    code="$(jq -r '.errorCode // "invalid_request"' "$DATASET_ERR" 2>/dev/null || echo "invalid_request")"
    msg="$(jq -r '.message // "dataset manifest resolution failed"' "$DATASET_ERR" 2>/dev/null || echo "dataset manifest resolution failed")"
    fail_with "$code" "$msg" 1
  fi
  echo "[backtest] dataset=${DATASET_ID} split=${DATASET_SPLIT} datasetManifestSha256=${DATASET_MANIFEST_SHA256}"
  printf '{"roots":[],"selectedBytes":0,"selectedObjects":0,"reusedObjects":0,"downloadedObjects":0,"evictedRoots":0,"cacheBytes":0,"skippedOverBudgetRoots":0}\n' > "$SYNC_JSON"
  DS_ROOT_COUNT="$(jq -r 'length' "$DATASET_ROOTS_JSON")"
  PROTECTED_ROOT_ARGS=()
  for ((pri=0; pri<DS_ROOT_COUNT; pri++)); do
    pr_env="$(jq -r ".[$pri].envPrefix" "$DATASET_ROOTS_JSON")"
    pr_boot="$(jq -r ".[$pri].bootId" "$DATASET_ROOTS_JSON")"
    PROTECTED_ROOT_ARGS+=(--protected-root "${pr_env}${pr_boot}")
  done
  cum_bytes=0
  max_tape_bytes=$(( MAX_TAPE_MB * 1024 * 1024 ))
  for ((dri=0; dri<DS_ROOT_COUNT; dri++)); do
    r_env="$(jq -r ".[$dri].envPrefix" "$DATASET_ROOTS_JSON")"
    r_boot="$(jq -r ".[$dri].bootId" "$DATASET_ROOTS_JSON")"
    cum_mb=$(( (cum_bytes + 1048575) / 1048576 ))
    rem_mb=$(( MAX_TAPE_MB - cum_mb ))
    if [ "$rem_mb" -lt 1 ]; then
      fail_with "tape_budget_exceeded" "cumulative manifest tape bytes exceeded maxTapeMb (${MAX_TAPE_MB} MiB)" 1
    fi
    one_sync="${WORK_DIR}/sync-ds-${dri}.json"
    if ! POLY_TAPE_S3_ENDPOINT="$S3_ENDPOINT" \
         POLY_TAPE_S3_BUCKET="$S3_BUCKET" \
         POLY_TAPE_S3_READ_KEY_ID="$S3_READ_KEY_ID" \
         POLY_TAPE_S3_READ_SECRET="$S3_READ_SECRET" \
         nice -n 19 "$PY_BIN" -I "$SCRIPT_DIR/sandbox_tape_sync.py" sync \
           --env-prefix "$r_env" \
           --boot-id "$r_boot" \
           --since-hours 0 \
           --max-roots 1 \
           --out "$TAPE_CACHE_DIR" \
           --max-tape-mb "$rem_mb" \
           --max-cache-mb "$TAPE_CACHE_MB" \
           --min-free-mb "$MIN_FREE_MB" \
           "${PROTECTED_ROOT_ARGS[@]}" > "$one_sync" 2> "$SYNC_ERR"; then
      code="$(jq -r '.errorCode // "tape_sync_failed"' "$SYNC_ERR" 2>/dev/null || echo "tape_sync_failed")"
      msg="$(jq -r '.message // "failed to sync manifest tape root"' "$SYNC_ERR" 2>/dev/null || echo "failed to sync manifest tape root")"
      fail_with "$code" "$msg" 1
    fi
    root_bytes="$(jq -r '.selectedBytes // 0' "$one_sync")"
    cum_bytes=$(( cum_bytes + root_bytes ))
    if [ "$cum_bytes" -gt "$max_tape_bytes" ]; then
      fail_with "tape_budget_exceeded" "cumulative manifest tape bytes (${cum_bytes}) exceeded maxTapeMb (${MAX_TAPE_MB} MiB)" 1
    fi
    jq -sc '.[0] as $acc | .[1] as $cur | {roots: ($acc.roots + ($cur.roots // [])), selectedBytes: ($acc.selectedBytes + ($cur.selectedBytes // 0)), selectedObjects: ($acc.selectedObjects + ($cur.selectedObjects // 0)), reusedObjects: ($acc.reusedObjects + ($cur.reusedObjects // 0)), downloadedObjects: ($acc.downloadedObjects + ($cur.downloadedObjects // 0)), evictedRoots: ($acc.evictedRoots + ($cur.evictedRoots // 0)), cacheBytes: ($cur.cacheBytes // $acc.cacheBytes), skippedOverBudgetRoots: (($acc.skippedOverBudgetRoots // 0) + ($cur.skippedOverBudgetRoots // 0))}' "$SYNC_JSON" "$one_sync" > "${SYNC_JSON}.tmp"
    mv "${SYNC_JSON}.tmp" "$SYNC_JSON"
  done
  while IFS= read -r rp; do
    if [ -z "$rp" ] || [ ! -d "$rp" ]; then
      fail_with "tape_sync_failed" "synced manifest tape root directory missing on disk: ${rp:-empty}" 1
    fi
  done < <(jq -r '.roots[].path // ""' "$SYNC_JSON")
elif ! POLY_TAPE_S3_ENDPOINT="$S3_ENDPOINT" \
     POLY_TAPE_S3_BUCKET="$S3_BUCKET" \
     POLY_TAPE_S3_READ_KEY_ID="$S3_READ_KEY_ID" \
     POLY_TAPE_S3_READ_SECRET="$S3_READ_SECRET" \
     nice -n 19 "$PY_BIN" -I "$SCRIPT_DIR/sandbox_tape_sync.py" sync \
       --env-prefix "$ENV_PREFIX" \
       --boot-id "$BOOT_ID" \
       --since-hours "$SINCE_HOURS" \
       --max-roots "$MAX_ROOTS" \
       --out "$TAPE_CACHE_DIR" \
       --max-tape-mb "$MAX_TAPE_MB" \
       --max-cache-mb "$TAPE_CACHE_MB" \
       --min-free-mb "$MIN_FREE_MB" > "$SYNC_JSON" 2> "$SYNC_ERR"; then
  code="$(jq -r '.errorCode // "tape_sync_failed"' "$SYNC_ERR" 2>/dev/null || echo "tape_sync_failed")"
  msg="$(jq -r '.message // "failed to sync tape objects"' "$SYNC_ERR" 2>/dev/null || echo "failed to sync tape objects")"
  fail_with "$code" "$msg" 1
fi
unset S3_ENDPOINT S3_BUCKET S3_READ_KEY_ID S3_READ_SECRET
SKIPPED_OVER_BUDGET_ROOTS="$(jq -r '.skippedOverBudgetRoots // 0' "$SYNC_JSON" 2>/dev/null || echo 0)"
if ! [[ "$SKIPPED_OVER_BUDGET_ROOTS" =~ ^[0-9]+$ ]]; then
  SKIPPED_OVER_BUDGET_ROOTS=0
fi
if [ "$SKIPPED_OVER_BUDGET_ROOTS" -gt 0 ]; then
  echo "[backtest] WARNING: tape sync skipped ${SKIPPED_OVER_BUDGET_ROOTS} root(s) due to maxTapeMb=${MAX_TAPE_MB} budget; replay window is incomplete" >&2
fi

# Dedicated liveOrdersReplay branch (bug.5351): skips parity-plan/parity-record,
# sandbox_backtest_cache.py, catalog_meta, Node permission/bundle checks, and catalog_replay.
if [ -n "$LIVE_ORDERS_FILE" ]; then
  mapfile -t LIVE_SYNC_ROOTS < <(jq -r '.roots[].path // ""' "$SYNC_JSON")
  if [ "${#LIVE_SYNC_ROOTS[@]}" -eq 0 ]; then
    fail_with "no_tape_roots" "no tape roots matched for liveOrdersReplay" 1
  fi
  for rp in "${LIVE_SYNC_ROOTS[@]}"; do
    if [ -z "$rp" ] || [ ! -d "$rp" ]; then
      fail_with "tape_sync_failed" "synced live-replay tape root directory missing on disk: ${rp:-empty}" 1
    fi
  done
  LIVE_ORDERS_JSONL="${WORK_DIR}/live-orders.jsonl"
  if ! "$PY_BIN" -I - "$RUN_DIR/$LIVE_ORDERS_FILE" "$LIVE_ORDERS_JSONL" <<'PY'; then
import gzip, os, stat, sys
src, dst = sys.argv[1:3]
max_bytes = 16 * 1024 * 1024
fd = os.open(src, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.exit(2)
    with os.fdopen(fd, "rb") as raw_fh:
        fd = -1
        with gzip.GzipFile(fileobj=raw_fh, mode="rb") as gz:
            data = gz.read(max_bytes + 1)
    if len(data) > max_bytes:
        sys.exit(3)
    with open(dst, "wb") as out_fh:
        out_fh.write(data)
finally:
    if fd >= 0:
        os.close(fd)
PY
    fail_with "invalid_request" "failed to decompress live-orders.jsonl.gz" 1
  fi
  write_status "running" "live_orders_replay"
  LIVE_REPLAY_REPORT="${WORK_DIR}/live-replay-report.json"
  LIVE_REPLAY_MD="${WORK_DIR}/live-replay-summary.md"
  LIVE_REPLAY_RECORDS="${WORK_DIR}/live-replay-records.jsonl"
  LIVE_REPLAY_ARGS=(
    "${LIVE_SYNC_ROOTS[@]}"
    --live-orders-jsonl "$LIVE_ORDERS_JSONL"
    --replay-balance-usdc "$LIVE_REPLAY_BALANCE_USDC"
    --latency-profiles-json "$LIVE_LATENCY_PROFILES_JSON"
    --json "$LIVE_REPLAY_REPORT"
    --md "$LIVE_REPLAY_MD"
    --records-jsonl "$LIVE_REPLAY_RECORDS"
  )
  if [ "$LIVE_DUAL_BOUNDS" = "true" ]; then
    LIVE_REPLAY_ARGS+=(--dual-bounds)
  fi
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN POLY_TAPE_S3_WRITE_KEY_ID POLY_TAPE_S3_WRITE_SECRET EXECD_ACCESS_TOKEN NODE_AI_OPERATOR_KEY GITHUB_TOKEN COGNI_NODE_API_KEY DATABASE_URL || true
  if ! run_timed "${WORK_DIR}/live-replay-rss.txt" "$PY_BIN" "$REPO_DIR/sidecars/paper-trader/replay_tape.py" "${LIVE_REPLAY_ARGS[@]}" > /dev/null; then
    fail_with "replay_failed" "replay_tape.py --live-orders-jsonl exited non-zero" 1
  fi
  gzip -c "$LIVE_REPLAY_RECORDS" > "${RUN_DIR}/live-replay-records.jsonl.gz"
  chmod 600 "${RUN_DIR}/live-replay-records.jsonl.gz"
  LIVE_REPLAY_PEAK_KB="$(peak_kb "${WORK_DIR}/live-replay-rss.txt")"
  DURATION_SECONDS="$(( $(date +%s) - STARTED_EPOCH ))"
  if [ "$DURATION_SECONDS" -lt 0 ]; then DURATION_SECONDS=0; fi
  FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  LIVE_ORDER_REPLAY_JSON="$(jq '{mode, live_orders_total, dual_bounds, queue_position, matrix, orders, agree, filled_live, filled_live_agree, replay_only_fills, queue_off_summary}' "$LIVE_REPLAY_REPORT")"
  tmp_summary="$(mktemp "${SUMMARY_FILE}.XXXXXX.tmp")"
  jq -nc \
    --arg runId "$RUN_ID" \
    --arg status "done" \
    --arg commitSha "$RESOLVED_SHA" \
    --arg envPrefix "$ENV_PREFIX" \
    --arg bootId "$BOOT_ID" \
    --argjson sinceHours "$SINCE_HOURS" \
    --arg config "$CONFIG" \
    --arg versus "$VERSUS" \
    --argjson heapMb "$HEAP_MB" \
    --argjson waveMb "$WAVE_MB" \
    --arg replayEngine "$REPLAY_ENGINE" \
    --argjson parityPeakKb "$LIVE_REPLAY_PEAK_KB" \
    --argjson liveOrderReplay "$LIVE_ORDER_REPLAY_JSON" \
    --slurpfile sync "$SYNC_JSON" \
    --argjson durationSeconds "$DURATION_SECONDS" \
    --arg startedAt "$STARTED_AT" \
    --arg finishedAt "$FINISHED_AT" \
    '{
      runId: $runId,
      status: $status,
      commitSha: (if $commitSha == "" then null else $commitSha end),
      envPrefix: $envPrefix,
      bootId: $bootId,
      sinceHours: $sinceHours,
      config: $config,
      versus: $versus,
      heapMb: $heapMb,
      waveMb: $waveMb,
      replayEngine: $replayEngine,
      catalogHealth: null,
      sidecarPeakKb: null,
      catalogArms: null,
      waves: 0,
      maxWaveBytes: 0,
      convertPeakKb: null,
      replayPeakKb: null,
      parityPeakKb: $parityPeakKb,
      parityExit: 0,
      parityStatus: "skipped",
      parityCacheHits: 0,
      parityBootsChecked: 0,
      tapeReusedObjects: ($sync[0].reusedObjects // 0),
      tapeDownloadedObjects: ($sync[0].downloadedObjects // 0),
      tapeEvictedRoots: ($sync[0].evictedRoots // 0),
      tapeCacheBytes: ($sync[0].cacheBytes // 0),
      captureCacheHits: 0,
      captureCacheMisses: 0,
      captureCacheBytes: 0,
      patchSha256: null,
      patchedFiles: [],
      parity: null,
      liveOrderReplay: $liveOrderReplay,
      tapeBytes: ($sync[0].selectedBytes // 0),
      tapeObjects: ($sync[0].selectedObjects // 0),
      roots: (($sync[0].roots // []) | map({root, objects, bytes, newest})),
      plannerSummary: [],
      durationSeconds: $durationSeconds,
      setupSeconds: 0,
      replaySeconds: $durationSeconds,
      startedAt: $startedAt,
      finishedAt: $finishedAt
    }' > "$tmp_summary"
  mv "$tmp_summary" "$SUMMARY_FILE"
  write_status "done" "done"
  echo "[backtest] DONE liveOrdersReplay runId=${RUN_ID} duration=${DURATION_SECONDS}s"
  exit 0
fi

# Per-boot parity marker check (keyed by bootId + nautilus_trader version + replay_tape.py sha256 + manifestDigest).
NAUTILUS_VER="$("$PY_BIN" -c 'import importlib.metadata; print(importlib.metadata.version("nautilus_trader"))' 2>/dev/null || echo "unknown")"
PARITY_PLAN_JSON="${WORK_DIR}/parity-plan.json"
PARITY_ERR="${WORK_DIR}/parity-plan.err"
if ! "$PY_BIN" -I "$SCRIPT_DIR/sandbox_backtest_cache.py" parity-plan \
  --sync-json "$SYNC_JSON" \
  --parity-dir "$PARITY_CACHE_DIR" \
  --replay-tape "$REPO_DIR/sidecars/paper-trader/replay_tape.py" \
  --nautilus-version "$NAUTILUS_VER" \
  --skip-parity "$SKIP_PARITY" \
  --force-parity "$FORCE_PARITY" > "$PARITY_PLAN_JSON" 2> "$PARITY_ERR"; then
  code="$(jq -r '.errorCode // "invalid_request"' "$PARITY_ERR" 2>/dev/null || echo "invalid_request")"
  msg="$(jq -r '.message // "failed to plan parity"' "$PARITY_ERR" 2>/dev/null || echo "failed to plan parity")"
  fail_with "$code" "$msg" 1
fi
PARITY_STATUS="$(jq -r '.status' "$PARITY_PLAN_JSON")"
PARITY_CACHE_HITS="$(jq -r '.cacheHits // 0' "$PARITY_PLAN_JSON")"
PARITY_BOOTS_CHECKED="$(jq -r '.bootsChecked // 0' "$PARITY_PLAN_JSON")"
mapfile -t PARITY_ROOTS < <(jq -r '.bootsToRun[].path' "$PARITY_PLAN_JSON")

PARITY_EXIT=0
if [ "${#PARITY_ROOTS[@]}" -gt 0 ]; then
  write_status "running" "replay_tape"
  if ! run_timed "${WORK_DIR}/parity-rss.txt" "$PY_BIN" "$REPO_DIR/sidecars/paper-trader/replay_tape.py" \
    "${PARITY_ROOTS[@]}" --json "$REPLAY_JSON" --md "$REPLAY_MD" > /dev/null; then
    PARITY_EXIT=1
    echo "[backtest] WARNING: replay_tape.py exited non-zero; continuing to planner replay" >&2
  fi
  if [ "$NAUTILUS_VER" != "unknown" ]; then
    "$PY_BIN" -I "$SCRIPT_DIR/sandbox_backtest_cache.py" parity-record \
      --plan-json "$PARITY_PLAN_JSON" \
      --parity-dir "$PARITY_CACHE_DIR" \
      --replay-tape "$REPO_DIR/sidecars/paper-trader/replay_tape.py" \
      --nautilus-version "$NAUTILUS_VER" \
      --report-json "$REPLAY_JSON" \
      --parity-exit "$PARITY_EXIT" > /dev/null || echo "[backtest] WARNING: failed to record parity marker" >&2
  fi
fi

GAMMA_CACHE="${CACHE_DIR}/gamma-cache.json"
NODE_BIN_DIR="$(dirname "$(command -v node 2>/dev/null || echo /usr/local/bin/node)")"
SAFE_REPLAY_PATH="${NODE_BIN_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export NODE_OPTIONS="--max-old-space-size=${HEAP_MB}"

# Never allow candidate/child processes to see write, AWS, API, or DB credentials either.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN POLY_TAPE_S3_WRITE_KEY_ID POLY_TAPE_S3_WRITE_SECRET EXECD_ACCESS_TOKEN NODE_AI_OPERATOR_KEY GITHUB_TOKEN COGNI_NODE_API_KEY DATABASE_URL || true

realpath_py() {
  "$PY_BIN" -I -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"
}

verify_clean_permission_dirs() {
  local v_err="${WORK_DIR}/verify-clean-dirs.err"
  local vrc=0
  env -i PATH="$SAFE_REPLAY_PATH" "$PY_BIN" -I "$SCRIPT_DIR/sandbox_patch_guard.py" verify-clean-dirs "$@" > /dev/null 2> "$v_err" || vrc=$?
  if [ "$vrc" -ne 0 ]; then
    local vcode vmsg
    vcode="$(jq -r '.errorCode // empty' "$v_err" 2>/dev/null || true)"
    [ -n "$vcode" ] || vcode="unsupported_candidate"
    vmsg="$(jq -r '.message // empty' "$v_err" 2>/dev/null || true)"
    [ -n "$vmsg" ] || vmsg="node --permission directory failed symlink/type verification"
    fail_with "$vcode" "$vmsg" 1
  fi
}

bundle_candidate_entry() {
  local entry_rel="$1" out_mjs="$2"
  local b_json="${WORK_DIR}/bundle.json"
  local b_err="${WORK_DIR}/bundle.err"
  local brc=0
  env -i PATH="$SAFE_REPLAY_PATH" "$CANDIDATE_NODE_BIN" "$SCRIPT_DIR/sandbox_bundle_candidate.mjs" \
    --repo "$CANDIDATE_REPO" \
    --node-cache "$NODE_CACHE" \
    --entry "$entry_rel" \
    --out "$out_mjs" > "$b_json" 2> "$b_err" || brc=$?
  if [ "$brc" -ne 0 ]; then
    local bcode bmsg
    bcode="$(jq -r '.errorCode // empty' "$b_err" 2>/dev/null || true)"
    if [ -z "$bcode" ]; then
      case "$brc" in
        10) bcode="patch_outside_allowlist" ;;
        12) bcode="unsupported_candidate" ;;
        *) bcode="patch_apply_failed" ;;
      esac
    fi
    bmsg="$(jq -r '.message // empty' "$b_err" 2>/dev/null || true)"
    [ -n "$bmsg" ] || bmsg="$(scrub_tail "$b_err")"
    [ -n "$bmsg" ] || bmsg="candidate bundle failed (rc=${brc})"
    fail_with "$bcode" "$bmsg" 1
  fi
}

copy_clean_input_file() {
  local src="$1" dst="$2"
  if [ -L "$src" ] || [ ! -f "$src" ]; then
    fail_with "unsupported_candidate" "candidate input file must be a regular non-symlink file: $src" 1
  fi
  cp "$src" "$dst"
  chmod 0444 "$dst"
}

REPLAY_REPO_DIR="$REPO_DIR"
prepare_candidate_isolation() {
  # Fail closed early if candidatePatch metadata exists without a regular candidate.patch file.
  if [ -n "$PATCH_SHA256" ] && { [ ! -f "$PATCH_FILE" ] || [ -L "$PATCH_FILE" ]; }; then
    fail_with "patch_apply_failed" "request references patchSha256 but candidate.patch is missing" 1
  fi
  if [ -L "$PATCH_FILE" ]; then
    fail_with "patch_apply_failed" "candidate.patch must not be a symlink" 1
  fi
  if [ ! -f "$PATCH_FILE" ]; then
    return 0
  fi

  CANDIDATE_ACTIVE=1
  CANDIDATE_REPO="${WORK_DIR}/candidate-repo"
  CANDIDATE_OUT="${WORK_DIR}/candidate-out"
  mkdir -p "$CANDIDATE_OUT"
  PATCH_JSON="${WORK_DIR}/patch-prepare.json"
  PATCH_ERR="${WORK_DIR}/patch-prepare.err"
  local prc=0
  "$PY_BIN" -I "$SCRIPT_DIR/sandbox_patch_guard.py" prepare \
    --repo "$REPO_DIR" \
    --patch "$PATCH_FILE" \
    --out "$CANDIDATE_REPO" > "$PATCH_JSON" 2> "$PATCH_ERR" || prc=$?
  if [ "$prc" -ne 0 ]; then
    local pcode pmsg
    pcode="$(jq -r '.errorCode // empty' "$PATCH_ERR" 2>/dev/null || true)"
    if [ -z "$pcode" ]; then
      case "$prc" in
        10) pcode="patch_outside_allowlist" ;;
        12) pcode="unsupported_candidate" ;;
        *) pcode="patch_apply_failed" ;;
      esac
    fi
    pmsg="$(jq -r '.message // empty' "$PATCH_ERR" 2>/dev/null || true)"
    [ -n "$pmsg" ] || pmsg="candidate patch validation or apply failed"
    fail_with "$pcode" "$pmsg" 1
  fi
  local actual_patch_sha
  actual_patch_sha="$(jq -r '.sha256 // ""' "$PATCH_JSON")"
  if [ -n "$PATCH_SHA256" ] && [ "$actual_patch_sha" != "$PATCH_SHA256" ]; then
    fail_with "patch_apply_failed" "candidate.patch sha256 mismatch" 1
  fi
  PATCH_SHA256="$actual_patch_sha"
  PATCHED_FILES_JSON="$(jq -c '.files // []' "$PATCH_JSON")"

  ISOLATION_JSON="${WORK_DIR}/patch-isolation.json"
  ISOLATION_ERR="${WORK_DIR}/patch-isolation.err"
  if ! env -i PATH="$SAFE_REPLAY_PATH" "$PY_BIN" -I "$SCRIPT_DIR/sandbox_patch_guard.py" check-isolation --exclude-dir "$CACHE_DIR" --allow-node-permission > "$ISOLATION_JSON" 2> "$ISOLATION_ERR"; then
    local icode imsg
    icode="$(jq -r '.errorCode // empty' "$ISOLATION_ERR" 2>/dev/null || true)"
    [ -n "$icode" ] || icode="unsupported_candidate"
    imsg="$(jq -r '.message // empty' "$ISOLATION_ERR" 2>/dev/null || true)"
    [ -n "$imsg" ] || imsg="candidate secret isolation could not be verified"
    fail_with "$icode" "$imsg" 1
  fi
  CANDIDATE_ISOLATION_MODE="$(jq -r '.mode // ""' "$ISOLATION_JSON")"
  case "$CANDIDATE_ISOLATION_MODE" in
    drop_uid|non_root|node_permission) ;;
    *) fail_with "unsupported_candidate" "unexpected candidate isolation mode: ${CANDIDATE_ISOLATION_MODE:-empty}" 1 ;;
  esac
  CANDIDATE_NODE_BIN="$(jq -r '.nodeBin // ""' "$ISOLATION_JSON")"
  if [ "$CANDIDATE_ISOLATION_MODE" = "node_permission" ]; then
    if [ -z "$CANDIDATE_NODE_BIN" ] || [[ "$CANDIDATE_NODE_BIN" != /* ]] || [ ! -x "$CANDIDATE_NODE_BIN" ]; then
      fail_with "unsupported_candidate" "node_permission mode requires an absolute executable nodeBin" 1
    fi
    CANDIDATE_BUNDLE_DIR="${WORK_DIR}/candidate-bundle"
    rm -rf "$CANDIDATE_BUNDLE_DIR"
    mkdir -p "$CANDIDATE_BUNDLE_DIR"
    chmod 0700 "$CANDIDATE_BUNDLE_DIR" "$CANDIDATE_OUT"
  fi
  echo "[backtest] candidate isolation mode=${CANDIDATE_ISOLATION_MODE}"
  mapfile -t CANDIDATE_DROP_PREFIX < <(jq -r '.dropPrefix[]' "$ISOLATION_JSON")
  CANDIDATE_DROP_UID="$(jq -r '.dropUid // ""' "$ISOLATION_JSON")"
  CANDIDATE_DROP_GID="$(jq -r '.dropGid // ""' "$ISOLATION_JSON")"
  if [ "$CANDIDATE_ISOLATION_MODE" != "node_permission" ]; then
    ln -sfn "${NODE_CACHE}/node_modules" "${CANDIDATE_REPO}/node_modules"
  fi
  if [ "${#CANDIDATE_DROP_PREFIX[@]}" -gt 0 ]; then
    # Traverse-only ancestors + explicit private modes keep run files, pinned repo, and caches unreadable by candidate UID.
    chmod 0711 "$BACKTEST_ROOT" "${BACKTEST_ROOT}/runs" "$RUN_DIR" "$WORK_DIR" "$CACHE_DIR"
    chmod 0600 "$RUN_DIR/request.json" "$RUN_DIR/manifest.json" "$RUN_DIR/status.json" "$RUN_DIR/stdout.log" "$RUN_DIR/pid" "$PATCH_FILE" "$GAMMA_CACHE" "${CACHE_DIR}/binance-klines-cache.json" 2>/dev/null || true
    chmod 0700 "$REPO_DIR" "$TAPE_CACHE_DIR" "$CAPTURE_CACHE_DIR" "$PARITY_CACHE_DIR" "$VENV_DIR" 2>/dev/null || true
    chmod -R a+rX "$CANDIDATE_REPO" "$NODE_CACHE"
    chown -R "${CANDIDATE_DROP_UID}:${CANDIDATE_DROP_GID}" "$CANDIDATE_OUT"
    chmod 0700 "$CANDIDATE_OUT"
    printf '%s\n' "$CANDIDATE_DROP_UID" > "${RUN_DIR}/candidate-drop.uid"
    chmod 600 "${RUN_DIR}/candidate-drop.uid"
  fi
  REPLAY_REPO_DIR="$CANDIDATE_REPO"
}

CONVERT_RSS_FILES=()
REPLAY_RSS_FILES=()
capture_hits=0
capture_misses=0
capture_cache_bytes=0
max_wave_bytes=0
waves=0

if [ "$REPLAY_ENGINE" = "catalog" ]; then
  # Direct Nautilus PAPER_FEED=catalog replay skips Parquet->JSONL conversion and capture cache.
  ROOTS_CSV="$(jq -r '[.roots[].path | select(type == "string" and length > 0)] | join(",")' "$SYNC_JSON")"
  if [ -z "$ROOTS_CSV" ]; then
    fail_with "no_tape_roots" "no synced tape roots available for catalog replay" 1
  fi

  echo "[backtest] phase=sync elapsed=$(( $(date +%s) - STARTED_EPOCH ))s"
  write_status "running" "catalog_meta"
  CATALOG_META_JSON="${WORK_DIR}/catalog-meta.json"
  CATALOG_META_ERR="${WORK_DIR}/catalog-meta.err"
  meta_cmd=("$PY_BIN" -I "$SCRIPT_DIR/catalog_replay_meta.py" --roots "$ROOTS_CSV" --out "$CATALOG_META_JSON")
  if [ "$SKIP_GAMMA_REFRESH" != "1" ]; then
    mkdir -p "$CACHE_DIR"
    meta_cmd+=(--gamma-cache "$GAMMA_CACHE" --refresh-gamma)
  elif [ -f "$GAMMA_CACHE" ] && [ ! -L "$GAMMA_CACHE" ]; then
    meta_cmd+=(--gamma-cache "$GAMMA_CACHE")
  fi
  BINANCE_KLINES_CACHE="${CACHE_DIR}/binance-klines-cache.json"
  if printf '%s;%s' "$CONFIG" "$VERSUS" | grep -qE '(^|[,;])cryptoFairMode=rv_svi_total_var_ensemble([,;]|$)'; then
    if [ "$SKIP_GAMMA_REFRESH" != "1" ]; then
      mkdir -p "$CACHE_DIR"
      meta_cmd+=(--binance-klines-cache "$BINANCE_KLINES_CACHE" --refresh-binance-klines)
    elif [ -f "$BINANCE_KLINES_CACHE" ] && [ ! -L "$BINANCE_KLINES_CACHE" ]; then
      meta_cmd+=(--binance-klines-cache "$BINANCE_KLINES_CACHE")
    fi
  fi
  if [ -n "$CONDITIONS_FILE" ]; then
    meta_cmd+=(--conditions-file "$CONDITIONS_FILE")
  fi
  if ! (
    unset POLY_TAPE_S3_READ_KEY_ID POLY_TAPE_S3_READ_SECRET POLY_TAPE_S3_WRITE_KEY_ID POLY_TAPE_S3_WRITE_SECRET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN SANDBOX_EXECD_TOKEN EXECD_ACCESS_TOKEN NODE_AI_OPERATOR_KEY GH_TOKEN GITHUB_TOKEN COGNI_NODE_API_KEY DATABASE_URL || true
    "${meta_cmd[@]}"
  ) 2> "$CATALOG_META_ERR"; then
    meta_tail="$(scrub_tail "$CATALOG_META_ERR")"
    fail_with "replay_failed" "catalog_replay_meta.py failed${meta_tail:+: $meta_tail}" 1
  fi
  if [ -f "$GAMMA_CACHE" ] && [ ! -L "$GAMMA_CACHE" ]; then
    chmod 0600 "$GAMMA_CACHE" 2>/dev/null || true
  fi
  if [ -f "$BINANCE_KLINES_CACHE" ] && [ ! -L "$BINANCE_KLINES_CACHE" ]; then
    chmod 0600 "$BINANCE_KLINES_CACHE" 2>/dev/null || true
  fi
  # Emit loud warning immediately from trusted $CATALOG_META_JSON regardless of downstream replay health.
  if [ -f "$CATALOG_META_JSON" ] && [ ! -L "$CATALOG_META_JSON" ]; then
    python3 -I - "$CATALOG_META_JSON" <<'PY' >&2 || true
import json, sys
try:
    data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
except Exception:
    sys.exit(0)
gr = data.get("gammaRefresh") if isinstance(data, dict) else None
if isinstance(gr, dict) and gr.get("ok") is False:
    print(
        f"[backtest] WARNING: gamma_refresh failed (errors={gr.get('errors')} settled={gr.get('settled')} total={gr.get('total')}); settledMarkets may be undercounted",
    )
PY
  fi

  prepare_candidate_isolation
  if [ "$CANDIDATE_ACTIVE" -eq 1 ] && [ "${#CANDIDATE_DROP_PREFIX[@]}" -gt 0 ]; then
    # Non-secret market/condition metadata only; readable by candidate UID through 0711 $WORK_DIR.
    chmod 0644 "$CATALOG_META_JSON"
  fi

  echo "[backtest] phase=catalog_meta elapsed=$(( $(date +%s) - STARTED_EPOCH ))s"
  write_status "running" "catalog_replay"
  if [ -n "$CATALOG_WORKERS_ENV" ]; then
    [[ "$CATALOG_WORKERS_ENV" =~ ^[0-9]+$ ]] && [ "$CATALOG_WORKERS_ENV" -ge 1 ] && [ "$CATALOG_WORKERS_ENV" -le 16 ] || fail_with "invalid_request" "BACKTEST_CATALOG_WORKERS must be 1..16" 1
  fi
  if [ -n "$CANDIDATE_CATALOG_TIMEOUT_OVERRIDE_S" ]; then
    [[ "$CANDIDATE_CATALOG_TIMEOUT_OVERRIDE_S" =~ ^[0-9]+$ ]] && [ "$CANDIDATE_CATALOG_TIMEOUT_OVERRIDE_S" -ge 1 ] && [ "$CANDIDATE_CATALOG_TIMEOUT_OVERRIDE_S" -le 14400 ] || fail_with "invalid_request" "BACKTEST_CANDIDATE_CATALOG_TIMEOUT_S must be an integer 1..14400" 1
  fi
  [[ "$RSS_POLL_SECONDS" =~ ^[0-9]+$ ]] || RSS_POLL_SECONDS=5

  RSS_RESOLVE_JSON=""
  if ! RSS_RESOLVE_JSON="$(python3 -I - <<'PY'
import json, os, sys
from pathlib import Path

ONE_PIB = 1 << 50

def read_int(path_str):
    try:
        raw = Path(path_str).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw or raw == "max":
        return None
    try:
        val = int(raw)
    except ValueError:
        return None
    if val <= 0 or val >= ONE_PIB:
        return None
    return val

mem_v2 = os.environ.get("BACKTEST_CGROUP_MEMORY_MAX_FILE", "/sys/fs/cgroup/memory.max")
mem_v1 = os.environ.get("BACKTEST_CGROUP_MEMORY_V1_FILE", "/sys/fs/cgroup/memory/memory.limit_in_bytes")
mem_bytes = read_int(mem_v2)
if mem_bytes is None:
    mem_bytes = read_int(mem_v1)
cgroup_mem_mb = (mem_bytes // (1024 * 1024)) if mem_bytes is not None else None

if cgroup_mem_mb is not None and cgroup_mem_mb > 4096:
    default_prelaunch = max(3072, min(24576, (cgroup_mem_mb * 75) // 100))
    default_kill = max(3328, min(26624, (cgroup_mem_mb * 82) // 100))
else:
    default_prelaunch = 3072
    default_kill = 3328

def parse_override(name, default_val):
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default_val
    if not raw.isdigit():
        sys.stderr.write(f"{name} must be an integer between 1024 and 65536\n")
        sys.exit(1)
    val = int(raw)
    if val < 1024 or val > 65536:
        sys.stderr.write(f"{name} must be an integer between 1024 and 65536\n")
        sys.exit(1)
    return val

prelaunch = parse_override("BACKTEST_RSS_PRELAUNCH_LIMIT_MB", default_prelaunch)
kill = parse_override("BACKTEST_RSS_RUNTIME_KILL_MB", default_kill)
if kill < prelaunch:
    sys.stderr.write(f"BACKTEST_RSS_RUNTIME_KILL_MB ({kill}) must be >= BACKTEST_RSS_PRELAUNCH_LIMIT_MB ({prelaunch})\n")
    sys.exit(1)

warnings = []
if cgroup_mem_mb is not None and kill >= cgroup_mem_mb:
    warnings.append(f"BACKTEST_RSS_RUNTIME_KILL_MB ({kill} MiB) >= container cgroup memory limit ({cgroup_mem_mb} MiB)")

print(json.dumps({
    "cgroupMemMb": cgroup_mem_mb,
    "prelaunchMb": prelaunch,
    "killMb": kill,
    "warnings": warnings,
}))
PY
  )"; then
    fail_with "invalid_request" "invalid catalog RSS budget configuration" 1
  fi
  CATALOG_RSS_PRELAUNCH_LIMIT_MB="$(jq -r '.prelaunchMb' <<<"$RSS_RESOLVE_JSON")"
  CATALOG_RSS_RUNTIME_KILL_MB="$(jq -r '.killMb' <<<"$RSS_RESOLVE_JSON")"
  while IFS= read -r rss_warn; do
    [ -n "$rss_warn" ] && echo "[backtest] WARNING: $rss_warn" >&2
  done < <(jq -r '.warnings[]? // empty' <<<"$RSS_RESOLVE_JSON")

  SHARD_PLAN_JSON="${WORK_DIR}/shard-plan.json"
  if ! python3 -I - "$CATALOG_META_JSON" "$SHARD_PLAN_JSON" "$WORK_DIR" "$CATALOG_WORKERS_ENV" "$CATALOG_BASE_SIDECAR_MB" "$CATALOG_MB_PER_MARKET" "$CATALOG_TS_CLIENT_MB" "$CATALOG_RSS_PRELAUNCH_LIMIT_MB" "$CONDITIONS_FILE" <<'PY'
import json, math, os, re, sys
from collections import defaultdict
from pathlib import Path

meta_path, out_path, work_dir, workers_env = sys.argv[1:5]
base_mb, mb_per_mkt, ts_mb, limit_mb = (int(x) for x in sys.argv[5:9])
conditions_file = sys.argv[9] if len(sys.argv) > 9 else ""
cond_re = re.compile(r"^0x[0-9a-f]{64}$")

meta = json.loads(Path(meta_path).read_text(encoding="utf-8"))
markets = meta.get("markets") if isinstance(meta, dict) and isinstance(meta.get("markets"), list) else []
if conditions_file:
    cond_payload = json.loads(Path(conditions_file).read_text(encoding="utf-8"))
    allowed = {
        str(c).strip().lower()
        for c in (cond_payload.get("conditions") or [])
        if isinstance(c, str)
    }
    markets = [
        m for m in markets
        if isinstance(m, dict) and str(m.get("conditionId") or "").strip().lower() in allowed
    ]
    if not markets:
        sys.stderr.write("no recorded markets matched dataset conditions\n")
        sys.exit(1)
    meta["markets"] = markets
    Path(meta_path).write_text(json.dumps(meta) + "\n", encoding="utf-8")
event_bytes_raw = meta.get("eventBytes") if isinstance(meta, dict) and isinstance(meta.get("eventBytes"), dict) else {}

def detect_effective_cpus():
    cpu_v2 = os.environ.get("BACKTEST_CGROUP_CPU_MAX_FILE", "/sys/fs/cgroup/cpu.max")
    try:
        parts = Path(cpu_v2).read_text(encoding="utf-8").strip().split()
        if len(parts) == 2 and parts[0] != "max":
            quota, period = int(parts[0]), int(parts[1])
            if quota > 0 and period > 0:
                return max(1, quota // period)
    except (OSError, ValueError):
        pass
    q_v1 = os.environ.get("BACKTEST_CGROUP_CPU_V1_QUOTA_FILE", "/sys/fs/cgroup/cpu/cpu.cfs_quota_us")
    p_v1 = os.environ.get("BACKTEST_CGROUP_CPU_V1_PERIOD_FILE", "/sys/fs/cgroup/cpu/cpu.cfs_period_us")
    try:
        quota = int(Path(q_v1).read_text(encoding="utf-8").strip())
        period = int(Path(p_v1).read_text(encoding="utf-8").strip())
        if quota > 0 and period > 0:
            return max(1, quota // period)
    except (OSError, ValueError):
        pass
    return max(1, os.cpu_count() or 1)

if workers_env:
    req_workers = max(1, min(16, int(workers_env)))
else:
    eff_cpus = detect_effective_cpus()
    if limit_mb <= 3072:
        req_workers = min(2, eff_cpus)
    else:
        req_workers = min(8, max(1, eff_cpus - 1 if eff_cpus >= 6 else eff_cpus))

groups = defaultdict(list)
for m in markets:
    if not isinstance(m, dict):
        continue
    cond = str(m.get("conditionId") or "").strip().lower()
    if not cond:
        continue
    slug = str(m.get("eventSlug") or cond)
    groups[slug].append((cond, m))

weights = {}
for slug, items in groups.items():
    eb = event_bytes_raw.get(slug)
    if isinstance(eb, (int, float)) and not isinstance(eb, bool) and math.isfinite(eb) and eb > 0:
        weights[slug] = int(eb)
    else:
        mbytes = sum(
            int(m.get("bytes") or 0)
            for _, m in items
            if isinstance(m.get("bytes"), (int, float))
            and not isinstance(m.get("bytes"), bool)
            and math.isfinite(m.get("bytes"))
            and m.get("bytes") > 0
        )
        weights[slug] = mbytes if mbytes > 0 else len(items)

def pack(k):
    bins = [{"index": i, "weight": 0, "marketCount": 0, "eventSlugs": [], "conditions": []} for i in range(k)]
    for slug in sorted(groups.keys(), key=lambda s: (-weights[s], s)):
        items = groups[slug]
        target = min(bins, key=lambda b: (b["weight"], b["marketCount"], b["index"]))
        target["weight"] += weights[slug]
        target["marketCount"] += len(items)
        target["eventSlugs"].append(slug)
        for cond, _ in items:
            target["conditions"].append(cond)
    for b in bins:
        b["eventSlugs"].sort()
        b["conditions"] = sorted(set(b["conditions"]))
    est = sum(base_mb + b["marketCount"] * mb_per_mkt for b in bins) + ts_mb
    return bins, est

k = min(req_workers, max(1, len(groups)))
bins, est_mb = pack(k)
all_hex = all(cond_re.fullmatch(c) for b in bins for c in b["conditions"])
warning = None
throttled = False
exceeds_limit = False

if k > 1 and not all_hex:
    warning = "non-hex conditionId detected in metadata; forcing workers=1"
    k = 1
    bins, est_mb = pack(1)
    throttled = True

if est_mb > limit_mb and k > 1:
    old_k, old_est = k, est_mb
    while k > 1 and est_mb > limit_mb:
        k -= 1
        bins, est_mb = pack(k)
    throttled = True
    warning = f"estimated RSS {old_est} MiB for {old_k} shards exceeds {limit_mb} MiB limit; auto-throttled to workers={k} ({est_mb} MiB)"

if est_mb > limit_mb:
    exceeds_limit = True
    warning = f"estimated RSS {est_mb} MiB for {len(markets)} markets (workers={k}) exceeds {limit_mb} MiB pre-launch limit"

shard_files = []
if k > 1:
    for b in bins:
        sf = Path(work_dir) / f"shard-conditions-{b['index']}.json"
        sf.write_text(json.dumps({"schemaVersion": 1, "conditions": b["conditions"]}) + "\n", encoding="utf-8")
        shard_files.append(str(sf))

plan = {
    "workers": k,
    "totalMarkets": len(markets),
    "estimatedMb": est_mb,
    "throttled": throttled,
    "exceedsLimit": exceeds_limit,
    "warning": warning,
    "shardFiles": shard_files,
    "shards": bins,
}
Path(out_path).write_text(json.dumps(plan) + "\n", encoding="utf-8")
PY
  then
    fail_with "replay_failed" "failed to plan catalog replay shards" 1
  fi

  SHARD_EXCEEDS="$(jq -r '.exceedsLimit' "$SHARD_PLAN_JSON")"
  SHARD_WARNING="$(jq -r '.warning // empty' "$SHARD_PLAN_JSON")"
  if [ "$SHARD_EXCEEDS" = "true" ]; then
    fail_with "memory_budget_exceeded" "${SHARD_WARNING:-catalog replay exceeds pre-launch RSS budget}" 1
  fi
  if [ -n "$SHARD_WARNING" ]; then
    echo "[backtest] WARNING: $SHARD_WARNING" >&2
  fi

  SHARD_COUNT="$(jq -r '.workers' "$SHARD_PLAN_JSON")"
  SHARD_TOTAL_MARKETS_LOG="$(jq -r '.totalMarkets // 0' "$SHARD_PLAN_JSON")"
  SHARD_EST_MB="$(jq -r '.estimatedMb // 0' "$SHARD_PLAN_JSON")"
  echo "[backtest] catalog shard plan: workers=${SHARD_COUNT} markets=${SHARD_TOTAL_MARKETS_LOG} estRssMb=${SHARD_EST_MB} limitMb=${CATALOG_RSS_PRELAUNCH_LIMIT_MB} killMb=${CATALOG_RSS_RUNTIME_KILL_MB}" >&2
  CATALOG_URLS=()
  CATALOG_COND_FILES=()
  CATALOG_LOGS=()
  USED_PORTS=" "
  for ((si=0; si<SHARD_COUNT; si++)); do
    if [ "$SHARD_COUNT" -eq 1 ]; then
      SIDECAR_TMP="${WORK_DIR}/sidecar-tmp"
      shard_log="${WORK_DIR}/catalog-sidecar.log"
      shard_cond_file="$CONDITIONS_FILE"
      if [ -n "$shard_cond_file" ] && [ "$CANDIDATE_ACTIVE" -eq 1 ] && [ "${#CANDIDATE_DROP_PREFIX[@]}" -gt 0 ]; then
        chmod 0644 "$shard_cond_file"
      fi
    else
      SIDECAR_TMP="${WORK_DIR}/sidecar-tmp-${si}"
      shard_log="${WORK_DIR}/catalog-sidecar-${si}.log"
      shard_cond_file="$(jq -r ".shardFiles[$si]" "$SHARD_PLAN_JSON")"
      if [ "$CANDIDATE_ACTIVE" -eq 1 ] && [ "${#CANDIDATE_DROP_PREFIX[@]}" -gt 0 ]; then
        chmod 0644 "$shard_cond_file"
      fi
    fi
    mkdir -p "$SIDECAR_TMP"
    chmod 0700 "$SIDECAR_TMP"
    install -m 600 /dev/null "$shard_log"
    CATALOG_LOGS+=("$shard_log")
    shard_port=""
    for _attempt in 1 2 3 4 5; do
      cand_port="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
      case "$USED_PORTS" in
        *" ${cand_port} "*) continue ;;
        *) shard_port="$cand_port"; USED_PORTS="${USED_PORTS}${cand_port} "; break ;;
      esac
    done
    [ -n "$shard_port" ] || { stop_catalog_sidecar; fail_with "replay_failed" "failed to allocate loopback port for shard ${si}" 1; }
    CATALOG_URLS+=("http://127.0.0.1:${shard_port}")
    if [ -n "$shard_cond_file" ]; then
      CATALOG_COND_FILES+=("$shard_cond_file")
      (cd "$REPO_DIR/sidecars/paper-trader" && exec env -i PATH="$SAFE_REPLAY_PATH" HOME="$SIDECAR_TMP" TMPDIR="$SIDECAR_TMP" PAPER_FEED=catalog PAPER_CATALOG_BOOT_MODE="$BOOT_CONTINUITY_MODE" PAPER_CATALOG_ROOTS="$ROOTS_CSV" PAPER_CATALOG_CONDITIONS_FILE="$shard_cond_file" PAPER_CATALOG_STORAGE_OPTIONS="" PAPER_RECORD_URI="" "$PY_BIN" -m uvicorn server:app --host 127.0.0.1 --port "$shard_port" --log-level warning) > "$shard_log" 2>&1 &
    else
      (cd "$REPO_DIR/sidecars/paper-trader" && exec env -i PATH="$SAFE_REPLAY_PATH" HOME="$SIDECAR_TMP" TMPDIR="$SIDECAR_TMP" PAPER_FEED=catalog PAPER_CATALOG_BOOT_MODE="$BOOT_CONTINUITY_MODE" PAPER_CATALOG_ROOTS="$ROOTS_CSV" PAPER_CATALOG_STORAGE_OPTIONS="" PAPER_RECORD_URI="" "$PY_BIN" -m uvicorn server:app --host 127.0.0.1 --port "$shard_port" --log-level warning) > "$shard_log" 2>&1 &
    fi
    CATALOG_SIDECAR_PIDS+=("$!")
  done

  for ((si=0; si<SHARD_COUNT; si++)); do
    spid="${CATALOG_SIDECAR_PIDS[$si]}"
    surl="${CATALOG_URLS[$si]}"
    slog="${CATALOG_LOGS[$si]}"
    ready=0
    deadline=$(( $(date +%s) + 30 ))
    while :; do
      if ! kill -0 "$spid" 2>/dev/null; then
        break
      fi
      if python3 -I -c 'import sys, urllib.request
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
try:
    with opener.open(sys.argv[1], timeout=1) as resp:
        sys.exit(0 if 200 <= resp.status < 300 else 1)
except Exception:
    sys.exit(1)
' "${surl}/readyz"; then
        ready=1
        break
      fi
      if [ "$(date +%s)" -ge "$deadline" ]; then
        break
      fi
      sleep 0.2
    done
    if [ "$ready" -ne 1 ]; then
      sidecar_tail="$(scrub_tail "$slog")"
      stop_catalog_sidecar
      fail_with "replay_failed" "catalog sidecar shard ${si} failed to become ready${sidecar_tail:+: $sidecar_tail}" 1
    fi
  done

  echo "[backtest] phase=sidecar_ready elapsed=$(( $(date +%s) - STARTED_EPOCH ))s workers=${SHARD_COUNT}"
  : > "$PLANNER_OUT"
  rss_file="${WORK_DIR}/replay-rss-catalog.txt"
  REPLAY_RSS_FILES+=("$rss_file")
  if [ "$CANDIDATE_ACTIVE" -eq 1 ] && { [ "${#CANDIDATE_DROP_PREFIX[@]}" -gt 0 ] || [ "$CANDIDATE_ISOLATION_MODE" = "node_permission" ]; }; then
    CATALOG_JSON_OUT="${CANDIDATE_OUT}/catalog-report.json"
  else
    CATALOG_JSON_OUT="${WORK_DIR}/catalog-report.json"
  fi
  rm -f -- "$CATALOG_JSON_OUT"
  if [ "$CANDIDATE_ACTIVE" -eq 1 ] && [ "$CANDIDATE_ISOLATION_MODE" = "node_permission" ]; then
    CATALOG_BUNDLE_MJS="${CANDIDATE_BUNDLE_DIR}/catalog-replay.mjs"
    bundle_candidate_entry "scripts/quant/catalog-replay.ts" "$CATALOG_BUNDLE_MJS"
    CANDIDATE_INPUTS_DIR="${CANDIDATE_BUNDLE_DIR}/inputs"
    rm -rf "$CANDIDATE_INPUTS_DIR"
    mkdir -p "$CANDIDATE_INPUTS_DIR"
    chmod 0755 "$CANDIDATE_INPUTS_DIR"
    BUNDLE_META_JSON="${CANDIDATE_INPUTS_DIR}/catalog-meta.json"
    copy_clean_input_file "$CATALOG_META_JSON" "$BUNDLE_META_JSON"
    BUNDLE_DIR_REAL="$(realpath_py "$CANDIDATE_BUNDLE_DIR")"
    OUT_DIR_REAL="$(realpath_py "$CANDIDATE_OUT")"
    CATALOG_JSON_OUT="${OUT_DIR_REAL}/catalog-report.json"
    BUNDLE_META_REAL="${BUNDLE_DIR_REAL}/inputs/catalog-meta.json"
    if [ "$SHARD_COUNT" -eq 1 ]; then
      catalog_cmd=("$CANDIDATE_NODE_BIN" "--max-old-space-size=${HEAP_MB}" --permission "--allow-fs-read=${BUNDLE_DIR_REAL}" "--allow-fs-read=${OUT_DIR_REAL}" "--allow-fs-write=${OUT_DIR_REAL}" "${BUNDLE_DIR_REAL}/catalog-replay.mjs" --sidecar-url "${CATALOG_URLS[0]}" --meta "$BUNDLE_META_REAL" --config "$CONFIG" --versus "$VERSUS" --cycle-ms "$CYCLE_MS" ${STARTING_BALANCE_USDC:+--starting-balance-usdc "$STARTING_BALANCE_USDC"} --json-out "$CATALOG_JSON_OUT")
      if [ "$ALGORITHM_ID" != "poly.market-maker.two-sided" ]; then catalog_cmd+=(--algorithm-id "$ALGORITHM_ID"); fi
      if [ "$BOOT_CONTINUITY_MODE" != "reset" ]; then catalog_cmd+=(--boot-mode "$BOOT_CONTINUITY_MODE"); fi
      if [ "$SKIPPED_OVER_BUDGET_ROOTS" -gt 0 ]; then catalog_cmd+=(--skipped-over-budget-roots "$SKIPPED_OVER_BUDGET_ROOTS"); fi
      if [ -n "$CONDITIONS_FILE" ]; then
        BUNDLE_COND_JSON="${CANDIDATE_INPUTS_DIR}/conditions.json"
        copy_clean_input_file "$CONDITIONS_FILE" "$BUNDLE_COND_JSON"
        catalog_cmd+=(--conditions-file "${BUNDLE_DIR_REAL}/inputs/conditions.json")
      fi
    else
      URLS_CSV="$(IFS=,; echo "${CATALOG_URLS[*]}")"
      BUNDLE_COND_FILES=()
      for ((ci=0; ci<${#CATALOG_COND_FILES[@]}; ci++)); do
        c_dst="${CANDIDATE_INPUTS_DIR}/shard-conditions-${ci}.json"
        copy_clean_input_file "${CATALOG_COND_FILES[$ci]}" "$c_dst"
        BUNDLE_COND_FILES+=("${BUNDLE_DIR_REAL}/inputs/shard-conditions-${ci}.json")
      done
      CONDS_CSV="$(IFS=,; echo "${BUNDLE_COND_FILES[*]}")"
      catalog_cmd=("$CANDIDATE_NODE_BIN" "--max-old-space-size=${HEAP_MB}" --permission "--allow-fs-read=${BUNDLE_DIR_REAL}" "--allow-fs-read=${OUT_DIR_REAL}" "--allow-fs-write=${OUT_DIR_REAL}" "${BUNDLE_DIR_REAL}/catalog-replay.mjs" --sidecar-urls "$URLS_CSV" --shard-conditions-files "$CONDS_CSV" --meta "$BUNDLE_META_REAL" --config "$CONFIG" --versus "$VERSUS" --cycle-ms "$CYCLE_MS" ${STARTING_BALANCE_USDC:+--starting-balance-usdc "$STARTING_BALANCE_USDC"} --json-out "$CATALOG_JSON_OUT")
      if [ "$ALGORITHM_ID" != "poly.market-maker.two-sided" ]; then catalog_cmd+=(--algorithm-id "$ALGORITHM_ID"); fi
      if [ "$BOOT_CONTINUITY_MODE" != "reset" ]; then catalog_cmd+=(--boot-mode "$BOOT_CONTINUITY_MODE"); fi
      if [ "$SKIPPED_OVER_BUDGET_ROOTS" -gt 0 ]; then catalog_cmd+=(--skipped-over-budget-roots "$SKIPPED_OVER_BUDGET_ROOTS"); fi
    fi
    verify_clean_permission_dirs "$BUNDLE_DIR_REAL" "$OUT_DIR_REAL"
  elif [ "$SHARD_COUNT" -eq 1 ]; then
    catalog_cmd=("$TSX_BIN" "${REPLAY_REPO_DIR}/scripts/quant/catalog-replay.ts" --sidecar-url "${CATALOG_URLS[0]}" --meta "$CATALOG_META_JSON" --config "$CONFIG" --versus "$VERSUS" --cycle-ms "$CYCLE_MS" ${STARTING_BALANCE_USDC:+--starting-balance-usdc "$STARTING_BALANCE_USDC"} --json-out "$CATALOG_JSON_OUT")
    if [ "$ALGORITHM_ID" != "poly.market-maker.two-sided" ]; then catalog_cmd+=(--algorithm-id "$ALGORITHM_ID"); fi
    if [ "$BOOT_CONTINUITY_MODE" != "reset" ]; then catalog_cmd+=(--boot-mode "$BOOT_CONTINUITY_MODE"); fi
    if [ "$SKIPPED_OVER_BUDGET_ROOTS" -gt 0 ]; then catalog_cmd+=(--skipped-over-budget-roots "$SKIPPED_OVER_BUDGET_ROOTS"); fi
    if [ -n "$CONDITIONS_FILE" ]; then
      catalog_cmd+=(--conditions-file "$CONDITIONS_FILE")
    fi
  else
    URLS_CSV="$(IFS=,; echo "${CATALOG_URLS[*]}")"
    CONDS_CSV="$(IFS=,; echo "${CATALOG_COND_FILES[*]}")"
    catalog_cmd=("$TSX_BIN" "${REPLAY_REPO_DIR}/scripts/quant/catalog-replay.ts" --sidecar-urls "$URLS_CSV" --shard-conditions-files "$CONDS_CSV" --meta "$CATALOG_META_JSON" --config "$CONFIG" --versus "$VERSUS" --cycle-ms "$CYCLE_MS" ${STARTING_BALANCE_USDC:+--starting-balance-usdc "$STARTING_BALANCE_USDC"} --json-out "$CATALOG_JSON_OUT")
    if [ "$ALGORITHM_ID" != "poly.market-maker.two-sided" ]; then catalog_cmd+=(--algorithm-id "$ALGORITHM_ID"); fi
    if [ "$BOOT_CONTINUITY_MODE" != "reset" ]; then catalog_cmd+=(--boot-mode "$BOOT_CONTINUITY_MODE"); fi
    if [ "$SKIPPED_OVER_BUDGET_ROOTS" -gt 0 ]; then catalog_cmd+=(--skipped-over-budget-roots "$SKIPPED_OVER_BUDGET_ROOTS"); fi
  fi

  kill_pid_tree() {
    local root_pid="$1"
    [[ "$root_pid" =~ ^[1-9][0-9]*$ ]] || return 0
    python3 -I - "$root_pid" <<'PY' 2>/dev/null || true
import os, signal, subprocess, sys, time
from pathlib import Path

root = int(sys.argv[1])
me = os.getpid()

def snapshot_tree():
    children = {}
    proc = Path("/proc")
    if (proc / "self" / "stat").is_file():
        for entry in proc.iterdir():
            if not entry.name.isdigit():
                continue
            pid = int(entry.name)
            try:
                txt = (entry / "stat").read_text(errors="replace")
                rp = txt.rfind(")")
                if rp < 0:
                    continue
                fields = txt[rp + 2:].split()
                if len(fields) >= 2 and fields[1].isdigit():
                    children.setdefault(int(fields[1]), []).append(pid)
            except OSError:
                continue
    else:
        try:
            out = subprocess.check_output(["ps", "-axo", "pid=,ppid="], text=True)
            for line in out.splitlines():
                parts = line.split()
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    children.setdefault(int(parts[1]), []).append(int(parts[0]))
        except Exception:
            pass
    seen = set()
    order = []
    stack = [root]
    while stack:
        cur = stack.pop()
        if cur in seen or cur <= 1 or cur == me:
            continue
        seen.add(cur)
        order.append(cur)
        stack.extend(children.get(cur, ()))
    return order

first = snapshot_tree()
for pid in reversed(first):
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        continue

time.sleep(0.3)

second = snapshot_tree()
targets = list(reversed(first))
known = set(targets)
for pid in reversed(second):
    if pid not in known:
        targets.append(pid)
        known.add(pid)
for pid in targets:
    if pid <= 1 or pid == me:
        continue
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        continue
PY
  }

  wait_with_rss_watchdog() {
    local cpid="$1"
    local kill_kb=$((CATALOG_RSS_RUNTIME_KILL_MB * 1024))
    local last_poll=0 now rss_kb
    while kill -0 "$cpid" 2>/dev/null; do
      now="$(date +%s)"
      if [ "$last_poll" -eq 0 ] || [ $((now - last_poll)) -ge "$RSS_POLL_SECONDS" ]; then
        last_poll="$now"
        rss_kb="$(sample_rss_sum_kb "$cpid" "${CATALOG_SIDECAR_PIDS[@]}")"
        if [[ "$rss_kb" =~ ^[0-9]+$ ]] && [ "$rss_kb" -gt "$kill_kb" ]; then
          kill_pid_tree "$cpid"
          wait "$cpid" 2>/dev/null || true
          reap_candidate_uid
          stop_catalog_sidecar
          fail_with "memory_budget_exceeded" "replay_failed: catalog replay RSS $((rss_kb / 1024)) MiB exceeded ${CATALOG_RSS_RUNTIME_KILL_MB} MiB limit" 1
        fi
      fi
      sleep 0.2
    done
    local rc=0
    wait "$cpid" || rc=$?
    return "$rc"
  }

  cat_rc=0
  REPLAY_STARTED_EPOCH="$(date +%s)"
  if [ "$CANDIDATE_ACTIVE" -eq 1 ]; then
    CATALOG_OUT="${WORK_DIR}/catalog.out"
    CATALOG_ERR="${WORK_DIR}/catalog.err"
    rm -f "$CATALOG_OUT" "$CATALOG_ERR"
    timeout_prefix=()
    SHARD_TOTAL_MARKETS="$(jq -r '.totalMarkets // 0' "$SHARD_PLAN_JSON")"
    [[ "$SHARD_TOTAL_MARKETS" =~ ^[0-9]+$ ]] || SHARD_TOTAL_MARKETS=0
    CATALOG_ARM_COUNT="$(python3 -I -c 'import sys; vs = [s.strip() for s in (sys.argv[1] or "").split(";") if s.strip()]; print(1 + len(vs))' "$VERSUS")"
    if [ -n "$CANDIDATE_CATALOG_TIMEOUT_OVERRIDE_S" ]; then
      CANDIDATE_CATALOG_TIMEOUT_S="$(( 10#$CANDIDATE_CATALOG_TIMEOUT_OVERRIDE_S ))"
    elif [ "$SHARD_TOTAL_MARKETS" -eq 0 ]; then
      CANDIDATE_CATALOG_TIMEOUT_S=3600
    else
      CANDIDATE_CATALOG_TIMEOUT_S="$(( 600 + 10#$SHARD_TOTAL_MARKETS * (8 + 2 * 10#$CATALOG_ARM_COUNT) ))"
      if [ "$CANDIDATE_CATALOG_TIMEOUT_S" -lt "$CANDIDATE_CATALOG_TIMEOUT_MIN_S" ]; then
        CANDIDATE_CATALOG_TIMEOUT_S="$CANDIDATE_CATALOG_TIMEOUT_MIN_S"
      elif [ "$CANDIDATE_CATALOG_TIMEOUT_S" -gt "$CANDIDATE_CATALOG_TIMEOUT_MAX_S" ]; then
        CANDIDATE_CATALOG_TIMEOUT_S="$CANDIDATE_CATALOG_TIMEOUT_MAX_S"
      fi
    fi
    echo "[backtest] candidate catalog timeout=${CANDIDATE_CATALOG_TIMEOUT_S}s (markets=${SHARD_TOTAL_MARKETS}, arms=${CATALOG_ARM_COUNT})"
    if command -v timeout >/dev/null 2>&1; then
      timeout_prefix=(timeout --signal=TERM --kill-after=10 "$CANDIDATE_CATALOG_TIMEOUT_S")
    fi
    if [ "$CANDIDATE_ISOLATION_MODE" = "node_permission" ]; then
      (cd "$OUT_DIR_REAL" && run_timed "$rss_file" "${timeout_prefix[@]}" env -i PATH="$SAFE_REPLAY_PATH" HOME="$OUT_DIR_REAL" TMPDIR="$OUT_DIR_REAL" "${catalog_cmd[@]}") > "$CATALOG_OUT" 2> "$CATALOG_ERR" &
      cat_pid=$!
      wait_with_rss_watchdog "$cat_pid" || cat_rc=$?
    elif [ "${#CANDIDATE_DROP_PREFIX[@]}" -gt 0 ]; then
      (cd "$REPLAY_REPO_DIR" && run_timed "$rss_file" "${timeout_prefix[@]}" env -i PATH="$SAFE_REPLAY_PATH" HOME="$CANDIDATE_OUT" TMPDIR="$CANDIDATE_OUT" NODE_OPTIONS="--max-old-space-size=${HEAP_MB}" "${CANDIDATE_DROP_PREFIX[@]}" "${catalog_cmd[@]}") > "$CATALOG_OUT" 2> "$CATALOG_ERR" &
      cat_pid=$!
      wait_with_rss_watchdog "$cat_pid" || cat_rc=$?
      reap_candidate_uid
    else
      (cd "$REPLAY_REPO_DIR" && run_timed "$rss_file" "${timeout_prefix[@]}" env -i PATH="$SAFE_REPLAY_PATH" HOME="$CANDIDATE_OUT" TMPDIR="$CANDIDATE_OUT" NODE_OPTIONS="--max-old-space-size=${HEAP_MB}" "${catalog_cmd[@]}") > "$CATALOG_OUT" 2> "$CATALOG_ERR" &
      cat_pid=$!
      wait_with_rss_watchdog "$cat_pid" || cat_rc=$?
    fi
    SIDECAR_PEAK_KB="$(sample_sidecar_hwm_kb "${CATALOG_SIDECAR_PIDS[@]}")"
    stop_catalog_sidecar
    if [ "$cat_rc" -ne 0 ]; then
      cat_tail="$(scrub_tail "$CATALOG_ERR")"
      if [ "$cat_rc" -eq 124 ]; then
        fail_with "replay_failed" "catalog-replay.ts timed out on candidate after ${CANDIDATE_CATALOG_TIMEOUT_S}s (rc=124; markets=${SHARD_TOTAL_MARKETS}, arms=${CATALOG_ARM_COUNT})${cat_tail:+: $cat_tail}" 1
      fi
      fail_with "replay_failed" "catalog-replay.ts failed on candidate (rc=${cat_rc})${cat_tail:+: $cat_tail}" 1
    fi
    if [ -f "$CATALOG_ERR" ]; then
      grep '^\[catalog-profile\]' "$CATALOG_ERR" | tail -n 1 || true
    fi
    cat "$CATALOG_OUT" > "$PLANNER_OUT"
  else
    (cd "$REPLAY_REPO_DIR" && run_timed "$rss_file" "${catalog_cmd[@]}") > "$PLANNER_OUT" &
    cat_pid=$!
    wait_with_rss_watchdog "$cat_pid" || cat_rc=$?
    SIDECAR_PEAK_KB="$(sample_sidecar_hwm_kb "${CATALOG_SIDECAR_PIDS[@]}")"
    stop_catalog_sidecar
    if [ "$cat_rc" -ne 0 ]; then
      fail_with "replay_failed" "catalog-replay.ts failed (rc=${cat_rc})" 1
    fi
  fi
  REPLAY_FINISHED_EPOCH="$(date +%s)"

  # Reap any lingering candidate UID processes before inspecting candidate-writable output files.
  if [ "$CANDIDATE_ACTIVE" -eq 1 ]; then
    reap_candidate_uid
  fi
  rm -f "$CATALOG_DETAIL_GZ" "$CATALOG_FILLS_GZ"
  # Refuse symlinks, special files, FIFOs, and oversized JSON reports before parsing bounded per-arm metrics
  # and writing compact gzipped detail/fills sidecar artifacts (0600 in $RUN_DIR outside $WORK_DIR).
  if [ -f "$CATALOG_JSON_OUT" ] && [ ! -L "$CATALOG_JSON_OUT" ]; then
    python3 -I -c '
import gzip, io, json, math, os, stat, sys, tempfile
MAX_BYTES = 10 * 1024 * 1024
MAX_ARMS = 20
MAX_MARKETS_PER_ARM = 2000
MAX_EVENTS_PER_ARM = 2000
MAX_FILLS_PER_ARM = 10000
MAX_SAFE_INT = (1 << 53) - 1
MAX_SPEC_LEN = 2048
MAX_HASH_LEN = 128
MAX_STR_LEN = 256
MAX_REASON_KEYS = 64
MAX_REASON_KEY_LEN = 64
ROLLUP_REASON_PREFIXES = ("one_sided_book:", "crossed_book:", "external_fair_stale:")
FORBIDDEN_REASON_KEYS = ("__proto__", "constructor", "prototype")
path, detail_out, fills_out, exec_model_out, cscv_pbo_out = sys.argv[1:6]
def write_exec_model(val):
    try:
        with open(exec_model_out, "w", encoding="utf-8") as fh:
            json.dump(val, fh)
            fh.write("\n")
    except Exception:
        pass
def write_cscv_pbo(val):
    try:
        with open(cscv_pbo_out, "w", encoding="utf-8") as fh:
            json.dump(val, fh)
            fh.write("\n")
    except Exception:
        pass
def parse_opt_fin(d, key, lo=None, hi=None):
    if key not in d:
        return (False, None)
    if d[key] is None:
        return (True, None)
    v = fin(d[key])
    if v is None:
        return (False, None)
    if lo is not None and v < lo:
        return (False, None)
    if hi is not None and v > hi:
        return (False, None)
    return (True, v)
def parse_cscv_pbo(raw):
    if not isinstance(raw, dict):
        return None
    ok_pbo, pbo = parse_opt_fin(raw, "pbo", 0.0, 1.0)
    nb = raw.get("nBlocks")
    nc = nn_int(raw.get("nCombos"))
    ns = nn_int(raw.get("nStrategies"))
    ok_med, med = parse_opt_fin(raw, "medianOosLogit")
    if (
        not ok_pbo or not ok_med
        or isinstance(nb, bool) or not isinstance(nb, int) or nb < 4 or nb > 16 or nb % 2 != 0
        or nc is None or ns is None
    ):
        return None
    return {
        "pbo": pbo,
        "nBlocks": nb,
        "nCombos": nc,
        "nStrategies": ns,
        "medianOosLogit": med,
    }
def parse_quant_metrics(raw):
    if not isinstance(raw, dict):
        return (False, None)
    ec = nn_int(raw.get("eventCount"))
    ou = raw.get("orderUsed")
    dsr_raw = raw.get("deflatedSharpe")
    if ec is None or ou not in ("settled_at_ms", "event_key") or not isinstance(dsr_raw, dict):
        return (False, None)
    ok_sh, sh = parse_opt_fin(raw, "sharpePerEvent")
    ok_so, so = parse_opt_fin(raw, "sortinoPerEvent")
    ok_md, md = parse_opt_fin(raw, "maxDrawdownUsdc", 0.0, None)
    ok_ca, ca = parse_opt_fin(raw, "calmarRatio")
    ok_pf, pf = parse_opt_fin(raw, "profitFactor", 0.0, None)
    ok_qk, qk = parse_opt_fin(raw, "quarterKellyFraction", 0.0, 0.25)
    ok_dsr, dsr = parse_opt_fin(dsr_raw, "dsr", 0.0, 1.0)
    ok_sr, sr = parse_opt_fin(dsr_raw, "sr")
    ok_sr0, sr0 = parse_opt_fin(dsr_raw, "sr0")
    ok_sk, sk = parse_opt_fin(dsr_raw, "skew")
    ok_ku, ku = parse_opt_fin(dsr_raw, "kurt")
    if not all((ok_sh, ok_so, ok_md, ok_ca, ok_pf, ok_qk, ok_dsr, ok_sr, ok_sr0, ok_sk, ok_ku)):
        return (False, None)
    ftm_raw = raw.get("fiveTermMarkoutCents")
    ftm_clean = None
    if ftm_raw is not None:
        if not isinstance(ftm_raw, dict):
            return (False, None)
        fn = nn_int(ftm_raw.get("n"))
        ft1 = fin(ftm_raw.get("t1HalfSpreadCents"))
        ft2 = fin(ftm_raw.get("t2IncentivesCents"))
        ft3 = fin(ftm_raw.get("t3InstantToxicityCents"))
        ft4 = fin(ftm_raw.get("t4MacroDriftCents"))
        ft5 = fin(ftm_raw.get("t5FeesSlipCents"))
        fm60 = fin(ftm_raw.get("m60Cents"))
        fnet = fin(ftm_raw.get("netPerShareCents"))
        ferr = fin(ftm_raw.get("maxIdentityErrorCents"))
        if fn is None or fn < 1 or any(x is None for x in (ft1, ft2, ft3, ft4, ft5, fm60, fnet, ferr)) or ferr < 0:
            return (False, None)
        ftm_clean = {
            "n": fn,
            "t1HalfSpreadCents": ft1,
            "t2IncentivesCents": ft2,
            "t3InstantToxicityCents": ft3,
            "t4MacroDriftCents": ft4,
            "t5FeesSlipCents": ft5,
            "m60Cents": fm60,
            "netPerShareCents": fnet,
            "maxIdentityErrorCents": ferr,
        }
    return (True, {
        "eventCount": ec,
        "orderUsed": ou,
        "sharpePerEvent": sh,
        "deflatedSharpe": {"dsr": dsr, "sr": sr, "sr0": sr0, "skew": sk, "kurt": ku},
        "sortinoPerEvent": so,
        "maxDrawdownUsdc": md,
        "calmarRatio": ca,
        "profitFactor": pf,
        "quarterKellyFraction": qk,
        "fiveTermMarkoutCents": ftm_clean,
    })
def reject_catalog(reason):
    sys.stderr.write(f"[backtest] WARNING: catalogArms rejected ({reason})\n")
    print("null")
    sys.exit(0)
def fin(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError, OverflowError):
        return None
    return f if math.isfinite(f) else None
def nn_int(v):
    if isinstance(v, bool) or not isinstance(v, int) or v < 0 or v > MAX_SAFE_INT:
        return None
    return v
def bstr(v, default=""):
    if not isinstance(v, str):
        return default
    return v[:MAX_STR_LEN]
def opt_bstr(v):
    if not isinstance(v, str) or v == "":
        return None
    return v[:MAX_STR_LEN]
def write_gz_atomic(target, obj):
    parent = os.path.dirname(target) or "."
    raw_json = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", compresslevel=6, fileobj=buf, mtime=0) as gz:
        gz.write(raw_json)
    payload = buf.getvalue()
    fd, tmp_name = tempfile.mkstemp(prefix=".gz-", suffix=".tmp", dir=parent)
    try:
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
write_exec_model(None)
write_cscv_pbo(None)
try:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            reject_catalog("json_not_regular")
        if st.st_size > MAX_BYTES:
            reject_catalog("json_too_large")
        chunks = []
        remaining = MAX_BYTES + 1
        while remaining > 0:
            buf = os.read(fd, min(65536, remaining))
            if not buf:
                break
            chunks.append(buf)
            remaining -= len(buf)
        raw = b"".join(chunks)
        if len(raw) > MAX_BYTES:
            reject_catalog("json_too_large")
    finally:
        os.close(fd)
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("arms"), list):
        reject_catalog("invalid_root")
    exec_model = None
    raw_em = data.get("executionModel")
    if isinstance(raw_em, dict):
        pl = nn_int(raw_em.get("placeLatencyMs"))
        cl = nn_int(raw_em.get("cancelLatencyMs"))
        fc = nn_int(raw_em.get("frameCheckMs"))
        if (
            pl is not None and 0 <= pl <= 5000
            and cl is not None and 0 <= cl <= 5000
            and fc is not None and 0 <= fc <= 60000
        ):
            exec_model = {
                "placeLatencyMs": pl,
                "cancelLatencyMs": cl,
                "frameCheckMs": fc,
            }
    cscv_pbo = parse_cscv_pbo(data.get("cscvPbo"))
    if len(data["arms"]) > MAX_ARMS:
        reject_catalog("arms_limit_exceeded")
    out = []
    detail_arms = []
    fills_arms = []
    detail_ok = True
    fills_ok = True
    saw_detail = False
    saw_fills = False
    for arm in data["arms"]:
        if not isinstance(arm, dict):
            reject_catalog("invalid_arm")
        spec = arm.get("spec")
        arm_hash = arm.get("hash")
        if (
            not isinstance(spec, str)
            or not isinstance(arm_hash, str)
            or len(spec) > MAX_SPEC_LEN
            or len(arm_hash) > MAX_HASH_LEN
        ):
            reject_catalog("invalid_arm_identity")
        counts = {
            k: nn_int(arm.get(k))
            for k in ("fillsCount", "marketsWithFills", "settledMarkets", "totalMarkets", "unsettledMarkets")
        }
        if any(v is None for v in counts.values()):
            reject_catalog("invalid_arm_counts")
        entry = {
            "spec": spec,
            "hash": arm_hash,
            **counts,
            "settledNetUsdc": fin(arm.get("settledNetUsdc")),
            "markout60sMeanCents": fin(arm.get("markout60sMeanCents")),
            "markout300sMeanCents": fin(arm.get("markout300sMeanCents")),
            "feesUsdc": fin(arm.get("feesUsdc")),
            "makerRebateUsdc": fin(arm.get("makerRebateUsdc")),
        }
        for opt_k in ("cycles", "postOnlyRejects", "hedgeCapBound", "scoringMinutes", "quotedMinutes", "frameCancelsSent", "frameCancelsRaced"):
            if opt_k in arm and arm[opt_k] is not None:
                v = nn_int(arm[opt_k])
                if v is None:
                    reject_catalog("invalid_arm_optional_int")
                entry[opt_k] = v
        for opt_fk in ("modeledRewardsUsdc", "modeledGrossRewardsUsdc"):
            if opt_fk in arm:
                fv = arm[opt_fk]
                if fv is None:
                    entry[opt_fk] = None
                else:
                    cf = fin(fv)
                    if cf is None:
                        reject_catalog("invalid_arm_optional_float")
                    entry[opt_fk] = cf
        if "quantMetrics" in arm:
            if arm["quantMetrics"] is None:
                entry["quantMetrics"] = None
            else:
                qm_ok, qm_clean = parse_quant_metrics(arm["quantMetrics"])
                if not qm_ok:
                    reject_catalog("invalid_arm_quant_metrics")
                entry["quantMetrics"] = qm_clean
        if "refusedByReason" in arm and arm["refusedByReason"] is not None:
            raw_reasons = arm["refusedByReason"]
            if not isinstance(raw_reasons, dict):
                reject_catalog("reason_map_invalid")
            cleaned_reasons = {}
            for rk, rv in raw_reasons.items():
                if not isinstance(rk, str) or len(rk) < 1 or rk in FORBIDDEN_REASON_KEYS:
                    reject_catalog("reason_key_forbidden")
                iv = nn_int(rv)
                if iv is None:
                    reject_catalog("reason_count_invalid")
                out_key = rk
                for prefix in ROLLUP_REASON_PREFIXES:
                    if rk.startswith(prefix):
                        out_key = prefix[:-1]
                        break
                if out_key in FORBIDDEN_REASON_KEYS:
                    reject_catalog("reason_key_forbidden")
                if len(out_key) < 1 or len(out_key) > MAX_REASON_KEY_LEN:
                    reject_catalog("reason_key_len_exceeded")
                total = cleaned_reasons.get(out_key, 0) + iv
                if total > MAX_SAFE_INT:
                    reject_catalog("reason_sum_overflow")
                cleaned_reasons[out_key] = total
            if len(cleaned_reasons) > MAX_REASON_KEYS:
                reject_catalog("reason_keys_exceeded")
            entry["refusedByReason"] = cleaned_reasons
        out.append(entry)

        if detail_ok and ("markets" in arm or "eventNets" in arm):
            saw_detail = True
            raw_events_val = arm.get("eventNets") if "eventNets" in arm else []
            raw_markets_val = arm.get("markets") if "markets" in arm else []
            if not isinstance(raw_events_val, list) or not isinstance(raw_markets_val, list):
                detail_ok = False
            elif len(raw_events_val) > MAX_EVENTS_PER_ARM or len(raw_markets_val) > MAX_MARKETS_PER_ARM:
                detail_ok = False
            else:
                raw_events = raw_events_val
                raw_markets = raw_markets_val
                clean_events = []
                for ev in raw_events:
                    if not isinstance(ev, dict):
                        detail_ok = False
                        break
                    sm = nn_int(ev.get("settledMarkets"))
                    mk = nn_int(ev.get("markets"))
                    fl = nn_int(ev.get("fills"))
                    if sm is None or mk is None or fl is None or not isinstance(ev.get("eventSlug"), str):
                        detail_ok = False
                        break
                    clean_events.append({
                        "eventSlug": bstr(ev.get("eventSlug")),
                        "net": fin(ev.get("net")),
                        "settledMarkets": sm,
                        "markets": mk,
                        "fills": fl,
                    })
                clean_markets = []
                if detail_ok:
                    for m in raw_markets:
                        if not isinstance(m, dict) or not isinstance(m.get("conditionId"), str) or not isinstance(m.get("slug"), str):
                            detail_ok = False
                            break
                        fl = nn_int(m.get("fills"))
                        cost = fin(m.get("costUsdc"))
                        settled = m.get("settled")
                        held_raw = m.get("held") if "held" in m else []
                        if fl is None or cost is None or not isinstance(settled, bool) or not isinstance(held_raw, list) or len(held_raw) > 2:
                            detail_ok = False
                            break
                        held_clean = []
                        for h in held_raw:
                            if not isinstance(h, dict):
                                detail_ok = False
                                break
                            sh = fin(h.get("shares"))
                            hc = fin(h.get("costUsdc"))
                            if sh is None or hc is None or not isinstance(h.get("tokenId"), str):
                                detail_ok = False
                                break
                            held_clean.append({
                                "tokenId": bstr(h.get("tokenId")),
                                "outcome": bstr(h.get("outcome")),
                                "shares": sh,
                                "costUsdc": hc,
                            })
                        if not detail_ok:
                            break
                        ev_slug = bstr(m.get("eventSlug")) or bstr(m.get("slug"))
                        fees = fin(m.get("feesUsdc"))
                        rebate = fin(m.get("makerRebateUsdc"))
                        clean_markets.append({
                            "conditionId": bstr(m.get("conditionId")),
                            "eventSlug": ev_slug,
                            "slug": bstr(m.get("slug")),
                            "sport": opt_bstr(m.get("sport")),
                            "marketType": opt_bstr(m.get("marketType")),
                            "negRisk": bool(m.get("negRisk") is True),
                            "volumeUsd": fin(m.get("volumeUsd")),
                            "liquidityUsd": fin(m.get("liquidityUsd")),
                            "settled": settled,
                            "winnerTokenId": opt_bstr(m.get("winnerTokenId")),
                            "fills": fl,
                            "costUsdc": cost,
                            "valueUsdc": fin(m.get("valueUsdc")),
                            "netUsdc": fin(m.get("netUsdc")),
                            "feesUsdc": fees if fees is not None else 0.0,
                            "makerRebateUsdc": rebate if rebate is not None else 0.0,
                            "held": held_clean,
                            "markout60sMeanCents": fin(m.get("markout60sMeanCents")),
                            "markout300sMeanCents": fin(m.get("markout300sMeanCents")),
                        })
                if detail_ok:
                    detail_arms.append({
                        "spec": spec,
                        "hash": arm_hash,
                        "eventNets": clean_events,
                        "markets": clean_markets,
                    })

        if fills_ok and "fills" in arm and isinstance(arm.get("fills"), list):
            saw_fills = True
            raw_fills = arm["fills"]
            if len(raw_fills) > MAX_FILLS_PER_ARM:
                fills_ok = False
            else:
                clean_fills = []
                for f in raw_fills:
                    if not isinstance(f, dict):
                        fills_ok = False
                        break
                    ft = nn_int(f.get("t"))
                    fp = fin(f.get("price"))
                    fs = fin(f.get("shares"))
                    if ft is None or fp is None or fs is None or not isinstance(f.get("conditionId"), str) or not isinstance(f.get("tokenId"), str):
                        fills_ok = False
                        break
                    clean_fills.append({
                        "t": ft,
                        "conditionId": bstr(f.get("conditionId")),
                        "tokenId": bstr(f.get("tokenId")),
                        "price": fp,
                        "shares": fs,
                        "markout60sCents": fin(f.get("markout60sCents")),
                        "markout300sCents": fin(f.get("markout300sCents")),
                    })
                if fills_ok:
                    fills_arms.append({
                        "spec": spec,
                        "hash": arm_hash,
                        "fills": clean_fills,
                    })

    if saw_detail and detail_ok and len(detail_arms) == len(out):
        try:
            write_gz_atomic(detail_out, {"schemaVersion": 1, "arms": detail_arms})
        except Exception:
            pass
    if saw_fills and fills_ok and len(fills_arms) == len(out):
        try:
            write_gz_atomic(fills_out, {"schemaVersion": 1, "arms": fills_arms})
        except Exception:
            pass
    write_exec_model(exec_model)
    write_cscv_pbo(cscv_pbo)
    print(json.dumps(out))
except Exception:
    write_exec_model(None)
    write_cscv_pbo(None)
    sys.stderr.write("[backtest] WARNING: catalogArms rejected (parse_error)\n")
    print("null")
' "$CATALOG_JSON_OUT" "$CATALOG_DETAIL_GZ" "$CATALOG_FILLS_GZ" "$CATALOG_EXEC_MODEL_FILE" "$CATALOG_CSCV_PBO_FILE" > "$CATALOG_ARMS_FILE"
  else
    printf 'null\n' > "$CATALOG_ARMS_FILE"
    printf 'null\n' > "$CATALOG_EXEC_MODEL_FILE"
    printf 'null\n' > "$CATALOG_CSCV_PBO_FILE"
  fi

  CATALOG_HEALTH_JSON="$(python3 -I -c '
import json, re, sys
pat = re.compile(
    r"^catalog health:\s+"
    r"bootChanges (\d+), tapeGaps (\d+), feedGapUnknownEvents (\d+), "
    r"readErrors (\d+), instrumentUpdates (\d+), bookResets (\d+), "
    r"stateLostEvents (\d+), accountFaults (\d+), placeRefused (\d+)"
    r"(?:,\s+freeBalanceRejects (\d+))?"
    r"(?:,\s+bootHandoffsSeamless (\d+))?"
    r"(?:,\s+bootHandoffsGapped (\d+))?"
    r"(?:,\s+bootGapCanceledOrders (\d+))?"
    r"(?:\s+(\{.*\}))?\s*$"
)
result = None
with open(sys.argv[1], "r", encoding="utf-8", errors="replace") as fh:
    for line in fh:
        m = pat.match(line.rstrip("\r\n"))
        if not m:
            continue
        obj = {
            "bootChanges": int(m.group(1)),
            "tapeGaps": int(m.group(2)),
            "feedGapUnknownEvents": int(m.group(3)),
            "readErrors": int(m.group(4)),
            "instrumentUpdates": int(m.group(5)),
            "bookResets": int(m.group(6)),
            "stateLostEvents": int(m.group(7)),
            "accountFaults": int(m.group(8)),
            "placeRefused": int(m.group(9)),
        }
        if m.group(10) is not None:
            obj["freeBalanceRejects"] = int(m.group(10))
        if m.group(11) is not None:
            obj["bootHandoffsSeamless"] = int(m.group(11))
        if m.group(12) is not None:
            obj["bootHandoffsGapped"] = int(m.group(12))
        if m.group(13) is not None:
            obj["bootGapCanceledOrders"] = int(m.group(13))
        raw_reasons = m.group(14)
        if raw_reasons is not None:
            try:
                parsed = json.loads(raw_reasons)
                if isinstance(parsed, dict) and all(
                    isinstance(k, str) and isinstance(v, int) and not isinstance(v, bool) and v >= 0
                    for k, v in parsed.items()
                ):
                    obj["placeRefusedByReason"] = parsed
            except ValueError:
                pass
        result = obj
# Anti-spoofing (bug.5352): populate gammaRefreshOk/gammaRefreshErrors solely from trusted $CATALOG_META_JSON.
if result is not None and len(sys.argv) > 2:
    try:
        meta_obj = json.load(open(sys.argv[2], "r", encoding="utf-8"))
        gr = meta_obj.get("gammaRefresh") if isinstance(meta_obj, dict) else None
        if isinstance(gr, dict) and isinstance(gr.get("ok"), bool):
            errs = gr.get("errors")
            if isinstance(errs, int) and not isinstance(errs, bool) and errs >= 0:
                result["gammaRefreshOk"] = gr["ok"]
                result["gammaRefreshErrors"] = errs
    except Exception:
        pass
print(json.dumps(result))
' "$PLANNER_OUT" "$CATALOG_META_JSON")"
  waves=1
  max_wave_bytes=0
fi

if [ "${#CONVERT_RSS_FILES[@]}" -gt 0 ]; then
  CONVERT_PEAK_KB="$(peak_kb "${CONVERT_RSS_FILES[@]}")"
else
  CONVERT_PEAK_KB="null"
fi
if [ "${#REPLAY_RSS_FILES[@]}" -gt 0 ]; then
  CLIENT_PEAK_KB="$(peak_kb "${REPLAY_RSS_FILES[@]}")"
else
  CLIENT_PEAK_KB="null"
fi
if [[ "$CLIENT_PEAK_KB" =~ ^[0-9]+$ ]] && [[ "$SIDECAR_PEAK_KB" =~ ^[0-9]+$ ]]; then
  REPLAY_PEAK_KB="$((SIDECAR_PEAK_KB + CLIENT_PEAK_KB))"
elif [[ "$SIDECAR_PEAK_KB" =~ ^[0-9]+$ ]]; then
  REPLAY_PEAK_KB="$SIDECAR_PEAK_KB"
elif [[ "$CLIENT_PEAK_KB" =~ ^[0-9]+$ ]]; then
  REPLAY_PEAK_KB="$CLIENT_PEAK_KB"
else
  REPLAY_PEAK_KB="null"
fi
PARITY_PEAK_KB="$(peak_kb "${WORK_DIR}"/parity-rss.txt)"
DURATION_SECONDS="$(( $(date +%s) - STARTED_EPOCH ))"
if [ "$DURATION_SECONDS" -lt 0 ]; then DURATION_SECONDS=0; fi
if [[ "$STARTED_EPOCH" =~ ^[0-9]+$ ]] && [[ "$REPLAY_STARTED_EPOCH" =~ ^[0-9]+$ ]]; then
  SETUP_SECONDS="$(( 10#$REPLAY_STARTED_EPOCH - 10#$STARTED_EPOCH ))"
  if [ "$SETUP_SECONDS" -lt 0 ]; then SETUP_SECONDS=0; fi
fi
if [[ "$REPLAY_STARTED_EPOCH" =~ ^[0-9]+$ ]] && [[ "$REPLAY_FINISHED_EPOCH" =~ ^[0-9]+$ ]]; then
  REPLAY_SECONDS="$(( 10#$REPLAY_FINISHED_EPOCH - 10#$REPLAY_STARTED_EPOCH ))"
  if [ "$REPLAY_SECONDS" -lt 0 ]; then REPLAY_SECONDS=0; fi
fi
FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PLANNER_LINES_JSON="$({ grep -E '^(summary|paired|hedge-cap)' "$PLANNER_OUT" || true; } | jq -R -s 'split("\n") | map(select(length > 0))')"
PARITY_JSON="null"
if [ -f "$REPLAY_JSON" ]; then
  PARITY_JSON="$(jq '{orders: (.orders // null), agree: (.agree // null), filledLive: (.filled_live // null), filledLiveAgree: (.filled_live_agree // null), replayOnlyFills: (.replay_only_fills // null), refusedLive: (.refused_live // null), refusedAgree: (.refused_agree // null), tapeGapCount: (.tape.tape_gap_count // null), readErrorCount: (.tape.read_error_count // null), faults: (.faults // [])}' "$REPLAY_JSON" 2>/dev/null || echo 'null')"
fi

REWARDS_PARAM_SOURCE_COUNTS_JSON="null"
if [ "$ALGORITHM_ID" != "poly.metar-lock" ] && ( [ "$ALGORITHM_ID" = "poly.rewards-maker" ] || printf '%s;%s' "$CONFIG" "$VERSUS" | grep -qE '(^|[,;=])(rewardsBand|poly-maker-rewards|RN1_V2_REWARDS)([.,;=]|$)' ) && [ -f "$CATALOG_META_JSON" ] && [ ! -L "$CATALOG_META_JSON" ]; then
  REWARDS_PARAM_SOURCE_COUNTS_JSON="$(python3 -I -c '
import json, os, sys
counts = {"marker": 0, "gamma_fallback_non_pit": 0, "unavailable": 0}
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "r", encoding="utf-8") as fh:
        meta_obj = json.load(fh)
    markets = meta_obj.get("markets") if isinstance(meta_obj, dict) else None
    if isinstance(markets, list):
        for m in markets:
            src = m.get("rewardsParamSource") if isinstance(m, dict) else None
            if src == "marker":
                counts["marker"] += 1
            elif src == "gamma_fallback_non_pit":
                counts["gamma_fallback_non_pit"] += 1
            else:
                counts["unavailable"] += 1
        print(json.dumps(counts))
    else:
        print("null")
except Exception:
    print("null")
' "$CATALOG_META_JSON")"
fi

EXTERNAL_SIGNAL_COUNTS_JSON="null"
if [ -f "$CATALOG_META_JSON" ] && [ ! -L "$CATALOG_META_JSON" ]; then
  EXTERNAL_SIGNAL_COUNTS_JSON="$(python3 -I -c '
import json, os, sys
FORBIDDEN = {"__proto__", "constructor", "prototype"}
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "r", encoding="utf-8") as fh:
        meta_obj = json.load(fh)
    ext = meta_obj.get("externalSignals") if isinstance(meta_obj, dict) else None
    if isinstance(ext, dict) and ext:
        counts = {}
        for stream_key, entity_map in ext.items():
            if not isinstance(stream_key, str) or not (1 <= len(stream_key) <= 128) or stream_key in FORBIDDEN:
                continue
            if not isinstance(entity_map, dict):
                continue
            total = 0
            for events in entity_map.values():
                if isinstance(events, list):
                    total += len(events)
            if total > 0:
                counts[stream_key] = total
            if len(counts) >= 64:
                break
        print(json.dumps(counts) if counts else "null")
    else:
        print("null")
except Exception:
    print("null")
' "$CATALOG_META_JSON")"
fi

if [ ! -f "$CATALOG_ARMS_FILE" ]; then
  printf 'null\n' > "$CATALOG_ARMS_FILE"
fi
if [ ! -f "$CATALOG_EXEC_MODEL_FILE" ]; then
  printf 'null\n' > "$CATALOG_EXEC_MODEL_FILE"
fi
if [ ! -f "$CATALOG_CSCV_PBO_FILE" ]; then
  printf 'null\n' > "$CATALOG_CSCV_PBO_FILE"
fi
tmp_summary="$(mktemp "${SUMMARY_FILE}.XXXXXX.tmp")"
jq -nc \
  --arg runId "$RUN_ID" \
  --arg status "done" \
  --arg commitSha "$RESOLVED_SHA" \
  --arg envPrefix "$ENV_PREFIX" \
  --arg bootId "$BOOT_ID" \
  --argjson sinceHours "$SINCE_HOURS" \
  --arg config "$CONFIG" \
  --arg versus "$VERSUS" \
  --argjson heapMb "$HEAP_MB" \
  --argjson waveMb "$WAVE_MB" \
  --arg replayEngine "$REPLAY_ENGINE" \
  --argjson catalogHealth "$CATALOG_HEALTH_JSON" \
  --argjson sidecarPeakKb "$SIDECAR_PEAK_KB" \
  --slurpfile catalogArms "$CATALOG_ARMS_FILE" \
  --slurpfile executionModel "$CATALOG_EXEC_MODEL_FILE" \
  --slurpfile cscvPbo "$CATALOG_CSCV_PBO_FILE" \
  --argjson rewardsParamSourceCounts "$REWARDS_PARAM_SOURCE_COUNTS_JSON" \
  --argjson externalSignalCounts "$EXTERNAL_SIGNAL_COUNTS_JSON" \
  --argjson waves "$waves" \
  --argjson maxWaveBytes "$max_wave_bytes" \
  --argjson convertPeakKb "$CONVERT_PEAK_KB" \
  --argjson replayPeakKb "$REPLAY_PEAK_KB" \
  --argjson parityPeakKb "$PARITY_PEAK_KB" \
  --argjson parityExit "$PARITY_EXIT" \
  --arg parityStatus "$PARITY_STATUS" \
  --argjson parityCacheHits "$PARITY_CACHE_HITS" \
  --argjson parityBootsChecked "$PARITY_BOOTS_CHECKED" \
  --argjson captureCacheHits "$capture_hits" \
  --argjson captureCacheMisses "$capture_misses" \
  --argjson captureCacheBytes "$capture_cache_bytes" \
  --arg patchSha256 "$PATCH_SHA256" \
  --argjson patchedFiles "$PATCHED_FILES_JSON" \
  --argjson parity "$PARITY_JSON" \
  --argjson plannerSummary "$PLANNER_LINES_JSON" \
  --slurpfile sync "$SYNC_JSON" \
  --argjson durationSeconds "$DURATION_SECONDS" \
  --argjson setupSeconds "$SETUP_SECONDS" \
  --argjson replaySeconds "$REPLAY_SECONDS" \
  --arg startedAt "$STARTED_AT" \
  --arg finishedAt "$FINISHED_AT" \
  '{
    runId: $runId,
    status: $status,
    commitSha: (if $commitSha == "" then null else $commitSha end),
    envPrefix: $envPrefix,
    bootId: $bootId,
    sinceHours: $sinceHours,
    config: $config,
    versus: $versus,
    heapMb: $heapMb,
    waveMb: $waveMb,
    replayEngine: $replayEngine,
    catalogHealth: $catalogHealth,
    sidecarPeakKb: $sidecarPeakKb,
    catalogArms: ($catalogArms[0] // null),
    waves: $waves,
    maxWaveBytes: $maxWaveBytes,
    convertPeakKb: $convertPeakKb,
    replayPeakKb: $replayPeakKb,
    parityPeakKb: $parityPeakKb,
    parityExit: $parityExit,
    parityStatus: $parityStatus,
    parityCacheHits: $parityCacheHits,
    parityBootsChecked: $parityBootsChecked,
    tapeReusedObjects: ($sync[0].reusedObjects // 0),
    tapeDownloadedObjects: ($sync[0].downloadedObjects // 0),
    tapeEvictedRoots: ($sync[0].evictedRoots // 0),
    tapeCacheBytes: ($sync[0].cacheBytes // 0),
    captureCacheHits: $captureCacheHits,
    captureCacheMisses: $captureCacheMisses,
    captureCacheBytes: $captureCacheBytes,
    patchSha256: (if $patchSha256 == "" then null else $patchSha256 end),
    patchedFiles: $patchedFiles,
    parity: $parity,
    tapeBytes: ($sync[0].selectedBytes // 0),
    tapeObjects: ($sync[0].selectedObjects // 0),
    roots: (($sync[0].roots // []) | map({root, objects, bytes, newest})),
    plannerSummary: $plannerSummary,
    durationSeconds: $durationSeconds,
    setupSeconds: $setupSeconds,
    replaySeconds: $replaySeconds,
    startedAt: $startedAt,
    finishedAt: $finishedAt
  } + (if ($executionModel[0] // null) != null then {executionModel: $executionModel[0]} else {} end) + (if ($cscvPbo[0] // null) != null then {cscvPbo: $cscvPbo[0]} else {} end) + (if $rewardsParamSourceCounts != null then {rewardsParamSourceCounts: $rewardsParamSourceCounts} else {} end) + (if $externalSignalCounts != null then {externalSignalCounts: $externalSignalCounts} else {} end)' > "$tmp_summary"
mv "$tmp_summary" "$SUMMARY_FILE"

write_status "done" "done"
echo "[backtest] DONE runId=${RUN_ID} waves=${waves} duration=${DURATION_SECONDS}s"
