# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
Replay feed over a recorded market tape (task.1791071223, hub atom
`hosted-market-tape`).

`CatalogFeed` is a `paper_engine.MarketFeed` that plays the record the
recorder wrote (`<env>/<bootId>/data/...` NautilusTrader catalog plus
`tables/feed_markers`) back into a `Venue`, on a simulated clock. Poly writes
no matching logic here; it only orders recorded facts.

Rules, each from a failure of the first prototype:

- One catalog file per query. NautilusTrader refuses to merge files whose
  `price_precision` metadata differ, and a tick-size change gives one
  instrument files at two precisions.
- Instrument updates (`binary_option` files) replay in time order together with
  deltas and trades, so engines see the new tick before the first delta at the
  new precision. A `book_reset` marker drops the shared book.
- `book_ready(iid)` is true only after the token's `raw_book` marker, and
  false again after `unsubscribe`, `book_reset` and a feed `gap`.
- A boot change (the next root's turn after the active boot's `boot_end` or last
  recorded time) ends every open order: the feed calls `on_boot_change` and the
  caller builds a fresh `Venue`, as the live process did. A second `boot_start`
  marker inside one root is a boot change too. While one boot is active, the
  other boots' events only update their own shadow state, so the next boot
  starts from the books it had recorded.
- `play_until(ns)` advances the simulated clock; `now_ns()` reads it.

Memory: every stream (one per class and instrument) holds the one catalog file
it is reading, and `heapq.merge` opens the first file of every stream up front.
Resident data is therefore bounded by (number of streams) x (largest single
file), about 5 minutes of one instrument and class (a few MB), plus the marker
tables and the books; it does not grow with the length of the tape.
"""

from __future__ import annotations

import heapq
import json
import logging
import math
import os
import re
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Iterator, Optional

from nautilus_trader.model.book import OrderBook
from nautilus_trader.model.data import OrderBookDelta, OrderBookDeltas, TradeTick
from nautilus_trader.model.enums import BookType, RecordFlag
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.instruments import BinaryOption

from paper_engine import Market

log = logging.getLogger("poly-paper-sidecar")

TABLE_MARKERS = "feed_markers"
TABLE_COMMANDS = "paper_commands"
TABLE_FILLS = "paper_fills"

# Order at one timestamp: an instrument update first, then book and prints, then
# markers (a `raw_book` marker is written after the deltas it announces).
PRIO_INSTRUMENT, PRIO_DELTAS, PRIO_TRADE, PRIO_MARKER = 0, 1, 2, 3

_DATA_CLASSES = (
    ("binary_option", BinaryOption, "instrument", PRIO_INSTRUMENT),
    ("order_book_deltas", OrderBookDelta, "deltas", PRIO_DELTAS),
    ("trade_tick", TradeTick, "trade", PRIO_TRADE),
)
_NAME_TS = re.compile(r"(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{9})Z")


def _name_end_ns(filename: str) -> int:
    """End timestamp of a catalog file named `<start>_<end>.parquet`."""
    found = _NAME_TS.findall(filename)
    if not found:
        return 0
    y, mo, d, h, mi, s, ns = (int(x) for x in found[-1])
    base = datetime(y, mo, d, h, mi, s, tzinfo=timezone.utc).timestamp()
    return int(base) * 1_000_000_000 + ns


def split_root(uri: str) -> tuple[str, str]:
    """`(fs_protocol, path)` of a tape root given as a local path, `file://` or
    `s3://bucket/<env>/<bootId>` URI."""
    scheme, sep, rest = uri.partition("://")
    if not sep:
        return "file", os.path.abspath(uri)
    if scheme == "file":
        return "file", os.path.abspath("/" + rest.lstrip("/"))
    return scheme, rest.rstrip("/")


def discover_roots(uri: str, storage_options: Optional[dict[str, Any]] = None) -> list[str]:
    """A root is a directory holding `data/` or `tables/`. Given a parent (a
    synced `<env>/` prefix, or a bucket prefix) return every root below it."""
    import fsspec

    protocol, path = split_root(uri)
    fs = fsspec.filesystem(protocol, **(storage_options or {}))

    def is_root(p: str) -> bool:
        return fs.isdir(f"{p}/tables") or fs.isdir(f"{p}/data")

    prefix = "" if protocol == "file" else f"{protocol}://"
    if is_root(path):
        return [prefix + path]
    found: list[str] = []
    for child in sorted(fs.ls(path, detail=False)):
        child = child.rstrip("/")
        if fs.isdir(child):
            if is_root(child):
                found.append(prefix + child)
            else:
                found += [prefix + g for g in sorted(fs.ls(child, detail=False)) if fs.isdir(g) and is_root(g.rstrip("/"))]
    return found


def read_rows(root: "TapeRoot", table: str) -> list[dict[str, Any]]:
    """Every row of one recorder table, ordered by the shared `seq`."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    files = sorted(root.fs.glob(f"{root.path}/tables/{table}/*.parquet"))
    tables = []
    for f in files:
        try:
            tables.append(pq.read_table(f, filesystem=root.fs))
        except Exception as exc:  # noqa: BLE001 - one bad file must not hide the rest
            root.errors.append(f"{table}:{os.path.basename(f)}:{type(exc).__name__}")
    if not tables:
        return []
    rows = pa.concat_tables(tables, promote_options="default").to_pylist()
    rows.sort(key=lambda r: r["seq"])
    return rows


@dataclass
class TapeRoot:
    """One boot's store: `<env>/<bootId>/`."""

    uri: str
    storage_options: dict[str, Any]
    catalog: Any = None
    fs: Any = None
    path: str = ""
    boot_id: str = ""
    markers: list[dict[str, Any]] = field(default_factory=list)
    start_ns: int = 0
    end_ns: int = 0
    errors: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        from nautilus_trader.persistence.catalog import ParquetDataCatalog

        protocol, path = split_root(self.uri)
        self.catalog = ParquetDataCatalog(path, fs_protocol=protocol, fs_storage_options=self.storage_options)
        self.fs, self.path = self.catalog.fs, self.catalog.path
        self.boot_id = os.path.basename(self.path.rstrip("/"))
        self.markers = read_rows(self, TABLE_MARKERS)
        starts = [m["ts_ns"] for m in self.markers if m["kind"] == "boot_start"]
        ends = [m["ts_ns"] for m in self.markers if m["kind"] == "boot_end"]
        seen = [m["ts_ns"] for m in self.markers]
        for f in self.fs.glob(f"{self.path}/data/*/*/*.parquet"):
            seen.append(_name_end_ns(os.path.basename(f)))
        self.start_ns = min(starts) if starts else (min(seen) if seen else 0)
        # boot_end names the end; without it (a crash) the last recorded time does.
        self.end_ns = max(ends) if ends else (max(seen) if seen else 0)


def bid_depth_within_2c(book: Any, bid_val: float | None) -> float | None:
    """Sum positive finite bid liquidity within 2 cents of `bid_val`."""
    if bid_val is None or not math.isfinite(bid_val):
        return None
    cutoff = bid_val - 0.02 - 1e-9
    total = 0.0
    for lvl in book.bids():
        px = lvl.price.as_double()
        sz = float(lvl.size())
        if math.isfinite(px) and math.isfinite(sz) and sz > 0 and px >= cutoff:
            total += sz
    return float(total)


class _BootState:
    """What one boot's live feed knew: books, raw-book readiness, epochs."""

    def __init__(self) -> None:
        self.books: dict[Any, OrderBook] = {}
        self.instruments: dict[Any, Any] = {}
        self.subscribed: set[Any] = set()
        self.raw: set[Any] = set()
        self.epochs: dict[Any, int] = defaultdict(int)


class CatalogFeed:
    """A `MarketFeed` over one or more tape roots, with a simulated clock."""

    def __init__(
        self,
        roots: list[str],
        storage_options: Optional[dict[str, Any]] = None,
        *,
        on_boot_change: Optional[Callable[[int, int, int], None]] = None,
    ) -> None:
        opts = dict(storage_options or {})
        self.roots = sorted((TapeRoot(r, opts) for r in roots), key=lambda r: (r.start_ns, r.boot_id))
        self.on_boot_change = on_boot_change
        self.venue: Any = None
        self.read_errors: list[str] = [e for r in self.roots for e in r.errors]
        self.tape_gaps: list[dict[str, Any]] = []
        self.instrument_updates = 0
        self.book_resets = 0
        self.boot_changes: list[dict[str, Any]] = []
        self._states = [_BootState() for _ in self.roots]
        self._active = 0
        self._seen_boot_start = [False] * len(self.roots)
        self._boot_id_fn: Optional[Callable[[], str]] = None
        self._depth_sample_ms: Optional[int] = None
        self._max_depth_samples = 16
        self._depth_frames: dict[str, deque[dict[str, Any]]] = {}
        self._depth_invalidated: set[str] = set()
        self._last_depth_ms: dict[str, int] = {}
        self.start_ns = min((r.start_ns for r in self.roots), default=0)
        self.end_ns = max((r.end_ns for r in self.roots), default=0)
        self._now = self.start_ns
        # token and market identity, from the subscribe markers of every boot
        self._iid_of_token: dict[str, InstrumentId] = {}
        self._markets: dict[str, list[tuple[str, InstrumentId]]] = defaultdict(list)
        self._first_raw: dict[str, int] = {}
        for root in self.roots:
            for m in root.markers:
                if m["kind"] == "raw_book" and m["instrument_id"]:
                    key = m["instrument_id"]
                    self._first_raw[key] = min(self._first_raw.get(key, m["ts_ns"]), m["ts_ns"])
                if m["kind"] == "subscribe" and m["instrument_id"] and m["token_id"] and m["condition_id"]:
                    iid = InstrumentId.from_str(m["instrument_id"])
                    self._iid_of_token[m["token_id"]] = iid
                    pair = (m["token_id"], iid)
                    if pair not in self._markets[m["condition_id"].lower()]:
                        self._markets[m["condition_id"].lower()].append(pair)
        self._merged = heapq.merge(*self._streams(), key=lambda e: e[:3])
        self._head: Optional[tuple] = next(self._merged, None)

    # ── identity read off the tape ──────────────────────────────────────────

    @property
    def active_boot(self) -> str:
        return self.roots[self._active].boot_id if self.roots else ""

    def iid_for_token(self, token_id: str) -> Optional[InstrumentId]:
        return self._iid_of_token.get(token_id)

    def first_raw_ns(self, iid: InstrumentId) -> Optional[int]:
        """When the tape first holds a raw book for the token (None: never)."""
        return self._first_raw.get(str(iid))

    def market(self, condition_id: str) -> Optional[Market]:
        pairs = self._markets.get(condition_id.lower(), [])
        if len(pairs) != 2:
            return None
        (t0, i0), (t1, i1) = pairs
        return Market(condition_id, (t0, t1), ("", ""), (i0, i1))

    # ── lazy event streams ──────────────────────────────────────────────────

    def _streams(self) -> list[Iterator[tuple]]:
        out: list[Iterator[tuple]] = []
        for idx, root in enumerate(self.roots):
            out.append(self._marker_stream(idx, root))
            for cls_dir, cls, kind, prio in _DATA_CLASSES:
                by_ident: dict[str, list[str]] = defaultdict(list)
                for f in root.fs.glob(f"{root.path}/data/{cls_dir}/*/*.parquet"):
                    by_ident[os.path.basename(os.path.dirname(f))].append(f)
                for ident, files in sorted(by_ident.items()):
                    out.append(self._file_stream(idx, root, ident, sorted(files), cls, kind, prio))
        return out

    @staticmethod
    def _marker_stream(idx: int, root: TapeRoot) -> Iterator[tuple]:
        for m in sorted(root.markers, key=lambda r: (r["ts_ns"], r["seq"])):
            yield (m["ts_ns"], PRIO_MARKER, m["seq"], idx, "marker", m)

    def _file_stream(
        self, idx: int, root: TapeRoot, ident: str, files: list[str], cls: type, kind: str, prio: int
    ) -> Iterator[tuple]:
        for f in files:
            # One file per query: files of one instrument may differ in
            # price_precision metadata and NautilusTrader will not merge them.
            try:
                items = root.catalog.query(cls, identifiers=[ident], files=[f])
            except Exception as exc:  # noqa: BLE001 - one bad file must not stop the replay
                self.read_errors.append(f"{root.boot_id}:{os.path.basename(f)}:{type(exc).__name__}: {exc}"[:240])
                continue
            if kind != "deltas":
                for x in items:
                    yield (x.ts_init, prio, 0, idx, kind, x)
                continue
            batch: list[Any] = []
            for x in items:
                if batch and x.ts_init != batch[-1].ts_init:
                    yield (batch[-1].ts_init, prio, 0, idx, kind, OrderBookDeltas(batch[0].instrument_id, batch))
                    batch = []
                batch.append(x)
                if x.flags & RecordFlag.F_LAST:
                    yield (x.ts_init, prio, 0, idx, kind, OrderBookDeltas(batch[0].instrument_id, batch))
                    batch = []
            if batch:
                yield (batch[-1].ts_init, prio, 0, idx, kind, OrderBookDeltas(batch[0].instrument_id, batch))

    # ── MarketFeed ──────────────────────────────────────────────────────────

    def attach(self, venue: Any) -> None:
        self.venue = venue

    def set_boot_id_fn(self, fn: Callable[[], str]) -> None:
        self._boot_id_fn = fn

    def _current_boot_id(self) -> str:
        if self._boot_id_fn is not None:
            return self._boot_id_fn()
        return self.active_boot

    def configure_depth_sampling(self, depth_sample_ms: Optional[int], max_samples: int = 16) -> None:
        if self._depth_sample_ms != depth_sample_ms or self._max_depth_samples != max_samples:
            self._depth_sample_ms = depth_sample_ms
            self._max_depth_samples = max_samples
            self._depth_frames.clear()
            self._depth_invalidated.clear()
            self._last_depth_ms.clear()

    def drain_depth_frames(self) -> tuple[dict[str, list[dict[str, Any]]], list[str]]:
        frames = {key: list(dq) for key, dq in sorted(self._depth_frames.items()) if dq}
        invalidated = sorted(self._depth_invalidated)
        self._depth_frames.clear()
        self._depth_invalidated.clear()
        return frames, invalidated

    def _invalidate_depth(self, iid: InstrumentId, ts_ns: int) -> None:
        if self._depth_sample_ms is None:
            return
        key = str(iid)
        self._last_depth_ms.pop(key, None)
        self._depth_invalidated.add(key)
        dq = self._depth_frames.get(key)
        if dq is None:
            dq = deque(maxlen=self._max_depth_samples)
            self._depth_frames[key] = dq
        else:
            # Clear prior buffered samples so no stale pre-invalid frame survives.
            dq.clear()
        dq.append(
            {
                "t": ts_ns // 1_000_000,
                "bid": None,
                "ask": None,
                "bid_depth_2c": None,
                "epoch": self.epoch(iid),
                "boot_id": self._current_boot_id(),
                "invalid": True,
            }
        )

    def _maybe_sample_depth(self, iid: InstrumentId, book: OrderBook, ts_ns: int) -> None:
        if self._depth_sample_ms is None or not self.book_ready(iid):
            return
        bid_px = book.best_bid_price()
        ask_px = book.best_ask_price()
        bid_val = bid_px.as_double() if bid_px is not None else None
        ask_val = ask_px.as_double() if ask_px is not None else None
        if (
            bid_val is None
            or ask_val is None
            or not math.isfinite(bid_val)
            or not math.isfinite(ask_val)
            or ask_val <= bid_val
        ):
            self._invalidate_depth(iid, ts_ns)
            return
        depth = bid_depth_within_2c(book, bid_val)
        if depth is None or not math.isfinite(depth) or depth < 0:
            self._invalidate_depth(iid, ts_ns)
            return
        ev_ms = ts_ns // 1_000_000
        key = str(iid)
        prev_ms = self._last_depth_ms.get(key)
        if prev_ms is not None and ev_ms - prev_ms < self._depth_sample_ms:
            return
        self._last_depth_ms[key] = ev_ms
        dq = self._depth_frames.get(key)
        if dq is None:
            dq = deque(maxlen=self._max_depth_samples)
            self._depth_frames[key] = dq
        dq.append(
            {
                "t": ev_ms,
                "bid": bid_val,
                "ask": ask_val,
                "bid_depth_2c": depth,
                "epoch": self.epoch(iid),
                "boot_id": self._current_boot_id(),
            }
        )

    def _flush_venue(self) -> None:
        if self.venue is not None and hasattr(self.venue, "flush_replay_batch"):
            self.venue.flush_replay_batch()

    def now_ns(self) -> int:
        return self._now

    def _state(self) -> _BootState:
        return self._states[self._active]

    def instrument(self, iid: Any) -> Any:
        return self._state().instruments.get(iid)

    def book(self, iid: Any) -> Any:
        return self._state().books.get(iid)

    def book_ready(self, iid: Any) -> bool:
        s = self._state()
        return iid in s.subscribed and iid in s.raw and iid in s.books and iid in s.instruments

    def epoch(self, iid: Any) -> int:
        return self._state().epochs[iid]

    def pending(self) -> int:
        return 0

    def subscribe(self, iids: list[Any]) -> None:
        """The tape decides what is subscribed; the Venue's calls change nothing."""

    def unsubscribe(self, iids: list[Any]) -> None:
        """See `subscribe`."""

    def health(self) -> dict[str, Any]:
        return {"running": True, "connected": True, "down_seconds": 0.0, "subscribed": len(self._state().subscribed)}

    # ── the simulated clock ─────────────────────────────────────────────────

    @property
    def exhausted(self) -> bool:
        return self._head is None

    def play_until(self, ns: int) -> int:
        """Deliver every recorded event at or before `ns` and set the clock to
        `ns`. Returns the number of events consumed."""
        n = 0
        use_batch = self.venue is not None and hasattr(self.venue, "begin_replay_batch")
        if use_batch:
            self.venue.begin_replay_batch()
        try:
            while self._head is not None and self._head[0] <= ns:
                ev = self._head
                self._head = next(self._merged, None)
                if ev[0] > self.roots[ev[3]].end_ns:
                    continue  # after that boot's end: nothing the live process served
                self._switch_boot(ev[0])
                self._now = max(self._now, ev[0])
                self._apply(ev)
                n += 1
            self._switch_boot(ns)
            self._now = max(self._now, ns)
        finally:
            if use_batch:
                self.venue.end_replay_batch()
        return n

    def drain(self) -> int:
        return self.play_until(max(self.end_ns, self._head[0] if self._head else 0))

    def _switch_boot(self, ts: int) -> None:
        while self._active + 1 < len(self.roots) and ts > self.roots[self._active].end_ns:
            self._change_boot(self._active + 1, ts)

    def _change_boot(self, new: int, ts: int) -> None:
        # Flush barrier 1: drain pre-reset fills on the outgoing Venue before disposal.
        self._flush_venue()
        # Clear all buffered sub-cycle depth frames & timers across boot boundaries.
        self._depth_frames.clear()
        self._depth_invalidated.clear()
        self._last_depth_ms.clear()
        old = self._active
        self.boot_changes.append({"at_ns": ts, "from": self.roots[old].boot_id, "to": self.roots[new].boot_id})
        self._active = new
        if new == old:
            self._states[new] = _BootState()
        if self.on_boot_change is not None:
            self.on_boot_change(old, new, ts)
            if self.venue is not None and hasattr(self.venue, "begin_replay_batch"):
                self.venue.begin_replay_batch()

    # ── applying one recorded event ─────────────────────────────────────────

    def _apply(self, ev: tuple) -> None:
        ts_ns, _, _, idx, kind, obj = ev
        state = self._states[idx]
        live = idx == self._active and self.venue is not None
        if kind == "marker":
            self._marker(idx, state, obj, live)
        elif kind == "instrument":
            # Flush barrier 4: drain events before fee/tick/precision metadata changes.
            if live:
                self._flush_venue()
            state.instruments[obj.id] = obj
            self.instrument_updates += 1
            if live:
                self.venue.on_instrument(obj)
        elif kind == "deltas":
            iid = obj.instrument_id
            book = state.books.get(iid)
            if book is None:
                book = state.books[iid] = OrderBook(iid, book_type=BookType.L2_MBP)
            try:
                book.apply_deltas(obj)
            except Exception as exc:  # noqa: BLE001 - a bad delta must not stop the replay
                self.read_errors.append(f"apply_deltas:{iid}:{type(exc).__name__}: {exc}"[:240])
                return
            if live:
                self._maybe_sample_depth(iid, book, ts_ns)
                self.venue.on_deltas(obj)
        elif live:
            self.venue.on_trade(obj)

    def _marker(self, idx: int, state: _BootState, m: dict[str, Any], live: bool) -> None:
        kind = m["kind"]
        iid = InstrumentId.from_str(m["instrument_id"]) if m["instrument_id"] else None
        detail = json.loads(m["detail"]) if m["detail"] else {}
        if kind == "boot_start":
            if self._seen_boot_start[idx]:
                # A second start in one root: the process restarted. Only the active boot
                # hands the Venue over; a shadow boot just forgets its own state.
                if idx == self._active:
                    self._change_boot(idx, m["ts_ns"])
                else:
                    self._states[idx] = _BootState()
            self._seen_boot_start[idx] = True
        elif kind == "subscribe" and iid is not None:
            # Flush barrier 5: drain events and invalidate depth before epoch bump / raw discard.
            if live:
                self._flush_venue()
                self._invalidate_depth(iid, m["ts_ns"])
            state.subscribed.add(iid)
            state.raw.discard(iid)
            state.epochs[iid] += 1
        elif kind == "unsubscribe" and iid is not None:
            if live:
                self._flush_venue()
                self._invalidate_depth(iid, m["ts_ns"])
            state.subscribed.discard(iid)
            state.raw.discard(iid)
            state.epochs[iid] += 1
        elif kind == "raw_book" and iid is not None:
            # The live feed writes this marker only for a subscribed token, so the
            # marker itself proves the subscription.
            state.subscribed.add(iid)
            state.raw.add(iid)
        elif kind == "book_reset" and iid is not None:
            # Flush barrier 3: drain deltas and invalidate depth before dropping OrderBook.
            if live:
                self._flush_venue()
                self._invalidate_depth(iid, m["ts_ns"])
            # NautilusTrader drops its local book on a tick-size change and the
            # next raw snapshot starts it afresh, at the new price precision.
            state.raw.discard(iid)
            state.books[iid] = OrderBook(iid, book_type=BookType.L2_MBP)
            self.book_resets += 1
        elif kind == "gap":
            cause = detail.get("cause")
            if cause == "feed" and iid is not None:
                # Flush barrier 2: drain pre-gap fills before taint_open().
                if live:
                    self._flush_venue()
                    self._invalidate_depth(iid, m["ts_ns"])
                state.raw.discard(iid)
                state.epochs[iid] += 1
                if live:
                    self.venue.on_gap([iid])
            elif cause != "record_resumed":
                # The recorder lost data (overflow, failed batch): not a feed gap
                # the live engines saw, so state stays; the report names it.
                self.tape_gaps.append(
                    {"boot": self.roots[idx].boot_id, "ts_ns": m["ts_ns"], "cause": cause, "detail": detail}
                )
