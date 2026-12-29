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
    def __init__(self, body: bytes, status_code: int = 200) -> None:
        self._body = body
        self.status_code = status_code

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
