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

