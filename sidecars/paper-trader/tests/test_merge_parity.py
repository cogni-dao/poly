# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Deterministic YES+NO MERGE capital-recycling parity tests (task.1791071433)."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

import server
from tape_feed import TapeFeed
from test_catalog_server import _record_tape

ACCOUNT_ID = "merge-acct"
SEED = 100.0


def _at(feed: TapeFeed, seconds: float) -> int:
    return feed.frames[0][0] + int(seconds * 1e9)


def _cond(client: TestClient) -> str:
    return client.feed.market_record["condition_id"]  # type: ignore[attr-defined]


def _tok(client: TestClient, k: int) -> str:
    return client.feed.market_record["tokens"][k]["token_id"]  # type: ignore[attr-defined]


def _best(client: TestClient, k: int, side: str) -> float:
    book = client.feed.book(client.feed.iids[k])  # type: ignore[attr-defined]
    px = book.best_bid_price() if side == "bid" else book.best_ask_price()
    return px.as_double()


def _buy_cross(
    client: TestClient,
    k: int,
    shares: float,
    cid: str,
    *,
    account_id: str = ACCOUNT_ID,
    seed: float = SEED,
) -> dict[str, Any]:
    ask = _best(client, k, "ask")
    resp = client.post(
        "/place-order",
        json={
            "account_id": account_id,
            "starting_balance_usdc": seed,
            "client_order_id": cid,
            "market_id": f"prediction-market:polymarket:{_cond(client)}",
            "token_id": _tok(client, k),
            "maker_post_only": False,
            "outcome": str(k),
            "side": "BUY",
            "size_usdc": round(shares * ask, 6),
            "limit_price": ask,
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "filled", body
    assert body["total_shares"] == pytest.approx(shares)
    return body


def _merge_req(
    cond: str,
    *,
    account_id: str = ACCOUNT_ID,
    seed: float = SEED,
    **extra: Any,
) -> dict[str, Any]:
    return {
        "account_id": account_id,
        "starting_balance_usdc": seed,
        "market_id": f"prediction-market:polymarket:{cond}",
        **extra,
    }


@pytest.fixture
def client() -> Any:
    feed = TapeFeed()

    async def source(condition_id: str, deadline: Any) -> Any:
        if condition_id.lower() != feed.market_record["condition_id"].lower():
            from paper_engine import VenueError

            raise VenueError(422, "paper_market_unavailable", "clob_404")
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source)
    with TestClient(app) as tc:
        tc.feed = feed  # type: ignore[attr-defined]
        tc.play = lambda ns: tc.portal.call(feed.play_until, ns)  # type: ignore[attr-defined]
        tc.subscribe = lambda: tc.portal.call(feed.subscribe, feed.iids)  # type: ignore[attr-defined]
        tc.subscribe()
        tc.play(_at(feed, 90.0))
        yield tc


def test_merge_credits_cash_preserves_locked_and_emits_no_fake_sells(client: TestClient) -> None:
    _buy_cross(client, 0, 10.0, "buy-y")
    _buy_cross(client, 1, 10.0, "buy-n")

    # Lock $1.00 on a resting far-from-mid BUY to verify merge leaves `locked` intact.
    resting = client.post(
        "/place-maker-order-v1",
        json={
            "account_id": ACCOUNT_ID,
            "starting_balance_usdc": SEED,
            "client_order_id": "lock-1",
            "market_id": f"prediction-market:polymarket:{_cond(client)}",
            "token_id": _tok(client, 0),
            "maker_post_only": True,
            "outcome": "0",
            "side": "BUY",
            "size_usdc": 1.0,
            "limit_price": 0.01,
            "attributes": {"token_id": _tok(client, 0), "orderType": "GTC", "placement": "limit"},
        },
    )
    assert resting.status_code == 200, resting.text

    before_bal = client.get("/balance", params={"account_id": ACCOUNT_ID}).json()
    before_hist = client.get("/history", params={"account_id": ACCOUNT_ID}).json()
    assert len(before_hist) == 2
    assert all(r["side"] == "BUY" for r in before_hist)

    merged = client.post("/merge-positions-v1", json=_merge_req(_cond(client), gas_usd=0.02))
    assert merged.status_code == 200, merged.text
    receipt = merged.json()
    assert receipt["merged_shares"] == pytest.approx(10.0)
    assert receipt["proceeds_usdc"] == pytest.approx(10.0)
    assert receipt["gas_usd"] == pytest.approx(0.02)
    assert receipt["recycled_usdc"] == pytest.approx(9.98)
    assert receipt["remaining_yes_shares"] == pytest.approx(0.0)
    assert receipt["remaining_no_shares"] == pytest.approx(0.0)
    assert receipt["bootId"] == server.BOOT_ID
    assert merged.headers["x-paper-boot-id"] == server.BOOT_ID

    after_bal = client.get("/balance", params={"account_id": ACCOUNT_ID}).json()
    assert after_bal["cash"] - before_bal["cash"] == pytest.approx(9.98, abs=1e-6)
    assert after_bal["free"] - before_bal["free"] == pytest.approx(9.98, abs=1e-6)
    assert after_bal["locked"] == pytest.approx(before_bal["locked"], abs=1e-6)
    assert client.get("/portfolio", params={"account_id": ACCOUNT_ID}).json() == []

    after_hist = client.get("/history", params={"account_id": ACCOUNT_ID}).json()
    assert len(after_hist) == 2
    assert all(r["side"] == "BUY" for r in after_hist)
    open_orders = client.get(
        "/orders", params={"account_id": ACCOUNT_ID, "starting_balance_usdc": SEED}
    ).json()
    assert [o["client_order_id"] for o in open_orders] == ["lock-1"]


def test_tight_bankroll_unblocked_by_merge_with_odd_micro_gas(client: TestClient) -> None:
    ask0 = _best(client, 0, "ask")
    ask1 = _best(client, 1, "ask")
    seed = round(10.0 * (ask0 + ask1) + 0.5, 2)
    _buy_cross(client, 0, 10.0, "tb-y", seed=seed)
    _buy_cross(client, 1, 10.0, "tb-n", seed=seed)

    bal_before = client.get("/balance", params={"account_id": ACCOUNT_ID}).json()
    # Pick a share size unaffordable before merge yet affordable after recycling ~$9.99.
    extra_shares = float(math.floor((bal_before["free"] + 2.0) / ask0))
    assert extra_shares * ask0 > bal_before["free"]
    assert extra_shares * ask0 < bal_before["free"] + 9.90

    blocked = client.post(
        "/place-order",
        json={
            "account_id": ACCOUNT_ID,
            "starting_balance_usdc": seed,
            "client_order_id": "tb-blocked",
            "market_id": f"prediction-market:polymarket:{_cond(client)}",
            "token_id": _tok(client, 0),
            "maker_post_only": False,
            "outcome": "0",
            "side": "BUY",
            "size_usdc": round(extra_shares * ask0, 6),
            "limit_price": ask0,
        },
    )
    assert blocked.status_code == 422, blocked.text

    # Odd micro-pUSD gas verifies exact integer split (5000 + 5001 micro-pUSD).
    merged = client.post(
        "/merge-positions-v1", json=_merge_req(_cond(client), seed=seed, gas_usd=0.010001)
    )
    assert merged.status_code == 200, merged.text
    receipt = merged.json()
    assert receipt["gas_usd"] == pytest.approx(0.010001, abs=1e-9)
    assert receipt["recycled_usdc"] == pytest.approx(9.989999, abs=1e-6)
    bal_after = client.get("/balance", params={"account_id": ACCOUNT_ID}).json()
    assert bal_after["cash"] - bal_before["cash"] == pytest.approx(9.989999, abs=1e-6)
    assert bal_after["free"] - bal_before["free"] == pytest.approx(9.989999, abs=1e-6)

    unblocked = client.post(
        "/place-order",
        json={
            "account_id": ACCOUNT_ID,
            "starting_balance_usdc": seed,
            "client_order_id": "tb-ok",
            "market_id": f"prediction-market:polymarket:{_cond(client)}",
            "token_id": _tok(client, 0),
            "maker_post_only": False,
            "outcome": "0",
            "side": "BUY",
            "size_usdc": round(extra_shares * ask0, 6),
            "limit_price": ask0,
        },
    )
    assert unblocked.status_code == 200, unblocked.text


def test_anti_phantom_sell_after_full_merge(client: TestClient) -> None:
    _buy_cross(client, 0, 10.0, "aps-y")
    _buy_cross(client, 1, 10.0, "aps-n")
    ok = client.post("/merge-positions-v1", json=_merge_req(_cond(client)))
    assert ok.status_code == 200, ok.text

    second = client.post("/merge-positions-v1", json=_merge_req(_cond(client)))
    assert second.status_code == 422
    assert second.json()["detail"] == "insufficient_matched_shares"

    phantom_sell = client.post(
        "/place-maker-order-v1",
        json={
            "account_id": ACCOUNT_ID,
            "starting_balance_usdc": SEED,
            "client_order_id": "aps-sell",
            "market_id": f"prediction-market:polymarket:{_cond(client)}",
            "token_id": _tok(client, 0),
            "maker_post_only": True,
            "outcome": "0",
            "side": "SELL",
            "size_usdc": 0.99,
            "limit_price": 0.99,
            "attributes": {"token_id": _tok(client, 0), "orderType": "GTC", "placement": "limit"},
        },
    )
    assert phantom_sell.status_code == 422, phantom_sell.text


def test_open_sell_reservation_caps_mergeable_shares(client: TestClient) -> None:
    _buy_cross(client, 0, 10.0, "res-y")
    _buy_cross(client, 1, 10.0, "res-n")

    resting_sell = client.post(
        "/place-maker-order-v1",
        json={
            "account_id": ACCOUNT_ID,
            "starting_balance_usdc": SEED,
            "client_order_id": "res-sell-6",
            "market_id": f"prediction-market:polymarket:{_cond(client)}",
            "token_id": _tok(client, 0),
            "maker_post_only": True,
            "outcome": "0",
            "side": "SELL",
            "size_usdc": round(6.0 * 0.99, 6),
            "limit_price": 0.99,
            "attributes": {"token_id": _tok(client, 0), "orderType": "GTC", "placement": "limit"},
        },
    )
    assert resting_sell.status_code == 200, resting_sell.text

    too_much = client.post("/merge-positions-v1", json=_merge_req(_cond(client), shares=5.0))
    assert too_much.status_code == 422
    assert too_much.json()["detail"] == "insufficient_matched_shares"

    allowed = client.post("/merge-positions-v1", json=_merge_req(_cond(client), shares=4.0))
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()["merged_shares"] == pytest.approx(4.0)
    assert allowed.json()["remaining_yes_shares"] == pytest.approx(6.0)
    assert allowed.json()["remaining_no_shares"] == pytest.approx(6.0)
    open_orders = client.get(
        "/orders", params={"account_id": ACCOUNT_ID, "starting_balance_usdc": SEED}
    ).json()
    assert [o["client_order_id"] for o in open_orders] == ["res-sell-6"]


def test_fail_closed_422_guards(client: TestClient) -> None:
    _buy_cross(client, 0, 10.0, "fc-y")
    single_leg = client.post("/merge-positions-v1", json=_merge_req(_cond(client)))
    assert single_leg.status_code == 422
    assert single_leg.json()["detail"] == "insufficient_matched_shares"

    _buy_cross(client, 1, 10.0, "fc-n")
    below_min = client.post(
        "/merge-positions-v1", json=_merge_req(_cond(client), min_merge_shares=20.0)
    )
    assert below_min.status_code == 422
    assert below_min.json()["detail"] == "below_min_merge_shares"

    high_gas = client.post(
        "/merge-positions-v1", json=_merge_req(_cond(client), shares=1.0, gas_usd=1.01)
    )
    assert high_gas.status_code == 422
    assert high_gas.json()["detail"] == "merge_gas_exceeds_proceeds"

    unknown = client.post("/merge-positions-v1", json=_merge_req("0x" + "cd" * 32))
    assert unknown.status_code == 422
    assert unknown.json()["detail"] == "paper_market_unavailable"

    bool_gas = client.post(
        "/merge-positions-v1", json=_merge_req(_cond(client), gas_usd=True)
    )
    assert bool_gas.status_code == 422

    extra_field = client.post(
        "/merge-positions-v1", json=_merge_req(_cond(client), unknown_knob=1)
    )
    assert extra_field.status_code == 422


def test_catalog_mode_direct_and_batched_merge_parity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, cond, tokens, t0, _t1 = _record_tape(tmp_path)
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.setenv("DEPLOY_ENVIRONMENT", "preview")

    app = server.create_app()
    with TestClient(app) as tc:
        # `/portfolio` remains disabled in catalog mode.
        assert tc.get("/portfolio", params={"account_id": ACCOUNT_ID}).status_code == 404

        adv = tc.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000})
        assert adv.status_code == 200, adv.text
        state = tc.get("/replay/state-v1").json()
        books = state["books"]
        ask_0 = next(v["ask"] for k, v in books.items() if tokens[0] in k)
        ask_1 = next(v["ask"] for k, v in books.items() if tokens[1] in k)

        buy_0 = tc.post(
            "/replay/commands-v1",
            json={
                "commands": [
                    {
                        "op": "place_taker_fok",
                        "request": {
                            "account_id": ACCOUNT_ID,
                            "starting_balance_usdc": SEED,
                            "client_order_id": "cat-y",
                            "market_id": f"prediction-market:polymarket:{cond}",
                            "token_id": tokens[0],
                            "maker_post_only": False,
                            "outcome": "0",
                            "side": "BUY",
                            "size_usdc": round(10.0 * ask_0, 6),
                            "limit_price": ask_0,
                            "attributes": {
                                "token_id": tokens[0],
                                "condition_id": cond,
                                "orderType": "FOK",
                                "placement": "market_fok",
                            },
                        },
                    },
                    {
                        "op": "place_taker_fok",
                        "request": {
                            "account_id": ACCOUNT_ID,
                            "starting_balance_usdc": SEED,
                            "client_order_id": "cat-n",
                            "market_id": f"prediction-market:polymarket:{cond}",
                            "token_id": tokens[1],
                            "maker_post_only": False,
                            "outcome": "1",
                            "side": "BUY",
                            "size_usdc": round(10.0 * ask_1, 6),
                            "limit_price": ask_1,
                            "attributes": {
                                "token_id": tokens[1],
                                "condition_id": cond,
                                "orderType": "FOK",
                                "placement": "market_fok",
                            },
                        },
                    },
                ]
            },
        )
        assert buy_0.status_code == 200, buy_0.text
        assert [r["status"] for r in buy_0.json()["results"]] == [200, 200]

        direct = tc.post(
            "/merge-positions-v1",
            json=_merge_req(cond, shares=4.0, gas_usd=0.01),
        )
        assert direct.status_code == 200, direct.text
        assert direct.json()["merged_shares"] == pytest.approx(4.0)
        assert direct.json()["remaining_yes_shares"] == pytest.approx(6.0)
        assert direct.json()["remaining_no_shares"] == pytest.approx(6.0)

        batched = tc.post(
            "/replay/commands-v1",
            json={
                "commands": [
                    {
                        "op": "merge_positions",
                        "request": _merge_req(cond, shares=6.0, gas_usd=0.01),
                    }
                ]
            },
        )
        assert batched.status_code == 200, batched.text
        item = batched.json()["results"][0]
        assert item["op"] == "merge_positions"
        assert item["status"] == 200
        assert item["body"]["merged_shares"] == pytest.approx(6.0)
        assert item["body"]["remaining_yes_shares"] == pytest.approx(0.0)
        assert item["body"]["remaining_no_shares"] == pytest.approx(0.0)

        adv_fills = tc.post(
            "/replay/advance-v1",
            json={
                "until_ns": t0 + 91 * 1_000_000_000,
                "fill_cursors": {ACCOUNT_ID: 0},
            },
        )
        assert adv_fills.status_code == 200, adv_fills.text
        events = adv_fills.json()["fills"][ACCOUNT_ID]["events"]
        assert len(events) == 2
        assert all(e["side"] == "BUY" for e in events)
        hist = tc.get("/history", params={"account_id": ACCOUNT_ID}).json()
        assert len(hist) == 2
        assert all(r["side"] == "BUY" for r in hist)
