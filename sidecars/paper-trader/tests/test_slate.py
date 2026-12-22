# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Record-only market slate (task.1791071223, slice G3).

The Gamma fixture is a trimmed copy of the live `/events` answer for the
2026-12-22 NFL game (field names verified live). The venue is the real `Venue`
on the recorded tape feed; the recorder writes a `file://` catalog.
"""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import time

from fastapi.testclient import TestClient
from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

import live_feed
import paper_engine as pe
import recorder as rec
import server
import slate as sl
from tape_feed import FIXTURES, TapeFeed
from test_recorder import BOOT, ENV, Budget, make_recorder, make_venue, table_rows

EVENTS = json.loads((FIXTURES / "gamma-events-nfl-ne-kc-2026-12-22.json").read_text())
START = sl.parse_ts("2026-12-22T01:15:00Z")
CFG = sl.SlateConfig(max_markets=10)


def kinds(cands):
    return sorted(c.kind for c in cands)


# ── the rule ────────────────────────────────────────────────────────────────


def test_gamma_timestamps_parse_in_both_shapes():
    assert sl.parse_ts("2026-12-22 01:15:00+00") == START
    assert sl.parse_ts("2026-12-22T01:15:00Z") == START
    assert sl.parse_ts(None) is None and sl.parse_ts("nope") is None


def test_rule_keeps_open_moneyline_totals_spreads_of_a_game_started_under_4h_ago():
    cands = sl.candidates_from_events(EVENTS, START + 3600, CFG)
    # The fixture's two totals are closed, its props are another type.
    assert kinds(cands) == ["moneyline", "spreads", "spreads"]
    for c in cands:
        assert len(c.token_ids) == 2 and c.condition_id.startswith("0x") and len(c.outcomes) == 2


def test_rule_window_is_15_min_before_to_4h_after_game_start():
    at = lambda delta: len(sl.candidates_from_events(EVENTS, START + delta, CFG))  # noqa: E731
    assert at(-16 * 60) == 0
    assert at(-14 * 60) == 3
    assert at(4 * 3600 - 1) == 3
    assert at(4 * 3600 + 1) == 0


def test_rule_drops_other_types_closed_markets_and_malformed_rows():
    base = EVENTS[0]["markets"][0]
    bad = [
        {**base, "sportsMarketType": "first_half_totals"},
        {**base, "closed": True},
        {**base, "gameStartTime": None},
        {**base, "clobTokenIds": '["1"]'},
        {**base, "clobTokenIds": "not json"},
        {**base, "conditionId": "0x12"},
        {**base, "enableOrderBook": False},
    ]
    assert sl.candidates_from_events([{"markets": bad}], START + 60, CFG) == []
    assert len(sl.candidates_from_events([{"markets": [base]}], START + 60, CFG)) == 1


def test_choose_ranks_by_volume_caps_and_never_evicts_a_held_market():
    def cand(i, vol):
        return sl.Candidate(f"0x{i:064x}", (str(i), str(i + 1000)), ("A", "B"), START, "totals", vol, "x")

    cands = [cand(1, 10), cand(2, 500), cand(3, 50), cand(4, 5)]
    add, capped = sl.choose(cands, set(), {}, 2)
    assert [c.volume for c in add] == [500, 50] and capped == 2
    held = {cand(4, 5).condition_id}
    add, capped = sl.choose(cands, held, {}, 2)  # the held low-volume market keeps its slot
    assert [c.volume for c in add] == [500] and capped == 2
    add, _ = sl.choose(cands, set(), {cand(2, 500).condition_id: 1.0}, 4)  # released: not re-added
    assert cand(2, 500).condition_id not in {c.condition_id for c in add}


# ── env gating ──────────────────────────────────────────────────────────────


def test_slate_is_on_in_preview_without_any_setting_and_off_elsewhere():
    assert sl.DEFAULT_MAX_MARKETS == 60
    cfg, reason = sl.config_from_environ({}, env="preview")
    assert cfg is not None and cfg.max_markets == 60 and reason == ""
    assert sl.config_from_environ({}, env="candidate-a") == (None, "slate_not_preview:candidate-a")
    assert sl.config_from_environ({"PAPER_RECORD_SLATE": "on"}, env="production")[0] is None
    assert sl.config_from_environ({}, env="unknown")[0] is None  # a local run is off unless it says preview
    assert sl.config_from_environ({"PAPER_RECORD_SLATE": "off"}, env="preview") == (None, "slate_off")
    cfg, _ = sl.config_from_environ({"PAPER_RECORD_SLATE_MAX": "37"}, env="preview")
    assert cfg is not None and cfg.max_markets == 37
    assert sl.config_from_environ({"PAPER_RECORD_SLATE_MAX": "x"}, env="preview")[0] is None


def test_slate_needs_the_recorder(tmp_path, monkeypatch):
    monkeypatch.setenv("DEPLOY_ENVIRONMENT", "preview")
    recorder = rec.Recorder.disabled("no_tape_settings")
    feed = TapeFeed()
    app = server.create_app(feed=feed, market_source=lambda c, d: None, recorder=recorder)
    with TestClient(app) as client:
        assert app.state.venue.slate is None  # recorder off: no slate
        assert "slate" not in client.get("/recorder-v1").json()
    # Local-only: CI runs pytest only in the image test stage, which has no repo checkout, so this
    # catalog assertion runs only when pytest runs from a checkout. CI never checks it.
    here = Path(__file__).resolve()
    catalog = here.parents[3] / ".cogni" / "secrets-catalog.yaml" if len(here.parents) > 3 else None
    if catalog is not None and catalog.is_file():
        assert "PAPER_RECORD_SLATE" not in catalog.read_text()


# ── the slate on a real venue ───────────────────────────────────────────────


def make_slate(tmp_path: Path, events: list[Any] = EVENTS, now: float = START + 3600, **rec_overrides: Any):
    recorder = make_recorder(tmp_path, **rec_overrides)
    feed, venue = make_venue(recorder)
    clock = SimpleNamespace(now=now)

    async def fetch(_now: float):
        return events, {"pages": 2, "errors": 0, "bytes": 1}

    slate = sl.Slate(venue, CFG, fetch=fetch, wall=lambda: clock.now)
    venue.slate = slate
    return recorder, feed, venue, slate, clock


def test_refresh_records_slate_tokens_without_touching_accounts_or_readyz(tmp_path, caplog):
    recorder, feed, venue, slate, _ = make_slate(tmp_path)

    async def scenario():
        await recorder.start()
        with caplog.at_level(logging.INFO, logger="poly-paper-sidecar"):
            out = await slate.refresh()
        await recorder.stop()
        return out

    out = asyncio.run(scenario())
    assert out["added"] == 3 and out["held"] == 3 and out["tokens"] == 6 and out["released"] == 0
    assert len(feed.subscribed) == 6  # both tokens of each market are on the shared stream
    assert venue.subscribed == set() and venue.accounts == {} and venue.token_engines == {}
    assert venue.account_token_count(len(feed.subscribed)) == 0  # /readyz counts no slate token
    refreshed = [r for r in caplog.records if getattr(r, "event", "") == sl.EVENT_SLATE_REFRESHED]
    assert len(refreshed) == 1  # one event per refresh
    assert {"candidates", "held", "added", "released", "capped_out", "max_markets"} <= set(refreshed[0].__dict__)
    kinds_ = [m["kind"] for m in table_rows(recorder._root, rec.TABLE_MARKERS)]
    assert kinds_.count("subscribe") == 6


def test_a_second_refresh_adds_nothing(tmp_path):
    recorder, feed, venue, slate, _ = make_slate(tmp_path)

    async def scenario():
        await recorder.start()
        await slate.refresh()
        again = await slate.refresh()
        await recorder.stop()
        return again

    again = asyncio.run(scenario())
    assert again["added"] == 0 and again["held"] == 3 and len(feed.subscribed) == 6


def test_cap_limits_the_slate(tmp_path):
    recorder, feed, venue, slate, _ = make_slate(tmp_path)
    slate.config = sl.SlateConfig(max_markets=2)

    async def scenario():
        await recorder.start()
        out = await slate.refresh()
        await recorder.stop()
        return out

    out = asyncio.run(scenario())
    assert out["added"] == 2 and out["capped_out"] == 1 and len(feed.subscribed) == 4


def test_a_market_the_clob_reports_closed_is_released_and_not_re_added(tmp_path):
    closed: set[str] = set()

    async def probe(cid: str) -> bool:
        return cid in closed

    recorder = make_recorder(tmp_path, close_poll_seconds=0.0)
    recorder._closed_probe = probe
    feed, venue = make_venue(recorder)
    clock = SimpleNamespace(now=START + 3600)

    async def fetch(_now):
        return EVENTS, {"pages": 1, "errors": 0}

    slate = sl.Slate(venue, CFG, fetch=fetch, wall=lambda: clock.now)
    venue.slate = slate

    async def scenario():
        await recorder.start()
        await slate.refresh()
        first = sorted(slate.markets)
        closed.add(first[0])
        await recorder.sweep()
        after = await slate.refresh()  # Gamma still lists it: it must stay out
        await recorder.stop()
        return first, after

    first, after = asyncio.run(scenario())
    assert first[0] not in slate.markets and not recorder.holds(first[0])
    assert after["released"] == 1 and after["added"] == 0 and after["held"] == 2
    assert len(feed.subscribed) == 4  # the closed market's two tokens left the stream
    markers = table_rows(recorder._root, rec.TABLE_MARKERS)
    assert [m["detail"] for m in markers if m["kind"] == "record_release"] == ['{"reason":"market_closed"}']
    assert sum(1 for m in markers if m["kind"] == "unsubscribe") == 2


def test_release_keeps_the_stream_when_an_account_holds_the_market(tmp_path):
    recorder, feed, venue, slate, _ = make_slate(tmp_path)
    cid = feed.market_record["condition_id"]
    tokens = tuple(t["token_id"] for t in feed.market_record["tokens"])
    cand = sl.Candidate(cid, tokens, ("A", "B"), START, "moneyline", 1.0, "x")

    async def scenario():
        await recorder.start()
        assert slate.add(cand)
        market = await venue.market(cid, Budget())
        task = asyncio.ensure_future(venue.wait_ready(market, Budget()))
        await asyncio.sleep(0)
        feed.play_until(feed.first_ns("book") + 1)
        assert await task is True  # an account touched a slate market: no second subscribe
        assert cid in venue.subscribed
        recorder.release(cid, "market_closed")
        held = len(feed.subscribed)
        await recorder.stop()
        return held

    assert asyncio.run(scenario()) == 2  # the account still holds both tokens
    assert venue.account_token_count(2) == 2


def test_readyz_ignores_a_down_feed_that_only_the_slate_uses(tmp_path):
    recorder, feed, venue, slate, _ = make_slate(tmp_path)
    app = server.create_app(feed=feed, market_source=lambda c, d: None, recorder=recorder, slate_fetch=None)
    extra_account_tokens = [0]
    feed.health = lambda: {  # type: ignore[method-assign]
        "running": True,
        "connected": False,
        "down_seconds": 999.0,
        "subscribed": len(feed.subscribed) + extra_account_tokens[0],
    }
    with TestClient(app) as client:
        v = app.state.venue
        cid = "0x" + "ab" * 32
        tokens = ("11", "12")
        market = pe.Market(cid, tokens, ("A", "B"), tuple(get_polymarket_instrument_id(cid, t) for t in tokens))  # type: ignore[arg-type]
        assert v.slate_hold(market)
        assert client.get("/readyz").status_code == 200  # only slate tokens: a down feed is not unready
        v.subscribed.add("0xaccount")  # an account holds another market's two tokens...
        extra_account_tokens[0] = 2
        assert client.get("/readyz").status_code == 503  # ...makes the same down feed unready


def test_live_feed_health_skips_websocket_clients_that_carry_only_slate_tokens():
    feed = live_feed.LiveFeed()
    account_iid, slate_iid = "acct-iid", "slate-iid"
    feed._subscribed = {"tokA": account_iid, "tokS": slate_iid}
    feed.client = SimpleNamespace(_ws_client=SimpleNamespace(_client_subscriptions={1: ["tokA"], 2: ["tokS"]}))
    feed.venue = SimpleNamespace(account_holds_iid=lambda iid: iid == account_iid)
    feed._down_since = {2: time.monotonic() - 100}
    assert feed.health()["down_seconds"] == 0.0 and feed.health()["connected"] is False
    feed._down_since = {1: time.monotonic() - 100}
    assert feed.health()["down_seconds"] >= 100


def test_recorder_status_reports_the_slate(tmp_path):
    recorder, feed, venue, slate, _ = make_slate(tmp_path)

    async def source(c, d):
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source, recorder=recorder)
    with TestClient(app) as client:
        assert "slate" not in client.get("/recorder-v1").json()  # off by default (no env)
        app.state.venue.slate = slate
        body = client.get("/recorder-v1").json()
        assert body["slate"]["enabled"] is True and body["slate"]["markets"] == 0


def test_refresh_backs_off_while_the_feed_queue_is_deep(tmp_path, caplog):
    recorder, feed, venue, slate, _ = make_slate(tmp_path)
    depth = {"n": sl.BACKOFF_PENDING + 1}
    feed.pending = lambda: depth["n"]  # type: ignore[method-assign]

    async def scenario():
        await recorder.start()
        with caplog.at_level(logging.INFO, logger="poly-paper-sidecar"):
            deep = await slate.refresh()
            depth["n"] = 0
            clear = await slate.refresh()
        await recorder.stop()
        return deep, clear

    deep, clear = asyncio.run(scenario())
    assert deep["added"] == 0 and deep["backoff_skipped"] == 3
    assert clear["added"] == 3 and clear["backoff_skipped"] == 0
    events = [r for r in caplog.records if getattr(r, "event", "") == sl.EVENT_SLATE_BACKOFF]
    assert len(events) == 1 and events[0].pending == sl.BACKOFF_PENDING + 1 and events[0].skipped == 3


def test_health_survives_a_websocket_client_without_the_subscription_map():
    feed = live_feed.LiveFeed()
    feed._subscribed = {"tokA": "iid"}
    feed.client = SimpleNamespace(_ws_client=SimpleNamespace())  # no _client_subscriptions
    feed.venue = SimpleNamespace(account_holds_iid=lambda iid: False)
    feed._down_since = {1: time.monotonic() - 50}
    assert feed.health()["down_seconds"] >= 50  # counted as an account client, no AttributeError
