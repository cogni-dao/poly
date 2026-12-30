# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""Catalog replay server mode (task.1791071264, poly-rsi-mvp M2b).

Tests `PAPER_FEED=live|catalog`, fail-closed startup validation, disabled
recorder/slate in catalog mode, zero external CLOB calls, monotonic
`POST /replay/advance-v1`, `GET /replay/state-v1` top-of-book snapshots,
deterministic maker fills across two identical runs, and clean `Venue` reset
across a simulated `boot_start` boundary.
"""

from __future__ import annotations

from collections import deque
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi.testclient import TestClient

import server
from tape_feed import TapeFeed
from test_replay_tape import SHIFT_NS, Session

ACCOUNT = {"account_id": "replay-acct", "starting_balance_usdc": 100.0}


def _record_tape(tmp_path: Path, boot: str = "aaaaaaaaaaaa", shift_ns: int = 0) -> tuple[Path, str, list[str], int, int]:
    """Record the real NFL fixture tape into `<tmp>/test/<boot>/`."""
    with Session(tmp_path, boot, shift_ns=shift_ns) as s:
        s.play(s.feed.frames[-1][0])
        return s.root, s.cond, list(s.tokens), s.feed.frames[0][0], s.feed.frames[-1][0]


def _maker_body(cond: str, token_id: str, outcome: str, price: float, cid: str, shares: float = 10.0) -> dict[str, Any]:
    return {
        **ACCOUNT,
        "client_order_id": cid,
        "market_id": f"prediction-market:polymarket:{cond}",
        "token_id": token_id,
        "maker_post_only": True,
        "outcome": outcome,
        "side": "BUY",
        "size_usdc": round(shares * price, 6),
        "limit_price": price,
        "attributes": {"token_id": token_id, "orderType": "GTC", "placement": "limit"},
    }


def _run_deterministic_fill(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, root: Path, cond: str, tokens: list[str], t0: int) -> dict[str, Any]:
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.setenv("DEPLOY_ENVIRONMENT", "preview")
    monkeypatch.setenv("PAPER_RECORD_SLATE", "true")
    monkeypatch.setenv("PAPER_RECORD_URI", f"file://{tmp_path / 'should-not-record'}")

    async def forbid_clob(*_a: Any, **_kw: Any) -> Any:
        raise AssertionError("clob_market_source must never be called in catalog mode")

    monkeypatch.setattr(server, "clob_market_source", forbid_clob)
    app = server.create_app()
    with TestClient(app) as client:
        assert client.get("/readyz").status_code == 200
        assert client.get("/healthz").status_code == 200
        assert client.get("/version").status_code == 200
        # Non-replay routes are gated with 404 catalog_mode_disabled in catalog mode.
        assert app.state.venue.recorder.enabled is False
        assert app.state.venue.recorder.reason == "catalog_mode"
        rec_resp = client.get("/recorder-v1")
        assert rec_resp.status_code == 404
        assert rec_resp.json() == {"detail": "catalog_mode_disabled"}
        assert app.state.venue.slate is None

        adv = client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000})
        assert adv.status_code == 200, adv.text
        adv_body = adv.json()
        assert set(adv_body) == {
            "now_ns",
            "boot_id",
            "exhausted",
            "instrument_updates",
            "book_resets",
            "tape_gap_count",
            "read_error_count",
        }
        assert adv_body["now_ns"] == t0 + 90 * 1_000_000_000
        assert adv_body["boot_id"] == "aaaaaaaaaaaa"
        assert adv_body["read_error_count"] == 0
        assert adv_body["tape_gap_count"] == 0
        assert adv_body["exhausted"] is False

        state = client.get("/replay/state-v1").json()
        assert set(state) == {"now_ns", "boot_id", "exhausted", "subscribed", "books"}
        assert state["now_ns"] == t0 + 90 * 1_000_000_000
        assert state["boot_id"] == "aaaaaaaaaaaa"
        assert state["exhausted"] is False
        assert len(state["subscribed"]) == 2
        assert len(state["books"]) == 2
        for snap in state["books"].values():
            assert {"bid", "ask", "bid_size", "ask_size", "bid_depth_2c", "epoch"} == set(snap)
            assert snap["bid"] is not None and snap["ask"] is not None
            assert snap["bid_depth_2c"] is not None
            assert snap["bid_depth_2c"] >= snap["bid_size"]

        placed = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "Bills", 0.43, "det-1"))
        assert placed.status_code == 200, placed.text
        placed_body = placed.json()
        order_id = placed_body["order_id"]
        assert placed.headers["x-paper-boot-id"] == placed_body["bootId"]
        assert placed_body["bootId"] == order_id.split("-")[1]
        assert not (tmp_path / "should-not-record").exists()

        target_ms = (t0 + 105 * 1_000_000_000) // 1_000_000 + 1
        adv2 = client.post("/replay/advance-v1", json={"until_ms": target_ms})
        assert adv2.status_code == 200, adv2.text
        assert adv2.json()["now_ns"] == target_ms * 1_000_000

        receipt = client.get(f"/orders/{order_id}", params=ACCOUNT).json()
        assert receipt["status"] == "filled"
        assert receipt["total_shares"] == pytest.approx(10.0)
        assert receipt["fill_price"] == pytest.approx(0.43)
        assert receipt["filled_size_usdc"] == pytest.approx(4.3)
        assert receipt["attributes"]["liquidity"][0] == "MAKER"
        return {
            "order_id": order_id,
            "bootId": receipt["bootId"],
            "status": receipt["status"],
            "total_shares": receipt["total_shares"],
            "fill_price": receipt["fill_price"],
            "filled_size_usdc": receipt["filled_size_usdc"],
            "fees_usdc": receipt["fees_usdc"],
            "balance": client.get("/balance", params={"account_id": ACCOUNT["account_id"]}).json(),
        }


def test_live_mode_returns_404_for_replay_endpoints(monkeypatch: pytest.MonkeyPatch):
    for value in (None, "", "live"):
        if value is None:
            monkeypatch.delenv("PAPER_FEED", raising=False)
        else:
            monkeypatch.setenv("PAPER_FEED", value)
        feed = TapeFeed()
        app = server.create_app(feed=feed, market_source=lambda c, d: None)
        with TestClient(app) as client:
            assert client.post("/replay/advance-v1", json={"until_ns": 1}).status_code == 404
            assert client.post("/replay/advance-v1", json={}).status_code == 404
            assert client.post("/replay/advance-v1", content=b"{bad", headers={"content-type": "application/json"}).status_code == 404
            assert client.get("/replay/state-v1").status_code == 404


def test_invalid_feed_and_catalog_env_fail_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PAPER_FEED", "bogus")
    with pytest.raises(ValueError, match="invalid PAPER_FEED"):
        with TestClient(server.create_app()):
            pass

    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.delenv("PAPER_CATALOG_ROOTS", raising=False)
    with pytest.raises(ValueError, match="PAPER_CATALOG_ROOTS"):
        with TestClient(server.create_app()):
            pass

    monkeypatch.setenv("PAPER_CATALOG_ROOTS", " , ")
    with pytest.raises(ValueError, match="PAPER_CATALOG_ROOTS"):
        with TestClient(server.create_app()):
            pass

    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(tmp_path))
    monkeypatch.setenv("PAPER_CATALOG_STORAGE_OPTIONS", '{"secret":"super-secret-value"')
    with pytest.raises(ValueError, match="must be valid JSON") as exc_info:
        with TestClient(server.create_app()):
            pass
    assert "super-secret-value" not in str(exc_info.value)
    assert exc_info.value.__cause__ is None

    monkeypatch.setenv("PAPER_CATALOG_STORAGE_OPTIONS", "[]")
    with pytest.raises(ValueError, match="JSON object"):
        with TestClient(server.create_app()):
            pass

    empty_dir = tmp_path / "empty"
    empty_dir.mkdir()
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(empty_dir))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    with pytest.raises(ValueError, match="no catalog tape roots"):
        with TestClient(server.create_app()):
            pass


def test_catalog_mode_validation_backwards_clock_and_deterministic_fills(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, t0, _t_end = _record_tape(tmp_path / "tape")

    run1 = _run_deterministic_fill(tmp_path / "r1", monkeypatch, root, cond, tokens, t0)
    run2 = _run_deterministic_fill(tmp_path / "r2", monkeypatch, root, cond, tokens, t0)
    assert run1 == run2

    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    app = server.create_app()
    with TestClient(app) as client:
        # Both/neither/negative/bool/extra/invalid_json rejected with 422.
        for bad in (
            {},
            {"until_ns": 10, "until_ms": 1},
            {"until_ns": -1},
            {"until_ms": -5},
            {"until_ns": True},
            {"until_ms": False},
            {"until_ns": 1.5},
            {"until_ns": 10, "typo": 1},
        ):
            assert client.post("/replay/advance-v1", json=bad).status_code == 422, bad
        assert client.post("/replay/advance-v1", content=b"{bad", headers={"content-type": "application/json"}).status_code == 422

        # Before any events replay, GET /replay/state-v1 shows empty books cleanly.
        empty_state = client.get("/replay/state-v1")
        assert empty_state.status_code == 200
        assert empty_state.json()["books"] == {}

        # Order before raw_book fails fast (no 10s hang) with 422.
        early = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[0], "0", 0.50, "early"))
        assert early.status_code == 422
        assert early.json()["detail"] == "paper_maker_admission_refused"
        assert cond not in app.state.venue.subscribed

        # Backwards clock rejected with 400.
        assert client.post("/replay/advance-v1", json={"until_ns": t0 + 10_000}).status_code == 200
        assert client.post("/replay/advance-v1", json={"until_ns": t0}).status_code == 400


def test_catalog_mode_resets_venue_on_simulated_boot_start_boundary(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root_a, cond, tokens, t0_a, t_end_a = _record_tape(tmp_path / "a", boot="aaaaaaaaaaaa")
    root_b, _cond_b, _tokens_b, t0_b, t_end_b = _record_tape(tmp_path / "b", boot="bbbbbbbbbbbb", shift_ns=SHIFT_NS)

    # Inject a second `boot_start` marker inside root_a after t0+95s to exercise
    # same-root restart reset as well as multi-root boot switching.
    (mpath,) = (root_a / "tables" / "feed_markers").glob("*.parquet")
    schema = pq.read_table(mpath).schema
    rows = pq.read_table(mpath).to_pylist()
    restart_ts = t0_a + 95 * 1_000_000_000
    restart = {**rows[0], "seq": 10**6, "ts_ns": restart_ts, "kind": "boot_start", "instrument_id": None, "detail": None}
    pq.write_table(pa.Table.from_pylist([*rows, restart], schema=schema), mpath)

    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", f"{root_b},{root_a}")
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    app = server.create_app()
    with TestClient(app) as client:
        assert client.post("/replay/advance-v1", json={"until_ns": t0_a + 90 * 1_000_000_000}).status_code == 200
        placed = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "1", 0.43, "before-boot"))
        assert placed.status_code == 200, placed.text
        oid = placed.json()["order_id"]
        boot0 = placed.headers["x-paper-boot-id"]
        assert placed.json()["bootId"] == boot0
        assert client.get("/orders", params=ACCOUNT).json()[0]["order_id"] == oid

        # Cross the injected same-root boot_start marker: Venue resets cleanly
        # with a distinct deterministic bootId (no order_id collision, 410 lost).
        after_restart = client.post("/replay/advance-v1", json={"until_ns": restart_ts})
        assert after_restart.status_code == 200
        boot1 = after_restart.headers["x-paper-boot-id"]
        assert boot1 != boot0
        assert client.get("/orders", params=ACCOUNT).json() == []
        lost = client.get(f"/orders/{oid}", params=ACCOUNT)
        assert lost.status_code == 410
        assert lost.json()["detail"] == {"code": "simulator_state_lost", "issuedBoot": boot0, "currentBoot": boot1}
        assert client.post(f"/orders/{oid}/cancel", params=ACCOUNT).status_code == 410

        # A new order after crossing into root_b mints a distinct order_id
        # (no silent collision) and prior order still answers 410.
        to_b_ready = client.post("/replay/advance-v1", json={"until_ns": t0_b + 90 * 1_000_000_000})
        assert to_b_ready.status_code == 200
        boot2 = to_b_ready.headers["x-paper-boot-id"]
        assert boot2 not in (boot0, boot1)
        assert client.get(f"/orders/{oid}", params=ACCOUNT).status_code == 410
        placed_b = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "1", 0.43, "in-boot-b"))
        assert placed_b.status_code == 200, placed_b.text
        assert placed_b.json()["order_id"] != oid
        assert placed_b.json()["bootId"] == boot2

        # Exhaust root_b cleanly.
        to_b = client.post("/replay/advance-v1", json={"until_ns": t_end_b + 1})
        assert to_b.status_code == 200
        body = to_b.json()
        assert body["boot_id"] == "bbbbbbbbbbbb"
        assert body["exhausted"] is True
        assert t0_b > t_end_a


def test_catalog_mode_gates_non_replay_routes_and_leaves_live_mode_untouched(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, _cond, _tokens, _t0, _t_end = _record_tape(tmp_path / "tape")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.delenv("PAPER_CATALOG_MAX_ACCOUNTS", raising=False)
    with TestClient(server.create_app()) as client:
        for method, path in (
            ("GET", "/recorder-v1"),
            ("POST", "/reconcile-position-v1"),
            ("POST", "/place-order"),
            ("GET", "/portfolio"),
            ("GET", "/docs"),
            ("GET", "/openapi.json"),
            ("GET", "/redoc"),
            ("GET", "/docs/oauth2-redirect"),
            ("GET", "/unknown-route"),
            ("GET", "/replay/advance-v1"),
            ("POST", "/healthz"),
            ("GET", "/orders/a/b"),
        ):
            resp = client.request(method, path)
            assert resp.status_code == 404, (method, path, resp.text)
            assert resp.json() == {"detail": "catalog_mode_disabled"}
            assert "x-paper-boot-id" in resp.headers
        # Taker FOK route is allowlisted in catalog mode (invalid empty body -> 422, not 404 catalog_mode_disabled).
        taker_open = client.post("/place-taker-fok-v1")
        assert taker_open.status_code == 422, taker_open.text
        assert client.post("/place-taker-fok-v1/").status_code == 422
        assert client.get("/healthz").status_code == 200
        assert client.get("/readyz").status_code == 200
        assert client.get("/version").status_code == 200
        assert "positionReconciliation" not in client.get("/version").json()
        assert client.get("/replay/state-v1").status_code == 200

    # Live mode routes stay untouched.
    monkeypatch.setenv("PAPER_FEED", "live")
    monkeypatch.setenv("PAPER_CATALOG_MAX_ACCOUNTS", "not-a-number")
    live_app = server.create_app(feed=TapeFeed(), market_source=lambda c, d: None)
    with TestClient(live_app) as client:
        assert client.get("/recorder-v1").status_code == 200
        assert client.get("/openapi.json").status_code == 200
        assert client.get("/portfolio", params={"account_id": "missing"}).json() == {"detail": "account_not_found"}


def test_catalog_mode_enforces_max_accounts_and_rejects_invalid_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, t0, _t_end = _record_tape(tmp_path / "tape")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)

    for bad in ("0", "-1", "2.5", "abc", "²", "٢", "０"):
        monkeypatch.setenv("PAPER_CATALOG_MAX_ACCOUNTS", bad)
        with pytest.raises(ValueError, match="PAPER_CATALOG_MAX_ACCOUNTS"):
            with TestClient(server.create_app()):
                pass

    monkeypatch.setenv("PAPER_CATALOG_MAX_ACCOUNTS", "2")
    with TestClient(server.create_app()) as client:
        assert client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000}).status_code == 200

        def place_for(acct: str, cid: str) -> Any:
            body = _maker_body(cond, tokens[1], "Bills", 0.43, cid)
            body["account_id"] = acct
            return client.post("/place-maker-order-v1", json=body)

        assert place_for("acct-1", "c1").status_code == 200
        assert place_for("acct-2", "c2").status_code == 200
        # Third distinct account hits 429 account_limit_exceeded.
        third = place_for("acct-3", "c3")
        assert third.status_code == 429, third.text
        assert third.json() == {"detail": "account_limit_exceeded"}
        # Existing account remains accessible.
        assert place_for("acct-1", "c1b").status_code == 200
        assert client.get("/orders", params={"account_id": "acct-1", "starting_balance_usdc": 100.0}).status_code == 200
        assert client.get("/orders", params={"account_id": "acct-3", "starting_balance_usdc": 100.0}).status_code == 429


def test_catalog_mode_maps_maker_free_balance_refusal_to_insufficient_balance(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, t0, _t_end = _record_tape(tmp_path / "tape")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.delenv("PAPER_CATALOG_MAX_ACCOUNTS", raising=False)
    with TestClient(server.create_app()) as client:
        assert client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000}).status_code == 200
        body = _maker_body(cond, tokens[1], "Bills", 0.43, "c-over")
        body["starting_balance_usdc"] = 10.0
        body["size_usdc"] = 50.0
        r = client.post("/place-maker-order-v1", json=body)
        assert r.status_code == 422, r.text
        assert r.json() == {"detail": "insufficient_balance"}


def test_live_mode_keeps_paper_maker_admission_refused_on_free_balance(monkeypatch: pytest.MonkeyPatch):
    from paper_engine import VenueError

    async def _raise_free_balance(*_a: Any, **_kw: Any) -> Any:
        raise VenueError(422, "paper_order_refused", "DENIED: FREE_BALANCE insufficient")

    monkeypatch.setenv("PAPER_FEED", "live")
    monkeypatch.setattr(server.Venue, "market", _raise_free_balance)
    cond = "0x" + "1" * 64
    app = server.create_app(feed=TapeFeed(), market_source=lambda c, d: {"condition_id": c, "tokens": [{"token_id": "t1", "outcome": "Yes"}]})
    with TestClient(app) as client:
        r = client.post("/place-maker-order-v1", json=_maker_body(cond, "t1", "Yes", 0.5, "c-live-over"))
        assert r.status_code == 422, r.text
        assert r.json() == {"detail": "paper_maker_admission_refused"}


def test_bid_depth_within_2c_cutoff_and_invalid_levels():
    class _Px:
        def __init__(self, val: float) -> None:
            self._val = val

        def as_double(self) -> float:
            return self._val

    class _Lvl:
        def __init__(self, px: float, sz: float) -> None:
            self.price = _Px(px)
            self._sz = sz

        def size(self) -> float:
            return self._sz

    class _Book:
        def __init__(self, rows: list[tuple[float, float]]) -> None:
            self._rows = [_Lvl(px, sz) for px, sz in rows]

        def bids(self) -> list[_Lvl]:
            return self._rows

    # Exact 2c cutoff included (0.48), deeper excluded (0.479), NaN/inf/zero/negative ignored.
    book = _Book([
        (0.50, 10.0),
        (0.49, 20.0),
        (0.48, 30.0),
        (0.479, 999.0),
        (0.495, float("nan")),
        (0.495, float("inf")),
        (0.495, 0.0),
        (0.495, -5.0),
    ])
    assert server._bid_depth_within_2c(book, 0.50) == pytest.approx(60.0)
    # Invalid / absent best bid returns None.
    assert server._bid_depth_within_2c(book, None) is None
    assert server._bid_depth_within_2c(book, float("nan")) is None
    assert server._bid_depth_within_2c(book, float("inf")) is None
    # All invalid/non-positive levels return 0.0.
    empty_valid = _Book([(0.50, 0.0), (0.50, -1.0), (0.50, float("nan"))])
    assert server._bid_depth_within_2c(empty_valid, 0.50) == 0.0


def test_book_levels_within_band_and_opt_in_wire_contract(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from catalog_feed import book_levels_within_band

    class _Px:
        def __init__(self, val: float) -> None:
            self._val = val

        def as_double(self) -> float:
            return self._val

    class _Lvl:
        def __init__(self, px: float, sz: float) -> None:
            self.price = _Px(px)
            self._sz = sz

        def size(self) -> float:
            return self._sz

    class _BandBook:
        def __init__(self, bids: list[tuple[float, float]], asks: list[tuple[float, float]]) -> None:
            self._bids = [_Lvl(p, s) for p, s in bids]
            self._asks = [_Lvl(p, s) for p, s in asks]

        def best_bid_price(self):
            return self._bids[0].price if self._bids else None

        def best_ask_price(self):
            return self._asks[0].price if self._asks else None

        def bids(self):
            return self._bids

        def asks(self):
            return self._asks

    book = _BandBook(
        [(0.49, 10.0), (float("nan"), 5.0), (0.46, 20.0), (0.45, 99.0), (0.48, 0.0)],
        [(0.51, 15.0), (0.54, 25.0), (0.55, 99.0)],
    )
    bids, asks = book_levels_within_band(book, 4.0)
    assert bids == [{"price": 0.49, "size": 10.0}, {"price": 0.46, "size": 20.0}]
    assert asks == [{"price": 0.51, "size": 15.0}, {"price": 0.54, "size": 25.0}]
    assert book_levels_within_band(book, 0) == ([], [])
    assert book_levels_within_band(book, float("nan")) == ([], [])
    assert book_levels_within_band(book, True) == ([], [])
    assert book_levels_within_band(_BandBook([(0.55, 1.0)], [(0.50, 1.0)]), 10.0) == ([], [])

    many_bids = [(0.50 - i * 0.001, 1.0) for i in range(40)]
    many_asks = [(0.501 + i * 0.001, 1.0) for i in range(40)]
    capped_b, capped_a = book_levels_within_band(_BandBook(many_bids, many_asks), 25.0, max_levels=32)
    assert len(capped_b) == 32 and len(capped_a) == 32

    root, _cond, _tokens, t0, _t_end = _record_tape(tmp_path / "tape_l2")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.delenv("PAPER_CATALOG_MAX_ACCOUNTS", raising=False)
    with TestClient(server.create_app()) as client:
        adv_plain = client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000, "include_state": True})
        assert adv_plain.status_code == 200
        for snap in adv_plain.json()["books"].values():
            assert "l2_bids" not in snap and "l2_asks" not in snap

        adv_l2 = client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000, "include_state": True, "include_l2_band_cents": 25})
        assert adv_l2.status_code == 200, adv_l2.text
        for snap in adv_l2.json()["books"].values():
            assert isinstance(snap["l2_bids"], list) and isinstance(snap["l2_asks"], list)

        st_l2 = client.get("/replay/state-v1?include_l2_band_cents=10")
        assert st_l2.status_code == 200, st_l2.text
        for snap in st_l2.json()["books"].values():
            assert isinstance(snap["l2_bids"], list) and isinstance(snap["l2_asks"], list)

        for bad in (0, -1, 25.1, True):
            r = client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000, "include_l2_band_cents": bad})
            assert r.status_code == 422, f"expected 422 for {bad!r}, got {r.status_code}: {r.text}"
        for bad_q in ("0", "-1", "26", "nan", "inf"):
            r = client.get(f"/replay/state-v1?include_l2_band_cents={bad_q}")
            assert r.status_code == 422, f"expected 422 for query {bad_q!r}, got {r.status_code}: {r.text}"


def test_catalog_mode_allows_taker_fok_route_and_batch_op(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, t0, _t_end = _record_tape(tmp_path / "tape_taker")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.delenv("PAPER_CATALOG_MAX_ACCOUNTS", raising=False)
    with TestClient(server.create_app()) as client:
        assert client.post("/replay/advance-v1", json={"until_ns": t0 + 60 * 1_000_000_000}).status_code == 200
        state = client.get("/replay/state-v1").json()
        bills_key = f"{cond}-{tokens[1]}.POLYMARKET"
        ask = state["books"][bills_key]["ask"]
        assert ask is not None and ask < 0.98

        def taker_req(cid: str, cap: float, shares: float = 10.0, **over: Any) -> dict[str, Any]:
            return {
                **ACCOUNT,
                "client_order_id": cid,
                "market_id": f"prediction-market:polymarket:{cond}",
                "token_id": tokens[1],
                "maker_post_only": False,
                "outcome": "1",
                "side": "BUY",
                "size_usdc": round(shares * cap, 6),
                "limit_price": cap,
                "attributes": {
                    "token_id": tokens[1],
                    "condition_id": cond,
                    "placement": "market_fok",
                    "orderType": "FOK",
                },
                **over,
            }

        # Direct HTTP POST /place-taker-fok-v1 fills whole at/under cap.
        filled = client.post("/place-taker-fok-v1", json=taker_req("tf-direct", round(ask + 0.01, 4)))
        assert filled.status_code == 200, filled.text
        f_body = filled.json()
        assert f_body["status"] == "filled"
        assert f_body["total_shares"] == pytest.approx(10.0)
        assert f_body["fill_price"] <= round(ask + 0.01, 4) + 1e-9
        assert f_body["attributes"]["placement"] == "market_fok"
        assert f_body["attributes"]["taker"] is True
        assert f_body["attributes"]["liquidity"] == ["TAKER"]

        # Batched POST /replay/commands-v1 validates taker guards and handles 409 fok_no_match + 200 fill.
        batch = client.post(
            "/replay/commands-v1",
            json={
                "commands": [
                    {"op": "place_taker_fok", "request": taker_req("tf-sell", ask, side="SELL")},
                    {"op": "place_taker_fok", "request": taker_req("tf-notok", ask, token_id=None)},
                    {"op": "place_taker_fok", "request": taker_req("tf-po", ask, maker_post_only=True)},
                    {"op": "place_taker_fok", "request": taker_req("tf-miss", round(max(0.01, ask - 0.02), 4))},
                    {"op": "place_taker_fok", "request": taker_req("tf-batch", round(ask + 0.01, 4))},
                ]
            },
        )
        assert batch.status_code == 200, batch.text
        results = batch.json()["results"]
        assert [(r["index"], r["op"], r["status"]) for r in results] == [
            (0, "place_taker_fok", 422),
            (1, "place_taker_fok", 422),
            (2, "place_taker_fok", 422),
            (3, "place_taker_fok", 409),
            (4, "place_taker_fok", 200),
        ]
        assert results[0]["detail"] == "paper_taker_admission_refused"
        assert results[1]["detail"] == "paper_taker_admission_refused"
        assert results[2]["detail"] == "paper_taker_admission_refused"
        assert results[3]["detail"] == "fok_no_match"
        assert results[4]["body"]["status"] == "filled"
        assert results[4]["body"]["attributes"]["taker"] is True


def test_catalog_mode_post_only_sell_on_cash_netting_account(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, t0, t_end = _record_tape(tmp_path / "tape_sell")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.delenv("PAPER_CATALOG_MAX_ACCOUNTS", raising=False)
    with TestClient(server.create_app()) as client:
        assert client.post("/replay/advance-v1", json={"until_ns": t0 + 60 * 1_000_000_000}).status_code == 200
        state = client.get("/replay/state-v1").json()
        bears_key = f"{cond}-{tokens[0]}.POLYMARKET"
        bears_bid = state["books"][bears_key]["bid"]
        bears_ask = state["books"][bears_key]["ask"]
        assert bears_bid is not None and bears_ask is not None

        def sell_body(cid: str, price: float, shares: float = 10.0) -> dict[str, Any]:
            body = _maker_body(cond, tokens[0], "Bears", price, cid, shares=shares)
            body["side"] = "SELL"
            return body

        # Short SELL when flat must be rejected on AccountType.CASH + OmsType.NETTING with reduce_only.
        flat_sell = client.post("/place-maker-order-v1", json=sell_body("sell-flat", bears_ask))
        assert flat_sell.status_code == 422, f"expected short SELL refusal when flat, got {flat_sell.status_code}: {flat_sell.text}"
        assert flat_sell.json()["detail"] == "paper_maker_admission_refused"

        # Buy 10 shares of Bears via FOK taker BUY so we hold real binary inventory.
        buy_resp = client.post(
            "/place-taker-fok-v1",
            json={
                **ACCOUNT,
                "client_order_id": "buy-bears-for-sell",
                "market_id": f"prediction-market:polymarket:{cond}",
                "token_id": tokens[0],
                "maker_post_only": False,
                "outcome": "0",
                "side": "BUY",
                "size_usdc": round(10.0 * round(bears_ask + 0.01, 4), 6),
                "limit_price": round(bears_ask + 0.01, 4),
                "attributes": {
                    "token_id": tokens[0],
                    "condition_id": cond,
                    "placement": "market_fok",
                    "orderType": "FOK",
                },
            },
        )
        assert buy_resp.status_code == 200, buy_resp.text
        assert buy_resp.json()["total_shares"] == pytest.approx(10.0)

        # Post-only SELL of held shares must be accepted and rest on the book;
        # advancing across the recorded tape (Bears BUYER prints at 0.57) fills it with 0 maker fee.
        sell_px = max(bears_ask, round(bears_bid + 0.01, 4))
        sell_resp = client.post("/place-maker-order-v1", json=sell_body("sell-held", sell_px, shares=10.0))
        assert sell_resp.status_code == 200, f"AccountType.CASH rejected post-only SELL of held shares: {sell_resp.status_code}: {sell_resp.text}"
        sell_oid = sell_resp.json()["order_id"]
        assert sell_resp.json()["attributes"]["side"] == "SELL"
        assert sell_resp.json()["attributes"]["post_only"] is True

        assert client.post("/replay/advance-v1", json={"until_ns": t_end}).status_code == 200
        sell_receipt = client.get(f"/orders/{sell_oid}", params=ACCOUNT).json()
        assert sell_receipt["attributes"]["side"] == "SELL"
        assert sell_receipt["status"] == "filled"
        assert sell_receipt["total_shares"] == pytest.approx(10.0)
        assert sell_receipt["fees_usdc"] == 0.0
        assert sell_receipt["attributes"]["liquidity"] == ["MAKER"]
        acct = client.app.state.venue.get(ACCOUNT["account_id"])
        assert acct.portfolio() == []


def test_catalog_mode_include_features_wire_and_resets(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from collections import defaultdict
    from catalog_feed import CatalogFeed, ask_depth_within_2c, top_book_levels
    from nautilus_trader.model.enums import AggressorSide

    class _Px:
        def __init__(self, val: float) -> None:
            self._val = val

        def as_double(self) -> float:
            return self._val

    class _Lvl:
        def __init__(self, px: float, sz: float) -> None:
            self.price = _Px(px)
            self._sz = sz

        def size(self) -> float:
            return self._sz

    class _Book:
        def __init__(self, bids: list[tuple[float, float]], asks: list[tuple[float, float]]) -> None:
            self._bids = [_Lvl(p, s) for p, s in bids]
            self._asks = [_Lvl(p, s) for p, s in asks]

        def bids(self):
            return self._bids

        def asks(self):
            return self._asks

    sample_book = _Book(
        [(0.49, 10.0), (0.48, 20.0), (0.47, 30.0), (0.46, 40.0), (0.45, 50.0), (0.44, 60.0), (0.0, 1.0)],
        [(0.51, 15.0), (float("nan"), 9.0), (0.52, 25.0), (0.53, 35.0), (0.54, 45.0), (0.55, 55.0), (0.56, 65.0)],
    )
    assert ask_depth_within_2c(sample_book, 0.51) == pytest.approx(75.0)
    top_b, top_a = top_book_levels(sample_book, 5)
    assert len(top_b) == 5 and top_b[0]["price"] == 0.49 and top_b[-1]["price"] == 0.45
    assert len(top_a) == 5 and top_a[0]["price"] == 0.51 and top_a[-1]["price"] == 0.55

    root, _cond, _tokens, t0, t_end = _record_tape(tmp_path / "tape_features")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.delenv("PAPER_CATALOG_MAX_ACCOUNTS", raising=False)
    with TestClient(server.create_app()) as client:
        # Legacy default stays exact 6-key snapshot without trade_frames.
        adv_plain = client.post(
            "/replay/advance-v1",
            json={"until_ns": t0 + 90 * 1_000_000_000, "include_state": True, "depth_sample_ms": 500},
        )
        assert adv_plain.status_code == 200, adv_plain.text
        plain_body = adv_plain.json()
        assert "trade_frames" not in plain_body
        for snap in plain_body["books"].values():
            assert set(snap) == {"bid", "ask", "bid_size", "ask_size", "bid_depth_2c", "epoch"}

        # Opt-in include_features=True exposes L2 depth/top-5 + last_trade + trade_frames.
        adv_feat = client.post(
            "/replay/advance-v1",
            json={
                "until_ns": t_end,
                "include_state": True,
                "depth_sample_ms": 500,
                "include_features": True,
            },
        )
        assert adv_feat.status_code == 200, adv_feat.text
        feat_body = adv_feat.json()
        assert "trade_frames" in feat_body
        for snap in feat_body["books"].values():
            assert {"ask_depth_2c", "top_bids", "top_asks", "last_trade"}.issubset(set(snap))
            assert isinstance(snap["top_bids"], list) and isinstance(snap["top_asks"], list)

        st_feat = client.get("/replay/state-v1?include_features=true").json()
        for snap in st_feat["books"].values():
            assert {"ask_depth_2c", "top_bids", "top_asks", "last_trade"}.issubset(set(snap))

        # Verify _invalidate_depth includes the 5 new keys as None when include_features=True.
        feed = client.app.state.venue.feed
        sub_iid = next(iter(feed._state().subscribed))
        feed._invalidate_depth(sub_iid, t_end + 1_000_000)
        inv_frames, _inv_ids = feed.drain_depth_frames()
        inv_entry = inv_frames[str(sub_iid)][-1]
        assert inv_entry["invalid"] is True
        for k in ("bid_size", "ask_size", "ask_depth_2c", "top_bids", "top_asks"):
            assert k in inv_entry and inv_entry[k] is None

        # Verify NO_AGGRESSOR trade is dropped and markers clear last_trades + _trade_frames.
        from catalog_feed import _format_trade_tick
        class _FakeQty:
            def __init__(self, v: float) -> None:
                self._v = v
            def as_double(self) -> float:
                return self._v
        class _FakeTrade:
            def __init__(self, side: Any, px: float, sz: float) -> None:
                self.aggressor_side = side
                self.price = _Px(px)
                self.size = _FakeQty(sz)
        assert _format_trade_tick(_FakeTrade(AggressorSide.NO_AGGRESSOR, 0.5, 5.0), 10_000_000) is None
        assert _format_trade_tick(_FakeTrade(AggressorSide.BUYER, 0.5, 5.0), 10_000_000) == {
            "t": 10,
            "price": 0.5,
            "size": 5.0,
            "side": "BUY",
        }
        state_obj = feed._state()
        state_obj.last_trades[sub_iid] = {"t": 10, "price": 0.5, "size": 5.0, "side": "BUY"}
        feed._trade_frames.setdefault(str(sub_iid), deque()).append({"t": 10, "price": 0.5, "size": 5.0, "side": "BUY", "boot_id": "b"})
        feed._marker(feed._active, state_obj, {"kind": "book_reset", "instrument_id": str(sub_iid), "ts_ns": t_end + 2_000_000, "detail": ""}, True)
        assert sub_iid not in state_obj.last_trades
        assert str(sub_iid) not in feed._trade_frames
        state_obj.last_trades[sub_iid] = {"t": 11, "price": 0.5, "size": 5.0, "side": "SELL"}
        feed._trade_frames.setdefault(str(sub_iid), deque()).append({"t": 11, "price": 0.5, "size": 5.0, "side": "SELL", "boot_id": "b"})
        feed._marker(feed._active, state_obj, {"kind": "gap", "instrument_id": str(sub_iid), "ts_ns": t_end + 3_000_000, "detail": '{"cause":"feed"}'}, True)
        assert sub_iid not in state_obj.last_trades
        assert str(sub_iid) not in feed._trade_frames
        feed.configure_trade_capture(False)
        assert feed._trade_frames == {}
        assert isinstance(state_obj.epochs, defaultdict)
        assert isinstance(feed, CatalogFeed)
