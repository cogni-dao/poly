# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
Hosted paper venue core (task.1791071147, hub design `hosted-paper-fill-engine`).

Each paper account owns one streaming NautilusTrader `BacktestEngine`
(L2_MBP, `trade_execution`, `queue_position` per deployment, `PolymarketFeeModel`,
`use_message_queue=False`). One shared market feed delivers every book delta,
trade print and instrument update; this module fans them out to the engines
that hold the token, mirrors each print onto the complement token at 1 - p
with the opposite aggressor (paper-venue-parity mint-match rule), and maps
HTTP commands onto a per-engine gateway strategy.

NO_POLY_FILL_CODE: this module writes no matching, queue or fee logic. Fills,
queue position, post-only refusal, cash checks and commissions all come from
NautilusTrader's `OrderMatchingEngine`, `RiskEngine` and `PolymarketFeeModel`.

Invariants (hub atom `hosted-paper-fill-engine`):
- ENGINE_STARTS_FROM_SNAPSHOT: an engine new to a token (or behind the feed's
  epoch for it) first loads the shared book as one snapshot.
- SAME_EVENTS_AFTER_START: after its snapshot an engine receives every later
  delta, print (plus mirror) and instrument update of that token, in order.
- COMMANDS_AT_RECEIPT: the owner loop delivers every event received before a
  command, then applies the command at once (`use_message_queue=False`).
- NO_FILL_WITHOUT_SNAPSHOT: no order is admitted on a token whose shared book
  has not arrived since subscribe or the last feed gap.
- ACCOUNT_FAULT_ISOLATED: an engine error marks only its account unavailable;
  the process-global FORCE_STOP flag is cleared before any other engine runs.
- UNKNOWN_NOT_ZERO: an order that rested across a feed gap reads unknown.

Threading: every method here runs on the single asyncio loop thread that also
runs the HTTP handlers and the NautilusTrader live data client. NautilusTrader
engines are not thread-safe; nothing here takes a lock because nothing here is
ever called from another thread.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import math
import os
import time
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_FLOOR
from typing import Any, Awaitable, Callable, Mapping, Optional, Protocol

from nautilus_trader.adapters.polymarket.common.symbol import (
    get_polymarket_instrument_id,
)
from nautilus_trader.adapters.polymarket.fee_model import PolymarketFeeModel
from nautilus_trader.backtest.engine import BacktestEngine, BacktestEngineConfig
from nautilus_trader.common.component import (
    is_backtest_force_stop,
    set_backtest_force_stop,
)
from nautilus_trader.config import CacheConfig, LoggingConfig, StrategyConfig
from nautilus_trader.core.uuid import UUID4
from nautilus_trader.model.currencies import pUSD
from nautilus_trader.model.data import BookOrder, OrderBookDelta, OrderBookDeltas, TradeTick
from nautilus_trader.model.enums import (
    AccountType,
    AggressorSide,
    BookAction,
    BookType,
    LiquiditySide,
    OmsType,
    OrderSide,
    OrderStatus,
    OrderType,
    PositionSide,
    RecordFlag,
    TimeInForce,
)
from nautilus_trader.model.events import OrderAccepted, OrderDenied, OrderFilled, OrderRejected, OrderSubmitted
from nautilus_trader.model.identifiers import (
    ClientOrderId,
    InstrumentId,
    PositionId,
    TradeId,
    TraderId,
    Venue,
    VenueOrderId,
)
from nautilus_trader.model.instruments import BinaryOption
from nautilus_trader.model.objects import AccountBalance, Money, Price
from nautilus_trader.trading.strategy import Strategy

from recorder import Recorder, process_memory

log = logging.getLogger("poly-paper-sidecar")

VENUE = Venue("POLYMARKET")
ENGINE_NAME = "nautilus_trader"

EVENT_ORDER_FILLED = "adapter.paper_sidecar.order_filled"
EVENT_POSITION_RECONCILED = "adapter.paper_sidecar.position_reconciled"
EVENT_POSITIONS_MERGED = "adapter.paper_sidecar.positions_merged"
EVENT_ACCOUNT_FAULTED = "adapter.paper_sidecar.account_faulted"
EVENT_FEED_GAP = "adapter.paper_sidecar.feed_gap"
EVENT_MARKET_UNSUBSCRIBED = "adapter.paper_sidecar.market_unsubscribed"
EVENT_HOUSEKEEPING = "adapter.paper_sidecar.housekeeping"
EVENT_BOOK_WAIT = "adapter.paper_sidecar.book_wait"

# Bounded memory (design review seq 5): closed orders leave the NautilusTrader
# caches after a short buffer; terminal receipts stay readable for a day so the
# app's reconciler can still read the final state of anything it placed.
NT_CLOSED_ORDER_BUFFER_SECONDS = 60
RECEIPT_TTL_SECONDS = 24 * 3600
# Unsubscribe policy: a market with no open order in any engine and no
# admission for this long leaves the shared stream (both tokens).
MARKET_IDLE_UNSUBSCRIBE_SECONDS = 600
# Polymarket tick sizes are 0.1, 0.01, 0.001, or 0.0001. Holding every engine's
# internal BinaryOption at a fixed floor precision >= 4 lets 0.01 <-> 0.001 <->
# 0.0001 flips, resting orders across flips, and mixed-precision legacy tapes
# run with bit-exact `Price.from_raw` widening and zero precision faults, while
# `place()` still validates tick size against the live feed instrument and
# `recorder.*` still stores raw un-widened events (bug.5333, RECORD_RAW_ONLY).
ENGINE_PRICE_PRECISION = 4

_TRUE_QUEUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_QUEUE_VALUES = frozenset({"0", "false", "no", "off"})
MAX_LATENCY_MS = 5000


def parse_queue_position(environ: Optional[Mapping[str, str]] = None) -> bool:
    """Strictly parse `PAPER_QUEUE_POSITION` (ONE_HOME for server and replay_tape).

    Unset or empty defaults to True (the hosted lower bound until bug.5351 calibration).
    Accepts `1|true|yes|on` or `0|false|no|off` (case-insensitive, trimmed); raises
    `ValueError` on any other value.
    """
    env = os.environ if environ is None else environ
    raw = env.get("PAPER_QUEUE_POSITION")
    if raw is None:
        return True
    norm = raw.strip().lower()
    if norm == "":
        return True
    if norm in _TRUE_QUEUE_VALUES:
        return True
    if norm in _FALSE_QUEUE_VALUES:
        return False
    raise ValueError(
        f"invalid PAPER_QUEUE_POSITION: {raw!r} (expected one of 1/true/yes/on or 0/false/no/off)"
    )


def parse_latency_ms(environ: Optional[Mapping[str, str]], var: str, default: int = 0) -> int:
    """Strictly parse a non-negative integer latency env var in `[0, MAX_LATENCY_MS]`."""
    env = os.environ if environ is None else environ
    raw = env.get(var)
    if raw is None:
        return default
    norm = raw.strip()
    if norm == "":
        return default
    if not (norm.isascii() and norm.isdigit()):
        raise ValueError(f"invalid {var}: {raw!r} (expected integer in 0..{MAX_LATENCY_MS})")
    value = int(norm)
    if value > MAX_LATENCY_MS:
        raise ValueError(f"invalid {var}: {raw!r} (expected integer in 0..{MAX_LATENCY_MS})")
    return value


def parse_maker_rebate_enabled(environ: Optional[Mapping[str, str]] = None, default: bool = False) -> bool:
    """Strictly parse `PAPER_MAKER_REBATE_ENABLED` (default False: no un-earned rebates)."""
    env = os.environ if environ is None else environ
    raw = env.get("PAPER_MAKER_REBATE_ENABLED")
    if raw is None:
        return default
    norm = raw.strip().lower()
    if norm == "":
        return default
    if norm in _TRUE_QUEUE_VALUES:
        return True
    if norm in _FALSE_QUEUE_VALUES:
        return False
    raise ValueError(
        f"invalid PAPER_MAKER_REBATE_ENABLED: {raw!r} (expected one of 1/true/yes/on or 0/false/no/off)"
    )


def _align_price(price: Price, target_prec: int) -> Price:
    if price.precision == target_prec:
        return price
    if price.precision < target_prec:
        return Price.from_raw(price.raw, target_prec)
    return Price(price.as_double(), target_prec)


def _engine_instrument(instrument: Any, target_prec: int) -> Any:
    if not isinstance(instrument, BinaryOption) or instrument.price_precision == target_prec:
        return instrument
    return BinaryOption(
        instrument_id=instrument.id,
        raw_symbol=instrument.raw_symbol,
        outcome=instrument.outcome,
        description=instrument.description,
        asset_class=instrument.asset_class,
        currency=instrument.quote_currency,
        price_increment=_align_price(instrument.price_increment, target_prec),
        price_precision=target_prec,
        size_increment=instrument.size_increment,
        size_precision=instrument.size_precision,
        activation_ns=instrument.activation_ns,
        expiration_ns=instrument.expiration_ns,
        max_quantity=instrument.max_quantity,
        min_quantity=instrument.min_quantity,
        maker_fee=instrument.maker_fee,
        taker_fee=instrument.taker_fee,
        ts_event=instrument.ts_event,
        ts_init=instrument.ts_init,
        info=instrument.info,
    )


def _instrument_at_ts(instrument: Any, ts_ns: int) -> Any:
    if not isinstance(instrument, BinaryOption) or instrument.ts_init >= ts_ns:
        return instrument
    return BinaryOption(
        instrument_id=instrument.id,
        raw_symbol=instrument.raw_symbol,
        outcome=instrument.outcome,
        description=instrument.description,
        asset_class=instrument.asset_class,
        currency=instrument.quote_currency,
        price_increment=instrument.price_increment,
        price_precision=instrument.price_precision,
        size_increment=instrument.size_increment,
        size_precision=instrument.size_precision,
        activation_ns=instrument.activation_ns,
        expiration_ns=instrument.expiration_ns,
        max_quantity=instrument.max_quantity,
        min_quantity=instrument.min_quantity,
        maker_fee=instrument.maker_fee,
        taker_fee=instrument.taker_fee,
        ts_event=max(instrument.ts_event, ts_ns),
        ts_init=max(instrument.ts_init, ts_ns),
        info=instrument.info,
    )


def _align_delta(delta: OrderBookDelta, target_prec: int) -> OrderBookDelta:
    if delta.action == BookAction.CLEAR or delta.order is None or delta.order.price.precision == target_prec:
        return delta
    order = BookOrder(
        side=delta.order.side,
        price=_align_price(delta.order.price, target_prec),
        size=delta.order.size,
        order_id=delta.order.order_id,
    )
    return OrderBookDelta(
        instrument_id=delta.instrument_id,
        action=delta.action,
        order=order,
        flags=delta.flags,
        sequence=delta.sequence,
        ts_event=delta.ts_event,
        ts_init=delta.ts_init,
    )


def _align_item_for_precision(item: Any, target_prec: int) -> Any:
    if isinstance(item, BinaryOption):
        return _engine_instrument(item, target_prec)
    if isinstance(item, OrderBookDeltas):
        deltas = item.deltas
        for d in deltas:
            if d.action != BookAction.CLEAR and d.order is not None and d.order.price.precision != target_prec:
                return OrderBookDeltas(item.instrument_id, [_align_delta(x, target_prec) for x in deltas])
        return item
    if isinstance(item, OrderBookDelta):
        return _align_delta(item, target_prec)
    if isinstance(item, TradeTick):
        if item.price.precision == target_prec:
            return item
        return TradeTick(
            instrument_id=item.instrument_id,
            price=_align_price(item.price, target_prec),
            size=item.size,
            aggressor_side=item.aggressor_side,
            trade_id=item.trade_id,
            ts_event=item.ts_event,
            ts_init=item.ts_init,
        )
    return item

_OPEN = {
    OrderStatus.INITIALIZED,
    OrderStatus.SUBMITTED,
    OrderStatus.ACCEPTED,
    OrderStatus.PENDING_UPDATE,
    OrderStatus.PENDING_CANCEL,
    OrderStatus.PARTIALLY_FILLED,
    OrderStatus.TRIGGERED,
    OrderStatus.EMULATED,
    OrderStatus.RELEASED,
}
_COGNI_STATUS = {
    OrderStatus.PARTIALLY_FILLED: "partial",
    OrderStatus.FILLED: "filled",
    OrderStatus.CANCELED: "canceled",
    OrderStatus.EXPIRED: "canceled",
    OrderStatus.REJECTED: "error",
    OrderStatus.DENIED: "error",
}


def account_key(account_id: str) -> str:
    """Stable opaque namespace; tenant ids never enter logs or order ids."""
    return hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:16]


class VenueError(Exception):
    """A typed refusal the HTTP layer maps onto a status code and detail."""

    def __init__(self, status: int, detail: Any, reason: str | None = None) -> None:
        super().__init__(f"{status} {detail} {reason or ''}".strip())
        self.status = status
        self.detail = detail
        self.reason = reason


class Deadline(Protocol):
    def remaining(self) -> float: ...


class MarketFeed(Protocol):
    """The one shared market stream. Live: NautilusTrader's Polymarket data
    client (`live_feed.LiveFeed`). Tests: a recorded real tape."""

    def now_ns(self) -> int: ...

    def instrument(self, iid: InstrumentId) -> Any: ...

    def book(self, iid: InstrumentId) -> Any: ...

    def book_ready(self, iid: InstrumentId) -> bool: ...

    def epoch(self, iid: InstrumentId) -> int: ...

    def pending(self) -> int: ...

    def subscribe(self, iids: list[InstrumentId]) -> None: ...

    def unsubscribe(self, iids: list[InstrumentId]) -> None: ...

    def health(self) -> dict[str, Any]: ...


@dataclass
class Market:
    """Exact token identity of one binary market, from the public CLOB record."""

    condition_id: str
    token_ids: tuple[str, str]
    outcomes: tuple[str, str]
    iids: tuple[InstrumentId, InstrumentId]
    last_used_ns: int = 0

    def iid_for_token(self, token_id: str) -> Optional[InstrumentId]:
        for token, iid in zip(self.token_ids, self.iids):
            if token == token_id:
                return iid
        return None

    def complement(self, iid: InstrumentId) -> InstrumentId:
        return self.iids[1] if iid == self.iids[0] else self.iids[0]

    @staticmethod
    def from_clob(record: Any, condition_id: str) -> "Market":
        if not isinstance(record, dict):
            raise VenueError(422, "paper_market_unavailable", "clob_record_invalid")
        cid = str(record.get("condition_id", ""))
        if cid.lower() != condition_id.lower():
            raise VenueError(422, "paper_market_unavailable", "condition_mismatch")
        tokens = record.get("tokens")
        if not isinstance(tokens, list) or len(tokens) != 2:
            raise VenueError(422, "paper_market_unavailable", "not_binary")
        token_ids: list[str] = []
        outcomes: list[str] = []
        for token in tokens:
            if not isinstance(token, dict) or not token.get("token_id") or not isinstance(token.get("outcome"), str):
                raise VenueError(422, "paper_market_unavailable", "token_record_invalid")
            token_ids.append(str(token["token_id"]))
            outcomes.append(token["outcome"])
        if token_ids[0] == token_ids[1]:
            raise VenueError(422, "paper_market_unavailable", "token_record_invalid")
        iids = tuple(get_polymarket_instrument_id(cid, t) for t in token_ids)
        return Market(cid, (token_ids[0], token_ids[1]), (outcomes[0], outcomes[1]), (iids[0], iids[1]))


@dataclass
class PaperOrder:
    """Receipt shadow of one accepted engine order. NautilusTrader owns the
    order's truth; this holds what the HTTP receipt needs after the engine
    purges the closed order."""

    order_id: str
    client_order_id: str
    nt_client_order_id: Any
    iid: InstrumentId
    market_id: str
    token_id: str
    outcome: str
    side: str
    price: float
    original_size: float
    post_only: bool
    submitted_at: str
    fill_or_kill: bool = False
    status: OrderStatus = OrderStatus.INITIALIZED
    filled_shares: float = 0.0
    filled_notional: float = 0.0
    fees_paid: float = 0.0
    maker_rebate: float = 0.0
    avg_px: Optional[float] = None
    liquidity: list[str] = field(default_factory=list)
    fill_ts: list[int] = field(default_factory=list)
    gap_unknown: bool = False
    closed_ns: Optional[int] = None
    reason: Optional[str] = None

    @property
    def is_open(self) -> bool:
        return self.status in _OPEN

    @property
    def cogni_status(self) -> str:
        return _COGNI_STATUS.get(self.status, "open")


class Gateway(Strategy):
    """Per-engine command port. It owns no decisions: it submits and cancels
    what HTTP asks for and forwards order events to the receipt shadow."""

    def __init__(self, on_event: Callable[[Any], None]) -> None:
        super().__init__(StrategyConfig(strategy_id="PAPER-GATEWAY"))
        self._on_event = on_event

    def on_order_event(self, event: Any) -> None:
        self._on_event(event)


class AccountEngine:
    """One paper account: one NautilusTrader matching engine plus receipts."""

    def __init__(
        self,
        account_id: str,
        starting_balance: float,
        *,
        boot_id: str,
        queue_position: bool,
        recorder: Optional[Recorder] = None,
        track_fill_events: bool = False,
        maker_rebate_enabled: bool = False,
    ) -> None:
        self.key = account_key(account_id)
        self.recorder = recorder or Recorder.disabled()
        self.starting_balance = starting_balance
        self.boot_id = boot_id
        self.maker_rebate_enabled = bool(maker_rebate_enabled)
        self.faulted: Optional[str] = None
        self.instruments: set[InstrumentId] = set()
        self._book_loaded: set[InstrumentId] = set()
        self._cached_prec: dict[InstrumentId, int] = {}
        self.epochs: dict[InstrumentId, int] = {}
        self._synced_book_seq: dict[InstrumentId, int] = {}
        self._detached_book_state: dict[InstrumentId, tuple[int, int]] = {}
        self._prof_run_s = 0.0
        self._prof_run_calls = 0
        self._prof_ensure_snaps = 0
        self._prof_ensure_skips = 0
        self.orders: dict[str, PaperOrder] = {}
        self._open_orders: dict[str, PaperOrder] = {}
        self._open_count_by_iid: dict[InstrumentId, int] = {}
        self._by_nt: dict[Any, PaperOrder] = {}
        self._reconciled_iids: set[InstrumentId] = set()
        self._reconcile_seq = 0
        self._seq = 0
        self._merge_seq = 0
        self._merges: list[dict[str, Any]] = []
        self._track_fill_events = track_fill_events
        self._fill_seq = 0
        self._fill_events: list[dict[str, Any]] = []
        self.engine = BacktestEngine(
            BacktestEngineConfig(
                trader_id=TraderId("PAPER-001"),
                logging=LoggingConfig(bypass_logging=True),
                # bug.5331: bound internal tick/bar deques (default 10_000 each)
                # while keeping BacktestEngine's drop_instruments_on_reset=False.
                cache=CacheConfig(
                    drop_instruments_on_reset=False,
                    tick_capacity=1,
                    bar_capacity=1,
                    persist_account_events=False,
                ),
            )
        )
        self.engine.add_venue(
            venue=VENUE,
            oms_type=OmsType.NETTING,
            account_type=AccountType.CASH,
            base_currency=None,
            starting_balances=[Money(starting_balance, pUSD)],
            book_type=BookType.L2_MBP,
            queue_position=queue_position,
            fee_model=PolymarketFeeModel(maker_rebates_enabled=self.maker_rebate_enabled),
            trade_execution=True,
            use_message_queue=False,
        )
        self.gateway = Gateway(self._on_order_event)
        self.engine.add_strategy(self.gateway)

    # ── fault boundary ──────────────────────────────────────────────────────

    def _fault(self, cause: str) -> None:
        if self.faulted is None:
            self.faulted = cause
            # The cause rides in the message too: a plain-text log (the hosted replay's CI log) drops `extra`.
            log.error(
                f"paper account engine faulted: {cause}",
                extra={"event": EVENT_ACCOUNT_FAULTED, "account_key": self.key, "cause": cause},
            )

    def _guard(self, fn: Callable[[], Any]) -> Any:
        """Run one engine call. Any error, or a FORCE_STOP the call set, marks
        only this account faulted; FORCE_STOP is cleared before returning so
        the next account's engine still runs (ACCOUNT_FAULT_ISOLATED)."""
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001 - isolate any engine failure
            self._fault(f"{type(exc).__name__}: {exc}"[:300])
            return None
        finally:
            if is_backtest_force_stop():
                set_backtest_force_stop(False)
                self._fault("force_stop")

    def cached_precision(self, iid: InstrumentId) -> Optional[int]:
        return self._cached_prec.get(iid)

    def _align_item(self, item: Any) -> Any:
        if isinstance(item, BinaryOption):
            target = self._cached_prec.get(item.id)
            if target is None:
                cached = self.engine.cache.instrument(item.id)
                target = cached.price_precision if cached is not None else max(ENGINE_PRICE_PRECISION, item.price_precision)
            self._cached_prec[item.id] = target
            return _engine_instrument(item, target)
        if isinstance(item, (OrderBookDeltas, OrderBookDelta, TradeTick)):
            iid = item.instrument_id
            target = self._cached_prec.get(iid)
            if target is None:
                cached = self.engine.cache.instrument(iid)
                if cached is None:
                    return item
                target = cached.price_precision
                self._cached_prec[iid] = target
            return _align_item_for_precision(item, target)
        return item

    def run_aligned(self, aligned: list[Any]) -> None:
        if self.faulted is not None or not aligned:
            return

        def step() -> None:
            rt0 = time.perf_counter()
            try:
                self.engine.add_data(aligned, validate=False)
                self.engine.run(streaming=True)
            finally:
                self.engine.clear_data()
                self._prof_run_s += time.perf_counter() - rt0
                self._prof_run_calls += 1

        self._guard(step)

    def run(self, data: list[Any]) -> None:
        if self.faulted is not None or not data:
            return

        def step() -> None:
            rt0 = time.perf_counter()
            aligned = [self._align_item(item) for item in data]
            try:
                self.engine.add_data(aligned, validate=False)
                self.engine.run(streaming=True)
            finally:
                self.engine.clear_data()
                self._prof_run_s += time.perf_counter() - rt0
                self._prof_run_calls += 1

        self._guard(step)

    # ── book start ──────────────────────────────────────────────────────────

    def _ensure_instrument(self, feed: MarketFeed, iid: InstrumentId, *, min_ts_ns: Optional[int] = None) -> None:
        instrument = feed.instrument(iid)
        if instrument is None:
            raise VenueError(422, "paper_book_unavailable", "instrument_missing")
        if iid not in self.instruments:
            eng_inst = _engine_instrument(instrument, max(ENGINE_PRICE_PRECISION, instrument.price_precision))
            self._guard(lambda: self.engine.add_instrument(eng_inst))
            self.instruments.add(iid)
            self._cached_prec[iid] = eng_inst.price_precision
        else:
            cached = self.engine.cache.instrument(iid)
            if cached is None:
                eng_inst = _engine_instrument(instrument, max(ENGINE_PRICE_PRECISION, instrument.price_precision))
                self._guard(lambda: self.engine.add_instrument(eng_inst))
                self._cached_prec[iid] = eng_inst.price_precision
            elif (
                instrument.price_increment.raw != cached.price_increment.raw
                or instrument.size_increment != cached.size_increment
                or instrument.maker_fee != cached.maker_fee
                or instrument.taker_fee != cached.taker_fee
            ):
                if instrument.price_increment.raw != cached.price_increment.raw:
                    self._detached_book_state.pop(iid, None)
                self.run([_instrument_at_ts(instrument, min_ts_ns) if min_ts_ns is not None else instrument])
            else:
                self._cached_prec[iid] = cached.price_precision

    def ensure_token(self, feed: MarketFeed, iid: InstrumentId) -> None:
        """ENGINE_STARTS_FROM_SNAPSHOT: add the instrument once (or update it if
        the feed changed tick size/fees while this account was detached, e.g.
        after `drop_book`), then load the shared book as one snapshot whenever
        this engine is behind the feed's epoch/book_seq for the token."""
        self._ensure_instrument(feed, iid)
        epoch = feed.epoch(iid)
        feed_seq = feed.book_seq(iid) if hasattr(feed, "book_seq") else None
        if self.epochs.get(iid) == epoch:
            if feed_seq is not None:
                self._synced_book_seq[iid] = feed_seq
            return
        if (
            feed_seq is not None
            and iid in self._book_loaded
            and self._detached_book_state.get(iid) == (epoch, feed_seq)
        ):
            self._detached_book_state.pop(iid, None)
            self.epochs[iid] = epoch
            self._synced_book_seq[iid] = feed_seq
            self._prof_ensure_skips += 1
            return
        book = feed.book(iid)
        if book is None:
            raise VenueError(422, "paper_book_unavailable", "book_missing")
        ts = feed.now_ns()
        self.run([book.to_deltas_c(ts, ts)])
        if self.faulted is None:
            self.epochs[iid] = epoch
            self._book_loaded.add(iid)
            self._detached_book_state.pop(iid, None)
            if feed_seq is not None:
                self._synced_book_seq[iid] = feed_seq
            self._prof_ensure_snaps += 1

    def ensure_tokens_batch(self, feed: MarketFeed, iids: Any) -> None:
        """Ensure multiple tokens for one account with at most one `self.run()` for
        all book snapshots (preserving detached `(epoch, book_seq)` fast path)."""
        seen: set[InstrumentId] = set()
        pending: list[tuple[InstrumentId, int, Optional[int], Any]] = []
        ts = feed.now_ns()
        for iid in iids:
            if iid in seen:
                continue
            seen.add(iid)
            self._ensure_instrument(feed, iid)
            epoch = feed.epoch(iid)
            feed_seq = feed.book_seq(iid) if hasattr(feed, "book_seq") else None
            if self.epochs.get(iid) == epoch:
                if feed_seq is not None:
                    self._synced_book_seq[iid] = feed_seq
                continue
            if (
                feed_seq is not None
                and iid in self._book_loaded
                and self._detached_book_state.get(iid) == (epoch, feed_seq)
            ):
                self._detached_book_state.pop(iid, None)
                self.epochs[iid] = epoch
                self._synced_book_seq[iid] = feed_seq
                self._prof_ensure_skips += 1
                continue
            book = feed.book(iid)
            if book is None:
                raise VenueError(422, "paper_book_unavailable", "book_missing")
            pending.append((iid, epoch, feed_seq, book.to_deltas_c(ts, ts)))
        if not pending:
            return
        self.run([snap for _, _, _, snap in pending])
        if self.faulted is None:
            for iid, epoch, feed_seq, _ in pending:
                self.epochs[iid] = epoch
                self._book_loaded.add(iid)
                self._detached_book_state.pop(iid, None)
                if feed_seq is not None:
                    self._synced_book_seq[iid] = feed_seq
            self._prof_ensure_snaps += len(pending)

    def drop_book(self, iid: InstrumentId, ts: int) -> None:
        """Free the engine's levels for a token that left the shared stream."""
        if iid not in self.instruments:
            return
        clear = OrderBookDelta(
            instrument_id=iid,
            action=BookAction.CLEAR,
            order=None,
            flags=RecordFlag.F_SNAPSHOT | RecordFlag.F_LAST,
            sequence=0,
            ts_event=ts,
            ts_init=ts,
        )
        self.run([OrderBookDeltas(iid, [clear])])
        self.epochs.pop(iid, None)
        self._synced_book_seq.pop(iid, None)
        self._detached_book_state.pop(iid, None)
        self._book_loaded.discard(iid)

    def _sync_open_index(self, po: PaperOrder) -> None:
        """Idempotently keep `_open_orders` and `_open_count_by_iid` in sync."""
        if po.is_open:
            if po.order_id not in self._open_orders:
                self._open_orders[po.order_id] = po
                self._open_count_by_iid[po.iid] = self._open_count_by_iid.get(po.iid, 0) + 1
        elif po.order_id in self._open_orders:
            self._open_orders.pop(po.order_id)
            next_count = self._open_count_by_iid.get(po.iid, 0) - 1
            if next_count > 0:
                self._open_count_by_iid[po.iid] = next_count
            else:
                self._open_count_by_iid.pop(po.iid, None)

    # ── position reconciliation (bug.5372) ─────────────────────────────────

    def is_reconciled(self, iid: InstrumentId) -> bool:
        return iid in self._reconciled_iids

    def open_position_shares(self, iid: InstrumentId) -> float:
        position = self.engine.cache.position(PositionId(f"{iid}-{self.gateway.id}"))
        if position is not None and position.is_open and position.side.name == "LONG":
            return position.quantity.as_double()
        return 0.0

    def mark_reconciled_flat(self, iid: InstrumentId) -> tuple[bool, float]:
        if self.faulted is not None:
            raise VenueError(503, "paper_account_faulted")
        if iid in self._reconciled_iids:
            return False, self.open_position_shares(iid)
        self._reconciled_iids.add(iid)
        return True, self.open_position_shares(iid)

    def reconcile_position(
        self,
        *,
        instrument: Any,
        shares: float,
        avg_price: float,
        ts_ns: int,
        condition_id: str,
        token_id: str,
    ) -> tuple[bool, float]:
        """Hydrate one prior-boot LONG position natively into NautilusTrader.

        Injects `OrderSubmitted -> OrderAccepted(reconciliation=True) ->
        OrderFilled(reconciliation=True, commission=0)` once per `(account, iid)`
        per boot so `OmsType.NETTING` creates or nets into `PositionId(f"{iid}-{gateway.id}")`
        without adding synthetic orders or fills to `_by_nt`, `self.orders`,
        `_fill_events`, or the recorder (`RECORD_RAW_ONLY`).
        """
        if isinstance(shares, bool) or not math.isfinite(shares) or shares < 0:
            raise VenueError(422, "paper_reconcile_invalid", "shares_invalid")
        if shares > 0 and (
            isinstance(avg_price, bool) or not math.isfinite(avg_price) or not 0.0 < avg_price < 1.0
        ):
            raise VenueError(422, "paper_reconcile_invalid", "avg_price_invalid")
        if self.faulted is not None:
            raise VenueError(503, "paper_account_faulted")
        iid = instrument.id
        if iid in self._reconciled_iids:
            return False, self.open_position_shares(iid)
        if shares == 0:
            self._reconciled_iids.add(iid)
            return True, self.open_position_shares(iid)
        cached = self.engine.cache.instrument(iid)
        if cached is None:
            raise VenueError(422, "paper_book_unavailable", "instrument_missing")
        try:
            qty = cached.make_qty(shares)
        except ValueError as exc:
            if "rounded to zero" not in str(exc):
                raise
            self._reconciled_iids.add(iid)
            return False, self.open_position_shares(iid)
        if qty.as_double() <= 0:
            self._reconciled_iids.add(iid)
            return False, self.open_position_shares(iid)
        min_px = 10.0 ** (-cached.price_precision)
        clamped_px = min(1.0 - min_px, max(min_px, avg_price))
        fill_px = cached.make_price(clamped_px)
        ts = int(ts_ns) if ts_ns and ts_ns > 0 else int(self.engine.kernel.clock.timestamp_ns())
        cash_padded_usdc = 0.0

        def apply_reconcile() -> None:
            nonlocal cash_padded_usdc
            nt_account = self.engine.portfolio.account(VENUE)
            if nt_account is None:
                raise RuntimeError("paper_account_missing")
            quote_currency = cached.quote_currency
            bal = nt_account.balance(quote_currency)
            needed = qty.as_double() * fill_px.as_double()
            if bal is not None and bal.free.as_double() < needed:
                scale = 10**quote_currency.precision
                deficit = needed - bal.free.as_double()
                pad = (math.ceil(deficit * scale) + 1) / scale
                cash_padded_usdc = pad
                nt_account.update_balances(
                    [
                        AccountBalance(
                            total=Money(bal.total.as_double() + pad, quote_currency),
                            locked=bal.locked,
                            free=Money(bal.free.as_double() + pad, quote_currency),
                        )
                    ]
                )
            order = self.gateway.order_factory.market(
                instrument_id=iid,
                order_side=OrderSide.BUY,
                quantity=qty,
            )
            self._reconcile_seq += 1
            recon_id = f"RECON-{self.boot_id}-{self._reconcile_seq}"
            venue_order_id = VenueOrderId(recon_id)
            trade_id = TradeId(recon_id)
            self.engine.kernel.cache.add_order(order, position_id=None)
            exec_engine = self.engine.kernel.exec_engine
            exec_engine.process(
                OrderSubmitted(
                    trader_id=order.trader_id,
                    strategy_id=order.strategy_id,
                    instrument_id=iid,
                    client_order_id=order.client_order_id,
                    account_id=nt_account.id,
                    event_id=UUID4(),
                    ts_event=ts,
                    ts_init=ts,
                )
            )
            exec_engine.process(
                OrderAccepted(
                    trader_id=order.trader_id,
                    strategy_id=order.strategy_id,
                    instrument_id=iid,
                    client_order_id=order.client_order_id,
                    venue_order_id=venue_order_id,
                    account_id=nt_account.id,
                    event_id=UUID4(),
                    ts_event=ts,
                    ts_init=ts,
                    reconciliation=True,
                )
            )
            exec_engine.process(
                OrderFilled(
                    trader_id=order.trader_id,
                    strategy_id=order.strategy_id,
                    instrument_id=iid,
                    client_order_id=order.client_order_id,
                    venue_order_id=venue_order_id,
                    account_id=nt_account.id,
                    trade_id=trade_id,
                    position_id=None,
                    order_side=OrderSide.BUY,
                    order_type=OrderType.MARKET,
                    last_qty=qty,
                    last_px=fill_px,
                    currency=quote_currency,
                    commission=Money(0, quote_currency),
                    liquidity_side=LiquiditySide.MAKER,
                    event_id=UUID4(),
                    ts_event=ts,
                    ts_init=ts,
                    reconciliation=True,
                )
            )

        self._guard(apply_reconcile)
        if self.faulted is not None:
            raise VenueError(503, "paper_account_faulted")
        self._reconciled_iids.add(iid)
        after_shares = self.open_position_shares(iid)
        log.info(
            "position reconciled",
            extra={
                "event": EVENT_POSITION_RECONCILED,
                "account_key": self.key,
                "condition_id": condition_id,
                "token_id": token_id,
                "reconciled_shares": qty.as_double(),
                "avg_price": fill_px.as_double(),
                "position_shares_after": after_shares,
                "cash_padded_usdc": cash_padded_usdc,
                "bootId": self.boot_id,
            },
        )
        return True, after_shares

    # ── commands ────────────────────────────────────────────────────────────

    def place(
        self,
        *,
        instrument: Any,
        side: str,
        size_usdc: float,
        limit_price: float,
        post_only: bool,
        client_order_id: str,
        market_id: str,
        token_id: str,
        outcome: str,
        now_iso: str,
        fill_or_kill: bool = False,
    ) -> PaperOrder:
        """Submit one limit order. `fill_or_kill` sends it `TimeInForce.FOK`
        with `limit_price` as the cap: NautilusTrader's matching engine fills
        the whole quantity at or under the cap at once, or cancels it."""
        price = instrument.make_price(limit_price)
        if not math.isclose(price.as_double(), limit_price, rel_tol=0, abs_tol=1e-9):
            raise VenueError(422, "paper_price_off_tick", f"tick={instrument.price_increment}")
        shares = size_usdc / limit_price
        quantity = instrument.make_qty(shares)
        if quantity.as_double() <= 0:
            raise VenueError(422, "paper_order_refused", "zero_quantity")
        cached = self.engine.cache.instrument(instrument.id)
        order_price = _align_price(price, cached.price_precision) if cached is not None else price
        order = self.gateway.order_factory.limit(
            instrument_id=instrument.id,
            order_side=OrderSide.BUY if side == "BUY" else OrderSide.SELL,
            quantity=quantity,
            price=order_price,
            time_in_force=TimeInForce.FOK if fill_or_kill else TimeInForce.GTC,
            post_only=post_only,
            # Polymarket spot binary tokens cannot be shorted naked; NT's CASH
            # account accepts SELL without reduce_only even below cash notional.
            reduce_only=(side == "SELL"),
        )
        self._seq += 1
        po = PaperOrder(
            order_id=f"{self.key}-{self.boot_id}-{self._seq}",
            client_order_id=client_order_id,
            nt_client_order_id=order.client_order_id,
            iid=instrument.id,
            market_id=market_id,
            token_id=token_id,
            outcome=outcome,
            side=side,
            price=limit_price,
            original_size=shares,
            post_only=post_only,
            submitted_at=now_iso,
            fill_or_kill=fill_or_kill,
        )
        self._by_nt[order.client_order_id] = po
        self._guard(lambda: self.gateway.submit_order(order))
        po.status = order.status
        if self.faulted is not None:
            self._by_nt.pop(order.client_order_id, None)
            raise VenueError(503, "paper_account_faulted")
        if po.status in (OrderStatus.REJECTED, OrderStatus.DENIED, OrderStatus.INITIALIZED, OrderStatus.SUBMITTED):
            self._by_nt.pop(order.client_order_id, None)
            raise VenueError(422, "paper_order_refused", po.reason or po.status.name)
        self.orders[po.order_id] = po
        self._sync_open_index(po)
        if not po.is_open:
            po.closed_ns = time.time_ns()
        return po

    def cancel(self, po: PaperOrder) -> bool:
        """True only when this call moved an open order to canceled."""
        if not po.is_open:
            return False
        order = self.engine.cache.order(po.nt_client_order_id)
        if order is None or not order.is_open:
            return False
        self._guard(lambda: self.gateway.cancel_order(order))
        po.status = order.status
        self._sync_open_index(po)
        if not po.is_open and po.closed_ns is None:
            po.closed_ns = time.time_ns()
        return po.status == OrderStatus.CANCELED

    def merge_positions(
        self,
        *,
        market: Market,
        shares: Optional[float] = None,
        min_merge_shares: float = 0.01,
        safety_buffer_shares: float = 0.0,
        gas_usd: float = 0.0,
        now_ns: int = 0,
    ) -> dict[str, Any]:
        """Atomically burn matched LONG YES + NO shares via synthetic NT events.

        Dispatches `OrderAccepted` + `OrderFilled` (SELL reduce_only at $0.50 per
        leg, `NO_LIQUIDITY_SIDE`, integer micro-pUSD gas split across both legs)
        directly through `ExecEngine.process`, bypassing `_by_nt`, `orders`,
        `_open_orders`, `_fill_events`, and `recorder.fill()` so zero fake SELL
        rows appear in `/history` or fill cursors.
        """
        if self.faulted is not None:
            raise VenueError(503, "paper_account_faulted")

        def _valid_num(value: Any) -> bool:
            return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(float(value))

        if (
            not _valid_num(min_merge_shares)
            or min_merge_shares <= 0
            or not _valid_num(safety_buffer_shares)
            or safety_buffer_shares < 0
            or not _valid_num(gas_usd)
            or gas_usd < 0
            or (shares is not None and (not _valid_num(shares) or shares <= 0))
        ):
            raise VenueError(422, "invalid_merge_params")

        pos_list_0 = [
            p for p in self.engine.cache.positions_open(instrument_id=market.iids[0]) if p.side == PositionSide.LONG
        ]
        pos_list_1 = [
            p for p in self.engine.cache.positions_open(instrument_id=market.iids[1]) if p.side == PositionSide.LONG
        ]
        if len(pos_list_0) != 1 or len(pos_list_1) != 1:
            raise VenueError(422, "insufficient_matched_shares", "missing_leg")
        pos_0, pos_1 = pos_list_0[0], pos_list_1[0]

        res_0 = sum(
            (
                Decimal(str(o.leaves_qty.as_double()))
                for o in self.engine.cache.orders_open(instrument_id=market.iids[0])
                if o.side == OrderSide.SELL
            ),
            Decimal("0"),
        )
        res_1 = sum(
            (
                Decimal(str(o.leaves_qty.as_double()))
                for o in self.engine.cache.orders_open(instrument_id=market.iids[1])
                if o.side == OrderSide.SELL
            ),
            Decimal("0"),
        )
        avail_0 = max(Decimal("0"), Decimal(str(pos_0.quantity.as_double())) - res_0)
        avail_1 = max(Decimal("0"), Decimal(str(pos_1.quantity.as_double())) - res_1)
        matched = min(avail_0, avail_1)
        cent = Decimal("0.01")
        max_mergeable = max(Decimal("0"), matched - Decimal(str(safety_buffer_shares))).quantize(
            cent, rounding=ROUND_FLOOR
        )
        min_dec = Decimal(str(min_merge_shares))

        if shares is not None:
            requested = Decimal(str(shares)).quantize(cent, rounding=ROUND_FLOOR)
            if requested <= 0 or requested < min_dec:
                raise VenueError(422, "below_min_merge_shares")
            if requested > max_mergeable:
                raise VenueError(422, "insufficient_matched_shares")
            target_dec = requested
        else:
            if max_mergeable < min_dec:
                raise VenueError(422, "below_min_merge_shares")
            target_dec = max_mergeable

        target_shares = float(target_dec)
        target_shares_micro = int((target_dec * Decimal("1000000")).to_integral_value())
        total_gas_micro = round(gas_usd * 1_000_000)
        if gas_usd > target_shares or total_gas_micro > target_shares_micro:
            raise VenueError(422, "merge_gas_exceeds_proceeds")

        inst_0 = self.engine.cache.instrument(market.iids[0])
        inst_1 = self.engine.cache.instrument(market.iids[1])
        if inst_0 is None or inst_1 is None:
            raise VenueError(422, "paper_book_unavailable", "instrument_missing")
        qty_0 = inst_0.make_qty(target_shares)
        qty_1 = inst_1.make_qty(target_shares)
        if (
            qty_0.as_double() <= 0
            or not math.isclose(qty_0.as_double(), qty_1.as_double(), rel_tol=0.0, abs_tol=1e-9)
            or Decimal(str(qty_0.as_double())) > avail_0
            or Decimal(str(qty_1.as_double())) > avail_1
            or qty_0 > pos_0.quantity
            or qty_1 > pos_1.quantity
        ):
            raise VenueError(422, "insufficient_matched_shares", "quantized_qty_invalid")

        account = self.engine.portfolio.account(VENUE)
        if account is None:
            raise VenueError(503, "paper_account_faulted", "account_missing")

        gas_0_micro = total_gas_micro // 2
        gas_1_micro = total_gas_micro - gas_0_micro
        next_seq = self._merge_seq + 1
        merge_id = f"merge-{self.key}-{self.boot_id}-{next_seq}"
        ts = int(now_ns) if now_ns > 0 else time.time_ns()

        # Pre-construct and validate BOTH legs before mutating leg 0.
        legs: list[tuple[Any, Any, OrderAccepted, OrderFilled]] = []
        for idx, (inst, pos, qty, leg_gas_micro) in enumerate(
            ((inst_0, pos_0, qty_0, gas_0_micro), (inst_1, pos_1, qty_1, gas_1_micro))
        ):
            coid = ClientOrderId(f"PMERGE-{self.key}-{self.boot_id}-{next_seq}-{idx}")
            void = VenueOrderId(f"VMERGE-{self.key}-{self.boot_id}-{next_seq}-{idx}")
            tid = TradeId(f"TMERGE-{self.boot_id}-{next_seq}-{idx}"[-36:])
            order = self.gateway.order_factory.market(
                instrument_id=inst.id,
                order_side=OrderSide.SELL,
                quantity=qty,
                time_in_force=TimeInForce.IOC,
                reduce_only=True,
                tags=["POLY_MERGE"],
                client_order_id=coid,
            )
            accepted = OrderAccepted(
                trader_id=order.trader_id,
                strategy_id=order.strategy_id,
                instrument_id=inst.id,
                client_order_id=coid,
                venue_order_id=void,
                account_id=account.id,
                event_id=UUID4(),
                ts_event=ts,
                ts_init=ts,
            )
            fill = OrderFilled(
                trader_id=order.trader_id,
                strategy_id=order.strategy_id,
                instrument_id=inst.id,
                client_order_id=coid,
                venue_order_id=void,
                account_id=account.id,
                trade_id=tid,
                position_id=pos.id,
                order_side=OrderSide.SELL,
                order_type=OrderType.MARKET,
                last_qty=qty,
                last_px=inst.make_price(0.5),
                currency=pUSD,
                commission=Money(leg_gas_micro / 1_000_000.0, pUSD),
                liquidity_side=LiquiditySide.NO_LIQUIDITY_SIDE,
                event_id=UUID4(),
                ts_event=ts,
                ts_init=ts,
            )
            legs.append((order, pos, accepted, fill))

        def commit() -> None:
            for order, pos, accepted, fill in legs:
                self.engine.cache.add_order(order, position_id=pos.id)
                self.engine.cache.add_venue_order_id(order.client_order_id, accepted.venue_order_id)
                self.engine.kernel.msgbus.send("ExecEngine.process", accepted)
                self.engine.kernel.msgbus.send("ExecEngine.process", fill)

        self._merge_seq = next_seq
        self._guard(commit)
        if self.faulted is not None:
            raise VenueError(503, "paper_account_faulted")

        rem_0 = sum(
            p.quantity.as_double()
            for p in self.engine.cache.positions_open(instrument_id=market.iids[0])
            if p.side == PositionSide.LONG
        )
        rem_1 = sum(
            p.quantity.as_double()
            for p in self.engine.cache.positions_open(instrument_id=market.iids[1])
            if p.side == PositionSide.LONG
        )
        gas_exact = total_gas_micro / 1_000_000.0
        recycled_usdc = round((target_shares_micro - total_gas_micro) / 1_000_000.0, 6)
        receipt = {
            "merge_id": merge_id,
            "bootId": self.boot_id,
            "condition_id": market.condition_id,
            "token_ids": [market.token_ids[0], market.token_ids[1]],
            "merged_shares": target_shares,
            "proceeds_usdc": round(target_shares, 6),
            "gas_usd": gas_exact,
            "recycled_usdc": recycled_usdc,
            "remaining_yes_shares": rem_0,
            "remaining_no_shares": rem_1,
            "balance": self.balance(),
        }
        self._merges.append(receipt)
        if len(self._merges) > 10_000:
            del self._merges[:-10_000]
        log.info(
            "positions merged",
            extra={
                "event": EVENT_POSITIONS_MERGED,
                "merge_id": merge_id,
                "condition_id": market.condition_id,
                "merged_shares": target_shares,
                "gas_usd": gas_exact,
                "recycled_usdc": recycled_usdc,
            },
        )
        return receipt

    def _on_order_event(self, event: Any) -> None:
        po = self._by_nt.get(event.client_order_id)
        if po is None:
            return
        order = self.engine.cache.order(event.client_order_id)
        if order is not None:
            po.status = order.status
            if order.avg_px:
                po.avg_px = float(order.avg_px)
        if isinstance(event, (OrderRejected, OrderDenied)):
            po.reason = str(event.reason)[:200]
        if isinstance(event, OrderFilled):
            qty = event.last_qty.as_double()
            px = event.last_px.as_double()
            commission = event.commission.as_double()
            po.filled_shares += qty
            po.filled_notional += qty * px
            # PolymarketFeeModel books a maker rebate as a negative commission.
            # The receipt schema carries fees as a non-negative amount, so the
            # rebate travels separately instead of being netted away.
            if commission >= 0:
                po.fees_paid += commission
            else:
                po.maker_rebate += -commission
            po.liquidity.append(event.liquidity_side.name)
            po.fill_ts.append(event.ts_event)
            if self._track_fill_events:
                # 1-based monotonic sequence: caller sends last acknowledged cursor and receives seq > cursor.
                self._fill_seq += 1
                self._fill_events.append(
                    {
                        "seq": self._fill_seq,
                        "order_id": po.order_id,
                        "client_order_id": po.client_order_id,
                        "token_id": po.token_id,
                        "side": po.side,
                        "qty": qty,
                        "notional": qty * px,
                        "avg_price": po.avg_px,
                        "fee_usdc": commission if commission >= 0 else 0.0,
                        "maker_rebate_usdc": -commission if commission < 0 else 0.0,
                        "liquidity": event.liquidity_side.name,
                        "ts_event_ns": int(event.ts_event),
                        "status": po.cogni_status,
                    }
                )
            self.recorder.fill(self.key, po, event)
            log.info(
                "order filled",
                extra={
                    "event": EVENT_ORDER_FILLED,
                    "order_id": po.order_id,
                    "client_order_id": po.client_order_id,
                    "last_qty": qty,
                    "last_px": px,
                    "liquidity": event.liquidity_side.name,
                    "commission": commission,
                },
            )
        if po.order_id in self.orders:
            self._sync_open_index(po)
        if not po.is_open and po.closed_ns is None:
            po.closed_ns = time.time_ns()

    # ── reads and upkeep ────────────────────────────────────────────────────

    def taint_open(self, iid: InstrumentId) -> int:
        """UNKNOWN_NOT_ZERO: open orders on a token that lost its feed."""
        n = 0
        for po in self._open_orders.values():
            if po.iid == iid and not po.gap_unknown:
                po.gap_unknown = True
                n += 1
        return n

    def open_orders(self) -> list[PaperOrder]:
        return list(self._open_orders.values())

    def has_open_on(self, iid: InstrumentId) -> bool:
        return self._open_count_by_iid.get(iid, 0) > 0

    def housekeep(self, now_ns: int) -> None:
        if self.faulted is None:
            cache = self.engine.cache
            self._guard(lambda: cache.purge_closed_orders(now_ns, NT_CLOSED_ORDER_BUFFER_SECONDS))
            self._guard(lambda: cache.purge_closed_positions(now_ns, NT_CLOSED_ORDER_BUFFER_SECONDS))
            self._guard(lambda: cache.purge_account_events(now_ns, 3600))
        wall = time.time_ns()
        for po in list(self.orders.values()):
            if po.is_open or po.closed_ns is None:
                continue
            self._by_nt.pop(po.nt_client_order_id, None)
            if wall - po.closed_ns > RECEIPT_TTL_SECONDS * 1_000_000_000:
                del self.orders[po.order_id]

    def balance(self) -> dict[str, Any]:
        account = self.engine.portfolio.account(VENUE)
        if account is None:
            return {"cash": self.starting_balance, "starting_balance": self.starting_balance}
        return {
            "cash": account.balance_total(pUSD).as_double(),
            "free": account.balance_free(pUSD).as_double(),
            "locked": account.balance_locked(pUSD).as_double(),
            "starting_balance": self.starting_balance,
        }

    def portfolio(self) -> list[dict[str, Any]]:
        out = []
        for position in self.engine.cache.positions_open():
            out.append(
                {
                    "instrument_id": str(position.instrument_id),
                    "side": position.side.name,
                    "shares": position.quantity.as_double(),
                    "avg_px_open": position.avg_px_open,
                    "realized_pnl": position.realized_pnl.as_double() if position.realized_pnl else 0.0,
                }
            )
        return out

    def history(self, limit: int) -> list[dict[str, Any]]:
        filled = [po for po in self.orders.values() if po.filled_shares > 0]
        filled.sort(key=lambda po: po.closed_ns or 0, reverse=True)
        return [
            {
                "order_id": po.order_id,
                "client_order_id": po.client_order_id,
                "token_id": po.token_id,
                "side": po.side,
                "shares": po.filled_shares,
                "amount_usd": po.filled_notional,
                "avg_price": po.avg_px,
                "fees_usdc": po.fees_paid,
                "maker_rebate_usdc": po.maker_rebate,
                "liquidity": po.liquidity,
            }
            for po in filled[:limit]
        ]

    def fill_events_since(self, cursor: int) -> tuple[int, list[dict[str, Any]]]:
        """Return `(current_fill_seq, events)` with 1-based `seq > cursor` and
        prune acknowledged entries only when `cursor <= self._fill_seq`."""
        if cursor < 0:
            raise VenueError(422, "invalid_fill_cursor")
        if cursor > self._fill_seq:
            return self._fill_seq, []
        if cursor > 0 and self._fill_events:
            self._fill_events = [e for e in self._fill_events if e["seq"] > cursor]
        return self._fill_seq, list(self._fill_events)


MarketSource = Callable[[str, Deadline], Awaitable[Any]]


class Venue:
    """Process registry of account engines plus the shared-feed fan-out."""

    def __init__(
        self,
        feed: MarketFeed,
        market_source: MarketSource,
        *,
        boot_id: str,
        queue_position: bool,
        recorder: Optional[Recorder] = None,
        max_accounts: Optional[int] = None,
        track_fill_events: bool = False,
        catalog_lazy_dispatch: bool = False,
        place_latency_ms: int = 0,
        cancel_latency_ms: int = 0,
        maker_rebate_enabled: bool = False,
    ) -> None:
        for var, val in (("place_latency_ms", place_latency_ms), ("cancel_latency_ms", cancel_latency_ms)):
            if isinstance(val, bool) or not isinstance(val, int) or val < 0 or val > MAX_LATENCY_MS:
                raise ValueError(f"invalid {var}: {val!r} (expected integer in 0..{MAX_LATENCY_MS})")
        self.feed = feed
        self.recorder = recorder or Recorder.disabled()
        self.place_latency_ms = place_latency_ms
        self.cancel_latency_ms = cancel_latency_ms
        self.maker_rebate_enabled = bool(maker_rebate_enabled)
        self.recorder.attach(
            clock=feed.now_ns,
            on_release=self.recorder_released,
            account_held=lambda cid: cid in self.subscribed,
            maker_rebate_enabled=self.maker_rebate_enabled,
        )
        self.market_source = market_source
        self.boot_id = boot_id
        self.queue_position = queue_position
        self.max_accounts = max_accounts
        self._track_fill_events = track_fill_events
        self._catalog_lazy_dispatch = catalog_lazy_dispatch
        self._batching = False
        self._batch_queues: dict[AccountEngine, list[Any]] = {}
        self._pending_book_seq: dict[AccountEngine, dict[InstrumentId, int]] = {}
        self._active_token_engines: dict[InstrumentId, set[AccountEngine]] = {}
        self.accounts: dict[str, AccountEngine] = {}
        self.token_engines: dict[InstrumentId, set[AccountEngine]] = {}
        self.markets: dict[str, Market] = {}
        self.market_by_iid: dict[InstrumentId, Market] = {}
        self.subscribed: set[str] = set()
        self.slate: Any = None  # record-only market slate (slate.py), preview only
        self._housekeeping: Optional[asyncio.Task] = None

    @property
    def queue_mode(self) -> str:
        return "queue_position" if self.queue_position else "no_queue_position"

    # ── accounts ────────────────────────────────────────────────────────────

    def get_or_create(self, account_id: str, starting_balance: float) -> AccountEngine:
        if not account_id or not math.isfinite(starting_balance) or starting_balance <= 0:
            raise VenueError(422, "paper_account_invalid")
        account = self.accounts.get(account_id)
        if account is None:
            if self.max_accounts is not None and len(self.accounts) >= self.max_accounts:
                raise VenueError(429, "account_limit_exceeded")
            account = AccountEngine(
                account_id,
                starting_balance,
                boot_id=self.boot_id,
                queue_position=self.queue_position,
                recorder=self.recorder,
                track_fill_events=self._track_fill_events,
                maker_rebate_enabled=self.maker_rebate_enabled,
            )
            self.accounts[account_id] = account
        elif account.starting_balance != starting_balance:
            raise VenueError(409, "account_seed_mismatch")
        if account.faulted is not None:
            raise VenueError(503, "paper_account_faulted")
        return account

    def get(self, account_id: str) -> AccountEngine:
        account = self.accounts.get(account_id)
        if account is None:
            raise VenueError(404, "account_not_found")
        return account

    # ── market identity and book readiness ─────────────────────────────────

    async def market(self, condition_id: str, deadline: Deadline) -> Market:
        key = condition_id.lower()
        cached = self.markets.get(key)
        if cached is not None:
            return cached
        record = await self.market_source(condition_id, deadline)
        market = Market.from_clob(record, condition_id)
        self.markets[key] = market
        for iid in market.iids:
            self.market_by_iid[iid] = market
        return market

    async def settle(self, deadline: Deadline) -> None:
        """COMMANDS_AT_RECEIPT: let the loop deliver every event the feed has
        already received before the caller applies its command."""
        while self.feed.pending() > 0:
            deadline.remaining()
            await asyncio.sleep(0)

    async def wait_ready(self, market: Market, deadline: Deadline) -> bool:
        """Subscribe both tokens and wait, within the deadline, until the
        shared book of each arrived since subscribe or the last gap. Returns
        True only right after a settle with no await pending, so the caller
        can apply its command before any later event."""
        market.last_used_ns = time.time_ns()
        cid = market.condition_id
        fresh = not self._feed_held(cid)
        started = time.monotonic()
        waited = False
        ready = False
        self.recorder.touch(market, feed_live=not fresh)
        try:
            if cid not in self.subscribed:
                if fresh:
                    self.feed.subscribe(list(market.iids))
                    self._mark_tokens("subscribe", market)
                self.subscribed.add(cid)
            while True:
                await self.settle(deadline)
                if all(self.feed.book_ready(i) for i in market.iids):
                    self.recorder.record_instruments(market, self.feed)
                    ready = True
                    return True
                waited = True
                try:
                    left = deadline.remaining()
                except TimeoutError:
                    return False
                if left <= 0.05:
                    return False
                await asyncio.sleep(0.05)
        finally:
            if fresh or waited:
                try:
                    self._log_book_wait(market, fresh=fresh, ready=ready, started=started)
                except Exception:  # noqa: BLE001 - a log line never replaces the admission's own outcome
                    log.debug("paper book wait log failed", exc_info=True)

    def _log_book_wait(self, market: Market, *, fresh: bool, ready: bool, started: float) -> None:
        """One line per admission that had to wait for a book (bug.5320): how
        long subscribe-to-first-book took, or how far it got before the
        deadline. Admissions whose books were already there log nothing."""
        log.log(
            logging.INFO if ready else logging.WARNING,
            "paper book wait",
            extra={
                "event": EVENT_BOOK_WAIT,
                "condition_id": market.condition_id,
                "fresh_subscribe": fresh,
                "ready": ready,
                "waited_ms": round((time.monotonic() - started) * 1000),
                "tokens_ready": sum(1 for i in market.iids if self.feed.book_ready(i)),
                "feed_pending": self.feed.pending(),
                "feed_subscribed": self.feed.health().get("subscribed"),
            },
        )

    def prepare(self, account: AccountEngine, market: Market) -> None:
        """Book start for both tokens of the market on this account's engine.
        Call only from a synchronous command section right after wait_ready."""
        if self._batch_queues:
            self.flush_replay_batch()
        if not all(self.feed.book_ready(i) for i in market.iids):
            raise VenueError(422, "paper_book_unavailable", "book_not_ready")
        account.ensure_tokens_batch(self.feed, market.iids)
        for iid in market.iids:
            self.token_engines.setdefault(iid, set()).add(account)
            if self._batching and self._catalog_lazy_dispatch:
                self._active_token_engines.setdefault(iid, set()).add(account)
        if account.faulted is not None:
            raise VenueError(503, "paper_account_faulted")
        market.last_used_ns = time.time_ns()

    # ── catalog-mode replay batching (live mode never sets _batching) ──────

    def begin_replay_batch(self) -> None:
        self._batching = True
        self._active_token_engines.clear()
        if not self._catalog_lazy_dispatch:
            return
        for iid, holders in list(self.token_engines.items()):
            active: set[AccountEngine] = set()
            for account in list(holders):
                if account.faulted is None and account.has_open_on(iid):
                    active.add(account)
                else:
                    holders.discard(account)
                    prev_epoch = account.epochs.pop(iid, None)
                    synced_seq = account._synced_book_seq.get(iid)
                    if prev_epoch is not None and synced_seq is not None and iid in account._book_loaded:
                        account._detached_book_state[iid] = (prev_epoch, synced_seq)
                    else:
                        account._detached_book_state.pop(iid, None)
            if active:
                self._active_token_engines[iid] = active
            if not holders:
                self.token_engines.pop(iid, None)

    def _flush_single_account(self, account: AccountEngine, queue: list[Any]) -> None:
        pending_seqs = self._pending_book_seq.pop(account, None)
        if queue and account.faulted is None:
            account.run_aligned(queue)
        if pending_seqs and account.faulted is None:
            for iid, seq in pending_seqs.items():
                account._synced_book_seq[iid] = seq

    def flush_replay_batch(self) -> None:
        if not self._batch_queues:
            self._pending_book_seq.clear()
            return
        pending = list(self._batch_queues.items())
        self._batch_queues.clear()
        for account, queue in pending:
            self._flush_single_account(account, queue)
        self._pending_book_seq.clear()

    def end_replay_batch(self) -> None:
        try:
            self.flush_replay_batch()
        finally:
            self._batching = False
            self._active_token_engines.clear()

    def on_unsubscribe(self, iid: InstrumentId, ts_ns: int) -> None:
        """Catalog-only: reclaim Nautilus OrderBook memory for idle accounts on unsubscribe."""
        if not self._catalog_lazy_dispatch:
            return
        self.flush_replay_batch()
        for account in list(self.accounts.values()):
            if iid in account._book_loaded and not account.has_open_on(iid):
                account.drop_book(iid, ts_ns)
                holders = self.token_engines.get(iid)
                if holders is not None:
                    holders.discard(account)
                    if not holders:
                        self.token_engines.pop(iid, None)
                active = self._active_token_engines.get(iid)
                if active is not None:
                    active.discard(account)
                    if not active:
                        self._active_token_engines.pop(iid, None)

    def _enqueue_aligned(self, account: AccountEngine, item: Any) -> None:
        if account.faulted is not None:
            return
        queue = self._batch_queues.get(account)
        if queue is None:
            queue = []
            self._batch_queues[account] = queue
        queue.append(item)

    def _align_shared_if_uniform(self, iid: InstrumentId, item: Any, holders: list[AccountEngine]) -> Optional[Any]:
        """When every active holder caches `ENGINE_PRICE_PRECISION`, align once
        and share the immutable item across all queues."""
        if not holders:
            return None
        for account in holders:
            if account.faulted is None and account.cached_precision(iid) != ENGINE_PRICE_PRECISION:
                return None
        return _align_item_for_precision(item, ENGINE_PRICE_PRECISION)

    # ── fan-out (called by the feed, on the owner loop) ────────────────────

    def _holders_for(self, iid: InstrumentId) -> set[AccountEngine] | None:
        if self._batching and self._catalog_lazy_dispatch:
            return self._active_token_engines.get(iid)
        return self.token_engines.get(iid)

    def on_deltas(self, deltas: OrderBookDeltas) -> None:
        self.recorder.deltas(deltas)
        raw_holders = self._holders_for(deltas.instrument_id)
        if not raw_holders:
            return
        holders = list(raw_holders)
        feed_seq = self.feed.book_seq(deltas.instrument_id) if hasattr(self.feed, "book_seq") else None
        if not self._batching:
            for account in holders:
                account.run([deltas])
                if feed_seq is not None and account.faulted is None:
                    account._synced_book_seq[deltas.instrument_id] = feed_seq
            return
        shared = self._align_shared_if_uniform(deltas.instrument_id, deltas, holders)
        for account in holders:
            if account.faulted is not None:
                continue
            self._enqueue_aligned(account, shared if shared is not None else account._align_item(deltas))
            if feed_seq is not None:
                acct_seqs = self._pending_book_seq.get(account)
                if acct_seqs is None:
                    acct_seqs = {}
                    self._pending_book_seq[account] = acct_seqs
                acct_seqs[deltas.instrument_id] = feed_seq

    def on_instrument(self, instrument: Any) -> None:
        self.recorder.instrument(instrument)
        if self._batching:
            self.flush_replay_batch()
        raw_holders = self._holders_for(instrument.id)
        if not raw_holders:
            return
        for account in list(raw_holders):
            account.run([instrument])

    def on_trade(self, trade: TradeTick) -> None:
        self.recorder.trade(trade)  # RECORD_RAW_ONLY: before the mirror
        raw_holders = self._holders_for(trade.instrument_id)
        holders = set(raw_holders) if raw_holders else set()
        if self._batching and self._catalog_lazy_dispatch:
            market = self.market_by_iid.get(trade.instrument_id)
            complement = market.complement(trade.instrument_id) if market is not None else None
            raw_mirror_holders = self._active_token_engines.get(complement) if complement is not None else None
            mirror_holders = set(raw_mirror_holders) if raw_mirror_holders else set()
            mirror = self._mirror(trade) if mirror_holders else None
            if mirror is None:
                mirror_holders = set()
        else:
            mirror = self._mirror(trade)
            mirror_holders = set(self.token_engines.get(mirror.instrument_id, ())) if mirror is not None else set()
        if not self._batching:
            for account in holders | mirror_holders:
                batch = []
                if account in holders:
                    batch.append(trade)
                if account in mirror_holders:
                    batch.append(mirror)
                account.run(batch)
            return
        all_holders = holders | mirror_holders
        if not all_holders:
            return
        trade_shared = self._align_shared_if_uniform(trade.instrument_id, trade, list(holders)) if holders else None
        mirror_shared = (
            self._align_shared_if_uniform(mirror.instrument_id, mirror, list(mirror_holders))
            if mirror is not None and mirror_holders
            else None
        )
        for account in all_holders:
            if account.faulted is not None:
                continue
            if account in holders:
                self._enqueue_aligned(account, trade_shared if trade_shared is not None else account._align_item(trade))
            if account in mirror_holders and mirror is not None:
                self._enqueue_aligned(
                    account, mirror_shared if mirror_shared is not None else account._align_item(mirror)
                )

    def _mirror(self, trade: TradeTick) -> Optional[TradeTick]:
        """Mint-match mirror (paper-venue-parity): the print also lands on the
        complement token at 1 - p with the opposite aggressor."""
        market = self.market_by_iid.get(trade.instrument_id)
        if market is None:
            return None
        complement = market.complement(trade.instrument_id)
        instrument = self.feed.instrument(complement)
        if instrument is None:
            return None
        price = 1.0 - trade.price.as_double()
        if not 0.0 < price < 1.0:
            return None
        aggressor = {
            AggressorSide.BUYER: AggressorSide.SELLER,
            AggressorSide.SELLER: AggressorSide.BUYER,
        }.get(trade.aggressor_side, AggressorSide.NO_AGGRESSOR)
        return TradeTick(
            instrument_id=complement,
            price=instrument.make_price(price),
            size=instrument.make_qty(trade.size.as_double()),
            aggressor_side=aggressor,
            trade_id=TradeId(f"{trade.trade_id.value}-m"[-36:]),
            ts_event=trade.ts_event,
            ts_init=trade.ts_init,
        )

    def on_gap(self, iids: list[InstrumentId]) -> None:
        for iid in iids:
            self.recorder.marker("gap", iid=iid, epoch=self.feed.epoch(iid), cause="feed")
        tainted = 0
        for iid in iids:
            for account in self.accounts.values():
                account._detached_book_state.pop(iid, None)
            for account in self.token_engines.get(iid, ()):
                tainted += account.taint_open(iid)
        log.warning(
            "market feed gap",
            extra={"event": EVENT_FEED_GAP, "tokens": len(iids), "tainted_orders": tainted},
        )

    def on_boot_stitch(
        self,
        feed: Any,
        new_state: Any,
        *,
        seamless_iids: set[InstrumentId],
        gapped_iids: set[InstrumentId],
        stale_iids: set[InstrumentId],
        snap_ts: int,
        boot_overlap_ok: bool,
    ) -> int:
        """Preserve accounts, cash, LONG positions, and fill history across a
        simulated catalog boot handoff. Seamless tokens reseed active engines
        in place; gapped/dropped tokens cancel resting orders to release locked
        cash and drop their books."""
        was_batching = self._batching
        self.flush_replay_batch()

        def _clear_account_token_meta(account: AccountEngine, iid: InstrumentId) -> None:
            account.epochs.pop(iid, None)
            account._synced_book_seq.pop(iid, None)
            account._detached_book_state.pop(iid, None)

        def _discard_holder(iid: InstrumentId, account: AccountEngine) -> None:
            holders = self.token_engines.get(iid)
            if holders is not None:
                holders.discard(account)
                if not holders:
                    self.token_engines.pop(iid, None)
            active = self._active_token_engines.get(iid)
            if active is not None:
                active.discard(account)
                if not active:
                    self._active_token_engines.pop(iid, None)

        for iid in stale_iids:
            ready_in_new = boot_overlap_ok and (
                iid in new_state.subscribed
                and iid in new_state.raw
                and iid in new_state.books
                and iid in new_state.instruments
            )
            for account in list(self.accounts.values()):
                _clear_account_token_meta(account, iid)
                if not ready_in_new and account.faulted is None and iid in account.instruments:
                    account.drop_book(iid, snap_ts)
                elif not ready_in_new:
                    account._book_loaded.discard(iid)
                _discard_holder(iid, account)
            self.token_engines.pop(iid, None)
            self._active_token_engines.pop(iid, None)

        for iid in seamless_iids:
            book = new_state.books[iid]
            new_seq = new_state.book_seq[iid]
            wire_ep = feed.epoch(iid)
            for account in list(self.accounts.values()):
                if account.faulted is not None:
                    continue
                if not account.has_open_on(iid):
                    _clear_account_token_meta(account, iid)
                    _discard_holder(iid, account)
                    continue
                account._ensure_instrument(feed, iid, min_ts_ns=snap_ts)
                if account.faulted is not None:
                    continue
                account.run([book.to_deltas_c(snap_ts, snap_ts)])
                if account.faulted is None:
                    account.epochs[iid] = wire_ep
                    account._book_loaded.add(iid)
                    account._detached_book_state.pop(iid, None)
                    account._synced_book_seq[iid] = new_seq
                    self.token_engines.setdefault(iid, set()).add(account)
                    if was_batching and self._catalog_lazy_dispatch:
                        self._active_token_engines.setdefault(iid, set()).add(account)

        canceled_orders = 0
        for iid in gapped_iids:
            for account in list(self.accounts.values()):
                if account.faulted is None:
                    for po in list(account.open_orders()):
                        if po.iid == iid and account.cancel(po):
                            canceled_orders += 1
                    if account.faulted is None:
                        account.drop_book(iid, snap_ts)
                    else:
                        _clear_account_token_meta(account, iid)
                        account._book_loaded.discard(iid)
                else:
                    _clear_account_token_meta(account, iid)
                    account._book_loaded.discard(iid)
            self.token_engines.pop(iid, None)
            self._active_token_engines.pop(iid, None)

        if was_batching:
            self.begin_replay_batch()
        return canceled_orders

    # ── upkeep ──────────────────────────────────────────────────────────────

    def housekeep(self) -> None:
        now = self.feed.now_ns()
        for account in list(self.accounts.values()):
            account.housekeep(now)
        idle_ns = MARKET_IDLE_UNSUBSCRIBE_SECONDS * 1_000_000_000
        wall = time.time_ns()
        for market in list(self.markets.values()):
            if market.condition_id not in self.subscribed or wall - market.last_used_ns < idle_ns:
                continue
            if any(a.has_open_on(i) for i in market.iids for a in self.token_engines.get(i, ())):
                continue
            # The recorder holds its own count: a token it holds stays on the
            # shared stream after the last account lets go.
            if not self.recorder.holds(market.condition_id):
                self.feed.unsubscribe(list(market.iids))
                self._mark_tokens("unsubscribe", market)
            self.subscribed.discard(market.condition_id)
            for iid in market.iids:
                for account in list(self.token_engines.pop(iid, ())):
                    account.drop_book(iid, now)
            log.info("market left the shared stream", extra={"event": EVENT_MARKET_UNSUBSCRIBED})
        rec_status = self.recorder.status() if self.recorder.enabled else {}
        log.info(
            "paper venue housekeeping",
            extra={
                "event": EVENT_HOUSEKEEPING,
                "accounts": len(self.accounts),
                "subscribed": len(self.subscribed),
                "markets_cached": len(self.markets),
                "feed_pending": self.feed.pending(),
                "recorder_buffer_depth": rec_status.get("buffer_depth", 0),
                **process_memory(),
            },
        )

    def _feed_held(self, condition_id: str) -> bool:
        return condition_id in self.subscribed or self.recorder.holds(condition_id)

    def _mark_tokens(self, kind: str, market: Market) -> None:
        for token, iid in zip(market.token_ids, market.iids):
            self.recorder.marker(
                kind, iid=iid, token_id=token, condition_id=market.condition_id, epoch=self.feed.epoch(iid)
            )

    def recorder_released(self, condition_id: str, reason: str = "") -> None:
        """The recorder let a market go (closed or TTL): leave the shared
        stream unless an account still holds it."""
        market = self.markets.get(condition_id)
        if self.slate is not None:
            market = self.slate.on_release(condition_id, reason) or market
        if market is None or condition_id in self.subscribed:
            return
        self.feed.unsubscribe(list(market.iids))
        self._mark_tokens("unsubscribe", market)

    def slate_hold(self, market: Market, *, hold_seconds: Optional[float] = None) -> bool:
        """Record-only hold for the slate: the recorder holds the market and
        the shared stream carries its tokens. No account engine is touched, so
        no account sees them, and `subscribed` (the account-held set that
        `/readyz` counts) is unchanged."""
        cid = market.condition_id
        if self.recorder.holds(cid):
            return False
        fresh = not self._feed_held(cid)
        if not self.recorder.touch(market, feed_live=not fresh, hold_seconds=hold_seconds):
            return False
        if fresh:
            try:
                self.feed.subscribe(list(market.iids))
            except Exception:  # noqa: BLE001 - feed not running: hold nothing
                self.slate_market_failed(market)
                return False
            self._mark_tokens("subscribe", market)
        return True

    def slate_market_failed(self, market: Market) -> None:
        self.recorder.release(market.condition_id, "slate_subscribe_failed")

    def account_holds_iid(self, iid: InstrumentId) -> bool:
        """True when an account holds this token (not only the recorder)."""
        market = self.market_by_iid.get(iid)
        return market is not None and market.condition_id in self.subscribed

    def account_token_count(self, feed_subscribed: int) -> int:
        """`/readyz` counts only account-held tokens: the feed's count minus
        tokens only the recorder holds."""
        return max(0, feed_subscribed - self.recorder.recorder_only_tokens(self.subscribed))

    def start(self, interval_s: float = 30.0) -> None:
        async def loop() -> None:
            while True:
                await asyncio.sleep(interval_s)
                try:
                    self.housekeep()
                except Exception:  # noqa: BLE001 - upkeep must never stop
                    log.exception("housekeeping failed", extra={"event": EVENT_HOUSEKEEPING})

        self._housekeeping = asyncio.get_running_loop().create_task(loop())

    def stop(self) -> None:
        if self._housekeeping is not None:
            self._housekeeping.cancel()
            self._housekeeping = None
