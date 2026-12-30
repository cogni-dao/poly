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
        for name in (
            "events",
            "bytes",
            "flush_age_s",
            "buffer_depth",
            "bytes_today",
            "upload_failures",
            "files_uploaded",
            "flush_duration_ms",
            "flush_kind",
            "carried_events",
        ):
            assert hasattr(record, name), name
    assert flushed[0].events > 0 and flushed[0].bytes > 0
    assert flushed[0].flush_kind == "full" and flushed[0].carried_events == 0 and flushed[0].files_uploaded > 0
    assert flushed[-1].flush_kind == "shutdown" and flushed[-1].carried_events == 0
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
        assert not recorder._open.by_iid and not recorder._open.instruments  # markers only, no market data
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
        before = sum(len(b.deltas) for b in recorder._open.by_iid.values())
        feed.play_until(at(feed, 60))  # delivered, not recorded
        assert sum(len(b.deltas) for b in recorder._open.by_iid.values()) == before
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
    gaps = [json.loads(m["detail"]) for m in markers if m["kind"] == "gap"]
    tokens = {t["token_id"] for t in feed.market_record["tokens"]}
    assert gaps
    assert all(set(g["tokens"]) <= tokens and g["dropped_events"] > 0 and g["dropped_bytes"] > 0 for g in gaps)
    assert all(g["from_ns"] <= g["to_ns"] for g in gaps)
    assert {tok for g in gaps for tok in g["tokens"]} == tokens
    assert sum(g["dropped_events"] for g in gaps) == recorder.status()["dropped_events"]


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
    from a bounded sliding pool: wall time follows files / pool, never more than
    the pool at once."""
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

        async def timed_upload(batch, on_released=None):
            u0 = time.perf_counter()
            try:
                await real_upload(batch, on_released)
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
    """bug.5331 / bug.5355: sized for the 768 MiB Akash container. At
    1,600-2,400 ev/s steady (3,400 ev/s peak), 120k flush_events clears peak
    with 8 sliding I/O workers (~3,692 ev/s at 1.3s RTT across ~200 files),
    320k max_events / 64 MB absorbs upload overlap, and encode_concurrency=2
    bounds concurrent Arrow->Parquet encodes."""
    cfg = rec.RecorderConfig(uri="file:///x", env="e", boot_id="b")
    assert (cfg.flush_seconds, cfg.flush_events, cfg.max_events) == (120.0, 120_000, 320_000)
    assert cfg.max_bytes == 64_000_000
    assert cfg.max_events * rec.BYTES_DATA_EVENT <= cfg.max_bytes
    assert cfg.flush_events < cfg.max_events
    assert cfg.upload_concurrency == 12
    assert cfg.encode_concurrency == 2
    assert cfg.upload_wave_files == 8
    assert cfg.min_hot_flush_events == 250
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
        batch.by_iid.clear()  # simulate partial drain before cancellation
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


# ── bug.5355: sliding upload pool, encode semaphore, incremental release ────


def _make_fake_s3(write_hook=None):
    import io

    class _Buf(io.BytesIO):
        def __init__(self, path: str, on_close):
            super().__init__()
            self._path = path
            self._on_close = on_close

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            if exc[0] is None:
                self._on_close(self._path, self.getvalue())
            return False

    class FakeS3:
        def __init__(self):
            self.objects: dict[str, bytes] = {}
            self.lock = threading.Lock()

        def open(self, path, mode):
            if write_hook is not None:
                write_hook(path)

            def _commit(p: str, data: bytes) -> None:
                with self.lock:
                    self.objects[p] = data

            return _Buf(path, _commit)

    return FakeS3()


def test_incremental_mid_flush_release_and_discard_after_row_release(tmp_path):
    """bug.5355 (a): completed jobs free buffer headroom mid-flush before slow
    jobs finish; `_prepare()` preserves per-job `nbytes` across instruments vs
    deltas vs rows; `_discard()` after a row job releases never double-subtracts
    or suppresses `gap` markers."""
    import pyarrow as pa

    recorder = make_recorder(tmp_path, upload_concurrency=2, slice_rows=50)
    feed, venue = make_venue(recorder)
    slow_gate = threading.Event()
    fast_lock = threading.Lock()
    fast_claimed = {"yes": False}
    real_put = recorder._put

    def gated_put(job):
        if job.rows is None:
            is_fast = False
            with fast_lock:
                if not fast_claimed["yes"]:
                    fast_claimed["yes"] = True
                    is_fast = True
            if not is_fast:
                slow_gate.wait(timeout=5.0)
        real_put(job)

    async def scenario():
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 30))
        initial_events = recorder._buffer_events
        initial_bytes = recorder._buffer_bytes
        assert initial_events > 100 and initial_bytes > 0

        # Verify exact per-job nbytes without cross-job delta shifting.
        batch = recorder._open
        recorder._open = rec._Batch()
        recorder._pending.append(batch)
        batch.jobs = await recorder._prepare(batch)
        assert sum(j.events for j in batch.jobs) == initial_events
        assert sum(j.nbytes for j in batch.jobs) == initial_bytes
        assert any(j.nbytes == rec.BYTES_INSTRUMENT for j in batch.jobs if j.rows is None)
        assert any(j.rows == rec.TABLE_MARKERS for j in batch.jobs)

        recorder._put = gated_put  # type: ignore[method-assign]
        flush_task = asyncio.create_task(recorder.flush())
        for _ in range(200):
            if recorder._buffer_events < initial_events:
                break
            await asyncio.sleep(0.01)
        assert not flush_task.done()
        released_mid = [j for j in batch.jobs if j.released]
        assert released_mid
        assert recorder._buffer_events == initial_events - sum(j.events for j in released_mid)
        assert recorder._buffer_bytes == initial_bytes - sum(j.nbytes for j in released_mid)
        slow_gate.set()
        await flush_task
        recorder._put = real_put  # type: ignore[method-assign]
        assert recorder._buffer_events == 0 and recorder._buffer_bytes == 0
        assert recorder._total_events == initial_events

        # `_discard()` after a row job has already released must not double-subtract
        # or suppress the gap marker for remaining unreleased data.
        victim = rec._Batch()
        marker_row = {"seq": 1, "ts_ns": 10, "kind": "subscribe", "condition_id": None, "token_id": None, "instrument_id": None, "epoch": None, "detail": None}
        cmd_row = {"seq": 2, "received_ns": 11, "applied_ns": 11, "command": "place_maker", "account_hash": "h", "client_order_id": "c1", "order_id": None, "market_id": None, "token_id": None, "outcome": None, "side": None, "size_usdc": None, "limit_price": None, "post_only": True, "fill_or_kill": False, "result": "accepted", "http_status": 200, "code": None, "request": None, "receipt": None}
        victim.rows[rec.TABLE_MARKERS].append(marker_row)
        victim.rows[rec.TABLE_COMMANDS].append(cmd_row)
        victim.iids.add("0xabc-1.POLYMARKET")
        delta_events = 100
        delta_bytes = delta_events * rec.BYTES_DATA_EVENT
        marker_bytes = rec._row_nbytes(rec.TABLE_MARKERS, marker_row)
        cmd_bytes = rec.BYTES_COMMAND
        victim.events = delta_events + 2
        victim.bytes = delta_bytes + marker_bytes + cmd_bytes
        victim.first_ns, victim.last_ns = 10, 20
        recorder._buffer_events = victim.events
        recorder._buffer_bytes = victim.bytes
        j_markers = rec._Job("bucket/m.parquet", pa.table({"a": [1]}), 1, rows=rec.TABLE_MARKERS, nbytes=marker_bytes, done=True)
        j_cmds = rec._Job("bucket/c.parquet", pa.table({"a": [1]}), 1, rows=rec.TABLE_COMMANDS, nbytes=cmd_bytes)
        j_data = rec._Job("bucket/d.parquet", pa.table({"a": [1]}), delta_events, nbytes=delta_bytes)
        victim.jobs = [j_markers, j_cmds, j_data]

        assert recorder._release_job(victim, j_markers) == 1
        assert victim.rows[rec.TABLE_MARKERS] == []
        assert recorder._buffer_events == delta_events + 1
        assert recorder._buffer_bytes == delta_bytes + cmd_bytes

        dropped_e, dropped_b = recorder._discard(victim)
        assert dropped_e == delta_events and dropped_b == delta_bytes
        assert len(recorder._open.rows[rec.TABLE_COMMANDS]) == 1
        assert recorder._open.rows[rec.TABLE_MARKERS] == []
        assert recorder._buffer_events == 1 and recorder._buffer_bytes == cmd_bytes

        recorder._lose("recorder_buffer_overflow", dropped_e, dropped_b, [victim])
        gaps = [m for m in recorder._open.rows[rec.TABLE_MARKERS] if m["kind"] == "gap"]
        assert len(gaps) == 1 and json.loads(gaps[0]["detail"])["dropped_events"] == delta_events
        await recorder.stop()

    asyncio.run(scenario())


def test_partial_failure_timeout_and_straggler_eviction_conserve_counters(tmp_path):
    """bug.5355 (b): partial upload failure, timeout, and post-straggler
    eviction keep exact `_total_events`, `_buffer_events`, `_buffer_bytes`,
    and `_uploaded` with zero double-decrement or underflow."""
    import pyarrow as pa

    # Sub-case 1: partial failure + retry (wait until j1 and j3 are retired on the loop before j2 raises).
    recorder = make_recorder(tmp_path / "partial", upload_concurrency=3, max_events=10_000, max_bytes=10_000_000)
    fail_once = {"armed": True}
    attempt_paths: list[str] = []
    retired_others = {"count": 0}
    others_released = threading.Event()
    real_release1 = recorder._release_job

    def tracked_release1(batch, job):
        released = real_release1(batch, job)
        if released and not job.path.endswith("j2.parquet"):
            retired_others["count"] += 1
            if retired_others["count"] >= 2:
                others_released.set()
        return released

    def write_hook(path: str) -> None:
        attempt_paths.append(path)
        if path.endswith("j2.parquet") and fail_once["armed"]:
            fail_once["armed"] = False
            assert others_released.wait(timeout=5.0)
            raise OSError("transient 503 on j2")

    recorder._fs = _make_fake_s3(write_hook)
    recorder._local = False
    recorder._release_job = tracked_release1  # type: ignore[method-assign]

    async def scenario_partial():
        recorder._wake = asyncio.Event()
        recorder._lock = asyncio.Lock()
        from concurrent.futures import ThreadPoolExecutor

        recorder._executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="recorder-io")
        try:
            batch = rec._Batch()
            jobs = [
                rec._Job("b/e/boot/data/j1.parquet", pa.table({"a": [1, 2]}), 10, nbytes=2_000),
                rec._Job("b/e/boot/data/j2.parquet", pa.table({"a": [3, 4]}), 20, nbytes=4_000),
                rec._Job("b/e/boot/data/j3.parquet", pa.table({"a": [5, 6]}), 30, nbytes=6_000),
            ]
            batch.jobs = jobs
            batch.events = 60
            batch.bytes = 12_000
            recorder._pending.append(batch)
            recorder._buffer_events = 60
            recorder._buffer_bytes = 12_000

            await recorder.flush()
            assert recorder._upload_failures == 1
            assert jobs[0].released and not jobs[1].released and jobs[2].released
            assert recorder._buffer_events == 20 and recorder._buffer_bytes == 4_000
            assert recorder._total_events == 40
            assert recorder._total_bytes == jobs[0].size + jobs[2].size
            assert recorder._uploaded == 0

            attempt_paths.clear()
            await recorder.flush()
            assert attempt_paths == ["b/e/boot/data/j2.parquet"]
            assert recorder._buffer_events == 0 and recorder._buffer_bytes == 0
            assert recorder._total_events == 60
            assert recorder._total_bytes == jobs[0].size + jobs[1].size + jobs[2].size
            assert recorder._uploaded == 0
        finally:
            recorder._executor.shutdown(wait=True)

    asyncio.run(scenario_partial())

    # Sub-case 2: timeout + late straggler + remainder eviction.
    recorder2 = make_recorder(
        tmp_path / "timeout",
        upload_concurrency=2,
        write_timeout_seconds=0.30,
        max_events=100,
        max_bytes=100_000,
    )
    straggler_done = threading.Event()
    real_put2 = recorder2._put

    def slow_j2(job):
        if job.path.endswith("j2.parquet"):
            time.sleep(0.70)
            real_put2(job)
            straggler_done.set()
            return
        real_put2(job)

    recorder2._fs = _make_fake_s3()
    recorder2._local = False
    recorder2._put = slow_j2  # type: ignore[method-assign]

    async def scenario_timeout_evict():
        recorder2._wake = asyncio.Event()
        recorder2._lock = asyncio.Lock()
        from concurrent.futures import ThreadPoolExecutor

        recorder2._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="recorder-io")
        try:
            batch = rec._Batch()
            j1 = rec._Job("b/e/boot/data/j1.parquet", pa.table({"a": [1]}), 40, nbytes=40 * rec.BYTES_DATA_EVENT)
            j2 = rec._Job("b/e/boot/data/j2.parquet", pa.table({"a": [2]}), 50, nbytes=50 * rec.BYTES_DATA_EVENT)
            batch.jobs = [j1, j2]
            batch.events = 90
            batch.bytes = 90 * rec.BYTES_DATA_EVENT
            batch.iids.add("0xabc-1.POLYMARKET")
            recorder2._pending.append(batch)
            recorder2._buffer_events = 90
            recorder2._buffer_bytes = 90 * rec.BYTES_DATA_EVENT

            await recorder2.flush()
            assert recorder2._upload_failures == 1
            assert j1.released and not j2.released
            assert recorder2._buffer_events == 50 and recorder2._buffer_bytes == 50 * rec.BYTES_DATA_EVENT
            assert recorder2._total_events == 40 and recorder2._total_bytes == j1.size

            assert straggler_done.wait(timeout=5.0)
            assert j2.done and not j2.released

            # Add 60 events -> 50 + 60 > max_events (100), evicting `batch` remainder.
            # Gap marker adds 1 row to `_open`.
            recorder2._add_data("deltas", [object()] * 60, 60 * rec.BYTES_DATA_EVENT, 100)
            assert not recorder2._pending
            expected_open_events = recorder2._open.events
            expected_open_bytes = recorder2._open.bytes
            assert recorder2._buffer_events == expected_open_events
            assert recorder2._buffer_bytes == expected_open_bytes

            # Flush surviving batch (prepare stubbed to exact job matching open batch).
            surviving_jobs: list[rec._Job] = []

            async def stub_prepare(b):
                job = rec._Job(
                    "b/e/boot/data/s.parquet",
                    pa.table({"a": [3]}),
                    b.events,
                    nbytes=b.bytes,
                )
                surviving_jobs.append(job)
                return [job]

            recorder2._prepare = stub_prepare  # type: ignore[method-assign]
            await recorder2.flush()
            assert recorder2._buffer_events == 0 and recorder2._buffer_bytes == 0
            assert recorder2._uploaded == 0
            assert recorder2._total_events == 40 + expected_open_events
            assert recorder2._total_bytes == j1.size + j2.size + surviving_jobs[0].size
        finally:
            recorder2._executor.shutdown(wait=True)

    asyncio.run(scenario_timeout_evict())


def test_sliding_upload_overlaps_slow_and_fast_and_caps_encode_concurrency(tmp_path, monkeypatch):
    """bug.5355 (c): sliding bounded concurrency overlaps slow+fast PUTs faster
    than wave barriers and caps concurrent Parquet encodes at `encode_concurrency`."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    from concurrent.futures import ThreadPoolExecutor

    # Part 1: sliding pool overlaps slow jobs at indices 0 and 4.
    recorder = make_recorder(tmp_path / "sliding", upload_concurrency=4, upload_wave_files=4)
    recorder._fs = _make_fake_s3()
    recorder._local = False
    slow_s = 0.25
    j0_active = threading.Event()
    j0_j4_overlapped = {"yes": False}

    def staggered_put(job):
        idx = int(job.path.rsplit("/", 1)[1].split(".")[0])
        if idx == 0:
            j0_active.set()
            time.sleep(slow_s)
            j0_active.clear()
        elif idx == 4:
            if j0_active.is_set():
                j0_j4_overlapped["yes"] = True
            time.sleep(slow_s)
        else:
            time.sleep(0.01)
        job.table = None
        job.payload = None
        job.size = 10
        with recorder._uploaded_lock:
            recorder._uploaded += 10
        job.done = True

    recorder._put = staggered_put  # type: ignore[method-assign]

    async def scenario_sliding():
        recorder._executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="recorder-io")
        try:
            batch = rec._Batch()
            batch.jobs = [
                rec._Job(f"b/e/boot/data/{i}.parquet", None, 1, nbytes=rec.BYTES_DATA_EVENT) for i in range(8)
            ]
            batch.events = 8
            batch.bytes = 8 * rec.BYTES_DATA_EVENT
            recorder._buffer_events = batch.events
            recorder._buffer_bytes = batch.bytes
            t0 = time.perf_counter()
            released_total = 0

            def _on_released(n: int) -> None:
                nonlocal released_total
                released_total += n

            await recorder._upload(batch, _on_released)
            elapsed = time.perf_counter() - t0
            assert j0_j4_overlapped["yes"], "slow jobs 0 and 4 did not overlap"
            assert elapsed < slow_s * 1.65, f"expected sliding overlap (<{slow_s * 1.65:.3f}s), got {elapsed:.3f}s"
            assert recorder._buffer_events == 0 and recorder._buffer_bytes == 0
            assert released_total == 8
        finally:
            recorder._executor.shutdown(wait=True)

    asyncio.run(scenario_sliding())

    # Part 2: encode_concurrency=2 caps concurrent pq.write_table while PUT overlaps at >=3.
    recorder2 = make_recorder(tmp_path / "enc", upload_concurrency=8, encode_concurrency=2)
    put_stats = {"now": 0, "max": 0}
    enc_stats = {"now": 0, "max": 0}
    lock = threading.Lock()
    real_write_table = pq.write_table

    def tracked_write_table(*args, **kwargs):
        with lock:
            enc_stats["now"] += 1
            enc_stats["max"] = max(enc_stats["max"], enc_stats["now"])
        try:
            time.sleep(0.02)
            return real_write_table(*args, **kwargs)
        finally:
            with lock:
                enc_stats["now"] -= 1

    def tracked_put_write(_path):
        with lock:
            put_stats["now"] += 1
            put_stats["max"] = max(put_stats["max"], put_stats["now"])
        time.sleep(0.06)
        with lock:
            put_stats["now"] -= 1

    monkeypatch.setattr(pq, "write_table", tracked_write_table)
    recorder2._fs = _make_fake_s3(tracked_put_write)
    recorder2._local = False

    async def scenario_encode_cap():
        recorder2._executor = ThreadPoolExecutor(max_workers=8, thread_name_prefix="recorder-io")
        try:
            batch = rec._Batch()
            batch.jobs = [
                rec._Job(f"b/e/boot/data/e{i}.parquet", pa.table({"a": [i]}), 1, nbytes=rec.BYTES_DATA_EVENT)
                for i in range(12)
            ]
            batch.events = 12
            batch.bytes = 12 * rec.BYTES_DATA_EVENT
            recorder2._buffer_events = 12
            recorder2._buffer_bytes = batch.bytes
            await recorder2._upload(batch)
            assert recorder2._buffer_events == 0 and recorder2._buffer_bytes == 0
        finally:
            recorder2._executor.shutdown(wait=True)

    asyncio.run(scenario_encode_cap())
    assert 1 <= enc_stats["max"] <= 2
    assert put_stats["max"] >= 3


def test_peak_ingress_3400_evs_180_instruments_zero_drops(tmp_path):
    """bug.5355 (d): peak-ingress simulation using default config values
    (`flush_events=120k`, `max_events=320k`, `max_bytes=64MB`,
    `upload_concurrency=8`, `encode_concurrency=2`) across 180 instruments.

    Explicit time scale: `SCALE = 25.0`
    - Target real ingress: 3,400 ev/s -> simulated 85,000 ev/s
    - Target real R2 PUT RTT: 1.3 s -> simulated 0.052 s per PUT
    - Volume: 240,000 delta events (~70.6 s simulated peak, 2 full flushes)
    """
    import pyarrow as pa

    scale = 25.0
    target_rate = 3_400.0
    scaled_rate = target_rate * scale
    simulated_put_s = 1.3 / scale
    n_instruments = 180
    total_deltas = 240_000
    chunk_size = 1_000

    cfg = rec.RecorderConfig(
        uri=f"file://{tmp_path}",
        env=ENV,
        boot_id=BOOT,
        flush_seconds=3600.0,
        maintain_seconds=3600.0,
    )
    recorder = rec.Recorder(cfg)
    recorder._fs = _make_fake_s3(lambda _path: time.sleep(simulated_put_s))
    recorder._local = False

    shared_table = pa.table({"a": [1]})

    class _StubDelta:
        __slots__ = ("iid",)

        def __init__(self, iid: int) -> None:
            self.iid = iid

    async def stub_prepare(batch):
        jobs: list[rec._Job] = []
        batch.instruments = []
        for iid in list(batch.by_iid.keys()):
            bucket = batch.by_iid.pop(iid)
            count = bucket.events
            if count > 0:
                jobs.append(
                    rec._Job(
                        f"b/e/boot/data/inst-{iid}/{recorder._next_seq()}.parquet",
                        shared_table,
                        count,
                        nbytes=count * rec.BYTES_DATA_EVENT,
                    )
                )
        for name, rows in batch.rows.items():
            if not rows:
                continue
            row_bytes = sum(rec._row_nbytes(name, r) for r in rows)
            jobs.append(
                rec._Job(
                    f"b/e/boot/tables/{name}/{recorder._next_seq()}.parquet",
                    shared_table,
                    len(rows),
                    rows=name,
                    nbytes=row_bytes,
                )
            )
        batch.by_iid = {}
        batch.instruments = []
        return jobs

    recorder._prepare = stub_prepare  # type: ignore[method-assign]

    async def scenario():
        await recorder.start()
        peak_events = 0
        peak_bytes = 0
        sent = 0
        t0 = time.monotonic()
        while sent < total_deltas:
            n = min(chunk_size, total_deltas - sent)
            per_iid = max(1, n // n_instruments)
            for k in range(0, n, per_iid):
                cnt = min(per_iid, n - k)
                iid = (sent + k) % n_instruments
                recorder._add_data("deltas", [_StubDelta(iid)] * cnt, cnt * rec.BYTES_DATA_EVENT, sent + k + 1, iid=iid)
            sent += n
            peak_events = max(peak_events, recorder._buffer_events)
            peak_bytes = max(peak_bytes, recorder._buffer_bytes)
            due = t0 + sent / scaled_rate
            delay = due - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
        await recorder.stop()
        return peak_events, peak_bytes

    peak_events, peak_bytes = asyncio.run(scenario())
    status = recorder.status()
    assert status["dropped_events"] == 0
    assert status["upload_failures"] == 0
    assert status["buffer_depth"] == 0
    assert status["buffer_bytes"] == 0
    assert peak_events <= cfg.max_events
    assert peak_bytes <= cfg.max_bytes
    # Exact event conservation: boot_start + all deltas + boot_end.
    assert status["total_events"] == total_deltas + 2


def test_cancel_mid_upload_preserves_already_retired_events_and_bytes(tmp_path):
    """bug.5355: cancelling `flush()` mid-`_upload()` after a job has already
    retired must record those flushed events/bytes immediately and keep exact
    `total_events` and `total_bytes` after the subsequent `stop()`/`flush()`."""
    import pyarrow as pa
    from concurrent.futures import ThreadPoolExecutor

    recorder = make_recorder(tmp_path, upload_concurrency=2)
    recorder._fs = _make_fake_s3()
    recorder._local = False
    j2_started = threading.Event()
    j2_release = threading.Event()
    real_put = recorder._put

    def gated_put(job):
        if job.path.endswith("j2.parquet"):
            j2_started.set()
            j2_release.wait(timeout=5.0)
        real_put(job)

    recorder._put = gated_put  # type: ignore[method-assign]
    boot_end_jobs: list[rec._Job] = []

    async def stub_prepare(batch):
        rows = batch.rows[rec.TABLE_MARKERS]
        row_bytes = sum(rec._row_nbytes(rec.TABLE_MARKERS, r) for r in rows)
        job = rec._Job(
            "b/e/boot/tables/feed_markers/end.parquet",
            pa.table({"a": [9]}),
            len(rows),
            rows=rec.TABLE_MARKERS,
            nbytes=row_bytes,
        )
        boot_end_jobs.append(job)
        return [job]

    recorder._prepare = stub_prepare  # type: ignore[method-assign]

    async def scenario():
        recorder._wake = asyncio.Event()
        recorder._lock = asyncio.Lock()
        recorder._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="recorder-io")
        try:
            batch = rec._Batch()
            j1 = rec._Job("b/e/boot/data/j1.parquet", pa.table({"a": [1]}), 40, nbytes=40 * rec.BYTES_DATA_EVENT)
            j2 = rec._Job("b/e/boot/data/j2.parquet", pa.table({"a": [2]}), 60, nbytes=60 * rec.BYTES_DATA_EVENT)
            batch.jobs = [j1, j2]
            batch.events = 100
            batch.bytes = 100 * rec.BYTES_DATA_EVENT
            recorder._pending.append(batch)
            recorder._buffer_events = 100
            recorder._buffer_bytes = 100 * rec.BYTES_DATA_EVENT

            flush_task = asyncio.create_task(recorder.flush())
            for _ in range(500):
                if j2_started.is_set() and j1.released:
                    break
                await asyncio.sleep(0.01)
            assert j2_started.is_set() and j1.released and not j2.released

            flush_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await flush_task

            assert batch.inflight is False
            assert recorder._total_events == 40
            assert recorder._total_bytes == j1.size
            assert recorder._uploaded == 0
            assert recorder._buffer_events == 60
            assert recorder._buffer_bytes == 60 * rec.BYTES_DATA_EVENT

            j2_release.set()
            await recorder.stop()
            assert recorder._buffer_events == 0 and recorder._buffer_bytes == 0
            assert recorder._uploaded == 0
            assert recorder._total_events == 101  # j1 (40) + j2 (60) + boot_end (1)
            assert recorder._total_bytes == j1.size + j2.size + boot_end_jobs[0].size
        finally:
            j2_release.set()
            recorder._executor.shutdown(wait=True)

    asyncio.run(scenario())


# ── story.5075 Slice 1B: selective hot flushes, heaviest-first, partial cap ──


def _make_iid_deltas(feed: TapeFeed, iid: Any, count: int, base_ts: int):
    from nautilus_trader.model.data import BookOrder, OrderBookDelta, OrderBookDeltas
    from nautilus_trader.model.enums import BookAction, OrderSide, RecordFlag

    inst = feed.instruments[iid]
    items = [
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
            ts_event=base_ts + k * 1_000,
            ts_init=base_ts + k * 1_000,
        )
        for k in range(count)
    ]
    return OrderBookDeltas(iid, items)


def _make_iid_trade(feed: TapeFeed, iid: Any, ts: int, tid: str):
    from nautilus_trader.model.data import TradeTick
    from nautilus_trader.model.enums import AggressorSide
    from nautilus_trader.model.identifiers import TradeId

    inst = feed.instruments[iid]
    return TradeTick(
        instrument_id=iid,
        price=inst.make_price(0.45),
        size=inst.make_qty(12),
        aggressor_side=AggressorSide.BUYER,
        trade_id=TradeId(tid),
        ts_event=ts,
        ts_init=ts,
    )


def test_slice1b_env_tuning_bounds_and_coupling_guards(caplog):
    caplog.set_level(logging.ERROR, logger="poly-paper-sidecar")
    base_file = {"PAPER_RECORD_URI": "file:///tmp/tape"}
    base_s3 = {
        "POLY_TAPE_S3_ENDPOINT": "https://acct.r2.cloudflarestorage.com",
        "POLY_TAPE_S3_BUCKET": "poly-tape",
        "POLY_TAPE_S3_WRITE_KEY_ID": "id",
        "POLY_TAPE_S3_WRITE_SECRET": "secret",
    }

    # Unset tape settings ignore invalid tuning knobs (no_tape_settings).
    off, reason = rec.config_from_environ({"PAPER_RECORD_UPLOAD_CONCURRENCY": "999"}, boot_id=BOOT, env=ENV)
    assert off is None and reason == "no_tape_settings"

    # Defaults apply on both file:// and s3:// branches; whitespace-only falls back to default.
    for env_vars in (base_file, {**base_s3, "PAPER_RECORD_FLUSH_EVENTS": "   "}):
        cfg, err = rec.config_from_environ(env_vars, boot_id=BOOT, env=ENV)
        assert err == "" and cfg is not None
        assert (
            cfg.upload_concurrency,
            cfg.encode_concurrency,
            cfg.flush_events,
            cfg.max_events,
            cfg.max_bytes,
            cfg.min_hot_flush_events,
        ) == (12, 2, 120_000, 320_000, 64_000_000, 250)

    # Lower and upper bounds accepted.
    lo_cfg, err = rec.config_from_environ(
        {
            **base_file,
            "PAPER_RECORD_UPLOAD_CONCURRENCY": "1",
            "PAPER_RECORD_ENCODE_CONCURRENCY": "1",
            "PAPER_RECORD_FLUSH_EVENTS": "20000",
            "PAPER_RECORD_MAX_EVENTS": "80000",
            "PAPER_RECORD_MAX_BYTES": "16000000",
            "PAPER_RECORD_MIN_HOT_FLUSH_EVENTS": "0",
        },
        boot_id=BOOT,
        env=ENV,
    )
    assert err == "" and lo_cfg is not None
    assert (
        lo_cfg.upload_concurrency,
        lo_cfg.encode_concurrency,
        lo_cfg.flush_events,
        lo_cfg.max_events,
        lo_cfg.max_bytes,
        lo_cfg.min_hot_flush_events,
    ) == (1, 1, 20_000, 80_000, 16_000_000, 0)

    hi_cfg, err = rec.config_from_environ(
        {
            **base_s3,
            "PAPER_RECORD_UPLOAD_CONCURRENCY": "16",
            "PAPER_RECORD_ENCODE_CONCURRENCY": "2",
            "PAPER_RECORD_FLUSH_EVENTS": "240000",
            "PAPER_RECORD_MAX_EVENTS": "320000",
            "PAPER_RECORD_MAX_BYTES": "64000000",
            "PAPER_RECORD_MIN_HOT_FLUSH_EVENTS": "100000",
        },
        boot_id=BOOT,
        env=ENV,
    )
    assert err == "" and hi_cfg is not None
    assert (
        hi_cfg.upload_concurrency,
        hi_cfg.encode_concurrency,
        hi_cfg.flush_events,
        hi_cfg.max_events,
        hi_cfg.max_bytes,
        hi_cfg.min_hot_flush_events,
    ) == (16, 2, 240_000, 320_000, 64_000_000, 100_000)

    bad_cases = [
        {"PAPER_RECORD_UPLOAD_CONCURRENCY": "0"},
        {"PAPER_RECORD_UPLOAD_CONCURRENCY": "17"},
        {"PAPER_RECORD_ENCODE_CONCURRENCY": "3"},
        {"PAPER_RECORD_FLUSH_EVENTS": "19999"},
        {"PAPER_RECORD_FLUSH_EVENTS": "240001"},
        {"PAPER_RECORD_MAX_EVENTS": "79999"},
        {"PAPER_RECORD_MAX_EVENTS": "320001"},
        {"PAPER_RECORD_MAX_BYTES": "15999999"},
        {"PAPER_RECORD_MAX_BYTES": "64000001"},
        {"PAPER_RECORD_MIN_HOT_FLUSH_EVENTS": "100001"},
        {"PAPER_RECORD_UPLOAD_CONCURRENCY": "١٢"},  # non-ASCII digit
        {"PAPER_RECORD_UPLOAD_CONCURRENCY": "+12"},
        {"PAPER_RECORD_UPLOAD_CONCURRENCY": "-1"},
        {"PAPER_RECORD_UPLOAD_CONCURRENCY": "12.0"},
        {"PAPER_RECORD_FLUSH_EVENTS": "120_000"},
        {"PAPER_RECORD_MIN_HOT_FLUSH_EVENTS": "abc"},
        # Coupling guards
        {"PAPER_RECORD_FLUSH_EVENTS": "200000", "PAPER_RECORD_MAX_EVENTS": "200000"},
        {"PAPER_RECORD_MAX_EVENTS": "300000", "PAPER_RECORD_MAX_BYTES": "50000000"},
    ]
    for override in bad_cases:
        with pytest.raises(ValueError):
            rec.config_from_environ({**base_file, **override}, boot_id=BOOT, env=ENV)

    # Recorder.from_environ fails closed cleanly without raising.
    caplog.clear()
    disabled = rec.Recorder.from_environ(
        {**base_file, "PAPER_RECORD_ENCODE_CONCURRENCY": "3"}, boot_id=BOOT, env=ENV
    )
    assert disabled.enabled is False and disabled.reason == "settings_failed:ValueError"
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_INIT_FAILED for r in caplog.records)


def test_slice1b_selective_hot_flush_defers_cold_flushes_instruments_and_rows_and_falls_back(tmp_path):
    # Scenario A: hot (249 deltas + 1 trade = 250 >= 250) flushes alongside
    # instruments + all control rows; cold (248 deltas + 1 trade = 249 < 250) stays buffered.
    clock = {"now": 10_000.0}
    cfg_a = rec.RecorderConfig(
        uri=f"file://{tmp_path / 'a'}",
        env=ENV,
        boot_id=BOOT,
        flush_seconds=3600.0,
        flush_events=500,
        min_hot_flush_events=250,
        maintain_seconds=3600.0,
    )
    recorder = rec.Recorder(cfg_a, wall=lambda: clock["now"])
    feed, _venue = make_venue(recorder)
    iid0, iid1 = feed.iids
    base_ts = feed.now_ns()

    async def scenario_a() -> None:
        await recorder.start()
        recorder._held_iids.update(feed.iids)
        recorder.instrument(feed.instruments[iid0])
        recorder.instrument(feed.instruments[iid1])
        recorder.deltas(_make_iid_deltas(feed, iid0, 249, base_ts))
        recorder.trade(_make_iid_trade(feed, iid0, base_ts + 300_000, "t-hot"))
        recorder.deltas(_make_iid_deltas(feed, iid1, 248, base_ts))
        recorder.trade(_make_iid_trade(feed, iid1, base_ts + 300_000, "t-cold"))
        stamp = recorder.stamp()
        recorder.command(
            command="place_maker", account_hash="h", received_ns=base_ts, result="accepted", http_status=200, stamp=stamp
        )
        from types import SimpleNamespace

        recorder.fill(
            "h",
            SimpleNamespace(order_id="o1", client_order_id="c1", side="BUY"),
            SimpleNamespace(
                ts_event=base_ts + 1,
                instrument_id=iid0,
                last_qty=SimpleNamespace(as_double=lambda: 5.0),
                last_px=SimpleNamespace(as_double=lambda: 0.45),
                commission=SimpleNamespace(as_double=lambda: 0.0),
                liquidity_side=SimpleNamespace(name="MAKER"),
                trade_id="tr-1",
            ),
        )
        prev_full = recorder._last_full_flush
        clock["now"] += 20.0
        await recorder.flush(kind="hot")
        st = recorder.status()
        assert st["flush_kind"] == "hot"
        assert st["carried_events"] == 249
        assert st["buffer_depth"] == 249
        assert st["buffer_bytes"] == 249 * rec.BYTES_DATA_EVENT
        # 2 instruments + 1 hot delta file + 1 hot trade file + 3 control row tables = 7 files.
        assert st["files_uploaded"] == 7
        assert recorder._last_full_flush == prev_full  # hot flush must not reset full-flush age clock

        # Immediately after hot flush: instruments + rows are durable; cold token data is still deferred.
        cat = catalog_of(recorder)
        assert len(cat.instruments()) == 2
        assert len(cat.order_book_deltas()) == 249
        assert len(cat.trade_ticks()) == 1
        assert len(table_rows(recorder._root, rec.TABLE_COMMANDS)) == 1
        assert len(table_rows(recorder._root, rec.TABLE_FILLS)) == 1
        assert len(table_rows(recorder._root, rec.TABLE_MARKERS)) >= 1

        # Shutdown drains carried cold events with exact readback.
        clock["now"] += 10.0
        await recorder.stop()
        st_end = recorder.status()
        assert st_end["flush_kind"] == "shutdown"
        assert st_end["carried_events"] == 0
        assert st_end["buffer_depth"] == 0
        assert st_end["dropped_events"] == 0

    asyncio.run(scenario_a())
    cat_a = catalog_of(recorder)
    assert len(cat_a.order_book_deltas()) == 497
    assert len(cat_a.trade_ticks()) == 2
    assert len(cat_a.instruments()) == 2

    # Scenario B: hot_events < flush_events // 2 falls back to a full flush.
    rec_b = make_recorder(tmp_path / "b", flush_events=600, min_hot_flush_events=250)
    feed_b, _ = make_venue(rec_b)

    async def scenario_b() -> None:
        await rec_b.start()
        rec_b._held_iids.update(feed_b.iids)
        rec_b.deltas(_make_iid_deltas(feed_b, feed_b.iids[0], 200, base_ts))
        rec_b.deltas(_make_iid_deltas(feed_b, feed_b.iids[1], 200, base_ts))
        await rec_b.flush(kind="hot")
        st = rec_b.status()
        assert st["flush_kind"] == "full" and st["carried_events"] == 0 and st["buffer_depth"] == 0
        await rec_b.stop()

    asyncio.run(scenario_b())

    # Scenario C: min_hot_flush_events=0 disables selective flushing.
    rec_c = make_recorder(tmp_path / "c", flush_events=500, min_hot_flush_events=0)
    feed_c, _ = make_venue(rec_c)

    async def scenario_c() -> None:
        await rec_c.start()
        rec_c._held_iids.update(feed_c.iids)
        rec_c.deltas(_make_iid_deltas(feed_c, feed_c.iids[0], 400, base_ts))
        rec_c.deltas(_make_iid_deltas(feed_c, feed_c.iids[1], 100, base_ts))
        await rec_c.flush(kind="hot")
        st = rec_c.status()
        assert st["flush_kind"] == "full" and st["carried_events"] == 0 and st["buffer_depth"] == 0
        await rec_c.stop()

    asyncio.run(scenario_c())


def test_slice1b_max_age_durability_bound_and_rss_override_flush_cold_instruments(tmp_path, monkeypatch):
    # (a) Continuous hot volume wakes promote to "full" once wall - _last_full_flush >= flush_seconds.
    clock = {"now": 1_000.0}
    rec_a = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 'age'}",
            env=ENV,
            boot_id=BOOT,
            flush_seconds=120.0,
            flush_events=500,
            min_hot_flush_events=250,
            maintain_seconds=3600.0,
        ),
        wall=lambda: clock["now"],
    )
    feed_a, _ = make_venue(rec_a)
    iid0, iid1 = feed_a.iids
    base_ts = feed_a.now_ns()

    async def scenario_age() -> None:
        await rec_a.start()
        rec_a._held_iids.update(feed_a.iids)
        rec_a.deltas(_make_iid_deltas(feed_a, iid1, 100, base_ts))  # cold
        rec_a.deltas(_make_iid_deltas(feed_a, iid0, 500, base_ts))  # triggers hot wake
        for _ in range(200):
            if rec_a.status()["flush_kind"] == "hot":
                break
            await asyncio.sleep(0.01)
        assert rec_a.status()["flush_kind"] == "hot"
        assert rec_a.status()["carried_events"] == 100
        assert rec_a.status()["buffer_depth"] == 100

        # Advance past flush_seconds and trigger another hot wake -> promoted to "full".
        clock["now"] += 121.0
        rec_a.deltas(_make_iid_deltas(feed_a, iid0, 500, base_ts + 1_000_000))
        for _ in range(200):
            if rec_a.status()["flush_kind"] == "full":
                break
            await asyncio.sleep(0.01)
        assert rec_a.status()["flush_kind"] == "full"
        assert rec_a.status()["carried_events"] == 0
        assert rec_a.status()["buffer_depth"] == 0
        assert len(catalog_of(rec_a).order_book_deltas()) == 1_100
        await rec_a.stop()

    asyncio.run(scenario_age())

    # (b) Real short timer flushes carried cold events after a hot flush.
    rec_b = make_recorder(tmp_path / "timer", flush_seconds=0.35, flush_events=500, min_hot_flush_events=250)
    feed_b, _ = make_venue(rec_b)

    async def scenario_timer() -> None:
        await rec_b.start()
        rec_b._held_iids.update(feed_b.iids)
        rec_b.deltas(_make_iid_deltas(feed_b, feed_b.iids[0], 450, base_ts))
        rec_b.deltas(_make_iid_deltas(feed_b, feed_b.iids[1], 50, base_ts))
        await rec_b.flush(kind="hot")
        assert rec_b.status()["flush_kind"] == "hot" and rec_b.status()["buffer_depth"] == 50
        for _ in range(200):
            if rec_b.status()["flush_kind"] == "full" and rec_b.status()["buffer_depth"] == 0:
                break
            await asyncio.sleep(0.02)
        assert rec_b.status()["flush_kind"] == "full" and rec_b.status()["buffer_depth"] == 0
        assert len(catalog_of(rec_b).order_book_deltas()) == 500
        await rec_b.stop()

    asyncio.run(scenario_timer())

    # (c) RSS wake overrides a pending "hot" wake and flushes everything.
    rss_clock = {"now": 5_000.0}
    rec_c = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 'rss'}",
            env=ENV,
            boot_id=BOOT,
            flush_seconds=3600.0,
            flush_events=20_000,
            min_hot_flush_events=250,
            maintain_seconds=3600.0,
            flush_rss_ratio=0.75,
        ),
        wall=lambda: rss_clock["now"],
    )
    feed_c, _ = make_venue(rec_c)
    monkeypatch.setattr(
        rec,
        "process_memory",
        lambda: {"rss_mb": 700.0, "rss_anon_mb": 700.0, "rss_peak_mb": 700.0, "cgroup_mb": 700.0, "mem_limit_mb": 768.0, "pyarrow_mb": 0.0},
    )

    async def scenario_rss() -> None:
        await rec_c.start()
        rec_c._mem_limit_mb = 768.0
        rec_c._held_iids.update(feed_c.iids)
        rec_c.deltas(_make_iid_deltas(feed_c, feed_c.iids[0], 10_000, base_ts))
        rec_c.deltas(_make_iid_deltas(feed_c, feed_c.iids[1], 100, base_ts))
        rec_c._wake_reason = "hot"  # simulate prior hot wake before RSS trigger fires
        assert rec_c._maybe_wake_for_rss() is True
        assert rec_c._wake_reason == "rss"
        for _ in range(200):
            if rec_c.status()["flush_kind"] == "rss":
                break
            await asyncio.sleep(0.02)
        assert rec_c.status()["flush_kind"] == "rss"
        assert rec_c.status()["carried_events"] == 0
        assert rec_c.status()["buffer_depth"] == 0
        await rec_c.stop()

    asyncio.run(scenario_rss())


def test_slice1b_heaviest_first_upload_order(tmp_path):
    import pyarrow as pa
    from concurrent.futures import ThreadPoolExecutor

    # Part 1: _prepare marks is_instrument=True strictly on instrument jobs.
    rec_prep = make_recorder(tmp_path / "prep")
    feed, _ = make_venue(rec_prep)
    base_ts = feed.now_ns()

    async def check_prepare() -> None:
        rec_prep._held_iids.update(feed.iids)
        rec_prep.instrument(feed.instruments[feed.iids[0]])
        rec_prep.deltas(_make_iid_deltas(feed, feed.iids[0], 5, base_ts))
        rec_prep.deltas(_make_iid_deltas(feed, feed.iids[1], 200, base_ts))
        rec_prep.marker("subscribe", iid=feed.iids[0])
        batch = rec_prep._open
        rec_prep._open = rec._Batch()
        jobs = await rec_prep._prepare(batch)
        inst_jobs = [j for j in jobs if j.is_instrument]
        row_jobs = [j for j in jobs if j.rows is not None]
        data_jobs = [j for j in jobs if not j.is_instrument and j.rows is None]
        assert len(inst_jobs) == 1 and len(row_jobs) == 1 and len(data_jobs) == 2

    asyncio.run(check_prepare())

    # Part 2: _upload sends rows & instruments before data jobs, data jobs descending by events.
    rec_up = make_recorder(tmp_path / "up", upload_concurrency=1)
    uploaded_order: list[str] = []
    rec_up._fs = _make_fake_s3(lambda p: uploaded_order.append(p.rsplit("/", 1)[-1]))
    rec_up._local = False

    async def check_upload() -> None:
        rec_up._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="recorder-io")
        try:
            tbl = pa.table({"a": [1]})
            jobs = [
                rec._Job("b/e/boot/data/d5.parquet", tbl, 5, nbytes=5 * rec.BYTES_DATA_EVENT),
                rec._Job("b/e/boot/data/d500.parquet", tbl, 500, nbytes=500 * rec.BYTES_DATA_EVENT),
                rec._Job("b/e/boot/data/inst.parquet", tbl, 1, nbytes=rec.BYTES_INSTRUMENT, is_instrument=True),
                rec._Job("b/e/boot/data/d50.parquet", tbl, 50, nbytes=50 * rec.BYTES_DATA_EVENT),
                rec._Job("b/e/boot/tables/feed_markers/m.parquet", tbl, 2, rows=rec.TABLE_MARKERS, nbytes=600),
                rec._Job("b/e/boot/data/d200.parquet", tbl, 200, nbytes=200 * rec.BYTES_DATA_EVENT),
            ]
            batch = rec._Batch()
            batch.jobs = jobs
            batch.events = sum(j.events for j in jobs)
            batch.bytes = sum(j.nbytes for j in jobs)
            rec_up._buffer_events = batch.events
            rec_up._buffer_bytes = batch.bytes
            await rec_up._upload(batch)
            assert uploaded_order[:2] == ["m.parquet", "inst.parquet"]
            assert uploaded_order[2:] == ["d500.parquet", "d200.parquet", "d50.parquet", "d5.parquet"]
        finally:
            rec_up._executor.shutdown(wait=True)

    asyncio.run(check_upload())


def test_slice1b_deterministic_partial_open_eviction_protects_instruments_and_rows(tmp_path):
    recorder = make_recorder(tmp_path, max_events=500, max_bytes=10**9)
    # Instruments and control rows must never be evicted by _enforce_cap.
    inst1, inst2 = object(), object()
    recorder._add_data("instruments", [inst1, inst2], 2 * rec.BYTES_INSTRUMENT, 50, iid="0x1-inst.POLYMARKET")
    recorder.marker("subscribe", condition_id="0x1", ts_ns=60)
    recorder.command(
        command="place_maker", account_hash="h", received_ns=61, result="accepted", http_status=200, client_order_id="c1"
    )

    iid_a = "0x1-toka.POLYMARKET"  # 400 events, first_ns=200 (evicted 1st: heaviest)
    iid_b = "0x1-tokb.POLYMARKET"  # 300 events, first_ns=100 (evicted 2nd: earlier first_ns)
    iid_c = "0x1-tokc.POLYMARKET"  # 300 events, first_ns=150 (evicted 3rd: str(iid) tie-break vs tokd)
    iid_d = "0x1-tokd.POLYMARKET"  # 300 events, first_ns=150 (survives)
    iid_e = "0x1-toke.POLYMARKET"  # 100 events, first_ns=50 (survives)

    # Populate directly without triggering cap until the last bucket is added.
    recorder._dropping = True
    recorder._add_data("deltas", [object()] * 400, 400 * rec.BYTES_DATA_EVENT, 900, iid=iid_a, first_ts=200)
    recorder._add_data("deltas", [object()] * 300, 300 * rec.BYTES_DATA_EVENT, 800, iid=iid_b, first_ts=100)
    recorder._add_data("deltas", [object()] * 300, 300 * rec.BYTES_DATA_EVENT, 850, iid=iid_c, first_ts=150)
    recorder._add_data("deltas", [object()] * 300, 300 * rec.BYTES_DATA_EVENT, 860, iid=iid_d, first_ts=150)
    recorder._add_data("deltas", [object()] * 100, 100 * rec.BYTES_DATA_EVENT, 700, iid=iid_e, first_ts=50)
    recorder._dropping = False

    # Total = 1404 events; target = int(500 * 0.85) = 425 -> evicts A (400), B (300), C (300) => 404 <= 425.
    recorder._enforce_cap()
    assert set(recorder._open.by_iid.keys()) == {iid_d, iid_e}
    assert recorder._open.instruments == [inst1, inst2]
    assert len(recorder._open.rows[rec.TABLE_COMMANDS]) == 1
    assert any(m["kind"] == "subscribe" for m in recorder._open.rows[rec.TABLE_MARKERS])

    gap_rows = [m for m in recorder._open.rows[rec.TABLE_MARKERS] if m["kind"] == "gap"]
    assert len(gap_rows) == 1
    gap = json.loads(gap_rows[0]["detail"])
    assert gap["cause"] == "recorder_buffer_overflow"
    assert gap["dropped_events"] == 1_000
    assert gap["dropped_bytes"] == 1_000 * rec.BYTES_DATA_EVENT
    assert set(gap["instruments"]) == {iid_a, iid_b, iid_c}
    assert set(gap["tokens"]) == {"toka", "tokb", "tokc"}
    assert gap["from_ns"] == 100 and gap["to_ns"] == 900
    assert recorder._buffer_events == recorder._open.events
    assert recorder._buffer_bytes == recorder._open.bytes


def test_slice1b_put_reduction_math_and_retry_shutdown_conservation(tmp_path):
    import pyarrow as pa

    # Part (a): Side-by-side 280-instrument 5-pool simulation (30 hot = 92% of 2,800 ev/s,
    # 250 cold = 8%) over 600 s with flush_events=120k, flush_seconds=120 s.
    shared_table = pa.table({"a": [1]})

    def run_sim(min_hot: int) -> dict[str, Any]:
        clock = {"now": 10_000.0}
        cfg = rec.RecorderConfig(
            uri=f"file://{tmp_path / f'sim-{min_hot}'}",
            env=ENV,
            boot_id=BOOT,
            flush_seconds=120.0,
            flush_events=120_000,
            max_events=320_000,
            max_bytes=64_000_000,
            min_hot_flush_events=min_hot,
            maintain_seconds=3600.0,
        )
        r = rec.Recorder(cfg, wall=lambda: clock["now"])
        put_counts: list[tuple[str, int]] = []
        r._fs = _make_fake_s3()
        r._local = False

        async def stub_prepare(batch):
            jobs: list[rec._Job] = []
            batch.instruments = []
            for iid in list(batch.by_iid.keys()):
                b = batch.by_iid.pop(iid)
                if b.events > 0:
                    jobs.append(
                        rec._Job(
                            f"b/e/boot/data/{iid}/{r._next_seq()}.parquet",
                            shared_table,
                            b.events,
                            nbytes=b.events * rec.BYTES_DATA_EVENT,
                        )
                    )
            for name, rows in batch.rows.items():
                if rows:
                    jobs.append(
                        rec._Job(
                            f"b/e/boot/tables/{name}/{r._next_seq()}.parquet",
                            shared_table,
                            len(rows),
                            rows=name,
                            nbytes=sum(rec._row_nbytes(name, row) for row in rows),
                        )
                    )
            batch.by_iid = {}
            return jobs

        r._prepare = stub_prepare  # type: ignore[method-assign]

        async def sim() -> None:
            from concurrent.futures import ThreadPoolExecutor

            r._wake = asyncio.Event()
            r._lock = asyncio.Lock()
            r._executor = ThreadPoolExecutor(max_workers=12, thread_name_prefix="recorder-io")
            r._last_flush = clock["now"]
            r._last_full_flush = clock["now"]
            r.marker("boot_start")
            cold_carry = [0.0] * 250
            hot_carry = [0.0] * 30
            hot_rate = (2_800.0 * 0.92) / 30.0
            cold_rate = (2_800.0 * 0.08) / 250.0
            try:
                for sec in range(1, 601):
                    clock["now"] = 10_000.0 + sec
                    for i in range(30):
                        hot_carry[i] += hot_rate
                        cnt = int(hot_carry[i])
                        if cnt:
                            hot_carry[i] -= cnt
                            r._add_data("deltas", [object()] * cnt, cnt * rec.BYTES_DATA_EVENT, sec * 1_000_000, iid=f"h{i}")
                    for i in range(250):
                        cold_carry[i] += cold_rate
                        cnt = int(cold_carry[i])
                        if cnt:
                            cold_carry[i] -= cnt
                            r._add_data("deltas", [object()] * cnt, cnt * rec.BYTES_DATA_EVENT, sec * 1_000_000, iid=f"c{i}")
                    due_full = (clock["now"] - r._last_full_flush) >= cfg.flush_seconds
                    due_vol = r._open.events >= cfg.flush_events
                    if due_full or due_vol:
                        await r.flush(kind="full" if due_full else "hot")
                        st = r.status()
                        put_counts.append((st["flush_kind"], st["files_uploaded"]))
                r.marker("boot_end")
                await r.flush(kind="shutdown")
                st = r.status()
                put_counts.append((st["flush_kind"], st["files_uploaded"]))
            finally:
                r._executor.shutdown(wait=True)

        asyncio.run(sim())
        st = r.status()
        assert st["dropped_events"] == 0 and st["upload_failures"] == 0 and st["buffer_depth"] == 0
        return {"puts": put_counts, "total_puts": sum(n for _, n in put_counts), "total_events": st["total_events"]}

    base = run_sim(0)
    s1b = run_sim(250)
    assert s1b["total_events"] == base["total_events"]
    base_avg = sum(n for k, n in base["puts"] if k == "full") / max(1, sum(1 for k, _ in base["puts"] if k == "full"))
    hot_flushes = [n for k, n in s1b["puts"] if k == "hot"]
    assert hot_flushes
    hot_avg = sum(hot_flushes) / len(hot_flushes)
    total_red = 1.0 - (s1b["total_puts"] / base["total_puts"])
    per_vol_red = 1.0 - (hot_avg / base_avg)
    assert total_red >= 0.50, f"expected >=50% total PUT reduction, got {total_red:.3f}"
    assert per_vol_red >= 0.75, f"expected >=75% per-volume-flush PUT reduction, got {per_vol_red:.3f}"

    # Part (b): retry + mid-upload cancel + shutdown with carried cold events conserves all events & bytes.
    rec_r = make_recorder(tmp_path / "retry", flush_events=500, min_hot_flush_events=250, upload_concurrency=2)
    fail_once = {"armed": True}
    block_j2 = {"armed": False}
    j2_started = threading.Event()
    j2_release = threading.Event()
    real_put = rec_r._put

    def flaky_put(job):
        if fail_once["armed"] and job.path.endswith("hot-b.parquet"):
            fail_once["armed"] = False
            raise OSError("transient 503")
        if block_j2["armed"] and job.path.endswith("hot-b.parquet"):
            block_j2["armed"] = False
            j2_started.set()
            j2_release.wait(timeout=5.0)
        real_put(job)

    rec_r._fs = _make_fake_s3()
    rec_r._local = False
    rec_r._put = flaky_put  # type: ignore[method-assign]
    expected_sizes: list[rec._Job] = []

    async def retry_prepare(batch):
        jobs: list[rec._Job] = []
        for iid in sorted(batch.by_iid.keys()):
            b = batch.by_iid.pop(iid)
            if b.events > 0:
                j = rec._Job(
                    f"b/e/boot/data/{iid}.parquet",
                    shared_table,
                    b.events,
                    nbytes=b.events * rec.BYTES_DATA_EVENT,
                )
                expected_sizes.append(j)
                jobs.append(j)
        for name, rows in batch.rows.items():
            if rows:
                j = rec._Job(
                    f"b/e/boot/tables/{name}/{rec_r._next_seq()}.parquet",
                    shared_table,
                    len(rows),
                    rows=name,
                    nbytes=sum(rec._row_nbytes(name, row) for row in rows),
                )
                expected_sizes.append(j)
                jobs.append(j)
        batch.by_iid = {}
        return jobs

    rec_r._prepare = retry_prepare  # type: ignore[method-assign]

    async def scenario_retry() -> None:
        from concurrent.futures import ThreadPoolExecutor

        rec_r._wake = asyncio.Event()
        rec_r._lock = asyncio.Lock()
        rec_r._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="recorder-io")
        try:
            rec_r.marker("boot_start")
            rec_r._add_data("deltas", [object()] * 300, 300 * rec.BYTES_DATA_EVENT, 1, iid="hot-a")
            rec_r._add_data("deltas", [object()] * 300, 300 * rec.BYTES_DATA_EVENT, 2, iid="hot-b")
            rec_r._add_data("deltas", [object()] * 50, 50 * rec.BYTES_DATA_EVENT, 3, iid="cold-c")

            # 1st hot flush: hot-b fails once, cold-c stays carried in `_open`.
            await rec_r.flush(kind="hot")
            assert rec_r._upload_failures == 1
            assert set(rec_r._open.by_iid.keys()) == {"cold-c"} and rec_r._open.events == 50
            assert rec_r._pending and any(j.path.endswith("hot-b.parquet") and not j.released for j in rec_r._pending[0].jobs or [])

            # 2nd hot flush: cancel mid-flight while hot-b blocks; shutdown drains everything.
            block_j2["armed"] = True
            task = asyncio.create_task(rec_r.flush(kind="hot"))
            assert await asyncio.to_thread(j2_started.wait, 5.0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            j2_release.set()
            await rec_r.stop()
        finally:
            j2_release.set()
            rec_r._executor.shutdown(wait=True)

    asyncio.run(scenario_retry())
    st_r = rec_r.status()
    assert st_r["dropped_events"] == 0
    assert st_r["buffer_depth"] == 0 and st_r["buffer_bytes"] == 0
    assert st_r["total_events"] == 652  # 300 + 300 + 50 + boot_start + boot_end
    assert st_r["total_bytes"] == sum(j.size for j in expected_sizes)


# ── story.5075 Slice 1C: boot-durable daily cap, rollover reseed, PAPER_RECORD_ENV ──


def _utc_ts(year: int, month: int, day: int, hour: int = 0, minute: int = 0, second: int = 0) -> float:
    import calendar

    return float(calendar.timegm((year, month, day, hour, minute, second, 0, 0, 0)))


def _make_ledger_s3(*, list_handler):
    import io

    class _Buf(io.BytesIO):
        def __init__(self, path: str, on_close):
            super().__init__()
            self._path = path
            self._on_close = on_close

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            if exc[0] is None:
                self._on_close(self._path, self.getvalue())
            return False

    class LedgerS3:
        def __init__(self) -> None:
            self.objects: dict[str, bytes] = {}
            self.lock = threading.Lock()
            self.list_calls: list[dict[str, Any]] = []

        def call_s3(self, method: str, **kwargs: Any) -> dict[str, Any]:
            assert method == "list_objects_v2", method
            self.list_calls.append(dict(kwargs))
            return list_handler(self, kwargs)

        def open(self, path: str, mode: str):
            if "r" in mode:
                with self.lock:
                    data = self.objects.get(path)
                if data is None:
                    raise FileNotFoundError(path)
                return io.BytesIO(data)

            def _commit(p: str, data: bytes) -> None:
                with self.lock:
                    self.objects[p] = data

            return _Buf(path, _commit)

    return LedgerS3()


def test_slice1c_env_validation_daily_caps_and_record_env(caplog):
    import slate as slate_mod

    caplog.set_level(logging.ERROR, logger="poly-paper-sidecar")
    base_file = {"PAPER_RECORD_URI": "file:///tmp/tape"}
    base_s3 = {
        "POLY_TAPE_S3_ENDPOINT": "https://acct.r2.cloudflarestorage.com",
        "POLY_TAPE_S3_BUCKET": "poly-tape",
        "POLY_TAPE_S3_WRITE_KEY_ID": "id",
        "POLY_TAPE_S3_WRITE_SECRET": "secret",
    }

    # Unset tape settings ignore invalid Slice 1C knobs (no_tape_settings).
    off, reason = rec.config_from_environ(
        {
            "PAPER_RECORD_DAILY_CAP_BYTES": "1",
            "PAPER_RECORD_DAILY_HARD_CAP_BYTES": "1",
            "PAPER_RECORD_ENV": "_bad",
        },
        boot_id=BOOT,
        env="preview",
    )
    assert off is None and reason == "no_tape_settings"

    # Defaults preserve ABSENT_IS_OLD ($0 spend delta: 2e9 soft, 2.5e9 hard, passed env).
    for env_vars in (
        base_file,
        {
            **base_s3,
            "PAPER_RECORD_DAILY_CAP_BYTES": "   ",
            "PAPER_RECORD_DAILY_HARD_CAP_BYTES": "",
            "PAPER_RECORD_ENV": "  ",
        },
    ):
        cfg, err = rec.config_from_environ(env_vars, boot_id=BOOT, env="preview")
        assert err == "" and cfg is not None
        assert cfg.daily_cap_bytes == 2_000_000_000
        assert cfg.daily_hard_cap_bytes == 2_500_000_000
        assert cfg.env == "preview"

    # PAPER_RECORD_ENV overrides recorder prefix on both file:// and s3:// while slate stays on PAPER_RECORD_SLATE.
    f_cfg, err = rec.config_from_environ(
        {**base_file, "PAPER_RECORD_ENV": "preview-paper"}, boot_id=BOOT, env="preview"
    )
    assert err == "" and f_cfg is not None
    assert f_cfg.protocol_and_env_root() == ("file", "/tmp/tape/preview-paper")
    assert f_cfg.protocol_and_root() == ("file", f"/tmp/tape/preview-paper/{BOOT}")

    s_cfg, err = rec.config_from_environ(
        {**base_s3, "PAPER_RECORD_ENV": "preview-paper"}, boot_id=BOOT, env="preview"
    )
    assert err == "" and s_cfg is not None
    assert s_cfg.protocol_and_env_root() == ("s3", "poly-tape/preview-paper")
    assert s_cfg.protocol_and_root() == ("s3", f"poly-tape/preview-paper/{BOOT}")

    # Slate stays gated solely on PAPER_RECORD_SLATE regardless of PAPER_RECORD_ENV.
    slate_base, slate_base_err = slate_mod.config_from_environ({"PAPER_RECORD_SLATE": "1"})
    slate_on, slate_on_err = slate_mod.config_from_environ(
        {"PAPER_RECORD_SLATE": "1", "PAPER_RECORD_ENV": "preview-paper"}
    )
    slate_unset, slate_unset_err = slate_mod.config_from_environ({"PAPER_RECORD_ENV": "preview"})
    slate_off, slate_off_err = slate_mod.config_from_environ(
        {"PAPER_RECORD_SLATE": "0", "PAPER_RECORD_ENV": "preview"}
    )
    assert slate_base_err == "" and slate_base is not None
    assert slate_on_err == "" and slate_on == slate_base
    assert slate_unset is None and slate_unset_err == "slate_disabled"
    assert slate_off is None and slate_off_err == "slate_off"

    # Exact lower/upper bounds accepted.
    lo_cfg, err = rec.config_from_environ(
        {
            **base_file,
            "PAPER_RECORD_DAILY_CAP_BYTES": "100000000",
            "PAPER_RECORD_DAILY_HARD_CAP_BYTES": "100000000",
            "PAPER_RECORD_ENV": "a",
        },
        boot_id=BOOT,
        env="preview",
    )
    assert err == "" and lo_cfg is not None
    assert (lo_cfg.daily_cap_bytes, lo_cfg.daily_hard_cap_bytes, lo_cfg.env) == (100_000_000, 100_000_000, "a")

    hi_cfg, err = rec.config_from_environ(
        {
            **base_s3,
            "PAPER_RECORD_DAILY_CAP_BYTES": "50000000000",
            "PAPER_RECORD_DAILY_HARD_CAP_BYTES": "62500000000",
            "PAPER_RECORD_ENV": "a" * 64,
        },
        boot_id=BOOT,
        env="preview",
    )
    assert err == "" and hi_cfg is not None
    assert (hi_cfg.daily_cap_bytes, hi_cfg.daily_hard_cap_bytes, hi_cfg.env) == (
        50_000_000_000,
        62_500_000_000,
        "a" * 64,
    )

    ok_env_cfg, err = rec.config_from_environ(
        {**base_file, "PAPER_RECORD_ENV": "env_1.test-2"}, boot_id=BOOT, env="preview"
    )
    assert err == "" and ok_env_cfg is not None and ok_env_cfg.env == "env_1.test-2"

    # Direct RecorderConfig defaults & hard >= soft invariant.
    tiny = rec.RecorderConfig(uri="file:///x", env="e", boot_id="b", daily_cap_bytes=1)
    assert tiny.daily_hard_cap_bytes == 1
    std = rec.RecorderConfig(uri="file:///x", env="e", boot_id="b")
    assert std.daily_cap_bytes == 2_000_000_000 and std.daily_hard_cap_bytes == 2_500_000_000
    with pytest.raises(ValueError):
        rec.RecorderConfig(uri="file:///x", env="e", boot_id="b", daily_cap_bytes=1000, daily_hard_cap_bytes=999)

    bad_cases = [
        {"PAPER_RECORD_DAILY_CAP_BYTES": "99999999"},
        {"PAPER_RECORD_DAILY_CAP_BYTES": "50000000001"},
        {"PAPER_RECORD_DAILY_CAP_BYTES": "١٠٠٠٠٠٠٠٠"},
        {"PAPER_RECORD_DAILY_CAP_BYTES": "+100000000"},
        {"PAPER_RECORD_DAILY_CAP_BYTES": "-100000000"},
        {"PAPER_RECORD_DAILY_CAP_BYTES": "100000000.0"},
        {"PAPER_RECORD_DAILY_CAP_BYTES": "2_000_000_000"},
        {"PAPER_RECORD_DAILY_HARD_CAP_BYTES": "1999999999"},  # < default 2e9 soft cap
        {"PAPER_RECORD_DAILY_HARD_CAP_BYTES": "62500000001"},
        {"PAPER_RECORD_DAILY_HARD_CAP_BYTES": "abc"},
        {"PAPER_RECORD_DAILY_CAP_BYTES": "500000000", "PAPER_RECORD_DAILY_HARD_CAP_BYTES": "499999999"},
        {"PAPER_RECORD_ENV": "_daily_usage"},
        {"PAPER_RECORD_ENV": ".hidden"},
        {"PAPER_RECORD_ENV": "-bad"},
        {"PAPER_RECORD_ENV": "preview..paper"},
        {"PAPER_RECORD_ENV": "preview/sub"},
        {"PAPER_RECORD_ENV": "a" * 65},
        {"PAPER_RECORD_ENV": "preview\npaper"},
        {"PAPER_RECORD_ENV": "préview"},
    ]
    for override in bad_cases:
        with pytest.raises(ValueError):
            rec.config_from_environ({**base_file, **override}, boot_id=BOOT, env="preview")

    # Invalid Slice 1C env fails closed cleanly (recorder off, EVENT_RECORDER_INIT_FAILED logged).
    caplog.clear()
    disabled = rec.Recorder.from_environ(
        {**base_file, "PAPER_RECORD_ENV": "_daily_usage"}, boot_id=BOOT, env="preview"
    )
    assert disabled.enabled is False and disabled.reason == "settings_failed:ValueError"
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_INIT_FAILED for r in caplog.records)


def test_slice1c_restart_hydration_ledger_throttle_and_env_isolation(tmp_path, caplog):
    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")
    clock = {"now": _utc_ts(2026, 12, 30, 12, 0, 0)}

    # Boot 1: throttle skips ledger write under 300 s and 50 MB, writes on >=300 s and on stop().
    cfg1 = rec.RecorderConfig(
        uri=f"file://{tmp_path}",
        env="preview",
        boot_id="aaaa1111bbbb",
        flush_seconds=3600.0,
        flush_events=10**9,
        maintain_seconds=3600.0,
    )
    boot1 = rec.Recorder(cfg1, wall=lambda: clock["now"])
    feed1, venue1 = make_venue(boot1)
    ledger1 = tmp_path / "preview" / "_daily_usage" / "2026-12-30-aaaa1111bbbb.json"

    async def run_boot1() -> None:
        await boot1.start()
        await touch(feed1, venue1)
        feed1.play_until(at(feed1, 20))
        await boot1.flush()
        assert not ledger1.exists()  # throttled: <300 s and <50 MB
        clock["now"] += 300.0
        feed1.play_until(at(feed1, 40))
        await boot1.flush()
        assert boot1._usage_task is not None
        await boot1._usage_task
        assert ledger1.exists()
        mid_doc = json.loads(ledger1.read_text(encoding="utf-8"))
        assert mid_doc["v"] == 1
        assert mid_doc["day"] == "2026-12-30"
        assert mid_doc["boot_id"] == "aaaa1111bbbb"
        assert mid_doc["bytes"] == boot1.status()["total_bytes"]
        feed1.play_until(at(feed1, 60))
        await boot1.stop()

    asyncio.run(run_boot1())
    boot1_bytes = boot1.status()["total_bytes"]
    assert boot1_bytes > 0
    final_doc1 = json.loads(ledger1.read_text(encoding="utf-8"))
    assert final_doc1["bytes"] == boot1_bytes

    # Boot 1b: verify >= 50 MB byte-delta threshold triggers ledger write without waiting 300 s.
    cfg1b = rec.RecorderConfig(
        uri=f"file://{tmp_path}",
        env="byte-thresh",
        boot_id="111122223333",
        flush_seconds=3600.0,
        flush_events=10**9,
        maintain_seconds=3600.0,
        daily_usage_write_bytes=10,
    )
    boot1b = rec.Recorder(cfg1b, wall=lambda: clock["now"])
    feed1b, venue1b = make_venue(boot1b)
    ledger1b = tmp_path / "byte-thresh" / "_daily_usage" / "2026-12-30-111122223333.json"

    async def run_boot1b() -> None:
        await boot1b.start()
        await touch(feed1b, venue1b)
        feed1b.play_until(at(feed1b, 15))
        await boot1b.flush()
        assert boot1b._usage_task is not None
        await boot1b._usage_task
        assert ledger1b.exists()
        assert json.loads(ledger1b.read_text(encoding="utf-8"))["bytes"] == boot1b.status()["total_bytes"]
        await boot1b.stop()

    asyncio.run(run_boot1b())

    # Boot 2: same UTC day & env hydrates prior bytes off the event-loop thread, never double-counts self.
    caplog.clear()
    scan_threads: list[str] = []
    cfg2 = rec.RecorderConfig(
        uri=f"file://{tmp_path}",
        env="preview",
        boot_id="cccc2222dddd",
        flush_seconds=3600.0,
        flush_events=10**9,
        maintain_seconds=3600.0,
    )
    boot2 = rec.Recorder(cfg2, wall=lambda: clock["now"])
    real_scan = boot2._scan_usage_sync

    def tracked_scan(day: str):
        scan_threads.append(threading.current_thread().name)
        return real_scan(day)

    boot2._scan_usage_sync = tracked_scan  # type: ignore[method-assign]
    feed2, venue2 = make_venue(boot2)

    async def run_boot2() -> None:
        await boot2.start()
        st = boot2.status()
        assert st["bytes_today_prior_boots"] == boot1_bytes
        assert st["bytes_today_boot"] == 0
        assert st["bytes_today"] == boot1_bytes
        assert st["daily_cap_bytes"] == 2_000_000_000
        assert st["daily_hard_cap_bytes"] == 2_500_000_000
        assert st["hard_cap_reached"] is False
        assert st["env"] == "preview"
        assert st["record_env"] == "preview"
        await touch(feed2, venue2)
        feed2.play_until(at(feed2, 20))
        await boot2.flush()
        clock["now"] += 601.0
        await boot2.stop()

    asyncio.run(run_boot2())
    assert scan_threads and all(t.startswith("recorder-io") for t in scan_threads)
    assert threading.main_thread().name not in scan_threads

    boot2_bytes = boot2.status()["total_bytes"]
    assert boot2.status()["bytes_today_prior_boots"] == boot1_bytes
    assert boot2.status()["bytes_today_boot"] == boot2_bytes
    assert boot2.status()["bytes_today"] == boot1_bytes + boot2_bytes
    ledger2 = tmp_path / "preview" / "_daily_usage" / "2026-12-30-cccc2222dddd.json"
    assert json.loads(ledger2.read_text(encoding="utf-8"))["bytes"] == boot2_bytes

    hydrated_logs = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_USAGE_HYDRATED]
    assert hydrated_logs and hydrated_logs[0].bytes_today_prior_boots == boot1_bytes
    flushed_logs = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_FLUSHED]
    assert flushed_logs
    for field_name in (
        "record_env",
        "bytes_today_boot",
        "bytes_today_prior_boots",
        "bytes_today",
        "daily_cap_bytes",
        "daily_hard_cap_bytes",
        "hard_cap_reached",
    ):
        assert hasattr(flushed_logs[0], field_name), field_name

    # Boot 3: isolated PAPER_RECORD_ENV prefix sees 0 prior bytes.
    boot3 = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path}", env="preview-paper", boot_id="eeee3333ffff"),
        wall=lambda: clock["now"],
    )

    async def run_boot3() -> None:
        await boot3.start()
        assert boot3.status()["bytes_today_prior_boots"] == 0
        await boot3.stop()

    asyncio.run(run_boot3())

    # Boot 4: next UTC day ignores prior day's ledger files.
    next_day = _utc_ts(2026, 12, 31, 0, 5, 0)
    boot4 = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path}", env="preview", boot_id="99990000aaaa"),
        wall=lambda: next_day,
    )

    async def run_boot4() -> None:
        await boot4.start()
        assert boot4.status()["bytes_today_prior_boots"] == 0
        await boot4.stop()

    asyncio.run(run_boot4())


def test_slice1c_missing_corrupt_oversized_and_failing_r2_fails_safe(tmp_path, caplog):
    caplog.set_level(logging.WARNING, logger="poly-paper-sidecar")
    now = _utc_ts(2026, 12, 30, 8, 0, 0)

    # Sub-case A: missing _daily_usage prefix -> clean 0 bytes, zero failure logs.
    r_missing = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path / 'empty'}", env="preview", boot_id=BOOT),
        wall=lambda: now,
    )

    async def run_missing() -> None:
        await r_missing.start()
        assert r_missing.enabled is True
        assert r_missing.status()["bytes_today_prior_boots"] == 0
        await r_missing.stop()

    asyncio.run(run_missing())
    assert not any(getattr(r, "event", "") == rec.EVENT_RECORDER_USAGE_FAILED for r in caplog.records)

    # Sub-case B: mix of valid sibling, self, corrupt, wrong schema, and oversized ledgers.
    caplog.clear()
    usage_dir = tmp_path / "mixed" / "preview" / "_daily_usage"
    usage_dir.mkdir(parents=True)
    (usage_dir / "2026-12-30-good11111111.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-30", "boot_id": "good11111111", "bytes": 1234, "updated_at": now})
    )
    (usage_dir / f"2026-12-30-{BOOT}.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-30", "boot_id": BOOT, "bytes": 999_999, "updated_at": now})
    )
    (usage_dir / "2026-12-30-badjson.json").write_text("{not valid json")
    (usage_dir / "2026-12-30-badver.json").write_text(
        json.dumps({"v": 2, "day": "2026-12-30", "boot_id": "badver", "bytes": 500})
    )
    (usage_dir / "2026-12-30-badday.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-29", "boot_id": "badday", "bytes": 500})
    )
    (usage_dir / "2026-12-30-neg.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-30", "boot_id": "neg", "bytes": -5})
    )
    (usage_dir / "2026-12-30-bool.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-30", "boot_id": "bool", "bytes": True})
    )
    (usage_dir / "2026-12-30-arr.json").write_text("[1,2,3]")
    (usage_dir / "2026-12-30-huge.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-30", "boot_id": "huge", "bytes": 500, "pad": "x" * 5000})
    )

    r_mixed = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path / 'mixed'}", env="preview", boot_id=BOOT),
        wall=lambda: now,
    )

    async def run_mixed() -> None:
        await r_mixed.start()
        assert r_mixed.enabled is True
        assert r_mixed.status()["bytes_today_prior_boots"] == 1234
        await r_mixed.stop()

    asyncio.run(run_mixed())
    failed_logs = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_USAGE_FAILED]
    assert len(failed_logs) == 7

    # Sub-case C: raising S3 list_objects_v2 fails open without blocking boot.
    caplog.clear()
    r_err = make_recorder(tmp_path / "s3err")
    r_err._env_root = "poly-tape/preview"
    r_err._local = False
    r_err._wall = lambda: now

    def raising_list(_s3, _kwargs):
        raise OSError("r2 503 unavailable")

    r_err._fs = _make_ledger_s3(list_handler=raising_list)

    async def run_err() -> None:
        await r_err.start()
        assert r_err.enabled is True
        assert r_err.status()["bytes_today_prior_boots"] == 0
        await r_err.stop()

    asyncio.run(run_err())
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_USAGE_FAILED for r in caplog.records)

    # Sub-case D: hanging S3 list_objects_v2 times out quickly and fails open.
    caplog.clear()
    release_hang = threading.Event()
    r_hang = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 's3hang'}",
            env="preview",
            boot_id=BOOT,
            daily_usage_timeout_seconds=0.1,
        ),
        wall=lambda: now,
    )
    r_hang._env_root = "poly-tape/preview"
    r_hang._local = False

    def hanging_list(_s3, _kwargs):
        release_hang.wait(timeout=5.0)
        return {"Contents": [], "IsTruncated": False}

    r_hang._fs = _make_ledger_s3(list_handler=hanging_list)

    async def run_hang() -> None:
        t0 = time.perf_counter()
        try:
            await r_hang.start()
            elapsed = time.perf_counter() - t0
            assert elapsed < 2.0
            assert r_hang.enabled is True
            assert r_hang.status()["bytes_today_prior_boots"] == 0
        finally:
            release_hang.set()
            await r_hang.stop()

    asyncio.run(run_hang())
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_USAGE_FAILED for r in caplog.records)


def test_slice1c_paginated_s3_truncation_fails_safe_to_soft_cap(tmp_path, caplog):
    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")
    clock = {"now": _utc_ts(2026, 12, 30, 10, 0, 0)}

    # Sub-case A: 2-page non-truncated S3 listing sums all siblings cleanly.
    def two_page_ok(_s3, kwargs):
        tok = kwargs.get("ContinuationToken")
        if tok is None:
            return {
                "Contents": [
                    {"Key": "preview/_daily_usage/2026-12-30-b1.json", "Size": 100},
                    {"Key": "preview/_daily_usage/2026-12-30-b2.json", "Size": 100},
                ],
                "IsTruncated": True,
                "NextContinuationToken": "page-2",
            }
        return {
            "Contents": [
                {"Key": "preview/_daily_usage/2026-12-30-b3.json", "Size": 100},
                {"Key": f"preview/_daily_usage/2026-12-30-{BOOT}.json", "Size": 100},
            ],
            "IsTruncated": False,
        }

    s3_ok = _make_ledger_s3(list_handler=two_page_ok)
    for bid, nbytes in (("b1", 400), ("b2", 500), ("b3", 600), (BOOT, 9_999)):
        s3_ok.objects[f"poly-tape/preview/_daily_usage/2026-12-30-{bid}.json"] = json.dumps(
            {"v": 1, "day": "2026-12-30", "boot_id": bid, "bytes": nbytes, "updated_at": clock["now"]}
        ).encode("utf-8")

    r_ok = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path / 's3ok'}", env="preview", boot_id=BOOT),
        wall=lambda: clock["now"],
    )
    r_ok._env_root = "poly-tape/preview"
    r_ok._local = False
    r_ok._fs = s3_ok

    async def run_ok() -> None:
        await r_ok.start()
        assert len(s3_ok.list_calls) == 2
        assert s3_ok.list_calls[0]["Bucket"] == "poly-tape"
        assert s3_ok.list_calls[0]["Prefix"] == "preview/_daily_usage/2026-12-30-"
        st = r_ok.status()
        assert st["bytes_today_prior_boots"] == 1500
        assert st["usage_truncated"] is False
        assert st["cap_reached"] is False

        # Periodic 600 s refresh via sweep() picks up newly landed sibling boot bytes.
        s3_ok.objects["poly-tape/preview/_daily_usage/2026-12-30-b3.json"] = json.dumps(
            {"v": 1, "day": "2026-12-30", "boot_id": "b3", "bytes": 900, "updated_at": clock["now"] + 601}
        ).encode("utf-8")
        clock["now"] += 601.0
        await r_ok.sweep()
        assert r_ok.status()["bytes_today_prior_boots"] == 1800
        await r_ok.stop()

    asyncio.run(run_ok())

    # Sub-case B: still-truncated S3 listing fails safe to soft cap reached (not hard cap).
    caplog.clear()

    def always_truncated(_s3, kwargs):
        tok = kwargs.get("ContinuationToken")
        page = "p1" if tok is None else "p2"
        return {
            "Contents": [
                {"Key": f"preview/_daily_usage/2026-12-30-{page}a.json", "Size": 100},
                {"Key": f"preview/_daily_usage/2026-12-30-{page}b.json", "Size": 100},
            ],
            "IsTruncated": True,
            "NextContinuationToken": f"next-{page}",
        }

    s3_tr = _make_ledger_s3(list_handler=always_truncated)
    for bid in ("p1a", "p1b", "p2a", "p2b"):
        s3_tr.objects[f"poly-tape/preview/_daily_usage/2026-12-30-{bid}.json"] = json.dumps(
            {"v": 1, "day": "2026-12-30", "boot_id": bid, "bytes": 100, "updated_at": clock["now"]}
        ).encode("utf-8")

    r_tr = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 's3tr'}",
            env="preview",
            boot_id=BOOT,
            daily_cap_bytes=10_000,
            daily_hard_cap_bytes=20_000,
            daily_usage_max_keys=4,
        ),
        wall=lambda: clock["now"],
    )
    r_tr._env_root = "poly-tape/preview"
    r_tr._local = False
    r_tr._fs = s3_tr

    class _FakeMarket:
        condition_id = "0x" + "a" * 64
        token_ids = ("1", "2")
        iids = (f"{condition_id}-1.POLYMARKET", f"{condition_id}-2.POLYMARKET")

    async def run_tr() -> None:
        await r_tr.start()
        st = r_tr.status()
        assert st["usage_truncated"] is True
        assert st["cap_reached"] is True
        assert st["hard_cap_reached"] is False
        assert r_tr.touch(_FakeMarket()) is False
        await r_tr.stop()

    asyncio.run(run_tr())
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_USAGE_TRUNCATED for r in caplog.records)
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_CAP_REACHED for r in caplog.records)

    # Sub-case C: file:// parity truncation with daily_usage_max_keys=3.
    caplog.clear()
    local_usage = tmp_path / "localtr" / "preview" / "_daily_usage"
    local_usage.mkdir(parents=True)
    for i in range(5):
        (local_usage / f"2026-12-30-s{i}.json").write_text(
            json.dumps({"v": 1, "day": "2026-12-30", "boot_id": f"s{i}", "bytes": 100, "updated_at": clock["now"]})
        )
    r_ltr = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 'localtr'}",
            env="preview",
            boot_id=BOOT,
            daily_cap_bytes=10_000,
            daily_hard_cap_bytes=20_000,
            daily_usage_max_keys=3,
        ),
        wall=lambda: clock["now"],
    )

    async def run_ltr() -> None:
        await r_ltr.start()
        assert r_ltr.status()["usage_truncated"] is True
        assert r_ltr.status()["cap_reached"] is True
        assert r_ltr.status()["hard_cap_reached"] is False
        assert r_ltr.touch(_FakeMarket()) is False
        await r_ltr.stop()

    asyncio.run(run_ltr())
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_USAGE_TRUNCATED for r in caplog.records)


def test_slice1c_hard_cap_pause_and_utc_midnight_rollover_reseed(tmp_path, caplog):
    from nautilus_trader.model.enums import BookAction

    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")
    clock = {"now": _utc_ts(2026, 12, 30, 23, 59, 50)}
    cfg = rec.RecorderConfig(
        uri=f"file://{tmp_path}",
        env="preview",
        boot_id=BOOT,
        flush_seconds=3600.0,
        flush_events=10**9,
        maintain_seconds=3600.0,
        daily_cap_bytes=1_000,
        daily_hard_cap_bytes=2_000,
    )
    recorder = rec.Recorder(cfg, wall=lambda: clock["now"])
    feed, venue = make_venue(recorder)
    assert recorder._feed is feed  # bound automatically via Venue -> attach(clock=feed.now_ns)

    class _OtherMarket:
        condition_id = "0x" + "f" * 64
        token_ids = ("101", "102")
        iids = (f"{condition_id}-101.POLYMARKET", f"{condition_id}-102.POLYMARKET")

    midnight_ts_box: dict[str, int] = {}
    market_cid = feed.market_record["condition_id"]

    async def scenario() -> int:
        await recorder.start()
        market = await touch(feed, venue)
        feed.play_until(at(feed, 20))
        assert recorder._open.by_iid

        # Soft cap blocks new markets while existing held market keeps recording.
        recorder._bytes_today = 1_200
        assert recorder._check_caps() == (True, False)
        assert recorder.touch(_OtherMarket()) is False
        assert recorder.status()["cap_reached"] is True
        assert recorder.status()["hard_cap_reached"] is False
        before_soft = sum(b.events for b in recorder._open.by_iid.values())
        feed.play_until(at(feed, 30))
        recorder.trade(_make_iid_trade(feed, feed.iids[0], feed.now_ns() + 1, "t-soft"))
        after_soft = sum(b.events for b in recorder._open.by_iid.values())
        after_soft_trades = sum(len(b.trades) for b in recorder._open.by_iid.values())
        assert after_soft > before_soft and after_soft_trades >= 1

        # Hard cap pauses deltas/trades and emits one gap marker while preserving control rows.
        recorder._bytes_today = 2_100
        feed.play_until(at(feed, 50))
        assert recorder.status()["hard_cap_reached"] is True
        paused_events = sum(b.events for b in recorder._open.by_iid.values())
        paused_trades = sum(len(b.trades) for b in recorder._open.by_iid.values())
        feed.play_until(at(feed, 80))
        recorder.trade(_make_iid_trade(feed, feed.iids[0], feed.now_ns() + 1, "t-paused"))
        assert sum(b.events for b in recorder._open.by_iid.values()) == paused_events
        assert sum(len(b.trades) for b in recorder._open.by_iid.values()) == paused_trades
        recorder.command(
            command="place_maker",
            account_hash="h",
            received_ns=feed.now_ns(),
            result="accepted",
            http_status=200,
            client_order_id="cmd-during-pause",
        )
        await recorder.flush()
        pre_midnight_bytes = recorder.status()["bytes_today_boot"]
        assert pre_midnight_bytes > 2_100

        # Cross UTC midnight: queue prev_day ledger, zero bytes, clear hard cap, emit record_resumed + CLEAR snapshot + raw_book.
        clock["now"] = _utc_ts(2026, 12, 31, 0, 0, 5)
        midnight_ts_box["ns"] = feed.now_ns()
        feed.play_until(at(feed, 110))
        recorder.trade(_make_iid_trade(feed, feed.iids[0], feed.now_ns() + 1, "t-resumed"))
        assert recorder._day == "2026-12-31"
        assert recorder.status()["bytes_today_boot"] == 0
        assert recorder.status()["hard_cap_reached"] is False
        assert sum(b.events for b in recorder._open.by_iid.values()) > 0
        assert any(str(t.trade_id) == "t-resumed" for b in recorder._open.by_iid.values() for t in b.trades)
        assert not any(str(t.trade_id) == "t-paused" for b in recorder._open.by_iid.values() for t in b.trades)
        assert recorder.holds(market.condition_id)
        await recorder.stop()
        return pre_midnight_bytes

    pre_midnight_bytes = asyncio.run(scenario())

    # Previous day's ledger file recorded the exact pre-zeroing bytes (seeded 2,100 + pre-midnight flush).
    prev_ledger = tmp_path / "preview" / "_daily_usage" / f"2026-12-30-{BOOT}.json"
    assert prev_ledger.exists()
    prev_doc = json.loads(prev_ledger.read_text(encoding="utf-8"))
    assert prev_doc["day"] == "2026-12-30" and prev_doc["bytes"] == pre_midnight_bytes

    # Structured logs reflect soft cap, hard cap (once per UTC day), and midnight rollover reseed.
    assert (
        len(
            [
                r
                for r in caplog.records
                if getattr(r, "event", "") == rec.EVENT_RECORDER_CAP_REACHED and getattr(r, "day", "") == "2026-12-30"
            ]
        )
        == 1
    )
    assert (
        len(
            [
                r
                for r in caplog.records
                if getattr(r, "event", "") == rec.EVENT_RECORDER_HARD_CAP_REACHED
                and getattr(r, "day", "") == "2026-12-30"
            ]
        )
        == 1
    )
    rollovers = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_DAY_ROLLOVER]
    assert len(rollovers) == 1
    assert rollovers[0].prev_day == "2026-12-30" and rollovers[0].day == "2026-12-31"
    assert rollovers[0].prev_bytes_today_boot == pre_midnight_bytes
    assert rollovers[0].resumed_from_hard_cap is True
    assert rollovers[0].reseeded_tokens == 2

    # Markers preserve hard-cap gap (once for 2026-12-30), resume markers for both tokens, and raw_book reseed.
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    hard_gaps = [
        m
        for m in markers
        if m["kind"] == "gap"
        and json.loads(m["detail"])["cause"] == "recorder_daily_hard_cap"
        and json.loads(m["detail"])["day"] == "2026-12-30"
    ]
    assert len(hard_gaps) == 1
    resumed = [m for m in markers if m["kind"] == "gap" and json.loads(m["detail"])["cause"] == "record_resumed"]
    assert len(resumed) == 2 and all(m["instrument_id"] for m in resumed)
    raw_reseed = [
        m
        for m in markers
        if m["kind"] == "raw_book"
        and m["ts_ns"] >= midnight_ts_box["ns"]
        and m["condition_id"] == market_cid
    ]
    assert len(raw_reseed) == 2
    assert {m["instrument_id"] for m in raw_reseed} == {str(i) for i in feed.iids}
    assert {m["ts_ns"] for m in raw_reseed} == {m["ts_ns"] for m in resumed}
    assert all(r["seq"] < max(rb["seq"] for rb in raw_reseed) for r in resumed)

    # Control command written during pause survived intact.
    cmds = table_rows(recorder._root, rec.TABLE_COMMANDS)
    assert [c["client_order_id"] for c in cmds] == ["cmd-during-pause"]

    # Catalog readback contains CLEAR snapshot deltas at midnight plus post-midnight deltas and resumed trade (not paused trade).
    cat = catalog_of(recorder)
    deltas = cat.order_book_deltas()
    clear_after = [d for d in deltas if d.action == BookAction.CLEAR and d.ts_init >= midnight_ts_box["ns"]]
    assert {d.instrument_id for d in clear_after} == set(feed.iids)
    assert any(d.action != BookAction.CLEAR and d.ts_init >= midnight_ts_box["ns"] for d in deltas)
    trade_ids = {str(t.trade_id) for t in cat.trade_ticks()}
    assert {"t-soft", "t-resumed"} <= trade_ids and "t-paused" not in trade_ids


def test_slice1c_json_formatter_preserves_deploy_env_with_record_env(tmp_path, caplog):
    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")
    formatter = server._JsonFormatter()
    deploy_env = server._BASE_FIELDS["env"]
    assert deploy_env != "preview-paper"

    clock = {"now": _utc_ts(2026, 12, 30, 23, 59, 50)}
    usage_dir = tmp_path / "preview-paper" / "_daily_usage"
    usage_dir.mkdir(parents=True)
    # Trigger parse failure alongside truncated local listing.
    (usage_dir / "2026-12-30-bad.json").write_text("{bad")
    (usage_dir / "2026-12-30-s1.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-30", "boot_id": "s1", "bytes": 100})
    )
    (usage_dir / "2026-12-30-s2.json").write_text(
        json.dumps({"v": 1, "day": "2026-12-30", "boot_id": "s2", "bytes": 100})
    )

    cfg = rec.RecorderConfig(
        uri=f"file://{tmp_path}",
        env="preview-paper",
        boot_id=BOOT,
        flush_seconds=3600.0,
        flush_events=10**9,
        maintain_seconds=3600.0,
        daily_cap_bytes=500,
        daily_hard_cap_bytes=1_000,
        daily_usage_max_keys=2,
    )
    recorder = rec.Recorder(cfg, wall=lambda: clock["now"])
    feed, venue = make_venue(recorder)

    async def scenario() -> None:
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 10))
        recorder._bytes_today = 1_100
        recorder._check_caps()
        await recorder.flush()
        clock["now"] = _utc_ts(2026, 12, 31, 0, 0, 5)
        recorder._roll_day()
        await recorder.stop()

    asyncio.run(scenario())

    # Also exercise scan + write failure logs with record_env.
    r_fail = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path / 'fail'}", env="preview-paper", boot_id=BOOT),
        wall=lambda: clock["now"],
    )
    r_fail._env_root = "poly-tape/preview-paper"
    r_fail._local = False

    def boom_list(_s3, _kwargs):
        raise OSError("scan 503")

    def boom_open(self, path, mode):
        raise OSError("write 503")

    s3_fail = _make_ledger_s3(list_handler=boom_list)
    s3_fail.open = boom_open.__get__(s3_fail, type(s3_fail))  # type: ignore[method-assign]
    r_fail._fs = s3_fail

    async def scenario_fail() -> None:
        await r_fail.start()
        r_fail._bytes_today = 10
        await r_fail._flush_usage_ledgers(force_current=True)
        await r_fail.stop()

    asyncio.run(scenario_fail())

    required_record_env_events = {
        rec.EVENT_RECORDER_STARTED,
        rec.EVENT_RECORDER_USAGE_HYDRATED,
        rec.EVENT_RECORDER_USAGE_TRUNCATED,
        rec.EVENT_RECORDER_USAGE_FAILED,
        rec.EVENT_RECORDER_CAP_REACHED,
        rec.EVENT_RECORDER_HARD_CAP_REACHED,
        rec.EVENT_RECORDER_FLUSHED,
        rec.EVENT_RECORDER_DAY_ROLLOVER,
    }
    seen_events: set[str] = set()
    fail_ops: set[str] = set()
    for record in caplog.records:
        ev = getattr(record, "event", "")
        if not ev.startswith("adapter.paper_sidecar.recorder_"):
            continue
        payload = json.loads(formatter.format(record))
        assert payload["env"] == deploy_env, f"{ev} clobbered env: {payload}"
        if ev in required_record_env_events:
            assert payload["record_env"] == "preview-paper", f"{ev} missing record_env: {payload}"
            seen_events.add(ev)
        if ev == rec.EVENT_RECORDER_USAGE_FAILED:
            fail_ops.add(payload.get("op", ""))

    assert required_record_env_events <= seen_events
    assert {"parse", "scan", "write"} <= fail_ops


def test_slice1c_bounded_usage_write_budget_and_nonblocking_flush(tmp_path, caplog):
    from concurrent.futures import ThreadPoolExecutor

    caplog.set_level(logging.WARNING, logger="poly-paper-sidecar")
    now = _utc_ts(2026, 12, 30, 12, 0, 0)

    # Sub-case A: hanging multi-day writer respects one shared wall-clock budget and stops on first timeout.
    release_hang = threading.Event()
    hang_calls: list[str] = []
    r_hang = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path / 'hang'}", env="preview", boot_id=BOOT),
        wall=lambda: now,
    )
    r_hang._day = "2026-12-30"
    r_hang._bytes_today = 500
    for d in range(1, 6):
        r_hang._pending_usage_writes[f"2026-12-{20 + d:02d}"] = (100 * d, now)

    def hang_write(day: str, _nbytes: int, _updated_at: float) -> None:
        hang_calls.append(day)
        release_hang.wait(timeout=5.0)

    r_hang._write_usage_file_sync = hang_write  # type: ignore[method-assign]

    async def run_hang() -> None:
        r_hang._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="recorder-io")
        try:
            t0 = time.monotonic()
            await r_hang._flush_usage_ledgers(force_current=True, total_timeout_seconds=0.15)
            elapsed = time.monotonic() - t0
            assert elapsed < 1.0
            assert len(hang_calls) == 1
        finally:
            release_hang.set()
            r_hang._executor.shutdown(wait=True)

    asyncio.run(run_hang())

    # Sub-case B: raising multi-day writer aborts immediately on first transport error.
    err_calls: list[str] = []
    r_err = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path / 'err'}", env="preview", boot_id=BOOT),
        wall=lambda: now,
    )
    r_err._day = "2026-12-30"
    r_err._bytes_today = 500
    for d in range(1, 6):
        r_err._pending_usage_writes[f"2026-12-{20 + d:02d}"] = (100 * d, now)

    def err_write(day: str, _nbytes: int, _updated_at: float) -> None:
        err_calls.append(day)
        raise OSError("503")

    r_err._write_usage_file_sync = err_write  # type: ignore[method-assign]

    async def run_err() -> None:
        r_err._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="recorder-io")
        try:
            await r_err._flush_usage_ledgers(force_current=True, total_timeout_seconds=5.0)
            assert len(err_calls) == 1
        finally:
            r_err._executor.shutdown(wait=True)

    asyncio.run(run_err())

    # Sub-case C: flush() schedules due usage write asynchronously instead of awaiting inline.
    flush_hang = threading.Event()
    write_started = threading.Event()
    r_nb = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 'nb'}",
            env="preview",
            boot_id=BOOT,
            flush_seconds=3600.0,
            flush_events=10**9,
            maintain_seconds=3600.0,
            daily_usage_write_bytes=1,
            daily_usage_timeout_seconds=5.0,
        ),
        wall=lambda: now,
    )
    feed_nb, venue_nb = make_venue(r_nb)

    def slow_flush_write(_day: str, _nbytes: int, _updated_at: float) -> None:
        write_started.set()
        flush_hang.wait(timeout=5.0)

    async def run_nb() -> None:
        await r_nb.start()
        r_nb._write_usage_file_sync = slow_flush_write  # type: ignore[method-assign]
        await touch(feed_nb, venue_nb)
        feed_nb.play_until(at(feed_nb, 10))
        t0 = time.monotonic()
        try:
            await r_nb.flush()
            elapsed = time.monotonic() - t0
            assert elapsed < 0.5
            assert r_nb._usage_task is not None
            assert await asyncio.to_thread(write_started.wait, 2.0)
        finally:
            flush_hang.set()
            await r_nb.stop()

    asyncio.run(run_nb())


def test_slice1c_stop_midnight_skips_resume_and_reseed_error_isolated(tmp_path, caplog):
    caplog.set_level(logging.INFO, logger="poly-paper-sidecar")

    # Sub-case A: crossing UTC midnight after stop() begins skips _resume_from_hard_cap() while still flushing prev_day ledger.
    clock_a = {"now": _utc_ts(2026, 12, 30, 23, 59, 55)}
    rec_a = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 'stopmid'}",
            env="preview",
            boot_id=BOOT,
            flush_seconds=3600.0,
            flush_events=10**9,
            maintain_seconds=3600.0,
            daily_cap_bytes=1_000,
            daily_hard_cap_bytes=2_000,
        ),
        wall=lambda: clock_a["now"],
    )
    feed_a, venue_a = make_venue(rec_a)

    async def run_stop_midnight() -> None:
        await rec_a.start()
        await touch(feed_a, venue_a)
        feed_a.play_until(at(feed_a, 15))
        rec_a._bytes_today = 2_500
        rec_a._check_caps()
        assert rec_a.status()["hard_cap_reached"] is True
        clock_a["now"] = _utc_ts(2026, 12, 31, 0, 0, 5)
        await rec_a.stop()

    asyncio.run(run_stop_midnight())
    prev_ledger = tmp_path / "stopmid" / "preview" / "_daily_usage" / f"2026-12-30-{BOOT}.json"
    assert prev_ledger.exists()
    assert json.loads(prev_ledger.read_text(encoding="utf-8"))["bytes"] >= 2_500
    rollovers_a = [r for r in caplog.records if getattr(r, "event", "") == rec.EVENT_RECORDER_DAY_ROLLOVER]
    assert len(rollovers_a) == 1
    assert rollovers_a[0].resumed_from_hard_cap is False
    assert rollovers_a[0].reseeded_tokens == 0
    markers_a = table_rows(rec_a._root, rec.TABLE_MARKERS)
    assert markers_a[-1]["kind"] == "boot_end"
    assert not any(
        m["kind"] == "gap" and json.loads(m["detail"])["cause"] == "record_resumed" for m in markers_a
    )

    # Sub-case B: _resume_from_hard_cap failure during status() rollover is isolated (never 500s /recorder-v1).
    caplog.clear()
    clock_b = {"now": _utc_ts(2026, 12, 30, 23, 59, 55)}
    rec_b = rec.Recorder(
        rec.RecorderConfig(
            uri=f"file://{tmp_path / 'reseederr'}",
            env="preview",
            boot_id=BOOT,
            flush_seconds=3600.0,
            flush_events=10**9,
            maintain_seconds=3600.0,
            daily_cap_bytes=1_000,
            daily_hard_cap_bytes=2_000,
        ),
        wall=lambda: clock_b["now"],
    )
    feed_b, venue_b = make_venue(rec_b)

    async def run_reseed_err() -> None:
        await rec_b.start()
        await touch(feed_b, venue_b)
        feed_b.play_until(at(feed_b, 15))
        rec_b._bytes_today = 2_500
        rec_b._check_caps()

        def boom_book(_iid: Any) -> Any:
            raise RuntimeError("book exploded")

        feed_b.book = boom_book  # type: ignore[method-assign]
        clock_b["now"] = _utc_ts(2026, 12, 31, 0, 0, 5)
        st = rec_b.status()
        assert st["hard_cap_reached"] is False
        assert st["hook_errors"] >= 1
        assert st["bytes_today_boot"] == 0
        await rec_b.stop()

    asyncio.run(run_reseed_err())
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_HOOK_FAILED for r in caplog.records)
    assert any(getattr(r, "event", "") == rec.EVENT_RECORDER_DAY_ROLLOVER for r in caplog.records)


