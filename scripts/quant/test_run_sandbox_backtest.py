#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Targeted unit test for scripts/quant/run-sandbox-backtest.sh stale work/ cleanup."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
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
            (cache / "venv" / ".deps-nautilus-1.231.0-v1").write_text("")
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


if __name__ == "__main__":
    unittest.main()
