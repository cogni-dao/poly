"""Plug-and-play external live-signal recorder for `sidecars/paper-trader`.

Polls registered `ExternalSignalSource` providers (weather METAR today; sports
play-by-play, macro, crypto tomorrow) and appends deduplicated observations as
`kind="external_signal"` rows in the existing `feed_markers` Parquet table
(zero new Parquet tables, dynamic UTF-8 size charging via `_row_nbytes`).

All calls to `recorder.marker(...)` happen on the event-loop thread, matching
`Recorder`'s single-thread invariant. Pure Python: imports without
NautilusTrader so unit tests run directly.
"""

from __future__ import annotations

import asyncio
import gc
import hashlib
import json
import logging
import math
import re
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Optional, Protocol
from urllib.parse import parse_qs, urlencode, urlparse

from recorder import release_glibc_memory
from slate import BACKOFF_PENDING, _read_bounded_bytes

log = logging.getLogger("poly-paper-sidecar")

EVENT_EXTERNAL_SIGNAL_POLLED = "adapter.paper_sidecar.external_signal_polled"
EVENT_EXTERNAL_SIGNAL_FAILED = "adapter.paper_sidecar.external_signal_failed"
EVENT_EXTERNAL_SIGNAL_DISABLED = "adapter.paper_sidecar.external_signal_disabled"

DEFAULT_CONTROL_ROW_PRESSURE_RATIO = 0.5
DEFAULT_CONTROL_ROW_CHECK_INTERVAL_S = 1.0

EXTERNAL_SIGNAL_SCHEMA_VERSION = 1
DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
DEFAULT_REQUEST_TIMEOUT_S = 15.0
DEFAULT_MAX_BACKOFF_S = 600.0
DEFAULT_DEDUPE_CAPACITY = 8_192

AWC_BASE_URL = "https://aviationweather.gov/api/data/metar"
AWC_HOSTS = ("aviationweather.gov", "www.aviationweather.gov")
AWC_POLL_SECONDS = 60.0
AWC_MAX_ICAOS = 100
AWC_COLD_CHUNK_SIZE = 8
AWC_STEADY_CHUNK_SIZE = 25
AWC_COLD_HOURS = 30
AWC_STEADY_HOURS = 2
AWC_MAX_RAW_OB_CHARS = 512

DEFAULT_TGFTP_BASE_URL = "https://tgftp.nws.noaa.gov/data/observations/metar/stations"
DEFAULT_TGFTP_TIMEOUT_S = 8.0
DEFAULT_TGFTP_CONCURRENCY = 4
DEFAULT_TGFTP_MAX_BYTES = 16_384
DEFAULT_TGFTP_MAX_FALLBACK_PER_POLL = 16

DEFAULT_BINANCE_BASE_URL = "https://data-api.binance.vision"
BINANCE_POLL_SECONDS = 15.0
BINANCE_MAX_SYMBOLS = 8
BINANCE_MAX_RESPONSE_BYTES = 262_144
BINANCE_SUPPORTED_SYMBOLS = frozenset({"BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"})

DEFAULT_DERIBIT_BASE_URL = "https://www.deribit.com"
DERIBIT_POLL_SECONDS = 60.0
DERIBIT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
DERIBIT_MAX_EXPIRIES = 3
DERIBIT_MAX_STRIKES_PER_EXPIRY = 25
DERIBIT_MIN_EXPIRY_LEAD_MS = 30 * 60_000
DERIBIT_SYMBOL_TO_CURRENCY = {"BTCUSDT": "BTC", "ETHUSDT": "ETH"}
_DERIBIT_EXPIRY_RE = re.compile(r"^(\d{1,2})([A-Z]{3})(\d{2})$")
_DERIBIT_MONTHS = {
    "JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}

DEFAULT_KALSHI_QUOTES_BASE_URL = "https://api.elections.kalshi.com/trade-api/v2"
KALSHI_QUOTES_POLL_SECONDS = 30.0
KALSHI_QUOTES_MACRO_BATCH_SIZE = 4
KALSHI_QUOTES_WEATHER_BATCH_SIZE = 3
KALSHI_QUOTES_REQUEST_SPACING_S = 0.90
KALSHI_QUOTES_PER_REQUEST_TIMEOUT_S = 5.0
KALSHI_QUOTES_BATCH_DEADLINE_S = 12.0
KALSHI_QUOTES_LIMIT = 200
KALSHI_QUOTES_HEARTBEAT_MS = 300_000
KALSHI_QUOTES_DEFAULT_RETRY_AFTER_S = 60.0
KALSHI_QUOTES_MIN_RETRY_AFTER_S = 10.0
KALSHI_QUOTES_MAX_RETRY_AFTER_S = 600.0
# Copied verbatim from app/src/features/algorithms/macro-parity/planner/plan.ts (MACRO_PARITY_ALLOWED_SERIES).
KALSHI_MACRO_SERIES = (
    "KXCPI",
    "KXCPICORE",
    "KXCPICOREYOY",
    "KXCPIYOY",
    "KXPAYROLLS",
    "KXPCECORE",
    "KXU3",
)
# Copied verbatim from app/src/adapters/server/market-data/kalshi-weather-feed.ts (KALSHI_US_WEATHER_SERIES_MAP).
KALSHI_WEATHER_SERIES = (
    "KXHIGHMIA", "KXLOWTMIA",
    "KXHIGHLAX", "KXLOWTLAX",
    "KXHIGHPHIL", "KXLOWTPHIL",
    "KXHIGHTDC", "KXLOWTDC",
    "KXHIGHDEN", "KXLOWTDEN",
    "KXHIGHAUS", "KXLOWTAUS",
    "KXHIGHTATL", "KXLOWTATL",
    "KXHIGHTBOS", "KXLOWTBOS",
    "KXHIGHTDAL", "KXLOWTDAL",
    "KXHIGHTHOU", "KXLOWTHOU",
    "KXHIGHTLV", "KXLOWTLV",
    "KXHIGHTSEA", "KXLOWTSEA",
    "KXHIGHTSFO", "KXLOWTSFO",
    "KXHIGHTPHX", "KXLOWTPHX",
    "KXHIGHTMIN", "KXLOWTMIN",
)

_ICAO_RE = re.compile(r"^[A-Z]{4}$")
_DISABLED_VALUES = frozenset({"0", "false", "no", "off"})
_METAR_PREFIX_RE = re.compile(r"^(?:METAR|SPECI)\s+", re.IGNORECASE)
_TGFTP_TS_RE = re.compile(r"^(\d{4})/(\d{2})/(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$")
_TGFTP_ICAO_RE = re.compile(r"^(?:(?:METAR|SPECI)\s+)?([A-Z0-9]{4})\b", re.IGNORECASE)
_RMK_SPLIT_RE = re.compile(r"\bRMK\b", re.IGNORECASE)
_HOURLY_T_GROUP_RE = re.compile(r"\bT([01])(\d{3})\d{4}\b")
_BODY_TEMP_GROUP_RE = re.compile(r"(?:^|\s)(M?\d{2})/(?:M?\d{2}|//)(?=\s|$)")


def external_signals_enabled(environ: Mapping[str, str]) -> bool:
    """Enabled by default when the slate & recorder are active;
    `PAPER_RECORD_EXTERNAL_SIGNALS=0|false|no|off` disables."""
    raw = (environ.get("PAPER_RECORD_EXTERNAL_SIGNALS") or "").strip().lower()
    return raw not in _DISABLED_VALUES


def binance_signals_enabled(environ: Mapping[str, str]) -> bool:
    raw = (environ.get("PAPER_RECORD_BINANCE_SIGNALS") or "").strip().lower()
    return raw not in _DISABLED_VALUES


def deribit_signals_enabled(environ: Mapping[str, str]) -> bool:
    raw = (environ.get("PAPER_RECORD_DERIBIT_SIGNALS") or "").strip().lower()
    return raw not in _DISABLED_VALUES


def kalshi_quotes_enabled(environ: Mapping[str, str]) -> bool:
    if not external_signals_enabled(environ):
        return False
    raw = (environ.get("PAPER_RECORD_KALSHI_QUOTES") or "").strip().lower()
    return raw not in _DISABLED_VALUES


def _valid_https_url(url: str) -> bool:
    if not isinstance(url, str):
        return False
    raw = url.strip()
    if not raw:
        return False
    try:
        parsed = urlparse(raw)
    except ValueError:
        return False
    return (
        parsed.scheme == "https"
        and bool(parsed.hostname)
        and parsed.username is None
        and parsed.password is None
        and not parsed.query
        and not parsed.fragment
    )


def _strict_pos_int(raw: Any) -> Optional[int]:
    if type(raw) is int and raw > 0:
        return raw
    return None


def _parse_finite_num(raw: Any) -> Optional[float]:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        return val if math.isfinite(val) else None
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return None
        try:
            val = float(stripped)
        except ValueError:
            return None
        return val if math.isfinite(val) else None
    return None


@dataclass(frozen=True)
class ExternalSignalRecord:
    provider: str
    signal_type: str
    entity_key: str
    obs_time_ms: Optional[int]
    receipt_time_ms: int
    dedupe_key: str
    payload: dict[str, Any]
    condition_id: str = ""

    def to_marker_fields(self) -> dict[str, Any]:
        return {
            "v": EXTERNAL_SIGNAL_SCHEMA_VERSION,
            "provider": self.provider,
            "signal_type": self.signal_type,
            "entity_key": self.entity_key,
            "obs_time_ms": self.obs_time_ms,
            "receipt_time_ms": self.receipt_time_ms,
            "dedupe_key": self.dedupe_key,
            "payload": self.payload,
        }

    def to_marker_detail(self) -> str:
        return json.dumps(self.to_marker_fields(), separators=(",", ":"), sort_keys=True)


class ExternalSignalSource(Protocol):
    name: str
    signal_type: str
    poll_seconds: float

    def active_keys(self, slate: Any) -> list[str]: ...

    async def fetch(
        self,
        keys: list[str],
        client: Any,
        *,
        cold_keys: set[str],
        max_bytes: int,
    ) -> tuple[list[ExternalSignalRecord], set[str]]: ...


class StreamingExternalSignalSource(Protocol):
    name: str
    signal_type: str

    def start(
        self,
        *,
        slate: Any,
        emit: Callable[[ExternalSignalRecord], bool],
        is_under_pressure: Callable[[], bool],
    ) -> None: ...

    async def stop(self) -> None: ...

    def status(self) -> dict[str, Any]: ...


def extract_awc_icao_from_resolution_source(resolution_source: Any) -> Optional[str]:
    """Validate `https://(www.)aviationweather.gov/api/data/metar?ids=<ICAO>`."""
    if not isinstance(resolution_source, str):
        return None
    raw = resolution_source.strip()
    if not raw:
        return None
    try:
        parsed = urlparse(raw)
    except ValueError:
        return None
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in AWC_HOSTS or parsed.path != "/api/data/metar":
        return None
    ids = parse_qs(parsed.query).get("ids")
    if not ids:
        return None
    icao = ids[0].strip().upper()
    return icao if _ICAO_RE.match(icao) else None


def _chunked(items: list[str], size: int) -> list[list[str]]:
    step = max(1, size)
    return [items[i : i + step] for i in range(0, len(items), step)]


def _normalize_metar_type(raw_type: Any, raw_ob: str) -> str:
    if isinstance(raw_type, str) and raw_type.strip().upper() == "SPECI":
        return "SPECI"
    if raw_ob.lstrip().upper().startswith("SPECI"):
        return "SPECI"
    return "METAR"


def _finite_float_or_none(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    f = float(value)
    return f if math.isfinite(f) else None


def _canonical_raw_ob_for_hash(raw_ob_full: str) -> str:
    """Strip leading `METAR`/`SPECI` and collapse whitespace BEFORE slicing so
    AWC and TGFTP emit identical `dedupe_key` values for the same observation."""
    stripped = _METAR_PREFIX_RE.sub("", raw_ob_full.strip())
    return " ".join(stripped.split())[:AWC_MAX_RAW_OB_CHARS]


def _parse_metar_temp_c(raw_ob: str) -> Optional[float]:
    if not raw_ob:
        return None
    rmk_match = _RMK_SPLIT_RE.search(raw_ob)
    body = raw_ob[: rmk_match.start()] if rmk_match else raw_ob
    rmk = raw_ob[rmk_match.start() :] if rmk_match else ""
    if rmk:
        t_match = _HOURLY_T_GROUP_RE.search(rmk)
        if t_match:
            sign = -1.0 if t_match.group(1) == "1" else 1.0
            val = sign * (int(t_match.group(2)) / 10.0)
            return 0.0 if val == 0.0 else val
    body_match = _BODY_TEMP_GROUP_RE.search(body)
    if body_match:
        tok = body_match.group(1)
        val = float(-int(tok[1:]) if tok.startswith("M") else int(tok))
        return 0.0 if val == 0.0 else val
    return None


def _parse_tgftp_record(
    raw_bytes: bytes,
    *,
    icao: str,
    condition_id: str,
    receipt_time_ms: int,
) -> Optional[ExternalSignalRecord]:
    text = raw_bytes.decode("utf-8", errors="replace")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) < 2:
        return None
    ts_match = _TGFTP_TS_RE.match(lines[0])
    if not ts_match:
        return None
    year, month, day, hour, minute = (int(ts_match.group(i)) for i in range(1, 6))
    second = int(ts_match.group(6)) if ts_match.group(6) else 0
    try:
        obs_dt = datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)
    except ValueError:
        return None
    obs_time_ms = int(obs_dt.timestamp()) * 1_000
    raw_ob_full = " ".join(" ".join(lines[1:]).split())
    icao_match = _TGFTP_ICAO_RE.match(raw_ob_full)
    target = icao.strip().upper()
    if not icao_match or icao_match.group(1).upper() != target:
        return None
    raw_ob = raw_ob_full[:AWC_MAX_RAW_OB_CHARS]
    metar_type = _normalize_metar_type(None, raw_ob)
    temp_c = _parse_metar_temp_c(raw_ob_full)
    canon = _canonical_raw_ob_for_hash(raw_ob_full)
    digest = hashlib.sha256(canon.encode("utf-8")).hexdigest()[:8]
    dedupe_key = f"{target}:{obs_time_ms}:{metar_type}:{digest}"
    payload: dict[str, Any] = {
        "icao_id": target,
        "metar_type": metar_type,
        "temp_c": temp_c,
        "raw_ob": raw_ob,
        "poll_hours": 0,
        "source": "tgftp",
        "latency_ms": max(0, receipt_time_ms - obs_time_ms),
    }
    return ExternalSignalRecord(
        provider="awc_metar",
        signal_type="metar_obs",
        entity_key=target,
        obs_time_ms=obs_time_ms,
        receipt_time_ms=receipt_time_ms,
        dedupe_key=dedupe_key,
        payload=payload,
        condition_id=condition_id,
    )


def _parse_awc_records(
    raw_bytes: bytes,
    *,
    allowed_icaos: set[str],
    condition_by_icao: Mapping[str, str],
    receipt_time_ms: int,
    poll_hours: int,
) -> list[ExternalSignalRecord]:
    body = json.loads(raw_bytes)
    if not isinstance(body, list):
        raise ValueError("awc_metar_payload_not_list")
    out: list[ExternalSignalRecord] = []
    for item in body:
        if not isinstance(item, dict):
            continue
        raw_icao = item.get("icaoId")
        if not isinstance(raw_icao, str):
            continue
        icao = raw_icao.strip().upper()
        if icao not in allowed_icaos:
            continue
        raw_obs_time = item.get("obsTime")
        if isinstance(raw_obs_time, bool) or not isinstance(raw_obs_time, (int, float)):
            continue
        if not math.isfinite(raw_obs_time) or raw_obs_time <= 0:
            continue
        obs_time_ms = int(raw_obs_time) * 1_000
        raw_ob_full = item.get("rawOb") if isinstance(item.get("rawOb"), str) else ""
        # Truncate emitted payload and canonicalize before hashing so AWC & TGFTP deduplicate identically.
        raw_ob = raw_ob_full[:AWC_MAX_RAW_OB_CHARS]
        metar_type = _normalize_metar_type(item.get("metarType"), raw_ob)
        temp_c = _finite_float_or_none(item.get("temp"))
        canon = _canonical_raw_ob_for_hash(raw_ob_full)
        digest = hashlib.sha256(canon.encode("utf-8")).hexdigest()[:8]
        dedupe_key = f"{icao}:{obs_time_ms}:{metar_type}:{digest}"
        payload: dict[str, Any] = {
            "icao_id": icao,
            "metar_type": metar_type,
            "temp_c": temp_c,
            "raw_ob": raw_ob,
            "poll_hours": poll_hours,
            "source": "awc",
            "latency_ms": max(0, receipt_time_ms - obs_time_ms),
        }
        out.append(
            ExternalSignalRecord(
                provider="awc_metar",
                signal_type="metar_obs",
                entity_key=icao,
                obs_time_ms=obs_time_ms,
                receipt_time_ms=receipt_time_ms,
                dedupe_key=dedupe_key,
                payload=payload,
                condition_id=condition_by_icao.get(icao, ""),
            )
        )
    return out


class AwcMetarSignalSource:
    """Provider #1: live `aviationweather.gov` METAR/SPECI observations with
    bounded round-robin `tgftp.nws.noaa.gov` fallback for held rewards/weather
    markets and discovered active AWC stations."""

    name = "awc_metar"
    signal_type = "metar_obs"

    def __init__(
        self,
        *,
        base_url: str = AWC_BASE_URL,
        tgftp_base_url: Optional[str] = DEFAULT_TGFTP_BASE_URL,
        tgftp_timeout_s: float = DEFAULT_TGFTP_TIMEOUT_S,
        tgftp_concurrency: int = DEFAULT_TGFTP_CONCURRENCY,
        tgftp_max_bytes: int = DEFAULT_TGFTP_MAX_BYTES,
        max_tgftp_fallback_per_poll: int = DEFAULT_TGFTP_MAX_FALLBACK_PER_POLL,
        poll_seconds: float = AWC_POLL_SECONDS,
        max_icaos: int = AWC_MAX_ICAOS,
        cold_chunk_size: int = AWC_COLD_CHUNK_SIZE,
        steady_chunk_size: int = AWC_STEADY_CHUNK_SIZE,
        wall_ms: Optional[Callable[[], int]] = None,
    ) -> None:
        self.base_url = base_url
        self.tgftp_base_url = tgftp_base_url.rstrip("/") if tgftp_base_url else None
        self.tgftp_timeout_s = max(0.1, float(tgftp_timeout_s))
        self.tgftp_concurrency = max(1, int(tgftp_concurrency))
        self.tgftp_max_bytes = max(1024, int(tgftp_max_bytes))
        self.max_tgftp_fallback_per_poll = max(0, int(max_tgftp_fallback_per_poll))
        self.poll_seconds = poll_seconds
        self.max_icaos = max_icaos
        self.cold_chunk_size = cold_chunk_size
        self.steady_chunk_size = steady_chunk_size
        self._wall_ms = wall_ms or (lambda: int(time.time() * 1_000))
        self._condition_by_icao: dict[str, str] = {}
        self._tgftp_cursor = 0

    def active_keys(self, slate: Any) -> list[str]:
        if slate is None:
            self._condition_by_icao = {}
            return []
        cond_by_icao: dict[str, str] = {}
        # Priority order: held rewards -> held weather -> all discovered AWC stations.
        for method_name in (
            "held_rewards_metadata",
            "held_weather_metadata",
            "weather_station_metadata",
        ):
            getter = getattr(slate, method_name, None)
            if not callable(getter):
                continue
            for item in getter():
                if not isinstance(item, Mapping):
                    continue
                meta = item.get("meta")
                if not isinstance(meta, Mapping):
                    continue
                icao = extract_awc_icao_from_resolution_source(meta.get("resolution_source"))
                if not icao:
                    continue
                cid = item.get("condition_id")
                if icao not in cond_by_icao:
                    cond_by_icao[icao] = cid if isinstance(cid, str) else ""
        keys = sorted(cond_by_icao.keys())[: self.max_icaos]
        self._condition_by_icao = {k: cond_by_icao[k] for k in keys}
        return keys

    async def _fetch_tgftp_fallback(
        self,
        targets: list[str],
        client: Any,
    ) -> list[ExternalSignalRecord]:
        if not self.tgftp_base_url or not targets or self.max_tgftp_fallback_per_poll <= 0:
            return []
        n = len(targets)
        count = min(n, self.max_tgftp_fallback_per_poll)
        start = self._tgftp_cursor % n
        picked = [targets[(start + i) % n] for i in range(count)]
        self._tgftp_cursor = (start + count) % n

        sem = asyncio.Semaphore(self.tgftp_concurrency)

        async def fetch_one(icao: str) -> Optional[ExternalSignalRecord]:
            url = f"{self.tgftp_base_url}/{icao}.TXT"
            async with sem:
                try:
                    raw = await asyncio.wait_for(
                        _read_bounded_bytes(client, url, self.tgftp_max_bytes, label="tgftp_fallback"),
                        timeout=self.tgftp_timeout_s,
                    )
                    receipt_ms = self._wall_ms()
                    return _parse_tgftp_record(
                        raw,
                        icao=icao,
                        condition_id=self._condition_by_icao.get(icao, ""),
                        receipt_time_ms=receipt_ms,
                    )
                except Exception:  # noqa: BLE001 - best-effort per-station fallback
                    return None

        results = await asyncio.gather(*(fetch_one(icao) for icao in picked))
        return [rec for rec in results if rec is not None]

    async def fetch(
        self,
        keys: list[str],
        client: Any,
        *,
        cold_keys: set[str],
        max_bytes: int,
    ) -> tuple[list[ExternalSignalRecord], set[str]]:
        if not keys:
            return [], set()
        cold = [k for k in keys if k in cold_keys]
        steady = [k for k in keys if k not in cold_keys]
        batches: list[tuple[list[str], int]] = [
            (chunk, AWC_COLD_HOURS) for chunk in _chunked(cold, self.cold_chunk_size)
        ] + [
            (chunk, AWC_STEADY_HOURS) for chunk in _chunked(steady, self.steady_chunk_size)
        ]
        records: list[ExternalSignalRecord] = []
        succeeded: set[str] = set()
        failed_icaos: list[str] = []
        missing_steady_icaos: list[str] = []
        chunk_errors = 0
        for chunk, hours in batches:
            url = f"{self.base_url}?ids={','.join(chunk)}&format=json&hours={hours}"
            try:
                raw = await _read_bounded_bytes(client, url, max_bytes, label="external_signal")
                receipt_ms = self._wall_ms()
                parsed = await asyncio.to_thread(
                    _parse_awc_records,
                    raw,
                    allowed_icaos=set(chunk),
                    condition_by_icao=self._condition_by_icao,
                    receipt_time_ms=receipt_ms,
                    poll_hours=hours,
                )
                del raw
                records.extend(parsed)
                succeeded.update(chunk)
                if hours == AWC_STEADY_HOURS and parsed:
                    seen_in_chunk = {rec.entity_key for rec in parsed}
                    missing_steady_icaos.extend(k for k in chunk if k not in seen_in_chunk)
            except Exception as exc:  # noqa: BLE001 - isolate failed chunk so healthy chunks warm
                chunk_errors += 1
                failed_icaos.extend(chunk)
                log.warning(
                    "external signal chunk failed",
                    extra={
                        "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                        "provider": self.name,
                        "signal_type": self.signal_type,
                        "poll_hours": hours,
                        "chunk_size": len(chunk),
                        "error_type": type(exc).__name__,
                        "error": str(exc)[:160],
                    },
                )
            finally:
                gc.collect()
                release_glibc_memory()

        fallback_targets = list(dict.fromkeys([*failed_icaos, *missing_steady_icaos]))
        tgftp_records: list[ExternalSignalRecord] = []
        if fallback_targets and self.tgftp_base_url:
            tgftp_records = await self._fetch_tgftp_fallback(fallback_targets, client)
            records.extend(tgftp_records)
            # Never add TGFTP-rescued cold keys to `succeeded`: AWC hours=30 backfill must retry.

        if chunk_errors and not succeeded and not tgftp_records:
            raise RuntimeError(f"awc_metar_all_chunks_failed:{chunk_errors}")
        return records, succeeded


def _parse_binance_ticker_records(
    raw_bytes: bytes,
    *,
    allowed_symbols: set[str],
    receipt_time_ms: int,
) -> list[ExternalSignalRecord]:
    body = json.loads(raw_bytes)
    if not isinstance(body, list):
        raise ValueError("binance_ticker_payload_not_list")
    out: list[ExternalSignalRecord] = []
    for item in body:
        if not isinstance(item, dict):
            continue
        raw_sym = item.get("symbol")
        if not isinstance(raw_sym, str):
            continue
        sym = raw_sym.strip().upper()
        if sym not in allowed_symbols:
            continue
        bid = _parse_finite_num(item.get("bidPrice"))
        ask = _parse_finite_num(item.get("askPrice"))
        last = _parse_finite_num(item.get("lastPrice"))
        if bid is None or ask is None or last is None or bid <= 0 or ask <= 0 or last <= 0 or ask < bid:
            continue
        bid_qty = _parse_finite_num(item.get("bidQty"))
        ask_qty = _parse_finite_num(item.get("askQty"))
        high_24h = _parse_finite_num(item.get("highPrice"))
        low_24h = _parse_finite_num(item.get("lowPrice"))
        quote_vol = _parse_finite_num(item.get("quoteVolume"))
        obs_time_ms = _strict_pos_int(item.get("closeTime"))
        ts_part = obs_time_ms if obs_time_ms is not None else receipt_time_ms
        # Include BBO and last price so quote-only moves between trades are not dropped.
        dedupe_key = f"{sym}:{ts_part}:{bid:.10g}:{ask:.10g}:{last:.10g}"
        payload: dict[str, Any] = {
            "symbol": sym,
            "bid_price": bid,
            "ask_price": ask,
            "mid_price": round((bid + ask) / 2.0, 8),
            "last_price": last,
            "bid_qty": bid_qty if bid_qty is not None and bid_qty >= 0 else None,
            "ask_qty": ask_qty if ask_qty is not None and ask_qty >= 0 else None,
            "high_24h": high_24h if high_24h is not None and high_24h > 0 else None,
            "low_24h": low_24h if low_24h is not None and low_24h > 0 else None,
            "quote_volume_24h": round(quote_vol, 2) if quote_vol is not None and quote_vol >= 0 else None,
        }
        out.append(
            ExternalSignalRecord(
                provider="binance_spot",
                signal_type="spot_ticker",
                entity_key=sym,
                obs_time_ms=obs_time_ms,
                receipt_time_ms=receipt_time_ms,
                dedupe_key=dedupe_key,
                payload=payload,
                condition_id="",
            )
        )
    return out


class BinanceSpotSignalSource:
    """Provider #3: Binance Vision public `/api/v3/ticker/24hr` BBO + 24h stats
    for active crypto slate symbols (zero calls when crypto pool is empty)."""

    name = "binance_spot"
    signal_type = "spot_ticker"

    def __init__(
        self,
        *,
        base_url: str = DEFAULT_BINANCE_BASE_URL,
        poll_seconds: float = BINANCE_POLL_SECONDS,
        max_symbols: int = BINANCE_MAX_SYMBOLS,
        max_response_bytes: int = BINANCE_MAX_RESPONSE_BYTES,
        wall_ms: Optional[Callable[[], int]] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.poll_seconds = poll_seconds
        self.max_symbols = max(1, int(max_symbols))
        self.max_response_bytes = max(1024, int(max_response_bytes))
        self._wall_ms = wall_ms or (lambda: int(time.time() * 1_000))

    @classmethod
    def from_environ(cls, environ: Mapping[str, str]) -> tuple[Optional[BinanceSpotSignalSource], str]:
        if not binance_signals_enabled(environ):
            return None, "disabled_by_env"
        base_url = (environ.get("BINANCE_MARKET_DATA_URL") or DEFAULT_BINANCE_BASE_URL).strip().rstrip("/")
        if not _valid_https_url(base_url):
            return None, "invalid_config"
        return cls(base_url=base_url), ""

    def active_keys(self, slate: Any) -> list[str]:
        if slate is None:
            return []
        getter = getattr(slate, "crypto_symbols", None)
        if not callable(getter):
            return []
        syms = {
            str(s).strip().upper()
            for s in getter()
            if isinstance(s, str) and str(s).strip().upper() in BINANCE_SUPPORTED_SYMBOLS
        }
        return sorted(syms)[: self.max_symbols]

    async def fetch(
        self,
        keys: list[str],
        client: Any,
        *,
        cold_keys: set[str],
        max_bytes: int,
    ) -> tuple[list[ExternalSignalRecord], set[str]]:
        del cold_keys
        if not keys:
            return [], set()
        qs = urlencode({"symbols": json.dumps(keys, separators=(",", ":"))})
        url = f"{self.base_url}/api/v3/ticker/24hr?{qs}"
        bound = min(max_bytes, self.max_response_bytes)
        raw = await _read_bounded_bytes(client, url, bound, label="binance_spot")
        try:
            receipt_ms = self._wall_ms()
            records = await asyncio.to_thread(
                _parse_binance_ticker_records,
                raw,
                allowed_symbols=set(keys),
                receipt_time_ms=receipt_ms,
            )
        finally:
            del raw
            gc.collect()
            release_glibc_memory()
        return records, {rec.entity_key for rec in records}


def _parse_deribit_expiry_ms(exp_str: str) -> Optional[int]:
    """Parse Deribit expiry token (`1JAN27`, `15JAN27`) to `08:00:00Z` UTC ms.
    Rejects invalid calendar dates like `31FEB27` or `0JAN27`."""
    m = _DERIBIT_EXPIRY_RE.match(exp_str.strip().upper())
    if not m:
        return None
    day = int(m.group(1))
    month = _DERIBIT_MONTHS.get(m.group(2))
    year = 2000 + int(m.group(3))
    if month is None:
        return None
    try:
        dt = datetime(year, month, day, 8, 0, 0, tzinfo=timezone.utc)
    except ValueError:
        return None
    return int(dt.timestamp()) * 1_000


def _round_opt(val: Optional[float], digits: int) -> Optional[float]:
    return round(val, digits) if val is not None else None


def _parse_deribit_option_surface_records(
    raw_bytes: bytes,
    *,
    currency: str,
    receipt_time_ms: int,
    max_expiries: int = DERIBIT_MAX_EXPIRIES,
    max_strikes: int = DERIBIT_MAX_STRIKES_PER_EXPIRY,
    min_lead_ms: int = DERIBIT_MIN_EXPIRY_LEAD_MS,
) -> list[ExternalSignalRecord]:
    """Compress Deribit option summary into one marker row per `(currency, expiry)`.

    Units: `underlying_price` is USD; `bid`, `ask`, and `mark` are coin-denominated
    (`BTC`/`ETH`), matching Deribit's public book summary API. `iv` is annualized decimal.
    """
    body = json.loads(raw_bytes)
    if not isinstance(body, dict):
        raise ValueError("deribit_payload_not_dict")
    rows = body.get("result")
    if not isinstance(rows, list):
        raise ValueError("deribit_result_not_list")

    by_exp: dict[str, list[dict[str, Any]]] = {}
    scanned = 0
    for item in rows:
        if not isinstance(item, dict):
            continue
        name = item.get("instrument_name")
        if not isinstance(name, str):
            continue
        parts = name.split("-")
        if len(parts) != 4:
            continue
        if parts[0].strip().upper() != currency.strip().upper():
            continue
        exp = parts[1].strip().upper()
        cp = parts[3].strip().upper()
        if cp not in ("C", "P"):
            continue
        strike = _parse_finite_num(item.get("strike"))
        if strike is None:
            strike = _parse_finite_num(parts[2])
        spot = _parse_finite_num(item.get("underlying_price"))
        mark_iv_pct = _parse_finite_num(item.get("mark_iv"))
        if strike is None or strike <= 0 or spot is None or spot <= 0 or mark_iv_pct is None or mark_iv_pct <= 0:
            continue
        bid = _parse_finite_num(item.get("bid_price"))
        ask = _parse_finite_num(item.get("ask_price"))
        if bid is not None and bid < 0:
            continue
        if ask is not None and ask < 0:
            continue
        if bid is not None and ask is not None and ask < bid:
            continue
        mark = _parse_finite_num(item.get("mark_price"))
        if mark is not None and mark < 0:
            continue
        oi = _parse_finite_num(item.get("open_interest"))
        if oi is not None and oi < 0:
            oi = None
        creation_ms = _strict_pos_int(item.get("creation_timestamp"))
        underlying_index = item.get("underlying_index") if isinstance(item.get("underlying_index"), str) else None
        scanned += 1
        by_exp.setdefault(exp, []).append(
            {
                "strike": strike,
                "cp": cp,
                "iv": mark_iv_pct / 100.0,
                "bid": bid,
                "ask": ask,
                "mark": mark,
                "oi": oi,
                "spot": spot,
                "creation_ms": creation_ms,
                "underlying_index": underlying_index,
            }
        )

    upcoming: list[tuple[int, str]] = []
    for exp in by_exp:
        exp_ms = _parse_deribit_expiry_ms(exp)
        if exp_ms is not None and exp_ms > receipt_time_ms + min_lead_ms:
            upcoming.append((exp_ms, exp))
    upcoming.sort(key=lambda item: (item[0], item[1]))

    out: list[ExternalSignalRecord] = []
    for exp_ms, exp in upcoming[:max_expiries]:
        chain = by_exp[exp]
        if not chain:
            continue
        ref_row = max(chain, key=lambda r: r["creation_ms"] or 0)
        spot = ref_row["spot"]
        underlying_index = ref_row["underlying_index"]
        # Pick one OTM-convention contract per strike (P for K < F, C for K >= F; fallback to other side).
        by_strike: dict[float, dict[str, dict[str, Any]]] = {}
        for row in chain:
            by_strike.setdefault(row["strike"], {})[row["cp"]] = row
        chosen: list[dict[str, Any]] = []
        for strike, sides in by_strike.items():
            preferred = "P" if strike < spot else "C"
            pick = sides.get(preferred) or sides.get("C" if preferred == "P" else "P")
            if pick is not None:
                chosen.append(pick)
        chosen.sort(key=lambda r: (abs(math.log(r["strike"] / spot)), r["strike"]))
        trimmed = sorted(chosen[:max_strikes], key=lambda r: r["strike"])
        if not trimmed:
            continue
        obs_candidates = [r["creation_ms"] for r in trimmed if r["creation_ms"] is not None]
        obs_time_ms = max(obs_candidates) if obs_candidates else None
        strikes_rows = [
            [
                round(r["strike"], 4),
                r["cp"],
                round(r["iv"], 5),
                _round_opt(r["bid"], 6),
                _round_opt(r["ask"], 6),
                _round_opt(r["mark"], 6),
                _round_opt(r["oi"], 2),
            ]
            for r in trimmed
        ]
        payload: dict[str, Any] = {
            "currency": currency,
            "expiry": exp,
            "expiry_ms": exp_ms,
            "underlying_price": round(spot, 2),
            "underlying_index": underlying_index,
            "contracts_scanned": scanned,
            "strikes": strikes_rows,
        }
        canon = json.dumps(payload, separators=(",", ":"), sort_keys=True)
        digest = hashlib.sha256(canon.encode("utf-8")).hexdigest()[:8]
        ts_part = obs_time_ms if obs_time_ms is not None else receipt_time_ms
        entity_key = f"{currency}:{exp}"
        out.append(
            ExternalSignalRecord(
                provider="deribit_options",
                signal_type="option_surface",
                entity_key=entity_key,
                obs_time_ms=obs_time_ms,
                receipt_time_ms=receipt_time_ms,
                dedupe_key=f"{currency}:{exp}:{ts_part}:{digest}",
                payload=payload,
                condition_id="",
            )
        )
    return out


class DeribitOptionsSignalSource:
    """Provider #4: compact Deribit public option smiles (`BTC`/`ETH`) for
    nearest `<= 3` expiries (`> 30 min` lead), `<= 25` OTM-convention strikes each."""

    name = "deribit_options"
    signal_type = "option_surface"

    def __init__(
        self,
        *,
        base_url: str = DEFAULT_DERIBIT_BASE_URL,
        poll_seconds: float = DERIBIT_POLL_SECONDS,
        max_expiries: int = DERIBIT_MAX_EXPIRIES,
        max_strikes: int = DERIBIT_MAX_STRIKES_PER_EXPIRY,
        max_response_bytes: int = DERIBIT_MAX_RESPONSE_BYTES,
        wall_ms: Optional[Callable[[], int]] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.poll_seconds = poll_seconds
        self.max_expiries = max(1, int(max_expiries))
        self.max_strikes = max(1, int(max_strikes))
        self.max_response_bytes = max(1024, int(max_response_bytes))
        self._wall_ms = wall_ms or (lambda: int(time.time() * 1_000))

    @classmethod
    def from_environ(cls, environ: Mapping[str, str]) -> tuple[Optional[DeribitOptionsSignalSource], str]:
        if not deribit_signals_enabled(environ):
            return None, "disabled_by_env"
        base_url = (environ.get("DERIBIT_API_URL") or DEFAULT_DERIBIT_BASE_URL).strip().rstrip("/")
        if not _valid_https_url(base_url):
            return None, "invalid_config"
        return cls(base_url=base_url), ""

    def active_keys(self, slate: Any) -> list[str]:
        if slate is None:
            return []
        getter = getattr(slate, "crypto_symbols", None)
        if not callable(getter):
            return []
        curs = {
            DERIBIT_SYMBOL_TO_CURRENCY[str(s).strip().upper()]
            for s in getter()
            if isinstance(s, str) and str(s).strip().upper() in DERIBIT_SYMBOL_TO_CURRENCY
        }
        return sorted(curs)

    async def fetch(
        self,
        keys: list[str],
        client: Any,
        *,
        cold_keys: set[str],
        max_bytes: int,
    ) -> tuple[list[ExternalSignalRecord], set[str]]:
        del cold_keys
        if not keys:
            return [], set()
        records: list[ExternalSignalRecord] = []
        succeeded: set[str] = set()
        errors = 0
        for cur in keys:
            qs = urlencode({"currency": cur, "kind": "option"})
            url = f"{self.base_url}/api/v2/public/get_book_summary_by_currency?{qs}"
            raw: Optional[bytes] = None
            try:
                bound = min(max_bytes, self.max_response_bytes)
                raw = await _read_bounded_bytes(client, url, bound, label="deribit_options")
                receipt_ms = self._wall_ms()
                parsed = await asyncio.to_thread(
                    _parse_deribit_option_surface_records,
                    raw,
                    currency=cur,
                    receipt_time_ms=receipt_ms,
                    max_expiries=self.max_expiries,
                    max_strikes=self.max_strikes,
                )
                records.extend(parsed)
                succeeded.add(cur)
            except Exception as exc:  # noqa: BLE001 - isolate per-currency failures
                errors += 1
                log.warning(
                    "deribit option surface fetch failed",
                    extra={
                        "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                        "provider": self.name,
                        "signal_type": self.signal_type,
                        "currency": cur,
                        "error_type": type(exc).__name__,
                        "error": str(exc)[:160],
                    },
                )
            finally:
                raw = None
                gc.collect()
                release_glibc_memory()
        if errors and not succeeded:
            raise RuntimeError(f"deribit_options_all_failed:{errors}")
        return records, succeeded


def _fmt_q(val: Optional[float]) -> str:
    return f"{val:.4f}" if val is not None else ""


def _parse_kalshi_unit_price(raw: Any) -> Optional[float]:
    val = _parse_finite_num(raw)
    if val is None or val < 0.0 or val > 1.0:
        return None
    return val


def _parse_kalshi_nonneg_float(raw: Any) -> Optional[float]:
    val = _parse_finite_num(raw)
    if val is None or val < 0.0:
        return None
    return val


def _parse_numeric_retry_after_s(
    headers: Any,
    *,
    default_s: float = KALSHI_QUOTES_DEFAULT_RETRY_AFTER_S,
    min_s: float = KALSHI_QUOTES_MIN_RETRY_AFTER_S,
    max_s: float = KALSHI_QUOTES_MAX_RETRY_AFTER_S,
) -> float:
    raw: Any = None
    if headers is not None and callable(getattr(headers, "get", None)):
        raw = headers.get("retry-after")
        if raw is None:
            raw = headers.get("Retry-After")
    val = _parse_finite_num(raw)
    if val is None:
        return default_s
    return min(max_s, max(min_s, val))


async def _read_bounded_bytes_with_status(
    client: Any,
    url: str,
    max_bytes: int,
    *,
    label: str = "kalshi_rest_quotes",
) -> tuple[int, bytes, Any]:
    """Stream HTTP GET while preserving status code and headers for 429 handling."""
    async with client.stream("GET", url) as response:
        status_code = int(getattr(response, "status_code", 200))
        headers = getattr(response, "headers", None)
        if status_code >= 400:
            return status_code, b"", headers
        chunks: list[bytes] = []
        total = 0
        async for chunk in response.aiter_bytes():
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"{label}_response_exceeds_{max_bytes}")
            chunks.append(chunk)
        return status_code, b"".join(chunks), headers


def _parse_kalshi_markets_records(
    raw_bytes: bytes,
    *,
    series: str,
    receipt_time_ms: int,
) -> tuple[list[ExternalSignalRecord], bool]:
    body = json.loads(raw_bytes)
    if not isinstance(body, dict):
        raise ValueError("kalshi_markets_payload_not_dict")
    markets = body.get("markets")
    if not isinstance(markets, list):
        raise ValueError("kalshi_markets_not_list")
    raw_cursor = body.get("cursor")
    truncated = bool(raw_cursor.strip() if isinstance(raw_cursor, str) else raw_cursor)
    hb_bucket = receipt_time_ms // KALSHI_QUOTES_HEARTBEAT_MS
    out: list[ExternalSignalRecord] = []
    for item in markets:
        if not isinstance(item, dict):
            continue
        raw_status = item.get("status")
        if not isinstance(raw_status, str) or raw_status.strip().lower() not in ("open", "active"):
            continue
        raw_ticker = item.get("ticker")
        if not isinstance(raw_ticker, str):
            continue
        ticker = raw_ticker.strip()
        if not ticker:
            continue
        raw_ev = item.get("event_ticker")
        event_ticker = raw_ev.strip() if isinstance(raw_ev, str) else ""
        yb = _parse_kalshi_unit_price(item.get("yes_bid_dollars"))
        ya = _parse_kalshi_unit_price(item.get("yes_ask_dollars"))
        nb = _parse_kalshi_unit_price(item.get("no_bid_dollars"))
        na = _parse_kalshi_unit_price(item.get("no_ask_dollars"))
        lp = _parse_kalshi_unit_price(item.get("last_price_dollars"))
        if all(v is None or v == 0.0 for v in (yb, ya, nb, na, lp)):
            continue
        if yb is not None and ya is not None and yb > 0.0 and ya > 0.0 and yb > ya + 1e-9:
            continue
        if nb is not None and na is not None and nb > 0.0 and na > 0.0 and nb > na + 1e-9:
            continue
        v24 = _parse_kalshi_nonneg_float(item.get("volume_24h_fp"))
        oi = _parse_kalshi_nonneg_float(item.get("open_interest_fp"))
        raw_ct = item.get("close_time")
        ct = raw_ct.strip() if isinstance(raw_ct, str) and raw_ct.strip() else None
        dedupe_key = f"kalshi_q:{ticker}:{_fmt_q(yb)}:{_fmt_q(ya)}:{_fmt_q(nb)}:{_fmt_q(na)}:{hb_bucket}"
        payload: dict[str, Any] = {
            "s": series,
            "ev": event_ticker,
            "tk": ticker,
            "yb": yb,
            "ya": ya,
            "nb": nb,
            "na": na,
            "lp": lp,
            "v24": v24,
            "oi": oi,
            "ct": ct,
        }
        out.append(
            ExternalSignalRecord(
                provider="kalshi_rest_quotes",
                signal_type="parity_quote",
                entity_key=ticker,
                obs_time_ms=None,
                receipt_time_ms=receipt_time_ms,
                dedupe_key=dedupe_key,
                payload=payload,
                condition_id="",
            )
        )
    return out, truncated


class KalshiParityQuotesSignalSource:
    """Provider #5: unauthenticated public Kalshi REST v2 `/markets` quotes for
    macro (7 series, 4/tick) and US weather (30 series, 3/tick) parity tracking."""

    name = "kalshi_rest_quotes"
    signal_type = "parity_quote"

    def __init__(
        self,
        *,
        base_url: str = DEFAULT_KALSHI_QUOTES_BASE_URL,
        poll_seconds: float = KALSHI_QUOTES_POLL_SECONDS,
        macro_batch_size: int = KALSHI_QUOTES_MACRO_BATCH_SIZE,
        weather_batch_size: int = KALSHI_QUOTES_WEATHER_BATCH_SIZE,
        request_spacing_s: float = KALSHI_QUOTES_REQUEST_SPACING_S,
        per_request_timeout_s: float = KALSHI_QUOTES_PER_REQUEST_TIMEOUT_S,
        batch_deadline_s: float = KALSHI_QUOTES_BATCH_DEADLINE_S,
        max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
        wall_ms: Optional[Callable[[], int]] = None,
        mono: Optional[Callable[[], float]] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.poll_seconds = float(poll_seconds)
        self.macro_batch_size = max(1, int(macro_batch_size))
        self.weather_batch_size = max(1, int(weather_batch_size))
        self.request_spacing_s = max(0.0, float(request_spacing_s))
        self.per_request_timeout_s = max(0.01, float(per_request_timeout_s))
        self.batch_deadline_s = max(0.01, float(batch_deadline_s))
        self.max_response_bytes = max(1024, int(max_response_bytes))
        self._wall_ms = wall_ms or (lambda: int(time.time() * 1_000))
        self._mono = mono or time.monotonic
        self._macro_cursor = 0
        self._weather_cursor = 0
        self._cooldown_until_mono = 0.0
        self.truncated_series_count = 0

    @classmethod
    def from_environ(cls, environ: Mapping[str, str]) -> tuple[Optional[KalshiParityQuotesSignalSource], str]:
        if not kalshi_quotes_enabled(environ):
            return None, "disabled_by_env"
        base_url = (environ.get("KALSHI_REST_URL") or DEFAULT_KALSHI_QUOTES_BASE_URL).strip().rstrip("/")
        if not _valid_https_url(base_url):
            return None, "invalid_config"
        return cls(base_url=base_url), ""

    def active_keys(self, slate: Any) -> list[str]:
        del slate
        return list(KALSHI_MACRO_SERIES + KALSHI_WEATHER_SERIES)

    async def fetch(
        self,
        keys: list[str],
        client: Any,
        *,
        cold_keys: set[str],
        max_bytes: int,
    ) -> tuple[list[ExternalSignalRecord], set[str]]:
        del cold_keys
        if not keys:
            return [], set()
        now_mono = self._mono()
        if now_mono < self._cooldown_until_mono:
            return [], set()

        keys_set = set(keys)
        macro_pool = [s for s in KALSHI_MACRO_SERIES if s in keys_set]
        weather_pool = [s for s in KALSHI_WEATHER_SERIES if s in keys_set]
        macro_start = self._macro_cursor % len(macro_pool) if macro_pool else 0
        weather_start = self._weather_cursor % len(weather_pool) if weather_pool else 0
        macro_pick = [
            macro_pool[(macro_start + i) % len(macro_pool)]
            for i in range(min(len(macro_pool), self.macro_batch_size))
        ]
        weather_pick = [
            weather_pool[(weather_start + i) % len(weather_pool)]
            for i in range(min(len(weather_pool), self.weather_batch_size))
        ]
        batch = [("macro", s) for s in macro_pick] + [("weather", s) for s in weather_pick]
        if not batch:
            return [], set()

        deadline_mono = now_mono + self.batch_deadline_s
        bound = min(max_bytes, self.max_response_bytes)
        records: list[ExternalSignalRecord] = []
        succeeded: set[str] = set()
        errors = 0
        hit_rate_limit = False
        attempted_any = False
        macro_attempted = 0
        weather_attempted = 0

        try:
            for pool_kind, series in batch:
                remaining = deadline_mono - self._mono()
                if remaining <= 0.0:
                    break
                if attempted_any and self.request_spacing_s > 0.0:
                    if remaining <= self.request_spacing_s:
                        break
                    await asyncio.sleep(self.request_spacing_s)
                    remaining = deadline_mono - self._mono()
                    if remaining <= 0.0:
                        break

                attempted_any = True
                if pool_kind == "macro":
                    macro_attempted += 1
                else:
                    weather_attempted += 1

                qs = urlencode({"series_ticker": series, "status": "open", "limit": KALSHI_QUOTES_LIMIT})
                url = f"{self.base_url}/markets?{qs}"
                req_timeout = min(self.per_request_timeout_s, remaining)
                raw: Optional[bytes] = None
                try:
                    status_code, raw, headers = await asyncio.wait_for(
                        _read_bounded_bytes_with_status(client, url, bound, label=self.name),
                        timeout=req_timeout,
                    )
                    if status_code == 429:
                        retry_after_s = _parse_numeric_retry_after_s(headers)
                        self._cooldown_until_mono = self._mono() + retry_after_s
                        hit_rate_limit = True
                        log.warning(
                            "kalshi parity quotes rate limited",
                            extra={
                                "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                                "provider": self.name,
                                "signal_type": self.signal_type,
                                "series": series,
                                "status": 429,
                                "retry_after_s": retry_after_s,
                            },
                        )
                        break
                    if status_code >= 400:
                        errors += 1
                        log.warning(
                            "kalshi parity quotes series failed",
                            extra={
                                "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                                "provider": self.name,
                                "signal_type": self.signal_type,
                                "series": series,
                                "status": status_code,
                                "error": f"http_{status_code}",
                            },
                        )
                        continue
                    receipt_ms = self._wall_ms()
                    parsed, truncated = await asyncio.to_thread(
                        _parse_kalshi_markets_records,
                        raw,
                        series=series,
                        receipt_time_ms=receipt_ms,
                    )
                    raw = None
                    if truncated:
                        self.truncated_series_count += 1
                        log.warning(
                            "kalshi parity quotes series truncated",
                            extra={
                                "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                                "provider": self.name,
                                "signal_type": self.signal_type,
                                "series": series,
                                "truncated_series_count": self.truncated_series_count,
                                "error": "cursor_truncated",
                            },
                        )
                    records.extend(parsed)
                    succeeded.add(series)
                except Exception as exc:  # noqa: BLE001 - isolate per-series failures
                    errors += 1
                    log.warning(
                        "kalshi parity quotes series failed",
                        extra={
                            "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                            "provider": self.name,
                            "signal_type": self.signal_type,
                            "series": series,
                            "error_type": type(exc).__name__,
                            "error": str(exc)[:160],
                        },
                    )
                finally:
                    raw = None

            if macro_pool:
                self._macro_cursor = (macro_start + macro_attempted) % len(macro_pool)
            if weather_pool:
                self._weather_cursor = (weather_start + weather_attempted) % len(weather_pool)
        finally:
            gc.collect()
            release_glibc_memory()

        if errors > 0 and not succeeded and not hit_rate_limit:
            raise RuntimeError(f"kalshi_quotes_failed:{errors}")
        return records, succeeded


@dataclass
class _SourceState:
    warm_keys: set[str]
    dedupe: OrderedDict[str, None]
    backoff_s: float = 0.0
    next_poll_mono: float = 0.0
    polls: int = 0
    errors: int = 0
    emitted: int = 0
    deduped: int = 0
    skipped_pressure: int = 0
    active_count: int = 0
    warm_count: int = 0
    last_poll_ms: Optional[int] = None
    last_error: Optional[str] = None


class ExternalSignalManager:
    """Runs pluggable `ExternalSignalSource` polling loops with serialized HTTP
    fetches, bounded reads, per-chunk warming, immediate warm-key pruning, LRU
    dedupe, and event-loop-thread marker writes."""

    def __init__(
        self,
        *,
        sources: list[ExternalSignalSource],
        stream_sources: Optional[list[StreamingExternalSignalSource]] = None,
        slate: Any,
        recorder: Any,
        feed: Any = None,
        max_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
        timeout_s: float = DEFAULT_REQUEST_TIMEOUT_S,
        max_backoff_s: float = DEFAULT_MAX_BACKOFF_S,
        dedupe_capacity: int = DEFAULT_DEDUPE_CAPACITY,
        control_row_pressure_ratio: float = DEFAULT_CONTROL_ROW_PRESSURE_RATIO,
        control_row_check_interval_s: float = DEFAULT_CONTROL_ROW_CHECK_INTERVAL_S,
        client_factory: Optional[Callable[[], Any]] = None,
        wall_ms: Optional[Callable[[], int]] = None,
        mono: Optional[Callable[[], float]] = None,
    ) -> None:
        self._sources = list(sources)
        self._stream_sources = list(stream_sources or [])
        self._slate = slate
        self._recorder = recorder
        self._feed = feed
        self._max_bytes = max_bytes
        self._timeout_s = timeout_s
        self._max_backoff_s = max_backoff_s
        self._dedupe_capacity = dedupe_capacity
        self._control_row_pressure_ratio = control_row_pressure_ratio
        self._control_row_check_interval_s = control_row_check_interval_s
        self._client_factory = client_factory
        self._wall_ms = wall_ms or (lambda: int(time.time() * 1_000))
        self._mono = mono or time.monotonic
        self._fetch_lock = asyncio.Lock()
        self._states: dict[str, _SourceState] = {
            f"{s.name}:{s.signal_type}": _SourceState(warm_keys=set(), dedupe=OrderedDict())
            for s in [*self._sources, *self._stream_sources]
        }
        self._tasks: list[asyncio.Task[None]] = []
        self._started = False
        self._stopped = False
        self._last_row_check_mono: Optional[float] = None
        self._rows_pressured = False

    def _source_key(self, source: Any) -> str:
        return f"{source.name}:{source.signal_type}"

    def _control_rows_under_pressure(self, *, force: bool = False) -> bool:
        now = self._mono()
        if (
            not force
            and self._last_row_check_mono is not None
            and now - self._last_row_check_mono < self._control_row_check_interval_s
        ):
            return self._rows_pressured
        self._last_row_check_mono = now
        cfg = getattr(self._recorder, "config", None)
        row_load_fn = getattr(self._recorder, "_row_load", None)
        if cfg is None or not callable(row_load_fn):
            self._rows_pressured = False
            return False
        max_events = getattr(cfg, "max_row_events", None)
        max_bytes = getattr(cfg, "max_row_bytes", None)
        if (
            isinstance(max_events, bool)
            or not isinstance(max_events, (int, float))
            or isinstance(max_bytes, bool)
            or not isinstance(max_bytes, (int, float))
        ):
            self._rows_pressured = False
            return False
        try:
            row_events, row_bytes = row_load_fn()
            ratio = self._control_row_pressure_ratio
            self._rows_pressured = (row_events >= max_events * ratio) or (row_bytes >= max_bytes * ratio)
        except Exception:  # noqa: BLE001
            self._rows_pressured = False
        return self._rows_pressured

    def _is_under_pressure(self, *, force_row_check: bool = False) -> bool:
        return self._feed_under_pressure() or self._control_rows_under_pressure(force=force_row_check)

    def _emit_stream_record(self, skey: str, rec: ExternalSignalRecord) -> bool:
        """Event-loop-thread emit hook for `StreamingExternalSignalSource`."""
        if self._stopped:
            return False
        state = self._states[skey]
        if not self._mark_seen(state, rec.dedupe_key):
            state.deduped += 1
            return False
        self._recorder.marker(
            "external_signal",
            condition_id=rec.condition_id,
            **rec.to_marker_fields(),
        )
        state.emitted += 1
        state.last_poll_ms = self._wall_ms()
        return True

    def _feed_under_pressure(self) -> bool:
        if self._feed is None or not hasattr(self._feed, "pending"):
            return False
        try:
            pending = self._feed.pending()
            return (
                not isinstance(pending, bool)
                and isinstance(pending, (int, float))
                and pending > BACKOFF_PENDING
            )
        except Exception:  # noqa: BLE001
            return False

    def _mark_seen(self, state: _SourceState, key: str) -> bool:
        """Returns True if new (not previously seen)."""
        if key in state.dedupe:
            state.dedupe.move_to_end(key)
            return False
        state.dedupe[key] = None
        while len(state.dedupe) > self._dedupe_capacity:
            state.dedupe.popitem(last=False)
        return True

    def _open_client(self) -> Any:
        if self._client_factory is not None:
            return self._client_factory()
        import httpx

        return httpx.AsyncClient(
            timeout=self._timeout_s,
            headers={"Accept": "application/json", "User-Agent": "CogniPoly-SidecarRecorder/1.0"},
        )

    async def poll_once(self, source: ExternalSignalSource) -> dict[str, Any]:
        """Single poll cycle for one source (loop thread)."""
        skey = self._source_key(source)
        state = self._states[skey]
        active = source.active_keys(self._slate)
        active_set = set(active)
        # Always prune departed keys even when active is empty so returning keys re-run cold lookback.
        state.warm_keys.intersection_update(active_set)
        state.active_count = len(active)
        state.warm_count = len(state.warm_keys)
        if not active:
            state.next_poll_mono = self._mono() + float(source.poll_seconds)
            return {"active_keys": 0, "emitted": 0, "deduped": 0, "cold_keys": 0}
        if self._is_under_pressure():
            state.skipped_pressure += 1
            state.next_poll_mono = self._mono() + min(15.0, float(source.poll_seconds))
            return {"active_keys": len(active), "emitted": 0, "deduped": 0, "skipped_pressure": True}

        cold_keys = active_set - state.warm_keys
        state.polls += 1
        try:
            async with self._fetch_lock:
                async with self._open_client() as client:
                    records, succeeded_keys = await source.fetch(
                        active, client, cold_keys=cold_keys, max_bytes=self._max_bytes
                    )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            state.errors += 1
            state.last_error = f"{type(exc).__name__}:{str(exc)[:120]}"
            base = max(5.0, float(source.poll_seconds))
            state.backoff_s = min(self._max_backoff_s, base if state.backoff_s <= 0 else state.backoff_s * 2.0)
            state.next_poll_mono = self._mono() + state.backoff_s
            log.warning(
                "external signal poll failed",
                extra={
                    "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                    "provider": source.name,
                    "signal_type": source.signal_type,
                    "active_keys": len(active),
                    "cold_keys": len(cold_keys),
                    "backoff_s": state.backoff_s,
                    "error": state.last_error,
                },
            )
            return {"active_keys": len(active), "emitted": 0, "deduped": 0, "error": state.last_error}

        # Re-check pressure post-fetch (bypassing 1s WS cache) so control rows never overflow.
        if self._is_under_pressure(force_row_check=True):
            state.skipped_pressure += 1
            state.next_poll_mono = self._mono() + min(15.0, float(source.poll_seconds))
            return {"active_keys": len(active), "emitted": 0, "deduped": 0, "skipped_pressure": True}

        # Only warm keys that are still active and belonged to succeeded chunks.
        still_active = set(source.active_keys(self._slate))
        state.warm_keys.intersection_update(still_active)
        state.warm_keys.update(succeeded_keys & still_active)
        state.active_count = len(still_active)
        state.warm_count = len(state.warm_keys)

        emitted = 0
        deduped = 0
        for rec in records:
            if not self._mark_seen(state, rec.dedupe_key):
                deduped += 1
                continue
            self._recorder.marker(
                "external_signal",
                condition_id=rec.condition_id,
                **rec.to_marker_fields(),
            )
            emitted += 1

        state.emitted += emitted
        state.deduped += deduped
        state.backoff_s = 0.0
        state.last_error = None
        state.last_poll_ms = self._wall_ms()
        state.next_poll_mono = self._mono() + float(source.poll_seconds)
        log.info(
            "external signal polled",
            extra={
                "event": EVENT_EXTERNAL_SIGNAL_POLLED,
                "provider": source.name,
                "signal_type": source.signal_type,
                "active_keys": len(active),
                "cold_keys": len(cold_keys),
                "warmed_keys": len(succeeded_keys & still_active),
                "emitted": emitted,
                "deduped": deduped,
            },
        )
        return {
            "active_keys": len(active),
            "cold_keys": len(cold_keys),
            "warmed_keys": len(succeeded_keys & still_active),
            "emitted": emitted,
            "deduped": deduped,
        }

    async def _run_source(self, source: ExternalSignalSource) -> None:
        skey = self._source_key(source)
        # Short initial delay lets the slate populate before the first poll.
        await asyncio.sleep(5.0)
        while not self._stopped:
            await self.poll_once(source)
            state = self._states[skey]
            wait_s = max(1.0, state.next_poll_mono - self._mono()) if state.next_poll_mono > 0 else float(source.poll_seconds)
            await asyncio.sleep(wait_s)

    def start(self) -> None:
        if self._started or (not self._sources and not self._stream_sources):
            return
        self._stopped = False
        self._started = True
        for source in self._sources:
            self._tasks.append(asyncio.create_task(self._run_source(source)))
        for s_source in self._stream_sources:
            skey = self._source_key(s_source)
            try:
                s_source.start(
                    slate=self._slate,
                    emit=lambda rec, _k=skey: self._emit_stream_record(_k, rec),
                    is_under_pressure=self._is_under_pressure,
                )
            except Exception as exc:  # noqa: BLE001 - isolate stream start failures
                log.warning(
                    "external signal stream failed to start",
                    extra={
                        "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                        "provider": s_source.name,
                        "signal_type": s_source.signal_type,
                        "error_type": type(exc).__name__,
                    },
                )

    async def stop(self) -> None:
        self._stopped = True
        self._started = False
        tasks = list(self._tasks)
        self._tasks.clear()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        for s_source in self._stream_sources:
            try:
                await s_source.stop()
            except Exception as exc:  # noqa: BLE001 - ensure recorder.stop always completes
                log.warning(
                    "external signal stream failed to stop cleanly",
                    extra={
                        "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                        "provider": s_source.name,
                        "signal_type": s_source.signal_type,
                        "error_type": type(exc).__name__,
                    },
                )

    def status(self) -> dict[str, Any]:
        sources_status: dict[str, dict[str, Any]] = {
            skey: {
                "active_keys": st.active_count,
                "warm_keys": st.warm_count,
                "polls": st.polls,
                "errors": st.errors,
                "emitted": st.emitted,
                "deduped": st.deduped,
                "skipped_pressure": st.skipped_pressure,
                "backoff_s": st.backoff_s,
                "last_poll_ms": st.last_poll_ms,
                "last_error": st.last_error,
            }
            for skey, st in self._states.items()
        }
        for s_source in self._stream_sources:
            skey = self._source_key(s_source)
            try:
                extra = s_source.status()
            except Exception as exc:  # noqa: BLE001
                extra = {"enabled": False, "reason": f"status_error:{type(exc).__name__}"}
            if isinstance(extra, dict):
                sources_status[skey].update(extra)
        return {
            "enabled": True,
            "sources": sources_status,
        }
