# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
Scalable Polymarket instrument metadata loader (task.1791071257).

Replaces NautilusTrader's sequential per-token CLOB fetch (120 serial GETs on a
60-market slate, with head-of-line blocking until the entire batch completes)
and supersedes static concurrency constants with four layered mechanisms:

1. **L1 in-memory single-flight coalescing** (by lowercase `condition_id`):
   both tokens of a market and any overlapping auto-load batches share one
   in-flight fetch.
2. **L2 bounded atomic on-disk JSON cache** (`PAPER_INSTRUMENT_CACHE_DIR`,
   default `/tmp/poly-instrument-cache`, TTL 900 s, max 512 entries / 8 MiB):
   serves warm restarts in milliseconds without network round-trips. Live tick
   changes still arrive over the WebSocket `_handle_instrument_update`.
3. **L3 Gamma batch-first** (`GET /markets/keyset?condition_ids=...&limit=100`):
   loads up to 100 uncached markets in ONE request with `feeSchedule` inline
   (measured live: 60 markets in 941 ms, 0 missing fields, 0 diffs vs CLOB).
   Incomplete or absent markets fall through cleanly to L4.
4. **L4 CLOB per-condition fallback with AIMD adaptive concurrency**:
   TCP-style congestion control (initial `cwnd = 2`, additive increase `+1` per
   clean RTT window up to a ceiling derived from `RLIMIT_NOFILE` headroom,
   multiplicative decrease `cwnd *= 0.5` on `429`/`5xx`/transport errors,
   honoring `Retry-After` or jittered exponential backoff via a shared pause
   timestamp inside `asyncio.Condition`).

Each market triggers `on_market_ready(condition_id, record)` the instant it
resolves so WebSocket subscribes stream immediately without head-of-line
blocking behind slower peers.

Pure module: imports no `nautilus_trader` symbols so it can be unit-tested in
any Python 3.11+ environment.
"""

from __future__ import annotations

import asyncio
import email.utils
import hashlib
import json
import logging
import math
import os
import random
import resource
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

log = logging.getLogger("poly-paper-sidecar")

DEFAULT_CACHE_DIR = "/tmp/poly-instrument-cache"
DEFAULT_CACHE_TTL_SECONDS = 900.0  # 15 min; live tick_size_change updates arrive over WS
DEFAULT_CACHE_MAX_ENTRIES = 512
DEFAULT_CACHE_MAX_BYTES = 8 * 1024 * 1024  # 8 MiB (container storage_mi=1024)
GAMMA_BATCH_LIMIT = 100  # Gamma /markets/keyset condition_ids ceiling
INITIAL_CONCURRENCY = 2  # RFC 5681 conservative dual-stream initial window
HARD_CONCURRENCY_CAP = 16  # Upper bound to avoid bursting Polymarket's public edge
MAX_PAUSE_SECONDS = 30.0
DEFAULT_CLOB_RETRIES = 2


def derive_max_concurrency(hard_cap: int = HARD_CONCURRENCY_CAP) -> int:
    """Derive CLOB fetch concurrency ceiling from soft `RLIMIT_NOFILE` headroom.

    Reserves the bulk of file descriptors for the HTTP server, WebSocket stream,
    and recorder uploads (e.g., soft nofile=1024 -> 16, 256 -> 4).
    """
    try:
        soft, _ = resource.getrlimit(resource.RLIMIT_NOFILE)
    except (OSError, ValueError):
        return max(INITIAL_CONCURRENCY, min(hard_cap, 4))
    if soft <= 0:
        return INITIAL_CONCURRENCY
    return max(INITIAL_CONCURRENCY, min(hard_cap, soft // 64))


def parse_retry_after(value: Any, *, now_wall: Optional[float] = None, max_seconds: float = MAX_PAUSE_SECONDS) -> Optional[float]:
    """Parse HTTP `Retry-After` (delta-seconds or HTTP-date), clamped safely."""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        seconds = float(text)
    except ValueError:
        try:
            target = email.utils.parsedate_to_datetime(text)
            if target.tzinfo is None:
                return None
            now = time.time() if now_wall is None else now_wall
            seconds = target.timestamp() - now
        except (TypeError, ValueError, IndexError, OverflowError, OSError):
            return None
    if not math.isfinite(seconds):
        return None
    return max(0.0, min(max_seconds, seconds))


def extract_retry_after(exc: BaseException) -> Optional[float]:
    """Best-effort extraction of `Retry-After` from an HTTP/CLOB exception."""
    for holder in (exc, getattr(exc, "response", None)):
        headers = getattr(holder, "headers", None)
        if headers is None:
            continue
        try:
            raw = headers.get("retry-after")
            if raw is None:
                raw = headers.get("Retry-After")
        except Exception:  # noqa: BLE001
            continue
        parsed = parse_retry_after(raw)
        if parsed is not None:
            return parsed
    return None


def status_code_of(exc: BaseException) -> Optional[int]:
    """Extract an HTTP status code from `PolyApiException` or httpx errors."""
    code = getattr(exc, "status_code", None)
    if isinstance(code, int):
        return code
    response = getattr(exc, "response", None)
    code = getattr(response, "status_code", None)
    if isinstance(code, int):
        return code
    return None


def is_congestion_error(exc: BaseException) -> bool:
    """True for 429, 5xx, transport errors, `PolyApiException(status_code=None)`,
    or `nautilus_pyo3` `HttpError` / `HttpTimeoutError` (none inherit OSError)."""
    code = status_code_of(exc)
    if code is not None:
        return code == 429 or 500 <= code < 600
    if type(exc).__name__ in ("PolyApiException", "HttpError", "HttpTimeoutError"):
        return True
    return isinstance(exc, (TimeoutError, ConnectionError, OSError))


class AimdConcurrencyLimiter:
    """TCP-style AIMD adaptive concurrency limiter with shared throttle pause.

    Uses `asyncio.Condition` (not a fixed `asyncio.Semaphore`) so dynamic window
    changes apply immediately to every waiting coroutine without leaked permits.
    """

    def __init__(
        self,
        *,
        initial: int = INITIAL_CONCURRENCY,
        max_window: Optional[int] = None,
        min_window: int = 1,
        base_backoff_seconds: float = 0.5,
        max_pause_seconds: float = MAX_PAUSE_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        rand: Callable[[], float] = random.random,
    ) -> None:
        derived_max = derive_max_concurrency() if max_window is None else max(1, int(max_window))
        self.min_window = max(1, int(min_window))
        self.max_window = max(self.min_window, derived_max)
        self._cwnd = float(max(self.min_window, min(self.max_window, int(initial))))
        self._base_backoff = max(0.01, float(base_backoff_seconds))
        self.max_pause_seconds = max(0.0, float(max_pause_seconds))
        self._clock = clock
        self._sleep = sleep
        self._rand = rand
        self._inflight = 0
        self._clean_streak = 0
        self._backoff_strikes = 0
        self._pause_until = 0.0
        self._throttles = 0
        self._successes = 0
        self._cond: Optional[asyncio.Condition] = None
        self._cond_loop: Optional[asyncio.AbstractEventLoop] = None

    def _condition(self) -> asyncio.Condition:
        loop = asyncio.get_running_loop()
        if self._cond is None or self._cond_loop is not loop:
            self._cond = asyncio.Condition()
            self._cond_loop = loop
        return self._cond

    @property
    def window(self) -> int:
        return max(self.min_window, int(self._cwnd))

    async def acquire(self) -> None:
        cond = self._condition()
        while True:
            pause_left = self._pause_until - self._clock()
            if pause_left > 0:
                await self._sleep(pause_left)
                continue
            async with cond:
                pause_left = self._pause_until - self._clock()
                if pause_left > 0:
                    continue
                if self._inflight < self.window:
                    self._inflight += 1
                    return
                await cond.wait()

    async def release(self) -> None:
        cond = self._condition()
        async with cond:
            self._inflight = max(0, self._inflight - 1)
            cond.notify_all()

    async def __aenter__(self) -> "AimdConcurrencyLimiter":
        await self.acquire()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await asyncio.shield(self.release())

    def record_success(self) -> None:
        """Clean venue response (200 or pre-hydration 404). Additive increase
        of +1 once one full window of clean responses completes."""
        self._successes += 1
        self._backoff_strikes = max(0, self._backoff_strikes - 1)
        self._clean_streak += 1
        if self._clean_streak >= self.window:
            self._clean_streak = 0
            if self._cwnd < self.max_window:
                self._cwnd = min(float(self.max_window), self._cwnd + 1.0)

    def record_throttle(self, retry_after: Optional[float] = None) -> float:
        """Congestion signal (429 / 5xx / transport error). Multiplicative
        decrease (`cwnd *= 0.5`) and shared pause honoring `Retry-After` or
        jittered exponential backoff. Returns applied pause seconds."""
        self._throttles += 1
        self._clean_streak = 0
        self._backoff_strikes = min(6, self._backoff_strikes + 1)
        self._cwnd = max(float(self.min_window), self._cwnd * 0.5)
        if retry_after is not None:
            delay = max(0.0, min(self.max_pause_seconds, retry_after))
        else:
            exp = min(self.max_pause_seconds, self._base_backoff * (2 ** min(self._backoff_strikes - 1, 5)))
            delay = exp * (0.5 + 0.5 * self._rand())
        target = self._clock() + delay
        if target > self._pause_until:
            self._pause_until = target
        return delay

    def snapshot(self) -> dict[str, Any]:
        return {
            "cwnd": self.window,
            "max_window": self.max_window,
            "inflight": self._inflight,
            "pause_remaining_s": round(max(0.0, self._pause_until - self._clock()), 3),
            "throttles": self._throttles,
            "successes": self._successes,
        }


def compact_clob_payload(record: dict[str, Any]) -> dict[str, Any]:
    """Keep every field `parse_polymarket_instrument` reads while dropping the
    bloated `_gamma_original` copy (lifting `feeSchedule` to top-level)."""
    out = dict(record)
    gamma = out.pop("_gamma_original", None)
    if out.get("feeSchedule") is None and isinstance(gamma, dict):
        fee_schedule = gamma.get("feeSchedule")
        if isinstance(fee_schedule, dict):
            out["feeSchedule"] = dict(fee_schedule)
    return out


def _decode_json_list(value: Any) -> Optional[list[Any]]:
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except ValueError:
            return None
        return decoded if isinstance(decoded, list) else None
    return None


def normalize_and_validate_gamma_market(
    gamma_market: Any,
    normalizer: Callable[[dict[str, Any]], dict[str, Any]],
) -> Optional[dict[str, Any]]:
    """Normalize a Gamma market dict to CLOB format only when every required
    field is explicitly present (no silent `0.001` tick-size default).

    Incomplete records return `None` so they fall through to CLOB ground truth.
    """
    if not isinstance(gamma_market, dict):
        return None
    cid = gamma_market.get("conditionId")
    question = gamma_market.get("question")
    tick_size = gamma_market.get("orderPriceMinTickSize")
    tick_valid = False
    if tick_size is not None and not isinstance(tick_size, bool):
        try:
            tick_num = float(tick_size)
            tick_valid = math.isfinite(tick_num) and tick_num > 0
        except (TypeError, ValueError):
            tick_valid = False
    token_ids = _decode_json_list(gamma_market.get("clobTokenIds"))
    outcomes = _decode_json_list(gamma_market.get("outcomes"))
    if (
        not isinstance(cid, str)
        or not cid
        or not isinstance(question, str)
        or not question
        or not tick_valid
        or not token_ids
        or not outcomes
        or len(token_ids) != len(outcomes)
        or any(not isinstance(t, str) or not t for t in token_ids)
        or any(not isinstance(o, str) for o in outcomes)
    ):
        return None
    try:
        normalized = normalizer(gamma_market)
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(normalized, dict):
        return None
    normalized = compact_clob_payload(normalized)
    if not normalized.get("condition_id") or normalized.get("minimum_tick_size") is None:
        return None
    tokens = normalized.get("tokens")
    if not isinstance(tokens, list) or len(tokens) != len(token_ids):
        return None
    return normalized


class InstrumentDiskCache:
    """Bounded, TTL-enforced, atomic on-disk JSON cache for market metadata."""

    def __init__(
        self,
        directory: Optional[str] = DEFAULT_CACHE_DIR,
        *,
        ttl_seconds: float = DEFAULT_CACHE_TTL_SECONDS,
        max_entries: int = DEFAULT_CACHE_MAX_ENTRIES,
        max_bytes: int = DEFAULT_CACHE_MAX_BYTES,
        wall: Callable[[], float] = time.time,
    ) -> None:
        self.directory = Path(directory) if directory else None
        self.ttl_seconds = max(0.0, float(ttl_seconds))
        self.max_entries = max(1, int(max_entries))
        self.max_bytes = max(1024, int(max_bytes))
        self._wall = wall
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0
        self.writes = 0
        self.errors = 0

    @classmethod
    def from_environ(cls, environ: dict[str, str] | Any) -> "InstrumentDiskCache":
        raw_dir = environ.get("PAPER_INSTRUMENT_CACHE_DIR", DEFAULT_CACHE_DIR)
        directory = raw_dir.strip() if isinstance(raw_dir, str) else ""
        try:
            ttl = float(environ.get("PAPER_INSTRUMENT_CACHE_TTL_SECONDS", str(DEFAULT_CACHE_TTL_SECONDS)))
        except ValueError:
            ttl = DEFAULT_CACHE_TTL_SECONDS
        try:
            max_entries = int(environ.get("PAPER_INSTRUMENT_CACHE_MAX_ENTRIES", str(DEFAULT_CACHE_MAX_ENTRIES)))
        except ValueError:
            max_entries = DEFAULT_CACHE_MAX_ENTRIES
        try:
            max_bytes = int(environ.get("PAPER_INSTRUMENT_CACHE_MAX_BYTES", str(DEFAULT_CACHE_MAX_BYTES)))
        except ValueError:
            max_bytes = DEFAULT_CACHE_MAX_BYTES
        return cls(
            directory or None,
            ttl_seconds=ttl,
            max_entries=max_entries,
            max_bytes=max_bytes,
        )

    @property
    def enabled(self) -> bool:
        return self.directory is not None and self.ttl_seconds > 0

    def _path_for(self, condition_id: str) -> Path:
        assert self.directory is not None
        digest = hashlib.sha256(condition_id.lower().encode("utf-8")).hexdigest()
        return self.directory / f"{digest}.json"

    def get(self, condition_id: str) -> Optional[dict[str, Any]]:
        if not self.enabled:
            return None
        path = self._path_for(condition_id)
        try:
            raw = path.read_bytes()
        except FileNotFoundError:
            with self._lock:
                self.misses += 1
            return None
        except OSError:
            with self._lock:
                self.errors += 1
                self.misses += 1
            return None
        try:
            entry = json.loads(raw.decode("utf-8"))
            saved_at = float(entry["saved_at"])
            payload = entry["payload"]
            stored_cid = str(entry["condition_id"]).lower()
        except (ValueError, KeyError, TypeError):
            self._unlink_quiet(path)
            with self._lock:
                self.misses += 1
            return None
        if not math.isfinite(saved_at) or stored_cid != condition_id.lower() or not isinstance(payload, dict):
            self._unlink_quiet(path)
            with self._lock:
                self.misses += 1
            return None
        if self._wall() - saved_at > self.ttl_seconds:
            self._unlink_quiet(path)
            with self._lock:
                self.misses += 1
            return None
        try:
            os.utime(path, None)
        except OSError:
            pass
        with self._lock:
            self.hits += 1
        return payload

    def put(self, condition_id: str, record: dict[str, Any], *, prune: bool = True) -> bool:
        if not self.enabled or self.directory is None:
            return False
        cid = condition_id.lower()
        compact = compact_clob_payload(record)
        body = json.dumps(
            {"saved_at": self._wall(), "condition_id": cid, "payload": compact},
            separators=(",", ":"),
        ).encode("utf-8")
        if len(body) > self.max_bytes // 4:
            return False
        path = self._path_for(cid)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            with open(tmp, "wb") as f:
                f.write(body)
                f.flush()
            os.replace(tmp, path)
            with self._lock:
                self.writes += 1
            if prune:
                self.prune()
            return True
        except OSError:
            with self._lock:
                self.errors += 1
            self._unlink_quiet(tmp)
            return False

    def prune(self) -> None:
        if self.directory is None:
            return
        with self._lock:
            try:
                items: list[tuple[float, int, Path]] = []
                total = 0
                with os.scandir(self.directory) as entries:
                    for entry in entries:
                        if not entry.is_file() or not entry.name.endswith(".json"):
                            continue
                        try:
                            st = entry.stat()
                        except OSError:
                            continue
                        items.append((st.st_mtime, st.st_size, Path(entry.path)))
                        total += st.st_size
                if len(items) <= self.max_entries and total <= self.max_bytes:
                    return
                items.sort(key=lambda item: item[0])  # oldest first
                count = len(items)
                for _mtime, size, path in items:
                    if count <= self.max_entries and total <= self.max_bytes:
                        break
                    if self._unlink_quiet(path):
                        count -= 1
                        total -= size
            except OSError:
                self.errors += 1

    def invalidate(self, condition_id: str) -> None:
        if self.enabled:
            self._unlink_quiet(self._path_for(condition_id))

    @staticmethod
    def _unlink_quiet(path: Path) -> bool:
        try:
            path.unlink()
            return True
        except OSError:
            return False

    def stats(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "hits": self.hits,
            "misses": self.misses,
            "writes": self.writes,
            "errors": self.errors,
        }


@dataclass
class LoadStats:
    cache_hits: int = 0
    coalesced: int = 0
    gamma_hits: int = 0
    clob_hits: int = 0
    transient_404: int = 0
    errors: int = 0


GammaBatchFetch = Callable[[list[str]], Awaitable[list[dict[str, Any]]]]
ClobFetch = Callable[[str], Awaitable[Optional[dict[str, Any]]]]
RecordEnricher = Callable[[dict[str, Any]], Awaitable[None]]
MarketCallback = Callable[[str, Optional[dict[str, Any]], Optional[BaseException]], None]


class MarketMetadataLoader:
    """Orchestrates L1 single-flight + L2 disk cache + L3 Gamma batch + L4 CLOB
    AIMD fallback, streaming each resolved market immediately via callback."""

    def __init__(
        self,
        *,
        clob_fetch: ClobFetch,
        gamma_batch_fetch: Optional[GammaBatchFetch] = None,
        gamma_normalizer: Optional[Callable[[dict[str, Any]], dict[str, Any]]] = None,
        clob_enricher: Optional[RecordEnricher] = None,
        cache: Optional[InstrumentDiskCache] = None,
        limiter: Optional[AimdConcurrencyLimiter] = None,
        clob_retries: int = DEFAULT_CLOB_RETRIES,
        gamma_batch_size: int = GAMMA_BATCH_LIMIT,
    ) -> None:
        self._clob_fetch = clob_fetch
        self._gamma_batch_fetch = gamma_batch_fetch
        self._gamma_normalizer = gamma_normalizer or (lambda m: m)
        self._clob_enricher = clob_enricher
        self.cache = cache if cache is not None else InstrumentDiskCache(None)
        self.limiter = limiter if limiter is not None else AimdConcurrencyLimiter()
        self.clob_retries = max(0, int(clob_retries))
        self.gamma_batch_size = max(1, min(GAMMA_BATCH_LIMIT, int(gamma_batch_size)))
        self._inflight: dict[str, "asyncio.Future[Optional[dict[str, Any]]]"] = {}
        self.stats = LoadStats()

    async def load_many(
        self,
        condition_ids: list[str],
        *,
        on_market: MarketCallback,
    ) -> None:
        """Load unique markets (case-insensitive) and invoke `on_market(cid,
        record_or_none, error_or_none)` the moment each market finishes.

        `record=None, error=None` denotes a transient 404 (not yet hydrated).
        """
        loop = asyncio.get_running_loop()
        # Preserve caller's original case for downstream `transient_condition_ids`.
        ordered: dict[str, str] = {}
        for cid in condition_ids:
            ordered.setdefault(cid.lower(), cid)
        if not ordered:
            return

        wait_tasks: list[asyncio.Task[None]] = []
        to_fetch: dict[str, str] = {}
        owned_futures: dict[str, asyncio.Future[Optional[dict[str, Any]]]] = {}

        async def _wait_existing(key: str, orig: str, fut: "asyncio.Future[Optional[dict[str, Any]]]") -> None:
            try:
                rec = await asyncio.shield(fut)
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if current is not None and current.cancelling() > 0:
                    raise
                on_market(orig, None, RuntimeError("instrument_load_cancelled"))
            except Exception as exc:  # noqa: BLE001
                on_market(orig, None, exc)
            else:
                on_market(orig, rec, None)

        def _finish(key: str, rec: Optional[dict[str, Any]], exc: Optional[BaseException] = None) -> None:
            fut = owned_futures.pop(key, None)
            if fut is not None and not fut.done():
                if exc is not None:
                    fut.set_exception(exc)
                    # Retrieve exception if no secondary waiter attached so asyncio
                    # never logs "Future exception was never retrieved".
                    fut.exception()
                else:
                    fut.set_result(rec)
            if fut is not None and self._inflight.get(key) is fut:
                self._inflight.pop(key, None)
            on_market(to_fetch[key], rec, exc)

        try:
            for key, orig in ordered.items():
                existing = self._inflight.get(key)
                if existing is not None:
                    self.stats.coalesced += 1
                    wait_tasks.append(asyncio.create_task(_wait_existing(key, orig, existing)))
                    continue
                cached = await asyncio.to_thread(self.cache.get, key) if self.cache.enabled else None
                if cached is not None:
                    self.stats.cache_hits += 1
                    on_market(orig, cached, None)
                    continue
                # Re-check after awaiting disk I/O so concurrent cold misses coalesce
                # instead of overwriting `_inflight[key]` and double-fetching.
                existing = self._inflight.get(key)
                if existing is not None:
                    self.stats.coalesced += 1
                    wait_tasks.append(asyncio.create_task(_wait_existing(key, orig, existing)))
                    continue
                fut: asyncio.Future[Optional[dict[str, Any]]] = loop.create_future()
                self._inflight[key] = fut
                owned_futures[key] = fut
                to_fetch[key] = orig

            remaining = dict(to_fetch)
            if remaining and self._gamma_batch_fetch is not None:
                remaining = await self._run_gamma_batches(remaining, _finish)
            if remaining:
                clob_tasks = [
                    asyncio.create_task(self._fetch_one_clob(key, orig, _finish))
                    for key, orig in remaining.items()
                ]
                results = await asyncio.gather(*clob_tasks, return_exceptions=True)
                for res in results:
                    if isinstance(res, asyncio.CancelledError):
                        raise res
                    if isinstance(res, Exception):
                        raise res
            if wait_tasks:
                wait_results = await asyncio.gather(*wait_tasks, return_exceptions=True)
                for res in wait_results:
                    if isinstance(res, asyncio.CancelledError):
                        raise res
                    if isinstance(res, Exception):
                        raise res
        finally:
            for task in wait_tasks:
                if not task.done():
                    task.cancel()
            for key, fut in list(owned_futures.items()):
                if not fut.done():
                    fut.cancel()
                if self._inflight.get(key) is fut:
                    self._inflight.pop(key, None)

    async def _run_gamma_batches(
        self,
        pending: dict[str, str],
        finish: Callable[..., None],
    ) -> dict[str, str]:
        assert self._gamma_batch_fetch is not None
        remaining = dict(pending)
        keys = list(pending.keys())
        for start in range(0, len(keys), self.gamma_batch_size):
            chunk_keys = keys[start : start + self.gamma_batch_size]
            chunk_orig = [pending[k] for k in chunk_keys]
            try:
                raw_markets = await self._gamma_batch_fetch(chunk_orig)
            except Exception as exc:  # noqa: BLE001 - fall back seamlessly to CLOB AIMD
                log.warning(
                    "gamma batch instrument fetch failed, falling back to CLOB AIMD",
                    extra={"count": len(chunk_keys), "error": f"{type(exc).__name__}: {exc}"[:200]},
                )
                continue
            to_cache: list[tuple[str, dict[str, Any]]] = []
            try:
                for raw in raw_markets or []:
                    normalized = normalize_and_validate_gamma_market(raw, self._gamma_normalizer)
                    if normalized is None:
                        continue
                    key = str(normalized["condition_id"]).lower()
                    if key not in remaining:
                        continue
                    remaining.pop(key)
                    self.stats.gamma_hits += 1
                    if self.cache.enabled:
                        to_cache.append((key, normalized))
                    # Stream subscribe immediately before persisting to disk.
                    finish(key, normalized, None)
            finally:
                if to_cache:
                    await asyncio.gather(
                        *(asyncio.to_thread(self.cache.put, k, rec, prune=False) for k, rec in to_cache),
                        return_exceptions=True,
                    )
                    await asyncio.to_thread(self.cache.prune)
        return remaining

    async def _fetch_one_clob(
        self,
        key: str,
        orig: str,
        finish: Callable[..., None],
    ) -> None:
        attempt = 0
        while True:
            should_retry = False
            try:
                async with self.limiter:
                    try:
                        record = await self._clob_fetch(orig)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        code = status_code_of(exc)
                        if code == 404:
                            self.limiter.record_success()
                            self.stats.transient_404 += 1
                            finish(key, None, None)
                            return
                        if is_congestion_error(exc):
                            # Update AIMD window & pause_until BEFORE releasing the slot.
                            retry_after = extract_retry_after(exc)
                            delay = self.limiter.record_throttle(retry_after=retry_after)
                            log.warning(
                                "CLOB instrument fetch throttled; AIMD backed off",
                                extra={
                                    "condition_id": orig,
                                    "status_code": code,
                                    "retry_after_s": round(delay, 3),
                                    "cwnd": self.limiter.window,
                                    "attempt": attempt + 1,
                                },
                            )
                            if attempt < self.clob_retries:
                                should_retry = True
                            else:
                                self.stats.errors += 1
                                finish(key, None, exc)
                                return
                        else:
                            self.stats.errors += 1
                            finish(key, None, exc)
                            return
                    else:
                        self.limiter.record_success()
            except asyncio.CancelledError:
                raise
            if should_retry:
                attempt += 1
                continue
            if record is None:
                self.stats.transient_404 += 1
                finish(key, None, None)
                return
            compact = compact_clob_payload(record)
            if self._clob_enricher is not None and compact.get("feeSchedule") is None:
                try:
                    await self._clob_enricher(compact)
                except Exception:  # noqa: BLE001 - fee enrichment matches upstream best-effort
                    pass
            self.stats.clob_hits += 1
            finish(key, compact, None)
            if self.cache.enabled:
                await asyncio.to_thread(self.cache.put, key, compact)
            return
