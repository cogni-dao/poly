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
        "takerFok": "fok-max-price-v1",
        "engine": "nautilus_trader",
        "engineVersion": "1.231.0",
        "queueMode": "queue_position",
        "placeLatencyMs": 0,
        "cancelLatencyMs": 0,
        "makerRebateEnabled": False,
        "positionReconciliation": "reconcile-position-v1",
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


# ─── Taker fill-or-kill route, #603 contract (task.1791071183) ──────────────


def taker_body(client, k: int, cap: float, shares: float = 10.0, cid: str = "t-1", **extra):
    """Shape `lightLegTakeIntent` sends through `PaperAdapter`."""
    return {
        **ACCOUNT,
        "client_order_id": cid,
        "market_id": f"prediction-market:polymarket:{condition(client)}",
        "token_id": token(client, k),
        "outcome": str(k),
        "side": "BUY",
        "size_usdc": round(shares * cap, 2),
        "limit_price": cap,
        "attributes": {
            "token_id": token(client, k),
            "condition_id": condition(client),
            "placement": "market_fok",
            "orderType": "FOK",
            "allow_taker": True,
            "light_leg_take": True,
        },
        **extra,
    }


def test_taker_fok_fills_whole_under_cap_with_taker_fee(client):
    client.play(at(client.feed, 60))
    assert best(client, 1, "ask") == 0.45
    placed = client.post("/place-taker-fok-v1", json=taker_body(client, 1, 0.46))
    assert placed.status_code == 200, placed.text
    receipt = placed.json()
    assert receipt["status"] == "filled"
    assert receipt["client_order_id"] == "t-1"
    assert receipt["total_shares"] == pytest.approx(10.0)
    assert receipt["fill_price"] == pytest.approx(0.45) and receipt["fill_price"] <= 0.46
    assert receipt["filled_size_usdc"] == pytest.approx(4.5)
    assert receipt["fees_usdc"] == pytest.approx(10 * 0.05 * 0.45 * 0.55, abs=1e-5)
    attrs = receipt["attributes"]
    assert attrs["tokenId"] == token(client, 1)
    assert attrs["placement"] == "market_fok" and attrs["taker"] is True
    assert attrs["liquidity"] == ["TAKER"] and "post_only" not in attrs
    assert receipt["bootId"] == server.BOOT_ID
    got = client.get(f"/orders/{receipt['order_id']}", params=ACCOUNT)
    assert got.status_code == 200 and got.json()["status"] == "filled"
    assert client.get("/orders", params=ACCOUNT).json() == []


def test_taker_fok_without_enough_at_cap_is_409_and_spends_nothing(client):
    client.play(at(client.feed, 60))
    rich = {"account_id": "whale", "starting_balance_usdc": 500_000.0}
    top = client.feed.book(client.feed.iids[1]).asks()[0].size()
    short = client.post("/place-taker-fok-v1", json={**taker_body(client, 1, 0.45, shares=top + 50), **rich})
    assert short.status_code == 409
    assert short.json()["detail"] == "fok_no_match"
    below = client.post("/place-taker-fok-v1", json=taker_body(client, 1, 0.44))
    assert below.status_code == 409 and below.json()["detail"] == "fok_no_match"
    assert client.get("/balance", params={"account_id": "whale"}).json()["cash"] == pytest.approx(500_000.0)
    assert client.get("/balance", params={"account_id": "acct-1"}).json()["cash"] == pytest.approx(SEED)


def test_taker_fok_refusals_are_422_before_the_engine(client):
    client.play(at(client.feed, 60))
    attrs = taker_body(client, 1, 0.46)["attributes"]
    for over in (
        {"side": "SELL"},
        {"limit_price": 1.0},
        {"token_id": None},
        {"maker_post_only": True},
        {"token_id": token(client, 0)},
        {"outcome": "0"},
        {"outcome": "Bears"},
        {"attributes": {**attrs, "placement": "limit"}},
        {"attributes": {**attrs, "orderType": "GTC"}},
        {"attributes": {**attrs, "condition_id": "0x" + "ab" * 32}},
        {"limit_price": 0.455},
    ):
        refused = client.post("/place-taker-fok-v1", json=taker_body(client, 1, 0.46, **over))
        assert refused.status_code == 422, (over, refused.text)
        assert refused.json()["detail"] == "paper_taker_admission_refused", over
    assert client.get("/balance", params={"account_id": "acct-1"}).json()["cash"] == pytest.approx(SEED)


def test_taker_fok_over_free_balance_is_422_insufficient_balance(client):
    client.play(at(client.feed, 60))
    broke = client.post("/place-taker-fok-v1", json=taker_body(client, 1, 0.46, shares=1000.0))
    assert broke.status_code == 422
    assert broke.json()["detail"] == "insufficient_balance"


# ─── Slice 2a live arrival latency & deployment ENV contract (bug.5351) ─────


def test_version_reports_configured_latency_and_rebate_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PAPER_PLACE_LATENCY_MS", "170")
    monkeypatch.setenv("PAPER_CANCEL_LATENCY_MS", "40")
    monkeypatch.setenv("PAPER_MAKER_REBATE_ENABLED", "false")
    feed = TapeFeed()
    app = server.create_app(feed=feed, market_source=lambda c, d: feed.market_record)
    with TestClient(app) as client:
        v = client.get("/version").json()
        assert v["placeLatencyMs"] == 170
        assert v["cancelLatencyMs"] == 40
        assert v["makerRebateEnabled"] is False


def test_dockerfile_sets_calibrated_live_paper_env():
    from pathlib import Path

    import conftest

    dockerfile_path = Path(__file__).resolve().parent.parent / "Dockerfile"
    if dockerfile_path.is_file():
        dockerfile = dockerfile_path.read_text()
        for expected in (
            "ENV PAPER_QUEUE_POSITION=true",
            "ENV PAPER_PLACE_LATENCY_MS=170",
            "ENV PAPER_CANCEL_LATENCY_MS=40",
            "ENV PAPER_MAKER_REBATE_ENABLED=false",
        ):
            assert expected in dockerfile
    else:
        assert conftest.INITIAL_RUNTIME_ENV == {
            "PAPER_QUEUE_POSITION": "true",
            "PAPER_PLACE_LATENCY_MS": "170",
            "PAPER_CANCEL_LATENCY_MS": "40",
            "PAPER_MAKER_REBATE_ENABLED": "false",
        }


def test_catalog_mode_rejects_nonzero_latency_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", "/tmp/unused")
    for var in ("PAPER_PLACE_LATENCY_MS", "PAPER_CANCEL_LATENCY_MS"):
        monkeypatch.setenv("PAPER_PLACE_LATENCY_MS", "0")
        monkeypatch.setenv("PAPER_CANCEL_LATENCY_MS", "0")
        monkeypatch.setenv(var, "40")
        with pytest.raises(ValueError, match="PAPER_FEED=catalog"):
            with TestClient(server.create_app(feed=TapeFeed())):
                pass


def test_live_place_pre_flight_deadline_expires_without_mutation(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PAPER_PLACE_LATENCY_MS", "250")
    feed = TapeFeed()

    async def source(_cid, _deadline):
        return feed.market_record

    with TestClient(server.create_app(feed=feed, market_source=source)) as client:
        client.feed = feed
        client.portal.call(feed.subscribe, feed.iids)
        client.portal.call(feed.play_until, feed.first_ns("book") + 1)
        started = time.monotonic()
        resp = client.post(
            "/place-maker-order-v1",
            json=maker_body(client, 0, best(client, 0, "bid"), action_deadline_at_ms=int(time.time() * 1000) + 100),
        )
        elapsed = time.monotonic() - started
        assert resp.status_code == 504 and resp.json()["detail"] == "paper_action_expired"
        assert elapsed < 0.20
        assert client.get("/orders", params=ACCOUNT).json() == []


def test_live_place_post_transit_gap_returns_422_book_unavailable(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PAPER_PLACE_LATENCY_MS", "80")
    feed = TapeFeed()

    async def source(_cid, _deadline):
        return feed.market_record

    orig_sleep = server.asyncio.sleep
    triggered = False

    async def gap_during_sleep(delay: float):
        nonlocal triggered
        if 0.05 <= delay < 1.0 and not triggered:
            triggered = True
            feed.gap()
            await orig_sleep(0)
            return
        await orig_sleep(delay)

    monkeypatch.setattr(server.asyncio, "sleep", gap_during_sleep)
    with TestClient(server.create_app(feed=feed, market_source=source)) as client:
        client.feed = feed
        client.portal.call(feed.subscribe, feed.iids)
        client.portal.call(feed.play_until, feed.first_ns("book") + 1)
        resp = client.post("/place-maker-order-v1", json=maker_body(client, 0, best(client, 0, "bid")))
        assert triggered
        assert resp.status_code == 422 and resp.json()["detail"] == "paper_maker_admission_refused"
        assert client.get("/orders", params=ACCOUNT).json() == []

    # Ordinary /place-order surfaces the raw paper_book_unavailable code after a transit gap.
    feed2 = TapeFeed()
    triggered2 = False

    async def source2(_cid, _deadline):
        return feed2.market_record

    async def gap_during_sleep2(delay: float):
        nonlocal triggered2
        if 0.05 <= delay < 1.0 and not triggered2:
            triggered2 = True
            feed2.gap()
            await orig_sleep(0)
            return
        await orig_sleep(delay)

    monkeypatch.setattr(server.asyncio, "sleep", gap_during_sleep2)
    with TestClient(server.create_app(feed=feed2, market_source=source2)) as client2:
        client2.feed = feed2
        client2.portal.call(feed2.subscribe, feed2.iids)
        client2.portal.call(feed2.play_until, feed2.first_ns("book") + 1)
        ord_body = maker_body(client2, 0, best(client2, 0, "bid"), cid="ord-gap")
        ord_body["maker_post_only"] = False
        resp2 = client2.post("/place-order", json=ord_body)
        assert triggered2
        assert resp2.status_code == 422 and resp2.json()["detail"] == "paper_book_unavailable"
        assert client2.get("/orders", params=ACCOUNT).json() == []


def test_live_cancel_pending_fill_during_transit_sleep(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PAPER_PLACE_LATENCY_MS", "0")
    monkeypatch.setenv("PAPER_CANCEL_LATENCY_MS", "80")
    monkeypatch.setenv("PAPER_MAKER_REBATE_ENABLED", "false")
    feed = TapeFeed()

    async def source(_cid, _deadline):
        return feed.market_record

    orig_sleep = server.asyncio.sleep
    swept = False

    async def sweep_during_cancel_sleep(delay: float):
        nonlocal swept
        if 0.05 <= delay < 1.0 and not swept:
            swept = True
            feed.play_until(at(feed, 105))
            await orig_sleep(0)
            return
        await orig_sleep(delay)

    monkeypatch.setattr(server.asyncio, "sleep", sweep_during_cancel_sleep)
    with TestClient(server.create_app(feed=feed, market_source=source)) as client:
        client.feed = feed
        client.portal.call(feed.subscribe, feed.iids)
        client.portal.call(feed.play_until, at(feed, 90))
        placed = client.post("/place-maker-order-v1", json=maker_body(client, 1, 0.43, cid="cpf-1"))
        assert placed.status_code == 200, placed.text
        order_id = placed.json()["order_id"]
        cancel_resp = client.post(f"/orders/{order_id}/cancel", params=ACCOUNT)
        assert swept
        assert cancel_resp.status_code == 404
        receipt = client.get(f"/orders/{order_id}", params=ACCOUNT).json()
        assert receipt["status"] == "filled"
        assert "maker_rebate_usdc" not in receipt["attributes"]
        assert client.get("/balance", params={"account_id": "acct-1"}).json()["cash"] == pytest.approx(SEED - 4.3)


# ─── Restart position reconciliation (bug.5372) ─────────────────────────────


def _make_tape_client(feed: TapeFeed):
    async def source(condition_id, deadline):
        return feed.market_record

    return server.create_app(feed=feed, market_source=source)


def test_restart_reconcile_allows_post_only_sell_and_prevents_double_sell(monkeypatch: pytest.MonkeyPatch):
    # Boot 1: fill a 10-share BUY on Bills (token 1) at 0.43.
    feed1 = TapeFeed()
    boot1 = "111111111111"
    monkeypatch.setattr(server, "BOOT_ID", boot1)
    with TestClient(_make_tape_client(feed1)) as c1:
        c1.feed = feed1
        c1.portal.call(feed1.subscribe, feed1.iids)
        c1.portal.call(feed1.play_until, at(feed1, 90))
        buy = c1.post("/place-maker-order-v1", json=maker_body(c1, 1, 0.43, cid="b1-buy", shares=10.0))
        assert buy.status_code == 200, buy.text
        c1.portal.call(feed1.play_until, at(feed1, 105))
        assert c1.get(f"/orders/{buy.json()['order_id']}", params=ACCOUNT).json()["status"] == "filled"
        assert c1.get("/portfolio", params={"account_id": "acct-1"}).json()[0]["shares"] == pytest.approx(10.0)

    # Boot 2 (simulated restart): fresh in-memory engine loses Boot 1 position.
    feed2 = TapeFeed()
    boot2 = "222222222222"
    monkeypatch.setattr(server, "BOOT_ID", boot2)
    with TestClient(_make_tape_client(feed2)) as c2:
        c2.feed = feed2
        c2.portal.call(feed2.subscribe, feed2.iids)
        c2.portal.call(feed2.play_until, at(feed2, 60))
        bears_bid = best(c2, 0, "bid")
        bears_ask = best(c2, 0, "ask")
        sell_px = max(bears_ask, round(bears_bid + 0.01, 4))

        def sell_body(cid: str, shares: float = 10.0):
            body = maker_body(c2, 0, sell_px, cid=cid, shares=shares)
            body["side"] = "SELL"
            return body

        # Without reconciliation, REDUCE_ONLY SELL is refused 422.
        refused = c2.post("/place-maker-order-v1", json=sell_body("pre-recon-sell"))
        assert refused.status_code == 422
        assert refused.json()["detail"] == "paper_maker_admission_refused"

        # Reconcile prior-boot held 10 shares of Bears (token 0).
        recon_payload = {
            **ACCOUNT,
            "expected_boot_id": boot2,
            "market_id": f"prediction-market:polymarket:{condition(c2)}",
            "token_id": token(c2, 0),
            "shares": 10.0,
            "avg_price": 0.50,
        }
        r1 = c2.post("/reconcile-position-v1", json=recon_payload)
        assert r1.status_code == 200, r1.text
        assert r1.json() == {"bootId": boot2, "reconciled": True, "alreadyReconciled": False, "shares": pytest.approx(10.0)}

        # Second reconcile call on same boot is idempotent (no doubling).
        r2 = c2.post("/reconcile-position-v1", json=recon_payload)
        assert r2.status_code == 200, r2.text
        assert r2.json() == {"bootId": boot2, "reconciled": False, "alreadyReconciled": True, "shares": pytest.approx(10.0)}
        assert c2.get("/portfolio", params={"account_id": "acct-1"}).json()[0]["shares"] == pytest.approx(10.0)

        # Synthetic hydration creates zero fake receipts or history rows.
        assert c2.get("/orders", params=ACCOUNT).json() == []
        assert c2.get("/history", params={"account_id": "acct-1"}).json() == []

        # Post-only SELL now rests, fills on the +104.54s Bears BUYER print with 0 maker fee, and flattens.
        sell_resp = c2.post("/place-maker-order-v1", json=sell_body("post-recon-sell"))
        assert sell_resp.status_code == 200, sell_resp.text
        sell_oid = sell_resp.json()["order_id"]
        c2.portal.call(feed2.play_until, feed2.frames[-1][0])
        sell_receipt = c2.get(f"/orders/{sell_oid}", params=ACCOUNT).json()
        assert sell_receipt["status"] == "filled"
        assert sell_receipt["total_shares"] == pytest.approx(10.0)
        assert sell_receipt["fees_usdc"] == 0.0
        assert sell_receipt["attributes"]["liquidity"] == ["MAKER"]
        assert c2.get("/portfolio", params={"account_id": "acct-1"}).json() == []

        # Re-calling reconcile after close must NOT reopen the position; second SELL stays refused (NEVER_SHORT).
        r3 = c2.post("/reconcile-position-v1", json=recon_payload)
        assert r3.status_code == 200
        assert r3.json() == {"bootId": boot2, "reconciled": False, "alreadyReconciled": True, "shares": 0.0}
        second_sell = c2.post("/place-maker-order-v1", json=sell_body("after-close-sell"))
        assert second_sell.status_code == 422
        assert second_sell.json()["detail"] == "paper_maker_admission_refused"


def test_reconcile_position_validation_flat_and_boot_mismatch(client):
    cid = condition(client)
    tok = token(client, 0)
    base = {
        **ACCOUNT,
        "market_id": f"prediction-market:polymarket:{cid}",
        "token_id": tok,
        "shares": 5.0,
        "avg_price": 0.45,
    }
    mismatch = client.post("/reconcile-position-v1", json={**base, "expected_boot_id": "aaaaaaaaaaaa"})
    assert mismatch.status_code == 409 and mismatch.json()["detail"] == "boot_id_mismatch"
    portfolio_after_mismatch = client.get("/portfolio", params={"account_id": "acct-1"})
    assert portfolio_after_mismatch.status_code == 404
    assert portfolio_after_mismatch.json()["detail"] == "account_not_found"

    for bad in (
        {**base, "expected_boot_id": "not-hex"},
        {**base, "shares": -1.0},
        {**base, "shares": True},
        {**base, "avg_price": None},
        {**base, "avg_price": 0.0},
        {**base, "avg_price": 1.0},
        {**base, "avg_price": True},
        {**base, "token_id": "unknown-token"},
        {**base, "extra_field": 1},
    ):
        resp = client.post("/reconcile-position-v1", json=bad)
        assert resp.status_code == 422, (bad, resp.text)

    # Reconciling flat (shares=0) succeeds and keeps NEVER_SHORT active.
    flat = client.post("/reconcile-position-v1", json={**ACCOUNT, "market_id": f"prediction-market:polymarket:{cid}", "token_id": tok, "shares": 0.0})
    assert flat.status_code == 200 and flat.json() == {"bootId": server.BOOT_ID, "reconciled": True, "alreadyReconciled": False, "shares": 0.0}
    sell_body = maker_body(client, 0, best(client, 0, "ask"), cid="flat-sell", shares=5.0)
    sell_body["side"] = "SELL"
    assert client.post("/place-maker-order-v1", json=sell_body).status_code == 422
