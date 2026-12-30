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


def test_refresh_skips_gamma_fetch_when_slate_is_full_and_resumes_after_release(tmp_path):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)
    calls = []

    async def fetch(_now: float):
        calls.append(_now)
        return EVENTS, {"pages": 1, "errors": 0, "bytes": 100}

    slate = sl.Slate(venue, sl.SlateConfig(max_markets=2), fetch=fetch, wall=lambda: START + 3600)
    venue.slate = slate

    async def scenario():
        await recorder.start()
        first = await slate.refresh()
        calls_after_first = len(calls)
        second = await slate.refresh()
        calls_after_second = len(calls)
        dropped = next(iter(slate.markets))
        recorder.release(dropped, "market_closed")
        third = await slate.refresh()
        calls_after_third = len(calls)
        await recorder.stop()
        return first, second, third, calls_after_first, calls_after_second, calls_after_third

    first, second, third, c1, c2, c3 = asyncio.run(scenario())
    assert first["skipped_full"] is False and first["added"] == 2 and c1 == 1
    assert second["skipped_full"] is True and second["pages"] == 0 and second["added"] == 0 and c2 == 1
    assert third["skipped_full"] is False and third["added"] == 1 and c3 == 2


def test_gamma_fetcher_uses_slim_markets_pages_and_drops_bloat_fields(monkeypatch):
    import httpx

    base = dict(EVENTS[0]["markets"][0], description="x" * 5000, extraNested={"huge": [1, 2, 3]})
    closed = dict(base, conditionId="0x" + "1" * 64, closed=True)
    prop = dict(base, conditionId="0x" + "2" * 64, sportsMarketType="first_half_totals")
    seen_urls: list[str] = []

    class FakeResponse:
        def __init__(self, payload: bytes):
            self.content = payload

        def raise_for_status(self) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def aiter_bytes(self):
            yield self.content

    class FakeClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def get(self, url: str):
            seen_urls.append(url)
            return FakeResponse(json.dumps([base, closed, prop]).encode())

        def stream(self, method: str, url: str):
            seen_urls.append(url)
            return FakeResponse(json.dumps([base, closed, prop]).encode())

    monkeypatch.setattr(httpx, "AsyncClient", FakeClient)
    cfg = sl.SlateConfig(max_markets=10)
    events, meta = asyncio.run(sl.gamma_fetcher(cfg)(START + 60))
    assert len(seen_urls) == 1
    assert "/markets?" in seen_urls[0]
    assert "sports_market_types=moneyline" in seen_urls[0]
    assert "order=volumeNum&ascending=false" in seen_urls[0]
    assert f"limit={sl.MARKETS_PAGE_SIZE}" in seen_urls[0]
    assert meta["pages"] == 1 and meta["errors"] == 0
    assert len(events) == 1 and len(events[0]["markets"]) == 1
    kept = events[0]["markets"][0]
    assert "description" not in kept and "extraNested" not in kept
    cands = sl.candidates_from_events(events, START + 60, cfg)
    assert len(cands) == 1 and cands[0].condition_id == base["conditionId"].lower()


# ── rewards / weather slate (task.1791071352) ───────────────────────────────


def _weather_market(idx: int, *, event_slug: str = "highest-temperature-in-miami-on-december-27-2026", **overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "conditionId": f"0x{idx:064x}",
        "slug": f"{event_slug}-b{idx}",
        "question": f"Will the highest temperature in Miami be {idx}°F?",
        "groupItemTitle": f"{idx}°F",
        "resolutionSource": "https://aviationweather.gov/api/data/metar?ids=KMIA&format=raw",
        "outcomes": '["Yes", "No"]',
        "clobTokenIds": f'["{idx * 10 + 1}", "{idx * 10 + 2}"]',
        "closed": False,
        "active": True,
        "acceptingOrders": True,
        "enableOrderBook": True,
        "endDate": "2026-12-27T12:00:00Z",
        "bestBid": 0.45,
        "bestAsk": 0.55,
        "outcomePrices": '["0.50", "0.50"]',
        "orderPriceMinTickSize": 0.001,
        "orderMinSize": 5,
        "feesEnabled": True,
        "feeSchedule": {"rate": 0.01, "takerOnly": True},
        "negRisk": True,
        "rewardsMaxSpread": 4.5,
        "rewardsMinSize": 20,
        "clobRewards": [{"rewardsDailyRate": 20.0}],
        "volumeNum": 1000.0,
        "events": [{"slug": event_slug}],
    }
    base.update(overrides)
    return base


def test_rewards_config_from_environ():
    cfg, reason = sl.config_from_environ({}, env="preview")
    assert cfg is not None and cfg.rewards_max_markets == 30 and reason == ""
    cfg_zero, _ = sl.config_from_environ({"PAPER_RECORD_REWARDS_SLATE_MAX": "0"}, env="preview")
    assert cfg_zero is not None and cfg_zero.rewards_max_markets == 0
    cfg_custom, _ = sl.config_from_environ({"PAPER_RECORD_REWARDS_SLATE_MAX": "45"}, env="preview")
    assert cfg_custom is not None and cfg_custom.rewards_max_markets == 45
    assert sl.config_from_environ({"PAPER_RECORD_REWARDS_SLATE_MAX": "-1"}, env="preview") == (
        None,
        "rewards_slate_max_invalid",
    )
    assert sl.config_from_environ({"PAPER_RECORD_REWARDS_SLATE_MAX": "bad"}, env="preview") == (
        None,
        "rewards_slate_max_invalid",
    )


def test_rewards_rule5_filters_sports_missing_mid_and_clob_rewards():
    assert sl.parse_clob_rewards_daily_rate([]) == 0.0
    assert sl.parse_clob_rewards_daily_rate(None) is None
    assert sl.parse_clob_rewards_daily_rate([{"rewardsDailyRate": True}]) is None
    assert sl.parse_clob_rewards_daily_rate([{"rewardsDailyRate": 12.5}, {"rewardsDailyRate": "7.5"}]) == 20.0

    good = _weather_market(1)
    bad_rows = [
        _weather_market(2, clobRewards=[]),  # 0.0 < 5
        _weather_market(3, clobRewards=None),  # unknown -> excluded
        _weather_market(4, bestBid=None, bestAsk=None, outcomePrices=None),  # missing mid -> excluded
        _weather_market(5, bestBid=0.02, bestAsk=0.04, outcomePrices='["0.03", "0.97"]'),  # mid < 0.08
        _weather_market(6, bestBid=0.95, bestAsk=0.97, outcomePrices='["0.96", "0.04"]'),  # mid > 0.92
        _weather_market(7, sportsMarketType="moneyline"),
        _weather_market(8, slug="nba-bos-nyk-2026-12-27", event_slug="nba-bos-nyk-2026-12-27"),
        _weather_market(9, rewardsMinSize=200),
        _weather_market(10, rewardsMaxSpread=0),
        _weather_market(11, closed=True),
        _weather_market(12, clobRewards=[{"rewardsDailyRate": 3.0}]),
    ]
    cands = sl.rewards_candidates_from_payload(
        [{"slug": "highest-temperature-in-miami-on-december-27-2026", "markets": [good]}],
        bad_rows,
    )
    assert [c.condition_id for c in cands] == [good["conditionId"].lower()]
    meta = cands[0].rewards_meta
    assert meta is not None
    assert meta["category"] == "weather_daily"
    assert meta["taker_fee_rate"] == 0.01
    assert meta["tick_size"] == 0.001
    assert meta["closed"] is False


def test_choose_rewards_subtracts_held_per_event_and_prefers_mid_050():
    ev = "highest-temperature-in-tokyo-on-december-27-2026"
    cands = sl.rewards_candidates_from_payload(
        [
            {
                "slug": ev,
                "markets": [
                    _weather_market(1, event_slug=ev, bestBid=0.20, bestAsk=0.24, clobRewards=[{"rewardsDailyRate": 30}]),
                    _weather_market(2, event_slug=ev, bestBid=0.48, bestAsk=0.52, clobRewards=[{"rewardsDailyRate": 15}]),
                    _weather_market(3, event_slug=ev, bestBid=0.40, bestAsk=0.44, clobRewards=[{"rewardsDailyRate": 25}]),
                ],
            }
        ],
        [],
    )
    picked, capped = sl.choose_rewards(cands, set(), {}, 10, max_per_event=2)
    assert capped == 0
    assert [c.condition_id for c in picked] == [f"0x{3:064x}", f"0x{2:064x}"]

    picked_one, _ = sl.choose_rewards(cands, set(), {}, 10, held_event_counts={ev: 1}, max_per_event=2)
    assert [c.condition_id for c in picked_one] == [f"0x{2:064x}"]


def test_rewards_refresh_account_upgrade_periodic_params_and_cooldown(tmp_path):
    recorder = make_recorder(tmp_path)
    feed, venue = make_venue(recorder)
    clock = SimpleNamespace(now=START + 100.0)
    cid1 = f"0x{101:064x}"
    cid2 = f"0x{102:064x}"
    m1 = _weather_market(101)
    m2 = _weather_market(102, event_slug="highest-temperature-in-taipei-on-december-27-2026")
    params_responses: list[dict[str, dict[str, Any]]] = []

    async def rfetch(_now: float):
        return [{"slug": m1["events"][0]["slug"], "markets": [m1]}, {"slug": m2["events"][0]["slug"], "markets": [m2]}], [], {"pages": 1, "errors": 0, "bytes": 10}

    async def pfetch(ids: list[str]):
        assert set(ids) == {cid1, cid2}
        return params_responses.pop(0) if params_responses else {}

    cfg = sl.SlateConfig(max_markets=5, rewards_max_markets=5, rewards_params_emit_seconds=3600.0)
    slate = sl.Slate(venue, cfg, rewards_fetch=rfetch, rewards_params_fetch=pfetch, wall=lambda: clock.now)
    venue.slate = slate

    async def scenario():
        await recorder.start()
        # Simulate paper account already holding cid1 with default 6h TTL.
        from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

        acct_toks = ("1011", "1012")
        acct_mkt = pe.Market(
            cid1,
            acct_toks,
            ("Yes", "No"),
            tuple(get_polymarket_instrument_id(cid1, t) for t in acct_toks),  # type: ignore[arg-type]
        )
        assert recorder.touch(acct_mkt)
        assert recorder._holds[cid1].hold_seconds is None

        out = await slate.refresh_rewards()
        assert out["added"] == 2 and out["held"] == 2
        assert recorder._holds[cid1].hold_seconds == cfg.rewards_hold_seconds
        assert cid1 in slate.rewards_markets and cid2 in slate.rewards_markets

        # Unchanged metadata -> 0 re-emits before 3600s; changed -> 1; after 3600s -> re-emit.
        meta1 = sl.extract_rewards_meta(m1)
        meta2 = sl.extract_rewards_meta(m2)
        params_responses.append({cid1: meta1, cid2: meta2})
        assert await slate.refresh_rewards_params() == 0

        meta1_changed = dict(meta1, daily_rate_usd=35.0)
        params_responses.append({cid1: meta1_changed, cid2: meta2})
        assert await slate.refresh_rewards_params() == 1

        clock.now += 3601.0
        params_responses.append({cid1: meta1_changed, cid2: meta2})
        assert await slate.refresh_rewards_params() == 2

        # Rewards hold_expired gets 60s cooldown; market_closed gets 8h.
        slate.on_release(cid2, "hold_expired")
        assert abs(slate.released[cid2] - (clock.now + 60.0)) < 1e-6
        slate.on_release(cid1, "market_closed")
        assert abs(slate.released[cid1] - (clock.now + cfg.released_ttl_seconds)) < 1e-6
        await recorder.stop()

    asyncio.run(scenario())
    rp = [m for m in table_rows(recorder._root, rec.TABLE_MARKERS) if m["kind"] == "rewards_params"]
    assert len(rp) == 5  # 2 initial + 1 changed + 2 periodic


def test_read_bounded_bytes_aborts_before_oversize_decode(monkeypatch):
    import httpx
    import pytest

    class BigStream:
        def raise_for_status(self) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def aiter_bytes(self):
            yield b"a" * 600
            yield b"b" * 600

    class BigClient:
        def __init__(self, **kwargs):
            pass

        def stream(self, method: str, url: str):
            return BigStream()

    with pytest.raises(ValueError, match="gamma_response_exceeds_1000"):
        asyncio.run(sl._read_bounded_bytes(BigClient(), "https://example.invalid", 1000))


def test_rewards_params_fetcher_uses_repeated_condition_ids_and_skips_failed_chunk(monkeypatch):
    import httpx

    seen_urls: list[str] = []
    cid1 = f"0x{201:064x}"
    cid2 = f"0x{202:064x}"
    m1 = _weather_market(201, feeSchedule=None)

    class Resp:
        def __init__(self, payload: bytes, fail: bool = False):
            self._payload = payload
            self._fail = fail

        def raise_for_status(self) -> None:
            if self._fail:
                raise RuntimeError("boom")

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def aiter_bytes(self):
            yield self._payload

    class Client:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        def stream(self, method: str, url: str):
            seen_urls.append(url)
            return Resp(json.dumps([m1]).encode())

    monkeypatch.setattr(httpx, "AsyncClient", Client)
    cfg = sl.SlateConfig(rewards_max_markets=30)
    out = asyncio.run(sl.gamma_rewards_params_fetcher(cfg)([cid1, cid2]))
    assert len(seen_urls) == 1
    assert f"condition_ids={cid1}" in seen_urls[0] and f"condition_ids={cid2}" in seen_urls[0]
    assert f"limit={sl.REWARDS_PARAMS_QUERY_LIMIT}" in seen_urls[0]
    assert set(out) == {cid1}
    assert out[cid1]["taker_fee_rate"] is None


def test_weather_config_rule5_slim_and_choose(tmp_path):
    cfg, reason = sl.config_from_environ({}, env="preview")
    assert cfg is not None and cfg.weather_max_markets == 30 and reason == ""
    cfg_zero, _ = sl.config_from_environ({"PAPER_RECORD_WEATHER_SLATE_MAX": "0"}, env="preview")
    assert cfg_zero is not None and cfg_zero.weather_max_markets == 0
    cfg_custom, _ = sl.config_from_environ({"PAPER_RECORD_WEATHER_SLATE_MAX": "45"}, env="preview")
    assert cfg_custom is not None and cfg_custom.weather_max_markets == 45
    assert sl.config_from_environ({"PAPER_RECORD_WEATHER_SLATE_MAX": "-1"}, env="preview") == (
        None,
        "weather_slate_max_invalid",
    )
    assert sl.config_from_environ({"PAPER_RECORD_WEATHER_SLATE_MAX": "bad"}, env="preview") == (
        None,
        "weather_slate_max_invalid",
    )

    m_empty = _weather_market(
        301,
        event_slug="highest-temperature-in-nyc-on-december-29-2026",
        clobRewards=[],
        bestBid=0.88,
        bestAsk=0.92,
        endDate="2026-12-29T12:00:00Z",
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-30T08:00:00Z",
    )
    m_none = _weather_market(
        302,
        event_slug="highest-temperature-in-istanbul-on-december-30-2026",
        clobRewards=None,
        bestBid=0.40,
        bestAsk=0.44,
        endDate="2026-12-30T12:00:00Z",
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=LTFM&date=2026-12-31T00:00:00Z",
    )
    m_oob_station = _weather_market(
        303,
        event_slug="highest-temperature-in-cape-town-on-december-29-2026",
        clobRewards=[],
        bestBid=0.01,
        bestAsk=0.02,
        outcomePrices='["0.015", "0.985"]',
        endDate="2026-12-29T12:00:00Z",
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=FACT&date=2026-12-30T01:00:00Z",
    )
    payload = [
        {"slug": m_empty["events"][0]["slug"], "endDate": "2026-12-29T12:00:00Z", "markets": [m_empty]},
        {"slug": m_none["events"][0]["slug"], "endDate": "2026-12-30T12:00:00Z", "markets": [m_none]},
        {"slug": m_oob_station["events"][0]["slug"], "endDate": "2026-12-29T12:00:00Z", "markets": [m_oob_station]},
    ]
    slim, raw_len = sl._slim_weather_events_page(json.dumps(payload).encode())
    assert raw_len == 3
    cands, stations = sl.weather_candidates_and_stations_from_events(slim)
    # Out-of-band FACT is excluded from held candidates but ALWAYS discovered for METAR recording.
    assert set(stations.keys()) == {"KLGA", "LTFM", "FACT"}
    by_cid = {c.condition_id: c for c in cands}
    assert set(by_cid.keys()) == {m_empty["conditionId"].lower(), m_none["conditionId"].lower()}
    # Rule 5: [] -> 0.0, None -> None (never fabricated 0.0).
    assert by_cid[m_empty["conditionId"].lower()].rewards_meta["daily_rate_usd"] == 0.0
    assert by_cid[m_none["conditionId"].lower()].rewards_meta["daily_rate_usd"] is None

    # Today (2026-12-29) sorts before tomorrow (2026-12-30), excluding held rewards.
    picked, _ = sl.choose_weather(cands, set(), {m_empty["conditionId"].lower()}, {}, 10)
    assert [c.condition_id for c in picked] == [m_none["conditionId"].lower()]

    # Full Slate lifecycle: refresh_weather, record_pending, accessors, and release cooldown.
    recorder = make_recorder(tmp_path)
    _feed, venue = make_venue(recorder)
    clock = SimpleNamespace(now=START + 200.0)

    async def wfetch(_now: float):
        return slim, {"pages": 1, "errors": 0, "bytes": 10}

    scfg = sl.SlateConfig(max_markets=5, rewards_max_markets=5, weather_max_markets=5)
    slate = sl.Slate(venue, scfg, weather_fetch=wfetch, wall=lambda: clock.now)
    venue.slate = slate

    async def scenario():
        await recorder.start()
        out = await slate.refresh_weather()
        assert out["added"] == 2
        assert out["held"] == 2
        assert out["discovered_icaos"] == 3
        cid1 = m_empty["conditionId"].lower()
        cid2 = m_none["conditionId"].lower()
        assert cid1 in slate.weather_markets and cid2 in slate.weather_markets
        assert cid1 in slate.markets
        assert len(slate.held_weather_metadata()) == 2
        assert len(slate.weather_station_metadata()) == 3
        # Promoting a held weather market to rewards removes it cleanly from weather_markets.
        promoted = slate.add_rewards(cands[1])
        assert promoted is True
        assert cid2 not in slate.weather_markets and cid2 in slate.rewards_markets
        slate.on_release(cid1, "hold_expired")
        assert abs(slate.released[cid1] - (clock.now + scfg.rewards_hold_expired_cooldown_seconds)) < 1e-6
        assert cid1 not in slate.weather_markets
        assert len(slate.held_weather_metadata()) == 0
        await recorder.stop()

    asyncio.run(scenario())
    rp = [m for m in table_rows(recorder._root, rec.TABLE_MARKERS) if m["kind"] == "rewards_params"]
    assert len(rp) == 3  # 2 initial weather holds + 1 promotion to rewards


def test_weather_daily_high_contract_gate_and_station_priority():
    # 1. Fail-closed contract classifier parity with PR #996.
    assert sl.classify_weather_temperature_contract(event_slug="highest-temperature-in-nyc-on-december-30-2026") == "daily_high"
    assert sl.classify_weather_temperature_contract(question="Will the maximum daily temp reach 50°F?") == "daily_high"
    assert sl.classify_weather_temperature_contract(question="Daily high temperature in Miami?") == "daily_high"
    assert sl.is_daily_high_weather_contract(event_slug="highest-temperature-in-miami-on-december-30-2026") is True

    for low_kwargs in (
        {"event_slug": "lowest-temperature-in-seoul-on-december-30-2026"},
        {"question": "Will the minimum temperature in London be 2°C?"},
        {"market_slug": "coldest-temp-in-tokyo-dec-30"},
        {"event_title": "Daily low temperature in Paris"},
        {"question": "Will the low temp be below 40°F?"},
    ):
        assert sl.classify_weather_temperature_contract(**low_kwargs) == "daily_low", f"expected daily_low: {low_kwargs}"
        assert sl.is_daily_high_weather_contract(**low_kwargs) is False

    # Contradictory, ambiguous, and empty/non-string inputs fail closed to "unknown".
    assert sl.classify_weather_temperature_contract(
        event_slug="highest-temperature-in-nyc-on-december-30-2026",
        event_title="Lowest temperature in NYC on December 30?",
    ) == "unknown"
    assert sl.is_daily_high_weather_contract(
        event_slug="highest-temperature-in-nyc-on-december-30-2026",
        event_title="Lowest temperature in NYC on December 30?",
    ) is False
    assert sl.classify_weather_temperature_contract(event_slug="temperature-in-nyc-dec-30") == "unknown"
    assert sl.classify_weather_temperature_contract(event_slug="", event_title=None, market_slug="  ", question=123) == "unknown"

    # 2. _slim_weather_events_page preserves top-level event.title (contradiction only in title fails closed)
    #    and returns raw len(body) on an all-daily-low page so pagination never stalls.
    m_low_rksi = _weather_market(
        701,
        event_slug="lowest-temperature-in-seoul-on-december-30-2026",
        question="Will the lowest temperature in Seoul be -5°C?",
        clobRewards=[],
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=RKSI&format=raw",
    )
    m_high_rksi = _weather_market(
        702,
        event_slug="highest-temperature-in-seoul-on-december-30-2026",
        question="Will the highest temperature in Seoul be 2°C?",
        clobRewards=[],
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=RKSI&format=raw",
    )
    m_low_only = _weather_market(
        703,
        event_slug="lowest-temperature-in-sao-paulo-on-december-30-2026",
        question="Will the lowest temperature in Sao Paulo be 18°C?",
        clobRewards=[],
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=SBGR&format=raw",
    )
    m_contradictory_title = _weather_market(
        704,
        event_slug="highest-temperature-in-tokyo-on-december-30-2026",
        question="Will Tokyo be 10°C on December 30?",
        clobRewards=[],
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=RJTT&format=raw",
    )
    m_ambiguous = _weather_market(
        705,
        event_slug="temperature-in-milan-on-december-30-2026",
        question="Will Milan be 8°C on December 30?",
        clobRewards=[],
        resolutionSource="https://aviationweather.gov/api/data/metar?ids=LIMC&format=raw",
    )
    raw_page = [
        {"slug": "lowest-temperature-in-seoul-on-december-30-2026", "title": "Lowest temperature in Seoul", "markets": [m_low_rksi]},
        {"slug": "lowest-temperature-in-sao-paulo-on-december-30-2026", "title": "Lowest temperature in Sao Paulo", "markets": [m_low_only]},
        {"slug": "highest-temperature-in-tokyo-on-december-30-2026", "title": "Lowest temperature in Tokyo?", "markets": [m_contradictory_title]},
        {"slug": "temperature-in-milan-on-december-30-2026", "title": "Temperature in Milan", "markets": [m_ambiguous]},
        {"slug": "highest-temperature-in-seoul-on-december-30-2026", "title": "Highest temperature in Seoul", "markets": [m_high_rksi]},
    ]
    slim, raw_len = sl._slim_weather_events_page(json.dumps(raw_page).encode())
    assert raw_len == 5
    slim_tokyo = next(ev for ev in slim if ev["slug"] == "highest-temperature-in-tokyo-on-december-30-2026")
    assert slim_tokyo["title"] == "Lowest temperature in Tokyo?"

    # All-daily-low page still reports raw_len == len(body) (no pagination stall).
    low_only_slim, low_only_raw_len = sl._slim_weather_events_page(json.dumps([raw_page[0], raw_page[1]]).encode())
    assert low_only_raw_len == 2
    low_only_cands, low_only_stations = sl.weather_candidates_and_stations_from_events(low_only_slim)
    assert low_only_cands == []
    assert set(low_only_stations.keys()) == {"RKSI", "SBGR"}

    # 3. Only daily-high enters candidates; daily-high overwrites/wins shared RKSI even when listed after daily-low;
    #    unused headroom keeps daily-low-only SBGR in stations.
    cands, stations = sl.weather_candidates_and_stations_from_events(slim)
    assert [c.condition_id for c in cands] == [m_high_rksi["conditionId"].lower()]
    assert set(stations.keys()) == {"RKSI", "SBGR", "RJTT", "LIMC"}
    assert stations["RKSI"]["condition_id"] == m_high_rksi["conditionId"].lower()
    assert stations["RKSI"]["meta"]["event_slug"] == "highest-temperature-in-seoul-on-december-30-2026"
    assert stations["SBGR"]["condition_id"] == m_low_only["conditionId"].lower()

    # 4. Saturation: 100 distinct daily-high ICAOs leave zero headroom for a daily-low-only ICAO listed first.
    sat_icaos = [f"A{chr(65 + (i // 26) % 26)}{chr(65 + i % 26)}Z" for i in range(sl.WEATHER_MAX_DISCOVERED_ICAOS)]
    assert len(set(sat_icaos)) == sl.WEATHER_MAX_DISCOVERED_ICAOS
    assert "ZZZZ" not in sat_icaos
    sat_events: list[dict[str, Any]] = [
        {
            "slug": "lowest-temperature-in-overflow-on-december-30-2026",
            "title": "Lowest temperature in Overflow",
            "markets": [
                _weather_market(
                    900,
                    event_slug="lowest-temperature-in-overflow-on-december-30-2026",
                    question="Will the lowest temperature be 0°C?",
                    clobRewards=[],
                    resolutionSource="https://aviationweather.gov/api/data/metar?ids=ZZZZ&format=raw",
                )
            ],
        }
    ]
    for i, code in enumerate(sat_icaos):
        ev_slug = f"highest-temperature-in-city-{i}-on-december-30-2026"
        sat_events.append(
            {
                "slug": ev_slug,
                "title": f"Highest temperature in city {i}",
                "markets": [
                    _weather_market(
                        1000 + i,
                        event_slug=ev_slug,
                        question=f"Will the highest temperature in city {i} be 10°C?",
                        clobRewards=[],
                        resolutionSource=f"https://aviationweather.gov/api/data/metar?ids={code}&format=raw",
                    )
                ],
            }
        )
    sat_cands, sat_stations = sl.weather_candidates_and_stations_from_events(sat_events)
    assert len(sat_cands) == sl.WEATHER_MAX_DISCOVERED_ICAOS
    assert len(sat_stations) == sl.WEATHER_MAX_DISCOVERED_ICAOS
    assert "ZZZZ" not in sat_stations
    assert set(sat_stations.keys()) == set(sat_icaos)

    # 5. Direct _valid_binary_weather_market rejects non-daily-high (including raw market events[0].title contradiction),
    #    while rewards_candidates_from_payload remains unchanged and still admits rewarded daily-low markets.
    assert sl._valid_binary_weather_market(m_low_rksi, m_low_rksi["events"][0]["slug"]) is None
    assert sl._valid_binary_weather_market(m_ambiguous, m_ambiguous["events"][0]["slug"]) is None
    raw_contradictory = dict(
        m_contradictory_title,
        events=[{"slug": m_contradictory_title["events"][0]["slug"], "title": "Lowest temperature in Tokyo?"}],
    )
    assert sl._valid_binary_weather_market(raw_contradictory) is None
    rewarded_low = _weather_market(
        706,
        event_slug="lowest-temperature-in-miami-on-december-30-2026",
        question="Will the lowest temperature in Miami be 60°F?",
        clobRewards=[{"rewardsDailyRate": 20.0}],
    )
    rewards_cands = sl.rewards_candidates_from_payload(
        [{"slug": rewarded_low["events"][0]["slug"], "markets": [rewarded_low]}],
        [],
    )
    assert [c.condition_id for c in rewards_cands] == [rewarded_low["conditionId"].lower()]


def _crypto_market(
    idx: int,
    *,
    question: str = "Will Bitcoin be above $50,000 on December 31, 2026?",
    slug: str = "bitcoin-above-50k-dec-31",
    end_date: str = "2026-12-31T12:00:00Z",
    neg_risk: bool = False,
    best_bid: float = 0.96,
    best_ask: float = 0.98,
    clob_rewards: Any = None,
    **overrides: Any,
) -> dict[str, Any]:
    base: dict[str, Any] = {
        "conditionId": f"0x{idx:064x}",
        "slug": slug,
        "question": question,
        "groupItemTitle": "$50,000",
        "outcomes": '["Yes", "No"]',
        "clobTokenIds": f'["{idx * 10 + 1}", "{idx * 10 + 2}"]',
        "closed": False,
        "active": True,
        "acceptingOrders": True,
        "enableOrderBook": True,
        "endDate": end_date,
        "bestBid": best_bid,
        "bestAsk": best_ask,
        "outcomePrices": '["0.97", "0.03"]',
        "negRisk": neg_risk,
        "clobRewards": clob_rewards,
        "volumeNum": 5000.0,
    }
    base.update(overrides)
    return base


def _negrisk_event(
    ev_slug: str,
    markets: list[dict[str, Any]],
    *,
    title: str = "Fed decision in January?",
    description: str = "FOMC target rate outcome.",
    tags: list[dict[str, str]] | None = None,
    end_date: str = "2027-01-28T12:00:00Z",
    neg_risk: bool = True,
    augmented: bool = False,
    volume_24hr: float = 100000.0,
) -> dict[str, Any]:
    return {
        "slug": ev_slug,
        "title": title,
        "description": description,
        "endDate": end_date,
        "negRisk": neg_risk,
        "negRiskAugmented": augmented,
        "tags": tags or [{"slug": "economy"}, {"slug": "fed"}],
        "volume24hr": volume_24hr,
        "markets": markets,
    }


def _nr_market(idx: int, ev_slug: str, *, best_bid: float = 0.40, best_ask: float = 0.44, **overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "conditionId": f"0x{idx:064x}",
        "slug": f"{ev_slug}-leg-{idx}",
        "question": f"Outcome {idx} for {ev_slug}?",
        "outcomes": '["Yes", "No"]',
        "clobTokenIds": f'["{idx * 10 + 1}", "{idx * 10 + 2}"]',
        "closed": False,
        "active": True,
        "acceptingOrders": True,
        "enableOrderBook": True,
        "endDate": "2027-01-28T12:00:00Z",
        "bestBid": best_bid,
        "bestAsk": best_ask,
        "negRisk": True,
        "clobRewards": [],
        "volumeNum": 1000.0,
    }
    base.update(overrides)
    return base


def test_crypto_and_negrisk_config_filters_and_orphan_prevention():
    cfg, reason = sl.config_from_environ({}, env="preview")
    assert cfg is not None and reason == ""
    assert cfg.crypto_max_markets == 12 and cfg.negrisk_max_markets == 12
    assert cfg.cgroup_backoff_ratio == 0.72
    cfg_zero, _ = sl.config_from_environ(
        {"PAPER_RECORD_CRYPTO_SLATE_MAX": "0", "PAPER_RECORD_NEGRISK_SLATE_MAX": "0"}, env="preview"
    )
    assert cfg_zero is not None and cfg_zero.crypto_max_markets == 0 and cfg_zero.negrisk_max_markets == 0
    assert sl.config_from_environ({"PAPER_RECORD_CRYPTO_SLATE_MAX": "-1"}, env="preview") == (
        None,
        "crypto_slate_max_invalid",
    )
    assert sl.config_from_environ({"PAPER_RECORD_NEGRISK_SLATE_MAX": "bad"}, env="preview") == (
        None,
        "negrisk_slate_max_invalid",
    )

    now_s = sl.parse_ts("2026-12-30T02:00:00Z")
    assert now_s is not None
    crypto_events = [
        {
            "slug": "bitcoin-above-on-december-31-2026",
            "title": "Bitcoin above on Dec 31",
            "negRisk": False,
            "volume24hr": 10000.0,
            "markets": [
                _crypto_market(401, best_bid=0.96, best_ask=0.98),  # carry tail OK
                _crypto_market(402, best_bid=0.50, best_ask=0.52),  # core OK
                _crypto_market(403, best_bid=0.996, best_ask=0.999),  # >0.995 dust rejected
                _crypto_market(404, best_bid=0.55, best_ask=0.50),  # crossed rejected
                _crypto_market(405, question="Will Bitcoin be above $50,000 at 2pm ET?", slug="btc-2pm-et"),  # hourly rejected
                _crypto_market(406, question="Bitcoin Up or Down 15m", slug="btc-updown-15m"),  # 15m rejected
                _crypto_market(407, neg_risk=True),  # negRisk rejected
                _crypto_market(408, end_date="2027-02-01T12:00:00Z"),  # >7d daily_above rejected
                _crypto_market(409, question="Will Dogecoin be above $1?", slug="doge-above"),  # unsupported rejected even inside BTC event
                _crypto_market(411, question="Will Bitcoin dominance be above 60%?", slug="btc-dominance-60"),  # non-price rejected
                _crypto_market(412, question="Will Bitcoin ETF inflows be over $500M?", slug="btc-etf-inflows"),  # non-price rejected
                _crypto_market(413, question="Will Bitcoin move tomorrow?", slug="btc-up-or-down-dec-30"),  # hyphenated up-or-down rejected
                _crypto_market(414, question="Will Bitcoin be above $50,000 by December 31, 2026?", slug="btc-above-50k-by-dec-31", best_bid=0.45, best_ask=0.47),  # daily_above (not barrier)
            ],
        },
        {
            "slug": "dogecoin-above-on-december-31-2026",
            "title": "Dogecoin above on Dec 31",
            "negRisk": False,
            "volume24hr": 5000.0,
            "markets": [
                _crypto_market(415, question="Will Dogecoin be above $1?", slug="doge-above-1"),
            ],
        },
        {
            "slug": "what-price-will-ethereum-hit-in-january-2027",
            "title": "What price will Ethereum hit?",
            "negRisk": False,
            "volume24hr": 20000.0,
            "markets": [
                _crypto_market(
                    410,
                    question="Will Ethereum hit $2,000 in January 2027?",
                    slug="eth-hit-2k",
                    end_date="2027-01-31T12:00:00Z",
                    best_bid=0.30,
                    best_ask=0.34,
                ),
            ],
        },
    ]
    slim_crypto = sl._slim_crypto_events_page(json.dumps(crypto_events).encode())
    cands_c, syms_c = sl.crypto_candidates_and_symbols_from_events(slim_crypto, now_s)
    assert syms_c == {"BTCUSDT", "ETHUSDT"}
    assert {c.condition_id for c in cands_c} == {
        f"0x{401:064x}",
        f"0x{402:064x}",
        f"0x{410:064x}",
        f"0x{414:064x}",
    }
    by_cid_c = {c.condition_id: c for c in cands_c}
    assert by_cid_c[f"0x{414:064x}"].kind == "daily_above"
    picked_c, _ = sl.choose_crypto(cands_c, set(), set(), {}, 3)
    # Interleaves daily_above and barrier deterministically.
    assert [c.kind for c in picked_c] == ["daily_above", "barrier", "daily_above"]

    # Ethics & tweet regex inflection checks.
    for blocked in (
        "Will X be assassinated in 2027?",
        "Assassination attempt on leader",
        "Will X be indicted before March?",
        "CEO resigns in January?",
        "CEO fired by board?",
        "CEO steps down?",
        "Airstrikes in region?",
        "Missiles launched overnight?",
        "Supreme Court rules on tariffs?",
        "Supreme Court overturns mandate?",
    ):
        assert sl.is_ethics_blocked(blocked) is True, f"expected blocked: {blocked}"
    for allowed in ("Fed decision in January?", "Next top AI model by March?"):
        assert sl.is_ethics_blocked(allowed) is False, f"unexpected blocked: {allowed}"
    assert sl.is_tweet_market("", "Elon Musk", "", "Will Elon post 200-219 times on X?") is True

    # Non-tweet NegRisk filters: reject tweets, sports, ethics, weather (tag/text & AWC-only), <2 legs.
    nr_events = [
        _negrisk_event("elon-musk-of-tweets-dec-30", [_nr_market(501, "t"), _nr_market(502, "t")], tags=[{"slug": "tweets-markets"}]),
        _negrisk_event("nba-2027-champion", [_nr_market(503, "nba"), _nr_market(504, "nba")], tags=[{"slug": "sports"}]),
        _negrisk_event("ceasefire-deal", [_nr_market(505, "cf"), _nr_market(506, "cf")], title="Peace deal", description="Military strike ceasefire terms."),
        _negrisk_event("klga-station-brackets", [_nr_market(507, "w", resolutionSource="https://aviationweather.gov/api/data/metar?ids=KLGA"), _nr_market(508, "w")], title="Station bracket outcomes"),
        _negrisk_event("nyc-rainfall-jan-2027", [_nr_market(515, "rf"), _nr_market(516, "rf")], title="NYC rainfall in January", tags=[{"slug": "weather"}]),
        _negrisk_event("far-2028-election", [_nr_market(509, "e28", endDate="2028-11-08T12:00:00Z"), _nr_market(510, "e28", endDate="2028-11-08T12:00:00Z")], end_date="2028-11-08T12:00:00Z", augmented=True, volume_24hr=999999.0),
        _negrisk_event("fed-jan-2027", [_nr_market(511, "fed-jan-2027"), _nr_market(512, "fed-jan-2027")], augmented=False, volume_24hr=1000.0),
        _negrisk_event("ai-model-jan-2027", [_nr_market(513, "ai-model-jan-2027"), _nr_market(514, "ai-model-jan-2027")], augmented=False, volume_24hr=500.0),
    ]
    slim_nr, raw_len = sl._slim_negrisk_events_page(json.dumps(nr_events).encode())
    assert raw_len == 8
    cands_nr = sl.negrisk_candidates_from_events(slim_nr)
    assert {c.event_slug for c in cands_nr} == {"fed-jan-2027", "ai-model-jan-2027", "far-2028-election"}
    # Near-term complete partition precedes far 2028 augmented event; cap=3 skips 1-leg orphan!
    picked_nr, capped_nr = sl.choose_negrisk(cands_nr, set(), set(), {}, 3, now_s)
    assert {c.event_slug for c in picked_nr} == {"fed-jan-2027"} and len(picked_nr) == 2 and capped_nr == 4
    # If 1 leg of a 2-leg event is already held in rewards_markets, event is skipped (no orphan).
    picked_no_orphan, _ = sl.choose_negrisk(cands_nr, set(), {f"0x{511:064x}"}, {}, 2, now_s)
    assert {c.event_slug for c in picked_no_orphan} == {"ai-model-jan-2027"}


def test_crypto_negrisk_lifecycle_cgroup_backoff_and_5pool_exclusivity(tmp_path, monkeypatch):
    import httpx

    seen_urls: list[str] = []

    class Resp:
        def __init__(self, payload: bytes):
            self._payload = payload

        def raise_for_status(self) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def aiter_bytes(self):
            yield self._payload

    class Client:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        def stream(self, method: str, url: str):
            seen_urls.append(url)
            return Resp(b"[]")

    monkeypatch.setattr(httpx, "AsyncClient", Client)
    scfg = sl.SlateConfig(max_markets=4, rewards_max_markets=4, weather_max_markets=4, crypto_max_markets=4, negrisk_max_markets=4)
    # Normal fetch includes exclude_tag_id=1 on NegRisk; cgroup >= 0.72 returns ([], meta) without raising.
    out_ok, meta_ok = asyncio.run(sl.gamma_negrisk_fetcher(scfg, memory_probe=lambda: (400.0, 768.0))(START))
    assert out_ok == [] and meta_ok["cgroup_backoff"] is False
    assert any("exclude_tag_id=1" in u for u in seen_urls)
    seen_urls.clear()
    out_bo, meta_bo = asyncio.run(sl.gamma_negrisk_fetcher(scfg, memory_probe=lambda: (560.0, 768.0))(START))
    assert out_bo == [] and meta_bo["cgroup_backoff"] is True and seen_urls == []

    # Full Slate lifecycle: cgroup backoff, 5-pool exclusivity, add_rewards promotion, 60s hold_expired cooldown.
    now_s = sl.parse_ts("2026-12-30T02:00:00Z")
    assert now_s is not None
    recorder = make_recorder(tmp_path)
    _feed, venue = make_venue(recorder)
    clock = SimpleNamespace(now=now_s)
    mem_state = {"used": 560.0, "limit": 768.0}

    c_ev = [{"slug": "btc-dec31", "title": "BTC above", "negRisk": False, "markets": [_crypto_market(601, clob_rewards=[])]}]
    n_ev = [_negrisk_event("fed-jan", [_nr_market(602, "fed-jan"), _nr_market(603, "fed-jan", clobRewards=None)])]

    async def cfetch(_now: float):
        return c_ev, {"pages": 1, "errors": 0, "bytes": 10}

    async def nfetch(_now: float):
        return n_ev, {"pages": 1, "errors": 0, "bytes": 10}

    slate = sl.Slate(
        venue,
        scfg,
        crypto_fetch=cfetch,
        negrisk_fetch=nfetch,
        memory_probe=lambda: (mem_state["used"], mem_state["limit"]),
        wall=lambda: clock.now,
    )
    venue.slate = slate

    async def scenario():
        await recorder.start()
        # High cgroup (>= 0.72 * 768 = 552.96) skips fetch/add without incrementing failures.
        bo_c = await slate.refresh_crypto()
        bo_n = await slate.refresh_negrisk()
        assert bo_c["cgroup_backoff"] is True and bo_c["added"] == 0
        assert bo_n["cgroup_backoff"] is True and bo_n["added"] == 0
        assert slate.failures == 0

        # Healthy cgroup admits crypto + NegRisk, exposes crypto_symbols(), enforces Rule 5.
        mem_state["used"] = 450.0
        res_c = await slate.refresh_crypto()
        res_n = await slate.refresh_negrisk()
        assert res_c["added"] == 1 and res_n["added"] == 2
        assert slate.crypto_symbols() == ["BTCUSDT"]
        assert slate.add_negrisk(sl.Candidate(f"0x{601:064x}", ("6011", "6012"), ("Yes", "No"), now_s, "negrisk", 1.0, "x")) is False
        assert slate.add_weather(sl.Candidate(f"0x{602:064x}", ("6021", "6022"), ("Yes", "No"), now_s, "weather", 1.0, "x")) is False
        assert slate.add_crypto(sl.Candidate(f"0x{602:064x}", ("6021", "6022"), ("Yes", "No"), now_s, "crypto", 1.0, "x")) is False

        # Promote NegRisk leg into rewards cleanly (no double-count).
        nr_cand = sl.negrisk_candidates_from_events(n_ev)[0]
        assert slate.add_rewards(nr_cand) is True
        assert nr_cand.condition_id not in slate.negrisk_markets
        assert nr_cand.condition_id in slate.rewards_markets

        # hold_expired on crypto gets 60s cooldown.
        cid_c = f"0x{601:064x}"
        slate.on_release(cid_c, "hold_expired")
        assert abs(slate.released[cid_c] - (clock.now + scfg.rewards_hold_expired_cooldown_seconds)) < 1e-6
        assert cid_c not in slate.crypto_markets
        await recorder.stop()

    asyncio.run(scenario())
    rp = [m for m in table_rows(recorder._root, rec.TABLE_MARKERS) if m["kind"] == "rewards_params"]
    assert len(rp) == 4  # 1 crypto + 2 negrisk + 1 promotion to rewards
    details = [json.loads(m["detail"]) for m in rp]
    by_pool = {(m["condition_id"], d.get("pool")): d for m, d in zip(rp, details)}
    assert by_pool[(f"0x{601:064x}", "crypto")]["daily_rate_usd"] == 0.0
    assert by_pool[(f"0x{603:064x}", "negrisk")]["daily_rate_usd"] is None

