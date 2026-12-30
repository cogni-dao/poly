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
from concurrent.futures import ThreadPoolExecutor, as_completed
import datetime as dt
import hashlib
import json
import os
import random
import re
import shutil
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

CACHE_META_FILE = ".cache-meta.json"
DEFAULT_MAX_WORKERS = 32
MAX_ALLOWED_WORKERS = 64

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
    if env_prefix == "./" or not ENV_PREFIX_RE.fullmatch(env_prefix) or ".." in env_prefix:
        raise TapeSyncError("invalid_request", "env_prefix must match ^[A-Za-z0-9._-]+/$ without '.' or '..'")
    if boot_id == "." or not BOOT_ID_RE.fullmatch(boot_id) or ".." in boot_id:
        raise TapeSyncError("invalid_request", "boot_id contains invalid characters")
    if since_hours < 0 or since_hours > 720:
        raise TapeSyncError("invalid_request", "since_hours must be between 0 and 720")
    if max_roots < 1 or max_roots > 200:
        raise TapeSyncError("invalid_request", "max_roots must be between 1 and 200")
    if max_tape_mb < 1:
        raise TapeSyncError("invalid_request", "max_tape_mb must be at least 1")


def validate_max_workers(max_workers: int) -> int:
    if isinstance(max_workers, bool) or not isinstance(max_workers, int) or max_workers < 1 or max_workers > MAX_ALLOWED_WORKERS:
        raise TapeSyncError(
            "invalid_request",
            f"max_workers must be between 1 and {MAX_ALLOWED_WORKERS}",
        )
    return max_workers


def safe_object_relpath(key: str, root: str) -> Path:
    prefix = f"{root}/"
    if not key.startswith(prefix):
        raise TapeSyncError("invalid_object_key", "object key escaped root prefix")
    rel = key[len(prefix) :]
    parts = rel.split("/")
    if not rel or any(part in ("", ".", "..") or "\x00" in part for part in parts):
        raise TapeSyncError("invalid_object_key", "object key contains unsafe path segment")
    return Path(*parts)


def make_s3_client(cfg: Mapping[str, str], *, max_workers: int = DEFAULT_MAX_WORKERS) -> Any:
    workers = validate_max_workers(max_workers)
    import boto3
    from botocore.config import Config

    return boto3.client(
        "s3",
        endpoint_url=cfg["POLY_TAPE_S3_ENDPOINT"],
        aws_access_key_id=cfg["POLY_TAPE_S3_READ_KEY_ID"],
        aws_secret_access_key=cfg["POLY_TAPE_S3_READ_SECRET"],
        region_name="auto",
        config=Config(
            retries={"max_attempts": 2, "mode": "standard"},
            connect_timeout=15,
            read_timeout=60,
            max_pool_connections=max(32, workers + 8),
        ),
    )


_UNSET: Any = object()


def _default_transfer_config() -> Any | None:
    try:
        from boto3.s3.transfer import TransferConfig
    except ImportError:
        return None
    return TransferConfig(max_concurrency=1)


RETRYABLE_S3_CODES = frozenset({
    "ServiceUnavailable",
    "SlowDown",
    "RequestTimeout",
    "RequestTimeoutException",
    "InternalError",
    "Throttling",
    "ThrottlingException",
})
RETRYABLE_HTTP_STATUSES = frozenset({408, 429, 500, 502, 503, 504})
NON_RETRYABLE_HTTP_STATUSES = frozenset({400, 401, 403, 404, 405, 412, 416})


def _is_retryable_download_error(exc: BaseException) -> bool:
    response = getattr(exc, "response", None)
    if isinstance(response, Mapping):
        err = response.get("Error") or {}
        if isinstance(err, Mapping) and str(err.get("Code") or "") in RETRYABLE_S3_CODES:
            return True
        meta = response.get("ResponseMetadata") or {}
        status = meta.get("HTTPStatusCode") if isinstance(meta, Mapping) else None
        if status in RETRYABLE_HTTP_STATUSES:
            return True
        if status in NON_RETRYABLE_HTTP_STATUSES:
            return False
    msg = str(exc)
    exc_name = type(exc).__name__
    retryable_names = (
        "ReadTimeoutError",
        "ConnectTimeoutError",
        "IncompleteRead",
        "IncompleteReadError",
        "ConnectionClosedError",
        "EndpointConnectionError",
        "ResponseStreamingError",
        "ChunkedEncodingError",
        "ProtocolError",
        "RemoteDisconnected",
        "BrokenPipeError",
        "ConnectionAbortedError",
        "TimeoutError",
        "ConnectionResetError",
    )
    if exc_name in retryable_names or isinstance(
        exc, (TimeoutError, ConnectionResetError, BrokenPipeError, ConnectionAbortedError)
    ):
        return True
    return any(
        token in msg
        for token in (
            "ServiceUnavailable",
            "SlowDown",
            "Reduce your rate",
            "RequestTimeout",
            "IncompleteRead",
            "ConnectionResetError",
            "ReadTimeoutError",
            "ConnectTimeoutError",
            "ConnectionClosedError",
            "ResponseStreamingError",
            "ChunkedEncodingError",
        )
    )


def download_object_with_retry(
    client: Any,
    bucket: str,
    key: str,
    tmp: Path,
    *,
    expected_size: int | None = None,
    max_attempts: int = 5,
    base_delay_s: float = 0.5,
    max_delay_s: float = 15.0,
    sleep_fn: Callable[[float], None] = time.sleep,
    jitter_fn: Callable[[], float] = random.random,
    transfer_config: Any = _UNSET,
) -> None:
    """Download one object in 1 RTT via `get_object` (fallback `download_file`) with bounded jittered backoff."""
    use_get_object = hasattr(client, "get_object")
    cfg = None if use_get_object else (_default_transfer_config() if transfer_config is _UNSET else transfer_config)
    for attempt in range(1, max_attempts + 1):
        if tmp.exists():
            tmp.unlink(missing_ok=True)
        try:
            if use_get_object:
                resp = client.get_object(Bucket=bucket, Key=key)
                body = resp["Body"]
                written = 0
                try:
                    with tmp.open("wb") as fh:
                        if hasattr(body, "iter_chunks"):
                            for chunk in body.iter_chunks(chunk_size=65536):
                                if chunk:
                                    fh.write(chunk)
                                    written += len(chunk)
                        else:
                            while True:
                                chunk = body.read(65536)
                                if not chunk:
                                    break
                                fh.write(chunk)
                                written += len(chunk)
                finally:
                    if hasattr(body, "close"):
                        body.close()
                if expected_size is not None and written != expected_size:
                    tmp.unlink(missing_ok=True)
                    raise OSError(f"IncompleteRead: expected {expected_size} bytes, got {written}")
            elif cfg is not None:
                client.download_file(bucket, key, str(tmp), Config=cfg)
            else:
                client.download_file(bucket, key, str(tmp))
            return
        except Exception as exc:  # noqa: BLE001
            if tmp.exists():
                tmp.unlink(missing_ok=True)
            if attempt >= max_attempts or not _is_retryable_download_error(exc):
                raise
            delay = min(max_delay_s, base_delay_s * (2 ** (attempt - 1)))
            sleep_fn(delay * (0.5 + 0.5 * jitter_fn()))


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


def list_env_objects(
    client: Any,
    bucket: str,
    prefix: str,
    *,
    max_workers: int = DEFAULT_MAX_WORKERS,
) -> list[dict[str, Any]]:
    """List `<env>/` by discovering boot `CommonPrefixes` first, then fanning out per-boot listings."""
    workers = validate_max_workers(max_workers)
    objects: list[dict[str, Any]] = []
    boot_prefixes: list[str] = []
    if hasattr(client, "get_paginator"):
        paginator = client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=bucket, Prefix=prefix, Delimiter="/"):
            objects.extend(page.get("Contents") or [])
            for cp in page.get("CommonPrefixes") or []:
                cp_prefix = str(cp.get("Prefix") or "")
                if cp_prefix:
                    boot_prefixes.append(cp_prefix)
    else:
        token: str | None = None
        while True:
            kwargs: dict[str, Any] = {"Bucket": bucket, "Prefix": prefix, "Delimiter": "/"}
            if token:
                kwargs["ContinuationToken"] = token
            page = client.list_objects_v2(**kwargs)
            objects.extend(page.get("Contents") or [])
            for cp in page.get("CommonPrefixes") or []:
                cp_prefix = str(cp.get("Prefix") or "")
                if cp_prefix:
                    boot_prefixes.append(cp_prefix)
            if not page.get("IsTruncated"):
                break
            token = page.get("NextContinuationToken")
            if not token:
                break

    if not boot_prefixes:
        return objects

    unique_prefixes = sorted(set(boot_prefixes))
    list_workers = min(16, workers, len(unique_prefixes))
    if list_workers <= 1 or len(unique_prefixes) == 1:
        for cp_prefix in unique_prefixes:
            objects.extend(list_all_objects(client, bucket, cp_prefix))
        return objects

    by_prefix: dict[str, list[dict[str, Any]]] = {}
    with ThreadPoolExecutor(max_workers=list_workers) as executor:
        fut_to_prefix = {
            executor.submit(list_all_objects, client, bucket, cp_prefix): cp_prefix
            for cp_prefix in unique_prefixes
        }
        for fut in as_completed(fut_to_prefix):
            cp_prefix = fut_to_prefix[fut]
            by_prefix[cp_prefix] = fut.result()
    for cp_prefix in unique_prefixes:
        objects.extend(by_prefix[cp_prefix])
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
        if (
            parts[0] == "."
            or parts[1] == "."
            or not PART_RE.fullmatch(parts[0])
            or not PART_RE.fullmatch(parts[1])
            or ".." in parts[0]
            or ".." in parts[1]
        ):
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
        entry["items"].append({
            "key": key,
            "size": size,
            "etag": _norm_etag(obj.get("ETag")),
            "lastModified": newest,
        })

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


def _norm_etag(value: Any) -> str:
    return str(value or "").strip().strip('"')


def compute_manifest_digest(items: Iterable[Mapping[str, Any]], root: str) -> str:
    rows = sorted(
        [
            [
                str(safe_object_relpath(str(item["key"]), root)),
                int(item["size"]),
                _norm_etag(item.get("etag")),
            ]
            for item in items
        ]
    )
    payload = json.dumps({"v": 1, "root": root, "items": rows}, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _dir_size(path: Path) -> int:
    total = 0
    for walk_root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += (Path(walk_root) / name).stat().st_size
            except OSError:
                continue
    return total


def _write_cache_meta(root_dir: Path, payload: Mapping[str, Any]) -> None:
    root_dir.mkdir(parents=True, exist_ok=True)
    meta_path = root_dir / CACHE_META_FILE
    tmp = root_dir / f".{CACHE_META_FILE}.{os.getpid()}.tmp"
    try:
        tmp.write_text(json.dumps(payload, sort_keys=True, separators=(",", ":")))
        os.replace(tmp, meta_path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def _read_cache_meta(root_dir: Path) -> dict[str, Any]:
    meta_path = root_dir / CACHE_META_FILE
    if not meta_path.is_file():
        return {}
    try:
        data = json.loads(meta_path.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def evict_lru_tape_cache(
    cache_dir: Path,
    *,
    max_cache_mb: int = 4096,
    protected_roots: set[str] | None = None,
) -> dict[str, Any]:
    """LRU-evict cached `<env>/<bootId>` directories down to `max_cache_mb`."""
    if not cache_dir.exists():
        return {"evictedRoots": 0, "evictedBytes": 0, "cacheBytes": 0}
    max_bytes = max(max_cache_mb, 0) * 1024 * 1024
    protected = set(protected_roots or set())
    entries: list[tuple[float, str, Path, int]] = []
    total_bytes = 0

    for env_dir in sorted(cache_dir.iterdir()):
        if not env_dir.is_dir() or env_dir.is_symlink():
            continue
        for boot_dir in sorted(env_dir.iterdir()):
            if not boot_dir.is_dir() or boot_dir.is_symlink():
                continue
            root_key = f"{env_dir.name}/{boot_dir.name}"
            meta = _read_cache_meta(boot_dir)
            try:
                last_used = float(meta.get("lastUsedAt") or boot_dir.stat().st_mtime)
            except (OSError, ValueError):
                last_used = 0.0
            size = _dir_size(boot_dir)
            total_bytes += size
            entries.append((last_used, root_key, boot_dir, size))

    entries.sort(key=lambda item: (item[0], item[1]))
    evicted_roots = 0
    evicted_bytes = 0
    for _last_used, root_key, boot_dir, size in entries:
        if total_bytes <= max_bytes:
            break
        if root_key in protected:
            continue
        shutil.rmtree(boot_dir, ignore_errors=True)
        total_bytes -= size
        evicted_roots += 1
        evicted_bytes += size
        try:
            if boot_dir.parent.exists() and not any(boot_dir.parent.iterdir()):
                boot_dir.parent.rmdir()
        except OSError:
            pass

    return {
        "evictedRoots": evicted_roots,
        "evictedBytes": evicted_bytes,
        "cacheBytes": max(total_bytes, 0),
    }


def _default_free_mb(path: Path) -> int:
    probe = path if path.exists() else path.parent
    probe.mkdir(parents=True, exist_ok=True)
    usage = shutil.disk_usage(probe)
    return usage.free // (1024 * 1024)


def _dedupe_root_items(items: Iterable[Mapping[str, Any]], root: str) -> list[tuple[str, str, int, str]]:
    """Validate and deduplicate root items by relative path so workers never race on the same file."""
    deduped: dict[str, tuple[str, str, int, str]] = {}
    for item in items:
        key = str(item["key"])
        size = int(item["size"])
        etag = _norm_etag(item.get("etag"))
        rel_str = str(safe_object_relpath(key, root))
        existing = deduped.get(rel_str)
        if existing is not None:
            if existing[2] != size or existing[3] != etag:
                raise TapeSyncError("invalid_object_key", f"conflicting duplicate object key: {rel_str}")
            continue
        deduped[rel_str] = (key, rel_str, size, etag)
    return list(deduped.values())


def normalize_protected_root(raw: str, out_dir: Path) -> str:
    """Normalize `--protected-root` (`<env>/<bootId>` or path inside `out_dir`) to `<env>/<bootId>`."""
    text = raw.strip().rstrip("/")
    if not text:
        raise TapeSyncError("invalid_request", "protected root must be non-empty")
    if os.path.isabs(text):
        try:
            rel = Path(text).resolve().relative_to(out_dir.resolve()).as_posix()
        except ValueError as exc:
            raise TapeSyncError(
                "invalid_request",
                "protected root path must reside inside out_dir",
            ) from exc
        text = rel
    parts = text.split("/")
    if (
        len(parts) != 2
        or not PART_RE.fullmatch(parts[0])
        or not PART_RE.fullmatch(parts[1])
        or ".." in parts
        or "." in parts
    ):
        raise TapeSyncError(
            "invalid_request",
            f"protected root must look like <env>/<bootId>: {raw}",
        )
    return f"{parts[0]}/{parts[1]}"


def sync_selected_roots(
    client: Any,
    bucket: str,
    selection: Mapping[str, Any],
    out_dir: Path,
    *,
    max_tape_mb: int = 3072,
    max_cache_mb: int = 4096,
    min_free_mb: int = 1024,
    max_workers: int = DEFAULT_MAX_WORKERS,
    protected_roots: Iterable[str] = (),
    free_mb_fn: Callable[[Path], int] = _default_free_mb,
    now_fn: Callable[[], float] = time.time,
    sleep_fn: Callable[[float], None] = time.sleep,
    jitter_fn: Callable[[], float] = random.random,
) -> dict[str, Any]:
    workers = validate_max_workers(max_workers)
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
    protected = {str(r["root"]) for r in selection["selectedRoots"]}
    for extra in protected_roots:
        protected.add(normalize_protected_root(extra, out_dir))
    # Pre-evict stale cache entries if already over budget before downloading new objects.
    evict_stats = evict_lru_tape_cache(out_dir, max_cache_mb=max_cache_mb, protected_roots=protected)
    evicted_roots = evict_stats["evictedRoots"]
    evicted_bytes = evict_stats["evictedBytes"]

    transfer_cfg = _default_transfer_config()
    downloaded_objects = 0
    downloaded_bytes = 0
    reused_objects = 0
    reused_bytes = 0
    roots_out: list[dict[str, Any]] = []

    for root_info in selection["selectedRoots"]:
        root = str(root_info["root"])
        boot_id = root.split("/", 1)[1]
        root_dir = out_dir / root
        unique_items = _dedupe_root_items(selection["_items"][root], root)
        manifest_digest = compute_manifest_digest(
            ({"key": k, "size": s, "etag": e} for k, _rel, s, e in unique_items),
            root,
        )
        prev_meta = _read_cache_meta(root_dir)
        prev_etags = prev_meta.get("etagByRel") if isinstance(prev_meta.get("etagByRel"), dict) else {}
        next_etags: dict[str, str] = {}

        # Remove stray `.part` files left by a SIGKILL/OOM inside this cached root.
        if root_dir.exists():
            for part_file in root_dir.rglob("*.part"):
                part_file.unlink(missing_ok=True)

        missing: list[tuple[str, str, int, str, Path]] = []
        for key, rel_str, size, etag in unique_items:
            dest = root_dir / rel_str
            cached_etag = _norm_etag(prev_etags.get(rel_str))
            etag_ok = (not etag) or (cached_etag == etag)
            if dest.exists() and dest.stat().st_size == size and etag_ok:
                reused_objects += 1
                reused_bytes += size
                if etag:
                    next_etags[rel_str] = etag
                elif cached_etag:
                    next_etags[rel_str] = cached_etag
                continue
            missing.append((key, rel_str, size, etag, dest))

        if missing:
            missing_bytes = sum(entry[2] for entry in missing)
            needed_mb = (missing_bytes + (1024 * 1024) - 1) // (1024 * 1024)
            free_mb = free_mb_fn(out_dir)
            if free_mb - needed_mb < min_free_mb:
                reclaimed = evict_lru_tape_cache(out_dir, max_cache_mb=0, protected_roots=protected)
                evicted_roots += reclaimed["evictedRoots"]
                evicted_bytes += reclaimed["evictedBytes"]
                free_mb = free_mb_fn(out_dir)
            if free_mb - needed_mb < min_free_mb:
                raise TapeSyncError(
                    "disk_headroom_low",
                    f"free disk ({free_mb} MiB) would drop below min_free_mb ({min_free_mb} MiB)",
                )

            abort = threading.Event()

            def _download_one(entry: tuple[str, str, int, str, Path]) -> tuple[str, int, str] | None:
                if abort.is_set():
                    return None
                key, rel_str, size, etag, dest = entry
                dest.parent.mkdir(parents=True, exist_ok=True)
                tmp = dest.with_name(f".{dest.name}.part")
                try:
                    download_object_with_retry(
                        client,
                        bucket,
                        key,
                        tmp,
                        expected_size=size,
                        sleep_fn=sleep_fn,
                        jitter_fn=jitter_fn,
                        transfer_config=transfer_cfg,
                    )
                    tmp.replace(dest)
                finally:
                    if tmp.exists():
                        tmp.unlink(missing_ok=True)
                return rel_str, size, etag

            results: list[tuple[str, int, str]] = []
            if workers == 1 or len(missing) == 1:
                for entry in missing:
                    item_res = _download_one(entry)
                    if item_res is not None:
                        results.append(item_res)
            else:
                first_error: BaseException | None = None
                failed = False
                with ThreadPoolExecutor(max_workers=min(workers, len(missing))) as executor:
                    futures = [executor.submit(_download_one, entry) for entry in missing]
                    try:
                        for fut in as_completed(futures):
                            try:
                                item_res = fut.result()
                                if item_res is not None:
                                    results.append(item_res)
                            except BaseException as exc:
                                first_error = exc
                                failed = True
                                abort.set()
                                break
                    except BaseException:
                        failed = True
                        abort.set()
                        raise
                    finally:
                        if failed:
                            for pending_fut in futures:
                                pending_fut.cancel()
                # Exiting the ThreadPoolExecutor context waits for all in-flight downloads
                # to finish and run their `.part` cleanup before propagating the error.
                if first_error is not None:
                    raise first_error

            for rel_str, size, etag in results:
                downloaded_objects += 1
                downloaded_bytes += size
                if etag:
                    next_etags[rel_str] = etag

        ts = now_fn()
        _write_cache_meta(
            root_dir,
            {
                "version": 1,
                "root": root,
                "bootId": boot_id,
                "manifestDigest": manifest_digest,
                "etagByRel": dict(sorted(next_etags.items())),
                "bytes": int(root_info["bytes"]),
                "objects": int(root_info["objects"]),
                "lastUsedAt": ts,
            },
        )
        try:
            os.utime(root_dir, (ts, ts))
        except OSError:
            pass
        roots_out.append(
            {
                **root_info,
                "bootId": boot_id,
                "path": str(root_dir),
                "manifestDigest": manifest_digest,
            }
        )

    final_evict = evict_lru_tape_cache(out_dir, max_cache_mb=max_cache_mb, protected_roots=protected)
    evicted_roots += final_evict["evictedRoots"]
    evicted_bytes += final_evict["evictedBytes"]

    return {
        "envPrefix": selection["envPrefix"],
        "roots": roots_out,
        "totalRoots": selection["totalRoots"],
        "inWindowRoots": selection["inWindowRoots"],
        "skippedOverBudgetRoots": selection["skippedOverBudgetRoots"],
        "selectedBytes": selection["selectedBytes"],
        "selectedObjects": selection["selectedObjects"],
        "downloadedObjects": downloaded_objects,
        "downloadedBytes": downloaded_bytes,
        "reusedObjects": reused_objects,
        "reusedBytes": reused_bytes,
        "evictedRoots": evicted_roots,
        "evictedBytes": evicted_bytes,
        "cacheBytes": final_evict["cacheBytes"],
        "maxCacheMb": max_cache_mb,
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
        p.add_argument("--max-workers", type=int, default=DEFAULT_MAX_WORKERS)
        if name == "sync":
            p.add_argument("--out", required=True)
            p.add_argument("--max-cache-mb", type=int, default=4096)
            p.add_argument("--min-free-mb", type=int, default=1024)
            p.add_argument(
                "--protected-root",
                action="append",
                default=[],
                help="Repeatable <env>/<bootId> (or path inside --out) protected from LRU/emergency eviction.",
            )

    args = ap.parse_args(argv)
    try:
        cfg = validate_tape_env(env if env is not None else os.environ)
        validate_selectors(args.env_prefix, args.boot_id, args.since_hours, args.max_roots, args.max_tape_mb)
        workers = validate_max_workers(args.max_workers)
        client = make_s3_client(cfg, max_workers=workers) if client_factory is make_s3_client else client_factory(cfg)
        if args.boot_id:
            list_prefix = f"{args.env_prefix}{args.boot_id}/"
            objs = list_all_objects(client, cfg["POLY_TAPE_S3_BUCKET"], list_prefix)
        else:
            objs = list_env_objects(client, cfg["POLY_TAPE_S3_BUCKET"], args.env_prefix, max_workers=workers)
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
                max_cache_mb=args.max_cache_mb,
                min_free_mb=args.min_free_mb,
                max_workers=workers,
                protected_roots=args.protected_root,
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
