"""story.5028: raw CLOB schedules must refuse before engine fill mutation."""

from unittest.mock import MagicMock

import pytest

from pm_trader.engine import Engine
from pm_trader.models import ApiError


VALID = {"fd": {"r": 0.04, "e": 1, "to": True}}
INVALID = [
    {}, {"fd": []}, {"fd": "0"},
    *({"fd": {"r": 0.04, "e": 1, "to": value}}
      for value in (None, "false", "true", 0, 1, [], {})),
    {"fd": {"r": 0.04, "e": 1}},
    {"fd": {"r": 0, "e": 1}},
    *({"fd": {**VALID["fd"], key: value}}
      for key in ("r", "e")
      for value in (None, True, False, "0.04", "NaN", [], {},
                    float("nan"), float("inf"), -float("inf"), -1, 10**400)),
    {"fd": {"r": 0.04, "e": 0, "to": True}},
    {"fd": {"r": 0, "e": float("nan"), "to": True}},
]


@pytest.fixture
def engine(tmp_data_dir, sample_market, sample_order_book):
    eng = Engine(tmp_data_dir)
    eng.init_account(10_000)
    eng.api.get_market = MagicMock(return_value=sample_market)
    eng.api.get_order_book = MagicMock(return_value=sample_order_book)
    eng.api.get_trades_since = MagicMock(return_value=[])
    # Keep the real get_fee_schedule, cache, parser, fill math and SQLite.
    eng.api._clob_get = MagicMock(return_value=VALID)
    yield eng
    eng.close()


def state(engine):
    return tuple(tuple(tuple(row) for row in engine.db.conn.execute(
        f"SELECT * FROM {table} ORDER BY 1"
    )) for table in ("account", "positions", "trades", "limit_orders"))


def prepare(engine, action):
    if action in ("sell", "poll_sell"):
        engine.buy("market", "Yes", 100)
    if action.startswith("poll"):
        side = action.removeprefix("poll_")
        engine.place_limit_order("market", "Yes", side, 10, 0.70 if side == "buy" else 0.60)
    engine.db.conn.execute("DELETE FROM market_cache")
    engine.db.conn.commit()


def execute(engine, action):
    if action.startswith("poll"):
        return engine.check_orders()
    if action == "buy":
        return engine.buy("market", "Yes", 100)
    return engine.sell("market", "Yes", 10)


@pytest.mark.parametrize("payload", INVALID)
@pytest.mark.parametrize("cached", [False, True])
@pytest.mark.parametrize("action", ["buy", "sell", "poll_buy", "poll_sell"])
def test_malformed_schedule_never_mutates_fill_state(engine, payload, cached, action):
    prepare(engine, action)
    engine.api._clob_get.return_value = payload
    if cached:
        engine.api._set_cached("fee_schedule:0xabc123", payload)
    before = state(engine)
    if action.startswith("poll"):
        assert execute(engine, action) == []
    else:
        with pytest.raises(ApiError):
            execute(engine, action)
    assert state(engine) == before


@pytest.mark.parametrize("payload", [
    {"fd": None}, {"fd": {"r": 0, "e": 1, "to": False}}, VALID,
    {"fd": {"r": 0.04, "e": 1.0, "to": False}},
])
@pytest.mark.parametrize("action", ["buy", "sell", "poll_buy", "poll_sell"])
def test_valid_controls_execute_with_real_cached_parser(engine, payload, action):
    prepare(engine, action)
    engine.api._clob_get.return_value = payload
    # Exercise the actual cached path, not a mocked FeeSchedule return value.
    expected = engine.api.get_fee_schedule("0xabc123")
    engine.api._clob_get.reset_mock()
    before = state(engine)
    result = execute(engine, action)
    assert state(engine) != before
    assert result
    engine.api._clob_get.assert_not_called()
    trade = engine.db.get_trades(1)[0]
    assert trade.fee > 0 if expected else trade.fee == 0


def test_multilevel_partial_buy_and_sell_preserve_real_fees(engine):
    # BUY spends across all levels, but cannot satisfy $1000 with this book.
    result = engine.buy("market", "Yes", 1000, order_type="fak")
    assert result.trade.is_partial
    assert result.trade.levels_filled == 4
    assert result.trade.fee > 0
    # SELL requests more than the bid-side liquidity, but less than holdings.
    engine.api.get_order_book.return_value.bids = engine.api.get_order_book.return_value.bids[:2]
    result = engine.sell("market", "Yes", 500, order_type="fak")
    assert result.trade.is_partial
    assert result.trade.levels_filled == 2
    assert result.trade.fee > 0
