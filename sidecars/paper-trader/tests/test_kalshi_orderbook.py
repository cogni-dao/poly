# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO

"""Unit tests for Kalshi WS v2 `orderbook_delta` external signal source (`task.1791071399`)."""

from __future__ import annotations

import asyncio
import base64
import json
import sys
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

SIDECAR_DIR = Path(__file__).resolve().parents[1]
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

import kalshi_orderbook as ko
from external_signals import ExternalSignalRecord
from recorder import TABLE_MARKERS, _row_nbytes

COND_NFL_ML = "0x" + "11" * 32
COND_NFL_SP = "0x" + "22" * 32
COND_NFL_TO = "0x" + "33" * 32
COND_CFB_ML = "0x" + "44" * 32
COND_NHL_ML = "0x" + "55" * 32
COND_NBA_ML = "0x" + "66" * 32

GAME_START_S = 1798506900.0  # 2026-12-29T01:15:00Z


@pytest.fixture(scope="module")
def rsa_keypair() -> tuple[rsa.RSAPrivateKey, str]:
    priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")
    return priv, pem


def _sports_item(
    cid: str,
    *,
    slug: str,
    event_slug: str,
    series_slug: str = "",
    event_title: str = "",
    question: str = "",
    outcomes: list[str] | None = None,
    mtype: str = "moneyline",
    start_s: float = GAME_START_S,
) -> dict[str, Any]:
    return {
        "condition_id": cid,
        "meta": {
            "slug": slug,
            "event_slug": event_slug,
            "series_slug": series_slug,
            "event_title": event_title,
            "question": question,
            "outcomes": outcomes or ["Giants", "Lions"],
            "sports_market_type": mtype,
            "game_start_s": start_s,
            "end_date": "2026-12-29T01:15:00Z",
        },
    }


def _nfl_events_payload() -> dict[str, Any]:
    return {
        "events": [
            {
                "event_ticker": "KXNFLGAME-26DEC28NYGDET",
                "series_ticker": "KXNFLGAME",
                "title": "New York G vs Detroit",
                "sub_title": "NYG vs DET (Dec 28)",
                "markets": [
                    {
                        "ticker": "KXNFLGAME-26DEC28NYGDET-DET",
                        "title": "Detroit wins",
                        "yes_sub_title": "Detroit",
                        "floor_strike": None,
                        "status": "active",
                        "expected_expiration_time": "2026-12-29T04:15:00Z",
                    },
                    {
                        "ticker": "KXNFLGAME-26DEC28NYGDET-NYG",
                        "title": "New York G wins",
                        "yes_sub_title": "New York G",
                        "floor_strike": None,
                        "status": "active",
                        "expected_expiration_time": "2026-12-29T04:15:00Z",
                    },
                ],
            }
        ]
    }


def test_rsa_pss_signing_and_escaped_pem_loading(rsa_keypair: tuple[rsa.RSAPrivateKey, str]) -> None:
    priv, pem = rsa_keypair
    escaped_pem = '"' + pem.replace("\n", "\\n") + '"'
    loaded = ko.load_kalshi_private_key(escaped_pem)
    url = "https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=KXNFLGAME&status=open"
    headers = ko.build_kalshi_auth_headers("key-id-secret", loaded, "GET", url, now_ms=1798500000000)
    assert headers["KALSHI-ACCESS-KEY"] == "key-id-secret"
    assert headers["KALSHI-ACCESS-TIMESTAMP"] == "1798500000000"
    sig_bytes = base64.b64decode(headers["KALSHI-ACCESS-SIGNATURE"])
    # Signs path WITHOUT query string.
    priv.public_key().verify(
        sig_bytes,
        b"1798500000000GET/trade-api/v2/events",
        padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=padding.PSS.DIGEST_LENGTH),
        hashes.SHA256(),
    )
    with pytest.raises(ValueError, match="kalshi_pem_invalid"):
        ko.load_kalshi_private_key("NOT_A_PEM_SECRET_VALUE")


def test_missing_and_invalid_credentials_disable_gracefully(caplog: pytest.LogCaptureFixture) -> None:
    src_missing = ko.KalshiOrderbookSignalSource.from_environ({})
    st = src_missing.status()
    assert st["enabled"] is False
    assert st["reason"] == "credentials_missing"
    assert st["ws_state"] == "disabled"
    assert asyncio.run(src_missing.reconcile_once()) == 0

    src_off = ko.KalshiOrderbookSignalSource.from_environ(
        {"PAPER_RECORD_EXTERNAL_SIGNALS": "off", "KALSHI_API_KEY": "k", "KALSHI_API_SECRET": "s"}
    )
    assert src_off.status()["enabled"] is False
    assert src_off.status()["reason"] == "disabled_by_env"

    with caplog.at_level("WARNING"):
        src_bad = ko.KalshiOrderbookSignalSource.from_environ(
            {"KALSHI_API_KEY": "super-secret-key", "KALSHI_API_SECRET": "super-secret-pem-body"}
        )
    assert src_bad.status()["enabled"] is False
    assert src_bad.status()["reason"] == "invalid_credentials"
    assert "super-secret-key" not in caplog.text
    assert "super-secret-pem-body" not in caplog.text


def test_sd1s_filter_includes_nfl_cfb_nhl_and_excludes_sd0s_nba() -> None:
    held = [
        _sports_item(
            COND_NFL_ML,
            slug="nfl-nyg-det-2026-12-29",
            event_slug="nfl-nyg-det-2026-12-29",
            series_slug="nfl-2026",
            event_title="Giants vs. Lions",
            outcomes=["Giants", "Lions"],
        ),
        _sports_item(
            COND_CFB_ML,
            slug="cfb-iowa-nd-2026-12-29",
            event_slug="cfb-iowa-nd-2026-12-29",
            series_slug="cfb-2026",
            event_title="Iowa vs. Notre Dame",
            outcomes=["Iowa", "Notre Dame"],
        ),
        _sports_item(
            COND_NHL_ML,
            slug="nhl-vgk-min-2026-12-29",
            event_slug="nhl-vgk-min-2026-12-29",
            series_slug="nhl-2026",
            event_title="Golden Knights vs. Wild",
            outcomes=["Golden Knights", "Wild"],
        ),
        _sports_item(
            COND_NBA_ML,
            slug="nba-cle-bos-2026-12-29",
            event_slug="nba-cle-bos-2026-12-29",
            series_slug="nba-2026",
            event_title="Cavaliers vs. Celtics",
            outcomes=["Cavaliers", "Celtics"],
        ),
        _sports_item(
            "0x" + "77" * 32,
            slug="epl-ars-che-2026-12-29",
            event_slug="epl-ars-che-2026-12-29",
            series_slug="epl-2026",
        ),
        _sports_item(
            "0x" + "88" * 32,
            slug="nfl-nyg-det-2026-12-29",
            event_slug="nfl-nyg-det-2026-12-29",
            series_slug="nba-2026",  # Contradictory metadata -> fail closed.
        ),
    ]
    cands, excluded_sd0s, skipped_other = ko.extract_poly_sd1s_candidates(held)
    assert [c.sport for c in cands] == ["nfl", "cfb", "nhl"]
    assert excluded_sd0s == 1
    assert skipped_other == 2


def test_deterministic_matcher_moneyline_spread_total_and_ambiguity() -> None:
    nfl_ml = _sports_item(
        COND_NFL_ML,
        slug="nfl-nyg-det-2026-12-29",
        event_slug="nfl-nyg-det-2026-12-29",
        series_slug="nfl-2026",
        event_title="Giants vs. Lions",
        outcomes=["Giants", "Lions"],
        mtype="moneyline",
    )
    nfl_sp = _sports_item(
        COND_NFL_SP,
        slug="nfl-nyg-det-2026-12-29-spread-home-6pt5",
        event_slug="nfl-nyg-det-2026-12-29",
        series_slug="nfl-2026",
        event_title="Giants vs. Lions",
        question="Spread: Lions (-6.5)",
        outcomes=["Lions", "Giants"],
        mtype="spreads",
    )
    nfl_to = _sports_item(
        COND_NFL_TO,
        slug="nfl-nyg-det-2026-12-29-total-50pt5",
        event_slug="nfl-nyg-det-2026-12-29",
        series_slug="nfl-2026",
        event_title="Giants vs. Lions",
        question="Giants vs. Lions: O/U 50.5",
        outcomes=["Under", "Over"],
        mtype="totals",
    )
    cfb_ml = _sports_item(
        COND_CFB_ML,
        slug="cfb-army-vt-2026-12-29",
        event_slug="cfb-army-vt-2026-12-29",
        series_slug="cfb-2026",
        event_title="Army vs. Virginia Tech",
        outcomes=["Army", "Virginia Tech"],
        mtype="moneyline",
    )
    cands, _, _ = ko.extract_poly_sd1s_candidates([nfl_ml, nfl_sp, nfl_to, cfb_ml])

    kalshi_markets = (
        ko.parse_kalshi_events_payload(json.dumps(_nfl_events_payload()).encode(), "KXNFLGAME")
        + ko.parse_kalshi_events_payload(
            json.dumps(
                {
                    "events": [
                        {
                            "event_ticker": "KXNFLSPREAD-26DEC28NYGDET",
                            "series_ticker": "KXNFLSPREAD",
                            "title": "New York G vs Detroit: Spread",
                            "markets": [
                                {
                                    "ticker": "KXNFLSPREAD-26DEC28NYGDET-DET7",
                                    "title": "Detroit wins by over 6.5 points?",
                                    "yes_sub_title": "Detroit wins by over 6.5 points",
                                    "floor_strike": 6.5,
                                    "status": "active",
                                    "expected_expiration_time": "2026-12-29T04:15:00Z",
                                },
                                # Wrong team with identical floor_strike must NOT match.
                                {
                                    "ticker": "KXNFLSPREAD-26DEC28NYGDET-NYG7",
                                    "title": "New York G wins by over 6.5 points?",
                                    "yes_sub_title": "New York G wins by over 6.5 points",
                                    "floor_strike": 6.5,
                                    "status": "active",
                                    "expected_expiration_time": "2026-12-29T04:15:00Z",
                                },
                            ],
                        }
                    ]
                }
            ).encode(),
            "KXNFLSPREAD",
        )
        + ko.parse_kalshi_events_payload(
            json.dumps(
                {
                    "events": [
                        {
                            "event_ticker": "KXNFLTOTAL-26DEC28NYGDET",
                            "series_ticker": "KXNFLTOTAL",
                            "title": "New York G vs Detroit: Total Points",
                            "markets": [
                                {
                                    "ticker": "KXNFLTOTAL-26DEC28NYGDET-51",
                                    "title": "Full Game: over 50.5 points scored?",
                                    "yes_sub_title": "Over 50.5 points",
                                    "floor_strike": 50.5,
                                    "status": "active",
                                    "expected_expiration_time": "2026-12-29T04:15:00Z",
                                }
                            ],
                        }
                    ]
                }
            ).encode(),
            "KXNFLTOTAL",
        )
        + ko.parse_kalshi_events_payload(
            json.dumps(
                {
                    "events": [
                        {
                            "event_ticker": "KXNCAAFGAME-26DEC28ARMYVT",
                            "series_ticker": "KXNCAAFGAME",
                            "title": "Army vs Virginia Tech",
                            "markets": [
                                {
                                    "ticker": "KXNCAAFGAME-26DEC28ARMYVT-ARMY",
                                    "title": "Army wins",
                                    "yes_sub_title": "Army",
                                    "status": "active",
                                    "expected_expiration_time": "2026-12-29T04:00:00Z",
                                },
                                {
                                    "ticker": "KXNCAAFGAME-26DEC28ARMYVT-VT",
                                    "title": "Virginia Tech wins",
                                    "yes_sub_title": "Virginia Tech",
                                    "status": "active",
                                    "expected_expiration_time": "2026-12-29T04:00:00Z",
                                },
                            ],
                        }
                    ]
                }
            ).encode(),
            "KXNCAAFGAME",
        )
    )
    matched = ko.match_polymarket_to_kalshi_sd1s(cands, kalshi_markets)
    # Complementary pair selects inverted=False (Giants YES).
    assert matched[COND_NFL_ML].kalshi_ticker == "KXNFLGAME-26DEC28NYGDET-NYG"
    assert matched[COND_NFL_ML].inverted is False
    assert matched[COND_NFL_SP].kalshi_ticker == "KXNFLSPREAD-26DEC28NYGDET-DET7"
    assert matched[COND_NFL_SP].inverted is False
    # Polymarket outcomes ["Under", "Over"] vs Kalshi YES=Over -> inverted=True.
    assert matched[COND_NFL_TO].kalshi_ticker == "KXNFLTOTAL-26DEC28NYGDET-51"
    assert matched[COND_NFL_TO].inverted is True
    assert matched[COND_CFB_ML].kalshi_ticker == "KXNCAAFGAME-26DEC28ARMYVT-ARMY"
    assert matched[COND_CFB_ML].inverted is False

    # CFB Miami (FL) must NOT match Miami (OH).
    miami_fl, _, _ = ko.extract_poly_sd1s_candidates(
        [
            _sports_item(
                "0x" + "99" * 32,
                slug="cfb-mia-utah-2026-12-29",
                event_slug="cfb-mia-utah-2026-12-29",
                series_slug="cfb-2026",
                event_title="Miami (FL) vs. Utah",
                outcomes=["Miami (FL)", "Utah"],
            )
        ]
    )
    miami_oh = ko.parse_kalshi_events_payload(
        json.dumps(
            {
                "events": [
                    {
                        "event_ticker": "KXNCAAFGAME-26DEC28MIAOHUTAH",
                        "series_ticker": "KXNCAAFGAME",
                        "title": "Miami (OH) vs Utah",
                        "markets": [
                            {
                                "ticker": "KXNCAAFGAME-26DEC28MIAOHUTAH-MIAOH",
                                "title": "Miami (OH) wins",
                                "yes_sub_title": "Miami (OH)",
                                "status": "active",
                                "expected_expiration_time": "2026-12-29T04:00:00Z",
                            }
                        ],
                    }
                ]
            }
        ).encode(),
        "KXNCAAFGAME",
    )
    assert ko.match_polymarket_to_kalshi_sd1s(miami_fl, miami_oh) == {}

    # Date mismatch (>1 day) fails closed even if team names match.
    stale_k = [
        ko.KalshiEventMarket(
            ticker="KXNFLGAME-26DEC20NYGDET-NYG",
            event_ticker="KXNFLGAME-26DEC20NYGDET",
            series_ticker="KXNFLGAME",
            status="active",
            event_title="New York G vs Detroit",
            event_sub_title="",
            title="New York G wins",
            yes_sub_title="New York G",
            floor_strike=None,
            expected_expiration_s=None,
            close_time_s=GAME_START_S + 3 * 3600,
        )
    ]
    assert ko.match_polymarket_to_kalshi_sd1s([cands[0]], stale_k) == {}

    # Sticky-first deterministic cap.
    many_poly = [
        ko.PolySportsCandidate(
            f"0x{i:064x}", "nfl", "moneyline", f"nfl-nyg-det-2026-12-29-{i}", "nfl-nyg-det-2026-12-29", "Giants vs Lions", "", ("Giants", "Lions"), GAME_START_S, None
        )
        for i in range(1, 5)
    ]
    # Reverse collision (4 poly -> 1 kalshi) must fail closed completely.
    assert ko.match_polymarket_to_kalshi_sd1s(many_poly, kalshi_markets[:2]) == {}

    # Distinct markets exceeding max_markets keep sticky first then condition_id ASC.
    p1 = _sports_item(COND_NFL_ML, slug="nfl-nyg-det-2026-12-29", event_slug="nfl-nyg-det-2026-12-29", series_slug="nfl-2026", event_title="Giants vs Lions", outcomes=["Giants", "Lions"])
    p2 = _sports_item(COND_NFL_SP, slug="nfl-nyg-det-2026-12-29-spread-6pt5", event_slug="nfl-nyg-det-2026-12-29", series_slug="nfl-2026", event_title="Giants vs Lions", question="Spread: Lions (-6.5)", outcomes=["Lions", "Giants"], mtype="spreads")
    p3 = _sports_item(COND_NFL_TO, slug="nfl-nyg-det-2026-12-29-total-50pt5", event_slug="nfl-nyg-det-2026-12-29", series_slug="nfl-2026", event_title="Giants vs Lions", question="Giants vs. Lions: O/U 50.5", outcomes=["Under", "Over"], mtype="totals")
    cap_cands, _, _ = ko.extract_poly_sd1s_candidates([p1, p2, p3])
    capped = ko.match_polymarket_to_kalshi_sd1s(cap_cands, kalshi_markets, max_markets=2, sticky_condition_ids={COND_NFL_TO})
    assert list(capped.keys()) == [COND_NFL_TO, COND_NFL_ML]


def test_orderbook_snapshot_delta_microprice_inversion_and_level_cap() -> None:
    book = ko.KalshiOrderbookState(max_levels=3)
    # Pre-snapshot delta must return False.
    assert book.apply_delta({"side": "yes", "price_dollars": "0.4500", "delta_fp": "10.00"}) is False

    book.apply_snapshot(
        {
            "yes_dollars_fp": [["0.4000", "10.00"], ["0.4200", "20.00"], ["0.4500", "30.00"], ["0.4400", "15.00"]],
            "no_dollars_fp": [["0.5000", "50.00"], ["0.5300", "10.00"]],
        }
    )
    # Retains highest 3 yes_bids ticks (0.45, 0.44, 0.42); drops 0.40.
    assert sorted(book.yes_bids.keys()) == [4200, 4400, 4500]
    # Delta below floor tick (0.41 < 0.42) must be ignored without evicting better ticks.
    assert book.apply_delta({"side": "yes", "price_dollars": "0.4100", "delta_fp": "999.00"}) is True
    assert sorted(book.yes_bids.keys()) == [4200, 4400, 4500]

    # YES best bid = 0.45 (sz 30), NO best bid = 0.53 => YES best ask = 0.47 (sz 10).
    # Stoikov micro_price = (0.45*10 + 0.47*30) / (30 + 10) = 18.6 / 40 = 0.465.
    top = book.top_of_book(inverted=False)
    assert top is not None
    assert (top.best_bid, top.best_ask, top.best_bid_size, top.best_ask_size) == (0.45, 0.47, 30.0, 10.0)
    assert top.mid == 0.46
    assert top.micro_price == 0.465
    assert top.spread_cents == 2.0

    inv = book.top_of_book(inverted=True)
    assert inv is not None
    assert (inv.best_bid, inv.best_ask, inv.best_bid_size, inv.best_ask_size) == (0.53, 0.55, 10.0, 30.0)
    assert inv.micro_price == pytest.approx(1.0 - top.micro_price, abs=1e-6)

    # Zero out best YES level via delta -> falls back to 0.44 (sz 15).
    book.apply_delta({"side": "yes", "price_dollars": "0.4500", "delta_fp": "-30.00"})
    top2 = book.top_of_book(inverted=False)
    assert top2 is not None and top2.best_bid == 0.44 and top2.best_bid_size == 15.0

    # Crossed book (yes_bid >= yes_ask) returns None.
    book.apply_delta({"side": "no", "price_dollars": "0.5600", "delta_fp": "5.00"})
    assert book.top_of_book(inverted=False) is None

    # One-sided book returns None.
    one_sided = ko.KalshiOrderbookState()
    one_sided.apply_snapshot({"yes_dollars": [["0.45", "10"]], "no_dollars": []})
    assert one_sided.top_of_book(inverted=False) is None

    # Legacy cent arrays work too.
    legacy = ko.KalshiOrderbookState()
    legacy.apply_snapshot({"yes": [[40, 20]], "no": [[55, 20]]})
    ltop = legacy.top_of_book(inverted=False)
    assert ltop is not None and (ltop.best_bid, ltop.best_ask) == (0.4, 0.45)


class _FakeWs:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.closed = False

    async def send(self, data: str) -> None:
        self.sent.append(json.loads(data))

    async def close(self) -> None:
        self.closed = True


def test_ws_protocol_unmapped_seq_gap_rate_limit_and_pressure(rsa_keypair: tuple[rsa.RSAPrivateKey, str]) -> None:
    priv, _ = rsa_keypair
    emitted: list[ExternalSignalRecord] = []
    clock = {"mono": 100.0, "wall_ms": 1798507000000, "pressure": False}

    src = ko.KalshiOrderbookSignalSource(
        api_key="k-test",
        private_key=priv,
        enabled=True,
        min_emit_interval_ms=500,
        price_move_bypass=0.005,
        global_rate_per_s=1.0,
        global_burst=2.0,
        wall_ms=lambda: clock["wall_ms"],
        mono=lambda: clock["mono"],
    )
    src._emit = lambda rec: (emitted.append(rec), True)[1]
    src._is_under_pressure = lambda: clock["pressure"]

    match = ko.KalshiSportsMatch(
        condition_id=COND_NFL_ML,
        kalshi_ticker="KXNFLGAME-26DEC28NYGDET-NYG",
        series_ticker="KXNFLGAME",
        event_ticker="KXNFLGAME-26DEC28NYGDET",
        sport="nfl",
        market_type="moneyline",
        inverted=False,
    )
    ws = _FakeWs()

    async def scenario() -> None:
        src._ws = ws
        await src._apply_matches({match.kalshi_ticker: match})
        assert ws.sent[0]["cmd"] == "subscribe"
        # NEVER subscribes to throttled `ticker`.
        assert ws.sent[0]["params"]["channels"] == ["orderbook_delta"]

        # Pre-ack diff is coalesced until `subscribed` ack returns sid.
        match2 = ko.KalshiSportsMatch(
            condition_id=COND_NFL_SP,
            kalshi_ticker="KXNFLSPREAD-26DEC28NYGDET-DET7",
            series_ticker="KXNFLSPREAD",
            event_ticker="KXNFLSPREAD-26DEC28NYGDET",
            sport="nfl",
            market_type="spreads",
            inverted=False,
        )
        await src._apply_matches({match.kalshi_ticker: match, match2.kalshi_ticker: match2})
        assert len(ws.sent) == 1

        await src.handle_frame(
            json.dumps({"type": "subscribed", "msg": {"channel": "orderbook_delta", "sid": 7}}),
            ws=ws,
        )
        assert ws.sent[1]["cmd"] == "update_subscription"
        assert ws.sent[1]["params"]["action"] == "add_markets"
        assert ws.sent[1]["params"]["market_tickers"] == [match2.kalshi_ticker]

        # Unmapped ticker ignored cleanly.
        assert (
            await src.handle_frame(
                json.dumps({"type": "orderbook_snapshot", "sid": 7, "seq": 1, "msg": {"market_ticker": "KXUNKNOWN-1", "yes_dollars_fp": [["0.50", "10"]], "no_dollars_fp": [["0.48", "10"]]}}),
                ws=ws,
            )
            == "ignored"
        )
        assert src.status()["unmapped_frames"] == 1

        # Valid snapshot emits immediately and keeps charged row <= 800 B.
        res = await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "sid": 7,
                    "seq": 2,
                    "sending_ts_ms": 1798506999900,
                    "msg": {
                        "market_ticker": match.kalshi_ticker,
                        "clock": 1001,
                        "yes_dollars_fp": [["0.4500", "30.00"]],
                        "no_dollars_fp": [["0.5300", "10.00"]],
                    },
                }
            ),
            ws=ws,
        )
        assert res == "ok"
        assert len(emitted) == 1
        rec = emitted[0]
        assert rec.provider == "kalshi_orderbook"
        assert rec.signal_type == "orderbook_delta"
        assert rec.entity_key == COND_NFL_ML
        assert rec.condition_id == COND_NFL_ML
        assert rec.obs_time_ms == 1798506999900
        assert rec.payload["event"] == "snapshot"
        assert rec.payload["micro_price"] == 0.465
        assert _row_nbytes(TABLE_MARKERS, {"detail": rec.to_marker_detail()}) <= 800

        # Small flicker inside 500ms window coalesced.
        clock["mono"] += 0.1
        await src.handle_frame(
            json.dumps({"type": "orderbook_delta", "sid": 7, "seq": 3, "msg": {"market_ticker": match.kalshi_ticker, "clock": 1002, "side": "yes", "price_dollars": "0.4500", "delta_fp": "10.00"}}),
            ws=ws,
        )
        assert len(emitted) == 1

        # >= 0.5c BBO move bypasses per-market 500ms timer (consumes 2nd burst token).
        clock["mono"] += 0.05
        await src.handle_frame(
            json.dumps({"type": "orderbook_delta", "sid": 7, "seq": 4, "msg": {"market_ticker": match.kalshi_ticker, "clock": 1003, "side": "yes", "price_dollars": "0.4550", "delta_fp": "20.00"}}),
            ws=ws,
        )
        assert len(emitted) == 2

        # Next >= 0.5c BBO move hits global token bucket (burst=2.0).
        await src.handle_frame(
            json.dumps({"type": "orderbook_delta", "sid": 7, "seq": 5, "msg": {"market_ticker": match.kalshi_ticker, "clock": 1004, "side": "yes", "price_dollars": "0.4600", "delta_fp": "20.00"}}),
            ws=ws,
        )
        assert len(emitted) == 2
        assert src.status()["rate_limited"] == 1

        # Pressure suppresses emission cleanly.
        clock["mono"] += 1.0
        clock["pressure"] = True
        await src.handle_frame(
            json.dumps({"type": "orderbook_delta", "sid": 7, "seq": 6, "msg": {"market_ticker": match.kalshi_ticker, "clock": 1005, "side": "yes", "price_dollars": "0.4650", "delta_fp": "20.00"}}),
            ws=ws,
        )
        assert len(emitted) == 2
        assert src.status()["dropped_pressure"] == 1

        # Pruning departed market deletes book state and sends delete_markets.
        await src._apply_matches({match2.kalshi_ticker: match2})
        assert match.kalshi_ticker not in src._books
        assert ws.sent[-1]["params"]["action"] == "delete_markets"
        assert ws.sent[-1]["params"]["market_tickers"] == [match.kalshi_ticker]

        # Sequence gap clears books and triggers resync.
        action = await src.handle_frame(
            json.dumps({"type": "orderbook_delta", "sid": 7, "seq": 9, "msg": {"market_ticker": match2.kalshi_ticker, "clock": 1006, "side": "yes", "price_dollars": "0.5000", "delta_fp": "10.00"}}),
            ws=ws,
        )
        assert action == "resync"
        assert src.status()["seq_gaps"] == 1
        assert src._books == {}

    asyncio.run(scenario())
