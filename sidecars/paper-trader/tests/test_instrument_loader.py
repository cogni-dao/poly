# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Tests for the 4-layer scalable instrument loader (task.1791071257):
L1 single-flight coalescing, L2 bounded atomic disk cache, L3 Gamma keyset
batch-first, L4 CLOB AIMD adaptive concurrency, and streaming WS dispatch."""

from __future__ import annotations

import asyncio
import email.utils
import json
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from nautilus_trader.adapters.polymarket.common.symbol import (
    get_polymarket_condition_id,
    get_polymarket_instrument_id,
)
from nautilus_trader.adapters.polymarket.providers import PolymarketInstrumentProviderConfig
from nautilus_trader.common.component import LiveClock
from py_clob_client_v2.exceptions import PolyApiException

import instrument_loader as il
import live_feed
from tape_feed import TapeFeed


# ── Pure AIMD & Retry-After unit tests ──────────────────────────────────────


def test_derive_max_concurrency_bounds():
    ceiling = il.derive_max_concurrency()
    assert il.INITIAL_CONCURRENCY <= ceiling <= il.HARD_CONCURRENCY_CAP


def test_parse_retry_after_delta_and_http_date():
    assert il.parse_retry_after("2.5") == 2.5
    assert il.parse_retry_after("999", max_seconds=10.0) == 10.0
    assert il.parse_retry_after("-3") == 0.0
    assert il.parse_retry_after("") is None
    assert il.parse_retry_after("not-a-date") is None
    now = 1_700_000_000.0
    future_hdr = email.utils.formatdate(now + 4.0, usegmt=True)
    parsed = il.parse_retry_after(future_hdr, now_wall=now)
    assert parsed is not None and 3.0 <= parsed <= 5.0


def test_aimd_ramps_additively_and_halves_with_retry_after():
    now = {"t": 100.0}
    sleeps: list[float] = []

    async def fake_sleep(s: float) -> None:
        sleeps.append(s)
        now["t"] += s

    lim = il.AimdConcurrencyLimiter(
        initial=2, max_window=6, clock=lambda: now["t"], sleep=fake_sleep, rand=lambda: 1.0
    )
    assert lim.window == 2
    # Additive increase: one clean window (2 completions) ramps 2 -> 3.
    lim.record_success()
    assert lim.window == 2
    lim.record_success()
    assert lim.window == 3
    # Three more clean completions ramp 3 -> 4.
    for _ in range(3):
        lim.record_success()
    assert lim.window == 4
    # Multiplicative decrease on throttle: 4 -> 2, honors Retry-After=3.0.
    delay = lim.record_throttle(retry_after=3.0)
    assert delay == 3.0 and lim.window == 2
    # Waiting acquirer sleeps out the shared Retry-After pause.
    async def acquire_release() -> None:
        async with lim:
            pass

    asyncio.run(acquire_release())
    assert sleeps and sleeps[0] == pytest.approx(3.0)
    # Consecutive throttles without Retry-After double exponentially (strike 2=1.0, strike 3=2.0).
    d1 = lim.record_throttle(retry_after=None)
    assert lim.window == 1 and d1 == pytest.approx(1.0)
    d2 = lim.record_throttle(retry_after=None)
    assert lim.window == 1 and d2 == pytest.approx(2.0)


# ── Bounded atomic disk cache unit tests ────────────────────────────────────


def test_disk_cache_hit_expiry_corruption_and_bounds(tmp_path: Path):
    clock = {"now": 1_000.0}
    cache = il.InstrumentDiskCache(
        str(tmp_path / "cache"),
        ttl_seconds=60.0,
        max_entries=3,
        max_bytes=4096,
        wall=lambda: clock["now"],
    )
    cid1 = "0x" + "11" * 32
    payload = {
        "condition_id": cid1,
        "minimum_tick_size": 0.01,
        "question": "Q",
        "tokens": [],
        "_gamma_original": {"feeSchedule": {"rate": 0.05}, "giant": "x" * 2000},
    }
    assert cache.get(cid1) is None
    assert cache.put(cid1, payload) is True
    # _gamma_original stripped; feeSchedule promoted.
    hit = cache.get(cid1)
    assert hit is not None
    assert "_gamma_original" not in hit
    assert hit["feeSchedule"] == {"rate": 0.05}
    # Corrupt file is purged cleanly.
    path = cache._path_for(cid1)
    path.write_text("{corrupt", encoding="utf-8")
    assert cache.get(cid1) is None
    assert not path.exists()
    # TTL expiration removes stale entries.
    assert cache.put(cid1, {"condition_id": cid1, "tokens": []}) is True
    clock["now"] += 61.0
    assert cache.get(cid1) is None
    # Bound by max_entries evicts oldest entries.
    for i in range(5):
        cid = f"0x{i + 1:064x}"
        assert cache.put(cid, {"condition_id": cid, "tokens": []}) is True
        time.sleep(0.01)
    files = list((tmp_path / "cache").glob("*.json"))
    assert len(files) == 3


# ── Orchestrator: L1 single-flight + L2 cache + L3 Gamma + L4 AIMD + streaming


class FakeClob:
    def __init__(
        self,
        record: dict[str, Any],
        markets: int,
        delay: float = 0.0,
        per_cid_delay: dict[str, float] | None = None,
        fail: dict[str, list[tuple[int, dict[str, str]]]] | None = None,
    ):
        self.record = record
        self.cids = [f"0x{n:064x}" for n in range(1, markets + 1)]
        self.delay = delay
        self.per_cid_delay = per_cid_delay or {}
        self.fail = {k: list(v) for k, v in (fail or {}).items()}
        self.calls: list[str] = []
        self.inflight = 0
        self.max_inflight = 0
        self._lock = threading.Lock()

    def tokens(self, cid: str) -> list[str]:
        n = self.cids.index(cid)
        return [str(10**30 + n * 2), str(10**30 + n * 2 + 1)]

    def make_clob_record(self, cid: str) -> dict[str, Any]:
        tokens = [{**t, "token_id": tid} for t, tid in zip(self.record["tokens"], self.tokens(cid))]
        return {**self.record, "condition_id": cid, "tokens": tokens}

    def make_gamma_record(self, cid: str) -> dict[str, Any]:
        tokens = self.tokens(cid)
        outcomes = [t["outcome"] for t in self.record["tokens"]]
        return {
            "conditionId": cid,
            "question": self.record["question"],
            "slug": "test-market",
            "orderPriceMinTickSize": self.record["minimum_tick_size"],
            "orderMinSize": 5,
            "clobTokenIds": json.dumps(tokens),
            "outcomes": json.dumps(outcomes),
            "outcomePrices": json.dumps(["0.5", "0.5"]),
            "active": True,
            "closed": False,
            "enableOrderBook": True,
            "endDate": self.record["end_date_iso"],
            "feeSchedule": {"exponent": 1, "rate": 0.05, "takerOnly": True, "rebateRate": 0.15},
        }

    def get_market(self, condition_id: str) -> dict[str, Any]:
        with self._lock:
            self.calls.append(condition_id)
            self.inflight += 1
            self.max_inflight = max(self.max_inflight, self.inflight)
        try:
            time.sleep(self.per_cid_delay.get(condition_id, self.delay))
            queue = self.fail.get(condition_id)
            if queue:
                status, headers = queue.pop(0)
                raise PolyApiException(httpx.Response(status, json={"error": "x"}, headers=headers))
            return self.make_clob_record(condition_id)
        finally:
            with self._lock:
                self.inflight -= 1

    def ids(self) -> list[Any]:
        return [get_polymarket_instrument_id(c, t) for c in self.cids for t in self.tokens(c)]


def make_provider(
    clob: FakeClob,
    *,
    cache: il.InstrumentDiskCache | None = None,
    limiter: il.AimdConcurrencyLimiter | None = None,
    gamma_batch_fetch=None,
) -> live_feed.AdaptiveInstrumentProvider:
    p = live_feed.AdaptiveInstrumentProvider(
        client=clob,
        clock=LiveClock(),
        config=PolymarketInstrumentProviderConfig(),
        cache=cache or il.InstrumentDiskCache(None),
        limiter=limiter or il.AimdConcurrencyLimiter(initial=2, max_window=6),
        gamma_batch_fetch=gamma_batch_fetch,
    )

    async def no_gamma_fee(market_infos):
        return None

    p._enrich_with_gamma_fee_schedules = no_gamma_fee  # type: ignore[method-assign]
    return p


@pytest.fixture
def record() -> dict[str, Any]:
    return TapeFeed().market_record


def test_gamma_batch_loads_all_markets_in_one_call_with_fee_schedule(record, tmp_path):
    clob = FakeClob(record, markets=6)
    gamma_calls: list[list[str]] = []

    async def fake_gamma(cids: list[str]) -> list[dict[str, Any]]:
        gamma_calls.append(list(cids))
        return [clob.make_gamma_record(c) for c in cids]

    cache = il.InstrumentDiskCache(str(tmp_path / "c"), ttl_seconds=600.0)
    p = make_provider(clob, cache=cache, gamma_batch_fetch=fake_gamma)
    ready: list[str] = []
    asyncio.run(p.load_ids_streaming(clob.ids(), on_market_ready=ready.append))
    assert len(gamma_calls) == 1 and len(gamma_calls[0]) == 6
    assert clob.calls == []  # zero CLOB fallback calls needed
    assert sorted(ready) == sorted(clob.cids)
    assert all(p.find(i) is not None for i in clob.ids())
    # Fee schedule preserved inline from Gamma.
    inst = p.find(clob.ids()[0])
    assert float(inst.taker_fee) == pytest.approx(0.05)

    # Second cold provider hits L2 disk cache with zero network calls.
    p2 = make_provider(clob, cache=cache, gamma_batch_fetch=fake_gamma)
    asyncio.run(p2.load_ids_streaming(clob.ids()))
    assert len(gamma_calls) == 1 and clob.calls == []
    assert all(p2.find(i) is not None for i in clob.ids())


def test_gamma_incomplete_record_falls_back_to_clob_without_default_tick(record):
    clob = FakeClob(record, markets=3)

    async def partial_gamma(cids: list[str]) -> list[dict[str, Any]]:
        # Market 0 valid; market 1 missing orderPriceMinTickSize; market 2 omitted.
        m0 = clob.make_gamma_record(cids[0])
        m1 = clob.make_gamma_record(cids[1])
        m1.pop("orderPriceMinTickSize")
        return [m0, m1]

    p = make_provider(clob, gamma_batch_fetch=partial_gamma)
    asyncio.run(p.load_ids_streaming(clob.ids()))
    assert sorted(clob.calls) == sorted([clob.cids[1], clob.cids[2]])
    assert all(p.find(i) is not None for i in clob.ids())


def test_streaming_dispatches_fast_market_before_slow_market_finishes(record):
    clob = FakeClob(record, markets=2)
    clob.per_cid_delay = {clob.cids[0]: 0.01, clob.cids[1]: 0.30}

    async def no_gamma(cids):
        return []

    p = make_provider(clob, gamma_batch_fetch=no_gamma)
    events: list[tuple[str, float]] = []
    t0 = time.monotonic()

    asyncio.run(
        p.load_ids_streaming(
            clob.ids(),
            on_market_ready=lambda cid: events.append((cid, time.monotonic() - t0)),
        )
    )
    assert len(events) == 2
    assert events[0][0] == clob.cids[0]
    assert events[1][0] == clob.cids[1]
    assert events[1][1] - events[0][1] >= 0.15


def test_single_flight_coalesces_overlapping_loads_with_disk_cache_enabled(record, tmp_path):
    clob = FakeClob(record, markets=8, delay=0.04)

    async def no_gamma(cids):
        return []

    cache = il.InstrumentDiskCache(str(tmp_path / "sf"), ttl_seconds=600.0)
    p = make_provider(clob, cache=cache, gamma_batch_fetch=no_gamma)
    ids = clob.ids()

    async def run():
        await asyncio.gather(
            p.load_ids_streaming(ids),
            p.load_ids_streaming(ids),
        )

    asyncio.run(run())
    assert sorted(clob.calls) == sorted(clob.cids)  # each condition fetched once
    assert p._loader.stats.coalesced >= 1
    assert all(p.find(i) is not None for i in ids)


def test_poly_api_exception_without_status_code_and_invalid_gamma_tick():
    class PolyApiException(Exception):
        status_code = None

    class HttpError(Exception):
        pass

    class HttpTimeoutError(Exception):
        pass

    assert il.is_congestion_error(PolyApiException("Request exception!")) is True
    assert il.is_congestion_error(HttpError("connect failed")) is True
    assert il.is_congestion_error(HttpTimeoutError("timed out")) is True
    for bad_tick in (None, False, "", 0, -0.01, float("nan")):
        gm = {
            "conditionId": "0x" + "1" * 64,
            "question": "Q",
            "orderPriceMinTickSize": bad_tick,
            "clobTokenIds": '["1","2"]',
            "outcomes": '["A","B"]',
        }
        assert il.normalize_and_validate_gamma_market(gm, lambda m: m) is None


def test_http_client_clob_path_honors_lowercase_retry_after_and_retries_http_error(record):
    class HttpError(Exception):
        pass

    class FakeResp:
        def __init__(self, status: int, body: bytes, headers: dict[str, str] | None = None):
            self.status = status
            self.body = body
            self.headers = headers or {}

    clob = FakeClob(record, markets=2)
    c0, c1 = clob.cids[0], clob.cids[1]
    attempts: dict[str, int] = {c0: 0, c1: 0}

    class FakeHttpClient:
        async def get(self, url: str, timeout_secs: int = 5):
            cid = url.rsplit("/", 1)[-1]
            attempts[cid] += 1
            if cid == c0 and attempts[cid] == 1:
                raise HttpError("transient connect reset")
            if cid == c1 and attempts[cid] == 1:
                return FakeResp(429, b"{}", {"retry-after": "0.15"})
            return FakeResp(200, json.dumps(clob.make_clob_record(cid)).encode("utf-8"))

    async def no_gamma(cids):
        return []

    lim = il.AimdConcurrencyLimiter(initial=4, max_window=6)
    p = live_feed.AdaptiveInstrumentProvider(
        client=clob,
        clock=LiveClock(),
        config=PolymarketInstrumentProviderConfig(),
        cache=il.InstrumentDiskCache(None),
        limiter=lim,
        gamma_batch_fetch=no_gamma,
        clob_base_url="https://clob.example",
        use_http_client_for_clob=True,
    )
    p._http_client = FakeHttpClient()  # type: ignore[assignment]

    async def no_fee(market_infos):
        return None

    p._enrich_with_gamma_fee_schedules = no_fee  # type: ignore[method-assign]
    t0 = time.monotonic()
    asyncio.run(p.load_ids_streaming(clob.ids()))
    elapsed = time.monotonic() - t0
    assert attempts == {c0: 2, c1: 2}
    assert lim._throttles == 2
    assert elapsed >= 0.12
    assert all(p.find(i) is not None for i in clob.ids())


def test_load_many_cleans_inflight_on_cancel_and_callback_error():
    cids = [f"0x{i:064x}" for i in range(1, 3)]

    async def test_cancel_and_err() -> None:
        gate = asyncio.Event()

        async def blocking_clob(cid: str):
            gate.set()
            await asyncio.sleep(5.0)
            return {"condition_id": cid, "tokens": []}

        loader = il.MarketMetadataLoader(clob_fetch=blocking_clob)
        task = asyncio.create_task(loader.load_many(cids, on_market=lambda c, r, e: None))
        await asyncio.wait_for(gate.wait(), timeout=1.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert loader._inflight == {}

        # Callback raising in Gamma batch must still clear remaining `_inflight` futures.
        async def gamma_two(batch: list[str]):
            return [
                {
                    "conditionId": batch[0],
                    "question": "Q",
                    "orderPriceMinTickSize": 0.01,
                    "clobTokenIds": '["1","2"]',
                    "outcomes": '["A","B"]',
                }
            ]

        def boom(cid: str, rec: Any, exc: Any) -> None:
            raise RuntimeError("callback boom")

        loader2 = il.MarketMetadataLoader(
            clob_fetch=blocking_clob,
            gamma_batch_fetch=gamma_two,
            gamma_normalizer=lambda gm: {
                "condition_id": gm["conditionId"],
                "minimum_tick_size": gm["orderPriceMinTickSize"],
                "tokens": [{"token_id": "1", "outcome": "A"}, {"token_id": "2", "outcome": "B"}],
            },
        )
        with pytest.raises(RuntimeError, match="callback boom"):
            await loader2.load_many(cids, on_market=boom)
        assert loader2._inflight == {}

    asyncio.run(test_cancel_and_err())


def test_clob_404_is_transient_and_429_honors_retry_after_header(record):
    class HeaderError(Exception):
        def __init__(self, code: int, headers: dict[str, str]):
            self.status_code = code
            self.headers = headers

    cids = [f"0x{n:064x}" for n in range(1, 4)]
    failed_once = {cids[2]}

    async def clob_fetch(cid: str):
        if cid == cids[1]:
            raise HeaderError(404, {})
        if cid in failed_once:
            failed_once.remove(cid)
            raise HeaderError(429, {"Retry-After": "0.15"})
        return {"condition_id": cid, "question": "Q", "minimum_tick_size": 0.01, "tokens": []}

    lim = il.AimdConcurrencyLimiter(initial=4, max_window=6)
    loader = il.MarketMetadataLoader(clob_fetch=clob_fetch, limiter=lim)
    got: dict[str, bool] = {}
    t0 = time.monotonic()
    asyncio.run(loader.load_many(cids, on_market=lambda c, r, e: got.__setitem__(c, r is not None)))
    elapsed = time.monotonic() - t0
    assert got == {cids[0]: True, cids[1]: False, cids[2]: True}
    assert loader.stats.transient_404 == 1
    assert lim._throttles == 1
    assert lim.window <= 3
    assert elapsed >= 0.12  # actually waited out Retry-After: 0.15


def test_clob_404_is_transient_and_429_retries_with_aimd_backoff(record):
    clob = FakeClob(record, markets=3)
    clob.fail = {
        clob.cids[1]: [(404, {})],
        clob.cids[2]: [(429, {"Retry-After": "0.05"})],
    }

    async def no_gamma(cids):
        return []

    lim = il.AimdConcurrencyLimiter(initial=4, max_window=6)
    p = make_provider(clob, limiter=lim, gamma_batch_fetch=no_gamma)
    transient: set[str] = set()
    asyncio.run(p.load_ids_streaming(clob.ids(), transient_condition_ids=transient))
    assert transient == {clob.cids[1]}
    assert lim._throttles == 1
    assert lim.window <= 3  # halved on 429 before ramping
    assert all(p.find(i) is not None for i in clob.ids() if get_polymarket_condition_id(i) != clob.cids[1])
