# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO

"""Authenticated Kalshi WS v2 `orderbook_delta` external signal source.

Streams `orderbook_snapshot` + `orderbook_delta` frames (never the throttled
`ticker` channel) for held `sd=1s` NFL, CFB, and NHL sports markets from
`slate.held_sports_metadata()`, explicitly excluding `sd=0s` NBA markets.

Emits bounded, coalesced, globally rate-limited `ExternalSignalRecord` rows
into the existing `feed_markers` Parquet table (`kind="external_signal"`,
`provider="kalshi_orderbook"`, `signal_type="orderbook_delta"`).

Pure Python (stdlib + lazy cryptography/httpx/websockets): imports
without NautilusTrader so unit tests run directly.
"""

from __future__ import annotations

import asyncio
import base64
import gc
import inspect
import json
import logging
import math
import random
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any, Callable, Mapping, Optional
from urllib.parse import urlencode, urlparse

if TYPE_CHECKING:
    from cryptography.hazmat.primitives.asymmetric import rsa

from external_signals import (
    EVENT_EXTERNAL_SIGNAL_DISABLED,
    EVENT_EXTERNAL_SIGNAL_FAILED,
    ExternalSignalRecord,
    external_signals_enabled,
)
from recorder import release_glibc_memory
from slate import _to_finite_num, parse_ts

log = logging.getLogger("poly-paper-sidecar")

KALSHI_PROVIDER = "kalshi_orderbook"
KALSHI_SIGNAL_TYPE = "orderbook_delta"
KALSHI_LIVENESS_ENTITY_KEY = "__ws_liveness__"

DEFAULT_KALSHI_REST_URL = "https://api.elections.kalshi.com/trade-api/v2"
DEFAULT_KALSHI_WS_URL = "wss://api.elections.kalshi.com/trade-api/ws/v2"

ALLOWED_SD1S_SPORTS = frozenset({"nfl", "cfb", "nhl"})
EXCLUDED_SD0S_SPORTS = frozenset({"nba"})

KALSHI_SD1S_SERIES_BY_SPORT: dict[str, dict[str, str]] = {
    "nfl": {
        "moneyline": "KXNFLGAME",
        "spreads": "KXNFLSPREAD",
        "totals": "KXNFLTOTAL",
    },
    "cfb": {
        "moneyline": "KXNCAAFGAME",
        "spreads": "KXNCAAFSPREAD",
        "totals": "KXNCAAFTOTAL",
    },
    "nhl": {
        "moneyline": "KXNHLGAME",
        "spreads": "KXNHLSPREAD",
        "totals": "KXNHLTOTAL",
    },
}

DEFAULT_MAX_MARKETS = 25
MAX_LEVELS_PER_SIDE = 100
DEFAULT_RECONCILE_SECONDS = 30.0
DEFAULT_REST_MAX_BYTES = 2 * 1024 * 1024
DEFAULT_REST_TIMEOUT_S = 15.0
DEFAULT_EVENTS_LIMIT = 50

DEFAULT_MIN_EMIT_INTERVAL_MS = 500
DEFAULT_PRICE_MOVE_BYPASS = 0.005
DEFAULT_MICRO_EPS = 0.0005
DEFAULT_GLOBAL_RATE_PER_S = 20.0
DEFAULT_GLOBAL_BURST = 40.0

DEFAULT_WS_MAX_FRAME_BYTES = 1 * 1024 * 1024
DEFAULT_WS_MAX_QUEUE = 64
DEFAULT_IDLE_WATCHDOG_S = 60.0
DEFAULT_KEEPALIVE_INTERVAL_S = 2.0
DEFAULT_PONG_TIMEOUT_S = 2.0
DEFAULT_HEARTBEAT_INTERVAL_S = 2.0
DEFAULT_UPDATE_ACK_TIMEOUT_S = 5.0
DEFAULT_UPDATE_ERROR_COOLDOWN_S = 5.0
DEFAULT_RESYNC_FALLBACK_TIMEOUT_S = 2.0
DEFAULT_SEQ_GAP_ESCALATION_COUNT = 3
DEFAULT_SEQ_GAP_ESCALATION_WINDOW_S = 30.0
DEFAULT_INITIAL_BACKOFF_S = 1.0
DEFAULT_MAX_BACKOFF_S = 60.0

_PRICE_SCALE = 10_000
_MIN_TICK = 1
_MAX_TICK = 9_999
_SIZE_EPS = 1e-9

_MONTH_ABBR = {
    "JAN": 1,
    "FEB": 2,
    "MAR": 3,
    "APR": 4,
    "MAY": 5,
    "JUN": 6,
    "JUL": 7,
    "AUG": 8,
    "SEP": 9,
    "OCT": 10,
    "NOV": 11,
    "DEC": 12,
}
_EVENT_TICKER_DATE_RE = re.compile(r"-(\d{2})([A-Z]{3})(\d{2})[A-Z0-9]")
_POLY_SPREAD_RE = re.compile(r"(?:spread\s*:\s*)?(.+?)\s*\(\s*([+-]\d+(?:\.\d+)?)\s*\)", re.IGNORECASE)
_POLY_TOTAL_RE = re.compile(r"(?:o/u|over/under|total)\s*[:\s]*(\d+(?:\.\d+)?)", re.IGNORECASE)
_POLY_TOTAL_SLUG_RE = re.compile(r"-total-(\d+)(?:pt(\d+))?(?:$|-)", re.IGNORECASE)
_KALSHI_SPREAD_RE = re.compile(r"^(.+?)\s+wins\s+by\s+over\s+(\d+(?:\.\d+)?)\b", re.IGNORECASE)
_AMBIGUOUS_OU_RE = re.compile(r"\bover\s*[/&]\s*under\b|\bover\s+or\s+under\b", re.IGNORECASE)
_SPORT_PREFIX_RE = re.compile(r"^(nba|nfl|nhl|cfb|ncaaf|mlb|cbb|cwbb|wnba|mls|epl|ucl|ufc|atp|wta|itf|cs2|lol|dota|val)(?:[-_0-9]|$)")

# Canonical 32-team dictionaries mapping canonical code -> lowercase aliases.
_NFL_TEAMS: dict[str, tuple[str, ...]] = {
    "ARI": ("ari", "arizona", "cardinals", "arizona cardinals"),
    "ATL": ("atl", "atlanta", "falcons", "atlanta falcons"),
    "BAL": ("bal", "baltimore", "ravens", "baltimore ravens"),
    "BUF": ("buf", "buffalo", "bills", "buffalo bills"),
    "CAR": ("car", "carolina", "panthers", "carolina panthers"),
    "CHI": ("chi", "chicago", "bears", "chicago bears"),
    "CIN": ("cin", "cincinnati", "bengals", "cincinnati bengals"),
    "CLE": ("cle", "cleveland", "browns", "cleveland browns"),
    "DAL": ("dal", "dallas", "cowboys", "dallas cowboys"),
    "DEN": ("den", "denver", "broncos", "denver broncos"),
    "DET": ("det", "detroit", "lions", "detroit lions"),
    "GB": ("gb", "gnb", "green bay", "packers", "green bay packers"),
    "HOU": ("hou", "houston", "texans", "houston texans"),
    "IND": ("ind", "indianapolis", "colts", "indianapolis colts"),
    "JAX": ("jax", "jac", "jacksonville", "jaguars", "jacksonville jaguars"),
    "KC": ("kc", "kan", "kansas city", "chiefs", "kansas city chiefs"),
    "LV": ("lv", "lvr", "oak", "las vegas", "raiders", "las vegas raiders"),
    "LAC": ("lac", "los angeles c", "la c", "chargers", "los angeles chargers", "la chargers"),
    "LAR": ("lar", "los angeles r", "la r", "rams", "los angeles rams", "la rams"),
    "MIA": ("mia", "miami", "dolphins", "miami dolphins"),
    "MIN": ("min", "minnesota", "vikings", "minnesota vikings"),
    "NE": ("ne", "nwe", "new england", "patriots", "new england patriots"),
    "NO": ("no", "nor", "new orleans", "saints", "new orleans saints"),
    "NYG": ("nyg", "new york g", "ny g", "giants", "new york giants", "ny giants"),
    "NYJ": ("nyj", "new york j", "ny j", "jets", "new york jets", "ny jets"),
    "PHI": ("phi", "philadelphia", "eagles", "philadelphia eagles"),
    "PIT": ("pit", "pittsburgh", "steelers", "pittsburgh steelers"),
    "SF": ("sf", "sfo", "san francisco", "49ers", "san francisco 49ers", "niners"),
    "SEA": ("sea", "seattle", "seahawks", "seattle seahawks"),
    "TB": ("tb", "tam", "tampa bay", "buccaneers", "tampa bay buccaneers", "bucs"),
    "TEN": ("ten", "tennessee", "titans", "tennessee titans"),
    "WAS": ("was", "wsh", "washington", "commanders", "washington commanders"),
}

_NHL_TEAMS: dict[str, tuple[str, ...]] = {
    "ANA": ("ana", "anaheim", "ducks", "anaheim ducks"),
    "BOS": ("bos", "boston", "bruins", "boston bruins"),
    "BUF": ("buf", "buffalo", "sabres", "buffalo sabres"),
    "CAR": ("car", "carolina", "hurricanes", "carolina hurricanes"),
    "CBJ": ("cbj", "columbus", "blue jackets", "columbus blue jackets"),
    "CGY": ("cgy", "cal", "calgary", "flames", "calgary flames"),
    "CHI": ("chi", "chicago", "blackhawks", "chicago blackhawks"),
    "COL": ("col", "colorado", "avalanche", "colorado avalanche"),
    "DAL": ("dal", "dallas", "stars", "dallas stars"),
    "DET": ("det", "detroit", "red wings", "detroit red wings"),
    "EDM": ("edm", "edmonton", "oilers", "edmonton oilers"),
    "FLA": ("fla", "florida", "panthers", "florida panthers"),
    "LA": ("la", "lak", "los angeles", "kings", "los angeles kings", "la kings"),
    "MIN": ("min", "minnesota", "wild", "minnesota wild"),
    "MTL": ("mtl", "mon", "montreal", "canadiens", "montreal canadiens"),
    "NJ": ("nj", "njd", "new jersey", "devils", "new jersey devils"),
    "NSH": ("nsh", "nas", "nashville", "predators", "nashville predators"),
    "NYI": ("nyi", "new york i", "ny i", "islanders", "new york islanders", "ny islanders"),
    "NYR": ("nyr", "new york r", "ny r", "rangers", "new york rangers", "ny rangers"),
    "OTT": ("ott", "ottawa", "senators", "ottawa senators"),
    "PHI": ("phi", "philadelphia", "flyers", "philadelphia flyers"),
    "PIT": ("pit", "pittsburgh", "penguins", "pittsburgh penguins"),
    "SEA": ("sea", "seattle", "kraken", "seattle kraken"),
    "SJ": ("sj", "sjs", "san jose", "sharks", "san jose sharks"),
    "STL": ("stl", "st louis", "saint louis", "blues", "st louis blues"),
    "TB": ("tb", "tbl", "tampa bay", "lightning", "tampa bay lightning"),
    "TOR": ("tor", "toronto", "maple leafs", "toronto maple leafs"),
    "UTA": ("uta", "utah", "mammoth", "utah mammoth", "utah hockey club"),
    "VAN": ("van", "vancouver", "canucks", "vancouver canucks"),
    "VGK": ("vgk", "las vegas", "vegas", "golden knights", "vegas golden knights"),
    "WPG": ("wpg", "win", "winnipeg", "jets", "winnipeg jets"),
    "WSH": ("wsh", "was", "washington", "capitals", "washington capitals"),
}


def _build_alias_index(table: Mapping[str, tuple[str, ...]]) -> dict[str, str]:
    idx: dict[str, str] = {}
    for code, aliases in table.items():
        idx[code.lower()] = code
        for alias in aliases:
            norm = _norm_text(alias)
            if norm:
                idx[norm] = code
    return idx


def _norm_text(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    text = raw.lower().replace("&", " and ").replace("’", "'")
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


_NFL_ALIAS_INDEX = _build_alias_index(_NFL_TEAMS)
_NHL_ALIAS_INDEX = _build_alias_index(_NHL_TEAMS)
_CFB_STOP_WORDS = frozenset({"the", "of", "university", "college", "wins", "win", "game", "match", "by", "over"})


# ─── Auth & RSA-PSS SHA-256 signing ─────────────────────────────────────────


def _normalize_pem_text(raw_secret: str) -> bytes:
    cleaned = raw_secret.strip()
    if (cleaned.startswith('"') and cleaned.endswith('"')) or (cleaned.startswith("'") and cleaned.endswith("'")):
        cleaned = cleaned[1:-1].strip()
    cleaned = cleaned.replace("\\r\\n", "\n").replace("\\n", "\n").replace("\r\n", "\n")
    return cleaned.encode("utf-8")


def load_kalshi_private_key(pem_text: str) -> rsa.RSAPrivateKey:
    """Parse an RSA private key PEM (normalizing escaped newlines).
    Raises `ValueError` with a static code only (never echoes key material)."""
    if not isinstance(pem_text, str) or not pem_text.strip():
        raise ValueError("kalshi_pem_empty")
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
    except ImportError:
        raise ValueError("kalshi_cryptography_missing") from None
    try:
        loaded = serialization.load_pem_private_key(_normalize_pem_text(pem_text), password=None)
    except Exception:  # noqa: BLE001 - never leak PEM/parser exception details
        raise ValueError("kalshi_pem_invalid") from None
    if not isinstance(loaded, rsa.RSAPrivateKey):
        raise ValueError("kalshi_key_not_rsa")
    return loaded


def sign_kalshi_request(private_key: rsa.RSAPrivateKey, timestamp_ms: str, method: str, path: str) -> str:
    """Sign `<timestamp_ms><METHOD><path>` (no query string) using RSA-PSS SHA-256."""
    try:
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding
    except ImportError:
        raise ValueError("kalshi_cryptography_missing") from None
    message = f"{timestamp_ms}{method.upper()}{path}".encode("utf-8")
    signature = private_key.sign(
        message,
        padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=padding.PSS.DIGEST_LENGTH),
        hashes.SHA256(),
    )
    return base64.b64encode(signature).decode("ascii")


def build_kalshi_auth_headers(
    api_key: str,
    private_key: rsa.RSAPrivateKey,
    method: str,
    url: str,
    *,
    now_ms: Optional[int] = None,
) -> dict[str, str]:
    parsed = urlparse(url)
    ts_ms = str(now_ms if now_ms is not None else int(time.time() * 1_000))
    sig = sign_kalshi_request(private_key, ts_ms, method, parsed.path)
    return {
        "KALSHI-ACCESS-KEY": api_key,
        "KALSHI-ACCESS-TIMESTAMP": ts_ms,
        "KALSHI-ACCESS-SIGNATURE": sig,
    }


# ─── Strict sd=1s sport filter & deterministic matcher ─────────────────────


@dataclass(frozen=True)
class PolySportsCandidate:
    condition_id: str
    sport: str
    sports_market_type: str
    slug: str
    event_slug: str
    event_title: str
    question: str
    outcomes: tuple[str, str]
    game_start_s: float
    end_date: Optional[str]


@dataclass(frozen=True)
class KalshiEventMarket:
    ticker: str
    event_ticker: str
    series_ticker: str
    status: str
    event_title: str
    event_sub_title: str
    title: str
    yes_sub_title: str
    floor_strike: Optional[float]
    expected_expiration_s: Optional[float]
    close_time_s: Optional[float]


@dataclass(frozen=True)
class KalshiSportsMatch:
    condition_id: str
    kalshi_ticker: str
    series_ticker: str
    event_ticker: str
    sport: str
    market_type: str
    inverted: bool


def _extract_sport_token(raw: Any) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    norm = raw.strip().lower()
    if not norm:
        return None
    m = _SPORT_PREFIX_RE.match(norm)
    if not m:
        return None
    tok = m.group(1)
    return "cfb" if tok == "ncaaf" else tok


def classify_sd1s_sport(meta: Mapping[str, Any]) -> tuple[Optional[str], str]:
    """Return `(sport, reason)`. Allows strictly `sd=1s` NFL/CFB/NHL,
    explicitly excludes `sd=0s` NBA, and fails closed on disagreement."""
    detected: set[str] = set()
    for field in ("series_slug", "event_slug", "slug"):
        tok = _extract_sport_token(meta.get(field))
        if tok is not None:
            detected.add(tok)
    if not detected:
        return None, "unsupported_sport"
    if len(detected) > 1:
        return None, "ambiguous_sport"
    sport = next(iter(detected))
    if sport in EXCLUDED_SD0S_SPORTS:
        return None, "excluded_sd0s_nba"
    if sport in ALLOWED_SD1S_SPORTS:
        return sport, "ok"
    return None, "unsupported_sport"


def extract_poly_sd1s_candidates(held_sports: list[Mapping[str, Any]]) -> tuple[list[PolySportsCandidate], int, int]:
    """Filter `slate.held_sports_metadata()` to eligible `sd=1s` candidates.
    Returns `(candidates, excluded_sd0s, skipped_other)`."""
    candidates: list[PolySportsCandidate] = []
    excluded_sd0s = 0
    skipped_other = 0
    for item in held_sports:
        if not isinstance(item, Mapping):
            skipped_other += 1
            continue
        cid = item.get("condition_id")
        meta = item.get("meta")
        if not isinstance(cid, str) or not cid.startswith("0x") or not isinstance(meta, Mapping):
            skipped_other += 1
            continue
        sport, reason = classify_sd1s_sport(meta)
        if sport is None:
            if reason == "excluded_sd0s_nba":
                excluded_sd0s += 1
            else:
                skipped_other += 1
            continue
        mtype = meta.get("sports_market_type")
        if not isinstance(mtype, str) or mtype not in KALSHI_SD1S_SERIES_BY_SPORT[sport]:
            skipped_other += 1
            continue
        outcomes = meta.get("outcomes")
        if (
            not isinstance(outcomes, (list, tuple))
            or len(outcomes) != 2
            or not all(isinstance(o, str) and o.strip() for o in outcomes)
        ):
            skipped_other += 1
            continue
        game_start_s = meta.get("game_start_s")
        if isinstance(game_start_s, bool) or not isinstance(game_start_s, (int, float)) or not math.isfinite(game_start_s):
            skipped_other += 1
            continue
        slug = meta.get("slug") if isinstance(meta.get("slug"), str) else ""
        ev_slug = meta.get("event_slug") if isinstance(meta.get("event_slug"), str) else slug
        ev_title = meta.get("event_title") if isinstance(meta.get("event_title"), str) else ""
        question = meta.get("question") if isinstance(meta.get("question"), str) else ""
        end_date = meta.get("end_date") if isinstance(meta.get("end_date"), str) else None
        candidates.append(
            PolySportsCandidate(
                condition_id=cid.lower(),
                sport=sport,
                sports_market_type=mtype,
                slug=slug.strip(),
                event_slug=ev_slug.strip(),
                event_title=ev_title.strip(),
                question=question.strip(),
                outcomes=(outcomes[0].strip(), outcomes[1].strip()),
                game_start_s=float(game_start_s),
                end_date=end_date,
            )
        )
    return candidates, excluded_sd0s, skipped_other


def _parse_event_ticker_date(event_ticker: str) -> Optional[datetime]:
    m = _EVENT_TICKER_DATE_RE.search(event_ticker.upper())
    if not m:
        return None
    yy, mon_s, dd = m.group(1), m.group(2), m.group(3)
    month = _MONTH_ABBR.get(mon_s)
    if month is None:
        return None
    try:
        return datetime(2000 + int(yy), month, int(dd), tzinfo=timezone.utc)
    except ValueError:
        return None


def parse_kalshi_events_payload(raw_bytes: bytes, series_ticker: str) -> list[KalshiEventMarket]:
    """Decode slim Kalshi `/events?with_nested_markets=true` response."""
    body = json.loads(raw_bytes)
    if not isinstance(body, dict):
        raise ValueError("kalshi_events_not_object")
    events = body.get("events")
    if not isinstance(events, list):
        raise ValueError("kalshi_events_missing_list")
    expected_series = series_ticker.strip().upper()
    out: list[KalshiEventMarket] = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        ev_ticker = ev.get("event_ticker")
        if not isinstance(ev_ticker, str) or not ev_ticker.strip():
            continue
        ev_series = ev.get("series_ticker") if isinstance(ev.get("series_ticker"), str) and ev.get("series_ticker").strip() else expected_series
        ev_title = ev.get("title") if isinstance(ev.get("title"), str) else ""
        ev_sub = ev.get("sub_title") if isinstance(ev.get("sub_title"), str) else ""
        markets = ev.get("markets")
        if not isinstance(markets, list):
            continue
        for m in markets:
            if not isinstance(m, dict):
                continue
            status = m.get("status") if isinstance(m.get("status"), str) else ""
            if status not in ("active", "open"):
                continue
            ticker = m.get("ticker")
            if not isinstance(ticker, str) or not ticker.strip():
                continue
            out.append(
                KalshiEventMarket(
                    ticker=ticker.strip().upper(),
                    event_ticker=ev_ticker.strip().upper(),
                    series_ticker=ev_series.strip().upper(),
                    status=status,
                    event_title=ev_title.strip(),
                    event_sub_title=ev_sub.strip(),
                    title=m.get("title").strip() if isinstance(m.get("title"), str) else "",
                    yes_sub_title=m.get("yes_sub_title").strip() if isinstance(m.get("yes_sub_title"), str) else "",
                    floor_strike=_to_finite_num(m.get("floor_strike")),
                    expected_expiration_s=parse_ts(m.get("expected_expiration_time")),
                    close_time_s=parse_ts(m.get("close_time")),
                )
            )
    return out


def _resolve_pro_team(sport: str, raw: str) -> Optional[str]:
    norm = _norm_text(raw)
    if not norm:
        return None
    idx = _NFL_ALIAS_INDEX if sport == "nfl" else _NHL_ALIAS_INDEX
    if norm in idx:
        return idx[norm]
    # Remove trailing "wins" / "win" only (never drop city/mascot qualifiers).
    trimmed = re.sub(r"\s+(?:wins|win)$", "", norm).strip()
    if trimmed in idx:
        return idx[trimmed]
    return None


def _cfb_norm(raw: str) -> str:
    norm = _norm_text(raw)
    if not norm:
        return ""
    tokens = [t for t in norm.split() if t not in _CFB_STOP_WORDS]
    return " ".join(tokens)


def _cfb_teams_match(a: str, b: str) -> bool:
    na = _cfb_norm(a)
    nb = _cfb_norm(b)
    if not na or not nb:
        return False
    return na == nb


def _split_vs_pair(text: str) -> Optional[tuple[str, str]]:
    before_colon = text.split(":", 1)[0]
    cleaned = re.sub(r"\?+$", "", before_colon).strip()
    parts = re.split(r"\s+(?:vs\.?|@|at)\s+", cleaned, flags=re.IGNORECASE)
    if len(parts) != 2:
        return None
    left, right = parts[0].strip(), parts[1].strip()
    if not left or not right:
        return None
    return left, right


def _slug_team_codes(event_slug: str, sport: str) -> Optional[tuple[str, str]]:
    parts = event_slug.lower().split("-")
    if len(parts) < 3:
        return None
    prefix = parts[0]
    if prefix == "ncaaf":
        prefix = "cfb"
    if prefix != sport:
        return None
    c1, c2 = parts[1], parts[2]
    if not c1 or not c2:
        return None
    if sport in ("nfl", "nhl"):
        t1 = _resolve_pro_team(sport, c1)
        t2 = _resolve_pro_team(sport, c2)
        if not t1 or not t2 or t1 == t2:
            return None
        return t1, t2
    return c1.upper(), c2.upper()


def _resolve_poly_pair(poly: PolySportsCandidate) -> Optional[tuple[str, str]]:
    """Resolve the exact two-team canonical pair for a Polymarket market."""
    if poly.sport in ("nfl", "nhl"):
        slug_pair = _slug_team_codes(poly.event_slug or poly.slug, poly.sport)
        title_src = poly.event_title or (poly.question if poly.sports_market_type == "moneyline" else "")
        title_parts = _split_vs_pair(title_src) if title_src else None
        title_pair: Optional[tuple[str, str]] = None
        if title_parts is not None:
            t0 = _resolve_pro_team(poly.sport, title_parts[0])
            t1 = _resolve_pro_team(poly.sport, title_parts[1])
            if not t0 or not t1 or t0 == t1:
                return None
            title_pair = (t0, t1)
        if slug_pair is not None and title_pair is not None:
            if frozenset(slug_pair) != frozenset(title_pair):
                return None
            return slug_pair
        if slug_pair is not None:
            return slug_pair
        if title_pair is not None:
            return title_pair
        return None

    # CFB: require explicit two-team title (or moneyline outcomes) to avoid guessing abbreviations.
    title_src = poly.event_title or (poly.question if poly.sports_market_type == "moneyline" else "")
    title_parts = _split_vs_pair(title_src) if title_src else None
    if title_parts is not None:
        return _cfb_norm(title_parts[0]), _cfb_norm(title_parts[1])
    if poly.sports_market_type == "moneyline":
        a, b = _cfb_norm(poly.outcomes[0]), _cfb_norm(poly.outcomes[1])
        if a and b and a != b and {a, b} != {"yes", "no"}:
            return a, b
    return None


def _resolve_kalshi_pair(sport: str, k: KalshiEventMarket) -> Optional[tuple[str, str]]:
    parts = _split_vs_pair(k.event_title)
    if parts is None:
        return None
    if sport in ("nfl", "nhl"):
        t0 = _resolve_pro_team(sport, parts[0])
        t1 = _resolve_pro_team(sport, parts[1])
        if not t0 or not t1 or t0 == t1:
            return None
        return t0, t1
    a, b = _cfb_norm(parts[0]), _cfb_norm(parts[1])
    if not a or not b or a == b:
        return None
    return a, b


def _pair_matches(sport: str, p_pair: tuple[str, str], k_pair: tuple[str, str]) -> bool:
    if sport in ("nfl", "nhl"):
        return frozenset(p_pair) == frozenset(k_pair)
    return (
        (_cfb_teams_match(p_pair[0], k_pair[0]) and _cfb_teams_match(p_pair[1], k_pair[1]))
        or (_cfb_teams_match(p_pair[0], k_pair[1]) and _cfb_teams_match(p_pair[1], k_pair[0]))
    )


def _timestamp_in_window(poly: PolySportsCandidate, k: KalshiEventMarket) -> bool:
    ref_s = k.expected_expiration_s if k.expected_expiration_s is not None else k.close_time_s
    if ref_s is None:
        return False
    if not (poly.game_start_s - 6 * 3600.0 <= ref_s <= poly.game_start_s + 18 * 3600.0):
        return False
    ticker_dt = _parse_event_ticker_date(k.event_ticker)
    if ticker_dt is not None:
        game_dt = datetime.fromtimestamp(poly.game_start_s, timezone.utc)
        game_day = datetime(game_dt.year, game_dt.month, game_dt.day, tzinfo=timezone.utc)
        if abs((ticker_dt - game_day).days) > 1:
            return False
    return True


def _team_eq(sport: str, a: str, b: str) -> bool:
    if sport in ("nfl", "nhl"):
        ta = _resolve_pro_team(sport, a)
        tb = _resolve_pro_team(sport, b)
        return ta is not None and ta == tb
    return _cfb_teams_match(a, b)


def _detect_total_yes_side(k: KalshiEventMarket) -> Optional[str]:
    for text in (k.yes_sub_title, k.title):
        lower = text.strip().lower()
        if not lower or _AMBIGUOUS_OU_RE.search(lower):
            continue
        has_over = re.search(r"\bover\b", lower) is not None
        has_under = re.search(r"\bunder\b", lower) is not None
        if has_over and not has_under:
            return "over"
        if has_under and not has_over:
            return "under"
    return None


def _extract_poly_total_line(poly: PolySportsCandidate) -> Optional[float]:
    m = _POLY_TOTAL_RE.search(poly.question)
    if m:
        return _to_finite_num(m.group(1))
    ms = _POLY_TOTAL_SLUG_RE.search(poly.slug)
    if ms:
        whole = ms.group(1)
        frac = ms.group(2)
        return _to_finite_num(f"{whole}.{frac}" if frac else whole)
    return None


def _extract_poly_spread(poly: PolySportsCandidate) -> Optional[tuple[str, float]]:
    """Return `(favorite_team_raw, positive_line)` or `None` if ambiguous."""
    m = _POLY_SPREAD_RE.search(poly.question)
    if not m:
        return None
    raw_team = m.group(1).strip()
    raw_line = _to_finite_num(m.group(2))
    if raw_line is None or raw_line == 0:
        return None
    if raw_line < 0:
        return raw_team, abs(raw_line)
    # Positive handicap on Polymarket means raw_team is the underdog; favorite is the other outcome.
    if _team_eq(poly.sport, raw_team, poly.outcomes[0]):
        return poly.outcomes[1], abs(raw_line)
    if _team_eq(poly.sport, raw_team, poly.outcomes[1]):
        return poly.outcomes[0], abs(raw_line)
    return None


def _score_pair(poly: PolySportsCandidate, k: KalshiEventMarket) -> Optional[KalshiSportsMatch]:
    if poly.sport not in ALLOWED_SD1S_SPORTS:
        return None
    expected_series = KALSHI_SD1S_SERIES_BY_SPORT.get(poly.sport, {}).get(poly.sports_market_type)
    if not expected_series or k.series_ticker != expected_series or k.status not in ("active", "open"):
        return None
    if not _timestamp_in_window(poly, k):
        return None

    p_pair = _resolve_poly_pair(poly)
    k_pair = _resolve_kalshi_pair(poly.sport, k)
    if p_pair is None or k_pair is None or not _pair_matches(poly.sport, p_pair, k_pair):
        return None

    o0, o1 = poly.outcomes[0], poly.outcomes[1]
    if poly.sports_market_type == "moneyline":
        suffix = k.ticker.rsplit("-", 1)[-1].strip()
        yes_sub = k.yes_sub_title
        if not suffix or not yes_sub:
            return None
        if poly.sport in ("nfl", "nhl"):
            s_code = _resolve_pro_team(poly.sport, suffix)
            y_code = _resolve_pro_team(poly.sport, yes_sub)
            if not s_code or not y_code or s_code != y_code:
                return None
            yes_team = y_code
        else:
            # CFB tickers carry abbreviated suffixes (e.g. VT); match yes_sub_title strictly
            # against one of the two teams and ensure suffix aligns with event_ticker team pair.
            if not (_cfb_teams_match(yes_sub, k_pair[0]) or _cfb_teams_match(yes_sub, k_pair[1])):
                return None
            ev_tail = k.event_ticker.rsplit("-", 1)[-1].upper()
            if suffix.upper() not in ev_tail:
                return None
            yes_team = yes_sub
        hit0 = _team_eq(poly.sport, yes_team, o0)
        hit1 = _team_eq(poly.sport, yes_team, o1)
        if hit0 == hit1:
            return None
        return KalshiSportsMatch(
            condition_id=poly.condition_id,
            kalshi_ticker=k.ticker,
            series_ticker=k.series_ticker,
            event_ticker=k.event_ticker,
            sport=poly.sport,
            market_type=poly.sports_market_type,
            inverted=hit1,
        )

    if poly.sports_market_type == "spreads":
        poly_spread = _extract_poly_spread(poly)
        if poly_spread is None:
            return None
        fav_raw, poly_line = poly_spread
        k_match = _KALSHI_SPREAD_RE.search(k.yes_sub_title) or _KALSHI_SPREAD_RE.search(k.title)
        if not k_match:
            return None
        k_fav_raw = k_match.group(1).strip()
        k_line = k.floor_strike if k.floor_strike is not None else _to_finite_num(k_match.group(2))
        if k_line is None or abs(abs(k_line) - poly_line) >= 0.01:
            return None
        if not _team_eq(poly.sport, k_fav_raw, fav_raw):
            return None
        hit0 = _team_eq(poly.sport, fav_raw, o0)
        hit1 = _team_eq(poly.sport, fav_raw, o1)
        if hit0 == hit1:
            return None
        return KalshiSportsMatch(
            condition_id=poly.condition_id,
            kalshi_ticker=k.ticker,
            series_ticker=k.series_ticker,
            event_ticker=k.event_ticker,
            sport=poly.sport,
            market_type=poly.sports_market_type,
            inverted=hit1,
        )

    if poly.sports_market_type == "totals":
        poly_line = _extract_poly_total_line(poly)
        if poly_line is None or k.floor_strike is None or abs(k.floor_strike - poly_line) >= 0.01:
            return None
        yes_side = _detect_total_yes_side(k)
        if yes_side is None:
            return None
        o0l, o1l = o0.lower(), o1.lower()
        if o0l.startswith("over") and o1l.startswith("under"):
            inverted = yes_side != "over"
        elif o0l.startswith("under") and o1l.startswith("over"):
            inverted = yes_side != "under"
        else:
            return None
        return KalshiSportsMatch(
            condition_id=poly.condition_id,
            kalshi_ticker=k.ticker,
            series_ticker=k.series_ticker,
            event_ticker=k.event_ticker,
            sport=poly.sport,
            market_type=poly.sports_market_type,
            inverted=inverted,
        )

    return None


def match_polymarket_to_kalshi_sd1s(
    poly_candidates: list[PolySportsCandidate],
    kalshi_markets: list[KalshiEventMarket],
    *,
    max_markets: int = DEFAULT_MAX_MARKETS,
    sticky_condition_ids: Optional[set[str]] = None,
) -> dict[str, KalshiSportsMatch]:
    """Fail-closed bidirectional 1:1 matcher with sticky-first deterministic cap.

    For `*GAME` moneylines, if exactly one Kalshi `event_ticker` produces the
    complementary pair `(inverted=False, inverted=True)`, picks `inverted=False`.
    All other ambiguities fail closed.
    """
    by_series: dict[str, list[KalshiEventMarket]] = {}
    for k in kalshi_markets:
        by_series.setdefault(k.series_ticker, []).append(k)

    by_poly: dict[str, list[KalshiSportsMatch]] = {}
    for poly in poly_candidates:
        expected_series = KALSHI_SD1S_SERIES_BY_SPORT.get(poly.sport, {}).get(poly.sports_market_type)
        if not expected_series:
            continue
        hits: list[KalshiSportsMatch] = []
        for k in by_series.get(expected_series, ()):
            m = _score_pair(poly, k)
            if m is not None:
                hits.append(m)
        if not hits:
            continue
        if poly.sports_market_type == "moneyline" and len(hits) == 2:
            if (
                hits[0].event_ticker == hits[1].event_ticker
                and {hits[0].inverted, hits[1].inverted} == {False, True}
            ):
                chosen = hits[0] if not hits[0].inverted else hits[1]
                by_poly[poly.condition_id] = [chosen]
                continue
        if len(hits) == 1:
            by_poly[poly.condition_id] = hits

    # Enforce reverse uniqueness: a Kalshi ticker must map to exactly one Polymarket condition_id.
    by_ticker: dict[str, list[KalshiSportsMatch]] = {}
    for hits in by_poly.values():
        match = hits[0]
        by_ticker.setdefault(match.kalshi_ticker, []).append(match)

    unique: dict[str, KalshiSportsMatch] = {}
    for cid, hits in by_poly.items():
        match = hits[0]
        if len(by_ticker.get(match.kalshi_ticker, ())) == 1:
            unique[cid] = match

    if len(unique) <= max_markets:
        return unique

    sticky = sticky_condition_ids or set()
    ordered = sorted(unique.keys(), key=lambda c: (0 if c in sticky else 1, c))
    return {c: unique[c] for c in ordered[: max(0, max_markets)]}


# ─── Bounded orderbook state & Stoikov micro-price ──────────────────────────


@dataclass(frozen=True)
class KalshiTopOfBook:
    best_bid: float
    best_ask: float
    best_bid_size: float
    best_ask_size: float
    mid: float
    micro_price: float
    spread_cents: float


def _parse_price_tick(raw_dollars: Any, *, cents: bool = False) -> Optional[int]:
    val = _to_finite_num(raw_dollars)
    if val is None:
        return None
    dollars = val / 100.0 if cents else val
    if not (0.0 < dollars < 1.0):
        return None
    tick = round(dollars * _PRICE_SCALE)
    if _MIN_TICK <= tick <= _MAX_TICK:
        return tick
    return None


def _parse_size(raw: Any) -> Optional[float]:
    val = _to_finite_num(raw)
    if val is None or val < 0.0:
        return None
    return val


def _apply_bounded_bid_level(levels: dict[int, float], tick: int, qty: float, max_levels: int) -> None:
    if qty <= _SIZE_EPS:
        levels.pop(tick, None)
        return
    if tick in levels:
        levels[tick] = qty
        return
    if len(levels) < max_levels:
        levels[tick] = qty
        return
    # Retain highest `max_levels` bid ticks on both `yes_bids` and `no_bids`
    # so best YES bid (max yes_bids) and best YES ask (1 - max no_bids) stay exact.
    floor_tick = min(levels)
    if tick <= floor_tick:
        return
    levels.pop(floor_tick, None)
    levels[tick] = qty


def _extract_snapshot_side(msg: Mapping[str, Any], side: str) -> tuple[list[tuple[int, float]], bool]:
    """Return `(levels, found)` trying `*_dollars_fp`, `*_dollars`, then legacy cents."""
    for key, is_cents in ((f"{side}_dollars_fp", False), (f"{side}_dollars", False), (side, True)):
        raw = msg.get(key)
        if not isinstance(raw, list):
            continue
        parsed: list[tuple[int, float]] = []
        for entry in raw:
            if not isinstance(entry, (list, tuple)) or len(entry) != 2:
                continue
            tick = _parse_price_tick(entry[0], cents=is_cents)
            qty = _parse_size(entry[1])
            if tick is not None and qty is not None and qty > _SIZE_EPS:
                parsed.append((tick, qty))
        return parsed, True
    return [], False


class KalshiOrderbookState:
    """Bounded per-market integer-tick book retaining highest `max_levels` ticks per side."""

    def __init__(self, max_levels: int = MAX_LEVELS_PER_SIDE) -> None:
        self.max_levels = max(1, max_levels)
        self.yes_bids: dict[int, float] = {}
        self.no_bids: dict[int, float] = {}
        self.has_snapshot = False

    def apply_snapshot(self, msg: Mapping[str, Any]) -> None:
        yes_levels, _ = _extract_snapshot_side(msg, "yes")
        no_levels, _ = _extract_snapshot_side(msg, "no")
        yes_map: dict[int, float] = {}
        no_map: dict[int, float] = {}
        for tick, qty in yes_levels:
            _apply_bounded_bid_level(yes_map, tick, qty, self.max_levels)
        for tick, qty in no_levels:
            _apply_bounded_bid_level(no_map, tick, qty, self.max_levels)
        self.yes_bids = yes_map
        self.no_bids = no_map
        self.has_snapshot = True

    def apply_delta(self, msg: Mapping[str, Any]) -> bool:
        """Apply incremental delta. Returns `False` if called before snapshot."""
        if not self.has_snapshot:
            return False
        side = msg.get("side")
        if side not in ("yes", "no"):
            return True
        if msg.get("price_dollars") is not None:
            tick = _parse_price_tick(msg.get("price_dollars"), cents=False)
        else:
            tick = _parse_price_tick(msg.get("price"), cents=True)
        delta_raw = msg.get("delta_fp") if msg.get("delta_fp") is not None else msg.get("delta")
        delta = _to_finite_num(delta_raw)
        if tick is None or delta is None:
            return True
        levels = self.yes_bids if side == "yes" else self.no_bids
        next_qty = levels.get(tick, 0.0) + delta
        _apply_bounded_bid_level(levels, tick, next_qty, self.max_levels)
        return True

    def top_of_book(self, *, inverted: bool = False) -> Optional[KalshiTopOfBook]:
        if not self.yes_bids or not self.no_bids:
            return None
        best_yes_tick = max(self.yes_bids)
        best_no_tick = max(self.no_bids)
        yes_bid_size = self.yes_bids[best_yes_tick]
        yes_ask_size = self.no_bids[best_no_tick]
        if (
            not math.isfinite(yes_bid_size)
            or not math.isfinite(yes_ask_size)
            or yes_bid_size <= 0.0
            or yes_ask_size <= 0.0
            or (yes_bid_size + yes_ask_size) <= 0.0
        ):
            return None
        yes_bid = best_yes_tick / _PRICE_SCALE
        yes_ask = (_PRICE_SCALE - best_no_tick) / _PRICE_SCALE
        if not (0.0 < yes_bid < yes_ask < 1.0):
            return None
        yes_mid = (yes_bid + yes_ask) / 2.0
        yes_micro = (yes_bid * yes_ask_size + yes_ask * yes_bid_size) / (yes_bid_size + yes_ask_size)
        if inverted:
            best_bid = round(1.0 - yes_ask, 4)
            best_ask = round(1.0 - yes_bid, 4)
            bid_sz = round(yes_ask_size, 2)
            ask_sz = round(yes_bid_size, 2)
            mid = round(1.0 - yes_mid, 6)
            micro = round(1.0 - yes_micro, 6)
        else:
            best_bid = round(yes_bid, 4)
            best_ask = round(yes_ask, 4)
            bid_sz = round(yes_bid_size, 2)
            ask_sz = round(yes_ask_size, 2)
            mid = round(yes_mid, 6)
            micro = round(yes_micro, 6)
        spread_cents = round((best_ask - best_bid) * 100.0, 4)
        return KalshiTopOfBook(
            best_bid=best_bid,
            best_ask=best_ask,
            best_bid_size=bid_sz,
            best_ask_size=ask_sz,
            mid=mid,
            micro_price=micro,
            spread_cents=spread_cents,
        )


class _TokenBucket:
    def __init__(self, rate_per_s: float, burst: float, mono: Callable[[], float]) -> None:
        self._rate = max(0.0, rate_per_s)
        self._capacity = max(1.0, burst)
        self._tokens = self._capacity
        self._mono = mono
        self._last = mono()

    def allow(self) -> bool:
        now = self._mono()
        elapsed = max(0.0, now - self._last)
        self._last = now
        self._tokens = min(self._capacity, self._tokens + elapsed * self._rate)
        if self._tokens >= 1.0:
            self._tokens -= 1.0
            return True
        return False


def _strict_pos_int(raw: Any) -> Optional[int]:
    if type(raw) is int and raw > 0:
        return raw
    return None


def _parse_obs_time_ms(frame: Mapping[str, Any], msg: Mapping[str, Any]) -> Optional[int]:
    """Never fabricate from wall clock; return `None` when exchange timestamp is absent."""
    ts_ms = _strict_pos_int(msg.get("ts_ms"))
    if ts_ms is not None:
        return ts_ms
    raw_ts = msg.get("ts")
    if type(raw_ts) is int and raw_ts > 0:
        return raw_ts * 1_000 if raw_ts < 1_000_000_000_000 else raw_ts
    if isinstance(raw_ts, str):
        parsed_s = parse_ts(raw_ts)
        if parsed_s is not None and parsed_s > 0:
            return int(round(parsed_s * 1_000))
    return _strict_pos_int(frame.get("sending_ts_ms"))


class _KalshiRateLimitError(Exception):
    def __init__(self, retry_after_s: Optional[float] = None) -> None:
        super().__init__("kalshi_rate_limited")
        self.retry_after_s = retry_after_s


def _parse_retry_after_s(headers: Any, *, max_backoff_s: float) -> Optional[float]:
    if headers is None:
        return None
    raw = headers.get("retry-after") or headers.get("Retry-After")
    val = _to_finite_num(raw)
    if val is None or val <= 0.0:
        return None
    return max(1.0, min(max_backoff_s, val))


async def _read_bounded_kalshi_bytes(
    client: Any,
    url: str,
    headers: dict[str, str],
    max_bytes: int,
    *,
    max_backoff_s: float = DEFAULT_MAX_BACKOFF_S,
    label: str = "kalshi_events",
) -> bytes:
    """Stream authenticated Kalshi GET with per-request headers and HTTP 429 detection."""
    async with client.stream("GET", url, headers=headers) as response:
        status = getattr(response, "status_code", 200)
        if status == 429:
            raise _KalshiRateLimitError(
                _parse_retry_after_s(getattr(response, "headers", None), max_backoff_s=max_backoff_s)
            )
        response.raise_for_status()
        chunks: list[bytes] = []
        total = 0
        async for chunk in response.aiter_bytes():
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"{label}_response_exceeds_{max_bytes}")
            chunks.append(chunk)
        return b"".join(chunks)


def _valid_secure_url(url: str, expected_scheme: str) -> bool:
    parsed = urlparse(url)
    return parsed.scheme == expected_scheme and bool(parsed.netloc)


def _ws_headers_kwarg() -> str:
    try:
        import websockets

        params = inspect.signature(websockets.connect).parameters
        return "additional_headers" if "additional_headers" in params else "extra_headers"
    except Exception:  # noqa: BLE001
        return "additional_headers"


def _required_series_for_candidates(candidates: list[PolySportsCandidate]) -> list[str]:
    series: set[str] = set()
    for c in candidates:
        s = KALSHI_SD1S_SERIES_BY_SPORT.get(c.sport, {}).get(c.sports_market_type)
        if s:
            series.add(s)
    return sorted(series)


# ─── StreamingExternalSignalSource implementation ───────────────────────────


@dataclass(frozen=True)
class _LastEmit:
    mono: float
    bid_ticks: int
    ask_ticks: int
    micro_ticks: int


@dataclass(frozen=True)
class _PendingUpdate:
    cmd_id: int
    action: str
    tickers: tuple[str, ...]
    sid: int


class KalshiOrderbookSignalSource:
    """Streams authenticated Kalshi WS v2 `orderbook_delta` top-of-book & micro-price
    updates for held `sd=1s` NFL/CFB/NHL sports markets."""

    name = KALSHI_PROVIDER
    signal_type = KALSHI_SIGNAL_TYPE

    def __init__(
        self,
        *,
        api_key: str = "",
        private_key: Optional[rsa.RSAPrivateKey] = None,
        enabled: bool = False,
        reason: str = "credentials_missing",
        rest_url: str = DEFAULT_KALSHI_REST_URL,
        ws_url: str = DEFAULT_KALSHI_WS_URL,
        max_markets: int = DEFAULT_MAX_MARKETS,
        max_levels_per_side: int = MAX_LEVELS_PER_SIDE,
        reconcile_seconds: float = DEFAULT_RECONCILE_SECONDS,
        rest_max_bytes: int = DEFAULT_REST_MAX_BYTES,
        rest_timeout_s: float = DEFAULT_REST_TIMEOUT_S,
        min_emit_interval_ms: int = DEFAULT_MIN_EMIT_INTERVAL_MS,
        price_move_bypass: float = DEFAULT_PRICE_MOVE_BYPASS,
        micro_eps: float = DEFAULT_MICRO_EPS,
        global_rate_per_s: float = DEFAULT_GLOBAL_RATE_PER_S,
        global_burst: float = DEFAULT_GLOBAL_BURST,
        ws_max_frame_bytes: int = DEFAULT_WS_MAX_FRAME_BYTES,
        ws_max_queue: int = DEFAULT_WS_MAX_QUEUE,
        idle_watchdog_s: float = DEFAULT_IDLE_WATCHDOG_S,
        keepalive_interval_s: float = DEFAULT_KEEPALIVE_INTERVAL_S,
        pong_timeout_s: float = DEFAULT_PONG_TIMEOUT_S,
        heartbeat_interval_s: float = DEFAULT_HEARTBEAT_INTERVAL_S,
        update_ack_timeout_s: float = DEFAULT_UPDATE_ACK_TIMEOUT_S,
        update_error_cooldown_s: float = DEFAULT_UPDATE_ERROR_COOLDOWN_S,
        resync_fallback_timeout_s: float = DEFAULT_RESYNC_FALLBACK_TIMEOUT_S,
        seq_gap_escalation_count: int = DEFAULT_SEQ_GAP_ESCALATION_COUNT,
        seq_gap_escalation_window_s: float = DEFAULT_SEQ_GAP_ESCALATION_WINDOW_S,
        initial_backoff_s: float = DEFAULT_INITIAL_BACKOFF_S,
        max_backoff_s: float = DEFAULT_MAX_BACKOFF_S,
        client_factory: Optional[Callable[[], Any]] = None,
        ws_connector: Optional[Callable[[str, dict[str, str]], Any]] = None,
        wall_ms: Optional[Callable[[], int]] = None,
        mono: Optional[Callable[[], float]] = None,
        rng: Optional[Callable[[], float]] = None,
    ) -> None:
        self._api_key = api_key
        self._private_key = private_key
        self._enabled = bool(enabled and api_key and private_key is not None)
        self._reason = "" if self._enabled else reason
        self._rest_url = rest_url.rstrip("/")
        self._ws_url = ws_url
        self._max_markets = max(1, max_markets)
        self._max_levels = max(1, max_levels_per_side)
        self._reconcile_seconds = max(1.0, reconcile_seconds)
        self._rest_max_bytes = rest_max_bytes
        self._rest_timeout_s = rest_timeout_s
        self._min_emit_interval_s = max(0.0, min_emit_interval_ms / 1_000.0)
        self._price_move_bypass_ticks = max(0, round(price_move_bypass * _PRICE_SCALE))
        self._micro_eps_ticks = max(0, round(micro_eps * _PRICE_SCALE))
        self._ws_max_frame_bytes = ws_max_frame_bytes
        self._ws_max_queue = ws_max_queue
        self._idle_watchdog_s = idle_watchdog_s
        self._keepalive_interval_s = max(0.1, float(keepalive_interval_s))
        self._pong_timeout_s = max(0.1, float(pong_timeout_s))
        self._heartbeat_interval_s = max(0.1, float(heartbeat_interval_s))
        self._update_ack_timeout_s = max(0.1, float(update_ack_timeout_s))
        self._update_error_cooldown_s = max(0.0, float(update_error_cooldown_s))
        self._resync_fallback_timeout_s = max(0.1, float(resync_fallback_timeout_s))
        self._seq_gap_escalation_count = max(1, int(seq_gap_escalation_count))
        self._seq_gap_escalation_window_s = max(1.0, float(seq_gap_escalation_window_s))
        self._initial_backoff_s = initial_backoff_s
        self._max_backoff_s = max_backoff_s
        self._client_factory = client_factory
        self._ws_connector = ws_connector
        self._wall_ms = wall_ms or (lambda: int(time.time() * 1_000))
        self._mono = mono or time.monotonic
        self._rng = rng or random.random
        self._bucket = _TokenBucket(global_rate_per_s, global_burst, self._mono)

        self._slate: Any = None
        self._emit: Optional[Callable[[ExternalSignalRecord], bool]] = None
        self._is_under_pressure: Callable[[], bool] = lambda: False

        self._matches_by_ticker: dict[str, KalshiSportsMatch] = {}
        self._books: dict[str, KalshiOrderbookState] = {}
        self._last_emit: dict[str, _LastEmit] = {}

        self._ws: Any = None
        self._ws_state = "disabled" if not self._enabled else "idle"
        self._ws_backoff_s = initial_backoff_s
        self._connection_epoch = 0
        self._ws_opened_ms = 0
        self._last_live_mono: Optional[float] = None
        self._last_heartbeat_mono: Optional[float] = None
        self._sid: Optional[int] = None
        self._last_seq: Optional[int] = None
        self._subscribe_in_flight = False
        self._pending_update: Optional[_PendingUpdate] = None
        self._pending_update_deadline_mono: Optional[float] = None
        self._resyncing_sid: Optional[int] = None
        self._resync_unsub_cmd_id: Optional[int] = None
        self._resync_deadline_mono: Optional[float] = None
        self._resync_forced_close = False
        self._seq_gap_times_mono: list[float] = []
        self._add_error_cooldown_until_mono: dict[str, float] = {}
        self._delete_error_cooldown_until_mono: dict[str, float] = {}
        self._subscribed_tickers: set[str] = set()
        self._next_cmd_id = 1
        self._sub_lock = asyncio.Lock()
        self._matches_changed = asyncio.Event()
        self._tasks: list[asyncio.Task[None]] = []
        self._stopped = True
        self._rest_rate_limited = False
        self._rest_retry_after_s: Optional[float] = None

        self._excluded_sd0s = 0
        self._skipped_other = 0
        self._unmapped_frames = 0
        self._pre_snapshot_deltas = 0
        self._seq_gaps = 0
        self._ok_seq_noncontiguous = 0
        self._in_place_resyncs = 0
        self._update_timeouts = 0
        self._pong_timeouts = 0
        self._heartbeats_emitted = 0
        self._idle_timeouts = 0
        self._dropped_pressure = 0
        self._rate_limited = 0
        self._rest_429s = 0
        self._rest_errors = 0
        self._ws_errors = 0
        self._last_error: Optional[str] = None

    @classmethod
    def from_environ(cls, environ: Mapping[str, str]) -> KalshiOrderbookSignalSource:
        if not external_signals_enabled(environ):
            log.info(
                "kalshi orderbook signal disabled",
                extra={"event": EVENT_EXTERNAL_SIGNAL_DISABLED, "provider": KALSHI_PROVIDER, "reason": "disabled_by_env"},
            )
            return cls(enabled=False, reason="disabled_by_env")
        api_key = (environ.get("KALSHI_API_KEY") or "").strip()
        api_secret = environ.get("KALSHI_API_SECRET") or ""
        if not api_key or not api_secret.strip():
            log.info(
                "kalshi orderbook signal disabled",
                extra={"event": EVENT_EXTERNAL_SIGNAL_DISABLED, "provider": KALSHI_PROVIDER, "reason": "credentials_missing"},
            )
            return cls(enabled=False, reason="credentials_missing")
        try:
            priv_key = load_kalshi_private_key(api_secret)
        except ValueError as exc:
            code = str(exc) if str(exc).startswith("kalshi_") else "kalshi_pem_invalid"
            log.warning(
                "kalshi orderbook signal disabled",
                extra={"event": EVENT_EXTERNAL_SIGNAL_DISABLED, "provider": KALSHI_PROVIDER, "reason": code},
            )
            return cls(
                enabled=False,
                reason="cryptography_missing" if code == "kalshi_cryptography_missing" else "invalid_credentials",
            )
        rest_url = (environ.get("KALSHI_REST_URL") or DEFAULT_KALSHI_REST_URL).strip() or DEFAULT_KALSHI_REST_URL
        ws_url = (environ.get("KALSHI_WS_URL") or DEFAULT_KALSHI_WS_URL).strip() or DEFAULT_KALSHI_WS_URL
        if not _valid_secure_url(rest_url, "https") or not _valid_secure_url(ws_url, "wss"):
            log.warning(
                "kalshi orderbook signal disabled",
                extra={"event": EVENT_EXTERNAL_SIGNAL_DISABLED, "provider": KALSHI_PROVIDER, "reason": "invalid_config"},
            )
            return cls(enabled=False, reason="invalid_config")
        return cls(api_key=api_key, private_key=priv_key, enabled=True, reason="", rest_url=rest_url, ws_url=ws_url)

    def active_keys(self, slate: Any) -> list[str]:
        if slate is None or not hasattr(slate, "held_sports_metadata"):
            return []
        candidates, _, _ = extract_poly_sd1s_candidates(slate.held_sports_metadata())
        return sorted(c.condition_id for c in candidates)

    def start(
        self,
        *,
        slate: Any,
        emit: Callable[[ExternalSignalRecord], bool],
        is_under_pressure: Callable[[], bool],
    ) -> None:
        if not self._enabled or not self._stopped:
            return
        self._slate = slate
        self._emit = emit
        self._is_under_pressure = is_under_pressure
        self._stopped = False
        self._matches_changed = asyncio.Event()
        self._tasks = [
            asyncio.create_task(self._reconcile_loop(), name="kalshi-ob-reconcile"),
            asyncio.create_task(self._ws_loop(), name="kalshi-ob-ws"),
        ]

    async def stop(self) -> None:
        self._stopped = True
        self._matches_changed.set()
        ws = self._ws
        sid = self._sid
        self._ws = None
        tasks = list(self._tasks)
        self._tasks.clear()
        for task in tasks:
            task.cancel()
        if tasks:
            try:
                await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=2.0)
            except asyncio.TimeoutError:
                log.warning(
                    "kalshi orderbook tasks timed out during stop",
                    extra={
                        "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                        "provider": self.name,
                        "signal_type": self.signal_type,
                    },
                )
        if ws is not None:
            if sid is not None:
                cmd_id = self._next_cmd_id
                self._next_cmd_id += 1
                try:
                    await asyncio.wait_for(
                        self._send_json(ws, {"id": cmd_id, "cmd": "unsubscribe", "params": {"sids": [sid]}}),
                        timeout=1.0,
                    )
                except Exception:  # noqa: BLE001
                    pass
            try:
                await asyncio.wait_for(ws.close(), timeout=1.0)
            except Exception:  # noqa: BLE001
                pass
        self._reset_ws_state()
        self._seq_gap_times_mono.clear()
        self._matches_by_ticker.clear()
        self._books.clear()
        self._last_emit.clear()
        self._ws_state = "disabled" if not self._enabled else "stopped"

    def status(self) -> dict[str, Any]:
        return {
            "enabled": self._enabled,
            "reason": self._reason or None,
            "ws_state": self._ws_state,
            "matched_markets": len(self._matches_by_ticker),
            "tracked_books": len(self._books),
            "excluded_sd0s": self._excluded_sd0s,
            "skipped_other": self._skipped_other,
            "unmapped_frames": self._unmapped_frames,
            "pre_snapshot_deltas": self._pre_snapshot_deltas,
            "seq_gaps": self._seq_gaps,
            "ok_seq_noncontiguous": self._ok_seq_noncontiguous,
            "in_place_resyncs": self._in_place_resyncs,
            "update_timeouts": self._update_timeouts,
            "pong_timeouts": self._pong_timeouts,
            "heartbeats_emitted": self._heartbeats_emitted,
            "pending_update": self._pending_update.action if self._pending_update is not None else None,
            "resyncing": self._resyncing_sid is not None,
            "idle_timeouts": self._idle_timeouts,
            "dropped_pressure": self._dropped_pressure,
            "rate_limited": self._rate_limited,
            "rest_429s": self._rest_429s,
            "rest_errors": self._rest_errors,
            "ws_errors": self._ws_errors,
            "last_error": self._last_error,
        }

    def _clear_pending_update(self) -> None:
        self._pending_update = None
        self._pending_update_deadline_mono = None

    def _clear_resync_state(self) -> None:
        self._resyncing_sid = None
        self._resync_unsub_cmd_id = None
        self._resync_deadline_mono = None

    def _reset_ws_state(self) -> None:
        self._sid = None
        self._last_seq = None
        self._subscribe_in_flight = False
        self._clear_pending_update()
        self._clear_resync_state()
        self._add_error_cooldown_until_mono.clear()
        self._delete_error_cooldown_until_mono.clear()
        self._last_live_mono = None
        self._last_heartbeat_mono = None
        self._resync_forced_close = False
        self._subscribed_tickers.clear()

    def _open_http_client(self) -> Any:
        if self._client_factory is not None:
            return self._client_factory()
        import httpx

        return httpx.AsyncClient(
            timeout=self._rest_timeout_s,
            headers={"Accept": "application/json", "User-Agent": "CogniPoly-SidecarRecorder/1.0"},
        )

    async def reconcile_once(self) -> int:
        self._rest_rate_limited = False
        self._rest_retry_after_s = None
        if not self._enabled or self._slate is None or not hasattr(self._slate, "held_sports_metadata"):
            return 0
        held = self._slate.held_sports_metadata()
        candidates, excluded_sd0s, skipped_other = extract_poly_sd1s_candidates(held)
        self._excluded_sd0s = excluded_sd0s
        self._skipped_other = skipped_other
        if not candidates:
            await self._apply_matches({})
            return 0
        series_list = _required_series_for_candidates(candidates)
        if not series_list:
            await self._apply_matches({})
            return 0
        assert self._private_key is not None
        kalshi_markets: list[KalshiEventMarket] = []
        succeeded_series: set[str] = set()
        failed_series: set[str] = set()
        try:
            async with self._open_http_client() as client:
                for idx, series in enumerate(series_list):
                    qs = urlencode(
                        {
                            "series_ticker": series,
                            "status": "open",
                            "with_nested_markets": "true",
                            "limit": str(DEFAULT_EVENTS_LIMIT),
                        }
                    )
                    url = f"{self._rest_url}/events?{qs}"
                    try:
                        auth_headers = build_kalshi_auth_headers(
                            self._api_key, self._private_key, "GET", url, now_ms=self._wall_ms()
                        )
                        raw = await _read_bounded_kalshi_bytes(
                            client,
                            url,
                            auth_headers,
                            self._rest_max_bytes,
                            max_backoff_s=self._max_backoff_s,
                            label="kalshi_events",
                        )
                        parsed = await asyncio.to_thread(parse_kalshi_events_payload, raw, series)
                        del raw
                        kalshi_markets.extend(parsed)
                        succeeded_series.add(series)
                    except asyncio.CancelledError:
                        raise
                    except _KalshiRateLimitError as exc:
                        self._rest_rate_limited = True
                        self._rest_retry_after_s = exc.retry_after_s
                        self._rest_429s += 1
                        self._last_error = "rest_429"
                        failed_series.update(series_list[idx:])
                        log.warning(
                            "kalshi events rate limited (429); backing off",
                            extra={
                                "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                                "provider": self.name,
                                "signal_type": self.signal_type,
                                "series_ticker": series,
                                "retry_after_s": exc.retry_after_s,
                                "rest_429s": self._rest_429s,
                            },
                        )
                        break
                    except Exception as exc:  # noqa: BLE001 - isolate series failures without logging headers
                        resp = getattr(exc, "response", None)
                        if getattr(resp, "status_code", None) == 429 or getattr(exc, "status_code", None) == 429:
                            retry_after = _parse_retry_after_s(
                                getattr(resp, "headers", None) if resp is not None else None,
                                max_backoff_s=self._max_backoff_s,
                            )
                            self._rest_rate_limited = True
                            self._rest_retry_after_s = retry_after
                            self._rest_429s += 1
                            self._last_error = "rest_429"
                            failed_series.update(series_list[idx:])
                            log.warning(
                                "kalshi events rate limited (429); backing off",
                                extra={
                                    "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                                    "provider": self.name,
                                    "signal_type": self.signal_type,
                                    "series_ticker": series,
                                    "retry_after_s": retry_after,
                                    "rest_429s": self._rest_429s,
                                },
                            )
                            break
                        failed_series.add(series)
                        self._rest_errors += 1
                        self._last_error = f"rest:{type(exc).__name__}"
                        log.warning(
                            "kalshi events fetch failed",
                            extra={
                                "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                                "provider": self.name,
                                "signal_type": self.signal_type,
                                "series_ticker": series,
                                "error_type": type(exc).__name__,
                            },
                        )
        finally:
            gc.collect()
            release_glibc_memory()
        if not succeeded_series:
            return len(self._matches_by_ticker)
        held_cids = {c.condition_id for c in candidates}
        sticky = {m.condition_id for m in self._matches_by_ticker.values()}
        succeeded_cands = [
            c
            for c in candidates
            if KALSHI_SD1S_SERIES_BY_SPORT.get(c.sport, {}).get(c.sports_market_type) in succeeded_series
        ]
        fresh_by_cid = await asyncio.to_thread(
            match_polymarket_to_kalshi_sd1s,
            succeeded_cands,
            kalshi_markets,
            max_markets=max(self._max_markets, len(candidates)),
            sticky_condition_ids=sticky,
        )
        merged_by_cid = dict(fresh_by_cid)
        used_tickers = {m.kalshi_ticker for m in merged_by_cid.values()}
        for prev_match in self._matches_by_ticker.values():
            if (
                prev_match.series_ticker in failed_series
                and prev_match.condition_id in held_cids
                and prev_match.condition_id not in merged_by_cid
                and prev_match.kalshi_ticker not in used_tickers
            ):
                merged_by_cid[prev_match.condition_id] = prev_match
                used_tickers.add(prev_match.kalshi_ticker)
        if len(merged_by_cid) > self._max_markets:
            ordered = sorted(merged_by_cid.keys(), key=lambda c: (0 if c in sticky else 1, c))
            merged_by_cid = {c: merged_by_cid[c] for c in ordered[: self._max_markets]}
        matched_by_ticker = {m.kalshi_ticker: m for m in merged_by_cid.values()}
        await self._apply_matches(matched_by_ticker)
        return len(matched_by_ticker)

    async def _apply_matches(self, next_matches: dict[str, KalshiSportsMatch]) -> None:
        prev_matches = self._matches_by_ticker
        self._matches_by_ticker = next_matches
        active_tickers = set(next_matches.keys())
        rt_ms = self._wall_ms()
        for departed in list(self._books.keys()):
            if departed not in active_tickers:
                prev_match = prev_matches.get(departed)
                if departed in self._last_emit and prev_match is not None:
                    self._emit_book_invalid(match=prev_match, seq=self._last_seq, receipt_time_ms=rt_ms)
                self._books.pop(departed, None)
                self._last_emit.pop(departed, None)
        for existing in list(self._add_error_cooldown_until_mono.keys()):
            if existing not in active_tickers:
                self._add_error_cooldown_until_mono.pop(existing, None)
        for existing in list(self._delete_error_cooldown_until_mono.keys()):
            if existing in active_tickers:
                self._delete_error_cooldown_until_mono.pop(existing, None)
        self._matches_changed.set()
        ws = self._ws
        if ws is not None:
            if not active_tickers:
                try:
                    await ws.close()
                except Exception:  # noqa: BLE001
                    pass
            else:
                try:
                    await self._reconcile_subscriptions(ws)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - isolate WS send errors from REST error counters
                    self._ws_errors += 1
                    self._last_error = f"ws_send:{type(exc).__name__}"

    async def _reconcile_loop(self) -> None:
        await asyncio.sleep(5.0)
        rest_backoff_s = 0.0
        while not self._stopped:
            try:
                await self.reconcile_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self._rest_errors += 1
                self._last_error = f"reconcile:{type(exc).__name__}"
            if self._rest_rate_limited:
                base = (
                    self._initial_backoff_s
                    if rest_backoff_s <= 0.0
                    else min(self._max_backoff_s, rest_backoff_s * 2.0)
                )
                if self._rest_retry_after_s is not None:
                    base = max(base, min(self._max_backoff_s, self._rest_retry_after_s))
                rest_backoff_s = min(self._max_backoff_s, base)
                jitter = rest_backoff_s * 0.2 * self._rng()
                sleep_s = min(self._max_backoff_s, rest_backoff_s + jitter)
            else:
                rest_backoff_s = 0.0
                sleep_s = self._reconcile_seconds
            await asyncio.sleep(sleep_s)

    async def _send_json(self, ws: Any, payload: Mapping[str, Any]) -> None:
        await ws.send(json.dumps(payload, separators=(",", ":")))

    async def _reconcile_subscriptions(self, ws: Any) -> None:
        async with self._sub_lock:
            if ws is not self._ws or self._resyncing_sid is not None or self._resync_forced_close:
                return
            desired = set(self._matches_by_ticker.keys())
            sid = self._sid
            if sid is None:
                if self._subscribe_in_flight or not desired:
                    return
                initial = sorted(desired)
                self._subscribe_in_flight = True
                self._subscribed_tickers = set(initial)
                cmd_id = self._next_cmd_id
                self._next_cmd_id += 1
                try:
                    await self._send_json(
                        ws,
                        {
                            "id": cmd_id,
                            "cmd": "subscribe",
                            "params": {
                                "channels": ["orderbook_delta"],
                                "market_tickers": initial,
                            },
                        },
                    )
                except BaseException:
                    if ws is self._ws:
                        self._subscribe_in_flight = False
                        self._subscribed_tickers.clear()
                    raise
                return
            if not desired:
                self._reset_ws_state()
                cmd_id = self._next_cmd_id
                self._next_cmd_id += 1
                await self._send_json(ws, {"id": cmd_id, "cmd": "unsubscribe", "params": {"sids": [sid]}})
                return
            # Strictly serialize update_subscription: wait for "ok"/"error" ack before sending the next.
            if self._pending_update is not None:
                return
            now_mono = self._mono()
            to_add: list[str] = []
            for ticker in sorted(desired - self._subscribed_tickers):
                cooldown_until = self._add_error_cooldown_until_mono.get(ticker)
                if cooldown_until is not None:
                    if cooldown_until > now_mono:
                        continue
                    self._add_error_cooldown_until_mono.pop(ticker, None)
                to_add.append(ticker)
            to_remove: list[str] = []
            for ticker in sorted(self._subscribed_tickers - desired):
                cooldown_until = self._delete_error_cooldown_until_mono.get(ticker)
                if cooldown_until is not None:
                    if cooldown_until > now_mono:
                        continue
                    self._delete_error_cooldown_until_mono.pop(ticker, None)
                to_remove.append(ticker)
            if not to_add and not to_remove:
                return
            action = "add_markets" if to_add else "delete_markets"
            tickers = to_add if to_add else to_remove
            cmd_id = self._next_cmd_id
            self._next_cmd_id += 1
            self._pending_update = _PendingUpdate(
                cmd_id=cmd_id,
                action=action,
                tickers=tuple(tickers),
                sid=sid,
            )
            self._pending_update_deadline_mono = now_mono + self._update_ack_timeout_s
            try:
                await self._send_json(
                    ws,
                    {
                        "id": cmd_id,
                        "cmd": "update_subscription",
                        "params": {"sid": sid, "action": action, "market_tickers": tickers},
                    },
                )
            except BaseException:
                if self._pending_update is not None and self._pending_update.cmd_id == cmd_id:
                    self._clear_pending_update()
                raise

    def _emit_resync_marker(self, reason: str, *, sid: Optional[int], receipt_time_ms: int) -> None:
        if self._emit is None:
            return
        if self._is_under_pressure():
            self._dropped_pressure += 1
            return
        rt_ms = receipt_time_ms if (type(receipt_time_ms) is int and receipt_time_ms > 0) else self._wall_ms()
        rec = ExternalSignalRecord(
            provider=self.name,
            signal_type=self.signal_type,
            entity_key=KALSHI_LIVENESS_ENTITY_KEY,
            obs_time_ms=None,
            receipt_time_ms=rt_ms,
            dedupe_key=f"{KALSHI_LIVENESS_ENTITY_KEY}:rs:e{self._connection_epoch}:s{sid or 0}:{reason}:t{rt_ms}",
            payload={
                "event": "resync",
                "reason": reason,
                "epoch": self._connection_epoch,
                "ws_ms": self._ws_opened_ms,
                "sid": sid,
            },
            condition_id="",
        )
        self._emit(rec)

    def _emit_book_invalid(self, *, match: KalshiSportsMatch, seq: Optional[int], receipt_time_ms: int) -> None:
        if self._emit is None:
            return
        if self._is_under_pressure():
            self._dropped_pressure += 1
            return
        rt_ms = receipt_time_ms if (type(receipt_time_ms) is int and receipt_time_ms > 0) else self._wall_ms()
        rec = ExternalSignalRecord(
            provider=self.name,
            signal_type=self.signal_type,
            entity_key=match.condition_id,
            obs_time_ms=None,
            receipt_time_ms=rt_ms,
            dedupe_key=f"{match.kalshi_ticker}:inv:e{self._connection_epoch}:s{self._sid or 0}:q{seq or 0}:{rt_ms}",
            payload={
                "event": "book_invalid",
                "kalshi_ticker": match.kalshi_ticker,
                "epoch": self._connection_epoch,
                "ws_ms": self._ws_opened_ms,
                "sid": self._sid,
                "seq": seq,
            },
            condition_id=match.condition_id,
        )
        self._emit(rec)

    async def _begin_in_place_resync_or_close(
        self,
        ws: Any,
        *,
        reason: str,
        frame_type: Optional[str] = None,
        expected_seq: Optional[int] = None,
        got_seq: Optional[int] = None,
        sid: Optional[int] = None,
        update_in_flight: Optional[str] = None,
        receipt_time_ms: Optional[int] = None,
    ) -> str:
        """Fail closed immediately, then attempt in-place `unsubscribe -> unsubscribed -> subscribe`
        unless escalated to full socket teardown."""
        rt_ms = receipt_time_ms if (type(receipt_time_ms) is int and receipt_time_ms > 0) else self._wall_ms()
        old_sid = self._sid
        had_state = bool(self._last_emit or self._books)
        if had_state:
            self._emit_resync_marker(reason, sid=old_sid if old_sid is not None else sid, receipt_time_ms=rt_ms)
        self._books.clear()
        self._last_emit.clear()
        self._last_live_mono = None
        self._last_heartbeat_mono = None
        self._seq_gaps += 1
        self._last_error = reason
        log.warning(
            "kalshi orderbook sequence gap; resyncing for snapshots",
            extra={
                "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                "provider": self.name,
                "signal_type": self.signal_type,
                "reason": reason,
                "frame_type": frame_type,
                "sid": sid if sid is not None else old_sid,
                "expected_seq": expected_seq,
                "got_seq": got_seq,
                "update_in_flight": update_in_flight,
                "seq_gaps": self._seq_gaps,
            },
        )
        now_mono = self._mono()
        cutoff = now_mono - self._seq_gap_escalation_window_s
        self._seq_gap_times_mono = [t for t in self._seq_gap_times_mono if t >= cutoff]
        self._seq_gap_times_mono.append(now_mono)

        if (
            old_sid is None
            or ws is None
            or ws is not self._ws
            or len(self._seq_gap_times_mono) >= self._seq_gap_escalation_count
        ):
            self._last_seq = None
            self._clear_pending_update()
            self._clear_resync_state()
            self._resync_forced_close = True
            return "resync"

        self._clear_pending_update()
        self._clear_resync_state()
        self._resyncing_sid = old_sid
        self._sid = None
        self._last_seq = None
        self._subscribe_in_flight = False
        self._subscribed_tickers.clear()
        cmd_id = self._next_cmd_id
        self._next_cmd_id += 1
        self._resync_unsub_cmd_id = cmd_id
        self._resync_deadline_mono = now_mono + self._resync_fallback_timeout_s
        self._in_place_resyncs += 1
        try:
            await self._send_json(ws, {"id": cmd_id, "cmd": "unsubscribe", "params": {"sids": [old_sid]}})
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - fall back to socket teardown
            self._clear_resync_state()
            self._resync_forced_close = True
            return "resync"
        return "ok"

    def on_pong(self, *, ws: Any = None, receipt_time_ms: Optional[int] = None) -> int:
        """Record server-proven RFC 6455 pong liveness and emit at most one bounded
        connection-level heartbeat marker every `heartbeat_interval_s`."""
        if (
            self._ws is None
            or (ws is not None and ws is not self._ws)
            or self._resyncing_sid is not None
            or self._resync_forced_close
        ):
            return 0
        now_mono = self._mono()
        self._last_live_mono = now_mono
        if self._emit is None or self._sid is None or self._connection_epoch <= 0:
            return 0
        if self._last_heartbeat_mono is not None and (now_mono - self._last_heartbeat_mono) < self._heartbeat_interval_s:
            return 0
        active_cids: list[str] = []
        for ticker, match in self._matches_by_ticker.items():
            if ticker not in self._last_emit:
                continue
            book = self._books.get(ticker)
            if book is None or not book.has_snapshot:
                continue
            if book.top_of_book(inverted=match.inverted) is None:
                continue
            active_cids.append(match.condition_id)
        if not active_cids:
            return 0
        if self._is_under_pressure():
            self._dropped_pressure += 1
            return 0
        if not self._bucket.allow():
            self._rate_limited += 1
            return 0
        active_cids.sort()
        rt_ms = receipt_time_ms if (type(receipt_time_ms) is int and receipt_time_ms > 0) else self._wall_ms()
        rec = ExternalSignalRecord(
            provider=self.name,
            signal_type=self.signal_type,
            entity_key=KALSHI_LIVENESS_ENTITY_KEY,
            obs_time_ms=None,
            receipt_time_ms=rt_ms,
            dedupe_key=f"{KALSHI_LIVENESS_ENTITY_KEY}:hb:e{self._connection_epoch}:s{self._sid}:t{rt_ms}",
            payload={
                "event": "heartbeat",
                "epoch": self._connection_epoch,
                "ws_ms": self._ws_opened_ms,
                "sid": self._sid,
                "seq": self._last_seq,
                "active_cids": active_cids,
            },
            condition_id="",
        )
        if not self._emit(rec):
            return 0
        self._last_heartbeat_mono = now_mono
        self._heartbeats_emitted += 1
        return 1

    async def check_timers(self, ws: Any) -> str:
        """Enforce pending `update_subscription` ack timeout, in-place resync fallback
        timeout, and idle watchdog. Returns `"ok"` or `"resync"` (caller closes WS)."""
        if self._resync_forced_close:
            return "resync"
        now_mono = self._mono()
        if self._resync_deadline_mono is not None and now_mono >= self._resync_deadline_mono:
            self._clear_resync_state()
            self._resync_forced_close = True
            self._last_error = "seq_gap"
            log.warning(
                "kalshi orderbook in-place resync timed out; reconnecting",
                extra={
                    "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                    "provider": self.name,
                    "signal_type": self.signal_type,
                    "reason": "resync_fallback_timeout",
                },
            )
            return "resync"
        if (
            self._pending_update is not None
            and self._pending_update_deadline_mono is not None
            and now_mono >= self._pending_update_deadline_mono
        ):
            self._update_timeouts += 1
            pending_action = self._pending_update.action
            pending_sid = self._sid
            return await self._begin_in_place_resync_or_close(
                ws,
                reason="update_subscription_timeout",
                sid=pending_sid,
                update_in_flight=pending_action,
            )
        if self._last_live_mono is not None and (now_mono - self._last_live_mono) >= self._idle_watchdog_s:
            self._idle_timeouts += 1
            self._last_error = "idle_timeout"
            if self._books or self._last_emit:
                self._emit_resync_marker("idle_timeout", sid=self._sid, receipt_time_ms=self._wall_ms())
            self._books.clear()
            self._last_emit.clear()
            self._resync_forced_close = True
            return "resync"
        return "ok"

    def _next_timer_wait_s(self, now_mono: float) -> float:
        waits: list[float] = []
        if self._last_live_mono is not None:
            waits.append(self._idle_watchdog_s - (now_mono - self._last_live_mono))
        else:
            waits.append(self._idle_watchdog_s)
        if self._pending_update_deadline_mono is not None:
            waits.append(self._pending_update_deadline_mono - now_mono)
        if self._resync_deadline_mono is not None:
            waits.append(self._resync_deadline_mono - now_mono)
        return max(0.01, min(waits))

    async def handle_frame(self, raw_text: str, *, ws: Any = None, receipt_time_ms: Optional[int] = None) -> str:
        """Process one Kalshi WS v2 JSON frame on the event-loop thread.
        Returns `"ok"`, `"resync"` (caller closes WS to force snapshot resync), or `"ignored"`."""
        if self._resync_forced_close:
            return "ignored"
        if len(raw_text) > self._ws_max_frame_bytes // 4 and len(raw_text.encode("utf-8")) > self._ws_max_frame_bytes:
            self._ws_errors += 1
            return "ignored"
        try:
            frame = json.loads(raw_text)
        except ValueError:
            return "ignored"
        if not isinstance(frame, dict):
            return "ignored"
        ftype = frame.get("type")
        msg = frame.get("msg") if isinstance(frame.get("msg"), dict) else {}
        frame_id = _strict_pos_int(frame.get("id"))
        frame_sid = _strict_pos_int(msg.get("sid")) or _strict_pos_int(frame.get("sid"))

        if ftype == "unsubscribed":
            if self._resyncing_sid is not None and (
                (frame_id is not None and frame_id == self._resync_unsub_cmd_id)
                or (frame_sid is not None and frame_sid == self._resyncing_sid)
            ):
                self._clear_resync_state()
                if ws is not None:
                    await self._reconcile_subscriptions(ws)
                return "ok"
            return "ignored"

        if ftype == "subscribed":
            if self._resyncing_sid is not None:
                return "ignored"
            channel = msg.get("channel") if isinstance(msg.get("channel"), str) else frame.get("channel")
            if channel != "orderbook_delta":
                return "ignored"
            ack_sid = frame_sid
            self._subscribe_in_flight = False
            if ack_sid is not None:
                if self._connection_epoch == 0:
                    self._connection_epoch = 1
                    self._ws_opened_ms = self._wall_ms()
                self._sid = ack_sid
                self._last_seq = None
                self._ws_backoff_s = self._initial_backoff_s
                self._last_live_mono = self._mono()
                self._last_heartbeat_mono = None
                if ws is not None:
                    await self._reconcile_subscriptions(ws)
            return "ok"

        if ftype == "ok":
            if self._resyncing_sid is not None:
                return "ignored"
            self._last_live_mono = self._mono()
            # Kalshi v2 control "ok" frames can consume a sequence number on the active sid.
            # Advance only on exact +1 continuity; non-contiguous "ok" stays fail-closed.
            seq = _strict_pos_int(frame.get("seq"))
            if self._sid is not None and frame_sid == self._sid and seq is not None:
                if self._last_seq is None or seq == self._last_seq + 1:
                    self._last_seq = seq
                else:
                    self._ok_seq_noncontiguous += 1
                    log.warning(
                        "kalshi orderbook ok frame non-contiguous seq",
                        extra={
                            "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                            "provider": self.name,
                            "signal_type": self.signal_type,
                            "frame_type": "ok",
                            "sid": self._sid,
                            "expected_seq": self._last_seq + 1,
                            "got_seq": seq,
                            "update_in_flight": self._pending_update.action if self._pending_update is not None else None,
                            "ok_seq_noncontiguous": self._ok_seq_noncontiguous,
                        },
                    )
            if (
                self._pending_update is not None
                and frame_id is not None
                and frame_id == self._pending_update.cmd_id
            ):
                pending = self._pending_update
                self._clear_pending_update()
                if pending.action == "add_markets":
                    for ticker in pending.tickers:
                        self._add_error_cooldown_until_mono.pop(ticker, None)
                        self._subscribed_tickers.add(ticker)
                else:
                    for ticker in pending.tickers:
                        self._delete_error_cooldown_until_mono.pop(ticker, None)
                        self._subscribed_tickers.discard(ticker)
                if ws is not None:
                    await self._reconcile_subscriptions(ws)
            return "ok"

        if ftype == "error":
            self._ws_errors += 1
            code = msg.get("code")
            self._last_error = f"ws_error:{code if type(code) is int else 'unknown'}"
            if (
                self._resyncing_sid is not None
                and frame_id is not None
                and frame_id == self._resync_unsub_cmd_id
            ):
                self._clear_pending_update()
                self._clear_resync_state()
                self._last_seq = None
                self._last_live_mono = None
                self._resync_forced_close = True
                self._last_error = "seq_gap"
                return "resync"
            if (
                self._resyncing_sid is None
                and self._pending_update is not None
                and frame_id is not None
                and frame_id == self._pending_update.cmd_id
            ):
                pending = self._pending_update
                self._clear_pending_update()
                cooldown_until = self._mono() + self._update_error_cooldown_s
                if pending.action == "add_markets":
                    for ticker in pending.tickers:
                        if ticker in self._matches_by_ticker:
                            self._add_error_cooldown_until_mono[ticker] = cooldown_until
                else:
                    for ticker in pending.tickers:
                        if ticker not in self._matches_by_ticker and ticker in self._subscribed_tickers:
                            self._delete_error_cooldown_until_mono[ticker] = cooldown_until
                if ws is not None:
                    await self._reconcile_subscriptions(ws)
            return "ok"

        if ftype not in ("orderbook_snapshot", "orderbook_delta"):
            return "ignored"

        if self._resyncing_sid is not None:
            return "ignored"

        if self._sid is not None and frame_sid is not None and frame_sid != self._sid:
            return "ignored"

        rt_ms = receipt_time_ms if (type(receipt_time_ms) is int and receipt_time_ms > 0) else self._wall_ms()
        seq = _strict_pos_int(frame.get("seq"))
        if seq is not None:
            if self._last_seq is not None and seq != self._last_seq + 1:
                return await self._begin_in_place_resync_or_close(
                    ws,
                    reason="seq_gap",
                    frame_type=ftype,
                    expected_seq=self._last_seq + 1,
                    got_seq=seq,
                    sid=frame_sid if frame_sid is not None else self._sid,
                    update_in_flight=self._pending_update.action if self._pending_update is not None else None,
                    receipt_time_ms=rt_ms,
                )
            self._last_seq = seq
        self._last_live_mono = self._mono()

        raw_ticker = msg.get("market_ticker")
        if not isinstance(raw_ticker, str) or not raw_ticker.strip():
            self._unmapped_frames += 1
            return "ignored"
        ticker = raw_ticker.strip().upper()
        match = self._matches_by_ticker.get(ticker)
        if match is None:
            self._unmapped_frames += 1
            return "ignored"

        book = self._books.get(ticker)
        is_snapshot = ftype == "orderbook_snapshot"
        if is_snapshot:
            if book is None:
                book = KalshiOrderbookState(max_levels=self._max_levels)
                self._books[ticker] = book
            book.apply_snapshot(msg)
        else:
            if book is None or not book.apply_delta(msg):
                self._pre_snapshot_deltas += 1
                return "ignored"

        top = book.top_of_book(inverted=match.inverted)
        if top is None:
            if ticker in self._last_emit:
                self._last_emit.pop(ticker, None)
                self._emit_book_invalid(match=match, seq=seq, receipt_time_ms=rt_ms)
            return "ok"

        self._maybe_emit(
            match=match,
            top=top,
            event="snapshot" if is_snapshot else "delta",
            frame=frame,
            msg=msg,
            seq=seq,
            receipt_time_ms=rt_ms,
        )
        return "ok"

    def _maybe_emit(
        self,
        *,
        match: KalshiSportsMatch,
        top: KalshiTopOfBook,
        event: str,
        frame: Mapping[str, Any],
        msg: Mapping[str, Any],
        seq: Optional[int],
        receipt_time_ms: int,
    ) -> None:
        if self._emit is None:
            return
        if type(receipt_time_ms) is not int or receipt_time_ms <= 0:
            receipt_time_ms = self._wall_ms()
        now_mono = self._mono()
        prev = self._last_emit.get(match.kalshi_ticker)
        is_snapshot = event == "snapshot"
        bid_ticks = round(top.best_bid * _PRICE_SCALE)
        ask_ticks = round(top.best_ask * _PRICE_SCALE)
        micro_ticks = round(top.micro_price * _PRICE_SCALE)
        if not is_snapshot and prev is not None:
            bid_moved = abs(bid_ticks - prev.bid_ticks) >= self._price_move_bypass_ticks
            ask_moved = abs(ask_ticks - prev.ask_ticks) >= self._price_move_bypass_ticks
            bbo_changed = bid_ticks != prev.bid_ticks or ask_ticks != prev.ask_ticks
            micro_changed = abs(micro_ticks - prev.micro_ticks) >= self._micro_eps_ticks
            if not bbo_changed and not micro_changed:
                return
            if not (bid_moved or ask_moved) and (now_mono - prev.mono) < self._min_emit_interval_s:
                return
        if self._is_under_pressure():
            self._dropped_pressure += 1
            return
        if not self._bucket.allow():
            self._rate_limited += 1
            return

        obs_time_ms = _parse_obs_time_ms(frame, msg)
        clock = msg.get("clock")
        if type(clock) is int and clock >= 0:
            dedupe_key = f"{match.kalshi_ticker}:c{clock}:{event}:{bid_ticks}:{ask_ticks}:{micro_ticks}"
        else:
            ts_part = obs_time_ms if obs_time_ms is not None else receipt_time_ms
            dedupe_key = f"{match.kalshi_ticker}:{ts_part}:s{self._sid or 0}:q{seq or 0}"

        payload: dict[str, Any] = {
            "kalshi_ticker": match.kalshi_ticker,
            "series_ticker": match.series_ticker,
            "event_ticker": match.event_ticker,
            "sport": match.sport,
            "market_type": match.market_type,
            "inverted": match.inverted,
            "event": event,
            "best_bid": top.best_bid,
            "best_ask": top.best_ask,
            "best_bid_size": top.best_bid_size,
            "best_ask_size": top.best_ask_size,
            "mid": top.mid,
            "micro_price": top.micro_price,
            "spread_cents": top.spread_cents,
            "seq": seq,
            "epoch": self._connection_epoch,
            "ws_ms": self._ws_opened_ms,
            "sid": self._sid,
        }
        rec = ExternalSignalRecord(
            provider=self.name,
            signal_type=self.signal_type,
            entity_key=match.condition_id,
            obs_time_ms=obs_time_ms,
            receipt_time_ms=receipt_time_ms,
            dedupe_key=dedupe_key,
            payload=payload,
            condition_id=match.condition_id,
        )
        if not self._emit(rec):
            return
        self._last_emit[match.kalshi_ticker] = _LastEmit(
            mono=now_mono,
            bid_ticks=bid_ticks,
            ask_ticks=ask_ticks,
            micro_ticks=micro_ticks,
        )

    def _open_ws(self, headers: dict[str, str]) -> Any:
        if self._ws_connector is not None:
            return self._ws_connector(self._ws_url, headers)
        import websockets

        hdr_kw = _ws_headers_kwarg()
        return websockets.connect(
            self._ws_url,
            max_size=self._ws_max_frame_bytes,
            max_queue=self._ws_max_queue,
            ping_interval=None,
            ping_timeout=None,
            **{hdr_kw: headers},
        )

    async def _ping_loop(self, ws: Any) -> None:
        ping_fn = getattr(ws, "ping", None)
        if not callable(ping_fn):
            return
        while not self._stopped and self._ws is ws and not self._resync_forced_close:
            await asyncio.sleep(self._keepalive_interval_s)
            if self._stopped or self._ws is not ws or self._resync_forced_close:
                return
            try:
                waiter = await ping_fn()
                if waiter is not None:
                    await asyncio.wait_for(waiter, timeout=self._pong_timeout_s)
            except asyncio.CancelledError:
                raise
            except asyncio.TimeoutError:
                if self._stopped or self._ws is not ws or self._resync_forced_close:
                    return
                self._pong_timeouts += 1
                self._last_error = "pong_timeout"
                if self._books or self._last_emit:
                    self._emit_resync_marker("pong_timeout", sid=self._sid, receipt_time_ms=self._wall_ms())
                self._books.clear()
                self._last_emit.clear()
                self._last_live_mono = None
                self._last_heartbeat_mono = None
                self._resync_forced_close = True
                log.warning(
                    "kalshi orderbook ws pong timeout; reconnecting",
                    extra={
                        "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                        "provider": self.name,
                        "signal_type": self.signal_type,
                        "reason": "pong_timeout",
                        "sid": self._sid,
                        "pong_timeouts": self._pong_timeouts,
                    },
                )
                try:
                    await asyncio.wait_for(ws.close(), timeout=1.0)
                except Exception:  # noqa: BLE001
                    pass
                return
            except Exception:  # noqa: BLE001 - main recv loop reports disconnect
                return
            self.on_pong(ws=ws, receipt_time_ms=self._wall_ms())

    async def _ws_loop(self) -> None:
        self._ws_backoff_s = self._initial_backoff_s
        while not self._stopped:
            if not self._matches_by_ticker:
                self._ws_state = "idle"
                self._matches_changed.clear()
                if not self._matches_by_ticker:
                    await self._matches_changed.wait()
                continue
            assert self._private_key is not None
            self._ws_state = "connecting"
            self._reset_ws_state()
            self._books.clear()
            self._last_emit.clear()
            ping_task: Optional[asyncio.Task[None]] = None
            try:
                headers = build_kalshi_auth_headers(
                    self._api_key, self._private_key, "GET", self._ws_url, now_ms=self._wall_ms()
                )
                async with self._open_ws(headers) as ws:
                    self._ws = ws
                    self._connection_epoch += 1
                    self._ws_opened_ms = self._wall_ms()
                    self._last_live_mono = self._mono()
                    self._ws_state = "live"
                    await self._reconcile_subscriptions(ws)
                    ping_task = asyncio.create_task(self._ping_loop(ws), name="kalshi-ob-ping")
                    while not self._stopped and self._matches_by_ticker:
                        if await self.check_timers(ws) == "resync":
                            break
                        timeout_s = self._next_timer_wait_s(self._mono())
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=timeout_s)
                        except asyncio.TimeoutError:
                            if await self.check_timers(ws) == "resync":
                                break
                            continue
                        if isinstance(raw, (bytes, bytearray)):
                            text = raw.decode("utf-8", errors="replace")
                        elif isinstance(raw, str):
                            text = raw
                        else:
                            continue
                        action = await self.handle_frame(text, ws=ws, receipt_time_ms=self._wall_ms())
                        if action == "resync" or await self.check_timers(ws) == "resync":
                            break
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - isolate WS faults from Polymarket recorder
                self._ws_errors += 1
                self._ws_state = "reconnecting"
                self._last_error = f"ws:{type(exc).__name__}"
                log.warning(
                    "kalshi orderbook ws disconnected",
                    extra={
                        "event": EVENT_EXTERNAL_SIGNAL_FAILED,
                        "provider": self.name,
                        "signal_type": self.signal_type,
                        "error_type": type(exc).__name__,
                        "backoff_s": round(self._ws_backoff_s, 2),
                    },
                )
            finally:
                if ping_task is not None:
                    ping_task.cancel()
                    try:
                        await asyncio.gather(ping_task, return_exceptions=True)
                    except Exception:  # noqa: BLE001
                        pass
                if self._books or self._last_emit:
                    self._emit_resync_marker("disconnect", sid=self._sid, receipt_time_ms=self._wall_ms())
                    self._books.clear()
                    self._last_emit.clear()
                self._ws = None
                self._reset_ws_state()
            if self._stopped or not self._matches_by_ticker:
                continue
            jitter = self._ws_backoff_s * 0.2 * self._rng()
            await asyncio.sleep(min(self._max_backoff_s, self._ws_backoff_s + jitter))
            self._ws_backoff_s = min(self._max_backoff_s, self._ws_backoff_s * 2.0)
