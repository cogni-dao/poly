#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Stdlib unittest for scripts/quant/sandbox_patch_guard.py (task.1791071263)."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import sandbox_patch_guard as guard  # noqa: E402

PLAN_REL = "app/src/features/algorithms/market-maker/planner/plan.ts"


def _init_fake_repo(repo: Path) -> None:
    plan = repo / PLAN_REL
    plan.parent.mkdir(parents=True, exist_ok=True)
    plan.write_text("export const DELTA = 1;\n")
    other = repo / "scripts" / "quant" / "planner-replay.ts"
    other.parent.mkdir(parents=True, exist_ok=True)
    other.write_text("console.log('harness');\n")
    subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.invalid"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
    subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "init"], check=True)


def _valid_patch(path: str = PLAN_REL) -> bytes:
    return (
        f"diff --git a/{path} b/{path}\n"
        "index 1111111..2222222 100644\n"
        f"--- a/{path}\n"
        f"+++ b/{path}\n"
        "@@ -1,1 +1,1 @@\n"
        "-export const DELTA = 1;\n"
        "+export const DELTA = 2;\n"
    ).encode("utf-8")


class TestSandboxPatchGuard(unittest.TestCase):
    def test_validate_rejects_forbidden_paths_modes_binary_and_size(self) -> None:
        bad_paths = [
            "app/src/features/algorithms/algorithm-net-pnl-read.ts",
            "scripts/quant/planner-replay.ts",
            "app/src/features/assignment-guards/guard.ts",
            "app/src/features/algorithms/selectors/market-ranker/rules.ts",
            "app/src/features/algorithms/contract.ts",
            "app/src/features/algorithms/market-maker/../contract.ts",
        ]
        for bad in bad_paths:
            with self.subTest(bad=bad), self.assertRaises(guard.GuardError) as ctx:
                guard.validate_patch_bytes(_valid_patch(bad))
            self.assertEqual(ctx.exception.exit_code, guard.EXIT_ALLOWLIST)
            self.assertEqual(ctx.exception.error_code, "patch_outside_allowlist")

        # Symlink / index mode 120000 / trailing-space bypasses / bare CR / submodule / binary / oversized / NUL
        for label, payload in (
            ("symlink_new", _valid_patch().replace(b"100644\n", b"100644\nnew file mode 120000\n")),
            ("symlink_new_trailing_space", _valid_patch().replace(b"100644\n", b"100644\nnew file mode 120000 \n")),
            ("symlink_del_trailing_space", _valid_patch().replace(b"100644\n", b"100644\ndeleted file mode 120000 \n")),
            ("symlink_index", _valid_patch().replace(b"100644", b"120000")),
            ("symlink_index_trailing_space", _valid_patch().replace(b"100644\n", b"120000 \n")),
            ("index_extra_garbage", _valid_patch().replace(b"100644\n", b"160000 extra\n")),
            ("backslash_garbage", _valid_patch().replace(b"100644\n", b"100644\n\\ arbitrary\n")),
            ("bare_cr", _valid_patch().replace(b"100644\n", b"100644\r\nnew file mode 120000\r\r\n")),
            ("submodule", _valid_patch().replace(b"100644\n", b"100644\nnew mode 160000\n")),
            ("binary", f"diff --git a/{PLAN_REL} b/{PLAN_REL}\nGIT binary patch\n".encode("utf-8")),
            ("nul", _valid_patch() + b"\x00"),
            ("oversized", _valid_patch() + b" " * guard.MAX_CANDIDATE_PATCH_BYTES),
        ):
            with self.subTest(label=label), self.assertRaises(guard.GuardError) as ctx:
                guard.validate_patch_bytes(payload)
            self.assertEqual(ctx.exception.exit_code, guard.EXIT_ALLOWLIST)

    def test_prepare_materializes_ephemeral_repo_and_keeps_source_clean(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "repo"
            out_a = root / "cand-a"
            out_b = root / "cand-b"
            patch_file = root / "candidate.patch"
            _init_fake_repo(repo)
            patch_file.write_bytes(_valid_patch())

            res_a = guard.prepare_candidate_repo(repo, patch_file, out_a)
            res_b = guard.prepare_candidate_repo(repo, patch_file, out_b)
            self.assertEqual(res_a["files"], [PLAN_REL])
            self.assertEqual(res_a["sha256"], res_b["sha256"])
            self.assertEqual((out_a / PLAN_REL).read_text(), "export const DELTA = 2;\n")
            self.assertEqual((out_b / PLAN_REL).read_text(), "export const DELTA = 2;\n")
            self.assertEqual((out_a / PLAN_REL).read_bytes(), (out_b / PLAN_REL).read_bytes())
            # Source repo stays completely clean on original HEAD.
            self.assertEqual((repo / PLAN_REL).read_text(), "export const DELTA = 1;\n")
            self.assertEqual(
                subprocess.run(["git", "-C", str(repo), "status", "--porcelain"], capture_output=True, text=True, check=True).stdout,
                "",
            )

            # Non-matching hunk fails cleanly with patch_apply_failed and removes out dir.
            bad_out = root / "cand-bad"
            patch_file.write_bytes(_valid_patch().replace(b"DELTA = 1", b"DELTA = 999"))
            with self.assertRaises(guard.GuardError) as ctx:
                guard.prepare_candidate_repo(repo, patch_file, bad_out)
            self.assertEqual(ctx.exception.exit_code, guard.EXIT_APPLY)
            self.assertEqual(ctx.exception.error_code, "patch_apply_failed")
            self.assertFalse(bad_out.exists())

    def test_check_isolation_fails_closed_when_non_root_reads_secret_environ(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proc_root = Path(tmp) / "proc"
            # PID 1 is unreadable/missing, while another PID (42) exposes a secret (like runner/execd).
            (proc_root / "1").mkdir(parents=True)
            (proc_root / "42").mkdir(parents=True)
            (proc_root / "42" / "environ").write_bytes(b"PATH=/usr/bin\x00POLY_TAPE_S3_READ_SECRET=s3cr3t\x00")
            with mock.patch.object(os, "geteuid", return_value=1000):
                with self.assertRaises(guard.GuardError) as ctx:
                    guard.check_isolation(proc_root)
            self.assertEqual(ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)
            self.assertEqual(ctx.exception.error_code, "unsupported_candidate")

            # Clean proc root succeeds in non_root mode.
            clean_proc = Path(tmp) / "clean_proc"
            clean_proc.mkdir()
            with mock.patch.object(os, "geteuid", return_value=1000):
                ok = guard.check_isolation(clean_proc)
            self.assertEqual(ok["mode"], "non_root")
            self.assertEqual(ok["dropPrefix"], [])


if __name__ == "__main__":
    unittest.main()
