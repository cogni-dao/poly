#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
d="$PWD/scripts/e2e/maker-handover"
scenario=${1:-defaults}
case "$scenario" in
  all) for scenario in clean crash pre-dispatch partial terminal-resting interrupted unknown blocked delayed-token delayed-ledger delayed-receipt pending-off warm-risk cancel-timeout failed-gamma risk-begin risk-finish slots accounting defaults; do bash "$d/run.sh" "$scenario"; done; exit 0 ;;
  clean|crash|pre-dispatch|defaults|partial|terminal-resting|interrupted|unknown|blocked|delayed-token|delayed-ledger|delayed-receipt|pending-off|warm-risk|cancel-timeout|failed-gamma|risk-begin|risk-finish|slots|accounting) ;;
  *) echo "Unknown replay case. See README.md" >&2; exit 2 ;;
esac
test -z "$(git status --porcelain)" || { echo "dirty worktree" >&2; exit 1; }
mkdir -p .context/tmp
sha=$(git rev-parse HEAD)
start=$(node -p Date.now\(\))
temp=$(mktemp -d "$PWD/.context/tmp/maker.XXXXXX")
trap 'pg_ctl -D "$temp/db" stop -m immediate >/dev/null 2>&1 || true; if [[ -d "$temp/db" && ! -e "$temp/db/postmaster.pid" ]]; then rm -rf "$temp"; fi' EXIT
esbuild=$(ls node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild | tail -1)
touch "$temp/empty.js"
"$esbuild" "$d/worker.mjs" --bundle --platform=node --format=cjs --target=node22 \
  --tsconfig=app/tsconfig.app.json --alias:server-only="$temp/empty.js" \
  --alias:@cogni/poly-node-contracts=./packages/poly-node-contracts/src \
  --alias:@cogni/db-schema=./packages/db-schema/src \
  --alias:@cogni/poly-market-provider=./packages/poly-market-provider/src \
  --outfile="$temp/worker.cjs" --log-level=error
initdb -D "$temp/db" --auth-local=trust --auth-host=reject --username=sim -E UTF8 --locale=C >/dev/null
pg_ctl -D "$temp/db" -l "$temp/log" -o "-h '' -k $temp -c max_connections=22 -c shared_buffers=16MB" -w start >/dev/null || { tail "$temp/log"; exit 1; }
test -z "$(git status --porcelain)" || { echo "dirty worktree"; exit 1; }
echo "$(date -u +%FT%TZ) $scenario $sha"
shasum -a 256 "$d"/{worker.mjs,run.sh}
python3 - "$temp" "$sha" "$scenario" "$(node -p process.execPath)" <<'PY'
import os,pathlib,subprocess,sys,time
host,sha,scenario,node=sys.argv[1:]; p=pathlib.Path(host)
workers=[]
deadline=time.monotonic()+100
def check():
    if time.monotonic()>deadline or any(w.poll() not in (0,None) for w in workers):
        sys.exit("worker failed or timed out")
    time.sleep(.02)
try:
 stages={'slots':'A','accounting':'A','risk-begin':'A','risk-finish':'A','blocked':'A','pre-dispatch':'AB','interrupted':'AB','pending-off':'AB','warm-risk':'AB','failed-gamma':'AB'}.get(scenario,'ABC')
 for stage in stages:
  workers.append(subprocess.Popen([node,str(p/'worker.cjs'),stage,host,sha,scenario],env={'PATH':os.environ['PATH'],'NODE_ENV':'test'}))
  if stage!=stages[-1]:
   while not (p/(stage+'.ready')).exists():
    check()
 while any(w.poll() is None for w in workers):
  check()
 assert all(w.wait()==0 for w in workers)
finally:
 for w in workers:
  if w.poll() is None:w.kill()
 for w in workers:
  try:w.wait(timeout=3)
  except subprocess.TimeoutExpired:w.kill();w.wait()
PY
test "$(git rev-parse HEAD)" = "$sha"
test -z "$(git status --porcelain)"
echo "$(date -u +%FT%TZ) PASS $scenario $sha $(( $(node -p Date.now\(\)) - start ))ms"
