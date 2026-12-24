#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""
Convert the hosted market tape into planner-replay captures (task.1791071223).

  planner-replay-tape.py --tape <root>[,<root>...] --out <dir>

writes one `<eventSlug>.jsonl` per Gamma event, in the capture format
`scripts/quant/planner-replay-lib.ts` parses (`parseCaptureLine`): a `header`
line, then `ws` frames (book, price_change, last_trade_price), `gap`, `game`
and `metadata` lines. Feed them to `scripts/quant/planner-replay.ts --capture`.

A root is one `<env>/<bootId>` directory (it holds `data/` and `tables/`) or a
directory above such roots; local paths and fsspec URLs (`s3://bucket/env`)
both work. For an S3 or R2 URL set POLY_TAPE_S3_ENDPOINT and read-only
POLY_TAPE_S3_READ_KEY_ID and POLY_TAPE_S3_READ_SECRET (else the AWS defaults).

What the tape gives and what this fills in:
  - Book: each token's L2 book is rebuilt from the order-book deltas, file by
    file (the catalog files of one instrument can differ in price precision, so
    nothing is merged). A full `book` is emitted at each snapshot, each
    `raw_book` marker, after a feed gap, and at least every BOOK_WINDOW_MS while
    the book changes; level updates in between are `price_change` frames.
  - Trades: TradeTick, aggressor BUYER -> BUY, SELLER -> SELL; a tick with no
    aggressor is dropped (replay would count it as a BUY).
  - Meta: BinaryOption (tickSize = price_increment, minOrderShares, negRisk,
    feeBps = maker fee). A new line whenever the instrument changes, and a
    heartbeat every META_HEARTBEAT_MS, because the planner treats metadata as
    stale after 10 min.
  - Gaps: a `gap` line at each feed gap, recorder drop, reconnect, unsubscribe
    or release, and between roots (a boot change). The replay clears every book
    of the event at a gap, so every token that is still trustworthy gets a fresh
    `book` at the same instant.
  - Game: the tape records no game facts. APPROXIMATION: they are built from
    Gamma (see `game_spec`) and re-emitted every GAME_HEARTBEAT_MS because the
    planner treats game state as stale after 60 s. Gamma answers are cached in
    `<out>.gamma-cache.json`. The approximation is written into every header
    (`approximations`) and printed to stderr.

Reads only public Gamma. Writes nothing but the capture files and the cache.

Memory (task.1791071242): a root's book and trade series are read from the parquet files when an
event is converted and dropped after it, so the peak is the largest event, not the whole window.
Loading a root reads only the ts_init column of each file (LazySeries). The output rows of one
event are still held until its file is written.

Disk (task.1791071242): with `--max-pending-mb N` the converter is a producer for a replay that
deletes each capture after it runs (`planner-replay.ts --follow --delete-captures`). A capture is
written to `<name>.jsonl.part`, renamed to `<name>.jsonl` when whole, and the converter waits while
the finished captures on disk plus the next one would pass N MiB (a lone capture larger than N still
goes through), so the captures never pile up to the size of the window. It ends by writing
`<out>/.done` so the consumer knows the last capture is in. Unset, it writes every capture at once.
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

# Keep equal to BOOK_WINDOW_MS in planner-replay-lib.ts (a test checks it).
BOOK_WINDOW_MS = 5_000
GAME_HEARTBEAT_MS = 20_000  # production polls Gamma every 10 s; planner stale after 60 s
META_HEARTBEAT_MS = 120_000  # production polls CLOB every 30 s; planner stale after 10 min
GAP_MERGE_NS = 1_000_000_000
GAMMA_URL = "https://gamma-api.polymarket.com/markets"
SCALE = 1e16  # NautilusTrader high-precision fixed point: 16 decimals in 128 bits
F_LAST = 128
ADD, UPDATE, DELETE, CLEAR = 1, 2, 3, 4
SIDE_BUY, SIDE_SELL = 1, 2
AGG_BUYER, AGG_SELLER = 1, 2

# Replay sorts events by (t, kind); this keeps the same order for ties in the file.
ORDER = {"gap": 0, "game": 1, "meta": 1, "book": 2, "trade": 3, "change": 4}


def warn(msg: str) -> None:
    print(f"planner-replay-tape: {msg}", file=sys.stderr)


# ─── fixed point and time ────────────────────────────────────────────────────


def decode128(col: Any) -> np.ndarray:
    """A fixed_size_binary[16] column of NautilusTrader raw values -> float64."""
    arr = col.combine_chunks() if isinstance(col, pa.ChunkedArray) else col
    if len(arr) == 0:
        return np.zeros(0, dtype=np.float64)
    words = np.frombuffer(arr.buffers()[1], dtype="<u8").reshape(-1, 2)[arr.offset : arr.offset + len(arr)]
    lo = words[:, 0].astype(np.float64)
    hi = words[:, 1].view(np.int64).astype(np.float64)
    return (hi * 18446744073709551616.0 + lo) / SCALE


def parse_ms(value: Any) -> Optional[int]:
    """Gamma and CLOB timestamps ("2026-12-22 00:00:00+00", "...T...Z") -> epoch ms."""
    if value is None or value == "":
        return None
    s = str(value).strip().replace(" ", "T", 1)
    if re.search(r"[+-]\d\d$", s):
        s += ":00"
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return int(d.timestamp() * 1000)


def iso(ms: Optional[int]) -> Optional[str]:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def split_iid(iid: str) -> tuple[str, str]:
    """`<conditionId>-<tokenId>.POLYMARKET` -> (conditionId, tokenId)."""
    cond, _, rest = iid.partition("-")
    return cond, rest.rsplit(".", 1)[0]


# ─── reading the catalog ─────────────────────────────────────────────────────


def fs_for(url: str) -> tuple[Any, str]:
    import fsspec

    if "://" not in url:
        return fsspec.filesystem("file"), os.path.abspath(url)
    opts: dict[str, Any] = {}
    env = os.environ
    if env.get("POLY_TAPE_S3_ENDPOINT"):
        opts["client_kwargs"] = {"endpoint_url": env["POLY_TAPE_S3_ENDPOINT"]}
    if env.get("POLY_TAPE_S3_READ_KEY_ID") and env.get("POLY_TAPE_S3_READ_SECRET"):
        opts["key"] = env["POLY_TAPE_S3_READ_KEY_ID"]
        opts["secret"] = env["POLY_TAPE_S3_READ_SECRET"]
    fs, path = fsspec.core.url_to_fs(url, **opts)
    return fs, path


def find_roots(spec: str) -> list[tuple[Any, str]]:
    """Each comma-separated entry is a root, or holds roots one or two levels down."""
    out: list[tuple[Any, str]] = []
    for url in [u.strip() for u in spec.split(",") if u.strip()]:
        fs, path = fs_for(url)
        path = path.rstrip("/")
        if fs.isdir(f"{path}/data"):
            out.append((fs, path))
            continue
        found = sorted({p.rsplit("/data", 1)[0] for p in fs.glob(f"{path}/*/data") + fs.glob(f"{path}/*/*/data")})
        if not found:
            raise SystemExit(f"no tape root (a directory with data/) under {url}")
        out.extend((fs, p) for p in found)
    return out


def read_table(fs: Any, path: str, columns: Optional[list[str]] = None) -> pa.Table:
    return pq.read_table(path, columns=columns, filesystem=fs)


class Series:
    """One token's rows from a root, concatenated in file order (a file's name is its start time)."""

    def __init__(self) -> None:
        self.parts: list[dict[str, np.ndarray]] = []

    def add(self, part: dict[str, np.ndarray]) -> None:
        self.parts.append(part)

    def cat(self) -> dict[str, np.ndarray]:
        if not self.parts:
            return {}
        out = {k: np.concatenate([p[k] for p in self.parts]) for k in self.parts[0]}
        order = np.argsort(out["ts"], kind="stable")
        return {k: v[order] for k, v in out.items()}


def delta_part(t: pa.Table) -> dict[str, np.ndarray]:
    return {
        "ts": t.column("ts_init").to_numpy().astype(np.int64),
        "action": t.column("action").to_numpy(),
        "side": t.column("side").to_numpy(),
        "flags": t.column("flags").to_numpy(),
        "price": decode128(t.column("price")),
        "size": decode128(t.column("size")),
    }


def trade_part(t: pa.Table) -> dict[str, np.ndarray]:
    return {
        "ts": t.column("ts_init").to_numpy().astype(np.int64),
        "agg": t.column("aggressor_side").to_numpy(),
        "price": decode128(t.column("price")),
        "size": decode128(t.column("size")),
    }


def read_ts(fs: Any, files: list[str]) -> np.ndarray:
    """Only the ts_init column of these files: the cheap pass that finds a series' bounds."""
    parts = [read_table(fs, f, ["ts_init"]).column("ts_init").to_numpy().astype(np.int64) for f in files]
    return np.concatenate(parts) if parts else np.empty(0, dtype=np.int64)


class LazySeries(Mapping):  # type: ignore[type-arg]
    """token -> that token's rows (the dict `Series.cat` returns), read from its parquet files on each access.

    Nothing but the row count and the first and last ts_init of each token is held, so loading a root
    costs one column read, and the arrays of an event's tokens are freed once the event is converted.
    Peak memory is then the largest event, not the whole tape. Keys are every token with a file, as
    when every series was read up front.
    """

    def __init__(self, fs: Any, files_by_token: dict[str, list[str]], part: Callable[[pa.Table], dict[str, np.ndarray]]) -> None:
        self.fs = fs
        self.files = files_by_token
        self.part = part
        self.bounds: dict[str, tuple[int, int, int]] = {}  # token -> (rows, first ts, last ts)
        for tok, files in files_by_token.items():
            ts = read_ts(fs, files)
            self.bounds[tok] = (len(ts), int(ts.min()), int(ts.max())) if len(ts) else (0, 0, 0)

    def ts(self, tok: str) -> np.ndarray:
        return read_ts(self.fs, self.files[tok])

    def __getitem__(self, tok: str) -> dict[str, np.ndarray]:
        files = self.files[tok]  # KeyError for a token with no file
        s = Series()
        for f in files:  # file by file: a file's own price_precision never meets another's
            s.add(self.part(read_table(self.fs, f)))
        return s.cat()

    def __contains__(self, tok: object) -> bool:  # the Mapping default would read the arrays
        return tok in self.files

    def __iter__(self) -> Any:
        return iter(self.files)

    def __len__(self) -> int:
        return len(self.files)


class ClippedSeries(Mapping):  # type: ignore[type-arg]
    """A LazySeries cut to [lo, hi): the keys and arrays that cutting every series up front gave.

    A token whose rows all lie inside the window is returned as is, one with none is absent, and an
    empty one stays (as before). Only a token that straddles an edge reads its ts_init to decide.
    """

    def __init__(self, base: LazySeries, lo: int, hi: int) -> None:
        self.base = base
        self.lo = lo
        self.hi = hi
        self._straddle: dict[str, bool] = {}

    def _kept(self, tok: str) -> bool:
        n, first, last = self.base.bounds[tok]
        if n == 0 or (self.lo <= first and last < self.hi):
            return True
        if last < self.lo or first >= self.hi:
            return False
        if tok not in self._straddle:
            ts = self.base.ts(tok)
            self._straddle[tok] = bool(((ts >= self.lo) & (ts < self.hi)).any())
        return self._straddle[tok]

    def __getitem__(self, tok: str) -> dict[str, np.ndarray]:
        if tok not in self.base.bounds or not self._kept(tok):
            raise KeyError(tok)
        d = self.base[tok]
        if self.base.bounds[tok][0] == 0:
            return d
        m = (d["ts"] >= self.lo) & (d["ts"] < self.hi)
        return d if m.all() else {k: v[m] for k, v in d.items()}

    def __contains__(self, tok: object) -> bool:  # the Mapping default would read the arrays
        return tok in self.base.bounds and self._kept(str(tok))

    def __iter__(self) -> Any:
        return (tok for tok in self.base if self._kept(tok))

    def __len__(self) -> int:
        return sum(1 for _ in self)


class Root:
    def __init__(self, fs: Any, path: str) -> None:
        self.fs = fs
        self.path = path
        self.name = path.rsplit("/", 1)[-1]
        self.deltas: Mapping[str, dict[str, np.ndarray]] = {}  # type: ignore[type-arg]
        self.trades: Mapping[str, dict[str, np.ndarray]] = {}  # type: ignore[type-arg]
        self.options: list[dict[str, Any]] = []  # BinaryOption rows, every update
        self.markers: list[dict[str, Any]] = []
        self.first_ns = 0
        self.last_ns = 0
        self.end_ns = 0  # the boot_end marker, else the last recorded data
        self.marker_source = "none"

    def files(self, cls: str) -> dict[str, list[str]]:
        by: dict[str, list[str]] = defaultdict(list)
        for p in self.fs.glob(f"{self.path}/data/{cls}/*/*.parquet"):
            by[p.rsplit("/", 2)[-2]].append(p)
        return {k: sorted(v, key=lambda p: p.rsplit("/", 1)[-1]) for k, v in by.items()}

    def load(self) -> None:
        # The book and trade series are not read here: only their bounds are (see LazySeries).
        # A token named by two instrument ids keeps the later one, as when each was assigned in turn.
        delta_files: dict[str, list[str]] = {}
        for iid, files in self.files("order_book_deltas").items():
            delta_files[split_iid(iid)[1]] = files
        trade_files: dict[str, list[str]] = {}
        for iid, files in self.files("trade_tick").items():
            trade_files[split_iid(iid)[1]] = files
        self.deltas = LazySeries(self.fs, delta_files, delta_part)
        self.trades = LazySeries(self.fs, trade_files, trade_part)
        for _iid, files in self.files("binary_option").items():
            for f in files:
                for r in read_table(self.fs, f).to_pylist():
                    try:
                        info = json.loads(r["info"]) if r.get("info") else {}
                    except (TypeError, ValueError):
                        info = {}
                    cond, token = split_iid(r["id"])
                    self.options.append(
                        {
                            "ts": int(r["ts_init"]),
                            "cond": cond,
                            "token": token,
                            "outcome": r.get("outcome"),
                            "tick": float(r["price_increment"]),
                            "maker_fee": float(r.get("maker_fee") or 0),
                            "info": info,
                        }
                    )
        self.options.sort(key=lambda o: o["ts"])
        self.markers = self._load_markers()
        bounds = [b for series in (self.deltas, self.trades) for b in series.bounds.values() if b[0]]  # type: ignore[attr-defined]
        stamps = [b[1] for b in bounds]
        ends = [b[2] for b in bounds]
        self.first_ns = min(stamps, default=0)
        self.last_ns = max(ends, default=0)
        boot_ends = [m["ts"] for m in self.markers if m["kind"] == "boot_end"]
        self.end_ns = max(boot_ends) if boot_ends else self.last_ns

    def _load_markers(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        files = sorted(self.fs.glob(f"{self.path}/tables/feed_markers/*.parquet"))
        if files:
            self.marker_source = "tables/feed_markers"
            for f in files:
                for r in read_table(self.fs, f).to_pylist():
                    d = json.loads(r["detail"]) if r.get("detail") else {}
                    iids = [r["instrument_id"]] if r.get("instrument_id") else list(d.get("instruments") or [])
                    tokens = [split_iid(i)[1] for i in iids] or [str(t) for t in d.get("tokens") or []]
                    if r.get("token_id") and not tokens:
                        tokens = [r["token_id"]]
                    out.append(
                        {
                            "ts": int(r["ts_ns"]),
                            "kind": r["kind"],
                            "tokens": tokens,
                            "cond": r.get("condition_id") or d.get("condition_id"),
                            "cause": d.get("cause"),
                            "from_ns": int(d.get("from_ns") or 0),
                            "to_ns": int(d.get("to_ns") or 0),
                        }
                    )
        elif self.fs.exists(f"{self.path}/markers.jsonl"):  # the 2026-12-21 prototype
            self.marker_source = "markers.jsonl"
            with self.fs.open(f"{self.path}/markers.jsonl", "r") as fh:
                for line in fh:
                    r = json.loads(line)
                    iids = list(r.get("iids") or ([r["iid"]] if r.get("iid") else []))
                    out.append(
                        {
                            "ts": int(r["ts"]),
                            "kind": r["kind"],
                            "tokens": [split_iid(i)[1] for i in iids],
                            "cond": r.get("condition"),
                            "cause": r.get("cause"),
                            "from_ns": int(r.get("from_ns") or 0),
                            "to_ns": int(r.get("to_ns") or 0),
                        }
                    )
        out.sort(key=lambda m: m["ts"])
        return out


# ─── Gamma ───────────────────────────────────────────────────────────────────

GAMMA_KEEP = (
    "conditionId",
    "slug",
    "outcomes",
    "clobTokenIds",
    "gameStartTime",
    "startDate",
    "endDate",
    "closed",
    "closedTime",
    "umaEndDate",
    "outcomePrices",
)


# Gamma /markets hides closed markets unless closed=true is sent, and with closed=true
# it matches condition_ids reliably only when a limit is set (read 2026-12-22: six closed
# sports markets, 0 of 6 found by default, 6 of 6 with closed=true&limit=5). A replay reads
# games that have ended, so a market not found open is looked up again as closed.
GAMMA_QUERIES = ({}, {"closed": "true", "limit": "5"})


def _fetch_gamma(cond: str) -> Optional[dict[str, Any]]:
    last: Optional[Exception] = None
    for extra in GAMMA_QUERIES:
        url = f"{GAMMA_URL}?{urllib.parse.urlencode({'condition_ids': cond, **extra})}"
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "planner-replay-tape/1", "Accept": "application/json"})
                with urllib.request.urlopen(req, timeout=20) as resp:
                    rows = json.load(resp)
                last = None
                break
            except Exception as exc:  # noqa: BLE001 - reported, then the tape fallback runs
                last = exc
                time.sleep(0.5 * (attempt + 1))
        if last is not None:
            raise RuntimeError(f"{type(last).__name__}: {last}")
        for m in rows:
            if str(m.get("conditionId", "")).lower() == cond.lower():
                keep = {k: m.get(k) for k in GAMMA_KEEP}
                keep["events"] = [
                    {k: e.get(k) for k in ("slug", "startTime", "endDate", "closed", "ended", "live", "period")}
                    for e in (m.get("events") or [])
                ]
                return keep
    return None


def load_gamma(conds: list[str], cache_path: Path, *, offline: bool, refresh: bool) -> dict[str, Optional[dict[str, Any]]]:
    cache: dict[str, Any] = {}
    if cache_path.exists() and not refresh:
        cache = json.loads(cache_path.read_text())
    out: dict[str, Optional[dict[str, Any]]] = {}
    todo = [c for c in conds if c not in cache]
    if todo and not offline:

        def one(c: str) -> tuple[str, Any]:
            try:
                return c, {"fetchedAtMs": int(time.time() * 1000), "market": _fetch_gamma(c)}
            except RuntimeError as exc:
                warn(f"Gamma read failed for {c[:12]}: {exc}; that market falls back to tape facts")
                return c, None

        with ThreadPoolExecutor(max_workers=4) as pool:
            for c, v in pool.map(one, todo):
                if v is not None:
                    cache[c] = v  # a market Gamma does not know is cached as null; a failed read is not
        cache_path.write_text(json.dumps(cache, indent=1, sort_keys=True))
    for c in conds:
        out[c] = (cache.get(c) or {}).get("market") if c in cache else None
    return out


# ─── markets, events, game and meta facts ────────────────────────────────────


def parse_list(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x) for x in raw]
    try:
        v = json.loads(raw) if isinstance(raw, str) else []
        return [str(x) for x in v]
    except ValueError:
        return []


def fallback_event_slug(market_slug: str) -> str:
    """A sports market slug is `<league>-<teams>-<date>[-<line>]`; the event ends at the date."""
    m = re.match(r"^(.*?\d{4}-\d{2}-\d{2})(?:-.+)?$", market_slug)
    return m.group(1) if m else market_slug


def build_markets(
    roots: list[Root], gamma: dict[str, Optional[dict[str, Any]]]
) -> dict[str, dict[str, Any]]:
    """conditionId -> market facts: tokens and outcomes in Gamma's order, event slug, game spec."""
    seen_tokens: dict[str, set[str]] = defaultdict(set)
    info_of: dict[str, dict[str, Any]] = {}
    for r in roots:
        for o in r.options:
            seen_tokens[o["cond"]].add(o["token"])
            info_of[o["cond"]] = o["info"]
        for tok in {*r.deltas, *r.trades}:
            for o in r.options:
                if o["token"] == tok:
                    seen_tokens[o["cond"]].add(tok)
                    break
    markets: dict[str, dict[str, Any]] = {}
    for cond, info in info_of.items():
        g = gamma.get(cond)
        tape_tokens = info.get("tokens") or []
        tokens = [str(t["token_id"]) for t in tape_tokens]
        outcomes = [str(t.get("outcome", "")) for t in tape_tokens]
        slug = str(info.get("market_slug") or "")
        source = "tape"
        if g:
            gt, go = parse_list(g.get("clobTokenIds")), parse_list(g.get("outcomes"))
            if len(gt) == 2 and len(go) == 2 and (not seen_tokens[cond] or seen_tokens[cond] <= set(gt)):
                tokens, outcomes, slug, source = gt, go, str(g.get("slug") or slug), "gamma"
            else:
                warn(f"Gamma tokens for {cond[:12]} do not match the tape; using the tape's")
                g = None
        if len(tokens) != 2:
            ids = sorted(seen_tokens[cond])
            if len(ids) != 2:
                warn(f"market {cond[:12]} has no usable token pair; skipped")
                continue
            tokens, outcomes = ids, ["", ""]
        events = (g or {}).get("events") or []
        event_slug = str(events[0].get("slug")) if events and events[0].get("slug") else fallback_event_slug(slug or cond)
        markets[cond] = {
            "conditionId": cond,
            "slug": slug,
            "tokenIds": tokens,
            "outcomes": outcomes,
            "eventSlug": event_slug,
            "source": source,
            "game": game_spec(g, info, events[0] if events else None),
        }
    return markets


def game_spec(g: Optional[dict[str, Any]], info: dict[str, Any], event: Optional[dict[str, Any]]) -> dict[str, Any]:
    """The APPROXIMATION behind every `game` line.

    start: Gamma gameStartTime, else the tape's game_start_time, else Gamma's
           event startTime, else Gamma's market startDate (a creation date for
           most non-sports markets, so those read as live from the tape start).
    end:   Gamma closedTime, else umaEndDate when the market is closed. Before
           it `ended` is false; from it `ended` is true, `closed` is Gamma's
           closed flag and `outcomePrices` are Gamma's. A market open when the
           answer was cached never ends in the capture.
    period is always null, and no score is known.
    """
    start, start_src = None, "none"
    candidates = [
        ("gamma.gameStartTime", (g or {}).get("gameStartTime")),
        ("tape.game_start_time", info.get("game_start_time")),
        ("gamma.event.startTime", (event or {}).get("startTime")),
        ("gamma.startDate", (g or {}).get("startDate")),
    ]
    for name, raw in candidates:
        ms = parse_ms(raw)
        if ms is not None:
            start, start_src = ms, name
            break
    closed = bool((g or {}).get("closed"))
    end = parse_ms((g or {}).get("closedTime"))
    if end is None and closed:
        end = parse_ms((g or {}).get("umaEndDate"))
    prices = None
    if g and closed:
        try:
            prices = [float(x) for x in parse_list(g.get("outcomePrices"))] or None
        except ValueError:
            prices = None
    return {
        "start": start,
        "startSource": start_src,
        "end": end,
        "closed": closed,
        "prices": prices,
        "known": g is not None,
    }


def game_line(t: int, cond: str, g: dict[str, Any]) -> str:
    ended = g["end"] is not None and t >= g["end"]
    live = g["start"] is not None and t >= g["start"] and not ended
    closed = bool(ended and g["closed"])
    body = {
        "events": {
            "startTime": iso(g["start"]),
            "ended": ended if (g["known"] or ended) else None,
            "live": live,
            "period": None,
        },
        "gameStartTime": iso(g["start"]),
        "closed": closed,
        "outcomePrices": json.dumps(g["prices"]) if closed and g["prices"] else None,
    }
    return json.dumps({"kind": "game", "key": cond, "recvMs": t, "body": [body]}, separators=(",", ":"))


def meta_values(opt: dict[str, Any]) -> tuple[float, float, bool, bool, int]:
    info = opt["info"]
    return (
        opt["tick"],
        float(info.get("minimum_order_size", 5)),
        bool(info.get("neg_risk", False)),
        info.get("accepting_orders") is not False,
        round(opt["maker_fee"] * 10_000),
    )


def meta_line(t: int, cond: str, v: tuple[float, float, bool, bool, int]) -> str:
    body = {
        "minimum_tick_size": v[0],
        "minimum_order_size": v[1],
        "neg_risk": v[2],
        "accepting_orders": v[3],
        "maker_base_fee": v[4],
    }
    return json.dumps({"kind": "metadata", "key": cond, "recvMs": t, "body": body}, separators=(",", ":"))


# ─── one event, one root ─────────────────────────────────────────────────────


class Out:
    """The lines of one capture, sortable by (t, kind order, arrival)."""

    def __init__(self) -> None:
        self.rows: list[tuple[int, int, int, str]] = []

    def add(self, t: int, kind: str, line: str) -> None:
        self.rows.append((t, ORDER[kind], len(self.rows), line))


def levels(book: dict[float, float]) -> list[dict[str, float]]:
    return [{"price": round(p, 3), "size": round(s, 6)} for p, s in sorted(book.items())]


def ws_line(t: int, frame: Any) -> str:
    return json.dumps({"kind": "ws", "recvMs": t, "frame": frame}, separators=(",", ":"))


class TokenBook:
    __slots__ = ("bids", "asks", "seen", "trusted", "pending", "last_book")

    def __init__(self) -> None:
        self.bids: dict[float, float] = {}
        self.asks: dict[float, float] = {}
        self.seen = False  # a full book has been emitted since the last clear
        self.trusted = True  # false after recorder data loss, until a CLEAR snapshot
        self.pending = False  # a fresh `book` is owed at the next batch end
        self.last_book = -(10**18)


def run_token(token: str, d: dict[str, np.ndarray], controls: list[tuple[int, str]], out: Out, stats: dict[str, int]) -> None:
    st = TokenBook()
    batch: list[tuple[str, float, float]] = []
    batch_clear = False
    batch_ns = 0
    batch_t = 0

    def emit_book(t: int) -> None:
        frame = {
            "event_type": "book",
            "asset_id": token,
            "timestamp": t,
            "bids": levels(st.bids),
            "asks": levels(st.asks),
        }
        out.add(t, "book", ws_line(t, frame))
        st.seen, st.pending, st.last_book = True, False, t
        stats["books"] += 1

    def flush() -> None:
        nonlocal batch, batch_clear
        if not batch and not batch_clear:
            return
        t = batch_t
        if not st.trusted:
            stats["untrusted_batches"] += 1
        elif batch_clear or not st.seen or st.pending or t - st.last_book >= BOOK_WINDOW_MS:
            emit_book(t)
        else:
            frame = {
                "event_type": "price_change",
                "timestamp": t,
                "price_changes": [
                    {"asset_id": token, "side": s, "price": round(p, 3), "size": round(z, 6)} for s, p, z in batch
                ],
            }
            out.add(t, "change", ws_line(t, frame))
            stats["changes"] += len(batch)
        batch, batch_clear = [], False

    def control(ts_ns: int, kind: str) -> None:
        flush()
        t = ts_ns // 1_000_000
        if kind == "raw_book":
            if st.seen and st.trusted:
                emit_book(t)
        elif kind == "other_gap":
            if st.seen and st.trusted and not st.pending:
                emit_book(t)
        elif kind == "feed_gap":
            st.pending = True
        elif kind == "lost":
            st.trusted, st.pending = False, False
            stats["lost"] += 1
        elif kind in ("book_reset", "left"):
            st.bids.clear()
            st.asks.clear()
            st.seen, st.pending, st.trusted = False, False, True

    ts = d["ts"].tolist() if d else []
    action, side, flags = (d["action"].tolist(), d["side"].tolist(), d["flags"].tolist()) if d else ([], [], [])
    price, size = (d["price"].tolist(), d["size"].tolist()) if d else ([], [])
    j = 0
    for i, ns in enumerate(ts):
        while j < len(controls) and controls[j][0] < ns:
            control(*controls[j])
            j += 1
        if batch_ns and ns != batch_ns:
            flush()
        batch_ns, batch_t = ns, ns // 1_000_000
        a = action[i]
        if a == CLEAR:
            st.bids.clear()
            st.asks.clear()
            st.trusted = True
            batch_clear = True
        elif a in (ADD, UPDATE, DELETE) and side[i] in (SIDE_BUY, SIDE_SELL):
            book = st.bids if side[i] == SIDE_BUY else st.asks
            p = round(price[i], 6)
            z = size[i] if a != DELETE else 0.0
            if z > 1e-9:
                book[p] = z
            else:
                book.pop(p, None)
                z = 0.0
            batch.append(("BUY" if side[i] == SIDE_BUY else "SELL", p, z))
        stats["deltas"] += 1
        if flags[i] & F_LAST:
            flush()
            batch_ns = 0
    flush()
    while j < len(controls):
        control(*controls[j])
        j += 1


def clip(root: Root, lo: int, hi: int) -> Root:
    """The root as the live process served it inside [lo, hi): data and markers outside are dropped.

    A rolling deploy overlaps two roots; each is active from its first data until the next root's
    first data, or until its own boot_end. This differs from `CatalogFeed`, which stays on the earlier boot until its boot_end or last data; the converter hands over at the next root's first data so no frame is emitted twice. A root that needs
    no clipping is returned as is, so nothing is copied for the common single-boot tape.
    """
    if lo <= 0 and hi > root.last_ns and hi > root.end_ns:
        return root
    c = copy.copy(root)
    # Cut on demand (see ClippedSeries): no second copy of the tape is held.
    c.deltas, c.trades = ClippedSeries(root.deltas, lo, hi), ClippedSeries(root.trades, lo, hi)  # type: ignore[arg-type]
    c.markers = [m for m in root.markers if lo <= m["ts"] < hi]
    return c


def event_gaps(root: Root, tokens: set[str], conds: set[str]) -> list[dict[str, Any]]:
    """Merge this event's gap-like markers into gap entries (one per instant)."""
    entries: list[dict[str, Any]] = []

    def add(ts: int, to: int, *, feed: set[str] = frozenset(), lost: set[str] = frozenset(), left: set[str] = frozenset()) -> None:  # type: ignore[assignment]
        if entries and ts - entries[-1]["ts"] <= GAP_MERGE_NS:
            e = entries[-1]
            e["to"] = max(e["to"], to)
            e["feed"] |= set(feed)
            e["lost"] |= set(lost)
            e["left"] |= set(left)
        else:
            entries.append({"ts": ts, "to": max(to, ts), "feed": set(feed), "lost": set(lost), "left": set(left)})

    for m in root.markers:
        mine = set(m["tokens"]) & tokens
        k = m["kind"]
        if k == "gap" and mine:
            ts = m["from_ns"] or m["ts"]
            if (m["cause"] or "feed") == "feed":
                add(ts, m["to_ns"] or ts, feed=mine)
            else:
                add(ts, m["to_ns"] or ts, lost=mine)
        elif k == "reconnect":
            add(m["ts"], m["ts"])
        elif k == "unsubscribe" and mine:
            add(m["ts"], m["ts"], left=mine)
        elif k == "record_release" and m["cond"] in conds:
            add(m["ts"], m["ts"], left=set(tokens))
    entries.sort(key=lambda e: e["ts"])
    return entries


def convert_event_root(
    root: Root, markets: list[dict[str, Any]], out: Out, stats: dict[str, int]
) -> Optional[tuple[int, int]]:
    """Emit one root's frames for one event; returns the (first, last) ms of what was emitted."""
    tokens = {t for m in markets for t in m["tokenIds"]}
    conds = {m["conditionId"] for m in markets}
    start = len(out.rows)
    gaps = event_gaps(root, tokens, conds)
    raw: dict[str, list[int]] = defaultdict(list)
    controls: dict[str, list[tuple[int, str]]] = defaultdict(list)
    for m in root.markers:
        if m["kind"] in ("raw_book", "book_reset"):
            for tok in set(m["tokens"]) & tokens:
                controls[tok].append((m["ts"], m["kind"]))
                if m["kind"] == "raw_book":
                    raw[tok].append(m["ts"])
    for g in gaps:
        if g["feed"]:  # the gap ends when the first of its tokens gets a fresh raw book
            ends = [next((r for r in raw[t] if r >= g["ts"]), g["ts"]) for t in g["feed"]]
            g["to"] = max(g["to"], *ends)
        for tok in tokens:
            kind = "feed_gap" if tok in g["feed"] else "lost" if tok in g["lost"] else "left" if tok in g["left"] else "other_gap"
            controls[tok].append((g["ts"], kind))
        out.add(g["ts"] // 1_000_000, "gap", json.dumps({"kind": "gap", "fromMs": g["ts"] // 1_000_000, "toMs": g["to"] // 1_000_000}))
        stats["gaps"] += 1
    for tok in tokens:
        run_token(tok, root.deltas.get(tok, {}), sorted(controls[tok], key=lambda c: c[0]), out, stats)
        tr = root.trades.get(tok)
        if tr:
            for ns, agg, p, z in zip(tr["ts"].tolist(), tr["agg"].tolist(), tr["price"].tolist(), tr["size"].tolist()):
                if agg not in (AGG_BUYER, AGG_SELLER) or z <= 0:
                    stats["trades_dropped"] += 1
                    continue
                t = ns // 1_000_000
                frame = {
                    "event_type": "last_trade_price",
                    "asset_id": tok,
                    "timestamp": t,
                    "price": round(p, 3),
                    "size": round(z, 6),
                    "side": "BUY" if agg == AGG_BUYER else "SELL",
                }
                out.add(t, "trade", ws_line(t, frame))
                stats["trades"] += 1
    emitted = out.rows[start:]
    if not emitted:
        return None
    return min(r[0] for r in emitted), max(r[0] for r in emitted)


def add_facts(
    out: Out, markets: list[dict[str, Any]], spans: list[tuple[int, int]], options: dict[str, list[dict[str, Any]]], stats: dict[str, int]
) -> None:
    """Game and meta lines: at each span start, at each change, and on a heartbeat."""
    for m in markets:
        cond, g = m["conditionId"], m["game"]
        rows = options.get(cond, [])
        for lo, hi in spans:
            times = set(range(lo, hi + 1, GAME_HEARTBEAT_MS)) | {lo, hi}
            times |= {x for x in (g["start"], g["end"]) if x is not None and lo <= x <= hi}
            for t in sorted(times):
                out.add(t, "game", game_line(t, cond, g))
                stats["game_lines"] += 1
            if not rows:
                continue
            emitted: Optional[tuple[float, float, bool, bool, int]] = None
            mtimes = set(range(lo, hi + 1, META_HEARTBEAT_MS)) | {lo}
            mtimes |= {r["ts"] // 1_000_000 for r in rows if lo < r["ts"] // 1_000_000 <= hi}
            for t in sorted(mtimes):
                cur = next((r for r in reversed(rows) if r["ts"] // 1_000_000 <= t), rows[0])
                v = meta_values(cur)
                heartbeat = (t - lo) % META_HEARTBEAT_MS == 0
                if v != emitted or heartbeat:
                    out.add(t, "meta", meta_line(t, cond, v))
                    stats["meta_lines"] += 1
                    emitted = v


DONE_FILE = ".done"
PENDING_POLL_S = 0.25
PENDING_WAIT_MAX_S = 30 * 60


def pending_bytes(out_dir: Path) -> int:
    """Bytes of finished captures still in `out_dir` (a `.part` file is not finished)."""
    total = 0
    for f in out_dir.glob("*.jsonl"):
        try:
            total += f.stat().st_size
        except FileNotFoundError:  # the replay deleted it between the listing and the stat
            pass
    return total


def wait_for_room(
    out_dir: Path,
    size: int,
    limit: int,
    *,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    max_wait_s: float = PENDING_WAIT_MAX_S,
) -> int:
    """Block until `size` more bytes fit under `limit`; returns the pending bytes it saw.

    A lone capture bigger than `limit` goes through when nothing else is pending. A consumer that
    stops deleting makes this give up after `max_wait_s` instead of hanging the run.
    """
    if limit <= 0:
        return 0
    started = clock()
    while True:
        pending = pending_bytes(out_dir)
        if pending == 0 or pending + size <= limit:
            return pending
        if clock() - started > max_wait_s:
            raise SystemExit(f"the replay deleted no capture for {max_wait_s:.0f} s; {pending:,} bytes still pending")
        sleep(PENDING_POLL_S)


def safe_name(slug: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", slug)[:150] or "event"


def convert(
    tape: str, out_dir: Path, *, offline: bool, refresh: bool, gamma_cache: Optional[Path], max_pending_bytes: int = 0
) -> dict[str, Any]:
    roots = [Root(fs, p) for fs, p in find_roots(tape)]
    for r in roots:
        r.load()
    roots = [r for r in roots if r.first_ns]
    roots.sort(key=lambda r: r.first_ns)
    if not roots:
        raise SystemExit("the tape holds no order-book or trade data")
    for r in roots:
        if r.marker_source == "none":
            warn(f"root {r.name} has no feed markers: no gaps, raw_book or release are known; books are rebuilt from deltas only")
    # Active windows: first root from the start; each later root from its first data. A root ends at
    # the next root's first data or its own boot_end, whichever is first.
    windows = [
        clip(r, 0 if i == 0 else r.first_ns, min(roots[i + 1].first_ns if i + 1 < len(roots) else 1 << 62, r.end_ns + 1))
        for i, r in enumerate(roots)
    ]
    conds = sorted({o["cond"] for r in roots for o in r.options})
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_path = gamma_cache or out_dir.with_name(out_dir.name + ".gamma-cache.json")
    gamma = load_gamma(conds, cache_path, offline=offline, refresh=refresh)
    markets = build_markets(roots, gamma)
    options: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in roots:
        for o in r.options:
            options[o["cond"]].append(o)
    by_event: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for m in markets.values():
        by_event[m["eventSlug"]].append(m)

    approx = [
        "game facts are APPROXIMATED from Gamma, not recorded: period is null; live = t >= start and not ended",
        "start = gameStartTime, else tape game_start_time, else event startTime, else startDate; ended/closed at closedTime or umaEndDate (read at conversion, cached)",
        f"game facts re-emitted every {GAME_HEARTBEAT_MS} ms, metadata every {META_HEARTBEAT_MS} ms (the planner's staleness windows)",
        "a market Gamma does not know uses the tape's game_start_time and never ends",
    ]
    warn("; ".join(approx[:2]))
    report: dict[str, Any] = {
        "events": {},
        "gammaMissing": sorted(c for c, m in markets.items() if m["source"] != "gamma"),
        "peakPendingBytes": 0,
    }
    for slug, ms in sorted(by_event.items()):
        out = Out()
        stats: dict[str, int] = defaultdict(int)
        tokens = {t for m in ms for t in m["tokenIds"]}
        spans: list[tuple[int, int]] = []
        prev_last: Optional[int] = None
        used: list[dict[str, Any]] = []
        for r in windows:
            span = convert_event_root(r, ms, out, stats) if tokens & {*r.deltas, *r.trades} else None
            if span is None:
                continue
            if prev_last is not None:  # a boot change: books and orders do not survive it
                out.add(prev_last, "gap", json.dumps({"kind": "gap", "fromMs": prev_last, "toMs": max(span[0], prev_last)}))
                stats["gaps"] += 1
            prev_last = max(span[1], prev_last or 0)
            spans.append(span)
        if not spans:
            continue
        for m in ms:
            if tokens & {t for r in roots for t in (*r.deltas, *r.trades)} and any(
                t in r.deltas or t in r.trades for r in roots for t in m["tokenIds"]
            ):
                used.append(m)
        add_facts(out, used, spans, options, stats)
        out.rows.sort(key=lambda r: r[:3])
        started = out.rows[0][0]
        header = {
            "kind": "header",
            "startedAtMs": started,
            "event": {"slug": slug},
            "eventSlug": slug,
            "markets": [
                {"conditionId": m["conditionId"], "slug": m["slug"], "tokenIds": m["tokenIds"], "outcomes": m["outcomes"]}
                for m in used
            ],
            "source": "poly-market-tape",
            "tape": [r.path for r in roots],
            "approximations": approx,
            "marketSources": {m["conditionId"]: {"facts": m["source"], "startSource": m["game"]["startSource"]} for m in used},
        }
        path = out_dir / f"{safe_name(slug)}.jsonl"
        head_line = json.dumps(header, separators=(",", ":")) + "\n"
        size = len(head_line) + sum(len(row[3]) + 1 for row in out.rows)  # ASCII JSON: one byte a character
        pending = wait_for_room(out_dir, size, max_pending_bytes)
        report["peakPendingBytes"] = max(report["peakPendingBytes"], pending + size)
        part = path.with_name(path.name + ".part")
        with part.open("w") as fh:
            fh.write(head_line)
            for row in out.rows:
                fh.write(row[3] + "\n")
        os.replace(part, path)  # a consumer sees a whole capture or none
        report["events"][slug] = {"file": str(path), "markets": len(used), "lines": len(out.rows), **stats}
        warn(f"{slug}: {len(used)} markets, {len(out.rows)} lines, {dict(stats)}")
    return report


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Convert the hosted market tape into planner-replay captures.")
    ap.add_argument("--tape", required=True, help="comma-separated roots (<env>/<bootId>, or a dir/URL above them)")
    ap.add_argument("--out", required=True, help="directory for the .jsonl captures (one per Gamma event)")
    ap.add_argument("--gamma-cache", help="Gamma answer cache (default: <out>.gamma-cache.json, next to --out)")
    ap.add_argument("--refresh-gamma", action="store_true", help="ignore cached Gamma answers")
    ap.add_argument("--offline", action="store_true", help="read no Gamma; use tape facts only (cached answers still apply)")
    ap.add_argument(
        "--max-pending-mb",
        type=int,
        default=0,
        help="hold finished captures in --out to about this many MiB, waiting for the replay to delete them "
        "(0: write every capture at once); writes <out>/.done at the end",
    )
    a = ap.parse_args(argv)
    out_dir = Path(a.out)
    streaming = a.max_pending_mb > 0
    if streaming:
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / DONE_FILE).unlink(missing_ok=True)
    try:
        report = convert(
            a.tape,
            out_dir,
            offline=a.offline,
            refresh=a.refresh_gamma,
            gamma_cache=Path(a.gamma_cache) if a.gamma_cache else None,
            max_pending_bytes=a.max_pending_mb * 1024 * 1024,
        )
    finally:
        # Written on failure too: the consumer must stop waiting; the exit status carries the failure.
        if streaming:
            (out_dir / DONE_FILE).write_text("")
    print(
        json.dumps(
            {
                "events": len(report["events"]),
                "gammaMissing": len(report["gammaMissing"]),
                "out": str(out_dir),
                "peakPendingBytes": report["peakPendingBytes"],
            }
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
