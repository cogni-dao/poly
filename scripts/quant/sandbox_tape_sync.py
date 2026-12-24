#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""
Paginated, disk-bounded read-only market-tape sync for sandbox backtests (task.1791071242).

Reads credentials strictly from the sandbox lease environment:
  POLY_TAPE_S3_ENDPOINT
  POLY_TAPE_S3_BUCKET
  POLY_TAPE_S3_READ_KEY_ID
  POLY_TAPE_S3_READ_SECRET

Never prints credential values. Fails closed if any variable is missing,
if a prefix or boot id contains unexpected characters, or if syncing would
breach the configured tape-size or free-disk budgets.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

ENV_PREFIX_RE = re.compile(r"^[A-Za-z0-9._-]+/$")
BOOT_ID_RE = re.compile(r"^[A-Za-z0-9._-]*$")
PART_RE = re.compile(r"^[A-Za-z0-9._-]+$")
REQUIRED_ENV = (
    "POLY_TAPE_S3_ENDPOINT",
    "POLY_TAPE_S3_BUCKET",
    "POLY_TAPE_S3_READ_KEY_ID",
    "POLY_TAPE_S3_READ_SECRET",
)


class TapeSyncError(RuntimeError):
    """Typed failure with a safe error code suitable for status.json."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def validate_tape_env(env: Mapping[str, str]) -> dict[str, str]:
    missing = [name for name in REQUIRED_ENV if not (env.get(name) or "").strip()]
    if missing:
        raise TapeSyncError(
            "tape_credentials_missing",
            f"missing required tape env vars: {', '.join(missing)}",
        )
    return {name: env[name].strip() for name in REQUIRED_ENV}


def validate_selectors(
    env_prefix: str,
    boot_id: str,
    since_hours: int,
    max_roots: int,
    max_tape_mb: int = 3072,
) -> None:
    if not ENV_PREFIX_RE.fullmatch(env_prefix) or ".." in env_prefix:
        raise TapeSyncError("invalid_request", "env_prefix must match ^[A-Za-z0-9._-]+/$ without '..'")
    if not BOOT_ID_RE.fullmatch(boot_id) or ".." in boot_id:
        raise TapeSyncError("invalid_request", "boot_id contains invalid characters")
    if since_hours < 0 or since_hours > 720:
        raise TapeSyncError("invalid_request", "since_hours must be between 0 and 720")
    if max_roots < 1 or max_roots > 200:
        raise TapeSyncError("invalid_request", "max_roots must be between 1 and 200")
    if max_tape_mb < 1:
        raise TapeSyncError("invalid_request", "max_tape_mb must be at least 1")


def safe_object_relpath(key: str, root: str) -> Path:
    prefix = f"{root}/"
    if not key.startswith(prefix):
        raise TapeSyncError("invalid_object_key", "object key escaped root prefix")
    rel = key[len(prefix) :]
    parts = rel.split("/")
    if not rel or any(part in ("", ".", "..") or "\x00" in part for part in parts):
        raise TapeSyncError("invalid_object_key", "object key contains unsafe path segment")
    return Path(*parts)


def make_s3_client(cfg: Mapping[str, str]) -> Any:
    import boto3
    from botocore.config import Config

    return boto3.client(
        "s3",
        endpoint_url=cfg["POLY_TAPE_S3_ENDPOINT"],
        aws_access_key_id=cfg["POLY_TAPE_S3_READ_KEY_ID"],
        aws_secret_access_key=cfg["POLY_TAPE_S3_READ_SECRET"],
        region_name="auto",
        config=Config(retries={"max_attempts": 3, "mode": "standard"}, connect_timeout=15, read_timeout=60),
    )


def list_all_objects(client: Any, bucket: str, prefix: str) -> list[dict[str, Any]]:
    objects: list[dict[str, Any]] = []
    if hasattr(client, "get_paginator"):
        paginator = client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
            objects.extend(page.get("Contents") or [])
        return objects

    token: str | None = None
    while True:
        kwargs: dict[str, Any] = {"Bucket": bucket, "Prefix": prefix}
        if token:
            kwargs["ContinuationToken"] = token
        page = client.list_objects_v2(**kwargs)
        objects.extend(page.get("Contents") or [])
        if not page.get("IsTruncated"):
            break
        token = page.get("NextContinuationToken")
        if not token:
            break
    return objects


def _parse_dt(value: Any) -> dt.datetime:
    if isinstance(value, dt.datetime):
        return value if value.tzinfo else value.replace(tzinfo=dt.timezone.utc)
    return dt.datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(dt.timezone.utc)


def _iso_utc(value: Any) -> str:
    return _parse_dt(value).isoformat().replace("+00:00", "Z")


def select_roots(
    objects: Iterable[Mapping[str, Any]],
    *,
    env_prefix: str,
    boot_id: str,
    since_hours: int,
    max_roots: int = 200,
    max_tape_mb: int = 3072,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    validate_selectors(env_prefix, boot_id, since_hours, max_roots, max_tape_mb)
    ref_now = now or dt.datetime.now(dt.timezone.utc)
    cutoff = ref_now - dt.timedelta(hours=since_hours) if since_hours > 0 else None
    max_tape_bytes = max_tape_mb * 1024 * 1024

    grouped: dict[str, dict[str, Any]] = {}
    for obj in objects:
        key = str(obj.get("Key") or "")
        if key.endswith("/"):
            continue
        parts = key.split("/")
        if len(parts) < 4:
            continue
        if boot_id and parts[1] != boot_id:
            continue
        if not PART_RE.fullmatch(parts[0]) or not PART_RE.fullmatch(parts[1]) or ".." in parts[0] or ".." in parts[1]:
            continue
        if f"{parts[0]}/" != env_prefix:
            continue
        root = f"{parts[0]}/{parts[1]}"
        newest_dt = _parse_dt(obj["LastModified"])
        newest = _iso_utc(newest_dt)
        size = int(obj.get("Size") or 0)
        entry = grouped.setdefault(
            root,
            {"root": root, "objects": 0, "bytes": 0, "newestDt": newest_dt, "newest": newest, "items": []},
        )
        entry["objects"] += 1
        entry["bytes"] += size
        if newest_dt > entry["newestDt"]:
            entry["newestDt"] = newest_dt
            entry["newest"] = newest
        entry["items"].append({"key": key, "size": size, "lastModified": newest})

    in_window = [
        entry
        for entry in grouped.values()
        if cutoff is None or entry["newestDt"] >= cutoff
    ]
    in_window.sort(key=lambda item: (item["newestDt"], item["root"]), reverse=True)
    skipped_over_budget = 0
    if boot_id:
        chosen = in_window[:max_roots]
    else:
        chosen = []
        selected_bytes = 0
        for entry in in_window:
            if len(chosen) >= max_roots:
                break
            if selected_bytes + entry["bytes"] > max_tape_bytes:
                skipped_over_budget += 1
                continue
            chosen.append(entry)
            selected_bytes += entry["bytes"]
        if in_window and not chosen:
            raise TapeSyncError(
                "tape_budget_exceeded",
                f"every boot root in window exceeds max_tape_mb ({max_tape_mb} MiB)",
            )

    return {
        "envPrefix": env_prefix,
        "bootId": boot_id,
        "sinceHours": since_hours,
        "maxRoots": max_roots,
        "maxTapeMb": max_tape_mb,
        "totalRoots": len(grouped),
        "inWindowRoots": len(in_window),
        "skippedOverBudgetRoots": skipped_over_budget,
        "selectedRoots": [
            {k: entry[k] for k in ("root", "objects", "bytes", "newest")} for entry in chosen
        ],
        "selectedBytes": sum(entry["bytes"] for entry in chosen),
        "selectedObjects": sum(entry["objects"] for entry in chosen),
        "_items": {entry["root"]: entry["items"] for entry in chosen},
    }


def _default_free_mb(path: Path) -> int:
    probe = path if path.exists() else path.parent
    probe.mkdir(parents=True, exist_ok=True)
    usage = shutil.disk_usage(probe)
    return usage.free // (1024 * 1024)


def sync_selected_roots(
    client: Any,
    bucket: str,
    selection: Mapping[str, Any],
    out_dir: Path,
    *,
    max_tape_mb: int = 3072,
    min_free_mb: int = 1024,
    free_mb_fn: Callable[[Path], int] = _default_free_mb,
) -> dict[str, Any]:
    if not selection["selectedRoots"]:
        raise TapeSyncError("no_tape_roots", "no boot roots matched the requested window")

    max_tape_bytes = max_tape_mb * 1024 * 1024
    projected = int(selection["selectedBytes"])
    if projected > max_tape_bytes:
        raise TapeSyncError(
            "tape_budget_exceeded",
            f"selected tape ({projected} bytes) exceeds max_tape_mb ({max_tape_mb} MiB)",
        )

    out_dir.mkdir(parents=True, exist_ok=True)
    downloaded_objects = 0
    downloaded_bytes = 0
    reused_objects = 0

    for root_info in selection["selectedRoots"]:
        root = root_info["root"]
        root_dir = out_dir / root
        for item in selection["_items"][root]:
            key = item["key"]
            size = int(item["size"])
            rel = safe_object_relpath(key, root)
            dest = root_dir / rel
            if dest.exists() and dest.stat().st_size == size:
                reused_objects += 1
                continue
            free_mb = free_mb_fn(out_dir)
            size_mb = (size + (1024 * 1024) - 1) // (1024 * 1024)
            if free_mb - size_mb < min_free_mb:
                raise TapeSyncError(
                    "disk_headroom_low",
                    f"free disk ({free_mb} MiB) would drop below min_free_mb ({min_free_mb} MiB)",
                )
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(f".{dest.name}.part")
            try:
                client.download_file(bucket, key, str(tmp))
                tmp.replace(dest)
            finally:
                if tmp.exists():
                    tmp.unlink(missing_ok=True)
            downloaded_objects += 1
            downloaded_bytes += size

    return {
        "envPrefix": selection["envPrefix"],
        "roots": selection["selectedRoots"],
        "totalRoots": selection["totalRoots"],
        "inWindowRoots": selection["inWindowRoots"],
        "selectedBytes": selection["selectedBytes"],
        "selectedObjects": selection["selectedObjects"],
        "downloadedObjects": downloaded_objects,
        "downloadedBytes": downloaded_bytes,
        "reusedObjects": reused_objects,
        "outDir": str(out_dir),
    }


def run_cli(
    argv: list[str] | None = None,
    *,
    env: Mapping[str, str] | None = None,
    client_factory: Callable[[Mapping[str, str]], Any] = make_s3_client,
    free_mb_fn: Callable[[Path], int] = _default_free_mb,
) -> int:
    ap = argparse.ArgumentParser(description="List or sync market-tape roots for sandbox backtest.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    for name in ("list", "sync"):
        p = sub.add_parser(name)
        p.add_argument("--env-prefix", default="preview/")
        p.add_argument("--boot-id", default="")
        p.add_argument("--since-hours", type=int, default=24)
        p.add_argument("--max-roots", type=int, default=200)
        p.add_argument("--max-tape-mb", type=int, default=3072)
        if name == "sync":
            p.add_argument("--out", required=True)
            p.add_argument("--min-free-mb", type=int, default=1024)

    args = ap.parse_args(argv)
    try:
        cfg = validate_tape_env(env if env is not None else os.environ)
        validate_selectors(args.env_prefix, args.boot_id, args.since_hours, args.max_roots, args.max_tape_mb)
        client = client_factory(cfg)
        objs = list_all_objects(client, cfg["POLY_TAPE_S3_BUCKET"], args.env_prefix)
        selection = select_roots(
            objs,
            env_prefix=args.env_prefix,
            boot_id=args.boot_id,
            since_hours=args.since_hours,
            max_roots=args.max_roots,
            max_tape_mb=args.max_tape_mb,
        )
        if args.cmd == "list":
            out = {k: v for k, v in selection.items() if k != "_items"}
        else:
            out = sync_selected_roots(
                client,
                cfg["POLY_TAPE_S3_BUCKET"],
                selection,
                Path(args.out),
                max_tape_mb=args.max_tape_mb,
                min_free_mb=args.min_free_mb,
                free_mb_fn=free_mb_fn,
            )
        print(json.dumps(out))
        return 0
    except TapeSyncError as exc:
        print(json.dumps({"errorCode": exc.code, "message": str(exc)}), file=sys.stderr)
        return 2 if exc.code == "tape_credentials_missing" else 1
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"errorCode": "tape_sync_failed", "message": type(exc).__name__}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(run_cli())
