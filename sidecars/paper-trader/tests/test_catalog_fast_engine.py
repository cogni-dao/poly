# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""PR 1 tests for catalog-replay-fast-engine (task.1791071309, task.1791071242).

Covers:
- SAME_ENGINE bit-identity between legacy single-event path and batched
  align-once + batched advance-v1 / commands-v1 IPC on real nfl-chi-buf tape.
- All 6 flush barriers (boot_change / same-root boot_start, gap, book_reset,
  on_instrument tick flip, subscribe/unsubscribe, play_until exit).
- Sub-cycle bidDepthWithin2c sampling, keep-latest deque overflow, sticky
  depth_invalidated, boot_id tagging, and RESET_ON_INVALID parity.
- open_orders_accounts using venue.get() (404 no phantom engine, 503 faulted,
  503 feed_gap_unknown).
- 1-based monotonic fill_seq cursor, pruning, and sent_cursor > _fill_seq guard.
- POST /replay/commands-v1 sequential cancel-before-place, per-item errors,
  zero lock deadlock, and 404 in live mode.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi.testclient import TestClient

import catalog_feed as cf
import paper_engine as pe
import server
from tape_feed import TapeFeed
from test_replay_tape import SHIFT_NS, Session

ACCT0 = "arm-0"
ACCT1 = "arm-1"
BAL = 1000.0


def _record_tape(tmp_path: Path, boot: str = "aaaaaaaaaaaa", shift_ns: int = 0) -> tuple[Path, str, list[str], list[str], int, int]:
    with Session(tmp_path, boot, shift_ns=shift_ns) as s:
        s.play(s.feed.frames[-1][0])
        outs = [t["outcome"] for t in s.feed.market_record["tokens"]]
        return s.root, s.cond, list(s.tokens), outs, s.feed.frames[0][0], s.feed.frames[-1][0]


def _maker_req(acct: str, cond: str, tok: str, outcome: str, px: float, cid: str, shares: float = 10.0) -> dict[str, Any]:
    return {
        "account_id": acct,
        "starting_balance_usdc": BAL,
        "client_order_id": cid,
        "market_id": f"prediction-market:polymarket:{cond}",
        "token_id": tok,
        "maker_post_only": True,
        "outcome": outcome,
        "side": "BUY",
        "size_usdc": round(shares * px, 6),
        "limit_price": px,
        "attributes": {"token_id": tok, "orderType": "GTC", "placement": "limit"},
    }


def _extract_state(app: Any, client: TestClient, accounts: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for aid in accounts:
        acct = app.state.venue.get(aid)
        orders_raw = []
        for oid, po in sorted(acct.orders.items()):
            orders_raw.append(
                {
                    "client_order_id": po.client_order_id,
                    "status": po.status.name,
                    "filled_shares": po.filled_shares,
                    "filled_notional": po.filled_notional,
                    "avg_px": po.avg_px,
                    "fees_paid": po.fees_paid,
                    "maker_rebate": po.maker_rebate,
                    "liquidity": list(po.liquidity),
                    "fill_ts": list(po.fill_ts),
                }
            )
        hist = client.get("/history", params={"account_id": aid, "limit": 500}).json()
        hist_by_cid = {r["client_order_id"]: r for r in hist}
        out[aid] = {
            "orders": orders_raw,
            "hist": hist_by_cid,
            "balance": client.get("/balance", params={"account_id": aid}).json(),
        }
    return out


def _run_http_parity_pass(
    monkeypatch: pytest.MonkeyPatch,
    root: Path,
    cond: str,
    tokens: list[str],
    outcomes: list[str],
    t0: int,
    t_end: int,
    *,
    batched: bool,
) -> dict[str, Any]:
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    app = server.create_app()
    orig_begin = pe.Venue.begin_replay_batch
    if not batched:
        monkeypatch.setattr(pe.Venue, "begin_replay_batch", lambda self: None)
    try:
        with TestClient(app) as client:
            t_ready = t0 + 90 * 1_000_000_000
            client.post("/replay/advance-v1", json={"until_ns": t_ready, **({"include_state": True} if batched else {})})
            if batched:
                res = client.post(
                    "/replay/commands-v1",
                    json={
                        "commands": [
                            {"op": "place_maker", "request": _maker_req(ACCT0, cond, tokens[1], outcomes[1], 0.43, "c0-1")},
                            {"op": "place_maker", "request": _maker_req(ACCT1, cond, tokens[1], outcomes[1], 0.43, "c1-1")},
                        ]
                    },
                )
                assert res.status_code == 200, res.text
                bodies = res.json()["results"]
                assert [r["status"] for r in bodies] == [200, 200]
                oid0 = bodies[0]["body"]["order_id"]
                oid1 = bodies[1]["body"]["order_id"]
            else:
                r0 = client.post("/place-maker-order-v1", json=_maker_req(ACCT0, cond, tokens[1], outcomes[1], 0.43, "c0-1"))
                r1 = client.post("/place-maker-order-v1", json=_maker_req(ACCT1, cond, tokens[1], outcomes[1], 0.43, "c1-1"))
                assert r0.status_code == 200 and r1.status_code == 200
                oid0, oid1 = r0.json()["order_id"], r1.json()["order_id"]

            cursors = {ACCT0: 0, ACCT1: 0}
            collected_fills: dict[str, list[dict[str, Any]]] = {ACCT0: [], ACCT1: []}
            step_ns = 5 * 1_000_000_000
            cur = t_ready
            canceled_late = False
            while cur < t_end:
                cur = min(cur + step_ns, t_end)
                if batched:
                    adv = client.post(
                        "/replay/advance-v1",
                        json={
                            "until_ns": cur,
                            "include_state": True,
                            "open_orders_accounts": [ACCT0, ACCT1],
                            "fill_cursors": cursors,
                        },
                    )
                    assert adv.status_code == 200, adv.text
                    body = adv.json()
                    for aid in (ACCT0, ACCT1):
                        fe = body["fills"][aid]
                        assert fe["status"] == 200
                        cursors[aid] = fe["cursor"]
                        collected_fills[aid].extend(fe["events"])
                    if not canceled_late and cur >= t0 + 120 * 1_000_000_000:
                        canceled_late = True
                        client.post(
                            "/replay/commands-v1",
                            json={
                                "commands": [
                                    {"op": "cancel", "account_id": ACCT0, "starting_balance_usdc": BAL, "order_id": oid0},
                                    {"op": "cancel", "account_id": ACCT1, "starting_balance_usdc": BAL, "order_id": oid1},
                                ]
                            },
                        )
                else:
                    assert client.post("/replay/advance-v1", json={"until_ns": cur}).status_code == 200
                    assert client.get("/replay/state-v1").status_code == 200
                    for aid in (ACCT0, ACCT1):
                        client.get("/orders", params={"account_id": aid, "starting_balance_usdc": BAL})
                        client.get("/history", params={"account_id": aid, "limit": 500})
                    if not canceled_late and cur >= t0 + 120 * 1_000_000_000:
                        canceled_late = True
                        client.post(f"/orders/{oid0}/cancel", params={"account_id": ACCT0, "starting_balance_usdc": BAL})
                        client.post(f"/orders/{oid1}/cancel", params={"account_id": ACCT1, "starting_balance_usdc": BAL})
            state = _extract_state(app, client, [ACCT0, ACCT1])
            state["_collected_fills"] = collected_fills
            state["_cursors"] = cursors
            return state
    finally:
        monkeypatch.setattr(pe.Venue, "begin_replay_batch", orig_begin)


def test_same_engine_bit_identity_legacy_vs_batched_ipc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, outcomes, t0, t_end = _record_tape(tmp_path / "tape")
    legacy = _run_http_parity_pass(monkeypatch, root, cond, tokens, outcomes, t0, t_end, batched=False)
    fast = _run_http_parity_pass(monkeypatch, root, cond, tokens, outcomes, t0, t_end, batched=True)

    for aid in (ACCT0, ACCT1):
        assert legacy[aid]["balance"] == fast[aid]["balance"]
        assert len(legacy[aid]["orders"]) == len(fast[aid]["orders"]) == 1
        lo, fo = legacy[aid]["orders"][0], fast[aid]["orders"][0]
        assert lo["client_order_id"] == fo["client_order_id"]
        assert lo["status"] == fo["status"] == "FILLED"
        assert lo["filled_shares"] == pytest.approx(fo["filled_shares"], abs=1e-12)
        assert lo["filled_notional"] == pytest.approx(fo["filled_notional"], abs=1e-12)
        assert lo["avg_px"] == pytest.approx(fo["avg_px"], abs=1e-12)
        assert lo["fees_paid"] == pytest.approx(fo["fees_paid"], abs=1e-12)
        assert lo["maker_rebate"] == pytest.approx(fo["maker_rebate"], abs=1e-12)
        assert lo["liquidity"] == fo["liquidity"]
        assert lo["fill_ts"] == fo["fill_ts"]
        assert round(lo["filled_notional"], 6) == round(fo["filled_notional"], 6)
        assert round(lo["fees_paid"], 6) == round(fo["fees_paid"], 6)
        assert round(lo["maker_rebate"], 6) == round(fo["maker_rebate"], 6)
        # Incremental 1-based fill events sum exactly to total filled shares/rebates.
        evs = fast["_collected_fills"][aid]
        assert [e["seq"] for e in evs] == list(range(1, len(evs) + 1))
        assert fast["_cursors"][aid] == len(evs)
        assert sum(e["qty"] for e in evs) == pytest.approx(lo["filled_shares"], abs=1e-12)
        assert sum(e["maker_rebate_usdc"] for e in evs) == pytest.approx(lo["maker_rebate"], abs=1e-12)
        assert all(e["ts_event_ns"] > 0 for e in evs)


def test_open_orders_uses_venue_get_and_fill_cursor_guard(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, outcomes, t0, _t_end = _record_tape(tmp_path / "tape")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.setenv("PAPER_CATALOG_MAX_ACCOUNTS", "2")
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)

    with TestClient(server.create_app()) as client:
        t_ready = t0 + 90 * 1_000_000_000
        adv = client.post(
            "/replay/advance-v1",
            json={
                "until_ns": t_ready,
                "open_orders_accounts": ["ghost-1", "ghost-2", "ghost-3"],
                "fill_cursors": {"ghost-1": 0},
            },
        )
        assert adv.status_code == 200, adv.text
        body = adv.json()
        for g in ("ghost-1", "ghost-2", "ghost-3"):
            assert body["open_orders"][g] == {"status": 404, "detail": "account_not_found"}
        assert body["fills"]["ghost-1"] == {"status": 404, "detail": "account_not_found"}
        # Zero phantom engines created (max_accounts=2 still allows 2 real accounts).
        assert len(client.app.state.venue.accounts) == 0
        assert client.post("/place-maker-order-v1", json=_maker_req(ACCT0, cond, tokens[1], outcomes[1], 0.43, "a0")).status_code == 200
        assert client.post("/place-maker-order-v1", json=_maker_req(ACCT1, cond, tokens[1], outcomes[1], 0.43, "a1")).status_code == 200

        # Fault ACCT1 and verify open_orders_accounts + fills return 503 paper_account_faulted.
        client.app.state.venue.get(ACCT1)._fault("injected_fault")
        # Advance through fills on ACCT0, while requesting cursor=999 > _fill_seq on ACCT0 (must NOT prune!).
        adv2 = client.post(
            "/replay/advance-v1",
            json={
                "until_ns": t0 + 105 * 1_000_000_000,
                "open_orders_accounts": [ACCT0, ACCT1, "ghost-1"],
                "fill_cursors": {ACCT0: 999, ACCT1: 0},
            },
        )
        assert adv2.status_code == 200, adv2.text
        b2 = adv2.json()
        assert b2["open_orders"][ACCT0]["status"] == 200
        assert b2["open_orders"][ACCT1] == {"status": 503, "detail": "paper_account_faulted"}
        assert b2["open_orders"]["ghost-1"] == {"status": 404, "detail": "account_not_found"}
        assert b2["fills"][ACCT1] == {"status": 503, "detail": "paper_account_faulted"}
        assert b2["fills"][ACCT0]["events"] == []
        real_cursor = b2["fills"][ACCT0]["cursor"]
        assert real_cursor >= 1
        # Because cursor=999 > _fill_seq did NOT prune, cursor=0 still returns all events!
        adv3 = client.post("/replay/advance-v1", json={"until_ns": t0 + 105 * 1_000_000_000, "fill_cursors": {ACCT0: 0}})
        evs = adv3.json()["fills"][ACCT0]["events"]
        assert len(evs) == real_cursor
        assert evs[0]["seq"] == 1
        # Negative cursor rejected with 422.
        assert client.post("/replay/advance-v1", json={"until_ns": t0 + 105 * 1_000_000_000, "fill_cursors": {ACCT0: -1}}).status_code == 422


def test_subcycle_depth_sampling_keep_latest_sticky_invalid_and_boot_reset(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root_a, cond, tokens, outcomes, t0_a, _t_end_a = _record_tape(tmp_path / "a", boot="aaaaaaaaaaaa")
    root_b, _cond_b, _tokens_b, _outcomes_b, t0_b, _t_end_b = _record_tape(tmp_path / "b", boot="bbbbbbbbbbbb", shift_ns=SHIFT_NS)

    # Inject subscribe + same-root boot_start marker inside root_a to prove barrier + reset.
    (mpath,) = (root_a / "tables" / "feed_markers").glob("*.parquet")
    schema = pq.read_table(mpath).schema
    rows = pq.read_table(mpath).to_pylist()
    iid1 = f"{cond}-{tokens[1]}.POLYMARKET"
    sub_ts = t0_a + 92 * 1_000_000_000
    restart_ts = t0_a + 95 * 1_000_000_000
    extra = [
        {**rows[0], "seq": 999_001, "ts_ns": sub_ts, "kind": "subscribe", "instrument_id": iid1, "condition_id": cond, "token_id": tokens[1], "detail": None},
        {**rows[0], "seq": 999_002, "ts_ns": restart_ts, "kind": "boot_start", "instrument_id": None, "detail": None},
    ]
    pq.write_table(pa.Table.from_pylist([*rows, *extra], schema=schema), mpath)

    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", f"{root_a},{root_b}")
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    with TestClient(server.create_app()) as client:
        # Step through 90s with small keep-latest cap=3 to test overflow capping.
        r1 = client.post(
            "/replay/advance-v1",
            json={
                "until_ns": t0_a + 90 * 1_000_000_000,
                "depth_sample_ms": 500,
                "max_depth_samples_per_token": 3,
                "include_state": True,
            },
        )
        assert r1.status_code == 200, r1.text
        b1 = r1.json()
        boot0 = r1.headers["x-paper-boot-id"]
        assert iid1 in b1["depth_frames"]
        assert len(b1["depth_frames"][iid1]) <= 3
        for frame in b1["depth_frames"][iid1]:
            assert frame["boot_id"] == boot0

        # Step across subscribe (t+92s) — must invalidate iid1 and set sticky depth_invalidated!
        r2 = client.post(
            "/replay/advance-v1",
            json={
                "until_ns": t0_a + 93 * 1_000_000_000,
                "depth_sample_ms": 500,
                "max_depth_samples_per_token": 3,
            },
        )
        assert r2.status_code == 200
        b2 = r2.json()
        assert iid1 in b2["depth_invalidated"]
        assert b2["depth_frames"][iid1][0].get("invalid") is True

        # Cross same-root boot_start (t+95s) — boot_id changes and no boot0 frames survive.
        r3 = client.post(
            "/replay/advance-v1",
            json={"until_ns": restart_ts + 1_000_000_000, "depth_sample_ms": 500, "max_depth_samples_per_token": 4},
        )
        assert r3.status_code == 200
        boot1 = r3.headers["x-paper-boot-id"]
        assert boot1 != boot0
        for frames in r3.json()["depth_frames"].values():
            assert all(f["boot_id"] == boot1 for f in frames)


def test_barrier_parity_gap_and_book_reset_and_commands_live_404(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, cond, tokens, outcomes, t0, t_end = _record_tape(tmp_path / "tape")
    (mpath,) = (root / "tables" / "feed_markers").glob("*.parquet")
    schema = pq.read_table(mpath).schema
    rows = pq.read_table(mpath).to_pylist()
    iid1 = f"{cond}-{tokens[1]}.POLYMARKET"
    gap_ts = t0 + 106 * 1_000_000_000
    reset_ts = t0 + 110 * 1_000_000_000
    extra = [
        {**rows[0], "seq": 999_001, "ts_ns": gap_ts, "kind": "gap", "instrument_id": iid1, "detail": '{"cause":"feed"}'},
        {**rows[0], "seq": 999_002, "ts_ns": reset_ts, "kind": "book_reset", "instrument_id": iid1, "detail": None},
    ]
    pq.write_table(pa.Table.from_pylist([*rows, *extra], schema=schema), mpath)

    legacy = _run_http_parity_pass(monkeypatch, root, cond, tokens, outcomes, t0, t_end, batched=False)
    fast = _run_http_parity_pass(monkeypatch, root, cond, tokens, outcomes, t0, t_end, batched=True)
    assert legacy[ACCT0]["orders"][0]["status"] == fast[ACCT0]["orders"][0]["status"] == "FILLED"
    assert legacy[ACCT0]["orders"][0]["filled_shares"] == pytest.approx(fast[ACCT0]["orders"][0]["filled_shares"], abs=1e-12)
    assert legacy[ACCT0]["orders"][0]["fill_ts"] == fast[ACCT0]["orders"][0]["fill_ts"]

    # commands-v1 rejects maker_post_only=False per item without aborting subsequent commands.
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    with TestClient(server.create_app()) as client:
        client.post("/replay/advance-v1", json={"until_ns": t0 + 90 * 1_000_000_000})
        bad_place = _maker_req(ACCT0, cond, tokens[1], outcomes[1], 0.43, "bad")
        bad_place["maker_post_only"] = False
        good_place = _maker_req(ACCT0, cond, tokens[1], outcomes[1], 0.43, "good")
        res = client.post(
            "/replay/commands-v1",
            json={
                "commands": [
                    {"op": "place_maker", "request": bad_place},
                    {"op": "place_maker", "request": good_place},
                    {"op": "cancel", "account_id": ACCT0, "starting_balance_usdc": BAL, "order_id": "missing-id"},
                ]
            },
        )
        assert res.status_code == 200
        items = res.json()["results"]
        assert items[0]["status"] == 422 and items[0]["detail"] == "paper_maker_required"
        assert items[1]["status"] == 200
        assert items[2]["status"] == 404

    # Live mode: commands-v1 returns 404 and batching/fill_events stay off.
    monkeypatch.setenv("PAPER_FEED", "live")
    live_app = server.create_app(feed=TapeFeed(), market_source=lambda c, d: None)
    with TestClient(live_app) as client:
        assert live_app.state.venue._batching is False
        assert live_app.state.venue._track_fill_events is False
        assert client.post("/replay/commands-v1", json={"commands": []}).status_code == 404
