# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Replay a recorded real Polymarket market-WebSocket tape as the shared feed.

The fixture holds raw frames exactly as `wss://ws-subscriptions-clob.polymarket.com/ws/market`
sent them, each with its receipt time, plus the public CLOB market record.
Frames decode through NautilusTrader's own msgspec schemas and turn into book
deltas, trade ticks and instruments with NautilusTrader's own parsers, the same
calls `PolymarketDataClient` makes (`compute_effective_deltas=True`). Test-only.
"""

from __future__ import annotations

import gzip
import json
from pathlib import Path
from typing import Any

import msgspec
from nautilus_trader.adapters.polymarket.common.deltas import compute_effective_deltas
from nautilus_trader.adapters.polymarket.common.enums import PolymarketOrderSide
from nautilus_trader.adapters.polymarket.common.parsing import parse_polymarket_instrument
from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id
from nautilus_trader.adapters.polymarket.schemas.book import (
    PolymarketBookSnapshot,
    PolymarketQuotes,
    PolymarketTrade,
)
from nautilus_trader.adapters.polymarket.websocket.types import MARKET_WS_MESSAGE
from nautilus_trader.core.datetime import millis_to_nanos
from nautilus_trader.model.book import OrderBook
from nautilus_trader.model.data import BookOrder, OrderBookDelta, OrderBookDeltas
from nautilus_trader.model.enums import BookAction, BookType, OrderSide, RecordFlag

FIXTURES = Path(__file__).resolve().parent / "fixtures"
NFL_TAPE = FIXTURES / "nfl-chi-buf-2026-12-20.market-ws.json.gz"


class TapeFeed:
    """A `paper_engine.MarketFeed` driven by a recorded real tape."""

    def __init__(self, path: Path = NFL_TAPE) -> None:
        with gzip.open(path, "rt") as f:
            fixture = json.load(f)
        self.market_record: dict[str, Any] = fixture["clob_market"]
        # The live instrument provider attaches Gamma's `feeSchedule` to the
        # CLOB record before parsing (the CLOB omits it); the tape carries the
        # real schedule read from Gamma for this market, so taker fees match.
        self.instrument_record: dict[str, Any] = {**self.market_record}
        if fixture.get("gamma_fee_schedule"):
            self.instrument_record["feeSchedule"] = fixture["gamma_fee_schedule"]
        self.frames: list[tuple[int, str]] = [(int(ns), raw) for ns, raw in fixture["frames"]]
        self.cursor = 0
        self._now = self.frames[0][0] - 1
        cid = self.market_record["condition_id"]
        self.instruments = {}
        for token in self.market_record["tokens"]:
            iid = get_polymarket_instrument_id(cid, token["token_id"])
            self.instruments[iid] = parse_polymarket_instrument(
                self.instrument_record, token["token_id"], token["outcome"], ts_init=self._now
            )
        self.iids = list(self.instruments)
        self.books: dict[Any, OrderBook] = {}
        self._local: dict[Any, OrderBook] = {}
        self._raw_seen: set[Any] = set()
        self._epochs: dict[Any, int] = {}
        self.subscribed: set[Any] = set()
        self.venue: Any = None
        self.connected = True
        self._decoder = msgspec.json.Decoder(MARKET_WS_MESSAGE)
        self.trades: list[Any] = []
        self.emitted_deltas = 0  # raw deltas handed to the venue, for recorder parity

    # ── MarketFeed ──────────────────────────────────────────────────────────

    def attach(self, venue: Any) -> None:
        self.venue = venue

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def now_ns(self) -> int:
        return self._now

    def instrument(self, iid: Any) -> Any:
        return self.instruments.get(iid) if iid in self.subscribed else None

    def book(self, iid: Any) -> Any:
        return self.books.get(iid)

    def book_ready(self, iid: Any) -> bool:
        return iid in self.subscribed and iid in self._raw_seen and iid in self.books

    def epoch(self, iid: Any) -> int:
        return self._epochs.get(iid, 0)

    def pending(self) -> int:
        return 0

    def subscribe(self, iids: list[Any]) -> None:
        for iid in iids:
            if iid not in self.subscribed:
                self.subscribed.add(iid)
                self._epochs[iid] = self._epochs.get(iid, 0) + 1

    def unsubscribe(self, iids: list[Any]) -> None:
        for iid in iids:
            self.subscribed.discard(iid)
            self._raw_seen.discard(iid)
            self._local.pop(iid, None)
            self._epochs[iid] = self._epochs.get(iid, 0) + 1

    def health(self) -> dict[str, Any]:
        return {"running": True, "connected": self.connected, "down_seconds": 0.0, "subscribed": len(self.subscribed)}

    # ── tape control ────────────────────────────────────────────────────────

    def gap(self) -> None:
        """Simulate a WebSocket drop: books need a fresh raw snapshot."""
        for iid in list(self.subscribed):
            self._raw_seen.discard(iid)
            self._epochs[iid] = self._epochs.get(iid, 0) + 1
        if self.venue is not None:
            self.venue.on_gap(list(self.subscribed))

    def play_until(self, ns: int) -> int:
        """Deliver every frame received at or before `ns`; returns count."""
        n = 0
        while self.cursor < len(self.frames) and self.frames[self.cursor][0] <= ns:
            ts, raw = self.frames[self.cursor]
            self.cursor += 1
            self._now = ts
            msg = self._decoder.decode(raw.encode())
            for item in msg if isinstance(msg, list) else [msg]:
                self._handle(item, ts)
            n += 1
        self._now = max(self._now, ns)
        return n

    def first_ns(self, kind: str, after_ns: int = 0, token: Any = None) -> int:
        for ts, raw in self.frames:
            if ts <= after_ns:
                continue
            msg = json.loads(raw)
            for m in msg if isinstance(msg, list) else [msg]:
                if m.get("event_type") == kind and (token is None or m.get("asset_id") == token):
                    return ts
        raise LookupError(kind)

    # ── the same steps PolymarketDataClient takes per message ──────────────

    def _handle(self, msg: Any, ts: int) -> None:
        if isinstance(msg, PolymarketBookSnapshot):
            iid = get_polymarket_instrument_id(msg.market, msg.asset_id)
            if iid not in self.subscribed:
                return
            inst = self.instruments[iid]
            deltas = msg.parse_to_snapshot(instrument=inst, ts_init=ts)
            if deltas is None:
                return
            old = self._local.get(iid)
            new = OrderBook(iid, book_type=BookType.L2_MBP)
            new.apply_deltas(deltas)
            self._local[iid] = new
            if old is not None:
                deltas = compute_effective_deltas(old, new, inst)
            self._raw_seen.add(iid)
            recorder = getattr(self.venue, "recorder", None)
            if recorder is not None:
                recorder.marker("raw_book", iid=iid, epoch=self._epochs.get(iid, 0))
            if deltas:
                self._emit_deltas(deltas)
        elif isinstance(msg, PolymarketQuotes):
            for change in msg.price_changes:
                iid = get_polymarket_instrument_id(msg.market, change.asset_id)
                if iid not in self.subscribed:
                    continue
                if iid not in self._local:
                    self._local[iid] = OrderBook(iid, book_type=BookType.L2_MBP)
                inst = self.instruments[iid]
                order = BookOrder(
                    side=OrderSide.BUY if change.side == PolymarketOrderSide.BUY else OrderSide.SELL,
                    price=inst.make_price(float(change.price)),
                    size=inst.make_qty(float(change.size)),
                    order_id=0,
                )
                delta = OrderBookDelta(
                    instrument_id=iid,
                    action=BookAction.UPDATE if order.size > 0 else BookAction.DELETE,
                    order=order,
                    flags=RecordFlag.F_LAST,
                    sequence=0,
                    ts_event=millis_to_nanos(float(msg.timestamp)),
                    ts_init=ts,
                )
                deltas = OrderBookDeltas(iid, [delta])
                self._local[iid].apply(deltas)
                self._emit_deltas(deltas)
        elif isinstance(msg, PolymarketTrade):
            iid = get_polymarket_instrument_id(msg.market, msg.asset_id)
            if iid not in self.subscribed:
                return
            trade = msg.parse_to_trade_tick(instrument=self.instruments[iid], ts_init=ts)
            self.trades.append(trade)
            if self.venue is not None:
                self.venue.on_trade(trade)

    def _emit_deltas(self, deltas: OrderBookDeltas) -> None:
        # The DataEngine updates the managed cache book before subscribers
        # see the deltas; mirror that order.
        book = self.books.get(deltas.instrument_id)
        if book is None:
            book = self.books[deltas.instrument_id] = OrderBook(deltas.instrument_id, book_type=BookType.L2_MBP)
        book.apply_deltas(deltas)
        self.emitted_deltas += len(deltas.deltas)
        if self.venue is not None:
            self.venue.on_deltas(deltas)
