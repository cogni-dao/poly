#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Targeted unit test for scripts/quant/run-sandbox-backtest.sh stale work/ cleanup."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parent / "run-sandbox-backtest.sh"


def _bash_has_mapfile(bash_bin: str) -> bool:
    res = subprocess.run([bash_bin, "-c", "help mapfile"], capture_output=True)
    return res.returncode == 0


def _find_bash() -> str:
    for candidate in ("/opt/homebrew/bin/bash", "/usr/local/bin/bash", shutil.which("bash") or "/bin/bash"):
        if candidate and Path(candidate).exists() and _bash_has_mapfile(candidate):
            return candidate
    return shutil.which("bash") or "/bin/bash"


class TestRunSandboxBacktest(unittest.TestCase):
    def test_purges_stale_run_work_dirs_and_preserves_current_and_metadata(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        run_id = "11111111-2222-4333-8444-555555555555"
        old_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        sym_id = "99999999-8888-4777-8666-555555555555"

        with tempfile.TemporaryDirectory() as tmp:
            # Copy runner into a fake repo layout so repo-root node_modules symlink never touches the checkout.
            fake_repo = Path(tmp) / "repo"
            (fake_repo / "scripts" / "quant").mkdir(parents=True)
            (fake_repo / "app").mkdir(parents=True)
            runner_copy = fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"
            shutil.copy2(RUNNER, runner_copy)
            (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
            (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')

            root = Path(tmp) / "backtest"
            cache = Path(tmp) / "cache"
            outside = Path(tmp) / "outside"
            outside.mkdir()
            outside_sentinel = outside / "do-not-delete.txt"
            outside_sentinel.write_text("keep")

            # Stale OOM/SIGKILL run with stranded work/ plus metadata that must survive.
            old_run = root / "runs" / old_id
            (old_run / "work" / "tape").mkdir(parents=True)
            (old_run / "work" / "tape" / "chunk.parquet").write_bytes(b"stale-tape")
            (old_run / "work" / "captures").mkdir(parents=True)
            (old_run / "work" / "captures" / "ev.jsonl").write_bytes(b"stale-cap")
            (old_run / "status.json").write_text('{"status":"failed","errorCode":"process_lost"}')
            (old_run / "summary.json").write_text('{"status":"done"}')
            (old_run / "stdout.log").write_text("oom")

            # Stale run whose work entry is a symlink: remove link only, never target.
            sym_run = root / "runs" / sym_id
            sym_run.mkdir(parents=True)
            (sym_run / "work").symlink_to(outside)

            # Current run dir + work sentinel that must stay intact during execution.
            cur_run = root / "runs" / run_id
            (cur_run / "work").mkdir(parents=True)
            keep_file = cur_run / "work" / "keep.bin"
            keep_file.write_bytes(b"current-work")
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id}))

            # Pre-seed venv & node sentinels so the runner stops right at the fake python sync step.
            venv_bin = cache / "venv" / "bin"
            venv_bin.mkdir(parents=True)
            (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            node_cache = cache / "node"
            (node_cache / "node_modules" / ".bin").mkdir(parents=True)
            (node_cache / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
            seen_marker = cur_run / "seen-keep.txt"
            seen_args = cur_run / "seen-args.txt"
            fake_py = venv_bin / "python"
            fake_py.write_text(
                f"#!/usr/bin/env bash\n"
                f"printf '%s\\n' \"$@\" > '{seen_args}'\n"
                f"[ -f '{keep_file}' ] && echo present > '{seen_marker}' || echo missing > '{seen_marker}'\n"
                f"echo '{{\"errorCode\":\"stop_after_cleanup\",\"message\":\"test\"}}' >&2\n"
                f"exit 1\n"
            )
            fake_py.chmod(0o755)

            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "key",
                "POLY_TAPE_S3_READ_SECRET": "secret",
            }
            res = subprocess.run([bash_bin, str(runner_copy), str(req_file)], env=env, capture_output=True, text=True)
            self.assertEqual(res.returncode, 1, msg=res.stderr)

            # Stale work dirs/symlinks removed, metadata & external symlink target preserved.
            self.assertFalse((old_run / "work").exists())
            self.assertEqual((old_run / "status.json").read_text(), '{"status":"failed","errorCode":"process_lost"}')
            self.assertEqual((old_run / "summary.json").read_text(), '{"status":"done"}')
            self.assertEqual((old_run / "stdout.log").read_text(), "oom")
            self.assertFalse((sym_run / "work").exists() or (sym_run / "work").is_symlink())
            self.assertTrue(outside_sentinel.exists())

            # Persistent tape cache dir passed to sync with 4096 MiB LRU ceiling.
            sync_args = seen_args.read_text().splitlines()
            self.assertIn(str(cache / "tape"), sync_args)
            self.assertIn("--max-cache-mb", sync_args)
            self.assertIn("4096", sync_args)

            # Current run's work/ survived the stale-work sweep (and cleanup EXIT removed it after exit).
            self.assertEqual(seen_marker.read_text().strip(), "present")
            self.assertEqual(json.loads((cur_run / "status.json").read_text())["errorCode"], "stop_after_cleanup")

    def test_rejects_skip_parity_and_force_parity_together(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        run_id = "22222222-3333-4444-8555-666666666666"
        with tempfile.TemporaryDirectory() as tmp:
            cur_run = Path(tmp) / "backtest" / "runs" / run_id
            cur_run.mkdir(parents=True)
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id, "skipParity": True, "forceParity": True}))
            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "BACKTEST_ROOT": str(Path(tmp) / "backtest"),
                "BACKTEST_CACHE_DIR": str(Path(tmp) / "cache"),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "key",
                "POLY_TAPE_S3_READ_SECRET": "secret",
            }
            res = subprocess.run([bash_bin, str(RUNNER), str(req_file)], env=env, capture_output=True, text=True)
            self.assertEqual(res.returncode, 1)
            status = json.loads((cur_run / "status.json").read_text())
            self.assertEqual(status["errorCode"], "invalid_request")

    def test_candidate_patch_isolation_determinism_and_allowlist_refusal(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        real_guard = Path(__file__).resolve().parent / "sandbox_patch_guard.py"
        plan_rel = "app/src/features/algorithms/market-maker/planner/plan.ts"

        def run_once(tmp: Path, run_id: str, patch_text: str) -> tuple[int, dict, dict | None, str]:
            fake_repo = tmp / "repo"
            if not (fake_repo / ".git").exists():
                (fake_repo / "scripts" / "quant").mkdir(parents=True)
                (fake_repo / "app" / "src" / "features" / "algorithms" / "market-maker" / "planner").mkdir(parents=True)
                (fake_repo / "sidecars" / "paper-trader").mkdir(parents=True)
                shutil.copy2(RUNNER, fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
                shutil.copy2(real_guard, fake_repo / "scripts" / "quant" / "sandbox_patch_guard.py")
                (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
                (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
                (fake_repo / plan_rel).write_text("export const VAL = 1;\n")
                (fake_repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
                (fake_repo / "scripts" / "quant" / "catalog_replay_meta.py").write_text("# stub\n")
                (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text("// stub\n")
                (fake_repo / "scripts" / "quant" / "planner-replay.ts").write_text("// stub\n")
                subprocess.run(["git", "-C", str(fake_repo), "init", "-q"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.email", "t@example.invalid"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.name", "Test"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "add", "-A"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "commit", "-q", "-m", "init"], check=True)

            root = tmp / "backtest"
            cache = tmp / "cache"
            cur_run = root / "runs" / run_id
            cur_run.mkdir(parents=True, exist_ok=True)
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id, "skipParity": True}))
            (cur_run / "candidate.patch").write_text(patch_text)

            venv_bin = cache / "venv" / "bin"
            venv_bin.mkdir(parents=True, exist_ok=True)
            (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            node_cache = cache / "node"
            (node_cache / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
            (node_cache / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")

            clean_proc = tmp / "clean_proc"
            (clean_proc / "self").mkdir(parents=True, exist_ok=True)
            (clean_proc / "self" / "environ").write_bytes(b"PATH=/usr/bin\x00")

            fake_uvicorn = cur_run / "fake_uvicorn.py"
            fake_uvicorn.write_text(
                "import http.server, signal, sys\n"
                "args = sys.argv[1:]\n"
                "port = int(args[args.index('--port') + 1])\n"
                "class H(http.server.BaseHTTPRequestHandler):\n"
                "    def do_GET(self):\n"
                "        self.send_response(200 if self.path == '/readyz' else 404); self.end_headers(); self.wfile.write(b'ok')\n"
                "    def log_message(self, *a): pass\n"
                "srv = http.server.ThreadingHTTPServer(('127.0.0.1', port), H)\n"
                "signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(0)))\n"
                "srv.serve_forever()\n"
            )
            fake_py = venv_bin / "python"
            fake_py.write_text(
                f"#!/usr/bin/env bash\n"
                f"set -euo pipefail\n"
                f"if [ \"${{1:-}}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{fake_uvicorn}' \"${{@:3}}\"; fi\n"
                f"if [ \"${{1:-}}\" = \"-I\" ]; then shift; fi\n"
                f"script=\"$1\"; shift\n"
                f"case \"$script\" in\n"
                f"  *sandbox_patch_guard.py)\n"
                f"    if [ \"${{1:-}}\" = \"check-isolation\" ]; then\n"
                f"      exec '{sys.executable}' -I \"$script\" check-isolation --proc-root '{clean_proc}' \"${{@:2}}\"\n"
                f"    fi\n"
                f"    exec '{sys.executable}' -I \"$script\" \"$@\" ;;\n"
                f"  *sandbox_tape_sync.py) echo '{{\"roots\":[{{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}}' ;;\n"
                f"  *catalog_replay_meta.py)\n"
                f"    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                f"    printf '{{\"startMs\":1,\"endMs\":2,\"markets\":[]}}' > \"$out\" ;;\n"
                f"  *sandbox_backtest_cache.py)\n"
                f"    case \"$1\" in\n"
                f"      parity-plan) echo '{{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}}' ;;\n"
                f"      *) echo '{{}}' ;;\n"
                f"    esac ;;\n"
                f"  *) exit 0 ;;\n"
                f"esac\n"
            )
            fake_py.chmod(0o755)

            fake_tsx = node_cache / "node_modules" / ".bin" / "tsx"
            fake_tsx.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                "val=\"$(cat app/src/features/algorithms/market-maker/planner/plan.ts)\"\n"
                "leaked=\"\"\n"
                "for k in POLY_TAPE_S3_READ_SECRET POLY_TAPE_S3_READ_KEY_ID SANDBOX_EXECD_TOKEN GH_TOKEN AWS_SECRET_ACCESS_KEY; do\n"
                "  if [ -n \"${!k:-}\" ]; then leaked=\"${leaked}${k},\"; fi\n"
                "done\n"
                "echo \"summary R: val=[${val}] leaked=[${leaked}]\"\n"
            )
            fake_tsx.chmod(0o755)

            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                "POLY_TAPE_S3_READ_SECRET": "secret-val",
                "SANDBOX_EXECD_TOKEN": "execd-tok",
                "GH_TOKEN": "gh-tok",
                "AWS_SECRET_ACCESS_KEY": "aws-tok",
            }
            res = subprocess.run([bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(req_file)], env=env, capture_output=True, text=True)
            status = json.loads((cur_run / "status.json").read_text())
            summary = json.loads((cur_run / "summary.json").read_text()) if (cur_run / "summary.json").exists() else None
            planner_out = (cur_run / "planner-replay.txt").read_text() if (cur_run / "planner-replay.txt").exists() else ""
            # Source repo stays completely clean and ephemeral work/ is removed.
            self.assertEqual((fake_repo / plan_rel).read_text(), "export const VAL = 1;\n")
            self.assertFalse((cur_run / "work").exists())
            return res.returncode, status, summary, planner_out

        valid_patch = (
            f"diff --git a/{plan_rel} b/{plan_rel}\n"
            f"--- a/{plan_rel}\n"
            f"+++ b/{plan_rel}\n"
            "@@ -1,1 +1,1 @@\n"
            "-export const VAL = 1;\n"
            "+export const VAL = 2;\n"
        )
        bad_patch = (
            "diff --git a/scripts/quant/planner-replay.ts b/scripts/quant/planner-replay.ts\n"
            "--- a/scripts/quant/planner-replay.ts\n"
            "+++ b/scripts/quant/planner-replay.ts\n"
            "@@ -1,1 +1,1 @@\n"
            "-1\n"
            "+2\n"
        )
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            # 1. Disallowed path fails pre-run with patch_outside_allowlist.
            rc_bad, st_bad, sum_bad, _ = run_once(tmp, "33333333-4444-4555-8666-777777777777", bad_patch)
            self.assertEqual(rc_bad, 1)
            self.assertEqual(st_bad["errorCode"], "patch_outside_allowlist")
            self.assertIsNone(sum_bad)

            # 2. Two identical runs with valid patch emit byte-identical output and zero leaked secrets.
            rc1, st1, sum1, out1 = run_once(tmp, "44444444-5555-4666-8777-888888888888", valid_patch)
            rc2, st2, sum2, out2 = run_once(tmp, "55555555-6666-4777-8888-999999999999", valid_patch)
            self.assertEqual(rc1, 0, msg=st1)
            self.assertEqual(rc2, 0, msg=st2)
            assert sum1 is not None and sum2 is not None
            self.assertEqual(out1, out2)
            self.assertIn("VAL = 2;", out1)
            self.assertIn("leaked=[]", out1)
            self.assertEqual(sum1["patchSha256"], sum2["patchSha256"])
            self.assertEqual(sum1["patchedFiles"], [plan_rel])

    def test_exits_cleanly_without_running_when_stopped_before_lock_acquired(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        run_id = "66666666-7777-4888-9999-000000000000"
        with tempfile.TemporaryDirectory() as tmp:
            fake_repo = Path(tmp) / "repo"
            (fake_repo / "scripts" / "quant").mkdir(parents=True)
            (fake_repo / "app").mkdir(parents=True)
            runner_copy = fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"
            shutil.copy2(RUNNER, runner_copy)
            (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
            (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')

            root = Path(tmp) / "backtest"
            cache = Path(tmp) / "cache"
            lock = root / "active.lock"
            lock.mkdir(parents=True)
            (lock / "runId").write_text(f"{run_id}\n")
            cur_run = root / "runs" / run_id
            cur_run.mkdir(parents=True, exist_ok=True)
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id}))
            (cur_run / "status.json").write_text(json.dumps({"runId": run_id, "status": "stopped", "phase": "stopped"}))

            # If runner fails to exit early, it would hit the venv/python sentinel and fail.
            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "key",
                "POLY_TAPE_S3_READ_SECRET": "secret",
            }
            res = subprocess.run([bash_bin, str(runner_copy), str(req_file)], env=env, capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, msg=res.stderr)
            self.assertEqual(json.loads((cur_run / "status.json").read_text())["status"], "stopped")
            self.assertFalse(lock.exists())

    def test_sandbox_shell_templates_evicted_idem_and_stop_guards(self) -> None:
        bash_bin = _find_bash()
        node_bin = shutil.which("node")
        if not _bash_has_mapfile(bash_bin) or not node_bin:
            self.skipTest("bash >= 4 and node required")

        import re

        ts_path = Path(__file__).resolve().parents[2] / "app" / "src" / "bootstrap" / "capabilities" / "sandbox-backtest.ts"
        text = ts_path.read_text()

        def render(name: str) -> str:
            m = re.search(rf"export const {name} = `([\s\S]*?)`;", text)
            assert m is not None, f"missing {name}"
            js = (
                'const BACKTEST_LAUNCH_SENTINEL="__L__";'
                'const BACKTEST_STATUS_SENTINEL="__S__";'
                'const BACKTEST_LIST_SENTINEL="__H__";'
                'const BACKTEST_STOP_SENTINEL="__X__";'
                'const DEFAULT_REPO_URL="https://example.invalid/poly.git";'
                f"process.stdout.write(`{m.group(1)}`);"
            )
            return subprocess.run([node_bin, "-e", js], text=True, capture_output=True, check=True).stdout

        launch = render("LAUNCH_COMMAND")
        stop_cmd = render("STOP_COMMAND")
        for label, script in (("LAUNCH_COMMAND", launch), ("STOP_COMMAND", stop_cmd), ("LIST_COMMAND", render("LIST_COMMAND")), ("STATUS_COMMAND", render("STATUS_COMMAND"))):
            res = subprocess.run([bash_bin, "-n"], input=script, text=True, capture_output=True)
            self.assertEqual(res.returncode, 0, msg=f"{label}: {res.stderr}")

        start = launch.index("nohup setsid bash -c ") + len("nohup setsid bash -c ")
        inner_expr = launch[start:launch.index(' _ "$RUN_DIR"')]
        inner = subprocess.run([bash_bin, "-c", f'printf "%s" {inner_expr}'], text=True, capture_output=True, check=True).stdout
        self.assertEqual(subprocess.run([bash_bin, "-n"], input=inner, text=True, capture_output=True).returncode, 0)

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            # 1. Evicted run dir reports status=failed, phase=evicted on matching digest.
            idem_hash = "a" * 64
            (tmp / "runs").mkdir()
            (tmp / "idempotency").mkdir()
            (tmp / "idempotency" / f"{idem_hash}.json").write_text(json.dumps({
                "runId": "11111111-1111-4111-8111-111111111111",
                "requestDigest": "d" * 64,
                "status": "running",
                "phase": "bootstrapping",
                "startedAt": "2026-12-24T00:00:00Z",
                "envPrefix": "preview/",
                "sinceHours": 24,
            }))
            fn_src = launch[launch.index("check_idempotency()"):launch.index("check_idempotency\n")]
            s_idem = f'set -euo pipefail\nROOT="{tmp}"\nSENTINEL="__L__"\nBT_IDEM_HASH="{idem_hash}"\nBT_REQ_DIGEST="{"d" * 64}"\n{fn_src}\ncheck_idempotency\n'
            r_idem = subprocess.run([bash_bin, "-c", s_idem], text=True, capture_output=True, check=True)
            frame = json.loads(r_idem.stdout.strip().removeprefix("__L__"))
            self.assertEqual(frame["outcome"], "deduplicated")
            self.assertEqual(frame["status"], "failed")
            self.assertEqual(frame["phase"], "evicted")

            # 2. STOP_COMMAND handles array status.json, refuses to signal pid=1, and skips kill when lock unowned.
            run_id = "22222222-2222-4222-8222-222222222222"
            run_dir = tmp / "runs" / run_id
            run_dir.mkdir(parents=True)
            (run_dir / "status.json").write_text("[]")
            (run_dir / "pid").write_text("1\n")
            lock_dir = tmp / "active.lock"
            lock_dir.mkdir()
            (lock_dir / "runId").write_text(f"{run_id}\n")
            kill_log = tmp / "kill.log"
            stub_stop = stop_cmd.replace('ROOT="/workspace/.backtest"', f'ROOT="{tmp}"')
            stub_stop = 'kill() { echo "$*" >> "' + str(kill_log) + '"; return 0; }\n' + stub_stop
            r_stop = subprocess.run([bash_bin, "-c", stub_stop], env={**os.environ, "BT_RUN_ID": run_id}, text=True, capture_output=True, check=True)
            stop_frame = json.loads(r_stop.stdout.strip().removeprefix("__X__"))
            self.assertEqual(stop_frame, {"outcome": "stopped", "runId": run_id, "status": "stopped"})
            self.assertEqual(json.loads((run_dir / "status.json").read_text())["status"], "stopped")
            self.assertFalse(kill_log.exists(), msg="pid=1 must never be signaled")
            self.assertFalse(lock_dir.exists())

            # 3. STOP_COMMAND refuses to signal live-looking PID when lock belongs to another run.
            run_id2 = "33333333-3333-4333-8333-333333333333"
            run_dir2 = tmp / "runs" / run_id2
            run_dir2.mkdir(parents=True)
            (run_dir2 / "status.json").write_text(json.dumps({"status": "running", "pid": 99999}))
            lock_dir.mkdir()
            (lock_dir / "runId").write_text("other-run\n")
            r_stop2 = subprocess.run([bash_bin, "-c", stub_stop], env={**os.environ, "BT_RUN_ID": run_id2}, text=True, capture_output=True, check=True)
            self.assertEqual(json.loads(r_stop2.stdout.strip().removeprefix("__X__"))["outcome"], "stopped")
            self.assertFalse(kill_log.exists(), msg="unowned lock must not signal PID")
            self.assertTrue(lock_dir.exists())

    def test_catalog_mode_skips_convert_manages_sidecar_parses_health_and_isolates_candidate(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        real_guard = Path(__file__).resolve().parent / "sandbox_patch_guard.py"
        plan_rel = "app/src/features/algorithms/market-maker/planner/plan.ts"
        valid_patch = (
            f"diff --git a/{plan_rel} b/{plan_rel}\n"
            f"--- a/{plan_rel}\n"
            f"+++ b/{plan_rel}\n"
            "@@ -1,1 +1,1 @@\n"
            "-export const VAL = 1;\n"
            "+export const VAL = 2;\n"
        )

        def setup_repo(tmp: Path) -> Path:
            fake_repo = tmp / "repo"
            if (fake_repo / ".git").exists():
                return fake_repo
            (fake_repo / "scripts" / "quant").mkdir(parents=True)
            (fake_repo / "app" / "src" / "features" / "algorithms" / "market-maker" / "planner").mkdir(parents=True)
            (fake_repo / "sidecars" / "paper-trader").mkdir(parents=True)
            shutil.copy2(RUNNER, fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
            shutil.copy2(real_guard, fake_repo / "scripts" / "quant" / "sandbox_patch_guard.py")
            (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
            (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
            (fake_repo / plan_rel).write_text("export const VAL = 1;\n")
            (fake_repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
            (fake_repo / "scripts" / "quant" / "catalog_replay_meta.py").write_text("# stub\n")
            (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text("// stub\n")
            (fake_repo / "scripts" / "quant" / "planner-replay.ts").write_text("// stub\n")
            subprocess.run(["git", "-C", str(fake_repo), "init", "-q"], check=True)
            subprocess.run(["git", "-C", str(fake_repo), "config", "user.email", "t@example.invalid"], check=True)
            subprocess.run(["git", "-C", str(fake_repo), "config", "user.name", "Test"], check=True)
            subprocess.run(["git", "-C", str(fake_repo), "add", "-A"], check=True)
            subprocess.run(["git", "-C", str(fake_repo), "commit", "-q", "-m", "init"], check=True)
            return fake_repo

        def run_catalog(
            tmp: Path,
            run_id: str,
            *,
            patch_text: str | None = None,
            fail_replay: bool = False,
            empty_roots: bool = False,
            replay_engine: str = "catalog",
            write_symlink_json_out: bool = False,
            write_arms_count: int = 2,
            write_custom_json_body: str | None = None,
            inject_vmhwm_kb: int | None = None,
        ) -> tuple[int, dict, dict | None, dict]:
            fake_repo = setup_repo(tmp)
            root = tmp / "backtest"
            cache = tmp / "cache"
            cur_run = root / "runs" / run_id
            cur_run.mkdir(parents=True, exist_ok=True)
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id, "replayEngine": replay_engine, "skipParity": True}))
            if patch_text is not None:
                (cur_run / "candidate.patch").write_text(patch_text)

            venv_bin = cache / "venv" / "bin"
            venv_bin.mkdir(parents=True, exist_ok=True)
            (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            node_cache = cache / "node"
            (node_cache / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
            (node_cache / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")

            clean_proc = tmp / "clean_proc"
            (clean_proc / "self").mkdir(parents=True, exist_ok=True)
            (clean_proc / "self" / "environ").write_bytes(b"PATH=/usr/bin\x00")
            fake_proc_root = cur_run / "fake_proc"
            fake_proc_root.mkdir(parents=True, exist_ok=True)
            secret_target = tmp / "secret-outside.json"
            secret_target.write_text('{"arms":[{"spec":"LEAK","hash":"bad","fillsCount":0,"marketsWithFills":0,"settledMarkets":0,"totalMarkets":0,"unsettledMarkets":0}]}')

            trace_file = cur_run / "trace.log"
            pid_file = cur_run / "sidecar.pid"
            env_file = cur_run / "sidecar.env"
            roots_json = "[]" if empty_roots else '[{"root":"preview/b1","bootId":"b1","path":"/t/b1","manifestDigest":"d1","objects":1,"bytes":10,"newest":"2026-12-24T00:00:00Z"}]'

            # Stub uvicorn HTTP server serving /readyz on the requested port.
            hwm_stmt = (
                f"sp = Path({str(fake_proc_root)!r}) / str(os.getpid()) / 'status'\n"
                "sp.parent.mkdir(parents=True, exist_ok=True)\n"
                f"sp.write_text('Name:\\tuvicorn\\nVmHWM:\\t  {inject_vmhwm_kb} kB\\n')\n"
                if inject_vmhwm_kb is not None
                else ""
            )
            fake_uvicorn = cur_run / "fake_uvicorn.py"
            fake_uvicorn.write_text(
                "import http.server, os, signal, sys\n"
                "from pathlib import Path\n"
                "args = sys.argv[1:]\n"
                "port = int(args[args.index('--port') + 1])\n"
                f"Path({str(pid_file)!r}).write_text(str(os.getpid()))\n"
                f"{hwm_stmt}"
                f"Path({str(env_file)!r}).write_text('\\n'.join(f'{{k}}={{v}}' for k, v in sorted(os.environ.items())))\n"
                "class H(http.server.BaseHTTPRequestHandler):\n"
                "    def do_GET(self):\n"
                "        self.send_response(200 if self.path == '/readyz' else 404)\n"
                "        self.end_headers()\n"
                "        self.wfile.write(b'ok')\n"
                "    def log_message(self, *a): pass\n"
                "srv = http.server.ThreadingHTTPServer(('127.0.0.1', port), H)\n"
                "def _stop(_s, _f):\n"
                "    raise SystemExit(0)\n"
                "signal.signal(signal.SIGTERM, _stop)\n"
                "srv.serve_forever()\n"
            )

            fake_py = venv_bin / "python"
            fake_py.write_text(
                f"#!/usr/bin/env bash\n"
                f"set -euo pipefail\n"
                f"if [ \"${{1:-}}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then\n"
                f"  echo 'uvicorn' >> '{trace_file}'\n"
                f"  exec '{sys.executable}' '{fake_uvicorn}' \"${{@:3}}\"\n"
                f"fi\n"
                f"if [ \"${{1:-}}\" = \"-I\" ]; then shift; fi\n"
                f"script=\"$1\"; shift\n"
                f"case \"$script\" in\n"
                f"  *sandbox_patch_guard.py)\n"
                f"    echo \"guard:$1\" >> '{trace_file}'\n"
                f"    if [ \"${{1:-}}\" = \"check-isolation\" ]; then\n"
                f"      exec '{sys.executable}' -I \"$script\" check-isolation --proc-root '{clean_proc}' \"${{@:2}}\"\n"
                f"    fi\n"
                f"    exec '{sys.executable}' -I \"$script\" \"$@\" ;;\n"
                f"  *sandbox_tape_sync.py) echo '{{\"roots\":{roots_json},\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}}' ;;\n"
                f"  *catalog_replay_meta.py)\n"
                f"    echo \"meta:$*\" >> '{trace_file}'\n"
                f"    out=\"\"\n"
                f"    while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                f"    printf '{{\"startMs\":1,\"endMs\":2,\"markets\":[]}}' > \"$out\" ;;\n"
                f"  *sandbox_backtest_cache.py)\n"
                f"    echo \"cache:$1\" >> '{trace_file}'\n"
                f"    case \"$1\" in\n"
                f"      parity-plan) echo '{{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}}' ;;\n"
                f"      *) echo '{{}}' ;;\n"
                f"    esac ;;\n"
                f"  *planner-replay-tape.py) echo 'convert' >> '{trace_file}'; exit 99 ;;\n"
                f"  *) exit 0 ;;\n"
                f"esac\n"
            )
            fake_py.chmod(0o755)

            fake_tsx = node_cache / "node_modules" / ".bin" / "tsx"
            tsx_exit = "1" if fail_replay else "0"
            if write_symlink_json_out:
                json_out_block = f"if [ -n \"$json_out\" ]; then ln -sfn '{secret_target}' \"$json_out\"; fi\n"
            elif write_custom_json_body is not None:
                custom_src = cur_run / "custom-report.json"
                custom_src.write_text(write_custom_json_body)
                json_out_block = f"if [ -n \"$json_out\" ]; then cp '{custom_src}' \"$json_out\"; fi\n"
            else:
                json_out_block = (
                    "if [ -n \"$json_out\" ]; then\n"
                    f"  '{sys.executable}' -c \"\n"
                    "import json, sys\n"
                    f"arms = [{{'spec': f'R{{i}}', 'hash': 'a'*64, 'fillsCount': i, 'marketsWithFills': 1, 'settledMarkets': 1, 'totalMarkets': 2, 'settledNetUsdc': float('nan') if i == 1 else float(i), 'unsettledMarkets': 1, 'markout60sMeanCents': 0.5, 'markout300sMeanCents': float('inf') if i == 0 else None, 'feesUsdc': 10**400 if i == 2 else 0.1, 'makerRebateUsdc': 0.02}} for i in range({write_arms_count})]\n"
                    "open(sys.argv[1], 'w').write(json.dumps({'schemaVersion': 1, 'arms': arms}))\n"
                    "\" \"$json_out\"\n"
                    "fi\n"
                )
            fake_tsx.write_text(
                f"#!/usr/bin/env bash\n"
                f"set -euo pipefail\n"
                f"echo \"tsx:$*\" >> '{trace_file}'\n"
                f"json_out=\"\"\n"
                f"args=(\"$@\")\n"
                f"for ((i=0; i<${{#args[@]}}; i++)); do\n"
                f"  if [ \"${{args[$i]}}\" = \"--json-out\" ]; then json_out=\"${{args[$((i+1))]}}\"; fi\n"
                f"done\n"
                f"{json_out_block}"
                f"leaked=\"\"\n"
                f"for k in POLY_TAPE_S3_READ_SECRET POLY_TAPE_S3_READ_KEY_ID SANDBOX_EXECD_TOKEN GH_TOKEN AWS_SECRET_ACCESS_KEY; do\n"
                f"  if [ -n \"${{!k:-}}\" ]; then leaked=\"${{leaked}}${{k}},\"; fi\n"
                f"done\n"
                f"val=\"$(cat app/src/features/algorithms/market-maker/planner/plan.ts)\"\n"
                f"echo 'catalog health: bootChanges 1, tapeGaps 2, feedGapUnknownEvents 3, readErrors 0, instrumentUpdates 5, bookResets 1, stateLostEvents 0, accountFaults 0, placeRefused 4 {{\"post_only\":3,\"min_size\":1}}'\n"
                f"echo \"summary R: val=[${{val}}] leaked=[${{leaked}}]\"\n"
                f"exit {tsx_exit}\n"
            )
            fake_tsx.chmod(0o755)

            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "BACKTEST_PROC_ROOT": str(fake_proc_root),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                "POLY_TAPE_S3_READ_SECRET": "secret-val",
                "SANDBOX_EXECD_TOKEN": "execd-tok",
                "GH_TOKEN": "gh-tok",
                "AWS_SECRET_ACCESS_KEY": "aws-tok",
            }
            res = subprocess.run([bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(req_file)], env=env, capture_output=True, text=True)
            status = json.loads((cur_run / "status.json").read_text())
            summary = json.loads((cur_run / "summary.json").read_text()) if (cur_run / "summary.json").exists() else None
            planner_out = (cur_run / "planner-replay.txt").read_text() if (cur_run / "planner-replay.txt").exists() else ""
            trace = trace_file.read_text() if trace_file.exists() else ""
            sidecar_pid = int(pid_file.read_text()) if pid_file.exists() else None
            sidecar_env = env_file.read_text() if env_file.exists() else ""
            self.assertFalse((cur_run / "work").exists())
            return res.returncode, status, summary, {
                "trace": trace,
                "planner_out": planner_out,
                "sidecar_pid": sidecar_pid,
                "sidecar_env": sidecar_env,
                "stderr": res.stderr,
            }

        def assert_pid_dead(pid: int | None) -> None:
            self.assertIsNotNone(pid)
            assert pid is not None
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)

            # 1. Invalid replayEngine fails closed with invalid_request.
            rc_inv, st_inv, sum_inv, _ = run_catalog(tmp, "77777777-1111-4111-8111-111111111111", replay_engine="bogus")
            self.assertEqual(rc_inv, 1)
            self.assertEqual(st_inv["errorCode"], "invalid_request")
            self.assertIsNone(sum_inv)

            # 2. Empty synced roots fails closed with no_tape_roots.
            rc_emp, st_emp, sum_emp, _ = run_catalog(tmp, "77777777-2222-4222-8222-222222222222", empty_roots=True)
            self.assertEqual(rc_emp, 1)
            self.assertEqual(st_emp["errorCode"], "no_tape_roots")
            self.assertIsNone(sum_emp)

            # 3. Catalog + candidatePatch succeeds, skips convert/capture cache, isolates env, stops sidecar, parses catalogHealth, VmHWM, bounded catalogArms.
            rc_ok, st_ok, sum_ok, info_ok = run_catalog(
                tmp,
                "77777777-3333-4333-8333-333333333333",
                patch_text=valid_patch,
                write_arms_count=20,
                inject_vmhwm_kb=512000,
            )
            self.assertEqual(rc_ok, 0, msg=f"{st_ok} {info_ok['stderr']}")
            assert sum_ok is not None
            self.assertEqual(sum_ok["replayEngine"], "catalog")
            self.assertEqual(sum_ok["sidecarPeakKb"], 512000)
            self.assertEqual(sum_ok["replayPeakKb"], 512000)
            self.assertEqual(len(sum_ok["catalogArms"]), 20)
            self.assertIsNone(sum_ok["catalogArms"][0]["markout300sMeanCents"])
            self.assertIsNone(sum_ok["catalogArms"][1]["settledNetUsdc"])
            self.assertEqual(sum_ok["catalogArms"][2]["settledNetUsdc"], 2.0)
            self.assertIsNone(sum_ok["catalogArms"][2]["feesUsdc"])
            self.assertEqual(sum_ok["waves"], 1)
            self.assertEqual(sum_ok["maxWaveBytes"], 0)
            self.assertIsNone(sum_ok["convertPeakKb"])
            self.assertEqual(sum_ok["captureCacheHits"], 0)
            self.assertEqual(sum_ok["captureCacheMisses"], 0)
            self.assertEqual(sum_ok["captureCacheBytes"], 0)
            self.assertEqual(sum_ok["patchedFiles"], [plan_rel])
            self.assertEqual(
                sum_ok["catalogHealth"],
                {
                    "bootChanges": 1,
                    "tapeGaps": 2,
                    "feedGapUnknownEvents": 3,
                    "readErrors": 0,
                    "instrumentUpdates": 5,
                    "bookResets": 1,
                    "stateLostEvents": 0,
                    "accountFaults": 0,
                    "placeRefused": 4,
                    "placeRefusedByReason": {"post_only": 3, "min_size": 1},
                },
            )
            self.assertNotIn("convert", info_ok["trace"])
            self.assertNotIn("cache:capture-", info_ok["trace"])
            self.assertNotIn("cache:replay-plan", info_ok["trace"])
            self.assertNotIn("cache:materialize-wave", info_ok["trace"])
            self.assertIn("meta:--roots /t/b1", info_ok["trace"])
            self.assertIn("--gamma-cache ", info_ok["trace"])
            self.assertIn("--refresh-gamma", info_ok["trace"])
            self.assertIn("--sidecar-url http://127.0.0.1:", info_ok["trace"])
            self.assertIn("--meta ", info_ok["trace"])
            self.assertIn("--json-out ", info_ok["trace"])
            self.assertIn("catalog-replay.ts", info_ok["trace"])
            self.assertIn("VAL = 2;", info_ok["planner_out"])
            self.assertIn("leaked=[]", info_ok["planner_out"])
            self.assertIn("HOME=", info_ok["sidecar_env"])
            self.assertIn("TMPDIR=", info_ok["sidecar_env"])
            self.assertIn("/work/sidecar-tmp", info_ok["sidecar_env"])
            self.assertIn("PAPER_FEED=catalog", info_ok["sidecar_env"])
            self.assertIn("PAPER_CATALOG_ROOTS=/t/b1", info_ok["sidecar_env"])
            self.assertIn("PAPER_CATALOG_STORAGE_OPTIONS=", info_ok["sidecar_env"])
            self.assertIn("PAPER_RECORD_URI=", info_ok["sidecar_env"])
            self.assertNotIn("POLY_TAPE_S3_", info_ok["sidecar_env"])
            self.assertNotIn("SANDBOX_EXECD_TOKEN", info_ok["sidecar_env"])
            self.assertNotIn("AWS_SECRET_ACCESS_KEY", info_ok["sidecar_env"])
            assert_pid_dead(info_ok["sidecar_pid"])

            # 3b. bug.5352 anti-spoofing: candidate stdout gamma lines cannot override trusted $CATALOG_META_JSON.
            spoof_repo = tmp / "spoof-meta-repo"
            shutil.copytree(setup_repo(tmp), spoof_repo, ignore=shutil.ignore_patterns("node_modules"))
            spoof_cache = tmp / "spoof-meta-cache"
            spoof_bt = tmp / "spoof-meta-bt"
            spoof_run = spoof_bt / "runs" / "77777777-3333-4333-8333-333333333399"
            spoof_run.mkdir(parents=True, exist_ok=True)
            spoof_proc = spoof_run / "fake_proc"
            spoof_proc.mkdir(parents=True, exist_ok=True)
            (spoof_run / "request.json").write_text(json.dumps({"runId": "77777777-3333-4333-8333-333333333399", "replayEngine": "catalog", "skipParity": True}))
            (spoof_cache / "venv" / "bin").mkdir(parents=True, exist_ok=True)
            (spoof_cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            (spoof_cache / "node" / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
            (spoof_cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
            spoof_uv = spoof_run / "fake_uv.py"
            spoof_uv.write_text(
                "import http.server, sys\n"
                "port = int(sys.argv[sys.argv.index('--port') + 1])\n"
                "class H(http.server.BaseHTTPRequestHandler):\n"
                "    def do_GET(self):\n"
                "        self.send_response(200 if self.path == '/readyz' else 404); self.end_headers(); self.wfile.write(b'ok')\n"
                "    def log_message(self, *a): pass\n"
                "http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()\n"
            )
            sp_py = spoof_cache / "venv" / "bin" / "python"
            sp_py.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                "if [ \"${1:-}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{spoof_uv}' \"${{@:3}}\"; fi\n"
                "if [ \"${1:-}\" = \"-I\" ]; then shift; fi\n"
                "script=\"$1\"; shift\n"
                "case \"$script\" in\n"
                "  *sandbox_tape_sync.py) echo '{\"roots\":[{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}' ;;\n"
                "  *catalog_replay_meta.py)\n"
                "    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                "    printf '{\"startMs\":1,\"endMs\":2,\"gammaRefresh\":{\"attempted\":true,\"total\":5,\"refreshed\":3,\"settled\":2,\"errors\":2,\"ok\":false},\"markets\":[]}' > \"$out\" ;;\n"
                "  *sandbox_backtest_cache.py) echo '{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}' ;;\n"
                "  *) exit 0 ;;\n"
                "esac\n"
            )
            sp_py.chmod(0o755)
            sp_tsx = spoof_cache / "node" / "node_modules" / ".bin" / "tsx"
            sp_tsx.write_text(
                "#!/usr/bin/env bash\n"
                "echo 'catalog health: bootChanges 0, tapeGaps 0, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 0, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 0 {\"gammaRefreshOk\":true,\"gammaRefreshErrors\":0}'\n"
                "echo 'gamma refresh: ok=true errors=0'\n"
            )
            sp_tsx.chmod(0o755)
            sp_res = subprocess.run(
                [bash_bin, str(spoof_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(spoof_run / "request.json")],
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "BACKTEST_ROOT": str(spoof_bt),
                    "BACKTEST_CACHE_DIR": str(spoof_cache),
                    "BACKTEST_PROC_ROOT": str(spoof_proc),
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                    "POLY_TAPE_S3_READ_SECRET": "secret-val",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(sp_res.returncode, 0, msg=sp_res.stderr)
            self.assertIn("WARNING: gamma_refresh failed (errors=2 settled=2 total=5)", sp_res.stderr)
            sp_sum = json.loads((spoof_run / "summary.json").read_text())
            self.assertIs(sp_sum["catalogHealth"]["gammaRefreshOk"], False)
            self.assertEqual(sp_sum["catalogHealth"]["gammaRefreshErrors"], 2)

            # 3c. bug.5349: optional freeBalanceRejects parsed cleanly before trailing JSON & --starting-balance-usdc forwarded.
            fbr_repo = tmp / "fbr-repo"
            shutil.copytree(setup_repo(tmp), fbr_repo, ignore=shutil.ignore_patterns("node_modules"))
            fbr_cache = tmp / "fbr-cache"
            fbr_bt = tmp / "fbr-bt"
            fbr_run = fbr_bt / "runs" / "77777777-3333-4333-8333-333333333388"
            fbr_run.mkdir(parents=True, exist_ok=True)
            fbr_proc = fbr_run / "fake_proc"
            fbr_proc.mkdir(parents=True, exist_ok=True)
            fbr_trace = fbr_run / "trace.log"
            (fbr_run / "request.json").write_text(json.dumps({"runId": "77777777-3333-4333-8333-333333333388", "replayEngine": "catalog", "skipParity": True, "startingBalanceUsdc": 50000}))
            (fbr_cache / "venv" / "bin").mkdir(parents=True, exist_ok=True)
            (fbr_cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            (fbr_cache / "node" / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
            (fbr_cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
            fbr_uv = fbr_run / "fake_uv.py"
            fbr_uv.write_text(
                "import http.server, sys\n"
                "port = int(sys.argv[sys.argv.index('--port') + 1])\n"
                "class H(http.server.BaseHTTPRequestHandler):\n"
                "    def do_GET(self):\n"
                "        self.send_response(200 if self.path == '/readyz' else 404); self.end_headers(); self.wfile.write(b'ok')\n"
                "    def log_message(self, *a): pass\n"
                "http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()\n"
            )
            fb_py = fbr_cache / "venv" / "bin" / "python"
            fb_py.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                "if [ \"${1:-}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{fbr_uv}' \"${{@:3}}\"; fi\n"
                "if [ \"${1:-}\" = \"-I\" ]; then shift; fi\n"
                "script=\"$1\"; shift\n"
                "case \"$script\" in\n"
                "  *sandbox_tape_sync.py) echo '{\"roots\":[{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}' ;;\n"
                "  *catalog_replay_meta.py)\n"
                "    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                "    printf '{\"startMs\":1,\"endMs\":2,\"markets\":[]}' > \"$out\" ;;\n"
                "  *sandbox_backtest_cache.py) echo '{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}' ;;\n"
                "  *) exit 0 ;;\n"
                "esac\n"
            )
            fb_py.chmod(0o755)
            fb_tsx = fbr_cache / "node" / "node_modules" / ".bin" / "tsx"
            fb_tsx.write_text(
                "#!/usr/bin/env bash\n"
                f"echo \"tsx:$*\" >> '{fbr_trace}'\n"
                "echo 'catalog health: bootChanges 0, tapeGaps 1, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 2, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 9, freeBalanceRejects 7 {\"insufficient_balance\":7,\"post_only\":2}'\n"
            )
            fb_tsx.chmod(0o755)
            fb_res = subprocess.run(
                [bash_bin, str(fbr_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(fbr_run / "request.json")],
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "BACKTEST_ROOT": str(fbr_bt),
                    "BACKTEST_CACHE_DIR": str(fbr_cache),
                    "BACKTEST_PROC_ROOT": str(fbr_proc),
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                    "POLY_TAPE_S3_READ_SECRET": "secret-val",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(fb_res.returncode, 0, msg=fb_res.stderr)
            self.assertIn("--starting-balance-usdc 50000", fbr_trace.read_text())
            fb_sum = json.loads((fbr_run / "summary.json").read_text())
            self.assertEqual(fb_sum["catalogHealth"]["freeBalanceRejects"], 7)
            self.assertEqual(fb_sum["catalogHealth"]["placeRefusedByReason"], {"insufficient_balance": 7, "post_only": 2})

            # 3d. task.1791071351: poly.rewards-maker defaults, --algorithm-id forwarding, and trusted rewardsParamSourceCounts anti-spoofing.
            rm_repo = tmp / "rm-repo"
            shutil.copytree(setup_repo(tmp), rm_repo, ignore=shutil.ignore_patterns("node_modules"))
            rm_cache = tmp / "rm-cache"
            rm_bt = tmp / "rm-bt"
            rm_run = rm_bt / "runs" / "77777777-3333-4333-8333-333333333399"
            rm_run.mkdir(parents=True, exist_ok=True)
            rm_proc = rm_run / "fake_proc"
            rm_proc.mkdir(parents=True, exist_ok=True)
            rm_trace = rm_run / "trace.log"
            (rm_run / "request.json").write_text(json.dumps({"runId": "77777777-3333-4333-8333-333333333399", "replayEngine": "catalog", "skipParity": True, "algorithmId": "poly.rewards-maker"}))
            (rm_cache / "venv" / "bin").mkdir(parents=True, exist_ok=True)
            (rm_cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            (rm_cache / "node" / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
            (rm_cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
            rm_uv = rm_run / "fake_uv.py"
            rm_uv.write_text(fbr_uv.read_text())
            rm_py = rm_cache / "venv" / "bin" / "python"
            rm_py.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                "if [ \"${1:-}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{rm_uv}' \"${{@:3}}\"; fi\n"
                "if [ \"${1:-}\" = \"-I\" ]; then shift; fi\n"
                "script=\"$1\"; shift\n"
                "case \"$script\" in\n"
                "  *sandbox_tape_sync.py) echo '{\"roots\":[{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}' ;;\n"
                "  *catalog_replay_meta.py)\n"
                "    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                "    printf '{\"startMs\":1,\"endMs\":2,\"externalSignals\":{\"awc_metar:metar_obs\":{\"KLGA\":[{\"atMs\":1},{\"atMs\":2}]},\"__proto__\":{\"bad\":[{\"atMs\":1}]}},\"markets\":[{\"rewardsParamSource\":\"marker\"},{\"rewardsParamSource\":\"gamma_fallback_non_pit\"},{\"rewardsParamSource\":\"bogus\"}]}' > \"$out\" ;;\n"
                "  *sandbox_backtest_cache.py) echo '{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}' ;;\n"
                "  *) exit 0 ;;\n"
                "esac\n"
            )
            rm_py.chmod(0o755)
            rm_tsx = rm_cache / "node" / "node_modules" / ".bin" / "tsx"
            rm_tsx.write_text(
                "#!/usr/bin/env bash\n"
                f"echo \"tsx:$*\" >> '{rm_trace}'\n"
                "jout=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--json-out\" ]; then jout=\"$2\"; shift 2; else shift; fi; done\n"
                "printf '{\"rewardsParamSourceCounts\":{\"marker\":999,\"gamma_fallback_non_pit\":0,\"unavailable\":0},\"externalSignalCounts\":{\"awc_metar:metar_obs\":999},\"arms\":[{\"spec\":\"DEFAULT\",\"hash\":\"h1\",\"fillsCount\":0,\"marketsWithFills\":0,\"settledMarkets\":0,\"totalMarkets\":3,\"unsettledMarkets\":3,\"modeledRewardsUsdc\":2.5,\"modeledGrossRewardsUsdc\":2.5,\"scoringMinutes\":14,\"quotedMinutes\":18}]}' > \"$jout\"\n"
                "echo 'catalog health: bootChanges 0, tapeGaps 0, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 0, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 0, freeBalanceRejects 0 {}'\n"
            )
            rm_tsx.chmod(0o755)
            rm_res = subprocess.run(
                [bash_bin, str(rm_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(rm_run / "request.json")],
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "BACKTEST_ROOT": str(rm_bt),
                    "BACKTEST_CACHE_DIR": str(rm_cache),
                    "BACKTEST_PROC_ROOT": str(rm_proc),
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                    "POLY_TAPE_S3_READ_SECRET": "secret-val",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(rm_res.returncode, 0, msg=rm_res.stderr)
            rm_trace_txt = rm_trace.read_text()
            self.assertIn("--algorithm-id poly.rewards-maker", rm_trace_txt)
            self.assertIn("--config DEFAULT", rm_trace_txt)
            rm_sum = json.loads((rm_run / "summary.json").read_text())
            self.assertEqual(rm_sum["config"], "DEFAULT")
            self.assertEqual(rm_sum["versus"], "")
            self.assertEqual(rm_sum["rewardsParamSourceCounts"], {"marker": 1, "gamma_fallback_non_pit": 1, "unavailable": 1})
            self.assertEqual(rm_sum["externalSignalCounts"], {"awc_metar:metar_obs": 2})
            self.assertEqual(rm_sum["catalogArms"][0]["modeledRewardsUsdc"], 2.5)
            self.assertEqual(rm_sum["catalogArms"][0]["scoringMinutes"], 14)
            self.assertEqual(rm_sum["catalogArms"][0]["quotedMinutes"], 18)

            # 3d-metar. task.1791071430: poly.metar-lock defaults, --algorithm-id forwarding, externalSignalCounts kept, rewardsParamSourceCounts omitted.
            ml_run = rm_bt / "runs" / "77777777-3333-4333-8333-333333333400"
            ml_run.mkdir(parents=True, exist_ok=True)
            ml_proc = ml_run / "fake_proc"
            ml_proc.mkdir(parents=True, exist_ok=True)
            ml_trace = ml_run / "trace.log"
            (ml_run / "request.json").write_text(json.dumps({"runId": "77777777-3333-4333-8333-333333333400", "replayEngine": "catalog", "skipParity": True, "algorithmId": "poly.metar-lock"}))
            rm_tsx.write_text(
                "#!/usr/bin/env bash\n"
                f"echo \"tsx:$*\" >> '{ml_trace}'\n"
                "jout=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--json-out\" ]; then jout=\"$2\"; shift 2; else shift; fi; done\n"
                "printf '{\"arms\":[{\"spec\":\"DEFAULT\",\"hash\":\"h1\",\"fillsCount\":0,\"marketsWithFills\":0,\"settledMarkets\":0,\"totalMarkets\":3,\"unsettledMarkets\":3}]}' > \"$jout\"\n"
                "echo 'catalog health: bootChanges 0, tapeGaps 0, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 0, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 0, freeBalanceRejects 0 {}'\n"
            )
            rm_tsx.chmod(0o755)
            ml_res = subprocess.run(
                [bash_bin, str(rm_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(ml_run / "request.json")],
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "BACKTEST_ROOT": str(rm_bt),
                    "BACKTEST_CACHE_DIR": str(rm_cache),
                    "BACKTEST_PROC_ROOT": str(ml_proc),
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                    "POLY_TAPE_S3_READ_SECRET": "secret-val",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(ml_res.returncode, 0, msg=ml_res.stderr)
            ml_trace_txt = ml_trace.read_text()
            self.assertIn("--algorithm-id poly.metar-lock", ml_trace_txt)
            self.assertIn("--config DEFAULT", ml_trace_txt)
            ml_sum = json.loads((ml_run / "summary.json").read_text())
            self.assertEqual(ml_sum["config"], "DEFAULT")
            self.assertEqual(ml_sum["versus"], "")
            self.assertEqual(ml_sum["externalSignalCounts"], {"awc_metar:metar_obs": 2})
            self.assertIsNone(ml_sum.get("rewardsParamSourceCounts"))

            # 3e. task.1791071368 / task.1791071398: converged market-maker rewardsBand / poly-maker-rewards / RN1_V2_REWARDS triggers trusted rewardsParamSourceCounts.
            for idx, (cfg_spec, vs_spec) in enumerate([
                ("poly-maker-rewards", ""),
                ("RN1_V2_REWARDS", ""),
                ("RN1_V2", "RN1_V2,rewardsBand=default"),
                ("RN1_V2", "RN1_V2,rewardsBand.quoteOffsetFraction=0.25"),
            ]):
                wb_run = rm_bt / "runs" / f"77777777-3333-4333-8333-33333333340{idx}"
                wb_run.mkdir(parents=True, exist_ok=True)
                wb_proc = wb_run / "fake_proc"
                wb_proc.mkdir(parents=True, exist_ok=True)
                (wb_run / "request.json").write_text(json.dumps({
                    "runId": f"77777777-3333-4333-8333-33333333340{idx}",
                    "replayEngine": "catalog",
                    "skipParity": True,
                    "config": cfg_spec,
                    "versus": vs_spec,
                }))
                wb_res = subprocess.run(
                    [bash_bin, str(rm_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(wb_run / "request.json")],
                    env={
                        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                        "BACKTEST_ROOT": str(rm_bt),
                        "BACKTEST_CACHE_DIR": str(rm_cache),
                        "BACKTEST_PROC_ROOT": str(wb_proc),
                        "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                        "POLY_TAPE_S3_BUCKET": "bucket",
                        "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                        "POLY_TAPE_S3_READ_SECRET": "secret-val",
                    },
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(wb_res.returncode, 0, msg=wb_res.stderr)
                wb_sum = json.loads((wb_run / "summary.json").read_text())
                self.assertEqual(
                    wb_sum["rewardsParamSourceCounts"],
                    {"marker": 1, "gamma_fallback_non_pit": 1, "unavailable": 1},
                    msg=f"failed for config={cfg_spec} versus={vs_spec}",
                )
                self.assertEqual(
                    wb_sum["externalSignalCounts"],
                    {"awc_metar:metar_obs": 2},
                    msg=f"failed for config={cfg_spec} versus={vs_spec}",
                )

            # Negative case: RN1_V2 without rewardsBand/RN1_V2_REWARDS omits rewardsParamSourceCounts.
            neg_run = rm_bt / "runs" / "77777777-3333-4333-8333-333333333499"
            neg_run.mkdir(parents=True, exist_ok=True)
            neg_proc = neg_run / "fake_proc"
            neg_proc.mkdir(parents=True, exist_ok=True)
            (neg_run / "request.json").write_text(json.dumps({
                "runId": "77777777-3333-4333-8333-333333333499",
                "replayEngine": "catalog",
                "skipParity": True,
                "config": "RN1_V2",
                "versus": "",
            }))
            neg_res = subprocess.run(
                [bash_bin, str(rm_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(neg_run / "request.json")],
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "BACKTEST_ROOT": str(rm_bt),
                    "BACKTEST_CACHE_DIR": str(rm_cache),
                    "BACKTEST_PROC_ROOT": str(neg_proc),
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                    "POLY_TAPE_S3_READ_SECRET": "secret-val",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(neg_res.returncode, 0, msg=neg_res.stderr)
            neg_sum = json.loads((neg_run / "summary.json").read_text())
            self.assertIsNone(neg_sum.get("rewardsParamSourceCounts"))

            # 4. Symlinked --json-out is refused (never followed) and emits catalogArms=null.
            rc_sym, st_sym, sum_sym, info_sym = run_catalog(
                tmp,
                "77777777-5555-4555-8555-555555555555",
                write_symlink_json_out=True,
            )
            self.assertEqual(rc_sym, 0, msg=f"{st_sym} {info_sym['stderr']}")
            assert sum_sym is not None
            self.assertIsNone(sum_sym["catalogArms"])
            self.assertIsNone(sum_sym["sidecarPeakKb"])
            assert_pid_dead(info_sym["sidecar_pid"])

            # 5. Oversized spec (>150 KiB), fillsCount > MAX_SAFE_INTEGER, and >5 MiB report fail closed cleanly (no E2BIG).
            big_spec_body = json.dumps({"arms": [{"spec": "x" * 160_000, "hash": "a" * 64, "fillsCount": 0, "marketsWithFills": 0, "settledMarkets": 0, "totalMarkets": 0, "unsettledMarkets": 0}]})
            rc_big, st_big, sum_big, _ = run_catalog(tmp, "77777777-6666-4666-8666-666666666666", write_custom_json_body=big_spec_body)
            self.assertEqual(rc_big, 0, msg=st_big)
            assert sum_big is not None
            self.assertIsNone(sum_big["catalogArms"])

            unsafe_int_body = json.dumps({"arms": [{"spec": "R", "hash": "a" * 64, "fillsCount": 1 << 53, "marketsWithFills": 0, "settledMarkets": 0, "totalMarkets": 0, "unsettledMarkets": 0}]})
            rc_uint, st_uint, sum_uint, _ = run_catalog(tmp, "77777777-7777-4777-8777-777777777777", write_custom_json_body=unsafe_int_body)
            self.assertEqual(rc_uint, 0, msg=st_uint)
            assert sum_uint is not None
            self.assertIsNone(sum_uint["catalogArms"])

            oversized_file_body = " " * (10 * 1024 * 1024 + 10)
            rc_10m, st_10m, sum_10m, info_10m = run_catalog(tmp, "77777777-8888-4888-8888-888888888888", write_custom_json_body=oversized_file_body)
            self.assertEqual(rc_10m, 0, msg=st_10m)
            assert sum_10m is not None
            self.assertIsNone(sum_10m["catalogArms"])
            self.assertIn("[backtest] WARNING: catalogArms rejected (json_too_large)", info_10m["stderr"])
            run_dir_10m = tmp / "backtest" / "runs" / "77777777-8888-4888-8888-888888888888"
            self.assertFalse((run_dir_10m / "catalog-detail.json.gz").exists())
            self.assertFalse((run_dir_10m / "catalog-fills.json.gz").exists())

            # 5a. Valid markets/eventNets/fills produce 0600 gzipped sidecar artifacts outside work/;
            #     symlinked json-out removes/skips them; >20 arms fails closed.
            import gzip
            detail_body = json.dumps({
                "arms": [{
                    "spec": "RN1_V2",
                    "hash": "c" * 64,
                    "fillsCount": 1,
                    "marketsWithFills": 1,
                    "settledMarkets": 1,
                    "totalMarkets": 1,
                    "unsettledMarkets": 0,
                    "settledNetUsdc": 2.1,
                    "markout60sMeanCents": 1.0,
                    "markout300sMeanCents": None,
                    "feesUsdc": 0.1,
                    "makerRebateUsdc": 0.2,
                    "eventNets": [{"eventSlug": "nba-a-b-2026-12-20", "net": 2.1, "settledMarkets": 1, "markets": 1, "fills": 1}],
                    "markets": [{
                        "conditionId": "0x" + "1" * 64,
                        "eventSlug": "nba-a-b-2026-12-20",
                        "slug": "nba-a-b-2026-12-20",
                        "sport": "nba",
                        "marketType": "moneyline",
                        "negRisk": False,
                        "volumeUsd": 5000.0,
                        "liquidityUsd": 400.0,
                        "settled": True,
                        "winnerTokenId": "101",
                        "fills": 1,
                        "costUsdc": 2.9,
                        "valueUsdc": 5.0,
                        "netUsdc": 2.1,
                        "feesUsdc": 0.1,
                        "makerRebateUsdc": 0.2,
                        "held": [{"tokenId": "101", "outcome": "A", "shares": 5.0, "costUsdc": 2.9}],
                        "markout60sMeanCents": 1.0,
                        "markout300sMeanCents": None,
                    }],
                    "fills": [{
                        "t": 1766200000000,
                        "conditionId": "0x" + "1" * 64,
                        "tokenId": "101",
                        "price": 0.56,
                        "shares": 5.0,
                        "markout60sCents": 1.0,
                        "markout300sCents": None,
                    }],
                }]
            })
            rc_det, st_det, sum_det, _ = run_catalog(tmp, "77777777-8888-4888-8888-888888888889", write_custom_json_body=detail_body)
            self.assertEqual(rc_det, 0, msg=st_det)
            assert sum_det is not None
            run_dir_det = tmp / "backtest" / "runs" / "77777777-8888-4888-8888-888888888889"
            det_gz = run_dir_det / "catalog-detail.json.gz"
            fills_gz = run_dir_det / "catalog-fills.json.gz"
            self.assertTrue(det_gz.is_file())
            self.assertTrue(fills_gz.is_file())
            self.assertEqual(det_gz.stat().st_mode & 0o777, 0o600)
            self.assertEqual(fills_gz.stat().st_mode & 0o777, 0o600)
            det_obj = json.loads(gzip.decompress(det_gz.read_bytes()).decode("utf-8"))
            self.assertEqual(det_obj["schemaVersion"], 1)
            self.assertEqual(det_obj["arms"][0]["markets"][0]["sport"], "nba")
            self.assertEqual(det_obj["arms"][0]["markets"][0]["costUsdc"], 2.9)
            fills_obj = json.loads(gzip.decompress(fills_gz.read_bytes()).decode("utf-8"))
            self.assertEqual(fills_obj["schemaVersion"], 1)
            self.assertEqual(len(fills_obj["arms"][0]["fills"]), 1)
            # Scalar summary.json stays compact (never embeds markets/fills arrays).
            self.assertNotIn("markets", sum_det["catalogArms"][0])
            self.assertNotIn("fills", sum_det["catalogArms"][0])

            # >20 arms fails closed (never silently slices [:20]).
            too_many_arms = json.dumps({"arms": [{
                "spec": f"A{i}", "hash": "d" * 64, "fillsCount": 0, "marketsWithFills": 0,
                "settledMarkets": 0, "totalMarkets": 0, "unsettledMarkets": 0,
            } for i in range(21)]})
            rc_21, st_21, sum_21, _ = run_catalog(tmp, "77777777-8888-4888-8888-888888888890", write_custom_json_body=too_many_arms)
            self.assertEqual(rc_21, 0, msg=st_21)
            assert sum_21 is not None
            self.assertIsNone(sum_21["catalogArms"])

            # Malformed non-list eventNets/markets/held and multi-arm partial failure must fail closed (no .gz written),
            # while scalar catalogArms stays intact.
            malformed_cases = [
                json.dumps({"arms": [{
                    "spec": "BAD_MKTS", "hash": "e" * 64, "fillsCount": 0, "marketsWithFills": 0,
                    "settledMarkets": 0, "totalMarkets": 0, "unsettledMarkets": 0,
                    "markets": "corrupt", "eventNets": [],
                }]}),
                json.dumps({"arms": [{
                    "spec": "BAD_HELD", "hash": "e" * 64, "fillsCount": 0, "marketsWithFills": 0,
                    "settledMarkets": 0, "totalMarkets": 0, "unsettledMarkets": 0,
                    "eventNets": [],
                    "markets": [{
                        "conditionId": "0x" + "1" * 64, "eventSlug": "", "slug": "s",
                        "settled": True, "fills": 0, "costUsdc": 0.0, "held": None,
                    }],
                }]}),
                json.dumps({"arms": [
                    {
                        "spec": "ARM_OK", "hash": "e" * 64, "fillsCount": 0, "marketsWithFills": 0,
                        "settledMarkets": 0, "totalMarkets": 0, "unsettledMarkets": 0,
                        "eventNets": [], "markets": [],
                    },
                    {
                        "spec": "ARM_BAD", "hash": "f" * 64, "fillsCount": 0, "marketsWithFills": 0,
                        "settledMarkets": 0, "totalMarkets": 0, "unsettledMarkets": 0,
                        "eventNets": {}, "markets": [],
                    },
                ]}),
            ]
            for idx, mbody in enumerate(malformed_cases):
                m_rid = f"77777777-8888-4888-8888-8888888888a{idx}"
                rc_m, st_m, sum_m, _ = run_catalog(tmp, m_rid, write_custom_json_body=mbody)
                self.assertEqual(rc_m, 0, msg=st_m)
                assert sum_m is not None
                self.assertIsNotNone(sum_m["catalogArms"], msg=f"case {idx} keeps scalar arms")
                m_dir = tmp / "backtest" / "runs" / m_rid
                self.assertFalse((m_dir / "catalog-detail.json.gz").exists(), msg=f"case {idx} must not emit detail gz")

            # Empty eventSlug falls back to slug cleanly.
            empty_ev_body = json.dumps({"arms": [{
                "spec": "EV_FB", "hash": "c" * 64, "fillsCount": 0, "marketsWithFills": 0,
                "settledMarkets": 0, "totalMarkets": 1, "unsettledMarkets": 1,
                "eventNets": [],
                "markets": [{
                    "conditionId": "0x" + "2" * 64, "eventSlug": "", "slug": "fallback-slug",
                    "settled": False, "fills": 0, "costUsdc": 0.0, "held": [],
                }],
            }]})
            ev_rid = "77777777-8888-4888-8888-8888888888b0"
            rc_ev, st_ev, _sum_ev, _ = run_catalog(tmp, ev_rid, write_custom_json_body=empty_ev_body)
            self.assertEqual(rc_ev, 0, msg=st_ev)
            ev_obj = json.loads(gzip.decompress((tmp / "backtest" / "runs" / ev_rid / "catalog-detail.json.gz").read_bytes()).decode("utf-8"))
            self.assertEqual(ev_obj["arms"][0]["markets"][0]["eventSlug"], "fallback-slug")

            # Pre-existing stale .gz artifacts are removed on symlinked json-out.
            stale_rid = "77777777-8888-4888-8888-8888888888c0"
            stale_dir = tmp / "backtest" / "runs" / stale_rid
            stale_dir.mkdir(parents=True, exist_ok=True)
            (stale_dir / "catalog-detail.json.gz").write_bytes(b"stale")
            (stale_dir / "catalog-fills.json.gz").write_bytes(b"stale")
            rc_st, st_st, sum_st, _ = run_catalog(tmp, stale_rid, write_symlink_json_out=True)
            self.assertEqual(rc_st, 0, msg=st_st)
            assert sum_st is not None
            self.assertIsNone(sum_st["catalogArms"])
            self.assertFalse((stale_dir / "catalog-detail.json.gz").exists())
            self.assertFalse((stale_dir / "catalog-fills.json.gz").exists())

            # 5b. Optional mechanism telemetry survives projection and rolls up high-cardinality one_sided_book/crossed_book/external_fair_stale keys.
            base_arm = {
                "spec": "RN1_V2_AT_BB",
                "hash": "b" * 64,
                "fillsCount": 12,
                "marketsWithFills": 4,
                "settledMarkets": 3,
                "totalMarkets": 4,
                "unsettledMarkets": 1,
                "settledNetUsdc": 1.5,
                "markout60sMeanCents": -0.5,
                "markout300sMeanCents": -0.2,
                "feesUsdc": 0.0,
                "makerRebateUsdc": 0.12,
            }
            sample_event_nets = [{"eventSlug": "kx-kalshi-2026-12-30", "net": 1.5, "settledMarkets": 1, "markets": 1, "fills": 1}]
            sample_markets = [{
                "conditionId": "0x" + "a" * 64,
                "eventSlug": "kx-kalshi-2026-12-30",
                "slug": "kx-kalshi-2026-12-30",
                "sport": None,
                "marketType": "binary",
                "negRisk": False,
                "volumeUsd": 1200.0,
                "liquidityUsd": 300.0,
                "settled": True,
                "winnerTokenId": "201",
                "fills": 1,
                "costUsdc": 2.4,
                "valueUsdc": 3.9,
                "netUsdc": 1.5,
                "feesUsdc": 0.0,
                "makerRebateUsdc": 0.12,
                "held": [],
                "markout60sMeanCents": -0.5,
                "markout300sMeanCents": -0.2,
            }]
            sample_fills = [{
                "t": 1766200005000,
                "conditionId": "0x" + "a" * 64,
                "tokenId": "201",
                "price": 0.48,
                "shares": 5.0,
                "markout60sCents": -0.5,
                "markout300sCents": -0.2,
            }]
            exec_model_fixture = {"placeLatencyMs": 120, "cancelLatencyMs": 80, "frameCheckMs": 500}
            tok1 = "1" * 77
            tok2 = "2" * 77
            tok3 = "3" * 78
            rich_body = json.dumps({
                "executionModel": exec_model_fixture,
                "arms": [
                    {
                        **base_arm,
                        "cycles": 1000,
                        "postOnlyRejects": 5,
                        "hedgeCapBound": 19,
                        "refusedByReason": {
                            "quoted": 120,
                            "depth_collapse_pause": 7,
                            f"one_sided_book:{tok1}": 3,
                            f"one_sided_book:{tok2}": 4,
                            f"crossed_book:{tok3}": 2,
                            "external_fair_stale:external_fair age_ms=5001 max_feed_age_ms=5000": 5,
                            "external_fair_stale:external_fair age_ms=12345 max_feed_age_ms=5000": 6,
                            "external_fair_stale:external_fair": 2,
                        },
                        "eventNets": sample_event_nets,
                        "markets": sample_markets,
                        "fills": sample_fills,
                    },
                    {
                        **base_arm,
                        "spec": "LEGACY_NO_OPTIONAL",
                        "eventNets": [],
                        "markets": [],
                        "fills": [],
                    },
                ],
            })
            rich_rid = "77777777-9999-4999-8999-999999999991"
            rc_rich, st_rich, sum_rich, _ = run_catalog(tmp, rich_rid, write_custom_json_body=rich_body)
            self.assertEqual(rc_rich, 0, msg=st_rich)
            assert sum_rich is not None
            self.assertEqual(sum_rich["executionModel"], exec_model_fixture)
            self.assertEqual(sum_rich["catalogArms"][0]["cycles"], 1000)
            self.assertEqual(sum_rich["catalogArms"][0]["postOnlyRejects"], 5)
            self.assertEqual(sum_rich["catalogArms"][0]["hedgeCapBound"], 19)
            self.assertEqual(
                sum_rich["catalogArms"][0]["refusedByReason"],
                {
                    "quoted": 120,
                    "depth_collapse_pause": 7,
                    "one_sided_book": 7,
                    "crossed_book": 2,
                    "external_fair_stale": 13,
                },
            )
            self.assertNotIn("cycles", sum_rich["catalogArms"][1])
            self.assertNotIn("refusedByReason", sum_rich["catalogArms"][1])
            rich_dir = tmp / "backtest" / "runs" / rich_rid
            rich_det_gz = rich_dir / "catalog-detail.json.gz"
            rich_fills_gz = rich_dir / "catalog-fills.json.gz"
            self.assertTrue(rich_det_gz.is_file())
            self.assertTrue(rich_fills_gz.is_file())
            rich_det = json.loads(gzip.decompress(rich_det_gz.read_bytes()).decode("utf-8"))
            self.assertEqual(rich_det["schemaVersion"], 1)
            self.assertEqual(rich_det["arms"][0]["eventNets"], sample_event_nets)
            self.assertEqual(len(rich_det["arms"][0]["markets"]), 1)
            rich_fills = json.loads(gzip.decompress(rich_fills_gz.read_bytes()).decode("utf-8"))
            self.assertEqual(rich_fills["schemaVersion"], 1)
            self.assertEqual(len(rich_fills["arms"][0]["fills"]), 1)

            # 5b-ii. 100 distinct external_fair_stale keys (> MAX_REASON_KEYS=64) roll up into one key without wiping artifacts.
            hc_rid = "77777777-9999-4999-8999-999999999992"
            hc_body = json.dumps({
                "executionModel": exec_model_fixture,
                "arms": [{
                    **base_arm,
                    "spec": "V3_HIGH_CARD",
                    "refusedByReason": {
                        f"external_fair_stale:external_fair age_ms={5001 + i} max_feed_age_ms=5000": 1
                        for i in range(100)
                    },
                    "eventNets": sample_event_nets,
                    "markets": sample_markets,
                    "fills": sample_fills,
                }],
            })
            rc_hc, st_hc, sum_hc, _ = run_catalog(tmp, hc_rid, write_custom_json_body=hc_body)
            self.assertEqual(rc_hc, 0, msg=st_hc)
            assert sum_hc is not None
            self.assertIsNotNone(sum_hc["catalogArms"])
            self.assertEqual(sum_hc["catalogArms"][0]["refusedByReason"], {"external_fair_stale": 100})
            self.assertEqual(sum_hc["executionModel"], exec_model_fixture)
            hc_dir = tmp / "backtest" / "runs" / hc_rid
            self.assertTrue((hc_dir / "catalog-detail.json.gz").is_file())
            self.assertTrue((hc_dir / "catalog-fills.json.gz").is_file())

            # 5c. Fail-closed on rollup sum overflow, >64-char unknown key, >64 keys after rollup, bad/forbidden keys, and unsafe hedgeCapBound.
            untrusted_sentinel = "untrusted_secret_key_"
            bad_telemetry_cases = [
                (json.dumps({"arms": [{**base_arm, "refusedByReason": {f"one_sided_book:{tok1}": (1 << 53) - 1, f"one_sided_book:{tok2}": 1}}]}), "reason_sum_overflow"),
                (json.dumps({"arms": [{**base_arm, "refusedByReason": {"external_fair_stale:external_fair age_ms=5001 max_feed_age_ms=5000": (1 << 53) - 1, "external_fair_stale:external_fair age_ms=5002 max_feed_age_ms=5000": 1}}]}), "reason_sum_overflow"),
                (json.dumps({"arms": [{**base_arm, "refusedByReason": {untrusted_sentinel + "z" * 50: 1}}]}), "reason_key_len_exceeded"),
                (json.dumps({"arms": [{**base_arm, "refusedByReason": {f"r{i}": 1 for i in range(65)}}]}), "reason_keys_exceeded"),
                (json.dumps({"arms": [{**base_arm, "refusedByReason": {"quoted": -1}}]}), "reason_count_invalid"),
                (json.dumps({"arms": [{**base_arm, "refusedByReason": {"__proto__": 1}}]}), "reason_key_forbidden"),
                (json.dumps({"arms": [{**base_arm, "hedgeCapBound": 1 << 53}]}), "invalid_arm_optional_int"),
            ]
            for idx, (body, expected_reason) in enumerate(bad_telemetry_cases):
                rc_bad, st_bad, sum_bad, info_bad = run_catalog(
                    tmp,
                    f"77777777-aaaa-4aaa-8aaa-aaaaaaaaaaa{idx}",
                    write_custom_json_body=body,
                )
                self.assertEqual(rc_bad, 0, msg=st_bad)
                assert sum_bad is not None
                self.assertIsNone(sum_bad["catalogArms"], msg=f"case {idx} should fail closed")
                self.assertIn(f"[backtest] WARNING: catalogArms rejected ({expected_reason})", info_bad["stderr"], msg=f"case {idx}")
                self.assertNotIn(untrusted_sentinel, info_bad["stderr"], msg=f"case {idx} must not echo untrusted key")
                self.assertNotIn("__proto__", info_bad["stderr"], msg=f"case {idx} must not echo forbidden key")

            # 6. Failing catalog-replay.ts still stops sidecar and marks replay_failed.
            rc_fail, st_fail, sum_fail, info_fail = run_catalog(tmp, "77777777-4444-4444-8444-444444444444", fail_replay=True)
            self.assertEqual(rc_fail, 1)
            self.assertEqual(st_fail["errorCode"], "replay_failed")
            self.assertIsNone(sum_fail)
            assert_pid_dead(info_fail["sidecar_pid"])

    def test_default_replay_engine_is_catalog_and_legacy_fails_closed(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            fake_repo = tmp / "repo"
            (fake_repo / "scripts" / "quant").mkdir(parents=True)
            (fake_repo / "app").mkdir(parents=True)
            (fake_repo / "sidecars" / "paper-trader").mkdir(parents=True)
            shutil.copy2(RUNNER, fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
            (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
            (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
            (fake_repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
            (fake_repo / "scripts" / "quant" / "catalog_replay_meta.py").write_text("# stub\n")
            (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text("// stub\n")
            root = tmp / "backtest"
            cache = tmp / "cache"
            venv_bin = cache / "venv" / "bin"
            venv_bin.mkdir(parents=True)
            (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            node_cache = cache / "node"
            (node_cache / "node_modules" / ".bin").mkdir(parents=True)
            (node_cache / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "k",
                "POLY_TAPE_S3_READ_SECRET": "s",
            }
            # 1. Explicit legacy fails closed with invalid_request.
            leg_id = "88888888-1111-4111-8111-111111111110"
            leg_run = root / "runs" / leg_id
            leg_run.mkdir(parents=True, exist_ok=True)
            leg_req = leg_run / "request.json"
            leg_req.write_text(json.dumps({"runId": leg_id, "replayEngine": "legacy", "skipParity": True}))
            res_leg = subprocess.run([bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(leg_req)], env=env, capture_output=True, text=True)
            self.assertEqual(res_leg.returncode, 1)
            self.assertEqual(json.loads((leg_run / "status.json").read_text())["errorCode"], "invalid_request")
            # 2. Omitted replayEngine defaults to catalog.
            run_id = "88888888-1111-4111-8111-111111111111"
            cur_run = root / "runs" / run_id
            cur_run.mkdir(parents=True, exist_ok=True)
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id, "skipParity": True}))
            fake_uv = cur_run / "fake_uv.py"
            fake_uv.write_text(
                "import http.server, signal, sys\n"
                "port = int(sys.argv[sys.argv.index('--port') + 1])\n"
                "class H(http.server.BaseHTTPRequestHandler):\n"
                "    def do_GET(self):\n"
                "        self.send_response(200 if self.path == '/readyz' else 404); self.end_headers(); self.wfile.write(b'ok')\n"
                "    def log_message(self, *a): pass\n"
                "srv = http.server.ThreadingHTTPServer(('127.0.0.1', port), H)\n"
                "signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(0)))\n"
                "srv.serve_forever()\n"
            )
            fake_py = venv_bin / "python"
            fake_py.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                "if [ \"${1:-}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{fake_uv}' \"${{@:3}}\"; fi\n"
                "if [ \"${1:-}\" = \"-I\" ]; then shift; fi\n"
                "script=\"$1\"; shift\n"
                "case \"$script\" in\n"
                "  *sandbox_tape_sync.py) echo '{\"roots\":[{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}' ;;\n"
                "  *catalog_replay_meta.py)\n"
                "    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                "    printf '{\"startMs\":1,\"endMs\":2,\"markets\":[]}' > \"$out\" ;;\n"
                "  *sandbox_backtest_cache.py)\n"
                "    case \"$1\" in\n"
                "      parity-plan) echo '{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}' ;;\n"
                "      *) echo '{}' ;;\n"
                "    esac ;;\n"
                "  *) exit 0 ;;\n"
                "esac\n"
            )
            fake_py.chmod(0o755)
            fake_tsx = node_cache / "node_modules" / ".bin" / "tsx"
            fake_tsx.write_text("#!/usr/bin/env bash\necho 'summary R: ok'\n")
            fake_tsx.chmod(0o755)
            res = subprocess.run([bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(req_file)], env=env, capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, msg=res.stderr)
            summary = json.loads((cur_run / "summary.json").read_text())
            self.assertEqual(summary["replayEngine"], "catalog")
            self.assertEqual(summary["waves"], 1)
            self.assertEqual(summary["maxWaveBytes"], 0)
            self.assertIsNone(summary["convertPeakKb"])
            self.assertEqual(summary["captureCacheHits"], 0)
            self.assertEqual(summary["captureCacheMisses"], 0)
            self.assertEqual(summary["captureCacheBytes"], 0)
            self.assertIsInstance(summary["setupSeconds"], int)
            self.assertIsInstance(summary["replaySeconds"], int)
            self.assertGreaterEqual(summary["setupSeconds"], 0)
            self.assertGreaterEqual(summary["replaySeconds"], 0)
            self.assertLessEqual(summary["setupSeconds"] + summary["replaySeconds"], summary["durationSeconds"])

    def test_venv_installer_pins_catalog_server_deps_under_v2_sentinel(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        run_id = "99999999-1111-4111-8111-111111111111"
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            fake_repo = tmp / "repo"
            (fake_repo / "scripts" / "quant").mkdir(parents=True)
            (fake_repo / "app").mkdir(parents=True)
            shutil.copy2(RUNNER, fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
            (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
            (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')

            fake_bin = tmp / "bin"
            fake_bin.mkdir()
            pip_log = tmp / "pip-args.txt"
            fake_py3 = fake_bin / "python3"
            fake_py3.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                "if [ \"${1:-}\" = \"-m\" ] && [ \"${2:-}\" = \"venv\" ]; then\n"
                "  venv=\"$3\"\n"
                "  mkdir -p \"$venv/bin\"\n"
                "  cat > \"$venv/bin/pip\" <<'PIP'\n"
                "#!/usr/bin/env bash\n"
                f"printf '%s\\n' \"$@\" > '{pip_log}'\n"
                "PIP\n"
                "  chmod +x \"$venv/bin/pip\"\n"
                "  cat > \"$venv/bin/python\" <<'PY'\n"
                "#!/usr/bin/env bash\n"
                "exit 1\n"
                "PY\n"
                "  chmod +x \"$venv/bin/python\"\n"
                "  exit 0\n"
                "fi\n"
                "exit 0\n"
            )
            fake_py3.chmod(0o755)

            root = tmp / "backtest"
            cache = tmp / "cache"
            node_cache = cache / "node"
            (node_cache / "node_modules" / ".bin").mkdir(parents=True)
            (node_cache / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
            cur_run = root / "runs" / run_id
            cur_run.mkdir(parents=True, exist_ok=True)
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id, "skipParity": True}))

            env = {
                "PATH": f"{fake_bin}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "k",
                "POLY_TAPE_S3_READ_SECRET": "s",
            }
            subprocess.run(
                [bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(req_file)],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertTrue((cache / "venv" / ".deps-nautilus-1.231.0-v2").is_file())
            pip_args = pip_log.read_text().splitlines()
            for spec in (
                "nautilus_trader[polymarket]==1.231.0",
                "fastapi>=0.115,<0.116",
                "uvicorn[standard]>=0.32,<0.33",
                "pydantic>=2.9,<3",
                "httpx>=0.27,<1",
                "s3fs>=2024.6,<2027",
                "boto3>=1.34,<2",
            ):
                self.assertIn(spec, pip_args)

    def test_catalog_sharded_lpt_multi_pid_hwm_sum_and_rss_watchdog(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest("bash lacks mapfile")

        real_guard = Path(__file__).resolve().parent / "sandbox_patch_guard.py"
        plan_rel = "app/src/features/algorithms/market-maker/planner/plan.ts"
        valid_patch = (
            f"diff --git a/{plan_rel} b/{plan_rel}\n"
            f"--- a/{plan_rel}\n"
            f"+++ b/{plan_rel}\n"
            "@@ -1,1 +1,1 @@\n"
            "-export const VAL = 1;\n"
            "+export const VAL = 2;\n"
        )

        def run_sharded(
            tmp: Path,
            run_id: str,
            *,
            inject_vmrss_kb: int,
            sleep_s: float = 0.0,
            patch_text: str | None = None,
            spawn_grandchild: bool = False,
        ) -> tuple[int, dict, dict | None, dict]:
            fake_repo = tmp / f"repo-{run_id}"
            (fake_repo / "scripts" / "quant").mkdir(parents=True)
            (fake_repo / "sidecars" / "paper-trader").mkdir(parents=True)
            (fake_repo / "app" / "src" / "features" / "algorithms" / "market-maker" / "planner").mkdir(parents=True)
            (fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh").write_text(RUNNER.read_text())
            (fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh").chmod(0o755)
            for name in ("sandbox_tape_sync.py", "sandbox_backtest_cache.py", "catalog_replay_meta.py"):
                (fake_repo / "scripts" / "quant" / name).write_text("# stub\n")
            shutil.copy2(real_guard, fake_repo / "scripts" / "quant" / "sandbox_patch_guard.py")
            (fake_repo / plan_rel).write_text("export const VAL = 1;\n")
            (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text("// stub\n")
            (fake_repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
            (fake_repo / "package.json").write_text('{"dependencies":{"zod":"4.1.12","tsx":"4.20.6"}}\n')
            (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"4.1.12"},"devDependencies":{"tsx":"4.20.6"}}\n')
            if patch_text is not None:
                subprocess.run(["git", "-C", str(fake_repo), "init", "-q"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.email", "t@example.invalid"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.name", "Test"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "add", "-A"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "commit", "-q", "-m", "init"], check=True)

            root = tmp / f"bt-{run_id}"
            cache = tmp / f"cache-{run_id}"
            cur_run = root / "runs" / run_id
            cur_run.mkdir(parents=True, exist_ok=True)
            req_file = cur_run / "request.json"
            req_file.write_text(json.dumps({"runId": run_id, "replayEngine": "catalog", "skipParity": True}))
            if patch_text is not None:
                (cur_run / "candidate.patch").write_text(patch_text)
            venv_bin = cache / "venv" / "bin"
            venv_bin.mkdir(parents=True, exist_ok=True)
            (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            node_cache = cache / "node"
            (node_cache / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
            (node_cache / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")

            fake_proc_root = cur_run / "fake_proc"
            fake_proc_root.mkdir(parents=True)
            clean_proc = cur_run / "clean_proc"
            (clean_proc / "self").mkdir(parents=True)
            (clean_proc / "self" / "environ").write_bytes(b"PATH=/usr/bin\x00")
            pids_file = cur_run / "sidecar-pids.log"
            conds_log = cur_run / "shard-conds.log"
            trace_file = cur_run / "trace.log"
            grandchild_file = cur_run / "grandchild.pid"

            c1 = "0x" + "1" * 64
            c2 = "0x" + "2" * 64
            meta_json = json.dumps({
                "startMs": 1000,
                "endMs": 61000,
                "eventBytes": {"ev-a": 1000, "ev-b": 900},
                "markets": [
                    {"conditionId": c1, "eventSlug": "ev-a", "marketSlug": "ev-a", "bytes": 1000},
                    {"conditionId": c2, "eventSlug": "ev-b", "marketSlug": "ev-b", "bytes": 900},
                ],
            })
            fake_py = venv_bin / "python"
            fake_py.write_text(
                "#!/usr/bin/env python3\n"
                "import http.server, json, os, signal, sys, threading\n"
                "from pathlib import Path\n"
                "args = sys.argv[1:]\n"
                "if args and args[0] == '-I': args = args[1:]\n"
                "if args and args[0] == '-c':\n"
                "    print('1.231.0')\n"
                "    sys.exit(0)\n"
                "if args and 'sandbox_tape_sync.py' in args[0]:\n"
                "    print(json.dumps({'roots':[{'root':'preview/b1','bootId':'b1','path':'/t/b1','manifestDigest':'d1','objects':1,'bytes':10,'newest':'2026-12-24T00:00:00Z'}],'selectedBytes':10,'selectedObjects':1,'reusedObjects':0,'downloadedObjects':0,'evictedRoots':0,'cacheBytes':10}))\n"
                "    sys.exit(0)\n"
                "if args and 'sandbox_backtest_cache.py' in args[0]:\n"
                "    print(json.dumps({'status':'skipped','cacheHits':0,'bootsChecked':0,'bootsToRun':[]}))\n"
                "    sys.exit(0)\n"
                "if args and 'sandbox_patch_guard.py' in args[0]:\n"
                "    if 'check-isolation' in args:\n"
                f"        args = args + ['--proc-root', {str(clean_proc)!r}]\n"
                "    import runpy; sys.argv = args; runpy.run_path(args[0], run_name='__main__'); sys.exit(0)\n"
                "if args and 'catalog_replay_meta.py' in args[0]:\n"
                "    out = Path(args[args.index('--out') + 1])\n"
                f"    out.write_text({meta_json!r})\n"
                "    sys.exit(0)\n"
                "if args[:3] == ['-m', 'uvicorn', 'server:app']:\n"
                "    port = int(args[args.index('--port') + 1])\n"
                f"    with open({str(pids_file)!r}, 'a') as f: f.write(f'{{os.getpid()}}\\n')\n"
                f"    with open({str(conds_log)!r}, 'a') as f: f.write(os.environ.get('PAPER_CATALOG_CONDITIONS_FILE','') + '\\n')\n"
                f"    hwm = 256000 if os.environ.get('PAPER_CATALOG_CONDITIONS_FILE','').endswith('-0.json') else 384000\n"
                f"    sp = Path({str(fake_proc_root)!r}) / str(os.getpid()) / 'status'\n"
                "    sp.parent.mkdir(parents=True, exist_ok=True)\n"
                f"    sp.write_text(f'Name:\\tuvicorn\\nVmHWM:\\t  {{hwm}} kB\\nVmRSS:\\t  {400_000 if spawn_grandchild else inject_vmrss_kb} kB\\n')\n"
                "    class H(http.server.BaseHTTPRequestHandler):\n"
                "        def do_GET(self):\n"
                "            self.send_response(200); self.end_headers(); self.wfile.write(b'{\"ok\":true}')\n"
                "        def log_message(self, *a): pass\n"
                "    srv = http.server.HTTPServer(('127.0.0.1', port), H)\n"
                "    signal.signal(signal.SIGTERM, lambda *_: (threading.Thread(target=srv.shutdown).start()))\n"
                "    srv.serve_forever()\n"
                "    sys.exit(0)\n"
                "sys.exit(0)\n"
            )
            fake_py.chmod(0o755)

            gc_block = (
                f"bash -c 'sleep 30 & echo $! > \"{grandchild_file}\"; wait' &\n"
                f"while [ ! -s \"{grandchild_file}\" ]; do sleep 0.02; done\n"
                f"for sp in $(cat \"{pids_file}\"); do\n"
                f"  sed -i.bak 's/VmRSS:.*/VmRSS:\\t  {inject_vmrss_kb} kB/' \"{fake_proc_root}/$sp/status\" 2>/dev/null || true\n"
                "done\n"
                "wait\n"
                if spawn_grandchild
                else (f"if [ '{sleep_s}' != '0.0' ]; then sleep {sleep_s}; fi\n")
            )
            fake_tsx = node_cache / "node_modules" / ".bin" / "tsx"
            fake_tsx.write_text(
                "#!/usr/bin/env bash\n"
                f"echo \"$*\" >> '{trace_file}'\n"
                "prev=''\n"
                "jout=''\n"
                "sfiles=''\n"
                "for a in \"$@\"; do\n"
                "  if [ \"$prev\" = '--json-out' ]; then jout=\"$a\"; fi\n"
                "  if [ \"$prev\" = '--shard-conditions-files' ]; then sfiles=\"$a\"; fi\n"
                "  prev=\"$a\"\n"
                "done\n"
                "if [ -n \"$sfiles\" ]; then\n"
                "  IFS=, read -r -a arr <<< \"$sfiles\"\n"
                "  for f in \"${arr[@]}\"; do test -r \"$f\" && cat \"$f\" >> '" + str(trace_file) + "'; done\n"
                "fi\n"
                + gc_block
                + "if [ -n \"$jout\" ]; then\n"
                "  printf '{\"arms\":[{\"spec\":\"R\",\"hash\":\"h0\",\"fillsCount\":0,\"marketsWithFills\":0,\"settledMarkets\":0,\"totalMarkets\":2,\"unsettledMarkets\":2}]}' > \"$jout\"\n"
                "fi\n"
                "echo 'catalog health: bootChanges 0, tapeGaps 0, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 4, bookResets 2, stateLostEvents 0, accountFaults 0, placeRefused 0 {}'\n"
            )
            fake_tsx.chmod(0o755)

            env = {
                **os.environ,
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "BACKTEST_PROC_ROOT": str(fake_proc_root),
                "BACKTEST_CATALOG_WORKERS": "2",
                "BACKTEST_RSS_POLL_SECONDS": "0",
                "BACKTEST_CGROUP_MEMORY_MAX_FILE": str(cur_run / "no-cgroup-v2"),
                "BACKTEST_CGROUP_MEMORY_V1_FILE": str(cur_run / "no-cgroup-v1"),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "k",
                "POLY_TAPE_S3_READ_SECRET": "s",
            }
            res = subprocess.run(
                [bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(req_file)],
                env=env,
                capture_output=True,
                text=True,
            )
            status = json.loads((cur_run / "status.json").read_text())
            summary = json.loads((cur_run / "summary.json").read_text()) if (cur_run / "summary.json").exists() else None
            pids = [int(line) for line in pids_file.read_text().splitlines() if line.strip()] if pids_file.exists() else []
            gc_pid = int(grandchild_file.read_text().strip()) if grandchild_file.exists() and grandchild_file.read_text().strip().isdigit() else None
            return res.returncode, status, summary, {
                "pids": pids,
                "gc_pid": gc_pid,
                "trace": trace_file.read_text() if trace_file.exists() else "",
                "conds_log": conds_log.read_text() if conds_log.exists() else "",
                "stderr": res.stderr,
            }

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            # 1. Normal 2-shard run with candidate patch active: sums VmHWM across both shards, passes --sidecar-urls/--shard-conditions-files, cleans up both PIDs.
            rc_ok, st_ok, sum_ok, info_ok = run_sharded(
                tmp,
                "88888888-1111-4111-8111-111111111111",
                inject_vmrss_kb=400_000,
                patch_text=valid_patch,
            )
            self.assertEqual(rc_ok, 0, msg=f"{st_ok} {info_ok['stderr']}")
            assert sum_ok is not None
            self.assertEqual(len(info_ok["pids"]), 2)
            self.assertEqual(sum_ok["sidecarPeakKb"], 640000)
            self.assertEqual(sum_ok["patchedFiles"], [plan_rel])
            self.assertIn("--sidecar-urls http://127.0.0.1:", info_ok["trace"])
            self.assertIn("--shard-conditions-files ", info_ok["trace"])
            self.assertIn('"schemaVersion": 1', info_ok["trace"])
            for spid in info_ok["pids"]:
                with self.assertRaises(ProcessLookupError):
                    os.kill(spid, 0)

            # 2. Verify catalog replayPeakKb sums sidecarPeakKb + clientPeakKb.
            script_text = RUNNER.read_text()
            start = script_text.index('if [[ "$CLIENT_PEAK_KB" =~ ^[0-9]+$ ]]')
            end = script_text.index('PARITY_PEAK_KB=', start)
            snippet = script_text[start:end]
            sum_out = subprocess.check_output(
                [bash_bin, "-c", f"REPLAY_ENGINE=catalog; CLIENT_PEAK_KB=120000; SIDECAR_PEAK_KB=640000;\n{snippet}\necho $REPLAY_PEAK_KB"],
                text=True,
            ).strip()
            self.assertEqual(sum_out, "760000")

            # 3. Watchdog triggers when sum(VmRSS) exceeds 3328 MiB and kills BOTH shards AND a grandchild process (CANDIDATE_ACTIVE=0).
            # Sidecars start at safe VmRSS=400_000 kB; fake_tsx raises VmRSS to 2_000_000 kB only AFTER grandchild.pid exists.
            rc_oom, st_oom, sum_oom, info_oom = run_sharded(
                tmp,
                "88888888-2222-4222-8222-222222222222",
                inject_vmrss_kb=2_000_000,
                spawn_grandchild=True,
            )
            self.assertNotEqual(rc_oom, 0)
            self.assertEqual(st_oom["errorCode"], "memory_budget_exceeded")
            self.assertIsNone(sum_oom)
            self.assertEqual(len(info_oom["pids"]), 2)
            for spid in info_oom["pids"]:
                with self.assertRaises(ProcessLookupError):
                    os.kill(spid, 0)
            self.assertIsNotNone(info_oom["gc_pid"])
            assert info_oom["gc_pid"] is not None
            with self.assertRaises(ProcessLookupError):
                os.kill(info_oom["gc_pid"], 0)

    def _build_node_cache_fixture(self, tmp: Path) -> Path:
        repo_root = Path(__file__).resolve().parents[2]
        roots = [repo_root, Path.cwd().resolve()]
        if len(repo_root.parents) >= 3:
            roots.append(repo_root.parents[2])
        try:
            common = subprocess.check_output(
                ["git", "-C", str(repo_root), "rev-parse", "--git-common-dir"],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            common_root = Path(common).resolve().parent
            if common_root not in roots:
                roots.append(common_root)
        except Exception:
            pass
        tsx_src = None
        zod_src = None
        for r in roots:
            cand_tsx = r / "node_modules" / "tsx"
            cand_zod = r / "app" / "node_modules" / "zod"
            if tsx_src is None and cand_tsx.exists():
                tsx_src = cand_tsx.resolve()
            if zod_src is None and cand_zod.exists():
                zod_src = cand_zod.resolve()
        if tsx_src is None or zod_src is None or shutil.which("node") is None:
            self.skipTest("node, tsx, or zod unavailable for sandbox_bundle_candidate.mjs test")
        nc = tmp / "node-cache"
        (nc / "node_modules").mkdir(parents=True, exist_ok=True)
        (nc / "package.json").write_text('{"name":"test-cache","private":true}\n')
        (nc / "node_modules" / "tsx").symlink_to(tsx_src)
        (nc / "node_modules" / "zod").symlink_to(zod_src)
        return nc

    def test_sandbox_bundle_candidate_boundaries_and_permission_runtime(self) -> None:
        node_bin = shutil.which("node")
        if node_bin is None:
            self.skipTest("node unavailable")
        try:
            real_node = subprocess.check_output(
                [node_bin, "-p", "process.execPath"],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if real_node and os.path.isfile(real_node) and os.access(real_node, os.X_OK):
                node_bin = real_node
        except Exception:
            pass
        bundler = Path(__file__).resolve().parent / "sandbox_bundle_candidate.mjs"
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            node_cache = self._build_node_cache_fixture(tmp)

            def make_repo(name: str, plan_code: str, *, extra_files: dict[str, str] | None = None, symlink_plan: bool = False) -> Path:
                repo = tmp / name
                plan_path = repo / "app" / "src" / "features" / "algorithms" / "market-maker" / "planner" / "plan.ts"
                plan_path.parent.mkdir(parents=True)
                (repo / "scripts" / "quant").mkdir(parents=True)
                (repo / "app" / "src" / "features" / "algorithms" / "contract.ts").write_text(
                    "export const CONTRACT_OK = true;\n"
                )
                (repo / "scripts" / "quant" / "helper-secret.ts").write_text(
                    'export const SECRET_FN = () => "nope";\n'
                )
                (repo / "datasets" / "manifests").mkdir(parents=True)
                (repo / "datasets" / "manifests" / "lockbox.json").write_text('{"secret":"lockbox"}\n')
                (repo / "scripts" / "quant" / "catalog-replay.ts").write_text(
                    'import { z } from "zod";\n'
                    'import { PLAN_VAL } from "../../app/src/features/algorithms/market-maker/planner/plan";\n'
                    'const schema = z.number();\n'
                    'console.log(JSON.stringify({ ok: true, val: schema.parse(PLAN_VAL) }));\n'
                )
                if symlink_plan:
                    outside = tmp / f"{name}-outside.ts"
                    outside.write_text("export const PLAN_VAL = 9;\n")
                    plan_path.symlink_to(outside)
                else:
                    plan_path.write_text(plan_code)
                for rel, content in (extra_files or {}).items():
                    dst = repo / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    dst.write_text(content)
                return repo

            def run_bundle(repo: Path, out_name: str) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    [
                        node_bin,
                        str(bundler),
                        "--repo", str(repo),
                        "--node-cache", str(node_cache),
                        "--entry", "scripts/quant/catalog-replay.ts",
                        "--out", str(tmp / out_name),
                    ],
                    capture_output=True,
                    text=True,
                )

            # 1. Valid bundle (with contract.ts + zod + node:crypto + malicious tsconfig.json ignored).
            valid_repo = make_repo(
                "valid",
                'import { createHash } from "node:crypto";\n'
                'import { CONTRACT_OK } from "../../contract";\n'
                'export const PLAN_VAL = CONTRACT_OK && createHash("sha256").update("a").digest("hex").length === 64 ? 42 : 0;\n',
                extra_files={
                    "app/src/features/algorithms/market-maker/tsconfig.json": '{"compilerOptions":{"paths":{"../../contract":["../../../../../../etc/hosts"]}}}\n'
                },
            )
            ok_res = run_bundle(valid_repo, "valid.mjs")
            self.assertEqual(ok_res.returncode, 0, msg=ok_res.stderr)
            bundle_path = tmp / "valid.mjs"
            run_out = subprocess.check_output(
                [node_bin, "--permission", f"--allow-fs-read={bundle_path.resolve().parent}", str(bundle_path.resolve())],
                text=True,
            ).strip()
            self.assertEqual(json.loads(run_out), {"ok": True, "val": 42})

            # 2. Disallowed builtin, cross-boundary imports, specifiers, and symlinks all exit 10.
            bad_cases = [
                ("mm_fs", 'import fs from "node:fs"; export const PLAN_VAL = fs ? 1 : 0;\n', False),
                ("mm_vm", 'import vm from "node:vm"; export const PLAN_VAL = vm ? 1 : 0;\n', False),
                ("mm_module", 'import m from "node:module"; export const PLAN_VAL = m ? 1 : 0;\n', False),
                ("mm_wasi", 'import w from "node:wasi"; export const PLAN_VAL = w ? 1 : 0;\n', False),
                ("mm_scripts", 'import { SECRET_FN } from "../../../../../../scripts/quant/helper-secret"; export const PLAN_VAL = SECRET_FN().length;\n', False),
                ("mm_json", 'import j from "../../../../../../datasets/manifests/lockbox.json"; export const PLAN_VAL = j ? 1 : 0;\n', False),
                ("mm_escape_missing", 'import x from "../../../../../../../../etc/does-not-exist-poly-test"; export const PLAN_VAL = x ? 1 : 0;\n', False),
                ("mm_query", 'import { CONTRACT_OK } from "../../contract?bust=1"; export const PLAN_VAL = CONTRACT_OK ? 1 : 0;\n', False),
                ("mm_hash", 'import x from "#internal"; export const PLAN_VAL = x ? 1 : 0;\n', False),
                ("mm_data", 'import x from "data:text/javascript,export default 1"; export const PLAN_VAL = x;\n', False),
                ("mm_symlink", "", True),
            ]
            for label, code, is_sym in bad_cases:
                bad_repo = make_repo(label, code, symlink_plan=is_sym)
                res = run_bundle(bad_repo, f"{label}.mjs")
                self.assertEqual(res.returncode, 10, msg=f"{label}: rc={res.returncode} stderr={res.stderr}")
                err_obj = json.loads(res.stderr.strip())
                self.assertEqual(err_obj["errorCode"], "patch_outside_allowlist", msg=label)

            # 3. Runtime getBuiltinModule bypass attempt fails with ERR_ACCESS_DENIED under --permission.
            secret_file = tmp / "secret.env"
            secret_file.write_text("TOPSECRET=123\n")
            hostile_repo = make_repo(
                "hostile",
                f'const _s = process.getBuiltinModule("node:fs").readFileSync({str(secret_file)!r}, "utf8");\n'
                'export const PLAN_VAL = _s.length;\n',
            )
            h_bundle = run_bundle(hostile_repo, "hostile.mjs")
            self.assertEqual(h_bundle.returncode, 0, msg=h_bundle.stderr)
            h_run = subprocess.run(
                [node_bin, "--permission", f"--allow-fs-read={(tmp / 'hostile.mjs').resolve().parent}", str((tmp / "hostile.mjs").resolve())],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(h_run.returncode, 0)
            self.assertIn("ERR_ACCESS_DENIED", h_run.stderr)
            self.assertNotIn("TOPSECRET", h_run.stdout + h_run.stderr)

    def test_sandbox_bundle_candidate_live_repo_and_market_classifier_boundaries(self) -> None:
        node_bin = shutil.which("node")
        if node_bin is None:
            self.skipTest("node unavailable")
        try:
            real_node = subprocess.check_output(
                [node_bin, "-p", "process.execPath"],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if real_node and os.path.isfile(real_node) and os.access(real_node, os.X_OK):
                node_bin = real_node
        except Exception:
            pass
        bundler = Path(__file__).resolve().parent / "sandbox_bundle_candidate.mjs"
        repo_root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            node_cache = self._build_node_cache_fixture(tmp)

            def run_bundle(repo: Path, out_name: str) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    [
                        node_bin,
                        str(bundler),
                        "--repo", str(repo),
                        "--node-cache", str(node_cache),
                        "--entry", "scripts/quant/catalog-replay.ts",
                        "--out", str(tmp / out_name),
                    ],
                    capture_output=True,
                    text=True,
                )

            # (a) Live repo bundles cleanly with rewards-ranker/v6 -> ../market-classifier.
            live_res = run_bundle(repo_root, "live.mjs")
            self.assertEqual(live_res.returncode, 0, msg=live_res.stderr)
            live_meta = json.loads(live_res.stdout.strip())
            self.assertTrue(live_meta["ok"])
            live_bundle = (tmp / "live.mjs").read_text(encoding="utf-8")
            self.assertIn("rewards-ranker/v6", live_bundle)

            # (b) Temp fake_repo: valid rewards-ranker -> market-classifier succeeds; escapes fail closed.
            def make_mc_repo(name: str, helper_code: str) -> Path:
                fake_repo = tmp / name
                rr_dir = fake_repo / "app" / "src" / "features" / "algorithms" / "selectors" / "rewards-ranker"
                mc_dir = fake_repo / "app" / "src" / "features" / "algorithms" / "selectors" / "market-classifier"
                (fake_repo / "scripts" / "quant").mkdir(parents=True)
                rr_dir.mkdir(parents=True)
                mc_dir.mkdir(parents=True)
                (fake_repo / "app" / "src" / "features" / "algorithms" / "contract.ts").write_text(
                    "export const CONTRACT_OK = true;\n"
                )
                (rr_dir / "other.ts").write_text("export const RR_OTHER = 1;\n")
                (rr_dir / "v6-check.ts").write_text(
                    'import { MC_VAL } from "../market-classifier";\n'
                    "export const CHECK_VAL = MC_VAL;\n"
                )
                (mc_dir / "index.ts").write_text('export { MC_VAL } from "./helper";\n')
                (mc_dir / "helper.ts").write_text(helper_code)
                (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text(
                    'import { CHECK_VAL } from "../../app/src/features/algorithms/selectors/rewards-ranker/v6-check";\n'
                    "console.log(JSON.stringify({ ok: true, val: CHECK_VAL }));\n"
                )
                return fake_repo

            ok_mc = run_bundle(make_mc_repo("mc_valid", "export const MC_VAL = 7;\n"), "mc_valid.mjs")
            self.assertEqual(ok_mc.returncode, 0, msg=ok_mc.stderr)

            bad_mc_cases = [
                (
                    "mc_contract",
                    'import { CONTRACT_OK } from "../../contract";\nexport const MC_VAL = CONTRACT_OK ? 1 : 0;\n',
                    "market-classifier import escapes allowlist",
                ),
                (
                    "mc_rewards_ranker",
                    'import { RR_OTHER } from "../rewards-ranker/other";\nexport const MC_VAL = RR_OTHER;\n',
                    "market-classifier import escapes allowlist",
                ),
                (
                    "mc_zod",
                    'import { z } from "zod";\nexport const MC_VAL = z.number().parse(1);\n',
                    "market-classifier disallowed zod import",
                ),
                (
                    "mc_fs",
                    'import fs from "node:fs";\nexport const MC_VAL = fs ? 1 : 0;\n',
                    "market-classifier disallowed builtin import",
                ),
            ]
            for label, code, expected_msg in bad_mc_cases:
                res = run_bundle(make_mc_repo(label, code), f"{label}.mjs")
                self.assertEqual(res.returncode, 10, msg=f"{label}: rc={res.returncode} stderr={res.stderr}")
                err_obj = json.loads(res.stderr.strip())
                self.assertEqual(err_obj["errorCode"], "patch_outside_allowlist", msg=label)
                self.assertIn(expected_msg, err_obj["message"], msg=label)

            # (c) Live bundle includes metar-lock and metar-weather-ranker; escapes from either fail closed.
            self.assertIn("metar-weather-ranker/v1", live_bundle)

            def make_ml_repo(name: str, ml_code: str, mwr_code: str) -> Path:
                fake_repo = tmp / name
                ml_dir = fake_repo / "app" / "src" / "features" / "algorithms" / "metar-lock"
                mwr_dir = fake_repo / "app" / "src" / "features" / "algorithms" / "selectors" / "metar-weather-ranker"
                rm_dir = fake_repo / "app" / "src" / "features" / "algorithms" / "rewards-maker"
                (fake_repo / "scripts" / "quant").mkdir(parents=True)
                ml_dir.mkdir(parents=True)
                mwr_dir.mkdir(parents=True)
                rm_dir.mkdir(parents=True)
                (fake_repo / "app" / "src" / "features" / "algorithms" / "contract.ts").write_text(
                    "export const CONTRACT_OK = true;\n"
                )
                (rm_dir / "other.ts").write_text("export const RM_OTHER = 1;\n")
                (ml_dir / "plan.ts").write_text(ml_code)
                (mwr_dir / "rank.ts").write_text(mwr_code)
                (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text(
                    'import { ML_VAL } from "../../app/src/features/algorithms/metar-lock/plan";\n'
                    'import { MWR_VAL } from "../../app/src/features/algorithms/selectors/metar-weather-ranker/rank";\n'
                    "console.log(JSON.stringify({ ok: true, ml: ML_VAL, mwr: MWR_VAL }));\n"
                )
                return fake_repo

            ok_ml = run_bundle(
                make_ml_repo(
                    "ml_valid",
                    'import { z } from "zod";\nexport const ML_VAL = z.number().parse(1);\n',
                    "export const MWR_VAL = 2;\n",
                ),
                "ml_valid.mjs",
            )
            self.assertEqual(ok_ml.returncode, 0, msg=ok_ml.stderr)

            bad_ml_cases = [
                (
                    "ml_cross_family",
                    'import { RM_OTHER } from "../rewards-maker/other";\nexport const ML_VAL = RM_OTHER;\n',
                    "export const MWR_VAL = 2;\n",
                    "metar-lock import escapes allowlist",
                ),
                (
                    "ml_builtin",
                    'import fs from "node:fs";\nexport const ML_VAL = fs ? 1 : 0;\n',
                    "export const MWR_VAL = 2;\n",
                    "metar-lock disallowed builtin import",
                ),
                (
                    "mwr_zod",
                    "export const ML_VAL = 1;\n",
                    'import { z } from "zod";\nexport const MWR_VAL = z.number().parse(2);\n',
                    "metar-weather-ranker disallowed zod import",
                ),
                (
                    "mwr_builtin",
                    "export const ML_VAL = 1;\n",
                    'import crypto from "node:crypto";\nexport const MWR_VAL = crypto ? 2 : 0;\n',
                    "metar-weather-ranker disallowed builtin import",
                ),
                (
                    "mwr_escape",
                    "export const ML_VAL = 1;\n",
                    'import { CONTRACT_OK } from "../../contract";\nexport const MWR_VAL = CONTRACT_OK ? 2 : 0;\n',
                    "metar-weather-ranker import escapes allowlist",
                ),
            ]
            for label, ml_code, mwr_code, expected_msg in bad_ml_cases:
                res = run_bundle(make_ml_repo(label, ml_code, mwr_code), f"{label}.mjs")
                self.assertEqual(res.returncode, 10, msg=f"{label}: rc={res.returncode} stderr={res.stderr}")
                err_obj = json.loads(res.stderr.strip())
                self.assertEqual(err_obj["errorCode"], "patch_outside_allowlist", msg=label)
                self.assertIn(expected_msg, err_obj["message"], msg=label)

    def test_candidate_patch_node_permission_e2e_catalog_and_legacy(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")
        node_bin = shutil.which("node")
        if node_bin is None:
            self.skipTest("node unavailable")
        try:
            real_node = subprocess.check_output(
                [node_bin, "-p", "process.execPath"],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if real_node and os.path.isfile(real_node) and os.access(real_node, os.X_OK):
                node_bin = real_node
        except Exception:
            pass
        real_guard = Path(__file__).resolve().parent / "sandbox_patch_guard.py"
        real_bundler = Path(__file__).resolve().parent / "sandbox_bundle_candidate.mjs"
        plan_rel = "app/src/features/algorithms/market-maker/planner/plan.ts"

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            node_cache = self._build_node_cache_fixture(tmp)

            def run_e2e(run_id: str, engine: str, plan_patch_new: str, *, expect_ok: bool = True) -> tuple[int, dict, dict | None, str]:
                fake_repo = tmp / f"repo-{run_id}"
                (fake_repo / "scripts" / "quant").mkdir(parents=True)
                (fake_repo / "app" / "src" / "features" / "algorithms" / "market-maker" / "planner").mkdir(parents=True)
                (fake_repo / "sidecars" / "paper-trader").mkdir(parents=True)
                shutil.copy2(RUNNER, fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
                shutil.copy2(real_guard, fake_repo / "scripts" / "quant" / "sandbox_patch_guard.py")
                shutil.copy2(real_bundler, fake_repo / "scripts" / "quant" / "sandbox_bundle_candidate.mjs")
                (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
                (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
                (fake_repo / "app" / "src" / "features" / "algorithms" / "contract.ts").write_text("export const C = 1;\n")
                (fake_repo / plan_rel).write_text("export const VAL = 1;\n")
                (fake_repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
                (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text(
                    'import { readFileSync, renameSync, writeFileSync } from "node:fs";\n'
                    'import path from "node:path";\n'
                    'import { z } from "zod";\n'
                    'import { VAL } from "../../app/src/features/algorithms/market-maker/planner/plan";\n'
                    'const args = process.argv.slice(2);\n'
                    'const metaPath = args[args.indexOf("--meta") + 1];\n'
                    'const outPath = args[args.indexOf("--json-out") + 1];\n'
                    'const meta = JSON.parse(readFileSync(metaPath, "utf8"));\n'
                    'const parsed = z.number().parse(VAL);\n'
                    'const tmp = outPath + ".tmp";\n'
                    'writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, arms: [{ spec: "R0", hash: "a".repeat(64), fillsCount: parsed, marketsWithFills: 1, settledMarkets: 1, totalMarkets: meta.markets.length, settledNetUsdc: 1.5, unsettledMarkets: 0, markout60sMeanCents: null, markout300sMeanCents: null, feesUsdc: 0, makerRebateUsdc: 0 }] }));\n'
                    'renameSync(tmp, outPath);\n'
                    'console.log(`summary R0: val=${parsed} meta=${path.basename(metaPath)}`);\n'
                )
                (fake_repo / "scripts" / "quant" / "planner-replay.ts").write_text(
                    'import { execFileSync } from "node:child_process";\n'
                    'import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";\n'
                    'import path from "node:path";\n'
                    'import { z } from "zod";\n'
                    'import { VAL } from "../../app/src/features/algorithms/market-maker/planner/plan";\n'
                    'const args = process.argv.slice(2);\n'
                    'const capDir = args[args.indexOf("--capture") + 1];\n'
                    'const hasSave = args.includes("--save-runs");\n'
                    'const savePath = hasSave ? args[args.indexOf("--save-runs") + 1] : null;\n'
                    'let gitState = "ok";\n'
                    'try { execFileSync("git", ["status"]); } catch { gitState = "blocked"; }\n'
                    'const capBody = readFileSync(path.join(capDir, "cap.jsonl"), "utf8");\n'
                    'rmSync(path.join(capDir, "cap.jsonl"));\n'
                    'if (savePath) { const t = savePath + ".tmp"; writeFileSync(t, JSON.stringify({ val: VAL })); renameSync(t, savePath); }\n'
                    'const parsed = z.number().parse(VAL);\n'
                    'console.log(`summary R0: val=${parsed} git=${gitState} cap=${capBody.trim()}`);\n'
                )
                subprocess.run(["git", "-C", str(fake_repo), "init", "-q"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.email", "t@example.invalid"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.name", "Test"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "add", "-A"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "commit", "-q", "-m", "init"], check=True)

                root = tmp / f"bt-{run_id}"
                cache = tmp / f"cache-{run_id}"
                cur_run = root / "runs" / run_id
                cur_run.mkdir(parents=True, exist_ok=True)
                req_file = cur_run / "request.json"
                req_file.write_text(json.dumps({
                    "runId": run_id,
                    "skipParity": True,
                    "replayEngine": engine,
                    "config": "RN1_V2",
                }))
                patch_text = (
                    f"diff --git a/{plan_rel} b/{plan_rel}\n"
                    f"--- a/{plan_rel}\n"
                    f"+++ b/{plan_rel}\n"
                    "@@ -1,1 +1,1 @@\n"
                    "-export const VAL = 1;\n"
                    f"+{plan_patch_new}\n"
                )
                (cur_run / "candidate.patch").write_text(patch_text)

                venv_bin = cache / "venv" / "bin"
                venv_bin.mkdir(parents=True, exist_ok=True)
                (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
                nc_link = cache / "node"
                nc_link.symlink_to(node_cache)
                (cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")

                # Simulate live UID 10001 sandbox: clean self with GIT_CONFIG_VALUE_0 containing $GH_TOKEN + dirty sibling /proc/42/environ.
                dirty_proc = tmp / f"proc-{run_id}"
                (dirty_proc / "self").mkdir(parents=True, exist_ok=True)
                (dirty_proc / "self" / "environ").write_bytes(
                    b'PATH=/usr/bin\x00GIT_CONFIG_VALUE_0=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f\x00'
                )
                (dirty_proc / "42").mkdir(parents=True, exist_ok=True)
                (dirty_proc / "42" / "environ").write_bytes(
                    b"PATH=/usr/bin\x00POLY_TAPE_S3_READ_SECRET=TOP_SECRET_S3\x00"
                )

                fake_py = venv_bin / "python"
                fake_py.write_text(
                    "#!/usr/bin/env python3\n"
                    "import http.server, json, os, runpy, signal, sys, threading\n"
                    "from pathlib import Path\n"
                    "args = sys.argv[1:]\n"
                    "if args and args[0] == '-I': args = args[1:]\n"
                    "if args and args[0] == '-c':\n"
                    "    if 'importlib.metadata' in args[1]: print('1.231.0'); sys.exit(0)\n"
                    "    sys.argv = ['-c'] + args[2:]\n"
                    "    exec(compile(args[1], '<c>', 'exec'), {'__name__': '__main__'}, {})\n"
                    "    sys.exit(0)\n"
                    "if args and 'sandbox_patch_guard.py' in args[0]:\n"
                    "    if 'check-isolation' in args:\n"
                    f"        args = args + ['--proc-root', {str(dirty_proc)!r}]\n"
                    "    sys.argv = args; runpy.run_path(args[0], run_name='__main__'); sys.exit(0)\n"
                    "if args and 'sandbox_tape_sync.py' in args[0]:\n"
                    "    print(json.dumps({'roots':[{'root':'preview/b1','bootId':'b1','path':'/t/b1','manifestDigest':'d1','objects':1,'bytes':10,'newest':'2026-12-24T00:00:00Z'}],'selectedBytes':10,'selectedObjects':1,'reusedObjects':0,'downloadedObjects':0,'evictedRoots':0,'cacheBytes':10}))\n"
                    "    sys.exit(0)\n"
                    "if args and 'sandbox_backtest_cache.py' in args[0]:\n"
                    "    cmd = args[1]\n"
                    "    if cmd == 'parity-plan': print(json.dumps({'status':'skipped_requested','bootsToRun':[],'cacheHits':0,'bootsChecked':1}))\n"
                    "    elif cmd == 'capture-lookup': print(json.dumps({'hit':True,'bootId':'b1','dir':'/c','files':[{'name':'cap.jsonl.gz','rawBytes':10,'gzBytes':5}]}))\n"
                    "    elif cmd == 'capture-evict': print(json.dumps({'cacheBytes':10}))\n"
                    "    elif cmd == 'replay-plan': print(json.dumps({'waves':[[{'bootId':'b1','src':'/c/cap.jsonl.gz','outName':'cap.jsonl','rawBytes':10}]]}))\n"
                    "    elif cmd == 'materialize-wave':\n"
                    "        out_dir = Path(args[args.index('--out-dir') + 1])\n"
                    "        (out_dir / 'cap.jsonl').write_text('hello-wave\\n')\n"
                    "        print(json.dumps({'rawBytes':10,'files':1}))\n"
                    "    else: print('{}')\n"
                    "    sys.exit(0)\n"
                    "if args and 'catalog_replay_meta.py' in args[0]:\n"
                    "    Path(args[args.index('--out') + 1]).write_text(json.dumps({'startMs':1,'endMs':2,'markets':[{'conditionId':'0x'+'1'*64,'eventSlug':'ev-1','bytes':10}]}))\n"
                    "    sys.exit(0)\n"
                    "if args[:3] == ['-m', 'uvicorn', 'server:app']:\n"
                    "    port = int(args[args.index('--port') + 1])\n"
                    "    class H(http.server.BaseHTTPRequestHandler):\n"
                    "        def do_GET(self): self.send_response(200); self.end_headers(); self.wfile.write(b'{\"ok\":true}')\n"
                    "        def log_message(self, *a): pass\n"
                    "    srv = http.server.HTTPServer(('127.0.0.1', port), H)\n"
                    "    signal.signal(signal.SIGTERM, lambda *_: (threading.Thread(target=srv.shutdown).start()))\n"
                    "    srv.serve_forever()\n"
                    "    sys.exit(0)\n"
                    "sys.exit(0)\n"
                )
                fake_py.chmod(0o755)

                env = {
                    "PATH": f"{Path(node_bin).parent}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                    "BACKTEST_ROOT": str(root),
                    "BACKTEST_CACHE_DIR": str(cache),
                    "BACKTEST_SKIP_GAMMA_REFRESH": "1",
                    "BACKTEST_CATALOG_WORKERS": "1",
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                    "POLY_TAPE_S3_READ_SECRET": "TOP_SECRET_S3",
                    "SANDBOX_EXECD_TOKEN": "execd-tok",
                    "EXECD_ACCESS_TOKEN": "execd-acc-tok",
                    "GH_TOKEN": "gh-tok",
                    "GIT_CONFIG_VALUE_0": '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f',
                }
                res = subprocess.run(
                    [bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(req_file)],
                    env=env,
                    capture_output=True,
                    text=True,
                )
                status = json.loads((cur_run / "status.json").read_text())
                summary = json.loads((cur_run / "summary.json").read_text()) if (cur_run / "summary.json").exists() else None
                planner_out = (cur_run / "planner-replay.txt").read_text() if (cur_run / "planner-replay.txt").exists() else ""
                combined = res.stdout + res.stderr + json.dumps(status) + planner_out
                self.assertNotIn("TOP_SECRET_S3", combined)
                if expect_ok:
                    self.assertIn("candidate isolation mode=node_permission", res.stdout, msg=res.stdout + res.stderr)
                return res.returncode, status, summary, planner_out

            # 1. Catalog mode succeeds under node_permission with renameSync + 0444 inputs.
            rc_cat, st_cat, sum_cat, out_cat = run_e2e("11111111-aaaa-4aaa-8aaa-111111111111", "catalog", "export const VAL = 7;")
            self.assertEqual(rc_cat, 0, msg=st_cat)
            assert sum_cat is not None
            self.assertIn("val=7 meta=catalog-meta.json", out_cat)
            self.assertEqual(sum_cat["catalogArms"][0]["fillsCount"], 7)
            self.assertIsInstance(sum_cat["setupSeconds"], int)
            self.assertIsInstance(sum_cat["replaySeconds"], int)
            self.assertGreaterEqual(sum_cat["setupSeconds"], 0)
            self.assertGreaterEqual(sum_cat["replaySeconds"], 0)
            self.assertLessEqual(sum_cat["setupSeconds"] + sum_cat["replaySeconds"], sum_cat["durationSeconds"])

            # 2. Explicit legacy mode fails closed with invalid_request (retired).
            rc_leg, st_leg, sum_leg, _ = run_e2e("22222222-aaaa-4aaa-8aaa-222222222222", "legacy", "export const VAL = 9;", expect_ok=False)
            self.assertEqual(rc_leg, 1)
            self.assertEqual(st_leg["errorCode"], "invalid_request")
            self.assertIsNone(sum_leg)

            # 3. Hostile plan.ts reading /proc/self/environ via getBuiltinModule fails closed with ERR_ACCESS_DENIED.
            rc_hos, st_hos, sum_hos, _ = run_e2e(
                "33333333-aaaa-4aaa-8aaa-333333333333",
                "catalog",
                'export const VAL = process.getBuiltinModule("node:fs").readFileSync("/proc/self/environ", "utf8").length;',
                expect_ok=False,
            )
            self.assertNotEqual(rc_hos, 0)
            self.assertEqual(st_hos["errorCode"], "replay_failed")
            self.assertIn("ERR_ACCESS_DENIED", st_hos["message"])
            self.assertIsNone(sum_hos)

            # 4. Candidate doing chmod 000 on a subdir inside $CANDIDATE_OUT still cleans up work/ and releases active.lock.
            rc_ch, st_ch, sum_ch, _ = run_e2e(
                "44444444-aaaa-4aaa-8aaa-444444444444",
                "catalog",
                'const fs = process.getBuiltinModule("node:fs"); fs.mkdirSync("locked"); fs.writeFileSync("locked/x", "1"); fs.chmodSync("locked", 0o000); export const VAL = 3;',
            )
            self.assertEqual(rc_ch, 0, msg=st_ch)
            assert sum_ch is not None
            bt_root = tmp / "bt-44444444-aaaa-4aaa-8aaa-444444444444"
            self.assertFalse((bt_root / "active.lock").exists())
            self.assertFalse((bt_root / "runs" / "44444444-aaaa-4aaa-8aaa-444444444444" / "work").exists())

    def test_catalog_candidate_timeout_scales_overrides_and_reports_rc124(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")
        node_bin = shutil.which("node")
        if node_bin is None:
            self.skipTest("node unavailable")
        try:
            real_node = subprocess.check_output(
                [node_bin, "-p", "process.execPath"],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if real_node and os.path.isfile(real_node) and os.access(real_node, os.X_OK):
                node_bin = real_node
        except Exception:
            pass

        real_guard = Path(__file__).resolve().parent / "sandbox_patch_guard.py"
        real_bundler = Path(__file__).resolve().parent / "sandbox_bundle_candidate.mjs"
        plan_rel = "app/src/features/algorithms/market-maker/planner/plan.ts"

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            node_cache = self._build_node_cache_fixture(tmp)
            fake_bin = tmp / "fake-bin"
            fake_bin.mkdir()
            timeout_log = tmp / "timeout-invocations.log"
            # Deterministic timeout shim that records argv and enforces real wall-clock TERM -> rc=124.
            shim = fake_bin / "timeout"
            shim.write_text(
                "#!/usr/bin/env python3\n"
                "import os, signal, subprocess, sys\n"
                f"with open({str(timeout_log)!r}, 'a', encoding='utf-8') as fh:\n"
                "    fh.write(' '.join(sys.argv[1:]) + '\\n')\n"
                "args = sys.argv[1:]\n"
                "i = 0\n"
                "while i < len(args) and args[i].startswith('--'):\n"
                "    i += 1\n"
                "secs = float(args[i])\n"
                "cmd = args[i + 1:]\n"
                "p = subprocess.Popen(cmd, start_new_session=True)\n"
                "try:\n"
                "    sys.exit(p.wait(timeout=secs))\n"
                "except subprocess.TimeoutExpired:\n"
                "    try:\n"
                "        os.killpg(p.pid, signal.SIGTERM)\n"
                "    except ProcessLookupError:\n"
                "        pass\n"
                "    try:\n"
                "        p.wait(timeout=2)\n"
                "    except subprocess.TimeoutExpired:\n"
                "        try:\n"
                "            os.killpg(p.pid, signal.SIGKILL)\n"
                "        except ProcessLookupError:\n"
                "            pass\n"
                "        p.wait(timeout=2)\n"
                "    sys.exit(124)\n"
            )
            shim.chmod(0o755)

            def run_case(
                run_id: str,
                *,
                engine: str = "catalog",
                market_count: int = 1,
                versus: str = "",
                hang: bool = False,
                catalog_timeout_env: str | None = None,
                wave_timeout_env: str | None = None,
            ) -> tuple[int, dict, str, Path]:
                fake_repo = tmp / f"repo-{run_id}"
                (fake_repo / "scripts" / "quant").mkdir(parents=True)
                (fake_repo / "app" / "src" / "features" / "algorithms" / "market-maker" / "planner").mkdir(parents=True)
                (fake_repo / "sidecars" / "paper-trader").mkdir(parents=True)
                shutil.copy2(RUNNER, fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
                shutil.copy2(real_guard, fake_repo / "scripts" / "quant" / "sandbox_patch_guard.py")
                shutil.copy2(real_bundler, fake_repo / "scripts" / "quant" / "sandbox_bundle_candidate.mjs")
                (fake_repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
                (fake_repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
                (fake_repo / "app" / "src" / "features" / "algorithms" / "contract.ts").write_text("export const C = 1;\n")
                (fake_repo / plan_rel).write_text("export const VAL = 1;\n")
                (fake_repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
                (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text(
                    'import { writeFileSync } from "node:fs";\n'
                    'import { VAL } from "../../app/src/features/algorithms/market-maker/planner/plan";\n'
                    'const args = process.argv.slice(2);\n'
                    'const outPath = args[args.indexOf("--json-out") + 1];\n'
                    + (
                        'setTimeout(() => {}, 60_000);\n'
                        if hang
                        else 'writeFileSync(outPath, JSON.stringify({ schemaVersion: 1, arms: [{ spec: "R", hash: "a".repeat(64), fillsCount: VAL, marketsWithFills: 1, settledMarkets: 1, totalMarkets: 1, settledNetUsdc: 0, unsettledMarkets: 0, markout60sMeanCents: null, markout300sMeanCents: null, feesUsdc: 0, makerRebateUsdc: 0, markets: [], eventNets: [], fills: [] }] }));\n'
                    )
                )
                (fake_repo / "scripts" / "quant" / "planner-replay.ts").write_text(
                    'import { VAL } from "../../app/src/features/algorithms/market-maker/planner/plan";\n'
                    'console.log("summary R: val=" + VAL);\n'
                )
                subprocess.run(["git", "-C", str(fake_repo), "init", "-q"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.email", "t@e.invalid"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "config", "user.name", "t"], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "add", "."], check=True)
                subprocess.run(["git", "-C", str(fake_repo), "commit", "-q", "-m", "base"], check=True)
                sha = subprocess.check_output(["git", "-C", str(fake_repo), "rev-parse", "HEAD"], text=True).strip()
                (fake_repo / plan_rel).write_text("export const VAL = 2;\n")
                patch_text = subprocess.check_output(["git", "-C", str(fake_repo), "diff"], text=True)
                (fake_repo / plan_rel).write_text("export const VAL = 1;\n")

                root = tmp / f"bt-{run_id}"
                cache = tmp / f"cache-{run_id}"
                cur_run = root / "runs" / run_id
                cur_run.mkdir(parents=True, exist_ok=True)
                (cur_run / "candidate.patch").write_text(patch_text)
                req_file = cur_run / "request.json"
                req_file.write_text(
                    json.dumps(
                        {
                            "runId": run_id,
                            "replayEngine": engine,
                            "skipParity": True,
                            "config": "R",
                            "versus": versus,
                        }
                    )
                )
                venv_bin = cache / "venv" / "bin"
                venv_bin.mkdir(parents=True)
                (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
                (cache / "node").symlink_to(node_cache)
                (cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
                markets_json = json.dumps(
                    [
                        {
                            "conditionId": f"0x{i:064x}",
                            "eventSlug": f"ev-{i}",
                            "slug": f"ev-{i}",
                            "bytes": 10,
                        }
                        for i in range(market_count)
                    ]
                )
                dirty_proc = tmp / f"dirty-proc-{run_id}"
                (dirty_proc / "self").mkdir(parents=True, exist_ok=True)
                (dirty_proc / "self" / "environ").write_bytes(b"PATH=/usr/bin\x00")
                (dirty_proc / "42").mkdir(parents=True, exist_ok=True)
                (dirty_proc / "42" / "environ").write_bytes(b"PATH=/usr/bin\x00POLY_TAPE_S3_READ_SECRET=TOP_SECRET_S3\x00")
                sidecar_pid_file = tmp / f"sidecar-{run_id}.pid"
                fake_py = venv_bin / "python"
                fake_py.write_text(
                    "#!/usr/bin/env python3\n"
                    "import http.server, json, os, runpy, signal, sys, threading\n"
                    "from pathlib import Path\n"
                    "args = sys.argv[1:]\n"
                    "if args and args[0] == '-I':\n"
                    "    args = args[1:]\n"
                    "if args and args[0] == '-c':\n"
                    "    if 'importlib.metadata' in args[1]: print('1.231.0'); sys.exit(0)\n"
                    "    sys.argv = ['-c'] + args[2:]\n"
                    "    exec(compile(args[1], '<c>', 'exec'), {'__name__': '__main__'}, {})\n"
                    "    sys.exit(0)\n"
                    "if args and 'sandbox_patch_guard.py' in args[0]:\n"
                    "    if 'check-isolation' in args:\n"
                    f"        args = args + ['--proc-root', {str(dirty_proc)!r}]\n"
                    "    sys.argv = args; runpy.run_path(args[0], run_name='__main__'); sys.exit(0)\n"
                    "script = args[0] if args else ''\n"
                    "if script.endswith('sandbox_tape_sync.py'):\n"
                    "    print(json.dumps({'roots':[{'root':'preview/b1','bootId':'b1','path':'/t/b1','manifestDigest':'d1','objects':1,'bytes':10,'newest':'2026-12-24T00:00:00Z'}],'selectedBytes':10,'selectedObjects':1,'reusedObjects':1,'downloadedObjects':0,'evictedRoots':0,'cacheBytes':10}))\n"
                    "    sys.exit(0)\n"
                    "if script.endswith('sandbox_backtest_cache.py'):\n"
                    "    sub = args[1] if len(args) > 1 else ''\n"
                    "    if sub == 'parity-plan': print(json.dumps({'status':'skipped_requested','bootsToRun':[],'cacheHits':0,'bootsChecked':1}))\n"
                    "    elif sub == 'capture-evict': print(json.dumps({'cacheBytes':10}))\n"
                    "    elif sub == 'capture-lookup': print(json.dumps({'hit':True,'bootId':'b1','dir':'/c','files':[{'name':'e.jsonl.gz','rawBytes':10,'gzBytes':5}]}))\n"
                    "    elif sub == 'replay-plan': print(json.dumps({'waves':[[{'bootId':'b1','src':'/c/e.jsonl.gz','outName':'b1__e.jsonl','rawBytes':10}]]}))\n"
                    "    elif sub == 'materialize-wave':\n"
                    "        out_dir = Path(args[args.index('--out-dir') + 1])\n"
                    "        (out_dir / 'b1__e.jsonl').write_text('hello-wave\\n')\n"
                    "        print(json.dumps({'rawBytes':10,'files':1}))\n"
                    "    else: print('{}')\n"
                    "    sys.exit(0)\n"
                    "if script.endswith('catalog_replay_meta.py'):\n"
                    "    out = args[args.index('--out') + 1]\n"
                    f"    with open(out, 'w', encoding='utf-8') as fh: fh.write(json.dumps({{'startMs': 1, 'endMs': 2, 'markets': {markets_json}}}))\n"
                    "    sys.exit(0)\n"
                    "if '-m' in args and 'uvicorn' in args:\n"
                    f"    with open({str(sidecar_pid_file)!r}, 'w', encoding='utf-8') as fh: fh.write(str(os.getpid()))\n"
                    "    port = int(args[args.index('--port') + 1])\n"
                    "    class H(http.server.BaseHTTPRequestHandler):\n"
                    "        def do_GET(self): self.send_response(200); self.end_headers(); self.wfile.write(b'{\"ok\":true}')\n"
                    "        def log_message(self, *a): pass\n"
                    "    srv = http.server.HTTPServer(('127.0.0.1', port), H)\n"
                    "    signal.signal(signal.SIGTERM, lambda *_: (threading.Thread(target=srv.shutdown).start()))\n"
                    "    srv.serve_forever()\n"
                    "    sys.exit(0)\n"
                    "sys.exit(0)\n"
                )
                fake_py.chmod(0o755)
                env = {
                    "PATH": f"{fake_bin}:{Path(node_bin).parent}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                    "BACKTEST_ROOT": str(root),
                    "BACKTEST_CACHE_DIR": str(cache),
                    "BACKTEST_SKIP_GAMMA_REFRESH": "1",
                    "BACKTEST_CATALOG_WORKERS": "1",
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "k",
                    "POLY_TAPE_S3_READ_SECRET": "s",
                }
                if catalog_timeout_env is not None:
                    env["BACKTEST_CANDIDATE_CATALOG_TIMEOUT_S"] = catalog_timeout_env
                if wave_timeout_env is not None:
                    env["BACKTEST_CANDIDATE_WAVE_TIMEOUT_S"] = wave_timeout_env
                res = subprocess.run(
                    [bash_bin, str(fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(req_file)],
                    env=env,
                    capture_output=True,
                    text=True,
                )
                status = json.loads((cur_run / "status.json").read_text())
                return res.returncode, status, res.stdout + res.stderr, root

            # 1. Floor: 1 market x 1 arm -> 900s.
            rc1, st1, out1, _ = run_case("aaaa1111-1111-4111-8111-111111111111", market_count=1, versus="")
            self.assertEqual(rc1, 0, msg=st1)
            self.assertIn("candidate catalog timeout=900s (markets=1, arms=1)", out1)

            # 2. Mid-range (c863e6fc shape): 144 markets x 5 arms (with trailing semicolon) -> 3192s.
            rc2, st2, out2, _ = run_case(
                "aaaa2222-2222-4222-8222-222222222222",
                market_count=144,
                versus="R,a=1;R,a=2;R,a=3;R,a=4;",
            )
            self.assertEqual(rc2, 0, msg=st2)
            self.assertIn("candidate catalog timeout=3192s (markets=144, arms=5)", out2)

            # 3. Cap: 310 markets x 6 arms -> 5400s.
            rc3, st3, out3, _ = run_case(
                "aaaa3333-3333-4333-8333-333333333333",
                market_count=310,
                versus="R,a=1;R,a=2;R,a=3;R,a=4;R,a=5",
            )
            self.assertEqual(rc3, 0, msg=st3)
            self.assertIn("candidate catalog timeout=5400s (markets=310, arms=6)", out3)

            # 4. Override enforces rc=124 diagnostic, stops sidecar, cleans work/ and releases active.lock.
            rc4, st4, out4, root4 = run_case(
                "aaaa4444-4444-4444-8444-444444444444",
                market_count=2,
                hang=True,
                catalog_timeout_env="2",
            )
            self.assertEqual(rc4, 1)
            self.assertEqual(st4["errorCode"], "replay_failed")
            self.assertIn("timed out on candidate after 2s (rc=124; markets=2, arms=1)", st4["message"], msg=out4)
            self.assertFalse((root4 / "active.lock").exists())
            self.assertFalse((root4 / "runs" / "aaaa4444-4444-4444-8444-444444444444" / "work").exists())
            spid_file = tmp / "sidecar-aaaa4444-4444-4444-8444-444444444444.pid"
            if spid_file.exists():
                spid = int(spid_file.read_text().strip())
                with self.assertRaises(ProcessLookupError):
                    os.kill(spid, 0)

            # 5. Invalid overrides fail closed with invalid_request before launching sidecars.
            for idx, bad_val in enumerate(("0", "14401", "abc")):
                rid = f"aaaa555{idx}-5555-4555-8555-55555555555{idx}"
                rc_bad, st_bad, _, _ = run_case(rid, catalog_timeout_env=bad_val)
                self.assertEqual(rc_bad, 1, msg=bad_val)
                self.assertEqual(st_bad["errorCode"], "invalid_request", msg=bad_val)
                self.assertFalse((tmp / f"sidecar-{rid}.pid").exists(), msg=f"sidecar must not start for {bad_val}")

            # 6. Legacy mode fails closed with invalid_request before launching sidecars.
            rid_leg = "aaaa6666-6666-4666-8666-666666666666"
            rc_leg, st_leg, _, _ = run_case(
                rid_leg,
                engine="legacy",
                wave_timeout_env="333",
                catalog_timeout_env="4444",
            )
            self.assertEqual(rc_leg, 1)
            self.assertEqual(st_leg["errorCode"], "invalid_request")
            self.assertFalse((tmp / f"sidecar-{rid_leg}.pid").exists())

    def test_cgroup_rss_autoscaling_overrides_graceful_stepdown_and_7_workers(self) -> None:
        bash_bin = shutil.which("bash")
        if not bash_bin:
            self.skipTest("bash not available")
        script_text = RUNNER.read_text(encoding="utf-8")

        def extract_block(start_marker: str, end_marker: str) -> str:
            s = script_text.index(start_marker)
            e = script_text.index(end_marker, s)
            return script_text[s:e]

        rss_block = extract_block("  RSS_RESOLVE_JSON=\"\"", "  SHARD_PLAN_JSON=")
        shard_block = extract_block("  SHARD_PLAN_JSON=", "  CATALOG_URLS=()")

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            # 1. Cgroup v2 16384 MiB -> prelaunch=12288, kill=13434
            mem16 = tmp / "mem16.max"
            mem16.write_text(str(16384 * 1024 * 1024) + "\n", encoding="utf-8")
            out16 = subprocess.check_output(
                [
                    bash_bin,
                    "-c",
                    f'set -euo pipefail\nfail_with() {{ echo "FAIL:$1:$2" >&2; exit "$3"; }}\n{rss_block}\necho "$CATALOG_RSS_PRELAUNCH_LIMIT_MB:$CATALOG_RSS_RUNTIME_KILL_MB"',
                ],
                env={
                    **os.environ,
                    "BACKTEST_CGROUP_MEMORY_MAX_FILE": str(mem16),
                    "BACKTEST_CGROUP_MEMORY_V1_FILE": str(tmp / "absent"),
                    "BACKTEST_RSS_PRELAUNCH_LIMIT_MB": "",
                    "BACKTEST_RSS_RUNTIME_KILL_MB": "",
                },
                text=True,
            ).strip()
            self.assertEqual(out16, "12288:13434")

            # 2. Cgroup "max" and huge UINT64_MAX sentinel -> fallback 3072:3328
            for idx, content in enumerate(("max\n", "18446744073709551615\n", "9223372036854771712\n")):
                mf = tmp / f"mem-unbounded-{idx}"
                mf.write_text(content, encoding="utf-8")
                out_fb = subprocess.check_output(
                    [
                        bash_bin,
                        "-c",
                        f'set -euo pipefail\nfail_with() {{ echo "FAIL:$1:$2" >&2; exit "$3"; }}\n{rss_block}\necho "$CATALOG_RSS_PRELAUNCH_LIMIT_MB:$CATALOG_RSS_RUNTIME_KILL_MB"',
                    ],
                    env={
                        **os.environ,
                        "BACKTEST_CGROUP_MEMORY_MAX_FILE": str(mf),
                        "BACKTEST_CGROUP_MEMORY_V1_FILE": str(tmp / "absent"),
                        "BACKTEST_RSS_PRELAUNCH_LIMIT_MB": "",
                        "BACKTEST_RSS_RUNTIME_KILL_MB": "",
                    },
                    text=True,
                ).strip()
                self.assertEqual(out_fb, "3072:3328", msg=content)

            # 3. Override validation: kill < prelaunch fails closed; kill >= cgroup emits warning
            bad_res = subprocess.run(
                [
                    bash_bin,
                    "-c",
                    f'set -euo pipefail\nfail_with() {{ echo "FAIL:$1:$2" >&2; exit "$3"; }}\n{rss_block}',
                ],
                env={
                    **os.environ,
                    "BACKTEST_CGROUP_MEMORY_MAX_FILE": str(mem16),
                    "BACKTEST_CGROUP_MEMORY_V1_FILE": str(tmp / "absent"),
                    "BACKTEST_RSS_PRELAUNCH_LIMIT_MB": "8000",
                    "BACKTEST_RSS_RUNTIME_KILL_MB": "7000",
                },
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(bad_res.returncode, 0)
            self.assertIn("FAIL:invalid_request:", bad_res.stderr)

            warn_res = subprocess.run(
                [
                    bash_bin,
                    "-c",
                    f'set -euo pipefail\nfail_with() {{ echo "FAIL:$1:$2" >&2; exit "$3"; }}\n{rss_block}\necho "$CATALOG_RSS_PRELAUNCH_LIMIT_MB:$CATALOG_RSS_RUNTIME_KILL_MB"',
                ],
                env={
                    **os.environ,
                    "BACKTEST_CGROUP_MEMORY_MAX_FILE": str(mem16),
                    "BACKTEST_CGROUP_MEMORY_V1_FILE": str(tmp / "absent"),
                    "BACKTEST_RSS_PRELAUNCH_LIMIT_MB": "12288",
                    "BACKTEST_RSS_RUNTIME_KILL_MB": "16384",
                },
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(warn_res.stdout.strip(), "12288:16384")
            self.assertIn("WARNING:", warn_res.stderr)

            # 4. Graceful step-down (4 -> 2 instead of 4 -> 1) and explicit 7 workers on 16 GiB
            work = tmp / "work"
            work.mkdir()
            meta = tmp / "meta.json"
            mkts = [
                {
                    "conditionId": f"0x{i:064x}",
                    "eventSlug": f"ev-{i % 10}",
                    "marketSlug": f"m-{i}",
                    "bytes": 100,
                }
                for i in range(1, 311)
            ]
            meta.write_text(json.dumps({"startMs": 0, "endMs": 1000, "markets": mkts}), encoding="utf-8")

            # 310 mkts, 4 req, limit 3072: 4*300+1860+350=3410>3072, 3*300+1860+350=3110>3072, 2*300+1860+350=2810<=3072
            sd_res = subprocess.run(
                [
                    bash_bin,
                    "-c",
                    f'set -euo pipefail\nfail_with() {{ echo "FAIL:$1:$2" >&2; exit "$3"; }}\n'
                    f'WORK_DIR="{work}"\nCATALOG_META_JSON="{meta}"\nCONDITIONS_FILE=""\n'
                    f'CATALOG_WORKERS_ENV="4"\nCATALOG_BASE_SIDECAR_MB=300\nCATALOG_MB_PER_MARKET=6\n'
                    f'CATALOG_TS_CLIENT_MB=350\nCATALOG_RSS_PRELAUNCH_LIMIT_MB=3072\nCATALOG_RSS_RUNTIME_KILL_MB=3328\n'
                    f'{shard_block}\necho "$SHARD_COUNT"',
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(sd_res.stdout.strip(), "2")
            self.assertIn("auto-throttled to workers=2 (2810 MiB)", sd_res.stderr)
            self.assertIn("catalog shard plan: workers=2 markets=310 estRssMb=2810 limitMb=3072 killMb=3328", sd_res.stderr)

            # 310 mkts, cgroup 8 CPU (cpu.max = 800000 100000), limit 12288, unset workers -> 7 workers (4310 MiB)
            cpu_max = tmp / "cpu.max"
            cpu_max.write_text("800000 100000\n", encoding="utf-8")
            w7_res = subprocess.run(
                [
                    bash_bin,
                    "-c",
                    f'set -euo pipefail\nfail_with() {{ echo "FAIL:$1:$2" >&2; exit "$3"; }}\n'
                    f'WORK_DIR="{work}"\nCATALOG_META_JSON="{meta}"\nCONDITIONS_FILE=""\n'
                    f'CATALOG_WORKERS_ENV=""\nCATALOG_BASE_SIDECAR_MB=300\nCATALOG_MB_PER_MARKET=6\n'
                    f'CATALOG_TS_CLIENT_MB=350\nCATALOG_RSS_PRELAUNCH_LIMIT_MB=12288\nCATALOG_RSS_RUNTIME_KILL_MB=13434\n'
                    f'{shard_block}\necho "$SHARD_COUNT"',
                ],
                env={
                    **os.environ,
                    "BACKTEST_CGROUP_CPU_MAX_FILE": str(cpu_max),
                },
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(w7_res.stdout.strip(), "7")
            self.assertIn("catalog shard plan: workers=7 markets=310 estRssMb=4310 limitMb=12288 killMb=13434", w7_res.stderr)

    def test_live_orders_replay_skips_parity_and_catalog_and_writes_summary(self) -> None:
        import gzip

        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        run_id = "33333333-4444-4555-8666-777777777777"
        with tempfile.TemporaryDirectory() as tmp:
            fake_repo = Path(tmp) / "repo"
            (fake_repo / "scripts" / "quant").mkdir(parents=True)
            (fake_repo / "sidecars" / "paper-trader").mkdir(parents=True)
            runner_copy = fake_repo / "scripts" / "quant" / "run-sandbox-backtest.sh"
            shutil.copy2(RUNNER, runner_copy)
            (fake_repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
            (fake_repo / "scripts" / "quant" / "sandbox_tape_sync.py").write_text("# stub\n")

            root = Path(tmp) / "backtest"
            cache = Path(tmp) / "cache"
            cur_run = root / "runs" / run_id
            cur_run.mkdir(parents=True)
            live_gz = cur_run / "live-orders.jsonl.gz"
            live_gz.write_bytes(gzip.compress(b'{"order_id":"o1","observed_at":"2026-12-25T10:00:00Z"}\n'))
            req_file = cur_run / "request.json"
            req_file.write_text(
                json.dumps(
                    {
                        "runId": run_id,
                        "replayEngine": "catalog",
                        "liveOrdersReplay": {
                            "liveOrdersFile": "live-orders.jsonl.gz",
                            "liveOrdersSha256": "0" * 64,
                            "liveOrdersBytes": live_gz.stat().st_size,
                            "liveOrdersLineCount": 1,
                            "replayBalanceUsdc": 1000.5,
                            "dualBounds": True,
                            "latencyProfiles": [
                                {"name": "raw_ledger", "place_offset_ms": 0, "cancel_offset_ms": 0},
                                {"name": "live_clob_rtt", "place_offset_ms": 410, "cancel_offset_ms": -35},
                            ],
                        },
                    }
                )
            )

            venv_bin = cache / "venv" / "bin"
            venv_bin.mkdir(parents=True)
            (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
            log_calls = cur_run / "py-calls.log"
            tape_root = cache / "tape" / "boot1"
            tape_root.mkdir(parents=True)
            real_py = shutil.which("python3") or sys.executable
            fake_py = venv_bin / "python"
            fake_py.write_text(
                f"#!{real_py}\n"
                "import json, sys\n"
                f"with open({str(log_calls)!r}, 'a') as fh: fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                "args = sys.argv[1:]\n"
                "if any('sandbox_tape_sync.py' in a for a in args):\n"
                f"    print(json.dumps({{'roots':[{{'path':{str(tape_root)!r},'root':'boot1','objects':1,'bytes':10,'newest':'2026-12-25T10:00:00Z'}}],'selectedBytes':10,'selectedObjects':1}}))\n"
                "    sys.exit(0)\n"
                "if any('sandbox_backtest_cache.py' in a for a in args):\n"
                "    sys.exit(99)\n"
                "if any('replay_tape.py' in a for a in args):\n"
                "    j_out = args[args.index('--json') + 1]\n"
                "    r_out = args[args.index('--records-jsonl') + 1]\n"
                "    report = {'mode':'live_orders','live_orders_total':1,'dual_bounds':True,'queue_position':True,'matrix':[{'profile':'raw_ledger','place_offset_ms':0,'cancel_offset_ms':0,'queue_position':True,'total_orders':1,'scored_orders':1,'coverage':1.0,'exclusion_breakdown':{},'clamped_cancels':0,'live_filled_orders':1,'live_filled_shares':5.0,'replay_filled_orders':1,'replay_filled_shares':5.0,'fill_capture_ratio_shares':1.0,'fill_capture_ratio_orders':1.0,'fill_error':0.0,'tp_orders':1,'fn_orders':0,'fp_orders':0,'precision':1.0,'recall':1.0,'opening_leg_price_bias_cents':0.0,'hedge_leg_price_bias_cents':None,'overall_price_bias_cents':0.0,'paired_conditions_both':0,'live_pair_cost_cents':None,'replay_pair_cost_cents':None,'pair_cost_bias_cents':None}],'orders':1,'agree':1,'filled_live':1,'filled_live_agree':1,'replay_only_fills':0,'queue_off_summary':{'orders':1,'agree':1,'replay_only_fills':0,'filled_replay':1}}\n"
                "    open(j_out, 'w').write(json.dumps(report))\n"
                "    open(r_out, 'w').write(json.dumps({'order_id':'o1'}) + '\\n')\n"
                "    sys.exit(0)\n"
                "if '-c' in args:\n"
                "    exec(args[args.index('-c') + 1])\n"
                "    sys.exit(0)\n"
                "if '-I' in args and '-' in args:\n"
                "    code = sys.stdin.read()\n"
                "    sys.argv = args[args.index('-'):]\n"
                "    exec(code, {'__name__': '__main__'})\n"
                "    sys.exit(0)\n"
                "sys.exit(0)\n"
            )
            fake_py.chmod(0o755)

            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "BACKTEST_ROOT": str(root),
                "BACKTEST_CACHE_DIR": str(cache),
                "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                "POLY_TAPE_S3_BUCKET": "bucket",
                "POLY_TAPE_S3_READ_KEY_ID": "key",
                "POLY_TAPE_S3_READ_SECRET": "secret",
            }
            res = subprocess.run([bash_bin, str(runner_copy), str(req_file)], env=env, capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)
            calls_text = log_calls.read_text()
            self.assertNotIn("sandbox_backtest_cache.py", calls_text)
            self.assertIn("replay_tape.py", calls_text)
            self.assertIn("--dual-bounds", calls_text)
            summary = json.loads((cur_run / "summary.json").read_text())
            self.assertEqual(summary["parityStatus"], "skipped")
            self.assertIsNone(summary["parity"])
            self.assertIsNone(summary["catalogHealth"])
            self.assertEqual(summary["liveOrderReplay"]["mode"], "live_orders")
            self.assertEqual(len(summary["liveOrderReplay"]["matrix"]), 1)
            rec_gz = cur_run / "live-replay-records.jsonl.gz"
            self.assertTrue(rec_gz.exists())
            self.assertEqual(json.loads(gzip.decompress(rec_gz.read_bytes()).decode().strip()), {"order_id": "o1"})

    def test_catalog_execution_model_and_frame_cancels_passthrough(self):
        bash_bin = shutil.which("bash") or "/bin/bash"
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            for case, em_in, em_expected, arm_extra, expect_arms_null in [
                (
                    "valid",
                    {"placeLatencyMs": 170, "cancelLatencyMs": 40, "frameCheckMs": 500},
                    {"placeLatencyMs": 170, "cancelLatencyMs": 40, "frameCheckMs": 500},
                    {"frameCancelsSent": 4, "frameCancelsRaced": 1},
                    False,
                ),
                (
                    "oob",
                    {"placeLatencyMs": 5001, "cancelLatencyMs": 40, "frameCheckMs": 500},
                    None,
                    {},
                    False,
                ),
                (
                    "bad_arm",
                    {"placeLatencyMs": 170, "cancelLatencyMs": 40, "frameCheckMs": 500},
                    None,
                    {"frameCancelsSent": -1},
                    True,
                ),
            ]:
                repo = tmp / f"repo-{case}"
                (repo / "scripts" / "quant").mkdir(parents=True)
                (repo / "app").mkdir(parents=True)
                (repo / "sidecars" / "paper-trader").mkdir(parents=True)
                shutil.copy2(RUNNER, repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
                shutil.copy2(RUNNER.parent / "sandbox_patch_guard.py", repo / "scripts" / "quant" / "sandbox_patch_guard.py")
                (repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
                (repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
                (repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
                (repo / "scripts" / "quant" / "catalog_replay_meta.py").write_text("# stub\n")
                (repo / "scripts" / "quant" / "catalog-replay.ts").write_text("// stub\n")
                (repo / "scripts" / "quant" / "planner-replay.ts").write_text("// stub\n")
                subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
                subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.invalid"], check=True)
                subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
                subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
                subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "init"], check=True)
                cache = tmp / f"cache-{case}"
                bt = tmp / f"bt-{case}"
                run_dir = bt / "runs" / "88888888-3333-4333-8333-333333333399"
                run_dir.mkdir(parents=True, exist_ok=True)
                proc = run_dir / "fake_proc"
                proc.mkdir(parents=True, exist_ok=True)
                (run_dir / "request.json").write_text(json.dumps({"runId": "88888888-3333-4333-8333-333333333399", "replayEngine": "catalog", "skipParity": True}))
                (cache / "venv" / "bin").mkdir(parents=True, exist_ok=True)
                (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
                (cache / "node" / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
                (cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
                uv = run_dir / "fake_uv.py"
                uv.write_text(
                    "import http.server, sys\n"
                    "port = int(sys.argv[sys.argv.index('--port') + 1])\n"
                    "class H(http.server.BaseHTTPRequestHandler):\n"
                    "    def do_GET(self):\n"
                    "        self.send_response(200 if self.path == '/readyz' else 404); self.end_headers(); self.wfile.write(b'ok')\n"
                    "    def log_message(self, *a): pass\n"
                    "http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()\n"
                )
                py = cache / "venv" / "bin" / "python"
                py.write_text(
                    "#!/usr/bin/env bash\n"
                    "set -euo pipefail\n"
                    "if [ \"${1:-}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                    f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{uv}' \"${{@:3}}\"; fi\n"
                    "if [ \"${1:-}\" = \"-I\" ]; then shift; fi\n"
                    "script=\"$1\"; shift\n"
                    "case \"$script\" in\n"
                    "  *sandbox_tape_sync.py) echo '{\"roots\":[{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}' ;;\n"
                    "  *catalog_replay_meta.py)\n"
                    "    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                    "    printf '{\"startMs\":1,\"endMs\":2,\"markets\":[]}' > \"$out\" ;;\n"
                    "  *sandbox_backtest_cache.py) echo '{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}' ;;\n"
                    "  *) exit 0 ;;\n"
                    "esac\n"
                )
                py.chmod(0o755)
                payload = json.dumps({
                    "schemaVersion": 1,
                    "executionModel": em_in,
                    "arms": [{
                        "spec": "R",
                        "hash": "h0",
                        "fillsCount": 0,
                        "marketsWithFills": 0,
                        "settledMarkets": 0,
                        "totalMarkets": 0,
                        "unsettledMarkets": 0,
                        "settledNetUsdc": 0,
                        "markout60sMeanCents": None,
                        "markout300sMeanCents": None,
                        "feesUsdc": 0,
                        "makerRebateUsdc": 0,
                        **arm_extra,
                    }],
                })
                tsx = cache / "node" / "node_modules" / ".bin" / "tsx"
                tsx.write_text(
                    "#!/usr/bin/env bash\n"
                    "out=\"\"; args=(\"$@\"); for ((i=0; i<${#args[@]}; i++)); do if [ \"${args[$i]}\" = \"--json-out\" ]; then out=\"${args[$((i+1))]}\"; fi; done\n"
                    f"cat <<'EOF' > \"$out\"\n{payload}\nEOF\n"
                    "echo 'catalog health: bootChanges 0, tapeGaps 0, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 0, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 0 {}'\n"
                )
                tsx.chmod(0o755)
                res = subprocess.run(
                    [bash_bin, str(repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(run_dir / "request.json")],
                    env={
                        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                        "BACKTEST_ROOT": str(bt),
                        "BACKTEST_CACHE_DIR": str(cache),
                        "BACKTEST_PROC_ROOT": str(proc),
                        "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                        "POLY_TAPE_S3_BUCKET": "bucket",
                        "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                        "POLY_TAPE_S3_READ_SECRET": "secret-val",
                    },
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res.returncode, 0, msg=f"{case}: {res.stderr}")
                summary = json.loads((run_dir / "summary.json").read_text())
                if em_expected is None:
                    self.assertNotIn("executionModel", summary, msg=case)
                else:
                    self.assertEqual(summary.get("executionModel"), em_expected, msg=case)
                if expect_arms_null:
                    self.assertIsNone(summary.get("catalogArms"), msg=case)
                elif case == "valid":
                    self.assertEqual(summary["catalogArms"][0]["frameCancelsSent"], 4)
                    self.assertEqual(summary["catalogArms"][0]["frameCancelsRaced"], 1)

    def test_catalog_quant_metrics_and_cscv_pbo_allowlist(self) -> None:
        bash_bin = shutil.which("bash")
        jq_bin = shutil.which("jq")
        py_bin = shutil.which("python3")
        if bash_bin is None or jq_bin is None or py_bin is None:
            self.skipTest("bash, jq, or python3 unavailable")
        valid_qm = {
            "eventCount": 8,
            "orderUsed": "settled_at_ms",
            "sharpePerEvent": 0.5,
            "deflatedSharpe": {"dsr": 0.62, "sr": 0.5, "sr0": 0.25, "skew": -0.2, "kurt": 2.9},
            "sortinoPerEvent": 0.8,
            "maxDrawdownUsdc": 2.5,
            "calmarRatio": 3.0,
            "profitFactor": 2.1,
            "quarterKellyFraction": 0.1,
            "fiveTermMarkoutCents": {
                "n": 8,
                "t1HalfSpreadCents": 1.0,
                "t2IncentivesCents": 0.0,
                "t3InstantToxicityCents": 0.5,
                "t4MacroDriftCents": 49.0,
                "t5FeesSlipCents": -0.2,
                "m60Cents": 1.5,
                "netPerShareCents": 50.3,
                "maxIdentityErrorCents": 1e-12,
            },
        }
        valid_pbo = {"pbo": 0.0, "nBlocks": 8, "nCombos": 70, "nStrategies": 2, "medianOosLogit": 1.2}
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            for case, pbo_in, qm_in, expect_arms_null, expect_pbo in (
                ("valid", valid_pbo, valid_qm, False, valid_pbo),
                ("legacy_omitted", "__OMIT__", "__OMIT__", False, None),
                ("bad_pbo_ignored", {"pbo": 0.5, "nBlocks": 7, "nCombos": 0, "nStrategies": 2, "medianOosLogit": None}, None, False, None),
                ("bad_qm_rejects", valid_pbo, {**valid_qm, "quarterKellyFraction": 0.9}, True, None),
                ("missing_key_qm_rejects", valid_pbo, {k: v for k, v in valid_qm.items() if k != "sharpePerEvent"}, True, None),
            ):
                repo = tmp / f"repo-{case}"
                (repo / "scripts" / "quant").mkdir(parents=True)
                (repo / "app").mkdir(parents=True)
                (repo / "sidecars" / "paper-trader").mkdir(parents=True)
                shutil.copy2(RUNNER, repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
                shutil.copy2(RUNNER.parent / "sandbox_patch_guard.py", repo / "scripts" / "quant" / "sandbox_patch_guard.py")
                (repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
                (repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
                (repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
                (repo / "scripts" / "quant" / "catalog_replay_meta.py").write_text("# stub\n")
                (repo / "scripts" / "quant" / "catalog-replay.ts").write_text("// stub\n")
                (repo / "scripts" / "quant" / "planner-replay.ts").write_text("// stub\n")
                subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
                subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.invalid"], check=True)
                subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
                subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
                subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "init"], check=True)
                cache = tmp / f"cache-{case}"
                bt = tmp / f"bt-{case}"
                run_dir = bt / "runs" / "88888888-3333-4333-8333-333333333388"
                run_dir.mkdir(parents=True, exist_ok=True)
                proc = run_dir / "fake_proc"
                proc.mkdir(parents=True, exist_ok=True)
                (run_dir / "request.json").write_text(json.dumps({"runId": "88888888-3333-4333-8333-333333333388", "replayEngine": "catalog", "skipParity": True}))
                (cache / "venv" / "bin").mkdir(parents=True, exist_ok=True)
                (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
                (cache / "node" / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
                (cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
                uv = run_dir / "fake_uv.py"
                uv.write_text(
                    "import http.server, sys\n"
                    "port = int(sys.argv[sys.argv.index('--port') + 1])\n"
                    "class H(http.server.BaseHTTPRequestHandler):\n"
                    "    def do_GET(self):\n"
                    "        self.send_response(200 if self.path == '/readyz' else 404); self.end_headers(); self.wfile.write(b'ok')\n"
                    "    def log_message(self, *a): pass\n"
                    "http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()\n"
                )
                py = cache / "venv" / "bin" / "python"
                py.write_text(
                    "#!/usr/bin/env bash\n"
                    "set -euo pipefail\n"
                    "if [ \"${1:-}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                    f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{uv}' \"${{@:3}}\"; fi\n"
                    "if [ \"${1:-}\" = \"-I\" ]; then shift; fi\n"
                    "script=\"$1\"; shift\n"
                    "case \"$script\" in\n"
                    "  *sandbox_tape_sync.py) echo '{\"roots\":[{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10}' ;;\n"
                    "  *catalog_replay_meta.py)\n"
                    "    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                    "    printf '{\"startMs\":1,\"endMs\":2,\"markets\":[]}' > \"$out\" ;;\n"
                    "  *sandbox_backtest_cache.py) echo '{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}' ;;\n"
                    "  *) exit 0 ;;\n"
                    "esac\n"
                )
                py.chmod(0o755)
                arm_doc = {
                    "spec": "R",
                    "hash": "h0",
                    "fillsCount": 0,
                    "marketsWithFills": 0,
                    "settledMarkets": 0,
                    "totalMarkets": 0,
                    "unsettledMarkets": 0,
                    "settledNetUsdc": 0,
                    "markout60sMeanCents": None,
                    "markout300sMeanCents": None,
                    "feesUsdc": 0,
                    "makerRebateUsdc": 0,
                }
                if qm_in != "__OMIT__":
                    arm_doc["quantMetrics"] = qm_in
                root_doc = {"schemaVersion": 1, "arms": [arm_doc]}
                if pbo_in != "__OMIT__":
                    root_doc["cscvPbo"] = pbo_in
                payload = json.dumps(root_doc)
                tsx = cache / "node" / "node_modules" / ".bin" / "tsx"
                tsx.write_text(
                    "#!/usr/bin/env bash\n"
                    "out=\"\"; args=(\"$@\"); for ((i=0; i<${#args[@]}; i++)); do if [ \"${args[$i]}\" = \"--json-out\" ]; then out=\"${args[$((i+1))]}\"; fi; done\n"
                    f"cat <<'EOF' > \"$out\"\n{payload}\nEOF\n"
                    "echo 'catalog health: bootChanges 0, tapeGaps 0, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 0, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 0 {}'\n"
                )
                tsx.chmod(0o755)
                res = subprocess.run(
                    [bash_bin, str(repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(run_dir / "request.json")],
                    env={
                        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                        "BACKTEST_ROOT": str(bt),
                        "BACKTEST_CACHE_DIR": str(cache),
                        "BACKTEST_PROC_ROOT": str(proc),
                        "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                        "POLY_TAPE_S3_BUCKET": "bucket",
                        "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                        "POLY_TAPE_S3_READ_SECRET": "secret-val",
                    },
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res.returncode, 0, msg=f"{case}: {res.stderr}")
                summary = json.loads((run_dir / "summary.json").read_text())
                if expect_pbo is None:
                    self.assertNotIn("cscvPbo", summary, msg=case)
                else:
                    self.assertEqual(summary.get("cscvPbo"), expect_pbo, msg=case)
                if expect_arms_null:
                    self.assertIsNone(summary.get("catalogArms"), msg=case)
                    self.assertIn("invalid_arm_quant_metrics", res.stderr, msg=case)
                elif case == "valid":
                    self.assertEqual(summary["catalogArms"][0]["quantMetrics"], valid_qm)
                elif case == "legacy_omitted":
                    self.assertNotIn("quantMetrics", summary["catalogArms"][0])

    def test_sandbox_bundle_candidate_market_features_boundaries(self) -> None:
        node_bin = shutil.which("node")
        tsx_bin = shutil.which("tsx")
        repo_root = Path(__file__).resolve().parents[2]
        if node_bin is None or not (repo_root / "app" / "node_modules" / "zod").exists():
            self.skipTest("node or zod unavailable for market-features bundler test")
        bundler = Path(__file__).resolve().parent / "sandbox_bundle_candidate.mjs"
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            node_cache = tmp / "node_cache"
            (node_cache / "node_modules").mkdir(parents=True)
            for mod_name in ("zod", "esbuild"):
                cand = repo_root / "app" / "node_modules" / mod_name
                if not cand.exists():
                    cand = repo_root / "node_modules" / mod_name
                if not cand.exists():
                    self.skipTest(f"{mod_name} unavailable for market-features bundler test")
                (node_cache / "node_modules" / mod_name).symlink_to(cand)

            def make_mf_repo(name: str, mf_code: str, mm_code: str, rm_code: str) -> Path:
                fake_repo = tmp / name
                mm_dir = fake_repo / "app" / "src" / "features" / "algorithms" / "market-maker"
                rm_dir = fake_repo / "app" / "src" / "features" / "algorithms" / "rewards-maker"
                mf_dir = fake_repo / "app" / "src" / "features" / "market-features"
                (fake_repo / "scripts" / "quant").mkdir(parents=True)
                mm_dir.mkdir(parents=True)
                rm_dir.mkdir(parents=True)
                mf_dir.mkdir(parents=True)
                (mf_dir / "index.ts").write_text(mf_code)
                (mm_dir / "v3.ts").write_text(mm_code)
                (rm_dir / "gate.ts").write_text(rm_code)
                (fake_repo / "scripts" / "quant" / "catalog-replay.ts").write_text(
                    'import { MM_OK } from "../../app/src/features/algorithms/market-maker/v3";\n'
                    'import { RM_OK } from "../../app/src/features/algorithms/rewards-maker/gate";\n'
                    "console.log(JSON.stringify({ mm: MM_OK, rm: RM_OK }));\n"
                )
                return fake_repo

            def run_bundle(repo_dir: Path, out_name: str) -> subprocess.CompletedProcess[str]:
                out_file = tmp / out_name
                return subprocess.run(
                    [
                        node_bin,
                        str(bundler),
                        "--repo",
                        str(repo_dir),
                        "--entry",
                        str(repo_dir / "scripts" / "quant" / "catalog-replay.ts"),
                        "--node-cache",
                        str(node_cache),
                        "--out",
                        str(out_file),
                    ],
                    capture_output=True,
                    text=True,
                )

            ok = run_bundle(
                make_mf_repo(
                    "mf_ok",
                    "export const MF_SCORE = 42;\n",
                    'import { MF_SCORE } from "../../market-features";\nexport const MM_OK = MF_SCORE;\n',
                    'import { MF_SCORE } from "../../market-features";\nexport const RM_OK = MF_SCORE + 1;\n',
                ),
                "mf_ok.mjs",
            )
            self.assertEqual(ok.returncode, 0, msg=f"expected ok bundle, got stderr={ok.stderr}")

            bad_cases = [
                ("mf_zod", 'import { z } from "zod";\nexport const MF_SCORE = z.number().parse(1);\n', "market-features disallowed zod import"),
                ("mf_fs", 'import fs from "node:fs";\nexport const MF_SCORE = fs ? 1 : 0;\n', "market-features disallowed builtin import"),
                ("mf_escape", 'import { MM_OK } from "../algorithms/market-maker/v3";\nexport const MF_SCORE = MM_OK;\n', "market-features import escapes allowlist"),
            ]
            for label, mf_code, expected_msg in bad_cases:
                res = run_bundle(
                    make_mf_repo(
                        label,
                        mf_code,
                        'import { MF_SCORE } from "../../market-features";\nexport const MM_OK = MF_SCORE;\n',
                        'import { MF_SCORE } from "../../market-features";\nexport const RM_OK = MF_SCORE;\n',
                    ),
                    f"{label}.mjs",
                )
                self.assertEqual(res.returncode, 10, msg=f"{label}: rc={res.returncode} stderr={res.stderr}")
                err_obj = json.loads(res.stderr.strip())
                self.assertEqual(err_obj["errorCode"], "patch_outside_allowlist", msg=label)
                self.assertIn(expected_msg, err_obj["message"], msg=label)
        _ = tsx_bin

    def test_boot_continuity_mode_and_skipped_over_budget_roots_and_health_regex(self) -> None:
        bash_bin = _find_bash()
        if not _bash_has_mapfile(bash_bin):
            self.skipTest(f"{bash_bin} lacks mapfile (bash >= 4 required)")

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            # Invalid bootContinuityMode (including "stitch") must fail closed with invalid_request.
            bad_bt = tmp / "bad-bt"
            bad_run = bad_bt / "runs" / "99999999-3333-4333-8333-333333333301"
            bad_run.mkdir(parents=True)
            (bad_run / "request.json").write_text(
                json.dumps({"runId": "99999999-3333-4333-8333-333333333301", "replayEngine": "catalog", "bootContinuityMode": "stitch"})
            )
            bad_res = subprocess.run(
                [bash_bin, str(RUNNER), str(bad_run / "request.json")],
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "BACKTEST_ROOT": str(bad_bt),
                    "BACKTEST_CACHE_DIR": str(tmp / "bad-cache"),
                    "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                    "POLY_TAPE_S3_BUCKET": "bucket",
                    "POLY_TAPE_S3_READ_KEY_ID": "k",
                    "POLY_TAPE_S3_READ_SECRET": "s",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(bad_res.returncode, 1)
            self.assertEqual(json.loads((bad_run / "status.json").read_text())["errorCode"], "invalid_request")

            # Valid stitched run forwards PAPER_CATALOG_BOOT_MODE, --boot-mode, --skipped-over-budget-roots, and parses stitched health.
            for mode, skipped, health_line, expected_extra in (
                (
                    "stitched",
                    2,
                    'catalog health: bootChanges 1, tapeGaps 1, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 4, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 0, freeBalanceRejects 0, bootHandoffsSeamless 3, bootHandoffsGapped 1, bootGapCanceledOrders 5 {"post_only":1}',
                    {"freeBalanceRejects": 0, "bootHandoffsSeamless": 3, "bootHandoffsGapped": 1, "bootGapCanceledOrders": 5, "placeRefusedByReason": {"post_only": 1}},
                ),
                (
                    "reset",
                    0,
                    'catalog health: bootChanges 1, tapeGaps 0, feedGapUnknownEvents 0, readErrors 0, instrumentUpdates 2, bookResets 0, stateLostEvents 0, accountFaults 0, placeRefused 0, freeBalanceRejects 0 {}',
                    {"freeBalanceRejects": 0, "placeRefusedByReason": {}},
                ),
            ):
                repo = tmp / f"repo-{mode}"
                (repo / "scripts" / "quant").mkdir(parents=True)
                (repo / "app").mkdir(parents=True)
                (repo / "sidecars" / "paper-trader").mkdir(parents=True)
                shutil.copy2(RUNNER, repo / "scripts" / "quant" / "run-sandbox-backtest.sh")
                shutil.copy2(RUNNER.parent / "sandbox_patch_guard.py", repo / "scripts" / "quant" / "sandbox_patch_guard.py")
                (repo / "app" / "package.json").write_text('{"dependencies":{"zod":"^4.1.12"}}')
                (repo / "package.json").write_text('{"devDependencies":{"tsx":"^4.20.6"}}')
                (repo / "sidecars" / "paper-trader" / "replay_tape.py").write_text("# stub\n")
                (repo / "scripts" / "quant" / "catalog_replay_meta.py").write_text("# stub\n")
                (repo / "scripts" / "quant" / "catalog-replay.ts").write_text("// stub\n")
                (repo / "scripts" / "quant" / "planner-replay.ts").write_text("// stub\n")
                subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
                subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.invalid"], check=True)
                subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
                subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
                subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "init"], check=True)
                cache = tmp / f"cache-{mode}"
                bt = tmp / f"bt-{mode}"
                run_dir = bt / "runs" / "99999999-3333-4333-8333-333333333302"
                run_dir.mkdir(parents=True, exist_ok=True)
                proc = run_dir / "fake_proc"
                proc.mkdir(parents=True, exist_ok=True)
                seen_uv_mode = run_dir / "uv-mode.txt"
                seen_tsx_args = run_dir / "tsx-args.txt"
                req_obj = {"runId": "99999999-3333-4333-8333-333333333302", "replayEngine": "catalog", "skipParity": True}
                if mode == "stitched":
                    req_obj["bootContinuityMode"] = "stitched"
                (run_dir / "request.json").write_text(json.dumps(req_obj))
                (cache / "venv" / "bin").mkdir(parents=True, exist_ok=True)
                (cache / "venv" / ".deps-nautilus-1.231.0-v2").write_text("")
                (cache / "node" / "node_modules" / ".bin").mkdir(parents=True, exist_ok=True)
                (cache / "node" / ".deps-zod-4.1.12-tsx-4.20.6-v1").write_text("")
                uv = run_dir / "fake_uv.py"
                uv.write_text(
                    "import http.server, os, sys\n"
                    f"open({str(seen_uv_mode)!r}, 'w').write(os.environ.get('PAPER_CATALOG_BOOT_MODE', '<unset>'))\n"
                    "port = int(sys.argv[sys.argv.index('--port') + 1])\n"
                    "class H(http.server.BaseHTTPRequestHandler):\n"
                    "    def do_GET(self):\n"
                    "        self.send_response(200 if self.path == '/readyz' else 404); self.end_headers(); self.wfile.write(b'ok')\n"
                    "    def log_message(self, *a): pass\n"
                    "http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()\n"
                )
                py = cache / "venv" / "bin" / "python"
                py.write_text(
                    "#!/usr/bin/env bash\n"
                    "set -euo pipefail\n"
                    "if [ \"${1:-}\" = \"-c\" ]; then echo 1.231.0; exit 0; fi\n"
                    f"if [ \"${{1:-}}\" = \"-m\" ] && [ \"${{2:-}}\" = \"uvicorn\" ]; then exec '{sys.executable}' '{uv}' \"${{@:3}}\"; fi\n"
                    "if [ \"${1:-}\" = \"-I\" ]; then shift; fi\n"
                    "script=\"$1\"; shift\n"
                    "case \"$script\" in\n"
                    f"  *sandbox_tape_sync.py) echo '{{\"roots\":[{{\"root\":\"preview/b1\",\"bootId\":\"b1\",\"path\":\"/t/b1\",\"manifestDigest\":\"d1\",\"objects\":1,\"bytes\":10,\"newest\":\"2026-12-24T00:00:00Z\"}}],\"selectedBytes\":10,\"selectedObjects\":1,\"reusedObjects\":0,\"downloadedObjects\":1,\"evictedRoots\":0,\"cacheBytes\":10,\"skippedOverBudgetRoots\":{skipped}}}' ;;\n"
                    "  *catalog_replay_meta.py)\n"
                    "    out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi; done\n"
                    "    printf '{\"startMs\":1,\"endMs\":2,\"markets\":[]}' > \"$out\" ;;\n"
                    "  *sandbox_backtest_cache.py) echo '{\"status\":\"skipped_requested\",\"bootsToRun\":[],\"cacheHits\":0,\"bootsChecked\":1}' ;;\n"
                    "  *) exit 0 ;;\n"
                    "esac\n"
                )
                py.chmod(0o755)
                tsx = cache / "node" / "node_modules" / ".bin" / "tsx"
                tsx.write_text(
                    "#!/usr/bin/env bash\n"
                    f"printf '%s\\n' \"$@\" > '{seen_tsx_args}'\n"
                    "out=\"\"; args=(\"$@\"); for ((i=0; i<${#args[@]}; i++)); do if [ \"${args[$i]}\" = \"--json-out\" ]; then out=\"${args[$((i+1))]}\"; fi; done\n"
                    "printf '{\"schemaVersion\":1,\"arms\":[]}\\n' > \"$out\"\n"
                    f"echo '{health_line}'\n"
                )
                tsx.chmod(0o755)
                res = subprocess.run(
                    [bash_bin, str(repo / "scripts" / "quant" / "run-sandbox-backtest.sh"), str(run_dir / "request.json")],
                    env={
                        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                        "BACKTEST_ROOT": str(bt),
                        "BACKTEST_CACHE_DIR": str(cache),
                        "BACKTEST_PROC_ROOT": str(proc),
                        "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
                        "POLY_TAPE_S3_BUCKET": "bucket",
                        "POLY_TAPE_S3_READ_KEY_ID": "secret-key",
                        "POLY_TAPE_S3_READ_SECRET": "secret-val",
                    },
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res.returncode, 0, msg=f"{mode}: {res.stderr}")
                self.assertEqual(seen_uv_mode.read_text().strip(), mode)
                tsx_args = seen_tsx_args.read_text().splitlines()
                if mode == "stitched":
                    self.assertIn("--boot-mode", tsx_args)
                    self.assertIn("stitched", tsx_args)
                    self.assertIn("--skipped-over-budget-roots", tsx_args)
                    self.assertIn("2", tsx_args)
                    self.assertIn("skipped 2 root(s)", res.stderr)
                else:
                    self.assertNotIn("--boot-mode", tsx_args)
                    self.assertNotIn("--skipped-over-budget-roots", tsx_args)
                ch = json.loads((run_dir / "summary.json").read_text())["catalogHealth"]
                for k, v in expected_extra.items():
                    self.assertEqual(ch.get(k), v, msg=f"{mode} key {k}: {ch}")
                if mode == "reset":
                    self.assertNotIn("bootHandoffsSeamless", ch)
                    self.assertNotIn("bootHandoffsGapped", ch)
                    self.assertNotIn("bootGapCanceledOrders", ch)


if __name__ == "__main__":
    unittest.main()
