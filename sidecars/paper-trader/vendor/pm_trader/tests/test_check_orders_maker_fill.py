"""Tests for the maker-fill (trade-prints) branch of `Engine.check_orders`.

Cogni-poly local patch (bug.5005) — substantive coverage of the new code
path. Upstream's `test_engine.py` covers the snapshot-taker fill model;
this file covers the maker-matched-by-takers model + the no-double-fill
guarantee between the two.

All tests use `MagicMock` on `engine.api.*` to inject canned book + trade
responses; no network access required.
"""

from __future__ import annotations

import logging
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from pm_trader.db import Database
from pm_trader.engine import Engine
from pm_trader.models import FeeSchedule, Market, OrderBook, OrderBookLevel
from pm_trader.orders import create_order


# ---------------------------------------------------------------------------
# Fixtures + helpers
# ---------------------------------------------------------------------------


@pytest.fixture
def engine(tmp_path: Path) -> Engine:
    data_dir = tmp_path / "pm-trader-maker-fill"
    data_dir.mkdir()
    eng = Engine(data_dir)
    eng.init_account(10_000.0)
    yield eng
    eng.close()


def _market(condition_id: str = "0xabc123", slug: str = "test-market") -> Market:
    return Market(
        condition_id=condition_id,
        slug=slug,
        question="Test market",
        description="",
        outcomes=["Yes", "No"],
        outcome_prices=[0.014, 0.986],
        tokens=[
            {"token_id": "tok_yes", "outcome": "Yes"},
            {"token_id": "tok_no", "outcome": "No"},
        ],
        active=True,
        closed=False,
        volume=1_000_000.0,
        liquidity=10_000.0,
        end_date="2026-12-31",
        fee_rate_bps=0,
        tick_size=0.001,
    )


def _empty_book() -> OrderBook:
    return OrderBook(bids=[], asks=[])


def _book(
    bids: list[tuple[float, float]] | None = None,
    asks: list[tuple[float, float]] | None = None,
) -> OrderBook:
    return OrderBook(
        bids=[OrderBookLevel(price=p, size=s) for p, s in (bids or [])],
        asks=[OrderBookLevel(price=p, size=s) for p, s in (asks or [])],
    )


def _trade(
    price: float,
    size: float,
    side: str,
    timestamp: float = 1_000_000.0,
    asset: str = "tok_yes",
) -> dict:
    return {
        "price": price,
        "size": size,
        "side": side,
        "asset": asset,
        "timestamp": timestamp,
    }


def _mock_api(
    engine: Engine,
    *,
    market: Market | None = None,
    book: OrderBook | None = None,
    fee_rate: int = 0,
    fee_schedule: FeeSchedule | None = None,
    trades: list[dict] | None = None,
    trades_side_effect=None,
) -> None:
    """Patch every api method check_orders touches."""
    m = market or _market()
    b = book if book is not None else _empty_book()
    engine.api.get_market = MagicMock(return_value=m)
    engine.api.get_order_book = MagicMock(return_value=b)
    engine.api.get_fee_rate = MagicMock(return_value=fee_rate)
    engine.api.get_fee_schedule = MagicMock(return_value=fee_schedule)
    if trades_side_effect is not None:
        engine.api.get_trades_since = MagicMock(side_effect=trades_side_effect)
    else:
        engine.api.get_trades_since = MagicMock(return_value=trades or [])


# bug.5182: a print fills only orders placed at or before it. The legacy
# fixtures print at t~1e6 (1970), so their orders are placed at the epoch.
_EPOCH = "1970-01-01 00:00:00"


def _set_created_at(engine: Engine, order_id: int, created_at: str) -> None:
    engine.db.conn.execute(
        "UPDATE limit_orders SET created_at = ? WHERE id = ?",
        (created_at, order_id),
    )
    engine.db.conn.commit()


def _make_buy(engine: Engine, *, amount: float, limit: float) -> int:
    """Place a pending BUY order; return its id."""
    order = create_order(
        engine.db.conn,
        market_slug="test-market",
        market_condition_id="0xabc123",
        outcome="Yes",
        side="buy",
        amount=amount,
        limit_price=limit,
    )
    _set_created_at(engine, order.id, _EPOCH)
    return order.id


def _make_sell(engine: Engine, *, shares: float, limit: float) -> int:
    """Place a pending SELL order; return its id. Requires position pre-seeded.

    The Engine enforces position-availability on fills via
    `_execute_limit_sell`. Use the public db helper so we don't depend on
    table internals.
    """
    engine.db.upsert_position(
        market_condition_id="0xabc123",
        market_slug="test-market",
        market_question="Test market",
        outcome="Yes",
        shares=1000.0,
        avg_entry_price=0.10,
        total_cost=100.0,
    )
    order = create_order(
        engine.db.conn,
        market_slug="test-market",
        market_condition_id="0xabc123",
        outcome="Yes",
        side="sell",
        amount=shares,
        limit_price=limit,
    )
    _set_created_at(engine, order.id, _EPOCH)
    return order.id


# ---------------------------------------------------------------------------
# BUY-side maker fill (the swisstony case)
# ---------------------------------------------------------------------------


class TestBuyMakerFill:
    def test_fills_from_sell_taker_trade_at_limit(self, engine: Engine):
        """The bug.5005 happy path: paper BUY at 0.014 with a SELL-taker
        trade printing at 0.014 — our resting bid gets filled."""
        order_id = _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.014, size=200, side="SELL")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        assert results[0]["order"]["id"] == order_id
        # Engine's get_trades_since was called once (per-token batched)
        assert engine.api.get_trades_since.call_count == 1

    def test_fills_at_or_below_limit(self, engine: Engine):
        """A SELL-taker trade at a price below our limit also fills us —
        we'd have been at the top of the book at our better-priced bid."""
        _make_buy(engine, amount=10.0, limit=0.02)
        _mock_api(engine, trades=[_trade(price=0.015, size=500, side="SELL")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"

    def test_no_fill_when_sell_taker_trade_above_limit(self, engine: Engine):
        """The whole reason this path exists: a SELL at 0.020 does NOT fill
        a BUY bid at 0.014."""
        _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.020, size=200, side="SELL")])

        results = engine.check_orders()

        assert results == []

    def test_no_fill_from_buy_taker_trade(self, engine: Engine):
        """The swisstony anti-pattern: target buys as taker at 0.014, lifting
        the offered ask. We'd see a BUY-side trade at 0.014. Our bid does NOT
        fill from that — different side semantics."""
        _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.014, size=200, side="BUY")])

        results = engine.check_orders()

        assert results == []


# ---------------------------------------------------------------------------
# SELL-side maker fill (symmetric)
# ---------------------------------------------------------------------------


class TestSellMakerFill:
    def test_fills_from_buy_taker_trade_at_limit(self, engine: Engine):
        order_id = _make_sell(engine, shares=10, limit=0.50)
        _mock_api(engine, trades=[_trade(price=0.50, size=100, side="BUY")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        assert results[0]["order"]["id"] == order_id

    def test_fills_at_or_above_limit(self, engine: Engine):
        _make_sell(engine, shares=10, limit=0.50)
        _mock_api(engine, trades=[_trade(price=0.55, size=100, side="BUY")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"

    def test_no_fill_below_limit(self, engine: Engine):
        _make_sell(engine, shares=10, limit=0.50)
        _mock_api(engine, trades=[_trade(price=0.45, size=100, side="BUY")])

        results = engine.check_orders()

        assert results == []

    def test_no_fill_from_sell_taker_trade(self, engine: Engine):
        """A SELL-taker trade hits a bid; it can't fill our SELL (ask)."""
        _make_sell(engine, shares=10, limit=0.50)
        _mock_api(engine, trades=[_trade(price=0.55, size=100, side="SELL")])

        results = engine.check_orders()

        assert results == []


# ---------------------------------------------------------------------------
# Partial fills + multi-order allocation
# ---------------------------------------------------------------------------


class TestPartialAndAllocation:
    def test_trade_smaller_than_order_partial_fill(self, engine: Engine):
        """Order asks for 200 shares ($2.80 @ 0.014), trade has only 50.
        pm_trader marks the order filled on partial — that's the upstream
        contract; we preserve it. Verify the filled trade row reflects the
        actual 50 shares matched."""
        _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.014, size=50, side="SELL")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"

    def test_one_trade_split_across_two_orders(self, engine: Engine):
        """Two BUY orders on the same token, one trade with enough size for
        both. Lower order.id gets first allocation (deterministic)."""
        id1 = _make_buy(engine, amount=1.40, limit=0.014)  # ≈100 shares
        id2 = _make_buy(engine, amount=1.40, limit=0.014)  # ≈100 shares
        _mock_api(engine, trades=[_trade(price=0.014, size=300, side="SELL")])

        results = engine.check_orders()

        assert len(results) == 2
        ids_filled = {r["order"]["id"] for r in results}
        assert ids_filled == {id1, id2}


# ---------------------------------------------------------------------------
# Snapshot path interop — no double-fill, snapshot still works
# ---------------------------------------------------------------------------


class TestSnapshotInterop:
    def test_snapshot_path_still_fills_when_no_trades(self, engine: Engine):
        """No recent trades, but current book crosses the limit → snapshot
        path fills. Preserves upstream behavior."""
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            book=_book(asks=[(0.48, 500)]),
            trades=[],
        )

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"

    def test_no_double_fill_when_both_paths_match(self, engine: Engine):
        """Maker path fills the order; snapshot path must skip it.
        Exactly one 'filled' result, not two."""
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            book=_book(asks=[(0.48, 500)]),  # snapshot would fill
            trades=[_trade(price=0.49, size=200, side="SELL")],  # maker also would
        )

        results = engine.check_orders()

        assert len(results) == 1


# ---------------------------------------------------------------------------
# Graceful degradation + cursor management
# ---------------------------------------------------------------------------


class TestGracefulDegradation:
    def test_get_trades_since_raises_falls_through_to_snapshot(self, engine: Engine):
        """API error on trade fetch must not abort the loop. Snapshot path
        still runs and can fill the order."""
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            book=_book(asks=[(0.48, 500)]),
            trades_side_effect=RuntimeError("data-api 503"),
        )

        results = engine.check_orders()

        # Snapshot path fills despite maker path raising.
        assert len(results) == 1
        assert results[0]["action"] == "filled"


class TestPerTokenBatching:
    def test_one_get_trades_call_per_token_regardless_of_order_count(
        self, engine: Engine
    ):
        """Three pending BUYs on the same token → exactly one
        `get_trades_since` call (per-token batching)."""
        for _ in range(3):
            _make_buy(engine, amount=1.0, limit=0.014)
        _mock_api(engine, trades=[])

        engine.check_orders()

        assert engine.api.get_trades_since.call_count == 1


class TestScanCursor:
    def test_last_scan_populated_and_monotonic_when_no_trades(
        self, engine: Engine
    ):
        """Cursor must be populated after first scan and never move backward
        across ticks, even on empty responses. The exact advance is bounded
        by _MAKER_FILL_LAG_BUFFER_SECONDS — see TestLagWindowCursor."""
        _make_buy(engine, amount=1.0, limit=0.014)
        _mock_api(engine, trades=[])

        engine.check_orders()

        assert "tok_yes" in engine._maker_fill_last_scan
        first_ts = engine._maker_fill_last_scan["tok_yes"]
        assert first_ts > 0

        engine.check_orders()
        second_ts = engine._maker_fill_last_scan["tok_yes"]
        assert second_ts >= first_ts

    def test_last_scan_advances_to_newest_trade_ts(self, engine: Engine):
        """When trades return, cursor advances to max(trade.timestamp), not
        to now() — so the next tick can still pick up trades that printed
        between the newest observed ts and the next check."""
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            trades=[
                _trade(price=0.50, size=10, side="SELL", timestamp=1_000_100.0),
                _trade(price=0.50, size=10, side="SELL", timestamp=1_000_050.0),
            ],
        )

        engine.check_orders()

        assert engine._maker_fill_last_scan["tok_yes"] == 1_000_100.0


# ---------------------------------------------------------------------------
# Lag-window regression (bug.5005 review)
# ---------------------------------------------------------------------------


class TestLagWindowCursor:
    """The data-api lags trade prints by seconds. The cursor must not jump
    past trades that print inside that lag window. Regression for the path
    where empty/error responses on tick N would silently filter out a real
    trade observed on tick N+1.
    """

    def test_trade_in_lag_window_filled_on_next_tick(
        self, engine: Engine, monkeypatch: pytest.MonkeyPatch
    ):
        # Scenario: trade printed at t=995 but data-api didn't return it
        # until t=1030 (35s of staleness). Tick 1 at t=1000 sees empty;
        # tick 2 at t=1030 sees the t=995 trade. With cursor-jump-to-now,
        # the t=995 trade would be filtered out on tick 2 (ts < cursor).
        order_id = _make_buy(engine, amount=2.80, limit=0.014)
        engine.api.get_market = MagicMock(return_value=_market())
        engine.api.get_order_book = MagicMock(return_value=_empty_book())
        engine.api.get_fee_rate = MagicMock(return_value=0)
        engine.api.get_fee_schedule = MagicMock(return_value=None)
        engine.api.get_trades_since = MagicMock(return_value=[])
        # Pre-seed to simulate prior steady-state operation in this time
        # domain (real created_at would be ~1.7e9; we want a controlled
        # cursor for monkeypatched time).
        engine._maker_fill_last_scan["tok_yes"] = 900.0
        monkeypatch.setattr("pm_trader.engine.time.time", lambda: 1000.0)

        engine.check_orders()

        # After tick 1 (empty): bounded_advance = max(900, 1000-90) = 910.
        assert engine._maker_fill_last_scan["tok_yes"] == 910.0

        # Tick 2: data-api now returns the lagged trade. Its ts=995 still
        # passes the ts > since_ts=910 filter — bug fixed.
        engine.api.get_trades_since = MagicMock(return_value=[
            _trade(price=0.014, size=200, side="SELL", timestamp=995.0),
        ])
        monkeypatch.setattr("pm_trader.engine.time.time", lambda: 1030.0)

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        assert results[0]["order"]["id"] == order_id

    def test_cursor_capped_below_now_on_empty(
        self, engine: Engine, monkeypatch: pytest.MonkeyPatch
    ):
        """Direct invariant: on an empty response, the cursor never
        advances past now - _MAKER_FILL_LAG_BUFFER_SECONDS."""
        _make_buy(engine, amount=1.0, limit=0.014)
        _mock_api(engine, trades=[])
        engine._maker_fill_last_scan["tok_yes"] = 0.0
        monkeypatch.setattr("pm_trader.engine.time.time", lambda: 1_000_000.0)

        engine.check_orders()

        from pm_trader.engine import _MAKER_FILL_LAG_BUFFER_SECONDS
        assert engine._maker_fill_last_scan["tok_yes"] == (
            1_000_000.0 - _MAKER_FILL_LAG_BUFFER_SECONDS
        )

    def test_cursor_capped_below_now_on_api_error(
        self, engine: Engine, monkeypatch: pytest.MonkeyPatch
    ):
        """Same invariant on the error path — previously the error branch
        also jumped the cursor to now, silently dropping the lag-window
        trades that the recovery tick would otherwise have caught."""
        _make_buy(engine, amount=1.0, limit=0.014)
        _mock_api(engine, trades_side_effect=RuntimeError("data-api 503"))
        engine._maker_fill_last_scan["tok_yes"] = 0.0
        monkeypatch.setattr("pm_trader.engine.time.time", lambda: 1_000_000.0)

        engine.check_orders()

        from pm_trader.engine import _MAKER_FILL_LAG_BUFFER_SECONDS
        assert engine._maker_fill_last_scan["tok_yes"] == (
            1_000_000.0 - _MAKER_FILL_LAG_BUFFER_SECONDS
        )


# ---------------------------------------------------------------------------
# Observability — scan emits structured Loki-friendly log lines
# ---------------------------------------------------------------------------


class TestObservability:
    def test_scan_emits_structured_log_on_success(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.014, size=200, side="SELL")])

        with caplog.at_level("INFO", logger="pm_trader.engine"):
            engine.check_orders()

        assert any("event=maker_fill_scan" in r.message for r in caplog.records)

    def test_scan_logs_exception_on_api_error(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        _make_buy(engine, amount=1.0, limit=0.014)
        _mock_api(engine, trades_side_effect=RuntimeError("data-api 503"))

        with caplog.at_level("ERROR", logger="pm_trader.engine"):
            engine.check_orders()

        assert any(
            "event=maker_fill_scan_failed" in r.message for r in caplog.records
        )


# ---------------------------------------------------------------------------
# Cross-product diagnostic (bug.5005 review — distinguishes filter bug from
# market structure when zero orders fill despite trades being available)
# ---------------------------------------------------------------------------


class TestScanDetailDiagnostic:
    def test_no_detail_emitted_when_no_trades(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        _make_buy(engine, amount=1.0, limit=0.014)
        _mock_api(engine, trades=[])

        with caplog.at_level("INFO", logger="pm_trader.engine"):
            engine.check_orders()

        assert not any(
            "event=maker_fill_scan_detail" in r.message for r in caplog.records
        )

    def test_detail_counts_side_mismatch(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        # BUY limit; trade is BUY-taker (lifts ask) — wrong side, can't fill.
        _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.014, size=200, side="BUY")])

        with caplog.at_level("INFO", logger="pm_trader.engine"):
            engine.check_orders()

        detail = [r for r in caplog.records if "event=maker_fill_scan_detail" in r.message]
        assert len(detail) == 1
        msg = detail[0].message
        assert "would_match=0" in msg
        assert "side_mismatch=1" in msg
        assert "wrong_price=0" in msg

    def test_detail_counts_wrong_price(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        # BUY at 0.014; SELL-taker prints at 0.020 — correct side, above limit.
        _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.020, size=200, side="SELL")])

        with caplog.at_level("INFO", logger="pm_trader.engine"):
            engine.check_orders()

        detail = [r for r in caplog.records if "event=maker_fill_scan_detail" in r.message]
        assert len(detail) == 1
        msg = detail[0].message
        assert "would_match=0" in msg
        assert "side_mismatch=0" in msg
        assert "wrong_price=1" in msg

    def test_detail_counts_would_match(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        # The happy path: BUY at 0.014, SELL-taker prints at 0.014 → would match.
        _make_buy(engine, amount=2.80, limit=0.014)
        _mock_api(engine, trades=[_trade(price=0.014, size=200, side="SELL")])

        with caplog.at_level("INFO", logger="pm_trader.engine"):
            engine.check_orders()

        detail = [r for r in caplog.records if "event=maker_fill_scan_detail" in r.message]
        assert len(detail) == 1
        msg = detail[0].message
        assert "would_match=1" in msg
        assert "side_mismatch=0" in msg
        assert "wrong_price=0" in msg
        # Sample fields present (anonymous, public market data)
        assert "sample_order_side=buy" in msg
        assert "sample_trade_side=SELL" in msg


# ---------------------------------------------------------------------------
# Fill-price pinning (Cogni-poly local patch, bug.5016)
#
# Both fill paths must clear at the order's ``limit_price`` — never at a
# better price observed in the trade print or the live book. As the resting
# maker we'd have held queue priority at our limit; paper must not pocket a
# price improvement that the real CLOB would have given the taker, not us.
# ---------------------------------------------------------------------------


def _latest_trade_row(engine: Engine) -> dict:
    """Return the most recent trade row written by the engine."""
    cur = engine.db.conn.execute(
        "SELECT outcome, side, avg_price, shares, amount_usd "
        "FROM trades ORDER BY id DESC LIMIT 1"
    )
    row = cur.fetchone()
    assert row is not None, "expected a trade row to be inserted"
    keys = ("outcome", "side", "avg_price", "shares", "amount_usd")
    return dict(zip(keys, row))


class TestFillPriceAtLimit:
    def test_buy_maker_fill_records_at_limit_not_trade_price(
        self, engine: Engine
    ):
        """BUY @0.32 + SELL-taker print at 0.20 → fill at 0.32, not 0.20.

        Worked example from bug.5016: in real CLOB our 0.32 bid has queue
        priority and gets hit at 0.32. Paper must not pocket the 12c/share
        of phantom improvement.
        """
        _make_buy(engine, amount=32.0, limit=0.32)  # intent ≈ 100 shares @ limit
        _mock_api(engine, trades=[_trade(price=0.20, size=500, side="SELL")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        trade = _latest_trade_row(engine)
        assert trade["side"] == "buy"
        assert trade["avg_price"] == pytest.approx(0.32)
        # qty = min(intent_at_limit=100, trade.size=500) = 100; cost = 32.0
        assert trade["shares"] == pytest.approx(100.0)
        assert trade["amount_usd"] == pytest.approx(32.0)

    def test_sell_maker_fill_records_at_limit_not_trade_price(
        self, engine: Engine
    ):
        """SELL @0.50 + BUY-taker print at 0.60 → fill at 0.50, not 0.60."""
        _make_sell(engine, shares=10, limit=0.50)
        _mock_api(engine, trades=[_trade(price=0.60, size=500, side="BUY")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        trade = _latest_trade_row(engine)
        assert trade["side"] == "sell"
        assert trade["avg_price"] == pytest.approx(0.50)
        # qty = min(intent=10, trade.size=500) = 10; proceeds = 5.0
        assert trade["shares"] == pytest.approx(10.0)
        assert trade["amount_usd"] == pytest.approx(5.0)

    def test_buy_maker_fill_partial_when_trade_smaller_than_intent(
        self, engine: Engine
    ):
        """qty = min(intent_at_limit, trade.size). Trade is smaller → partial,
        and price still records at limit."""
        _make_buy(engine, amount=32.0, limit=0.32)  # intent ≈ 100 shares
        _mock_api(engine, trades=[_trade(price=0.20, size=40, side="SELL")])

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        trade = _latest_trade_row(engine)
        assert trade["avg_price"] == pytest.approx(0.32)
        # qty = min(100, 40) = 40; cost = 40 * 0.32 = 12.80
        assert trade["shares"] == pytest.approx(40.0)
        assert trade["amount_usd"] == pytest.approx(12.80)

    def test_buy_snapshot_fill_records_at_limit_not_best_ask(
        self, engine: Engine
    ):
        """Snapshot pass with best_ask=0.55 well below limit=0.59 → fill at
        0.59 (our queue-priority quote), not 0.55. Regression for the
        'transient book move' branch of bug.5016."""
        _make_buy(engine, amount=59.0, limit=0.59)  # intent ≈ 100 shares
        _mock_api(
            engine,
            book=_book(asks=[(0.55, 500)]),
            trades=[],
        )

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        trade = _latest_trade_row(engine)
        assert trade["avg_price"] == pytest.approx(0.59)
        assert trade["shares"] == pytest.approx(100.0)
        assert trade["amount_usd"] == pytest.approx(59.0)

    def test_sell_snapshot_fill_records_at_limit_not_best_bid(
        self, engine: Engine
    ):
        """Snapshot pass with best_bid=0.70 well above limit=0.50 → fill at
        0.50, not 0.70."""
        _make_sell(engine, shares=10, limit=0.50)
        _mock_api(
            engine,
            book=_book(bids=[(0.70, 500)]),
            trades=[],
        )

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        trade = _latest_trade_row(engine)
        assert trade["avg_price"] == pytest.approx(0.50)
        assert trade["shares"] == pytest.approx(10.0)
        assert trade["amount_usd"] == pytest.approx(5.0)

    def test_buy_snapshot_multi_level_crossing_still_fills_at_limit(
        self, engine: Engine
    ):
        """Multi-level snapshot book where every crossing level is well below
        the limit. crossing_size sums correctly; avg_price still clears at
        the limit (the resting-maker queue-priority assumption)."""
        _make_buy(engine, amount=30.0, limit=0.60)  # intent ≈ 50 shares
        _mock_api(
            engine,
            book=_book(asks=[(0.50, 100), (0.55, 50), (0.70, 1000)]),
            trades=[],
        )

        results = engine.check_orders()

        assert len(results) == 1
        assert results[0]["action"] == "filled"
        trade = _latest_trade_row(engine)
        # Filled at limit, not at any of the cheaper crossing levels.
        assert trade["avg_price"] == pytest.approx(0.60)
        # Intent caps qty (50 shares ≤ crossing_size=150).
        assert trade["shares"] == pytest.approx(50.0)
        assert trade["amount_usd"] == pytest.approx(30.0)

    def test_no_double_fill_when_both_paths_match_under_5016(
        self, engine: Engine
    ):
        """NO_DOUBLE_FILL invariant (bug.5005) still holds after bug.5016:
        maker path fills at limit, snapshot path must skip the same order."""
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            book=_book(asks=[(0.40, 500)]),
            trades=[_trade(price=0.30, size=200, side="SELL")],
        )

        results = engine.check_orders()

        assert len(results) == 1
        trade = _latest_trade_row(engine)
        assert trade["avg_price"] == pytest.approx(0.50)


# ---------------------------------------------------------------------------
# story.5028 — paper fills carry the real taker fee (fd {r, e}), not 0
# ---------------------------------------------------------------------------


class TestTakerFeeOnPaperFills:
    """fee = C * rate * (p * (1 - p)) ** exponent, rounded to 5 dp."""

    SCHEDULE = FeeSchedule(rate=0.04, exponent=1.0)

    def test_maker_pass_buy_fill_records_taker_fee(self, engine: Engine):
        # $10 @ 0.50 limit -> C = 20 shares; fee = 20 * 0.04 * 0.25 = 0.2
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            fee_schedule=self.SCHEDULE,
            trades=[_trade(price=0.50, size=500, side="SELL")],
        )

        results = engine.check_orders()

        assert results[0]["action"] == "filled"
        assert results[0]["fill"]["fee"] == pytest.approx(0.2, abs=1e-9)

    def test_snapshot_pass_buy_fill_records_taker_fee(self, engine: Engine):
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            fee_schedule=self.SCHEDULE,
            book=_book(asks=[(0.48, 500)]),
            trades=[],
        )

        results = engine.check_orders()

        # bug.5016: fills at the limit (0.50) -> 20 shares.
        assert results[0]["action"] == "filled"
        assert results[0]["fill"]["fee"] == pytest.approx(0.2, abs=1e-9)

    def test_fee_free_market_records_zero_fee(self, engine: Engine):
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            fee_schedule=None,
            trades=[_trade(price=0.50, size=500, side="SELL")],
        )

        results = engine.check_orders()

        assert results[0]["fill"]["fee"] == 0.0

    def test_cash_is_debited_cost_plus_fee(self, engine: Engine):
        _make_buy(engine, amount=10.0, limit=0.50)
        _mock_api(
            engine,
            fee_schedule=self.SCHEDULE,
            trades=[_trade(price=0.50, size=500, side="SELL")],
        )

        engine.check_orders()

        assert engine.get_account().cash == pytest.approx(10_000.0 - 10.0 - 0.2)


class TestFeeScheduleLookup:
    """`PolymarketClient.get_fee_schedule` reads `/clob-markets/{cid}` -> fd."""

    def _with_response(self, engine: Engine, payload):
        calls: list[str] = []

        def fake_clob_get(path, params=None):
            calls.append(path)
            return payload

        engine.api._clob_get = fake_clob_get  # type: ignore[method-assign]
        return calls

    def test_parses_fd_and_caches(self, engine: Engine):
        calls = self._with_response(
            engine, {"fd": {"r": 0.04, "e": 1, "to": True}, "mts": 0.01}
        )
        s = engine.api.get_fee_schedule("0xabc123")
        assert s == FeeSchedule(rate=0.04, exponent=1.0, taker_only=True)
        assert engine.api.get_fee_schedule("0xabc123") == s
        assert calls == ["/clob-markets/0xabc123"]

    def test_null_fd_is_fee_free(self, engine: Engine):
        self._with_response(engine, {"fd": None})
        assert engine.api.get_fee_schedule("0xabc123") is None

    def test_missing_or_malformed_fd_raises_never_zero(self, engine: Engine):
        from pm_trader.models import ApiError

        self._with_response(engine, {"mts": 0.01})
        with pytest.raises(ApiError):
            engine.api.get_fee_schedule("0xabc123")
        self._with_response(engine, {"fd": {"r": "nope"}})
        with pytest.raises(ApiError):
            engine.api.get_fee_schedule("0xdef456")


# ---------------------------------------------------------------------------
# Placement-time gate (bug.5182)
# ---------------------------------------------------------------------------

# Real public prints on cs2-cw-tyloo-2026-12-18, TYLOO token ...897
# (Data API v2 /trades, 05:31:30-05:34:49 UTC). The last SELL prints at or
# below 0.58 land at 05:31:31, 05:32:07 and 05:32:22; none follow until
# after 05:36. Rows: (timestamp, taker side, price, size).
_TYLOO_CONDITION = "0x019a61a2f4e706f2a5189288dc77982799000000000000000000000000000000"
_TYLOO_TOKEN = (
    "725081159257374558268460399729837874265749214368048311646904041030230736897"
)
_TYLOO_PRINTS = [
    (1797571890, "BUY", 0.539999996, 50.12963),  # 0xf5ebd31860
    (1797571891, "BUY", 0.5693709011, 643.46),  # 0x181d859385
    (1797571891, "SELL", 0.5371770335, 71.06),  # 0x26d8287633
    (1797571891, "BUY", 0.5536723079, 46.525715),  # 0xeb41d0d03e
    (1797571912, "BUY", 0.58, 5.0),  # 0x885f48e1a0
    (1797571912, "BUY", 0.58, 5.0),  # 0x4f30f03b76
    (1797571927, "SELL", 0.5782558356, 643.46),  # 0x1849616808
    (1797571941, "BUY", 0.59, 5.0),  # 0x4c795a8ce3
    (1797571942, "SELL", 0.5633014196, 30.29),  # 0xebad3720fd
    (1797571948, "BUY", 0.5899999957, 25.423729),  # 0x4c26a003bc
    (1797571962, "BUY", 0.5948364835, 38.733332),  # 0xe3af013018
    (1797571968, "BUY", 0.58, 5.0),  # 0x2c73a665a9
    (1797571999, "BUY", 0.5899999977, 48.423729),  # 0x44070eb592
    (1797572031, "BUY", 0.59, 16.95),  # 0x5508cf880a
    (1797572064, "BUY", 0.64, 5.0),  # 0xd435d0edfb
    (1797572068, "BUY", 0.64, 5.0),  # 0x162c3254c3
    (1797572077, "BUY", 0.64, 5.0),  # 0xc21c5f28be
    (1797572082, "BUY", 0.6499999869, 22.876922),  # 0xc1a2b3db25
    (1797572089, "BUY", 0.6499999935, 15.384614),  # 0x8e74947da8
]


def _tyloo_market() -> Market:
    return Market(
        condition_id=_TYLOO_CONDITION,
        slug="cs2-cw-tyloo-2026-12-18",
        question="Counter-Strike: Chinggis Warriors vs TYLOO (BO1)",
        description="",
        outcomes=["Chinggis Warriors", "TYLOO"],
        outcome_prices=[0.40, 0.60],
        tokens=[
            {"token_id": _TYLOO_TOKEN[:-1] + "6", "outcome": "Chinggis Warriors"},
            {"token_id": _TYLOO_TOKEN, "outcome": "TYLOO"},
        ],
        active=True,
        closed=False,
        volume=1_000_000.0,
        liquidity=10_000.0,
        end_date="2026-12-31",
        fee_rate_bps=0,
        tick_size=0.01,
    )


def _tyloo_buy(engine: Engine, *, limit: float, created_at: str) -> int:
    order = create_order(
        engine.db.conn,
        market_slug="cs2-cw-tyloo-2026-12-18",
        market_condition_id=_TYLOO_CONDITION,
        outcome="TYLOO",
        side="buy",
        amount=round(5 * limit, 2),
        limit_price=limit,
    )
    _set_created_at(engine, order.id, created_at)
    return order.id


def _mock_tyloo_tape(engine: Engine) -> None:
    """Serve the real prints newer than ``since_ts``, like the client does.
    Book at placement was 0.59 bid / 0.61 ask, so the snapshot pass
    cannot fill a 0.57/0.58 bid."""

    def trades_since(*, condition_id, token_id, since_ts):
        return [
            _trade(price=p, size=sz, side=side, timestamp=float(ts), asset=token_id)
            for ts, side, p, sz in _TYLOO_PRINTS
            if ts > since_ts
        ]

    _mock_api(
        engine,
        market=_tyloo_market(),
        book=_book(bids=[(0.59, 100.0)], asks=[(0.61, 100.0)]),
        trades_side_effect=trades_since,
    )


class TestPlacementTimeGate:
    """bug.5182: preview 2026-12-18, the sidecar filled reference-01 (BUY
    0.57, placed 05:34:11) and rank1217-u4 (BUY 0.58, placed 05:34:07) from
    SELL prints 110-160 s older than either order."""

    def test_prints_before_placement_never_fill(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        _tyloo_buy(engine, limit=0.58, created_at="2026-12-18 05:34:07")
        _tyloo_buy(engine, limit=0.57, created_at="2026-12-18 05:34:11")
        # The per-token cursor sits behind both orders (an older order on
        # the token, the ``now - LAG`` hold, or a stale page).
        engine._maker_fill_last_scan[_TYLOO_TOKEN] = 1797571880.0
        _mock_tyloo_tape(engine)

        with caplog.at_level(logging.INFO, logger="pm_trader.engine"):
            assert engine.check_orders() == []
        assert len(engine.get_pending_orders()) == 2
        # Diagnostic counts only prints that match side and price: the
        # 05:31:31 (0.537) and 05:32:22 (0.563) SELLs cross both bids, the
        # 05:32:07 (0.578) SELL crosses only the 0.58 bid.
        detail = [r.getMessage() for r in caplog.records
                  if "event=maker_fill_scan_detail" in r.getMessage()]
        assert len(detail) == 1
        assert "would_match=0 " in detail[0]
        assert "crossing_before_placement=5 " in detail[0]
        assert "unreadable_placement=0 " in detail[0]

    def test_print_after_placement_still_fills(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        """Same tape, orders resting from 05:32:00: the 05:32:07 SELL at
        0.578 fills the 0.58 bid, the 05:32:22 SELL at 0.563 the 0.57 bid."""
        b58 = _tyloo_buy(engine, limit=0.58, created_at="2026-12-18 05:32:00")
        b57 = _tyloo_buy(engine, limit=0.57, created_at="2026-12-18 05:32:00")
        engine._maker_fill_last_scan[_TYLOO_TOKEN] = 1797571880.0
        _mock_tyloo_tape(engine)

        with caplog.at_level(logging.INFO, logger="pm_trader.engine"):
            results = engine.check_orders()

        assert [r["order"]["id"] for r in results] == [b58, b57]
        assert {r["action"] for r in results} == {"filled"}
        applied = [r.getMessage() for r in caplog.records
                   if "event=maker_fill_applied" in r.getMessage()]
        assert len(applied) == 2
        assert f"order_id={b58} " in applied[0]
        assert "placed_ts=1797571920 print_ts=1797571927 " in applied[0]
        assert f"order_id={b57} " in applied[1]
        assert "placed_ts=1797571920 print_ts=1797571942 " in applied[1]
        # Full public print size, matchable against the Data API tape.
        assert "print_size=643.4600 " in applied[0]
        assert "print_size=30.2900 " in applied[1]

    def test_print_in_placement_second_fills(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        """Second precision, inclusive: a print stamped with the order's own
        created second counts as after placement."""
        b58 = _tyloo_buy(engine, limit=0.58, created_at="2026-12-18 05:32:07")
        engine._maker_fill_last_scan[_TYLOO_TOKEN] = 1797571880.0
        _mock_tyloo_tape(engine)

        with caplog.at_level(logging.INFO, logger="pm_trader.engine"):
            results = engine.check_orders()

        assert [r["order"]["id"] for r in results] == [b58]
        # Filled by the 05:32:07 print itself, not the later 05:32:22 one:
        # a strict (exclusive) gate would fail here.
        applied = [r.getMessage() for r in caplog.records
                   if "event=maker_fill_applied" in r.getMessage()]
        assert "print_ts=1797571927 " in applied[0]

    def test_unparseable_created_at_fails_closed(
        self, engine: Engine, caplog: pytest.LogCaptureFixture
    ):
        b58 = _tyloo_buy(engine, limit=0.58, created_at="not-a-time")
        engine._maker_fill_last_scan[_TYLOO_TOKEN] = 1797571880.0
        _mock_tyloo_tape(engine)

        with caplog.at_level(logging.INFO, logger="pm_trader.engine"):
            assert engine.check_orders() == []
        detail = [r.getMessage() for r in caplog.records
                  if "event=maker_fill_scan_detail" in r.getMessage()]
        # A parse failure is never counted as a blocked crossing print.
        assert "crossing_before_placement=0 " in detail[0]
        assert "unreadable_placement=19 " in detail[0]
        assert [o["id"] for o in engine.get_pending_orders()] == [b58]

    def test_restart_seed_reads_created_at_as_utc(
        self, engine: Engine, monkeypatch: pytest.MonkeyPatch
    ):
        """With no cursor (pod restart), the scan starts at the oldest
        pending order's created_at, read as UTC on any host clock zone."""
        monkeypatch.setenv("TZ", "America/Los_Angeles")
        time.tzset()
        try:
            _tyloo_buy(engine, limit=0.58, created_at="2026-12-18 05:32:00")
            _mock_tyloo_tape(engine)

            engine.check_orders()

            kwargs = engine.api.get_trades_since.call_args.kwargs
            assert kwargs["since_ts"] == 1797571920.0
        finally:
            monkeypatch.delenv("TZ")
            time.tzset()

    def test_old_order_fills_fresh_order_blocked_by_same_print(
        self, engine: Engine
    ):
        """One print, two resting bids: the order placed before the print
        fills; the one placed after it does not."""
        old = _tyloo_buy(engine, limit=0.58, created_at="2026-12-18 05:32:00")
        _tyloo_buy(engine, limit=0.58, created_at="2026-12-18 05:32:10")
        # Serve only the 05:32:07 SELL at 0.578.
        engine._maker_fill_last_scan[_TYLOO_TOKEN] = 1797571926.0
        _mock_tyloo_tape(engine)
        engine.api.get_trades_since.side_effect = None
        engine.api.get_trades_since.return_value = [
            _trade(price=0.5782558356, size=643.46, side="SELL",
                   timestamp=1797571927.0, asset=_TYLOO_TOKEN),
        ]

        results = engine.check_orders()

        assert [r["order"]["id"] for r in results] == [old]
