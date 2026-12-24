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
import json
import logging
import os
import secrets
import signal
import time
from typing import Any, Callable, Optional

from nautilus_trader.adapters.polymarket.common.gamma_markets import (
    list_markets as gamma_list_markets,
    normalize_gamma_market_to_clob_format,
)
from nautilus_trader.adapters.polymarket.common.retry import auto_load_retry_delay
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
from nautilus_trader.adapters.polymarket.http.errors import check_clob_response
from nautilus_trader.adapters.polymarket.providers import (
    PolymarketInstrumentProvider,
    PolymarketInstrumentProviderConfig,
)
from nautilus_trader.common.actor import Actor
from nautilus_trader.common.enums import LogColor
from nautilus_trader.config import ActorConfig, CacheConfig, LoggingConfig, TradingNodeConfig
from nautilus_trader.live.node import TradingNode
from nautilus_trader.model.enums import BookType
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.objects import Price

from instrument_loader import (
    AimdConcurrencyLimiter,
    InstrumentDiskCache,
    MarketMetadataLoader,
)

log = logging.getLogger("poly-paper-sidecar")

EVENT_FEED_STARTED = "adapter.paper_sidecar.feed_started"
EVENT_FEED_DOWN = "adapter.paper_sidecar.feed_down"
EVENT_FEED_UP = "adapter.paper_sidecar.feed_up"

CLIENT_NAME = "POLYMARKET"
MONITOR_INTERVAL_SECONDS = 1.0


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
        if changed:
            if isinstance(self._instrument_provider, AdaptiveInstrumentProvider):
                self._instrument_provider.invalidate_cache(get_polymarket_condition_id(instrument.id))
            if self.feed is not None:
                # NautilusTrader drops its local book and waits for a fresh
                # snapshot; admission waits for it too.
                self.feed.on_book_reset(instrument.id)

    # Polymarket publishes instrument updates (tick-size changes) without a
    # subscription; the actor's msgbus subscription is enough to receive them.
    async def _subscribe_instrument(self, command: Any) -> None:
        return None

    async def _unsubscribe_instrument(self, command: Any) -> None:
        return None

    async def _flush_pending_loads(self) -> None:
        """Stream each loaded market onto the WebSocket as soon as it resolves
        instead of blocking the entire batch behind the slowest fetch."""
        if not isinstance(self._instrument_provider, AdaptiveInstrumentProvider):
            await super()._flush_pending_loads()
            return
        await asyncio.sleep(self._config.auto_load_debounce_ms / 1000)

        pending = self._pending_instrument_loads
        self._pending_instrument_loads = {}
        self._auto_load_task = None
        if not pending:
            return

        self._log.info(
            f"Auto-loading {len(pending)} missing instrument(s) (streaming)",
            LogColor.BLUE,
        )

        max_retries = self._config.auto_load_max_retries
        base_secs = self._config.auto_load_retry_delay_initial_secs
        max_secs = self._config.auto_load_retry_delay_max_secs

        try:
            for attempt in range(max_retries + 1):
                if self._disconnecting:
                    return

                transient: set[str] = set()
                by_cid: dict[str, list[InstrumentId]] = {}
                for iid in pending:
                    by_cid.setdefault(get_polymarket_condition_id(iid).lower(), []).append(iid)
                dispatched: set[InstrumentId] = set()
                failed: set[InstrumentId] = set()

                def on_market_ready(cid: str) -> None:
                    if self._disconnecting:
                        return
                    for iid in by_cid.get(cid.lower(), ()):
                        fut = pending.get(iid)
                        if fut is None or fut.done():
                            continue
                        inst = self._instrument_provider.find(iid)
                        if inst is not None:
                            self._cache.add_instrument(inst)
                            self._handle_data(inst)
                            fut.set_result(None)
                            dispatched.add(iid)

                def on_market_error(cid: str, exc: BaseException) -> None:
                    if self._disconnecting:
                        return
                    for iid in by_cid.get(cid.lower(), ()):
                        fut = pending.get(iid)
                        if fut is not None and not fut.done():
                            fut.set_exception(exc)
                            failed.add(iid)

                try:
                    await self._instrument_provider.load_ids_streaming(
                        list(pending.keys()),
                        transient_condition_ids=transient,
                        on_market_ready=on_market_ready,
                        on_market_error=on_market_error,
                    )
                except Exception as e:
                    self._log.error(f"Auto-load batch failed: {e}")
                    for fut in pending.values():
                        if not fut.done():
                            fut.set_exception(e)
                    return

                remaining = {iid: fut for iid, fut in pending.items() if iid not in dispatched and iid not in failed}
                still_pending = self._dispatch_pending(remaining, transient)
                if not still_pending:
                    return
                if attempt >= max_retries:
                    self._resolve_exhausted(still_pending, max_retries)
                    return

                pending = still_pending
                delay = auto_load_retry_delay(attempt, base_secs=base_secs, max_secs=max_secs)
                self._log.info(
                    f"Auto-load retry {attempt + 1}/{max_retries} for "
                    f"{len(still_pending)} transient instrument(s) in {delay:.1f}s",
                    LogColor.YELLOW,
                )
                await asyncio.sleep(delay)
        except asyncio.CancelledError:
            for fut in pending.values():
                if not fut.done():
                    fut.cancel()
            raise


class _ClobHttpError(Exception):
    """Preserves HTTP status + `Retry-After` headers (py_clob_client_v2 discards them)."""

    def __init__(self, status_code: int, headers: Any = None, message: str = "") -> None:
        super().__init__(message or f"CLOB HTTP {status_code}")
        self.status_code = status_code
        self.headers = headers or {}


class AdaptiveInstrumentProvider(PolymarketInstrumentProvider):
    """NautilusTrader instrument provider backed by `MarketMetadataLoader`:
    L1 single-flight, L2 bounded disk cache, L3 Gamma keyset batch (100/call
    with inline `feeSchedule`), L4 CLOB fallback under AIMD concurrency."""

    def __init__(
        self,
        *args: Any,
        cache: Optional[InstrumentDiskCache] = None,
        limiter: Optional[AimdConcurrencyLimiter] = None,
        gamma_batch_fetch: Optional[Any] = None,
        clob_base_url: Optional[str] = None,
        use_http_client_for_clob: bool = False,
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._cache_store = cache if cache is not None else InstrumentDiskCache.from_environ(os.environ)
        self._limiter = limiter if limiter is not None else AimdConcurrencyLimiter()
        self._custom_gamma_fetch = gamma_batch_fetch
        self._clob_base_url = (clob_base_url or os.environ.get("POLYMARKET_CLOB_URL") or "https://clob.polymarket.com").rstrip("/")
        self._use_http_client_for_clob = use_http_client_for_clob
        self._gamma_cooldown_until = 0.0
        self._loader = MarketMetadataLoader(
            clob_fetch=self._fetch_clob_one,
            gamma_batch_fetch=self._fetch_gamma_batch,
            gamma_normalizer=normalize_gamma_market_to_clob_format,
            clob_enricher=self._enrich_one_fee_schedule,
            cache=self._cache_store,
            limiter=self._limiter,
        )

    def invalidate_cache(self, condition_id: str) -> None:
        self._cache_store.invalidate(condition_id)

    async def _fetch_gamma_batch(self, condition_ids: list[str]) -> list[dict[str, Any]]:
        if self._custom_gamma_fetch is not None:
            return await self._custom_gamma_fetch(condition_ids)
        if time.monotonic() < self._gamma_cooldown_until:
            return []
        try:
            return await gamma_list_markets(
                http_client=self._http_client,
                filters={"condition_ids": condition_ids},
            )
        except Exception:
            self._gamma_cooldown_until = time.monotonic() + 30.0
            raise

    async def _fetch_clob_one(self, condition_id: str) -> Optional[dict[str, Any]]:
        if self._use_http_client_for_clob and self._http_client is not None:
            # NT's Rust HttpClient preserves `resp.headers` (including Retry-After),
            # whereas py_clob_client_v2's PolyApiException discards the response.
            resp = await self._http_client.get(
                f"{self._clob_base_url}/markets/{condition_id}",
                timeout_secs=5,
            )
            if resp.status == 404:
                return None
            if resp.status != 200:
                raise _ClobHttpError(resp.status, headers=resp.headers)
            data = json.loads(resp.body)
            checked = check_clob_response(data)
            return checked if isinstance(checked, dict) else None
        response = await asyncio.to_thread(self._client.get_market, condition_id=condition_id)
        checked = check_clob_response(response)
        return checked if isinstance(checked, dict) else None

    async def _enrich_one_fee_schedule(self, record: dict[str, Any]) -> None:
        if self._custom_gamma_fetch is None and time.monotonic() < self._gamma_cooldown_until:
            return
        await self._enrich_with_gamma_fee_schedules([record])

    def _register_market(
        self,
        record: dict[str, Any],
        *,
        orig_cid: str,
        filter_is_active: bool,
        transient_condition_ids: set[str] | None,
    ) -> bool:
        try:
            active = record.get("active", True)
            closed = record.get("closed", False)
            if filter_is_active and (not active or closed):
                return False
            condition_id = record.get("condition_id")
            if not condition_id:
                self._log.warning(f"{orig_cid} was archived (no `condition_id`)")
                return False
            loaded = False
            for token_info in record.get("tokens", []):
                token_id = token_info.get("token_id")
                if not token_id:
                    self._log.warning(f"Market {condition_id} had an empty token")
                    if transient_condition_ids is not None:
                        transient_condition_ids.add(orig_cid)
                    continue
                outcome = token_info["outcome"]
                self._load_instrument(record, token_id, outcome)
                loaded = True
            return loaded
        except ValueError as e:
            self._log.error(f"Unable to parse market: {e}, {record}")
            return False

    async def load_ids_streaming(
        self,
        instrument_ids: list[InstrumentId],
        filters: dict | None = None,
        *,
        transient_condition_ids: set[str] | None = None,
        on_market_ready: Optional[Callable[[str], None]] = None,
        on_market_error: Optional[Callable[[str, BaseException], None]] = None,
    ) -> None:
        if not instrument_ids:
            return
        filter_is_active = filters.get("is_active", False) if filters else False
        by_cid: dict[str, list[InstrumentId]] = {}
        orig_case: dict[str, str] = {}
        for iid in instrument_ids:
            raw_cid = get_polymarket_condition_id(iid)
            key = raw_cid.lower()
            by_cid.setdefault(key, []).append(iid)
            orig_case.setdefault(key, raw_cid)

        missing_cids: list[str] = []
        for key, iids in by_cid.items():
            if all(self.find(i) is not None for i in iids):
                if on_market_ready is not None:
                    on_market_ready(orig_case[key])
            else:
                missing_cids.append(orig_case[key])

        if not missing_cids:
            return

        first_error: list[BaseException] = []

        def on_market(cid: str, record: Optional[dict[str, Any]], exc: Optional[BaseException]) -> None:
            if exc is not None:
                first_error.append(exc)
                if on_market_error is not None:
                    on_market_error(cid, exc)
                return
            if record is None:
                if transient_condition_ids is not None:
                    for iid in by_cid.get(cid.lower(), ()):
                        transient_condition_ids.add(get_polymarket_condition_id(iid))
                return
            if self._register_market(
                record,
                orig_cid=cid,
                filter_is_active=filter_is_active,
                transient_condition_ids=transient_condition_ids,
            ):
                if on_market_ready is not None:
                    on_market_ready(cid)

        await self._loader.load_many(missing_cids, on_market=on_market)
        if first_error and on_market_error is None:
            raise first_error[0]

    async def load_ids_async(
        self,
        instrument_ids: list[InstrumentId],
        filters: dict | None = None,
        *,
        transient_condition_ids: set[str] | None = None,
    ) -> None:
        if self._config.use_gamma_markets:
            await super().load_ids_async(
                instrument_ids, filters, transient_condition_ids=transient_condition_ids
            )
            return
        await self.load_ids_streaming(
            instrument_ids, filters, transient_condition_ids=transient_condition_ids
        )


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
        provider = AdaptiveInstrumentProvider(
            client=http_client,
            clock=clock,
            config=config.instrument_config,
            clob_base_url=config.base_url_http,
            use_http_client_for_clob=True,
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
            # bug.5331: default tick_capacity=10_000 retains ~295 B/tick across
            # 120 slate tokens (~350 MiB); sidecar reads only instrument & book.
            cache=CacheConfig(tick_capacity=1, bar_capacity=1, persist_account_events=False),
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
