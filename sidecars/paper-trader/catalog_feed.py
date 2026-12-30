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
import stat
import time
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Iterator, Mapping, Optional

from nautilus_trader.model.book import OrderBook
from nautilus_trader.model.data import OrderBookDelta, OrderBookDeltas, TradeTick
from nautilus_trader.model.enums import AggressorSide, BookType, RecordFlag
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
_COND_HEX_RE = re.compile(r"^0x[0-9a-f]{64}$")
_MAX_CONDITIONS_FILE_BYTES = 8 * 1024 * 1024
_GLOBAL_MARKER_KINDS = frozenset({"boot_start", "boot_end"})
_F_LAST_INT = int(RecordFlag.F_LAST)


def _normalize_condition_id(raw: Any, source: str) -> str:
    if not isinstance(raw, str):
        raise ValueError(f"{source}: conditionId must be a string")
    val = raw.strip().lower()
    if not _COND_HEX_RE.fullmatch(val):
        raise ValueError(f"{source}: invalid conditionId {raw!r} (expected 0x + 64 hex)")
    return val


def load_conditions_file(path: str | os.PathLike[str]) -> frozenset[str]:
    """Load conditionId allowlist from JSON v1 envelope or newline-delimited text.

    Fails closed on symlinks, non-regular files, oversized files, invalid JSON,
    unknown schemaVersion, bad hex, or empty condition sets.
    """
    p = os.fspath(path)
    if not p or not p.strip():
        raise ValueError("PAPER_CATALOG_CONDITIONS_FILE must be non-empty")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(p, flags)
    except OSError as exc:
        raise ValueError(f"cannot open PAPER_CATALOG_CONDITIONS_FILE {p!r}: {exc}") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"PAPER_CATALOG_CONDITIONS_FILE {p!r} must be a regular file")
        if st.st_size > _MAX_CONDITIONS_FILE_BYTES:
            raise ValueError(
                f"PAPER_CATALOG_CONDITIONS_FILE {p!r} exceeds {_MAX_CONDITIONS_FILE_BYTES} bytes"
            )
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
            raise ValueError(
                f"PAPER_CATALOG_CONDITIONS_FILE {p!r} exceeds {_MAX_CONDITIONS_FILE_BYTES} bytes"
            )
    finally:
        os.close(fd)
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"PAPER_CATALOG_CONDITIONS_FILE {p!r} must be valid UTF-8: {exc}") from None

    stripped = text.lstrip()
    if not stripped:
        raise ValueError(f"PAPER_CATALOG_CONDITIONS_FILE {p!r} is empty")
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ValueError(f"PAPER_CATALOG_CONDITIONS_FILE {p!r} invalid JSON: {exc}") from None
        if not isinstance(parsed, dict):
            raise ValueError(
                f"PAPER_CATALOG_CONDITIONS_FILE {p!r} JSON must be an object envelope with schemaVersion 1"
            )
        if "schemaVersion" in parsed:
            sv = parsed["schemaVersion"]
            if type(sv) is not int or sv != 1:
                raise ValueError(
                    f"PAPER_CATALOG_CONDITIONS_FILE {p!r} unsupported schemaVersion {sv!r} (expected 1)"
                )
        raw_conds = parsed.get("conditions")
        if not isinstance(raw_conds, list) or len(raw_conds) == 0:
            raise ValueError(
                f"PAPER_CATALOG_CONDITIONS_FILE {p!r} must contain a non-empty 'conditions' array"
            )
        out = frozenset(_normalize_condition_id(item, f"PAPER_CATALOG_CONDITIONS_FILE[{i}]") for i, item in enumerate(raw_conds))
        if not out:
            raise ValueError(f"PAPER_CATALOG_CONDITIONS_FILE {p!r} contains no valid conditions")
        return out

    items: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        items.append(_normalize_condition_id(s, f"PAPER_CATALOG_CONDITIONS_FILE:{lineno}"))
    if not items:
        raise ValueError(f"PAPER_CATALOG_CONDITIONS_FILE {p!r} contains no conditions")
    return frozenset(items)


def load_conditions_from_environ(environ: Mapping[str, str]) -> Optional[frozenset[str]]:
    """Parse `PAPER_CATALOG_CONDITIONS_FILE` or `PAPER_CATALOG_CONDITIONS` (mutually exclusive)."""
    file_raw = (environ.get("PAPER_CATALOG_CONDITIONS_FILE") or "").strip()
    inline_raw = (environ.get("PAPER_CATALOG_CONDITIONS") or "").strip()
    if file_raw and inline_raw:
        raise ValueError("cannot set both PAPER_CATALOG_CONDITIONS_FILE and PAPER_CATALOG_CONDITIONS")
    if file_raw:
        return load_conditions_file(file_raw)
    if inline_raw:
        parts = inline_raw.split(",")
        out = frozenset(_normalize_condition_id(part, f"PAPER_CATALOG_CONDITIONS[{i}]") for i, part in enumerate(parts))
        if not out:
            raise ValueError("PAPER_CATALOG_CONDITIONS must contain at least one conditionId")
        return out
    return None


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
            root.errors.append(f"{root.boot_id}:{table}:{os.path.basename(f)}:{type(exc).__name__}")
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
        if not starts or not ends:
            for f in self.fs.glob(f"{self.path}/data/*/*/*.parquet"):
                seen.append(_name_end_ns(os.path.basename(f)))
        self.start_ns = min(starts) if starts else (min(seen) if seen else 0)
        # boot_end names the end; without it (a crash) the last recorded time does.
        self.end_ns = max(ends) if ends else (max(seen) if seen else 0)


def ask_depth_within_2c(book: Any, ask_val: float | None) -> float | None:
    """Sum positive finite ask liquidity within 2 cents of `ask_val`.

    Mirrors `polymarket.book-tracker.ts:210-218`: skips non-finite prices
    before checking the early-break cutoff so NaN/+inf never stop scanning.
    """
    if ask_val is None or not math.isfinite(ask_val):
        return None
    cutoff = ask_val + 0.02 + 1e-9
    total = 0.0
    for lvl in book.asks():
        px = lvl.price.as_double()
        if not math.isfinite(px):
            continue
        if px > cutoff:
            break
        sz = float(lvl.size())
        if math.isfinite(sz) and sz > 0:
            total += sz
    return float(total)


def top_book_levels(
    book: Any,
    max_levels: int = 5,
) -> tuple[list[dict[str, float]], list[dict[str, float]]]:
    """Return up to `max_levels` valid `(bids, asks)` with `0 < px < 1, sz > 0`.

    Mirrors `polymarket.book-tracker.ts:345-356`: bids descending, asks ascending.
    """
    cap = max(0, int(max_levels))
    if cap == 0:
        return ([], [])
    bids: list[dict[str, float]] = []
    for lvl in book.bids():
        px = lvl.price.as_double()
        if not math.isfinite(px) or px <= 0 or px >= 1:
            continue
        sz = float(lvl.size())
        if math.isfinite(sz) and sz > 0:
            bids.append({"price": float(px), "size": sz})
            if len(bids) >= cap:
                break
    asks: list[dict[str, float]] = []
    for lvl in book.asks():
        px = lvl.price.as_double()
        if not math.isfinite(px) or px <= 0 or px >= 1:
            continue
        sz = float(lvl.size())
        if math.isfinite(sz) and sz > 0:
            asks.append({"price": float(px), "size": sz})
            if len(asks) >= cap:
                break
    return (bids, asks)


def _format_trade_tick(obj: Any, ts_ns: int) -> Optional[dict[str, Any]]:
    """Map `TradeTick` aggressor side to live `WsTradeEvent` side; drop `NO_AGGRESSOR`."""
    if obj.aggressor_side == AggressorSide.BUYER:
        side = "BUY"
    elif obj.aggressor_side == AggressorSide.SELLER:
        side = "SELL"
    else:
        return None
    px = obj.price.as_double()
    sz = obj.size.as_double()
    if not math.isfinite(px) or px <= 0 or px >= 1 or not math.isfinite(sz) or sz <= 0:
        return None
    return {
        "t": ts_ns // 1_000_000,
        "price": float(px),
        "size": float(sz),
        "side": side,
    }


def bid_depth_within_2c(book: Any, bid_val: float | None) -> float | None:
    """Sum positive finite bid liquidity within 2 cents of `bid_val`.

    Assumes `book.bids()` yields levels sorted descending by price (matching
    NautilusTrader's `OrderBook.bids()`). Non-finite prices are skipped before
    checking the early-break cutoff so NaN/+inf never terminate early.
    """
    if bid_val is None or not math.isfinite(bid_val):
        return None
    cutoff = bid_val - 0.02 - 1e-9
    total = 0.0
    for lvl in book.bids():
        px = lvl.price.as_double()
        if not math.isfinite(px):
            continue
        if px < cutoff:
            break
        sz = float(lvl.size())
        if math.isfinite(sz) and sz > 0:
            total += sz
    return float(total)


def book_levels_within_band(
    book: Any,
    band_cents: float,
    max_levels: int = 32,
) -> tuple[list[dict[str, float]], list[dict[str, float]]]:
    """Return sorted `(bids, asks)` within `band_cents` of midpoint.

    Non-finite prices are skipped before checking the early-break cutoff so
    NaN/+inf never terminate scanning early. Invalid/crossed books or
    non-finite/`<= 0` arguments return `([], [])`.
    """
    if (
        isinstance(band_cents, bool)
        or not isinstance(band_cents, (int, float))
        or not math.isfinite(band_cents)
        or band_cents <= 0
    ):
        return ([], [])
    if isinstance(max_levels, bool) or not isinstance(max_levels, (int, float)) or not math.isfinite(max_levels):
        return ([], [])
    cap = int(max_levels)
    if cap <= 0:
        return ([], [])
    best_bid_px = book.best_bid_price()
    best_ask_px = book.best_ask_price()
    if best_bid_px is None or best_ask_px is None:
        return ([], [])
    best_bid = best_bid_px.as_double()
    best_ask = best_ask_px.as_double()
    if (
        not math.isfinite(best_bid)
        or not math.isfinite(best_ask)
        or best_bid <= 0
        or best_ask >= 1
        or best_ask <= best_bid
    ):
        return ([], [])
    mid = (best_bid + best_ask) / 2.0
    band_usd = float(band_cents) / 100.0
    bid_cutoff = mid - band_usd - 1e-9
    ask_cutoff = mid + band_usd + 1e-9
    bids: list[dict[str, float]] = []
    for lvl in book.bids():
        px = lvl.price.as_double()
        if not math.isfinite(px):
            continue
        if px < bid_cutoff:
            break
        sz = float(lvl.size())
        if math.isfinite(sz) and sz > 0:
            bids.append({"price": float(px), "size": sz})
            if len(bids) >= cap:
                break
    asks: list[dict[str, float]] = []
    for lvl in book.asks():
        px = lvl.price.as_double()
        if not math.isfinite(px):
            continue
        if px > ask_cutoff:
            break
        sz = float(lvl.size())
        if math.isfinite(sz) and sz > 0:
            asks.append({"price": float(px), "size": sz})
            if len(asks) >= cap:
                break
    return (bids, asks)


class _BootState:
    """What one boot's live feed knew: books, raw-book readiness, epochs."""

    def __init__(self) -> None:
        self.books: dict[Any, OrderBook] = {}
        self.instruments: dict[Any, Any] = {}
        self.subscribed: set[Any] = set()
        self.raw: set[Any] = set()
        self.epochs: dict[Any, int] = defaultdict(int)
        self.book_seq: dict[Any, int] = defaultdict(int)
        self.last_trades: dict[Any, dict[str, Any]] = {}


def _state_book_ready(st: _BootState, iid: Any) -> bool:
    return iid in st.subscribed and iid in st.raw and iid in st.books and iid in st.instruments


def _boot_change_key(c: dict[str, Any]) -> str:
    if c.get("kind") == "root":
        return f"root|{c['root_index']}|{c['from']}|{c['to']}"
    return f"restart|{c['at_ns']}|{c['from']}|{c['to']}"


class CatalogFeed:
    """A `MarketFeed` over one or more tape roots, with a simulated clock."""

    def __init__(
        self,
        roots: list[str],
        storage_options: Optional[dict[str, Any]] = None,
        *,
        on_boot_change: Optional[Callable[[int, int, int], None]] = None,
        conditions: Optional[frozenset[str]] = None,
        boot_mode: str = "reset",
    ) -> None:
        if boot_mode not in ("reset", "stitched"):
            raise ValueError(f"invalid boot_mode: {boot_mode!r} (expected 'reset' or 'stitched')")
        self.boot_mode = boot_mode
        if conditions is not None:
            normalized = frozenset(_normalize_condition_id(c, "conditions") for c in conditions)
            if not normalized:
                raise ValueError("conditions filter must be non-empty when provided")
            self.conditions: Optional[frozenset[str]] = normalized
        else:
            self.conditions = None
        opts = dict(storage_options or {})
        self.roots = sorted((TapeRoot(r, opts) for r in roots), key=lambda r: (r.start_ns, r.boot_id))
        self.on_boot_change = on_boot_change
        self.venue: Any = None
        self.global_read_errors: list[str] = [e for r in self.roots for e in r.errors]
        self.shard_read_errors: list[str] = []
        self.read_errors: list[str] = list(self.global_read_errors)
        self.tape_gaps: list[dict[str, Any]] = []
        self.instrument_updates = 0
        self.book_resets = 0
        self.boot_changes: list[dict[str, Any]] = []
        self._wire_epoch: dict[Any, int] = defaultdict(int)
        self._gapped_iids: set[str] = set()
        self.boot_handoff_seamless_keys: list[str] = []
        self.boot_handoff_gapped_keys: list[str] = []
        self.boot_gap_canceled_orders = 0
        self._states = [_BootState() for _ in self.roots]
        self._active = 0
        self._seen_boot_start = [False] * len(self.roots)
        self._boot_id_fn: Optional[Callable[[], str]] = None
        self._depth_sample_ms: Optional[int] = None
        self._max_depth_samples = 16
        self._depth_frames: dict[str, deque[dict[str, Any]]] = {}
        self._depth_invalidated: set[str] = set()
        self._last_depth_ms: dict[str, int] = {}
        self._include_feature_fields = False
        self._capture_trades = False
        self._max_trade_samples = 64
        self._trade_frames: dict[str, deque[dict[str, Any]]] = {}
        self.start_ns = min((r.start_ns for r in self.roots), default=0)
        self.end_ns = max((r.end_ns for r in self.roots), default=0)
        self._now = self.start_ns
        # token and market identity, from the subscribe markers of every boot
        self._iid_of_token: dict[str, InstrumentId] = {}
        self._iid_str_cache: dict[Any, str] = {}
        self._prof_query_s = 0.0
        self._prof_query_calls = 0
        self._prof_apply_deltas_s = 0.0
        self._prof_play_until_s = 0.0
        self._prof_checkpoint_skips = 0
        self._prof_checkpoint_stops = 0
        self._markets: dict[str, list[tuple[str, InstrumentId]]] = defaultdict(list)
        self._allowed_iids_str: set[str] = set()
        self._first_raw: dict[str, int] = {}
        for root in self.roots:
            for m in root.markers:
                if m["kind"] == "subscribe" and m["instrument_id"] and m["token_id"] and m["condition_id"]:
                    cond_key = m["condition_id"].lower()
                    if self.conditions is not None and cond_key not in self.conditions:
                        continue
                    iid = InstrumentId.from_str(m["instrument_id"])
                    self._allowed_iids_str.add(m["instrument_id"])
                    self._iid_of_token[m["token_id"]] = iid
                    pair = (m["token_id"], iid)
                    if pair not in self._markets[cond_key]:
                        self._markets[cond_key].append(pair)
        for root in self.roots:
            for m in root.markers:
                if m["kind"] == "raw_book" and m["instrument_id"]:
                    key = m["instrument_id"]
                    if not self._ident_allowed(key):
                        continue
                    self._first_raw[key] = min(self._first_raw.get(key, m["ts_ns"]), m["ts_ns"])
        self._merged = heapq.merge(*self._streams(), key=lambda e: e[:3])
        self._head: Optional[tuple] = next(self._merged, None)

    def _ident_allowed(self, ident: str) -> bool:
        if self.conditions is None:
            return True
        if ident in self._allowed_iids_str:
            return True
        cond_part, sep, _ = ident.partition("-")
        return bool(sep and cond_part.lower() in self.conditions)

    def _marker_allowed(self, m: dict[str, Any]) -> bool:
        if self.conditions is None:
            return True
        kind = m.get("kind")
        iid_str = m.get("instrument_id") or ""
        if kind in _GLOBAL_MARKER_KINDS:
            return True
        if kind == "gap" and not iid_str:
            return True
        cond_raw = m.get("condition_id") or ""
        if kind == "subscribe" and cond_raw:
            return cond_raw.lower() in self.conditions
        if iid_str:
            return self._ident_allowed(iid_str)
        return True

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
            protocol, _ = split_root(root.uri)
            for cls_dir, cls, kind, prio in _DATA_CLASSES:
                by_ident: dict[str, list[str]] = defaultdict(list)
                if protocol == "file":
                    cls_path = os.path.join(root.path, "data", cls_dir)
                    if os.path.isdir(cls_path):
                        with os.scandir(cls_path) as it:
                            for entry in it:
                                if not entry.is_dir():
                                    continue
                                ident = entry.name
                                if not self._ident_allowed(ident):
                                    continue
                                with os.scandir(entry.path) as files_it:
                                    pfiles = [fe.path for fe in files_it if fe.name.endswith(".parquet") and fe.is_file()]
                                if pfiles:
                                    by_ident[ident].extend(pfiles)
                else:
                    for f in root.fs.glob(f"{root.path}/data/{cls_dir}/*/*.parquet"):
                        by_ident[os.path.basename(os.path.dirname(f))].append(f)
                for ident, files in sorted(by_ident.items()):
                    if not self._ident_allowed(ident):
                        continue
                    out.append(self._file_stream(idx, root, ident, sorted(files), cls, kind, prio))
        return out

    def _marker_stream(self, idx: int, root: TapeRoot) -> Iterator[tuple]:
        for m in sorted(root.markers, key=lambda r: (r["ts_ns"], r["seq"])):
            if not self._marker_allowed(m):
                continue
            yield (m["ts_ns"], PRIO_MARKER, m["seq"], idx, "marker", m)

    def _file_stream(
        self, idx: int, root: TapeRoot, ident: str, files: list[str], cls: type, kind: str, prio: int
    ) -> Iterator[tuple]:
        for f in files:
            # One file per query: keeps heapq.merge resident memory bounded to
            # one file per stream (avoiding +810 MB RSS on 92m / OOM risk on 310m)
            # and prevents mixed price_precision metadata merges (bug.5333).
            try:
                qt0 = time.perf_counter()
                items = root.catalog.query(cls, identifiers=[ident], files=[f])
                self._prof_query_s += time.perf_counter() - qt0
                self._prof_query_calls += 1
            except Exception as exc:  # noqa: BLE001 - one bad file must not stop the replay
                msg = f"{root.boot_id}:{os.path.basename(f)}:{type(exc).__name__}: {exc}"[:240]
                self.shard_read_errors.append(msg)
                self.read_errors.append(msg)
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
                if x.flags & _F_LAST_INT:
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

    def configure_depth_sampling(
        self,
        depth_sample_ms: Optional[int],
        max_samples: int = 16,
        *,
        include_features: bool = False,
    ) -> None:
        if (
            self._depth_sample_ms != depth_sample_ms
            or self._max_depth_samples != max_samples
            or self._include_feature_fields != include_features
        ):
            self._depth_sample_ms = depth_sample_ms
            self._max_depth_samples = max_samples
            self._include_feature_fields = include_features
            self._depth_frames.clear()
            self._depth_invalidated.clear()
            self._last_depth_ms.clear()

    def configure_trade_capture(self, enabled: bool, max_samples: int = 64) -> None:
        if self._capture_trades != enabled or self._max_trade_samples != max_samples:
            self._capture_trades = enabled
            self._max_trade_samples = max_samples
            self._trade_frames.clear()

    def drain_trade_frames(self) -> dict[str, list[dict[str, Any]]]:
        frames = {key: list(dq) for key, dq in sorted(self._trade_frames.items()) if dq}
        self._trade_frames.clear()
        return frames

    def drain_gapped_iids(self) -> list[str]:
        gapped = sorted(self._gapped_iids)
        self._gapped_iids.clear()
        return gapped

    def last_trade(self, iid: Any) -> Optional[dict[str, Any]]:
        trade = self._state().last_trades.get(iid)
        return dict(trade) if trade is not None else None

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
        frame: dict[str, Any] = {
            "t": ts_ns // 1_000_000,
            "bid": None,
            "ask": None,
            "bid_depth_2c": None,
            "epoch": self.epoch(iid),
            "boot_id": self._current_boot_id(),
            "invalid": True,
        }
        if self._include_feature_fields:
            frame["bid_size"] = None
            frame["ask_size"] = None
            frame["ask_depth_2c"] = None
            frame["top_bids"] = None
            frame["top_asks"] = None
        dq.append(frame)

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
        ev_ms = ts_ns // 1_000_000
        key = str(iid)
        prev_ms = self._last_depth_ms.get(key)
        if prev_ms is not None and ev_ms - prev_ms < self._depth_sample_ms:
            return
        depth = bid_depth_within_2c(book, bid_val)
        if depth is None or not math.isfinite(depth) or depth < 0:
            self._invalidate_depth(iid, ts_ns)
            return
        self._last_depth_ms[key] = ev_ms
        dq = self._depth_frames.get(key)
        if dq is None:
            dq = deque(maxlen=self._max_depth_samples)
            self._depth_frames[key] = dq
        frame: dict[str, Any] = {
            "t": ev_ms,
            "bid": bid_val,
            "ask": ask_val,
            "bid_depth_2c": depth,
            "epoch": self.epoch(iid),
            "boot_id": self._current_boot_id(),
        }
        if self._include_feature_fields:
            bid_sz = book.best_bid_size()
            ask_sz = book.best_ask_size()
            top_bids, top_asks = top_book_levels(book, 5)
            frame["bid_size"] = bid_sz.as_double() if bid_sz is not None else None
            frame["ask_size"] = ask_sz.as_double() if ask_sz is not None else None
            frame["ask_depth_2c"] = ask_depth_within_2c(book, ask_val)
            frame["top_bids"] = top_bids
            frame["top_asks"] = top_asks
        dq.append(frame)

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
        if self.boot_mode == "stitched":
            return self._wire_epoch[iid]
        return self._state().epochs[iid]

    def book_seq(self, iid: Any) -> int:
        return self._state().book_seq[iid]

    def iid_str(self, iid: Any) -> str:
        cached = self._iid_str_cache.get(iid)
        if cached is None:
            cached = str(iid)
            self._iid_str_cache[iid] = cached
        return cached

    def next_boot_start_ns(self) -> Optional[int]:
        """Return next boot start_ns strictly inside an empty inter-boot dead zone."""
        if self._active >= len(self.roots):
            return None
        cur_start = self.roots[self._active].start_ns
        if (
            self._now < cur_start
            and (self._active == 0 or self._now > self.roots[self._active - 1].end_ns)
            and not self._states[self._active].subscribed
            and (self._head is None or self._head[0] >= cur_start)
        ):
            return cur_start
        return None

    def profile_stats(self) -> dict[str, Any]:
        return {
            "query_s": round(self._prof_query_s, 6),
            "query_calls": self._prof_query_calls,
            "apply_deltas_s": round(self._prof_apply_deltas_s, 6),
            "play_until_s": round(self._prof_play_until_s, 6),
            "checkpoint_skips": self._prof_checkpoint_skips,
            "checkpoint_stops": self._prof_checkpoint_stops,
        }

    def pending(self) -> int:
        return 0

    def subscribe(self, iids: list[Any]) -> None:
        """The tape decides what is subscribed; the Venue's calls change nothing."""

    def unsubscribe(self, iids: list[Any]) -> None:
        """See `subscribe`."""

    def health(self) -> dict[str, Any]:
        return {"running": True, "connected": True, "down_seconds": 0.0, "subscribed": len(self._state().subscribed)}

    def health_details(self) -> dict[str, Any]:
        tape_gap_keys = [f"{g['boot']}|{g['ts_ns']}|{g.get('cause') or ''}" for g in self.tape_gaps]
        if self.boot_mode == "stitched":
            return {
                "boot_mode": "stitched",
                "boot_change_keys": [
                    _boot_change_key(c) for c in self.boot_changes if c.get("outcome") != "seamless"
                ],
                "boot_handoff_seamless_keys": list(self.boot_handoff_seamless_keys),
                "boot_handoff_gapped_keys": list(self.boot_handoff_gapped_keys),
                "boot_gap_canceled_orders": self.boot_gap_canceled_orders,
                "tape_gap_keys": tape_gap_keys,
                "global_read_errors": list(self.global_read_errors),
                "shard_read_errors": len(self.shard_read_errors),
            }
        return {
            "boot_change_keys": [_boot_change_key(c) for c in self.boot_changes],
            "tape_gap_keys": tape_gap_keys,
            "global_read_errors": list(self.global_read_errors),
            "shard_read_errors": len(self.shard_read_errors),
        }

    # ── the simulated clock ─────────────────────────────────────────────────

    @property
    def exhausted(self) -> bool:
        return self._head is None

    def play_until(self, ns: int) -> int:
        """Deliver every recorded event at or before `ns` and set the clock to
        `ns`. Returns the number of events consumed."""
        pt0 = time.perf_counter()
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
            self._prof_play_until_s += time.perf_counter() - pt0
        return n

    def play_until_checkpoint(
        self,
        target_ns: int,
        *,
        checkpoint_start_ns: int,
        checkpoint_step_ns: int,
        watch_iids: Optional[list[Any]] = None,
        watch_all_subscribed: bool = False,
        watch_fill_accounts: Optional[list[str]] = None,
    ) -> tuple[int, list[str], bool, list[int]]:
        """Advance across checkpoints in ONE replay batch, stopping early only on
        any watched top-of-book change, fill/fault on a watched account, boot
        transition (incl. same-root restart), subscription change, gap, book
        reset, instrument update, or exhaustion. Returns
        `(events_consumed, changed_iids, stopped_early, skipped_checkpoint_ms)`."""
        pt0 = time.perf_counter()
        n = 0
        use_batch = self.venue is not None and hasattr(self.venue, "begin_replay_batch")
        start_state = self._state()
        start_subscribed = set(start_state.subscribed)
        watched: list[Any] = list(start_subscribed) if watch_all_subscribed else list(watch_iids or ())

        def _top_sig(iid: Any) -> tuple[bool, int, float | None, float | None]:
            if not self.book_ready(iid):
                return (False, self.epoch(iid), None, None)
            book = self.book(iid)
            if book is None:
                return (False, self.epoch(iid), None, None)
            bpx = book.best_bid_price()
            apx = book.best_ask_price()
            return (
                True,
                self.epoch(iid),
                bpx.as_double() if bpx is not None else None,
                apx.as_double() if apx is not None else None,
            )

        baseline = {iid: _top_sig(iid) for iid in watched}
        start_boot_id = self._current_boot_id()
        start_boot_changes = len(self.boot_changes)
        start_venue = self.venue
        start_gaps = len(self.tape_gaps)
        start_gapped_iids = set(self._gapped_iids)
        start_resets = self.book_resets
        start_inst_updates = self.instrument_updates
        watch_accts: list[Any] = []
        start_fill_seq: dict[Any, int] = {}
        if watch_fill_accounts and self.venue is not None:
            for aid in watch_fill_accounts:
                acct = self.venue.accounts.get(aid)
                if acct is not None and acct.faulted is None:
                    watch_accts.append(acct)
                    start_fill_seq[acct] = acct._fill_seq

        skipped_ms: list[int] = []
        if use_batch:
            self.venue.begin_replay_batch()
        try:
            cp_ns = checkpoint_start_ns
            while cp_ns < target_ns:
                while self._head is not None and self._head[0] <= cp_ns:
                    ev = self._head
                    self._head = next(self._merged, None)
                    if ev[0] > self.roots[ev[3]].end_ns:
                        continue
                    self._switch_boot(ev[0])
                    self._now = max(self._now, ev[0])
                    self._apply(ev)
                    n += 1
                self._switch_boot(cp_ns)
                self._now = max(self._now, cp_ns)

                meta_changed = (
                    self.venue is not start_venue
                    or self._current_boot_id() != start_boot_id
                    or len(self.boot_changes) != start_boot_changes
                    or len(self.tape_gaps) != start_gaps
                    or bool(self._gapped_iids - start_gapped_iids)
                    or self.book_resets != start_resets
                    or self.instrument_updates != start_inst_updates
                    or self.exhausted
                    or self._state().subscribed != start_subscribed
                )
                changed = [self.iid_str(iid) for iid, prev in baseline.items() if _top_sig(iid) != prev]
                acct_triggered = False
                if watch_accts and not meta_changed and not changed and self.venue is not None:
                    for acct in watch_accts:
                        if acct.faulted is not None:
                            acct_triggered = True
                            break
                        q = self.venue._batch_queues.pop(acct, None)
                        if q:
                            self.venue._flush_single_account(acct, q)
                        if acct.faulted is not None or acct._fill_seq != start_fill_seq[acct]:
                            acct_triggered = True
                            break
                if meta_changed or changed or acct_triggered:
                    self._prof_checkpoint_stops += 1
                    return n, sorted(changed), True, skipped_ms
                skipped_ms.append(cp_ns // 1_000_000)
                self._prof_checkpoint_skips += 1
                cp_ns += checkpoint_step_ns

            while self._head is not None and self._head[0] <= target_ns:
                ev = self._head
                self._head = next(self._merged, None)
                if ev[0] > self.roots[ev[3]].end_ns:
                    continue
                self._switch_boot(ev[0])
                self._now = max(self._now, ev[0])
                self._apply(ev)
                n += 1
            self._switch_boot(target_ns)
            self._now = max(self._now, target_ns)
            return n, [], False, skipped_ms
        finally:
            if use_batch and self.venue is not None:
                self.venue.end_replay_batch()
            self._prof_play_until_s += time.perf_counter() - pt0

    def drain(self) -> int:
        return self.play_until(max(self.end_ns, self._head[0] if self._head else 0))

    def _switch_boot(self, ts: int) -> None:
        while self._active + 1 < len(self.roots) and ts > self.roots[self._active].end_ns:
            if self.boot_mode == "stitched":
                cur_end = self.roots[self._active].end_ns
                j = self._active + 1
                while j < len(self.roots) and self.roots[j].end_ns <= cur_end:
                    j += 1
                if j >= len(self.roots):
                    return
                self._change_boot(j, ts, kind="root")
            else:
                self._change_boot(self._active + 1, ts, kind="root")

    def _change_boot(self, new: int, ts: int, *, kind: str = "root") -> None:
        # Flush barrier 1: drain pre-reset fills on the outgoing Venue before handoff/disposal.
        self._flush_venue()
        if self.boot_mode == "stitched":
            old = self._active
            old_state = self._states[old]
            from_boot = self.roots[old].boot_id
            to_boot = self.roots[new].boot_id
            if new == old:
                self._states[new] = _BootState()
            new_state = self._states[new]
            self._active = new
            boot_overlap_ok = kind == "root" and new != old and self.roots[new].start_ns <= self.roots[old].end_ns
            snap_ts = max(self._now, ts)

            open_order_iids: set[Any] = set()
            all_engine_iids: set[Any] = set()
            if self.venue is not None:
                all_engine_iids.update(self.venue.token_engines.keys())
                all_engine_iids.update(self.venue._active_token_engines.keys())
                for acct in self.venue.accounts.values():
                    for po in acct.open_orders():
                        open_order_iids.add(po.iid)
                    all_engine_iids.update(acct.epochs.keys())
                    all_engine_iids.update(acct._book_loaded)
                    all_engine_iids.update(acct._detached_book_state.keys())
            old_ready_iids = {iid for iid in old_state.subscribed if _state_book_ready(old_state, iid)}
            active_old_iids = old_ready_iids | open_order_iids
            stale_iids = all_engine_iids - active_old_iids
            seamless_iids = {iid for iid in active_old_iids if boot_overlap_ok and _state_book_ready(new_state, iid)}
            gapped_iids = active_old_iids - seamless_iids

            for iid in gapped_iids:
                self._wire_epoch[iid] += 1
                self._gapped_iids.add(self.iid_str(iid))

            seamless_keys = {self.iid_str(iid) for iid in seamless_iids}
            for store in (self._depth_frames, self._last_depth_ms, self._trade_frames):
                for key in [k for k in store if k not in seamless_keys]:
                    del store[key]
            self._depth_invalidated &= seamless_keys

            canceled_orders = 0
            if self.venue is not None and hasattr(self.venue, "on_boot_stitch"):
                canceled_orders = self.venue.on_boot_stitch(
                    self,
                    new_state,
                    seamless_iids=seamless_iids,
                    gapped_iids=gapped_iids,
                    stale_iids=stale_iids,
                    snap_ts=snap_ts,
                    boot_overlap_ok=boot_overlap_ok,
                )
            self.boot_gap_canceled_orders += canceled_orders

            is_gapped_handoff = (not boot_overlap_ok) or bool(gapped_iids)
            outcome = "gapped" if is_gapped_handoff else "seamless"
            entry: dict[str, Any] = {
                "kind": kind,
                "root_index": new,
                "at_ns": ts,
                "from": from_boot,
                "to": to_boot,
                "outcome": outcome,
            }
            self.boot_changes.append(entry)
            hkey = _boot_change_key(entry)
            if is_gapped_handoff:
                self.boot_handoff_gapped_keys.append(hkey)
                gap_ms = (
                    max(0, (self.roots[new].start_ns - self.roots[old].end_ns) // 1_000_000)
                    if (kind == "root" and new != old)
                    else 0
                )
                self.tape_gaps.append(
                    {
                        "boot": to_boot,
                        "ts_ns": ts,
                        "cause": "boot_gap",
                        "detail": {
                            "from": from_boot,
                            "to": to_boot,
                            "kind": kind,
                            "gap_ms": gap_ms,
                            "canceled_orders": canceled_orders,
                            "gapped_tokens": len(gapped_iids),
                        },
                    }
                )
            else:
                self.boot_handoff_seamless_keys.append(hkey)
            return

        # Clear all buffered sub-cycle depth frames & timers across boot boundaries.
        self._depth_frames.clear()
        self._depth_invalidated.clear()
        self._last_depth_ms.clear()
        self._trade_frames.clear()
        old = self._active
        self.boot_changes.append(
            {
                "kind": kind,
                "root_index": new,
                "at_ns": ts,
                "from": self.roots[old].boot_id,
                "to": self.roots[new].boot_id,
            }
        )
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
                dt0 = time.perf_counter()
                book.apply_deltas(obj)
                self._prof_apply_deltas_s += time.perf_counter() - dt0
            except Exception as exc:  # noqa: BLE001 - a bad delta must not stop the replay
                msg = f"apply_deltas:{iid}:{type(exc).__name__}: {exc}"[:240]
                self.shard_read_errors.append(msg)
                self.read_errors.append(msg)
                return
            state.book_seq[iid] += 1
            if live:
                self._maybe_sample_depth(iid, book, ts_ns)
                self.venue.on_deltas(obj)
        elif kind == "trade":
            iid = obj.instrument_id
            formatted = _format_trade_tick(obj, ts_ns)
            if formatted is not None:
                state.last_trades[iid] = formatted
                if live and self._capture_trades:
                    key = str(iid)
                    dq = self._trade_frames.get(key)
                    if dq is None:
                        dq = deque(maxlen=self._max_trade_samples)
                        self._trade_frames[key] = dq
                    dq.append({**formatted, "boot_id": self._current_boot_id()})
            if live:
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
                    self._change_boot(idx, m["ts_ns"], kind="restart")
                else:
                    self._states[idx] = _BootState()
            self._seen_boot_start[idx] = True
        elif kind == "subscribe" and iid is not None:
            # Flush barrier 5: drain events and invalidate depth before epoch bump / raw discard.
            if live:
                self._flush_venue()
                self._invalidate_depth(iid, m["ts_ns"])
                self._trade_frames.pop(str(iid), None)
            state.last_trades.pop(iid, None)
            state.subscribed.add(iid)
            state.raw.discard(iid)
            state.epochs[iid] += 1
            if self.boot_mode == "stitched" and idx == self._active:
                self._wire_epoch[iid] += 1
            state.book_seq[iid] += 1
        elif kind == "unsubscribe" and iid is not None:
            if live:
                self._flush_venue()
                self._invalidate_depth(iid, m["ts_ns"])
                self._trade_frames.pop(str(iid), None)
                if hasattr(self.venue, "on_unsubscribe"):
                    self.venue.on_unsubscribe(iid, m["ts_ns"])
            state.last_trades.pop(iid, None)
            state.subscribed.discard(iid)
            state.raw.discard(iid)
            state.epochs[iid] += 1
            if self.boot_mode == "stitched" and idx == self._active:
                self._wire_epoch[iid] += 1
            state.book_seq[iid] += 1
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
                self._trade_frames.pop(str(iid), None)
            state.last_trades.pop(iid, None)
            # NautilusTrader drops its local book on a tick-size change and the
            # next raw snapshot starts it afresh, at the new price precision.
            state.raw.discard(iid)
            state.books[iid] = OrderBook(iid, book_type=BookType.L2_MBP)
            state.book_seq[iid] += 1
            self.book_resets += 1
        elif kind == "gap":
            cause = detail.get("cause")
            if cause == "feed" and iid is not None:
                # Flush barrier 2: drain pre-gap fills before taint_open().
                if live:
                    self._flush_venue()
                    self._invalidate_depth(iid, m["ts_ns"])
                    self._trade_frames.pop(str(iid), None)
                state.last_trades.pop(iid, None)
                state.raw.discard(iid)
                state.epochs[iid] += 1
                if self.boot_mode == "stitched" and idx == self._active:
                    self._wire_epoch[iid] += 1
                state.book_seq[iid] += 1
                if live:
                    self.venue.on_gap([iid])
            elif cause != "record_resumed":
                # The recorder lost data (overflow, failed batch): not a feed gap
                # the live engines saw, so state stays; the report names it.
                self.tape_gaps.append(
                    {"boot": self.roots[idx].boot_id, "ts_ns": m["ts_ns"], "cause": cause, "detail": detail}
                )
