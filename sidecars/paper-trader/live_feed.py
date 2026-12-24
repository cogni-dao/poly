# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
The one shared live market stream for hosted paper (task.1791071147).

A NautilusTrader `TradingNode` with only NautilusTrader's official Polymarket
data client (public market WebSocket, `compute_effective_deltas=True`). It
runs on the same asyncio loop as the HTTP server, so the actor callbacks that
fan events out to the account engines and the HTTP command handlers share one
thread (paper_engine "Threading").

The paper boundary holds: the data client gets throwaway placeholder
credentials generated in this process. It makes no authenticated call, holds
no CLOB or Privy secret, and the node has no execution client, so it can
never send a real order.

Poly adds only bookkeeping here: book-ready per token comes from the WebSocket
layer (first raw `book` message after subscribe, reconnect or tick-size
change), and a feed gap (disconnect or reconnect) bumps the token's epoch so
engines reseed and resting orders read unknown (UNKNOWN_NOT_ZERO).
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
import secrets
import signal
import time
from typing import Any, Optional

from nautilus_trader.adapters.polymarket.common.symbol import (
    get_polymarket_condition_id,
    get_polymarket_token_id,
)
from nautilus_trader.adapters.polymarket.config import PolymarketDataClientConfig
from nautilus_trader.adapters.polymarket.data import PolymarketDataClient
from nautilus_trader.adapters.polymarket.factories import (
    PolymarketLiveDataClientFactory,
    get_polymarket_http_client,
)
from nautilus_trader.adapters.polymarket.providers import (
    PolymarketInstrumentProvider,
    PolymarketInstrumentProviderConfig,
)
from nautilus_trader.common.actor import Actor
from nautilus_trader.config import ActorConfig, LoggingConfig, TradingNodeConfig
from nautilus_trader.live.node import TradingNode
from nautilus_trader.model.enums import BookType
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.objects import Price

log = logging.getLogger("poly-paper-sidecar")

EVENT_FEED_STARTED = "adapter.paper_sidecar.feed_started"
EVENT_FEED_DOWN = "adapter.paper_sidecar.feed_down"
EVENT_FEED_UP = "adapter.paper_sidecar.feed_up"

CLIENT_NAME = "POLYMARKET"
MONITOR_INTERVAL_SECONDS = 1.0
INSTRUMENT_LOAD_CONCURRENCY = 4


class PaperPolymarketDataClient(PolymarketDataClient):
    """NautilusTrader's Polymarket data client plus WebSocket-layer hooks.

    Overrides only observe: each calls the parent first and changes no data.
    """

    feed: Optional["LiveFeed"] = None

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        ws = self._ws_client
        parent_reconnect = ws._handle_reconnect

        def handle_reconnect(client_id: int) -> None:
            if self.feed is not None:
                self.feed.on_ws_reconnect(client_id)
            parent_reconnect(client_id)

        # The pyo3 WebSocket client calls `self._handle_reconnect(cid)` through
        # a lambda that looks the attribute up at call time.
        ws._handle_reconnect = handle_reconnect

    def _handle_book_snapshot(self, instrument: Any, ws_message: Any) -> None:
        super()._handle_book_snapshot(instrument, ws_message)
        if self.feed is not None and (ws_message.bids or ws_message.asks):
            self.feed.on_raw_book(instrument.id)

    def _handle_instrument_update(self, instrument: Any, ws_message: Any) -> None:
        changed = Price.from_str(ws_message.new_tick_size) != instrument.price_increment
        super()._handle_instrument_update(instrument, ws_message)
        if changed and self.feed is not None:
            # NautilusTrader drops its local book and waits for a fresh
            # snapshot; admission waits for it too.
            self.feed.on_book_reset(instrument.id)

    # Polymarket publishes instrument updates (tick-size changes) without a
    # subscription; the actor's msgbus subscription is enough to receive them.
    async def _subscribe_instrument(self, command: Any) -> None:
        return None

    async def _unsubscribe_instrument(self, command: Any) -> None:
        return None


class PrefetchingInstrumentProvider(PolymarketInstrumentProvider):
    """NautilusTrader's instrument provider, loading each market once and
    several markets at a time.

    The client auto-loads every instrument it has not seen in one batch: it
    fetches `GET /markets/{condition}` for each instrument id in turn (both
    tokens of a market fetch the same record) and wakes every waiting
    subscribe only after the whole batch is in. A cold sidecar that subscribes
    its slate (120 tokens) therefore sends no WebSocket subscribe until about
    120 sequential fetches finish. Here each market is fetched once, with at
    most `INSTRUMENT_LOAD_CONCURRENCY` fetches in flight across all loads; the
    parent still parses both tokens of every record, so the loaded instruments
    are the same.

    Loads can overlap (a subscribe that misses while a batch is in flight
    starts the next one), so the fetch tasks of one load live in a context
    variable, never on the provider.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._load_gate = asyncio.Semaphore(INSTRUMENT_LOAD_CONCURRENCY)
        self._prefetch: contextvars.ContextVar[dict[Any, "asyncio.Future[Any]"]] = contextvars.ContextVar(
            "paper_instrument_prefetch"
        )

    async def _load_markets_seq(
        self, instrument_ids: list[Any], filters: Any = None, *, transient_condition_ids: Any = None
    ) -> None:
        by_market: dict[str, Any] = {}
        for iid in instrument_ids:
            by_market.setdefault(get_polymarket_condition_id(iid), iid)
        firsts = list(by_market.values())

        async def fetch(iid: Any) -> Any:
            async with self._load_gate:
                return await super(PrefetchingInstrumentProvider, self)._fetch_market_for_load(
                    iid, transient_condition_ids=transient_condition_ids
                )

        tasks = {iid: asyncio.ensure_future(fetch(iid)) for iid in firsts}
        token = self._prefetch.set(tasks)
        try:
            await super()._load_markets_seq(firsts, filters, transient_condition_ids=transient_condition_ids)
        finally:
            self._prefetch.reset(token)
            for task in tasks.values():
                task.cancel()
            await asyncio.gather(*tasks.values(), return_exceptions=True)

    async def _fetch_market_for_load(self, instrument_id: Any, *, transient_condition_ids: Any) -> Any:
        task = self._prefetch.get({}).get(instrument_id)
        if task is None:
            return await super()._fetch_market_for_load(
                instrument_id, transient_condition_ids=transient_condition_ids
            )
        return await task


class PaperPolymarketDataClientFactory(PolymarketLiveDataClientFactory):
    created: Optional[PaperPolymarketDataClient] = None

    @staticmethod
    def create(loop, name, config, msgbus, cache, clock):  # type: ignore[override]
        # Same construction as PolymarketLiveDataClientFactory.create, with the
        # observing subclass in place of PolymarketDataClient.
        http_client = get_polymarket_http_client(
            private_key=config.private_key,
            signature_type=config.signature_type,
            funder=config.funder,
            api_key=config.api_key,
            api_secret=config.api_secret,
            passphrase=config.passphrase,
            base_url=config.base_url_http,
        )
        provider = PrefetchingInstrumentProvider(
            client=http_client,
            clock=clock,
            config=config.instrument_config,
        )
        client = PaperPolymarketDataClient(
            loop=loop,
            http_client=http_client,
            msgbus=msgbus,
            cache=cache,
            clock=clock,
            instrument_provider=provider,
            config=config,
            name=name,
        )
        PaperPolymarketDataClientFactory.created = client
        return client


class FanoutConfig(ActorConfig, frozen=True):
    pass


class FanoutActor(Actor):
    """Delivers every shared-stream event to the paper venue, in order."""

    def __init__(self, feed: "LiveFeed") -> None:
        super().__init__(FanoutConfig(component_id="PAPER-FANOUT"))
        self._feed = feed

    def on_order_book_deltas(self, deltas: Any) -> None:
        self._feed.venue.on_deltas(deltas)

    def on_trade_tick(self, tick: Any) -> None:
        self._feed.venue.on_trade(tick)

    def on_instrument(self, instrument: Any) -> None:
        self._feed.venue.on_instrument(instrument)


def _placeholder_credentials() -> dict[str, Any]:
    """Throwaway values the client constructor requires. Generated per
    process, never declared, never a secret, never used to authenticate."""
    return {
        "private_key": "0x" + secrets.token_hex(32),
        "funder": "0x" + secrets.token_hex(20),
        "api_key": "paper-placeholder",
        "api_secret": "cGFwZXItcGxhY2Vob2xkZXI=",
        "passphrase": "paper-placeholder",
    }


class LiveFeed:
    """`paper_engine.MarketFeed` over NautilusTrader's live Polymarket client."""

    def __init__(self, *, down_ready_seconds: float = 30.0) -> None:
        self.venue: Any = None
        self.down_ready_seconds = down_ready_seconds
        self.node: Optional[TradingNode] = None
        self.actor: Optional[FanoutActor] = None
        self.client: Optional[PaperPolymarketDataClient] = None
        self._run_task: Optional[asyncio.Task] = None
        self._monitor_task: Optional[asyncio.Task] = None
        self._raw_seen: set[InstrumentId] = set()
        self._epochs: dict[InstrumentId, int] = {}
        self._subscribed: dict[str, InstrumentId] = {}  # token id -> instrument id
        self._down_since: dict[int, float] = {}  # ws client id -> monotonic
        self._ever_connected: set[int] = set()  # ws client ids that were up once

    # ── lifecycle ───────────────────────────────────────────────────────────

    def attach(self, venue: Any) -> None:
        self.venue = venue

    async def start(self) -> None:
        loop = asyncio.get_running_loop()
        config = TradingNodeConfig(
            trader_id="PAPERFEED-001",
            logging=LoggingConfig(log_level="ERROR"),
            data_clients={
                CLIENT_NAME: PolymarketDataClientConfig(
                    **_placeholder_credentials(),
                    instrument_config=PolymarketInstrumentProviderConfig(),
                    update_instruments_interval_mins=None,
                    compute_effective_deltas=True,
                    ws_connection_initial_delay_secs=0.1,
                ),
            },
        )
        # NautilusTrader's kernel installs loop signal handlers when given a
        # loop; keep the HTTP server's handlers so SIGTERM still drains it.
        sigs = (signal.SIGTERM, signal.SIGINT, signal.SIGABRT)
        saved = {s: signal.getsignal(s) for s in sigs}
        self.node = TradingNode(config=config, loop=loop)
        for s in sigs:
            try:
                loop.remove_signal_handler(s)
            except (NotImplementedError, RuntimeError, ValueError):
                pass
            if saved[s] is not None:
                signal.signal(s, saved[s])
        self.actor = FanoutActor(self)
        self.node.trader.add_actor(self.actor)
        self.node.add_data_client_factory(CLIENT_NAME, PaperPolymarketDataClientFactory)
        self.node.build()
        self.client = PaperPolymarketDataClientFactory.created
        if self.client is not None:
            self.client.feed = self
        self._run_task = loop.create_task(self.node.run_async(), name="paper-feed-node")
        self._monitor_task = loop.create_task(self._monitor(), name="paper-feed-monitor")
        log.info("paper market feed started", extra={"event": EVENT_FEED_STARTED})

    async def stop(self) -> None:
        for task in (self._monitor_task,):
            if task is not None:
                task.cancel()
        if self.node is not None:
            try:
                await asyncio.wait_for(self.node.stop_async(), timeout=5)
            except Exception:  # noqa: BLE001 - best-effort shutdown
                log.warning("paper market feed stop failed", exc_info=True)

    # ── MarketFeed ──────────────────────────────────────────────────────────

    def now_ns(self) -> int:
        return time.time_ns()

    def _cache(self) -> Any:
        return self.node.kernel.cache if self.node is not None else None

    def instrument(self, iid: InstrumentId) -> Any:
        cache = self._cache()
        return cache.instrument(iid) if cache is not None else None

    def book(self, iid: InstrumentId) -> Any:
        cache = self._cache()
        return cache.order_book(iid) if cache is not None else None

    def book_ready(self, iid: InstrumentId) -> bool:
        return (
            get_polymarket_token_id(iid) in self._subscribed
            and iid in self._raw_seen
            and self.instrument(iid) is not None
            and self.book(iid) is not None
        )

    def epoch(self, iid: InstrumentId) -> int:
        return self._epochs.get(iid, 0)

    def pending(self) -> int:
        if self.node is None:
            return 0
        return self.node.kernel.data_engine.data_qsize()

    def _running(self) -> bool:
        return self.actor is not None and self.actor.is_running

    def subscribe(self, iids: list[InstrumentId]) -> None:
        if not self._running():
            raise RuntimeError("feed_not_running")
        for iid in iids:
            token = get_polymarket_token_id(iid)
            if token in self._subscribed:
                continue
            self._subscribed[token] = iid
            self._epochs[iid] = self._epochs.get(iid, 0) + 1
            self._raw_seen.discard(iid)
            self.actor.subscribe_instrument(iid)
            self.actor.subscribe_order_book_deltas(iid, book_type=BookType.L2_MBP)
            self.actor.subscribe_trade_ticks(iid)

    def unsubscribe(self, iids: list[InstrumentId]) -> None:
        for iid in iids:
            token = get_polymarket_token_id(iid)
            if self._subscribed.pop(token, None) is None:
                continue
            self._epochs[iid] = self._epochs.get(iid, 0) + 1
            self._raw_seen.discard(iid)
            if self._running():
                self.actor.unsubscribe_order_book_deltas(iid)
                self.actor.unsubscribe_trade_ticks(iid)
                self.actor.unsubscribe_instrument(iid)

    def health(self) -> dict[str, Any]:
        """`down_seconds` covers only WebSocket clients that carry at least one
        account-held token: a down connection that carries only record-only
        slate tokens never makes `/readyz` fail."""
        now = time.monotonic()
        down = max((now - t for c, t in self._down_since.items() if self._carries_account_token(c)), default=0.0)
        return {
            "running": self._running(),
            "connected": not self._down_since,
            "down_seconds": round(down, 3),
            "subscribed": len(self._subscribed),
        }

    def _carries_account_token(self, client_id: int) -> bool:
        holds = getattr(self.venue, "account_holds_iid", None)
        ws = self.client._ws_client if self.client is not None else None
        if holds is None or ws is None:
            return True
        try:
            tokens = list(ws._client_subscriptions.get(client_id, []))
        except AttributeError:
            return True  # NautilusTrader changed its internals: count the client, never 500 /readyz
        for token in tokens:
            iid = self._subscribed.get(token)
            if iid is not None and holds(iid):
                return True
        return False

    # ── WebSocket-layer signals ─────────────────────────────────────────────

    def _mark(self, kind: str, iid: Optional[InstrumentId] = None, **detail: Any) -> None:
        """Feed marker for the market-tape recorder (hosted-market-tape);
        append-only, a no-op when recording is off."""
        recorder = getattr(self.venue, "recorder", None)
        if recorder is None or not recorder.enabled:
            return
        recorder.marker(
            kind,
            iid=iid,
            token_id=get_polymarket_token_id(iid) if iid is not None else "",
            epoch=self._epochs.get(iid, 0) if iid is not None else None,
            **detail,
        )

    def on_raw_book(self, iid: InstrumentId) -> None:
        if get_polymarket_token_id(iid) in self._subscribed:
            self._raw_seen.add(iid)
            self._mark("raw_book", iid)

    def on_book_reset(self, iid: InstrumentId) -> None:
        self._raw_seen.discard(iid)
        self._mark("book_reset", iid, cause="tick_size_change")

    def _client_tokens(self, client_id: int) -> list[InstrumentId]:
        ws = self.client._ws_client if self.client is not None else None
        tokens = list(ws._client_subscriptions.get(client_id, [])) if ws is not None else []
        return [self._subscribed[t] for t in tokens if t in self._subscribed]

    def _gap(self, iids: list[InstrumentId]) -> None:
        if not iids:
            return
        for iid in iids:
            self._raw_seen.discard(iid)
            self._epochs[iid] = self._epochs.get(iid, 0) + 1
        if self.venue is not None:
            self.venue.on_gap(iids)

    def on_ws_reconnect(self, client_id: int) -> None:
        # A reconnect means frames were lost, even when the drop was shorter
        # than the monitor interval. Resubscribe sends a fresh `book` per token.
        if client_id not in self._down_since:
            self._gap(self._client_tokens(client_id))
        self._down_since.pop(client_id, None)
        self._ever_connected.add(client_id)
        self._mark("reconnect", ws_client=client_id)
        log.info("paper market feed reconnected", extra={"event": EVENT_FEED_UP, "ws_client": client_id})

    async def _monitor(self) -> None:
        while True:
            await asyncio.sleep(MONITOR_INTERVAL_SECONDS)
            try:
                self._check_clients()
            except Exception:  # noqa: BLE001 - monitoring must never stop
                log.warning("paper market feed monitor failed", exc_info=True)

    def _check_clients(self) -> None:
        if self.client is None:
            return
        ws = self.client._ws_client
        for client_id, subs in list(ws._client_subscriptions.items()):
            if not subs:
                self._down_since.pop(client_id, None)
                continue
            conn = ws._clients.get(client_id)
            active = conn is not None and conn.is_active()
            if active:
                self._ever_connected.add(client_id)
                if client_id in self._down_since:
                    self._down_since.pop(client_id, None)
                    log.info("paper market feed up", extra={"event": EVENT_FEED_UP, "ws_client": client_id})
                continue
            if client_id not in self._down_since:
                self._down_since[client_id] = time.monotonic()
                if client_id in self._ever_connected:
                    # A connection that was up and dropped: a gap. A first
                    # connect still in progress is not one (no book yet).
                    self._gap(self._client_tokens(client_id))
                log.warning("paper market feed down", extra={"event": EVENT_FEED_DOWN, "ws_client": client_id})
        for client_id in list(self._down_since):
            if client_id not in ws._client_subscriptions:
                self._down_since.pop(client_id, None)
