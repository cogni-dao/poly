#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
#
# Hosted market-tape backtest runner for the poly-sandbox workload (task.1791071242).
#
# Runs sequentially inside the 2 CPU / 4 GiB RAM / 10 GiB disk sandbox lease:
#   1. Fails closed immediately if any POLY_TAPE_S3_* read var is absent (never logs values).
#   2. Unsets all credential env vars immediately after copying read-only S3 vars to unexported
#      locals, so pip, pnpm, replay_tape.py, planner-replay-tape.py (outbound Gamma HTTP), and
#      planner-replay.ts never inherit any secret.
#   3. Lazily installs and caches Python (nautilus_trader[polymarket]==1.231.0, pyarrow, s3fs,
#      boto3) and minimal Node deps (tsx + zod pinned from package.json) inside
#      $BACKTEST_CACHE_DIR — keeping the standard node-template-sandbox image unchanged.
#   4. Syncs boot roots using paginated boto3 (scripts/quant/sandbox_tape_sync.py) with
#      disk-headroom checks (single listing pass).
#   5. Runs sidecars/paper-trader/replay_tape.py (unless skipParity=true).
#   6. Converts and replays in sequential waves (planner-replay-tape.py --wave-mb +
#      planner-replay.ts --delete-captures --save-runs/--load-runs) at nice 19.
#   7. Writes structured summary.json and status.json, removes temp tape/captures, frees lock.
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

# Never let child Python/Node processes observe execd or GitHub tokens.
unset SANDBOX_EXECD_TOKEN GH_TOKEN || true

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STARTED_EPOCH="$(date +%s)"
MAX_TAPE_MB="${BACKTEST_MAX_TAPE_MB:-3072}"
MIN_FREE_MB="${BACKTEST_MIN_FREE_MB:-1024}"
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
SKIP_PARITY=""

write_status() {
  local status="$1" phase="$2" error_code="${3:-}" message="${4:-}"
  local now tmp hours_json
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

cleanup() {
  local rc=$?
  rm -rf "$WORK_DIR"
  if [ "$OWNS_LOCK" -eq 1 ] && [ -d "$LOCK_DIR" ]; then
    local lock_run
    lock_run="$(cat "$LOCK_DIR/runId" 2>/dev/null || true)"
    if [ "$lock_run" = "$RUN_ID" ]; then
      rm -rf "$LOCK_DIR"
    fi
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
CONFIG="$(jq -r '.config // "R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96"' "$REQUEST_FILE")"
VERSUS="$(jq -r 'if has("versus") then (.versus // "") else "R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,maxFairPrice=0.40;R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,requoteTicks=4;R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,velocityPauseCents=20;R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96,hedgeCapBasis=unmatched" end' "$REQUEST_FILE")"
HEAP_MB="$(jq -r '.heapMb // 2048' "$REQUEST_FILE")"
WAVE_MB="$(jq -r '.waveMb // 768' "$REQUEST_FILE")"
SKIP_PARITY="$(jq -r '.skipParity // false' "$REQUEST_FILE")"

# Strict parameter validation before touching disk or lock.
[[ "$RUN_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || fail_with "invalid_request" "runId must be a lowercase UUID" 1
[ -z "$COMMIT_SHA" ] || [[ "$COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]] || fail_with "invalid_request" "commitSha must be a 40-char hex SHA" 1
[[ "$ENV_PREFIX" =~ ^[A-Za-z0-9._-]+/$ ]] && [[ "$ENV_PREFIX" != *..* ]] || fail_with "invalid_request" "envPrefix must match ^[A-Za-z0-9._-]+/$ without '..'" 1
[[ "$BOOT_ID" =~ ^[A-Za-z0-9._-]*$ ]] && [[ "$BOOT_ID" != *..* ]] || fail_with "invalid_request" "bootId has invalid characters" 1
[[ "$SINCE_HOURS" =~ ^[0-9]+$ ]] && [ "$SINCE_HOURS" -ge 0 ] && [ "$SINCE_HOURS" -le 720 ] || fail_with "invalid_request" "sinceHours must be 0..720" 1
[[ "$MAX_ROOTS" =~ ^[0-9]+$ ]] && [ "$MAX_ROOTS" -ge 1 ] && [ "$MAX_ROOTS" -le 200 ] || fail_with "invalid_request" "maxRoots must be 1..200" 1
[[ "$CONFIG;$VERSUS" =~ ^[A-Za-z0-9.,=_\;-]+$ ]] || fail_with "invalid_request" "config/versus contain disallowed characters" 1
[[ "$HEAP_MB" =~ ^[0-9]+$ ]] && [ "$HEAP_MB" -ge 512 ] && [ "$HEAP_MB" -le 2560 ] || fail_with "invalid_request" "heapMb must be 512..2560" 1
[[ "$WAVE_MB" =~ ^[0-9]+$ ]] && [ "$WAVE_MB" -ge 64 ] && [ "$WAVE_MB" -le 1024 ] || fail_with "invalid_request" "waveMb must be 64..1024" 1
[ "$SKIP_PARITY" = "true" ] || [ "$SKIP_PARITY" = "false" ] || fail_with "invalid_request" "skipParity must be boolean" 1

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

# Reclaim temp tape/captures stranded by SIGKILL/OOM runs (trap cleanup EXIT does not run on SIGKILL).
# Safe here because active.lock guarantees no other run is active.
if [ -d "${BACKTEST_ROOT}/runs" ]; then
  for stale_work in "${BACKTEST_ROOT}/runs"/*/work; do
    [ -e "$stale_work" ] || [ -L "$stale_work" ] || continue
    stale_run="$(basename "$(dirname "$stale_work")")"
    if [ "$stale_run" = "$RUN_ID" ] || [ "$stale_work" = "$WORK_DIR" ]; then
      continue
    fi
    rm -rf -- "$stale_work"
  done
fi

RESOLVED_SHA="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || echo "")"
write_status "running" "installing"

# Retain only the newest 10 run directories to bound ephemeral disk usage.
if [ -d "${BACKTEST_ROOT}/runs" ]; then
  mapfile -t old_runs < <(ls -1t "${BACKTEST_ROOT}/runs" 2>/dev/null | tail -n +11)
  for old in "${old_runs[@]}"; do
    [ -n "$old" ] || continue
    [ "$old" = "$RUN_ID" ] && continue
    rm -rf "${BACKTEST_ROOT}/runs/${old}"
  done
fi

# Cached Python venv (same pinned NautilusTrader version as sidecars/paper-trader/Dockerfile).
VENV_DIR="${CACHE_DIR}/venv"
PY_SENTINEL="${VENV_DIR}/.deps-nautilus-1.231.0-v1"
if [ ! -f "$PY_SENTINEL" ]; then
  check_disk "$CACHE_DIR" 2048 "python venv install"
  echo "[backtest] installing python deps into $VENV_DIR"
  rm -rf "$VENV_DIR"
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --quiet --no-cache-dir \
    "nautilus_trader[polymarket]==1.231.0" \
    "s3fs>=2024.6,<2027" \
    "boto3>=1.34,<2"
  touch "$PY_SENTINEL"
fi
PY_BIN="${VENV_DIR}/bin/python"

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
SYNC_JSON="${WORK_DIR}/sync.json"
SYNC_ERR="${WORK_DIR}/sync.err"
TAPE_DIR="${WORK_DIR}/tape"
if ! POLY_TAPE_S3_ENDPOINT="$S3_ENDPOINT" \
     POLY_TAPE_S3_BUCKET="$S3_BUCKET" \
     POLY_TAPE_S3_READ_KEY_ID="$S3_READ_KEY_ID" \
     POLY_TAPE_S3_READ_SECRET="$S3_READ_SECRET" \
     nice -n 19 "$PY_BIN" -I "$SCRIPT_DIR/sandbox_tape_sync.py" sync \
       --env-prefix "$ENV_PREFIX" \
       --boot-id "$BOOT_ID" \
       --since-hours "$SINCE_HOURS" \
       --max-roots "$MAX_ROOTS" \
       --out "$TAPE_DIR" \
       --max-tape-mb "$MAX_TAPE_MB" \
       --min-free-mb "$MIN_FREE_MB" > "$SYNC_JSON" 2> "$SYNC_ERR"; then
  code="$(jq -r '.errorCode // "tape_sync_failed"' "$SYNC_ERR" 2>/dev/null || echo "tape_sync_failed")"
  msg="$(jq -r '.message // "failed to sync tape objects"' "$SYNC_ERR" 2>/dev/null || echo "failed to sync tape objects")"
  fail_with "$code" "$msg" 1
fi
unset S3_ENDPOINT S3_BUCKET S3_READ_KEY_ID S3_READ_SECRET

PARITY_EXIT=0
if [ "$SKIP_PARITY" = "false" ]; then
  write_status "running" "replay_tape"
  if ! run_timed "${WORK_DIR}/parity-rss.txt" "$PY_BIN" "$REPO_DIR/sidecars/paper-trader/replay_tape.py" \
    "${TAPE_DIR}/${ENV_PREFIX%/}" --json "$REPLAY_JSON" --md "$REPLAY_MD" > /dev/null; then
    PARITY_EXIT=1
    echo "[backtest] WARNING: replay_tape.py exited non-zero; continuing to planner replay" >&2
  fi
fi

# Sequential wave loop: peak RAM is max(convert, replay); peak disk is tape + one wave.
CAPTURES_DIR="${WORK_DIR}/captures"
RUNS_JSON="${WORK_DIR}/runs.json"
mkdir -p "$CAPTURES_DIR"
: > "$PLANNER_OUT"
export NODE_OPTIONS="--max-old-space-size=${HEAP_MB}"

waves=0
from=""
max_wave_bytes=0
while :; do
  waves=$((waves + 1))
  write_status "running" "planner_wave_${waves}"
  check_disk "$WORK_DIR" "$((MIN_FREE_MB + WAVE_MB))" "wave ${waves} convert"

  convert_cmd=("$PY_BIN" -I "$SCRIPT_DIR/planner-replay-tape.py" --tape "${TAPE_DIR}/${ENV_PREFIX%/}" --out "$CAPTURES_DIR" --wave-mb "$WAVE_MB")
  if [ -n "$from" ]; then
    convert_cmd+=(--from "$from")
  fi
  if ! run_timed "${WORK_DIR}/convert-rss-${waves}.txt" "${convert_cmd[@]}" > "${WORK_DIR}/convert-${waves}.json"; then
    fail_with "convert_failed" "planner-replay-tape.py failed on wave ${waves}" 1
  fi

  next="$(jq -r '.next // empty' "${WORK_DIR}/convert-${waves}.json")"
  wave_bytes="$(jq -r '.waveBytes // 0' "${WORK_DIR}/convert-${waves}.json")"
  if [ "$wave_bytes" -gt "$max_wave_bytes" ]; then
    max_wave_bytes="$wave_bytes"
  fi
  if [ -n "$next" ] && [ "$next" = "$from" ]; then
    fail_with "wave_stalled" "wave ${waves} made no progress at slug ${next}" 1
  fi

  replay_cmd=("$TSX_BIN" "$SCRIPT_DIR/planner-replay.ts" --capture "$CAPTURES_DIR" --config "$CONFIG" --versus "$VERSUS" --delete-captures)
  if [ "$waves" -gt 1 ]; then
    replay_cmd+=(--load-runs "$RUNS_JSON")
  fi
  if [ -n "$next" ]; then
    replay_cmd+=(--save-runs "$RUNS_JSON")
  fi
  if ! (cd "$REPO_DIR" && run_timed "${WORK_DIR}/replay-rss-${waves}.txt" "${replay_cmd[@]}") >> "$PLANNER_OUT"; then
    fail_with "replay_failed" "planner-replay.ts failed on wave ${waves}" 1
  fi

  if [ -z "$next" ]; then
    break
  fi
  from="$next"
done

CONVERT_PEAK_KB="$(peak_kb "${WORK_DIR}"/convert-rss-*.txt)"
REPLAY_PEAK_KB="$(peak_kb "${WORK_DIR}"/replay-rss-*.txt)"
PARITY_PEAK_KB="$(peak_kb "${WORK_DIR}"/parity-rss.txt)"
DURATION_SECONDS="$(( $(date +%s) - STARTED_EPOCH ))"
if [ "$DURATION_SECONDS" -lt 0 ]; then DURATION_SECONDS=0; fi
FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PLANNER_LINES_JSON="$(grep -E '^(summary|paired|hedge-cap)' "$PLANNER_OUT" | jq -R -s 'split("\n") | map(select(length > 0))' || echo '[]')"
PARITY_JSON="null"
if [ -f "$REPLAY_JSON" ]; then
  PARITY_JSON="$(jq '{orders: (.orders // null), agree: (.agree // null), filledLive: (.filled_live // null), filledLiveAgree: (.filled_live_agree // null), replayOnlyFills: (.replay_only_fills // null), refusedLive: (.refused_live // null), refusedAgree: (.refused_agree // null), tapeGapCount: (.tape.tape_gap_count // null), readErrorCount: (.tape.read_error_count // null), faults: (.faults // [])}' "$REPLAY_JSON" 2>/dev/null || echo 'null')"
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
  --argjson waves "$waves" \
  --argjson maxWaveBytes "$max_wave_bytes" \
  --argjson convertPeakKb "$CONVERT_PEAK_KB" \
  --argjson replayPeakKb "$REPLAY_PEAK_KB" \
  --argjson parityPeakKb "$PARITY_PEAK_KB" \
  --argjson parityExit "$PARITY_EXIT" \
  --argjson parity "$PARITY_JSON" \
  --argjson plannerSummary "$PLANNER_LINES_JSON" \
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
    waves: $waves,
    maxWaveBytes: $maxWaveBytes,
    convertPeakKb: $convertPeakKb,
    replayPeakKb: $replayPeakKb,
    parityPeakKb: $parityPeakKb,
    parityExit: $parityExit,
    parity: $parity,
    tapeBytes: ($sync[0].selectedBytes // 0),
    tapeObjects: ($sync[0].selectedObjects // 0),
    roots: ($sync[0].roots // []),
    plannerSummary: $plannerSummary,
    durationSeconds: $durationSeconds,
    startedAt: $startedAt,
    finishedAt: $finishedAt
  }' > "$tmp_summary"
mv "$tmp_summary" "$SUMMARY_FILE"

write_status "done" "done"
echo "[backtest] DONE runId=${RUN_ID} waves=${waves} duration=${DURATION_SECONDS}s"
