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
        # Ack add_markets so subsequent update_subscription commands are unblocked.
        assert (
            await src.handle_frame(
                json.dumps({"type": "ok", "id": ws.sent[1]["id"], "sid": 7}),
                ws=ws,
            )
            == "ok"
        )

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

        # Sequence gap clears books, emits resync marker, and initiates in-place unsubscribe.
        clock["pressure"] = False
        emitted_before_gap = len(emitted)
        action = await src.handle_frame(
            json.dumps({"type": "orderbook_delta", "sid": 7, "seq": 9, "msg": {"market_ticker": match2.kalshi_ticker, "clock": 1006, "side": "yes", "price_dollars": "0.5000", "delta_fp": "10.00"}}),
            ws=ws,
        )
        assert action == "ok"
        assert src.status()["seq_gaps"] == 1
        assert src.status()["in_place_resyncs"] == 1
        assert src.status()["resyncing"] is True
        assert src._books == {}
        assert ws.sent[-1]["cmd"] == "unsubscribe"
        assert ws.sent[-1]["params"]["sids"] == [7]
        assert len(emitted) == emitted_before_gap
        # Note: `match` was already cleared while pressure=True; re-seed book_invalid/resync tests below cover resync marker emission.

    asyncio.run(scenario())


class _FakeHttpResponse:
    def __init__(self, body: bytes, status_code: int = 200, headers: dict[str, str] | None = None) -> None:
        self._body = body
        self.status_code = status_code
        self.headers = headers or {}

    async def __aenter__(self) -> _FakeHttpResponse:
        return self

    async def __aexit__(self, *args: Any) -> None:
        return None

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"http_{self.status_code}")

    async def aiter_bytes(self):
        yield self._body


class _FakeHttpClient:
    def __init__(self, responder: Any, stats: dict[str, Any]) -> None:
        self._responder = responder
        self._stats = stats

    async def __aenter__(self) -> _FakeHttpClient:
        self._stats["opens"] += 1
        return self

    async def __aexit__(self, *args: Any) -> None:
        return None

    def stream(self, method: str, url: str, headers: dict[str, str] | None = None) -> _FakeHttpResponse:
        assert method == "GET"
        assert headers and "KALSHI-ACCESS-SIGNATURE" in headers
        self._stats["urls"].append(url)
        return self._responder(url)


class _FakeSportsSlate:
    def __init__(self, items: list[dict[str, Any]]) -> None:
        self._items = items

    def held_sports_metadata(self) -> list[dict[str, Any]]:
        return list(self._items)


def _nfl_spread_events_payload() -> dict[str, Any]:
    return {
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
                    }
                ],
            }
        ]
    }


def test_from_environ_valid_pem_and_scheme_validation(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str], caplog: pytest.LogCaptureFixture
) -> None:
    _, pem = rsa_keypair
    src_ok = ko.KalshiOrderbookSignalSource.from_environ({"KALSHI_API_KEY": "k-valid", "KALSHI_API_SECRET": pem})
    st_ok = src_ok.status()
    assert st_ok["enabled"] is True
    assert st_ok["reason"] is None
    assert st_ok["ws_state"] == "idle"

    with caplog.at_level("WARNING"):
        src_http = ko.KalshiOrderbookSignalSource.from_environ(
            {
                "KALSHI_API_KEY": "k-valid",
                "KALSHI_API_SECRET": pem,
                "KALSHI_REST_URL": "http://insecure.example/trade-api/v2?token=secret-url",
            }
        )
        src_ws = ko.KalshiOrderbookSignalSource.from_environ(
            {
                "KALSHI_API_KEY": "k-valid",
                "KALSHI_API_SECRET": pem,
                "KALSHI_WS_URL": "ws://insecure.example/trade-api/ws/v2",
            }
        )
    assert src_http.status()["enabled"] is False
    assert src_http.status()["reason"] == "invalid_config"
    assert src_ws.status()["enabled"] is False
    assert src_ws.status()["reason"] == "invalid_config"
    assert "secret-url" not in caplog.text


def test_reconcile_http_429_breaks_loop_preserves_matches_and_backs_off(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    priv, _ = rsa_keypair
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
    stats: dict[str, Any] = {"opens": 0, "urls": []}

    def responder(url: str) -> _FakeHttpResponse:
        if "KXNFLGAME" in url:
            return _FakeHttpResponse(json.dumps(_nfl_events_payload()).encode("utf-8"), 200)
        if "KXNFLSPREAD" in url:
            return _FakeHttpResponse(b"rate limited", 429, headers={"Retry-After": "999"})
        raise AssertionError(f"must break series loop on 429 before fetching {url}")

    src = ko.KalshiOrderbookSignalSource(
        api_key="k-test",
        private_key=priv,
        enabled=True,
        reconcile_seconds=30.0,
        initial_backoff_s=1.0,
        max_backoff_s=60.0,
        client_factory=lambda: _FakeHttpClient(responder, stats),
        rng=lambda: 0.0,
    )
    src._slate = _FakeSportsSlate([nfl_ml, nfl_sp, nfl_to])
    prior_sp = ko.KalshiSportsMatch(
        condition_id=COND_NFL_SP,
        kalshi_ticker="KXNFLSPREAD-26DEC28NYGDET-DET7",
        series_ticker="KXNFLSPREAD",
        event_ticker="KXNFLSPREAD-26DEC28NYGDET",
        sport="nfl",
        market_type="spreads",
        inverted=False,
    )
    src._matches_by_ticker = {prior_sp.kalshi_ticker: prior_sp}

    count = asyncio.run(src.reconcile_once())
    assert count == 2
    assert stats["opens"] == 1  # single AsyncClient reused across series
    assert len(stats["urls"]) == 2  # KXNFLGAME + KXNFLSPREAD only; KXNFLTOTAL skipped
    assert "KXNFLGAME-26DEC28NYGDET-NYG" in src._matches_by_ticker
    assert prior_sp.kalshi_ticker in src._matches_by_ticker
    assert src.status()["rest_429s"] == 1
    assert src._rest_rate_limited is True
    assert src._rest_retry_after_s == 60.0  # Retry-After capped at max_backoff_s

    # Verify exponential backoff 1 -> 2 -> Retry-After(10) -> 20 -> 40 -> 60 -> reset(30).
    outcomes = [
        (True, None),
        (True, None),
        (True, 10.0),
        (True, None),
        (True, None),
        (True, None),
        (False, None),
    ]
    recorded_sleeps: list[float] = []
    real_idx = 0

    async def fake_reconcile_once() -> int:
        nonlocal real_idx
        rl, ra = outcomes[real_idx]
        real_idx += 1
        src._rest_rate_limited = rl
        src._rest_retry_after_s = ra
        return 0

    async def fake_sleep(delay: float) -> None:
        recorded_sleeps.append(delay)
        if len(recorded_sleeps) >= len(outcomes) + 1:
            src._stopped = True

    src._stopped = False
    monkeypatch.setattr(src, "reconcile_once", fake_reconcile_once)
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    asyncio.run(src._reconcile_loop())
    assert recorded_sleeps == [5.0, 1.0, 2.0, 10.0, 20.0, 40.0, 60.0, 30.0]


def test_reconcile_partial_5xx_preserves_held_matches_and_runs_gc_once(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    priv, _ = rsa_keypair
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
    stats: dict[str, Any] = {"opens": 0, "urls": []}
    gc_calls = 0

    def fake_gc() -> int:
        nonlocal gc_calls
        gc_calls += 1
        return 0

    def responder(url: str) -> _FakeHttpResponse:
        if "KXNFLGAME" in url:
            return _FakeHttpResponse(json.dumps(_nfl_events_payload()).encode("utf-8"), 200)
        return _FakeHttpResponse(b"server err", 503)

    monkeypatch.setattr(ko.gc, "collect", fake_gc)
    monkeypatch.setattr(ko, "release_glibc_memory", lambda: None)

    src = ko.KalshiOrderbookSignalSource(
        api_key="k-test",
        private_key=priv,
        enabled=True,
        client_factory=lambda: _FakeHttpClient(responder, stats),
    )
    slate = _FakeSportsSlate([nfl_ml, nfl_sp])
    src._slate = slate
    prior_sp = ko.KalshiSportsMatch(
        condition_id=COND_NFL_SP,
        kalshi_ticker="KXNFLSPREAD-26DEC28NYGDET-DET7",
        series_ticker="KXNFLSPREAD",
        event_ticker="KXNFLSPREAD-26DEC28NYGDET",
        sport="nfl",
        market_type="spreads",
        inverted=False,
    )
    src._matches_by_ticker = {prior_sp.kalshi_ticker: prior_sp}

    assert asyncio.run(src.reconcile_once()) == 2
    assert stats["opens"] == 1
    assert gc_calls == 1
    assert src.status()["rest_errors"] == 1
    assert src.status()["rest_429s"] == 0
    assert prior_sp.kalshi_ticker in src._matches_by_ticker

    # Once the slate releases COND_NFL_SP, failed series no longer retains it.
    slate._items = [nfl_ml]
    assert asyncio.run(src.reconcile_once()) == 1
    assert prior_sp.kalshi_ticker not in src._matches_by_ticker


def test_stop_cancels_tasks_before_bounded_unsubscribe_and_close(rsa_keypair: tuple[rsa.RSAPrivateKey, str]) -> None:
    priv, _ = rsa_keypair
    order: list[str] = []

    class _HangingWs:
        async def send(self, data: str) -> None:
            order.append(f"send:{json.loads(data)['id']}")
            await asyncio.Event().wait()

        async def close(self) -> None:
            order.append("close")
            await asyncio.Event().wait()

    src = ko.KalshiOrderbookSignalSource(api_key="k-test", private_key=priv, enabled=True)

    async def scenario() -> None:
        async def worker() -> None:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                order.append("task_cancelled")
                raise

        src._stopped = False
        src._ws = _HangingWs()
        src._sid = 42
        src._next_cmd_id = 7
        src._matches_by_ticker = {
            "T1": ko.KalshiSportsMatch(COND_NFL_ML, "T1", "KXNFLGAME", "EV1", "nfl", "moneyline", False)
        }
        src._tasks = [asyncio.create_task(worker())]
        await asyncio.sleep(0)
        t0 = asyncio.get_running_loop().time()
        await src.stop()
        elapsed = asyncio.get_running_loop().time() - t0
        assert order == ["task_cancelled", "send:7", "close"]
        assert src._next_cmd_id == 8
        assert elapsed < 3.5
        assert src.status()["ws_state"] == "stopped"
        assert src._matches_by_ticker == {}
        assert src._books == {}
        assert src._last_emit == {}

    asyncio.run(scenario())


def test_reconcile_subscriptions_lock_failure_rollback_and_ws_error_class(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str],
) -> None:
    priv, _ = rsa_keypair
    m1 = ko.KalshiSportsMatch(COND_NFL_ML, "T1", "KXNFLGAME", "EV1", "nfl", "moneyline", False)
    m2 = ko.KalshiSportsMatch(COND_NFL_SP, "T2", "KXNFLSPREAD", "EV2", "nfl", "spreads", False)
    m3 = ko.KalshiSportsMatch(COND_NFL_TO, "T3", "KXNFLTOTAL", "EV3", "nfl", "totals", False)

    class _FlakyWs:
        def __init__(self) -> None:
            self.fail_next = True
            self.sent: list[dict[str, Any]] = []
            self.gate: asyncio.Event | None = None
            self.in_send = asyncio.Event()

        async def send(self, data: str) -> None:
            payload = json.loads(data)
            if self.fail_next:
                self.fail_next = False
                raise RuntimeError("ws_write_failed")
            self.in_send.set()
            if self.gate is not None:
                await self.gate.wait()
            self.sent.append(payload)

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        src = ko.KalshiOrderbookSignalSource(api_key="k-test", private_key=priv, enabled=True)
        ws = _FlakyWs()
        src._ws = ws

        # Initial subscribe failure resets _subscribe_in_flight and classifies as ws_errors (not rest_errors).
        await src._apply_matches({"T1": m1})
        assert src._subscribe_in_flight is False
        assert src._subscribed_tickers == set()
        assert src.status()["ws_errors"] == 1
        assert src.status()["rest_errors"] == 0
        assert src.status()["last_error"] == "ws_send:RuntimeError"

        # Retry succeeds and subscribed ack resets backoff.
        src._ws_backoff_s = 16.0
        await src._apply_matches({"T1": m1})
        assert src._subscribe_in_flight is True
        assert ws.sent[-1]["cmd"] == "subscribe"

        # Concurrent subscribed ack + _apply_matches serialize under _sub_lock with snapshotted sid.
        ws.gate = asyncio.Event()
        ws.in_send.clear()
        src._matches_by_ticker = {"T1": m1, "T2": m2}
        t_ack = asyncio.create_task(
            src.handle_frame(json.dumps({"type": "subscribed", "msg": {"channel": "orderbook_delta", "sid": 9}}), ws=ws)
        )
        await ws.in_send.wait()
        assert src._ws_backoff_s == src._initial_backoff_s
        t_add = asyncio.create_task(src._apply_matches({"T1": m1, "T2": m2, "T3": m3}))
        await asyncio.sleep(0)
        ws.gate.set()
        await asyncio.gather(t_ack, t_add)

        add_cmds = [s for s in ws.sent if s["cmd"] == "update_subscription"]
        # Strictly serialized: T3 waits until "ok" ack arrives for T2.
        assert len(add_cmds) == 1
        assert add_cmds[0]["params"]["sid"] == 9
        assert add_cmds[0]["params"]["market_tickers"] == ["T2"]
        assert src._subscribed_tickers == {"T1"}

        await src.handle_frame(
            json.dumps({"type": "ok", "id": add_cmds[0]["id"], "sid": 9}),
            ws=ws,
        )
        add_cmds = [s for s in ws.sent if s["cmd"] == "update_subscription"]
        assert len(add_cmds) == 2
        assert add_cmds[1]["params"]["sid"] == 9
        assert add_cmds[1]["params"]["market_tickers"] == ["T3"]
        assert src._subscribed_tickers == {"T1", "T2"}

        await src.handle_frame(
            json.dumps({"type": "ok", "id": add_cmds[1]["id"], "sid": 9}),
            ws=ws,
        )
        assert src._subscribed_tickers == {"T1", "T2", "T3"}

    asyncio.run(scenario())


def test_exact_half_cent_ieee754_boundary_and_apply_delta_none_guards(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str],
) -> None:
    priv, _ = rsa_keypair
    emitted: list[ExternalSignalRecord] = []
    clock = {"mono": 50.0, "wall_ms": 1798507000123}
    src = ko.KalshiOrderbookSignalSource(
        api_key="k-test",
        private_key=priv,
        enabled=True,
        min_emit_interval_ms=500,
        price_move_bypass=0.005,
        wall_ms=lambda: clock["wall_ms"],
        mono=lambda: clock["mono"],
    )
    src._emit = lambda rec: (emitted.append(rec), True)[1]
    match = ko.KalshiSportsMatch(COND_NFL_ML, "T1", "KXNFLGAME", "EV1", "nfl", "moneyline", False)
    src._matches_by_ticker = {"T1": match}

    async def scenario() -> None:
        # 0.570 - 0.565 == 0.004999999999999893 in IEEE-754 float, but exactly 50 integer ticks.
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "seq": 1,
                    "msg": {
                        "market_ticker": "T1",
                        "clock": 1,
                        "yes_dollars_fp": [["0.5650", "10.00"]],
                        "no_dollars_fp": [["0.4150", "10.00"]],
                    },
                }
            ),
            receipt_time_ms=True,  # type: ignore[arg-type] - verify bool guard falls back to wall_ms
        )
        assert len(emitted) == 1
        assert emitted[0].receipt_time_ms == 1798507000123

        clock["mono"] += 0.1
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_delta",
                    "seq": 2,
                    "msg": {"market_ticker": "T1", "clock": 2, "side": "yes", "price_dollars": "0.5700", "delta_fp": "15.00"},
                }
            )
        )
        assert len(emitted) == 2

    asyncio.run(scenario())

    book = ko.KalshiOrderbookState()
    book.apply_snapshot({"yes": [[50, 10]], "no": [[45, 10]]})
    assert book.apply_delta({"side": "yes", "price_dollars": None, "price": 51, "delta_fp": None, "delta": 5}) is True
    top = book.top_of_book()
    assert top is not None and top.best_bid == 0.51 and top.best_bid_size == 5.0


def test_kalshi_orderbook_imports_and_fails_closed_without_cryptography(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import importlib.util

    blocked = {
        "cryptography",
        "cryptography.hazmat",
        "cryptography.hazmat.primitives",
        "cryptography.hazmat.primitives.asymmetric",
        *(k for k in sys.modules if k.startswith("cryptography.")),
    }
    for name in blocked:
        monkeypatch.setitem(sys.modules, name, None)

    spec = importlib.util.spec_from_file_location("_kalshi_orderbook_no_crypto", SIDECAR_DIR / "kalshi_orderbook.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["_kalshi_orderbook_no_crypto"] = mod
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.modules.pop("_kalshi_orderbook_no_crypto", None)

    with pytest.raises(ValueError, match="kalshi_cryptography_missing"):
        mod.load_kalshi_private_key("dummy-pem")
    with pytest.raises(ValueError, match="kalshi_cryptography_missing"):
        mod.sign_kalshi_request(object(), "1798500000000", "GET", "/trade-api/v2/events")

    with caplog.at_level("WARNING"):
        src = mod.KalshiOrderbookSignalSource.from_environ(
            {"KALSHI_API_KEY": "k-secret-val", "KALSHI_API_SECRET": "pem-secret-val"}
        )
    st = src.status()
    assert st["enabled"] is False
    assert st["reason"] == "cryptography_missing"
    assert st["ws_state"] == "disabled"
    assert any(
        getattr(rec, "event", None) == "adapter.paper_sidecar.external_signal_disabled"
        and getattr(rec, "reason", None) == "kalshi_cryptography_missing"
        for rec in caplog.records
    )
    assert "k-secret-val" not in caplog.text
    assert "pem-secret-val" not in caplog.text
    assert mod.KalshiOrderbookSignalSource.from_environ({}).status()["reason"] == "credentials_missing"


def test_ok_control_frame_advances_seq_only_on_active_sid_continuity(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str], caplog: pytest.LogCaptureFixture
) -> None:
    priv, _ = rsa_keypair
    emitted: list[ExternalSignalRecord] = []
    src = ko.KalshiOrderbookSignalSource(
        api_key="k-test",
        private_key=priv,
        enabled=True,
        wall_ms=lambda: 1798507000000,
        mono=lambda: 100.0,
    )
    src._emit = lambda rec: (emitted.append(rec), True)[1]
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
        await src.handle_frame(
            json.dumps({"type": "subscribed", "msg": {"channel": "orderbook_delta", "sid": 7}}),
            ws=ws,
        )
        # Snapshot establishes seq=10.
        assert (
            await src.handle_frame(
                json.dumps(
                    {
                        "type": "orderbook_snapshot",
                        "sid": 7,
                        "seq": 10,
                        "msg": {
                            "market_ticker": match.kalshi_ticker,
                            "yes_dollars_fp": [["0.4500", "20.00"]],
                            "no_dollars_fp": [["0.5300", "20.00"]],
                        },
                    }
                ),
                ws=ws,
            )
            == "ok"
        )
        # Mismatched or missing sid on "ok" MUST NOT advance _last_seq.
        assert await src.handle_frame(json.dumps({"type": "ok", "sid": 99, "seq": 11}), ws=ws) == "ok"
        assert src._last_seq == 10
        assert await src.handle_frame(json.dumps({"type": "ok", "seq": 11}), ws=ws) == "ok"
        assert src._last_seq == 10
        # bool seq rejected strictly.
        assert await src.handle_frame(json.dumps({"type": "ok", "sid": 7, "seq": True}), ws=ws) == "ok"
        assert src._last_seq == 10

        # Contiguous "ok" on active sid advances _last_seq from 10 -> 11; next delta (12) succeeds!
        assert await src.handle_frame(json.dumps({"type": "ok", "sid": 7, "seq": 11}), ws=ws) == "ok"
        assert src._last_seq == 11
        assert (
            await src.handle_frame(
                json.dumps(
                    {
                        "type": "orderbook_delta",
                        "sid": 7,
                        "seq": 12,
                        "msg": {
                            "market_ticker": match.kalshi_ticker,
                            "side": "yes",
                            "price_dollars": "0.4600",
                            "delta_fp": "15.00",
                        },
                    }
                ),
                ws=ws,
            )
            == "ok"
        )
        assert src.status()["seq_gaps"] == 0
        assert src.status()["ok_seq_noncontiguous"] == 0

        # Non-contiguous "ok" (got 15, expected 13) logs warning, increments counter,
        # and does NOT advance _last_seq so subsequent delta 16 triggers fail-closed resync.
        with caplog.at_level("WARNING"):
            assert await src.handle_frame(json.dumps({"type": "ok", "sid": 7, "seq": 15}), ws=ws) == "ok"
        assert src._last_seq == 12
        assert src.status()["ok_seq_noncontiguous"] == 1
        assert any(
            getattr(r, "frame_type", None) == "ok"
            and getattr(r, "expected_seq", None) == 13
            and getattr(r, "got_seq", None) == 15
            and getattr(r, "sid", None) == 7
            for r in caplog.records
        )
        with caplog.at_level("WARNING"):
            res = await src.handle_frame(
                json.dumps(
                    {
                        "type": "orderbook_delta",
                        "sid": 7,
                        "seq": 16,
                        "msg": {
                            "market_ticker": match.kalshi_ticker,
                            "side": "yes",
                            "price_dollars": "0.4700",
                            "delta_fp": "15.00",
                        },
                    }
                ),
                ws=ws,
            )
        assert res == "ok"
        assert src.status()["seq_gaps"] == 1
        assert src.status()["in_place_resyncs"] == 1
        assert src.status()["resyncing"] is True
        assert ws.sent[-1]["cmd"] == "unsubscribe"
        assert ws.sent[-1]["params"]["sids"] == [7]
        assert any(
            getattr(r, "frame_type", None) == "orderbook_delta"
            and getattr(r, "sid", None) == 7
            and getattr(r, "expected_seq", None) == 13
            and getattr(r, "got_seq", None) == 16
            for r in caplog.records
        )

    asyncio.run(scenario())


def test_serialized_update_subscription_cooldowns_and_ack_timeout(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str],
) -> None:
    priv, _ = rsa_keypair
    clock = {"mono": 100.0, "wall_ms": 1798507000000}
    m1 = ko.KalshiSportsMatch(COND_NFL_ML, "T1", "KXNFLGAME", "EV1", "nfl", "moneyline", False)
    m2 = ko.KalshiSportsMatch(COND_NFL_SP, "T2", "KXNFLSPREAD", "EV2", "nfl", "spreads", False)
    m3 = ko.KalshiSportsMatch(COND_NFL_TO, "T3", "KXNFLTOTAL", "EV3", "nfl", "totals", False)
    m4 = ko.KalshiSportsMatch(COND_CFB_ML, "T4", "KXNCAAFGAME", "EV4", "cfb", "moneyline", False)
    ws = _FakeWs()

    async def scenario() -> None:
        src = ko.KalshiOrderbookSignalSource(
            api_key="k-test",
            private_key=priv,
            enabled=True,
            update_ack_timeout_s=5.0,
            update_error_cooldown_s=5.0,
            resync_fallback_timeout_s=2.0,
            wall_ms=lambda: clock["wall_ms"],
            mono=lambda: clock["mono"],
        )
        src._ws = ws
        await src._apply_matches({"T1": m1, "T2": m2})
        await src.handle_frame(
            json.dumps({"type": "subscribed", "msg": {"channel": "orderbook_delta", "sid": 5}}),
            ws=ws,
        )

        # Both add (T3) and delete (T1) pending: only add_markets sent until ok/error ack.
        await src._apply_matches({"T2": m2, "T3": m3})
        assert len(ws.sent) == 2
        assert ws.sent[1]["cmd"] == "update_subscription"
        assert ws.sent[1]["params"] == {"sid": 5, "action": "add_markets", "market_tickers": ["T3"]}
        assert src.status()["pending_update"] == "add_markets"
        assert src._subscribed_tickers == {"T1", "T2"}

        # Duplicate reconcile while pending sends nothing extra.
        await src._apply_matches({"T2": m2, "T3": m3})
        assert len(ws.sent) == 2

        # Error ack on add_markets cools down T3 for 5s and immediately unblocks delete_markets (T1).
        await src.handle_frame(
            json.dumps({"type": "error", "id": ws.sent[1]["id"], "msg": {"code": 12}}),
            ws=ws,
        )
        assert ws.sent[2]["params"] == {"sid": 5, "action": "delete_markets", "market_tickers": ["T1"]}
        assert src._subscribed_tickers == {"T1", "T2"}

        # Error ack on delete_markets cools down T1 without retrying in a tight loop.
        await src.handle_frame(
            json.dumps({"type": "error", "id": ws.sent[2]["id"], "msg": {"code": 12}}),
            ws=ws,
        )
        assert len(ws.sent) == 3
        await src._apply_matches({"T2": m2, "T3": m3})
        assert len(ws.sent) == 3

        # After 5s cooldown expires, add_markets T3 retries; T4 waits behind it.
        clock["mono"] += 5.1
        await src._apply_matches({"T2": m2, "T3": m3, "T4": m4})
        assert ws.sent[3]["params"] == {"sid": 5, "action": "add_markets", "market_tickers": ["T3", "T4"]}
        assert src._subscribed_tickers == {"T1", "T2"}

        # 5s ack timeout triggers in-place resync (unsubscribe on active sid).
        clock["mono"] += 5.0
        assert await src.check_timers(ws) == "ok"
        assert src.status()["update_timeouts"] == 1
        assert src.status()["in_place_resyncs"] == 1
        assert src.status()["resyncing"] is True
        assert ws.sent[4] == {"id": ws.sent[4]["id"], "cmd": "unsubscribe", "params": {"sids": [5]}}

        # 2s unsubscribed fallback timeout escalates to socket close ("resync").
        clock["mono"] += 2.0
        assert await src.check_timers(ws) == "resync"

    asyncio.run(scenario())


def test_in_place_resync_buffered_frames_error_fallback_and_storm_escalation(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str],
) -> None:
    priv, _ = rsa_keypair
    clock = {"mono": 10.0, "wall_ms": 1798507000000}
    emitted: list[ExternalSignalRecord] = []
    match = ko.KalshiSportsMatch(COND_NFL_ML, "T1", "KXNFLGAME", "EV1", "nfl", "moneyline", False)

    async def scenario() -> None:
        src = ko.KalshiOrderbookSignalSource(
            api_key="k-test",
            private_key=priv,
            enabled=True,
            resync_fallback_timeout_s=2.0,
            seq_gap_escalation_count=3,
            seq_gap_escalation_window_s=30.0,
            wall_ms=lambda: clock["wall_ms"],
            mono=lambda: clock["mono"],
        )
        src._emit = lambda rec: (emitted.append(rec), True)[1]
        ws = _FakeWs()
        src._ws = ws
        await src._apply_matches({"T1": match})
        await src.handle_frame(json.dumps({"type": "subscribed", "channel": "orderbook_delta", "sid": 9}), ws=ws)
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "sid": 9,
                    "seq": 1,
                    "msg": {"market_ticker": "T1", "yes_dollars_fp": [["0.50", "10"]], "no_dollars_fp": [["0.48", "10"]]},
                }
            ),
            ws=ws,
        )
        assert len(emitted) == 1

        # Gap #1: fails closed, emits resync marker, sends unsubscribe, ignores buffered frames.
        clock["wall_ms"] += 100
        res1 = await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_delta",
                    "sid": 9,
                    "seq": 3,
                    "msg": {"market_ticker": "T1", "side": "yes", "price_dollars": "0.51", "delta_fp": "5"},
                }
            ),
            ws=ws,
        )
        assert res1 == "ok"
        assert emitted[-1].entity_key == ko.KALSHI_LIVENESS_ENTITY_KEY
        assert emitted[-1].payload["event"] == "resync"
        assert emitted[-1].payload["reason"] == "seq_gap"
        assert emitted[-1].payload["sid"] == 9
        unsub_id = ws.sent[-1]["id"]
        assert ws.sent[-1]["cmd"] == "unsubscribe"

        assert (
            await src.handle_frame(
                json.dumps(
                    {
                        "type": "orderbook_snapshot",
                        "sid": 9,
                        "seq": 1,
                        "msg": {"market_ticker": "T1", "yes_dollars_fp": [["0.60", "10"]], "no_dollars_fp": [["0.38", "10"]]},
                    }
                ),
                ws=ws,
            )
            == "ignored"
        )
        assert len(emitted) == 2

        # unsubscribed ack re-subscribes on the same socket.
        assert await src.handle_frame(json.dumps({"type": "unsubscribed", "id": unsub_id, "sid": 9}), ws=ws) == "ok"
        assert ws.sent[-1]["cmd"] == "subscribe"
        await src.handle_frame(json.dumps({"type": "subscribed", "channel": "orderbook_delta", "sid": 10}), ws=ws)
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "sid": 10,
                    "seq": 1,
                    "msg": {"market_ticker": "T1", "yes_dollars_fp": [["0.52", "10"]], "no_dollars_fp": [["0.46", "10"]]},
                }
            ),
            ws=ws,
        )
        assert len(emitted) == 3

        # Gap #2 within 30s still resyncs in-place; error ack on unsubscribe forces immediate teardown.
        clock["mono"] += 2.0
        clock["wall_ms"] += 2_000
        assert (
            await src.handle_frame(
                json.dumps(
                    {
                        "type": "orderbook_delta",
                        "sid": 10,
                        "seq": 4,
                        "msg": {"market_ticker": "T1", "side": "yes", "price_dollars": "0.53", "delta_fp": "1"},
                    }
                ),
                ws=ws,
            )
            == "ok"
        )
        unsub_id2 = ws.sent[-1]["id"]
        assert await src.handle_frame(json.dumps({"type": "error", "id": unsub_id2, "msg": {"code": 7}}), ws=ws) == "resync"

        # Simulate reconnect (reset_ws_state keeps storm window); gap #3 within 30s escalates straight to "resync".
        src._reset_ws_state()
        src._ws = ws
        await src.handle_frame(json.dumps({"type": "subscribed", "channel": "orderbook_delta", "sid": 11}), ws=ws)
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "sid": 11,
                    "seq": 1,
                    "msg": {"market_ticker": "T1", "yes_dollars_fp": [["0.52", "10"]], "no_dollars_fp": [["0.46", "10"]]},
                }
            ),
            ws=ws,
        )
        clock["mono"] += 2.0
        clock["wall_ms"] += 2_000
        assert (
            await src.handle_frame(
                json.dumps(
                    {
                        "type": "orderbook_delta",
                        "sid": 11,
                        "seq": 5,
                        "msg": {"market_ticker": "T1", "side": "yes", "price_dollars": "0.53", "delta_fp": "1"},
                    }
                ),
                ws=ws,
            )
            == "resync"
        )

        # stop() clears storm window so restarted session tries in-place resync again.
        await src.stop()
        src._stopped = False
        src._ws = ws
        await src._apply_matches({"T1": match})
        await src.handle_frame(json.dumps({"type": "subscribed", "channel": "orderbook_delta", "sid": 12}), ws=ws)
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "sid": 12,
                    "seq": 1,
                    "msg": {"market_ticker": "T1", "yes_dollars_fp": [["0.52", "10"]], "no_dollars_fp": [["0.46", "10"]]},
                }
            ),
            ws=ws,
        )
        clock["mono"] += 2.0
        clock["wall_ms"] += 2_000
        assert (
            await src.handle_frame(
                json.dumps(
                    {
                        "type": "orderbook_delta",
                        "sid": 12,
                        "seq": 4,
                        "msg": {"market_ticker": "T1", "side": "yes", "price_dollars": "0.53", "delta_fp": "1"},
                    }
                ),
                ws=ws,
            )
            == "ok"
        )

    asyncio.run(scenario())


def test_heartbeat_liveness_backpressure_book_invalid_and_pong_timeout(
    rsa_keypair: tuple[rsa.RSAPrivateKey, str],
) -> None:
    priv, _ = rsa_keypair
    clock = {"mono": 50.0, "wall_ms": 1798507000000, "pressure": False}
    emitted: list[ExternalSignalRecord] = []
    match1 = ko.KalshiSportsMatch(COND_NFL_ML, "T1", "KXNFLGAME", "EV1", "nfl", "moneyline", False)
    match2 = ko.KalshiSportsMatch(COND_NFL_SP, "T2", "KXNFLSPREAD", "EV2", "nfl", "spreads", False)

    async def scenario() -> None:
        src = ko.KalshiOrderbookSignalSource(
            api_key="k-test",
            private_key=priv,
            enabled=True,
            heartbeat_interval_s=2.0,
            keepalive_interval_s=0.1,
            pong_timeout_s=0.1,
            global_rate_per_s=1.0,
            global_burst=2.0,
            wall_ms=lambda: clock["wall_ms"],
            mono=lambda: clock["mono"],
        )
        src._emit = lambda rec: (emitted.append(rec), True)[1]
        src._is_under_pressure = lambda: clock["pressure"]
        ws = _FakeWs()
        src._ws = ws
        await src._apply_matches({"T1": match1, "T2": match2})

        # No sid / no snapshot -> pong emits 0 heartbeats.
        assert src.on_pong(ws=ws, receipt_time_ms=clock["wall_ms"]) == 0
        await src.handle_frame(json.dumps({"type": "subscribed", "channel": "orderbook_delta", "sid": 21}), ws=ws)
        assert src.on_pong(ws=ws, receipt_time_ms=clock["wall_ms"]) == 0

        # Snapshot only T1 (T2 remains un-snapshotted).
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "sid": 21,
                    "seq": 1,
                    "msg": {"market_ticker": "T1", "yes_dollars_fp": [["0.48", "10"]], "no_dollars_fp": [["0.50", "10"]]},
                }
            ),
            ws=ws,
        )
        assert len(emitted) == 1
        assert emitted[0].payload["epoch"] == 1
        assert emitted[0].payload["sid"] == 21
        assert emitted[0].payload["ws_ms"] == 1798507000000

        # First pong emits connection-level heartbeat listing ONLY T1's condition_id.
        clock["wall_ms"] += 2_000
        clock["mono"] += 2.0
        assert src.on_pong(ws=ws, receipt_time_ms=clock["wall_ms"]) == 1
        hb = emitted[-1]
        assert hb.entity_key == ko.KALSHI_LIVENESS_ENTITY_KEY
        assert hb.obs_time_ms is None
        assert hb.payload == {
            "event": "heartbeat",
            "epoch": 1,
            "ws_ms": 1798507000000,
            "sid": 21,
            "seq": 1,
            "active_cids": [COND_NFL_ML],
        }
        assert src.status()["heartbeats_emitted"] == 1

        # Spacing < 2.0s suppressed.
        clock["mono"] += 1.0
        clock["wall_ms"] += 1_000
        assert src.on_pong(ws=ws, receipt_time_ms=clock["wall_ms"]) == 0

        # Backpressure suppresses heartbeat emission while keeping _last_live_mono fresh.
        clock["mono"] += 2.0
        clock["wall_ms"] += 2_000
        clock["pressure"] = True
        assert src.on_pong(ws=ws, receipt_time_ms=clock["wall_ms"]) == 0
        assert src.status()["dropped_pressure"] == 1
        assert src._last_live_mono == clock["mono"]
        clock["pressure"] = False

        # Valid -> crossed book emits book_invalid once and clears active_cids so pong emits 0.
        clock["mono"] += 1.0
        clock["wall_ms"] += 1_000
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_delta",
                    "sid": 21,
                    "seq": 2,
                    "msg": {"market_ticker": "T1", "side": "no", "price_dollars": "0.55", "delta_fp": "5"},
                }
            ),
            ws=ws,
        )
        assert emitted[-1].payload["event"] == "book_invalid"
        assert emitted[-1].entity_key == COND_NFL_ML
        clock["mono"] += 3.0
        clock["wall_ms"] += 3_000
        assert src.on_pong(ws=ws, receipt_time_ms=clock["wall_ms"]) == 0

        # Verify bounded payload size for 25-condition heartbeat marker.
        hb25 = ExternalSignalRecord(
            provider=ko.KALSHI_PROVIDER,
            signal_type=ko.KALSHI_SIGNAL_TYPE,
            entity_key=ko.KALSHI_LIVENESS_ENTITY_KEY,
            obs_time_ms=None,
            receipt_time_ms=1798507010000,
            dedupe_key=f"{ko.KALSHI_LIVENESS_ENTITY_KEY}:hb:e1:s21:t1798507010000",
            payload={
                "event": "heartbeat",
                "epoch": 1,
                "ws_ms": 1798507000000,
                "sid": 21,
                "seq": 99999,
                "active_cids": [f"0x{i:064x}" for i in range(25)],
            },
            condition_id="",
        )
        assert _row_nbytes(TABLE_MARKERS, {"detail": hb25.to_marker_detail()}) <= 2_200

        # Re-seed T1 and exercise real _ping_loop round-trip pong + pong_timeout teardown.
        await src.handle_frame(
            json.dumps(
                {
                    "type": "orderbook_snapshot",
                    "sid": 21,
                    "seq": 3,
                    "msg": {"market_ticker": "T1", "yes_dollars_fp": [["0.48", "10"]], "no_dollars_fp": [["0.50", "10"]]},
                }
            ),
            ws=ws,
        )

        class _PingWs:
            def __init__(self) -> None:
                self.pings = 0
                self.closed = False
                self.hang_next = False

            async def ping(self) -> asyncio.Future[float]:
                self.pings += 1
                fut: asyncio.Future[float] = asyncio.get_running_loop().create_future()
                if not self.hang_next:
                    self.hang_next = True
                    fut.set_result(0.0)
                return fut

            async def close(self) -> None:
                self.closed = True

        ping_ws = _PingWs()
        src._stopped = False
        src._ws = ping_ws
        src._last_heartbeat_mono = None
        await src._ping_loop(ping_ws)
        assert ping_ws.pings == 2
        assert ping_ws.closed is True
        assert src.status()["heartbeats_emitted"] == 2
        assert src.status()["pong_timeouts"] == 1
        assert emitted[-1].entity_key == ko.KALSHI_LIVENESS_ENTITY_KEY
        assert emitted[-1].payload["event"] == "resync"
        assert emitted[-1].payload["reason"] == "pong_timeout"

    asyncio.run(scenario())
