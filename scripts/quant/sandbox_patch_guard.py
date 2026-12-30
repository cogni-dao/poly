#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""
Sandbox-side allowlist validator, ephemeral candidate-repo builder, and UID
secret-isolation verifier for hosted backtest `candidatePatch` runs (task.1791071263).

Pure stdlib, zero network, never prints secret values.
Exit codes:
  0  - ok (JSON emitted to stdout)
  10 - patch_outside_allowlist
  11 - patch_apply_failed
  12 - unsupported_candidate
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any

MAX_CANDIDATE_PATCH_BYTES = 65_536
CANDIDATE_PATCH_PREFIX = "app/src/features/algorithms/market-maker/"
CANDIDATE_PATCH_PREFIXES = (
    "app/src/features/algorithms/market-maker/",
    "app/src/features/algorithms/rewards-maker/",
    "app/src/features/algorithms/metar-lock/",
    "app/src/features/algorithms/selectors/rewards-ranker/",
    "app/src/features/algorithms/selectors/metar-weather-ranker/",
)
CANDIDATE_PATCH_ALLOWED_DESC = ", ".join(CANDIDATE_PATCH_PREFIXES)
CANDIDATE_PATCH_PATH_RE = re.compile(
    r"^app/src/features/algorithms/(?:market-maker|rewards-maker|metar-lock|selectors/rewards-ranker|selectors/metar-weather-ranker)/[A-Za-z0-9._/-]+$"
)
DIFF_GIT_RE = re.compile(r"^diff --git a/(\S+) b/(\S+)$")
HUNK_HEADER_RE = re.compile(r"^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@")
MODE_LINE_RE = re.compile(
    r"^(?:old mode|new mode|new file mode|deleted file mode)\s+([0-9]+)$"
)
INDEX_LINE_RE = re.compile(r"^index [0-9a-f]+\.\.[0-9a-f]+(?: (100644|100755))?$")
SIMILARITY_LINE_RE = re.compile(r"^(?:similarity|dissimilarity) index [0-9]+%$")
ALLOWED_MODES = frozenset({"100644", "100755"})
CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")

EXIT_ALLOWLIST = 10
EXIT_APPLY = 11
EXIT_UNSUPPORTED = 12

SECRET_ENV_MARKERS = (
    b"POLY_TAPE_S3_READ_",
    b"POLY_TAPE_S3_WRITE_",
    b"SANDBOX_EXECD_TOKEN",
    b"EXECD_ACCESS_TOKEN",
    b"NODE_AI_OPERATOR_KEY",
    b"GH_TOKEN",
    b"GITHUB_TOKEN",
    b"COGNI_NODE_API_KEY",
    b"DATABASE_URL",
    b"AWS_SECRET_ACCESS_KEY",
    b"AWS_ACCESS_KEY_ID",
    b"AWS_SESSION_TOKEN",
)


class GuardError(RuntimeError):
    def __init__(self, exit_code: int, error_code: str, message: str) -> None:
        super().__init__(message)
        self.exit_code = exit_code
        self.error_code = error_code


def is_allowed_path(path: str) -> bool:
    if (
        not path
        or path.startswith("/")
        or "~" in path
        or "\\" in path
        or ".." in path
        or "//" in path
        or CONTROL_CHAR_RE.search(path)
    ):
        return False
    segments = path.split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        return False
    return bool(CANDIDATE_PATCH_PATH_RE.fullmatch(path))


def validate_patch_bytes(raw: bytes) -> dict[str, Any]:
    """Validate raw patch bytes against the exact market-maker allowlist contract."""
    if len(raw) == 0:
        raise GuardError(EXIT_ALLOWLIST, "patch_outside_allowlist", "candidatePatch is empty")
    if len(raw) > MAX_CANDIDATE_PATCH_BYTES:
        raise GuardError(
            EXIT_ALLOWLIST,
            "patch_outside_allowlist",
            f"candidatePatch exceeds {MAX_CANDIDATE_PATCH_BYTES} bytes",
        )
    if b"\x00" in raw:
        raise GuardError(
            EXIT_ALLOWLIST,
            "patch_outside_allowlist",
            "candidatePatch must not contain NUL bytes",
        )
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise GuardError(
            EXIT_ALLOWLIST,
            "patch_outside_allowlist",
            "candidatePatch must be valid UTF-8",
        ) from exc
    if not text.strip():
        raise GuardError(EXIT_ALLOWLIST, "patch_outside_allowlist", "candidatePatch is empty")

    normalized = text.replace("\r\n", "\n")
    if "\r" in normalized:
        raise GuardError(
            EXIT_ALLOWLIST,
            "patch_outside_allowlist",
            "candidatePatch must not contain bare carriage returns",
        )
    lines = normalized.split("\n")
    if lines and lines[-1] == "":
        lines.pop()

    touched: set[str] = set()
    block_count = 0
    in_block = False
    block_a = ""
    block_b = ""
    block_has_change = False
    block_old_path: str | None = None
    block_new_path: str | None = None
    old_rem = 0
    new_rem = 0

    def finalize_block() -> None:
        if not in_block:
            return
        if old_rem != 0 or new_rem != 0:
            raise GuardError(EXIT_APPLY, "patch_apply_failed", "candidatePatch has an incomplete hunk")
        if block_old_path == "/dev/null" and block_new_path == "/dev/null":
            raise GuardError(
                EXIT_ALLOWLIST,
                "patch_outside_allowlist",
                "candidatePatch header maps /dev/null to /dev/null",
            )
        if not block_has_change:
            raise GuardError(
                EXIT_APPLY,
                "patch_apply_failed",
                "candidatePatch block contains no hunks or file operations",
            )

    def parse_header_path(val: str, prefix: str, label: str) -> str:
        if val == "/dev/null":
            return "/dev/null"
        if not val.startswith(prefix):
            raise GuardError(
                EXIT_ALLOWLIST,
                "patch_outside_allowlist",
                f"{label} path must start with {prefix} or be /dev/null",
            )
        rel = val[len(prefix) :]
        if not is_allowed_path(rel):
            raise GuardError(
                EXIT_ALLOWLIST,
                "patch_outside_allowlist",
                f"{label} path is outside allowed prefixes ({CANDIDATE_PATCH_ALLOWED_DESC}): {rel}",
            )
        return rel

    for line in lines:
        if old_rem > 0 or new_rem > 0:
            if line.startswith(" "):
                old_rem -= 1
                new_rem -= 1
            elif line.startswith("-"):
                old_rem -= 1
            elif line.startswith("+"):
                new_rem -= 1
            elif line == "\\ No newline at end of file":
                pass
            else:
                raise GuardError(
                    EXIT_APPLY,
                    "patch_apply_failed",
                    "candidatePatch has malformed hunk body line",
                )
            if old_rem < 0 or new_rem < 0:
                raise GuardError(
                    EXIT_APPLY,
                    "patch_apply_failed",
                    "candidatePatch hunk exceeds declared line count",
                )
            continue

        if line.startswith("GIT binary patch") or line.startswith("Binary files "):
            raise GuardError(
                EXIT_ALLOWLIST,
                "patch_outside_allowlist",
                "binary patches are not allowed",
            )

        if line.startswith("diff "):
            finalize_block()
            match = DIFF_GIT_RE.fullmatch(line)
            if not match:
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    "unsupported or quoted diff header",
                )
            a_path, b_path = match.group(1), match.group(2)
            if not is_allowed_path(a_path) or not is_allowed_path(b_path):
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    f"path outside allowed prefixes ({CANDIDATE_PATCH_ALLOWED_DESC})",
                )
            block_count += 1
            in_block = True
            block_a = a_path
            block_b = b_path
            block_has_change = False
            block_old_path = None
            block_new_path = None
            touched.add(a_path)
            touched.add(b_path)
            continue

        if not in_block:
            raise GuardError(
                EXIT_ALLOWLIST,
                "patch_outside_allowlist",
                "candidatePatch must start with a valid diff --git header",
            )

        mode_match = MODE_LINE_RE.fullmatch(line)
        if mode_match:
            mode = mode_match.group(1)
            if mode not in ALLOWED_MODES:
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    f"disallowed file mode {mode}",
                )
            block_has_change = True
            continue

        if line.startswith("rename from ") or line.startswith("copy from "):
            rel = line.split("from ", 1)[1]
            if not is_allowed_path(rel) or rel != block_a:
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    "rename/copy source path outside allowlist or mismatched",
                )
            touched.add(rel)
            block_has_change = True
            continue

        if line.startswith("rename to ") or line.startswith("copy to "):
            rel = line.split("to ", 1)[1]
            if not is_allowed_path(rel) or rel != block_b:
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    "rename/copy destination path outside allowlist or mismatched",
                )
            touched.add(rel)
            block_has_change = True
            continue

        if line.startswith("--- "):
            p = parse_header_path(line[4:], "a/", "---")
            if p != "/dev/null" and p != block_a:
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    "--- path does not match diff --git header",
                )
            block_old_path = p
            continue

        if line.startswith("+++ "):
            p = parse_header_path(line[4:], "b/", "+++")
            if p != "/dev/null" and p != block_b:
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    "+++ path does not match diff --git header",
                )
            block_new_path = p
            continue

        if line.startswith("@@ "):
            hunk = HUNK_HEADER_RE.match(line)
            if not hunk:
                raise GuardError(
                    EXIT_APPLY,
                    "patch_apply_failed",
                    "malformed unified diff hunk header",
                )
            if block_old_path is None or block_new_path is None:
                raise GuardError(
                    EXIT_APPLY,
                    "patch_apply_failed",
                    "hunk header appeared before ---/+++ headers",
                )
            old_rem = int(hunk.group(2)) if hunk.group(2) is not None else 1
            new_rem = int(hunk.group(4)) if hunk.group(4) is not None else 1
            block_has_change = True
            continue

        if line.startswith("index "):
            if not INDEX_LINE_RE.fullmatch(line):
                raise GuardError(
                    EXIT_ALLOWLIST,
                    "patch_outside_allowlist",
                    "invalid or disallowed index header line",
                )
            continue

        if SIMILARITY_LINE_RE.fullmatch(line) or line == "\\ No newline at end of file":
            continue

        raise GuardError(
            EXIT_ALLOWLIST,
            "patch_outside_allowlist",
            "unexpected line outside unified diff hunk",
        )

    if block_count == 0:
        raise GuardError(
            EXIT_APPLY,
            "patch_apply_failed",
            "candidatePatch contains no diff --git file blocks",
        )
    finalize_block()

    return {
        "ok": True,
        "files": sorted(touched),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def _snapshot_tree(root: Path) -> tuple[set[str], dict[str, tuple[int, str]]]:
    symlinks: set[str] = set()
    files: dict[str, tuple[int, str]] = {}
    for walk_root, dirnames, filenames in os.walk(root, followlinks=False):
        walk_path = Path(walk_root)
        # Keep track of symlinked directories without descending into them.
        kept_dirs: list[str] = []
        for d in dirnames:
            full = walk_path / d
            rel = full.relative_to(root).as_posix()
            if full.is_symlink():
                symlinks.add(rel)
            else:
                kept_dirs.append(d)
        dirnames[:] = sorted(kept_dirs)
        for name in filenames:
            full = walk_path / name
            rel = full.relative_to(root).as_posix()
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode):
                symlinks.add(rel)
            elif stat.S_ISREG(st.st_mode):
                h = hashlib.sha256()
                with full.open("rb") as fh:
                    for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                        h.update(chunk)
                files[rel] = (stat.S_IMODE(st.st_mode), h.hexdigest())
            else:
                symlinks.add(rel)
    return symlinks, files


def prepare_candidate_repo(repo_dir: Path, patch_path: Path, out_dir: Path) -> dict[str, Any]:
    if patch_path.is_symlink() or not patch_path.is_file():
        raise GuardError(EXIT_APPLY, "patch_apply_failed", "candidate.patch file missing or symlink")
    raw = patch_path.read_bytes()
    validated = validate_patch_bytes(raw)
    allowed_set = set(validated["files"])

    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Materialize clean HEAD snapshot from pinned repo (no .git dir, leaves $CACHE/repo pristine).
    clean_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
    try:
        archive = subprocess.Popen(
            ["git", "-C", str(repo_dir), "archive", "HEAD"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=clean_env,
        )
        assert archive.stdout is not None
        extract = subprocess.run(
            ["tar", "-x", "-C", str(out_dir)],
            stdin=archive.stdout,
            capture_output=True,
            env=clean_env,
        )
        archive.stdout.close()
        archive_err = archive.stderr.read() if archive.stderr else b""
        if archive.stderr:
            archive.stderr.close()
        archive_rc = archive.wait()
        if archive_rc != 0 or extract.returncode != 0:
            detail = (archive_err or extract.stderr).decode("utf-8", errors="replace").strip()[:200]
            raise GuardError(
                EXIT_APPLY,
                "patch_apply_failed",
                f"failed to materialize candidate repo: {detail}",
            )
    except GuardError:
        shutil.rmtree(out_dir, ignore_errors=True)
        raise
    except OSError as exc:
        shutil.rmtree(out_dir, ignore_errors=True)
        raise GuardError(EXIT_APPLY, "patch_apply_failed", f"archive failed: {type(exc).__name__}") from exc

    pre_symlinks, pre_files = _snapshot_tree(out_dir)

    apply_env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(out_dir),
        "GIT_CEILING_DIRECTORIES": str(out_dir.resolve().parent),
        "GIT_CONFIG_NOSYSTEM": "1",
        "XDG_CONFIG_HOME": "/dev/null",
    }
    patch_abs = str(patch_path.resolve())
    for extra_args in (["--check"], []):
        res = subprocess.run(
            ["git", "apply", *extra_args, "--whitespace=nowarn", patch_abs],
            cwd=str(out_dir),
            capture_output=True,
            text=True,
            env=apply_env,
        )
        if res.returncode != 0:
            shutil.rmtree(out_dir, ignore_errors=True)
            msg = (res.stderr or res.stdout or "git apply failed").strip()[:240]
            raise GuardError(EXIT_APPLY, "patch_apply_failed", f"patch failed to apply: {msg}")

    post_symlinks, post_files = _snapshot_tree(out_dir)
    new_symlinks = sorted(post_symlinks - pre_symlinks)
    if new_symlinks:
        shutil.rmtree(out_dir, ignore_errors=True)
        raise GuardError(
            EXIT_ALLOWLIST,
            "patch_outside_allowlist",
            f"patch introduced disallowed symlink or special file: {new_symlinks[0]}",
        )

    all_paths = set(pre_files) | set(post_files)
    for rel in sorted(all_paths):
        if pre_files.get(rel) == post_files.get(rel):
            continue
        if not is_allowed_path(rel) or rel not in allowed_set:
            shutil.rmtree(out_dir, ignore_errors=True)
            raise GuardError(
                EXIT_ALLOWLIST,
                "patch_outside_allowlist",
                f"patch modified unexpected path: {rel}",
            )

    return {
        "ok": True,
        "files": validated["files"],
        "sha256": validated["sha256"],
        "outDir": str(out_dir),
    }


def _find_secret_marker(blob: bytes) -> str | None:
    """Match secret prefixes against env variable KEY names only (never values).

    Avoids false positives on non-secret values like `.cogni/workloads/sandbox.yaml`'s
    `GIT_CONFIG_VALUE_0='...password=$GH_TOKEN...'` while still catching all declared
    secret keys in `.cogni/secrets-catalog.yaml`.
    """
    for entry in blob.split(b"\x00"):
        if not entry or b"=" not in entry:
            continue
        key = entry.partition(b"=")[0]
        for marker in SECRET_ENV_MARKERS:
            if key.startswith(marker):
                return marker.decode("ascii", errors="replace")
    return None


def _probe_node_permission(node_bin: str, secret_proc_path: Path, path_env: str) -> None:
    """Actively prove Node 22 `--permission` blocks secret/host/process escapes.

    Residual threat model (accepted only for grant-gated `poly.backtest:run` when
    non-root UID 10001 cannot drop privileges via `setpriv`):
      - Isolated: `/proc/*/environ` secrets, host filesystem, child processes,
        worker threads, native addons (`dlopen`), `inspector`, `module.register`.
      - NOT isolated (same OS UID as runner/sidecar/`execd`): `process.kill`
        (self-DoS; PID 1 `execd` is immune to unhandled SIGTERM/SIGKILL, though a
        handled SIGTERM could trigger graceful container exit), outbound/loopback
        TCP (matches pre-existing `drop_uid` scope; `execd` requires unreadable
        `EXECD_ACCESS_TOKEN`), same-UID Unix sockets (none carry secrets in
        `node-template-sandbox`), and runtime `node:vm`/`node:v8` via
        `process.getBuiltinModule` (cannot bypass `--permission` denials; heap is
        clean under `env -i`).
    `drop_uid` remains strictly preferred whenever `euid == 0` + `setpriv` exists.
    """
    import tempfile

    markers_arg = ",".join(m.decode("ascii") for m in SECRET_ENV_MARKERS)
    secret_real = os.path.realpath(str(secret_proc_path))
    with tempfile.TemporaryDirectory(prefix="poly-node-perm-probe-") as tmpdir:
        probe_dir_real = os.path.realpath(tmpdir)
        probe_file = Path(probe_dir_real) / "probe.txt"
        probe_file.write_text("ok", encoding="utf-8")
        probe_file_real = os.path.realpath(str(probe_file))
        if secret_real == probe_dir_real or secret_real.startswith(probe_dir_real + os.sep):
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                "node permission probe tempdir overlaps secret proc path",
            )
        probe_js = (
            "const fs = require('node:fs');\n"
            "const cp = require('node:child_process');\n"
            "const { Worker } = require('node:worker_threads');\n"
            "const inspector = require('node:inspector');\n"
            "const mod = require('node:module');\n"
            "const [secretPath, probeFile, markersRaw] = process.argv.slice(1);\n"
            "const expectDenied = (code, fn, allowed = ['ERR_ACCESS_DENIED']) => {\n"
            "  try { fn(); process.exit(code); }\n"
            "  catch (e) { if (!e || !allowed.includes(e.code)) process.exit(code); }\n"
            "};\n"
            "expectDenied(30, () => fs.readFileSync(secretPath, 'utf8'));\n"
            "expectDenied(31, () => fs.readFileSync('/proc/self/environ', 'utf8'));\n"
            "expectDenied(32, () => process.getBuiltinModule('node:fs').readFileSync(secretPath, 'utf8'));\n"
            "expectDenied(33, () => cp.spawnSync('/bin/true'));\n"
            "expectDenied(34, () => new Worker('1', { eval: true }));\n"
            "expectDenied(35, () => inspector.open(0, '127.0.0.1', false));\n"
            "expectDenied(36, () => fs.writeFileSync(probeFile, 'x'));\n"
            "if (!process.permission) process.exit(37);\n"
            "for (const cap of ['child', 'worker', 'inspector', 'addons', 'fs.write']) {\n"
            "  if (process.permission.has(cap) !== false) process.exit(37);\n"
            "}\n"
            "expectDenied(38, () => process.dlopen({ exports: {} }, probeFile), ['ERR_DLOPEN_DISABLED', 'ERR_ACCESS_DENIED']);\n"
            "expectDenied(39, () => mod.register('data:text/javascript,'));\n"
            "if (fs.readFileSync(probeFile, 'utf8') !== 'ok') process.exit(40);\n"
            "const markers = markersRaw.split(',').filter(Boolean);\n"
            "for (const k of Object.keys(process.env)) {\n"
            "  if (markers.some((m) => k.startsWith(m))) process.exit(40);\n"
            "}\n"
            "process.exit(0);\n"
        )
        try:
            res = subprocess.run(
                [
                    "env",
                    "-i",
                    f"PATH={path_env}",
                    node_bin,
                    "--permission",
                    f"--allow-fs-read={probe_dir_real}",
                    "-e",
                    probe_js,
                    str(secret_proc_path),
                    probe_file_real,
                    markers_arg,
                ],
                capture_output=True,
                text=True,
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"node --permission isolation probe could not run: {type(exc).__name__}",
            ) from exc
        if res.returncode != 0:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"node --permission isolation probe failed (rc={res.returncode})",
            )


def verify_clean_dirs(dirs: list[Path]) -> dict[str, Any]:
    """Fail closed if any directory or descendant is a symlink or special file.

    Node 22 `--permission` follows existing symlinks inside `--allow-fs-read`
    even when the symlink target lies outside the allowed directory.
    """
    checked: list[str] = []
    for raw in dirs:
        try:
            st = os.lstat(raw)
        except OSError as exc:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"cannot inspect allowed directory {raw}: {exc.strerror or type(exc).__name__}",
            ) from exc
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"allowed path is not a regular non-symlink directory: {raw}",
            )
        def _fail_walk(exc: OSError) -> None:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"cannot traverse allowed directory {exc.filename or raw}: {exc.strerror or type(exc).__name__}",
            ) from exc

        for dirpath, dirnames, filenames in os.walk(raw, followlinks=False, onerror=_fail_walk):
            for name in (*dirnames, *filenames):
                child = os.path.join(dirpath, name)
                try:
                    cst = os.lstat(child)
                except OSError as exc:
                    raise GuardError(
                        EXIT_UNSUPPORTED,
                        "unsupported_candidate",
                        f"cannot inspect entry {child}: {exc.strerror or type(exc).__name__}",
                    ) from exc
                if stat.S_ISLNK(cst.st_mode):
                    raise GuardError(
                        EXIT_UNSUPPORTED,
                        "unsupported_candidate",
                        f"refusing symlink inside node --permission directory: {child}",
                    )
                if not (stat.S_ISREG(cst.st_mode) or stat.S_ISDIR(cst.st_mode)):
                    raise GuardError(
                        EXIT_UNSUPPORTED,
                        "unsupported_candidate",
                        f"refusing special file inside node --permission directory: {child}",
                    )
        checked.append(os.path.realpath(str(raw)))
    return {"ok": True, "checked": checked}


def _resolve_probe_python(exclude_dir: Path | None = None) -> str:
    """Resolve a Python interpreter outside any private `0700` venv directory."""
    candidates: list[str] = []
    real_self = os.path.realpath(sys.executable)
    excluded = exclude_dir.resolve() if exclude_dir is not None else None
    if excluded is None or not Path(real_self).resolve().is_relative_to(excluded):
        candidates.append(real_self)
    for fallback in ("/usr/bin/python3", "/usr/local/bin/python3"):
        if fallback not in candidates and os.path.isfile(fallback) and os.access(fallback, os.X_OK):
            candidates.append(fallback)
    if candidates:
        return candidates[0]
    return real_self


def check_isolation(
    proc_root: Path = Path("/proc"),
    *,
    exclude_dir: Path | None = None,
    allow_node_permission: bool = False,
) -> dict[str, Any]:
    """Prove candidate code cannot observe secret-bearing `/proc/*/environ`."""
    path_env = os.environ.get("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
    euid = os.geteuid()
    if euid == 0:
        if not shutil.which("setpriv"):
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                "sandbox runs as root without setpriv to drop privileges with --no-new-privs",
            )
        try:
            nobody = pwd.getpwnam("nobody")
        except KeyError as exc:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                "sandbox lacks nobody account for privilege drop",
            ) from exc
        drop_uid = nobody.pw_uid
        drop_gid = nobody.pw_gid
        drop_prefix = [
            "setpriv",
            f"--reuid={drop_uid}",
            f"--regid={drop_gid}",
            "--clear-groups",
            "--no-new-privs",
            "--",
        ]
        probe_python = _resolve_probe_python(exclude_dir)
        markers_arg = ",".join(m.decode("ascii") for m in SECRET_ENV_MARKERS)
        parent_pid = str(os.getppid())
        probe_code = (
            "import os, sys\n"
            "from pathlib import Path\n"
            "if os.geteuid() == 0: sys.exit(20)\n"
            "markers = [m for m in sys.argv[2].split(',') if m]\n"
            "if any(k.startswith(m) for k in os.environ for m in markers): sys.exit(22)\n"
            "proc_root = Path(sys.argv[1])\n"
            "for pid in ('1', sys.argv[3], str(os.getppid())):\n"
            "    p = proc_root / pid / 'environ'\n"
            "    try:\n"
            "        data = p.read_bytes()\n"
            "    except OSError:\n"
            "        continue\n"
            "    if data: sys.exit(21)\n"
            "sys.exit(0)\n"
        )
        res = subprocess.run(
            [
                "env",
                "-i",
                f"PATH={path_env}",
                *drop_prefix,
                probe_python,
                "-I",
                "-c",
                probe_code,
                str(proc_root),
                markers_arg,
                parent_pid,
            ],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"privilege-drop isolation probe failed (rc={res.returncode}, py={probe_python})",
            )
        return {
            "ok": True,
            "mode": "drop_uid",
            "dropUid": drop_uid,
            "dropGid": drop_gid,
            "dropPrefix": drop_prefix,
            "probePython": probe_python,
            "nodePermission": False,
            "nodeBin": None,
        }

    # Non-root mode: fail closed if /proc or /proc/self/environ cannot be inspected,
    # or if THIS process directly holds a secret key (even with allow_node_permission).
    if not proc_root.is_dir():
        raise GuardError(
            EXIT_UNSUPPORTED,
            "unsupported_candidate",
            f"cannot inspect proc filesystem at {proc_root} to prove secret isolation",
        )
    self_env_candidates = (proc_root / "self" / "environ", proc_root / str(os.getpid()) / "environ")
    self_checked = False
    for self_env in self_env_candidates:
        try:
            blob = self_env.read_bytes()
        except OSError:
            continue
        self_checked = True
        marker = _find_secret_marker(blob)
        if marker is not None:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"candidate process can read secret ({marker}*) via {self_env}",
            )
        break
    if not self_checked:
        raise GuardError(
            EXIT_UNSUPPORTED,
            "unsupported_candidate",
            f"cannot read {proc_root}/self/environ to prove secret isolation",
        )

    # Bash `unset` does NOT scrub kernel `/proc/<pid>/environ` (frozen at execve).
    # Scan PID 1, parent, and every readable numeric `/proc/<pid>/environ`.
    candidates: list[Path] = [proc_root / "1" / "environ", proc_root / str(os.getppid()) / "environ"]
    try:
        for entry in proc_root.iterdir():
            if entry.name.isdigit():
                candidates.append(entry / "environ")
    except OSError as exc:
        raise GuardError(
            EXIT_UNSUPPORTED,
            "unsupported_candidate",
            f"cannot enumerate {proc_root} to prove secret isolation",
        ) from exc
    seen: set[Path] = set()
    secret_hit: tuple[Path, str] | None = None
    for env_path in candidates:
        if env_path in seen:
            continue
        seen.add(env_path)
        try:
            blob = env_path.read_bytes()
        except OSError:
            continue
        marker = _find_secret_marker(blob)
        if marker is not None:
            secret_hit = (env_path, marker)
            break

    if secret_hit is not None:
        env_path, marker = secret_hit
        if not allow_node_permission:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                f"candidate process can read secret ({marker}*) via {env_path}",
            )
        node_bin = shutil.which("node", path=path_env)
        if not node_bin:
            raise GuardError(
                EXIT_UNSUPPORTED,
                "unsupported_candidate",
                "node binary not found for --permission isolation mode",
            )
        _probe_node_permission(node_bin, env_path, path_env)
        return {
            "ok": True,
            "mode": "node_permission",
            "dropUid": None,
            "dropGid": None,
            "dropPrefix": [],
            "nodePermission": True,
            "nodeBin": node_bin,
        }

    return {
        "ok": True,
        "mode": "non_root",
        "dropUid": None,
        "dropGid": None,
        "dropPrefix": [],
        "nodePermission": False,
        "nodeBin": None,
    }


def run_cli(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Validate and isolate candidate backtest patches.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pv = sub.add_parser("validate")
    pv.add_argument("--patch", required=True)

    pp = sub.add_parser("prepare")
    pp.add_argument("--repo", required=True)
    pp.add_argument("--patch", required=True)
    pp.add_argument("--out", required=True)

    ci = sub.add_parser("check-isolation")
    ci.add_argument("--proc-root", default="/proc")
    ci.add_argument("--exclude-dir", default="")
    ci.add_argument("--allow-node-permission", action="store_true")

    vc = sub.add_parser("verify-clean-dirs")
    vc.add_argument("dirs", nargs="+")

    args = ap.parse_args(argv)
    try:
        if args.cmd == "validate":
            out = validate_patch_bytes(Path(args.patch).read_bytes())
        elif args.cmd == "prepare":
            out = prepare_candidate_repo(Path(args.repo), Path(args.patch), Path(args.out))
        elif args.cmd == "verify-clean-dirs":
            out = verify_clean_dirs([Path(d) for d in args.dirs])
        else:
            exclude = Path(args.exclude_dir) if args.exclude_dir else None
            out = check_isolation(
                Path(args.proc_root),
                exclude_dir=exclude,
                allow_node_permission=bool(args.allow_node_permission),
            )
        print(json.dumps(out))
        return 0
    except GuardError as exc:
        print(json.dumps({"errorCode": exc.error_code, "message": str(exc)}), file=sys.stderr)
        return exc.exit_code


if __name__ == "__main__":
    sys.exit(run_cli())
