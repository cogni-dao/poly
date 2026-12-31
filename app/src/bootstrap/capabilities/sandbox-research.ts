// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/sandbox-research`
 * Purpose: Dispatch and poll zero-CI TS/ESM quant research scripts on Poly's
 *   EU-placed OpenSandbox worker (`poly-sandbox[-test|-preview]`) in 2 isolated
 *   concurrent slots under `/workspace/.research/`.
 * Scope: Thin composition over `ExecdSandboxClient` from `@cogni/sandbox`.
 *   Requires zero S3/tape credentials and never touches `/workspace/.backtest/`.
 * Invariants:
 *   - NO_SECRETS_IN_APP_OR_LOGS: SANDBOX_EXECD_TOKEN stays in ExecdSandboxClient header only.
 *   - NO_PUSH_TOKEN: public repo fetch only; no GitHub credentials passed to sandbox.
 *   - TWO_CONCURRENT_SLOTS: `alloc.lock` serializes slot-1/slot-2 acquisition & stale reclaim.
 *   - NO_SHELL_INTERPOLATION: fixed script templates; all parameters travel via `envs` or base64 JSON.
 *   - O_NOFOLLOW_BOUNDED_READS: candidate-writable outputs read with O_NOFOLLOW + S_ISREG + byte caps.
 * Side-effects: HTTPS calls to execd `/command` and registered event logs.
 * Links: scripts/quant/run-sandbox-research.sh, scripts/quant/sandbox_bundle_research.mjs,
 *   app/src/features/backtest/research-contract.ts, work/items/task.1791071425
 * @internal
 */

import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { ExecdSandboxClient, SandboxRequestError } from "@cogni/sandbox";
import { resolveSandboxWorkspaceOrigin } from "@/bootstrap/capabilities/sandbox-workspace";
import {
	extractSentinelJson,
	MAX_RESEARCH_ARG_CHARS,
	MAX_RESEARCH_LOG_TAIL_CHARS,
	MAX_RESEARCH_OUTPUT_BYTES,
	MAX_RESEARCH_RESULT_GZIP_BYTES,
	MAX_RESEARCH_RESULT_JSON_BYTES,
	RESEARCH_LAUNCH_SENTINEL,
	RESEARCH_LIST_SENTINEL,
	RESEARCH_NOTE,
	RESEARCH_OUTPUT_SENTINEL,
	RESEARCH_RESULT_SENTINEL,
	RESEARCH_STATUS_SENTINEL,
	RESEARCH_STOP_SENTINEL,
	ResearchErrorCodeSchema,
	ResearchHistoryItemSchema,
	type ResearchHistoryResponse,
	ResearchLaunchFrameSchema,
	ResearchListFrameSchema,
	ResearchModeSchema,
	ResearchOutputChunkFrameSchema,
	type ResearchResultEncoding,
	ResearchRunStateSchema,
	type ResearchStartInput,
	type ResearchStartResponse,
	ResearchStatusFrameSchema,
	type ResearchStatusResponse,
	ResearchStopFrameSchema,
	type ResearchStopResponse,
	scrubBacktestOutput,
	scrubJsonSecrets,
	validateInlineResearchScript,
} from "@/features/backtest/research-contract";
import { getNodeName } from "@/shared/config";
import type { ServerEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

const DEFAULT_REPO_URL = "https://github.com/cogni-dao/poly.git";
const LAUNCH_TIMEOUT_MS = 45_000;
const STATUS_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 20_000;
const CHUNK_TIMEOUT_MS = 10_000;
const CHUNK_DEADLINE_MS = 25_000;
const CHUNK_RETRY_RESERVE_MS = 1_500;
const CHUNK_CONCURRENCY = 4;
const RESULT_CHUNK_BYTES = 18_000;
const OUTPUT_CHUNK_BYTES = 15_000;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Fixed shell template for two-slot launch using serialized alloc.lock + git.lock + git archive. */
export const RESEARCH_LAUNCH_COMMAND = `set -euo pipefail
umask 077
ROOT="/workspace/.research"
SLOTS="$ROOT/slots"
CACHE="$ROOT/cache"
REPO="$CACHE/repo"
RUN_DIR="$ROOT/runs/$RS_RUN_ID"
SENTINEL="${RESEARCH_LAUNCH_SENTINEL}"

if [[ ! "$RS_RUN_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  jq -nc '{outcome:"launch_failed",message:"invalid run id"}' | sed "s/^/$SENTINEL/"
  exit 0
fi
if [ -n "\${RS_COMMIT_SHA:-}" ] && [[ ! "$RS_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  jq -nc '{outcome:"launch_failed",message:"invalid commit sha"}' | sed "s/^/$SENTINEL/"
  exit 0
fi
if [[ ! "$RS_HEAP_MB" =~ ^[0-9]+$ ]]; then
  jq -nc '{outcome:"launch_failed",message:"invalid heapMb"}' | sed "s/^/$SENTINEL/"
  exit 0
fi

# Pre-launch cgroup working-set headroom check (require heapMb + 1024 MiB free when container has finite limit).
headroom_check="$(python3 -I - "$RS_HEAP_MB" <<'PY'
import json, os, re, sys
from pathlib import Path
heap_mb = int(sys.argv[1])
ONE_PIB = 1 << 50
MIB = 1024 * 1024
UINT_RE = re.compile(r"^[0-9]+$")
def read_int(p, allow_zero=False):
    try:
        raw = p.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw or raw == "max" or not UINT_RE.fullmatch(raw):
        return None
    v = int(raw)
    if allow_zero:
        return v if 0 <= v < ONE_PIB else None
    return v if 0 < v < ONE_PIB else None
def read_stat(p):
    out = {}
    try:
        txt = p.read_text(encoding="utf-8")
    except OSError:
        return out
    for line in txt.splitlines():
        parts = line.split()
        if len(parts) >= 2 and UINT_RE.fullmatch(parts[1]):
            v = int(parts[1])
            if 0 <= v < ONE_PIB:
                out[parts[0]] = v
    return out
v2_dir = Path(os.environ.get("RESEARCH_CGROUP_V2_DIR") or "/sys/fs/cgroup")
v1_dir = Path(os.environ.get("RESEARCH_CGROUP_V1_DIR") or "/sys/fs/cgroup/memory")
lim = read_int(v2_dir / "memory.max", allow_zero=False)
cur = read_int(v2_dir / "memory.current", allow_zero=True)
inactive_file = None
anon = None
if lim is not None and cur is not None:
    st = read_stat(v2_dir / "memory.stat")
    inactive_file = st.get("inactive_file")
    anon = st.get("anon")
else:
    lim = read_int(v1_dir / "memory.limit_in_bytes", allow_zero=False)
    cur = read_int(v1_dir / "memory.usage_in_bytes", allow_zero=True)
    if lim is not None and cur is not None:
        st = read_stat(v1_dir / "memory.stat")
        inactive_file = st["total_inactive_file"] if "total_inactive_file" in st else st.get("inactive_file")
        anon = st["total_rss"] if "total_rss" in st else st.get("rss")
if lim is not None and cur is not None:
    working_set = max(0, cur - inactive_file) if inactive_file is not None else cur
    free_mb = max(0, lim - working_set) // MIB
    need_mb = heap_mb + 1024
    if free_mb < need_mb:
        print(json.dumps({
            "ok": False,
            "freeMb": free_mb,
            "needMb": need_mb,
            "workingSetMb": working_set // MIB,
            "rawMb": cur // MIB,
            "limitMb": lim // MIB,
            "anonMb": (anon // MIB) if anon is not None else None,
            "inactiveFileMb": (inactive_file // MIB) if inactive_file is not None else None,
        }))
        sys.exit(0)
print(json.dumps({"ok": True}))
PY
)"
if [ "$(printf '%s' "$headroom_check" | jq -r '.ok')" != "true" ]; then
  read -r free_mb need_mb ws_mb raw_mb lim_mb anon_mb inactive_mb <<< "$(printf '%s' "$headroom_check" | jq -r '"\\(.freeMb // "?") \\(.needMb // "?") \\(.workingSetMb // "?") \\(.rawMb // "?") \\(.limitMb // "?") \\(.anonMb // "na") \\(.inactiveFileMb // "na")"')"
  jq -nc --arg m "insufficient memory headroom (working-set free \${free_mb} MiB < required \${need_mb} MiB; workingSetMb=\${ws_mb} rawMb=\${raw_mb} limitMb=\${lim_mb} anonMb=\${anon_mb} inactiveFileMb=\${inactive_mb})" '{outcome:"insufficient_memory_headroom",message:$m}' | sed "s/^/$SENTINEL/"
  exit 0
fi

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

mkdir -p "$ROOT/runs" "$SLOTS" "$CACHE"
ALLOC_LOCK="$SLOTS/alloc.lock"
acquired_alloc=0
for _try in $(seq 1 40); do
  if mkdir "$ALLOC_LOCK" 2>/dev/null; then
    acquired_alloc=1
    date +%s > "$ALLOC_LOCK/ts"
    break
  fi
  now_ep="$(date +%s)"
  lock_mt="$(stat -c %Y "$ALLOC_LOCK" 2>/dev/null || echo "$now_ep")"
  if [ $((now_ep - lock_mt)) -ge 30 ]; then
    rm -rf "$ALLOC_LOCK"
    continue
  fi
  sleep 0.25
done
if [ "$acquired_alloc" -ne 1 ]; then
  jq -nc '{outcome:"launch_failed",message:"could not acquire slot allocator lock"}' | sed "s/^/$SENTINEL/"
  exit 0
fi

created_slot_lock=""
cleanup_alloc() {
  if [ -n "$created_slot_lock" ] && [ -d "$created_slot_lock" ]; then
    if [ "$(cat "$created_slot_lock/runId" 2>/dev/null || true)" = "$RS_RUN_ID" ]; then
      rm -rf "$created_slot_lock" 2>/dev/null || true
    fi
    created_slot_lock=""
  fi
  if [ "$acquired_alloc" -eq 1 ]; then
    rm -rf "$ALLOC_LOCK" 2>/dev/null || true
    acquired_alloc=0
  fi
}
trap cleanup_alloc EXIT

chosen_slot=0
active_ids=()
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
for s in 1 2; do
  sl="$SLOTS/slot-\${s}.lock"
  if [ -d "$sl" ]; then
    hp="$(cat "$sl/pid" 2>/dev/null || true)"
    hr="$(cat "$sl/runId" 2>/dev/null || true)"
    if [ -n "$hp" ]; then
      if pid_alive "$hp"; then
        [ -n "$hr" ] && active_ids+=("$hr")
        continue
      fi
      rm -rf "$sl"
    else
      now_ep="$(date +%s)"
      lm="$(stat -c %Y "$sl" 2>/dev/null || echo "$now_ep")"
      if [ $((now_ep - lm)) -lt 30 ]; then
        [ -n "$hr" ] && active_ids+=("$hr")
        continue
      fi
      rm -rf "$sl"
    fi
  fi
  if mkdir "$sl" 2>/dev/null; then
    chosen_slot="$s"
    created_slot_lock="$sl"
    printf '%s\n' "$RS_RUN_ID" > "$sl/runId"
    printf '%s\n' "$started_at" > "$sl/startedAt"
    break
  fi
done

if [ "$chosen_slot" -eq 0 ]; then
  ids_json="$(printf '%s\n' "\${active_ids[@]:-}" | jq -Rc 'select(length > 0)' | jq -sc .)"
  jq -nc --argjson a "$ids_json" '{outcome:"slots_busy",activeRunIds:$a}' | sed "s/^/$SENTINEL/"
  exit 0
fi

SLOT_LOCK="$SLOTS/slot-\${chosen_slot}.lock"
mkdir -p "$RUN_DIR"
chmod 700 "$RUN_DIR"
printf '%s' "$RS_REQUEST_B64" | base64 -d > "$RUN_DIR/request.json"
chmod 600 "$RUN_DIR/request.json"
tmp_req="$(mktemp "$RUN_DIR/request.XXXXXX.tmp")"
jq --argjson slot "$chosen_slot" --arg startedAt "$started_at" '. + {slot: $slot, startedAt: $startedAt}' "$RUN_DIR/request.json" > "$tmp_req"
chmod 600 "$tmp_req"
mv "$tmp_req" "$RUN_DIR/request.json"

if [ -n "\${RS_INLINE_B64:-}" ]; then
  printf '%s' "$RS_INLINE_B64" | base64 -d > "$RUN_DIR/inline-script.ts"
  chmod 600 "$RUN_DIR/inline-script.ts"
fi

tmp_status="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
jq -nc \
  --arg runId "$RS_RUN_ID" \
  --arg startedAt "$started_at" \
  --arg mode "$RS_MODE" \
  --arg scriptPath "\${RS_SCRIPT_PATH:-}" \
  --arg scriptSha "$RS_SCRIPT_SHA256" \
  --arg commitSha "\${RS_COMMIT_SHA:-}" \
  --arg label "\${RS_LABEL:-}" \
  --argjson slot "$chosen_slot" \
  '{runId:$runId,status:"running",phase:"bootstrapping",pid:null,slot:$slot,mode:$mode,scriptPath:(if $scriptPath=="" then null else $scriptPath end),scriptSha256:$scriptSha,commitSha:(if $commitSha=="" then null else $commitSha end),label:(if $label=="" then null else $label end),startedAt:$startedAt,updatedAt:$startedAt,finishedAt:null,durationSeconds:null,exitCode:null,peakRssMb:null,errorCode:null,message:null}' \
  > "$tmp_status"
chmod 600 "$tmp_status"
mv "$tmp_status" "$RUN_DIR/status.json"

created_slot_lock=""
cleanup_alloc
trap - EXIT

unset RS_REQUEST_B64 RS_INLINE_B64 SANDBOX_EXECD_TOKEN EXECD_ACCESS_TOKEN NODE_AI_OPERATOR_KEY GH_TOKEN GITHUB_TOKEN COGNI_NODE_API_KEY DATABASE_URL POLY_TAPE_S3_ENDPOINT POLY_TAPE_S3_BUCKET POLY_TAPE_S3_READ_KEY_ID POLY_TAPE_S3_READ_SECRET POLY_TAPE_S3_WRITE_KEY_ID POLY_TAPE_S3_WRITE_SECRET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN || true

export RS_REPO_URL="${DEFAULT_REPO_URL}"
nohup setsid bash -c '
  set -euo pipefail
  umask 077
  RUN_DIR="$1"; SLOT_LOCK="$2"; CACHE="$3"; REPO="$4"; RUN_ID="$5"; COMMIT_SHA="$6"; REPO_URL="$7"; STARTED_AT="$8"; SLOT="$9"; RS_MODE="\${10}"; RS_SCRIPT_PATH="\${11}"; RS_SCRIPT_SHA="\${12}"; RS_LABEL="\${13}"
  WORK_DIR="$RUN_DIR/work"
  GIT_LOCK="$CACHE/git.lock"
  release_slot() {
    if [ "$(cat "$SLOT_LOCK/runId" 2>/dev/null || true)" = "$RUN_ID" ]; then
      rm -rf "$SLOT_LOCK" 2>/dev/null || true
    fi
  }
  fail_boot() {
    local code="$1"; local msg="$2"
    if [ "$(jq -r '\\''.status // empty'\\'' "$RUN_DIR/status.json" 2>/dev/null || true)" != "stopped" ]; then
      now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      tmp="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
      jq -nc --arg runId "$RUN_ID" --arg startedAt "$STARTED_AT" --arg now "$now" --arg code "$code" --arg msg "$msg" --arg mode "$RS_MODE" --arg scriptPath "$RS_SCRIPT_PATH" --arg scriptSha "$RS_SCRIPT_SHA" --arg commitSha "$COMMIT_SHA" --arg label "$RS_LABEL" --argjson slot "$SLOT" --argjson pid "$$" \
        '\\''{runId:$runId,status:"failed",phase:"bootstrapping",pid:$pid,slot:$slot,mode:$mode,scriptPath:(if $scriptPath=="" then null else $scriptPath end),scriptSha256:(if $scriptSha=="" then null else $scriptSha end),commitSha:(if $commitSha=="" then null else $commitSha end),label:(if $label=="" then null else $label end),startedAt:$startedAt,updatedAt:$now,finishedAt:$now,durationSeconds:null,exitCode:null,peakRssMb:null,errorCode:$code,message:$msg}'\\'' \
        > "$tmp" && mv "$tmp" "$RUN_DIR/status.json"
    fi
    rm -rf "$WORK_DIR" 2>/dev/null || true
    release_slot
    exit 1
  }

  echo "[research] bootstrap started runId=$RUN_ID slot=$SLOT at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  mkdir -p "$CACHE" "$WORK_DIR/repo"
  chmod 700 "$WORK_DIR"
  git_got=0
  for _g in $(seq 1 120); do
    if mkdir "$GIT_LOCK" 2>/dev/null; then
      git_got=1
      date +%s > "$GIT_LOCK/ts"
      break
    fi
    now_ep="$(date +%s)"
    lm="$(stat -c %Y "$GIT_LOCK" 2>/dev/null || echo "$now_ep")"
    if [ $((now_ep - lm)) -ge 180 ]; then
      rm -rf "$GIT_LOCK"
      continue
    fi
    sleep 0.25
  done
  if [ "$git_got" -ne 1 ]; then
    fail_boot "bootstrap_failed" "timed out waiting for git.lock"
  fi
  release_git() {
    if [ "$git_got" -eq 1 ]; then
      rm -rf "$GIT_LOCK" 2>/dev/null || true
      git_got=0
    fi
  }
  trap release_git EXIT

  target="\${COMMIT_SHA:-main}"
  if [ ! -f "$REPO/HEAD" ]; then
    rm -rf "$REPO" "$REPO.tmp"
    git clone --quiet --bare --depth 1 --no-tags "$REPO_URL" "$REPO.tmp" || fail_boot "bootstrap_failed" "git bare clone failed"
    mv "$REPO.tmp" "$REPO"
  fi
  git -C "$REPO" fetch --quiet --depth 1 origin "$target" || fail_boot "bootstrap_failed" "git fetch failed for $target"
  RESOLVED_SHA="$(git -C "$REPO" rev-parse FETCH_HEAD)"
  [[ "$RESOLVED_SHA" =~ ^[0-9a-f]{40}$ ]] || fail_boot "bootstrap_failed" "unexpected FETCH_HEAD sha"
  git -C "$REPO" archive "$RESOLVED_SHA" | tar -xf - -C "$WORK_DIR/repo" || fail_boot "bootstrap_failed" "git archive failed"
  release_git
  trap - EXIT

  tmp_req="$(mktemp "$RUN_DIR/request.XXXXXX.tmp")"
  jq --arg sha "$RESOLVED_SHA" '\\''. + {resolvedCommitSha: $sha}'\\'' "$RUN_DIR/request.json" > "$tmp_req"
  chmod 600 "$tmp_req"
  mv "$tmp_req" "$RUN_DIR/request.json"
  echo "[research] archived $RESOLVED_SHA into $WORK_DIR/repo"
  exec bash "$WORK_DIR/repo/scripts/quant/run-sandbox-research.sh" "$RUN_DIR/request.json"
' _ "$RUN_DIR" "$SLOT_LOCK" "$CACHE" "$REPO" "$RS_RUN_ID" "$RS_COMMIT_SHA" "$RS_REPO_URL" "$started_at" "$chosen_slot" "$RS_MODE" "\${RS_SCRIPT_PATH:-}" "$RS_SCRIPT_SHA256" "\${RS_LABEL:-}" </dev/null >> "$RUN_DIR/runner.log" 2>&1 &
pid=$!
printf '%s\n' "$pid" > "$SLOT_LOCK/pid"
printf '%s\n' "$pid" > "$RUN_DIR/pid"
sleep 0.1
if ! pid_alive "$pid"; then
  if [ ! -f "$RUN_DIR/status.json" ] || [ "$(jq -r '.status // "running"' "$RUN_DIR/status.json" 2>/dev/null || echo running)" = "running" ]; then
    now_fail="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    tmp_fail="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
    jq -nc --arg runId "$RS_RUN_ID" --arg startedAt "$started_at" --arg now "$now_fail" --argjson slot "$chosen_slot" --argjson pid "$pid" \
      '{runId:$runId,status:"failed",phase:"failed",pid:$pid,slot:$slot,startedAt:$startedAt,updatedAt:$now,finishedAt:$now,durationSeconds:null,exitCode:null,peakRssMb:null,errorCode:"launch_failed",message:"detached research process exited immediately"}' \
      > "$tmp_fail" && mv "$tmp_fail" "$RUN_DIR/status.json"
    if [ "$(cat "$SLOT_LOCK/runId" 2>/dev/null || true)" = "$RS_RUN_ID" ]; then rm -rf "$SLOT_LOCK"; fi
    jq -nc '{outcome:"launch_failed",message:"detached research process exited immediately"}' | sed "s/^/$SENTINEL/"
    exit 0
  fi
fi
jq -nc --arg runId "$RS_RUN_ID" --argjson pid "$pid" --argjson slot "$chosen_slot" --arg startedAt "$started_at" '{outcome:"started",runId:$runId,pid:$pid,slot:$slot,startedAt:$startedAt}' | sed "s/^/$SENTINEL/"`;

/** Fixed shell template for polling research run status with <=28 KiB ASCII frames and inline/chunked gzip result.json. */
export const RESEARCH_STATUS_COMMAND = `set -euo pipefail
SENTINEL="${RESEARCH_STATUS_SENTINEL}"
python3 -I - "$RS_RUN_ID" <<'PY' 2>/dev/null | sed "s/^/$SENTINEL/"
import base64, gzip, hashlib, json, math, os, re, stat, sys
from pathlib import Path

SENTINEL_LEN = len("${RESEARCH_STATUS_SENTINEL}")
FRAME_LIMIT = 28000
BASE_LIMIT = 27700
TAIL_JSON_LIMIT = 5000
ARGS_JSON_LIMIT = 6000
MAX_RESULT_BYTES = ${MAX_RESEARCH_RESULT_JSON_BYTES}
MAX_TAIL_RAW_BYTES = ${MAX_RESEARCH_LOG_TAIL_CHARS}

def dumps(obj) -> str:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=True)

def fit_json_str(value: str, max_json_chars: int, from_tail: bool = False) -> str:
    if len(dumps(value)) <= max_json_chars:
        return value
    lo, hi = 0, len(value)
    best = ""
    while lo <= hi:
        mid = (lo + hi) // 2
        cand = value[len(value) - mid:] if from_tail else value[:mid]
        if len(dumps(cand)) <= max_json_chars:
            best = cand
            lo = mid + 1
        else:
            hi = mid - 1
    return best

def bound_str(val, max_json_chars: int):
    if not isinstance(val, str) or len(val) == 0:
        return None
    return fit_json_str(val, max_json_chars, from_tail=False)

def bound_args(val):
    if not isinstance(val, list):
        return []
    out = []
    for item in val[:32]:
        if not isinstance(item, str):
            continue
        clipped = fit_json_str(item[:256], 256 * 6, from_tail=False)
        trial = out + [clipped]
        if len(dumps(trial)) > ARGS_JSON_LIMIT:
            break
        out = trial
    return out

def project_meta(raw, include_args: bool):
    if not isinstance(raw, dict):
        return None
    proj = {
        "runId": bound_str(raw.get("runId"), 64),
        "status": bound_str(raw.get("status"), 32),
        "phase": bound_str(raw.get("phase"), 128),
        "mode": bound_str(raw.get("mode"), 32),
        "scriptPath": bound_str(raw.get("scriptPath"), 320),
        "scriptSha256": bound_str(raw.get("scriptSha256"), 128),
        "commitSha": bound_str(raw.get("commitSha"), 80),
        "label": bound_str(raw.get("label"), 256),
        "workItemId": bound_str(raw.get("workItemId"), 80),
        "vertical": bound_str(raw.get("vertical"), 80),
        "verdict": bound_str(raw.get("verdict"), 80),
        "slot": raw.get("slot") if raw.get("slot") in (1, 2) else None,
        "pid": raw.get("pid") if isinstance(raw.get("pid"), int) and not isinstance(raw.get("pid"), bool) else None,
        "startedAt": bound_str(raw.get("startedAt"), 64),
        "updatedAt": bound_str(raw.get("updatedAt"), 64),
        "finishedAt": bound_str(raw.get("finishedAt"), 64),
        "durationSeconds": raw.get("durationSeconds") if isinstance(raw.get("durationSeconds"), (int, float)) and not isinstance(raw.get("durationSeconds"), bool) and math.isfinite(raw.get("durationSeconds")) and raw.get("durationSeconds") >= 0 else None,
        "exitCode": raw.get("exitCode") if isinstance(raw.get("exitCode"), int) and not isinstance(raw.get("exitCode"), bool) else None,
        "peakRssMb": raw.get("peakRssMb") if isinstance(raw.get("peakRssMb"), (int, float)) and not isinstance(raw.get("peakRssMb"), bool) and math.isfinite(raw.get("peakRssMb")) and raw.get("peakRssMb") >= 0 else None,
        "resultBytes": raw.get("resultBytes") if isinstance(raw.get("resultBytes"), int) and not isinstance(raw.get("resultBytes"), bool) and raw.get("resultBytes") >= 0 else None,
        "resultTruncated": raw.get("resultTruncated") if isinstance(raw.get("resultTruncated"), bool) else None,
        "errorCode": bound_str(raw.get("errorCode"), 64),
        "message": bound_str(raw.get("message"), 1024),
    }
    if include_args:
        proj["args"] = bound_args(raw.get("args"))
    return proj

run_id = sys.argv[1]
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", run_id):
    print(dumps({"outcome": "not_found"}))
    sys.exit(0)

run_dir = Path("/workspace/.research/runs") / run_id
try:
    st_dir = os.lstat(run_dir)
    if not stat.S_ISDIR(st_dir.st_mode) or stat.S_ISLNK(st_dir.st_mode):
        print(dumps({"outcome": "not_found"}))
        sys.exit(0)
except OSError:
    print(dumps({"outcome": "not_found"}))
    sys.exit(0)

FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
ALLOWED_CTRL = {chr(9), chr(10), chr(13)}

def stat_reg_size(p: Path) -> int:
    try:
        st = os.lstat(p)
        return int(st.st_size) if stat.S_ISREG(st.st_mode) else 0
    except OSError:
        return 0

def read_reg_bytes(p: Path, max_bytes: int, from_tail: bool = False) -> bytes:
    try:
        fd = os.open(str(p), FLAGS)
    except OSError:
        return b""
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return b""
        size = int(st.st_size)
        if from_tail and size > max_bytes:
            os.lseek(fd, size - max_bytes, os.SEEK_SET)
        chunks = []
        rem = max_bytes
        while rem > 0:
            buf = os.read(fd, rem)
            if not buf:
                break
            chunks.append(buf)
            rem -= len(buf)
        return b"".join(chunks)
    except OSError:
        return b""
    finally:
        os.close(fd)

def read_json(p: Path, max_bytes: int):
    raw = read_reg_bytes(p, max_bytes, from_tail=False)
    if not raw:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return None

def sanitize_tail(b: bytes) -> str:
    txt = "".join(ch for ch in b.decode("utf-8", errors="replace") if ch in ALLOWED_CTRL or 32 <= ord(ch) <= 126)
    return fit_json_str(txt, TAIL_JSON_LIMIT, from_tail=True)

raw_status = read_json(run_dir / "status.json", 65536)
raw_summary = read_json(run_dir / "summary.json", 65536)
status = project_meta(raw_status, include_args=False)
summary = project_meta(raw_summary, include_args=True)

stdout_path = run_dir / "script.stdout.log"
stderr_path = run_dir / "script.stderr.log"
runner_path = run_dir / "runner.log"
stdout_bytes = stat_reg_size(stdout_path)
stderr_bytes = stat_reg_size(stderr_path)
stdout_tail = sanitize_tail(read_reg_bytes(stdout_path, MAX_TAIL_RAW_BYTES, from_tail=True))
stderr_tail = sanitize_tail(read_reg_bytes(stderr_path, MAX_TAIL_RAW_BYTES, from_tail=True))
if not stderr_tail and stat_reg_size(runner_path) > 0:
    stderr_tail = sanitize_tail(read_reg_bytes(runner_path, MAX_TAIL_RAW_BYTES, from_tail=True))

pid = None
if status and isinstance(status.get("pid"), int):
    pid = status["pid"]
if pid is None:
    try:
        pid_txt = read_reg_bytes(run_dir / "pid", 32).decode("ascii", errors="ignore").strip()
        if pid_txt.isdigit():
            pid = int(pid_txt)
    except Exception:
        pid = None

alive = False
if isinstance(pid, int) and pid > 1:
    try:
        os.kill(pid, 0)
        stat_txt = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        state_tok = stat_txt.rsplit(") ", 1)[-1].split()[0]
        alive = (state_tok != "Z")
    except OSError:
        alive = False

res_path = run_dir / "result.json"
result_bytes = 0
result_encoding = "none"
result_gzip_b64 = None
result_gzip_bytes = 0
result_gzip_sha256 = None
gz_b64_cand = None
try:
    res_fd = os.open(str(res_path), FLAGS)
except OSError:
    res_fd = None

if res_fd is not None:
    try:
        st_res = os.fstat(res_fd)
        if stat.S_ISREG(st_res.st_mode):
            if int(st_res.st_size) > MAX_RESULT_BYTES:
                result_bytes = int(st_res.st_size)
                result_encoding = "oversize"
            else:
                chunks = []
                rem = MAX_RESULT_BYTES + 1
                while rem > 0:
                    buf = os.read(res_fd, rem)
                    if not buf:
                        break
                    chunks.append(buf)
                    rem -= len(buf)
                raw_res = b"".join(chunks)
                result_bytes = len(raw_res)
                if result_bytes > MAX_RESULT_BYTES:
                    result_encoding = "oversize"
                elif result_bytes > 0:
                    gz = gzip.compress(raw_res, compresslevel=6, mtime=0)
                    result_gzip_bytes = len(gz)
                    result_gzip_sha256 = hashlib.sha256(gz).hexdigest()
                    gz_b64_cand = base64.b64encode(gz).decode("ascii")
                    result_encoding = "chunked_gzip"
    except OSError:
        pass
    finally:
        os.close(res_fd)

if result_encoding == "none" and result_bytes == 0:
    meta_bytes = None
    if status and isinstance(status.get("resultBytes"), int):
        meta_bytes = status["resultBytes"]
    elif summary and isinstance(summary.get("resultBytes"), int):
        meta_bytes = summary["resultBytes"]
    if isinstance(meta_bytes, int) and meta_bytes >= 0:
        result_bytes = meta_bytes

frame = {
    "outcome": "found",
    "alive": alive,
    "status": status,
    "summary": summary,
    "resultJson": None,
    "resultEncoding": result_encoding,
    "resultGzipB64": None,
    "resultGzipBytes": result_gzip_bytes,
    "resultGzipSha256": result_gzip_sha256,
    "resultBytes": result_bytes,
    "stdoutBytes": stdout_bytes,
    "stderrBytes": stderr_bytes,
    "stdoutTail": stdout_tail,
    "stderrTail": stderr_tail,
}

# Guarantee base frame stays under BASE_LIMIT (leaving room for chunked_gzip metadata <= FRAME_LIMIT).
def frame_len(obj) -> int:
    return SENTINEL_LEN + len(dumps(obj))

if frame_len(frame) > BASE_LIMIT:
    frame["stderrTail"] = ""
if frame_len(frame) > BASE_LIMIT:
    frame["stdoutTail"] = ""
if frame_len(frame) > BASE_LIMIT and isinstance(frame["summary"], dict):
    frame["summary"]["args"] = []
if frame_len(frame) > BASE_LIMIT:
    for meta_key in ("status", "summary"):
        meta_obj = frame[meta_key]
        if isinstance(meta_obj, dict) and isinstance(meta_obj.get("message"), str):
            meta_obj["message"] = fit_json_str(meta_obj["message"], 256, from_tail=False)

if gz_b64_cand is not None:
    cand = dict(frame)
    cand["resultEncoding"] = "inline_gzip"
    cand["resultGzipB64"] = gz_b64_cand
    if frame_len(cand) <= FRAME_LIMIT:
        frame = cand

print(dumps(frame))
PY`;

/** Fixed shell template for bounded base64 chunk reads of deterministically gzipped result.json (O_NOFOLLOW + S_ISREG). */
export const RESEARCH_RESULT_CHUNK_COMMAND = `set -euo pipefail
SENTINEL="${RESEARCH_RESULT_SENTINEL}"
python3 -I - "$RS_RUN_ID" "$RS_OFFSET" "$RS_LENGTH" <<'PY' 2>/dev/null | sed "s/^/$SENTINEL/"
import base64, gzip, json, os, re, stat, sys
MAX_RESULT_BYTES = ${MAX_RESEARCH_RESULT_JSON_BYTES}
def emit(obj):
    print(json.dumps(obj, separators=(",", ":"), ensure_ascii=True))
run_id, off_s, len_s = sys.argv[1:4]
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", run_id):
    emit({"outcome": "error", "message": "invalid_run_id"})
    sys.exit(0)
if not re.fullmatch(r"[0-9]+", off_s) or not re.fullmatch(r"[1-9][0-9]*", len_s):
    emit({"outcome": "error", "message": "invalid_chunk_args"})
    sys.exit(0)
offset = int(off_s)
length = int(len_s)
if length > 18432:
    emit({"outcome": "error", "message": "chunk_too_large"})
    sys.exit(0)
path = os.path.join("/workspace/.research/runs", run_id, "result.json")
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(path, flags)
except FileNotFoundError:
    emit({"outcome": "not_found"})
    sys.exit(0)
except OSError:
    emit({"outcome": "error", "message": "open_failed"})
    sys.exit(0)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        emit({"outcome": "error", "message": "not_regular_file"})
        sys.exit(0)
    if int(st.st_size) > MAX_RESULT_BYTES:
        emit({"outcome": "error", "message": "result_oversize"})
        sys.exit(0)
    chunks = []
    rem = MAX_RESULT_BYTES + 1
    while rem > 0:
        buf = os.read(fd, rem)
        if not buf:
            break
        chunks.append(buf)
        rem -= len(buf)
    raw = b"".join(chunks)
    if len(raw) > MAX_RESULT_BYTES:
        emit({"outcome": "error", "message": "result_oversize"})
        sys.exit(0)
    gz = gzip.compress(raw, compresslevel=6, mtime=0)
    total = len(gz)
    if offset > total:
        emit({"outcome": "error", "message": "offset_past_eof"})
        sys.exit(0)
    data = gz[offset:offset + length]
    emit({"outcome": "ok", "totalBytes": total, "offset": offset, "b64": base64.b64encode(data).decode("ascii")})
except OSError:
    emit({"outcome": "error", "message": "read_failed"})
finally:
    os.close(fd)
PY`;

/** Fixed shell template for bounded base64 chunk reads of script.stdout.log (O_NOFOLLOW + S_ISREG). */
export const RESEARCH_OUTPUT_CHUNK_COMMAND = `set -euo pipefail
SENTINEL="${RESEARCH_OUTPUT_SENTINEL}"
python3 -I - "$RS_RUN_ID" "$RS_OFFSET" "$RS_LENGTH" <<'PY' 2>/dev/null | sed "s/^/$SENTINEL/"
import base64, json, os, re, stat, sys
def emit(obj):
    print(json.dumps(obj, separators=(",", ":"), ensure_ascii=True))
run_id, off_s, len_s = sys.argv[1:4]
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", run_id):
    emit({"outcome": "error", "message": "invalid_run_id"})
    sys.exit(0)
if not re.fullmatch(r"[0-9]+", off_s) or not re.fullmatch(r"[1-9][0-9]*", len_s):
    emit({"outcome": "error", "message": "invalid_chunk_args"})
    sys.exit(0)
offset = int(off_s)
length = int(len_s)
if length > 15360:
    emit({"outcome": "error", "message": "chunk_too_large"})
    sys.exit(0)
path = os.path.join("/workspace/.research/runs", run_id, "script.stdout.log")
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(path, flags)
except FileNotFoundError:
    emit({"outcome": "not_found"})
    sys.exit(0)
except OSError:
    emit({"outcome": "error", "message": "open_failed"})
    sys.exit(0)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        emit({"outcome": "error", "message": "not_regular_file"})
        sys.exit(0)
    total = min(int(st.st_size), ${MAX_RESEARCH_OUTPUT_BYTES})
    if offset > total:
        emit({"outcome": "error", "message": "offset_past_eof"})
        sys.exit(0)
    os.lseek(fd, offset, os.SEEK_SET)
    chunks = []
    remaining = min(length, total - offset)
    while remaining > 0:
        buf = os.read(fd, remaining)
        if not buf:
            break
        chunks.append(buf)
        remaining -= len(buf)
    data = b"".join(chunks)
    emit({"outcome": "ok", "totalBytes": total, "offset": offset, "b64": base64.b64encode(data).decode("ascii")})
except OSError:
    emit({"outcome": "error", "message": "read_failed"})
finally:
    os.close(fd)
PY`;

/** Fixed shell template for bounded newest-first listing of `/workspace/.research/runs` (<=27 KiB ASCII frame). */
export const RESEARCH_LIST_COMMAND = `set -euo pipefail
SENTINEL="${RESEARCH_LIST_SENTINEL}"
python3 -I - "$RS_LIMIT" <<'PY' 2>/dev/null | sed "s/^/$SENTINEL/"
import json, math, os, re, stat, sys
from pathlib import Path

SENTINEL_LEN = len("${RESEARCH_LIST_SENTINEL}")
LIST_FRAME_LIMIT = 27000
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

def dumps(obj) -> str:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=True)

def bound_list_str(val, max_chars: int):
    if not isinstance(val, str) or not val:
        return None
    clipped = val[:max_chars]
    return clipped if len(dumps(clipped)) <= max_chars * 2 else clipped[: max(1, max_chars // 4)]

def read_status_obj(path: Path):
    try:
        fd = os.open(str(path), FLAGS)
    except OSError:
        return {}
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return {}
        chunks = []
        rem = 65536
        while rem > 0:
            buf = os.read(fd, rem)
            if not buf:
                break
            chunks.append(buf)
            rem -= len(buf)
        parsed = json.loads(b"".join(chunks).decode("utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}
    finally:
        os.close(fd)

try:
    limit = int(sys.argv[1])
except Exception:
    limit = 20
limit = max(1, min(50, limit))

root = Path("/workspace/.research/runs")
if not root.is_dir():
    print(dumps({"outcome": "ok", "runs": []}))
    sys.exit(0)

entries = []
try:
    for name in os.listdir(root):
        if not UUID_RE.fullmatch(name):
            continue
        d = root / name
        try:
            st = os.lstat(d)
            if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode):
                continue
            entries.append((st.st_mtime, name, d))
        except OSError:
            continue
except OSError:
    print(dumps({"outcome": "ok", "runs": []}))
    sys.exit(0)

entries.sort(key=lambda item: item[0], reverse=True)
runs = []
for _mtime, name, d in entries[:limit]:
    st_obj = read_status_obj(d / "status.json")
    raw_status = st_obj.get("status")
    status = raw_status if raw_status in ("done", "failed", "stopped", "running") else "failed"
    raw_mode = st_obj.get("mode")
    mode = raw_mode if raw_mode in ("repo_script", "inline_script") else None
    raw_slot = st_obj.get("slot")
    slot = raw_slot if raw_slot in (1, 2) else None
    phase = st_obj.get("phase")
    if not isinstance(phase, str) or not phase:
        phase = status
    runs.append({
        "runId": name,
        "status": status,
        "phase": phase[:128],
        "mode": mode,
        "scriptPath": bound_list_str(st_obj.get("scriptPath"), 320),
        "scriptSha256": bound_list_str(st_obj.get("scriptSha256"), 128),
        "commitSha": bound_list_str(st_obj.get("commitSha"), 80),
        "label": bound_list_str(st_obj.get("label"), 256),
        "workItemId": bound_list_str(st_obj.get("workItemId"), 80),
        "vertical": bound_list_str(st_obj.get("vertical"), 64),
        "verdict": bound_list_str(st_obj.get("verdict"), 64),
        "slot": slot,
        "startedAt": bound_list_str(st_obj.get("startedAt"), 64),
        "updatedAt": bound_list_str(st_obj.get("updatedAt"), 64),
        "durationSeconds": st_obj.get("durationSeconds") if isinstance(st_obj.get("durationSeconds"), (int, float)) and not isinstance(st_obj.get("durationSeconds"), bool) and math.isfinite(st_obj.get("durationSeconds")) and st_obj.get("durationSeconds") >= 0 else None,
        "exitCode": st_obj.get("exitCode") if isinstance(st_obj.get("exitCode"), int) and not isinstance(st_obj.get("exitCode"), bool) else None,
        "errorCode": bound_list_str(st_obj.get("errorCode"), 64),
    })

# Sort newest-first by startedAt, then trim AFTER sort so sentinel+frame <= 27,000 ASCII chars.
runs.sort(key=lambda r: r.get("startedAt") or "", reverse=True)
acc = []
for item in runs:
    acc.append(item)
    if SENTINEL_LEN + len(dumps({"outcome": "ok", "runs": acc})) > LIST_FRAME_LIMIT:
        acc.pop()
        continue
print(dumps({"outcome": "ok", "runs": acc}))
PY`;

/** Fixed shell template for idempotent stop: writes terminal stopped state BEFORE signaling TERM/KILL. */
export const RESEARCH_STOP_COMMAND = `set -euo pipefail
ROOT="/workspace/.research"
SLOTS="$ROOT/slots"
SENTINEL="${RESEARCH_STOP_SENTINEL}"
if [[ ! "$RS_RUN_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  jq -nc '{outcome:"not_found"}' | sed "s/^/$SENTINEL/"
  exit 0
fi
RUN_DIR="$ROOT/runs/$RS_RUN_ID"
if [ ! -d "$RUN_DIR" ] || [ -L "$RUN_DIR" ]; then
  jq -nc '{outcome:"not_found"}' | sed "s/^/$SENTINEL/"
  exit 0
fi
sf="/dev/null"
if [ -f "$RUN_DIR/status.json" ] && [ ! -L "$RUN_DIR/status.json" ] && jq -e . "$RUN_DIR/status.json" >/dev/null 2>&1; then
  sf="$RUN_DIR/status.json"
fi
cur_status="running"
if [ "$sf" != "/dev/null" ]; then
  cur_status="$(jq -r '.status // "running"' "$sf" 2>/dev/null || echo running)"
fi
if [ "$cur_status" = "done" ] || [ "$cur_status" = "failed" ] || [ "$cur_status" = "stopped" ]; then
  jq -nc --arg runId "$RS_RUN_ID" --arg status "$cur_status" '{outcome:"terminal",runId:$runId,status:$status}' | sed "s/^/$SENTINEL/"
  exit 0
fi
pid=""
slot=""
if [ "$sf" != "/dev/null" ]; then
  pid="$(jq -r '.pid // empty' "$sf" 2>/dev/null || true)"
  slot="$(jq -r '.slot // empty' "$sf" 2>/dev/null || true)"
fi
if [ -z "$pid" ] && [ -f "$RUN_DIR/pid" ]; then
  pid="$(cat "$RUN_DIR/pid" 2>/dev/null || true)"
fi
umask 077
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
tmp="$(mktemp "$RUN_DIR/status.XXXXXX.tmp")"
jq -nc --arg runId "$RS_RUN_ID" --arg now "$now" --slurpfile prev "$sf" '
  (if ($prev[0] | type) == "object" then $prev[0] else {} end) as $p |
  $p + {runId: $runId, status: "stopped", phase: "stopped", updatedAt: $now, finishedAt: $now, errorCode: null, message: "stopped by operator request"}' \
  > "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$RUN_DIR/status.json"

kill_pid_tree() {
  local root_pid="$1" sig_name="$2"
  [[ "$root_pid" =~ ^[1-9][0-9]*$ ]] && [ "$root_pid" -gt 1 ] || return 0
  python3 -I - "$root_pid" "$sig_name" <<'PY' 2>/dev/null || true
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
}

for s in 1 2; do
  sl="$SLOTS/slot-\${s}.lock"
  if [ -d "$sl" ] && [ "$(cat "$sl/runId" 2>/dev/null || true)" = "$RS_RUN_ID" ]; then
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$pid" -gt 1 ]; then
      kill_pid_tree "$pid" TERM
      for _i in 1 2 3 4 5 6 7 8 9 10; do
        if ! kill -0 "$pid" 2>/dev/null; then break; fi
        sleep 0.1
      done
      if [ -d "$sl" ] && [ "$(cat "$sl/runId" 2>/dev/null || true)" = "$RS_RUN_ID" ]; then
        kill_pid_tree "$pid" KILL
      fi
    fi
    if [ "$(cat "$sl/runId" 2>/dev/null || true)" = "$RS_RUN_ID" ]; then
      rm -rf "$sl"
    fi
  fi
done
jq -nc --arg runId "$RS_RUN_ID" '{outcome:"stopped",runId:$runId}' | sed "s/^/$SENTINEL/"`;

export type ResearchResult<T> =
	| { readonly ok: true; readonly data: T }
	| {
			readonly ok: false;
			readonly status: 400 | 404 | 409 | 502 | 503;
			readonly error: string;
			readonly message: string;
	  };

export interface ResearchRunRecorder {
	onStart?(params: {
		readonly input: ResearchStartInput;
		readonly response: ResearchStartResponse;
	}): Promise<void>;
	onStatus?(params: { readonly status: ResearchStatusResponse }): Promise<void>;
	onStop?(params: { readonly runId: string }): Promise<void>;
}

export interface SandboxResearchDeps {
	readonly recorder?: ResearchRunRecorder;
	readonly fetchImpl?: typeof fetch;
	readonly newRunId?: () => string;
	readonly logger?: ReturnType<typeof makeLogger>;
}

export interface SandboxResearchCapability {
	startRun(
		input: ResearchStartInput,
	): Promise<ResearchResult<ResearchStartResponse>>;
	getRunStatus(
		runId: string,
		opts?: {
			readonly includeOutput?: boolean;
			readonly includeResult?: boolean;
		},
	): Promise<ResearchResult<ResearchStatusResponse>>;
	listRuns(limit?: number): Promise<ResearchResult<ResearchHistoryResponse>>;
	stopRun(runId: string): Promise<ResearchResult<ResearchStopResponse>>;
}

function asNullableString(val: unknown): string | null {
	return typeof val === "string" && val.length > 0 ? val : null;
}

function asNullableNumber(val: unknown): number | null {
	return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function asNullableInt(val: unknown): number | null {
	return typeof val === "number" && Number.isInteger(val) ? val : null;
}

function asSlot(val: unknown): 1 | 2 | null {
	return val === 1 || val === 2 ? val : null;
}

function asStringArray(val: unknown): string[] {
	if (!Array.isArray(val)) return [];
	return val.filter((x): x is string => typeof x === "string").slice(0, 32);
}

class ResultTransferError extends Error {
	constructor(
		readonly kind: "data" | "checksum" | "pruned" | "transport",
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "ResultTransferError";
	}
}

interface ChunkTask {
	readonly index: number;
	readonly offset: number;
	readonly length: number;
}

function planChunks(totalBytes: number, chunkBytes: number): ChunkTask[] {
	const tasks: ChunkTask[] = [];
	let offset = 0;
	let index = 0;
	while (offset < totalBytes) {
		const length = Math.min(chunkBytes, totalBytes - offset);
		tasks.push({ index, offset, length });
		offset += length;
		index += 1;
	}
	return tasks;
}

async function runWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	let firstError: unknown = null;
	let failed = false;
	const runners = Array.from(
		{ length: Math.min(Math.max(1, concurrency), items.length) },
		async () => {
			while (!failed) {
				const idx = nextIndex;
				if (idx >= items.length) return;
				nextIndex += 1;
				try {
					results[idx] = await worker(items[idx] as T);
				} catch (err) {
					if (!failed) {
						failed = true;
						firstError = err;
					}
					return;
				}
			}
		},
	);
	await Promise.all(runners);
	if (failed) throw firstError;
	return results;
}

function decodeStrictBase64(b64: string): Buffer | null {
	if (b64.length % 4 !== 0 || !STRICT_BASE64_RE.test(b64)) return null;
	return Buffer.from(b64, "base64");
}

function decodeGzipResultJson(
	compressed: Buffer,
	expectedSha256: string | null | undefined,
): unknown {
	if (compressed.length > MAX_RESEARCH_RESULT_GZIP_BYTES) {
		throw new ResultTransferError(
			"data",
			"result_oversize",
			`compressed result.json (${compressed.length} bytes) exceeds ${MAX_RESEARCH_RESULT_GZIP_BYTES}-byte cap`,
		);
	}
	if (expectedSha256) {
		const actualSha = createHash("sha256").update(compressed).digest("hex");
		if (actualSha !== expectedSha256) {
			throw new ResultTransferError(
				"checksum",
				"result_checksum_mismatch",
				"result.json gzip checksum changed during retrieval",
			);
		}
	}
	let raw: Buffer;
	try {
		raw = gunzipSync(compressed, {
			maxOutputLength: MAX_RESEARCH_RESULT_JSON_BYTES,
		});
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ERR_BUFFER_TOO_LARGE") {
			throw new ResultTransferError(
				"data",
				"result_oversize",
				`result.json exceeds ${MAX_RESEARCH_RESULT_JSON_BYTES}-byte cap`,
			);
		}
		throw new ResultTransferError(
			"data",
			"result_invalid_gzip",
			"result.json could not be decompressed (invalid gzip stream)",
		);
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
	} catch {
		throw new ResultTransferError(
			"data",
			"result_invalid_utf8",
			"result.json contains invalid UTF-8 bytes",
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new ResultTransferError(
			"data",
			"result_invalid_json",
			"result.json contains invalid JSON",
		);
	}
	return scrubJsonSecrets(parsed);
}

async function fetchResultChunkOnce(
	client: ExecdSandboxClient,
	runId: string,
	task: ChunkTask,
	expectedGzipBytes: number,
	deadlineMs: number,
): Promise<Buffer> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const remaining = deadlineMs - Date.now();
		if (remaining <= 0) {
			throw new ResultTransferError(
				"transport",
				"chunk_deadline_exceeded",
				"timed out retrieving chunked result.json from sandbox; retry GET",
			);
		}
		try {
			const res = await client.runCommand({
				command: RESEARCH_RESULT_CHUNK_COMMAND,
				timeoutMs: Math.min(CHUNK_TIMEOUT_MS, remaining),
				envs: {
					RS_RUN_ID: runId,
					RS_OFFSET: String(task.offset),
					RS_LENGTH: String(task.length),
				},
			});
			const parsed = ResearchOutputChunkFrameSchema.safeParse(
				extractSentinelJson(res.output, RESEARCH_RESULT_SENTINEL),
			);
			if (!parsed.success) {
				if (attempt === 0 && Date.now() + CHUNK_RETRY_RESERVE_MS < deadlineMs) {
					continue;
				}
				throw new ResultTransferError(
					"transport",
					"chunk_transport_failed",
					"unreadable result.json chunk frame from sandbox; retry GET",
				);
			}
			if (parsed.data.outcome === "not_found") {
				throw new ResultTransferError(
					"pruned",
					"result_pruned",
					"research run result was pruned during retrieval",
				);
			}
			if (parsed.data.outcome !== "ok") {
				if (parsed.data.message === "result_oversize") {
					throw new ResultTransferError(
						"data",
						"result_oversize",
						`result.json exceeds ${MAX_RESEARCH_RESULT_JSON_BYTES}-byte cap`,
					);
				}
				if (parsed.data.message === "offset_past_eof") {
					throw new ResultTransferError(
						"checksum",
						"result_checksum_mismatch",
						"result.json shrank during chunked retrieval",
					);
				}
				throw new ResultTransferError(
					"data",
					"result_invalid_gzip",
					`result.json unavailable (${parsed.data.message})`,
				);
			}
			if (parsed.data.totalBytes !== expectedGzipBytes) {
				throw new ResultTransferError(
					"checksum",
					"result_checksum_mismatch",
					"result.json size changed during chunked retrieval",
				);
			}
			if (parsed.data.offset !== task.offset) {
				throw new ResultTransferError(
					"checksum",
					"result_checksum_mismatch",
					"result.json chunk offset mismatch during retrieval",
				);
			}
			const decoded = decodeStrictBase64(parsed.data.b64);
			if (!decoded || decoded.length !== task.length) {
				throw new ResultTransferError(
					"data",
					"result_invalid_gzip",
					"result.json chunk payload failed base64 or length validation",
				);
			}
			return decoded;
		} catch (err) {
			if (err instanceof ResultTransferError) throw err;
			if (attempt === 0 && Date.now() + CHUNK_RETRY_RESERVE_MS < deadlineMs) {
				continue;
			}
			throw new ResultTransferError(
				"transport",
				"chunk_transport_failed",
				"timed out retrieving chunked result.json from sandbox; retry GET",
			);
		}
	}
	throw new ResultTransferError(
		"transport",
		"chunk_transport_failed",
		"failed retrieving chunked result.json from sandbox; retry GET",
	);
}

async function fetchResultGzipChunked(
	client: ExecdSandboxClient,
	runId: string,
	expectedGzipBytes: number,
	expectedSha256: string | null | undefined,
	deadlineMs: number,
): Promise<{ readonly value: unknown; readonly chunkCount: number }> {
	if (
		!Number.isInteger(expectedGzipBytes) ||
		expectedGzipBytes <= 0 ||
		expectedGzipBytes > MAX_RESEARCH_RESULT_GZIP_BYTES
	) {
		throw new ResultTransferError(
			"data",
			expectedGzipBytes <= 0 ? "result_invalid_gzip" : "result_oversize",
			expectedGzipBytes <= 0
				? `invalid compressed result.json size (${expectedGzipBytes} bytes)`
				: `compressed result.json (${expectedGzipBytes} bytes) exceeds ${MAX_RESEARCH_RESULT_GZIP_BYTES}-byte cap`,
		);
	}
	if (!expectedSha256) {
		throw new ResultTransferError(
			"data",
			"result_invalid_gzip",
			"chunked result.json missing required sha256 checksum",
		);
	}
	const tasks = planChunks(expectedGzipBytes, RESULT_CHUNK_BYTES);
	for (let pass = 0; pass < 2; pass += 1) {
		try {
			const parts = await runWithConcurrency(tasks, CHUNK_CONCURRENCY, (task) =>
				fetchResultChunkOnce(
					client,
					runId,
					task,
					expectedGzipBytes,
					deadlineMs,
				),
			);
			const compressed = Buffer.concat(parts, expectedGzipBytes);
			const value = decodeGzipResultJson(compressed, expectedSha256);
			return { value, chunkCount: tasks.length };
		} catch (err) {
			if (
				err instanceof ResultTransferError &&
				err.kind === "checksum" &&
				pass === 0 &&
				Date.now() + CHUNK_RETRY_RESERVE_MS < deadlineMs
			) {
				continue;
			}
			throw err;
		}
	}
	throw new ResultTransferError(
		"checksum",
		"result_checksum_mismatch",
		"result.json changed during chunked retrieval; retry GET",
	);
}

async function fetchOutputFull(
	client: ExecdSandboxClient,
	runId: string,
	totalBytes: number,
	deadlineMs: number,
): Promise<string | null> {
	const targetBytes = Math.min(totalBytes, MAX_RESEARCH_OUTPUT_BYTES);
	if (targetBytes <= 0) return "";
	const tasks = planChunks(targetBytes, OUTPUT_CHUNK_BYTES);
	const parts = await runWithConcurrency(
		tasks,
		CHUNK_CONCURRENCY,
		async (task) => {
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const remaining = deadlineMs - Date.now();
				if (remaining <= 0) throw new Error("output_deadline_exceeded");
				try {
					const result = await client.runCommand({
						command: RESEARCH_OUTPUT_CHUNK_COMMAND,
						timeoutMs: Math.min(CHUNK_TIMEOUT_MS, remaining),
						envs: {
							RS_RUN_ID: runId,
							RS_OFFSET: String(task.offset),
							RS_LENGTH: String(task.length),
						},
					});
					const parsed = ResearchOutputChunkFrameSchema.safeParse(
						extractSentinelJson(result.output, RESEARCH_OUTPUT_SENTINEL),
					);
					if (
						!parsed.success ||
						parsed.data.outcome !== "ok" ||
						parsed.data.offset !== task.offset
					) {
						if (
							attempt === 0 &&
							Date.now() + CHUNK_RETRY_RESERVE_MS < deadlineMs
						) {
							continue;
						}
						throw new Error("output_chunk_failed");
					}
					const buf = decodeStrictBase64(parsed.data.b64);
					if (!buf || buf.length !== task.length) {
						throw new Error("output_chunk_invalid");
					}
					return buf;
				} catch (err) {
					if (
						attempt === 0 &&
						Date.now() + CHUNK_RETRY_RESERVE_MS < deadlineMs
					) {
						continue;
					}
					throw err;
				}
			}
			throw new Error("output_chunk_failed");
		},
	);
	return scrubBacktestOutput(
		Buffer.concat(parts, targetBytes).toString("utf8"),
		MAX_RESEARCH_OUTPUT_BYTES,
	);
}

export function createSandboxResearchCapability(
	env: Pick<
		ServerEnv,
		"SANDBOX_EXECD_TOKEN" | "SANDBOX_BASE_URL" | "APP_BASE_URL"
	>,
	deps: SandboxResearchDeps = {},
): SandboxResearchCapability | null {
	const accessToken = env.SANDBOX_EXECD_TOKEN;
	if (!accessToken) return null;
	const baseUrl = resolveSandboxWorkspaceOrigin(env, getNodeName());
	if (!baseUrl) return null;

	const client = new ExecdSandboxClient({
		baseUrl,
		accessToken,
		...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
	});
	const logger = deps.logger ?? makeLogger({ component: "SandboxResearch" });
	const newRunId = deps.newRunId ?? randomUUID;
	const recorder = deps.recorder;

	function recordSafe(
		runId: string,
		op: () => Promise<void> | undefined,
	): void {
		if (!recorder) return;
		const logErr = (err: unknown) => {
			const code =
				err && typeof err === "object" && "code" in err
					? String((err as { code?: unknown }).code ?? "persist_error").slice(
							0,
							64,
						)
					: err instanceof Error
						? err.name.slice(0, 64)
						: "persist_error";
			logger.warn(
				{
					event: EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
					runId,
					error_code: code,
				},
				EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
			);
		};
		let pending: Promise<void> | undefined;
		try {
			pending = op();
		} catch (err) {
			logErr(err);
			return;
		}
		if (!pending) return;
		pending.catch(logErr);
	}

	return {
		async startRun(
			input: ResearchStartInput,
		): Promise<ResearchResult<ResearchStartResponse>> {
			const runId = newRunId();
			const isInline = input.inlineScript !== undefined;
			const mode = isInline ? "inline_script" : "repo_script";
			let scriptSha256: string | null = null;
			let inlineB64 = "";
			if (isInline && input.inlineScript !== undefined) {
				const check = validateInlineResearchScript(input.inlineScript);
				if (!check.ok) {
					return {
						ok: false,
						status: 400,
						error: "invalid_input",
						message: check.message,
					};
				}
				scriptSha256 = check.sha256;
				inlineB64 = Buffer.from(input.inlineScript, "utf8").toString("base64");
			}

			const requestPayload = {
				runId,
				mode,
				scriptPath: input.scriptPath ?? null,
				scriptSha256,
				args: input.args,
				timeoutSeconds: input.timeoutSeconds,
				heapMb: input.heapMb,
				commitSha: input.commitSha ?? null,
				label: input.label ?? null,
				workItemId: input.workItemId ?? null,
				vertical: input.vertical ?? null,
				verdict: input.verdict ?? null,
			};
			const requestB64 = Buffer.from(
				JSON.stringify(requestPayload),
				"utf8",
			).toString("base64");

			try {
				const result = await client.runCommand({
					command: RESEARCH_LAUNCH_COMMAND,
					timeoutMs: LAUNCH_TIMEOUT_MS,
					envs: {
						RS_RUN_ID: runId,
						RS_MODE: mode,
						RS_SCRIPT_PATH: input.scriptPath ?? "",
						RS_SCRIPT_SHA256: scriptSha256 ?? "",
						RS_COMMIT_SHA: input.commitSha ?? "",
						RS_LABEL: input.label ?? "",
						RS_HEAP_MB: String(input.heapMb),
						RS_REQUEST_B64: requestB64,
						...(inlineB64 ? { RS_INLINE_B64: inlineB64 } : {}),
					},
				});
				const parsed = ResearchLaunchFrameSchema.safeParse(
					extractSentinelJson(result.output, RESEARCH_LAUNCH_SENTINEL),
				);
				if (!parsed.success) {
					logger.warn(
						{
							event: EVENT_NAMES.POLY_RESEARCH_FAILED,
							runId,
							mode,
							error_code: "unreadable_launch_response",
						},
						EVENT_NAMES.POLY_RESEARCH_FAILED,
					);
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable research launch response (exit ${result.exitCode})`,
					};
				}
				if (parsed.data.outcome === "slots_busy") {
					return {
						ok: false,
						status: 409,
						error: "research_slots_busy",
						message: `all research slots are busy (${parsed.data.activeRunIds.join(", ") || "active"})`,
					};
				}
				if (parsed.data.outcome === "insufficient_memory_headroom") {
					logger.warn(
						{
							event: EVENT_NAMES.POLY_RESEARCH_FAILED,
							runId,
							mode,
							error_code: "insufficient_memory_headroom",
						},
						EVENT_NAMES.POLY_RESEARCH_FAILED,
					);
					return {
						ok: false,
						status: 503,
						error: "insufficient_memory_headroom",
						message: scrubBacktestOutput(parsed.data.message, 256),
					};
				}
				if (parsed.data.outcome === "launch_failed") {
					logger.warn(
						{
							event: EVENT_NAMES.POLY_RESEARCH_FAILED,
							runId,
							mode,
							error_code: "launch_failed",
						},
						EVENT_NAMES.POLY_RESEARCH_FAILED,
					);
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: scrubBacktestOutput(parsed.data.message, 256),
					};
				}
				logger.info(
					{
						event: EVENT_NAMES.POLY_RESEARCH_STARTED,
						runId: parsed.data.runId,
						mode,
						slot: parsed.data.slot,
						scriptPath: input.scriptPath ?? null,
						commitSha: input.commitSha ?? null,
						heapMb: input.heapMb,
						timeoutSeconds: input.timeoutSeconds,
					},
					EVENT_NAMES.POLY_RESEARCH_STARTED,
				);
				const startResponse: ResearchStartResponse = {
					runId: parsed.data.runId,
					status: "running",
					phase: "bootstrapping",
					mode,
					scriptPath: input.scriptPath ?? null,
					scriptSha256,
					commitSha: input.commitSha ?? null,
					slot: parsed.data.slot,
					label: input.label ?? null,
					workItemId: input.workItemId ?? null,
					vertical: input.vertical ?? null,
					verdict: input.verdict ?? null,
					startedAt: parsed.data.startedAt,
					note: RESEARCH_NOTE,
				};
				recordSafe(startResponse.runId, () =>
					recorder?.onStart?.({ input, response: startResponse }),
				);
				return {
					ok: true,
					data: startResponse,
				};
			} catch (err) {
				logger.warn(
					{
						event: EVENT_NAMES.POLY_RESEARCH_FAILED,
						runId,
						mode,
						error_code: "sandbox_request_failed",
					},
					EVENT_NAMES.POLY_RESEARCH_FAILED,
				);
				return {
					ok: false,
					status: 502,
					error: "sandbox_request_failed",
					message:
						err instanceof SandboxRequestError
							? scrubBacktestOutput(err.message, 256)
							: "failed to dispatch sandbox research run",
				};
			}
		},

		async getRunStatus(
			runId: string,
			opts?: {
				readonly includeOutput?: boolean;
				readonly includeResult?: boolean;
			},
		): Promise<ResearchResult<ResearchStatusResponse>> {
			const includeResult = opts?.includeResult !== false;
			try {
				const result = await client.runCommand({
					command: RESEARCH_STATUS_COMMAND,
					timeoutMs: STATUS_TIMEOUT_MS,
					envs: { RS_RUN_ID: runId },
				});
				const parsed = ResearchStatusFrameSchema.safeParse(
					extractSentinelJson(result.output, RESEARCH_STATUS_SENTINEL),
				);
				if (!parsed.success) {
					logger.warn(
						{
							event: EVENT_NAMES.POLY_RESEARCH_FAILED,
							runId,
							error_code: "unreadable_status_response",
							truncated: result.truncated ?? false,
							outputLen: result.output.length,
						},
						EVENT_NAMES.POLY_RESEARCH_FAILED,
					);
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable research status response (exit ${result.exitCode})`,
					};
				}
				if (parsed.data.outcome === "not_found") {
					return {
						ok: false,
						status: 404,
						error: "not_found",
						message: "research run not found",
					};
				}
				const rawStatus = parsed.data.status ?? {};
				const rawSummary = parsed.data.summary ?? {};
				const parsedState = ResearchRunStateSchema.safeParse(rawStatus.status);
				let status = parsedState.success ? parsedState.data : "failed";
				let phase = asNullableString(rawStatus.phase) ?? status;
				const rawErrCode = ResearchErrorCodeSchema.safeParse(
					rawStatus.errorCode ?? rawSummary.errorCode,
				);
				let errorCode = rawErrCode.success ? rawErrCode.data : null;
				let message =
					asNullableString(rawStatus.message) ??
					asNullableString(rawSummary.message);

				if (status === "running" && !parsed.data.alive) {
					status = "failed";
					phase = "process_lost";
					errorCode = errorCode ?? "process_lost";
					message =
						message ?? "detached research process exited before writing status";
				}

				const parsedMode = ResearchModeSchema.safeParse(
					rawStatus.mode ?? rawSummary.mode,
				);
				const chunkDeadlineMs = Date.now() + CHUNK_DEADLINE_MS;
				const metaResultBytes =
					asNullableInt(rawStatus.resultBytes) ??
					asNullableInt(rawSummary.resultBytes) ??
					0;
				const effectiveResultBytes =
					parsed.data.resultBytes > 0
						? parsed.data.resultBytes
						: metaResultBytes;
				const encoding: ResearchResultEncoding =
					parsed.data.resultEncoding ??
					(parsed.data.resultJson !== undefined &&
					parsed.data.resultJson !== null
						? "inline_json"
						: "none");
				const appendMessage = (detail: string) => {
					message = message ? `${message}; ${detail}` : detail;
				};

				let scrubbedResult: unknown = null;
				let resultTruncated = false;
				let chunkCount = 0;

				if (!includeResult) {
					if (
						encoding === "oversize" ||
						rawStatus.resultTruncated === true ||
						rawSummary.resultTruncated === true ||
						(message?.includes("result.json ignored") ?? false)
					) {
						resultTruncated = true;
					}
				} else if (encoding === "inline_gzip") {
					const b64 = parsed.data.resultGzipB64;
					const decoded =
						typeof b64 === "string" && b64.length > 0
							? decodeStrictBase64(b64)
							: null;
					if (!decoded) {
						resultTruncated = true;
						appendMessage(
							"result.json could not be decoded (invalid inline base64 payload)",
						);
						logger.warn(
							{
								event: EVENT_NAMES.POLY_RESEARCH_FAILED,
								runId,
								error_code: "result_invalid_gzip",
								resultBytes: effectiveResultBytes,
							},
							EVENT_NAMES.POLY_RESEARCH_FAILED,
						);
					} else {
						try {
							scrubbedResult = decodeGzipResultJson(
								decoded,
								parsed.data.resultGzipSha256,
							);
						} catch (err) {
							const xfer =
								err instanceof ResultTransferError
									? err
									: new ResultTransferError(
											"data",
											"result_invalid_json",
											"result.json could not be decoded",
										);
							resultTruncated = true;
							appendMessage(xfer.message);
							logger.warn(
								{
									event: EVENT_NAMES.POLY_RESEARCH_FAILED,
									runId,
									error_code: xfer.code,
									resultBytes: effectiveResultBytes,
								},
								EVENT_NAMES.POLY_RESEARCH_FAILED,
							);
						}
					}
				} else if (encoding === "chunked_gzip") {
					try {
						const fetched = await fetchResultGzipChunked(
							client,
							runId,
							parsed.data.resultGzipBytes,
							parsed.data.resultGzipSha256,
							chunkDeadlineMs,
						);
						scrubbedResult = fetched.value;
						chunkCount = fetched.chunkCount;
					} catch (err) {
						const xfer =
							err instanceof ResultTransferError
								? err
								: new ResultTransferError(
										"transport",
										"chunk_transport_failed",
										"timed out retrieving chunked result.json from sandbox; retry GET",
									);
						logger.warn(
							{
								event: EVENT_NAMES.POLY_RESEARCH_FAILED,
								runId,
								error_code: xfer.code,
								resultBytes: effectiveResultBytes,
								resultGzipBytes: parsed.data.resultGzipBytes,
							},
							EVENT_NAMES.POLY_RESEARCH_FAILED,
						);
						if (xfer.kind === "pruned") {
							return {
								ok: false,
								status: 404,
								error: xfer.code,
								message: xfer.message,
							};
						}
						if (xfer.kind === "checksum" || xfer.kind === "transport") {
							return {
								ok: false,
								status: 503,
								error:
									xfer.kind === "checksum"
										? xfer.code
										: "sandbox_request_failed",
								message: xfer.message,
							};
						}
						resultTruncated = true;
						appendMessage(xfer.message);
					}
				} else if (encoding === "oversize") {
					resultTruncated = true;
					appendMessage(
						`result.json (${effectiveResultBytes} bytes) exceeds ${MAX_RESEARCH_RESULT_JSON_BYTES}-byte cap`,
					);
					logger.warn(
						{
							event: EVENT_NAMES.POLY_RESEARCH_FAILED,
							runId,
							error_code: "result_oversize",
							resultBytes: effectiveResultBytes,
						},
						EVENT_NAMES.POLY_RESEARCH_FAILED,
					);
				} else if (
					encoding === "inline_json" &&
					parsed.data.resultJson !== undefined &&
					parsed.data.resultJson !== null
				) {
					scrubbedResult = scrubJsonSecrets(parsed.data.resultJson);
				} else if (
					rawStatus.resultTruncated === true ||
					rawSummary.resultTruncated === true ||
					(message?.includes("result.json ignored") ?? false)
				) {
					resultTruncated = true;
					if (!(message?.includes("result.json") ?? false)) {
						appendMessage(
							effectiveResultBytes > MAX_RESEARCH_RESULT_JSON_BYTES
								? `result.json (${effectiveResultBytes} bytes) exceeds ${MAX_RESEARCH_RESULT_JSON_BYTES}-byte cap`
								: "result.json was invalid or exceeded size cap",
						);
					}
				}

				if (
					includeResult &&
					(effectiveResultBytes > 0 ||
						resultTruncated ||
						scrubbedResult !== null)
				) {
					logger.info(
						{
							event: EVENT_NAMES.POLY_RESEARCH_RESULT_READ,
							runId,
							resultEncoding: encoding,
							resultBytes: effectiveResultBytes,
							resultGzipBytes: parsed.data.resultGzipBytes,
							chunkCount,
							resultTruncated,
						},
						EVENT_NAMES.POLY_RESEARCH_RESULT_READ,
					);
				}

				let outputFull: string | null | undefined;
				if (opts?.includeOutput) {
					try {
						outputFull = await fetchOutputFull(
							client,
							runId,
							parsed.data.stdoutBytes,
							chunkDeadlineMs,
						);
					} catch {
						outputFull = null;
					}
				}

				const stdoutTail = parsed.data.stdoutTail
					? scrubBacktestOutput(
							parsed.data.stdoutTail,
							MAX_RESEARCH_LOG_TAIL_CHARS,
						)
					: "";
				const stderrTail = parsed.data.stderrTail
					? scrubBacktestOutput(
							parsed.data.stderrTail,
							MAX_RESEARCH_LOG_TAIL_CHARS,
						)
					: "";

				const statusData: ResearchStatusResponse = {
					runId,
					status,
					phase,
					mode: parsedMode.success ? parsedMode.data : null,
					scriptPath:
						asNullableString(rawStatus.scriptPath) ??
						asNullableString(rawSummary.scriptPath),
					scriptSha256:
						asNullableString(rawStatus.scriptSha256) ??
						asNullableString(rawSummary.scriptSha256),
					commitSha:
						asNullableString(rawStatus.commitSha) ??
						asNullableString(rawSummary.commitSha),
					args: asStringArray(rawSummary.args ?? rawStatus.args).map((a) =>
						scrubBacktestOutput(a, MAX_RESEARCH_ARG_CHARS),
					),
					label:
						asNullableString(rawStatus.label) ??
						asNullableString(rawSummary.label),
					workItemId:
						asNullableString(rawStatus.workItemId) ??
						asNullableString(rawSummary.workItemId),
					vertical:
						asNullableString(rawStatus.vertical) ??
						asNullableString(rawSummary.vertical),
					verdict:
						asNullableString(rawStatus.verdict) ??
						asNullableString(rawSummary.verdict),
					slot: asSlot(rawStatus.slot ?? rawSummary.slot),
					startedAt:
						asNullableString(rawStatus.startedAt) ??
						asNullableString(rawSummary.startedAt),
					updatedAt: asNullableString(rawStatus.updatedAt),
					finishedAt:
						asNullableString(rawStatus.finishedAt) ??
						asNullableString(rawSummary.finishedAt),
					durationSeconds:
						asNullableNumber(rawStatus.durationSeconds) ??
						asNullableNumber(rawSummary.durationSeconds),
					exitCode:
						asNullableInt(rawStatus.exitCode) ??
						asNullableInt(rawSummary.exitCode),
					peakRssMb:
						asNullableNumber(rawStatus.peakRssMb) ??
						asNullableNumber(rawSummary.peakRssMb),
					errorCode,
					message: message ? scrubBacktestOutput(message, 512) : null,
					resultJson: scrubbedResult,
					resultBytes: effectiveResultBytes,
					resultTruncated,
					stdoutTail: stdoutTail || null,
					stderrTail: stderrTail || null,
					...(outputFull !== undefined ? { outputFull } : {}),
					note: RESEARCH_NOTE,
				};
				if (status !== "running" && includeResult) {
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
							: "failed to poll sandbox research run",
				};
			}
		},

		async listRuns(
			limit = 20,
		): Promise<ResearchResult<ResearchHistoryResponse>> {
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
					command: RESEARCH_LIST_COMMAND,
					timeoutMs: LIST_TIMEOUT_MS,
					envs: { RS_LIMIT: String(limit) },
				});
				const parsed = ResearchListFrameSchema.safeParse(
					extractSentinelJson(result.output, RESEARCH_LIST_SENTINEL),
				);
				if (!parsed.success) {
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable research list response (exit ${result.exitCode})`,
					};
				}
				const runs = parsed.data.runs
					.map((entry) => ResearchHistoryItemSchema.safeParse(entry))
					.filter((item) => item.success)
					.map((item) => item.data);
				return { ok: true, data: { runs, note: RESEARCH_NOTE } };
			} catch (err) {
				return {
					ok: false,
					status: 502,
					error: "sandbox_request_failed",
					message:
						err instanceof SandboxRequestError
							? scrubBacktestOutput(err.message, 256)
							: "failed to list sandbox research runs",
				};
			}
		},

		async stopRun(
			runId: string,
		): Promise<ResearchResult<ResearchStopResponse>> {
			try {
				const result = await client.runCommand({
					command: RESEARCH_STOP_COMMAND,
					timeoutMs: STOP_TIMEOUT_MS,
					envs: { RS_RUN_ID: runId },
				});
				const parsed = ResearchStopFrameSchema.safeParse(
					extractSentinelJson(result.output, RESEARCH_STOP_SENTINEL),
				);
				if (!parsed.success) {
					return {
						ok: false,
						status: 502,
						error: "sandbox_request_failed",
						message: `unreadable research stop response (exit ${result.exitCode})`,
					};
				}
				if (parsed.data.outcome === "not_found") {
					return {
						ok: false,
						status: 404,
						error: "not_found",
						message: "research run not found",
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
				logger.info(
					{
						event: EVENT_NAMES.POLY_RESEARCH_STOPPED,
						runId: stoppedRunId,
					},
					EVENT_NAMES.POLY_RESEARCH_STOPPED,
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
							: "failed to stop sandbox research run",
				};
			}
		},
	};
}
