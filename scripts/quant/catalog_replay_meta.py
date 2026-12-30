#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Fast metadata extractor for NautilusTrader catalog replay roots (task.1791071267).

Reads ONLY `data/binary_option/*/*.parquet`, `tables/feed_markers/*.parquet`,
directory filenames (never opening `order_book_deltas` or `trade_tick` Parquet
files), and an optional `--gamma-cache` JSON file. Emits:

  {
    "startMs": int | null,
    "endMs": int | null,
    "markets": [
      {
        "conditionId": str,
        "eventSlug": str,
        "marketSlug": str,
        "question": str | null,
        "gameStartTime": str | null,
        "endDateIso": str | null,
        "tickSize": float,
        "minOrderShares": float,
        "minOrderUsdc": float | null,
        "winnerTokenId": str | null,
        "tokens": [{"tokenId": str, "outcome": str}, ...],
        "feeRateBps": int | null,
        "negRisk": bool,
        "acceptingOrders": bool,
        "closed": bool,
        "endedAtMs": int | null,
        "tickChanges": [{"atMs": int, "tickSize": float}, ...]
      }
    ]
  }

Unknown fields are emitted as `null`; `winnerTokenId` is never fabricated.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import stat
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import pyarrow.parquet as pq

_NAME_TS = re.compile(r"(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{9})Z")
_EVENT_DATE_RE = re.compile(r"^(.*?\d{4}-\d{2}-\d{2})(?:-.+)?$")
_COND_HEX_RE = re.compile(r"^0x[0-9a-f]{64}$")
_MAX_CONDITIONS_FILE_BYTES = 8 * 1024 * 1024
_OPT_COLUMNS = ("id", "price_increment", "maker_fee", "outcome", "description", "info", "min_quantity", "ts_init")
_MARKER_COLUMNS = ("seq", "ts_ns", "kind", "instrument_id", "condition_id", "token_id", "detail")

BINANCE_KLINES_URL = "https://data-api.binance.vision/api/v3/klines"
_CRYPTO_KLINES_SYMBOLS = frozenset({"BTCUSDT", "ETHUSDT"})
_BINANCE_KLINES_MAX_BYTES = 2 * 1024 * 1024
_BINANCE_KLINES_LOOKBACK_DAYS = 31
_BINANCE_KLINES_CACHE_KEEP_DAYS = 45
_BINANCE_KLINES_MAX_PAGES = 12
_KLINE_5M_MS = 5 * 60_000
_KLINE_WINDOW_MS = 1000 * _KLINE_5M_MS
_DAY_MS = 86_400_000

GAMMA_URL = "https://gamma-api.polymarket.com/markets"
GAMMA_KEEP = (
    "conditionId",
    "slug",
    "question",
    "outcomes",
    "clobTokenIds",
    "gameStartTime",
    "startDate",
    "endDate",
    "closed",
    "closedTime",
    "umaEndDate",
    "outcomePrices",
    "sportsMarketType",
    "volumeNum",
    "liquidityNum",
    "negRisk",
    "rewardsMaxSpread",
    "rewardsMinSize",
    "clobRewards",
    "groupItemTitle",
    "resolutionSource",
    "feeSchedule",
)
# Query closed markets first (historical replay); fall back to default open query.
_GAMMA_QUERIES = ({"closed": "true", "limit": "5"}, {})
_MAX_GAMMA_RESPONSE_BYTES = 2 * 1024 * 1024


def _normalize_cond_id(raw: Any, source: str) -> str:
    if not isinstance(raw, str):
        raise ValueError(f"{source}: conditionId must be a string")
    val = raw.strip().lower()
    if not _COND_HEX_RE.fullmatch(val):
        raise ValueError(f"{source}: invalid conditionId {raw!r} (expected 0x + 64 hex)")
    return val


def load_conditions_file(path: Path) -> frozenset[str]:
    """Load conditionId allowlist from JSON v1 envelope or newline-delimited text."""
    p = os.fspath(path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(p, flags)
    except OSError as exc:
        raise ValueError(f"cannot open conditions file {p!r}: {exc}") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"conditions file {p!r} must be a regular file")
        if st.st_size > _MAX_CONDITIONS_FILE_BYTES:
            raise ValueError(f"conditions file {p!r} exceeds {_MAX_CONDITIONS_FILE_BYTES} bytes")
        chunks: list[bytes] = []
        remaining = _MAX_CONDITIONS_FILE_BYTES + 1
        while remaining > 0:
            buf = os.read(fd, min(65536, remaining))
            if not buf:
                break
            chunks.append(buf)
            remaining -= len(buf)
        raw = b"".join(chunks)
        if len(raw) > _MAX_CONDITIONS_FILE_BYTES:
            raise ValueError(f"conditions file {p!r} exceeds {_MAX_CONDITIONS_FILE_BYTES} bytes")
    finally:
        os.close(fd)
    text = raw.decode("utf-8")
    stripped = text.lstrip()
    if not stripped:
        raise ValueError(f"conditions file {p!r} is empty")
    if stripped.startswith("{") or stripped.startswith("["):
        parsed = json.loads(stripped)
        if not isinstance(parsed, dict):
            raise ValueError(f"conditions file {p!r} JSON must be an object envelope with schemaVersion 1")
        if "schemaVersion" in parsed:
            sv = parsed["schemaVersion"]
            if type(sv) is not int or sv != 1:
                raise ValueError(f"conditions file {p!r} unsupported schemaVersion {sv!r} (expected 1)")
        raw_conds = parsed.get("conditions")
        if not isinstance(raw_conds, list) or not raw_conds:
            raise ValueError(f"conditions file {p!r} must contain a non-empty 'conditions' array")
        return frozenset(_normalize_cond_id(item, f"conditions[{i}]") for i, item in enumerate(raw_conds))
    items = [
        _normalize_cond_id(line.strip(), f"{p}:{lineno}")
        for lineno, line in enumerate(text.splitlines(), start=1)
        if line.strip() and not line.strip().startswith("#")
    ]
    if not items:
        raise ValueError(f"conditions file {p!r} contains no conditions")
    return frozenset(items)


def split_iid(iid: str) -> tuple[str, str]:
    """`<conditionId>-<tokenId>.POLYMARKET` -> (conditionId, tokenId)."""
    cond, _, rest = iid.partition("-")
    return cond, rest.rsplit(".", 1)[0]


def _name_timestamps_ns(filename: str) -> list[int]:
    """Extract `<start>_<end>.parquet` nanosecond timestamps from filename only."""
    found = _NAME_TS.findall(filename)
    out: list[int] = []
    for y, mo, d, h, mi, s, ns in found:
        base = int(datetime(int(y), int(mo), int(d), int(h), int(mi), int(s), tzinfo=timezone.utc).timestamp())
        out.append(base * 1_000_000_000 + int(ns))
    return out


def parse_ms(value: Any) -> Optional[int]:
    """ISO / Gamma / CLOB timestamp -> epoch milliseconds, or None."""
    if value is None or value == "":
        return None
    s = str(value).strip().replace(" ", "T", 1)
    if re.search(r"[+-]\d\d$", s):
        s += ":00"
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def iso_ms(ms: Optional[int]) -> Optional[str]:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def _parse_list(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x) for x in raw]
    if isinstance(raw, str):
        try:
            v = json.loads(raw)
            return [str(x) for x in v] if isinstance(v, list) else []
        except ValueError:
            return []
    return []


def _parse_json_obj(raw: Any) -> dict[str, Any]:
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return raw
    try:
        text = raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else str(raw)
        val = json.loads(text)
        return val if isinstance(val, dict) else {}
    except (UnicodeDecodeError, TypeError, ValueError):
        return {}


def _to_float(raw: Any) -> Optional[float]:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def _fallback_event_slug(market_slug: str) -> str:
    m = _EVENT_DATE_RE.match(market_slug)
    return m.group(1) if m else market_slug


def _split_uri(uri: str) -> tuple[str, str]:
    scheme, sep, rest = uri.partition("://")
    if not sep:
        return "file", os.path.abspath(uri)
    if scheme == "file":
        return "file", os.path.abspath("/" + rest.lstrip("/"))
    return scheme, rest.rstrip("/")


class _LocalFs:
    """Minimal stdlib filesystem adapter for local catalog roots (no fsspec overhead)."""

    def isdir(self, path: str) -> bool:
        return os.path.isdir(path)

    def ls(self, path: str, detail: bool = False) -> list[str]:
        if not os.path.isdir(path):
            return []
        return [os.path.join(path, name) for name in sorted(os.listdir(path))]

    def glob(self, root_dir: str, rel_pattern: str) -> list[str]:
        import glob as glob_mod

        return sorted(glob_mod.glob(f"{glob_mod.escape(root_dir)}/{rel_pattern}"))

    def size(self, path: str) -> int:
        try:
            return int(os.path.getsize(path))
        except OSError:
            return 0


def _fs_for(uri: str, storage_options: Optional[dict[str, Any]] = None) -> tuple[str, Any, str]:
    protocol, path = _split_uri(uri)
    if protocol == "file":
        return protocol, _LocalFs(), path
    import fsspec

    return protocol, fsspec.filesystem(protocol, **(storage_options or {})), path


def discover_roots(spec: str, storage_options: Optional[dict[str, Any]] = None) -> list[tuple[Any, str]]:
    """Expand comma-separated root paths or parent dirs (up to 2 levels down)."""
    out: list[tuple[Any, str]] = []
    seen: set[str] = set()
    for raw in [part.strip() for part in spec.split(",") if part.strip()]:
        protocol, fs, path = _fs_for(raw, storage_options)
        path = path.rstrip("/")

        def is_root(p: str) -> bool:
            return fs.isdir(f"{p}/tables") or fs.isdir(f"{p}/data")

        def add_root(p: str) -> None:
            key = f"{protocol}://{p}"
            if key not in seen:
                seen.add(key)
                out.append((fs, p))

        if is_root(path):
            add_root(path)
            continue
        found = 0
        for child in sorted(fs.ls(path, detail=False)):
            child = child.rstrip("/")
            if not fs.isdir(child):
                continue
            if is_root(child):
                add_root(child)
                found += 1
            else:
                for grand in sorted(fs.ls(child, detail=False)):
                    grand = grand.rstrip("/")
                    if fs.isdir(grand) and is_root(grand):
                        add_root(grand)
                        found += 1
        if found == 0:
            raise ValueError(f"no catalog tape root (directory holding data/ or tables/) under {raw}")
    if not out:
        raise ValueError("roots must be non-empty")
    return out


def _read_parquet_projected(fs: Any, path: str, wanted: tuple[str, ...]) -> list[dict[str, Any]]:
    is_local = isinstance(fs, _LocalFs)
    parquet_fs = None if is_local else fs
    schema = pq.read_schema(path, filesystem=parquet_fs)
    cols = [c for c in wanted if c in schema.names]
    if not cols:
        return []
    return pq.read_table(path, columns=cols, filesystem=parquet_fs).to_pylist()


def _load_gamma_raw(cache_path: Optional[Path], *, allow_missing: bool = False) -> dict[str, Any]:
    """Load raw Gamma cache JSON preserving wrapper metadata (`fetchedAtMs`, `market: null`, untouched keys)."""
    if cache_path is None:
        return {}
    if not cache_path.exists():
        if allow_missing:
            return {}
        raise ValueError(f"gamma cache {cache_path} does not exist")
    raw = json.loads(cache_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"gamma cache {cache_path} must be a JSON object")
    return raw


def _flatten_gamma_raw(raw: dict[str, Any]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for cond, entry in raw.items():
        if not isinstance(entry, dict):
            continue
        if "market" in entry:
            mkt = entry.get("market")
            if isinstance(mkt, dict):
                out[str(cond).lower()] = mkt
        else:
            out[str(cond).lower()] = entry
    return out


def load_gamma_cache(cache_path: Optional[Path]) -> dict[str, dict[str, Any]]:
    """Load optional Gamma cache JSON (supports planner-replay-tape wrapper or flat dicts)."""
    return _flatten_gamma_raw(_load_gamma_raw(cache_path, allow_missing=False))


def _gamma_market_is_settled(m: Optional[dict[str, Any]]) -> bool:
    if not isinstance(m, dict) or m.get("closed") is not True:
        return False
    prices_raw = _parse_list(m.get("outcomePrices"))
    if len(prices_raw) != 2:
        return False
    prices = [_to_float(p) for p in prices_raw]
    if prices[0] is None or prices[1] is None:
        return False
    return sorted(prices) == [0.0, 1.0]


def _needs_gamma_refresh(entry: Any) -> bool:
    """Skip network only when closed, binary-settled [0, 1], and sportsMarketType key is present."""
    if not isinstance(entry, dict):
        return True
    mkt = entry.get("market") if "market" in entry else entry
    if not _gamma_market_is_settled(mkt):
        return True
    assert isinstance(mkt, dict)
    return "sportsMarketType" not in mkt


def _read_bounded_json(resp: Any, max_bytes: int) -> Any:
    chunks: list[bytes] = []
    total = 0
    while True:
        buf = resp.read(min(65536, max_bytes + 1 - total))
        if not buf:
            break
        chunks.append(buf)
        total += len(buf)
        if total > max_bytes:
            raise RuntimeError(f"Gamma response exceeded {max_bytes} bytes")
    return json.loads(b"".join(chunks).decode("utf-8"))


def _fetch_gamma_market(cond: str, deadline: Optional[float] = None) -> Optional[dict[str, Any]]:
    last: Optional[Exception] = None
    for extra in _GAMMA_QUERIES:
        url = f"{GAMMA_URL}?{urllib.parse.urlencode({'condition_ids': cond, **extra})}"
        rows: Any = None
        for attempt in range(3):
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("gamma refresh deadline expired")
                req_timeout = min(10.0, max(0.5, remaining))
            else:
                req_timeout = 10.0
            try:
                req = urllib.request.Request(
                    url,
                    headers={"User-Agent": "catalog-replay-meta/1", "Accept": "application/json"},
                )
                with urllib.request.urlopen(req, timeout=req_timeout) as resp:
                    rows = _read_bounded_json(resp, _MAX_GAMMA_RESPONSE_BYTES)
                last = None
                break
            except Exception as exc:  # noqa: BLE001 - retried, then reported fail-soft
                last = exc
                if attempt < 2:
                    sleep_s = 0.5 * (attempt + 1)
                    if deadline is not None:
                        remaining = deadline - time.monotonic()
                        if remaining <= sleep_s:
                            break
                    time.sleep(sleep_s)
        if last is not None:
            raise RuntimeError(f"{type(last).__name__}: {last}")
        if not isinstance(rows, list):
            raise RuntimeError(f"Gamma response was not a JSON list ({type(rows).__name__})")
        for m in rows:
            if not isinstance(m, dict):
                continue
            if str(m.get("conditionId", "")).lower() == cond.lower():
                keep: dict[str, Any] = {k: m.get(k) for k in GAMMA_KEEP}
                keep["events"] = [
                    {
                        k: e.get(k)
                        for k in ("slug", "seriesSlug", "startTime", "endDate", "closed", "ended", "live", "period")
                    }
                    for e in (m.get("events") or [])
                    if isinstance(e, dict)
                ]
                return keep
    return None


def _write_gamma_cache_atomic(cache_path: Path, raw: dict[str, Any]) -> None:
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    payload = (json.dumps(raw, indent=1, sort_keys=True) + "\n").encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(prefix=f".{cache_path.name}.", suffix=".tmp", dir=str(cache_path.parent))
    try:
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
        os.replace(tmp_name, cache_path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def refresh_gamma_cache(
    cache_path: Path,
    conds: list[str],
    *,
    timeout_s: float = 60.0,
    max_workers: int = 6,
    stats_out: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Fail-soft bounded Gamma refresh preserving wrapper format and untouched keys."""
    if not math.isfinite(timeout_s) or timeout_s <= 0:
        raise ValueError("gamma-refresh-timeout-s must be a positive finite number")
    t0 = time.monotonic()
    deadline = t0 + timeout_s
    raw = _load_gamma_raw(cache_path, allow_missing=True)
    key_by_lower: dict[str, str] = {str(k).lower(): str(k) for k in raw}

    todo: list[str] = []
    seen_todo: set[str] = set()
    for cond in conds:
        ck = cond.lower()
        if ck in seen_todo:
            continue
        seen_todo.add(ck)
        existing_key = key_by_lower.get(ck)
        entry = raw.get(existing_key) if existing_key is not None else None
        if _needs_gamma_refresh(entry):
            todo.append(ck)

    refreshed = 0
    errors = 0
    if todo:
        pool = ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(todo))))
        futures = {pool.submit(_fetch_gamma_market, ck, deadline): ck for ck in todo}
        pending = set(futures.keys())
        dirty = False
        try:
            while pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    errors += len(pending)
                    for fut in pending:
                        fut.cancel()
                    print(
                        f"[catalog_meta] gamma_refresh: deadline {timeout_s:.1f}s reached with {len(pending)} pending",
                        file=sys.stderr,
                    )
                    break
                done, pending = wait(pending, timeout=remaining, return_when=FIRST_COMPLETED)
                if not done:
                    errors += len(pending)
                    for fut in pending:
                        fut.cancel()
                    print(
                        f"[catalog_meta] gamma_refresh: deadline {timeout_s:.1f}s reached with {len(pending)} pending",
                        file=sys.stderr,
                    )
                    break
                for fut in done:
                    ck = futures[fut]
                    try:
                        mkt = fut.result()
                    except Exception as exc:  # noqa: BLE001 - fail-soft per market
                        errors += 1
                        print(
                            f"[catalog_meta] gamma_refresh: failed for {ck[:12]}: {type(exc).__name__}: {exc}",
                            file=sys.stderr,
                        )
                        continue
                    existing_key = key_by_lower.get(ck)
                    existing_entry = raw.get(existing_key) if existing_key is not None else None
                    existing_mkt = (
                        existing_entry.get("market")
                        if isinstance(existing_entry, dict) and "market" in existing_entry
                        else existing_entry
                    )
                    # Never overwrite an existing non-null market dict with None on an empty lookup.
                    if mkt is None and isinstance(existing_mkt, dict):
                        continue
                    out_key = existing_key if existing_key is not None else ck
                    raw[out_key] = {"fetchedAtMs": int(time.time() * 1000), "market": mkt}
                    key_by_lower[ck] = out_key
                    refreshed += 1
                    dirty = True
        finally:
            pool.shutdown(wait=False, cancel_futures=True)

        if dirty:
            try:
                _write_gamma_cache_atomic(cache_path, raw)
            except OSError as exc:
                errors += 1
                print(f"[catalog_meta] gamma_refresh: cache write failed: {exc}", file=sys.stderr)

    flat = _flatten_gamma_raw(raw)
    settled = sum(1 for c in seen_todo if _gamma_market_is_settled(flat.get(c)))
    elapsed = time.monotonic() - t0
    if stats_out is not None:
        stats_out.clear()
        stats_out.update(
            {
                "attempted": True,
                "total": len(seen_todo),
                "refreshed": refreshed,
                "settled": settled,
                "errors": errors,
                "ok": errors == 0,
            }
        )
    print(
        f"[catalog_meta] gamma_refresh: total={len(seen_todo)} refreshed={refreshed} settled={settled} errors={errors} elapsed_s={elapsed:.2f}",
        file=sys.stderr,
    )
    return raw


def _infer_market_type(g: Optional[dict[str, Any]], market_slug: str, event_slug: str) -> Optional[str]:
    raw_type = (g or {}).get("sportsMarketType")
    if isinstance(raw_type, str):
        norm = raw_type.strip().lower()
        if norm:
            return norm
    ms = market_slug.strip().lower()
    es = event_slug.strip().lower()
    if ms and es and ms == es:
        return "moneyline"
    if "-total-" in ms or "-totals-" in ms:
        return "totals"
    if "-spread-" in ms or "-spreads-" in ms:
        return "spreads"
    return None


def _infer_sport(g: Optional[dict[str, Any]], event_slug: str) -> Optional[str]:
    raw_sport = (g or {}).get("sport")
    if isinstance(raw_sport, str):
        norm = raw_sport.strip().lower()
        if norm:
            return norm
    if "-" in event_slug:
        prefix = event_slug.split("-", 1)[0].strip().lower()
        if prefix:
            return prefix
    return None


def _winner_from_gamma(g: Optional[dict[str, Any]], token_ids: list[str]) -> Optional[str]:
    if not g or g.get("closed") is not True or len(token_ids) != 2:
        return None
    prices_raw = _parse_list(g.get("outcomePrices"))
    if len(prices_raw) != 2:
        return None
    prices = [_to_float(p) for p in prices_raw]
    if prices[0] is None or prices[1] is None:
        return None
    if sorted(prices) != [0.0, 1.0]:
        return None
    return token_ids[0] if prices[0] == 1.0 else token_ids[1]


def _winner_from_info(info: dict[str, Any], token_ids: list[str]) -> Optional[str]:
    if info.get("closed") is not True or len(token_ids) != 2:
        return None
    tape_tokens = info.get("tokens")
    if not isinstance(tape_tokens, list) or len(tape_tokens) != 2:
        return None
    winners = [str(t.get("token_id")) for t in tape_tokens if isinstance(t, dict) and t.get("winner") is True]
    losers = [str(t.get("token_id")) for t in tape_tokens if isinstance(t, dict) and t.get("winner") is False]
    if (
        len(winners) == 1
        and len(losers) == 1
        and winners[0] != losers[0]
        and winners[0] in token_ids
        and losers[0] in token_ids
    ):
        return winners[0]
    return None


def _to_finite_num_strict(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    val = _to_float(value)
    return val if val is not None and math.isfinite(val) else None


def _parse_clob_rewards_daily_rate(raw: Any) -> Optional[float]:
    """Rule 5 parser: `[]` -> `0.0`; valid numeric list -> sum; else `None`."""
    if not isinstance(raw, list):
        return None
    if len(raw) == 0:
        return 0.0
    total = 0.0
    seen_valid = False
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        val = _to_finite_num_strict(entry.get("rewardsDailyRate"))
        if val is not None:
            total += val
            seen_valid = True
    return total if seen_valid else None


def _load_binance_klines_cache(path: Optional[Path]) -> dict[str, list[list[Any]]]:
    if path is None or not path.is_file() or path.is_symlink():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, list[list[Any]]] = {}
    for sym, rows in raw.items():
        if not isinstance(sym, str) or sym not in _CRYPTO_KLINES_SYMBOLS or not isinstance(rows, list):
            continue
        valid: list[list[Any]] = []
        for item in rows:
            if not isinstance(item, list) or len(item) != 3:
                continue
            open_ms, close_ms, close_val = item[0], item[1], item[2]
            if (
                type(open_ms) is int
                and type(close_ms) is int
                and isinstance(close_val, (int, float))
                and not isinstance(close_val, bool)
                and open_ms >= 0
                and close_ms > open_ms
                and math.isfinite(close_val)
                and close_val > 0
            ):
                valid.append([open_ms, close_ms, float(close_val)])
        if valid:
            out[sym] = valid
    return out


def _save_binance_klines_cache_atomic(path: Path, data: dict[str, list[list[Any]]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, separators=(",", ":"), sort_keys=True)
            fh.write("\n")
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _fetch_binance_klines_window(
    symbol: str,
    start_ms: int,
    end_ms: int,
    timeout_s: float,
) -> list[list[Any]]:
    qs = urllib.parse.urlencode(
        {
            "symbol": symbol,
            "interval": "5m",
            "startTime": str(start_ms),
            "endTime": str(end_ms),
            "limit": "1000",
        }
    )
    req = urllib.request.Request(
        f"{BINANCE_KLINES_URL}?{qs}",
        headers={"Accept": "application/json", "User-Agent": "poly-catalog-meta/1"},
    )
    with urllib.request.urlopen(req, timeout=max(0.5, timeout_s)) as resp:
        raw_bytes = resp.read(_BINANCE_KLINES_MAX_BYTES + 1)
    if len(raw_bytes) > _BINANCE_KLINES_MAX_BYTES:
        raise ValueError("binance_klines_response_too_large")
    parsed = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(parsed, list):
        raise ValueError("binance_klines_invalid_payload")
    bars: list[list[Any]] = []
    for item in parsed:
        if not isinstance(item, list) or len(item) < 7:
            continue
        open_raw = _to_finite_num_strict(item[0])
        close_px = _to_finite_num_strict(item[4])
        close_raw = _to_finite_num_strict(item[6])
        if (
            open_raw is None
            or close_px is None
            or close_raw is None
            or open_raw < 0
            or close_px <= 0
            or close_raw <= open_raw
            or close_raw > end_ms
        ):
            continue
        bars.append([int(open_raw), int(close_raw), float(close_px)])
    return bars


def _load_or_refresh_binance_klines(
    symbols: list[str],
    start_ms: int,
    end_ms: int,
    *,
    cache_path: Optional[Path],
    refresh: bool,
    timeout_s: float,
) -> dict[str, list[list[Any]]]:
    win_start_ms = max(0, start_ms - _BINANCE_KLINES_LOOKBACK_DAYS * _DAY_MS)
    cache = _load_binance_klines_cache(cache_path)
    dirty = False
    deadline = time.monotonic() + timeout_s
    out: dict[str, list[list[Any]]] = {}
    for sym in symbols:
        existing_rows = cache.get(sym, [])
        by_close: dict[int, list[Any]] = {int(r[1]): r for r in existing_rows}
        if refresh:
            sorted_existing = sorted(by_close.values(), key=lambda r: r[1])
            covers_start = (
                bool(sorted_existing) and sorted_existing[0][0] <= win_start_ms + _KLINE_5M_MS
            )
            covers_end = (
                bool(sorted_existing) and sorted_existing[-1][1] >= end_ms - 2 * _KLINE_5M_MS
            )
            if not (covers_start and covers_end):
                fetch_start = (
                    max(win_start_ms, int(sorted_existing[-1][1]) - 2 * _KLINE_5M_MS)
                    if covers_start and sorted_existing
                    else win_start_ms
                )
                cur = int(fetch_start)
                pages = 0
                while cur < end_ms and pages < _BINANCE_KLINES_MAX_PAGES:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        print(
                            f"[catalog_meta] binance_klines: deadline {timeout_s:.1f}s reached for {sym}",
                            file=sys.stderr,
                        )
                        break
                    win_end = min(end_ms, cur + _KLINE_WINDOW_MS - 1)
                    try:
                        fetched = _fetch_binance_klines_window(
                            sym,
                            cur,
                            win_end,
                            min(15.0, remaining),
                        )
                    except Exception as exc:  # noqa: BLE001 - fail-soft warm-up
                        print(
                            f"[catalog_meta] binance_klines: failed for {sym} [{cur},{win_end}]: {type(exc).__name__}: {exc}",
                            file=sys.stderr,
                        )
                        break
                    for bar in fetched:
                        if bar[1] <= end_ms:
                            by_close[int(bar[1])] = bar
                            dirty = True
                    cur += _KLINE_WINDOW_MS
                    pages += 1
        keep_after = max(0, end_ms - _BINANCE_KLINES_CACHE_KEEP_DAYS * _DAY_MS)
        kept = sorted(
            (r for r in by_close.values() if r[1] >= keep_after),
            key=lambda r: r[1],
        )
        if kept:
            cache[sym] = kept
        causal = [r for r in kept if win_start_ms <= r[1] <= end_ms]
        if len(causal) >= 2:
            out[sym] = causal
    if dirty and cache_path is not None:
        try:
            _save_binance_klines_cache_atomic(cache_path, cache)
        except OSError as exc:
            print(f"[catalog_meta] binance_klines: cache write failed: {exc}", file=sys.stderr)
    return out


def extract_meta(
    roots_spec: str,
    gamma_cache_path: Optional[Path] = None,
    storage_options: Optional[dict[str, Any]] = None,
    conditions_filter: Optional[frozenset[str]] = None,
    *,
    refresh_gamma: bool = False,
    gamma_refresh_timeout_s: float = 60.0,
    binance_klines_cache_path: Optional[Path] = None,
    refresh_binance_klines: bool = False,
    binance_klines_timeout_s: float = 30.0,
) -> dict[str, Any]:
    """Extract catalog replay metadata without reading deltas or trades Parquet files."""
    if refresh_gamma and gamma_cache_path is None:
        raise ValueError("--refresh-gamma requires --gamma-cache")
    if refresh_binance_klines and binance_klines_cache_path is None:
        raise ValueError("--refresh-binance-klines requires --binance-klines-cache")
    roots = discover_roots(roots_spec, storage_options)
    gamma_raw = _load_gamma_raw(gamma_cache_path, allow_missing=refresh_gamma)
    gamma = _flatten_gamma_raw(gamma_raw)
    allowed_conds = frozenset(c.lower() for c in conditions_filter) if conditions_filter is not None else None

    root_starts: list[int] = []
    root_ends: list[int] = []
    options_by_cond: dict[str, list[dict[str, Any]]] = defaultdict(list)
    sub_order_by_cond: dict[str, list[tuple[str, str]]] = defaultdict(list)
    seen_tokens_by_cond: dict[str, set[str]] = defaultdict(set)
    bytes_by_cond: dict[str, int] = defaultdict(int)
    rewards_markers_by_cond: dict[str, list[tuple[int, int, dict[str, Any]]]] = defaultdict(list)
    ext_signal_dedupe: dict[tuple[str, str, str], tuple[int, int, int, int | None, str, dict[str, Any]]] = {}

    for root_idx, (fs, root_path) in enumerate(roots):
        marker_starts: list[int] = []
        marker_ends: list[int] = []
        seen_ns: list[int] = []

        def _glob(p: str, rel: str) -> list[str]:
            if isinstance(fs, _LocalFs):
                return fs.glob(p, rel)
            return sorted(fs.glob(f"{p}/{rel}"))

        marker_rows: list[dict[str, Any]] = []
        for mpath in _glob(root_path, "tables/feed_markers/*.parquet"):
            marker_rows.extend(_read_parquet_projected(fs, mpath, _MARKER_COLUMNS))
        marker_rows.sort(key=lambda r: (r.get("ts_ns") or 0, r.get("seq") or 0))
        for row in marker_rows:
            ts = row.get("ts_ns")
            if isinstance(ts, int) and ts > 0:
                seen_ns.append(ts)
                kind = row.get("kind")
                if kind == "boot_start":
                    marker_starts.append(ts)
                elif kind == "boot_end":
                    marker_ends.append(ts)
            if row.get("kind") == "external_signal":
                detail_obj = _parse_json_obj(row.get("detail"))
                if detail_obj and type(detail_obj.get("v")) is int and detail_obj["v"] == 1:
                    provider = detail_obj.get("provider")
                    signal_type = detail_obj.get("signal_type")
                    entity_key = detail_obj.get("entity_key")
                    dedupe_key = detail_obj.get("dedupe_key")
                    payload = detail_obj.get("payload")
                    if (
                        isinstance(provider, str)
                        and provider
                        and isinstance(signal_type, str)
                        and signal_type
                        and isinstance(entity_key, str)
                        and entity_key
                        and isinstance(dedupe_key, str)
                        and dedupe_key
                        and isinstance(payload, dict)
                    ):
                        ts_ceil_ms = (
                            (ts + 999_999) // 1_000_000
                            if type(ts) is int and ts > 0
                            else None
                        )
                        rec_ms_raw = detail_obj.get("receipt_time_ms")
                        rec_ms = (
                            rec_ms_raw
                            if type(rec_ms_raw) is int and rec_ms_raw > 0
                            else None
                        )
                        if ts_ceil_ms is not None and rec_ms is not None:
                            at_ms = max(ts_ceil_ms, rec_ms)
                        elif ts_ceil_ms is not None:
                            at_ms = ts_ceil_ms
                        elif rec_ms is not None:
                            at_ms = rec_ms
                        else:
                            at_ms = None
                        if at_ms is not None:
                            obs_ms_raw = detail_obj.get("obs_time_ms")
                            obs_ms = (
                                obs_ms_raw
                                if type(obs_ms_raw) is int and obs_ms_raw > 0
                                else None
                            )
                            seq_raw = row.get("seq")
                            seq_val = seq_raw if type(seq_raw) is int else 0
                            dkey = (provider, signal_type, dedupe_key)
                            cand_rank = (at_ms, root_idx, seq_val)
                            prev = ext_signal_dedupe.get(dkey)
                            if prev is None or cand_rank < (prev[0], prev[1], prev[2]):
                                ext_signal_dedupe[dkey] = (
                                    at_ms,
                                    root_idx,
                                    seq_val,
                                    obs_ms,
                                    entity_key,
                                    payload,
                                )
            if row.get("kind") == "rewards_params" and row.get("condition_id"):
                cond_key = str(row["condition_id"]).lower()
                detail_obj = _parse_json_obj(row.get("detail"))
                if detail_obj:
                    ts_val = int(ts) if isinstance(ts, int) and ts > 0 else 0
                    seq_val = int(row.get("seq") or 0)
                    rewards_markers_by_cond[cond_key].append((ts_val, seq_val, detail_obj))
            if row.get("kind") == "subscribe" and row.get("condition_id") and row.get("token_id"):
                cond = str(row["condition_id"])
                tok = str(row["token_id"])
                key = cond.lower()
                seen_tokens_by_cond[key].add(tok)
                pair = (cond, tok)
                if pair not in sub_order_by_cond[key]:
                    sub_order_by_cond[key].append(pair)

        # Parse start/end timestamps from filenames and sum file byte weights; never open deltas/trade Parquet files.
        for fpath in _glob(root_path, "data/*/*/*.parquet"):
            seen_ns.extend(_name_timestamps_ns(os.path.basename(fpath)))
            ident = os.path.basename(os.path.dirname(fpath))
            cond_part, sep, _ = ident.partition("-")
            if sep:
                ck = cond_part.lower()
                if allowed_conds is not None and ck not in allowed_conds:
                    continue
                try:
                    fsize = int(fs.size(fpath) or 0)
                except Exception:
                    fsize = 0
                if fsize > 0:
                    bytes_by_cond[ck] += fsize

        for opath in _glob(root_path, "data/binary_option/*/*.parquet"):
            for row in _read_parquet_projected(fs, opath, _OPT_COLUMNS):
                iid = row.get("id")
                if not iid:
                    continue
                cond, token = split_iid(str(iid))
                key = cond.lower()
                ts_init = int(row["ts_init"]) if row.get("ts_init") is not None else 0
                if ts_init > 0:
                    seen_ns.append(ts_init)
                tick = _to_float(row.get("price_increment"))
                maker_fee = _to_float(row.get("maker_fee"))
                min_qty = _to_float(row.get("min_quantity"))
                info = _parse_json_obj(row.get("info"))
                outcome_raw = row.get("outcome")
                outcome = outcome_raw.decode("utf-8") if isinstance(outcome_raw, (bytes, bytearray)) else (str(outcome_raw) if outcome_raw is not None else "")
                desc_raw = row.get("description")
                desc = desc_raw.decode("utf-8") if isinstance(desc_raw, (bytes, bytearray)) else (str(desc_raw) if desc_raw is not None else None)
                seen_tokens_by_cond[key].add(token)
                options_by_cond[key].append(
                    {
                        "ts_ns": ts_init,
                        "cond": cond,
                        "token": token,
                        "outcome": outcome,
                        "description": desc,
                        "tick": tick,
                        "maker_fee": maker_fee,
                        "min_qty": min_qty,
                        "info": info,
                    }
                )

        if marker_starts:
            root_starts.append(min(marker_starts))
        elif seen_ns:
            root_starts.append(min(seen_ns))

        if marker_ends:
            root_ends.append(max(marker_ends))
        elif seen_ns:
            root_ends.append(max(seen_ns))

    start_ms = min(root_starts) // 1_000_000 if root_starts else None
    end_ms = (max(root_ends) + 999_999) // 1_000_000 if root_ends else None

    gamma_refresh_stats: Optional[dict[str, Any]] = None
    if refresh_gamma and gamma_cache_path is not None:
        target_conds = [
            ck for ck in sorted(options_by_cond) if allowed_conds is None or ck in allowed_conds
        ]
        gamma_refresh_stats = {}
        gamma_raw = refresh_gamma_cache(
            gamma_cache_path,
            target_conds,
            timeout_s=gamma_refresh_timeout_s,
            stats_out=gamma_refresh_stats,
        )
        gamma = _flatten_gamma_raw(gamma_raw)

    markets: list[dict[str, Any]] = []
    for cond_key in sorted(options_by_cond):
        if allowed_conds is not None and cond_key not in allowed_conds:
            continue
        opts = sorted(options_by_cond[cond_key], key=lambda o: (o["ts_ns"], o["token"]))
        latest = opts[-1]
        earliest = opts[0]
        cond_id = str(latest["cond"])
        info: dict[str, Any] = latest["info"]
        g = gamma.get(cond_key)

        outcome_by_tok: dict[str, str] = {}
        for o in opts:
            if o["outcome"]:
                outcome_by_tok[o["token"]] = o["outcome"]

        # Build canonical 2-token order: Gamma (if compatible) -> info.tokens -> subscribe order -> sorted seen.
        tape_tokens = info.get("tokens") if isinstance(info.get("tokens"), list) else []
        tokens_list: list[dict[str, str]] = [
            {
                "tokenId": str(t["token_id"]),
                "outcome": outcome_by_tok.get(str(t["token_id"])) or str(t.get("outcome") or ""),
            }
            for t in tape_tokens
            if isinstance(t, dict) and t.get("token_id")
        ]
        market_slug = str(info.get("market_slug") or "")
        seen_toks = seen_tokens_by_cond[cond_key]
        if g:
            gt = _parse_list(g.get("clobTokenIds"))
            go = _parse_list(g.get("outcomes"))
            if len(gt) == 2 and len(go) == 2 and (not seen_toks or seen_toks <= set(gt)):
                tokens_list = [
                    {"tokenId": gt[0], "outcome": outcome_by_tok.get(gt[0]) or go[0]},
                    {"tokenId": gt[1], "outcome": outcome_by_tok.get(gt[1]) or go[1]},
                ]
                market_slug = str(g.get("slug") or market_slug)
            else:
                g = None
        if len(tokens_list) != 2:
            sub_toks = [tok for _c, tok in sub_order_by_cond[cond_key]]
            if len(sub_toks) == 2:
                tokens_list = [{"tokenId": t, "outcome": outcome_by_tok.get(t, "")} for t in sub_toks]
            else:
                sorted_toks = sorted(seen_toks)
                if len(sorted_toks) != 2:
                    continue
                tokens_list = [{"tokenId": t, "outcome": outcome_by_tok.get(t, "")} for t in sorted_toks]

        # Preserve exact tape BinaryOption.outcome so catalog_market_source `_leg()` matches even when Gamma rewords outcomes.
        tokens_list = [
            {
                **tok,
                **({"tapeOutcome": outcome_by_tok[tok["tokenId"]]} if tok["tokenId"] in outcome_by_tok else {}),
            }
            for tok in tokens_list
        ]

        token_ids = [t["tokenId"] for t in tokens_list]
        events = (g or {}).get("events") if isinstance((g or {}).get("events"), list) else []
        event = events[0] if events and isinstance(events[0], dict) else None
        event_slug = (
            str(event["slug"])
            if event and event.get("slug")
            else _fallback_event_slug(market_slug or cond_id)
        )

        # Avoid lookahead: `tickSize` is the earliest observed tick; `tickChanges` ceils `ts_ns` -> ms so flips never apply early.
        tick_changes: list[dict[str, Any]] = []
        last_tick: Optional[float] = None
        for o in opts:
            t_val = o["tick"]
            if t_val is None or t_val <= 0:
                continue
            if last_tick is None or abs(t_val - last_tick) > 1e-12:
                tick_changes.append({"atMs": (o["ts_ns"] + 999_999) // 1_000_000, "tickSize": t_val})
                last_tick = t_val
        initial_tick = tick_changes[0]["tickSize"] if tick_changes else (_to_float(info.get("minimum_tick_size")) or 0.01)

        min_order_shares = (
            latest["min_qty"]
            if latest["min_qty"] is not None and latest["min_qty"] > 0
            else (_to_float(info.get("minimum_order_size")) or 5.0)
        )
        raw_min_usdc = _to_float(info.get("min_order_usdc"))
        min_order_usdc = raw_min_usdc if raw_min_usdc is not None and raw_min_usdc > 0 else None

        game_start_ms: Optional[int] = None
        for raw_start in (
            (g or {}).get("gameStartTime"),
            info.get("game_start_time"),
            (event or {}).get("startTime"),
            (g or {}).get("startDate"),
        ):
            parsed = parse_ms(raw_start)
            if parsed is not None:
                game_start_ms = parsed
                break

        closed = bool((g or {}).get("closed") is True or info.get("closed") is True)
        ended_at_ms: Optional[int] = None
        if closed:
            ended_at_ms = parse_ms((g or {}).get("closedTime")) or parse_ms((g or {}).get("umaEndDate"))

        end_date_ms: Optional[int] = None
        for raw_end in (
            (g or {}).get("closedTime") if closed else None,
            (g or {}).get("umaEndDate") if closed else None,
            (g or {}).get("endDate"),
            (event or {}).get("endDate"),
            info.get("end_date_iso"),
        ):
            parsed = parse_ms(raw_end)
            if parsed is not None:
                end_date_ms = parsed
                break

        scheduled_end_date_ms: Optional[int] = None
        for raw_end in (
            (g or {}).get("endDate"),
            (event or {}).get("endDate"),
            info.get("end_date_iso"),
        ):
            parsed = parse_ms(raw_end)
            if parsed is not None:
                scheduled_end_date_ms = parsed
                break

        winner_token_id = _winner_from_gamma(g, token_ids) or _winner_from_info(info, token_ids)
        fee_bps = round(latest["maker_fee"] * 10_000) if latest["maker_fee"] is not None else None
        question_raw = (g or {}).get("question") or info.get("question") or latest.get("description") or earliest.get("description")
        question = str(question_raw) if question_raw else None
        gamma_neg_risk = (g or {}).get("negRisk")
        neg_risk = gamma_neg_risk if isinstance(gamma_neg_risk, bool) else bool(info.get("neg_risk", False))
        sport = _infer_sport(g, event_slug)
        market_type = _infer_market_type(g, market_slug, event_slug)
        volume_usd = _to_float((g or {}).get("volumeNum"))
        liquidity_usd = _to_float((g or {}).get("liquidityNum"))

        rm_rows = sorted(rewards_markers_by_cond.get(cond_key, ()), key=lambda item: (item[0], item[1]))
        rewards_param_changes: list[dict[str, Any]] = []
        for ts_ns, _seq, detail in rm_rows:
            closed_val = detail.get("closed") if isinstance(detail.get("closed"), bool) else None
            acc_val = detail.get("accepting_orders") if isinstance(detail.get("accepting_orders"), bool) else None
            rewards_param_changes.append(
                {
                    "atMs": (ts_ns + 999_999) // 1_000_000,
                    "dailyRateUsd": _to_finite_num_strict(detail.get("daily_rate_usd")),
                    "maxSpreadCents": _to_finite_num_strict(detail.get("max_spread_cents")),
                    "minSizeShares": _to_finite_num_strict(detail.get("min_size_shares")),
                    "acceptingOrders": acc_val,
                    "closed": closed_val,
                    "takerFeeRate": _to_finite_num_strict(detail.get("taker_fee_rate")),
                }
            )
        if rm_rows:
            first_rm = rm_rows[0][2]
            rewards_daily_rate_usd = _to_finite_num_strict(first_rm.get("daily_rate_usd"))
            rewards_max_spread_cents = _to_finite_num_strict(first_rm.get("max_spread_cents"))
            rewards_min_size_shares = _to_finite_num_strict(first_rm.get("min_size_shares"))
            taker_fee_rate = _to_finite_num_strict(first_rm.get("taker_fee_rate"))
            group_item_title = (
                first_rm.get("group_item_title") if isinstance(first_rm.get("group_item_title"), str) else None
            )
            resolution_source = (
                first_rm.get("resolution_source") if isinstance(first_rm.get("resolution_source"), str) else None
            )
            rewards_param_source = "marker"
        elif g and any(k in g for k in ("clobRewards", "rewardsMaxSpread", "rewardsMinSize")):
            rewards_daily_rate_usd = _parse_clob_rewards_daily_rate(g.get("clobRewards"))
            rmax = _to_finite_num_strict(g.get("rewardsMaxSpread"))
            rmin = _to_finite_num_strict(g.get("rewardsMinSize"))
            rewards_max_spread_cents = rmax if rmax is not None and rmax > 0 else None
            rewards_min_size_shares = rmin if rmin is not None and rmin > 0 else None
            fs_obj = g.get("feeSchedule")
            taker_fee_rate = _to_finite_num_strict(fs_obj.get("rate")) if isinstance(fs_obj, dict) else None
            group_item_title = g.get("groupItemTitle") if isinstance(g.get("groupItemTitle"), str) else None
            resolution_source = g.get("resolutionSource") if isinstance(g.get("resolutionSource"), str) else None
            rewards_param_source = "gamma_fallback_non_pit"
        else:
            rewards_daily_rate_usd = None
            rewards_max_spread_cents = None
            rewards_min_size_shares = None
            taker_fee_rate = None
            group_item_title = None
            resolution_source = None
            rewards_param_source = "unavailable"

        markets.append(
            {
                "conditionId": cond_id,
                "eventSlug": event_slug,
                "marketSlug": market_slug,
                "question": question,
                "groupItemTitle": group_item_title,
                "resolutionSource": resolution_source,
                "sport": sport,
                "marketType": market_type,
                "volumeUsd": volume_usd,
                "liquidityUsd": liquidity_usd,
                "gameStartTime": iso_ms(game_start_ms),
                "endDateIso": iso_ms(end_date_ms),
                "scheduledEndDateIso": iso_ms(scheduled_end_date_ms),
                "tickSize": initial_tick,
                "minOrderShares": float(min_order_shares),
                "minOrderUsdc": min_order_usdc,
                "winnerTokenId": winner_token_id,
                "tokens": tokens_list,
                "feeRateBps": fee_bps,
                "takerFeeRate": taker_fee_rate,
                "negRisk": neg_risk,
                "acceptingOrders": info.get("accepting_orders") is not False,
                "closed": closed,
                "endedAtMs": ended_at_ms,
                "tickChanges": tick_changes,
                "rewardsParamSource": rewards_param_source,
                "rewardsDailyRateUsd": rewards_daily_rate_usd,
                "rewardsMaxSpreadCents": rewards_max_spread_cents,
                "rewardsMinSizeShares": rewards_min_size_shares,
                "rewardsParamChanges": rewards_param_changes,
                "bytes": int(bytes_by_cond.get(cond_key, 0)),
            }
        )

    markets.sort(key=lambda m: (m["eventSlug"], m["marketSlug"], m["conditionId"]))
    event_bytes_acc: dict[str, int] = defaultdict(int)
    for m in markets:
        event_bytes_acc[m["eventSlug"]] += int(m["bytes"])
    event_bytes = {k: event_bytes_acc[k] for k in sorted(event_bytes_acc)}
    out: dict[str, Any] = {
        "startMs": start_ms,
        "endMs": end_ms,
        "eventBytes": event_bytes,
        "markets": markets,
    }
    if gamma_refresh_stats is not None:
        out["gammaRefresh"] = gamma_refresh_stats
    if ext_signal_dedupe:
        grouped: dict[str, dict[str, list[tuple[int, int, int, int | None, dict[str, Any]]]]] = defaultdict(
            lambda: defaultdict(list)
        )
        for (provider, signal_type, _dedupe_key), (
            at_ms,
            r_idx,
            seq_val,
            obs_ms,
            entity_key,
            payload,
        ) in ext_signal_dedupe.items():
            grouped[f"{provider}:{signal_type}"][entity_key].append((at_ms, r_idx, seq_val, obs_ms, payload))
        ext_out: dict[str, dict[str, list[dict[str, Any]]]] = {}
        for stream_key in sorted(grouped.keys()):
            entity_map: dict[str, list[dict[str, Any]]] = {}
            for entity_key in sorted(grouped[stream_key].keys()):
                rows_sorted = sorted(grouped[stream_key][entity_key], key=lambda item: (item[0], item[1], item[2]))
                entity_map[entity_key] = [
                    {"atMs": item[0], "obsTimeMs": item[3], "payload": item[4]}
                    for item in rows_sorted
                ]
            ext_out[stream_key] = entity_map
        out["externalSignals"] = ext_out
        binance_entities = ext_out.get("binance_spot:spot_ticker") or {}
        crypto_symbols = sorted(
            sym.upper() for sym in binance_entities.keys() if isinstance(sym, str) and sym.upper() in _CRYPTO_KLINES_SYMBOLS
        )
        if (
            crypto_symbols
            and type(start_ms) is int
            and type(end_ms) is int
            and end_ms >= start_ms
            and (
                refresh_binance_klines
                or (binance_klines_cache_path is not None and binance_klines_cache_path.is_file())
            )
        ):
            klines_out = _load_or_refresh_binance_klines(
                crypto_symbols,
                start_ms,
                end_ms,
                cache_path=binance_klines_cache_path,
                refresh=refresh_binance_klines,
                timeout_s=binance_klines_timeout_s,
            )
            if klines_out:
                out["binanceKlines"] = klines_out
    return out


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Extract metadata from NautilusTrader catalog replay roots.")
    parser.add_argument("--roots", required=True, help="Comma-separated catalog root directories or parent directories.")
    parser.add_argument("--gamma-cache", type=Path, default=None, help="Optional Gamma cache JSON file.")
    parser.add_argument(
        "--refresh-gamma",
        action="store_true",
        default=False,
        help="Refresh missing or unsettled Gamma entries into --gamma-cache (fail-soft, network opt-in).",
    )
    parser.add_argument(
        "--gamma-refresh-timeout-s",
        type=float,
        default=60.0,
        help="Overall wall-clock budget in seconds for --refresh-gamma (default 60.0).",
    )
    parser.add_argument(
        "--binance-klines-cache",
        type=Path,
        default=None,
        help="Optional Binance 5m klines cache JSON file for opt-in crypto RV warm-up.",
    )
    parser.add_argument(
        "--refresh-binance-klines",
        action="store_true",
        default=False,
        help="Refresh causal Binance 5m klines into --binance-klines-cache (fail-soft, network opt-in).",
    )
    parser.add_argument(
        "--binance-klines-timeout-s",
        type=float,
        default=30.0,
        help="Overall wall-clock budget in seconds for --refresh-binance-klines (default 30.0).",
    )
    parser.add_argument("--conditions-file", type=Path, default=None, help="Optional conditionId filter file (JSON v1 or newline text).")
    parser.add_argument("--storage-options", default=None, help="Optional JSON object of fsspec storage options.")
    parser.add_argument("--out", type=Path, default=None, help="Write JSON output to file instead of stdout.")
    args = parser.parse_args(argv)

    if args.refresh_gamma and args.gamma_cache is None:
        raise SystemExit("--refresh-gamma requires --gamma-cache")
    if not math.isfinite(args.gamma_refresh_timeout_s) or args.gamma_refresh_timeout_s <= 0:
        raise SystemExit("--gamma-refresh-timeout-s must be a positive finite number")
    if args.refresh_binance_klines and args.binance_klines_cache is None:
        raise SystemExit("--refresh-binance-klines requires --binance-klines-cache")
    if not math.isfinite(args.binance_klines_timeout_s) or args.binance_klines_timeout_s <= 0:
        raise SystemExit("--binance-klines-timeout-s must be a positive finite number")

    conditions_filter: Optional[frozenset[str]] = None
    if args.conditions_file is not None:
        try:
            conditions_filter = load_conditions_file(args.conditions_file)
        except ValueError as exc:
            raise SystemExit(str(exc)) from None

    storage_options: Optional[dict[str, Any]] = None
    if args.storage_options:
        try:
            parsed = json.loads(args.storage_options)
        except json.JSONDecodeError:
            raise SystemExit("storage-options must be valid JSON") from None
        if not isinstance(parsed, dict):
            raise SystemExit("storage-options must be a JSON object")
        storage_options = parsed

    try:
        meta = extract_meta(
            args.roots,
            gamma_cache_path=args.gamma_cache,
            storage_options=storage_options,
            conditions_filter=conditions_filter,
            refresh_gamma=args.refresh_gamma,
            gamma_refresh_timeout_s=args.gamma_refresh_timeout_s,
            binance_klines_cache_path=args.binance_klines_cache,
            refresh_binance_klines=args.refresh_binance_klines,
            binance_klines_timeout_s=args.binance_klines_timeout_s,
        )
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    payload = json.dumps(meta, indent=2, sort_keys=False) + "\n"
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        tmp = args.out.with_suffix(args.out.suffix + ".tmp")
        tmp.write_text(payload, encoding="utf-8")
        tmp.replace(args.out)
    else:
        sys.stdout.write(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
