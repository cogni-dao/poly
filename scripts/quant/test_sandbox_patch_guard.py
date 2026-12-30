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

        with self.assertRaises(guard.GuardError) as hunk_ctx:
            guard.validate_patch_bytes(
                _valid_patch().replace(b"+export const DELTA = 2;\n", b"\\ arbitrary\n+export const DELTA = 2;\n")
            )
        self.assertEqual(hunk_ctx.exception.exit_code, guard.EXIT_APPLY)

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
            # PID 1 is unreadable/missing, self is clean, while PID 42 exposes a secret (like runner/execd).
            (proc_root / "1").mkdir(parents=True)
            (proc_root / "self").mkdir(parents=True)
            (proc_root / "self" / "environ").write_bytes(b"PATH=/usr/bin\x00")
            (proc_root / "42").mkdir(parents=True)
            (proc_root / "42" / "environ").write_bytes(b"PATH=/usr/bin\x00POLY_TAPE_S3_READ_SECRET=s3cr3t\x00")
            with mock.patch.object(os, "geteuid", return_value=1000):
                with self.assertRaises(guard.GuardError) as ctx:
                    guard.check_isolation(proc_root)
            self.assertEqual(ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)
            self.assertEqual(ctx.exception.error_code, "unsupported_candidate")

            # Clean proc root with readable self/environ succeeds in non_root mode.
            clean_proc = Path(tmp) / "clean_proc"
            (clean_proc / "self").mkdir(parents=True)
            (clean_proc / "self" / "environ").write_bytes(b"PATH=/usr/bin\x00")
            with mock.patch.object(os, "geteuid", return_value=1000):
                ok = guard.check_isolation(clean_proc)
            self.assertEqual(ok["mode"], "non_root")
            self.assertEqual(ok["dropPrefix"], [])

            # Missing /proc or unreadable self/environ MUST fail closed with exit 12.
            with mock.patch.object(os, "geteuid", return_value=1000):
                with self.assertRaises(guard.GuardError) as miss_ctx:
                    guard.check_isolation(Path(tmp) / "does-not-exist")
            self.assertEqual(miss_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)
            empty_proc = Path(tmp) / "empty_proc"
            empty_proc.mkdir()
            with mock.patch.object(os, "geteuid", return_value=1000):
                with self.assertRaises(guard.GuardError) as self_ctx:
                    guard.check_isolation(empty_proc)
            self.assertEqual(self_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)

    def test_check_isolation_root_uses_python_outside_venv_and_probes_pid1_and_ppid(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp) / "cache"
            fake_venv_py = cache_dir / "venv" / "bin" / "python"
            fake_venv_py.parent.mkdir(parents=True)
            fake_venv_py.write_text("#!/bin/sh\n")
            seen_cmds: list[list[str]] = []

            def fake_run(cmd, **_kwargs):
                seen_cmds.append(cmd)
                class _R:
                    returncode = 0
                return _R()

            with (
                mock.patch.object(os, "geteuid", return_value=0),
                mock.patch.object(guard.shutil, "which", return_value="/usr/bin/setpriv"),
                mock.patch.object(guard.sys, "executable", str(fake_venv_py)),
                mock.patch.object(guard.subprocess, "run", side_effect=fake_run),
            ):
                res = guard.check_isolation(Path("/proc"), exclude_dir=cache_dir)
            self.assertEqual(res["mode"], "drop_uid")
            self.assertFalse(Path(res["probePython"]).resolve().is_relative_to(cache_dir.resolve()))
            self.assertEqual(len(seen_cmds), 1)
            cmd = seen_cmds[0]
            self.assertIn("setpriv", cmd)
            self.assertIn("--no-new-privs", cmd)
            self.assertIn(res["probePython"], cmd)
            self.assertIn(str(os.getppid()), cmd)
            # Probe script explicitly inspects PID 1, parent pid, and its own ppid.
            probe_src = cmd[cmd.index("-c") + 1]
            self.assertIn("('1', sys.argv[3], str(os.getppid()))", probe_src)
            self.assertIn("k.startswith(m)", probe_src)
            self.assertFalse(res["nodePermission"])
            self.assertIsNone(res["nodeBin"])

    def test_find_secret_marker_matches_key_names_only(self) -> None:
        # Non-secret GIT_CONFIG_VALUE_0 referencing $GH_TOKEN in value must NOT trigger.
        git_helper = (
            b"PATH=/usr/bin\x00"
            b"GIT_CONFIG_VALUE_0=!f() { echo username=x-access-token; echo \"password=$GH_TOKEN\"; }; f\x00"
            b"NO_EQUALS_GH_TOKEN\x00"
        )
        self.assertIsNone(guard._find_secret_marker(git_helper))

        for key in (
            b"GH_TOKEN=abc",
            b"GITHUB_TOKEN=abc",
            b"EXECD_ACCESS_TOKEN=abc",
            b"NODE_AI_OPERATOR_KEY=abc",
            b"POLY_TAPE_S3_READ_KEY_ID=abc",
            b"POLY_TAPE_S3_READ_SECRET=abc",
            b"COGNI_NODE_API_KEY=abc",
            b"DATABASE_URL=postgres://x",
        ):
            self.assertIsNotNone(guard._find_secret_marker(b"PATH=/usr/bin\x00" + key + b"\x00"), msg=key)

    def test_check_isolation_node_permission_mode_and_fail_closed_cases(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proc_root = Path(tmp) / "proc"
            (proc_root / "self").mkdir(parents=True)
            (proc_root / "self" / "environ").write_bytes(
                b"PATH=/usr/bin\x00GIT_CONFIG_VALUE_0=password=$GH_TOKEN\x00"
            )
            (proc_root / "42").mkdir(parents=True)
            (proc_root / "42" / "environ").write_bytes(
                b"PATH=/usr/bin\x00POLY_TAPE_S3_READ_SECRET=s3cr3t\x00"
            )

            # Without allow_node_permission, dirty /proc/42/environ MUST fail closed.
            with mock.patch.object(os, "geteuid", return_value=10001):
                with self.assertRaises(guard.GuardError) as ctx:
                    guard.check_isolation(proc_root, allow_node_permission=False)
            self.assertEqual(ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)
            self.assertEqual(ctx.exception.error_code, "unsupported_candidate")

            # Missing node binary MUST fail closed even with allow_node_permission=True.
            with (
                mock.patch.object(os, "geteuid", return_value=10001),
                mock.patch.object(guard.shutil, "which", return_value=None),
            ):
                with self.assertRaises(guard.GuardError) as no_node_ctx:
                    guard.check_isolation(proc_root, allow_node_permission=True)
            self.assertEqual(no_node_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)

            # Failing probe MUST fail closed.
            with (
                mock.patch.object(os, "geteuid", return_value=10001),
                mock.patch.object(guard.shutil, "which", return_value="/usr/bin/node"),
                mock.patch.object(
                    guard.subprocess,
                    "run",
                    return_value=mock.Mock(returncode=30, stdout="", stderr=""),
                ),
            ):
                with self.assertRaises(guard.GuardError) as probe_fail_ctx:
                    guard.check_isolation(proc_root, allow_node_permission=True)
            self.assertEqual(probe_fail_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)
            self.assertIn("rc=30", str(probe_fail_ctx.exception))

            # Direct secret in /proc/self/environ MUST fail closed even with allow_node_permission=True.
            self_dirty = Path(tmp) / "proc_self_dirty"
            (self_dirty / "self").mkdir(parents=True)
            (self_dirty / "self" / "environ").write_bytes(b"PATH=/usr/bin\x00EXECD_ACCESS_TOKEN=tok\x00")
            with mock.patch.object(os, "geteuid", return_value=10001):
                with self.assertRaises(guard.GuardError) as self_ctx:
                    guard.check_isolation(self_dirty, allow_node_permission=True)
            self.assertEqual(self_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)
            self.assertIn("EXECD_ACCESS_TOKEN", str(self_ctx.exception))

            # Clean self + dirty sibling + live Node 22 --permission passes all 11 assertions.
            if guard.shutil.which("node"):
                with mock.patch.object(os, "geteuid", return_value=10001):
                    res = guard.check_isolation(proc_root, allow_node_permission=True)
                self.assertEqual(res["mode"], "node_permission")
                self.assertTrue(res["nodePermission"])
                self.assertTrue(os.path.isabs(res["nodeBin"]))

    def test_verify_clean_dirs_rejects_symlinks_and_fifos(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            clean = Path(tmp) / "clean"
            (clean / "sub").mkdir(parents=True)
            (clean / "sub" / "a.json").write_text("{}")
            res = guard.verify_clean_dirs([clean])
            self.assertTrue(res["ok"])

            # Symlinked file inside dir fails closed.
            outside = Path(tmp) / "outside.txt"
            outside.write_text("secret")
            sym_file = Path(tmp) / "with_sym_file"
            sym_file.mkdir()
            (sym_file / "leak.txt").symlink_to(outside)
            with self.assertRaises(guard.GuardError) as sf_ctx:
                guard.verify_clean_dirs([sym_file])
            self.assertEqual(sf_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)

            # Symlinked subdirectory inside dir fails closed.
            sym_dir = Path(tmp) / "with_sym_dir"
            sym_dir.mkdir()
            (sym_dir / "sub").symlink_to(clean)
            with self.assertRaises(guard.GuardError) as sd_ctx:
                guard.verify_clean_dirs([sym_dir])
            self.assertEqual(sd_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)

            # FIFO special file fails closed.
            if hasattr(os, "mkfifo"):
                with_fifo = Path(tmp) / "with_fifo"
                with_fifo.mkdir()
                os.mkfifo(with_fifo / "pipe")
                with self.assertRaises(guard.GuardError) as fifo_ctx:
                    guard.verify_clean_dirs([with_fifo])
                self.assertEqual(fifo_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)

            # Unreadable (0111) subdirectory fails closed when non-root (os.walk onerror).
            if os.geteuid() != 0:
                unreadable = Path(tmp) / "with_unreadable"
                hidden = unreadable / "hidden"
                hidden.mkdir(parents=True)
                (hidden / "sym").symlink_to(outside)
                os.chmod(hidden, 0o111)
                try:
                    with self.assertRaises(guard.GuardError) as ur_ctx:
                        guard.verify_clean_dirs([unreadable])
                    self.assertEqual(ur_ctx.exception.exit_code, guard.EXIT_UNSUPPORTED)
                finally:
                    os.chmod(hidden, 0o700)

    def test_expanded_rewards_allowlist_and_cross_family_bundle_isolation(self) -> None:
        self.assertTrue(guard.is_allowed_path("app/src/features/algorithms/rewards-maker/planner/plan.ts"))
        self.assertTrue(guard.is_allowed_path("app/src/features/algorithms/selectors/rewards-ranker/rules/rank-rewards.ts"))
        self.assertTrue(guard.is_allowed_path("app/src/features/algorithms/metar-lock/planner/plan.ts"))
        self.assertTrue(guard.is_allowed_path("app/src/features/algorithms/selectors/metar-weather-ranker/rules/rank-metar-weather.ts"))
        self.assertFalse(guard.is_allowed_path("app/src/features/algorithms/selectors/market-ranker/rules.ts"))
        self.assertFalse(guard.is_allowed_path("app/src/features/algorithms/metar-lock/../contract.ts"))

        bundler = Path(__file__).resolve().parent / "sandbox_bundle_candidate.mjs"
        src = bundler.read_text(encoding="utf-8")
        self.assertIn("fromRewardsMaker", src)
        self.assertIn("fromRewardsRanker", src)
        self.assertIn("fromMetarLock", src)
        self.assertIn("fromMetarWeatherRanker", src)
        self.assertIn("rewards-ranker disallowed zod import", src)
        self.assertIn("rewards-maker disallowed builtin import", src)
        self.assertIn("rewards-ranker disallowed builtin import", src)
        self.assertIn("metar-weather-ranker disallowed zod import", src)
        self.assertIn("metar-lock disallowed builtin import", src)
        self.assertIn("metar-weather-ranker disallowed builtin import", src)


if __name__ == "__main__":
    unittest.main()
