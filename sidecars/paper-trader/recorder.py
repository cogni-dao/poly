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
  hold that ends when the market closes or after 6 h.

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
import json
import logging
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Mapping, Optional

log = logging.getLogger("poly-paper-sidecar")

EVENT_RECORDER_DISABLED = "adapter.paper_sidecar.recorder_disabled"
EVENT_RECORDER_STARTED = "adapter.paper_sidecar.recorder_started"
EVENT_RECORDER_FLUSHED = "adapter.paper_sidecar.recorder_flushed"
EVENT_RECORDER_FLUSH_FAILED = "adapter.paper_sidecar.recorder_flush_failed"
EVENT_RECORDER_OVERFLOW = "adapter.paper_sidecar.recorder_overflow"
EVENT_RECORDER_CAP_REACHED = "adapter.paper_sidecar.recorder_cap_reached"

# Measured on the real NFL tape: about 200 bytes an event in memory.
BYTES_DATA_EVENT = 200
BYTES_INSTRUMENT = 1_500
BYTES_MARKER = 300
BYTES_COMMAND = 1_200
BYTES_FILL = 400

TABLE_MARKERS = "feed_markers"
TABLE_COMMANDS = "paper_commands"
TABLE_FILLS = "paper_fills"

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
)


@dataclass
class RecorderConfig:
    uri: str  # `file:///dir` or `s3://bucket`
    env: str
    boot_id: str
    storage_options: dict[str, Any] = field(default_factory=dict)
    flush_seconds: float = 300.0
    flush_events: int = 100_000
    max_events: int = 200_000
    max_bytes: int = 40_000_000
    daily_cap_bytes: int = 2_000_000_000
    hold_seconds: float = 6 * 3600.0
    close_poll_seconds: float = 300.0
    maintain_seconds: float = 30.0
    slice_rows: int = 10_000
    write_timeout_seconds: float = 120.0

    def protocol_and_root(self) -> tuple[str, str]:
        """fsspec protocol and the `<env>/<bootId>` root in that filesystem."""
        scheme, _, rest = self.uri.partition("://")
        if not rest:
            raise ValueError("record_uri_invalid")
        base = rest.rstrip("/")
        tail = f"{self.env}/{self.boot_id}"
        if scheme == "file":
            return "file", f"/{base.lstrip('/')}/{tail}"
        return scheme, f"{base}/{tail}"


def config_from_environ(
    environ: Mapping[str, str], *, boot_id: str, env: str
) -> tuple[Optional[RecorderConfig], str]:
    """`(config, "")` when recording is configured, else `(None, reason)`.
    `PAPER_RECORD_URI` (a `file://` path for tests and local runs) wins; else
    all four `POLY_TAPE_S3_*` settings must be present."""
    uri = (environ.get("PAPER_RECORD_URI") or "").strip()
    if uri:
        return RecorderConfig(uri=uri, env=env, boot_id=boot_id), ""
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
    config = RecorderConfig(
        uri=f"s3://{environ['POLY_TAPE_S3_BUCKET'].strip()}",
        env=env,
        boot_id=boot_id,
        storage_options={
            "key": environ["POLY_TAPE_S3_WRITE_KEY_ID"].strip(),
            "secret": environ["POLY_TAPE_S3_WRITE_SECRET"].strip(),
            "client_kwargs": {"endpoint_url": environ["POLY_TAPE_S3_ENDPOINT"].strip()},
        },
    )
    return config, ""


# ─── Arrow schemas (built lazily so a disabled recorder imports no pyarrow) ──


def _schemas() -> dict[str, Any]:
    import pyarrow as pa
    import pyarrow.parquet  # noqa: F401 - imported here, never first on the worker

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
    done: bool = False
    size: int = 0


class _Batch:
    __slots__ = ("data", "rows", "events", "bytes", "first_ns", "last_ns", "jobs", "inflight")

    def __init__(self) -> None:
        self.data: dict[str, list[Any]] = {"deltas": [], "trades": [], "instruments": []}
        self.rows: dict[str, list[dict[str, Any]]] = {TABLE_MARKERS: [], TABLE_COMMANDS: [], TABLE_FILLS: []}
        self.events = 0
        self.bytes = 0
        self.first_ns = 0
        self.last_ns = 0
        self.jobs: Optional[list[_Job]] = None
        self.inflight = False

    def touch(self, ts: int) -> None:
        if not self.first_ns or ts < self.first_ns:
            self.first_ns = ts
        if ts > self.last_ns:
            self.last_ns = ts


@dataclass
class _Hold:
    condition_id: str
    iids: tuple[Any, ...]
    first_touch: float
    last_poll: float
    instruments_recorded: bool = False


ClosedProbe = Callable[[str], Awaitable[bool]]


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
        self._on_release: Optional[Callable[[str], None]] = None
        self._seq = 0
        self._open = _Batch()
        self._pending: deque[_Batch] = deque()
        self._buffer_events = 0
        self._buffer_bytes = 0
        self._holds: dict[str, _Hold] = {}
        self._held_iids: set[Any] = set()
        self._last_ends: dict[str, int] = {}
        self._day = ""
        self._bytes_today = 0
        self._cap_logged_day = ""
        self._upload_failures = 0
        self._dropped_events = 0
        self._total_events = 0
        self._total_bytes = 0
        self._last_events = 0
        self._last_bytes = 0
        self._last_flush = self._wall()
        self._wake: Optional[asyncio.Event] = None
        self._lock: Optional[asyncio.Lock] = None
        self._tasks: list[asyncio.Task] = []
        self._executor: Optional[ThreadPoolExecutor] = None
        self._dropping = False
        self._stopped = False
        self._schemas: dict[str, Any] = {}
        self._catalog: Any = None
        self._fs: Any = None
        self._root = ""
        self._local = False
        if config is not None:
            self._open_store(config)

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
        config, reason = config_from_environ(environ, boot_id=boot_id, env=env)
        return cls(config, reason=reason, closed_probe=closed_probe)

    def _open_store(self, config: RecorderConfig) -> None:
        from nautilus_trader.persistence.catalog import ParquetDataCatalog

        protocol, root = config.protocol_and_root()
        self._catalog = ParquetDataCatalog(
            root,
            fs_protocol=protocol,
            fs_storage_options=config.storage_options,
            max_rows_per_group=5_000,
        )
        self._fs = self._catalog.fs
        self._root = self._catalog.path
        self._local = protocol == "file"
        self._schemas = _schemas()

    # ── binding ─────────────────────────────────────────────────────────────

    def attach(self, *, clock: Callable[[], int], on_release: Callable[[str], None]) -> None:
        """The venue hands over the feed clock (so replay and live share one
        time base) and the callback that frees a released market."""
        self._clock = clock
        self._on_release = on_release

    # ── hooks: raw feed events (loop thread, append only) ───────────────────

    def accepts(self, iid: Any) -> bool:
        return self.enabled and iid in self._held_iids

    def deltas(self, deltas: Any) -> None:
        if not self.accepts(deltas.instrument_id):
            return
        items = deltas.deltas
        self._add_data("deltas", items, len(items) * BYTES_DATA_EVENT, items[-1].ts_init if items else 0)

    def trade(self, tick: Any) -> None:
        if self.accepts(tick.instrument_id):
            self._add_data("trades", [tick], BYTES_DATA_EVENT, tick.ts_init)

    def instrument(self, instrument: Any) -> None:
        if self.accepts(instrument.id):
            self._add_data("instruments", [instrument], BYTES_INSTRUMENT, instrument.ts_init)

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
        self._add_row(TABLE_MARKERS, row, BYTES_MARKER, ts)

    def stamp(self) -> tuple[int, int]:
        """`(seq, ts_ns)` for a command about to be applied. Taken before the
        engine runs, so the command orders before the fills it causes."""
        return (self._next_seq() if self.enabled else 0), self._clock()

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

    def holds(self, condition_id: str) -> bool:
        return condition_id in self._holds

    def held_conditions(self) -> set[str]:
        return set(self._holds)

    def recorder_only_tokens(self, account_conditions: Any) -> int:
        """Tokens only the recorder holds, so `/readyz` can leave them out."""
        return sum(len(h.iids) for c, h in self._holds.items() if c not in account_conditions)

    def touch(self, market: Any) -> bool:
        """An account touched this market: hold it from first touch until the
        CLOB reports it closed or 6 h pass. False when recording is off or the
        daily cap is spent (no new market is added)."""
        if not self.enabled or self._stopped:
            return False
        cid = market.condition_id
        if cid in self._holds:
            return True
        if self._cap_reached():
            return False
        now = self._wall()
        self._holds[cid] = _Hold(cid, tuple(market.iids), now, now)
        self._held_iids.update(market.iids)
        return True

    def record_instruments(self, market: Any, feed: Any) -> None:
        """First touch: the instruments (tick size, fee schedule) as they
        stand now. Later updates arrive through `instrument()`."""
        hold = self._holds.get(market.condition_id)
        if hold is None or hold.instruments_recorded:
            return
        hold.instruments_recorded = True
        for iid in market.iids:
            inst = feed.instrument(iid)
            if inst is not None:
                self.instrument(inst)

    def release(self, condition_id: str, reason: str) -> None:
        hold = self._holds.pop(condition_id, None)
        if hold is None:
            return
        self._held_iids.difference_update(hold.iids)
        self.marker("record_release", condition_id=condition_id, reason=reason)
        if self._on_release is not None:
            self._on_release(condition_id)

    async def sweep(self) -> None:
        """Release held markets: 6 h after first touch, or when the CLOB
        reports the market closed (polled at most every 5 minutes)."""
        cfg = self.config
        if cfg is None:
            return
        for cid, hold in list(self._holds.items()):
            now = self._wall()
            if now - hold.first_touch >= cfg.hold_seconds:
                self.release(cid, "hold_expired")
            elif self._closed_probe is not None and now - hold.last_poll >= cfg.close_poll_seconds:
                hold.last_poll = now
                try:
                    closed = await self._closed_probe(cid)
                except Exception:  # noqa: BLE001 - a failed poll retries in 5 min
                    log.debug("recorder close poll failed", exc_info=True)
                    continue
                if closed:
                    self.release(cid, "market_closed")

    # ── buffer ──────────────────────────────────────────────────────────────

    def _next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def _add_data(self, key: str, items: list[Any], nbytes: int, ts: int) -> None:
        batch = self._open
        batch.data[key].extend(items)
        batch.events += len(items)
        batch.bytes += nbytes
        batch.touch(ts)
        self._after_add(len(items), nbytes)

    def _add_row(self, table: str, row: dict[str, Any], nbytes: int, ts: int) -> None:
        batch = self._open
        batch.rows[table].append(row)
        batch.events += 1
        batch.bytes += nbytes
        batch.touch(ts)
        self._after_add(1, nbytes)

    def _after_add(self, events: int, nbytes: int) -> None:
        cfg = self.config
        self._buffer_events += events
        self._buffer_bytes += nbytes
        if self._dropping or cfg is None:
            return
        if self._buffer_events > cfg.max_events or self._buffer_bytes > cfg.max_bytes:
            self._enforce_cap()
        if self._open.events >= cfg.flush_events and self._wake is not None:
            self._wake.set()

    def _enforce_cap(self) -> None:
        """Past the cap, drop the oldest batch and record the loss as a gap
        (GAP_IS_RECORDED, BOUNDED). A batch an upload is reading stays."""
        cfg = self.config
        assert cfg is not None
        dropped_events = dropped_bytes = 0
        first_ns = last_ns = 0
        salvage: list[dict[str, Any]] = []
        while self._buffer_events > cfg.max_events or self._buffer_bytes > cfg.max_bytes:
            victim = next((b for b in self._pending if not b.inflight), None)
            if victim is not None:
                self._pending.remove(victim)
            elif self._open.events > 0:
                victim, self._open = self._open, _Batch()
            else:
                break
            # A gap marker is the record of an earlier loss: it must outlive
            # the batch that carried it (GAP_IS_RECORDED).
            kept = [r for r in victim.rows[TABLE_MARKERS] if r["kind"] == "gap" and _is_overflow(r)]
            salvage += kept
            dropped_events += victim.events - len(kept)
            dropped_bytes += victim.bytes - len(kept) * BYTES_MARKER
            first_ns = min(first_ns or victim.first_ns, victim.first_ns or first_ns)
            last_ns = max(last_ns, victim.last_ns)
            self._buffer_events -= victim.events
            self._buffer_bytes -= victim.bytes
        if salvage:
            salvage.sort(key=lambda r: r["seq"])
            self._open.rows[TABLE_MARKERS][:0] = salvage
            self._open.events += len(salvage)
            self._open.bytes += len(salvage) * BYTES_MARKER
            self._buffer_events += len(salvage)
            self._buffer_bytes += len(salvage) * BYTES_MARKER
        if dropped_events:
            self._dropped_events += dropped_events
            log.error(
                "recorder buffer over cap, oldest batch dropped",
                extra={
                    "event": EVENT_RECORDER_OVERFLOW,
                    "dropped_events": dropped_events,
                    "dropped_bytes": dropped_bytes,
                    "buffer_depth": self._buffer_events,
                },
            )
            self._dropping = True
            try:
                self.marker(
                    "gap",
                    cause="recorder_buffer_overflow",
                    dropped_events=dropped_events,
                    from_ns=first_ns,
                    to_ns=last_ns,
                )
            finally:
                self._dropping = False

    # ── flush ───────────────────────────────────────────────────────────────

    async def start(self) -> None:
        if not self.enabled:
            return
        loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._lock = asyncio.Lock()
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="recorder-io")
        self._last_flush = self._wall()
        self.marker("boot_start", root=self._root)
        self._tasks = [
            loop.create_task(self._flush_loop(), name="recorder-flush"),
            loop.create_task(self._maintain_loop(), name="recorder-maintain"),
        ]
        log.info("recorder started", extra={"event": EVENT_RECORDER_STARTED, "root": self._root})

    async def stop(self) -> None:
        """Flush once on shutdown. A redeploy loses at most what that flush
        cannot upload, and the next boot's first marker shows it."""
        if not self.enabled or self._stopped:
            return
        self._stopped = True
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks = []
        self.marker("boot_end")
        if self._lock is not None:
            await self.flush()
        if self._executor is not None:
            self._executor.shutdown(wait=False)

    async def _flush_loop(self) -> None:
        cfg = self.config
        assert cfg is not None and self._wake is not None
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=cfg.flush_seconds)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()
            try:
                await self.flush()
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

    async def flush(self) -> None:
        """Seal the open batch, then prepare each pending batch on the loop
        thread and upload it from the worker. A failed upload stays buffered
        for the next flush (inside the same cap)."""
        if not self.enabled or self._lock is None:
            return
        async with self._lock:
            if self._open.events > 0:
                self._pending.append(self._open)
                self._open = _Batch()
            flushed_events = flushed_bytes = 0
            while self._pending:
                batch = self._pending[0]
                batch.inflight = True
                try:
                    if batch.jobs is None:
                        batch.jobs = await self._prepare(batch)
                    written = await self._upload(batch)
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
                    self._buffer_events -= batch.events
                    self._buffer_bytes -= batch.bytes
                flushed_events += batch.events
                flushed_bytes += written
            if flushed_events or flushed_bytes:
                self._record_flush(flushed_events, flushed_bytes)

    def _roll_day(self) -> None:
        day = time.strftime("%Y-%m-%d", time.gmtime(self._wall()))
        if day != self._day:
            self._day = day
            self._bytes_today = 0

    def _cap_reached(self) -> bool:
        cfg = self.config
        if cfg is None:
            return False
        self._roll_day()
        if self._bytes_today < cfg.daily_cap_bytes:
            return False
        if self._cap_logged_day != self._day:
            self._cap_logged_day = self._day
            log.error(
                "recorder daily byte cap reached, no new market added",
                extra={
                    "event": EVENT_RECORDER_CAP_REACHED,
                    "bytes_today": self._bytes_today,
                    "cap_bytes": cfg.daily_cap_bytes,
                },
            )
        return True

    def _record_flush(self, events: int, nbytes: int) -> None:
        now = self._wall()
        age = now - self._last_flush
        self._last_flush = now
        self._roll_day()
        self._bytes_today += nbytes
        self._total_events += events
        self._total_bytes += nbytes
        self._last_events = events
        self._last_bytes = nbytes
        self._cap_reached()
        log.info("recorder flushed", extra={"event": EVENT_RECORDER_FLUSHED, **self._fields(age)})

    def _fields(self, flush_age_s: float) -> dict[str, Any]:
        return {
            "events": self._last_events,
            "bytes": self._last_bytes,
            "flush_age_s": round(flush_age_s, 1),
            "buffer_depth": self._buffer_events,
            "bytes_today": self._bytes_today,
            "upload_failures": self._upload_failures,
        }

    def status(self) -> dict[str, Any]:
        """Body of `GET /recorder-v1`: the `recorder_flushed` fields plus the
        buffer, hold and total counters."""
        if not self.enabled:
            return {"enabled": False, "reason": self.reason}
        self._roll_day()
        return {
            "enabled": True,
            "root": self._root,
            **self._fields(self._wall() - self._last_flush),
            "buffer_bytes": self._buffer_bytes,
            "dropped_events": self._dropped_events,
            "markets_held": len(self._holds),
            "total_events": self._total_events,
            "total_bytes": self._total_bytes,
            "seq": self._seq,
            "cap_reached": self._bytes_today >= (self.config.daily_cap_bytes if self.config else 0),
        }

    # ── prepare (loop thread) and upload (worker thread) ────────────────────

    async def _prepare(self, batch: _Batch) -> list[_Job]:
        """Every NautilusTrader call lives here, on the loop thread, in slices
        that yield between them. The jobs hold plain Arrow tables."""
        cfg = self.config
        assert cfg is not None
        jobs: list[_Job] = []
        groups: dict[tuple[type, str], list[Any]] = {}
        for key in ("instruments", "deltas", "trades"):
            for obj in batch.data[key]:
                ident = obj.id.value if key == "instruments" else obj.instrument_id.value
                groups.setdefault((type(obj), ident), []).append(obj)
        batch.data = {"deltas": [], "trades": [], "instruments": []}
        for (cls, ident), objs in groups.items():
            objs = _by_ts_init(objs)
            directory = self._catalog._make_path(data_cls=cls, identifier=ident)
            for i in range(0, len(objs), cfg.slice_rows):
                chunk = objs[i : i + cfg.slice_rows]
                table = self._catalog._objects_to_table(chunk, data_cls=cls)
                start, end = self._interval(directory, chunk[0].ts_init, chunk[-1].ts_init)
                jobs.append(_Job(f"{directory}/{_filename(start, end)}", table, len(chunk)))
                await asyncio.sleep(0)
        for name, rows in batch.rows.items():
            if not rows:
                continue
            table = _rows_table(rows, self._schemas[name])
            first, last = rows[0]["seq"], rows[-1]["seq"]
            jobs.append(_Job(f"{self._root}/tables/{name}/{first:012d}-{last:012d}.parquet", table, len(rows)))
        batch.rows = {TABLE_MARKERS: [], TABLE_COMMANDS: [], TABLE_FILLS: []}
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

    async def _upload(self, batch: _Batch) -> int:
        cfg = self.config
        assert cfg is not None and self._executor is not None
        jobs = batch.jobs or []
        loop = asyncio.get_running_loop()
        await asyncio.wait_for(
            loop.run_in_executor(self._executor, self._put_all, jobs),
            timeout=cfg.write_timeout_seconds,
        )
        batch.jobs = []
        return sum(job.size for job in jobs)

    def _put_all(self, jobs: list[_Job]) -> None:
        """Worker thread. pyarrow and fsspec only: no NautilusTrader call."""
        for job in jobs:
            if not job.done:
                self._put(job)

    def _put(self, job: _Job) -> None:
        import pyarrow as pa
        import pyarrow.parquet as pq

        fs = self._fs
        if fs.exists(job.path):
            job.done = True  # an earlier attempt landed before the error
            job.table = None
            return
        sink = pa.BufferOutputStream()
        pq.write_table(job.table, sink, row_group_size=5_000)
        data = sink.getvalue().to_pybytes()
        fs.mkdirs(job.path.rsplit("/", 1)[0], exist_ok=True)
        if self._local:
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
        job.size = len(data)
        job.done = True
        job.table = None


# ─── helpers ────────────────────────────────────────────────────────────────


def _is_overflow(row: dict[str, Any]) -> bool:
    return bool(row.get("detail")) and json.loads(row["detail"]).get("cause") == "recorder_buffer_overflow"


def _by_ts_init(objs: list[Any]) -> list[Any]:
    prev = -1
    for obj in objs:
        ts = obj.ts_init
        if ts < prev:
            return sorted(objs, key=lambda o: o.ts_init)
        prev = ts
    return objs


def _filename(start: int, end: int) -> str:
    from nautilus_trader.persistence.catalog.parquet import _timestamps_to_filename

    return _timestamps_to_filename(start, end)


def _rows_table(rows: list[dict[str, Any]], schema: Any) -> Any:
    import pyarrow as pa

    return pa.Table.from_pylist(rows, schema=schema)
