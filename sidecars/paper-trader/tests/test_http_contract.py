# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""HTTP contract the TS PaperAdapter and deploy qualification consume,
served by the hosted engine on the recorded real tape (see
test_hosted_engine.py for the tape and the +104.54 s print scenario)."""

from __future__ import annotations

import time

import pytest
from fastapi.testclient import TestClient

import server
from tape_feed import TapeFeed

SEED = 100.0
ACCOUNT = {"account_id": "acct-1", "starting_balance_usdc": SEED}


def at(feed: TapeFeed, seconds: float) -> int:
    return feed.frames[0][0] + int(seconds * 1e9)


@pytest.fixture
def venue_client():
    feed = TapeFeed()

    async def source(condition_id, deadline):
        if condition_id.lower() != feed.market_record["condition_id"].lower():
            from paper_engine import VenueError

            raise VenueError(422, "paper_market_unavailable", "clob_404")
        return feed.market_record

    app = server.create_app(feed=feed, market_source=source)
    with TestClient(app) as client:
        client.feed = feed
        client.play = lambda ns: client.portal.call(feed.play_until, ns)
        client.subscribe = lambda: client.portal.call(feed.subscribe, feed.iids)
        yield client


@pytest.fixture
def client(venue_client):
    venue_client.subscribe()
    venue_client.play(venue_client.feed.first_ns("book") + 1)
    return venue_client


def condition(client) -> str:
    return client.feed.market_record["condition_id"]


def token(client, k: int) -> str:
    return client.feed.market_record["tokens"][k]["token_id"]


def best(client, k: int, side: str) -> float:
    book = client.feed.book(client.feed.iids[k])
    price = book.best_bid_price() if side == "bid" else book.best_ask_price()
    return price.as_double()


def maker_body(client, k: int, price: float, cid: str = "m-1", shares: float = 10.0, **extra):
    return {
        **ACCOUNT,
        "client_order_id": cid,
        "market_id": f"prediction-market:polymarket:{condition(client)}",
        "token_id": token(client, k),
        "maker_post_only": True,
        "outcome": str(k),
        "side": "BUY",
        "size_usdc": round(shares * price, 6),
        "limit_price": price,
        "attributes": {"token_id": token(client, k), "quote_level": "l1", "orderType": "GTC", "placement": "limit"},
        **extra,
    }


def test_health_readiness_version_and_boot_header(client):
    for path in ("/healthz", "/readyz", "/version"):
        response = client.get(path)
        assert response.status_code == 200
        assert response.headers["x-paper-boot-id"] == server.BOOT_ID
    version = client.get("/version").json()
    assert version == {
        "buildSha": server.BUILD_SHA,
        "bootId": server.BOOT_ID,
        "makerAdmission": "exact-token-post-only-v1",
        "engine": "nautilus_trader",
        "engineVersion": "1.231.0",
        "queueMode": "queue_position",
    }
    assert client.get("/readyz").json()["feed"]["subscribed"] == 2


def test_idle_sidecar_is_ready(venue_client):
    assert venue_client.get("/readyz").status_code == 200


def test_maker_rests_at_bid_and_refuses_at_ask(client):
    bid, ask = best(client, 0, "bid"), best(client, 0, "ask")
    rested = client.post("/place-maker-order-v1", json=maker_body(client, 0, bid))
    assert rested.status_code == 200, rested.text
    receipt = rested.json()
    assert receipt["status"] == "open"
    assert receipt["filled_size_usdc"] == 0
    assert "fill_price" not in receipt and "total_shares" not in receipt and "fees_usdc" not in receipt
    assert receipt["client_order_id"] == "m-1"
    assert receipt["bootId"] == server.BOOT_ID
    assert receipt["order_id"].split("-")[1] == server.BOOT_ID
    assert receipt["attributes"]["tokenId"] == token(client, 0)
    assert receipt["attributes"]["post_only"] is True
    assert receipt["attributes"]["engine"] == "nautilus_trader"

    crossing = client.post("/place-maker-order-v1", json=maker_body(client, 0, ask, cid="m-2"))
    assert crossing.status_code == 422
    assert crossing.json()["detail"] == "paper_maker_admission_refused"
    assert crossing.headers["x-paper-boot-id"] == server.BOOT_ID


def test_maker_identity_refusals(client):
    bid = best(client, 0, "bid")
    wrong_token = maker_body(client, 0, bid, token_id="123", attributes={"token_id": "123"})
    assert client.post("/place-maker-order-v1", json=wrong_token).status_code == 422
    wrong_outcome = maker_body(client, 0, bid, outcome="1")
    assert client.post("/place-maker-order-v1", json=wrong_outcome).status_code == 422
    not_post_only = maker_body(client, 0, bid, maker_post_only=False)
    assert client.post("/place-maker-order-v1", json=not_post_only).json()["detail"] == "paper_maker_required"
    assert client.get("/orders", params=ACCOUNT).json() == []


def test_ordinary_order_lifecycle_like_qualification(client):
    """Deploy qualification places BUY $1 at 0.01 on the YES-named outcome,
    cancels it and reads it back."""
    placed = client.post(
        "/place-order",
        json={
            **ACCOUNT,
            "client_order_id": "q-1",
            "market_id": f"prediction-market:polymarket:{condition(client)}",
            "outcome": "Bills",
            "side": "BUY",
            "size_usdc": 1,
            "limit_price": 0.01,
        },
    )
    assert placed.status_code == 200, placed.text
    receipt = placed.json()
    order_id = receipt["order_id"]
    assert receipt["status"] == "open"
    assert receipt["attributes"]["tokenId"] == token(client, 1)
    assert receipt["attributes"]["originalSize"] == pytest.approx(100.0)
    assert client.get(f"/orders/{order_id}", params=ACCOUNT).json()["status"] == "open"
    assert [o["order_id"] for o in client.get("/orders", params=ACCOUNT).json()] == [order_id]

    canceled = client.post(f"/orders/{order_id}/cancel", params=ACCOUNT)
    assert canceled.status_code == 204
    assert canceled.headers["x-paper-boot-id"] == server.BOOT_ID
    assert client.post(f"/orders/{order_id}/cancel", params=ACCOUNT).status_code == 404
    assert client.get(f"/orders/{order_id}", params=ACCOUNT).json()["status"] == "canceled"
    assert client.get("/orders", params=ACCOUNT).json() == []


def test_unknown_and_prior_boot_order_ids(client):
    bid = best(client, 0, "bid")
    order_id = client.post("/place-maker-order-v1", json=maker_body(client, 0, bid)).json()["order_id"]
    key = order_id.split("-")[0]
    prior = f"{key}-aaaaaaaaaaaa-1"
    lost = client.get(f"/orders/{prior}", params=ACCOUNT)
    assert lost.status_code == 410
    assert lost.json()["detail"] == {"code": "simulator_state_lost", "issuedBoot": "aaaaaaaaaaaa", "currentBoot": server.BOOT_ID}
    assert client.post(f"/orders/{prior}/cancel", params=ACCOUNT).status_code == 410
    for other in (f"{key}-{server.BOOT_ID}-999", "ffffffffffffffff-aaaaaaaaaaaa-1", f"{key}-aaaaaaaaaaaa-1x", "junk"):
        assert client.get(f"/orders/{other}", params=ACCOUNT).status_code == 404
    other_account = {"account_id": "acct-2", "starting_balance_usdc": SEED}
    assert client.get(f"/orders/{order_id}", params=other_account).status_code == 404


def test_accounts_are_isolated_and_seed_is_immutable(client):
    bid = best(client, 0, "bid")
    client.post("/place-maker-order-v1", json=maker_body(client, 0, bid))
    assert client.get("/orders", params={"account_id": "acct-2", "starting_balance_usdc": SEED}).json() == []
    mismatch = client.get("/orders", params={**ACCOUNT, "starting_balance_usdc": 55.0})
    assert mismatch.status_code == 409
    balance = client.get("/balance", params={"account_id": "acct-1"}).json()
    assert balance["starting_balance"] == SEED
    assert balance["locked"] == pytest.approx(10 * bid)


def test_expired_deadline_never_places(client):
    bid = best(client, 0, "bid")
    expired = maker_body(client, 0, bid, action_deadline_at_ms=int(time.time() * 1000) - 1)
    response = client.post("/place-maker-order-v1", json=expired)
    assert response.status_code == 504
    assert response.json()["detail"] == "paper_action_expired"
    assert client.get("/orders", params=ACCOUNT).json() == []


def test_no_book_refuses_within_deadline(venue_client):
    body = {
        **ACCOUNT,
        "client_order_id": "nb",
        "market_id": f"prediction-market:polymarket:{venue_client.feed.market_record['condition_id']}",
        "outcome": "Bills",
        "side": "BUY",
        "size_usdc": 1,
        "limit_price": 0.01,
        "action_deadline_at_ms": int(time.time() * 1000) + 300,
    }
    response = venue_client.post("/place-order", json=body)
    assert response.status_code == 422
    assert response.json()["detail"] == "paper_book_unavailable"


def test_unknown_market_is_refused(client):
    body = maker_body(client, 0, 0.5, market_id="prediction-market:polymarket:0x" + "ab" * 32)
    assert client.post("/place-maker-order-v1", json=body).status_code == 422


def test_real_print_fill_reads_back_realized(client):
    """The +90 s Bills BUY at 0.43 fills on the mirrored +104.54 s print."""
    feed = client.feed
    client.play(at(feed, 90))
    placed = client.post("/place-maker-order-v1", json=maker_body(client, 1, 0.43, cid="fill-1"))
    assert placed.status_code == 200, placed.text
    order_id = placed.json()["order_id"]
    client.play(at(feed, 105))
    receipt = client.get(f"/orders/{order_id}", params=ACCOUNT).json()
    assert receipt["status"] == "filled"
    assert receipt["total_shares"] == pytest.approx(10.0)
    assert receipt["fill_price"] == pytest.approx(0.43)
    assert receipt["filled_size_usdc"] == pytest.approx(4.3)
    assert receipt["fees_usdc"] >= 0
    assert receipt["attributes"]["liquidity"][0] == "MAKER"
    history = client.get("/history", params={"account_id": "acct-1"}).json()
    assert history[0]["order_id"] == order_id
    assert client.get("/portfolio", params={"account_id": "acct-1"}).json()[0]["shares"] == pytest.approx(10.0)


def test_feed_gap_reads_unknown_not_zero(client):
    bid = best(client, 0, "bid")
    order_id = client.post("/place-maker-order-v1", json=maker_body(client, 0, bid)).json()["order_id"]
    client.portal.call(client.feed.gap)
    gap = client.get(f"/orders/{order_id}", params=ACCOUNT)
    assert gap.status_code == 503 and gap.json()["detail"] == "feed_gap_unknown"
    listed = client.get("/orders", params=ACCOUNT)
    assert listed.status_code == 503 and listed.json()["detail"] == "feed_gap_unknown"
    assert client.post(f"/orders/{order_id}/cancel", params=ACCOUNT).status_code == 204
    assert client.get("/orders", params=ACCOUNT).json() == []


def test_faulted_account_is_unavailable_others_serve(client):
    bid = best(client, 0, "bid")
    client.post("/place-maker-order-v1", json=maker_body(client, 0, bid))
    client.app.state.venue.accounts["acct-1"].faulted = "injected"
    assert client.get("/orders", params=ACCOUNT).json()["detail"] == "paper_account_faulted"
    other = {"account_id": "acct-2", "starting_balance_usdc": SEED}
    assert client.post("/place-maker-order-v1", json={**maker_body(client, 0, bid), **other}).status_code == 200
