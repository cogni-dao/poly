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

import { randomUUID } from "node:crypto";
import { ExecdSandboxClient, SandboxRequestError } from "@cogni/sandbox";
import { resolveSandboxWorkspaceOrigin } from "@/bootstrap/capabilities/sandbox-workspace";
import {
	extractSentinelJson,
	MAX_RESEARCH_ARG_CHARS,
	MAX_RESEARCH_LOG_TAIL_CHARS,
	MAX_RESEARCH_OUTPUT_BYTES,
	MAX_RESEARCH_RESULT_JSON_BYTES,
	RESEARCH_LAUNCH_SENTINEL,
	RESEARCH_LIST_SENTINEL,
	RESEARCH_NOTE,
	RESEARCH_OUTPUT_SENTINEL,
	RESEARCH_STATUS_SENTINEL,
	RESEARCH_STOP_SENTINEL,
	ResearchErrorCodeSchema,
	ResearchHistoryItemSchema,
	type ResearchHistoryResponse,
	ResearchLaunchFrameSchema,
	ResearchListFrameSchema,
	ResearchModeSchema,
	ResearchOutputChunkFrameSchema,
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
const CHUNK_DEADLINE_MS = 30_000;
const OUTPUT_CHUNK_BYTES = 15_000;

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

# Pre-launch cgroup headroom check (require heapMb + 1024 MiB free when container has finite limit).
headroom_check="$(python3 -I - "$RS_HEAP_MB" <<'PY'
import json, sys
from pathlib import Path
heap_mb = int(sys.argv[1])
ONE_PIB = 1 << 50
def read_int(p):
    try:
        raw = Path(p).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw or raw == "max":
        return None
    try:
        v = int(raw)
    except ValueError:
        return None
    return v if 0 < v < ONE_PIB else None
lim = read_int("/sys/fs/cgroup/memory.max")
cur = read_int("/sys/fs/cgroup/memory.current")
if lim is None or cur is None:
    lim = read_int("/sys/fs/cgroup/memory/memory.limit_in_bytes")
    cur = read_int("/sys/fs/cgroup/memory/memory.usage_in_bytes")
if lim is not None and cur is not None:
    free_mb = (lim - cur) // (1024 * 1024)
    need_mb = heap_mb + 1024
    if free_mb < need_mb:
        print(json.dumps({"ok": False, "freeMb": free_mb, "needMb": need_mb}))
        sys.exit(0)
print(json.dumps({"ok": True}))
PY
)"
if [ "$(printf '%s' "$headroom_check" | jq -r '.ok')" != "true" ]; then
  free_mb="$(printf '%s' "$headroom_check" | jq -r '.freeMb // "?"')"
  need_mb="$(printf '%s' "$headroom_check" | jq -r '.needMb // "?"')"
  jq -nc --arg m "insufficient memory headroom (free \${free_mb} MiB < required \${need_mb} MiB)" '{outcome:"insufficient_memory_headroom",message:$m}' | sed "s/^/$SENTINEL/"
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

/** Fixed shell template for polling research run status with O_NOFOLLOW + S_ISREG bounded reads. */
export const RESEARCH_STATUS_COMMAND = `set -euo pipefail
SENTINEL="${RESEARCH_STATUS_SENTINEL}"
python3 -I - "$RS_RUN_ID" <<'PY' 2>/dev/null | sed "s/^/$SENTINEL/"
import json, os, re, stat, sys
from pathlib import Path

run_id = sys.argv[1]
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", run_id):
    print(json.dumps({"outcome": "not_found"}))
    sys.exit(0)

run_dir = Path("/workspace/.research/runs") / run_id
try:
    st_dir = os.lstat(run_dir)
    if not stat.S_ISDIR(st_dir.st_mode) or stat.S_ISLNK(st_dir.st_mode):
        print(json.dumps({"outcome": "not_found"}))
        sys.exit(0)
except OSError:
    print(json.dumps({"outcome": "not_found"}))
    sys.exit(0)

FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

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
    return "".join(ch for ch in b.decode("utf-8", errors="replace") if ch in "\\t\\n\\r" or 32 <= ord(ch) <= 126)

status = read_json(run_dir / "status.json", 65536)
if not isinstance(status, dict):
    status = None
summary = read_json(run_dir / "summary.json", 65536)
if not isinstance(summary, dict):
    summary = None

res_path = run_dir / "result.json"
result_bytes = stat_reg_size(res_path)
result_json = None
if 0 < result_bytes <= ${MAX_RESEARCH_RESULT_JSON_BYTES}:
    result_json = read_json(res_path, ${MAX_RESEARCH_RESULT_JSON_BYTES})

stdout_path = run_dir / "script.stdout.log"
stderr_path = run_dir / "script.stderr.log"
runner_path = run_dir / "runner.log"
stdout_bytes = stat_reg_size(stdout_path)
stderr_bytes = stat_reg_size(stderr_path)
stdout_tail = sanitize_tail(read_reg_bytes(stdout_path, 8192, from_tail=True))
stderr_tail = sanitize_tail(read_reg_bytes(stderr_path, 8192, from_tail=True))
if not stderr_tail and stat_reg_size(runner_path) > 0:
    stderr_tail = sanitize_tail(read_reg_bytes(runner_path, 8192, from_tail=True))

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

print(json.dumps({
    "outcome": "found",
    "alive": alive,
    "status": status,
    "summary": summary,
    "resultJson": result_json,
    "resultBytes": result_bytes,
    "stdoutBytes": stdout_bytes,
    "stderrBytes": stderr_bytes,
    "stdoutTail": stdout_tail,
    "stderrTail": stderr_tail,
}))
PY`;

/** Fixed shell template for bounded base64 chunk reads of script.stdout.log (O_NOFOLLOW + S_ISREG). */
export const RESEARCH_OUTPUT_CHUNK_COMMAND = `set -euo pipefail
SENTINEL="${RESEARCH_OUTPUT_SENTINEL}"
python3 -I - "$RS_RUN_ID" "$RS_OFFSET" "$RS_LENGTH" <<'PY' 2>/dev/null | sed "s/^/$SENTINEL/"
import base64, json, os, re, stat, sys
run_id, off_s, len_s = sys.argv[1:4]
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", run_id):
    print(json.dumps({"outcome": "error", "message": "invalid_run_id"}))
    sys.exit(0)
if not re.fullmatch(r"[0-9]+", off_s) or not re.fullmatch(r"[1-9][0-9]*", len_s):
    print(json.dumps({"outcome": "error", "message": "invalid_chunk_args"}))
    sys.exit(0)
offset = int(off_s)
length = int(len_s)
if length > 15360:
    print(json.dumps({"outcome": "error", "message": "chunk_too_large"}))
    sys.exit(0)
path = os.path.join("/workspace/.research/runs", run_id, "script.stdout.log")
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
    total = min(int(st.st_size), ${MAX_RESEARCH_OUTPUT_BYTES})
    if offset > total:
        print(json.dumps({"outcome": "error", "message": "offset_past_eof"}))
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
    print(json.dumps({"outcome": "ok", "totalBytes": total, "offset": offset, "b64": base64.b64encode(data).decode("ascii")}))
except OSError:
    print(json.dumps({"outcome": "error", "message": "read_failed"}))
finally:
    os.close(fd)
PY`;

/** Fixed shell template for bounded newest-first listing of `/workspace/.research/runs`. */
export const RESEARCH_LIST_COMMAND = `set -euo pipefail
ROOT="/workspace/.research/runs"
SENTINEL="${RESEARCH_LIST_SENTINEL}"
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
    [ -f "$d/status.json" ] && [ ! -L "$d/status.json" ] && jq -e . "$d/status.json" >/dev/null 2>&1 && sf="$d/status.json"
    jq -nc --arg runId "$name" --slurpfile s "$sf" '
      (if ($s[0] | type) == "object" then $s[0] else {} end) as $st |
      {
        runId: $runId,
        status: (if ($st.status == "done" or $st.status == "failed" or $st.status == "stopped" or $st.status == "running") then $st.status else "failed" end),
        phase: ($st.phase // $st.status // "unknown"),
        mode: (if ($st.mode == "repo_script" or $st.mode == "inline_script") then $st.mode else null end),
        scriptPath: ($st.scriptPath // null),
        scriptSha256: ($st.scriptSha256 // null),
        commitSha: ($st.commitSha // null),
        label: ($st.label // null),
        slot: (if ($st.slot == 1 or $st.slot == 2) then $st.slot else null end),
        startedAt: ($st.startedAt // null),
        updatedAt: ($st.updatedAt // null),
        durationSeconds: ($st.durationSeconds // null),
        exitCode: ($st.exitCode // null),
        errorCode: ($st.errorCode // null)
      }'
    count=$((count + 1))
    if [ "$count" -ge "$RS_LIMIT" ]; then break; fi
  done < <(ls -1t "$ROOT" 2>/dev/null || true) | jq -sc 'sort_by(.startedAt // "") | reverse'
)"
jq -nc --argjson runs "\${runs_json:-[]}" '{outcome:"ok",runs:$runs}' | sed "s/^/$SENTINEL/"`;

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

export interface SandboxResearchCapability {
	startRun(
		input: ResearchStartInput,
	): Promise<ResearchResult<ResearchStartResponse>>;
	getRunStatus(
		runId: string,
		opts?: { readonly includeOutput?: boolean },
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

async function fetchOutputFull(
	client: ExecdSandboxClient,
	runId: string,
	totalBytes: number,
): Promise<string | null> {
	const targetBytes = Math.min(totalBytes, MAX_RESEARCH_OUTPUT_BYTES);
	if (targetBytes <= 0) return "";
	const deadline = Date.now() + CHUNK_DEADLINE_MS;
	const chunks: Buffer[] = [];
	let offset = 0;
	while (offset < targetBytes) {
		if (Date.now() > deadline) return null;
		const length = Math.min(OUTPUT_CHUNK_BYTES, targetBytes - offset);
		const result = await client.runCommand({
			command: RESEARCH_OUTPUT_CHUNK_COMMAND,
			timeoutMs: CHUNK_TIMEOUT_MS,
			envs: {
				RS_RUN_ID: runId,
				RS_OFFSET: String(offset),
				RS_LENGTH: String(length),
			},
		});
		const parsed = ResearchOutputChunkFrameSchema.safeParse(
			extractSentinelJson(result.output, RESEARCH_OUTPUT_SENTINEL),
		);
		if (!parsed.success || parsed.data.outcome !== "ok") return null;
		const buf = Buffer.from(parsed.data.b64, "base64");
		if (buf.length === 0) break;
		chunks.push(buf);
		offset += buf.length;
	}
	return scrubBacktestOutput(
		Buffer.concat(chunks).toString("utf8"),
		MAX_RESEARCH_OUTPUT_BYTES,
	);
}

export function createSandboxResearchCapability(
	env: ServerEnv,
): SandboxResearchCapability | null {
	const accessToken = env.SANDBOX_EXECD_TOKEN;
	if (!accessToken) return null;
	const baseUrl = resolveSandboxWorkspaceOrigin(env, getNodeName());
	if (!baseUrl) return null;

	const client = new ExecdSandboxClient({ baseUrl, accessToken });
	const logger = makeLogger({ component: "SandboxResearch" });

	return {
		async startRun(
			input: ResearchStartInput,
		): Promise<ResearchResult<ResearchStartResponse>> {
			const runId = randomUUID();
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
				return {
					ok: true,
					data: {
						runId: parsed.data.runId,
						status: "running",
						phase: "bootstrapping",
						mode,
						scriptPath: input.scriptPath ?? null,
						scriptSha256,
						commitSha: input.commitSha ?? null,
						slot: parsed.data.slot,
						label: input.label ?? null,
						startedAt: parsed.data.startedAt,
						note: RESEARCH_NOTE,
					},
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
			opts?: { readonly includeOutput?: boolean },
		): Promise<ResearchResult<ResearchStatusResponse>> {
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
				const scrubbedResult =
					parsed.data.resultJson === undefined ||
					parsed.data.resultJson === null
						? null
						: scrubJsonSecrets(parsed.data.resultJson);

				let outputFull: string | null | undefined;
				if (opts?.includeOutput) {
					try {
						outputFull = await fetchOutputFull(
							client,
							runId,
							parsed.data.stdoutBytes,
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

				return {
					ok: true,
					data: {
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
						stdoutTail: stdoutTail || null,
						stderrTail: stderrTail || null,
						...(outputFull !== undefined ? { outputFull } : {}),
						note: RESEARCH_NOTE,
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
				logger.info(
					{
						event: EVENT_NAMES.POLY_RESEARCH_STOPPED,
						runId: parsed.data.runId,
					},
					EVENT_NAMES.POLY_RESEARCH_STOPPED,
				);
				return {
					ok: true,
					data: {
						runId: parsed.data.runId,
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
