# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Market-tape recorder (task.1791071223, hub design `hosted-market-tape`).

The recorded real NFL tape drives a real `Venue` with a `Recorder` writing a
`file://` catalog in a temp dir. Reads go back through NautilusTrader's own
`ParquetDataCatalog` and pyarrow, so the tests prove what a backtest would read.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from pathlib import Path
from typing import Any

import pyarrow.dataset as ds
import pytest
from fastapi.testclient import TestClient
from nautilus_trader.persistence.catalog import ParquetDataCatalog

import paper_engine as pe
import recorder as rec
import server
from tape_feed import TapeFeed

BOOT = "0123456789ab"
ENV = "test"


class Budget:
    def __init__(self, seconds: float = 5.0) -> None:
        self.until = time.time() + seconds

    def remaining(self) -> float:
        left = self.until - time.time()
        if left <= 0:
            raise TimeoutError("budget spent")
        return left


def at(feed: TapeFeed, seconds: float) -> int:
    return feed.frames[0][0] + int(seconds * 1e9)


def make_recorder(tmp_path: Path, **overrides: Any) -> rec.Recorder:
    base = dict(
        flush_seconds=3600.0,
        flush_events=10**9,
        maintain_seconds=3600.0,
    )
    config = rec.RecorderConfig(uri=f"file://{tmp_path}", env=ENV, boot_id=BOOT, **{**base, **overrides})
    return rec.Recorder(config)


def make_venue(recorder: rec.Recorder):
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    venue = pe.Venue(feed, source, boot_id=BOOT, queue_position=True, recorder=recorder)
    feed.attach(venue)
    return feed, venue


async def touch(feed: TapeFeed, venue: pe.Venue) -> pe.Market:
    """First touch the way an order does it: wait_ready subscribes and holds
    the market, the tape delivers the first books, wait_ready returns."""
    market = await venue.market(feed.market_record["condition_id"], Budget())
    task = asyncio.ensure_future(venue.wait_ready(market, Budget()))
    await asyncio.sleep(0)
    feed.play_until(feed.first_ns("book") + 1)
    assert await task is True
    return market


def table_rows(root: str, name: str) -> list[dict[str, Any]]:
    path = Path(root) / "tables" / name
    if not path.exists():
        return []
    return ds.dataset(str(path), format="parquet").to_table().sort_by("seq").to_pylist()


def catalog_of(recorder: rec.Recorder) -> ParquetDataCatalog:
    return ParquetDataCatalog(recorder._root)


def all_seqs(root: str) -> list[int]:
    seqs: list[int] = []
    for name in (rec.TABLE_MARKERS, rec.TABLE_COMMANDS, rec.TABLE_FILLS):
        seqs += [r["seq"] for r in table_rows(root, name)]
    return seqs


def test_records_the_nfl_tape_and_reads_back_with_equal_counts(tmp_path):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 70))
        await recorder.flush()  # a mid-tape flush, then the shutdown flush
        feed.play_until(feed.frames[-1][0])
        await recorder.stop()

    asyncio.run(scenario())

    catalog = catalog_of(recorder)
    assert feed.emitted_deltas > 5_000 and len(feed.trades) > 10
    assert len(catalog.order_book_deltas()) == feed.emitted_deltas
    assert len(catalog.trade_ticks()) == len(feed.trades)
    assert len(catalog.instruments()) == 2  # one per token at first touch

    # Raw events only: the complement mirror never reached the catalog.
    recorded = {str(t.trade_id) for t in catalog.trade_ticks()}
    assert recorded == {str(t.trade_id) for t in feed.trades}
    assert not any(tid.endswith("-m") for tid in recorded)

    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    kinds = [m["kind"] for m in markers]
    assert kinds[0] == "boot_start" and kinds[-1] == "boot_end"
    assert kinds.count("subscribe") == 2 and kinds.count("raw_book") >= 2
    seqs = all_seqs(recorder._root)
    assert len(seqs) == len(set(seqs))
    assert [m["seq"] for m in markers] == sorted(m["seq"] for m in markers)
    status = recorder.status()
    assert status["buffer_depth"] == 0 and status["upload_failures"] == 0
    assert status["total_events"] > feed.emitted_deltas


def test_gap_marker_and_boot_markers(tmp_path):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 30))
        feed.gap()
        feed.play_until(at(feed, 60))
        await recorder.stop()

    asyncio.run(scenario())

    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    gaps = [m for m in markers if m["kind"] == "gap"]
    assert len(gaps) == 2  # one per token
    assert all(json.loads(g["detail"])["cause"] == "feed" for g in gaps)
    assert all(g["instrument_id"] and g["epoch"] >= 1 for g in gaps)
    assert {m["kind"] for m in markers} >= {"boot_start", "boot_end", "subscribe", "raw_book", "gap"}
    assert json.loads(markers[0]["detail"])["root"].endswith(f"/{ENV}/{BOOT}")


def test_shutdown_flushes_once(tmp_path):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 20))
        assert not (Path(recorder._root) / "data").exists()  # nothing flushed yet
        assert recorder.status()["buffer_depth"] > 0
        await recorder.stop()

    asyncio.run(scenario())
    assert len(catalog_of(recorder).order_book_deltas()) == feed.emitted_deltas
    assert recorder.status()["buffer_depth"] == 0


def test_event_threshold_triggers_a_flush(tmp_path):
    recorder = make_recorder(tmp_path, flush_events=500)
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 60))
        for _ in range(200):
            if recorder.status()["total_events"]:
                break
            await asyncio.sleep(0.02)
        assert recorder.status()["total_events"] >= 500
        await recorder.stop()

    asyncio.run(scenario())


def test_event_cap_drops_the_oldest_batch_and_writes_a_gap(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path, max_events=3_000, max_bytes=10**9)
    feed, venue = make_venue(recorder)
    healthy = recorder._put

    def broken(job):
        raise OSError("bucket unreachable")

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        monkeypatch.setattr(recorder, "_put", broken)
        feed.play_until(at(feed, 5))
        await recorder.flush()  # fails: the batch stays buffered for a retry
        assert recorder.status()["upload_failures"] == 1
        assert recorder.status()["buffer_depth"] > 0
        feed.play_until(at(feed, 120))  # far past 3,000 events
        status = recorder.status()
        assert status["buffer_depth"] <= 3_000 + 50
        assert status["dropped_events"] > 0
        monkeypatch.setattr(recorder, "_put", healthy)
        await recorder.stop()  # the next flush retries and succeeds

    asyncio.run(scenario())

    gaps = [m for m in table_rows(recorder._root, rec.TABLE_MARKERS) if m["kind"] == "gap"]
    overflow = [json.loads(g["detail"]) for g in gaps if json.loads(g["detail"])["cause"] == "recorder_buffer_overflow"]
    assert overflow and sum(o["dropped_events"] for o in overflow) == recorder.status()["dropped_events"]
    recorded = len(catalog_of(recorder).order_book_deltas()) + len(catalog_of(recorder).trade_ticks())
    assert 0 < recorded < feed.emitted_deltas + len(feed.trades)


def test_byte_cap_drops_even_when_the_event_cap_is_far(tmp_path):
    # 100 events' worth of bytes, an event cap nobody reaches.
    recorder = make_recorder(tmp_path, max_events=10**9, max_bytes=100 * rec.BYTES_DATA_EVENT)
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 60))
        status = recorder.status()
        assert status["dropped_events"] > 0
        assert status["buffer_bytes"] <= 100 * rec.BYTES_DATA_EVENT + rec.BYTES_MARKER * 5
        await recorder.stop()

    asyncio.run(scenario())
    kinds = [json.loads(m["detail"])["cause"] for m in table_rows(recorder._root, rec.TABLE_MARKERS) if m["kind"] == "gap"]
    assert "recorder_buffer_overflow" in kinds


def test_failed_upload_retries_at_the_next_flush(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)
    healthy = recorder._put

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 40))
        monkeypatch.setattr(recorder, "_put", lambda job: (_ for _ in ()).throw(OSError("503")))
        await recorder.flush()
        await recorder.flush()
        assert recorder.status()["upload_failures"] == 2
        monkeypatch.setattr(recorder, "_put", healthy)
        await recorder.flush()
        assert recorder.status()["buffer_depth"] == 0
        assert recorder.status()["upload_failures"] == 2
        feed.play_until(feed.frames[-1][0])
        await recorder.stop()

    asyncio.run(scenario())
    assert len(catalog_of(recorder).order_book_deltas()) == feed.emitted_deltas


def test_flush_logs_every_field_and_counts_bytes_today(tmp_path, caplog):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)
    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 30))
        await recorder.flush()
        await recorder.stop()

    asyncio.run(scenario())
    flushed = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_FLUSHED]
    assert len(flushed) == 2
    for record in flushed:
        for name in ("events", "bytes", "flush_age_s", "buffer_depth", "bytes_today", "upload_failures"):
            assert hasattr(record, name), name
    assert flushed[0].events > 0 and flushed[0].bytes > 0
    assert flushed[-1].bytes_today == recorder.status()["total_bytes"] > 0


def test_daily_cap_adds_no_market_and_logs_once(tmp_path, caplog):
    recorder = make_recorder(tmp_path, daily_cap_bytes=1)
    feed, venue = make_venue(recorder)
    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")

    async def scenario() -> None:
        await recorder.start()
        recorder._roll_day()
        recorder._bytes_today = 10  # a day's uploads already past the cap
        market = await touch(feed, venue)
        assert not recorder.holds(market.condition_id)
        await venue.wait_ready(market, Budget())
        feed.play_until(at(feed, 30))
        assert not any(recorder._open.data.values())  # markers only, no market data
        await recorder.stop()

    asyncio.run(scenario())
    capped = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_CAP_REACHED]
    assert len(capped) == 1
    assert not (Path(recorder._root) / "data").exists()


def test_disabled_recorder_changes_nothing(tmp_path, caplog):
    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source, recorder=None)
    with TestClient(app) as client:
        venue = client.app.state.venue
        assert venue.recorder.enabled is False
        assert client.get("/recorder-v1").json() == {"enabled": False, "reason": "no_tape_settings"}
        client.portal.call(feed.subscribe, feed.iids)
        client.portal.call(feed.play_until, feed.first_ns("book") + 1)
        assert client.get("/readyz").json()["feed"]["subscribed"] == 2
    disabled = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_DISABLED]
    assert len(disabled) == 1
    assert list(tmp_path.iterdir()) == []


def test_settings_decide_whether_recording_is_on():
    off, reason = rec.config_from_environ({}, boot_id=BOOT, env=ENV)
    assert off is None and reason == "no_tape_settings"
    partial, reason = rec.config_from_environ({"POLY_TAPE_S3_BUCKET": "b"}, boot_id=BOOT, env=ENV)
    assert partial is None and reason.startswith("incomplete_tape_settings:POLY_TAPE_S3_ENDPOINT")
    s3, _ = rec.config_from_environ(
        {
            "POLY_TAPE_S3_ENDPOINT": "https://acct.r2.cloudflarestorage.com",
            "POLY_TAPE_S3_BUCKET": "poly-tape",
            "POLY_TAPE_S3_WRITE_KEY_ID": "id",
            "POLY_TAPE_S3_WRITE_SECRET": "secret",
        },
        boot_id=BOOT,
        env="preview",
    )
    assert s3 is not None
    assert s3.protocol_and_root() == ("s3", f"poly-tape/preview/{BOOT}")
    assert s3.storage_options["client_kwargs"]["endpoint_url"].startswith("https://")
    local, _ = rec.config_from_environ({"PAPER_RECORD_URI": "file:///tmp/tape"}, boot_id=BOOT, env=ENV)
    assert local is not None and local.protocol_and_root() == ("file", f"/tmp/tape/{ENV}/{BOOT}")


def test_recorder_holds_its_own_subscription_through_housekeeping(tmp_path):
    clock = {"now": 1_000_000.0}
    closed = {"value": False}
    polls: list[str] = []

    async def probe(condition_id: str) -> bool:
        polls.append(condition_id)
        return closed["value"]

    config = rec.RecorderConfig(
        uri=f"file://{tmp_path}", env=ENV, boot_id=BOOT, flush_seconds=3600.0, maintain_seconds=3600.0
    )
    recorder = rec.Recorder(config, closed_probe=probe, wall=lambda: clock["now"])
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        market = await touch(feed, venue)
        cid = market.condition_id
        assert cid in venue.subscribed and recorder.holds(cid)
        assert venue.account_token_count(2) == 2

        # The last account lets go: the market is idle for over 10 minutes.
        market.last_used_ns = 0
        venue.housekeep()
        assert cid not in venue.subscribed
        assert set(feed.subscribed) == set(market.iids)  # the recorder still holds both tokens
        assert venue.account_token_count(2) == 0  # /readyz sees no account-held token

        # A new account touch re-attaches without re-subscribing the feed.
        epoch = feed.epoch(market.iids[0])
        await venue.wait_ready(market, Budget())
        assert cid in venue.subscribed and feed.epoch(market.iids[0]) == epoch

        # The close poll runs at most every 5 minutes.
        market.last_used_ns = 0
        venue.housekeep()
        await recorder.sweep()
        assert polls == []
        clock["now"] += 299
        await recorder.sweep()
        assert polls == []
        clock["now"] += 2
        await recorder.sweep()
        assert polls == [cid]
        await recorder.sweep()
        assert polls == [cid]
        assert set(feed.subscribed) == set(market.iids)

        # The CLOB reports it closed: the record ends and the feed lets go.
        clock["now"] += 301
        closed["value"] = True
        await recorder.sweep()
        assert not recorder.holds(cid)
        assert feed.subscribed == set()
        await recorder.stop()

    asyncio.run(scenario())
    kinds = [m["kind"] for m in table_rows(recorder._root, rec.TABLE_MARKERS)]
    assert "record_release" in kinds and kinds.count("unsubscribe") == 2


def test_hold_ends_six_hours_after_first_touch(tmp_path):
    clock = {"now": 5_000.0}
    recorder = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path}", env=ENV, boot_id=BOOT, maintain_seconds=3600.0),
        wall=lambda: clock["now"],
    )
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        market = await touch(feed, venue)
        market.last_used_ns = 0
        venue.housekeep()
        clock["now"] += 6 * 3600 - 1
        await recorder.sweep()
        assert recorder.holds(market.condition_id)
        clock["now"] += 2
        await recorder.sweep()
        assert not recorder.holds(market.condition_id) and feed.subscribed == set()
        await recorder.stop()

    asyncio.run(scenario())


def test_commands_and_fills_over_http_share_one_sequence(tmp_path):
    recorder = make_recorder(tmp_path)
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source, recorder=recorder)
    account = {"account_id": "acct-secret-id", "starting_balance_usdc": 100.0}
    cond = feed.market_record["condition_id"]
    token1 = feed.market_record["tokens"][1]["token_id"]

    def body(price: float, cid: str, shares: float = 10.0) -> dict[str, Any]:
        return {
            **account,
            "client_order_id": cid,
            "market_id": f"prediction-market:polymarket:{cond}",
            "token_id": token1,
            "maker_post_only": True,
            "outcome": "1",
            "side": "BUY",
            "size_usdc": round(shares * price, 6),
            "limit_price": price,
            "attributes": {"token_id": token1, "orderType": "GTC", "placement": "limit"},
        }

    with TestClient(app) as client:
        venue = client.app.state.venue

        async def first_touch() -> None:
            market = await venue.market(cond, Budget())
            task = asyncio.ensure_future(venue.wait_ready(market, Budget()))
            await asyncio.sleep(0)
            feed.play_until(feed.first_ns("book") + 1)
            await task
            feed.play_until(at(feed, 90))

        client.portal.call(first_touch)
        book = feed.book(feed.iids[1])
        assert book.best_bid_price().as_double() == 0.43
        placed = client.post("/place-maker-order-v1", json=body(0.43, "c-1"))
        assert placed.status_code == 200, placed.text
        crossing = client.post("/place-maker-order-v1", json=body(book.best_ask_price().as_double(), "c-2"))
        assert crossing.status_code == 422
        other = client.post("/place-maker-order-v1", json=body(0.42, "c-3"))
        order_id = other.json()["order_id"]
        query = dict(account)
        assert client.post(f"/orders/{order_id}/cancel", params=query).status_code == 204
        assert client.post(f"/orders/{order_id}/cancel", params=query).status_code == 404
        client.portal.call(feed.play_until, feed.frames[-1][0])  # the real prints fill c-1
        status = client.get("/recorder-v1").json()
        assert status["enabled"] is True and status["markets_held"] == 1

    commands = table_rows(recorder._root, rec.TABLE_COMMANDS)
    assert [(c["command"], c["result"], c["http_status"]) for c in commands] == [
        ("place_maker", "accepted", 200),
        ("place_maker", "refused", 422),
        ("place_maker", "accepted", 200),
        ("cancel", "canceled", 204),
        ("cancel", "not_open", 404),
    ]
    accepted = commands[0]
    assert accepted["client_order_id"] == "c-1" and accepted["limit_price"] == 0.43
    assert accepted["token_id"] == token1 and accepted["post_only"] is True
    assert json.loads(accepted["receipt"])["status"] == "open"
    assert "maker_admission" in commands[1]["code"] or commands[1]["code"].startswith("paper_maker")
    assert commands[0]["applied_ns"] >= commands[0]["received_ns"] > 0

    fills = table_rows(recorder._root, rec.TABLE_FILLS)
    assert fills and fills[0]["order_id"] == accepted["order_id"]
    assert fills[0]["liquidity"] == "MAKER" and fills[0]["last_qty"] > 0

    # The account id is hashed everywhere, never stored.
    key = pe.account_key("acct-secret-id")
    assert {c["account_hash"] for c in commands} == {key} == {f["account_hash"] for f in fills}
    for name in (rec.TABLE_COMMANDS, rec.TABLE_FILLS, rec.TABLE_MARKERS):
        assert "acct-secret-id" not in json.dumps(table_rows(recorder._root, name), default=str)

    # One counter orders commands, fills and markers; a command precedes the
    # fills of later prints and every seq is unique.
    seqs = all_seqs(recorder._root)
    assert len(seqs) == len(set(seqs))
    assert accepted["seq"] < fills[0]["seq"]


def test_write_runs_beside_a_running_loop_and_node(tmp_path):
    """The prototype finding: `to_thread(catalog.write_data)` hung while a
    NautilusTrader live node ran in-process. Here a real TradingNode runs on
    the loop while a flush uploads from the worker; the worker is made slow
    so the loop must keep ticking through it, and the data reads back whole."""
    from nautilus_trader.config import LoggingConfig, TradingNodeConfig
    from nautilus_trader.live.node import TradingNode

    recorder = make_recorder(tmp_path, slice_rows=2_000)
    feed, venue = make_venue(recorder)
    real_put = recorder._put
    threads: set[str] = set()

    def slow_put(job):
        threads.add(threading.current_thread().name)
        time.sleep(0.25)  # blocking I/O in the worker
        real_put(job)

    recorder._put = slow_put  # type: ignore[method-assign]
    timings: dict[str, Any] = {}

    async def scenario() -> None:
        node = TradingNode(
            config=TradingNodeConfig(trader_id="RECTEST-001", logging=LoggingConfig(log_level="ERROR")),
            loop=asyncio.get_running_loop(),
        )
        node.build()
        node_task = asyncio.ensure_future(node.run_async())
        await asyncio.sleep(0.5)
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(feed.frames[-1][0])

        ticks = 0
        stop = asyncio.Event()

        async def ticker() -> None:
            nonlocal ticks
            while not stop.is_set():
                ticks += 1
                await asyncio.sleep(0.01)

        tick_task = asyncio.ensure_future(ticker())
        t0 = time.perf_counter()
        await asyncio.wait_for(recorder.flush(), timeout=60)
        timings["flush_s"] = time.perf_counter() - t0
        stop.set()
        await tick_task
        timings["ticks"] = ticks
        timings["jobs"] = len(threads)
        await recorder.stop()
        node_task.cancel()  # a bare node's stop_async only times out; drop it with the loop

    asyncio.run(scenario())
    # The flush spent at least one 0.25 s worker sleep (the pool overlaps the
    # files), and the loop ticked on through it instead of blocking.
    assert timings["flush_s"] >= 0.25
    assert timings["ticks"] >= timings["flush_s"] / 0.01 * 0.5
    assert threads and all(t.startswith("recorder-io") for t in threads)
    assert threading.main_thread().name not in threads
    assert len(catalog_of(recorder).order_book_deltas()) == feed.emitted_deltas


def synthetic_deltas(feed: TapeFeed, n: int):
    """`n` real-shaped book deltas on both tokens with rising receipt times,
    handed over 100 at a time like the feed does."""
    from nautilus_trader.model.data import BookOrder, OrderBookDelta, OrderBookDeltas
    from nautilus_trader.model.enums import BookAction, OrderSide, RecordFlag

    base = feed.now_ns()
    out = []
    for start in range(0, n, 100):
        iid = feed.iids[(start // 100) % 2]
        inst = feed.instruments[iid]
        deltas = []
        for k in range(start, min(start + 100, n)):
            ts = base + k * 1_000
            deltas.append(
                OrderBookDelta(
                    instrument_id=iid,
                    action=BookAction.UPDATE,
                    order=BookOrder(
                        side=OrderSide.BUY,
                        price=inst.make_price(0.30 + (k % 20) * 0.01),
                        size=inst.make_qty(10 + k % 7),
                        order_id=0,
                    ),
                    flags=RecordFlag.F_LAST,
                    sequence=0,
                    ts_event=ts,
                    ts_init=ts,
                )
            )
        out.append(OrderBookDeltas(iid, deltas))
    return out


def test_longest_loop_block_on_a_100k_event_flush(tmp_path):
    """Measures the longest single stretch the loop thread was held while a
    100,000-event batch was grouped, ordered, converted to Arrow and handed to
    the worker (the worker's own time is not a loop block)."""
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)
    result: dict[str, Any] = {}

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        for batch in synthetic_deltas(feed, 100_000):
            recorder.deltas(batch)
        assert recorder.status()["buffer_depth"] >= 100_000
        gaps: list[float] = []
        stop = asyncio.Event()

        async def ticker() -> None:
            last = time.perf_counter()
            while not stop.is_set():
                await asyncio.sleep(0.001)
                now = time.perf_counter()
                gaps.append(now - last - 0.001)
                last = now

        task = asyncio.ensure_future(ticker())
        await asyncio.sleep(0.05)
        t0 = time.perf_counter()
        await recorder.flush()
        result["flush_s"] = time.perf_counter() - t0
        stop.set()
        await task
        result["longest_block_s"] = max(gaps)
        await recorder.stop()

    asyncio.run(scenario())
    print(f"\nLOOP_BLOCK longest={result['longest_block_s']:.4f}s flush_total={result['flush_s']:.2f}s")
    assert recorder.status()["upload_failures"] == 0
    assert len(catalog_of(recorder).order_book_deltas()) >= 100_000
    assert result["longest_block_s"] < 0.15


def test_reholding_a_released_market_writes_a_gap_and_a_snapshot(tmp_path):
    """A market closes while an account still quotes it: the recorder lets go,
    the feed keeps delivering. The next touch holds it again, and that must be
    a recorded gap plus a fresh book, never a silent stale book."""
    clock = {"now": 1_000.0}
    closed = {"value": True}

    async def probe(condition_id: str) -> bool:
        return closed["value"]

    recorder = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path}", env=ENV, boot_id=BOOT, maintain_seconds=3600.0, flush_seconds=3600.0
        ),
        closed_probe=probe,
        wall=lambda: clock["now"],
    )
    feed, venue = make_venue(recorder)
    result: dict[str, Any] = {}

    async def scenario() -> None:
        await recorder.start()
        market = await touch(feed, venue)
        feed.play_until(at(feed, 30))
        clock["now"] += 301
        await recorder.sweep()  # closed: released, though an account holds it
        assert not recorder.holds(market.condition_id)
        assert set(feed.subscribed) == set(market.iids)  # the account still holds the feed
        before = len(recorder._open.data["deltas"])
        feed.play_until(at(feed, 60))  # delivered, not recorded
        assert len(recorder._open.data["deltas"]) == before
        result["resume_ns"] = feed.now_ns()
        closed["value"] = False
        await venue.wait_ready(market, Budget())
        assert recorder.holds(market.condition_id)
        feed.play_until(at(feed, 80))
        await recorder.stop()

    asyncio.run(scenario())
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    resumed = [m for m in markers if m["kind"] == "gap" and json.loads(m["detail"])["cause"] == "record_resumed"]
    assert len(resumed) == 2 and all(m["instrument_id"] for m in resumed)
    from nautilus_trader.model.enums import BookAction

    clears = [d for d in catalog_of(recorder).order_book_deltas() if d.action == BookAction.CLEAR]
    assert any(d.ts_init >= result["resume_ns"] for d in clears)  # the snapshot batch


def test_six_hours_never_releases_a_market_an_account_still_holds(tmp_path):
    clock = {"now": 5_000.0}
    recorder = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path}", env=ENV, boot_id=BOOT, maintain_seconds=3600.0),
        wall=lambda: clock["now"],
    )
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        market = await touch(feed, venue)
        clock["now"] += 7 * 3600
        await recorder.sweep()
        assert recorder.holds(market.condition_id)  # an account still quotes it
        assert feed.subscribed == set(market.iids)
        market.last_used_ns = 0
        venue.housekeep()  # the last account lets go
        await recorder.sweep()
        assert not recorder.holds(market.condition_id) and feed.subscribed == set()
        await recorder.stop()

    asyncio.run(scenario())


def test_cap_drop_keeps_markers_commands_and_fills_and_names_the_tokens(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path, max_events=3_000, max_bytes=10**9)
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        stamp = recorder.stamp()
        recorder.command(
            command="place_maker", account_hash="h", received_ns=1, result="accepted", http_status=200, stamp=stamp
        )
        feed.play_until(at(feed, 120))  # far past the cap, nothing flushed yet
        assert recorder.status()["dropped_events"] > 0
        await recorder.stop()

    asyncio.run(scenario())
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    kinds = [m["kind"] for m in markers]
    assert kinds[0] == "boot_start" and kinds.count("subscribe") == 2 and "raw_book" in kinds
    assert len(table_rows(recorder._root, rec.TABLE_COMMANDS)) == 1
    gap = next(json.loads(m["detail"]) for m in markers if m["kind"] == "gap")
    tokens = {t["token_id"] for t in feed.market_record["tokens"]}
    assert set(gap["tokens"]) == tokens and gap["dropped_events"] > 0 and gap["from_ns"] <= gap["to_ns"]


def test_a_batch_that_cannot_be_built_is_a_recorded_gap_not_silent_loss(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 40))
        real = recorder._catalog._objects_to_table

        def boom(*_a, **_k):
            raise ValueError("serializer broke")

        monkeypatch.setattr(recorder._catalog, "_objects_to_table", boom)
        await recorder.flush()
        status = recorder.status()
        assert status["dropped_events"] > 0 and status["buffer_depth"] > 0  # rows carried, not lost
        monkeypatch.setattr(recorder._catalog, "_objects_to_table", real)
        feed.play_until(at(feed, 60))
        await recorder.stop()

    asyncio.run(scenario())
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    gap = next(json.loads(m["detail"]) for m in markers if m["kind"] == "gap")
    assert gap["cause"] == "recorder_prepare_failed" and "serializer broke" in gap["error"]
    assert gap["dropped_events"] > 0 and len(gap["tokens"]) == 2
    assert {"boot_start", "subscribe", "raw_book"} <= {m["kind"] for m in markers}
    assert len(catalog_of(recorder).order_book_deltas()) > 0  # later data still recorded


def test_a_raising_hook_never_skips_the_engine_or_faults_an_account(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)

    def boom(*_a, **_k):
        raise RuntimeError("hook exploded")

    async def scenario() -> None:
        await recorder.start()
        market = await touch(feed, venue)
        feed.play_until(at(feed, 90))
        monkeypatch.setattr(recorder, "_add_data", boom)
        monkeypatch.setattr(recorder, "_add_row", boom)
        account = venue.get_or_create("acct", 1000.0)
        venue.prepare(account, market)
        order = account.place(
            instrument=feed.instrument(market.iids[1]),
            side="BUY",
            size_usdc=4.3,
            limit_price=0.43,
            post_only=True,
            client_order_id="c",
            market_id="m",
            token_id=market.token_ids[1],
            outcome="1",
            now_iso="2026-12-20T01:39:00Z",
        )
        feed.play_until(feed.frames[-1][0])
        assert account.faulted is None
        assert order.filled_shares == pytest.approx(10.0)  # the real print still filled it
        assert recorder.status()["hook_errors"] > 3
        assert recorder.holds(market.condition_id)
        await recorder.stop()

    asyncio.run(scenario())


def test_store_init_failure_degrades_to_disabled_and_boot_continues(tmp_path, monkeypatch, caplog):
    bad = rec.Recorder(rec.RecorderConfig(uri="zzz-not-a-protocol://x", env=ENV, boot_id=BOOT))
    assert bad.enabled is False and bad.reason.startswith("store_init_failed")
    assert bad.status()["enabled"] is False

    monkeypatch.setenv("PAPER_RECORD_URI", "no-scheme-at-all")
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    with TestClient(server.create_app(feed=feed, market_source=source)) as client:
        body = client.get("/recorder-v1").json()
        assert body["enabled"] is False and body["reason"].startswith("store_init_failed")
        assert client.get("/healthz").status_code == 200


def test_bytes_today_counts_each_file_once_across_a_write_timeout(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path, write_timeout_seconds=0.2)
    feed, venue = make_venue(recorder)
    real_put = recorder._put

    def slow_put(job):
        time.sleep(0.3)
        real_put(job)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 20))
        monkeypatch.setattr(recorder, "_put", slow_put)
        await recorder.flush()  # times out; the worker keeps going
        assert recorder.status()["upload_failures"] == 1
        await asyncio.sleep(3.0)  # the abandoned attempt lands every file
        monkeypatch.setattr(recorder, "_put", real_put)
        await recorder.flush()
        await recorder.stop()

    asyncio.run(scenario())
    on_disk = sum(p.stat().st_size for p in Path(recorder._root).rglob("*.parquet"))
    assert on_disk > 0
    assert recorder.status()["bytes_today"] == on_disk == recorder.status()["total_bytes"]
    assert recorder.status()["buffer_depth"] == 0


def test_final_flush_runs_even_when_the_feed_stop_raises(tmp_path):
    recorder = make_recorder(tmp_path)
    feed = TapeFeed()

    async def failing_stop() -> None:
        raise RuntimeError("feed stop failed")

    feed.stop = failing_stop  # type: ignore[method-assign]

    async def source(condition_id, deadline):
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source, recorder=recorder)
    cond = feed.market_record["condition_id"]
    with pytest.raises(RuntimeError, match="feed stop failed"):
        with TestClient(app) as client:
            venue = client.app.state.venue

            async def touch_market() -> None:
                market = await venue.market(cond, Budget())
                task = asyncio.ensure_future(venue.wait_ready(market, Budget()))
                await asyncio.sleep(0)
                feed.play_until(at(feed, 30))
                await task

            client.portal.call(touch_market)
    assert len(catalog_of(recorder).order_book_deltas()) == feed.emitted_deltas > 0


def run_session(recorder):
    """The same orders on the same tape; returns every receipt and read."""
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source, recorder=recorder)
    account = {"account_id": "ab-acct", "starting_balance_usdc": 100.0}
    cond = feed.market_record["condition_id"]
    tokens = [t["token_id"] for t in feed.market_record["tokens"]]

    def body(k: int, price: float, cid: str, shares: float, **extra: Any) -> dict[str, Any]:
        return {
            **account,
            "client_order_id": cid,
            "market_id": f"prediction-market:polymarket:{cond}",
            "token_id": tokens[k],
            "outcome": str(k),
            "side": "BUY",
            "size_usdc": round(shares * price, 6),
            "limit_price": price,
            **extra,
        }

    out: dict[str, Any] = {}
    with TestClient(app) as client:
        venue = client.app.state.venue

        async def first_touch() -> None:
            market = await venue.market(cond, Budget())
            task = asyncio.ensure_future(venue.wait_ready(market, Budget()))
            await asyncio.sleep(0)
            feed.play_until(feed.first_ns("book") + 1)
            await task
            feed.play_until(at(feed, 90))

        client.portal.call(first_touch)
        maker_attrs = {"orderType": "GTC", "placement": "limit"}
        ids = []
        for cid, price in (("a", 0.43), ("b", 0.42)):
            r = client.post(
                "/place-maker-order-v1", json=body(1, price, cid, 10.0, maker_post_only=True, attributes=maker_attrs)
            )
            assert r.status_code == 200, r.text
            ids.append(r.json())
        ask = feed.book(feed.iids[0]).best_ask_price().as_double()
        fok = client.post(
            "/place-taker-fok-v1",
            json=body(0, ask, "t", 5.0, attributes={"placement": "market_fok", "orderType": "FOK"}),
        )
        out["fok"] = (fok.status_code, fok.json())
        assert client.post(f"/orders/{ids[1]['order_id']}/cancel", params=account).status_code == 204
        client.portal.call(feed.play_until, feed.frames[-1][0])
        reads = []
        for receipt in ids:
            reads.append(client.get(f"/orders/{receipt['order_id']}", params=account).json())
        out["placed"], out["reads"] = ids, reads
        out["history"] = client.get("/history", params={"account_id": "ab-acct"}).json()
        out["balance"] = client.get("/balance", params={"account_id": "ab-acct"}).json()
        out["portfolio"] = client.get("/portfolio", params={"account_id": "ab-acct"}).json()

    def strip(value: Any) -> Any:
        if isinstance(value, dict):
            return {k: strip(v) for k, v in value.items() if k != "submitted_at"}
        if isinstance(value, (list, tuple)):
            return [strip(v) for v in value]
        return value

    return strip(out)


def test_recorder_on_or_off_gives_identical_receipts(tmp_path):
    off = run_session(None)
    recorder = make_recorder(tmp_path)
    on = run_session(recorder)
    assert on == off
    # The session is not vacuous: a maker fill and a FOK take happened.
    assert off["fok"][0] == 200 and off["history"]
    assert any(r.get("fees_usdc", 0) > 0 for r in [off["fok"][1]])
    assert sum(1 for r in off["reads"] if r["status"] == "filled") >= 1
    assert len(table_rows(recorder._root, rec.TABLE_COMMANDS)) == 4


def test_control_rows_stay_bounded_when_every_upload_fails(tmp_path, monkeypatch):
    """N1: rows are carried across data drops, so they need their own ceiling.
    A bad key (every upload fails) with a steady command stream must neither
    grow the heap nor lose the loss: the oldest rows go, a gap says which."""
    recorder = make_recorder(tmp_path, max_events=2_000, max_row_events=3_000, max_row_bytes=2_000_000)
    feed, venue = make_venue(recorder)

    def broken(job):
        raise OSError("bad key")

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        monkeypatch.setattr(recorder, "_put", broken)
        peak = 0
        for flush in range(12):
            for n in range(1_000):
                recorder.command(
                    command="place_maker",
                    account_hash="h",
                    received_ns=flush * 10_000 + n,
                    result="accepted",
                    http_status=200,
                    client_order_id=f"c-{flush}-{n}",
                    request={"pad": "x" * 200},
                )
            await recorder.flush()
            status = recorder.status()
            peak = max(peak, status["buffer_bytes"])
        status = recorder.status()
        assert status["upload_failures"] >= 12
        assert peak <= 2_000_000 + 400_000  # the byte ceiling plus a flush's slack, never 12 MB+
        assert status["buffer_depth"] <= 3_000 + 100
        assert status["dropped_rows"]["paper_commands"] >= 8_000
        monkeypatch.undo()
        await recorder.stop()

    asyncio.run(scenario())
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    gaps = [json.loads(m["detail"]) for m in markers if m["kind"] == "gap"]
    rows_gaps = [g for g in gaps if g["cause"] == "recorder_rows_overflow"]
    assert rows_gaps
    assert sum(g["dropped_rows"]["paper_commands"] for g in rows_gaps) >= 8_000
    assert all(set(g["dropped_rows"]) == {"feed_markers", "paper_commands", "paper_fills"} for g in rows_gaps)
    assert all(g["from_seq"] <= g["to_seq"] for g in rows_gaps)
    assert len(table_rows(recorder._root, rec.TABLE_COMMANDS)) <= 3_100  # the newest rows survived


def test_a_rows_only_batch_that_cannot_be_built_is_visible(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)

    def boom(*_a, **_k):
        raise ValueError("schema broke")

    async def scenario() -> None:
        await recorder.start()  # boot_start is the only row: a rows-only batch
        monkeypatch.setattr(rec, "_rows_table", boom)
        await recorder.flush()
        status = recorder.status()
        assert status["prepare_failures"] == 1
        monkeypatch.undo()
        await recorder.stop()

    asyncio.run(scenario())
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    gap = next(json.loads(m["detail"]) for m in markers if m["kind"] == "gap")
    assert gap["cause"] == "recorder_prepare_failed" and "schema broke" in gap["error"]
    assert "boot_start" in {m["kind"] for m in markers}  # carried, then written


# ── flush shape (task.1791071223, G3) ───────────────────────────────────────


def test_a_flush_uploads_its_files_from_a_bounded_pool(tmp_path, monkeypatch):
    """One Parquet per instrument and type (NautilusTrader's layout), uploaded
    8 at a time: wall time follows files / pool, never more than the pool at once."""
    recorder = make_recorder(tmp_path, upload_concurrency=4, slice_rows=50)
    feed, venue = make_venue(recorder)
    real_put = recorder._put
    live = {"now": 0, "max": 0, "calls": 0}
    lock = threading.Lock()

    def slow_put(job):
        with lock:
            live["now"] += 1
            live["calls"] += 1
            live["max"] = max(live["max"], live["now"])
        time.sleep(0.1)
        real_put(job)
        with lock:
            live["now"] -= 1

    async def scenario() -> float:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 30))
        monkeypatch.setattr(recorder, "_put", slow_put)
        real_upload = recorder._upload
        upload_wall = {"s": 0.0}

        async def timed_upload(batch):
            u0 = time.perf_counter()
            try:
                await real_upload(batch)
            finally:
                upload_wall["s"] += time.perf_counter() - u0

        monkeypatch.setattr(recorder, "_upload", timed_upload)
        await recorder.flush()
        measured = upload_wall["s"]
        await recorder.stop()
        return measured

    wall = asyncio.run(scenario())
    assert live["calls"] >= 12  # many small files: slices of 50 rows
    assert 2 <= live["max"] <= 4
    assert wall < live["calls"] * 0.1 * 0.6  # well under the serial time
    assert len(catalog_of(recorder).order_book_deltas()) == feed.emitted_deltas


def test_an_object_store_put_skips_the_existence_probe_and_the_mkdir(tmp_path):
    """Two of three round trips per file on S3 were `exists` and `mkdirs`."""
    import io

    recorder = make_recorder(tmp_path)
    calls: list[str] = []

    class Buffer(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class FakeS3:
        def exists(self, path):
            calls.append("exists")
            return False

        def mkdirs(self, path, exist_ok=False):
            calls.append("mkdirs")

        def open(self, path, mode):
            calls.append(f"open:{mode}")
            return Buffer()

    recorder._fs = FakeS3()
    recorder._local = False
    import pyarrow as pa

    job = rec._Job("bucket/env/boot/data/x/1_2.parquet", pa.table({"a": [1, 2, 3]}), 3)
    recorder._put(job)
    recorder._put(job)  # already done: no second request
    assert calls == ["open:wb"] and job.done and job.size > 0


def test_nautilus_catalog_cannot_hold_two_instruments_in_one_file(tmp_path):
    """Why the flush is not one Parquet per data type: NautilusTrader records
    the instrument only in the file's schema metadata, so a mixed table is read
    back as its first instrument."""
    from nautilus_trader.model.data import OrderBookDelta

    feed = TapeFeed()
    got: list[Any] = []

    class Sink:
        recorder = None

        def on_deltas(self, d):
            got.extend(d.deltas)

        def on_trade(self, t):
            pass

    feed.venue = Sink()
    feed.subscribe(feed.iids)
    feed.play_until(at(feed, 20))
    assert {d.instrument_id for d in got} == set(feed.iids)
    catalog = ParquetDataCatalog(str(tmp_path))
    table = catalog._objects_to_table(got, OrderBookDelta)
    assert "instrument_id" not in table.schema.names
    assert table.schema.metadata[b"instrument_id"].decode() == str(got[0].instrument_id)


def test_default_caps_let_the_event_trigger_fire_before_either_buffer_cap():
    """bug.5331: sized for the 768 MiB Akash container. At 1,600-2,400 ev/s on
    preview, 120k events flushes every ~50-75 s (~24 MB raw est), and 240k
    max_events gives a full batch of upload headroom without OOMing."""
    cfg = rec.RecorderConfig(uri="file:///x", env="e", boot_id="b")
    assert (cfg.flush_seconds, cfg.flush_events, cfg.max_events) == (120.0, 120_000, 240_000)
    assert cfg.max_events * rec.BYTES_DATA_EVENT <= cfg.max_bytes
    assert cfg.flush_events < cfg.max_events
    assert cfg.upload_concurrency == 4
    assert cfg.upload_wave_files == 8
    assert cfg.flush_rss_ratio == 0.75


def test_process_memory_and_readyz_expose_rss_fields(tmp_path):
    expected_keys = {"rss_mb", "rss_anon_mb", "rss_peak_mb", "cgroup_mb", "mem_limit_mb", "pyarrow_mb"}
    mem = rec.process_memory()
    assert expected_keys <= set(mem)
    assert mem["rss_mb"] is not None and mem["rss_mb"] > 0
    recorder = make_recorder(tmp_path)
    status = recorder.status()
    assert expected_keys <= set(status)
    feed, _venue = make_venue(recorder)

    async def source(condition_id, deadline):
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source, recorder=recorder)
    with TestClient(app) as client:
        ready = client.get("/readyz")
        assert ready.status_code == 200
        body = ready.json()
        assert "memory" in body and expected_keys <= set(body["memory"]) and body["memory"]["rss_mb"] > 0


def test_put_releases_arrow_table_and_retains_compact_payload_on_retry(tmp_path):
    import pyarrow as pa

    recorder = make_recorder(tmp_path)

    class FailingS3:
        def __init__(self):
            self.fail = True
            self.writes = 0

        def open(self, path, mode):
            self.writes += 1
            if self.fail:
                raise OSError("transient 503")
            import io

            class Buf(io.BytesIO):
                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return False

            return Buf()

    fake = FailingS3()
    recorder._fs = fake
    recorder._local = False
    job = rec._Job("bucket/env/boot/data/x/1_2.parquet", pa.table({"a": [1, 2, 3, 4]}), 4)
    with pytest.raises(OSError, match="transient 503"):
        recorder._put(job)
    # Arrow table released before PUT; retry reuses compressed bytes.
    assert job.table is None
    assert job.payload is not None and len(job.payload) > 0
    assert job.done is False
    fake.fail = False
    recorder._put(job)
    assert job.done is True and job.payload is None and job.size > 0 and fake.writes == 2


def test_rss_soft_trigger_respects_floor_and_cooldown(tmp_path, monkeypatch):
    clock = {"now": 1_000.0}
    recorder = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path}",
            env=ENV,
            boot_id=BOOT,
            flush_seconds=3600.0,
            flush_events=120_000,
            maintain_seconds=3600.0,
            flush_rss_ratio=0.75,
            flush_rss_cooldown_seconds=30.0,
        ),
        wall=lambda: clock["now"],
    )
    recorder._mem_limit_mb = 768.0
    recorder._wake = asyncio.Event()
    # Threshold is 0.75 * 768 = 576 MiB; cgroup_mb takes precedence over shared-page VmRSS.
    state = {"rss_mb": 700.0, "rss_anon_mb": None, "rss_peak_mb": 700.0, "cgroup_mb": 400.0, "mem_limit_mb": 768.0, "pyarrow_mb": 0.0}
    monkeypatch.setattr(rec, "process_memory", lambda: dict(state))
    recorder._open.events = 30_000
    assert recorder._maybe_wake_for_rss() is False
    # Elevated cgroup_mb below floor (flush_events // 4 = 30k): does not storm-flush.
    state["cgroup_mb"] = 600.0
    recorder._open.events = 10_000
    assert recorder._maybe_wake_for_rss() is False
    assert not recorder._wake.is_set()
    # Above floor: wakes once.
    recorder._open.events = 30_000
    assert recorder._maybe_wake_for_rss() is True
    assert recorder._wake.is_set()
    # Inside cooldown: suppressed.
    recorder._wake.clear()
    clock["now"] += 10.0
    assert recorder._maybe_wake_for_rss() is False
    assert not recorder._wake.is_set()
    # Past cooldown, rss_anon_mb fallback when cgroup_mb is None:
    clock["now"] += 25.0
    state["cgroup_mb"] = None
    state["rss_anon_mb"] = 500.0
    assert recorder._maybe_wake_for_rss() is False
    state["rss_anon_mb"] = 580.0
    assert recorder._maybe_wake_for_rss() is True
    # Past cooldown, rss_mb fallback when both cgroup_mb and rss_anon_mb are None:
    recorder._wake.clear()
    clock["now"] += 35.0
    state["rss_anon_mb"] = None
    state["rss_mb"] = 600.0
    assert recorder._maybe_wake_for_rss() is True


def test_read_cgroup_mb_and_release_glibc_memory(tmp_path, monkeypatch):
    valid = tmp_path / "memory.current"
    valid.write_text(str(512 * 1024 * 1024))
    assert rec._read_cgroup_mb((str(tmp_path / "missing"), str(valid))) == 512.0
    valid.write_text("max")
    assert rec._read_cgroup_mb((str(valid),)) is None
    valid.write_text(str(1 << 51))
    assert rec._read_cgroup_mb((str(valid),)) is None
    calls = []

    class FakeLib:
        def malloc_trim(self, pad):
            calls.append(pad)

    monkeypatch.setattr(rec.sys, "platform", "linux")
    monkeypatch.setattr(rec, "_LIBC_TRIED", True)
    monkeypatch.setattr(rec, "_LIBC", FakeLib())
    rec.release_glibc_memory()
    assert calls == [0]
    monkeypatch.setattr(rec.sys, "platform", "darwin")
    rec.release_glibc_memory()
    assert calls == [0]


def test_s3_config_disables_listings_and_instance_cache_and_flush_invalidates(tmp_path, monkeypatch):
    cfg, reason = rec.config_from_environ(
        {
            "POLY_TAPE_S3_ENDPOINT": "https://r2.example",
            "POLY_TAPE_S3_BUCKET": "bucket",
            "POLY_TAPE_S3_WRITE_KEY_ID": "kid",
            "POLY_TAPE_S3_WRITE_SECRET": "sec",
        },
        boot_id=BOOT,
        env=ENV,
    )
    assert reason == "" and cfg is not None
    assert cfg.storage_options["use_listings_cache"] is False
    assert cfg.storage_options["skip_instance_cache"] is True

    recorder = make_recorder(tmp_path)
    invalidated = []
    recorder._local = False

    class FakeFs:
        def open(self, path, mode):
            import io

            class Buf(io.BytesIO):
                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return False

            return Buf()

        def invalidate_cache(self):
            invalidated.append(True)

    recorder._fs = FakeFs()

    async def scenario():
        await recorder.start()
        recorder.marker("boot_start")
        await recorder.flush()
        await recorder.stop()

    asyncio.run(scenario())
    assert invalidated


def test_cache_config_bounds_ticks_in_live_feed_and_account_engine(monkeypatch):
    from types import SimpleNamespace
    import live_feed
    import paper_engine as pe

    acct = pe.AccountEngine("acct-cache", 1000.0, boot_id=BOOT, queue_position=True)
    try:
        assert acct.engine.cache.tick_capacity == 1
        assert acct.engine.cache.bar_capacity == 1
        assert acct.engine.cache.persist_account_events is False
        assert acct.engine.kernel._config.cache.drop_instruments_on_reset is False
    finally:
        acct.engine.dispose()

    captured = {}

    class FakeNode:
        def __init__(self, config, loop=None):
            captured["config"] = config
            self.trader = SimpleNamespace(add_actor=lambda a: None)

        def add_data_client_factory(self, name, factory):
            pass

        def build(self):
            pass

        async def run_async(self):
            await asyncio.sleep(0)

        async def stop_async(self):
            pass

    monkeypatch.setattr(live_feed, "TradingNode", FakeNode)
    monkeypatch.setattr(live_feed, "FanoutActor", lambda feed: object())
    monkeypatch.setattr(live_feed.PaperPolymarketDataClientFactory, "created", None)

    async def run_feed():
        lf = live_feed.LiveFeed()
        await lf.start()
        await lf.stop()

    asyncio.run(run_feed())
    cc = captured["config"].cache
    assert cc is not None and cc.tick_capacity == 1 and cc.bar_capacity == 1 and cc.persist_account_events is False


def test_repeated_recorder_flushes_release_buffers_and_arrow_pool(tmp_path):
    recorder = make_recorder(tmp_path, flush_events=10**9, max_events=10**9)
    feed, venue = make_venue(recorder)

    async def scenario():
        await recorder.start()
        await touch(feed, venue)
        base = feed.first_ns("book")
        step_ns = 15 * 1_000_000_000
        for i in range(1, 6):
            feed.play_until(base + i * step_ns)
            await recorder.flush()
            assert recorder._buffer_events == 0
            assert rec.pyarrow_allocated_mb() in (None, 0.0)
        await recorder.stop()

    asyncio.run(scenario())


def test_prepare_cancellation_records_gap_and_does_not_inflate_total_events(tmp_path, monkeypatch):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)

    async def cancelled_prepare(batch):
        batch.data["deltas"] = []  # simulate partial drain before cancellation
        raise asyncio.CancelledError()

    async def scenario():
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 30))
        monkeypatch.setattr(recorder, "_prepare", cancelled_prepare)
        with pytest.raises(asyncio.CancelledError):
            await recorder.flush()
        monkeypatch.undo()
        await recorder.stop()

    asyncio.run(scenario())
    status = recorder.status()
    assert status["dropped_events"] > 0
    assert status["prepare_failures"] == 1
    assert status["total_events"] < status["dropped_events"]  # only markers/boot rows flushed
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    causes = [json.loads(m["detail"])["cause"] for m in markers if m["kind"] == "gap"]
    assert "recorder_prepare_cancelled" in causes


def test_cgroup_memory_limit_sanity():
    limit = rec.cgroup_memory_limit_mb()
    assert limit is None or limit > 0


def test_dynamic_marker_nbytes_stays_exact_across_discard_and_enforce_rows(tmp_path):
    recorder = make_recorder(tmp_path, max_events=10**9, max_bytes=10**9, max_row_events=10**9, max_row_bytes=4000)

    async def scenario():
        await recorder.start()
        big_detail = "é" * 400  # multibyte UTF-8 (escaped JSON ~2.5 KB)
        recorder.marker("rewards_params", condition_id="0x" + "1" * 64, q=big_detail)
        expected = rec._row_nbytes(rec.TABLE_MARKERS, recorder._open.rows[rec.TABLE_MARKERS][-1])
        assert expected > rec.BYTES_MARKER
        ev_load, byte_load = recorder._row_load()
        assert ev_load >= 2 and byte_load == recorder._buffer_bytes
        # Carry across _discard() must preserve exact dynamic byte count
        # (caller removes victim from _pending first, mirroring _enforce_cap).
        victim = recorder._open
        recorder._open = rec._Batch()
        recorder._discard(victim)
        _, after_discard = recorder._row_load()
        assert after_discard == recorder._buffer_bytes
        # Trigger _enforce_rows() with max_row_bytes=4000.
        recorder.marker("rewards_params", condition_id="0x" + "2" * 64, q=big_detail)
        recorder.marker("rewards_params", condition_id="0x" + "3" * 64, q=big_detail)
        _, after_enforce = recorder._row_load()
        assert after_enforce == recorder._buffer_bytes
        assert recorder._dropped_rows[rec.TABLE_MARKERS] > 0
        await recorder.stop()

    asyncio.run(scenario())


def test_upgrade_hold_and_sweep_hold_seconds_and_probe_cap(tmp_path):
    now = {"t": 1000.0}
    probed: list[str] = []

    async def probe(cid: str) -> bool:
        probed.append(cid)
        return False

    recorder = make_recorder(tmp_path, close_poll_seconds=300.0, hold_seconds=6 * 3600.0)
    recorder._wall = lambda: now["t"]
    recorder._closed_probe = probe
    disabled = rec.Recorder.disabled("off")
    assert disabled.upgrade_hold("0x" + "a" * 64, hold_seconds=36 * 3600.0) is False

    class FakeMkt:
        def __init__(self, idx: int):
            self.condition_id = f"0x{idx:064x}"
            self.token_ids = (str(idx * 2), str(idx * 2 + 1))
            self.iids = (f"{self.condition_id}-{self.token_ids[0]}.POLYMARKET", f"{self.condition_id}-{self.token_ids[1]}.POLYMARKET")

    async def scenario():
        await recorder.start()
        assert recorder.upgrade_hold(f"0x{99:064x}", hold_seconds=36 * 3600.0) is False
        # 20 markets; mark 1 with 36h TTL, 1 with invalid TTL (falls back to 6h), rest default.
        mkts = [FakeMkt(i) for i in range(1, 21)]
        assert recorder.touch(mkts[0], hold_seconds=6 * 3600.0)
        assert recorder.upgrade_hold(mkts[0].condition_id, hold_seconds=36 * 3600.0) is True
        assert recorder.upgrade_hold(mkts[0].condition_id, hold_seconds=10.0) is True
        assert recorder._holds[mkts[0].condition_id].hold_seconds == 36 * 3600.0  # monotonic
        assert recorder.touch(mkts[1], hold_seconds=-5.0)
        assert recorder._holds[mkts[1].condition_id].hold_seconds is None
        for m in mkts[2:]:
            assert recorder.touch(m)
        # Advance 301s -> all 20 overdue, sweep probes strictly 16 oldest-first.
        now["t"] += 301.0
        await recorder.sweep()
        assert len(probed) == 16
        # Advance to 7h -> mkts[1..19] expire, mkts[0] (36h) stays held.
        now["t"] += 7 * 3600.0
        await recorder.sweep()
        assert recorder.holds(mkts[0].condition_id)
        assert not recorder.holds(mkts[1].condition_id)
        await recorder.stop()

    asyncio.run(scenario())
