# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Cold-start instrument loading (task.1791071257).

NautilusTrader's data client auto-loads every instrument it has not seen in one
batch and wakes the waiting subscribes only when the batch is in, so the time
to the first book after a boot is the time to load the slate. The sidecar's
provider fetches each market once, several at a time. The CLOB record is the
real Bears-Bills market from the recorded tape; markets differ only in their
ids.
"""

from __future__ import annotations

import asyncio
import threading
import time
from typing import Any

import httpx
import pytest
from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_condition_id, get_polymarket_instrument_id
from nautilus_trader.adapters.polymarket.providers import PolymarketInstrumentProviderConfig
from nautilus_trader.common.component import LiveClock
from py_clob_client_v2.exceptions import PolyApiException

import live_feed
from tape_feed import TapeFeed


class FakeClob:
    """Stands in for the CLOB client: `get_market` runs on a worker thread, as
    the provider calls it, and records how many calls overlapped."""

    def __init__(self, record: dict[str, Any], markets: int, delay: float = 0.0, fail: dict[str, int] | None = None):
        self.record = record
        self.cids = [f"0x{n:064x}" for n in range(1, markets + 1)]
        self.delay = delay
        self.fail = fail or {}
        self.calls: list[str] = []
        self.inflight = 0
        self.max_inflight = 0
        self._lock = threading.Lock()

    def tokens(self, cid: str) -> list[str]:
        n = self.cids.index(cid)
        return [str(10**30 + n * 2), str(10**30 + n * 2 + 1)]

    def get_market(self, condition_id: str) -> dict[str, Any]:
        with self._lock:
            self.calls.append(condition_id)
            self.inflight += 1
            self.max_inflight = max(self.max_inflight, self.inflight)
        try:
            time.sleep(self.delay)
            if condition_id in self.fail:
                raise PolyApiException(httpx.Response(self.fail[condition_id], json={"error": "x"}))
            tokens = [{**t, "token_id": tid} for t, tid in zip(self.record["tokens"], self.tokens(condition_id))]
            return {**self.record, "condition_id": condition_id, "tokens": tokens}
        finally:
            with self._lock:
                self.inflight -= 1

    def ids(self) -> list[Any]:
        return [get_polymarket_instrument_id(c, t) for c in self.cids for t in self.tokens(c)]


def provider(clob: FakeClob) -> live_feed.PrefetchingInstrumentProvider:
    p = live_feed.PrefetchingInstrumentProvider(
        client=clob, clock=LiveClock(), config=PolymarketInstrumentProviderConfig()
    )

    async def no_gamma(market_infos):  # the Gamma fee read is a network call, not under test
        return None

    p._enrich_with_gamma_fee_schedules = no_gamma  # type: ignore[method-assign]
    return p


@pytest.fixture
def record() -> dict[str, Any]:
    return TapeFeed().market_record


def load(p, ids) -> set[str]:
    transient: set[str] = set()
    asyncio.run(p.load_ids_async(ids, transient_condition_ids=transient))
    return transient


def test_each_market_is_fetched_once_and_both_tokens_load(record):
    clob = FakeClob(record, markets=6)
    p = provider(clob)
    load(p, clob.ids())
    assert sorted(clob.calls) == sorted(clob.cids)
    assert all(p.find(i) is not None for i in clob.ids())


def test_fetches_overlap_up_to_the_limit(record):
    clob = FakeClob(record, markets=12, delay=0.05)
    p = provider(clob)
    started = time.monotonic()
    load(p, clob.ids())
    elapsed = time.monotonic() - started
    assert 2 <= clob.max_inflight <= live_feed.INSTRUMENT_LOAD_CONCURRENCY
    assert elapsed < 12 * 0.05 * 0.75  # one at a time would take 0.6 s
    assert all(p.find(i) is not None for i in clob.ids())


def test_pre_hydration_404_is_transient_and_the_rest_load(record):
    clob = FakeClob(record, markets=4)
    clob.fail = {clob.cids[2]: 404}
    p = provider(clob)
    transient = load(p, clob.ids())
    assert transient == {clob.cids[2]}
    assert all(p.find(i) is None for i in clob.ids() if get_polymarket_condition_id(i) == clob.cids[2])
    assert sum(p.find(i) is not None for i in clob.ids()) == 6


def test_other_fetch_failure_propagates_and_leaves_nothing_in_flight(record):
    clob = FakeClob(record, markets=6, delay=0.02)
    clob.fail = {clob.cids[1]: 429}
    p = provider(clob)
    with pytest.raises(PolyApiException):
        load(p, clob.ids())
    assert p._prefetch.get(None) is None


def test_overlapping_loads_each_get_every_instrument_and_share_the_cap(record):
    """A subscribe that misses while a batch is in flight starts the next
    batch before the first ends; neither may disturb the other's fetches."""
    clob = FakeClob(record, markets=24, delay=0.05)
    p = provider(clob)
    ids = clob.ids()
    first, second = ids[: 2 * 12], ids[2 * 12 :]

    async def both() -> None:
        a = asyncio.ensure_future(p.load_ids_async(first, transient_condition_ids=set()))
        await asyncio.sleep(0.06)
        await p.load_ids_async(second, transient_condition_ids=set())
        await a

    asyncio.run(both())
    assert sorted(clob.calls) == sorted(clob.cids)
    assert all(p.find(i) is not None for i in ids)
    assert clob.max_inflight <= live_feed.INSTRUMENT_LOAD_CONCURRENCY
