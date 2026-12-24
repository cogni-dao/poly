#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""
Persistent LRU `.jsonl.gz` capture cache and per-boot parity marker manager
for `scripts/quant/run-sandbox-backtest.sh` (task.1791071242).

Stdlib only, zero network, zero secret access.
Cache layout under `$BACKTEST_CACHE_DIR`:
  captures/<bootId>/<sha256_key>/<eventSlug>.jsonl.gz
  captures/<bootId>/<sha256_key>/.meta.json
  parity/<bootId>.ok
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Mapping, Sequence

BOOT_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")
KEY_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_FILE_RE = re.compile(r"^[A-Za-z0-9._-]+\.jsonl\.gz$")
META_FILE = ".meta.json"


class CacheError(RuntimeError):
    """Typed cache error safe for status.json."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def validate_boot_id(boot_id: str) -> str:
    if not boot_id or boot_id == "." or not BOOT_ID_RE.fullmatch(boot_id) or ".." in boot_id:
        raise CacheError("invalid_request", f"invalid bootId: {boot_id!r}")
    return boot_id


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _atomic_write_json(path: Path, payload: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps(payload, sort_keys=True, separators=(",", ":")))
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def _dir_size(path: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += (Path(root) / name).stat().st_size
            except OSError:
                continue
    return total


# ─── parity markers ──────────────────────────────────────────────────────────


def parity_key(
    *,
    boot_id: str,
    nautilus_version: str,
    replay_tape_sha256: str,
    manifest_digest: str,
) -> str:
    raw = json.dumps(
        {
            "v": 1,
            "bootId": boot_id,
            "nautilusVersion": nautilus_version,
            "replayTapeSha256": replay_tape_sha256,
            "manifestDigest": manifest_digest,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def check_parity_marker(
    parity_dir: Path,
    *,
    boot_id: str,
    nautilus_version: str,
    replay_tape_sha256: str,
    manifest_digest: str,
) -> bool:
    validate_boot_id(boot_id)
    if not nautilus_version or nautilus_version == "unknown":
        return False
    marker = parity_dir / f"{boot_id}.ok"
    if not marker.is_file():
        return False
    expected = parity_key(
        boot_id=boot_id,
        nautilus_version=nautilus_version,
        replay_tape_sha256=replay_tape_sha256,
        manifest_digest=manifest_digest,
    )
    try:
        data = json.loads(marker.read_text())
    except (OSError, ValueError):
        return False
    return bool(data.get("passed") is True and data.get("key") == expected)


def write_parity_marker(
    parity_dir: Path,
    *,
    boot_id: str,
    nautilus_version: str,
    replay_tape_sha256: str,
    manifest_digest: str,
    orders: int | None,
    agree: int | None,
    now: float | None = None,
) -> Path:
    validate_boot_id(boot_id)
    marker = parity_dir / f"{boot_id}.ok"
    key = parity_key(
        boot_id=boot_id,
        nautilus_version=nautilus_version,
        replay_tape_sha256=replay_tape_sha256,
        manifest_digest=manifest_digest,
    )
    _atomic_write_json(
        marker,
        {
            "version": 1,
            "bootId": boot_id,
            "key": key,
            "passed": True,
            "nautilusVersion": nautilus_version,
            "replayTapeSha256": replay_tape_sha256,
            "manifestDigest": manifest_digest,
            "orders": orders,
            "agree": agree,
            "verifiedAt": now if now is not None else time.time(),
        },
    )
    return marker


def plan_parity(
    roots: Sequence[Mapping[str, Any]],
    parity_dir: Path,
    *,
    nautilus_version: str,
    replay_tape_sha256: str,
    skip_parity: bool,
    force_parity: bool,
) -> dict[str, Any]:
    if skip_parity and force_parity:
        raise CacheError("invalid_request", "skipParity and forceParity cannot both be true")
    total = len(roots)
    if skip_parity:
        return {
            "status": "skipped_requested",
            "bootsToRun": [],
            "cacheHits": 0,
            "bootsChecked": total,
        }
    if force_parity:
        return {
            "status": "ran_forced",
            "bootsToRun": [
                {"bootId": r["bootId"], "path": r["path"], "manifestDigest": r["manifestDigest"]}
                for r in roots
            ],
            "cacheHits": 0,
            "bootsChecked": total,
        }
    to_run = []
    hits = 0
    for r in roots:
        if check_parity_marker(
            parity_dir,
            boot_id=r["bootId"],
            nautilus_version=nautilus_version,
            replay_tape_sha256=replay_tape_sha256,
            manifest_digest=r["manifestDigest"],
        ):
            hits += 1
        else:
            to_run.append(
                {"bootId": r["bootId"], "path": r["path"], "manifestDigest": r["manifestDigest"]}
            )
    if not to_run:
        status = "skipped_cached"
    elif hits == 0:
        status = "ran_miss"
    else:
        status = "ran_partial"
    return {
        "status": status,
        "bootsToRun": to_run,
        "cacheHits": hits,
        "bootsChecked": total,
    }


def record_parity_markers(
    boots_run: Sequence[Mapping[str, Any]],
    parity_dir: Path,
    *,
    nautilus_version: str,
    replay_tape_sha256: str,
    report: Mapping[str, Any] | None,
    parity_exit: int,
) -> int:
    """Write `.ok` markers only for clean boots (exit 0, int read_error_count == 0, no boot fault)."""
    if parity_exit != 0 or not report or not nautilus_version or nautilus_version == "unknown":
        return 0
    tape = report.get("tape") or {}
    read_err = tape.get("read_error_count")
    if not isinstance(read_err, int) or isinstance(read_err, bool) or read_err != 0:
        return 0
    faulted_boots = {
        str(f.get("boot"))
        for f in (report.get("faults") or [])
        if isinstance(f, Mapping) and f.get("boot")
    }
    orders = report.get("orders")
    agree = report.get("agree")
    written = 0
    for r in boots_run:
        boot_id = str(r["bootId"])
        # sidecars/paper-trader/replay_tape.py truncates venue.boot_id to f"replay-{boot_id}"[:24].
        truncated_boot_id = f"replay-{boot_id}"[:24].removeprefix("replay-")
        if boot_id in faulted_boots or truncated_boot_id in faulted_boots:
            continue
        write_parity_marker(
            parity_dir,
            boot_id=boot_id,
            nautilus_version=nautilus_version,
            replay_tape_sha256=replay_tape_sha256,
            manifest_digest=str(r["manifestDigest"]),
            orders=orders if isinstance(orders, int) else None,
            agree=agree if isinstance(agree, int) else None,
        )
        written += 1
    return written


# ─── capture cache (.jsonl.gz) ───────────────────────────────────────────────


def capture_key(
    *,
    boot_id: str,
    converter_sha256: str,
    manifest_digest: str,
) -> str:
    raw = json.dumps(
        {
            "v": 1,
            "bootId": boot_id,
            "converterSha256": converter_sha256,
            "manifestDigest": manifest_digest,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def evict_lru_capture_cache(
    capture_cache_dir: Path,
    *,
    max_cache_mb: int = 2048,
    protected_dirs: set[Path] | None = None,
) -> dict[str, Any]:
    """Remove incomplete cache entries (no .meta.json) and LRU-evict down to max_cache_mb."""
    if max_cache_mb < 1:
        raise CacheError("invalid_request", "max_cache_mb must be at least 1")
    protected = {p.resolve() for p in (protected_dirs or set())}
    if not capture_cache_dir.exists():
        return {"evictedEntries": 0, "evictedBytes": 0, "cacheBytes": 0}

    max_bytes = max_cache_mb * 1024 * 1024
    entries: list[tuple[float, Path, int]] = []
    evicted_entries = 0
    evicted_bytes = 0
    total_bytes = 0

    for boot_dir in sorted(capture_cache_dir.iterdir()):
        if not boot_dir.is_dir() or boot_dir.is_symlink():
            continue
        for key_dir in sorted(boot_dir.iterdir()):
            if not key_dir.is_dir() or key_dir.is_symlink():
                continue
            resolved = key_dir.resolve()
            meta_path = key_dir / META_FILE
            size = _dir_size(key_dir)
            if not meta_path.is_file():
                if resolved not in protected:
                    shutil.rmtree(key_dir, ignore_errors=True)
                    evicted_entries += 1
                    evicted_bytes += size
                else:
                    total_bytes += size
                continue
            try:
                meta = json.loads(meta_path.read_text())
                last_used = float(meta.get("lastUsedAt") or meta_path.stat().st_mtime)
            except (OSError, ValueError):
                if resolved not in protected:
                    shutil.rmtree(key_dir, ignore_errors=True)
                    evicted_entries += 1
                    evicted_bytes += size
                    continue
                last_used = 0.0
            total_bytes += size
            entries.append((last_used, key_dir, size))
        # Remove empty boot directory shell.
        try:
            if not any(boot_dir.iterdir()):
                boot_dir.rmdir()
        except OSError:
            pass

    entries.sort(key=lambda item: item[0])
    for _last_used, key_dir, size in entries:
        if total_bytes <= max_bytes:
            break
        if key_dir.resolve() in protected:
            continue
        shutil.rmtree(key_dir, ignore_errors=True)
        total_bytes -= size
        evicted_entries += 1
        evicted_bytes += size
        parent = key_dir.parent
        try:
            if parent.exists() and not any(parent.iterdir()):
                parent.rmdir()
        except OSError:
            pass

    return {
        "evictedEntries": evicted_entries,
        "evictedBytes": evicted_bytes,
        "cacheBytes": max(total_bytes, 0),
    }


def lookup_capture_cache(
    capture_cache_dir: Path,
    *,
    boot_id: str,
    converter_sha256: str,
    manifest_digest: str,
    now: float | None = None,
) -> dict[str, Any] | None:
    validate_boot_id(boot_id)
    key = capture_key(
        boot_id=boot_id,
        converter_sha256=converter_sha256,
        manifest_digest=manifest_digest,
    )
    entry_dir = capture_cache_dir / boot_id / key
    meta_path = entry_dir / META_FILE
    if not meta_path.is_file():
        return None
    try:
        meta = json.loads(meta_path.read_text())
    except (OSError, ValueError):
        return None
    if meta.get("key") != key or meta.get("bootId") != boot_id:
        return None
    files = meta.get("files") or []
    if not files:
        return None
    for f in files:
        name = str(f.get("name") or "")
        if not SAFE_FILE_RE.fullmatch(name) or ".." in name or not (entry_dir / name).is_file():
            return None
    ts = now if now is not None else time.time()
    meta["lastUsedAt"] = ts
    _atomic_write_json(meta_path, meta)
    try:
        os.utime(entry_dir, (ts, ts))
    except OSError:
        pass
    return {
        "hit": True,
        "bootId": boot_id,
        "key": key,
        "dir": str(entry_dir),
        "bytes": int(meta.get("bytes") or 0),
        "files": files,
    }


def stage_capture_wave(raw_dir: Path, staging_dir: Path, *, compresslevel: int = 1) -> list[dict[str, Any]]:
    """Compress every `.jsonl` in `raw_dir` to `staging_dir/*.jsonl.gz` and delete the raw file."""
    staging_dir.mkdir(parents=True, exist_ok=True)
    added: list[dict[str, Any]] = []
    for raw_path in sorted(raw_dir.glob("*.jsonl")):
        if raw_path.is_symlink() or not raw_path.is_file():
            continue
        gz_name = f"{raw_path.name}.gz"
        if not SAFE_FILE_RE.fullmatch(gz_name) or ".." in gz_name:
            raise CacheError("invalid_object_key", f"unsafe capture filename: {raw_path.name}")
        raw_bytes = raw_path.stat().st_size
        gz_path = staging_dir / gz_name
        tmp = staging_dir / f".{gz_name}.{os.getpid()}.tmp"
        try:
            with raw_path.open("rb") as src, gzip.open(tmp, "wb", compresslevel=compresslevel) as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
            os.replace(tmp, gz_path)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
        raw_path.unlink()
        added.append({"name": gz_name, "rawBytes": raw_bytes, "gzBytes": gz_path.stat().st_size})
    return added


def commit_capture_cache(
    capture_cache_dir: Path,
    staging_dir: Path,
    *,
    boot_id: str,
    converter_sha256: str,
    manifest_digest: str,
    files: Sequence[Mapping[str, Any]],
    max_cache_mb: int = 2048,
    protected_dirs: set[Path] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Atomically commit staged `.jsonl.gz` files if they fit `max_cache_mb`; else stay uncached."""
    validate_boot_id(boot_id)
    key = capture_key(
        boot_id=boot_id,
        converter_sha256=converter_sha256,
        manifest_digest=manifest_digest,
    )
    total_gz_bytes = sum(int(f["gzBytes"]) for f in files)
    max_bytes = max_cache_mb * 1024 * 1024
    if not files or total_gz_bytes > max_bytes:
        return {
            "cached": False,
            "hit": False,
            "bootId": boot_id,
            "key": key,
            "dir": str(staging_dir),
            "bytes": total_gz_bytes,
            "files": list(files),
            "evictedEntries": 0,
            "evictedBytes": 0,
            "cacheBytes": _dir_size(capture_cache_dir) if capture_cache_dir.exists() else 0,
        }

    boot_root = capture_cache_dir / boot_id
    boot_root.mkdir(parents=True, exist_ok=True)
    dest_dir = boot_root / key
    if dest_dir.exists():
        shutil.rmtree(dest_dir)
    # Remove superseded keys for the same boot before placing the new entry.
    for old_key_dir in sorted(boot_root.iterdir()):
        if old_key_dir.is_dir() and not old_key_dir.is_symlink() and old_key_dir.name != key:
            shutil.rmtree(old_key_dir, ignore_errors=True)

    shutil.move(str(staging_dir), str(dest_dir))
    ts = now if now is not None else time.time()
    _atomic_write_json(
        dest_dir / META_FILE,
        {
            "version": 1,
            "bootId": boot_id,
            "key": key,
            "converterSha256": converter_sha256,
            "manifestDigest": manifest_digest,
            "bytes": total_gz_bytes,
            "files": list(files),
            "lastUsedAt": ts,
        },
    )
    protected = set(protected_dirs or set())
    protected.add(dest_dir)
    evicted = evict_lru_capture_cache(
        capture_cache_dir,
        max_cache_mb=max_cache_mb,
        protected_dirs=protected,
    )
    return {
        "cached": True,
        "hit": False,
        "bootId": boot_id,
        "key": key,
        "dir": str(dest_dir),
        "bytes": total_gz_bytes,
        "files": list(files),
        **evicted,
    }


def plan_replay_waves(entries: Sequence[Mapping[str, Any]], *, wave_mb: int) -> list[list[dict[str, Any]]]:
    """Pack `.jsonl.gz` files across selected boots into waves bounded by uncompressed `wave_mb`."""
    if wave_mb < 1:
        raise CacheError("invalid_request", "wave_mb must be at least 1")
    wave_bytes = wave_mb * 1024 * 1024
    items: list[dict[str, Any]] = []
    for entry in entries:
        boot_id = validate_boot_id(str(entry["bootId"]))
        entry_dir = Path(entry["dir"])
        for f in entry.get("files") or []:
            name = str(f["name"])
            if not SAFE_FILE_RE.fullmatch(name):
                raise CacheError("invalid_object_key", f"unsafe capture name: {name}")
            items.append(
                {
                    "bootId": boot_id,
                    "src": str(entry_dir / name),
                    "outName": f"{boot_id}__{name[:-3]}",  # unique across boots; preserves event slug suffix
                    "rawBytes": int(f.get("rawBytes") or 0),
                }
            )
    items.sort(key=lambda x: x["outName"])
    waves: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    cur_bytes = 0
    for item in items:
        if cur and cur_bytes + item["rawBytes"] > wave_bytes:
            waves.append(cur)
            cur = []
            cur_bytes = 0
        cur.append(item)
        cur_bytes += item["rawBytes"]
    if cur:
        waves.append(cur)
    return waves


def materialize_wave(wave: Sequence[Mapping[str, Any]], dest_dir: Path) -> int:
    """Decompress one wave's `.jsonl.gz` files into `dest_dir/*.jsonl`."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    total_raw = 0
    for item in wave:
        src = Path(str(item["src"]))
        out_name = str(item["outName"])
        if not out_name.endswith(".jsonl") or "/" in out_name or ".." in out_name:
            raise CacheError("invalid_object_key", f"unsafe materialized filename: {out_name}")
        dest = dest_dir / out_name
        tmp = dest_dir / f".{out_name}.{os.getpid()}.tmp"
        try:
            with gzip.open(src, "rb") as gz, tmp.open("wb") as out:
                shutil.copyfileobj(gz, out, length=1024 * 1024)
            os.replace(tmp, dest)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
        total_raw += dest.stat().st_size
    return total_raw


def run_cli(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Manage persistent capture cache and parity markers.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pp = sub.add_parser("parity-plan")
    pp.add_argument("--sync-json", required=True)
    pp.add_argument("--parity-dir", required=True)
    pp.add_argument("--replay-tape", required=True)
    pp.add_argument("--nautilus-version", required=True)
    pp.add_argument("--skip-parity", choices=("true", "false"), default="false")
    pp.add_argument("--force-parity", choices=("true", "false"), default="false")

    pr = sub.add_parser("parity-record")
    pr.add_argument("--plan-json", required=True)
    pr.add_argument("--parity-dir", required=True)
    pr.add_argument("--replay-tape", required=True)
    pr.add_argument("--nautilus-version", required=True)
    pr.add_argument("--report-json", required=True)
    pr.add_argument("--parity-exit", type=int, required=True)

    cl = sub.add_parser("capture-lookup")
    cl.add_argument("--capture-dir", required=True)
    cl.add_argument("--boot-id", required=True)
    cl.add_argument("--converter", required=True)
    cl.add_argument("--manifest-digest", required=True)

    cs = sub.add_parser("capture-stage-wave")
    cs.add_argument("--raw-dir", required=True)
    cs.add_argument("--staging-dir", required=True)
    cs.add_argument("--manifest", required=True)

    cc = sub.add_parser("capture-commit")
    cc.add_argument("--capture-dir", required=True)
    cc.add_argument("--staging-dir", required=True)
    cc.add_argument("--boot-id", required=True)
    cc.add_argument("--converter", required=True)
    cc.add_argument("--manifest-digest", required=True)
    cc.add_argument("--manifest", required=True)
    cc.add_argument("--max-cache-mb", type=int, default=2048)
    cc.add_argument("--protected-json", default="")

    ce = sub.add_parser("capture-evict")
    ce.add_argument("--capture-dir", required=True)
    ce.add_argument("--max-cache-mb", type=int, default=2048)

    rp = sub.add_parser("replay-plan")
    rp.add_argument("--entries-json", required=True)
    rp.add_argument("--wave-mb", type=int, required=True)

    mw = sub.add_parser("materialize-wave")
    mw.add_argument("--wave-json", required=True)
    mw.add_argument("--out-dir", required=True)

    args = ap.parse_args(argv)
    try:
        if args.cmd == "parity-plan":
            sync_data = json.loads(Path(args.sync_json).read_text())
            out = plan_parity(
                sync_data.get("roots") or [],
                Path(args.parity_dir),
                nautilus_version=args.nautilus_version,
                replay_tape_sha256=sha256_file(Path(args.replay_tape)),
                skip_parity=args.skip_parity == "true",
                force_parity=args.force_parity == "true",
            )
        elif args.cmd == "parity-record":
            plan_data = json.loads(Path(args.plan_json).read_text())
            report_path = Path(args.report_json)
            report = json.loads(report_path.read_text()) if report_path.is_file() else None
            written = record_parity_markers(
                plan_data.get("bootsToRun") or [],
                Path(args.parity_dir),
                nautilus_version=args.nautilus_version,
                replay_tape_sha256=sha256_file(Path(args.replay_tape)),
                report=report,
                parity_exit=args.parity_exit,
            )
            out = {"written": written}
        elif args.cmd == "capture-lookup":
            hit = lookup_capture_cache(
                Path(args.capture_dir),
                boot_id=args.boot_id,
                converter_sha256=sha256_file(Path(args.converter)),
                manifest_digest=args.manifest_digest,
            )
            out = hit if hit is not None else {"hit": False}
        elif args.cmd == "capture-stage-wave":
            manifest_path = Path(args.manifest)
            existing = json.loads(manifest_path.read_text()) if manifest_path.is_file() else []
            added = stage_capture_wave(Path(args.raw_dir), Path(args.staging_dir))
            merged = existing + added
            manifest_path.write_text(json.dumps(merged, separators=(",", ":")))
            out = {"added": len(added), "totalFiles": len(merged)}
        elif args.cmd == "capture-commit":
            files = json.loads(Path(args.manifest).read_text())
            protected: set[Path] = set()
            if args.protected_json and Path(args.protected_json).is_file():
                for e in json.loads(Path(args.protected_json).read_text()):
                    if e.get("dir"):
                        protected.add(Path(str(e["dir"])))
            out = commit_capture_cache(
                Path(args.capture_dir),
                Path(args.staging_dir),
                boot_id=args.boot_id,
                converter_sha256=sha256_file(Path(args.converter)),
                manifest_digest=args.manifest_digest,
                files=files,
                max_cache_mb=args.max_cache_mb,
                protected_dirs=protected,
            )
        elif args.cmd == "capture-evict":
            out = evict_lru_capture_cache(
                Path(args.capture_dir),
                max_cache_mb=args.max_cache_mb,
            )
        elif args.cmd == "replay-plan":
            entries = json.loads(Path(args.entries_json).read_text())
            waves = plan_replay_waves(entries, wave_mb=args.wave_mb)
            out = {"waves": waves}
        else:
            wave = json.loads(Path(args.wave_json).read_text())
            raw_bytes = materialize_wave(wave, Path(args.out_dir))
            out = {"rawBytes": raw_bytes, "files": len(wave)}
        print(json.dumps(out))
        return 0
    except CacheError as exc:
        print(json.dumps({"errorCode": exc.code, "message": str(exc)}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(run_cli())
