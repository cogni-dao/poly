# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO

"""Stitched cross-boot catalog replay tests (story.5075 Slice 1A).

Exercises real `nautilus_trader==1.231.0` `OrderBook.to_deltas_c` (`CLEAR` +
snapshot reseed) against resting GTC orders (`queue_position=True/False` and
marketable-cross), gapped/restart cancels with preserved LONG positions and
cash release, partial-overlap per-token handoff, subsumed canary boot skips,
single-boot bit-identity, `"reset"` parity, and invalid mode fail-closed.
"""

from __future__ import annotations

import gc
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi.testclient import TestClient
from nautilus_trader.adapters.polymarket.common.parsing import parse_polymarket_instrument
from nautilus_trader.model.data import BookOrder, OrderBookDelta
from nautilus_trader.model.enums import BookAction, OrderSide, RecordFlag
from nautilus_trader.persistence.catalog import ParquetDataCatalog

import catalog_feed as cf
import server
from tape_feed import TapeFeed
from test_replay_tape import SHIFT_NS, Session

ACCOUNT = {"account_id": "stitch-acct", "starting_balance_usdc": 200.0}
IDLE_ACCOUNT = {"account_id": "idle-acct", "starting_balance_usdc": 200.0}


@pytest.fixture(autouse=True)
def _release_arrow_pool():
    yield
    gc.collect()
    pa.default_memory_pool().release_unused()

_MARKER_SCHEMA = pa.schema(
    [
        ("seq", pa.int64()),
        ("ts_ns", pa.int64()),
        ("kind", pa.string()),
        ("instrument_id", pa.string()),
        ("condition_id", pa.string()),
        ("token_id", pa.string()),
        ("detail", pa.string()),
    ]
)


def _record_tape(
    tmp_path: Path,
    boot: str = "aaaaaaaaaaaa",
    *,
    shift_ns: int = 0,
    stop_after_s: float | None = None,
) -> tuple[Path, str, list[str], int, int, dict[str, Any]]:
    with Session(tmp_path, boot, shift_ns=shift_ns) as s:
        end_ns = s.at(stop_after_s) if stop_after_s is not None else s.feed.frames[-1][0]
        s.play(end_ns)
        return (
            s.root,
            s.cond,
            list(s.tokens),
            s.feed.frames[0][0],
            end_ns,
            dict(s.feed.instrument_record),
        )


def _maker_body(
    cond: str,
    token_id: str,
    outcome: str,
    price: float,
    cid: str,
    *,
    side: str = "BUY",
    shares: float = 10.0,
    account: dict[str, Any] = ACCOUNT,
) -> dict[str, Any]:
    return {
        **account,
        "client_order_id": cid,
        "market_id": f"prediction-market:polymarket:{cond}",
        "token_id": token_id,
        "maker_post_only": True,
        "outcome": outcome,
        "side": side,
        "size_usdc": round(shares * price, 6),
        "limit_price": price,
        "attributes": {"token_id": token_id, "orderType": "GTC", "placement": "limit"},
    }


def _taker_body(
    cond: str,
    token_id: str,
    outcome: str,
    cap: float,
    cid: str,
    *,
    shares: float = 10.0,
    account: dict[str, Any] = ACCOUNT,
) -> dict[str, Any]:
    return {
        **account,
        "client_order_id": cid,
        "market_id": f"prediction-market:polymarket:{cond}",
        "token_id": token_id,
        "maker_post_only": False,
        "outcome": outcome,
        "side": "BUY",
        "size_usdc": round(shares * cap, 6),
        "limit_price": cap,
        "attributes": {
            "token_id": token_id,
            "condition_id": cond,
            "placement": "market_fok",
            "orderType": "FOK",
        },
    }


def _write_markers(root: Path, rows: list[dict[str, Any]]) -> None:
    m_dir = root / "tables" / "feed_markers"
    m_dir.mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.Table.from_pylist(rows, schema=_MARKER_SCHEMA), m_dir / "0001.parquet")


def _snapshot_deltas(
    inst: Any,
    bids: list[tuple[float, float]],
    asks: list[tuple[float, float]],
    ts_ns: int,
) -> list[OrderBookDelta]:
    iid = inst.id
    deltas = [OrderBookDelta(iid, BookAction.CLEAR, None, RecordFlag.F_SNAPSHOT, 0, ts_ns, ts_ns)]
    levels = [(OrderSide.BUY, p, q) for p, q in bids] + [(OrderSide.SELL, p, q) for p, q in asks]
    for i, (side, p, q) in enumerate(levels):
        flags = RecordFlag.F_SNAPSHOT | (RecordFlag.F_LAST if i == len(levels) - 1 else 0)
        order = BookOrder(side, inst.make_price(p), inst.make_qty(q), 0)
        deltas.append(OrderBookDelta(iid, BookAction.ADD, order, flags, 0, ts_ns, ts_ns))
    return deltas


def _write_synthetic_boot(
    root: Path,
    *,
    start_ns: int,
    end_ns: int,
    markets: list[dict[str, Any]],
    inst_record: dict[str, Any],
) -> None:
    """Write one synthetic Parquet boot root with exact NautilusTrader schemas."""
    root.mkdir(parents=True, exist_ok=True)
    catalog = ParquetDataCatalog(str(root))
    seq = 1
    markers: list[dict[str, Any]] = [
        {
            "seq": seq,
            "ts_ns": start_ns,
            "kind": "boot_start",
            "instrument_id": "",
            "condition_id": "",
            "token_id": "",
            "detail": None,
        }
    ]
    seq += 1
    instruments: list[Any] = []
    for mkt in markets:
        cond = mkt["cond"]
        snap_ts = mkt["snap_ts"]
        rec = {**inst_record, "condition_id": cond}
        for tok, outcome, bids, asks in mkt["tokens"]:
            inst = parse_polymarket_instrument(rec, tok, outcome, ts_init=snap_ts)
            instruments.append(inst)
            markers.append(
                {
                    "seq": seq,
                    "ts_ns": start_ns + 1_000,
                    "kind": "subscribe",
                    "instrument_id": str(inst.id),
                    "condition_id": cond,
                    "token_id": tok,
                    "detail": None,
                }
            )
            seq += 1
            if mkt.get("ready", True):
                deltas = _snapshot_deltas(inst, bids, asks, snap_ts)
                catalog.write_data(deltas)
                markers.append(
                    {
                        "seq": seq,
                        "ts_ns": snap_ts + 1_000,
                        "kind": "raw_book",
                        "instrument_id": str(inst.id),
                        "condition_id": cond,
                        "token_id": tok,
                        "detail": None,
                    }
                )
                seq += 1
    if instruments:
        catalog.write_data(instruments)
    markers.append(
        {
            "seq": seq,
            "ts_ns": end_ns,
            "kind": "boot_end",
            "instrument_id": "",
            "condition_id": "",
            "token_id": "",
            "detail": None,
        }
    )
    _write_markers(root, markers)


def _set_catalog_env(
    monkeypatch: pytest.MonkeyPatch,
    roots: list[Path],
    *,
    boot_mode: str | None = None,
    queue_position: bool = True,
) -> None:
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", ",".join(str(r) for r in roots))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    monkeypatch.delenv("PAPER_CATALOG_MAX_ACCOUNTS", raising=False)
    monkeypatch.setenv("PAPER_QUEUE_POSITION", "true" if queue_position else "false")
    if boot_mode is None:
        monkeypatch.delenv("PAPER_CATALOG_BOOT_MODE", raising=False)
    else:
        monkeypatch.setenv("PAPER_CATALOG_BOOT_MODE", boot_mode)


def test_invalid_boot_mode_fails_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, _cond, _tokens, _t0, _t_end, _inst = _record_tape(tmp_path / "tape")
    for bad in ("stitch", "STITCHED", "RESET", "bogus"):
        _set_catalog_env(monkeypatch, [root], boot_mode=bad)
        with pytest.raises(ValueError, match="PAPER_CATALOG_BOOT_MODE"):
            with TestClient(server.create_app()):
                pass
    with pytest.raises(ValueError, match="invalid boot_mode"):
        cf.CatalogFeed([str(root)], boot_mode="stitch")

    # Live mode ignores invalid PAPER_CATALOG_BOOT_MODE.
    monkeypatch.setenv("PAPER_FEED", "live")
    monkeypatch.setenv("PAPER_CATALOG_BOOT_MODE", "stitch")
    live_app = server.create_app(feed=TapeFeed(), market_source=lambda c, d: None)
    with TestClient(live_app) as client:
        assert client.get("/healthz").status_code == 200


def test_reset_mode_default_parity(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root_a, cond, tokens, t0_a, _t_end_a, _inst = _record_tape(tmp_path / "a", boot="aaaaaaaaaaaa", stop_after_s=95.0)
    root_b, _cb, _tb, t0_b, _t_end_b, _ib = _record_tape(tmp_path / "b", boot="bbbbbbbbbbbb", shift_ns=SHIFT_NS)

    for mode in (None, "reset"):
        _set_catalog_env(monkeypatch, [root_b, root_a], boot_mode=mode)
        with TestClient(server.create_app()) as client:
            adv1 = client.post("/replay/advance-v1", json={"until_ns": t0_a + 90 * 1_000_000_000})
            assert adv1.status_code == 200
            assert "gapped_iids" not in adv1.json()
            placed = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "1", 0.43, "r-1"))
            assert placed.status_code == 200
            oid = placed.json()["order_id"]
            boot0 = placed.headers["x-paper-boot-id"]

            adv2 = client.post("/replay/advance-v1", json={"until_ns": t0_b + 90 * 1_000_000_000})
            assert adv2.status_code == 200
            assert "gapped_iids" not in adv2.json()
            boot1 = adv2.headers["x-paper-boot-id"]
            assert boot1 != boot0
            assert client.get(f"/orders/{oid}", params=ACCOUNT).status_code == 410
            hd = client.get("/replay/health").json()
            assert set(hd) == {"boot_change_keys", "tape_gap_keys", "global_read_errors", "shard_read_errors"}
            assert hd["boot_change_keys"] == ["root|1|aaaaaaaaaaaa|bbbbbbbbbbbb"]


def test_single_boot_bit_identity_reset_vs_stitched(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, t0, t_end, _inst = _record_tape(tmp_path / "single")

    def run_mode(mode: str) -> dict[str, Any]:
        _set_catalog_env(monkeypatch, [root], boot_mode=mode)
        with TestClient(server.create_app()) as client:
            client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000})
            st = client.get("/replay/state-v1").json()
            placed = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "Bills", 0.43, "sb-1"))
            assert placed.status_code == 200
            oid = placed.json()["order_id"]
            client.post("/replay/advance-v1", json={"until_ns": t_end})
            rec = client.get(f"/orders/{oid}", params=ACCOUNT).json()
            bal = client.get("/balance", params={"account_id": ACCOUNT["account_id"]}).json()
            return {
                "books": st["books"],
                "status": rec["status"],
                "total_shares": rec.get("total_shares"),
                "fill_price": rec.get("fill_price"),
                "filled_size_usdc": rec["filled_size_usdc"],
                "fees_usdc": rec.get("fees_usdc"),
                "balance": bal,
            }

    r_reset = run_mode("reset")
    r_stitched = run_mode("stitched")
    assert r_reset == r_stitched


@pytest.mark.parametrize("queue_position", [True, False])
def test_stitched_seamless_handoff_preserves_resting_gtc_and_positions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    queue_position: bool,
):
    root_a, cond, tokens, t0_a, t_end_a, _inst = _record_tape(
        tmp_path / "a", boot="aaaaaaaaaaaa", stop_after_s=95.0
    )
    # Shift Boot B by 15s so Boot B starts well before Boot A ends (overlap) and
    # still plays the Bills 0.43 print at t0_a + 15s + 104.5s = t0_a + 119.5s.
    root_b, _cb, _tb, t0_b, t_end_b, _ib = _record_tape(
        tmp_path / "b", boot="bbbbbbbbbbbb", shift_ns=15 * 1_000_000_000
    )
    assert t0_b <= t_end_a

    _set_catalog_env(monkeypatch, [root_b, root_a], boot_mode="stitched", queue_position=queue_position)
    with TestClient(server.create_app()) as client:
        adv0 = client.post(
            "/replay/advance-v1",
            json={
                "until_ns": t0_a + 60 * 1_000_000_000,
                "depth_sample_ms": 500,
                "include_features": True,
            },
        )
        assert adv0.status_code == 200
        st0 = client.get("/replay/state-v1").json()
        bears_key = f"{cond}-{tokens[0]}.POLYMARKET"
        bills_key = f"{cond}-{tokens[1]}.POLYMARKET"
        bears_bid = st0["books"][bears_key]["bid"]
        bears_ask = st0["books"][bears_key]["ask"]
        assert bears_bid is not None and bears_ask is not None

        # Acquire 10 LONG shares of Bears and rest a deep post-only SELL that stays open across handoff.
        buy_bears = client.post("/place-taker-fok-v1", json=_taker_body(cond, tokens[0], "0", round(bears_ask + 0.01, 4), "long-bears"))
        assert buy_bears.status_code == 200, buy_bears.text
        sell_px = 0.90
        sell_bears = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[0], "0", sell_px, "rest-sell", side="SELL"))
        assert sell_bears.status_code == 200, sell_bears.text
        sell_oid = sell_bears.json()["order_id"]

        # Advance to t0_a + 90s: rest a post-only GTC BUY on Bills at 0.43 + touch idle account.
        client.post(
            "/replay/advance-v1",
            json={"until_ns": t0_a + 90 * 1_000_000_000, "depth_sample_ms": 500, "include_features": True},
        )
        buy_bills = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "1", 0.43, "rest-buy"))
        assert buy_bills.status_code == 200, buy_bills.text
        buy_oid = buy_bills.json()["order_id"]
        boot0 = buy_bills.headers["x-paper-boot-id"]

        idle_ord = client.post(
            "/place-maker-order-v1",
            json=_maker_body(cond, tokens[1], "1", 0.40, "idle-1", account=IDLE_ACCOUNT),
        )
        assert idle_ord.status_code == 200
        assert client.post(f"/orders/{idle_ord.json()['order_id']}/cancel", params=IDLE_ACCOUNT).status_code == 204

        feed = client.app.state.venue.feed
        bills_iid = feed.iid_for_token(tokens[1])
        bears_iid = feed.iid_for_token(tokens[0])
        epoch_before = feed.epoch(bills_iid)
        # Seed buffered depth/trade frames right before crossing the handoff.
        feed._depth_frames.setdefault(bills_key, []).append({"t": 1, "bid": 0.43, "ask": 0.45, "bid_depth_2c": 10.0, "epoch": epoch_before, "boot_id": boot0})
        feed._trade_frames.setdefault(bills_key, []).append({"t": 1, "price": 0.44, "size": 5.0, "side": "BUY", "boot_id": boot0})

        # Cross Boot A -> Boot B seamlessly (overlapping roots, both tokens ready in Boot B).
        handoff_resp = client.post(
            "/replay/advance-v1",
            json={"until_ns": t_end_a + 1, "depth_sample_ms": 500, "include_features": True},
        )
        assert handoff_resp.status_code == 200, handoff_resp.text
        handoff_body = handoff_resp.json()
        assert handoff_resp.headers["x-paper-boot-id"] == boot0
        assert "gapped_iids" not in handoff_body
        assert handoff_body["boot_id"] == "bbbbbbbbbbbb"
        assert feed.epoch(bills_iid) == epoch_before
        # Buffered depth & trade frames preserved across seamless handoff.
        assert bills_key in handoff_body.get("depth_frames", {})
        assert bills_key in handoff_body.get("trade_frames", {})

        acct = client.app.state.venue.get(ACCOUNT["account_id"])
        idle_acct = client.app.state.venue.get(IDLE_ACCOUNT["account_id"])
        assert acct.faulted is None
        assert idle_acct.faulted is None
        assert bills_iid not in idle_acct.epochs
        assert client.get(f"/orders/{buy_oid}", params=ACCOUNT).json()["status"] == "open"
        assert client.get(f"/orders/{sell_oid}", params=ACCOUNT).json()["status"] == "open"
        assert acct.open_position_shares(bears_iid) == pytest.approx(10.0)

        hd = client.get("/replay/health").json()
        assert hd["boot_mode"] == "stitched"
        assert hd["boot_change_keys"] == []
        assert hd["boot_handoff_seamless_keys"] == ["root|1|aaaaaaaaaaaa|bbbbbbbbbbbb"]
        assert hd["boot_handoff_gapped_keys"] == []
        assert hd["boot_gap_canceled_orders"] == 0

        # Idle account lazy-reseeds cleanly in Boot B.
        idle_after = client.post(
            "/place-maker-order-v1",
            json=_maker_body(cond, tokens[1], "1", 0.40, "idle-2", account=IDLE_ACCOUNT),
        )
        assert idle_after.status_code == 200, idle_after.text
        assert idle_acct.faulted is None

        # Finish Boot B: carried-over resting GTC BUY from Boot A fills cleanly on Boot B's real print.
        end_resp = client.post("/replay/advance-v1", json={"until_ns": t_end_b})
        assert end_resp.status_code == 200
        buy_receipt = client.get(f"/orders/{buy_oid}", params=ACCOUNT).json()
        assert buy_receipt["status"] == "filled", buy_receipt
        assert buy_receipt["total_shares"] == pytest.approx(10.0)
        assert acct.faulted is None
        bal = client.get("/balance", params={"account_id": ACCOUNT["account_id"]}).json()
        assert bal["free"] >= -1e-9
        assert bal["locked"] >= -1e-9
        assert bal["free"] + bal["locked"] == pytest.approx(bal["cash"], abs=1e-6)


@pytest.mark.parametrize("queue_position", [True, False])
def test_stitched_seamless_handoff_marketable_cross_check(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    queue_position: bool,
):
    root_a, cond, tokens, t0_a, t_end_a, inst_record = _record_tape(
        tmp_path / "a", boot="aaaaaaaaaaaa", stop_after_s=95.0
    )
    # Overlapping synthetic Boot B whose Bills ask (0.41) crosses our resting BUY (0.43).
    root_b = tmp_path / "b" / "bbbbbbbbbbbb"
    _write_synthetic_boot(
        root_b,
        start_ns=t0_a + 60 * 1_000_000_000,
        end_ns=t0_a + 140 * 1_000_000_000,
        inst_record=inst_record,
        markets=[
            {
                "cond": cond,
                "snap_ts": t0_a + 65 * 1_000_000_000,
                "tokens": [
                    (tokens[0], "Bears", [(0.58, 50.0)], [(0.60, 50.0)]),
                    (tokens[1], "Bills", [(0.40, 50.0)], [(0.41, 50.0)]),
                ],
            }
        ],
    )

    _set_catalog_env(monkeypatch, [root_b, root_a], boot_mode="stitched", queue_position=queue_position)
    with TestClient(server.create_app()) as client:
        client.post("/replay/advance-v1", json={"until_ns": t0_a + 90 * 1_000_000_000})
        placed = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "1", 0.43, "cross-1"))
        assert placed.status_code == 200, placed.text
        oid = placed.json()["order_id"]
        boot0 = placed.headers["x-paper-boot-id"]

        # Cross into Boot B with a marketable snapshot against resting GTC BUY at 0.43.
        handoff = client.post("/replay/advance-v1", json={"until_ns": t_end_a + 1})
        assert handoff.status_code == 200, handoff.text
        assert handoff.headers["x-paper-boot-id"] == boot0
        assert "gapped_iids" not in handoff.json()

        acct = client.app.state.venue.get(ACCOUNT["account_id"])
        assert acct.faulted is None, f"engine faulted on marketable reseed: {acct.faulted}"
        rec = client.get(f"/orders/{oid}", params=ACCOUNT).json()
        assert rec["status"] in ("open", "partial", "filled"), rec
        bal = client.get("/balance", params={"account_id": ACCOUNT["account_id"]}).json()
        assert bal["cash"] >= 0.0
        assert bal["free"] >= -1e-9
        assert bal["locked"] >= -1e-9
        assert bal["free"] + bal["locked"] == pytest.approx(bal["cash"], abs=1e-6)


def test_stitched_gapped_root_and_restart_cancel_resting_keep_positions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    root_a, cond, tokens, t0_a, _t_end_a, _inst = _record_tape(
        tmp_path / "a", boot="aaaaaaaaaaaa", stop_after_s=95.0
    )
    root_b, _cb, _tb, t0_b, _t_end_b, _ib = _record_tape(
        tmp_path / "b", boot="bbbbbbbbbbbb", shift_ns=SHIFT_NS
    )
    assert t0_b > t0_a + 95 * 1_000_000_000

    # Inject a same-root boot_start restart inside root_a at +92s.
    (mpath,) = (root_a / "tables" / "feed_markers").glob("*.parquet")
    schema = pq.read_table(mpath).schema
    rows = pq.read_table(mpath).to_pylist()
    restart_ts = t0_a + 92 * 1_000_000_000
    restart = {**rows[0], "seq": 10**6, "ts_ns": restart_ts, "kind": "boot_start", "instrument_id": None, "detail": None}
    pq.write_table(pa.Table.from_pylist([*rows, restart], schema=schema), mpath)

    _set_catalog_env(monkeypatch, [root_b, root_a], boot_mode="stitched")
    with TestClient(server.create_app()) as client:
        client.post("/replay/advance-v1", json={"until_ns": t0_a + 60 * 1_000_000_000})
        st0 = client.get("/replay/state-v1").json()
        bears_ask = st0["books"][f"{cond}-{tokens[0]}.POLYMARKET"]["ask"]
        assert client.post("/place-taker-fok-v1", json=_taker_body(cond, tokens[0], "0", round(bears_ask + 0.01, 4), "long-1")).status_code == 200

        client.post("/replay/advance-v1", json={"until_ns": t0_a + 90 * 1_000_000_000})
        placed = client.post("/place-maker-order-v1", json=_maker_body(cond, tokens[1], "1", 0.43, "gap-cancel-1"))
        assert placed.status_code == 200
        oid = placed.json()["order_id"]
        boot0 = placed.headers["x-paper-boot-id"]

        feed = client.app.state.venue.feed
        bills_iid = feed.iid_for_token(tokens[1])
        bears_iid = feed.iid_for_token(tokens[0])
        ep_before = feed.epoch(bills_iid)

        # Cross same-root restart: resting order canceled, locked cash freed, LONG position & history kept.
        adv_restart = client.post("/replay/advance-v1", json={"until_ns": restart_ts})
        assert adv_restart.status_code == 200
        r_body = adv_restart.json()
        assert adv_restart.headers["x-paper-boot-id"] == boot0
        assert f"{cond}-{tokens[1]}.POLYMARKET" in r_body.get("gapped_iids", [])
        assert feed.epoch(bills_iid) > ep_before
        assert client.get(f"/orders/{oid}", params=ACCOUNT).json()["status"] == "canceled"

        acct = client.app.state.venue.get(ACCOUNT["account_id"])
        assert acct.open_position_shares(bears_iid) == pytest.approx(10.0)
        bal = client.get("/balance", params={"account_id": ACCOUNT["account_id"]}).json()
        assert bal["locked"] == pytest.approx(0.0, abs=1e-6)
        assert bal["free"] == pytest.approx(bal["cash"], abs=1e-6)
        hist = client.get("/history", params={"account_id": ACCOUNT["account_id"], "limit": 10}).json()
        assert any(r["client_order_id"] == "long-1" for r in hist)

        # Next advance drains gapped_iids cleanly; crossing non-overlapping root_b logs gapped handoff with gap_ms > 0.
        adv_gap = client.post("/replay/advance-v1", json={"until_ns": t0_b + 90 * 1_000_000_000})
        assert adv_gap.status_code == 200
        assert adv_gap.headers["x-paper-boot-id"] == boot0
        assert acct.open_position_shares(bears_iid) == pytest.approx(10.0)
        assert any(g["cause"] == "boot_gap" and g["detail"]["kind"] == "restart" and g["detail"]["gap_ms"] == 0 and g["detail"]["canceled_orders"] == 1 for g in feed.tape_gaps)
        assert any(g["cause"] == "boot_gap" and g["detail"]["kind"] == "root" and g["detail"]["gap_ms"] > 0 for g in feed.tape_gaps)

        hd = client.get("/replay/health").json()
        assert hd["boot_mode"] == "stitched"
        assert hd["boot_gap_canceled_orders"] == 1
        assert len(hd["boot_handoff_gapped_keys"]) == 2
        assert len(hd["boot_change_keys"]) == 2
        assert hd["boot_handoff_seamless_keys"] == []


def test_stitched_partial_overlap_seamless_and_dropped_tokens(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    inst_record = dict(TapeFeed().instrument_record)
    cond_a = "0x" + "11" * 32
    cond_b = "0x" + "22" * 32
    base_ns = 1_766_200_000 * 1_000_000_000
    root_a = tmp_path / "boot-a"
    root_b = tmp_path / "boot-b"

    _write_synthetic_boot(
        root_a,
        start_ns=base_ns,
        end_ns=base_ns + 100_000_000_000,
        inst_record=inst_record,
        markets=[
            {
                "cond": cond_a,
                "snap_ts": base_ns + 10_000_000_000,
                "tokens": [
                    ("101", "Yes", [(0.45, 50.0)], [(0.55, 50.0)]),
                    ("102", "No", [(0.45, 50.0)], [(0.55, 50.0)]),
                ],
            },
            {
                "cond": cond_b,
                "snap_ts": base_ns + 10_000_000_000,
                "tokens": [
                    ("201", "Yes", [(0.45, 50.0)], [(0.55, 50.0)]),
                    ("202", "No", [(0.45, 50.0)], [(0.55, 50.0)]),
                ],
            },
        ],
    )
    # Boot B overlaps Boot A, keeps cond_a ready, and drops cond_b.
    _write_synthetic_boot(
        root_b,
        start_ns=base_ns + 50_000_000_000,
        end_ns=base_ns + 200_000_000_000,
        inst_record=inst_record,
        markets=[
            {
                "cond": cond_a,
                "snap_ts": base_ns + 60_000_000_000,
                "tokens": [
                    ("101", "Yes", [(0.46, 50.0)], [(0.54, 50.0)]),
                    ("102", "No", [(0.46, 50.0)], [(0.54, 50.0)]),
                ],
            }
        ],
    )

    _set_catalog_env(monkeypatch, [root_b, root_a], boot_mode="stitched")
    with TestClient(server.create_app()) as client:
        client.post(
            "/replay/advance-v1",
            json={"until_ns": base_ns + 20_000_000_000, "depth_sample_ms": 500, "include_features": True},
        )
        ord_a = client.post("/place-maker-order-v1", json=_maker_body(cond_a, "101", "Yes", 0.45, "pa-1"))
        ord_b = client.post("/place-maker-order-v1", json=_maker_body(cond_b, "201", "Yes", 0.45, "pb-1"))
        assert ord_a.status_code == 200 and ord_b.status_code == 200
        oid_a = ord_a.json()["order_id"]
        oid_b = ord_b.json()["order_id"]

        feed = client.app.state.venue.feed
        iid_a = feed.iid_for_token("101")
        iid_b = feed.iid_for_token("201")
        ep_a = feed.epoch(iid_a)
        ep_b = feed.epoch(iid_b)
        key_a = f"{cond_a}-101.POLYMARKET"
        key_b = f"{cond_b}-201.POLYMARKET"
        feed._depth_frames.setdefault(key_a, []).append({"t": 1, "bid": 0.45, "ask": 0.55, "bid_depth_2c": 50.0, "epoch": ep_a, "boot_id": "boot-a"})
        feed._depth_frames.setdefault(key_b, []).append({"t": 1, "bid": 0.45, "ask": 0.55, "bid_depth_2c": 50.0, "epoch": ep_b, "boot_id": "boot-a"})
        feed._trade_frames.setdefault(key_a, []).append({"t": 1, "price": 0.45, "size": 5.0, "side": "BUY", "boot_id": "boot-a"})
        feed._trade_frames.setdefault(key_b, []).append({"t": 1, "price": 0.45, "size": 5.0, "side": "BUY", "boot_id": "boot-a"})

        handoff = client.post(
            "/replay/advance-v1",
            json={"until_ns": base_ns + 100_000_000_001, "depth_sample_ms": 500, "include_features": True},
        )
        assert handoff.status_code == 200
        hb = handoff.json()
        assert hb["gapped_iids"] == sorted([f"{cond_b}-201.POLYMARKET", f"{cond_b}-202.POLYMARKET"])
        assert feed.epoch(iid_a) == ep_a
        assert feed.epoch(iid_b) == ep_b + 1
        assert client.get(f"/orders/{oid_a}", params=ACCOUNT).json()["status"] == "open"
        assert client.get(f"/orders/{oid_b}", params=ACCOUNT).json()["status"] == "canceled"
        assert key_a in hb.get("depth_frames", {}) and key_b not in hb.get("depth_frames", {})
        assert key_a in hb.get("trade_frames", {}) and key_b not in hb.get("trade_frames", {})

        hd = client.get("/replay/health").json()
        assert hd["boot_gap_canceled_orders"] == 1
        assert hd["boot_handoff_gapped_keys"] == ["root|1|boot-a|boot-b"]
        assert hd["boot_change_keys"] == ["root|1|boot-a|boot-b"]


def test_stitched_subsumed_canary_skip(tmp_path: Path):
    base_ns = 1_766_200_000 * 1_000_000_000

    def mk_root(name: str, start_s: int, end_s: int) -> Path:
        r = tmp_path / name
        _write_markers(
            r,
            [
                {"seq": 1, "ts_ns": base_ns + start_s * 1_000_000_000, "kind": "boot_start", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
                {"seq": 2, "ts_ns": base_ns + end_s * 1_000_000_000, "kind": "boot_end", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
            ],
        )
        return r

    r_a = mk_root("boot-a", 0, 100)
    r_b = mk_root("boot-b", 10, 80)
    r_c = mk_root("boot-c", 90, 200)

    # Trailing subsumed canary [A(0,100), B(10,80)] must stay on A with zero handoffs.
    feed_trailing = cf.CatalogFeed([str(r_b), str(r_a)], boot_mode="stitched")
    feed_trailing.play_until(base_ns + 110 * 1_000_000_000)
    assert feed_trailing.active_boot == "boot-a"
    assert feed_trailing.boot_changes == []
    assert feed_trailing.health_details()["boot_change_keys"] == []
    assert feed_trailing.health_details()["boot_handoff_seamless_keys"] == []

    # Middle subsumed canary [A(0,100), B(10,80), C(90,200)] skips B and switches A -> C seamlessly.
    feed_middle = cf.CatalogFeed([str(r_c), str(r_b), str(r_a)], boot_mode="stitched")
    feed_middle.play_until(base_ns + 110 * 1_000_000_000)
    assert feed_middle.active_boot == "boot-c"
    hd = feed_middle.health_details()
    assert hd["boot_change_keys"] == []
    assert hd["boot_handoff_seamless_keys"] == ["root|2|boot-a|boot-c"]
    assert hd["boot_handoff_gapped_keys"] == []
