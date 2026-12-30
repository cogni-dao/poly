# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
Market-tape recorder for hosted paper (task.1791071223, hub design
`hosted-market-tape`).

Records the raw live stream the sidecar already reads, plus every paper order
it serves, so a backtest can replay them on the same NautilusTrader engine.
Poly writes no fill, queue or fee logic here: it only stores facts.

Store layout, one writer per root (`<uri>/<env>/<bootId>/`):

  data/<cls>/<instrument>/<start>_<end>.parquet   NautilusTrader's own catalog
                                                  (OrderBookDelta, TradeTick,
                                                  BinaryOption instruments)
  tables/feed_markers/<seq0>-<seq1>.parquet       subscribe, unsubscribe,
                                                  raw_book, book_reset,
                                                  reconnect, gap, boot_start,
                                                  boot_end, record_release
  tables/paper_commands/...                       place / cancel commands
  tables/paper_fills/...                          fills from engine events

Markers, commands and fills share ONE `seq` counter, so a replay can order a
command against feed events when their timestamps tie.

Invariants (hub atom `hosted-market-tape`):
- RECORD_RAW_ONLY: `Venue` records a print before it mirrors it.
- NO_IO_ON_FEED_THREAD: the feed thread only appends to memory.
- GAP_IS_RECORDED: a dropped batch writes a `gap` marker.
- BOUNDED: event cap AND byte cap on the buffer, a daily byte cap, and a
  hold that ends when the market closes, or after 6 h with no account on it.

Write path (finding from a live prototype, 2026-12-21): `asyncio.to_thread(
catalog.write_data, batch)` hung forever once NautilusTrader's live
TradingNode ran in the same process. `write_data` mixes NautilusTrader's
serializer with file I/O, so this module splits it: every NautilusTrader call
(grouping, `_objects_to_table`) runs on the loop thread, in slices of at most
`slice_rows` rows that yield between slices; the worker thread runs only
pyarrow + fsspec (Parquet encode, upload). The loop-thread cost is the Arrow
conversion: 22 ms for the 11,365-event NFL tape (about 2 ms per 1,000 rows).
"""

from __future__ import annotations

import asyncio
import ctypes
import functools
import gc
import json
import logging
import math
import re
import resource
import sys
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Mapping, Optional

log = logging.getLogger("poly-paper-sidecar")

EVENT_RECORDER_DISABLED = "adapter.paper_sidecar.recorder_disabled"
EVENT_RECORDER_STARTED = "adapter.paper_sidecar.recorder_started"
EVENT_RECORDER_FLUSHED = "adapter.paper_sidecar.recorder_flushed"
EVENT_RECORDER_FLUSH_FAILED = "adapter.paper_sidecar.recorder_flush_failed"
EVENT_RECORDER_OVERFLOW = "adapter.paper_sidecar.recorder_overflow"
EVENT_RECORDER_CAP_REACHED = "adapter.paper_sidecar.recorder_cap_reached"
EVENT_RECORDER_HARD_CAP_REACHED = "adapter.paper_sidecar.recorder_hard_cap_reached"
EVENT_RECORDER_USAGE_HYDRATED = "adapter.paper_sidecar.recorder_usage_hydrated"
EVENT_RECORDER_USAGE_TRUNCATED = "adapter.paper_sidecar.recorder_usage_truncated"
EVENT_RECORDER_USAGE_FAILED = "adapter.paper_sidecar.recorder_usage_failed"
EVENT_RECORDER_DAY_ROLLOVER = "adapter.paper_sidecar.recorder_day_rollover"
EVENT_RECORDER_HOOK_FAILED = "adapter.paper_sidecar.recorder_hook_failed"
EVENT_RECORDER_INIT_FAILED = "adapter.paper_sidecar.recorder_init_failed"

DEFAULT_DAILY_CAP_BYTES = 2_000_000_000
DAILY_CAP_BYTES_BOUNDS = (100_000_000, 50_000_000_000)
DAILY_HARD_CAP_BYTES_BOUNDS = (100_000_000, 62_500_000_000)
DAILY_USAGE_WRITE_SECONDS = 300.0
DAILY_USAGE_WRITE_BYTES = 50_000_000
DAILY_USAGE_REFRESH_SECONDS = 600.0
DAILY_USAGE_MAX_KEYS = 2_000
DAILY_USAGE_MAX_OBJECT_BYTES = 4_096
DAILY_USAGE_TIMEOUT_SECONDS = 10.0
DAILY_USAGE_SHUTDOWN_TIMEOUT_SECONDS = 3.0
_DAILY_USAGE_DIR = "_daily_usage"
_DAILY_USAGE_MAX_PENDING_DAYS = 7
_RECORD_ENV_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z", re.ASCII)

# Measured on the real NFL tape: about 200 bytes an event in memory.
BYTES_DATA_EVENT = 200
BYTES_INSTRUMENT = 1_500
BYTES_MARKER = 300
BYTES_COMMAND = 1_200
BYTES_FILL = 400

TABLE_MARKERS = "feed_markers"
TABLE_COMMANDS = "paper_commands"
TABLE_FILLS = "paper_fills"
_ROW_BYTES = {TABLE_MARKERS: BYTES_MARKER, TABLE_COMMANDS: BYTES_COMMAND, TABLE_FILLS: BYTES_FILL}

MARKER_KINDS = (
    "subscribe",
    "unsubscribe",
    "raw_book",
    "book_reset",
    "gap",
    "reconnect",
    "boot_start",
    "boot_end",
    "record_release",
    "rewards_params",
    "external_signal",
)


def _row_nbytes(table: str, row: Mapping[str, Any]) -> int:
    """Actual charged buffer bytes for a control row. Dynamic for `feed_markers`
    so large `rewards_params` JSON payloads never underreport `buffer_bytes`."""
    if table == TABLE_MARKERS:
        detail = row.get("detail")
        if isinstance(detail, str) and detail:
            return max(BYTES_MARKER, len(detail.encode("utf-8")) + 128)
    return _ROW_BYTES[table]


def _valid_hold_seconds(val: Optional[float]) -> Optional[float]:
    if val is None or isinstance(val, bool) or not math.isfinite(val) or val <= 0:
        return None
    return float(val)


_LIBC: Optional[Any] = None
_LIBC_TRIED = False


def _read_cgroup_mb(paths: tuple[str, ...]) -> Optional[float]:
    """Read a cgroup v2/v1 byte counter in MiB, ignoring unlimited sentinels."""
    for path in paths:
        try:
            raw = Path(path).read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if not raw or raw == "max":
            return None
        try:
            value = int(raw)
        except ValueError:
            continue
        if value < 0 or value >= (1 << 50):
            return None
        return round(value / (1024 * 1024), 1)
    return None


def cgroup_memory_limit_mb() -> Optional[float]:
    """Container memory limit in MiB from cgroup v2 or v1, or None if unbounded."""
    return _read_cgroup_mb(("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"))


def cgroup_memory_usage_mb() -> Optional[float]:
    """Current cgroup memory usage in MiB (the counter the OOM killer enforces)."""
    return _read_cgroup_mb(("/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"))


def release_glibc_memory() -> None:
    """Ask glibc to return free heap pages to the OS (`malloc_trim(0)`).
    No-op on non-Linux hosts or if libc does not expose `malloc_trim`."""
    global _LIBC, _LIBC_TRIED
    if not sys.platform.startswith("linux"):
        return
    if not _LIBC_TRIED:
        _LIBC_TRIED = True
        try:
            _LIBC = ctypes.CDLL("libc.so.6")
        except Exception:  # noqa: BLE001
            _LIBC = None
    if _LIBC is None:
        return
    try:
        trim = getattr(_LIBC, "malloc_trim", None)
        if trim is not None:
            trim(0)
    except Exception:  # noqa: BLE001
        pass


def pyarrow_allocated_mb() -> Optional[float]:
    """Bytes currently held by PyArrow's default pool (without importing it)."""
    pa = sys.modules.get("pyarrow")
    if pa is None:
        return None
    try:
        return round(pa.default_memory_pool().bytes_allocated() / (1024 * 1024), 2)
    except Exception:  # noqa: BLE001
        return None


def release_pyarrow_memory() -> None:
    """Return freed Arrow buffers to the OS (no-op unless pyarrow is loaded)."""
    pa = sys.modules.get("pyarrow")
    if pa is None:
        return
    try:
        pa.default_memory_pool().release_unused()
    except Exception:  # noqa: BLE001
        pass


def process_memory() -> dict[str, Optional[float]]:
    """Current/peak RSS, anonymous RSS, cgroup usage & limit, and PyArrow pool (MiB)."""
    rss_mb: Optional[float] = None
    rss_anon_mb: Optional[float] = None
    peak_mb: Optional[float] = None
    try:
        status = Path("/proc/self/status").read_text(encoding="utf-8")
        for line in status.splitlines():
            if line.startswith("VmRSS:"):
                rss_mb = round(int(line.split()[1]) / 1024.0, 1)
            elif line.startswith("RssAnon:"):
                rss_anon_mb = round(int(line.split()[1]) / 1024.0, 1)
            elif line.startswith("VmHWM:"):
                peak_mb = round(int(line.split()[1]) / 1024.0, 1)
    except (OSError, ValueError, IndexError):
        pass
    if peak_mb is None:
        try:
            ru_max = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            # Darwin reports bytes; Linux reports KiB.
            divisor = (1024.0 * 1024.0) if sys.platform == "darwin" else 1024.0
            peak_mb = round(ru_max / divisor, 1)
        except Exception:  # noqa: BLE001
            pass
    return {
        "rss_mb": rss_mb if rss_mb is not None else peak_mb,
        "rss_anon_mb": rss_anon_mb,
        "rss_peak_mb": peak_mb,
        "cgroup_mb": cgroup_memory_usage_mb(),
        "mem_limit_mb": cgroup_memory_limit_mb(),
        "pyarrow_mb": pyarrow_allocated_mb(),
    }


@dataclass
class RecorderConfig:
    uri: str  # `file:///dir` or `s3://bucket`
    env: str
    boot_id: str
    storage_options: dict[str, Any] = field(default_factory=dict)
    # Sized for the preview 768 MiB container (bug.5331 / bug.5267 / bug.5355):
    # preview measured 1,600-2,400 ev/s steady and up to ~3,400 ev/s peak
    # (~24-26 B/ev compressed Parquet). At 900k flush_events (old PR #702
    # default), 20/20 boots OOM-killed at 6-10 min right after the first flush
    # (buffer + Arrow pool + 52-197 s upload overlap). 120k flush_events with
    # 12 sliding I/O workers and selective hot-instrument flushes (story.5075
    # Slice 1B) clears peak ingress while cutting small-file R2 PUTs, and 320k
    # max_events / 64 MB leaves headroom for an in-flight batch plus peak
    # ingress while concurrent Arrow->Parquet encodes stay capped at 2.
    flush_seconds: float = 120.0
    flush_events: int = 120_000
    max_events: int = 320_000
    max_bytes: int = 64_000_000  # max_events x BYTES_DATA_EVENT: aligned with event cap
    daily_cap_bytes: int = DEFAULT_DAILY_CAP_BYTES
    daily_hard_cap_bytes: Optional[int] = None
    daily_usage_write_seconds: float = DAILY_USAGE_WRITE_SECONDS
    daily_usage_write_bytes: int = DAILY_USAGE_WRITE_BYTES
    daily_usage_refresh_seconds: float = DAILY_USAGE_REFRESH_SECONDS
    daily_usage_max_keys: int = DAILY_USAGE_MAX_KEYS
    daily_usage_max_object_bytes: int = DAILY_USAGE_MAX_OBJECT_BYTES
    daily_usage_timeout_seconds: float = DAILY_USAGE_TIMEOUT_SECONDS
    daily_usage_shutdown_timeout_seconds: float = DAILY_USAGE_SHUTDOWN_TIMEOUT_SECONDS
    hold_seconds: float = 6 * 3600.0
    close_poll_seconds: float = 300.0
    maintain_seconds: float = 30.0
    slice_rows: int = 10_000
    # Markers, commands and fills are carried across a data drop, so they get
    # their own ceiling: whichever of the two is hit first.
    max_row_events: int = 20_000
    max_row_bytes: int = 8_000_000
    write_timeout_seconds: float = 120.0
    # NautilusTrader's catalog keeps one directory per instrument and records the
    # instrument only in each file's metadata, so a flush is one Parquet per
    # instrument and type. With PyArrow C++ thread pools pinned to 1,
    # encoding ~1k rows takes ~1 ms CPU while R2 PUTs are RTT-bound
    # (~1.1-1.5 s), so a sliding pool of 12 I/O workers drains hot flushes
    # quickly (no wave barriers, bug.5355 / story.5075 Slice 1B) while
    # `encode_concurrency=2` caps concurrent Parquet encodes and temporary
    # Arrow/buffer spikes inside 768 MiB.
    upload_concurrency: int = 12
    encode_concurrency: int = 2
    # Deprecated no-op retained for backwards compatibility with caller kwargs;
    # uploads now use a sliding window bounded by `upload_concurrency`.
    upload_wave_files: int = 8
    # Minimum `(deltas + trades)` per instrument for inclusion in a volume-triggered
    # hot flush (`0` disables selective flushing). Cold instruments stay buffered
    # until the `flush_seconds` full-flush max-age bound, RSS wake, or shutdown.
    min_hot_flush_events: int = 250
    # Early flush trigger when cgroup memory limit is known (e.g. 0.75 * 768 =
    # 576 MiB), preferring `cgroup_mb` (falling back to `rss_anon_mb`, then
    # `rss_mb`) so shared mapped pages in VmRSS do not trigger 30 s flush storms.
    flush_rss_ratio: float = 0.75
    flush_rss_cooldown_seconds: float = 30.0

    def __post_init__(self) -> None:
        if self.daily_hard_cap_bytes is None:
            self.daily_hard_cap_bytes = max(self.daily_cap_bytes, (self.daily_cap_bytes * 5) // 4)
        elif self.daily_hard_cap_bytes < self.daily_cap_bytes:
            raise ValueError(
                f"daily_hard_cap_bytes={self.daily_hard_cap_bytes} must be >= daily_cap_bytes={self.daily_cap_bytes}"
            )

    def protocol_and_env_root(self) -> tuple[str, str]:
        """fsspec protocol and the `<env>` prefix root in that filesystem."""
        scheme, _, rest = self.uri.partition("://")
        if not rest:
            raise ValueError("record_uri_invalid")
        base = rest.rstrip("/")
        if scheme == "file":
            return "file", f"/{base.lstrip('/')}/{self.env}"
        return scheme, f"{base}/{self.env}"

    def protocol_and_root(self) -> tuple[str, str]:
        """fsspec protocol and the `<env>/<bootId>` root in that filesystem."""
        scheme, env_root = self.protocol_and_env_root()
        return scheme, f"{env_root}/{self.boot_id}"


UPLOAD_CONCURRENCY_BOUNDS = (1, 16)
ENCODE_CONCURRENCY_BOUNDS = (1, 2)
FLUSH_EVENTS_BOUNDS = (20_000, 240_000)
MAX_EVENTS_BOUNDS = (80_000, 320_000)
MAX_BYTES_BOUNDS = (16_000_000, 64_000_000)
MIN_HOT_FLUSH_EVENTS_BOUNDS = (0, 100_000)


def _parse_env_int(environ: Mapping[str, str], name: str, *, default: int, lo: int, hi: int) -> int:
    """Parse a strict ASCII unsigned integer env knob within `[lo, hi]`."""
    raw_val = environ.get(name)
    if raw_val is None:
        return default
    if not isinstance(raw_val, str):
        raise ValueError(f"{name} must be an ASCII integer in [{lo}, {hi}]")
    raw = raw_val.strip()
    if not raw:
        return default
    if not (raw.isascii() and raw.isdigit()):
        raise ValueError(f"{name} must be an ASCII integer in [{lo}, {hi}]")
    value = int(raw)
    if value < lo or value > hi:
        raise ValueError(f"{name}={value} out of bounds [{lo}, {hi}]")
    return value


def _parse_record_env(environ: Mapping[str, str], *, default: str) -> str:
    """Validate optional `PAPER_RECORD_ENV` prefix override (`ABSENT_IS_OLD`)."""
    raw_val = environ.get("PAPER_RECORD_ENV")
    if raw_val is None:
        return default
    if not isinstance(raw_val, str):
        raise ValueError("PAPER_RECORD_ENV must be a valid prefix segment")
    raw = raw_val.strip()
    if not raw:
        return default
    if ".." in raw or not _RECORD_ENV_RE.fullmatch(raw):
        raise ValueError(
            "PAPER_RECORD_ENV must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ without '..'"
        )
    return raw


def _tuning_from_environ(environ: Mapping[str, str]) -> dict[str, int]:
    """Bounded Slice 1B/1C tuning overrides from env, enforcing 768 MiB and cap coupling guards."""
    upload_concurrency = _parse_env_int(
        environ, "PAPER_RECORD_UPLOAD_CONCURRENCY", default=12, lo=UPLOAD_CONCURRENCY_BOUNDS[0], hi=UPLOAD_CONCURRENCY_BOUNDS[1]
    )
    encode_concurrency = _parse_env_int(
        environ, "PAPER_RECORD_ENCODE_CONCURRENCY", default=2, lo=ENCODE_CONCURRENCY_BOUNDS[0], hi=ENCODE_CONCURRENCY_BOUNDS[1]
    )
    flush_events = _parse_env_int(
        environ, "PAPER_RECORD_FLUSH_EVENTS", default=120_000, lo=FLUSH_EVENTS_BOUNDS[0], hi=FLUSH_EVENTS_BOUNDS[1]
    )
    max_events = _parse_env_int(
        environ, "PAPER_RECORD_MAX_EVENTS", default=320_000, lo=MAX_EVENTS_BOUNDS[0], hi=MAX_EVENTS_BOUNDS[1]
    )
    max_bytes = _parse_env_int(
        environ, "PAPER_RECORD_MAX_BYTES", default=64_000_000, lo=MAX_BYTES_BOUNDS[0], hi=MAX_BYTES_BOUNDS[1]
    )
    min_hot_flush_events = _parse_env_int(
        environ,
        "PAPER_RECORD_MIN_HOT_FLUSH_EVENTS",
        default=250,
        lo=MIN_HOT_FLUSH_EVENTS_BOUNDS[0],
        hi=MIN_HOT_FLUSH_EVENTS_BOUNDS[1],
    )
    daily_cap_bytes = _parse_env_int(
        environ,
        "PAPER_RECORD_DAILY_CAP_BYTES",
        default=DEFAULT_DAILY_CAP_BYTES,
        lo=DAILY_CAP_BYTES_BOUNDS[0],
        hi=DAILY_CAP_BYTES_BOUNDS[1],
    )
    daily_hard_cap_bytes = _parse_env_int(
        environ,
        "PAPER_RECORD_DAILY_HARD_CAP_BYTES",
        default=(daily_cap_bytes * 5) // 4,
        lo=DAILY_HARD_CAP_BYTES_BOUNDS[0],
        hi=DAILY_HARD_CAP_BYTES_BOUNDS[1],
    )
    if flush_events >= max_events:
        raise ValueError(f"PAPER_RECORD_FLUSH_EVENTS={flush_events} must be < PAPER_RECORD_MAX_EVENTS={max_events}")
    if max_events * BYTES_DATA_EVENT > max_bytes:
        raise ValueError(
            f"PAPER_RECORD_MAX_EVENTS={max_events} * {BYTES_DATA_EVENT} exceeds PAPER_RECORD_MAX_BYTES={max_bytes}"
        )
    if daily_hard_cap_bytes < daily_cap_bytes:
        raise ValueError(
            f"PAPER_RECORD_DAILY_HARD_CAP_BYTES={daily_hard_cap_bytes} must be >= PAPER_RECORD_DAILY_CAP_BYTES={daily_cap_bytes}"
        )
    return {
        "upload_concurrency": upload_concurrency,
        "encode_concurrency": encode_concurrency,
        "flush_events": flush_events,
        "max_events": max_events,
        "max_bytes": max_bytes,
        "min_hot_flush_events": min_hot_flush_events,
        "daily_cap_bytes": daily_cap_bytes,
        "daily_hard_cap_bytes": daily_hard_cap_bytes,
    }


def config_from_environ(
    environ: Mapping[str, str], *, boot_id: str, env: str
) -> tuple[Optional[RecorderConfig], str]:
    """`(config, "")` when recording is configured, else `(None, reason)`.
    `PAPER_RECORD_URI` (a `file://` path for tests and local runs) wins; else
    all four `POLY_TAPE_S3_*` settings must be present."""
    uri = (environ.get("PAPER_RECORD_URI") or "").strip()
    if uri:
        record_env = _parse_record_env(environ, default=env)
        return RecorderConfig(uri=uri, env=record_env, boot_id=boot_id, **_tuning_from_environ(environ)), ""
    keys = (
        "POLY_TAPE_S3_ENDPOINT",
        "POLY_TAPE_S3_BUCKET",
        "POLY_TAPE_S3_WRITE_KEY_ID",
        "POLY_TAPE_S3_WRITE_SECRET",
    )
    present = [k for k in keys if (environ.get(k) or "").strip()]
    if not present:
        return None, "no_tape_settings"
    if len(present) != len(keys):
        return None, "incomplete_tape_settings:" + ",".join(k for k in keys if k not in present)
    record_env = _parse_record_env(environ, default=env)
    config = RecorderConfig(
        uri=f"s3://{environ['POLY_TAPE_S3_BUCKET'].strip()}",
        env=record_env,
        boot_id=boot_id,
        storage_options={
            "key": environ["POLY_TAPE_S3_WRITE_KEY_ID"].strip(),
            "secret": environ["POLY_TAPE_S3_WRITE_SECRET"].strip(),
            "client_kwargs": {"endpoint_url": environ["POLY_TAPE_S3_ENDPOINT"].strip()},
            "use_listings_cache": False,
            "skip_instance_cache": True,
        },
        **_tuning_from_environ(environ),
    )
    return config, ""


# ─── Arrow schemas (built lazily so a disabled recorder imports no pyarrow) ──


def _schemas() -> dict[str, Any]:
    import pyarrow as pa
    import pyarrow.parquet  # noqa: F401 - imported here, never first on the worker

    # Cap PyArrow C++ thread pools inside containerized cgroup limits; default
    # counts read the host core count (often 32-128) and inflate mimalloc RSS.
    for setter, count in ((getattr(pa, "set_cpu_count", None), 1), (getattr(pa, "set_io_thread_count", None), 1)):
        if setter is not None:
            try:
                setter(count)
            except Exception:  # noqa: BLE001
                pass

    return {
        TABLE_MARKERS: pa.schema(
            [
                ("seq", pa.int64()),
                ("ts_ns", pa.int64()),
                ("kind", pa.string()),
                ("condition_id", pa.string()),
                ("token_id", pa.string()),
                ("instrument_id", pa.string()),
                ("epoch", pa.int64()),
                ("detail", pa.string()),
            ]
        ),
        TABLE_COMMANDS: pa.schema(
            [
                ("seq", pa.int64()),
                ("received_ns", pa.int64()),
                ("applied_ns", pa.int64()),
                ("command", pa.string()),
                ("account_hash", pa.string()),
                ("client_order_id", pa.string()),
                ("order_id", pa.string()),
                ("market_id", pa.string()),
                ("token_id", pa.string()),
                ("outcome", pa.string()),
                ("side", pa.string()),
                ("size_usdc", pa.float64()),
                ("limit_price", pa.float64()),
                ("post_only", pa.bool_()),
                ("fill_or_kill", pa.bool_()),
                ("result", pa.string()),
                ("http_status", pa.int32()),
                ("code", pa.string()),
                ("request", pa.string()),
                ("receipt", pa.string()),
            ]
        ),
        TABLE_FILLS: pa.schema(
            [
                ("seq", pa.int64()),
                ("ts_ns", pa.int64()),
                ("account_hash", pa.string()),
                ("order_id", pa.string()),
                ("client_order_id", pa.string()),
                ("instrument_id", pa.string()),
                ("side", pa.string()),
                ("last_qty", pa.float64()),
                ("last_px", pa.float64()),
                ("commission", pa.float64()),
                ("liquidity", pa.string()),
                ("trade_id", pa.string()),
            ]
        ),
    }


def _json(value: Any) -> str:
    return json.dumps(value, default=str, separators=(",", ":"), sort_keys=True)


@dataclass
class _Job:
    """One Parquet file: an Arrow table built on the loop thread and the
    object path it goes to. The worker only encodes and uploads it."""

    path: str
    table: Any
    events: int
    rows: Optional[str] = None  # the row table's name; None for catalog data
    nbytes: int = 0  # charged buffer bytes represented by this job
    is_instrument: bool = False
    done: bool = False
    released: bool = False  # loop-thread-only: retired from batch and global counters
    size: int = 0
    payload: Optional[bytes] = None  # compressed Parquet bytes kept on retry (10x smaller than Arrow)
    lock: threading.Lock = field(default_factory=threading.Lock)  # one attempt at a time per file


class _InstrumentBucket:
    __slots__ = ("iid", "deltas", "trades", "first_ns", "last_ns")

    def __init__(self, iid: Any) -> None:
        self.iid = iid
        self.deltas: list[Any] = []
        self.trades: list[Any] = []
        self.first_ns = 0
        self.last_ns = 0

    @property
    def events(self) -> int:
        return len(self.deltas) + len(self.trades)

    @property
    def nbytes(self) -> int:
        return (len(self.deltas) + len(self.trades)) * BYTES_DATA_EVENT

    def touch(self, ts: int) -> None:
        if not ts:
            return
        if not self.first_ns or ts < self.first_ns:
            self.first_ns = ts
        if ts > self.last_ns:
            self.last_ns = ts


class _Batch:
    __slots__ = ("by_iid", "instruments", "rows", "events", "bytes", "first_ns", "last_ns", "jobs", "inflight", "iids")

    def __init__(self) -> None:
        self.by_iid: dict[Any, _InstrumentBucket] = {}
        self.instruments: list[Any] = []
        self.rows: dict[str, list[dict[str, Any]]] = {TABLE_MARKERS: [], TABLE_COMMANDS: [], TABLE_FILLS: []}
        self.events = 0
        self.bytes = 0
        self.first_ns = 0
        self.last_ns = 0
        self.jobs: Optional[list[_Job]] = None
        self.inflight = False
        self.iids: set[Any] = set()  # instruments whose data this batch holds

    def data_event_count(self) -> int:
        return sum(b.events for b in self.by_iid.values())

    def row_count(self) -> int:
        return sum(len(r) for r in self.rows.values())

    def touch(self, ts: int) -> None:
        if not ts:
            return
        if not self.first_ns or ts < self.first_ns:
            self.first_ns = ts
        if ts > self.last_ns:
            self.last_ns = ts


def _recompute_batch_bounds(batch: _Batch) -> None:
    """Recompute `iids`, `first_ns`, and `last_ns` from remaining contents."""
    iids: set[Any] = set()
    first_ns = 0
    last_ns = 0

    def _absorb(ts: int) -> None:
        nonlocal first_ns, last_ns
        if not ts:
            return
        if not first_ns or ts < first_ns:
            first_ns = ts
        if ts > last_ns:
            last_ns = ts

    for bucket in batch.by_iid.values():
        if bucket.iid is not None:
            iids.add(bucket.iid)
        _absorb(bucket.first_ns)
        _absorb(bucket.last_ns)
    for inst in batch.instruments:
        inst_iid = getattr(inst, "id", None)
        if inst_iid is not None:
            iids.add(inst_iid)
        _absorb(getattr(inst, "ts_init", 0) or 0)
    for name, rows in batch.rows.items():
        if not rows:
            continue
        ts_key = "received_ns" if name == TABLE_COMMANDS else "ts_ns"
        for row in rows:
            _absorb(row.get(ts_key) or 0)
    batch.iids = iids
    batch.first_ns = first_ns
    batch.last_ns = last_ns


@dataclass
class _Hold:
    condition_id: str
    iids: tuple[Any, ...]
    first_touch: float
    last_poll: float
    instruments_recorded: bool = False
    resumed: bool = False  # held again while the feed kept delivering: needs a snapshot
    hold_seconds: Optional[float] = None
    token_ids: tuple[str, ...] = ()


ClosedProbe = Callable[[str], Awaitable[bool]]


def _safe(default: Any = None) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """A recorder hook runs inside the feed and command paths. An error in it
    must never skip `account.run` or fault an account: log the first of each
    hook, count every one (`hook_errors` in `/recorder-v1`), return `default`."""

    def deco(fn: Callable[..., Any]) -> Callable[..., Any]:
        @functools.wraps(fn)
        def wrapper(self: "Recorder", *args: Any, **kwargs: Any) -> Any:
            try:
                return fn(self, *args, **kwargs)
            except Exception as exc:  # noqa: BLE001 - recording never breaks serving
                self._hook_failed(fn.__name__, exc)
                return default

        return wrapper

    return deco


class Recorder:
    """The recorder. Every method except the worker's `_put` runs on the one
    event-loop thread. A disabled recorder (`enabled == False`) answers every
    hook as a no-op, so callers never branch."""

    def __init__(
        self,
        config: Optional[RecorderConfig] = None,
        *,
        reason: str = "",
        closed_probe: Optional[ClosedProbe] = None,
        wall: Callable[[], float] = time.time,
    ) -> None:
        self.config = config
        self.enabled = config is not None
        self.reason = reason
        self._closed_probe = closed_probe
        self._wall = wall
        self._clock: Callable[[], int] = time.time_ns
        self._on_release: Optional[Callable[[str, str], None]] = None
        self._seq = 0
        self._open = _Batch()
        self._pending: deque[_Batch] = deque()
        self._buffer_events = 0
        self._buffer_bytes = 0
        self._holds: dict[str, _Hold] = {}
        self._held_iids: set[Any] = set()
        self._last_ends: dict[str, int] = {}
        self._day = ""
        self._day_num = -1
        self._bytes_today = 0
        self._bytes_today_prior_boots = 0
        self._usage_truncated = False
        self._cap_logged_day = ""
        self._hard_cap_logged_day = ""
        self._hard_cap_paused = False
        self._upload_failures = 0
        self._prepare_failures = 0
        self._dropped_rows: dict[str, int] = {TABLE_MARKERS: 0, TABLE_COMMANDS: 0, TABLE_FILLS: 0}
        self._dropped_events = 0
        self._total_events = 0
        self._total_bytes = 0
        self._last_events = 0
        self._last_bytes = 0
        self._last_files_uploaded = 0
        self._last_flush_duration_ms = 0
        self._last_flush_kind: Optional[str] = None
        self._last_carried_events = 0
        self._last_flush = self._wall()
        self._last_full_flush = self._last_flush
        self._usage_last_write_wall = self._last_flush
        self._usage_last_written_bytes = 0
        self._usage_last_written_day = ""
        self._usage_last_refresh_wall = self._last_flush
        self._usage_rollover_refresh_pending = False
        self._pending_usage_writes: dict[str, tuple[int, float]] = {}
        self._usage_lock: Optional[asyncio.Lock] = None
        self._usage_task: Optional[asyncio.Task[Any]] = None
        self._wake_reason: Optional[str] = None
        self._wake: Optional[asyncio.Event] = None
        self._lock: Optional[asyncio.Lock] = None
        self._tasks: list[asyncio.Task] = []
        self._executor: Optional[ThreadPoolExecutor] = None
        self._dropping = False
        self._stopped = False
        self._hook_errors = 0
        self._hook_logged: set[str] = set()
        self._uploaded = 0  # bytes of every upload that completed, drained at each flush
        self._uploaded_lock = threading.Lock()
        self._encode_sem = threading.Semaphore(max(1, config.encode_concurrency if config is not None else 1))
        self._mem_limit_mb = cgroup_memory_limit_mb()
        self._last_rss_wake = 0.0
        self._account_held: Callable[[str], bool] = lambda _cid: False
        self._maker_rebate_enabled: Optional[bool] = None
        self._feed: Optional[Any] = None
        self._schemas: dict[str, Any] = {}
        self._catalog: Any = None
        self._fs: Any = None
        self._env_root = ""
        self._root = ""
        self._local = False
        if config is not None:
            try:
                self._open_store(config)
            except Exception as exc:  # noqa: BLE001 - a store init error must never abort boot
                self.enabled = False
                self.config = None
                self.reason = f"store_init_failed:{type(exc).__name__}"
                log.error(
                    "market-tape store init failed, recorder off",
                    extra={"event": EVENT_RECORDER_INIT_FAILED, "error": f"{type(exc).__name__}: {exc}"[:300]},
                )

    def _hook_failed(self, name: str, exc: Exception) -> None:
        self._hook_errors += 1
        if name not in self._hook_logged:
            self._hook_logged.add(name)
            log.error(
                "recorder hook failed",
                extra={"event": EVENT_RECORDER_HOOK_FAILED, "hook": name, "error": f"{type(exc).__name__}: {exc}"[:300]},
                exc_info=True,
            )

    @classmethod
    def disabled(cls, reason: str = "disabled") -> "Recorder":
        return cls(None, reason=reason)

    @classmethod
    def from_environ(
        cls,
        environ: Mapping[str, str],
        *,
        boot_id: str,
        env: str,
        closed_probe: Optional[ClosedProbe] = None,
    ) -> "Recorder":
        try:
            config, reason = config_from_environ(environ, boot_id=boot_id, env=env)
            return cls(config, reason=reason, closed_probe=closed_probe)
        except Exception as exc:  # noqa: BLE001 - never abort boot
            log.error(
                "market-tape settings unusable, recorder off",
                extra={"event": EVENT_RECORDER_INIT_FAILED, "error": f"{type(exc).__name__}: {exc}"[:300]},
            )
            return cls(None, reason=f"settings_failed:{type(exc).__name__}")

    def _open_store(self, config: RecorderConfig) -> None:
        from nautilus_trader.persistence.catalog import ParquetDataCatalog

        protocol, root = config.protocol_and_root()
        _, env_root = config.protocol_and_env_root()
        self._catalog = ParquetDataCatalog(
            root,
            fs_protocol=protocol,
            fs_storage_options=config.storage_options,
            max_rows_per_group=5_000,
        )
        self._fs = self._catalog.fs
        self._env_root = env_root.rstrip("/")
        self._root = self._catalog.path
        self._local = protocol == "file"
        self._schemas = _schemas()

    # ── binding ─────────────────────────────────────────────────────────────

    def attach(
        self,
        *,
        clock: Callable[[], int],
        on_release: Callable[[str, str], None],
        account_held: Optional[Callable[[str], bool]] = None,
        maker_rebate_enabled: Optional[bool] = None,
        feed: Optional[Any] = None,
    ) -> None:
        """The venue hands over the feed clock (so replay and live share one
        time base), the callback that frees a released market and the test
        for a market an account still holds."""
        self._clock = clock
        self._on_release = on_release
        if account_held is not None:
            self._account_held = account_held
        self._maker_rebate_enabled = maker_rebate_enabled
        if feed is not None:
            self._feed = feed
        else:
            owner = getattr(clock, "__self__", None)
            if owner is not None and callable(getattr(owner, "book", None)) and callable(getattr(owner, "now_ns", None)):
                self._feed = owner

    # ── hooks: raw feed events (loop thread, append only) ───────────────────

    @_safe(False)
    def accepts(self, iid: Any) -> bool:
        return self.enabled and iid in self._held_iids

    @_safe()
    def deltas(self, deltas: Any) -> None:
        if not self.accepts(deltas.instrument_id):
            return
        self._roll_day()
        if self._hard_cap_paused:
            return
        if self.config is not None and self._effective_bytes_today() >= self._hard_cap_bytes():
            self._check_caps()
            return
        items = deltas.deltas
        if not items:
            return
        self._add_data(
            "deltas",
            items,
            len(items) * BYTES_DATA_EVENT,
            items[-1].ts_init,
            deltas.instrument_id,
            first_ts=items[0].ts_init,
        )

    @_safe()
    def trade(self, tick: Any) -> None:
        if not self.accepts(tick.instrument_id):
            return
        self._roll_day()
        if self._hard_cap_paused:
            return
        if self.config is not None and self._effective_bytes_today() >= self._hard_cap_bytes():
            self._check_caps()
            return
        self._add_data("trades", [tick], BYTES_DATA_EVENT, tick.ts_init, tick.instrument_id)

    @_safe()
    def instrument(self, instrument: Any) -> None:
        if self.accepts(instrument.id):
            self._add_data("instruments", [instrument], BYTES_INSTRUMENT, instrument.ts_init, instrument.id)

    @_safe()
    def marker(
        self,
        kind: str,
        *,
        iid: Any = None,
        token_id: str = "",
        condition_id: str = "",
        epoch: Optional[int] = None,
        ts_ns: Optional[int] = None,
        **detail: Any,
    ) -> None:
        if not self.enabled:
            return
        ts = self._clock() if ts_ns is None else ts_ns
        row = {
            "seq": self._next_seq(),
            "ts_ns": ts,
            "kind": kind,
            "condition_id": condition_id or None,
            "token_id": token_id or None,
            "instrument_id": str(iid) if iid is not None else None,
            "epoch": epoch,
            "detail": _json(detail) if detail else None,
        }
        self._add_row(TABLE_MARKERS, row, _row_nbytes(TABLE_MARKERS, row), ts)

    @_safe((0, 0))
    def stamp(self) -> tuple[int, int]:
        """`(seq, ts_ns)` for a command about to be applied. Taken before the
        engine runs, so the command orders before the fills it causes."""
        return (self._next_seq() if self.enabled else 0), self._clock()

    @_safe()
    def command(
        self,
        *,
        command: str,
        account_hash: str,
        received_ns: int,
        result: str,
        http_status: int,
        code: Optional[str] = None,
        stamp: Optional[tuple[int, int]] = None,
        client_order_id: str = "",
        order_id: Optional[str] = None,
        market_id: str = "",
        token_id: Optional[str] = None,
        outcome: str = "",
        side: str = "",
        size_usdc: Optional[float] = None,
        limit_price: Optional[float] = None,
        post_only: bool = False,
        fill_or_kill: bool = False,
        request: Optional[dict[str, Any]] = None,
        receipt: Optional[dict[str, Any]] = None,
    ) -> None:
        if not self.enabled:
            return
        seq, applied = stamp if stamp is not None else (self._next_seq(), None)
        row = {
            "seq": seq,
            "received_ns": received_ns,
            "applied_ns": applied,
            "command": command,
            "account_hash": account_hash,
            "client_order_id": client_order_id or None,
            "order_id": order_id,
            "market_id": market_id or None,
            "token_id": token_id,
            "outcome": outcome or None,
            "side": side or None,
            "size_usdc": size_usdc,
            "limit_price": limit_price,
            "post_only": post_only,
            "fill_or_kill": fill_or_kill,
            "result": result,
            "http_status": http_status,
            "code": code,
            "request": _json(request) if request else None,
            "receipt": _json(receipt) if receipt else None,
        }
        self._add_row(TABLE_COMMANDS, row, BYTES_COMMAND, received_ns)

    @_safe()
    def fill(self, account_hash: str, order: Any, event: Any) -> None:
        if not self.enabled:
            return
        row = {
            "seq": self._next_seq(),
            "ts_ns": int(event.ts_event),
            "account_hash": account_hash,
            "order_id": order.order_id,
            "client_order_id": order.client_order_id,
            "instrument_id": str(event.instrument_id),
            "side": order.side,
            "last_qty": event.last_qty.as_double(),
            "last_px": event.last_px.as_double(),
            "commission": event.commission.as_double(),
            "liquidity": event.liquidity_side.name,
            "trade_id": str(event.trade_id),
        }
        self._add_row(TABLE_FILLS, row, BYTES_FILL, int(event.ts_event))

    # ── which markets stay recorded ─────────────────────────────────────────

    @_safe(False)
    def holds(self, condition_id: str) -> bool:
        return condition_id in self._holds

    def held_conditions(self) -> set[str]:
        return set(self._holds)

    @_safe(0)
    def recorder_only_tokens(self, account_conditions: Any) -> int:
        """Tokens only the recorder holds, so `/readyz` can leave them out."""
        return sum(len(h.iids) for c, h in self._holds.items() if c not in account_conditions)

    @_safe(False)
    def touch(self, market: Any, *, feed_live: bool = False, hold_seconds: Optional[float] = None) -> bool:
        """An account touched this market: hold it from first touch until the
        CLOB reports it closed, or `hold_seconds` (default 6 h) pass with no
        account on it. False when recording is off or the daily cap is spent
        (no new market is added). `feed_live` says the shared stream already
        delivers the market, so the events between the last hold and now were
        not recorded: write a gap marker per token and a book snapshot
        (`record_instruments`)."""
        if not self.enabled or self._stopped:
            return False
        cid = market.condition_id
        if cid in self._holds:
            return True
        if self._cap_reached():
            return False
        now = self._wall()
        hold = _Hold(
            cid,
            tuple(market.iids),
            now,
            now,
            hold_seconds=_valid_hold_seconds(hold_seconds),
            token_ids=tuple(str(t) for t in getattr(market, "token_ids", ())),
        )
        self._holds[cid] = hold
        self._held_iids.update(market.iids)
        if feed_live:
            hold.resumed = True
            for token, iid in zip(market.token_ids, market.iids):
                self.marker("gap", iid=iid, token_id=token, condition_id=cid, cause="record_resumed")
        return True

    @_safe(False)
    def upgrade_hold(self, condition_id: str, *, hold_seconds: float) -> bool:
        """Extend an already-held market's TTL monotonically (never shortens).
        Returns True iff enabled, not stopped, and `condition_id` is held."""
        if not self.enabled or self._stopped:
            return False
        hold = self._holds.get(condition_id)
        cfg = self.config
        if hold is None or cfg is None:
            return False
        hs = _valid_hold_seconds(hold_seconds)
        if hs is not None:
            current = hold.hold_seconds if hold.hold_seconds is not None else cfg.hold_seconds
            hold.hold_seconds = max(current, hs)
        return True

    @_safe()
    def record_instruments(self, market: Any, feed: Any) -> None:
        """First touch: the instruments (tick size, fee schedule) as they
        stand now. Later updates arrive through `instrument()`."""
        if feed is not None:
            self._feed = feed
        hold = self._holds.get(market.condition_id)
        if hold is None:
            return
        if hold.resumed:
            # Resumed recording: the book as it stands is the new start. One
            # CLEAR + snapshot batch, the same shape an engine reseeds from.
            hold.resumed = False
            ts = feed.now_ns()
            for iid in market.iids:
                book = feed.book(iid)
                if book is not None:
                    self.deltas(book.to_deltas_c(ts, ts))
        if hold.instruments_recorded:
            return
        hold.instruments_recorded = True
        for iid in market.iids:
            inst = feed.instrument(iid)
            if inst is not None:
                self.instrument(inst)

    @_safe()
    def release(self, condition_id: str, reason: str) -> None:
        hold = self._holds.pop(condition_id, None)
        if hold is None:
            return
        self._held_iids.difference_update(hold.iids)
        self.marker("record_release", condition_id=condition_id, reason=reason)
        if self._on_release is not None:
            self._on_release(condition_id, reason)

    async def sweep(self) -> None:
        """Release held markets: when the CLOB reports the market closed
        (polled at most every 5 minutes, capped to 16 overdue probes per tick),
        or `hold.hold_seconds` (default 6 h) after first touch when no account
        still holds it. A market an account quotes is never dropped by TTL."""
        cfg = self.config
        if cfg is None:
            return
        rolled = self._roll_day()
        overdue: list[tuple[float, str, _Hold]] = []
        for cid, hold in list(self._holds.items()):
            now = self._wall()
            ttl = hold.hold_seconds if hold.hold_seconds is not None else cfg.hold_seconds
            if now - hold.first_touch >= ttl and not self._account_held(cid):
                self.release(cid, "hold_expired")
            elif self._closed_probe is not None and now - hold.last_poll >= cfg.close_poll_seconds:
                overdue.append((hold.last_poll, cid, hold))
        if self._closed_probe is not None and overdue:
            overdue.sort(key=lambda item: (item[0], item[1]))
            for _, cid, hold in overdue[:16]:
                if self._holds.get(cid) is not hold:
                    continue
                hold.last_poll = self._wall()
                try:
                    closed = await self._closed_probe(cid)
                except Exception:  # noqa: BLE001 - a failed poll retries in 5 min
                    log.debug("recorder close poll failed", exc_info=True)
                    continue
                if closed:
                    self.release(cid, "market_closed")
        if self._executor is not None and not self._stopped:
            await self._sync_usage_if_due(
                force_refresh=rolled,
                source="rollover" if rolled else "periodic",
            )

    # ── buffer ──────────────────────────────────────────────────────────────

    def _next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def _add_data(
        self,
        key: str,
        items: list[Any],
        nbytes: int,
        ts: int,
        iid: Any = None,
        *,
        first_ts: int = 0,
    ) -> None:
        if not items:
            return
        batch = self._open
        if key == "instruments":
            batch.instruments.extend(items)
        elif key in ("deltas", "trades"):
            bucket = batch.by_iid.get(iid)
            if bucket is None:
                bucket = _InstrumentBucket(iid)
                batch.by_iid[iid] = bucket
            if key == "deltas":
                bucket.deltas.extend(items)
            else:
                bucket.trades.extend(items)
            bucket.touch(first_ts)
            bucket.touch(ts)
        else:
            raise ValueError(f"unknown batch data key: {key!r}")
        if iid is not None:
            batch.iids.add(iid)
        batch.events += len(items)
        batch.bytes += nbytes
        batch.touch(first_ts)
        batch.touch(ts)
        self._after_add(len(items), nbytes)

    def _add_row(self, table: str, row: dict[str, Any], nbytes: int, ts: int) -> None:
        batch = self._open
        batch.rows[table].append(row)
        batch.events += 1
        batch.bytes += nbytes
        batch.touch(ts)
        self._after_add(1, nbytes)
        if not self._dropping:
            self._enforce_rows()

    def _after_add(self, events: int, nbytes: int) -> None:
        cfg = self.config
        self._buffer_events += events
        self._buffer_bytes += nbytes
        if self._dropping or cfg is None:
            return
        if self._buffer_events > cfg.max_events or self._buffer_bytes > cfg.max_bytes:
            self._enforce_cap()
        if self._open.events >= cfg.flush_events and self._wake is not None:
            if self._wake_reason is None:
                self._wake_reason = "hot"
            self._wake.set()

    def _maybe_wake_for_rss(self) -> bool:
        """Early flush wake when RSS nears the cgroup limit, guarded by a
        minimum event floor and cooldown so elevated baseline RSS cannot cause
        back-to-back tiny-batch flush storms."""
        cfg = self.config
        if cfg is None or self._wake is None or self._mem_limit_mb is None:
            return False
        floor = max(10_000, cfg.flush_events // 4)
        if self._open.events < floor:
            return False
        now = self._wall()
        if now - self._last_rss_wake < cfg.flush_rss_cooldown_seconds:
            return False
        mem = process_memory()
        used = mem.get("cgroup_mb")
        if used is None:
            used = mem.get("rss_anon_mb")
        if used is None:
            used = mem.get("rss_mb")
        if used is not None and used >= self._mem_limit_mb * cfg.flush_rss_ratio:
            self._last_rss_wake = now
            self._wake_reason = "rss"
            self._wake.set()
            return True
        return False

    def _discard(self, victim: _Batch) -> tuple[int, int]:
        """Drop one batch's market data; carry its rows forward. Markers,
        commands and fills are small and each one is a fact a replay needs
        (subscribe, release, boot, orders, fills), so only a row whose file
        already uploaded is not carried. Returns `(data_events, data_bytes)`."""
        carried_events = carried_bytes = total_row_bytes = 0
        done = {j.rows for j in (victim.jobs or []) if j.rows and j.done}
        for name, rows in victim.rows.items():
            if not rows:
                continue
            table_bytes = sum(_row_nbytes(name, r) for r in rows)
            total_row_bytes += table_bytes
            if name not in done:
                self._open.rows[name].extend(rows)
                carried_events += len(rows)
                carried_bytes += table_bytes
        row_events = victim.row_count()
        self._open.events += carried_events
        self._open.bytes += carried_bytes
        self._buffer_events -= victim.events - carried_events
        self._buffer_bytes -= victim.bytes - carried_bytes
        return victim.events - row_events, max(0, victim.bytes - total_row_bytes)

    def _sort_open_rows(self) -> None:
        for rows in self._open.rows.values():
            if len(rows) > 1:
                rows.sort(key=lambda r: r["seq"])

    def _lose(
        self, cause: str, events: int, nbytes: int, victims: list[_Batch], *, force: bool = False, **extra: Any
    ) -> None:
        """Account for lost market data and write the gap marker that names
        the tokens (GAP_IS_RECORDED). `force` writes it even when no market
        data was lost (a rows-only batch that could not be built)."""
        if events <= 0 and not force:
            return
        instruments = sorted({str(i) for v in victims for i in v.iids})
        first = min((v.first_ns for v in victims if v.first_ns), default=0)
        last = max((v.last_ns for v in victims), default=0)
        self._dropped_events += events
        log.error(
            "recorder dropped market data",
            extra={
                "event": EVENT_RECORDER_OVERFLOW,
                "cause": cause,
                "dropped_events": events,
                "dropped_bytes": nbytes,
                "buffer_depth": self._buffer_events,
                "instruments": instruments,
                **extra,
            },
        )
        self._dropping = True
        try:
            self.marker(
                "gap",
                cause=cause,
                dropped_events=events,
                dropped_bytes=nbytes,
                instruments=instruments,
                tokens=sorted({_token_id_from_iid(i) for i in instruments}),
                from_ns=first,
                to_ns=last,
                **extra,
            )
        finally:
            self._dropping = False

    def _row_load(self) -> tuple[int, int]:
        """Rows still waiting for an upload, across every batch."""
        events = nbytes = 0
        for batch in (*self._pending, self._open):
            done = {j.rows for j in (batch.jobs or []) if j.rows and j.done}
            for name, rows in batch.rows.items():
                if rows and name not in done:
                    events += len(rows)
                    nbytes += sum(_row_nbytes(name, r) for r in rows)
        return events, nbytes

    def _enforce_rows(self) -> None:
        """The control rows (markers, commands, fills) survive a data drop, so
        they need a ceiling of their own (BOUNDED): past it the oldest rows go,
        and a `gap` marker says which kinds were lost and how many. A failing
        upload can therefore never grow the heap through them."""
        cfg = self.config
        if cfg is None:
            return
        events, nbytes = self._row_load()
        if events <= cfg.max_row_events and nbytes <= cfg.max_row_bytes:
            return
        lost = {name: 0 for name in _ROW_BYTES}
        salvage: list[dict[str, Any]] = []
        first_seq = last_seq = 0
        for batch in [*(b for b in self._pending if not b.inflight), self._open]:
            if events <= cfg.max_row_events and nbytes <= cfg.max_row_bytes:
                break
            done = {j.rows for j in (batch.jobs or []) if j.rows and j.done}
            for name, rows in batch.rows.items():
                if not rows or name in done:
                    continue
                salvage += [r for r in rows if name == TABLE_MARKERS and r["kind"] == "gap"]
                seqs = [r["seq"] for r in rows]
                first_seq = min(first_seq or seqs[0], seqs[0])
                last_seq = max(last_seq, seqs[-1])
                lost[name] += len(rows)
                row_bytes = sum(_row_nbytes(name, r) for r in rows)
                events -= len(rows)
                nbytes -= row_bytes
                batch.events -= len(rows)
                batch.bytes -= row_bytes
                self._buffer_events -= len(rows)
                self._buffer_bytes -= row_bytes
                rows.clear()
                if batch.jobs:
                    batch.jobs = [j for j in batch.jobs if j.rows != name]
            if batch is not self._open and batch.events <= 0:
                self._pending.remove(batch)
        total = sum(lost.values())
        if total == 0:
            return
        for name, n in lost.items():
            self._dropped_rows[name] += n
        # An earlier gap marker is the record of an earlier loss: keep the
        # newest of them, a few bytes each.
        for row in sorted(salvage, key=lambda r: r["seq"])[-100:]:
            s_bytes = _row_nbytes(TABLE_MARKERS, row)
            self._open.rows[TABLE_MARKERS].append(row)
            self._open.events += 1
            self._open.bytes += s_bytes
            self._buffer_events += 1
            self._buffer_bytes += s_bytes
        self._sort_open_rows()
        log.error(
            "recorder control rows over their ceiling, oldest rows dropped",
            extra={
                "event": EVENT_RECORDER_OVERFLOW,
                "cause": "recorder_rows_overflow",
                "dropped_rows": lost,
                "buffer_depth": self._buffer_events,
            },
        )
        self._dropping = True
        try:
            self.marker(
                "gap",
                cause="recorder_rows_overflow",
                dropped_rows={"feed_markers": lost[TABLE_MARKERS], "paper_commands": lost[TABLE_COMMANDS], "paper_fills": lost[TABLE_FILLS]},
                from_seq=first_seq,
                to_seq=last_seq,
            )
        finally:
            self._dropping = False

    def _enforce_cap(self) -> None:
        """Past the cap, drop the oldest non-inflight pending batch's market data
        first; if still over cap, deterministically evict the heaviest `_open`
        instrument buckets (`(-events, first_ns, str(iid))`) down to 85% of both
        event and byte caps while preserving instruments and control rows
        (BOUNDED, GAP_IS_RECORDED)."""
        cfg = self.config
        assert cfg is not None
        events = nbytes = 0
        victims: list[_Batch] = []
        while self._buffer_events > cfg.max_events or self._buffer_bytes > cfg.max_bytes:
            victim = next((b for b in self._pending if not b.inflight), None)
            if victim is None:
                break
            self._pending.remove(victim)
            e, b = self._discard(victim)
            events += e
            nbytes += b
            victims.append(victim)
        if (self._buffer_events > cfg.max_events or self._buffer_bytes > cfg.max_bytes) and self._open.by_iid:
            target_events = int(cfg.max_events * 0.85)
            target_bytes = int(cfg.max_bytes * 0.85)
            ordered = sorted(
                self._open.by_iid.values(),
                key=lambda b: (-b.events, b.first_ns, str(b.iid)),
            )
            evicted_any = False
            for bucket in ordered:
                if self._buffer_events <= target_events and self._buffer_bytes <= target_bytes:
                    break
                self._open.by_iid.pop(bucket.iid, None)
                ev = bucket.events
                if ev <= 0:
                    continue
                nb = ev * BYTES_DATA_EVENT
                self._open.events -= ev
                self._open.bytes -= nb
                self._buffer_events -= ev
                self._buffer_bytes -= nb
                events += ev
                nbytes += nb
                summary = _Batch()
                if bucket.iid is not None:
                    summary.iids.add(bucket.iid)
                summary.first_ns = bucket.first_ns
                summary.last_ns = bucket.last_ns
                victims.append(summary)
                evicted_any = True
            if evicted_any:
                _recompute_batch_bounds(self._open)
        self._sort_open_rows()
        self._lose("recorder_buffer_overflow", events, nbytes, victims)
        self._enforce_rows()

    # ── flush ───────────────────────────────────────────────────────────────

    async def start(self) -> None:
        if not self.enabled:
            return
        try:
            self._start_tasks()
        except Exception as exc:  # noqa: BLE001 - never abort boot
            self.enabled = False
            self.reason = f"start_failed:{type(exc).__name__}"
            log.error(
                "recorder start failed, recorder off",
                extra={"event": EVENT_RECORDER_INIT_FAILED, "error": f"{type(exc).__name__}: {exc}"[:300]},
            )
            return
        if self._day:
            await self._hydrate_usage(self._day, source="start")

    def _start_tasks(self) -> None:
        loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._lock = asyncio.Lock()
        self._usage_lock = asyncio.Lock()
        self._executor = ThreadPoolExecutor(
            max_workers=max(1, self.config.upload_concurrency if self.config else 1), thread_name_prefix="recorder-io"
        )
        self._last_flush = self._wall()
        self._last_full_flush = self._last_flush
        self._day = ""
        self._day_num = -1
        self._roll_day()
        self._usage_last_write_wall = self._last_flush
        self._usage_last_refresh_wall = self._last_flush
        self._wake_reason = None
        boot_detail: dict[str, Any] = {"root": self._root}
        if self._maker_rebate_enabled is not None:
            boot_detail["maker_rebate_enabled"] = self._maker_rebate_enabled
        self.marker("boot_start", **boot_detail)
        self._tasks = [
            loop.create_task(self._flush_loop(), name="recorder-flush"),
            loop.create_task(self._maintain_loop(), name="recorder-maintain"),
            loop.create_task(self._rss_loop(), name="recorder-rss"),
        ]
        log.info(
            "recorder started",
            extra={
                "event": EVENT_RECORDER_STARTED,
                "root": self._root,
                "record_env": self.config.env if self.config is not None else "",
            },
        )

    async def stop(self) -> None:
        """Flush once on shutdown. A redeploy loses at most what that flush
        cannot upload, and the next boot's first marker shows it."""
        if not self.enabled or self._stopped:
            return
        self._stopped = True
        to_cancel: list[asyncio.Task[Any]] = list(self._tasks)
        if self._usage_task is not None and not self._usage_task.done():
            to_cancel.append(self._usage_task)
        for task in to_cancel:
            task.cancel()
        if to_cancel:
            await asyncio.gather(*to_cancel, return_exceptions=True)
        self._tasks = []
        self._usage_task = None
        self.marker("boot_end")
        if self._lock is not None:
            await self.flush(kind="shutdown")
        if self._executor is not None:
            cfg = self.config
            shutdown_budget = (
                min(cfg.daily_usage_timeout_seconds, cfg.daily_usage_shutdown_timeout_seconds)
                if cfg is not None
                else DAILY_USAGE_SHUTDOWN_TIMEOUT_SECONDS
            )
            await self._flush_usage_ledgers(force_current=True, total_timeout_seconds=shutdown_budget)
            self._executor.shutdown(wait=False)

    async def _flush_loop(self) -> None:
        cfg = self.config
        assert cfg is not None and self._wake is not None
        drain_now = False
        while True:
            was_drain = drain_now
            timed_out = False
            if not drain_now:
                if self._pending:
                    remaining = cfg.flush_seconds
                else:
                    remaining = max(0.0, cfg.flush_seconds - (self._wall() - self._last_full_flush))
                    if remaining <= 0.0 and self._open.events == 0:
                        self._last_full_flush = self._wall()
                        remaining = cfg.flush_seconds
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=remaining)
                except asyncio.TimeoutError:
                    timed_out = True
            drain_now = False
            reason = self._wake_reason
            self._wake_reason = None
            self._wake.clear()
            if reason == "rss":
                kind = "rss"
            elif timed_out or (self._wall() - self._last_full_flush >= cfg.flush_seconds):
                kind = "full"
            elif reason == "hot" or was_drain:
                kind = "hot"
            else:
                kind = "full"
            try:
                await self.flush(kind=kind)
                drain_now = not self._pending and self._open.events >= cfg.flush_events
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - the recorder must never stop
                log.exception("recorder flush crashed", extra={"event": EVENT_RECORDER_FLUSH_FAILED})

    async def _maintain_loop(self) -> None:
        cfg = self.config
        assert cfg is not None
        while True:
            await asyncio.sleep(cfg.maintain_seconds)
            try:
                await self.sweep()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.warning("recorder sweep failed", exc_info=True)

    async def _rss_loop(self) -> None:
        while True:
            await asyncio.sleep(10.0)
            try:
                self._maybe_wake_for_rss()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.warning("recorder rss check failed", exc_info=True)

    def _seal_open(self, kind: str) -> tuple[str, int]:
        """Seal `_open` into `_pending` (loop-thread-only, no awaits). For
        `kind == "hot"` with `min_hot_flush_events > 0`, defer cold buckets
        while flushing all instruments, control rows, and hot buckets; fall
        back to `"full"` when hot buckets hold `< flush_events // 2` events."""
        cfg = self.config
        seal_wall = self._wall()
        if self._open.events <= 0:
            if kind in ("full", "rss", "shutdown"):
                self._last_full_flush = seal_wall
                return kind, 0
            return "full", 0
        if cfg is not None and kind == "hot" and cfg.min_hot_flush_events > 0:
            hot_iids = [iid for iid, bucket in self._open.by_iid.items() if bucket.events >= cfg.min_hot_flush_events]
            hot_events = sum(self._open.by_iid[iid].events for iid in hot_iids)
            if hot_events > 0 and hot_events >= cfg.flush_events // 2:
                if len(hot_iids) == len(self._open.by_iid):
                    self._pending.append(self._open)
                    self._open = _Batch()
                    self._last_full_flush = seal_wall
                    return "hot", 0
                old_open = self._open
                sealed = _Batch()
                sealed.instruments = old_open.instruments
                old_open.instruments = []
                sealed.rows = old_open.rows
                old_open.rows = {TABLE_MARKERS: [], TABLE_COMMANDS: [], TABLE_FILLS: []}
                for iid in hot_iids:
                    sealed.by_iid[iid] = old_open.by_iid.pop(iid)
                cold_events = sum(bucket.events for bucket in old_open.by_iid.values())
                cold_bytes = sum(bucket.nbytes for bucket in old_open.by_iid.values())
                sealed.events = old_open.events - cold_events
                sealed.bytes = max(0, old_open.bytes - cold_bytes)
                old_open.events = cold_events
                old_open.bytes = cold_bytes
                _recompute_batch_bounds(sealed)
                _recompute_batch_bounds(old_open)
                self._pending.append(sealed)
                return "hot", cold_events
            effective_kind = "full"
        else:
            effective_kind = "full" if kind == "hot" else kind
        self._pending.append(self._open)
        self._open = _Batch()
        self._last_full_flush = seal_wall
        return effective_kind, 0

    async def flush(self, *, kind: Optional[str] = None) -> None:
        """Seal the open batch, then prepare each pending batch on the loop
        thread and upload it from the worker. A failed upload stays buffered
        for the next flush (inside the same cap)."""
        if not self.enabled or self._lock is None:
            return
        if kind is None:
            kind = "full"
        if kind not in ("hot", "full", "rss", "shutdown"):
            raise ValueError(f"invalid flush kind: {kind!r}")
        async with self._lock:
            self._roll_day()
            t0 = time.monotonic()
            effective_kind, carried_events = self._seal_open(kind)
            flushed_events = 0
            flushed_files = 0

            def _on_released(n: int) -> None:
                nonlocal flushed_events, flushed_files
                flushed_events += n
                flushed_files += 1

            while self._pending:
                batch = self._pending[0]
                batch.inflight = True
                try:
                    if batch.jobs is None:
                        try:
                            batch.jobs = await self._prepare(batch)
                        except asyncio.CancelledError:
                            # `_prepare` drains `batch.by_iid` / `batch.instruments` as it groups;
                            # record the cancellation as a gap so shutdown's final flush never
                            # treats lost data as flushed with zero gap marker.
                            if batch in self._pending:
                                self._pending.remove(batch)
                            self._prepare_failures += 1
                            events, nbytes = self._discard(batch)
                            self._sort_open_rows()
                            self._enforce_rows()
                            self._lose("recorder_prepare_cancelled", events, nbytes, [batch], force=True)
                            raise
                        except Exception as exc:  # noqa: BLE001 - a batch that cannot be built is lost, not retried
                            self._pending.popleft()
                            self._prepare_failures += 1
                            events, nbytes = self._discard(batch)
                            self._sort_open_rows()
                            self._enforce_rows()
                            self._lose(
                                "recorder_prepare_failed",
                                events,
                                nbytes,
                                [batch],
                                force=True,
                                error=f"{type(exc).__name__}: {exc}"[:200],
                            )
                            continue
                    await self._upload(batch, _on_released)
                except asyncio.CancelledError:
                    flushed_bytes = self._drain_uploaded()
                    if flushed_events or flushed_bytes:
                        duration_ms = max(0, int(round((time.monotonic() - t0) * 1000.0)))
                        self._record_flush(
                            flushed_events,
                            flushed_bytes,
                            files_uploaded=flushed_files,
                            flush_duration_ms=duration_ms,
                            flush_kind=effective_kind,
                            carried_events=carried_events,
                        )
                    raise
                except Exception as exc:  # noqa: BLE001 - retry at the next flush
                    self._upload_failures += 1
                    log.warning(
                        "recorder upload failed",
                        extra={
                            "event": EVENT_RECORDER_FLUSH_FAILED,
                            "error": f"{type(exc).__name__}: {exc}"[:300],
                            "upload_failures": self._upload_failures,
                            "buffer_depth": self._buffer_events,
                        },
                    )
                    break
                finally:
                    batch.inflight = False
                if batch in self._pending:
                    self._pending.remove(batch)
                    residual_events = batch.events
                    residual_bytes = batch.bytes
                    if residual_events or residual_bytes:
                        self._buffer_events = max(0, self._buffer_events - residual_events)
                        self._buffer_bytes = max(0, self._buffer_bytes - residual_bytes)
                        flushed_events += residual_events
                        batch.events = 0
                        batch.bytes = 0
            # Bytes are counted once, as each file completes, so a timed-out
            # attempt that lands late (or whose batch was dropped) is neither
            # missed nor counted twice.
            flushed_bytes = self._drain_uploaded()
            if flushed_events or flushed_bytes:
                if not self._local and hasattr(self._fs, "invalidate_cache"):
                    try:
                        self._fs.invalidate_cache()
                    except Exception:  # noqa: BLE001
                        pass
                gc.collect()
                release_pyarrow_memory()
                release_glibc_memory()
                duration_ms = max(0, int(round((time.monotonic() - t0) * 1000.0)))
                self._record_flush(
                    flushed_events,
                    flushed_bytes,
                    files_uploaded=flushed_files,
                    flush_duration_ms=duration_ms,
                    flush_kind=effective_kind,
                    carried_events=carried_events,
                )
        if not self._stopped and self._executor is not None and (
            self._pending_usage_writes or self._usage_write_due() or self._usage_refresh_due()
        ):
            self._schedule_usage_sync(
                source="rollover" if self._usage_rollover_refresh_pending else "flush",
            )

    def _drain_uploaded(self) -> int:
        with self._uploaded_lock:
            n, self._uploaded = self._uploaded, 0
        return n

    def _hard_cap_bytes(self) -> int:
        cfg = self.config
        if cfg is None:
            return 0
        if cfg.daily_hard_cap_bytes is not None:
            return int(cfg.daily_hard_cap_bytes)
        return int(cfg.daily_cap_bytes)

    def _effective_bytes_today(self) -> int:
        return self._bytes_today + self._bytes_today_prior_boots

    def _usage_dir(self) -> str:
        return f"{self._env_root}/{_DAILY_USAGE_DIR}"

    def _usage_path(self, day: str) -> str:
        cfg = self.config
        assert cfg is not None
        return f"{self._env_root}/{_DAILY_USAGE_DIR}/{day}-{cfg.boot_id}.json"

    def _queue_pending_usage_write(self, day: str, nbytes: int, updated_at: float) -> None:
        if not day or nbytes <= 0:
            return
        prev = self._pending_usage_writes.get(day)
        if prev is None or nbytes >= prev[0]:
            self._pending_usage_writes[day] = (int(nbytes), float(updated_at))
        if len(self._pending_usage_writes) > _DAILY_USAGE_MAX_PENDING_DAYS:
            for old_day in sorted(self._pending_usage_writes)[:-_DAILY_USAGE_MAX_PENDING_DAYS]:
                self._pending_usage_writes.pop(old_day, None)

    def _write_usage_file_sync(self, day: str, nbytes: int, updated_at: float) -> None:
        cfg = self.config
        if cfg is None or self._fs is None or not self._env_root:
            return
        payload = json.dumps(
            {
                "v": 1,
                "day": day,
                "boot_id": cfg.boot_id,
                "bytes": int(nbytes),
                "updated_at": float(updated_at),
            },
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
        fs = self._fs
        target = self._usage_path(day)
        if self._local:
            fs.mkdirs(self._usage_dir(), exist_ok=True)
            tmp_dir = f"{self._root}/_tmp"
            fs.mkdirs(tmp_dir, exist_ok=True)
            tmp = f"{tmp_dir}/usage-{uuid.uuid4().hex}.tmp"
            with fs.open(tmp, "wb") as f:
                f.write(payload)
            fs.mv(tmp, target)
        else:
            with fs.open(target, "wb") as f:
                f.write(payload)

    def _scan_usage_sync(self, day: str) -> tuple[int, int, bool]:
        """Worker-thread-only paginated read of sibling `<env>/_daily_usage/<day>-*.json`."""
        cfg = self.config
        if cfg is None or self._fs is None or not self._env_root:
            return 0, 0, False
        fs = self._fs
        max_keys = max(1, int(cfg.daily_usage_max_keys))
        max_obj_bytes = max(1, int(cfg.daily_usage_max_object_bytes))
        usage_dir = self._usage_dir()
        own_suffix = f"/{day}-{cfg.boot_id}.json"
        entries: list[tuple[str, Optional[int]]] = []
        truncated = False

        if self._local:
            if not fs.exists(usage_dir):
                return 0, 0, False
            matches = sorted(fs.glob(f"{usage_dir}/{day}-*.json"))
            if len(matches) > max_keys:
                truncated = True
                matches = matches[:max_keys]
            entries = [(p, None) for p in matches]
        elif callable(getattr(fs, "call_s3", None)):
            bucket, sep, env_prefix = self._env_root.partition("/")
            key_prefix = f"{env_prefix}/{_DAILY_USAGE_DIR}/{day}-" if sep else f"{_DAILY_USAGE_DIR}/{day}-"
            max_pages = max(1, (max_keys + 999) // 1000)
            pages = 0
            token: Optional[str] = None
            while True:
                remaining = max_keys - len(entries)
                req: dict[str, Any] = {
                    "Bucket": bucket,
                    "Prefix": key_prefix,
                    "MaxKeys": min(1000, max(1, remaining)),
                }
                if token is not None:
                    req["ContinuationToken"] = token
                resp = fs.call_s3("list_objects_v2", **req)
                pages += 1
                overflowed = False
                for obj in resp.get("Contents") or ():
                    key = str(obj.get("Key") or "")
                    if not key.endswith(".json"):
                        continue
                    if len(entries) >= max_keys:
                        overflowed = True
                        break
                    size_val = obj.get("Size")
                    hinted = int(size_val) if isinstance(size_val, int) and not isinstance(size_val, bool) else None
                    entries.append((f"{bucket}/{key}", hinted))
                is_trunc = bool(resp.get("IsTruncated")) or overflowed
                if not is_trunc:
                    truncated = False
                    break
                next_token = resp.get("NextContinuationToken")
                if pages >= max_pages or len(entries) >= max_keys or not next_token:
                    truncated = True
                    break
                token = str(next_token)
        elif callable(getattr(fs, "glob", None)):
            matches = sorted(fs.glob(f"{usage_dir}/{day}-*.json"))
            if len(matches) > max_keys:
                truncated = True
                matches = matches[:max_keys]
            entries = [(p, None) for p in matches]
        else:
            return 0, 0, False

        by_boot: dict[str, int] = {}
        for path, hinted_size in entries:
            if path.endswith(own_suffix):
                continue
            if hinted_size is not None and hinted_size > max_obj_bytes:
                log.warning(
                    "recorder daily usage ledger skipped: object too large",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "parse",
                        "reason": "object_too_large",
                        "day": day,
                        "record_env": cfg.env,
                        "path": path,
                        "size": hinted_size,
                    },
                )
                continue
            try:
                with fs.open(path, "rb") as f:
                    raw = f.read(max_obj_bytes + 1)
                if len(raw) > max_obj_bytes:
                    log.warning(
                        "recorder daily usage ledger skipped: object too large",
                        extra={
                            "event": EVENT_RECORDER_USAGE_FAILED,
                            "op": "parse",
                            "reason": "object_too_large",
                            "day": day,
                            "record_env": cfg.env,
                            "path": path,
                        },
                    )
                    continue
                obj = json.loads(raw.decode("utf-8"))
            except Exception as exc:  # noqa: BLE001 - corrupt/unreadable sibling never blocks boot
                log.warning(
                    "recorder daily usage ledger skipped: unreadable object",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "parse",
                        "reason": "read_or_json_error",
                        "day": day,
                        "record_env": cfg.env,
                        "path": path,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
                continue
            if not isinstance(obj, dict):
                log.warning(
                    "recorder daily usage ledger skipped: invalid schema",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "parse",
                        "reason": "not_object",
                        "day": day,
                        "record_env": cfg.env,
                        "path": path,
                    },
                )
                continue
            boot_val = obj.get("boot_id")
            bytes_val = obj.get("bytes")
            if (
                type(obj.get("v")) is not int
                or obj["v"] != 1
                or obj.get("day") != day
                or not isinstance(boot_val, str)
                or not boot_val.strip()
                or type(bytes_val) is not int
                or bytes_val < 0
            ):
                log.warning(
                    "recorder daily usage ledger skipped: invalid schema",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "parse",
                        "reason": "invalid_schema",
                        "day": day,
                        "record_env": cfg.env,
                        "path": path,
                    },
                )
                continue
            if boot_val == cfg.boot_id:
                continue
            prev = by_boot.get(boot_val, 0)
            if bytes_val > prev:
                by_boot[boot_val] = bytes_val
        return sum(by_boot.values()), len(by_boot), truncated

    def _get_usage_lock(self) -> asyncio.Lock:
        if self._usage_lock is None:
            self._usage_lock = asyncio.Lock()
        return self._usage_lock

    def _usage_write_due(self) -> bool:
        cfg = self.config
        if cfg is None or not self._day or self._bytes_today <= 0:
            return False
        dirty = self._day != self._usage_last_written_day or self._bytes_today != self._usage_last_written_bytes
        if not dirty:
            return False
        now = self._wall()
        if now < self._usage_last_write_wall:
            self._usage_last_write_wall = now
        elapsed = now - self._usage_last_write_wall
        delta = self._bytes_today - self._usage_last_written_bytes if self._day == self._usage_last_written_day else self._bytes_today
        return elapsed >= cfg.daily_usage_write_seconds or delta >= cfg.daily_usage_write_bytes

    def _usage_refresh_due(self) -> bool:
        cfg = self.config
        if cfg is None or not self._day:
            return False
        if self._usage_rollover_refresh_pending:
            return True
        now = self._wall()
        if now < self._usage_last_refresh_wall:
            self._usage_last_refresh_wall = now
        return now - self._usage_last_refresh_wall >= cfg.daily_usage_refresh_seconds

    def _schedule_usage_sync(self, *, source: str) -> None:
        if self._stopped or self._executor is None:
            return
        if self._usage_task is not None and not self._usage_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        async def _runner() -> None:
            try:
                await self._sync_usage_if_due(force_refresh=(source == "rollover"), source=source)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "recorder daily usage sync failed",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "sync",
                        "record_env": self.config.env if self.config is not None else "",
                        "source": source,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
            finally:
                self._usage_task = None

        self._usage_task = loop.create_task(_runner(), name="recorder-usage-sync")

    async def _hydrate_usage(self, day: str, *, source: str) -> None:
        cfg = self.config
        if not self.enabled or cfg is None or self._executor is None or not day:
            return
        loop = asyncio.get_running_loop()
        async with self._get_usage_lock():
            try:
                prior_bytes, prior_files, truncated = await asyncio.wait_for(
                    loop.run_in_executor(self._executor, self._scan_usage_sync, day),
                    timeout=cfg.daily_usage_timeout_seconds,
                )
            except Exception as exc:  # noqa: BLE001 - fail open on unreadable/timeout listing
                log.warning(
                    "recorder daily usage hydration failed, continuing",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "scan",
                        "day": day,
                        "record_env": cfg.env,
                        "source": source,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
                return
            if day != self._day:
                return
            self._bytes_today_prior_boots = prior_bytes
            self._usage_truncated = truncated
            self._usage_last_refresh_wall = self._wall()
            self._usage_rollover_refresh_pending = False
            if truncated:
                log.error(
                    "recorder daily usage listing truncated, failing safe to soft cap",
                    extra={
                        "event": EVENT_RECORDER_USAGE_TRUNCATED,
                        "day": day,
                        "record_env": cfg.env,
                        "source": source,
                        "keys_limit": cfg.daily_usage_max_keys,
                        "prior_boot_files": prior_files,
                        "bytes_today_prior_boots": prior_bytes,
                    },
                )
            log.info(
                "recorder daily usage hydrated",
                extra={
                    "event": EVENT_RECORDER_USAGE_HYDRATED,
                    "day": day,
                    "record_env": cfg.env,
                    "source": source,
                    "prior_boot_files": prior_files,
                    "bytes_today_prior_boots": prior_bytes,
                    "bytes_today_boot": self._bytes_today,
                    "bytes_today": self._effective_bytes_today(),
                    "daily_cap_bytes": cfg.daily_cap_bytes,
                    "daily_hard_cap_bytes": self._hard_cap_bytes(),
                    "truncated": truncated,
                },
            )
            self._check_caps()

    async def _flush_usage_ledgers(
        self, *, force_current: bool = False, total_timeout_seconds: Optional[float] = None
    ) -> None:
        cfg = self.config
        if cfg is None or self._executor is None:
            return
        budget = cfg.daily_usage_timeout_seconds if total_timeout_seconds is None else total_timeout_seconds
        deadline = time.monotonic() + max(0.0, float(budget))
        loop = asyncio.get_running_loop()
        async with self._get_usage_lock():
            for p_day, (p_bytes, p_wall) in list(self._pending_usage_writes.items()):
                remaining = deadline - time.monotonic()
                if remaining <= 0.0:
                    log.warning(
                        "recorder daily usage ledger write budget exhausted",
                        extra={
                            "event": EVENT_RECORDER_USAGE_FAILED,
                            "op": "write",
                            "reason": "budget_exhausted",
                            "day": p_day,
                            "record_env": cfg.env,
                        },
                    )
                    return
                try:
                    await asyncio.wait_for(
                        loop.run_in_executor(self._executor, self._write_usage_file_sync, p_day, p_bytes, p_wall),
                        timeout=remaining,
                    )
                except Exception as exc:  # noqa: BLE001 - stop batch on first timeout/transport failure
                    log.warning(
                        "recorder daily usage ledger write failed",
                        extra={
                            "event": EVENT_RECORDER_USAGE_FAILED,
                            "op": "write",
                            "day": p_day,
                            "record_env": cfg.env,
                            "error": f"{type(exc).__name__}: {exc}"[:200],
                        },
                    )
                    return
                cur = self._pending_usage_writes.get(p_day)
                if cur is not None and cur[0] <= p_bytes:
                    self._pending_usage_writes.pop(p_day, None)

            day = self._day
            boot_bytes = self._bytes_today
            now = self._wall()
            dirty = bool(
                day
                and boot_bytes > 0
                and (day != self._usage_last_written_day or boot_bytes != self._usage_last_written_bytes)
            )
            if not dirty:
                return
            if not force_current:
                if now < self._usage_last_write_wall:
                    self._usage_last_write_wall = now
                elapsed = now - self._usage_last_write_wall
                delta = (
                    boot_bytes - self._usage_last_written_bytes
                    if day == self._usage_last_written_day
                    else boot_bytes
                )
                if elapsed < cfg.daily_usage_write_seconds and delta < cfg.daily_usage_write_bytes:
                    return
            remaining = deadline - time.monotonic()
            if remaining <= 0.0:
                log.warning(
                    "recorder daily usage ledger write budget exhausted",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "write",
                        "reason": "budget_exhausted",
                        "day": day,
                        "record_env": cfg.env,
                    },
                )
                return
            try:
                await asyncio.wait_for(
                    loop.run_in_executor(self._executor, self._write_usage_file_sync, day, boot_bytes, now),
                    timeout=remaining,
                )
            except Exception as exc:  # noqa: BLE001 - retry next sync
                log.warning(
                    "recorder daily usage ledger write failed",
                    extra={
                        "event": EVENT_RECORDER_USAGE_FAILED,
                        "op": "write",
                        "day": day,
                        "record_env": cfg.env,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
                return
            if day == self._day:
                self._usage_last_write_wall = now
                self._usage_last_written_day = day
                self._usage_last_written_bytes = boot_bytes

    async def _sync_usage_if_due(
        self, *, force_write: bool = False, force_refresh: bool = False, source: str = "periodic"
    ) -> None:
        await self._flush_usage_ledgers(force_current=force_write)
        if (force_refresh or self._usage_refresh_due()) and self._day:
            eff_source = "rollover" if self._usage_rollover_refresh_pending else source
            await self._hydrate_usage(self._day, source=eff_source)

    def _resume_from_hard_cap(self) -> int:
        """Emit `gap(record_resumed)`, `CLEAR` + snapshot deltas, and `raw_book`
        directly after UTC rollover zeroes `_bytes_today` and clears `_hard_cap_paused`."""
        feed = self._feed
        ts = feed.now_ns() if (feed is not None and callable(getattr(feed, "now_ns", None))) else self._clock()
        reseeded = 0
        for cid, hold in list(self._holds.items()):
            for idx, iid in enumerate(hold.iids):
                tok = hold.token_ids[idx] if idx < len(hold.token_ids) else _token_id_from_iid(iid)
                self.marker(
                    "gap",
                    iid=iid,
                    token_id=tok,
                    condition_id=cid,
                    ts_ns=ts,
                    cause="record_resumed",
                    reason="daily_hard_cap_rollover",
                )
                if feed is None:
                    continue
                book = feed.book(iid)
                if book is None:
                    continue
                snap = book.to_deltas_c(ts, ts)
                items = getattr(snap, "deltas", None)
                if items:
                    items_list = list(items)
                    self._add_data(
                        "deltas",
                        items_list,
                        len(items_list) * BYTES_DATA_EVENT,
                        items_list[-1].ts_init,
                        snap.instrument_id,
                        first_ts=items_list[0].ts_init,
                    )
                epoch = feed.epoch(iid) if callable(getattr(feed, "epoch", None)) else None
                self.marker("raw_book", iid=iid, token_id=tok, condition_id=cid, epoch=epoch, ts_ns=ts)
                reseeded += 1
        return reseeded

    def _roll_day(self) -> bool:
        now = self._wall()
        day_num = int(now // 86400)
        if self._day and day_num == self._day_num:
            return False
        day = time.strftime("%Y-%m-%d", time.gmtime(now))
        if not self._day:
            self._day = day
            self._day_num = day_num
            return False
        if day == self._day:
            self._day_num = day_num
            return False
        prev_day = self._day
        prev_boot_bytes = self._bytes_today
        prev_effective = self._effective_bytes_today()
        was_hard_capped = self._hard_cap_paused
        if prev_boot_bytes > 0 and (
            prev_day != self._usage_last_written_day or prev_boot_bytes != self._usage_last_written_bytes
        ):
            self._queue_pending_usage_write(prev_day, prev_boot_bytes, now)
        self._day = day
        self._day_num = day_num
        self._bytes_today = 0
        self._bytes_today_prior_boots = 0
        self._usage_truncated = False
        self._hard_cap_paused = False
        self._usage_last_write_wall = now
        self._usage_last_written_bytes = 0
        self._usage_last_written_day = ""
        self._usage_last_refresh_wall = 0.0
        self._usage_rollover_refresh_pending = True
        resuming = was_hard_capped and not self._stopped
        reseeded_tokens = 0
        if resuming:
            try:
                reseeded_tokens = self._resume_from_hard_cap()
            except Exception as exc:  # noqa: BLE001 - rollover and /recorder-v1 must never fail
                self._hook_failed("_resume_from_hard_cap", exc)
        log.info(
            "recorder UTC day rolled over",
            extra={
                "event": EVENT_RECORDER_DAY_ROLLOVER,
                "prev_day": prev_day,
                "day": day,
                "record_env": self.config.env if self.config is not None else "",
                "prev_bytes_today_boot": prev_boot_bytes,
                "prev_bytes_today": prev_effective,
                "resumed_from_hard_cap": resuming,
                "reseeded_tokens": reseeded_tokens,
            },
        )
        self._schedule_usage_sync(source="rollover")
        return True

    def _check_caps(self) -> tuple[bool, bool]:
        cfg = self.config
        if cfg is None:
            return False, False
        self._roll_day()
        effective = self._effective_bytes_today()
        hard_cap = self._hard_cap_bytes()
        soft = self._usage_truncated or effective >= cfg.daily_cap_bytes
        hard = effective >= hard_cap
        if soft and self._cap_logged_day != self._day:
            self._cap_logged_day = self._day
            log.error(
                "recorder daily byte cap reached, no new market added",
                extra={
                    "event": EVENT_RECORDER_CAP_REACHED,
                    "day": self._day,
                    "record_env": cfg.env,
                    "bytes_today_boot": self._bytes_today,
                    "bytes_today_prior_boots": self._bytes_today_prior_boots,
                    "bytes_today": effective,
                    "cap_bytes": cfg.daily_cap_bytes,
                    "daily_cap_bytes": cfg.daily_cap_bytes,
                    "daily_hard_cap_bytes": hard_cap,
                    "usage_truncated": self._usage_truncated,
                },
            )
        if hard and not self._hard_cap_paused:
            self._hard_cap_paused = True
            if self._hard_cap_logged_day != self._day:
                self._hard_cap_logged_day = self._day
                log.error(
                    "recorder daily hard byte cap reached, pausing market data until UTC midnight",
                    extra={
                        "event": EVENT_RECORDER_HARD_CAP_REACHED,
                        "day": self._day,
                        "record_env": cfg.env,
                        "bytes_today_boot": self._bytes_today,
                        "bytes_today_prior_boots": self._bytes_today_prior_boots,
                        "bytes_today": effective,
                        "daily_cap_bytes": cfg.daily_cap_bytes,
                        "daily_hard_cap_bytes": hard_cap,
                        "held_markets": len(self._holds),
                        "held_tokens": len(self._held_iids),
                    },
                )
                self.marker(
                    "gap",
                    cause="recorder_daily_hard_cap",
                    day=self._day,
                    bytes_today=effective,
                    bytes_today_boot=self._bytes_today,
                    bytes_today_prior_boots=self._bytes_today_prior_boots,
                    daily_hard_cap_bytes=hard_cap,
                )
        return soft, hard

    def _cap_reached(self) -> bool:
        soft, _ = self._check_caps()
        return soft

    def _record_flush(
        self,
        events: int,
        nbytes: int,
        *,
        files_uploaded: int = 0,
        flush_duration_ms: int = 0,
        flush_kind: str = "full",
        carried_events: int = 0,
    ) -> None:
        now = self._wall()
        age = now - self._last_flush
        self._last_flush = now
        self._roll_day()
        self._bytes_today += nbytes
        self._total_events += events
        self._total_bytes += nbytes
        self._last_events = events
        self._last_bytes = nbytes
        self._last_files_uploaded = files_uploaded
        self._last_flush_duration_ms = flush_duration_ms
        self._last_flush_kind = flush_kind
        self._last_carried_events = carried_events
        self._check_caps()
        log.info("recorder flushed", extra={"event": EVENT_RECORDER_FLUSHED, **self._fields(age)})

    def _fields(self, flush_age_s: float) -> dict[str, Any]:
        cfg = self.config
        return {
            "record_env": cfg.env if cfg is not None else "",
            "events": self._last_events,
            "bytes": self._last_bytes,
            "flush_age_s": round(flush_age_s, 1),
            "buffer_depth": self._buffer_events,
            "bytes_today_boot": self._bytes_today,
            "bytes_today_prior_boots": self._bytes_today_prior_boots,
            "bytes_today": self._effective_bytes_today(),
            "daily_cap_bytes": cfg.daily_cap_bytes if cfg is not None else 0,
            "daily_hard_cap_bytes": self._hard_cap_bytes(),
            "hard_cap_reached": self._hard_cap_paused,
            "upload_failures": self._upload_failures,
            "files_uploaded": self._last_files_uploaded,
            "flush_duration_ms": self._last_flush_duration_ms,
            "flush_kind": self._last_flush_kind,
            "carried_events": self._last_carried_events,
            **process_memory(),
        }

    def status(self) -> dict[str, Any]:
        """Body of `GET /recorder-v1`: the `recorder_flushed` fields plus the
        buffer, hold and total counters."""
        if not self.enabled:
            return {"enabled": False, "reason": self.reason}
        self._roll_day()
        cfg = self.config
        effective = self._effective_bytes_today()
        return {
            "enabled": True,
            "env": cfg.env if cfg is not None else "",
            "root": self._root,
            **self._fields(self._wall() - self._last_flush),
            "buffer_bytes": self._buffer_bytes,
            "dropped_events": self._dropped_events,
            "dropped_rows": dict(self._dropped_rows),
            "prepare_failures": self._prepare_failures,
            "markets_held": len(self._holds),
            "total_events": self._total_events,
            "total_bytes": self._total_bytes,
            "seq": self._seq,
            "hook_errors": self._hook_errors,
            "usage_truncated": self._usage_truncated,
            "cap_reached": self._usage_truncated or (cfg is not None and effective >= cfg.daily_cap_bytes),
        }

    # ── prepare (loop thread) and upload (worker thread) ────────────────────

    async def _prepare(self, batch: _Batch) -> list[_Job]:
        """Every NautilusTrader call lives here, on the loop thread, in slices
        that yield between them (grouping, the ordering check and the Arrow
        conversion alike). Source lists are drained incrementally to avoid
        triple-copying data; `batch.iids`/`events`/`bytes`/`rows` remain intact
        so `flush()` records a gap on error or cancellation."""
        cfg = self.config
        assert cfg is not None
        step = cfg.slice_rows
        jobs: list[_Job] = []
        inst_groups: dict[tuple[type, str], list[Any]] = {}
        inst_items = batch.instruments
        batch.instruments = []
        for i in range(0, len(inst_items), step):
            for obj in inst_items[i : i + step]:
                inst_groups.setdefault((type(obj), obj.id.value), []).append(obj)
            await asyncio.sleep(0)
        del inst_items
        for cls, ident in list(inst_groups.keys()):
            raw_objs = inst_groups.pop((cls, ident))
            objs = await _by_ts_init(raw_objs, step)
            del raw_objs
            directory = self._catalog._make_path(data_cls=cls, identifier=ident)
            for chunk in _precision_chunks(objs, step):
                table = self._catalog._objects_to_table(chunk, data_cls=cls)
                start, end = self._interval(directory, chunk[0].ts_init, chunk[-1].ts_init)
                jobs.append(
                    _Job(
                        f"{directory}/{_filename(start, end)}",
                        table,
                        len(chunk),
                        nbytes=len(chunk) * BYTES_INSTRUMENT,
                        is_instrument=True,
                    )
                )
                await asyncio.sleep(0)
            del objs
        for iid in list(batch.by_iid.keys()):
            bucket = batch.by_iid.pop(iid)
            for attr in ("deltas", "trades"):
                items = getattr(bucket, attr)
                if not items:
                    continue
                setattr(bucket, attr, [])
                if iid is not None:
                    stream_groups: dict[tuple[type, str], list[Any]] = {
                        (type(items[0]), items[0].instrument_id.value): items
                    }
                    await asyncio.sleep(0)
                else:
                    stream_groups = {}
                    for i in range(0, len(items), step):
                        for obj in items[i : i + step]:
                            stream_groups.setdefault((type(obj), obj.instrument_id.value), []).append(obj)
                        await asyncio.sleep(0)
                del items
                for cls, ident in list(stream_groups.keys()):
                    raw_objs = stream_groups.pop((cls, ident))
                    objs = await _by_ts_init(raw_objs, step)
                    del raw_objs
                    directory = self._catalog._make_path(data_cls=cls, identifier=ident)
                    for chunk in _precision_chunks(objs, step):
                        table = self._catalog._objects_to_table(chunk, data_cls=cls)
                        start, end = self._interval(directory, chunk[0].ts_init, chunk[-1].ts_init)
                        jobs.append(
                            _Job(
                                f"{directory}/{_filename(start, end)}",
                                table,
                                len(chunk),
                                nbytes=len(chunk) * BYTES_DATA_EVENT,
                                is_instrument=False,
                            )
                        )
                        await asyncio.sleep(0)
                    del objs
            del bucket
        for name, rows in batch.rows.items():
            if not rows:
                continue
            table = _rows_table(rows, self._schemas[name])
            first, last = rows[0]["seq"], rows[-1]["seq"]
            row_bytes = sum(_row_nbytes(name, r) for r in rows)
            jobs.append(
                _Job(
                    f"{self._root}/tables/{name}/{first:012d}-{last:012d}.parquet",
                    table,
                    len(rows),
                    rows=name,
                    nbytes=row_bytes,
                )
            )
        batch.by_iid = {}
        batch.instruments = []
        return jobs

    def _interval(self, directory: str, start: int, end: int) -> tuple[int, int]:
        """Keep the files of one directory strictly disjoint, the rule of
        NautilusTrader's own catalog: a file that would start at or before the
        previous file's end starts one nanosecond after it."""
        last = self._last_ends.get(directory)
        if last is not None and start <= last:
            start = last + 1
            end = max(end, start)
        self._last_ends[directory] = end
        return start, end

    def _release_job(self, batch: _Batch, job: _Job) -> int:
        """Loop-thread-only. Retires a completed job once from batch and global
        counters so incoming events regain headroom mid-flush. Clearing
        `batch.rows[job.rows]` ensures `_discard()` never double-subtracts
        already-released rows."""
        if not job.done or job.released:
            return 0
        job.released = True
        if job.rows:
            batch.rows[job.rows].clear()
        batch.events = max(0, batch.events - job.events)
        batch.bytes = max(0, batch.bytes - job.nbytes)
        self._buffer_events = max(0, self._buffer_events - job.events)
        self._buffer_bytes = max(0, self._buffer_bytes - job.nbytes)
        return job.events

    async def _upload(self, batch: _Batch, on_released: Optional[Callable[[int], None]] = None) -> None:
        """Upload every file of the batch from the worker pool using a sliding
        bounded concurrency window (per-job deadlines, no wave barrier).
        Files that landed stay marked done and are retired immediately so a
        retry sends only the rest and incoming events regain headroom."""
        cfg = self.config
        assert cfg is not None and self._executor is not None
        loop = asyncio.get_running_loop()

        def _retire(job: _Job) -> None:
            released = self._release_job(batch, job)
            if released and on_released is not None:
                on_released(released)

        # Drain any stragglers that finished after a previous timeout/failure
        # without taking `job.lock`.
        remaining_jobs: list[_Job] = []
        for job in batch.jobs or []:
            if job.done:
                _retire(job)
            else:
                remaining_jobs.append(job)

        if not remaining_jobs:
            batch.jobs = []
            return

        # Control tables and instruments land first; hot market files retire
        # buffer headroom ahead of tiny cold files (story.5075 Slice 1B).
        remaining_jobs.sort(key=lambda j: (0 if j.rows or j.is_instrument else 1, -j.events))

        max_in_flight = max(1, cfg.upload_concurrency)
        remaining = iter(remaining_jobs)
        pending: dict[asyncio.Future[Any], tuple[_Job, float]] = {}
        completed_since_release = 0
        first_error: Optional[BaseException] = None
        exhausted = False

        def _refill() -> None:
            nonlocal exhausted
            while not exhausted and len(pending) < max_in_flight:
                try:
                    job = next(remaining)
                except StopIteration:
                    exhausted = True
                    break
                future = loop.run_in_executor(self._executor, self._put, job)
                pending[future] = (job, loop.time() + cfg.write_timeout_seconds)

        try:
            _refill()
            while pending:
                now = loop.time()
                earliest = min(dl for _, dl in pending.values())
                wait_timeout = max(0.0, earliest - now)
                done, _ = await asyncio.wait(
                    pending.keys(),
                    timeout=wait_timeout,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                # Process ALL clean completions before raising `first_error` or
                # checking deadlines so already-landed files are always retired.
                for future in done:
                    job, _ = pending.pop(future)
                    exc = future.exception() if not future.cancelled() else asyncio.CancelledError()
                    if exc is not None:
                        if first_error is None:
                            first_error = exc
                    else:
                        _retire(job)
                        completed_since_release += 1
                        if completed_since_release >= 16:
                            release_pyarrow_memory()
                            completed_since_release = 0
                if first_error is not None:
                    raise first_error
                if not done:
                    raise asyncio.TimeoutError("recorder upload timed out")
                now = loop.time()
                if any(dl <= now for _, dl in pending.values()):
                    raise asyncio.TimeoutError("recorder upload timed out")
                _refill()
        finally:
            for future in pending:
                future.cancel()
                # Retrieve any late worker exception so asyncio logs no warning.
                future.add_done_callback(lambda f: None if f.cancelled() else f.exception())
            release_pyarrow_memory()
        batch.jobs = []

    def _put(self, job: _Job) -> None:
        """Worker thread. pyarrow and fsspec only: no NautilusTrader call.
        An object-store PUT is idempotent, so it skips the existence probe
        (two extra round trips per file); a local write keeps it. Encodes the
        Arrow table to compressed bytes (bounded by `_encode_sem`) and releases
        the table before upload so retries keep ~24 B/event instead of full
        Arrow columns."""
        with job.lock:
            if job.done:
                return  # a straggling attempt landed while this one waited
            fs = self._fs
            if self._local and fs.exists(job.path):
                job.table = None
                job.payload = None
                job.done = True  # an earlier attempt landed; it counted its own bytes
                return
            if job.payload is None:
                import pyarrow as pa
                import pyarrow.parquet as pq

                with self._encode_sem:
                    sink = pa.BufferOutputStream()
                    pq.write_table(job.table, sink, row_group_size=5_000)
                    job.payload = sink.getvalue().to_pybytes()
                    del sink
                    job.table = None
            data = job.payload
            if self._local:
                fs.mkdirs(job.path.rsplit("/", 1)[0], exist_ok=True)
                # A half-written local file must never sit at its final name.
                tmp_dir = f"{self._root}/_tmp"
                fs.mkdirs(tmp_dir, exist_ok=True)
                tmp = f"{tmp_dir}/{uuid.uuid4().hex}.tmp"
                with fs.open(tmp, "wb") as f:
                    f.write(data)
                fs.mv(tmp, job.path)
            else:
                # An object-store PUT lands whole or not at all.
                with fs.open(job.path, "wb") as f:
                    f.write(data)
            job.table = None
            job.payload = None
            job.size = len(data)
            with self._uploaded_lock:
                self._uploaded += job.size
            job.done = True


# ─── helpers ────────────────────────────────────────────────────────────────


def _token_id_from_iid(iid: Any) -> str:
    return str(iid).rsplit("-", 1)[-1].split(".")[0]


def _object_precision(obj: Any) -> Optional[tuple[int, int]]:
    """`(price_precision, size_precision)` of a priced catalog item, or None for
    unpriced items (`CLEAR` deltas, `BinaryOption` instruments)."""
    order = getattr(obj, "order", None)
    if order is not None:
        from nautilus_trader.model.enums import BookAction

        if getattr(obj, "action", None) == BookAction.CLEAR:
            return None
        return (order.price.precision, order.size.precision)
    price = getattr(obj, "price", None)
    size = getattr(obj, "size", None)
    if price is not None and size is not None:
        return (price.precision, size.precision)
    return None


def _precision_chunks(objs: list[Any], step: int) -> list[list[Any]]:
    """Split `objs` into chunks of at most `step` rows with homogeneous price
    and size precision. NautilusTrader stamps the first row's precision onto a
    Parquet file's schema metadata, so mixing 0.01 and 0.001 rows silently
    corrupts 0.555 -> 0.56 on readback (bug.5333)."""
    chunks: list[list[Any]] = []
    chunk: list[Any] = []
    active_prec: Optional[tuple[int, int]] = None
    for obj in objs:
        prec = _object_precision(obj)
        if chunk and (len(chunk) >= step or (prec is not None and active_prec is not None and prec != active_prec)):
            chunks.append(chunk)
            chunk = []
            active_prec = None
        chunk.append(obj)
        if prec is not None:
            active_prec = prec
    if chunk:
        chunks.append(chunk)
    return chunks


async def _by_ts_init(objs: list[Any], step: int) -> list[Any]:
    """Receipt order. The monotonic check yields between slices; an unordered
    group (rare: a clock step) is sorted whole, which is the one long block."""
    prev = -1
    for i in range(0, len(objs), step):
        for obj in objs[i : i + step]:
            ts = obj.ts_init
            if ts < prev:
                return sorted(objs, key=lambda o: o.ts_init)
            prev = ts
        await asyncio.sleep(0)
    return objs


def _filename(start: int, end: int) -> str:
    from nautilus_trader.persistence.catalog.parquet import _timestamps_to_filename

    return _timestamps_to_filename(start, end)


def _rows_table(rows: list[dict[str, Any]], schema: Any) -> Any:
    import pyarrow as pa

    return pa.Table.from_pylist(rows, schema=schema)
