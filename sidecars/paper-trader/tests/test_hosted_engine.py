# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Hosted paper engine on real data (task.1791071147).

Every test replays the same recorded real market-WebSocket tape: NFL Bears vs
Bills, 2026-12-20 01:37–01:40 UTC, 150 s, both tokens (32 book snapshots,
3,716 price changes, 56 prints), captured from the public Polymarket feed.
Engines run `queue_position=True`, the hosted default.

Scenario (read off the tape, asserted below): at +90 s the Bills token's best
bid is 0.43. At +104.54 s a Bears BUYER print at 0.57 lands; its mint-match
mirror is a Bills SELLER print at 0.43, which fills a Bills BUY resting at
0.43 from +90 s. That one real print carries the cancel and placement-time
tests.

The opt-in live test needs the network: `PAPER_LIVE_TEST=1 pytest -k live`.
"""

from __future__ import annotations

import asyncio
import os
import time

import pytest
from nautilus_trader.common.component import is_backtest_force_stop, set_backtest_force_stop

import paper_engine as pe
from tape_feed import TapeFeed

BOOT = "0123456789ab"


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


@pytest.fixture
def tape():
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    venue = pe.Venue(feed, source, boot_id=BOOT, queue_position=True)
    feed.attach(venue)
    market = asyncio.run(venue.market(feed.market_record["condition_id"], Budget()))
    feed.subscribe(list(market.iids))
    venue.subscribed.add(market.condition_id)
    feed.play_until(feed.first_ns("book") + 1)
    assert all(feed.book_ready(i) for i in market.iids)
    return feed, venue, market


def place(venue, market, account, k, price, *, shares=10.0, post_only=True, cid="c"):
    venue.prepare(account, market)
    return account.place(
        instrument=venue.feed.instrument(market.iids[k]),
        side="BUY",
        size_usdc=round(shares * price, 6),
        limit_price=price,
        post_only=post_only,
        client_order_id=cid,
        market_id=f"prediction-market:polymarket:{market.condition_id}",
        token_id=market.token_ids[k],
        outcome=str(k),
        now_iso="2026-12-20T01:39:00Z",
    )


def print_burst(feed, market) -> list[int]:
    """Receipt times of the four Bears BUYER prints at 0.57 at +104.54 s
    (31, 1000, 400 and 10 shares). Their mirrors are Bills SELLER prints at
    0.43; with queue position on, the first three use up the queue ahead of
    a Bills BUY placed at +90 s and the fourth fills it."""
    start = feed.first_ns("last_trade_price", after_ns=at(feed, 100), token=market.token_ids[0])
    burst = []
    for ts, raw in feed.frames:
        if start <= ts <= start + 100_000_000 and '"last_trade_price"' in raw and market.token_ids[0] in raw:
            burst.append(ts)
    return burst


def mirrored_print_ns(feed, market) -> int:
    return print_burst(feed, market)[0]


def test_cancel_before_print_never_fills(tape):
    """bug.5176 class: a cancel applies at receipt, after every earlier event,
    so a print that arrives after it cannot fill the order. The same order
    without the cancel does fill on that print (control)."""
    feed, venue, market = tape
    burst = print_burst(feed, market)
    assert len(burst) == 4
    feed.play_until(at(feed, 90))
    assert feed.book(market.iids[1]).best_bid_price().as_double() == 0.43
    keep = venue.get_or_create("keep", 1000.0)
    drop = venue.get_or_create("drop", 1000.0)
    kept = place(venue, market, keep, 1, 0.43)
    dropped = place(venue, market, drop, 1, 0.43)
    assert kept.cogni_status == dropped.cogni_status == "open"

    feed.play_until(burst[0] - 1)
    assert kept.filled_shares == 0 and dropped.filled_shares == 0
    assert drop.cancel(dropped) is True
    feed.play_until(burst[-1] + 10_000_000)

    assert kept.fill_ts[0] == burst[-1]  # filled by the mirrored real print
    assert kept.liquidity[0] == "MAKER"
    assert kept.filled_shares == pytest.approx(10.0)
    assert kept.cogni_status == "filled"
    feed.play_until(feed.frames[-1][0])
    assert dropped.cogni_status == "canceled"
    assert dropped.filled_shares == 0 and dropped.fill_ts == []
    assert drop.cancel(dropped) is False


def test_print_before_acceptance_never_fills(tape):
    """bug.5182 class: an order accepted after a print never fills from it,
    even when the print crossed its price; only later events can fill it."""
    feed, venue, market = tape
    print_ns = print_burst(feed, market)[-1]
    feed.play_until(print_ns)
    late = venue.get_or_create("after-print", 1000.0)
    order = place(venue, market, late, 1, 0.43)
    assert order.cogni_status == "open"
    assert order.filled_shares == 0
    feed.play_until(feed.frames[-1][0])
    assert all(ts > print_ns for ts in order.fill_ts)


def test_late_engine_refuses_post_only_at_live_best_ask(tape):
    """ENGINE_STARTS_FROM_SNAPSHOT: an account created 60 s after the stream
    started loads the shared book first, so a post-only BUY at the live best
    ask is refused as a taker and one at the best bid rests (both tokens)."""
    feed, venue, market = tape
    feed.play_until(at(feed, 60))
    late = venue.get_or_create("late", 1000.0)
    for k, iid in enumerate(market.iids):
        book = feed.book(iid)
        ask, bid = book.best_ask_price().as_double(), book.best_bid_price().as_double()
        with pytest.raises(pe.VenueError) as refused:
            place(venue, market, late, k, ask, cid=f"ask{k}")
        assert refused.value.status == 422
        assert "TAKER" in (refused.value.reason or "")
        assert place(venue, market, late, k, bid, cid=f"bid{k}").cogni_status == "open"


def test_late_token_on_running_engine_is_seeded(tape):
    """A token new to an already-running engine starts from the shared book."""
    feed, venue, market = tape
    early = venue.get_or_create("early", 1000.0)
    early.ensure_token(feed, market.iids[0])
    feed.play_until(at(feed, 70))
    ask = feed.book(market.iids[1]).best_ask_price().as_double()
    with pytest.raises(pe.VenueError):
        place(venue, market, early, 1, ask)


def test_engine_fault_is_isolated_to_its_account(tape):
    """ACCOUNT_FAULT_ISOLATED: one engine sets the process-global FORCE_STOP
    and raises; only its account turns unavailable. The other account keeps
    every later event and fills on the same real print."""
    feed, venue, market = tape
    burst = print_burst(feed, market)
    feed.play_until(at(feed, 90))
    bad = venue.get_or_create("bad", 1000.0)
    good = venue.get_or_create("good", 1000.0)
    place(venue, market, bad, 1, 0.43)
    order = place(venue, market, good, 1, 0.43)

    class Faulting:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def run(self, **_kw):
            set_backtest_force_stop(True)
            raise RuntimeError("injected engine fault")

    bad.engine = Faulting(bad.engine)
    feed.play_until(burst[-1] + 10_000_000)

    assert bad.faulted is not None
    assert not is_backtest_force_stop()
    assert order.filled_shares == pytest.approx(10.0)
    with pytest.raises(pe.VenueError) as unavailable:
        venue.get_or_create("bad", 1000.0)
    assert unavailable.value.status == 503
    fresh = venue.get_or_create("fresh", 1000.0)
    assert place(venue, market, fresh, 1, feed.book(market.iids[1]).best_bid_price().as_double()).cogni_status == "open"


def test_no_book_no_admission():
    """NO_FILL_WITHOUT_SNAPSHOT: before the token's book arrives, admission
    waits within its deadline, then refuses."""
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    venue = pe.Venue(feed, source, boot_id=BOOT, queue_position=True)
    feed.attach(venue)

    async def attempt():
        market = await venue.market(feed.market_record["condition_id"], Budget())
        return market, await venue.wait_ready(market, Budget(0.3))

    market, ready = asyncio.run(attempt())
    assert ready is False
    account = venue.get_or_create("early-bird", 1000.0)
    with pytest.raises(pe.VenueError) as refused:
        venue.prepare(account, market)
    assert refused.value.status == 422


def book_wait_events(caplog):
    return [r for r in caplog.records if getattr(r, "event", None) == pe.EVENT_BOOK_WAIT]


def test_book_wait_logs_subscribe_to_first_book_latency(caplog):
    """bug.5320: an admission that subscribes a market and waits for its first
    book logs how long the wait took; a book that arrives mid-wait is ready."""
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    venue = pe.Venue(feed, source, boot_id=BOOT, queue_position=True)
    feed.attach(venue)

    async def attempt():
        market = await venue.market(feed.market_record["condition_id"], Budget())
        arrive = asyncio.get_running_loop().call_later(0.2, feed.play_until, feed.first_ns("book") + 1)
        try:
            return market, await venue.wait_ready(market, Budget(5))
        finally:
            arrive.cancel()

    with caplog.at_level("INFO", logger="poly-paper-sidecar"):
        market, ready = asyncio.run(attempt())
    assert ready is True
    (line,) = book_wait_events(caplog)
    assert line.levelname == "INFO"
    assert line.condition_id == market.condition_id
    assert line.fresh_subscribe is True and line.ready is True
    assert 150 <= line.waited_ms < 4000
    assert line.tokens_ready == 2
    assert line.feed_pending == 0 and line.feed_subscribed == 2


def test_book_wait_logs_how_far_a_missed_deadline_got(caplog):
    """bug.5320: a wait that ends at its deadline logs a warning with the
    elapsed time and how many of the two tokens had a book."""
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    venue = pe.Venue(feed, source, boot_id=BOOT, queue_position=True)
    feed.attach(venue)

    async def attempt():
        market = await venue.market(feed.market_record["condition_id"], Budget())
        return market, await venue.wait_ready(market, Budget(0.3))

    with caplog.at_level("INFO", logger="poly-paper-sidecar"):
        market, ready = asyncio.run(attempt())
    assert ready is False
    (line,) = book_wait_events(caplog)
    assert line.levelname == "WARNING"
    assert line.fresh_subscribe is True and line.ready is False
    assert 200 <= line.waited_ms < 1500
    assert line.tokens_ready == 0


def test_book_already_there_logs_no_wait(tape, caplog):
    """A held market whose books already arrived admits without a log line."""
    feed, venue, market = tape

    async def attempt():
        return await venue.wait_ready(market, Budget())

    with caplog.at_level("INFO", logger="poly-paper-sidecar"):
        assert asyncio.run(attempt()) is True
    assert book_wait_events(caplog) == []


def test_feed_gap_reads_unknown_and_reseeds(tape):
    """UNKNOWN_NOT_ZERO: an order resting across a gap reads unknown; the
    token refuses admission until a fresh raw book, then engines reseed."""
    feed, venue, market = tape
    feed.play_until(at(feed, 20))
    account = venue.get_or_create("gap", 1000.0)
    bid = feed.book(market.iids[0]).best_bid_price().as_double()
    order = place(venue, market, account, 0, bid)
    before = account.epochs[market.iids[0]]
    feed.gap()
    assert order.gap_unknown is True
    with pytest.raises(pe.VenueError):
        venue.prepare(account, market)
    feed.play_until(feed.first_ns("book", after_ns=feed.now_ns(), token=market.token_ids[0]))
    feed.play_until(feed.first_ns("book", after_ns=feed.now_ns(), token=market.token_ids[1]))
    venue.prepare(account, market)
    assert account.epochs[market.iids[0]] > before


def test_complement_mirror_is_one_minus_p_opposite_aggressor(tape):
    feed, venue, market = tape
    trade = None
    feed.play_until(mirrored_print_ns(feed, market))
    trade = feed.trades[-1]
    mirror = venue._mirror(trade)
    assert mirror.instrument_id == market.iids[1]
    assert mirror.price.as_double() == pytest.approx(1 - trade.price.as_double())
    assert mirror.size == trade.size
    assert mirror.aggressor_side.name == "SELLER" and trade.aggressor_side.name == "BUYER"
    assert mirror.ts_init == trade.ts_init


# ─── Taker fill-or-kill (task.1791071183) ───────────────────────────────────
# At +60 s the Bills token's asks are 0.45 (122,789 shares), 0.46 (75,164),
# 0.47 ... (real tape). The market's real Gamma feeSchedule is rate 0.05, so
# NautilusTrader's PolymarketFeeModel charges a taker qty * 0.05 * p * (1 - p).


def fok(venue, market, account, k, cap, shares):
    venue.prepare(account, market)
    return account.place(
        instrument=venue.feed.instrument(market.iids[k]),
        side="BUY",
        size_usdc=round(shares * cap, 6),
        limit_price=cap,
        post_only=False,
        client_order_id="take",
        market_id=f"prediction-market:polymarket:{market.condition_id}",
        token_id=market.token_ids[k],
        outcome=str(k),
        now_iso="2026-12-20T01:38:48Z",
        fill_or_kill=True,
    )


def test_fok_fills_whole_at_or_under_cap_with_taker_fee(tape):
    feed, venue, market = tape
    feed.play_until(at(feed, 60))
    book = feed.book(market.iids[1])
    assert book.best_ask_price().as_double() == 0.45
    account = venue.get_or_create("taker", 1000.0)
    po = fok(venue, market, account, 1, 0.46, 10.0)
    assert po.cogni_status == "filled"
    assert po.filled_shares == pytest.approx(10.0)
    assert po.avg_px == pytest.approx(0.45) and po.avg_px <= 0.46
    assert po.liquidity == ["TAKER"]
    assert po.fees_paid == pytest.approx(10 * 0.05 * 0.45 * 0.55, abs=1e-5)
    assert account.balance()["cash"] == pytest.approx(1000.0 - 4.5 - po.fees_paid)
    assert account.open_orders() == []


def test_fok_short_at_cap_is_killed_whole(tape):
    """Not enough shares at or under the cap: NautilusTrader cancels the FOK
    with nothing filled. One tick higher, the same size fills across two
    levels and its average stays under the cap."""
    feed, venue, market = tape
    feed.play_until(at(feed, 60))
    top = feed.book(market.iids[1]).asks()[0].size()
    account = venue.get_or_create("whale", 500_000.0)
    killed = fok(venue, market, account, 1, 0.45, top + 50)
    assert killed.cogni_status == "canceled" and killed.filled_shares == 0
    assert account.balance()["cash"] == pytest.approx(500_000.0)
    swept = fok(venue, market, account, 1, 0.46, top + 50)
    assert swept.cogni_status == "filled"
    assert swept.filled_shares == pytest.approx(top + 50, abs=1e-6)
    assert 0.45 < swept.avg_px <= 0.46
    assert swept.liquidity == ["TAKER", "TAKER"]


def test_fok_cap_below_ask_never_fills_or_rests(tape):
    feed, venue, market = tape
    feed.play_until(at(feed, 60))
    account = venue.get_or_create("cheap", 1000.0)
    po = fok(venue, market, account, 1, 0.44, 10.0)
    assert po.cogni_status == "canceled" and po.filled_shares == 0
    assert account.open_orders() == []
    feed.play_until(at(feed, 150))
    assert po.filled_shares == 0


@pytest.mark.skipif(os.environ.get("PAPER_LIVE_TEST") != "1", reason="opt-in live network test")
def test_live_late_engine_refuses_post_only_at_best_ask():
    """Done when bullet 2, live: NautilusTrader's Polymarket data client on the
    public WebSocket; an engine created 20 s after subscribe refuses a
    post-only BUY at the live best ask and rests one at the best bid.
    Set PAPER_LIVE_CONDITION to pick a market; otherwise the busiest live
    Gamma sports event's main market is used. Paper only: no exec client."""
    import httpx
    from live_feed import LiveFeed
    from server import clob_market_source

    condition = os.environ.get("PAPER_LIVE_CONDITION")
    if not condition:
        events = httpx.get(
            "https://gamma-api.polymarket.com/events",
            params={"active": "true", "closed": "false", "order": "volume24hr", "ascending": "false", "limit": 20, "tag_slug": "sports"},
            timeout=20,
        ).json()
        live = [e for e in events if e.get("live")]
        if not live:
            pytest.skip("no live sports event")
        slug = live[0]["slug"]
        markets = httpx.get("https://gamma-api.polymarket.com/markets", params={"slug": slug}, timeout=20).json()
        condition = markets[0]["conditionId"]

    async def scenario():
        feed = LiveFeed()
        venue = pe.Venue(feed, clob_market_source, boot_id=BOOT, queue_position=True)
        feed.attach(venue)
        await feed.start()
        try:
            for _ in range(100):
                if feed.health()["running"]:
                    break
                await asyncio.sleep(0.1)
            market = await venue.market(condition, Budget(10))
            assert await venue.wait_ready(market, Budget(20))
            await asyncio.sleep(20)
            await venue.settle(Budget())
            late = venue.get_or_create("live-late", 1000.0)
            results = []
            for k, iid in enumerate(market.iids):
                book = feed.book(iid)
                ask, bid = book.best_ask_price(), book.best_bid_price()
                if ask is None or bid is None:
                    continue
                try:
                    place(venue, market, late, k, ask.as_double(), cid=f"ask{k}")
                    results.append(("ask", "accepted"))
                except pe.VenueError as exc:
                    results.append(("ask", exc.status))
                results.append(("bid", place(venue, market, late, k, bid.as_double(), cid=f"bid{k}").cogni_status))
            return results
        finally:
            await feed.stop()

    results = asyncio.run(scenario())
    assert results, "no two-sided book on the live market"
    assert all(r == ("ask", 422) for r in results if r[0] == "ask")
    assert all(r == ("bid", "open") for r in results if r[0] == "bid")


# ─── Slice 2a parsers, rebate stripping, mirror parity (bug.5351) ───────────


def test_parse_latency_ms_and_maker_rebate_enabled_strict():
    assert pe.parse_latency_ms({}, "PAPER_PLACE_LATENCY_MS", default=0) == 0
    assert pe.parse_latency_ms({"PAPER_PLACE_LATENCY_MS": " 170 "}, "PAPER_PLACE_LATENCY_MS") == 170
    assert pe.parse_latency_ms({"PAPER_PLACE_LATENCY_MS": "5000"}, "PAPER_PLACE_LATENCY_MS") == 5000
    for bad in ("-1", "17.5", "5001", "true", "abc", "²"):
        with pytest.raises(ValueError, match="PAPER_PLACE_LATENCY_MS"):
            pe.parse_latency_ms({"PAPER_PLACE_LATENCY_MS": bad}, "PAPER_PLACE_LATENCY_MS")
    assert pe.parse_maker_rebate_enabled({}) is False
    assert pe.parse_maker_rebate_enabled({"PAPER_MAKER_REBATE_ENABLED": "true"}) is True
    assert pe.parse_maker_rebate_enabled({"PAPER_MAKER_REBATE_ENABLED": "0"}) is False
    with pytest.raises(ValueError, match="PAPER_MAKER_REBATE_ENABLED"):
        pe.parse_maker_rebate_enabled({"PAPER_MAKER_REBATE_ENABLED": "maybe"})


def test_maker_rebate_toggle_controls_nt_fee_model_and_keeps_taker_fee(monkeypatch: pytest.MonkeyPatch):
    def make_source(feed):
        async def _src(_cid, _deadline):
            return feed.market_record

        return _src

    feed_off = TapeFeed()
    venue_off = pe.Venue(
        feed_off,
        make_source(feed_off),
        boot_id=BOOT,
        queue_position=True,
        maker_rebate_enabled=False,
    )
    feed_off.attach(venue_off)
    market_off = asyncio.run(venue_off.market(feed_off.market_record["condition_id"], Budget()))
    feed_off.subscribe(feed_off.iids)
    feed_off.play_until(at(feed_off, 90))
    raw_inst = feed_off.instrument(market_off.iids[1])
    assert raw_inst.info["feeSchedule"]["rebateRate"] == pytest.approx(0.15)
    acct_off = venue_off.get_or_create("maker-off", 1000.0)
    po_off = place(venue_off, market_off, acct_off, 1, 0.43, cid="m-off")
    # Zero metadata mutation on either feed or engine instrument (RECORD_RAW_ONLY).
    assert feed_off.instrument(market_off.iids[1]).info["feeSchedule"]["rebateRate"] == pytest.approx(0.15)
    assert acct_off.engine.cache.instrument(market_off.iids[1]).info["feeSchedule"]["rebateRate"] == pytest.approx(0.15)
    # Repeated prepare() must not trigger redundant account.run([instrument]) updates.
    calls = 0
    orig_run = acct_off.run

    def counting_run(data):
        nonlocal calls
        calls += 1
        return orig_run(data)

    monkeypatch.setattr(acct_off, "run", counting_run)
    venue_off.prepare(acct_off, market_off)
    assert calls == 0

    feed_off.play_until(at(feed_off, 105))
    assert po_off.cogni_status == "filled"
    assert po_off.maker_rebate == 0.0
    assert po_off.fees_paid == 0.0
    assert acct_off.balance()["cash"] == pytest.approx(1000.0 - 4.3)

    # Taker FOK fee stays intact on the same venue config.
    feed_tk = TapeFeed()
    venue_tk = pe.Venue(feed_tk, make_source(feed_tk), boot_id=BOOT, queue_position=True, maker_rebate_enabled=False)
    feed_tk.attach(venue_tk)
    market_tk = asyncio.run(venue_tk.market(feed_tk.market_record["condition_id"], Budget()))
    feed_tk.subscribe(feed_tk.iids)
    feed_tk.play_until(at(feed_tk, 60))
    taker_acct = venue_tk.get_or_create("taker-off", 1000.0)
    taker_po = fok(venue_tk, market_tk, taker_acct, 1, 0.46, 10.0)
    assert taker_po.cogni_status == "filled"
    assert taker_po.fees_paid == pytest.approx(10 * 0.05 * 0.45 * 0.55, abs=1e-5)
    assert taker_po.maker_rebate == 0.0

    # Opt-in maker_rebate_enabled=True reproduces NT 1.231.0's default rebate credit.
    feed_on = TapeFeed()
    venue_on = pe.Venue(feed_on, make_source(feed_on), boot_id=BOOT, queue_position=True, maker_rebate_enabled=True)
    feed_on.attach(venue_on)
    market_on = asyncio.run(venue_on.market(feed_on.market_record["condition_id"], Budget()))
    feed_on.subscribe(feed_on.iids)
    feed_on.play_until(at(feed_on, 90))
    acct_on = venue_on.get_or_create("maker-on", 1000.0)
    po_on = place(venue_on, market_on, acct_on, 1, 0.43, cid="m-on")
    feed_on.play_until(at(feed_on, 105))
    assert po_on.cogni_status == "filled"
    assert po_on.maker_rebate == pytest.approx(0.03064, abs=1e-5)
    assert acct_on.balance()["cash"] == pytest.approx(1000.0 - 4.3 + po_on.maker_rebate)


def test_nfl_fixture_has_zero_same_ts_multi_asset_prints_mirror_parity():
    import gzip
    import json
    from pathlib import Path

    path = Path(__file__).resolve().parent / "fixtures" / "nfl-chi-buf-2026-12-20.market-ws.json.gz"
    data = json.loads(gzip.decompress(path.read_bytes()).decode("utf-8"))
    by_receipt: dict[int, set[str]] = {}
    by_exchange: dict[str, set[str]] = {}
    total = 0
    for ts, raw in data["frames"]:
        msg = json.loads(raw) if isinstance(raw, str) else raw
        msgs = msg if isinstance(msg, list) else [msg]
        for m in msgs:
            if not isinstance(m, dict) or m.get("event_type") != "last_trade_price":
                continue
            total += 1
            asset = str(m.get("asset_id") or "")
            by_receipt.setdefault(int(ts), set()).add(asset)
            if m.get("timestamp") is not None:
                by_exchange.setdefault(str(m["timestamp"]), set()).add(asset)
    assert total == 56
    assert sum(1 for s in by_receipt.values() if len(s) > 1) == 0
    assert sum(1 for s in by_exchange.values() if len(s) > 1) == 0


def test_reconcile_position_nets_with_current_boot_buy_and_pads_low_cash():
    feed = TapeFeed()

    async def source(condition_id, deadline):
        return feed.market_record

    recorded_fills: list[tuple] = []

    class RecordingStub:
        enabled = True
        reason = None

        def attach(self, **_kw):
            pass

        def touch(self, *_a, **_kw):
            return True

        def record_instruments(self, *_a, **_kw):
            pass

        def holds(self, *_a, **_kw):
            return False

        def deltas(self, *_a, **_kw):
            pass

        def instrument(self, *_a, **_kw):
            pass

        def trade(self, *_a, **_kw):
            pass

        def marker(self, *_a, **_kw):
            pass

        def fill(self, *args, **kwargs):
            recorded_fills.append((args, kwargs))

        def status(self):
            return {"enabled": True}

    venue = pe.Venue(feed, source, boot_id=BOOT, queue_position=True, recorder=RecordingStub())
    feed.attach(venue)
    market = asyncio.run(venue.market(feed.market_record["condition_id"], Budget()))
    feed.subscribe(list(market.iids))
    venue.subscribed.add(market.condition_id)
    feed.play_until(at(feed, 90))

    # Current-boot 5-share BUY + prior-boot 10-share reconcile must net to 15 shares on token 1.
    acct = venue.get_or_create("net-acct", 1000.0)
    buy_po = place(venue, market, acct, 1, 0.43, shares=5.0, cid="cur-buy")
    feed.play_until(at(feed, 105))
    assert buy_po.cogni_status == "filled"
    fills_before = len(recorded_fills)

    reconciled, open_shares = acct.reconcile_position(
        instrument=feed.instrument(market.iids[1]),
        shares=10.0,
        avg_price=0.40,
        ts_ns=feed.now_ns(),
        condition_id=market.condition_id,
        token_id=market.token_ids[1],
    )
    assert reconciled is True
    assert open_shares == pytest.approx(15.0)
    assert len(recorded_fills) == fills_before
    assert list(acct.orders.keys()) == [buy_po.order_id]
    assert [h["order_id"] for h in acct.history(50)] == [buy_po.order_id]

    # A 15-share post-only SELL at the ask must now be accepted cleanly under NETTING.
    ask = feed.book(market.iids[1]).best_ask_price().as_double()
    sell_po = acct.place(
        instrument=feed.instrument(market.iids[1]),
        side="SELL",
        size_usdc=round(15.0 * ask, 6),
        limit_price=ask,
        post_only=True,
        client_order_id="net-sell-15",
        market_id=f"prediction-market:polymarket:{market.condition_id}",
        token_id=market.token_ids[1],
        outcome="1",
        now_iso="2026-12-20T01:39:30Z",
    )
    assert sell_po.cogni_status == "open"

    # Low free cash deficit guard: $10 seed reconciling 50 shares @ $0.50 ($25 notional) never faults.
    low = venue.get_or_create("low-cash", 10.0)
    venue.prepare(low, market)
    ok, low_shares = low.reconcile_position(
        instrument=feed.instrument(market.iids[0]),
        shares=50.0,
        avg_price=0.50,
        ts_ns=feed.now_ns(),
        condition_id=market.condition_id,
        token_id=market.token_ids[0],
    )
    assert ok is True
    assert low.faulted is None
    assert low_shares == pytest.approx(50.0)
    assert low.balance()["cash"] >= 0.0

    # Dust-rounding below instrument step marks flat and never passes 0 to OrderFilled.
    dust = venue.get_or_create("dust-acct", 100.0)
    venue.prepare(dust, market)
    dust_ok, dust_shares = dust.reconcile_position(
        instrument=feed.instrument(market.iids[0]),
        shares=1e-9,
        avg_price=0.50,
        ts_ns=feed.now_ns(),
        condition_id=market.condition_id,
        token_id=market.token_ids[0],
    )
    assert dust_ok is False
    assert dust_shares == 0.0
    assert dust.is_reconciled(market.iids[0]) is True
    assert dust.faulted is None
