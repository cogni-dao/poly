# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Tests for scripts/quant/catalog_replay_meta.py (task.1791071267)."""

from __future__ import annotations

import importlib.util
import json
import time
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

HERE = Path(__file__).parent
_spec = importlib.util.spec_from_file_location("catalog_replay_meta", HERE / "catalog_replay_meta.py")
assert _spec and _spec.loader
meta_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(meta_mod)

COND_1 = "0x" + "11" * 32
COND_2 = "0x" + "22" * 32
TOK_1A, TOK_1B = "101", "102"
TOK_2A, TOK_2B = "201", "202"
BASE_MS = 1_766_200_000_000
NS = 1_000_000


def _iid(cond: str, tok: str) -> str:
    return f"{cond}-{tok}.POLYMARKET"


def _write_binary_option(root: Path, cond: str, tok: str, outcome: str, rows: list[tuple[int, str, str, dict]]) -> None:
    d = root / "data" / "binary_option" / _iid(cond, tok)
    d.mkdir(parents=True, exist_ok=True)
    tbl = pa.table(
        {
            "id": [_iid(cond, tok)] * len(rows),
            "price_increment": [r[1] for r in rows],
            "maker_fee": [r[2] for r in rows],
            "outcome": [outcome] * len(rows),
            "description": [r[3].get("question", "") for r in rows],
            "info": [json.dumps(r[3]).encode("utf-8") for r in rows],
            "ts_init": pa.array([r[0] for r in rows], pa.uint64()),
        }
    )
    pq.write_table(tbl, d / "2026-12-20T01-00-00-000000000Z_2026-12-20T01-05-00-000000000Z.parquet")


def _write_markers(root: Path, rows: list[dict]) -> None:
    d = root / "tables" / "feed_markers"
    d.mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.Table.from_pylist(rows), d / "0001.parquet")


def _build_fixture(tmp_path: Path) -> Path:
    root = tmp_path / "preview" / "boot-a"
    info_1 = {
        "market_slug": "nfl-chi-buf-2026-12-20",
        "question": "Bears vs. Bills",
        "game_start_time": "2026-12-20T01:20:00Z",
        "end_date_iso": "2026-12-20T00:00:00Z",
        "minimum_order_size": 5,
        "minimum_tick_size": 0.01,
        "neg_risk": False,
        "accepting_orders": True,
        "tokens": [
            {"token_id": TOK_1A, "outcome": "Bears", "winner": False},
            {"token_id": TOK_1B, "outcome": "Bills", "winner": False},
        ],
    }
    _write_binary_option(
        root,
        COND_1,
        TOK_1A,
        "Bears",
        [(BASE_MS * NS, "0.01", "0", info_1), ((BASE_MS + 60_000) * NS, "0.001", "0", info_1)],
    )
    _write_binary_option(
        root,
        COND_1,
        TOK_1B,
        "Bills",
        [(BASE_MS * NS, "0.01", "0", info_1), ((BASE_MS + 60_000) * NS, "0.001", "0", info_1)],
    )

    info_2 = {
        "market_slug": "nba-lal-bos-2026-12-20-spread-4pt5",
        "question": "Lakers -4.5",
        "game_start_time": "2026-12-20T02:00:00Z",
        "minimum_order_size": 10,
        "min_order_usdc": 2.5,
        "neg_risk": True,
        "accepting_orders": True,
        "tokens": [
            {"token_id": TOK_2A, "outcome": "Lakers"},
            {"token_id": TOK_2B, "outcome": "Celtics"},
        ],
    }
    _write_binary_option(root, COND_2, TOK_2A, "Lakers", [(BASE_MS * NS, "0.01", "0.005", info_2)])
    _write_binary_option(root, COND_2, TOK_2B, "Celtics", [(BASE_MS * NS, "0.01", "0.005", info_2)])

    _write_markers(
        root,
        [
            {
                "seq": 1,
                "ts_ns": (BASE_MS - 1_000) * NS,
                "kind": "boot_start",
                "instrument_id": None,
                "condition_id": None,
                "token_id": None,
                "detail": None,
            },
            {
                "seq": 2,
                "ts_ns": (BASE_MS + 120_000) * NS,
                "kind": "boot_end",
                "instrument_id": None,
                "condition_id": None,
                "token_id": None,
                "detail": None,
            },
        ],
    )

    # Corrupt sentinel files under order_book_deltas and trade_tick:
    # if catalog_replay_meta.py ever opens them, pyarrow will raise.
    bad_delta = root / "data" / "order_book_deltas" / _iid(COND_1, TOK_1A)
    bad_delta.mkdir(parents=True)
    (bad_delta / "2026-12-20T01-00-00-000000000Z_2026-12-20T01-05-00-000000000Z.parquet").write_bytes(b"NOT_PARQUET")
    bad_trade = root / "data" / "trade_tick" / _iid(COND_1, TOK_1A)
    bad_trade.mkdir(parents=True)
    (bad_trade / "2026-12-20T01-00-00-000000000Z_2026-12-20T01-05-00-000000000Z.parquet").write_bytes(b"NOT_PARQUET")

    return root


def test_extracts_meta_without_reading_deltas_or_trades_and_is_fast(tmp_path: Path) -> None:
    root = _build_fixture(tmp_path)
    t0 = time.perf_counter()
    meta = meta_mod.extract_meta(str(root))
    elapsed = time.perf_counter() - t0
    assert elapsed < 1.0, f"expected <1s, took {elapsed:.3f}s"

    assert meta["startMs"] == BASE_MS - 1_000
    assert meta["endMs"] == BASE_MS + 120_000
    assert [m["conditionId"] for m in meta["markets"]] == [COND_2, COND_1]

    nba, nfl = meta["markets"]
    assert nfl["eventSlug"] == "nfl-chi-buf-2026-12-20"
    assert nfl["marketSlug"] == "nfl-chi-buf-2026-12-20"
    assert nfl["question"] == "Bears vs. Bills"
    assert nfl["gameStartTime"] == "2026-12-20T01:20:00.000Z"
    assert nfl["tickSize"] == 0.01  # earliest tick (no lookahead)
    assert nfl["tickChanges"] == [
        {"atMs": BASE_MS, "tickSize": 0.01},
        {"atMs": BASE_MS + 60_000, "tickSize": 0.001},
    ]
    assert nfl["minOrderShares"] == 5.0
    assert nfl["minOrderUsdc"] is None
    assert nfl["winnerTokenId"] is None  # open market: never fabricated
    assert nfl["feeRateBps"] == 0
    assert nfl["tokens"] == [
        {"tokenId": TOK_1A, "outcome": "Bears", "tapeOutcome": "Bears"},
        {"tokenId": TOK_1B, "outcome": "Bills", "tapeOutcome": "Bills"},
    ]

    assert nba["eventSlug"] == "nba-lal-bos-2026-12-20"
    assert nba["minOrderShares"] == 10.0
    assert nba["minOrderUsdc"] == 2.5
    assert nba["negRisk"] is True
    assert nba["feeRateBps"] == 50
    assert nba["winnerTokenId"] is None


def test_gamma_cache_sets_winner_only_when_closed_and_binary(tmp_path: Path) -> None:
    root = _build_fixture(tmp_path)
    gamma_path = tmp_path / "gamma-cache.json"
    gamma_path.write_text(
        json.dumps(
            {
                COND_1: {
                    "fetchedAtMs": BASE_MS,
                    "market": {
                        "conditionId": COND_1,
                        "slug": "nfl-chi-buf-2026-12-20",
                        "question": "Bears vs. Bills (Gamma)",
                        "clobTokenIds": json.dumps([TOK_1B, TOK_1A]),
                        "outcomes": json.dumps(["Buffalo", "Chicago"]),
                        "gameStartTime": "2026-12-20 01:20:00+00",
                        "closed": True,
                        "closedTime": "2026-12-20T04:10:00Z",
                        "outcomePrices": json.dumps(["1", "0"]),
                        "events": [{"slug": "nfl-chi-buf-2026"}],
                    },
                },
                COND_2: {
                    "fetchedAtMs": BASE_MS,
                    "market": {
                        "conditionId": COND_2,
                        "slug": "nba-lal-bos-2026-12-20-spread-4pt5",
                        "clobTokenIds": json.dumps([TOK_2A, TOK_2B]),
                        "outcomes": json.dumps(["Lakers", "Celtics"]),
                        "closed": False,
                        "outcomePrices": json.dumps(["1", "0"]),
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    meta = meta_mod.extract_meta(str(root), gamma_cache_path=gamma_path)
    by_cond = {m["conditionId"]: m for m in meta["markets"]}

    nfl = by_cond[COND_1]
    assert nfl["eventSlug"] == "nfl-chi-buf-2026"
    assert nfl["question"] == "Bears vs. Bills (Gamma)"
    assert nfl["closed"] is True
    assert nfl["winnerTokenId"] == TOK_1B  # Gamma order puts Bills first with price 1
    assert nfl["tokens"] == [
        {"tokenId": TOK_1B, "outcome": "Bills", "tapeOutcome": "Bills"},
        {"tokenId": TOK_1A, "outcome": "Bears", "tapeOutcome": "Bears"},
    ]

    # closed=False with prices ["1","0"] must keep winnerTokenId null.
    nba = by_cond[COND_2]
    assert nba["closed"] is False
    assert nba["winnerTokenId"] is None
    assert nba["endedAtMs"] is None


def test_info_winner_non_binary_gamma_incompatible_tokens_and_tick_ceil(tmp_path: Path) -> None:
    root = tmp_path / "env" / "boot-b"
    info_closed = {
        "market_slug": "nfl-a-b-2026-12-20",
        "question": "A vs B",
        "end_date_iso": "2026-12-20T00:00:00Z",
        "closed": True,
        "tokens": [
            {"token_id": TOK_1A, "outcome": "A", "winner": True},
            {"token_id": TOK_1B, "outcome": "B", "winner": False},
        ],
    }
    _write_binary_option(root, COND_1, TOK_1A, "A", [(BASE_MS * NS + 1, "0.01", "0", info_closed)])
    _write_binary_option(root, COND_1, TOK_1B, "B", [(BASE_MS * NS + 1, "0.01", "0", info_closed)])
    # Incompatible Gamma tokens and non-binary prices must fall back cleanly; no feed_markers -> filename timestamps.
    gamma_path = tmp_path / "gamma.json"
    gamma_path.write_text(
        json.dumps(
            {
                COND_1: {
                    "market": {
                        "conditionId": COND_1,
                        "clobTokenIds": json.dumps(["999", "888"]),
                        "outcomes": json.dumps(["X", "Y"]),
                        "closed": True,
                        "outcomePrices": json.dumps(["0.5", "0.5"]),
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    meta = meta_mod.extract_meta(str(root), gamma_cache_path=gamma_path)
    mkt = meta["markets"][0]
    assert mkt["winnerTokenId"] == TOK_1A
    assert mkt["endedAtMs"] is None  # end_date_iso must not populate endedAtMs
    assert mkt["tickChanges"] == [{"atMs": BASE_MS + 1, "tickSize": 0.01}]  # ceiled +1ns -> +1ms
    assert meta["startMs"] is not None and meta["endMs"] is not None


def test_cli_writes_out_file(tmp_path: Path) -> None:
    root = _build_fixture(tmp_path)
    out = tmp_path / "meta.json"
    rc = meta_mod.main(["--roots", str(root.parent), "--out", str(out)])
    assert rc == 0
    data = json.loads(out.read_text(encoding="utf-8"))
    assert len(data["markets"]) == 2
    # Byte weights reflect real Parquet sizes on disk (including un-opened delta/trade files).
    assert all(isinstance(m["bytes"], int) and m["bytes"] > 0 for m in data["markets"])
    assert sum(data["eventBytes"].values()) == sum(m["bytes"] for m in data["markets"])
    assert sorted(data["eventBytes"].keys()) == ["nba-lal-bos-2026-12-20", "nfl-chi-buf-2026-12-20"]

    # JSON v1 --conditions-file filters markets and eventBytes cleanly.
    cond_json = tmp_path / "cond.json"
    cond_json.write_text(json.dumps({"schemaVersion": 1, "conditions": [COND_1.upper()]}) + "\n", encoding="utf-8")
    out_filt = tmp_path / "meta-filt.json"
    assert meta_mod.main(["--roots", str(root.parent), "--conditions-file", str(cond_json), "--out", str(out_filt)]) == 0
    data_filt = json.loads(out_filt.read_text(encoding="utf-8"))
    assert [m["conditionId"] for m in data_filt["markets"]] == [COND_1]
    assert list(data_filt["eventBytes"].keys()) == ["nfl-chi-buf-2026-12-20"]

    # Newline text --conditions-file works too; bad schemaVersion fails closed.
    cond_txt = tmp_path / "cond.txt"
    cond_txt.write_text(f"# only nba\n{COND_2}\n", encoding="utf-8")
    out_txt = tmp_path / "meta-txt.json"
    assert meta_mod.main(["--roots", str(root.parent), "--conditions-file", str(cond_txt), "--out", str(out_txt)]) == 0
    assert [m["conditionId"] for m in json.loads(out_txt.read_text(encoding="utf-8"))["markets"]] == [COND_2]

    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"schemaVersion": 9, "conditions": [COND_1]}), encoding="utf-8")
    try:
        meta_mod.main(["--roots", str(root.parent), "--conditions-file", str(bad)])
    except SystemExit as exc:
        assert "schemaVersion" in str(exc)
    else:
        raise AssertionError("expected SystemExit for schemaVersion=9")

    bad_float = tmp_path / "bad-float.json"
    bad_float.write_text(json.dumps({"schemaVersion": 1.0, "conditions": [COND_1]}), encoding="utf-8")
    try:
        meta_mod.main(["--roots", str(root.parent), "--conditions-file", str(bad_float)])
    except SystemExit as exc:
        assert "schemaVersion" in str(exc)
    else:
        raise AssertionError("expected SystemExit for schemaVersion=1.0")
