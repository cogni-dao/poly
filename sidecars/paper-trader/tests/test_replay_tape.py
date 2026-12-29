# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Hosted tape replay (task.1791071223, slice 2).

Each test records a small tape with the real `Recorder` in `file://` mode while
the real NFL tape (`tests/fixtures`) drives the sidecar over HTTP, then replays
the recorded commands through `replay_tape` and scores them against the
recorded fills. The synthetic parts are a tick-size change mid-tape (all
prices go from 2 to 3 decimals), a second boot, and a tampered fill table.
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi.testclient import TestClient
from nautilus_trader.adapters.polymarket.common.parsing import parse_polymarket_instrument
from nautilus_trader.model.data import BookOrder, OrderBookDelta, OrderBookDeltas, TradeTick
from nautilus_trader.model.enums import AggressorSide, BookAction, OrderSide, RecordFlag
from nautilus_trader.model.identifiers import TradeId

import catalog_feed as cf
import recorder as rec
import replay_tape as rt
import server
from tape_feed import TapeFeed

ENV = "test"
SHIFT_NS = 1_000 * 1_000_000_000


class Budget:
    def __init__(self, seconds: float = 5.0) -> None:
        self.until = time.time() + seconds

    def remaining(self) -> float:
        left = self.until - time.time()
        if left <= 0:
            raise TimeoutError("budget spent")
        return left


class Session:
    """One recorded boot: the NFL tape (optionally shifted later in time) served
    over HTTP, with the recorder writing `<tmp>/test/<boot>/`."""

    def __init__(self, tmp_path: Path, boot: str, shift_ns: int = 0) -> None:
        self.feed = TapeFeed()
        if shift_ns:
            self.feed.frames = [(ns + shift_ns, raw) for ns, raw in self.feed.frames]
            self.feed._now += shift_ns
        self.recorder = rec.Recorder(
            rec.RecorderConfig(
                uri=f"file://{tmp_path}",
                env=ENV,
                boot_id=boot,
                flush_seconds=3600.0,
                flush_events=10**9,
                maintain_seconds=3600.0,
            )
        )
        self.root = tmp_path / ENV / boot
        self.cond = self.feed.market_record["condition_id"]
        self.tokens = [t["token_id"] for t in self.feed.market_record["tokens"]]
        self.account = {"account_id": "acct-one", "starting_balance_usdc": 100.0}
        feed = self.feed

        async def source(condition_id, deadline):
            return feed.market_record

        self.app = server.create_app(feed=self.feed, market_source=source, recorder=self.recorder)

    def at(self, seconds: float) -> int:
        return self.feed.frames[0][0] + int(seconds * 1e9)

    def __enter__(self) -> "Session":
        self._cm = TestClient(self.app)
        self.client = self._cm.__enter__()
        self.venue = self.client.app.state.venue
        feed, venue, cond = self.feed, self.venue, self.cond

        async def first_touch() -> None:
            market = await venue.market(cond, Budget())
            task = asyncio.ensure_future(venue.wait_ready(market, Budget()))
            await asyncio.sleep(0)
            feed.play_until(feed.first_ns("book") + 1)
            await task

        self.client.portal.call(first_touch)
        return self

    def __exit__(self, *exc: Any) -> None:
        self._cm.__exit__(*exc)

    def play(self, ns: int) -> None:
        self.client.portal.call(self.feed.play_until, ns)

    def body(self, k: int, price: float, cid: str, shares: float = 10.0, **extra: Any) -> dict[str, Any]:
        return {
            **self.account,
            "client_order_id": cid,
            "market_id": f"prediction-market:polymarket:{self.cond}",
            "token_id": self.tokens[k],
            "outcome": str(k),
            "side": "BUY",
            "size_usdc": round(shares * price, 6),
            "limit_price": price,
            **extra,
        }

    def maker(self, k: int, price: float, cid: str, shares: float = 10.0) -> Any:
        return self.client.post(
            "/place-maker-order-v1",
            json=self.body(k, price, cid, shares, maker_post_only=True, attributes={"orderType": "GTC"}),
        )

    def cancel(self, order_id: str) -> int:
        return self.client.post(f"/orders/{order_id}/cancel", params=self.account).status_code

    # ── a tick-size change: prices go from 2 to 3 decimals ─────────────────

    def tick_change(self, ts: int) -> None:
        """Both tokens: instrument update, `book_reset`, then a raw snapshot at
        three decimals 1 ms later, exactly the order the live client gives."""
        feed, venue = self.feed, self.venue
        record3 = {**feed.instrument_record, "minimum_tick_size": 0.001}
        book = {0: ((0.560, 0.559), (0.570, 0.571)), 1: ((0.430, 0.429), (0.440, 0.441))}

        def change() -> None:
            feed._now = ts
            insts = {}
            for k, token in enumerate(feed.market_record["tokens"]):
                iid = feed.iids[k]
                inst = parse_polymarket_instrument(record3, token["token_id"], token["outcome"], ts_init=ts)
                assert inst.price_precision == 3
                insts[k] = inst
                feed.instruments[iid] = inst
                venue.on_instrument(inst)
                feed._raw_seen.discard(iid)
                self.recorder.marker("book_reset", iid=iid, token_id=token["token_id"], epoch=feed.epoch(iid))
            feed._now = ts + 1_000_000
            for k, inst in insts.items():
                iid = feed.iids[k]
                deltas = [
                    OrderBookDelta(iid, BookAction.CLEAR, None, RecordFlag.F_SNAPSHOT, 0, feed._now, feed._now)
                ]
                bids, asks = book[k]
                levels = [(OrderSide.BUY, p) for p in bids] + [(OrderSide.SELL, p) for p in asks]
                for i, (side, p) in enumerate(levels):
                    flags = RecordFlag.F_SNAPSHOT | (RecordFlag.F_LAST if i == len(levels) - 1 else 0)
                    order = BookOrder(side, inst.make_price(p), inst.make_qty(100.0), 0)
                    deltas.append(OrderBookDelta(iid, BookAction.ADD, order, flags, 0, feed._now, feed._now))
                feed._emit_deltas(OrderBookDeltas(iid, deltas))
                feed._raw_seen.add(iid)
                self.recorder.marker("raw_book", iid=iid, epoch=feed.epoch(iid))

        self.client.portal.call(change)

    def print_at(self, k: int, price: float, size: float, ts: int) -> None:
        feed, venue = self.feed, self.venue

        def emit() -> None:
            feed._now = ts
            inst = feed.instruments[feed.iids[k]]
            venue.on_trade(
                TradeTick(
                    feed.iids[k], inst.make_price(price), inst.make_qty(size), AggressorSide.SELLER,
                    TradeId(f"syn-{ts}"), ts, ts,
                )
            )

        self.client.portal.call(emit)


def table(root: Path, name: str) -> list[dict[str, Any]]:
    return sorted(
        (r for f in sorted((root / "tables" / name).glob("*.parquet")) for r in pq.read_table(f).to_pylist()),
        key=lambda r: r["seq"],
    )


def replay(*roots: Path) -> dict[str, Any]:
    return rt.run([str(r) for r in roots])


# ── tests ───────────────────────────────────────────────────────────────────


def test_replay_agrees_on_the_real_tape_for_fills_cancels_and_refusals(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(90))
        assert s.maker(1, 0.43, "c-1").status_code == 200  # the real print at +104.5 s fills it
        ask = s.feed.book(s.feed.iids[1]).best_ask_price().as_double()
        assert s.maker(1, ask, "c-cross").status_code == 422  # would take: refused
        other = s.maker(1, 0.42, "c-2")
        assert s.cancel(other.json()["order_id"]) == 204
        assert s.cancel(other.json()["order_id"]) == 404
        s.play(s.feed.frames[-1][0])
    report = replay(s.root)
    assert report["orders"] == 2 and report["agree"] == 2
    assert report["filled_live"] == 1 and report["filled_live_agree"] == 1
    assert report["replay_only_fills"] == 0
    assert report["refused_live"] == 1 and report["refused_agree"] == 1
    assert report["cancels"] == {"agree": 2}
    assert report["faults"] == [] and report["tape"]["read_error_count"] == 0
    (hour,) = report["fills_per_account_hour"].values()
    assert [c["live_fills"] for c in hour.values()] == [c["replay_fills"] for c in hour.values()] == [2]
    assert "| 2 | 2 | 1 | 1 | 0 | 1 | 1 | 0 | 0 |" in rt.markdown(report)


def test_book_ready_waits_for_the_raw_book_marker(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(30))
    markers = table(s.root, "feed_markers")
    raw_ts = {m["instrument_id"]: m["ts_ns"] for m in markers if m["kind"] == "raw_book"}
    feed = cf.CatalogFeed([str(s.root)])
    iid = s.feed.iids[1]
    first = raw_ts[str(iid)]
    feed.play_until(first - 1)
    assert not feed.book_ready(iid) and feed.instrument(iid) is not None
    feed.play_until(first)
    assert feed.book_ready(iid) and feed.book(iid).best_bid_price() is not None
    assert feed.read_errors == []


def test_a_tick_size_change_mid_tape_replays_without_a_fault(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(60))
        assert s.maker(1, 0.43, "before").status_code == 200  # two decimals
        s.play(s.at(100))
        s.client.portal.call(s.recorder.flush)  # the next flush holds the other precision
        s.tick_change(s.at(100) + 1_000_000)
        s.play(s.at(101))
        resting = s.maker(1, 0.431, "after", shares=10.0)  # three decimals: only legal after the change
        assert resting.status_code == 200, resting.text
        s.print_at(1, 0.431, 500.0, s.at(102))  # a seller at 0.431 fills it
        s.play(s.at(103))
    # The instrument's deltas sit in files of two precisions, which NautilusTrader will not merge.
    root = cf.TapeRoot(str(s.root), {})
    files = root.fs.glob(f"{root.path}/data/order_book_deltas/{s.feed.iids[1]}/*.parquet")
    assert len(files) >= 2
    with pytest.raises(Exception):
        root.catalog.query(OrderBookDelta, identifiers=[str(s.feed.iids[1])])
    report = replay(s.root)
    assert report["tape"]["book_resets"] == 2
    assert report["tape"]["instrument_updates"] >= 4  # first touch plus the change, two tokens
    assert report["tape"]["read_error_count"] == 0, report["tape"]["read_errors"]
    assert report["faults"] == []
    assert report["orders"] == 2 and report["agree"] == 2, report["disagreements"]
    assert report["filled_live"] >= 1 and report["filled_live_agree"] == report["filled_live"]


def test_a_fault_raised_while_the_tape_plays_is_named_in_the_report(tmp_path, monkeypatch):
    """bug.5329: an account engine that faults while the tape plays (book deltas, trades) was
    only ever noticed if a replayed command touched it right after, so its later orders scored
    `account_faulted` while `faults` stayed empty."""
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(90))
        assert s.maker(1, 0.43, "c-1").status_code == 200
        s.play(s.at(95))
        assert s.maker(1, 0.42, "c-2").status_code == 200
        s.play(s.feed.frames[-1][0])
    assert replay(s.root)["faults"] == []  # the control: nothing faults without the injection

    original_place = rt.Replay.place

    def place(self, row, boot, ts):
        rec = original_place(self, row, boot, ts)
        if row["client_order_id"] == "c-1":
            # The engine faults after the command returned, as it does when the tape's deltas or trades
            # reach it: no replayed command is touching the account at that moment.
            self.venue.accounts[row["account_hash"]]._fault("RuntimeError: injected while the tape played")
        return rec

    monkeypatch.setattr(rt.Replay, "place", place)
    report = replay(s.root)
    (fault,) = report["faults"]
    assert fault["cause"] == "RuntimeError: injected while the tape played"
    assert fault["boot"] == "aaaaaaaaaaaa" and fault["orders_refused_after"] == 1
    assert report["disagree_causes"].get("account_faulted") == 1
    md = rt.markdown(report)
    assert "Faults: none" not in md and "RuntimeError: injected while the tape played" in md


def test_a_boot_change_ends_every_open_order(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as a:
        a.play(a.at(90))
        assert a.maker(1, 0.43, "a-1").status_code == 200  # rests; the fill print at +104.5 s comes after boot A
        a.play(a.at(95))
    with Session(tmp_path, "bbbbbbbbbbbb", shift_ns=SHIFT_NS) as b:
        b.play(b.at(90))
        assert b.maker(1, 0.43, "b-1").status_code == 200
        b.play(b.feed.frames[-1][0])
    assert table(a.root, "paper_fills") == []  # live never filled a-1
    report = replay(b.root, a.root)  # roots in any order
    assert [c["from"] for c in report["tape"]["boot_changes"]] == ["aaaaaaaaaaaa"]
    assert report["ended_by_boot_change"] == 1
    assert report["orders"] == 2 and report["agree"] == 2, report["disagreements"]
    assert report["filled_live"] == 1  # only boot B's order filled
    assert report["skipped"] == {}


def test_scoring_names_every_kind_of_disagreement(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(90))
        assert s.maker(1, 0.43, "c-1").status_code == 200
        s.play(s.feed.frames[-1][0])
    (path,) = (s.root / "tables" / "paper_fills").glob("*.parquet")
    original = pq.read_table(path)

    def rewrite(rows: list[dict[str, Any]]) -> None:
        pq.write_table(pa.Table.from_pylist(rows, schema=original.schema), path)

    fills = original.to_pylist()
    assert len(fills) == 2  # the engine fills 9.999996 and then 4e-06 shares
    assert replay(s.root)["agree"] == 1

    rewrite([{**f, "last_px": f["last_px"] + 0.01} for f in fills])
    report = replay(s.root)
    assert report["agree"] == 0 and report["disagree_causes"] == {"price_mismatch": 1}

    rewrite([{**f, "commission": f["commission"] + 0.5} for f in fills])
    assert replay(s.root)["disagree_causes"] == {"fee_mismatch": 1}

    rewrite([])  # live recorded no fill but the engine fills: a replay-only fill
    report = replay(s.root)
    assert report["replay_only_fills"] == 1 and report["filled_live"] == 0
    assert report["disagree_causes"] == {"qty_mismatch": 1}

    # a command on a token the tape never subscribed is refused, not crashed
    rewrite(fills)
    rows = table(s.root, "paper_commands")
    (cpath,) = (s.root / "tables" / "paper_commands").glob("*.parquet")
    schema = pq.read_table(cpath).schema
    pq.write_table(pa.Table.from_pylist([{**rows[0], "token_id": "not-a-token"}], schema=schema), cpath)
    report = replay(s.root)
    assert report["agree"] == 0 and report["disagree_causes"] == {"replay_refused": 1}
    assert "token_not_on_tape" in json.dumps(report["disagreements"])


def test_cli_writes_json_and_markdown_and_finds_roots_under_a_parent(tmp_path, capsys):
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(90))
        assert s.maker(1, 0.43, "c-1").status_code == 200
        s.play(s.feed.frames[-1][0])
    out, md = tmp_path / "r.json", tmp_path / "r.md"
    assert rt.main([str(tmp_path / ENV), "--json", str(out), "--md", str(md)]) == 0
    assert json.loads(out.read_text())["agree"] == 1
    assert "Hosted paper replay" in md.read_text()
    (tmp_path / "empty").mkdir()
    assert rt.main([str(tmp_path / "empty")]) == 2


def test_a_refusal_agrees_only_with_a_venue_refusal_of_the_same_class(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(90))
        ask = s.feed.book(s.feed.iids[1]).best_ask_price().as_double()
        assert s.maker(1, ask, "c-cross").status_code == 422
        s.play(s.at(95))
    report = replay(s.root)
    assert (report["refused_live"], report["refused_agree"], report["refused_not_scorable"]) == (1, 1, 0)

    (path,) = (s.root / "tables" / "paper_commands").glob("*.parquet")
    schema = pq.read_table(path).schema
    (row,) = table(s.root, "paper_commands")

    def rewrite(**changes: Any) -> dict[str, Any]:
        pq.write_table(pa.Table.from_pylist([{**row, **changes}], schema=schema), path)
        return replay(s.root)

    # the replay could not run it: not scorable, never agree
    report = rewrite(token_id="not-a-token")
    assert (report["refused_agree"], report["refused_not_scorable"]) == (0, 1)
    report = rewrite(request=json.dumps({"starting_balance_usdc": 0}), account_hash="unseen-account")
    assert (report["refused_agree"], report["refused_not_scorable"]) == (0, 1)
    # a venue refusal of another class than the live one disagrees, and is scorable
    report = rewrite(code="paper_order_refused:insufficient")
    assert (report["refused_agree"], report["refused_not_scorable"]) == (0, 0)


def test_a_second_boot_start_in_a_shadow_root_does_not_make_it_active(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as a:
        a.play(a.at(90))
        a.play(a.at(95))
    with Session(tmp_path, "bbbbbbbbbbbb", shift_ns=50 * 1_000_000_000) as b:  # overlaps A from +50 s
        b.play(b.at(60))
    (path,) = (b.root / "tables" / "feed_markers").glob("*.parquet")
    schema = pq.read_table(path).schema
    rows = pq.read_table(path).to_pylist()
    restart = {**rows[0], "seq": 10**6, "ts_ns": a.at(70), "kind": "boot_start", "instrument_id": None, "detail": None}
    pq.write_table(pa.Table.from_pylist([*rows, restart], schema=schema), path)
    feed = cf.CatalogFeed([str(a.root), str(b.root)])
    feed.play_until(a.at(80))  # past B's restart marker, inside A's window
    assert feed.active_boot == "aaaaaaaaaaaa" and feed.boot_changes == []
    feed.drain()
    assert [c["to"] for c in feed.boot_changes] == ["bbbbbbbbbbbb"]


def test_records_jsonl_emits_one_unjournaled_record_per_order_with_cancel_ms(tmp_path):
    with Session(tmp_path, "aaaaaaaaaaaa") as s:
        s.play(s.at(90))
        r1 = s.maker(1, 0.43, "j-1")
        assert r1.status_code == 200
        oid = r1.json()["order_id"]
        s.play(s.at(92))
        assert s.cancel(oid) == 204
        s.play(s.at(95))
    out_jsonl = tmp_path / "records.jsonl"
    report = rt.run([str(s.root)], records_out=out_jsonl)
    assert report["orders"] == 1
    lines = [json.loads(line) for line in out_jsonl.read_text().splitlines()]
    assert len(lines) == 1
    rec_row = lines[0]
    assert rec_row["order_id"] == oid
    assert rec_row["side"] == "BUY"
    assert rec_row["cancel_ms"] is not None
    assert rec_row["cancel_ms"] >= rec_row["placed_ms"]
    assert rec_row["algorithm_id"] is None
    assert rec_row["planner_digest"] is None
    assert rec_row["config_hash"] is None
    assert rec_row["exclusion_reason"] == "version_unjournaled"
    assert rec_row["order_class"] == "rest"
    assert rec_row["tape_gap_free"] is True
    assert rec_row["agree"] is True
    assert "records" not in report  # default report stays free of raw order ids


def test_tick_size_flips_2_to_3_to_2_with_mismatched_events_and_resting_orders():
    """bug.5333: reproduces B1 (tick p2 on inst p3), B2 (delta p2 on inst p3),
    B3 (drop_book + 2->3 + ensure_token), B4 (resting p3 order filled after 3->2),
    and B6 (resting p2 order filled after 2->3) — verifying 0 faults, preserved
    live tick-size refusal, and raw recorder payloads."""
    from nautilus_trader.model.book import OrderBook
    from nautilus_trader.model.enums import BookType
    from nautilus_trader.model.objects import Price, Quantity
    import paper_engine as pe

    cid = "0x" + "cd" * 32
    t0, t1 = "111001", "222002"
    base = {"condition_id": cid, "question": "q", "end_date_iso": None, "tokens": [{"token_id": t0, "outcome": "Yes"}, {"token_id": t1, "outcome": "No"}]}
    rec2 = {**base, "minimum_tick_size": 0.01}
    rec3 = {**base, "minimum_tick_size": 0.001}
    i0_p2 = parse_polymarket_instrument(rec2, t0, "Yes", ts_init=1_000)
    i1_p2 = parse_polymarket_instrument(rec2, t1, "No", ts_init=1_000)
    i0_p3 = parse_polymarket_instrument(rec3, t0, "Yes", ts_init=2_000)
    i1_p3 = parse_polymarket_instrument(rec3, t1, "No", ts_init=2_000)
    i0_p2b = parse_polymarket_instrument(rec2, t0, "Yes", ts_init=5_000)
    iid0, iid1 = i0_p2.id, i1_p2.id
    q10 = Quantity.from_str("10.000000")
    q20 = Quantity.from_str("20.000000")

    class RecordingSpy:
        enabled = True

        def __init__(self):
            self.trades: list[TradeTick] = []
            self.deltas_seen: list[OrderBookDeltas] = []
            self.instruments: list[Any] = []

        def attach(self, **kw): pass
        def holds(self, cid): return False
        def deltas(self, d): self.deltas_seen.append(d)
        def trade(self, t): self.trades.append(t)
        def instrument(self, i): self.instruments.append(i)
        def fill(self, *a, **kw): pass
        def marker(self, *a, **kw): pass

    class FlipFeed:
        def __init__(self):
            self.insts = {iid0: i0_p2, iid1: i1_p2}
            self.books = {iid0: OrderBook(iid0, BookType.L2_MBP), iid1: OrderBook(iid1, BookType.L2_MBP)}
            self.ep = {iid0: 1, iid1: 1}
            self.now = 1_000
        def now_ns(self): return self.now
        def instrument(self, i): return self.insts.get(i)
        def book(self, i): return self.books.get(i)
        def book_ready(self, i): return True
        def epoch(self, i): return self.ep[i]
        def pending(self): return 0
        def subscribe(self, iids): pass
        def unsubscribe(self, iids): pass
        def health(self): return {"running": True, "connected": True, "down_seconds": 0.0, "subscribed": 2}

    spy = RecordingSpy()
    feed = FlipFeed()
    venue = pe.Venue(feed, None, boot_id="bug5333", queue_position=True, recorder=spy)  # type: ignore[arg-type]
    market = pe.Market.from_clob(rec2, cid)
    venue.markets[cid.lower()] = market
    venue.market_by_iid[iid0] = venue.market_by_iid[iid1] = market
    snap2 = OrderBookDeltas(iid0, [
        OrderBookDelta(iid0, BookAction.CLEAR, None, RecordFlag.F_SNAPSHOT, 0, 1_000, 1_000),
        OrderBookDelta(iid0, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.55"), q10, 0), RecordFlag.F_SNAPSHOT, 0, 1_000, 1_000),
        OrderBookDelta(iid0, BookAction.ADD, BookOrder(OrderSide.SELL, Price.from_str("0.56"), q10, 0), RecordFlag.F_SNAPSHOT | RecordFlag.F_LAST, 0, 1_000, 1_000),
    ])
    feed.books[iid0].apply_deltas(snap2)
    snap2_comp = OrderBookDeltas(iid1, [
        OrderBookDelta(iid1, BookAction.CLEAR, None, RecordFlag.F_SNAPSHOT, 0, 1_000, 1_000),
        OrderBookDelta(iid1, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.44"), q10, 0), RecordFlag.F_SNAPSHOT, 0, 1_000, 1_000),
        OrderBookDelta(iid1, BookAction.ADD, BookOrder(OrderSide.SELL, Price.from_str("0.45"), q10, 0), RecordFlag.F_SNAPSHOT | RecordFlag.F_LAST, 0, 1_000, 1_000),
    ])
    feed.books[iid1].apply_deltas(snap2_comp)

    acct = venue.get_or_create("acct", 1000.0)
    venue.prepare(acct, market)

    # Place resting p2 order BEFORE 2->3 flip (B6).
    po_p2 = acct.place(
        instrument=feed.instrument(iid0), side="BUY", size_usdc=5.50, limit_price=0.55,
        post_only=True, client_order_id="o-p2", market_id=cid, token_id=t0, outcome="Yes", now_iso="",
    )
    # Off-tick 0.555 is still refused while live instrument is 0.01.
    with pytest.raises(pe.VenueError) as exc_info:
        acct.place(
            instrument=feed.instrument(iid0), side="BUY", size_usdc=5.55, limit_price=0.555,
            post_only=True, client_order_id="o-bad", market_id=cid, token_id=t0, outcome="Yes", now_iso="",
        )
    assert exc_info.value.detail == "paper_price_off_tick"

    # Flip 0.01 -> 0.001 on iid0 only (complement stays p2 briefly to exercise _mirror).
    feed.now = 2_000
    feed.insts[iid0] = i0_p3
    venue.on_instrument(i0_p3)
    assert acct.engine.cache.instrument(iid0).price_increment.as_double() == pytest.approx(0.001)

    # B2: stale p2 delta arriving while instrument is p3.
    d2_stale = OrderBookDelta(iid0, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.54"), q10, 0), RecordFlag.F_LAST, 0, 2_100, 2_100)
    venue.on_deltas(OrderBookDeltas(iid0, [d2_stale]))
    # B1: stale p2 trade arriving while instrument is p3 (also mirrors to p2 complement).
    tk2_stale = TradeTick(iid0, Price.from_str("0.55"), q20, AggressorSide.SELLER, TradeId("b1"), 2_200, 2_200)
    venue.on_trade(tk2_stale)
    assert acct.faulted is None
    assert po_p2.filled_shares == pytest.approx(10.0) and po_p2.avg_px == pytest.approx(0.55)
    # RECORD_RAW_ONLY: recorder received raw precision-2 payloads untouched.
    assert spy.trades[0].price.precision == 2
    assert spy.deltas_seen[0].deltas[0].order.price.precision == 2
    assert spy.instruments[0].price_precision == 3

    # Place resting p3 order at 0.555, then flip 0.001 -> 0.01 (B4).
    feed.insts[iid1] = i1_p3
    venue.on_instrument(i1_p3)
    snap3 = OrderBookDeltas(iid0, [
        OrderBookDelta(iid0, BookAction.CLEAR, None, RecordFlag.F_SNAPSHOT, 0, 3_000, 3_000),
        OrderBookDelta(iid0, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.550"), q10, 0), RecordFlag.F_SNAPSHOT, 0, 3_000, 3_000),
        OrderBookDelta(iid0, BookAction.ADD, BookOrder(OrderSide.SELL, Price.from_str("0.560"), q10, 0), RecordFlag.F_SNAPSHOT | RecordFlag.F_LAST, 0, 3_000, 3_000),
    ])
    venue.on_deltas(snap3)
    po_p3 = acct.place(
        instrument=feed.instrument(iid0), side="BUY", size_usdc=5.55, limit_price=0.555,
        post_only=True, client_order_id="o-p3", market_id=cid, token_id=t0, outcome="Yes", now_iso="",
    )
    feed.now = 5_000
    feed.insts[iid0] = i0_p2b
    venue.on_instrument(i0_p2b)
    assert acct.engine.cache.instrument(iid0).price_increment.as_double() == pytest.approx(0.01)
    tk2_fill = TradeTick(iid0, Price.from_str("0.55"), q20, AggressorSide.SELLER, TradeId("b4"), 5_200, 5_200)
    venue.on_trade(tk2_fill)
    assert acct.faulted is None
    assert po_p3.filled_shares == pytest.approx(10.0) and po_p3.avg_px == pytest.approx(0.555)

    # B3: drop_book + tick flip 2 -> 3 while detached + ensure_token re-attach.
    acct.drop_book(iid0, 6_000)
    venue.token_engines[iid0].discard(acct)
    feed.insts[iid0] = i0_p3
    feed.ep[iid0] += 1
    feed.books[iid0] = OrderBook(iid0, BookType.L2_MBP)
    feed.books[iid0].apply_deltas(OrderBookDeltas(iid0, [
        OrderBookDelta(iid0, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.555"), q10, 0), RecordFlag.F_LAST, 0, 6_100, 6_100),
    ]))
    acct.ensure_token(feed, iid0)
    assert acct.faulted is None
    assert acct.engine.cache.instrument(iid0).price_increment.as_double() == pytest.approx(0.001)
    acct.engine.dispose()


def test_recorder_splits_parquet_files_on_precision_change_without_corrupting_prices(tmp_path):
    """bug.5333: a single flush spanning 0.01 -> 0.001 -> 0.01 must split into
    separate homogeneous-precision Parquet files so 0.555 is never corrupted to 0.56."""
    from nautilus_trader.model.objects import Price, Quantity

    recorder = rec.Recorder(
        rec.RecorderConfig(uri=f"file://{tmp_path}", env=ENV, boot_id="bbbbbbbbbbbb", flush_seconds=3600.0, flush_events=10**9)
    )
    feed = TapeFeed()
    iid = feed.iids[0]
    q = Quantity.from_str("10.000000")
    t0 = feed.frames[0][0]
    recorder._held_iids.add(iid)

    async def scenario():
        await recorder.start()
        recorder.deltas(OrderBookDeltas(iid, [
            OrderBookDelta(iid, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.55"), q, 0), RecordFlag.F_LAST, 0, t0 + 1, t0 + 1),
            OrderBookDelta(iid, BookAction.CLEAR, None, RecordFlag.F_SNAPSHOT, 0, t0 + 2, t0 + 2),
            OrderBookDelta(iid, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.555"), q, 0), RecordFlag.F_LAST, 0, t0 + 3, t0 + 3),
            OrderBookDelta(iid, BookAction.CLEAR, None, RecordFlag.F_SNAPSHOT, 0, t0 + 4, t0 + 4),
            OrderBookDelta(iid, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str("0.54"), q, 0), RecordFlag.F_LAST, 0, t0 + 5, t0 + 5),
        ]))
        recorder.trade(TradeTick(iid, Price.from_str("0.55"), q, AggressorSide.BUYER, TradeId("p1"), t0 + 1, t0 + 1))
        recorder.trade(TradeTick(iid, Price.from_str("0.555"), q, AggressorSide.BUYER, TradeId("p2"), t0 + 3, t0 + 3))
        recorder.trade(TradeTick(iid, Price.from_str("0.54"), q, AggressorSide.BUYER, TradeId("p3"), t0 + 5, t0 + 5))
        await recorder.flush()
        await recorder.stop()

    asyncio.run(scenario())
    root = cf.TapeRoot(str(tmp_path / ENV / "bbbbbbbbbbbb"), {})
    delta_files = sorted(root.fs.glob(f"{root.path}/data/order_book_deltas/{iid}/*.parquet"))
    trade_files = sorted(root.fs.glob(f"{root.path}/data/trade_tick/{iid}/*.parquet"))
    assert len(delta_files) == 3
    assert len(trade_files) == 3
    trades = [x for f in trade_files for x in root.catalog.query(TradeTick, identifiers=[str(iid)], files=[f])]
    assert [(t.price.precision, t.price.as_double()) for t in trades] == [(2, 0.55), (3, 0.555), (2, 0.54)]


def test_replay_handles_legacy_mixed_precision_parquet_without_fault(tmp_path):
    """bug.5333: existing recorded tapes like preview/719b0c7712ee contain single
    Parquet files mixing precision 2 and 3 stamped as precision 2. Replay must
    run to completion with 0 account_faulted events."""
    from nautilus_trader.model.objects import Price, Quantity

    with Session(tmp_path, "cccccccccccc") as s:
        s.play(s.at(60))
        assert s.maker(1, 0.43, "before-flip").status_code == 200
        s.play(s.at(70))
        # Flip to 3 decimals AND inject a precision-2 delta + trade after the flip
        # (matching legacy mixed-precision Parquet readback in run 51503077550).
        flip_ts = s.at(70) + 1_000_000
        s.tick_change(flip_ts)
        iid = s.feed.iids[1]
        q = Quantity.from_str("10.000000")
        s.client.portal.call(s.recorder.deltas, OrderBookDeltas(iid, [
            OrderBookDelta(iid, BookAction.UPDATE, BookOrder(OrderSide.BUY, Price.from_str("0.42"), q, 0), RecordFlag.F_LAST, 0, flip_ts + 2_000_000, flip_ts + 2_000_000),
        ]))
        s.client.portal.call(s.recorder.trade, TradeTick(iid, Price.from_str("0.43"), q, AggressorSide.SELLER, TradeId("legacy-p2"), flip_ts + 3_000_000, flip_ts + 3_000_000))
        s.play(s.at(75))
    report = replay(s.root)
    assert report["faults"] == []
    assert report["disagree_causes"].get("account_faulted", 0) == 0
    assert report["tape"]["read_error_count"] == 0


def test_parse_queue_position_is_strict_and_shared():
    import paper_engine as pe

    assert pe.parse_queue_position({}) is True
    assert pe.parse_queue_position({"PAPER_QUEUE_POSITION": ""}) is True
    for raw in ("1", "true", "TRUE", " yes ", "On"):
        assert pe.parse_queue_position({"PAPER_QUEUE_POSITION": raw}) is True
    for raw in ("0", "false", "FALSE", " no ", "Off"):
        assert pe.parse_queue_position({"PAPER_QUEUE_POSITION": raw}) is False
    for bad in ("flase", "maybe", "2"):
        with pytest.raises(ValueError, match="PAPER_QUEUE_POSITION"):
            pe.parse_queue_position({"PAPER_QUEUE_POSITION": bad})


def test_queue_columns_are_isolated_and_dual_bounds_populates_both(tmp_path):
    with Session(tmp_path, "dddddddddddd") as s:
        s.play(s.at(90))
        r1 = s.maker(1, 0.43, "db-1")
        assert r1.status_code == 200
        s.play(s.feed.frames[-1][0])

    qon_path = tmp_path / "qon.jsonl"
    r_on = rt.run([str(s.root)], records_out=qon_path, queue_position=True)
    assert r_on["queue_position"] is True
    assert r_on["dual_bounds"] is False
    (row_on,) = [json.loads(line) for line in qon_path.read_text().splitlines()]
    assert row_on["twin_filled_shares_queue_on"] is not None
    assert row_on["twin_filled_shares_queue_off"] is None

    qoff_path = tmp_path / "qoff.jsonl"
    r_off = rt.run([str(s.root)], records_out=qoff_path, queue_position=False)
    assert r_off["queue_position"] is False
    assert r_off["dual_bounds"] is False
    (row_off,) = [json.loads(line) for line in qoff_path.read_text().splitlines()]
    assert row_off["twin_filled_shares_queue_on"] is None
    assert row_off["twin_fill_count_queue_on"] is None
    assert row_off["twin_fee_queue_on"] is None
    assert row_off["twin_filled_shares_queue_off"] is not None

    dual_path = tmp_path / "dual.jsonl"
    r_dual = rt.run([str(s.root)], records_out=dual_path, dual_bounds=True)
    assert r_dual["queue_position"] is True
    assert r_dual["dual_bounds"] is True
    (row_dual,) = [json.loads(line) for line in dual_path.read_text().splitlines()]
    assert row_dual["twin_filled_shares_queue_on"] is not None
    assert row_dual["twin_filled_shares_queue_off"] is not None
    assert row_dual["twin_filled_shares_queue_off"] >= row_dual["twin_filled_shares_queue_on"]
    assert r_dual["queue_off_summary"]["orders"] == 1


def test_cli_refuses_invalid_dual_bounds_and_queue_position(tmp_path, monkeypatch):
    with Session(tmp_path, "eeeeeeeeeeee") as s:
        s.play(s.at(90))
    assert rt.main([str(s.root), "--dual-bounds"]) == 2
    assert rt.main([str(s.root), "--dual-bounds", "--records-jsonl", str(tmp_path / "x.jsonl"), "--queue-position", "false"]) == 2
    assert rt.main([str(s.root), "--live-orders-jsonl", str(tmp_path / "l.jsonl")]) == 2
    assert rt.main([str(s.root), "--replay-balance-usdc", "1000"]) == 2
    # Blocker 3a: --dual-bounds without --queue-position succeeds even when env is false.
    monkeypatch.setenv("PAPER_QUEUE_POSITION", "false")
    out_dual = tmp_path / "env-false-dual.jsonl"
    assert rt.main([str(s.root), "--dual-bounds", "--records-jsonl", str(out_dual), "--json", str(tmp_path / "ef.json"), "--md", str(tmp_path / "ef.md")]) == 0
    assert json.loads((tmp_path / "ef.json").read_text())["dual_bounds"] is True
    assert json.loads((tmp_path / "ef.json").read_text())["queue_position"] is True
    monkeypatch.setenv("PAPER_QUEUE_POSITION", "not-a-bool")
    assert rt.main([str(s.root)]) == 2


def test_live_orders_jsonl_roundtrips_null_geometry_unknown_fee_and_book_unavailable(tmp_path, monkeypatch):
    """Covers blockers 1, 2, and 3b from implementation review wia-36517789."""
    with Session(tmp_path, "000011112222") as s:
        s.play(s.at(90))
        s.play(s.feed.frames[-1][0])
    placed_ms = s.at(90) // 1_000_000
    live_rows = [
        {
            "order_id": "live-unknown-fee-and-ts",
            "client_order_id": "c-uf",
            "observed_at": "2026-12-20T01:39:00Z",
            "condition_id": s.cond,
            "token_id": s.tokens[1],
            "side": "BUY",
            "limit_price": 0.43,
            "size_shares": 10.0,
            "placed_ms": placed_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": "pd-1",
            "config_hash": "sha256:entry-1",
            "tape_gap_free": True,
            "live_filled_shares": 10.0,
            "live_fill_count": 1,
            "live_fee_usdc": None,
            "live_avg_price": 0.43,
            "live_fills": [{"ts_ms": None, "qty": 10.0, "price": 0.43, "fee_usdc": None}],
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": None,
        },
        {
            "order_id": "live-null-geom",
            "client_order_id": "c-ng",
            "observed_at": "2026-12-20T01:39:00Z",
            "condition_id": None,
            "token_id": None,
            "side": None,
            "limit_price": None,
            "size_shares": None,
            "placed_ms": placed_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": "pd-1",
            "config_hash": "sha256:entry-1",
            "tape_gap_free": False,
            "live_filled_shares": 0.0,
            "live_fill_count": 0,
            "live_fee_usdc": 0.0,
            "live_avg_price": None,
            "live_fills": [],
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": "no_tape",
        },
        {
            "order_id": "live-book-unavail",
            "client_order_id": "c-bu",
            "observed_at": "2026-12-20T01:39:00Z",
            "condition_id": s.cond,
            "token_id": s.tokens[1],
            "side": "BUY",
            "limit_price": 0.43,
            "size_shares": 10.0,
            "placed_ms": placed_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": "pd-1",
            "config_hash": "sha256:entry-1",
            "tape_gap_free": True,
            "live_filled_shares": 0.0,
            "live_fill_count": 0,
            "live_fee_usdc": 0.0,
            "live_avg_price": None,
            "live_fills": [],
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": None,
        },
    ]
    in_path = tmp_path / "edge-live.jsonl"
    in_path.write_text("\n".join(json.dumps(r) for r in live_rows) + "\n")
    out_path = tmp_path / "edge-out.jsonl"

    orig_place = rt.Replay.place

    def patched_place(self, row, boot, ts):
        if row["order_id"] == "live-book-unavail":
            return {"live": row, "boot": boot, "t": ts, "account": row["account_hash"], "po": None, "error": "paper_book_unavailable:book_not_ready", "refusal": "paper_book_unavailable"}
        return orig_place(self, row, boot, ts)

    monkeypatch.setattr(rt.Replay, "place", patched_place)
    report = rt.run_live_orders([str(s.root)], in_path, 1000.0, records_out=out_path, dual_bounds=True)
    hour_cells = [c for hs in report["fills_per_account_hour"].values() for c in hs.values()]
    assert sum(c["live_fills"] for c in hour_cells) == 0  # ts_ms=None never fabricates placed_ms
    assert sum(c["replay_fills"] for c in hour_cells) == 2
    assert report["live_fills_missing_ts"] == 1
    assert "Live fills missing timestamp" in rt.markdown(report)
    by_id = {json.loads(line)["order_id"]: json.loads(line) for line in out_path.read_text().splitlines()}
    # Unknown fee never coerces to 0 -> cannot falsely agree.
    assert by_id["live-unknown-fee-and-ts"]["agree"] is False
    assert by_id["live-unknown-fee-and-ts"]["cause"] == "fee_unknown"
    # Null geometry round-trips honestly without crashing or fabricating ""/0/"BUY".
    ng = by_id["live-null-geom"]
    assert ng["condition_id"] is None and ng["token_id"] is None and ng["side"] is None
    assert ng["limit_price"] is None and ng["size_shares"] is None
    assert ng["exclusion_reason"] == "no_tape"
    # paper_book_unavailable:<reason> maps to no_tape.
    assert by_id["live-book-unavail"]["exclusion_reason"] == "no_tape"
    assert by_id["live-book-unavail"]["twin_filled_shares_queue_on"] is None


def test_live_orders_jsonl_preserves_lineage_and_exclusions_with_dual_bounds(tmp_path):
    with Session(tmp_path, "ffffffffffff") as s:
        s.play(s.at(90))
        s.play(s.feed.frames[-1][0])
    placed_ms = s.at(90) // 1_000_000
    pre_raw_ms = (s.feed.frames[0][0] - 1_000_000_000) // 1_000_000
    live_rows = [
        {
            "order_id": "live-1",
            "client_order_id": "c-live-1",
            "observed_at": "2026-12-20T01:39:00Z",
            "condition_id": s.cond,
            "token_id": s.tokens[1],
            "side": "BUY",
            "limit_price": 0.43,
            "size_shares": 10.0,
            "placed_ms": placed_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": "pd-1",
            "config_hash": "sha256:entry-1",
            "tape_gap_free": True,
            "live_filled_shares": 10.0,
            "live_fill_count": 1,
            "live_fee_usdc": 0.0,
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": None,
        },
        {
            "order_id": "live-unjournaled",
            "client_order_id": "c-live-u",
            "observed_at": "2026-12-20T01:39:00Z",
            "condition_id": s.cond,
            "token_id": s.tokens[1],
            "side": "BUY",
            "limit_price": 0.43,
            "size_shares": 10.0,
            "placed_ms": placed_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": None,
            "config_hash": "sha256:entry-1",
            "tape_gap_free": True,
            "live_filled_shares": 10.0,
            "live_fill_count": 1,
            "live_fee_usdc": 0.0,
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": "version_unjournaled",
        },
        {
            "order_id": "live-off-tape",
            "client_order_id": "c-live-o",
            "observed_at": "2026-12-20T01:37:00Z",
            "condition_id": s.cond,
            "token_id": s.tokens[1],
            "side": "BUY",
            "limit_price": 0.43,
            "size_shares": 10.0,
            "placed_ms": pre_raw_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": "pd-1",
            "config_hash": "sha256:entry-1",
            "tape_gap_free": True,
            "live_filled_shares": 0.0,
            "live_fill_count": 0,
            "live_fee_usdc": 0.0,
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": None,
        },
    ]
    in_path = tmp_path / "live-orders.jsonl"
    in_path.write_text("\n".join(json.dumps(r) for r in live_rows) + "\n")
    out_path = tmp_path / "live-out.jsonl"
    report = rt.run_live_orders([str(s.root)], in_path, 1000.0, records_out=out_path, dual_bounds=True)
    assert report["mode"] == "live_orders"
    assert report["live_orders_total"] == 3
    by_id = {json.loads(line)["order_id"]: json.loads(line) for line in out_path.read_text().splitlines()}
    assert set(by_id) == {"live-1", "live-unjournaled", "live-off-tape"}
    ok = by_id["live-1"]
    assert ok["exclusion_reason"] is None
    assert ok["algorithm_id"] == "poly.market-maker.two-sided"
    assert ok["planner_digest"] == "pd-1"
    assert ok["config_hash"] == "sha256:entry-1"
    assert ok["twin_filled_shares_queue_on"] == pytest.approx(10.0)
    assert ok["twin_filled_shares_queue_off"] == pytest.approx(10.0)
    assert by_id["live-unjournaled"]["exclusion_reason"] == "version_unjournaled"
    assert by_id["live-unjournaled"]["twin_filled_shares_queue_on"] is None
    assert by_id["live-off-tape"]["exclusion_reason"] == "no_tape"
    assert by_id["live-off-tape"]["twin_filled_shares_queue_on"] is None


def test_parse_latency_profiles_and_causal_offsets():
    assert rt.parse_latency_profiles() == list(rt.DEFAULT_LATENCY_PROFILES)
    assert rt.parse_latency_profiles(place_offset_ms=410, cancel_offset_ms=-35) == [
        {"name": "custom", "place_offset_ms": 410, "cancel_offset_ms": -35}
    ]
    parsed = rt.parse_latency_profiles(
        json.dumps([{"name": "raw_ledger", "place_offset_ms": 0, "cancel_offset_ms": 0}, {"name": "live_clob_rtt", "place_offset_ms": 410, "cancel_offset_ms": -35}])
    )
    assert len(parsed) == 2
    with pytest.raises(ValueError):
        rt.parse_latency_profiles(json.dumps([{"name": "a", "place_offset_ms": 0, "cancel_offset_ms": 0}]), place_offset_ms=10)
    with pytest.raises(ValueError):
        rt.parse_latency_profiles(json.dumps([{"name": "dup", "place_offset_ms": 0, "cancel_offset_ms": 0}, {"name": "dup", "place_offset_ms": 1, "cancel_offset_ms": 0}]))
    with pytest.raises(ValueError):
        rt.parse_latency_profiles(place_offset_ms=5001)
    with pytest.raises(ValueError):
        rt.parse_latency_profiles(json.dumps([{"name": "b", "place_offset_ms": True, "cancel_offset_ms": 0}]))


def test_build_live_commands_clamps_cancel_and_checks_shifted_bounds():
    class FakeRoot:
        boot_id = "boot1"
        start_ns = 1_000 * 1_000_000
        end_ns = 2_000 * 1_000_000

    base = {
        "client_order_id": "c1",
        "observed_at": "2026-12-20T00:00:01Z",
        "condition_id": "0x" + "ab" * 32,
        "token_id": "111",
        "side": "BUY",
        "limit_price": 0.45,
        "size_shares": 10.0,
        "algorithm_id": "poly.market-maker.two-sided",
        "planner_digest": "a" * 40,
        "config_hash": "sha256:" + "b" * 64,
        "exclusion_reason": None,
        "order_class": "rest",
    }
    rows = [
        {**base, "order_id": "clamp", "placed_ms": 1200, "cancel_ms": 1220},
        {**base, "order_id": "shift-past-end", "placed_ms": 1950, "cancel_ms": None},
        {**base, "order_id": "cancel-past-end", "placed_ms": 1500, "cancel_ms": 1980},
    ]
    cmds, bkey, excl, _fills, clamped = rt._build_live_commands(
        rows, [FakeRoot()], 1000.0, place_offset_ms=100, cancel_offset_ms=50
    )
    assert excl["shift-past-end"] == "no_tape"
    assert excl["cancel-past-end"] == "no_tape"
    assert "clamp" in bkey
    # 1220 + 50 = 1270 < 1200 + 100 = 1300 -> clamped to place time.
    assert clamped == 1
    cmds2, bkey2, _excl2, _fills2, clamped2 = rt._build_live_commands(
        [rows[0]], [FakeRoot()], 1000.0, place_offset_ms=100, cancel_offset_ms=-200
    )
    assert clamped2 == 1
    assert "clamp" in bkey2
    place_t = next(c["_t"] for c in cmds2 if c["command"] == "place_maker")
    cancel_t = next(c["_t"] for c in cmds2 if c["command"] == "cancel")
    assert cancel_t == place_t == 1300 * 1_000_000


def test_run_live_orders_matrix_and_calibration_metrics(tmp_path):
    with Session(tmp_path, "bbbbbbbbbbbb") as s:
        s.play(s.feed.frames[-1][0])
        placed_ms = s.at(90) // 1_000_000
    live_rows = [
        {
            "order_id": "live-m1",
            "client_order_id": "c-m1",
            "observed_at": "2026-12-20T01:39:00Z",
            "condition_id": s.cond,
            "token_id": s.tokens[1],
            "side": "BUY",
            "limit_price": 0.43,
            "size_shares": 10.0,
            "placed_ms": placed_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": "a" * 40,
            "config_hash": "sha256:entry-1",
            "tape_gap_free": True,
            "live_filled_shares": 10.0,
            "live_fill_count": 1,
            "live_fee_usdc": 0.0,
            "live_avg_price": 0.43,
            "live_fills": [{"ts_ms": placed_ms + 1000, "qty": 10.0, "price": 0.43, "fee_usdc": 0.0}],
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": None,
        },
    ]
    in_path = tmp_path / "live-matrix.jsonl"
    in_path.write_text("\n".join(json.dumps(r) for r in live_rows) + "\n")
    out_path = tmp_path / "live-matrix-out.jsonl"
    profiles = [
        {"name": "raw_ledger", "place_offset_ms": 0, "cancel_offset_ms": 0},
        {"name": "live_clob_rtt", "place_offset_ms": 410, "cancel_offset_ms": -35},
    ]
    report = rt.run_live_orders(
        [str(s.root)],
        in_path,
        1000.0,
        records_out=out_path,
        dual_bounds=True,
        latency_profiles=profiles,
    )
    assert len(report["matrix"]) == 4
    keys = {(m["profile"], m["queue_position"]) for m in report["matrix"]}
    assert keys == {
        ("raw_ledger", True),
        ("raw_ledger", False),
        ("live_clob_rtt", True),
        ("live_clob_rtt", False),
    }
    raw_on = next(m for m in report["matrix"] if m["profile"] == "raw_ledger" and m["queue_position"] is True)
    assert raw_on["total_orders"] == 1
    assert raw_on["scored_orders"] == 1
    assert raw_on["coverage"] == 1.0
    assert raw_on["live_filled_orders"] == 1
    assert raw_on["replay_filled_orders"] == 1
    assert raw_on["fill_capture_ratio_shares"] == pytest.approx(1.0)
    assert raw_on["opening_leg_price_bias_cents"] == pytest.approx(0.0)
    assert raw_on["paired_conditions_both"] == 0


def test_compute_live_calibration_metrics_avoids_simpsons_paradox():
    class FakePO:
        def __init__(self, shares: float, notional: float, fill_ts: list[int]) -> None:
            self.filled_shares = shares
            self.filled_notional = notional
            self.fees_paid = 0.0
            self.maker_rebate = 0.0
            self.fill_ts = fill_ts

    class FakeFeed:
        tape_gaps: list[Any] = []
        read_errors: list[Any] = []

    class FakeReplay:
        feed = FakeFeed()

        def __init__(self, orders: dict[tuple[str, str], dict[str, Any]]) -> None:
            self.orders = orders

    base = {
        "algorithm_id": "poly.market-maker.two-sided",
        "planner_digest": "a" * 40,
        "config_hash": "sha256:" + "b" * 64,
    }
    # Cond 1: opening tok-1a live 100 @ 0.20, replay 10 @ 0.20 (0c bias); hedge tok-1b live 10 @ 0.70, replay 10 @ 0.72 (+2c bias)
    # Cond 2: opening tok-2a live 10 @ 0.80, replay 100 @ 0.80 (0c bias); hedge tok-2b live 10 @ 0.15, replay 10 @ 0.15 (0c bias)
    live_rows = [
        {**base, "order_id": "o1a", "condition_id": "c1", "token_id": "t1a"},
        {**base, "order_id": "o1b", "condition_id": "c1", "token_id": "t1b"},
        {**base, "order_id": "o2a", "condition_id": "c2", "token_id": "t2a"},
        {**base, "order_id": "o2b", "condition_id": "c2", "token_id": "t2b"},
    ]
    bkey = {r["order_id"]: ("boot", r["order_id"]) for r in live_rows}
    fills = {
        ("boot", "o1a"): [{"ts_ns": 1000, "last_qty": 100.0, "last_px": 0.20, "commission": 0.0}],
        ("boot", "o1b"): [{"ts_ns": 2000, "last_qty": 10.0, "last_px": 0.70, "commission": 0.0}],
        ("boot", "o2a"): [{"ts_ns": 1000, "last_qty": 10.0, "last_px": 0.80, "commission": 0.0}],
        ("boot", "o2b"): [{"ts_ns": 2000, "last_qty": 10.0, "last_px": 0.15, "commission": 0.0}],
    }
    rep_orders = {
        ("boot", "o1a"): {"po": FakePO(10.0, 2.0, [1000]), "error": None, "t": 1000},
        ("boot", "o1b"): {"po": FakePO(10.0, 7.2, [2000]), "error": None, "t": 2000},
        ("boot", "o2a"): {"po": FakePO(100.0, 80.0, [1000]), "error": None, "t": 1000},
        ("boot", "o2b"): {"po": FakePO(10.0, 1.5, [2000]), "error": None, "t": 2000},
    }
    metrics = rt.compute_live_calibration_metrics(live_rows, FakeReplay(rep_orders), bkey, {}, fills)
    assert metrics["opening_leg_price_bias_cents"] == pytest.approx(0.0)
    assert metrics["hedge_leg_price_bias_cents"] == pytest.approx(1.0)
    assert metrics["overall_price_bias_cents"] == pytest.approx(0.5)
    assert metrics["paired_conditions_both"] == 2
    assert metrics["live_pair_cost_cents"] == pytest.approx(92.5)
    assert metrics["replay_pair_cost_cents"] == pytest.approx(93.5)
    assert metrics["pair_cost_bias_cents"] == pytest.approx(1.0)


# ─── Slice 2a per-boot maker_rebate_enabled auto-detect (bug.5351) ──────────


def test_boot_maker_rebate_enabled_auto_detect_and_legacy_fallback(monkeypatch: pytest.MonkeyPatch):
    class FakeRoot:
        def __init__(self, markers):
            self.markers = markers

    # Env must never override legacy boot_start auto-detection.
    monkeypatch.setenv("PAPER_MAKER_REBATE_ENABLED", "false")
    assert rt._boot_maker_rebate_enabled(FakeRoot([])) is True
    assert rt._boot_maker_rebate_enabled(FakeRoot([{"kind": "boot_start", "detail": json.dumps({"root": "/x"})}])) is True
    assert rt._boot_maker_rebate_enabled(FakeRoot([{"kind": "boot_start", "detail": "{bad-json"}])) is True
    assert (
        rt._boot_maker_rebate_enabled(
            FakeRoot(
                [
                    {"kind": "boot_start", "detail": None},
                    {"kind": "boot_start", "detail": json.dumps({"root": "/x", "maker_rebate_enabled": False})},
                ]
            )
        )
        is False
    )
    assert (
        rt._boot_maker_rebate_enabled(
            FakeRoot([{"kind": "boot_start", "detail": json.dumps({"root": "/x", "maker_rebate_enabled": True})}])
        )
        is True
    )


def test_replay_live_orders_defaults_rebate_false_and_zero_venue_latency(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    seen_kwargs: list[dict[str, Any]] = []
    orig_venue = rt.pe.Venue

    class SpyVenue(orig_venue):
        def __init__(self, *args, **kwargs):
            seen_kwargs.append(dict(kwargs))
            super().__init__(*args, **kwargs)

    with Session(tmp_path, "cccccccccccc") as s:
        s.play(s.feed.frames[-1][0])
        placed_ms = s.at(90) // 1_000_000
    markers = table(s.root, "feed_markers")
    boot_start = next(m for m in markers if m["kind"] == "boot_start")
    assert json.loads(boot_start["detail"])["maker_rebate_enabled"] is False
    live_rows = [
        {
            "order_id": "live-reb-1",
            "client_order_id": "c-reb-1",
            "observed_at": "2026-12-20T01:39:00Z",
            "condition_id": s.cond,
            "token_id": s.tokens[1],
            "side": "BUY",
            "limit_price": 0.43,
            "size_shares": 10.0,
            "placed_ms": placed_ms,
            "cancel_ms": None,
            "algorithm_id": "poly.market-maker.two-sided",
            "planner_digest": "a" * 40,
            "config_hash": "sha256:entry-1",
            "tape_gap_free": True,
            "live_filled_shares": 10.0,
            "live_fill_count": 1,
            "live_fee_usdc": 0.0,
            "live_avg_price": 0.43,
            "live_fills": [{"ts_ms": placed_ms + 1000, "qty": 10.0, "price": 0.43, "fee_usdc": 0.0}],
            "live_markout_30s": None,
            "order_class": "rest",
            "exclusion_reason": None,
        },
    ]
    live_path = tmp_path / "live-reb.jsonl"
    live_path.write_text("\n".join(json.dumps(r) for r in live_rows) + "\n")
    monkeypatch.setattr(rt.pe, "Venue", SpyVenue)

    rep_default = rt.run_live_orders([str(s.root)], live_path, 1000.0, queue_position=True)
    assert rep_default["maker_rebate_enabled"] is False
    assert seen_kwargs and all(
        k.get("place_latency_ms") == 0 and k.get("cancel_latency_ms") == 0 and k.get("maker_rebate_enabled") is False
        for k in seen_kwargs
    )

    seen_kwargs.clear()
    rep_opt_in = rt.run_live_orders([str(s.root)], live_path, 1000.0, queue_position=True, maker_rebate_enabled=True)
    assert rep_opt_in["maker_rebate_enabled"] is True
    assert seen_kwargs and all(
        k.get("place_latency_ms") == 0 and k.get("cancel_latency_ms") == 0 and k.get("maker_rebate_enabled") is True
        for k in seen_kwargs
    )

