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

