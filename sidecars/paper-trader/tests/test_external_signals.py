"""Unit tests for plug-and-play external live signals (`task.1791071353`)."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import pytest

SIDECAR_DIR = Path(__file__).resolve().parents[1]
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

import external_signals as ext
from recorder import MARKER_KINDS, _row_nbytes, TABLE_MARKERS


class _FakeResponse:
    def __init__(self, body: bytes, status_code: int = 200, headers: dict[str, str] | None = None) -> None:
        self._body = body
        self.status_code = status_code
        self.headers = headers or {}

    async def __aenter__(self) -> _FakeResponse:
        return self

    async def __aexit__(self, *args: Any) -> None:
        return None

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"http_{self.status_code}")

    async def aiter_bytes(self):
        yield self._body


class _FakeClient:
    def __init__(self, responder: Any) -> None:
        self._responder = responder
        self.urls: list[str] = []

    async def __aenter__(self) -> _FakeClient:
        return self

    async def __aexit__(self, *args: Any) -> None:
        return None

    def stream(self, method: str, url: str) -> _FakeResponse:
        assert method == "GET"
        self.urls.append(url)
        return self._responder(url)


class _FakeSlate:
    def __init__(self, items: list[dict[str, Any]]) -> None:
        self._items = items

    def held_rewards_metadata(self) -> list[dict[str, Any]]:
        return list(self._items)


class _FakeRecorder:
    def __init__(self) -> None:
        self.markers: list[tuple[str, str, str]] = []

    def marker(
        self,
        kind: str,
        *,
        iid: Any = None,
        token_id: str = "",
        condition_id: str = "",
        epoch: Any = None,
        ts_ns: Any = None,
        **detail: Any,
    ) -> None:
        # Mirror Recorder.marker(): **detail kwargs serialize directly into detail JSON.
        self.markers.append((kind, condition_id, json.dumps(detail, separators=(",", ":"), sort_keys=True)))


def test_external_signal_marker_kind_and_dynamic_bytes() -> None:
    assert "external_signal" in MARKER_KINDS
    detail = "x" * 700
    assert _row_nbytes(TABLE_MARKERS, {"detail": detail}) == 828


def test_extract_awc_icao_validation() -> None:
    assert (
        ext.extract_awc_icao_from_resolution_source(
            "https://aviationweather.gov/api/data/metar?ids=klga&date=2026-12-27T08:00:00Z"
        )
        == "KLGA"
    )
    assert (
        ext.extract_awc_icao_from_resolution_source(
            "https://www.aviationweather.gov/api/data/metar?ids=EGLL&date=2026-12-27T03:00:00Z"
        )
        == "EGLL"
    )
    assert ext.extract_awc_icao_from_resolution_source("http://aviationweather.gov/api/data/metar?ids=KLGA") is None
    assert ext.extract_awc_icao_from_resolution_source("https://evil.example/api/data/metar?ids=KLGA") is None
    assert ext.extract_awc_icao_from_resolution_source("https://aviationweather.gov/other?ids=KLGA") is None
    assert ext.extract_awc_icao_from_resolution_source("https://aviationweather.gov/api/data/metar?ids=BAD") is None


def test_external_signals_env_toggle() -> None:
    assert ext.external_signals_enabled({}) is True
    assert ext.external_signals_enabled({"PAPER_RECORD_EXTERNAL_SIGNALS": "1"}) is True
    for off in ("0", "false", "FALSE", "no", "off"):
        assert ext.external_signals_enabled({"PAPER_RECORD_EXTERNAL_SIGNALS": off}) is False


def test_parse_awc_records_truncates_before_hash_and_detects_speci() -> None:
    long_ob = "KLGA 270551Z 25008KT 10SM CLR 04/M02 A3010 RMK AO2 T00441022 " + ("A" * 600)
    raw = json.dumps(
        [
            {"icaoId": "KLGA", "obsTime": 1798350660, "temp": 4.4, "metarType": "METAR", "rawOb": long_ob},
            {"icaoId": "KLGA", "obsTime": 1798350660, "temp": 5.0, "metarType": "METAR", "rawOb": "SPECI KLGA 270551Z"},
            {"icaoId": "EGLL", "obsTime": 1798350660, "temp": 10.0, "metarType": "METAR", "rawOb": "EGLL"},
            {"icaoId": "KLGA", "obsTime": True, "temp": 4.0, "rawOb": "bad bool"},
        ]
    ).encode("utf-8")
    recs = ext._parse_awc_records(
        raw,
        allowed_icaos={"KLGA"},
        condition_by_icao={"KLGA": "0xabc"},
        receipt_time_ms=1798350800000,
        poll_hours=2,
    )
    assert len(recs) == 2
    assert len(recs[0].payload["raw_ob"]) == ext.AWC_MAX_RAW_OB_CHARS
    assert recs[0].payload["metar_type"] == "METAR"
    assert recs[0].payload["poll_hours"] == 2
    assert recs[0].condition_id == "0xabc"
    assert recs[1].payload["metar_type"] == "SPECI"
    assert recs[0].dedupe_key != recs[1].dedupe_key
    # Identical post-truncation string shares identical dedupe key.
    recs_dup = ext._parse_awc_records(
        json.dumps(
            [{"icaoId": "KLGA", "obsTime": 1798350660, "temp": 4.4, "metarType": "METAR", "rawOb": long_ob[:512] + "ZZZ"}]
        ).encode("utf-8"),
        allowed_icaos={"KLGA"},
        condition_by_icao={"KLGA": "0xabc"},
        receipt_time_ms=1798350900000,
        poll_hours=2,
    )
    assert recs_dup[0].dedupe_key == recs[0].dedupe_key


def test_chunked_cold_fetch_partial_failure_and_warm_key_pruning() -> None:
    icaos = [f"KAA{chr(65 + i)}" for i in range(10)]
    slate = _FakeSlate(
        [
            {
                "condition_id": f"0x{i:064x}",
                "meta": {"resolution_source": f"https://aviationweather.gov/api/data/metar?ids={icao}&date=2026-12-27T08:00:00Z"},
            }
            for i, icao in enumerate(icaos)
        ]
    )
    recorder = _FakeRecorder()
    call_log: list[str] = []
    fail_second_cold_chunk = True

    def responder(url: str) -> _FakeResponse:
        call_log.append(url)
        if "hours=30" in url and f"ids={icaos[8]}" in url and fail_second_cold_chunk:
            return _FakeResponse(b"err", status_code=503)
        obs = [
            {
                "icaoId": code,
                "obsTime": 1798350660,
                "temp": 4.0,
                "metarType": "METAR",
                "rawOb": f"{code} 270551Z 04/00",
            }
            for code in icaos
            if code in url
        ]
        return _FakeResponse(json.dumps(obs).encode("utf-8"), status_code=200)

    src = ext.AwcMetarSignalSource(cold_chunk_size=8, steady_chunk_size=25, wall_ms=lambda: 1798350800000)
    mgr = ext.ExternalSignalManager(
        sources=[src],
        slate=slate,
        recorder=recorder,
        client_factory=lambda: _FakeClient(responder),
        wall_ms=lambda: 1798350800000,
    )

    # Tick 1: first 8 warm cleanly; final 2 fail and stay cold.
    res1 = asyncio.run(mgr.poll_once(src))
    assert res1["cold_keys"] == 10
    assert res1["warmed_keys"] == 8
    assert res1["emitted"] == 8
    assert len(recorder.markers) == 8
    mkind, mcid, mjson = recorder.markers[0]
    assert mkind == "external_signal"
    assert mcid.startswith("0x")
    parsed_marker = json.loads(mjson)
    assert "detail" not in parsed_marker
    assert parsed_marker["v"] == 1
    assert parsed_marker["provider"] == "awc_metar"
    assert parsed_marker["signal_type"] == "metar_obs"
    assert parsed_marker["receipt_time_ms"] == 1798350800000
    assert isinstance(parsed_marker["dedupe_key"], str) and parsed_marker["dedupe_key"]
    assert parsed_marker["payload"]["poll_hours"] == 30
    assert any("hours=30" in u for u in call_log)
    st = mgr.status()["sources"]["awc_metar:metar_obs"]
    assert st["warm_keys"] == 8

    # Tick 2: 8 warm use hours=2; 2 failed keys retry hours=30 and succeed.
    fail_second_cold_chunk = False
    call_log.clear()
    res2 = asyncio.run(mgr.poll_once(src))
    assert res2["cold_keys"] == 2
    assert res2["warmed_keys"] == 10
    assert res2["emitted"] == 2
    assert res2["deduped"] == 8
    assert any("hours=2" in u and icaos[0] in u for u in call_log)
    assert any("hours=30" in u and icaos[8] in u for u in call_log)

    # Empty active slate immediately prunes all warm_keys.
    slate._items = []
    res3 = asyncio.run(mgr.poll_once(src))
    assert res3["active_keys"] == 0
    assert mgr.status()["sources"]["awc_metar:metar_obs"]["warm_keys"] == 0

    # Returning ICAO re-runs hours=30 cold lookback.
    slate._items = [
        {
            "condition_id": "0x" + "1" * 64,
            "meta": {"resolution_source": f"https://aviationweather.gov/api/data/metar?ids={icaos[0]}&date=2026-12-27T08:00:00Z"},
        }
    ]
    call_log.clear()
    res4 = asyncio.run(mgr.poll_once(src))
    assert res4["cold_keys"] == 1
    assert any("hours=30" in u and icaos[0] in u for u in call_log)


def test_feed_pressure_guard_uses_pending_method() -> None:
    class _BusyFeed:
        def __init__(self, q: int) -> None:
            self._q = q

        def pending(self) -> int:
            return self._q

    slate = _FakeSlate(
        [
            {
                "condition_id": "0x" + "2" * 64,
                "meta": {"resolution_source": "https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-27T08:00:00Z"},
            }
        ]
    )
    recorder = _FakeRecorder()
    src = ext.AwcMetarSignalSource()
    mgr = ext.ExternalSignalManager(
        sources=[src],
        slate=slate,
        recorder=recorder,
        feed=_BusyFeed(ext.BACKOFF_PENDING + 1),
        client_factory=lambda: (_ for _ in ()).throw(AssertionError("should not fetch under pressure")),
    )
    res = asyncio.run(mgr.poll_once(src))
    assert res.get("skipped_pressure") is True
    assert mgr.status()["sources"]["awc_metar:metar_obs"]["skipped_pressure"] == 1


def test_stream_source_lifecycle_control_row_backpressure_and_sports_metadata() -> None:
    from types import SimpleNamespace
    import slate as sl

    class _FakeStreamSource:
        name = "kalshi_orderbook"
        signal_type = "orderbook_delta"

        def __init__(self) -> None:
            self.started = False
            self.stopped = False
            self.emit_fn: Any = None
            self.pressure_fn: Any = None

        def start(self, *, slate: Any, emit: Any, is_under_pressure: Any) -> None:
            self.started = True
            self.emit_fn = emit
            self.pressure_fn = is_under_pressure

        async def stop(self) -> None:
            self.stopped = True
            raise RuntimeError("isolated_stop_error")

        def status(self) -> dict[str, Any]:
            return {"enabled": True, "ws_state": "live", "matched_markets": 1}

    clock = {"mono": 10.0}
    row_state = {"events": 100, "bytes": 1000}

    class _LoadedRecorder(_FakeRecorder):
        config = SimpleNamespace(max_row_events=20_000, max_row_bytes=8_000_000)

        def _row_load(self) -> tuple[int, int]:
            return row_state["events"], row_state["bytes"]

    recorder = _LoadedRecorder()
    stream = _FakeStreamSource()
    # Stream-only manager (sources=[]) must still start.
    mgr = ext.ExternalSignalManager(
        sources=[],
        stream_sources=[stream],
        slate=_FakeSlate([]),
        recorder=recorder,
        mono=lambda: clock["mono"],
        wall_ms=lambda: 1798507000000,
    )

    async def scenario() -> None:
        mgr.start()
        assert stream.started is True
        assert stream.pressure_fn() is False

        rec = ext.ExternalSignalRecord(
            provider="kalshi_orderbook",
            signal_type="orderbook_delta",
            entity_key="0x" + "1" * 64,
            obs_time_ms=1798506999000,
            receipt_time_ms=1798507000000,
            dedupe_key="k:1",
            payload={"micro_price": 0.51},
            condition_id="0x" + "1" * 64,
        )
        assert stream.emit_fn(rec) is True
        assert stream.emit_fn(rec) is False  # deduped
        assert len(recorder.markers) == 1

        # Push control-row bytes >= 50% of 8_000_000 -> cached gate triggers after 1.0s interval.
        row_state["bytes"] = 4_000_000
        assert stream.pressure_fn() is False  # cached within 1.0s
        clock["mono"] += 1.1
        assert stream.pressure_fn() is True

        st = mgr.status()["sources"]["kalshi_orderbook:orderbook_delta"]
        assert st["emitted"] == 1
        assert st["deduped"] == 1
        assert st["matched_markets"] == 1

        # stop() isolates stream stop exceptions and blocks late emits.
        await mgr.stop()
        assert stream.stopped is True
        assert stream.emit_fn(rec) is False

    asyncio.run(scenario())

    # Enriched Slate.held_sports_metadata() preserves slim event info and pops on release.
    ev_raw = [
        {
            "conditionId": "0x" + "a" * 64,
            "clobTokenIds": '["101", "102"]',
            "outcomes": '["Giants", "Lions"]',
            "gameStartTime": "2026-12-29 01:15:00+00",
            "sportsMarketType": "moneyline",
            "closed": False,
            "active": True,
            "enableOrderBook": True,
            "volumeNum": 1000.0,
            "slug": "nfl-nyg-det-2026-12-29",
            "question": "Giants vs. Lions",
            "endDate": "2026-12-29T01:15:00Z",
            "events": [{"slug": "nfl-nyg-det-2026-12-29", "seriesSlug": "nfl-2026", "title": "Giants vs. Lions", "bloat": "drop"}],
        }
    ]
    slim, page_len = sl._slim_markets_page(json.dumps(ev_raw).encode(), 1798507000.0, sl.SlateConfig())
    assert page_len == 1
    assert "bloat" not in slim[0]["events"][0]
    cands = sl.candidates_from_events([{"markets": slim}], 1798507000.0, sl.SlateConfig())
    assert len(cands) == 1
    assert cands[0].event_slug == "nfl-nyg-det-2026-12-29"
    assert cands[0].series_slug == "nfl-2026"
    assert cands[0].event_title == "Giants vs. Lions"

    # Real Slate.held_sports_metadata() exposes sports meta (with outcomes fallback) and on_release() pops it.
    slate = sl.Slate(venue=SimpleNamespace(), config=sl.SlateConfig())
    cid = cands[0].condition_id
    slate.sports_markets[cid] = SimpleNamespace(outcomes=("Giants", "Lions"))
    slate._sports_meta[cid] = {
        "slug": cands[0].slug,
        "event_slug": cands[0].event_slug,
        "series_slug": cands[0].series_slug,
        "event_title": cands[0].event_title,
        "question": cands[0].question,
        "sports_market_type": cands[0].kind,
        "game_start_s": cands[0].start_s,
        "end_date": cands[0].end_date,
    }
    held = slate.held_sports_metadata()
    assert len(held) == 1
    assert held[0]["condition_id"] == cid
    assert held[0]["meta"]["outcomes"] == ["Giants", "Lions"]
    assert held[0]["meta"]["series_slug"] == "nfl-2026"
    released = slate.on_release(cid, reason="closed")
    assert released is not None
    assert cid not in slate._sports_meta
    assert slate.held_sports_metadata() == []


def test_awc_union_priority_canonical_dedupe_and_tgftp_outage_round_robin() -> None:
    assert ext.AWC_MAX_ICAOS == 100
    assert ext.DEFAULT_DEDUPE_CAPACITY == 8_192

    # Priority order: held_rewards -> held_weather -> weather_station_metadata.
    class _RichSlate:
        def held_rewards_metadata(self) -> list[dict[str, Any]]:
            return [
                {
                    "condition_id": "0x" + "1" * 64,
                    "meta": {"resolution_source": "https://aviationweather.gov/api/data/metar?ids=KLGA"},
                }
            ]

        def held_weather_metadata(self) -> list[dict[str, Any]]:
            return [
                {
                    "condition_id": "0x" + "2" * 64,
                    "meta": {"resolution_source": "https://aviationweather.gov/api/data/metar?ids=KLGA"},
                },
                {
                    "condition_id": "0x" + "3" * 64,
                    "meta": {"resolution_source": "https://aviationweather.gov/api/data/metar?ids=LTFM"},
                },
            ]

        def weather_station_metadata(self) -> list[dict[str, Any]]:
            return [
                {
                    "condition_id": "0x" + "4" * 64,
                    "meta": {"resolution_source": "https://aviationweather.gov/api/data/metar?ids=FACT"},
                }
            ]

    src = ext.AwcMetarSignalSource(
        max_tgftp_fallback_per_poll=2,
        wall_ms=lambda: 1798574100000,
    )
    keys = src.active_keys(_RichSlate())
    assert keys == ["FACT", "KLGA", "LTFM"]
    assert src._condition_by_icao["KLGA"] == "0x" + "1" * 64
    assert src._condition_by_icao["LTFM"] == "0x" + "3" * 64
    assert src._condition_by_icao["FACT"] == "0x" + "4" * 64

    # Canonical dedupe_key matches between AWC ("METAR KLGA ...") and TGFTP ("KLGA ...").
    ts_s = int(ext.datetime(2026, 12, 29, 19, 51, tzinfo=ext.timezone.utc).timestamp())
    awc_rec = ext._parse_awc_records(
        json.dumps(
            [
                {
                    "icaoId": "KLGA",
                    "obsTime": ts_s,
                    "temp": 7.8,
                    "metarType": "METAR",
                    "rawOb": "METAR KLGA 291951Z 30012KT 08/M01 RMK AO2 T00781006",
                }
            ]
        ).encode("utf-8"),
        allowed_icaos={"KLGA"},
        condition_by_icao={"KLGA": "0x1"},
        receipt_time_ms=ts_s * 1000 + 300_000,
        poll_hours=2,
    )[0]
    tgftp_rec = ext._parse_tgftp_record(
        b"2026/12/29 19:51\nKLGA 291951Z 30012KT 08/M01 RMK AO2 T00781006",
        icao="KLGA",
        condition_id="0x1",
        receipt_time_ms=ts_s * 1000 + 305_000,
    )
    assert tgftp_rec is not None
    assert awc_rec.dedupe_key == tgftp_rec.dedupe_key
    assert awc_rec.payload["source"] == "awc"
    assert awc_rec.payload["latency_ms"] == 300_000
    assert tgftp_rec.payload["source"] == "tgftp"
    assert tgftp_rec.payload["temp_c"] == 7.8
    assert tgftp_rec.payload["latency_ms"] == 305_000

    # Total AWC outage rescued by TGFTP returns records WITHOUT raising or warming cold keys,
    # and round-robin rotates to the 3rd station on the next poll.
    tgftp_hits: list[str] = []

    def outage_responder(url: str) -> _FakeResponse:
        if "aviationweather.gov" in url:
            return _FakeResponse(b"down", status_code=503)
        tgftp_hits.append(url)
        code = url.rsplit("/", 1)[-1].split(".")[0]
        return _FakeResponse(f"2026/12/29 19:51\n{code} 291951Z 10/04 Q1020".encode(), status_code=200)

    mgr = ext.ExternalSignalManager(
        sources=[src],
        slate=_RichSlate(),
        recorder=_FakeRecorder(),
        client_factory=lambda: _FakeClient(outage_responder),
        wall_ms=lambda: ts_s * 1000 + 60_000,
    )
    res1 = asyncio.run(mgr.poll_once(src))
    assert res1["emitted"] == 2
    assert res1["warmed_keys"] == 0
    assert "error" not in res1
    first_pair = {u.rsplit("/", 1)[-1] for u in tgftp_hits}
    assert first_pair == {"FACT.TXT", "KLGA.TXT"}

    tgftp_hits.clear()
    res2 = asyncio.run(mgr.poll_once(src))
    assert res2["warmed_keys"] == 0
    second_pair = {u.rsplit("/", 1)[-1] for u in tgftp_hits}
    assert "LTFM.TXT" in second_pair


class _CryptoSlate:
    def __init__(self, symbols: list[str]) -> None:
        self._symbols = symbols

    def crypto_symbols(self) -> list[str]:
        return list(self._symbols)


def test_binance_spot_source_validation_dedupe_and_control_row_pressure() -> None:
    src, reason = ext.BinanceSpotSignalSource.from_environ({})
    assert src is not None and reason == ""
    assert ext.BinanceSpotSignalSource.from_environ({"PAPER_RECORD_BINANCE_SIGNALS": "off"}) == (
        None,
        "disabled_by_env",
    )
    for bad_url in (
        "http://data-api.binance.vision",
        "https://user:pass@data-api.binance.vision",
        "https://data-api.binance.vision?foo=1",
        "https://data-api.binance.vision#frag",
        "https://[invalid",
        "https://:443",
    ):
        assert ext.BinanceSpotSignalSource.from_environ({"BINANCE_MARKET_DATA_URL": bad_url}) == (
            None,
            "invalid_config",
        )

    bsrc = ext.BinanceSpotSignalSource(wall_ms=lambda: 1798597920000)
    assert bsrc.active_keys(_CryptoSlate([])) == []
    assert bsrc.active_keys(_CryptoSlate(["btcusdt", "DOGEUSDT", "ETHUSDT"])) == ["BTCUSDT", "ETHUSDT"]

    raw_rows = [
        {
            "symbol": "BTCUSDT",
            "bidPrice": "48395.39",
            "askPrice": "48395.40",
            "lastPrice": "48395.39",
            "bidQty": "7.21",
            "askQty": "6.33",
            "highPrice": "49299.99",
            "lowPrice": "47735.60",
            "quoteVolume": "856079027.55",
            "closeTime": 1798597915006,
        },
        # Crossed quote must be rejected.
        {
            "symbol": "ETHUSDT",
            "bidPrice": "1550.00",
            "askPrice": "1549.00",
            "lastPrice": "1549.50",
            "closeTime": 1798597915006,
        },
        # Same closeTime with updated bid must emit a distinct dedupe_key.
        {
            "symbol": "BTCUSDT",
            "bidPrice": "48396.00",
            "askPrice": "48396.01",
            "lastPrice": "48395.39",
            "closeTime": 1798597915006,
        },
    ]
    recs = ext._parse_binance_ticker_records(
        json.dumps(raw_rows).encode(),
        allowed_symbols={"BTCUSDT", "ETHUSDT"},
        receipt_time_ms=1798597920000,
    )
    assert len(recs) == 2
    assert recs[0].entity_key == "BTCUSDT"
    assert recs[0].condition_id == ""
    assert recs[0].obs_time_ms == 1798597915006
    assert recs[0].dedupe_key != recs[1].dedupe_key
    assert _row_nbytes(TABLE_MARKERS, {"detail": recs[0].to_marker_detail()}) <= 600

    # Control-row 50% pressure skips poll_once() pre-fetch and post-fetch without warming/deduping.
    class _PressuredRecorder(_FakeRecorder):
        def __init__(self, row_bytes: int) -> None:
            super().__init__()
            self.config = type("Cfg", (), {"max_row_events": 20_000, "max_row_bytes": 8_000_000})()
            self._row_bytes = row_bytes

        def _row_load(self) -> tuple[int, int]:
            return 100, self._row_bytes

    p_rec = _PressuredRecorder(4_100_000)
    called_urls: list[str] = []

    def responder(url: str) -> _FakeResponse:
        called_urls.append(url)
        return _FakeResponse(json.dumps(raw_rows[:1]).encode(), status_code=200)

    mono_t = [10.0]
    mgr = ext.ExternalSignalManager(
        sources=[bsrc],
        slate=_CryptoSlate(["BTCUSDT"]),
        recorder=p_rec,
        client_factory=lambda: _FakeClient(responder),
        mono=lambda: mono_t[0],
    )
    pre = asyncio.run(mgr.poll_once(bsrc))
    assert pre.get("skipped_pressure") is True and pre["emitted"] == 0 and called_urls == []
    assert mgr.status()["sources"]["binance_spot:spot_ticker"]["skipped_pressure"] == 1

    # Post-fetch pressure spike within 1.0s cache window: force_row_check bypasses cache,
    # fetch happens, emission skipped, key stays cold & undeduped.
    p_rec._row_bytes = 0
    mono_t[0] = 12.0  # advance past pre-check cache before this cycle

    def spike_responder(url: str) -> _FakeResponse:
        called_urls.append(url)
        mono_t[0] = 12.4  # still < 1.0s since pre-fetch check
        p_rec._row_bytes = 4_500_000
        return _FakeResponse(json.dumps(raw_rows[:1]).encode(), status_code=200)

    mgr._client_factory = lambda: _FakeClient(spike_responder)
    post = asyncio.run(mgr.poll_once(bsrc))
    assert post.get("skipped_pressure") is True and post["emitted"] == 0
    assert len(called_urls) == 1
    assert mgr._states["binance_spot:spot_ticker"].warm_keys == set()
    assert len(mgr._states["binance_spot:spot_ticker"].dedupe) == 0


def test_deribit_options_source_single_digit_expiry_otm_strikes_and_isolation() -> None:
    dsrc, reason = ext.DeribitOptionsSignalSource.from_environ({})
    assert dsrc is not None and reason == ""
    assert ext.DeribitOptionsSignalSource.from_environ({"PAPER_RECORD_DERIBIT_SIGNALS": "0"}) == (
        None,
        "disabled_by_env",
    )
    assert ext.DeribitOptionsSignalSource.from_environ({"DERIBIT_API_URL": "http://www.deribit.com"}) == (
        None,
        "invalid_config",
    )
    # Only BTC/ETH map; SOLUSDT ignored.
    assert dsrc.active_keys(_CryptoSlate(["BTCUSDT", "ETHUSDT", "SOLUSDT"])) == ["BTC", "ETH"]

    # 1-digit day parses cleanly; invalid calendar date rejected.
    exp_1jan = ext._parse_deribit_expiry_ms("1JAN27")
    exp_31feb = ext._parse_deribit_expiry_ms("31FEB27")
    exp_0jan = ext._parse_deribit_expiry_ms("0JAN27")
    assert exp_1jan is not None and exp_1jan == int(ext.datetime(2027, 1, 1, 8, 0, tzinfo=ext.timezone.utc).timestamp()) * 1000
    assert exp_31feb is None and exp_0jan is None

    # 07:45Z leaves 30DEC26 (08:00Z) only 15 min out (< 30 min lead -> rejected).
    now_ms = int(ext.datetime(2026, 12, 30, 7, 45, tzinfo=ext.timezone.utc).timestamp()) * 1000
    btc_chain = [
        # Valid 1JAN27 OTM put (< 50000) and call (>= 50000) + ITM counterparts + null bid/ask/oi.
        # Older row carries stale spot (49000.0); freshest creation_timestamp carries 50000.0.
        {"instrument_name": "BTC-1JAN27-48000-P", "underlying_price": 49000.0, "underlying_index": "BTC-1JAN27", "mark_iv": 65.0, "bid_price": None, "ask_price": 0.01, "mark_price": 0.009, "open_interest": None, "creation_timestamp": now_ms - 1000},
        {"instrument_name": "BTC-1JAN27-48000-C", "underlying_price": 49500.0, "underlying_index": "BTC-1JAN27", "mark_iv": 66.0, "bid_price": 0.05, "ask_price": 0.06, "mark_price": 0.055, "open_interest": 10.0, "creation_timestamp": now_ms - 500},
        {"instrument_name": "BTC-1JAN27-50000-C", "underlying_price": 50000.0, "underlying_index": "BTC-1JAN27", "mark_iv": 60.0, "bid_price": 0.02, "ask_price": 0.022, "mark_price": 0.021, "open_interest": 50.0, "creation_timestamp": now_ms - 50},
        # Mismatched currency row must be ignored.
        {"instrument_name": "ETH-1JAN27-50000-C", "underlying_price": 3000.0, "underlying_index": "ETH-1JAN27", "mark_iv": 70.0, "bid_price": 0.01, "ask_price": 0.02, "mark_price": 0.015, "open_interest": 99.0, "creation_timestamp": now_ms},
        # Crossed strike must be rejected.
        {"instrument_name": "BTC-1JAN27-52000-C", "underlying_price": 50000.0, "underlying_index": "BTC-1JAN27", "mark_iv": 62.0, "bid_price": 0.03, "ask_price": 0.02, "mark_price": 0.025, "open_interest": 5.0, "creation_timestamp": now_ms - 100},
        # Invalid date + too-soon expiry rejected.
        {"instrument_name": "BTC-31FEB27-50000-C", "underlying_price": 50000.0, "mark_iv": 60.0, "creation_timestamp": now_ms},
        {"instrument_name": "BTC-30DEC26-50000-C", "underlying_price": 50000.0, "mark_iv": 60.0, "creation_timestamp": now_ms},
        # Add 3 more valid future expiries to prove max_expiries=3 cap.
        {"instrument_name": "BTC-2JAN27-50000-C", "underlying_price": 50000.0, "mark_iv": 61.0, "bid_price": 0.02, "ask_price": 0.03, "mark_price": 0.025, "open_interest": 1.0, "creation_timestamp": now_ms - 300},
        {"instrument_name": "BTC-8JAN27-50000-C", "underlying_price": 50000.0, "mark_iv": 62.0, "bid_price": 0.03, "ask_price": 0.04, "mark_price": 0.035, "open_interest": 2.0, "creation_timestamp": now_ms - 300},
        {"instrument_name": "BTC-15JAN27-50000-C", "underlying_price": 50000.0, "mark_iv": 63.0, "bid_price": 0.04, "ask_price": 0.05, "mark_price": 0.045, "open_interest": 3.0, "creation_timestamp": now_ms - 300},
    ]
    # Add 28 extra strikes on 1JAN27 to confirm max_strikes=25 cap.
    for i in range(28):
        k = 40000 + i * 1000
        if k == 52000:
            continue
        btc_chain.append(
            {"instrument_name": f"BTC-1JAN27-{k}-C", "underlying_price": 50000.0, "mark_iv": 64.0, "bid_price": 0.01, "ask_price": 0.02, "mark_price": 0.015, "open_interest": 1.0, "creation_timestamp": now_ms - 400}
        )

    recs = ext._parse_deribit_option_surface_records(
        json.dumps({"result": btc_chain}).encode(),
        currency="BTC",
        receipt_time_ms=now_ms,
    )
    assert [r.entity_key for r in recs] == ["BTC:1JAN27", "BTC:2JAN27", "BTC:8JAN27"]
    r0 = recs[0]
    assert r0.condition_id == ""
    assert r0.payload["underlying_price"] == 50000.0
    assert r0.payload["expiry"] == "1JAN27"
    assert r0.payload["expiry_ms"] == exp_1jan
    assert len(r0.payload["strikes"]) == 25
    strikes_list = [row[0] for row in r0.payload["strikes"]]
    assert strikes_list == sorted(strikes_list)
    assert 52000.0 not in strikes_list  # crossed rejected
    row_48k = next(row for row in r0.payload["strikes"] if row[0] == 48000.0)
    assert row_48k[1] == "P" and row_48k[3] is None and row_48k[6] is None
    assert _row_nbytes(TABLE_MARKERS, {"detail": r0.to_marker_detail()}) <= 2500

    # Per-currency error isolation: ETH 503 does not drop BTC.
    def iso_responder(url: str) -> _FakeResponse:
        if "currency=ETH" in url:
            return _FakeResponse(b"err", status_code=503)
        return _FakeResponse(json.dumps({"result": btc_chain[:3]}).encode(), status_code=200)

    dsrc2 = ext.DeribitOptionsSignalSource(wall_ms=lambda: now_ms)

    async def run_iso() -> tuple[list[ext.ExternalSignalRecord], set[str]]:
        async with _FakeClient(iso_responder) as client:
            return await dsrc2.fetch(["BTC", "ETH"], client, cold_keys=set(), max_bytes=2 * 1024 * 1024)

    iso_recs, iso_ok = asyncio.run(run_iso())
    assert len(iso_recs) == 1 and iso_ok == {"BTC"}
    # Also verify DeribitOptionsSignalSource clamps max_bytes to self.max_response_bytes.
    dsrc_small = ext.DeribitOptionsSignalSource(max_response_bytes=1024, wall_ms=lambda: now_ms)
    big_body = json.dumps({"result": btc_chain}).encode()
    assert len(big_body) > 1024

    async def run_clamp() -> tuple[list[ext.ExternalSignalRecord], set[str]]:
        async with _FakeClient(lambda _url: _FakeResponse(big_body, status_code=200)) as client:
            return await dsrc_small.fetch(["BTC"], client, cold_keys=set(), max_bytes=10 * 1024 * 1024)

    try:
        asyncio.run(run_clamp())
        raise AssertionError("expected oversized Deribit payload failure")
    except RuntimeError as exc:
        assert "deribit_options_all_failed" in str(exc)


def test_kalshi_parity_quotes_env_urls_and_series_constants() -> None:
    assert ext.kalshi_quotes_enabled({}) is True
    assert ext.kalshi_quotes_enabled({"PAPER_RECORD_KALSHI_QUOTES": "1"}) is True
    for off in ("0", "false", "FALSE", "no", "off"):
        assert ext.kalshi_quotes_enabled({"PAPER_RECORD_KALSHI_QUOTES": off}) is False
        assert ext.KalshiParityQuotesSignalSource.from_environ({"PAPER_RECORD_KALSHI_QUOTES": off}) == (
            None,
            "disabled_by_env",
        )
    assert ext.kalshi_quotes_enabled({"PAPER_RECORD_EXTERNAL_SIGNALS": "off"}) is False
    assert ext.KalshiParityQuotesSignalSource.from_environ({"PAPER_RECORD_EXTERNAL_SIGNALS": "off"}) == (
        None,
        "disabled_by_env",
    )

    src, reason = ext.KalshiParityQuotesSignalSource.from_environ({})
    assert src is not None and reason == ""
    assert src.name == "kalshi_rest_quotes"
    assert src.signal_type == "parity_quote"
    assert src.poll_seconds == 30.0
    assert src.macro_batch_size == 4
    assert src.weather_batch_size == 3
    assert src.request_spacing_s == 0.90
    assert src.per_request_timeout_s == 5.0
    assert src.batch_deadline_s == 12.0
    assert src.max_response_bytes == ext.DEFAULT_MAX_RESPONSE_BYTES

    for bad_url in (
        "http://api.elections.kalshi.com/trade-api/v2",
        "https://api.elections.kalshi.com/trade-api/v2?status=open",
        "https://api.elections.kalshi.com/trade-api/v2#frag",
        "https://user:pass@api.elections.kalshi.com/trade-api/v2",
        "https://:443",
    ):
        assert ext.KalshiParityQuotesSignalSource.from_environ({"KALSHI_REST_URL": bad_url}) == (
            None,
            "invalid_config",
        )
    ok_src, ok_reason = ext.KalshiParityQuotesSignalSource.from_environ(
        {"KALSHI_REST_URL": "https://api.elections.kalshi.com/trade-api/v2/"}
    )
    assert ok_src is not None and ok_reason == ""
    assert ok_src.base_url == "https://api.elections.kalshi.com/trade-api/v2"

    assert len(ext.KALSHI_MACRO_SERIES) == 7
    assert ext.KALSHI_MACRO_SERIES == (
        "KXCPI",
        "KXCPICORE",
        "KXCPICOREYOY",
        "KXCPIYOY",
        "KXPAYROLLS",
        "KXPCECORE",
        "KXU3",
    )
    assert len(ext.KALSHI_WEATHER_SERIES) == 30
    all_series = ext.KALSHI_MACRO_SERIES + ext.KALSHI_WEATHER_SERIES
    assert len(set(all_series)) == 37
    assert src.active_keys(None) == list(all_series)


def test_kalshi_parity_quotes_parsing_dedupe_and_marker_size() -> None:
    t0 = 1798597800000  # exact 5-min boundary (divisible by 300_000)
    raw = json.dumps(
        {
            "cursor": "",
            "markets": [
                {
                    "ticker": "KXCPI-27JAN-T0.3",
                    "event_ticker": "KXCPI-27JAN",
                    "status": "active",
                    "yes_bid_dollars": "0.42",
                    "yes_ask_dollars": "0.4400",
                    "no_bid_dollars": "0.56",
                    "no_ask_dollars": "0.58",
                    "last_price_dollars": "0.43",
                    "volume_24h_fp": "123.5",
                    "open_interest_fp": "456.0",
                    "close_time": "2027-01-13T13:30:00Z",
                },
                # One-sided open market (ask=0.0 allowed; never /100).
                {
                    "ticker": "KXHIGHMIA-27JAN02-B80",
                    "event_ticker": "KXHIGHMIA-27JAN02",
                    "status": "OPEN",
                    "yes_bid_dollars": "0.05",
                    "yes_ask_dollars": "0.00",
                    "no_bid_dollars": "0.00",
                    "no_ask_dollars": "0.95",
                },
                # Closed status rejected.
                {
                    "ticker": "KXCPI-26DEC-T0.2",
                    "status": "closed",
                    "yes_bid_dollars": "0.99",
                    "yes_ask_dollars": "1.00",
                },
                # All-zero / missing prices rejected.
                {
                    "ticker": "KXCPI-27JAN-T9.9",
                    "status": "active",
                    "yes_bid_dollars": "0.0",
                    "yes_ask_dollars": "0",
                    "no_bid_dollars": None,
                    "no_ask_dollars": "",
                    "last_price_dollars": "0.00",
                },
                # Crossed YES BBO rejected.
                {
                    "ticker": "KXCPI-27JAN-CROSSY",
                    "status": "active",
                    "yes_bid_dollars": "0.60",
                    "yes_ask_dollars": "0.55",
                },
                # Crossed NO BBO rejected.
                {
                    "ticker": "KXCPI-27JAN-CROSSN",
                    "status": "active",
                    "yes_bid_dollars": "0.40",
                    "yes_ask_dollars": "0.45",
                    "no_bid_dollars": "0.61",
                    "no_ask_dollars": "0.59",
                },
                # Cent-scaled (> 1.0) values rejected rather than divided by 100.
                {
                    "ticker": "KXCPI-27JAN-CENTS",
                    "status": "active",
                    "yes_bid_dollars": "42",
                    "yes_ask_dollars": "44",
                },
            ],
        }
    ).encode("utf-8")

    recs, truncated = ext._parse_kalshi_markets_records(raw, series="KXCPI", receipt_time_ms=t0)
    assert truncated is False
    assert [r.entity_key for r in recs] == ["KXCPI-27JAN-T0.3", "KXHIGHMIA-27JAN02-B80"]
    r0, r1 = recs
    assert r0.obs_time_ms is None
    assert r0.condition_id == ""
    assert r0.payload == {
        "s": "KXCPI",
        "ev": "KXCPI-27JAN",
        "tk": "KXCPI-27JAN-T0.3",
        "yb": 0.42,
        "ya": 0.44,
        "nb": 0.56,
        "na": 0.58,
        "lp": 0.43,
        "v24": 123.5,
        "oi": 456.0,
        "ct": "2027-01-13T13:30:00Z",
    }
    assert r1.payload["lp"] is None and r1.payload["v24"] is None and r1.payload["oi"] is None and r1.payload["ct"] is None
    assert len(r0.to_marker_detail()) + 128 <= 600
    assert _row_nbytes(TABLE_MARKERS, {"detail": r0.to_marker_detail()}) <= 600

    # Normalized float formatting + trade-only lp change dedupes inside same 5m hb_bucket.
    raw_same_bucket = json.dumps(
        {
            "markets": [
                {
                    "ticker": "KXCPI-27JAN-T0.3",
                    "event_ticker": "KXCPI-27JAN",
                    "status": "active",
                    "yes_bid_dollars": 0.42,
                    "yes_ask_dollars": 0.44,
                    "no_bid_dollars": 0.5600,
                    "no_ask_dollars": 0.5800,
                    "last_price_dollars": 0.44,
                }
            ]
        }
    ).encode("utf-8")
    same_recs, _ = ext._parse_kalshi_markets_records(raw_same_bucket, series="KXCPI", receipt_time_ms=t0 + 60_000)
    assert same_recs[0].dedupe_key == r0.dedupe_key
    next_recs, _ = ext._parse_kalshi_markets_records(raw_same_bucket, series="KXCPI", receipt_time_ms=t0 + 300_000)
    assert next_recs[0].dedupe_key != r0.dedupe_key


def test_kalshi_parity_quotes_rotation_deadline_truncation_and_manager() -> None:
    from urllib.parse import parse_qs, urlparse

    def _series_from_url(url: str) -> str:
        return parse_qs(urlparse(url).query)["series_ticker"][0]

    def _ok_body(series: str, *, cursor: str = "") -> bytes:
        return json.dumps(
            {
                "cursor": cursor,
                "markets": [
                    {
                        "ticker": f"{series}-T1",
                        "event_ticker": series,
                        "status": "active",
                        "yes_bid_dollars": "0.40",
                        "yes_ask_dollars": "0.42",
                        "no_bid_dollars": "0.58",
                        "no_ask_dollars": "0.60",
                    }
                ],
            }
        ).encode("utf-8")

    # 10 ticks sweep all 7 macro series in 2 ticks and all 30 weather series in 10 ticks.
    seen_calls: list[list[str]] = []
    macro_seen: set[str] = set()
    weather_seen: set[str] = set()
    mono_t = [100.0]
    src = ext.KalshiParityQuotesSignalSource(
        request_spacing_s=0.0,
        wall_ms=lambda: 1798597800000,
        mono=lambda: mono_t[0],
    )
    all_keys = src.active_keys(None)

    async def run_rotation() -> None:
        for tick in range(10):
            batch: list[str] = []

            def responder(url: str) -> _FakeResponse:
                s = _series_from_url(url)
                batch.append(s)
                cur = "next_page" if tick == 0 and s == "KXCPI" else ""
                return _FakeResponse(_ok_body(s, cursor=cur), status_code=200)

            async with _FakeClient(responder) as client:
                recs, ok = await src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)
            assert len(recs) == 7 and len(ok) == 7
            seen_calls.append(batch)
            macro_seen.update(s for s in batch if s in ext.KALSHI_MACRO_SERIES)
            weather_seen.update(s for s in batch if s in ext.KALSHI_WEATHER_SERIES)
            if tick == 1:
                assert macro_seen == set(ext.KALSHI_MACRO_SERIES)

    asyncio.run(run_rotation())
    assert weather_seen == set(ext.KALSHI_WEATHER_SERIES)
    assert src.truncated_series_count == 1
    assert seen_calls[0][:4] == list(ext.KALSHI_MACRO_SERIES[:4])
    assert seen_calls[0][4:] == list(ext.KALSHI_WEATHER_SERIES[:3])
    assert seen_calls[1][4:] == list(ext.KALSHI_WEATHER_SERIES[3:6])

    # Deadline abort before spacing sleep keeps unattempted series at cursor front.
    dl_mono = [0.0]
    dl_src = ext.KalshiParityQuotesSignalSource(
        request_spacing_s=0.90,
        batch_deadline_s=1.50,
        wall_ms=lambda: 1798597800000,
        mono=lambda: dl_mono[0],
    )
    dl_calls: list[str] = []

    def dl_responder(url: str) -> _FakeResponse:
        s = _series_from_url(url)
        dl_calls.append(s)
        # First request consumes 0.8s, leaving 0.7s <= request_spacing_s (0.90s).
        dl_mono[0] += 0.80
        return _FakeResponse(_ok_body(s), status_code=200)

    async def run_deadline() -> None:
        async with _FakeClient(dl_responder) as client:
            recs, ok = await dl_src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)
            assert len(recs) == 1 and ok == {"KXCPI"}
        assert dl_calls == ["KXCPI"]
        assert dl_src._macro_cursor == 1
        assert dl_src._weather_cursor == 0

    asyncio.run(run_deadline())

    # ExternalSignalManager integration: emits markers, warms succeeded_series, enforces byte cap.
    mgr_src = ext.KalshiParityQuotesSignalSource(
        request_spacing_s=0.0,
        wall_ms=lambda: 1798597800000,
        mono=lambda: 50.0,
    )
    rec_store = _FakeRecorder()
    mgr = ext.ExternalSignalManager(
        sources=[mgr_src],
        slate=_FakeSlate([]),
        recorder=rec_store,
        client_factory=lambda: _FakeClient(lambda url: _FakeResponse(_ok_body(_series_from_url(url)), 200)),
        wall_ms=lambda: 1798597800000,
        mono=lambda: 50.0,
    )
    res = asyncio.run(mgr.poll_once(mgr_src))
    assert res["active_keys"] == 37
    assert res["warmed_keys"] == 7
    assert res["emitted"] == 7
    assert len(rec_store.markers) == 7
    mkind, mcid, mjson = rec_store.markers[0]
    assert mkind == "external_signal" and mcid == ""
    parsed = json.loads(mjson)
    assert parsed["provider"] == "kalshi_rest_quotes" and parsed["signal_type"] == "parity_quote"
    assert len(mjson) + 128 <= 600
    assert mgr.status()["sources"]["kalshi_rest_quotes:parity_quote"]["warm_keys"] == 7


def test_kalshi_parity_quotes_429_cooldown_errors_and_timeout() -> None:
    from urllib.parse import parse_qs, urlparse

    def _series_from_url(url: str) -> str:
        return parse_qs(urlparse(url).query)["series_ticker"][0]

    def _ok_body(series: str) -> bytes:
        return json.dumps(
            {
                "markets": [
                    {
                        "ticker": f"{series}-T1",
                        "status": "open",
                        "yes_bid_dollars": "0.50",
                        "yes_ask_dollars": "0.52",
                    }
                ]
            }
        ).encode("utf-8")

    # 429 breaks immediately, clamps Retry-After [10, 600] (default 60), advances past attempted only.
    assert ext._parse_numeric_retry_after_s(None) == 60.0
    assert ext._parse_numeric_retry_after_s({"Retry-After": "2"}) == 10.0
    assert ext._parse_numeric_retry_after_s({"retry-after": "9999"}) == 600.0
    assert ext._parse_numeric_retry_after_s({"Retry-After": "45"}) == 45.0

    clock = [100.0]
    rl_src = ext.KalshiParityQuotesSignalSource(
        request_spacing_s=0.0,
        wall_ms=lambda: 1798597800000,
        mono=lambda: clock[0],
    )
    all_keys = rl_src.active_keys(None)
    rl_calls: list[str] = []

    def rl_responder(url: str) -> _FakeResponse:
        s = _series_from_url(url)
        rl_calls.append(s)
        if s == "KXCPICORE":
            return _FakeResponse(b"limited", status_code=429, headers={"Retry-After": "45"})
        return _FakeResponse(_ok_body(s), status_code=200)

    async def run_429() -> None:
        async with _FakeClient(rl_responder) as client:
            recs, ok = await rl_src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)
        assert len(recs) == 1 and ok == {"KXCPI"}
        assert rl_calls == ["KXCPI", "KXCPICORE"]
        assert rl_src._macro_cursor == 2
        assert rl_src._weather_cursor == 0
        assert rl_src._cooldown_until_mono == 145.0

        # Active cooldown returns ([], set()) with zero HTTP calls and without raising.
        rl_calls.clear()
        clock[0] = 120.0
        async with _FakeClient(rl_responder) as client:
            c_recs, c_ok = await rl_src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)
        assert c_recs == [] and c_ok == set() and rl_calls == []

        # After cooldown expires, skipped series (KXCPICOREYOY) is attempted first.
        clock[0] = 146.0
        async with _FakeClient(lambda url: (rl_calls.append(_series_from_url(url)) or _FakeResponse(_ok_body(_series_from_url(url)), 200))) as client:
            a_recs, a_ok = await rl_src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)
        assert len(a_recs) == 7 and len(a_ok) == 7
        assert rl_calls[0] == "KXCPICOREYOY"

    asyncio.run(run_429())

    # 429 on very first series returns ([], set()) without raising RuntimeError.
    rl0_src = ext.KalshiParityQuotesSignalSource(request_spacing_s=0.0, mono=lambda: 10.0)

    async def run_429_first() -> None:
        async with _FakeClient(lambda _u: _FakeResponse(b"limited", status_code=429)) as client:
            recs, ok = await rl0_src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)
        assert recs == [] and ok == set()
        assert rl0_src._cooldown_until_mono == 70.0

    asyncio.run(run_429_first())

    # Non-429 total failure raises RuntimeError; partial failure returns (records, succeeded).
    err_src = ext.KalshiParityQuotesSignalSource(request_spacing_s=0.0, mono=lambda: 10.0)

    async def run_all_fail() -> None:
        async with _FakeClient(lambda _u: _FakeResponse(b"boom", status_code=503)) as client:
            await err_src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)

    with pytest.raises(RuntimeError, match="kalshi_quotes_failed:"):
        asyncio.run(run_all_fail())
    # Cursor still advances past broken batch so rotation never wedges.
    assert err_src._macro_cursor == 4 and err_src._weather_cursor == 3

    part_src = ext.KalshiParityQuotesSignalSource(request_spacing_s=0.0, mono=lambda: 10.0)

    async def run_partial() -> None:
        def part_resp(url: str) -> _FakeResponse:
            s = _series_from_url(url)
            if s == "KXCPI":
                return _FakeResponse(b"err", status_code=500)
            return _FakeResponse(_ok_body(s), status_code=200)

        async with _FakeClient(part_resp) as client:
            return await part_src.fetch(all_keys, client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)

    p_recs, p_ok = asyncio.run(run_partial())
    assert len(p_recs) == 6 and "KXCPI" not in p_ok and "KXCPICORE" in p_ok

    # Per-request timeout aborts hung series within per_request_timeout_s.
    class _SlowResponse(_FakeResponse):
        async def __aenter__(self) -> _SlowResponse:
            await asyncio.sleep(2.0)
            return self

    t_src = ext.KalshiParityQuotesSignalSource(
        request_spacing_s=0.0,
        per_request_timeout_s=0.08,
        batch_deadline_s=5.0,
        mono=ext.time.monotonic,
    )

    async def run_timeout() -> None:
        start = ext.time.monotonic()
        with pytest.raises(RuntimeError, match="kalshi_quotes_failed:1"):
            async with _FakeClient(lambda _u: _SlowResponse(b"{}")) as client:
                await t_src.fetch(["KXCPI"], client, cold_keys=set(), max_bytes=ext.DEFAULT_MAX_RESPONSE_BYTES)
        elapsed = ext.time.monotonic() - start
        assert elapsed < 0.8

    asyncio.run(run_timeout())
