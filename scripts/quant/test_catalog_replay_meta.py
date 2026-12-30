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


def test_gamma_refresh_updates_missing_and_open_skips_settled_and_preserves_wrapper(
    tmp_path: Path, monkeypatch
) -> None:
    root = _build_fixture(tmp_path)
    gamma_path = tmp_path / "cache" / "gamma-cache.json"
    other_cond = "0x" + "99" * 32
    gamma_path.parent.mkdir(parents=True, exist_ok=True)
    gamma_path.write_text(
        json.dumps(
            {
                other_cond: {"fetchedAtMs": 123, "market": {"conditionId": other_cond, "closed": True}},
                COND_1: {
                    "fetchedAtMs": 100,
                    "market": {
                        "conditionId": COND_1,
                        "slug": "nfl-chi-buf-2026-12-20",
                        "clobTokenIds": json.dumps([TOK_1A, TOK_1B]),
                        "outcomes": json.dumps(["Bears", "Bills"]),
                        "closed": True,
                        "outcomePrices": json.dumps(["1", "0"]),
                        "sportsMarketType": "moneyline",
                        "volumeNum": 12500.5,
                        "liquidityNum": 800.0,
                        "negRisk": False,
                    },
                },
                COND_2: {
                    "fetchedAtMs": 100,
                    "market": {
                        "conditionId": COND_2,
                        "slug": "nba-lal-bos-2026-12-20-spread-4pt5",
                        "clobTokenIds": json.dumps([TOK_2A, TOK_2B]),
                        "outcomes": json.dumps(["Lakers", "Celtics"]),
                        "closed": False,
                        "outcomePrices": json.dumps(["0.5", "0.5"]),
                    },
                },
            }
        ),
        encoding="utf-8",
    )

    seen_urls: list[str] = []

    class _FakeResp:
        def __init__(self, body: object) -> None:
            self._data = json.dumps(body).encode("utf-8")
            self._pos = 0

        def read(self, n: int = -1) -> bytes:
            if n < 0:
                chunk = self._data[self._pos :]
                self._pos = len(self._data)
                return chunk
            chunk = self._data[self._pos : self._pos + n]
            self._pos += len(chunk)
            return chunk

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *args: object) -> None:
            return None

    def fake_urlopen(req, timeout=None):  # type: ignore[no-untyped-def]
        url = req.full_url if hasattr(req, "full_url") else str(req)
        seen_urls.append(url)
        assert "closed=true" in url and "limit=5" in url
        assert COND_2 in url
        return _FakeResp(
            [
                {
                    "conditionId": COND_2,
                    "slug": "nba-lal-bos-2026-12-20-spread-4pt5",
                    "question": "Lakers -4.5 vs Celtics",
                    "clobTokenIds": json.dumps([TOK_2A, TOK_2B]),
                    "outcomes": json.dumps(["Lakers", "Celtics"]),
                    "closed": True,
                    "closedTime": "2026-12-20 06:00:00+00",
                    "outcomePrices": json.dumps(["0", "1"]),
                    "sportsMarketType": "spreads",
                    "volumeNum": 42000.0,
                    "liquidityNum": 1500.0,
                    "negRisk": True,
                    "events": [{"slug": "nba-lal-bos-2026-12-20", "seriesSlug": "nba"}],
                }
            ]
        )

    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", fake_urlopen)
    meta = meta_mod.extract_meta(str(root), gamma_cache_path=gamma_path, refresh_gamma=True, gamma_refresh_timeout_s=10.0)

    # Already-settled COND_1 with sportsMarketType was skipped; only open COND_2 queried (closed=true first, 1 call).
    assert len(seen_urls) == 1
    by_cond = {m["conditionId"]: m for m in meta["markets"]}
    assert by_cond[COND_1]["winnerTokenId"] == TOK_1A
    assert by_cond[COND_1]["sport"] == "nfl"
    assert by_cond[COND_1]["marketType"] == "moneyline"
    assert by_cond[COND_1]["volumeUsd"] == 12500.5
    assert by_cond[COND_1]["liquidityUsd"] == 800.0
    assert by_cond[COND_1]["negRisk"] is False

    assert by_cond[COND_2]["winnerTokenId"] == TOK_2B
    assert by_cond[COND_2]["sport"] == "nba"
    assert by_cond[COND_2]["marketType"] == "spreads"
    assert by_cond[COND_2]["volumeUsd"] == 42000.0
    assert by_cond[COND_2]["liquidityUsd"] == 1500.0
    assert by_cond[COND_2]["negRisk"] is True

    # Untouched cache key preserved in exact wrapper format with 0600 permissions.
    saved = json.loads(gamma_path.read_text(encoding="utf-8"))
    assert other_cond in saved
    assert saved[COND_2]["market"]["sportsMarketType"] == "spreads"
    assert isinstance(saved[COND_2]["fetchedAtMs"], int)
    assert (gamma_path.stat().st_mode & 0o777) == 0o600


def test_gamma_refresh_cold_cache_offline_default_and_fail_soft(tmp_path: Path, monkeypatch) -> None:
    root = _build_fixture(tmp_path)
    missing_cache = tmp_path / "missing" / "gamma.json"

    # Without --refresh-gamma, missing cache fails cleanly and never calls urlopen.
    def boom(*_args, **_kwargs):  # type: ignore[no-untyped-def]
        raise AssertionError("network must not be called")

    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", boom)
    try:
        meta_mod.extract_meta(str(root), gamma_cache_path=missing_cache, refresh_gamma=False)
        raise AssertionError("expected ValueError for missing cache without refresh")
    except ValueError:
        pass

    # With --refresh-gamma, network failures are fail-soft (errors are NOT cached; run still succeeds).
    def net_err(*_args, **_kwargs):  # type: ignore[no-untyped-def]
        raise OSError("network down")

    stats_err: dict[str, object] = {}
    meta_mod.refresh_gamma_cache(missing_cache, [COND_1], timeout_s=5.0, stats_out=stats_err)
    assert stats_err["attempted"] is True
    assert stats_err["ok"] is False
    assert stats_err["errors"] == 1
    assert stats_err["total"] == 1

    # Non-list HTTP 200 JSON counts as an error rather than a silent miss (bug.5352).
    class _ObjResp:
        def read(self, _n: int = -1) -> bytes:
            data = getattr(self, "_done", False)
            self._done = True
            return b"" if data else b'{"error":"blocked"}'

        def __enter__(self) -> _ObjResp:
            return self

        def __exit__(self, *args: object) -> None:
            return None

    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", lambda req, timeout=None: _ObjResp())
    stats_nonlist: dict[str, object] = {}
    meta_mod.refresh_gamma_cache(missing_cache, [COND_1], timeout_s=5.0, stats_out=stats_nonlist)
    assert stats_nonlist["ok"] is False
    assert stats_nonlist["errors"] == 1

    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", net_err)
    monkeypatch.setattr(meta_mod.time, "sleep", lambda _s: None)
    meta = meta_mod.extract_meta(str(root), gamma_cache_path=missing_cache, refresh_gamma=True, gamma_refresh_timeout_s=5.0)
    assert len(meta["markets"]) == 2
    assert meta["gammaRefresh"]["attempted"] is True
    assert meta["gammaRefresh"]["ok"] is False
    assert meta["gammaRefresh"]["errors"] == 2
    assert not missing_cache.exists()
    # Non-sports / absent fields emit null, never fabricated values.
    assert meta["markets"][0]["volumeUsd"] is None
    assert meta["markets"][0]["liquidityUsd"] is None

    # Default offline extract_meta without gamma_cache makes zero HTTP calls and omits gammaRefresh.
    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", boom)
    meta_offline = meta_mod.extract_meta(str(root))
    assert len(meta_offline["markets"]) == 2
    assert "gammaRefresh" not in meta_offline

    # Empty Gamma response must NOT overwrite an existing non-null cached market dict with None.
    preserve_cache = tmp_path / "preserve-gamma.json"
    preserve_cache.write_text(
        json.dumps(
            {
                COND_1: {
                    "fetchedAtMs": 1,
                    "market": {
                        "conditionId": COND_1,
                        "closed": False,
                        "outcomePrices": json.dumps(["0.5", "0.5"]),
                    },
                }
            }
        ),
        encoding="utf-8",
    )
    empty_calls: list[str] = []

    class _EmptyResp:
        def read(self, _n: int = -1) -> bytes:
            data = getattr(self, "_done", False)
            self._done = True
            return b"" if data else b"[]"

        def __enter__(self) -> _EmptyResp:
            return self

        def __exit__(self, *args: object) -> None:
            return None

    def empty_urlopen(req, timeout=None):  # type: ignore[no-untyped-def]
        empty_calls.append(req.full_url)
        return _EmptyResp()

    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", empty_urlopen)
    meta_mod.refresh_gamma_cache(preserve_cache, [COND_1], timeout_s=5.0)
    # Queries closed=true first, then falls back to open query {}.
    assert len(empty_calls) == 2
    assert "closed=true" in empty_calls[0]
    assert "closed=true" not in empty_calls[1]
    preserved = json.loads(preserve_cache.read_text(encoding="utf-8"))
    assert preserved[COND_1]["market"] is not None
    assert preserved[COND_1]["market"]["conditionId"] == COND_1


def test_rewards_params_global_multi_root_no_lookahead_and_gamma_fallback(tmp_path):
    root_a = tmp_path / "preview" / "boot-a"
    root_b = tmp_path / "preview" / "boot-b"
    info_1 = {
        "market_slug": "highest-temperature-in-miami-on-december-27-2026-80f",
        "question": "Miami 80F",
        "end_date_iso": "2026-12-27T12:00:00Z",
        "minimum_order_size": 5,
        "minimum_tick_size": 0.001,
        "neg_risk": True,
        "accepting_orders": True,
        "tokens": [{"token_id": TOK_1A, "outcome": "Yes"}, {"token_id": TOK_1B, "outcome": "No"}],
    }
    info_2 = {
        "market_slug": "fallback-market",
        "question": "Fallback",
        "end_date_iso": "2026-12-27T12:00:00Z",
        "minimum_order_size": 5,
        "minimum_tick_size": 0.01,
        "neg_risk": False,
        "accepting_orders": True,
        "tokens": [{"token_id": TOK_2A, "outcome": "Yes"}, {"token_id": TOK_2B, "outcome": "No"}],
    }
    _write_binary_option(root_a, COND_1, TOK_1A, "Yes", [(BASE_MS * NS, "0.001", "0", info_1)])
    _write_binary_option(root_a, COND_1, TOK_1B, "No", [(BASE_MS * NS, "0.001", "0", info_1)])
    _write_binary_option(root_b, COND_2, TOK_2A, "Yes", [(BASE_MS * NS, "0.01", "0", info_2)])
    _write_binary_option(root_b, COND_2, TOK_2B, "No", [(BASE_MS * NS, "0.01", "0", info_2)])
    # Deliberately place the LATER marker in root_a and the EARLIER marker in root_b.
    _write_markers(
        root_a,
        [
            {
                "seq": 10,
                "ts_ns": (BASE_MS + 60_000) * NS + 1,  # ceils to +60_001 ms
                "kind": "rewards_params",
                "instrument_id": None,
                "condition_id": COND_1,
                "token_id": None,
                "detail": json.dumps(
                    {
                        "daily_rate_usd": 0.0,
                        "max_spread_cents": 4.5,
                        "min_size_shares": 20.0,
                        "accepting_orders": False,
                        "closed": True,
                        "taker_fee_rate": 0.01,
                        "group_item_title": "80°F",
                        "resolution_source": "https://aviationweather.gov/api/data/metar?ids=KMIA",
                    }
                ),
            }
        ],
    )
    _write_markers(
        root_b,
        [
            {
                "seq": 5,
                "ts_ns": (BASE_MS + 10_000) * NS,
                "kind": "rewards_params",
                "instrument_id": None,
                "condition_id": COND_1,
                "token_id": None,
                "detail": json.dumps(
                    {
                        "daily_rate_usd": 24.0,
                        "max_spread_cents": 4.5,
                        "min_size_shares": 20.0,
                        "accepting_orders": True,
                        "closed": False,
                        "taker_fee_rate": 0.01,
                        "group_item_title": "80°F",
                        "resolution_source": "https://aviationweather.gov/api/data/metar?ids=KMIA",
                    }
                ),
            }
        ],
    )
    gcache = tmp_path / "gamma.json"
    gcache.write_text(
        json.dumps(
            {
                COND_1: {"fetchedAtMs": 1, "market": {"conditionId": COND_1, "clobRewards": [{"rewardsDailyRate": 99.0}], "rewardsMaxSpread": 6.5}},
                COND_2: {
                    "fetchedAtMs": 1,
                    "market": {
                        "conditionId": COND_2,
                        "clobTokenIds": json.dumps([TOK_2A, TOK_2B]),
                        "outcomes": json.dumps(["Yes", "No"]),
                        "clobRewards": [],
                        "rewardsMaxSpread": 4.5,
                        "rewardsMinSize": 20,
                        "feeSchedule": {"rate": 0.02},
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    meta = meta_mod.extract_meta(f"{root_a},{root_b}", gamma_cache_path=gcache)
    by_cond = {m["conditionId"]: m for m in meta["markets"]}
    m1 = by_cond[COND_1]
    assert m1["rewardsParamSource"] == "marker"
    assert m1["rewardsDailyRateUsd"] == 24.0  # earliest marker across roots, no lookahead
    assert m1["feeRateBps"] == 0
    assert m1["takerFeeRate"] == 0.01
    assert [c["atMs"] for c in m1["rewardsParamChanges"]] == [BASE_MS + 10_000, BASE_MS + 60_001]
    assert m1["rewardsParamChanges"][1]["closed"] is True
    assert m1["rewardsParamChanges"][1]["dailyRateUsd"] == 0.0

    m2 = by_cond[COND_2]
    assert m2["rewardsParamSource"] == "gamma_fallback_non_pit"
    assert m2["rewardsDailyRateUsd"] == 0.0  # explicit [] -> 0.0
    assert m2["takerFeeRate"] == 0.02
    assert m2["rewardsParamChanges"] == []


def test_external_signals_global_multi_root_dedupe_and_clock_skew(tmp_path: Path) -> None:
    """task.1791071353: validates strict int/bool checks, no-lookahead max(ts_ns, receipt_time_ms),
    cross-root dedupe keeping earliest (atMs, root_idx, seq), and monotonic re-sort by atMs."""
    root_a = tmp_path / "preview" / "boot-a"
    root_b = tmp_path / "preview" / "boot-b"
    info_1 = {
        "market_slug": "nyc-40f",
        "question": "NYC 40F",
        "end_date_iso": "2026-12-27T12:00:00Z",
        "minimum_order_size": 5,
        "minimum_tick_size": 0.01,
        "neg_risk": False,
        "accepting_orders": True,
        "tokens": [{"token_id": TOK_1A, "outcome": "Yes"}, {"token_id": TOK_1B, "outcome": "No"}],
    }
    _write_binary_option(root_a, COND_1, TOK_1A, "Yes", [(BASE_MS * NS, "0.01", "0", info_1)])
    _write_binary_option(root_a, COND_1, TOK_1B, "No", [(BASE_MS * NS, "0.01", "0", info_1)])
    _write_markers(
        root_a,
        [
            {"seq": 1, "ts_ns": BASE_MS * NS, "kind": "subscribe", "instrument_id": None, "condition_id": COND_1, "token_id": TOK_1A, "detail": None},
            {"seq": 2, "ts_ns": BASE_MS * NS, "kind": "subscribe", "instrument_id": None, "condition_id": COND_1, "token_id": TOK_1B, "detail": None},
            # ts_ns earlier than receipt_time_ms -> atMs takes receipt_time_ms (+50s), so it sorts AFTER k2 (+20s).
            {"seq": 3, "ts_ns": (BASE_MS + 10_000) * NS, "kind": "external_signal", "instrument_id": None, "condition_id": COND_1, "token_id": None, "detail": json.dumps({"v": 1, "provider": "awc_metar", "signal_type": "metar_obs", "entity_key": "KLGA", "obs_time_ms": BASE_MS, "receipt_time_ms": BASE_MS + 50_000, "dedupe_key": "k1", "payload": {"temp_c": 4.4}})},
            # bool version must be ignored.
            {"seq": 4, "ts_ns": (BASE_MS + 15_000) * NS, "kind": "external_signal", "instrument_id": None, "condition_id": COND_1, "token_id": None, "detail": json.dumps({"v": True, "provider": "awc_metar", "signal_type": "metar_obs", "entity_key": "KLGA", "obs_time_ms": BASE_MS, "receipt_time_ms": BASE_MS + 15_000, "dedupe_key": "k_bool", "payload": {"temp_c": 99.0}})},
            # k2 has higher ts_ns (+20s) but smaller final atMs than k1 (+50s).
            {"seq": 5, "ts_ns": (BASE_MS + 20_000) * NS - 500_000, "kind": "external_signal", "instrument_id": None, "condition_id": COND_1, "token_id": None, "detail": json.dumps({"v": 1, "provider": "awc_metar", "signal_type": "metar_obs", "entity_key": "KLGA", "obs_time_ms": BASE_MS + 5_000, "receipt_time_ms": BASE_MS + 18_000, "dedupe_key": "k2", "payload": {"temp_c": 5.0}})},
        ],
    )
    _write_markers(
        root_b,
        [
            # Duplicate of k1 arriving later in root_b -> ignored; earlier k1 kept.
            {"seq": 1, "ts_ns": (BASE_MS + 90_000) * NS, "kind": "external_signal", "instrument_id": None, "condition_id": COND_1, "token_id": None, "detail": json.dumps({"v": 1, "provider": "awc_metar", "signal_type": "metar_obs", "entity_key": "KLGA", "obs_time_ms": BASE_MS, "receipt_time_ms": BASE_MS + 90_000, "dedupe_key": "k1", "payload": {"temp_c": 88.0}})},
        ],
    )
    meta = meta_mod.extract_meta(f"{root_a},{root_b}")
    ext = meta["externalSignals"]["awc_metar:metar_obs"]["KLGA"]
    assert [e["atMs"] for e in ext] == [BASE_MS + 20_000, BASE_MS + 50_000]
    assert [e["payload"]["temp_c"] for e in ext] == [5.0, 4.4]


def test_external_signals_kalshi_orderbook_delta_no_lookahead_and_dedupe(tmp_path: Path) -> None:
    """task.1791071399: kalshi_orderbook:orderbook_delta markers round-trip with strict
    atMs = max(ceil(ts_ns/1e6), receipt_time_ms), cross-root dedupe, and micro_price payload."""
    root_a = tmp_path / "preview" / "boot-a"
    root_b = tmp_path / "preview" / "boot-b"
    info_1 = {
        "market_slug": "nfl-nyg-det-2026-12-29",
        "question": "Giants vs. Lions",
        "game_start_time": "2026-12-29T01:15:00Z",
        "minimum_order_size": 5,
        "minimum_tick_size": 0.01,
        "neg_risk": False,
        "accepting_orders": True,
        "tokens": [{"token_id": TOK_1A, "outcome": "Giants"}, {"token_id": TOK_1B, "outcome": "Lions"}],
    }
    _write_binary_option(root_a, COND_1, TOK_1A, "Giants", [(BASE_MS * NS, "0.01", "0", info_1)])
    _write_binary_option(root_a, COND_1, TOK_1B, "Lions", [(BASE_MS * NS, "0.01", "0", info_1)])
    _write_markers(
        root_a,
        [
            {"seq": 1, "ts_ns": BASE_MS * NS, "kind": "subscribe", "instrument_id": None, "condition_id": COND_1, "token_id": TOK_1A, "detail": None},
            {"seq": 2, "ts_ns": BASE_MS * NS, "kind": "subscribe", "instrument_id": None, "condition_id": COND_1, "token_id": TOK_1B, "detail": None},
            {"seq": 3, "ts_ns": (BASE_MS + 1_000) * NS, "kind": "external_signal", "instrument_id": None, "condition_id": COND_1, "token_id": None, "detail": json.dumps({"v": 1, "provider": "kalshi_orderbook", "signal_type": "orderbook_delta", "entity_key": COND_1, "obs_time_ms": BASE_MS + 900, "receipt_time_ms": BASE_MS + 1_200, "dedupe_key": "KXNFLGAME-26DEC28NYGDET-NYG:c10:snapshot:4500:4700:4650", "payload": {"kalshi_ticker": "KXNFLGAME-26DEC28NYGDET-NYG", "event": "snapshot", "best_bid": 0.45, "best_ask": 0.47, "micro_price": 0.465, "inverted": False}})},
            {"seq": 4, "ts_ns": (BASE_MS + 1_500) * NS, "kind": "external_signal", "instrument_id": None, "condition_id": COND_1, "token_id": None, "detail": json.dumps({"v": 1, "provider": "kalshi_orderbook", "signal_type": "orderbook_delta", "entity_key": COND_1, "obs_time_ms": BASE_MS + 1_450, "receipt_time_ms": BASE_MS + 1_490, "dedupe_key": "KXNFLGAME-26DEC28NYGDET-NYG:c11:delta:4600:4800:4720", "payload": {"kalshi_ticker": "KXNFLGAME-26DEC28NYGDET-NYG", "event": "delta", "best_bid": 0.46, "best_ask": 0.48, "micro_price": 0.472, "inverted": False}})},
        ],
    )
    _write_markers(
        root_b,
        [
            # Duplicate snapshot arriving later in root_b -> ignored; root_a kept.
            {"seq": 1, "ts_ns": (BASE_MS + 5_000) * NS, "kind": "external_signal", "instrument_id": None, "condition_id": COND_1, "token_id": None, "detail": json.dumps({"v": 1, "provider": "kalshi_orderbook", "signal_type": "orderbook_delta", "entity_key": COND_1, "obs_time_ms": BASE_MS + 900, "receipt_time_ms": BASE_MS + 5_000, "dedupe_key": "KXNFLGAME-26DEC28NYGDET-NYG:c10:snapshot:4500:4700:4650", "payload": {"kalshi_ticker": "KXNFLGAME-26DEC28NYGDET-NYG", "event": "snapshot", "best_bid": 0.99, "best_ask": 0.99, "micro_price": 0.99, "inverted": False}})},
        ],
    )
    meta = meta_mod.extract_meta(f"{root_a},{root_b}")
    stream = meta["externalSignals"]["kalshi_orderbook:orderbook_delta"][COND_1]
    assert [e["atMs"] for e in stream] == [BASE_MS + 1_200, BASE_MS + 1_500]
    assert [e["payload"]["micro_price"] for e in stream] == [0.465, 0.472]


def test_scheduled_end_date_iso_and_opt_in_binance_klines(tmp_path: Path, monkeypatch) -> None:
    """story.5074 Slice 4: scheduledEndDateIso preserves Gamma endDate on closed markets,
    and --refresh-binance-klines stays opt-in, causal (closeMs <= endMs), cached, and fail-soft."""
    import io
    import urllib.error

    root = tmp_path / "preview" / "boot-crypto"
    info = {
        "market_slug": "bitcoin-above-90000-on-december-30",
        "event_slug": "bitcoin-above-on-december-30",
        "question": "Will the price of Bitcoin be above $90,000 on December 30, 2026?",
        "end_date_iso": "2026-12-30T17:00:00Z",
        "minimum_order_size": 5,
        "minimum_tick_size": 0.01,
        "neg_risk": False,
        "accepting_orders": True,
        "tokens": [{"token_id": TOK_1A, "outcome": "Yes"}, {"token_id": TOK_1B, "outcome": "No"}],
    }
    _write_binary_option(root, COND_1, TOK_1A, "Yes", [(BASE_MS * NS, "0.01", "0", info)])
    _write_binary_option(root, COND_1, TOK_1B, "No", [(BASE_MS * NS, "0.01", "0", info)])
    _write_markers(
        root,
        [
            {"seq": 1, "ts_ns": BASE_MS * NS, "kind": "boot_start", "instrument_id": None, "condition_id": None, "token_id": None, "detail": None},
            {"seq": 2, "ts_ns": (BASE_MS + 600_000) * NS, "kind": "boot_end", "instrument_id": None, "condition_id": None, "token_id": None, "detail": None},
            {"seq": 3, "ts_ns": (BASE_MS + 1_000) * NS, "kind": "external_signal", "instrument_id": None, "condition_id": None, "token_id": None, "detail": json.dumps({"v": 1, "provider": "binance_spot", "signal_type": "spot_ticker", "entity_key": "BTCUSDT", "obs_time_ms": BASE_MS + 900, "receipt_time_ms": BASE_MS + 1_000, "dedupe_key": "b1", "payload": {"mid_price": 90_100}})},
        ],
    )
    gamma_cache = tmp_path / "gamma.json"
    gamma_cache.write_text(
        json.dumps(
            {
                COND_1: {
                    "conditionId": COND_1,
                    "slug": "bitcoin-above-90000-on-december-30",
                    "question": info["question"],
                    "endDate": "2026-12-30T17:00:00Z",
                    "closed": True,
                    "closedTime": "2026-12-30T19:45:00Z",
                }
            }
        ),
        encoding="utf-8",
    )

    # Without --refresh-binance-klines: zero network calls, no binanceKlines emitted.
    called_urls: list[str] = []

    def fake_urlopen(req, timeout=15.0):  # noqa: ARG001
        url = req.full_url if hasattr(req, "full_url") else str(req)
        called_urls.append(url)
        rows = [
            [BASE_MS - 600_000, "90000", "90100", "89900", "90050", "1", BASE_MS - 300_001],
            [BASE_MS - 300_000, "90050", "90200", "90000", "90150", "1", BASE_MS - 1],
            # Future bar beyond end_ms must be dropped!
            [BASE_MS + 900_000, "99000", "99500", "98000", "99100", "1", BASE_MS + 1_199_999],
        ]
        return io.BytesIO(json.dumps(rows).encode("utf-8"))

    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", fake_urlopen)
    meta_off = meta_mod.extract_meta(str(root), gamma_cache_path=gamma_cache)
    assert called_urls == []
    assert "binanceKlines" not in meta_off
    mkt = meta_off["markets"][0]
    assert mkt["endDateIso"] == "2026-12-30T19:45:00.000Z"
    assert mkt["scheduledEndDateIso"] == "2026-12-30T17:00:00.000Z"

    # Opt-in --refresh-binance-klines fetches causal bars and caches them; externalSignals untouched.
    klines_cache = tmp_path / "klines.json"
    meta_on = meta_mod.extract_meta(
        str(root),
        gamma_cache_path=gamma_cache,
        binance_klines_cache_path=klines_cache,
        refresh_binance_klines=True,
    )
    assert len(called_urls) >= 1
    assert "BTCUSDT" in meta_on["binanceKlines"]
    assert all(r[1] <= BASE_MS + 600_000 for r in meta_on["binanceKlines"]["BTCUSDT"])
    assert set(meta_on["externalSignals"].keys()) == {"binance_spot:spot_ticker"}
    assert klines_cache.is_file()

    # Fail-soft on HTTP error: still returns valid metadata without crashing.
    def fail_urlopen(req, timeout=15.0):  # noqa: ARG001
        raise urllib.error.URLError("offline")

    monkeypatch.setattr(meta_mod.urllib.request, "urlopen", fail_urlopen)
    meta_fail = meta_mod.extract_meta(
        str(root),
        gamma_cache_path=gamma_cache,
        binance_klines_cache_path=tmp_path / "klines-empty.json",
        refresh_binance_klines=True,
    )
    assert "binanceKlines" not in meta_fail
    assert meta_fail["markets"][0]["scheduledEndDateIso"] == "2026-12-30T17:00:00.000Z"
