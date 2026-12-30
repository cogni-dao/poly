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

import json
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

    # Live mode: commands-v1 and /replay/health return 404 and batching/fill_events stay off.
    monkeypatch.setenv("PAPER_FEED", "live")
    live_app = server.create_app(feed=TapeFeed(), market_source=lambda c, d: None)
    with TestClient(live_app) as client:
        assert live_app.state.venue._batching is False
        assert live_app.state.venue._track_fill_events is False
        assert client.post("/replay/commands-v1", json={"commands": []}).status_code == 404
        assert client.get("/replay/health").status_code == 404


def test_conditions_file_and_inline_validation(tmp_path: Path) -> None:
    import catalog_feed

    many = [f"0x{i:064x}" for i in range(1, 2501)]
    json_env = tmp_path / "conds.json"
    json_env.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "datasetId": "ds-1",
                "split": "train",
                "manifestSha256": "a" * 64,
                "conditions": [many[0].upper(), *many[1:]],
            }
        )
        + "\n",
        encoding="utf-8",
    )
    loaded = catalog_feed.load_conditions_file(json_env)
    assert len(loaded) == 2500
    assert many[0] in loaded and many[-1] in loaded

    # JSON envelope without schemaVersion is also accepted.
    no_sv = tmp_path / "nosv.json"
    no_sv.write_text(json.dumps({"conditions": [many[0]]}), encoding="utf-8")
    assert catalog_feed.load_conditions_file(no_sv) == frozenset({many[0]})

    # Newline text with blank lines & comments.
    txt = tmp_path / "conds.txt"
    txt.write_text(f"# header\n\n{many[0].upper()}\n{many[1]}\n", encoding="utf-8")
    assert catalog_feed.load_conditions_file(txt) == frozenset({many[0], many[1]})

    # Inline env var.
    assert catalog_feed.load_conditions_from_environ({"PAPER_CATALOG_CONDITIONS": f"{many[0]},{many[1]}"}) == frozenset(
        {many[0], many[1]}
    )
    assert catalog_feed.load_conditions_from_environ({}) is None

    # Fail closed cases.
    bad_cases = [
        ("bad_sv.json", json.dumps({"schemaVersion": 2, "conditions": [many[0]]})),
        ("float_sv.json", json.dumps({"schemaVersion": 1.0, "conditions": [many[0]]})),
        ("bool_sv.json", json.dumps({"schemaVersion": True, "conditions": [many[0]]})),
        ("empty_arr.json", json.dumps({"schemaVersion": 1, "conditions": []})),
        ("array_root.json", json.dumps([many[0]])),
        ("bad_json.json", "{not valid"),
        ("bad_hex.txt", "0x1234\n"),
        ("empty.txt", "# only comment\n\n"),
    ]
    for name, body in bad_cases:
        p = tmp_path / name
        p.write_text(body, encoding="utf-8")
        with pytest.raises(ValueError):
            catalog_feed.load_conditions_file(p)

    # Missing file & symlink rejected.
    with pytest.raises(ValueError):
        catalog_feed.load_conditions_file(tmp_path / "missing.json")
    link = tmp_path / "link.json"
    link.symlink_to(json_env)
    with pytest.raises(ValueError):
        catalog_feed.load_conditions_file(link)

    # Dual env vars rejected.
    with pytest.raises(ValueError):
        catalog_feed.load_conditions_from_environ(
            {"PAPER_CATALOG_CONDITIONS_FILE": str(json_env), "PAPER_CATALOG_CONDITIONS": many[0]}
        )


def test_catalog_feed_condition_filtering_skips_excluded_parquet_and_filters_markers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import shutil
    from catalog_feed import CatalogFeed

    root_a, cond_a, tokens_a, _outcomes_a, t0, t_end = _record_tape(tmp_path / "tape_a")
    # Build a second distinct condition inside the same root by copying Parquet files with renamed ids.
    cond_b = "0x" + "bb" * 32
    cond_a_lc = cond_a.lower()
    # Ensure cond_a is valid 64-hex (if _record_tape uses non-64-hex, remap cleanly).
    if len(cond_a_lc) != 66:
        cond_a_new = "0x" + "aa" * 32
    else:
        cond_a_new = cond_a_lc

    root = tmp_path / "merged" / "boot-sharded"
    # Rewrite feed_markers and copy binary_option/deltas/trades for cond_a_new + cond_b.
    def copy_cond(dst_cond: str, tok_offset: int, corrupt_deltas: bool = False) -> tuple[str, str]:
        t0_id = str(int(tokens_a[0]) + tok_offset)
        t1_id = str(int(tokens_a[1]) + tok_offset)
        for cls_dir in ("binary_option", "order_book_deltas", "trade_tick"):
            src_cls = root_a / "data" / cls_dir
            if not src_cls.is_dir():
                continue
            for old_dir in sorted(src_cls.iterdir()):
                old_iid = old_dir.name
                old_tok = old_iid.split("-", 1)[1].rsplit(".", 1)[0]
                new_tok = t0_id if old_tok == tokens_a[0] else t1_id
                new_iid = f"{dst_cond}-{new_tok}.POLYMARKET"
                dst_dir = root / "data" / cls_dir / new_iid
                dst_dir.mkdir(parents=True, exist_ok=True)
                for pf in sorted(old_dir.glob("*.parquet")):
                    if corrupt_deltas and cls_dir in ("order_book_deltas", "trade_tick"):
                        (dst_dir / pf.name).write_bytes(b"NOT_PARQUET")
                        continue
                    tbl = pq.read_table(pf)
                    if cls_dir == "binary_option" and "id" in tbl.column_names:
                        tbl = tbl.set_column(
                            tbl.schema.get_field_index("id"),
                            "id",
                            pa.array([new_iid] * tbl.num_rows),
                        )
                    elif cls_dir in ("order_book_deltas", "trade_tick") and "instrument_id" in tbl.column_names:
                        tbl = tbl.set_column(
                            tbl.schema.get_field_index("instrument_id"),
                            "instrument_id",
                            pa.array([new_iid] * tbl.num_rows),
                        )
                    pq.write_table(tbl, dst_dir / pf.name)
        return t0_id, t1_id

    ta0, ta1 = copy_cond(cond_a_new, 0, corrupt_deltas=False)
    tb0, tb1 = copy_cond(cond_b, 1000, corrupt_deltas=True)

    (mpath,) = (root_a / "tables" / "feed_markers").glob("*.parquet")
    orig_rows = pq.read_table(mpath).to_pylist()
    schema = pq.read_table(mpath).schema
    new_rows = []
    seq = 1
    for r in orig_rows:
        if r["kind"] == "boot_start" or r["kind"] == "boot_end":
            new_rows.append({**r, "seq": seq})
            seq += 1
        elif r["instrument_id"]:
            old_tok = r["instrument_id"].split("-", 1)[1].rsplit(".", 1)[0]
            for c_id, t_pair in ((cond_a_new, (ta0, ta1)), (cond_b, (tb0, tb1))):
                nt = t_pair[0] if old_tok == tokens_a[0] else t_pair[1]
                new_rows.append(
                    {
                        **r,
                        "seq": seq,
                        "condition_id": c_id if r["condition_id"] else r["condition_id"],
                        "token_id": nt if r["token_id"] else r["token_id"],
                        "instrument_id": f"{c_id}-{nt}.POLYMARKET",
                    }
                )
                seq += 1
    # Add 1 global token-less gap + 1 book_reset per condition + 1 token-scoped feed gap on cond_b.
    new_rows.extend(
        [
            {**orig_rows[0], "seq": seq, "ts_ns": t0 + 10_000_000_000, "kind": "gap", "instrument_id": "", "condition_id": "", "token_id": "", "detail": '{"cause":"overflow"}'},
            {**orig_rows[0], "seq": seq + 1, "ts_ns": t0 + 11_000_000_000, "kind": "book_reset", "instrument_id": f"{cond_a_new}-{ta0}.POLYMARKET", "condition_id": cond_a_new, "token_id": ta0, "detail": None},
            {**orig_rows[0], "seq": seq + 2, "ts_ns": t0 + 12_000_000_000, "kind": "book_reset", "instrument_id": f"{cond_b}-{tb0}.POLYMARKET", "condition_id": cond_b, "token_id": tb0, "detail": None},
            {**orig_rows[0], "seq": seq + 3, "ts_ns": t0 + 13_000_000_000, "kind": "gap", "instrument_id": f"{cond_b}-{tb0}.POLYMARKET", "condition_id": cond_b, "token_id": tb0, "detail": '{"cause":"feed"}'},
        ]
    )
    dst_m = root / "tables" / "feed_markers"
    dst_m.mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.Table.from_pylist(new_rows, schema=schema), dst_m / "0001.parquet")

    # Shard A must NEVER open corrupt cond_b deltas/trades.
    feed_a = CatalogFeed([str(root)], conditions=frozenset({cond_a_new}))
    feed_a.drain()
    assert feed_a.read_errors == []
    assert feed_a.market(cond_a_new) is not None
    assert feed_a.market(cond_b) is None
    assert feed_a.book_resets == 1
    assert feed_a.instrument_updates == 2
    assert len(feed_a.tape_gaps) == 1  # global token-less overflow gap preserved

    # Disjoint shard Parquet read errors are counted separately from shared global errors.
    hd_a = feed_a.health_details()
    assert hd_a["global_read_errors"] == []
    assert hd_a["shard_read_errors"] == 0
    assert len(hd_a["tape_gap_keys"]) == 1
    feed_b = CatalogFeed([str(root)], conditions=frozenset({cond_b}))
    feed_b.drain()
    hd_b = feed_b.health_details()
    assert hd_b["shard_read_errors"] >= 1
    assert hd_b["tape_gap_keys"] == hd_a["tape_gap_keys"]  # global gap identical for dedupe

    # /replay/health works in catalog mode and returns 404 in live mode.
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.setenv("PAPER_CATALOG_CONDITIONS", cond_b)
    monkeypatch.delenv("PAPER_CATALOG_CONDITIONS_FILE", raising=False)
    with TestClient(server.create_app()) as client:
        client.post("/replay/advance-v1", json={"until_ns": t_end})
        hr = client.get("/replay/health")
        assert hr.status_code == 200
        hbody = hr.json()
        assert hbody["shard_read_errors"] >= 1
        assert len(hbody["tape_gap_keys"]) == 1
        assert hbody["global_read_errors"] == []
    monkeypatch.delenv("PAPER_CATALOG_CONDITIONS", raising=False)

    # Confirm server lifespan fails closed on conflicting conditions env vars.
    cond_file = tmp_path / "one.json"
    cond_file.write_text(json.dumps({"schemaVersion": 1, "conditions": [cond_a_new]}), encoding="utf-8")
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.setenv("PAPER_CATALOG_CONDITIONS_FILE", str(cond_file))
    monkeypatch.setenv("PAPER_CATALOG_CONDITIONS", cond_b)
    with pytest.raises(ValueError, match="cannot set both"):
        with TestClient(server.create_app()):
            pass
    shutil.rmtree(tmp_path / "tape_a", ignore_errors=True)


def test_cross_root_boot_change_keys_and_boot_prefixed_global_read_errors(tmp_path: Path) -> None:
    from catalog_feed import CatalogFeed

    cond_a = "0x" + "11" * 32
    cond_b = "0x" + "22" * 32
    iid_a = f"{cond_a}-101.POLYMARKET"
    iid_b = f"{cond_b}-201.POLYMARKET"
    base_ns = 1_766_200_000 * 1_000_000_000

    schema = pa.schema(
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

    def write_boot(name: str, rows: list[dict[str, Any]], corrupt_marker: bool = False) -> Path:
        r = tmp_path / name
        m = r / "tables" / "feed_markers"
        m.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.Table.from_pylist(rows, schema=schema), m / "0001.parquet")
        if corrupt_marker:
            (m / "0002.parquet").write_bytes(b"NOT_PARQUET")
        return r

    r0 = write_boot(
        "boot-0",
        [
            {"seq": 1, "ts_ns": base_ns, "kind": "boot_start", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
            {"seq": 2, "ts_ns": base_ns + 5_000_000_000, "kind": "boot_end", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
        ],
        corrupt_marker=True,
    )
    # In boot-1, cond_a has an event at +7s (switches on event ts); cond_b has nothing until +10s cycle boundary.
    r1 = write_boot(
        "boot-1",
        [
            {"seq": 1, "ts_ns": base_ns + 6_000_000_000, "kind": "boot_start", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
            {"seq": 2, "ts_ns": base_ns + 7_000_000_000, "kind": "subscribe", "instrument_id": iid_a, "condition_id": cond_a, "token_id": "101", "detail": None},
            {"seq": 3, "ts_ns": base_ns + 12_000_000_000, "kind": "boot_end", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
        ],
        corrupt_marker=True,
    )

    feed_a = CatalogFeed([str(r0), str(r1)], conditions=frozenset({cond_a}))
    feed_b = CatalogFeed([str(r0), str(r1)], conditions=frozenset({cond_b}))
    feed_a.play_until(base_ns + 10_000_000_000)
    feed_b.play_until(base_ns + 10_000_000_000)

    hd_a = feed_a.health_details()
    hd_b = feed_b.health_details()
    assert hd_a["boot_change_keys"] == ["root|1|boot-0|boot-1"]
    assert hd_b["boot_change_keys"] == ["root|1|boot-0|boot-1"]
    # Two boots with identically named corrupt marker files yield two distinct boot-prefixed global errors.
    assert len(hd_a["global_read_errors"]) == 2
    assert any(e.startswith("boot-0:feed_markers:0002.parquet:") for e in hd_a["global_read_errors"])
    assert any(e.startswith("boot-1:feed_markers:0002.parquet:") for e in hd_a["global_read_errors"])
    assert hd_a["global_read_errors"] == hd_b["global_read_errors"]


def test_bid_depth_within_2c_early_break_and_non_finite_above_cutoff() -> None:
    """Opt 2: descending early-break matches full scan even with non-finite levels above cutoff."""

    class FakePx:
        def __init__(self, v: float) -> None:
            self._v = v

        def as_double(self) -> float:
            return self._v

    class FakeLvl:
        def __init__(self, px: float, sz: float) -> None:
            self.price = FakePx(px)
            self._sz = sz

        def size(self) -> float:
            return self._sz

    class FakeBook:
        def __init__(self, rows: list[tuple[float, float]]) -> None:
            self._rows = [FakeLvl(px, sz) for px, sz in rows]

        def bids(self) -> list[FakeLvl]:
            return self._rows

    # Non-finite price/size, zero, negative all placed ABOVE cutoff; 0.479 below cutoff must break before 0.495 trailing row.
    book = FakeBook(
        [
            (0.50, 10.0),
            (float("nan"), 999.0),
            (float("inf"), 888.0),
            (0.49, float("nan")),
            (0.49, float("inf")),
            (0.49, 0.0),
            (0.49, -5.0),
            (0.49, 25.0),
            (0.48, 15.0),
            (0.479, 777.0),
            (0.495, 555.0),
        ]
    )
    assert server._bid_depth_within_2c is cf.bid_depth_within_2c
    assert cf.bid_depth_within_2c(book, 0.50) == 50.0
    assert cf.bid_depth_within_2c(book, None) is None
    assert cf.bid_depth_within_2c(book, float("nan")) is None
    assert cf.bid_depth_within_2c(FakeBook([]), 0.50) == 0.0
    assert cf.bid_depth_within_2c(FakeBook([(0.47, 100.0)]), 0.50) == 0.0


def test_maybe_sample_depth_gates_before_bid_depth_call(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Opt 1: bid_depth_within_2c is skipped when ev_ms - prev_ms < depth_sample_ms, keeping invalidation on every delta."""
    root, _cond, _toks, _outs, t0, t_end = _record_tape(tmp_path)
    calls = {"n": 0}
    orig = cf.bid_depth_within_2c

    def counting(book: Any, bid_val: float | None) -> float | None:
        calls["n"] += 1
        return orig(book, bid_val)

    monkeypatch.setattr(cf, "bid_depth_within_2c", counting)
    feed = cf.CatalogFeed([str(root)])
    class DummyVenue:
        def on_deltas(self, _d: Any) -> None: pass
        def on_trade(self, _t: Any) -> None: pass
        def on_instrument(self, _i: Any) -> None: pass
        def on_gap(self, _iids: Any) -> None: pass
    feed.attach(DummyVenue())
    feed.configure_depth_sampling(500, 16)
    emitted = 0
    invalidated_steps = 0
    step_ns = 5_000_000_000
    cur = t0
    while cur <= t_end + step_ns:
        feed.play_until(cur)
        frames, inv = feed.drain_depth_frames()
        emitted += sum(len(v) for v in frames.values())
        invalidated_steps += len(inv)
        cur += step_ns
    assert emitted > 0
    # Previously calls["n"] fired on every delta (~11k); gating cuts it to ~344 (few dozen cleared by invalidations).
    assert calls["n"] >= emitted
    assert calls["n"] < 500
    assert invalidated_steps >= 0


def test_file_stream_queries_one_file_at_a_time_and_isolates_corrupt(tmp_path: Path) -> None:
    """1-file-per-query memory & precision invariant: never batch files across catalog.query(); isolate corrupt files."""
    from nautilus_trader.model.data import BookOrder, OrderBookDelta
    from nautilus_trader.model.enums import BookAction, OrderSide, RecordFlag
    from nautilus_trader.model.identifiers import InstrumentId
    from nautilus_trader.model.objects import Price, Quantity
    from nautilus_trader.persistence.catalog import ParquetDataCatalog

    cond = "0x" + "aa" * 32
    tok = "9001"
    iid_str = f"{cond}-{tok}.POLYMARKET"
    iid = InstrumentId.from_str(iid_str)
    root = tmp_path / "mixed"
    cat = ParquetDataCatalog(str(root), fs_protocol="file", fs_storage_options={})
    base_ns = 1_766_200_000 * 1_000_000_000

    d1 = OrderBookDelta(
        instrument_id=iid,
        action=BookAction.ADD,
        order=BookOrder(OrderSide.BUY, Price.from_str("0.55"), Quantity.from_str("10.00"), 1),
        flags=RecordFlag.F_LAST,
        sequence=1,
        ts_event=base_ns,
        ts_init=base_ns,
    )
    d2 = OrderBookDelta(
        instrument_id=iid,
        action=BookAction.ADD,
        order=BookOrder(OrderSide.BUY, Price.from_str("0.555"), Quantity.from_str("12.00"), 2),
        flags=RecordFlag.F_LAST,
        sequence=2,
        ts_event=base_ns + 1_000_000,
        ts_init=base_ns + 1_000_000,
    )
    d3 = OrderBookDelta(
        instrument_id=iid,
        action=BookAction.ADD,
        order=BookOrder(OrderSide.BUY, Price.from_str("0.556"), Quantity.from_str("12.345"), 3),
        flags=RecordFlag.F_LAST,
        sequence=3,
        ts_event=base_ns + 2_000_000,
        ts_init=base_ns + 2_000_000,
    )
    for d in (d1, d2, d3):
        cat.write_data([d])
    delta_dir = root / "data" / "order_book_deltas" / iid_str
    corrupt = delta_dir / "2026-12-20T00-00-00-000000000Z_2026-12-20T00-00-01-000000000Z.parquet"
    corrupt.write_bytes(b"NOT_A_PARQUET_FILE")
    all_files = sorted(str(p) for p in delta_dir.glob("*.parquet"))
    assert len(all_files) == 4

    m_schema = pa.schema(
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
    mdir = root / "tables" / "feed_markers"
    mdir.mkdir(parents=True, exist_ok=True)
    pq.write_table(
        pa.Table.from_pylist(
            [
                {"seq": 1, "ts_ns": base_ns - 1, "kind": "boot_start", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
                {"seq": 2, "ts_ns": base_ns + 10_000_000, "kind": "boot_end", "instrument_id": "", "condition_id": "", "token_id": "", "detail": None},
            ],
            schema=m_schema,
        ),
        mdir / "0001.parquet",
    )
    feed = cf.CatalogFeed([str(root)])
    orig_query = feed.roots[0].catalog.query
    batch_sizes: list[int] = []

    def spy_query(*args: Any, **kwargs: Any) -> Any:
        files_arg = kwargs.get("files")
        batch_sizes.append(len(files_arg) if files_arg is not None else -1)
        return orig_query(*args, **kwargs)

    feed.roots[0].catalog.query = spy_query
    seen_prices: list[tuple[int, float, float]] = []
    for ev in feed._file_stream(0, feed.roots[0], iid_str, all_files, OrderBookDelta, "deltas", cf.PRIO_DELTAS):
        for dx in ev[5].deltas:
            seen_prices.append((dx.sequence, dx.order.price.as_double(), dx.order.size.as_double()))
    assert batch_sizes == [1, 1, 1, 1]
    assert seen_prices == [
        (1, 0.55, 10.0),
        (2, 0.555, 12.0),
        (3, 0.556, 12.345),
    ]
    assert len(feed.read_errors) == 1
    assert corrupt.name in feed.read_errors[0]


def test_lazy_dispatch_bit_exact_parity_with_eager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Opt 5: catalog_lazy_dispatch=True matches catalog_lazy_dispatch=False bit-for-bit across place/fill/cancel/re-enter/gap."""
    root, cond, tokens, outcomes, t0, t_end = _record_tape(tmp_path)

    orig_venue = server.Venue

    def run_variant(lazy: bool) -> dict[str, Any]:
        monkeypatch.setenv("PAPER_FEED", "catalog")
        monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
        monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)

        def patched_venue(*args: Any, **kwargs: Any) -> Any:
            kwargs["catalog_lazy_dispatch"] = lazy
            return orig_venue(*args, **kwargs)

        monkeypatch.setattr(server, "Venue", patched_venue)
        app = server.create_app()
        with TestClient(app) as client:
            assert app.state.venue._catalog_lazy_dispatch is lazy
            step_ns = 5_000_000_000
            seq = 0
            placed_ids: list[str] = []
            for idx, cur in enumerate(range(t0 + 10 * 1_000_000_000, t_end + step_ns, step_ns)):
                adv = client.post("/replay/advance-v1", json={"until_ns": cur, "include_state": True, "open_orders_accounts": [ACCT0, ACCT1]})
                assert adv.status_code == 200
                body = adv.json()
                books = body["books"]
                iid0 = f"{cond}-{tokens[0]}.POLYMARKET"
                b0 = books.get(iid0)
                if idx == 0 and b0 and b0["bid"] is not None:
                    # Place resting bid on ACCT0 (token 0) and aggressive-near-bid on ACCT1 (token 0).
                    seq += 1
                    r0 = client.post("/replay/commands-v1", json={"commands": [{"op": "place_maker", "request": _maker_req(ACCT0, cond, tokens[0], outcomes[0], round(max(0.01, b0["bid"] - 0.01), 2), f"a0-{seq}")}]})
                    assert r0.status_code == 200
                    if r0.json()["results"][0]["status"] == 200:
                        placed_ids.append(r0.json()["results"][0]["body"]["order_id"])
                    seq += 1
                    r1 = client.post("/replay/commands-v1", json={"commands": [{"op": "place_maker", "request": _maker_req(ACCT1, cond, tokens[0], outcomes[0], b0["bid"], f"a1-{seq}")}]})
                    assert r1.status_code == 200
                elif idx == 4 and placed_ids:
                    # Cancel ACCT0 so it detaches cleanly with 0 open orders while tape keeps advancing.
                    oid = placed_ids.pop(0)
                    client.post("/replay/commands-v1", json={"commands": [{"op": "cancel", "order_id": oid, "account_id": ACCT0, "starting_balance_usdc": BAL}]})
                elif idx == 12 and b0 and b0["bid"] is not None:
                    # Re-enter on ACCT0 after skipping deltas while detached (exercises CLEAR+snapshot re-seed).
                    seq += 1
                    client.post("/replay/commands-v1", json={"commands": [{"op": "place_maker", "request": _maker_req(ACCT0, cond, tokens[0], outcomes[0], b0["bid"], f"a0-{seq}")}]})
            # Verify O(1) open-order index agrees with full scan on every account.
            for aid in (ACCT0, ACCT1):
                acct = app.state.venue.get(aid)
                expected_open = [po.order_id for po in acct.orders.values() if po.is_open]
                assert [po.order_id for po in acct.open_orders()] == expected_open
                for iid_k in acct.instruments:
                    cnt = sum(1 for po in acct.orders.values() if po.iid == iid_k and po.is_open)
                    assert acct._open_count_by_iid.get(iid_k, 0) == cnt
            return _extract_state(app, client, [ACCT0, ACCT1])

    eager = run_variant(False)
    lazy = run_variant(True)
    assert lazy == eager


def test_open_order_index_idempotent_and_on_unsubscribe_drops_idle_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Opt 5: O(1) open-order index handles cancel/housekeep; on_unsubscribe drops active-idle & detached-loaded books only."""
    root, cond, tokens, outcomes, t0, t_end = _record_tape(tmp_path)
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    app = server.create_app()
    with TestClient(app) as client:
        venue = app.state.venue
        assert venue._catalog_lazy_dispatch is True
        adv = client.post("/replay/advance-v1", json={"until_ns": t0 + 15 * 1_000_000_000, "include_state": True})
        assert adv.status_code == 200
        iid_str = f"{cond}-{tokens[0]}.POLYMARKET"
        bid = adv.json()["books"][iid_str]["bid"]

        # Place open order on ACCT0, open-then-cancel on ACCT1, open-then-detach on acct-2.
        r0 = client.post("/place-maker-order-v1", json=_maker_req(ACCT0, cond, tokens[0], outcomes[0], round(max(0.01, bid - 0.02), 2), "u-0"))
        assert r0.status_code == 200
        r1 = client.post("/place-maker-order-v1", json=_maker_req(ACCT1, cond, tokens[0], outcomes[0], round(max(0.01, bid - 0.02), 2), "u-1"))
        assert r1.status_code == 200
        r2 = client.post("/place-maker-order-v1", json=_maker_req("acct-2", cond, tokens[0], outcomes[0], round(max(0.01, bid - 0.02), 2), "u-2"))
        assert r2.status_code == 200

        a0 = venue.get(ACCT0)
        a1 = venue.get(ACCT1)
        a2 = venue.get("acct-2")
        iid0 = next(iter(a0._open_count_by_iid))
        assert a0.has_open_on(iid0)
        assert a1.has_open_on(iid0)
        assert a2.has_open_on(iid0)
        assert iid0 in a0._book_loaded and iid0 in a1._book_loaded and iid0 in a2._book_loaded

        # Cancel ACCT1 and acct-2; calling _sync_open_index twice must stay idempotent.
        po1 = a1.orders[r1.json()["order_id"]]
        po2 = a2.orders[r2.json()["order_id"]]
        assert a1.cancel(po1) is True
        a1._sync_open_index(po1)
        assert a2.cancel(po2) is True
        assert not a1.has_open_on(iid0) and iid0 not in a1._open_count_by_iid
        assert not a2.has_open_on(iid0) and iid0 not in a2._open_count_by_iid

        # Advance 1 step so acct-2 detaches from token_engines while keeping iid0 in _book_loaded.
        venue.begin_replay_batch()
        try:
            assert a0 in venue._active_token_engines.get(iid0, set())
            assert a1 not in venue.token_engines.get(iid0, set())
            assert iid0 in a2._book_loaded
            # Re-add a1 to token_engines to exercise the active-idle path too.
            venue.token_engines.setdefault(iid0, set()).add(a1)
            venue._active_token_engines.setdefault(iid0, set()).add(a1)
            venue.on_unsubscribe(iid0, venue.feed.now_ns())
            # Open-order account stays attached and loaded; idle accounts (both active-idle & detached-loaded) are dropped.
            assert iid0 in a0._book_loaded and a0 in venue.token_engines.get(iid0, set())
            assert iid0 not in a1._book_loaded and a1 not in venue.token_engines.get(iid0, set())
            assert iid0 not in a2._book_loaded and a2 not in venue.token_engines.get(iid0, set())
        finally:
            venue.end_replay_batch()
            assert venue._active_token_engines == {}
        a1.housekeep(venue.feed.now_ns())
        assert a1.open_orders() == []


def test_detached_account_instrument_update_gap_and_reattach(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Opt 5: detached account ignores mid-gap, picks up fee/tick update on re-attach via ensure_token."""
    root, cond, tokens, outcomes, t0, _t_end = _record_tape(tmp_path)
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    app = server.create_app()
    with TestClient(app) as client:
        venue = app.state.venue
        feed = venue.feed
        adv = client.post("/replay/advance-v1", json={"until_ns": t0 + 15 * 1_000_000_000, "include_state": True})
        assert adv.status_code == 200
        iid_str = f"{cond}-{tokens[0]}.POLYMARKET"
        bid = adv.json()["books"][iid_str]["bid"]

        r0 = client.post("/place-maker-order-v1", json=_maker_req(ACCT0, cond, tokens[0], outcomes[0], round(max(0.01, bid - 0.02), 2), "g-0"))
        assert r0.status_code == 200
        a0 = venue.get(ACCT0)
        po0 = a0.orders[r0.json()["order_id"]]
        iid0 = po0.iid
        assert a0.cancel(po0) is True

        # Detach via begin_replay_batch, then fire feed gap on iid0 (0 open -> nothing tainted).
        venue.begin_replay_batch()
        try:
            assert a0 not in venue.token_engines.get(iid0, set())
            assert iid0 not in a0.epochs
            venue.on_gap([iid0])
            assert not po0.gap_unknown
        finally:
            venue.end_replay_batch()

        # Re-attach with modified maker_fee on feed instrument -> ensure_token pushes update & re-seeds book.
        from decimal import Decimal
        from nautilus_trader.model.instruments import BinaryOption

        orig_inst = feed.instrument(iid0)
        updated_inst = BinaryOption(
            instrument_id=orig_inst.id,
            raw_symbol=orig_inst.raw_symbol,
            outcome=orig_inst.outcome,
            description=orig_inst.description,
            asset_class=orig_inst.asset_class,
            currency=orig_inst.quote_currency,
            price_increment=orig_inst.price_increment,
            price_precision=orig_inst.price_precision,
            size_increment=orig_inst.size_increment,
            size_precision=orig_inst.size_precision,
            activation_ns=orig_inst.activation_ns,
            expiration_ns=orig_inst.expiration_ns,
            max_quantity=orig_inst.max_quantity,
            min_quantity=orig_inst.min_quantity,
            maker_fee=Decimal("0.0123"),
            taker_fee=orig_inst.taker_fee,
            ts_event=orig_inst.ts_event,
            ts_init=orig_inst.ts_init,
            info=orig_inst.info,
        )
        feed._state().instruments[iid0] = updated_inst
        market = venue.markets[cond.lower()]
        venue.prepare(a0, market)
        assert a0.engine.cache.instrument(iid0).maker_fee == Decimal("0.0123")
        assert a0.epochs.get(iid0) == feed.epoch(iid0)


def test_live_mode_keeps_lazy_dispatch_off_and_boot_change_enables_it(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Opt 5: live mode defaults _catalog_lazy_dispatch=False; catalog on_boot_change sets True."""
    # Live mode (default feed=TapeFeed)
    live_feed = TapeFeed()

    async def live_src(_cid: str, _dl: Any) -> Any:
        return live_feed.market_record

    live_app = server.create_app(feed=live_feed, market_source=live_src)
    with TestClient(live_app):
        assert live_app.state.venue._catalog_lazy_dispatch is False

    # Catalog mode boot transition creates fresh Venue with _catalog_lazy_dispatch=True.
    root_a, _c, _t, _o, t0, t1 = _record_tape(tmp_path / "a", boot="aaaaaaaaaaaa")
    root_b, _c2, _t2, _o2, _t2_0, t2_1 = _record_tape(tmp_path / "b", boot="bbbbbbbbbbbb", shift_ns=SHIFT_NS)
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", f"{root_a},{root_b}")
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    cat_app = server.create_app()
    with TestClient(cat_app) as client:
        v0 = cat_app.state.venue
        assert v0._catalog_lazy_dispatch is True
        client.post("/replay/advance-v1", json={"until_ns": t2_1})
        v1 = cat_app.state.venue
        assert v1 is not v0
        assert v1._catalog_lazy_dispatch is True


def test_detached_book_seq_skip_invalidation_and_prepare_batch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Detached (epoch, book_seq) skips re-snapshot iff unchanged; delta/tick/gap invalidates; prepare batches both tokens."""
    root, cond, tokens, outcomes, t0, _t_end = _record_tape(tmp_path)
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)
    app = server.create_app()
    with TestClient(app) as client:
        venue = app.state.venue
        feed = venue.feed
        adv = client.post("/replay/advance-v1", json={"until_ns": t0 + 15 * 1_000_000_000, "include_state": True})
        assert adv.status_code == 200
        iid0_str = f"{cond}-{tokens[0]}.POLYMARKET"
        bid = adv.json()["books"][iid0_str]["bid"]

        r0 = client.post("/place-maker-order-v1", json=_maker_req(ACCT0, cond, tokens[0], outcomes[0], round(max(0.01, bid - 0.02), 2), "s-0"))
        assert r0.status_code == 200
        a0 = venue.get(ACCT0)
        market = venue.markets[cond.lower()]
        iid0, iid1 = market.iids
        assert a0.cancel(a0.orders[r0.json()["order_id"]]) is True

        # Detach with no deltas -> re-attach hits (epoch, book_seq) skip without snapshot run().
        venue.begin_replay_batch()
        try:
            assert iid0 not in a0.epochs
            assert a0._detached_book_state.get(iid0) == (feed.epoch(iid0), feed.book_seq(iid0))
            skips_before = a0._prof_ensure_skips
            runs_before = a0._prof_run_calls
            venue.prepare(a0, market)
            assert a0._prof_ensure_skips >= skips_before + 2
            assert a0._prof_run_calls == runs_before
        finally:
            venue.end_replay_batch()

        # Detach + bump book_seq on iid0 -> triggers re-snapshot; fresh account batches both tokens in 1 run().
        venue.begin_replay_batch()
        try:
            feed._state().book_seq[iid0] += 1
            snaps_before = a0._prof_ensure_snaps
            venue.prepare(a0, market)
            assert a0._prof_ensure_snaps == snaps_before + 1
        finally:
            venue.end_replay_batch()

        # Direct venue.on_gap clears detached book cache even without feed epoch bump.
        venue.begin_replay_batch()
        try:
            assert iid0 in a0._detached_book_state
            venue.on_gap([iid0])
            assert iid0 not in a0._detached_book_state
        finally:
            venue.end_replay_batch()

        # Fresh account batches [iid0, iid1] snapshots into a single AccountEngine.run().
        a1 = venue.get_or_create(ACCT1, BAL)
        runs_before_a1 = a1._prof_run_calls
        venue.prepare(a1, market)
        assert a1._prof_run_calls == runs_before_a1 + 1


def test_advance_checkpoint_parity_include_bid_depth_false_and_profile(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """advance-v1 checkpoint fast-forward matches 500ms stepping; include_bid_depth_2c=False keeps key as None; profile gated."""
    root, cond, tokens, _outcomes, t0, t_end = _record_tape(tmp_path)
    monkeypatch.setenv("PAPER_FEED", "catalog")
    monkeypatch.setenv("PAPER_CATALOG_ROOTS", str(root))
    monkeypatch.delenv("PAPER_CATALOG_STORAGE_OPTIONS", raising=False)

    start_ns = t0 + 15 * 1_000_000_000
    step_ns = 500_000_000
    horizon_ns = min(t_end, start_ns + 5_000_000_000)

    stepped_books: dict[str, Any] = {}
    app_step = server.create_app()
    with TestClient(app_step) as client:
        client.post("/replay/advance-v1", json={"until_ns": start_ns, "include_state": True})
        cp = start_ns + step_ns
        while cp < horizon_ns:
            r = client.post("/replay/advance-v1", json={"until_ns": cp, "include_state": True, "include_bid_depth_2c": False})
            assert r.status_code == 200
            for _k, v in r.json()["books"].items():
                assert "bid_depth_2c" in v and v["bid_depth_2c"] is None
            cp += step_ns
        final = client.post("/replay/advance-v1", json={"until_ns": horizon_ns, "include_state": True, "include_bid_depth_2c": False})
        assert final.status_code == 200
        stepped_books = final.json()["books"]
        assert "profile" not in client.get("/replay/health").json()
        prof_resp = client.get("/replay/health?include_profile=1")
        assert prof_resp.status_code == 200
        assert "profile" in prof_resp.json()
        assert prof_resp.json()["profile"]["advance_calls"] >= 1

    app_cp = server.create_app()
    with TestClient(app_cp) as client:
        init = client.post("/replay/advance-v1", json={"until_ns": start_ns, "include_state": True, "include_bid_depth_2c": False})
        assert init.status_code == 200
        cur_ns = start_ns + step_ns
        final_books: dict[str, Any] = {}
        while cur_ns <= horizon_ns:
            r = client.post(
                "/replay/advance-v1",
                json={
                    "until_ns": horizon_ns,
                    "include_state": True,
                    "include_bid_depth_2c": False,
                    "watch_all_subscribed": True,
                    "checkpoint_start_ns": cur_ns,
                    "checkpoint_step_ns": step_ns,
                },
            )
            assert r.status_code == 200
            body = r.json()
            assert body["checkpoint_scanned"] is True
            for _k, v in body["books"].items():
                assert "bid_depth_2c" in v and v["bid_depth_2c"] is None
            if not body["checkpoint_stopped"] or body["now_ns"] >= horizon_ns:
                final_books = body["books"]
                break
            cur_ns = body["now_ns"] + step_ns
        assert final_books == stepped_books
        bad = client.post(
            "/replay/advance-v1",
            json={
                "until_ns": horizon_ns,
                "watch_all_subscribed": True,
                "checkpoint_start_ns": start_ns,
                "checkpoint_step_ns": step_ns,
            },
        )
        assert bad.status_code == 400
        assert bad.json()["detail"] == "checkpoint_start_cannot_precede_clock"


