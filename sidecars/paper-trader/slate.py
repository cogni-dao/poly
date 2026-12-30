# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
Record-only market slate (task.1791071223, slice G3, hub `hosted-market-tape`).

Production's maker trades live sports markets whose game started in the last
4 h (96.5% of its fills). Its assignment list cannot be read from preview, so
the slate uses that timing rule instead: every Gamma sports market of type
moneyline, totals or spreads, from 15 min before `gameStartTime` until the CLOB
reports it closed. The slate subscribes the shared stream to those tokens FOR
RECORDING ONLY. No account engine sees them, so a paper account's view of the
feed is unchanged, and `/readyz` counts account-held tokens only.

Gamma fields, read live 2026-12-22 (events at `/events`, markets inline):
  market.gameStartTime      "2026-12-22 01:15:00+00" (event.startTime is ISO "Z")
  market.sportsMarketType   "moneyline" | "totals" | "spreads" | props ...
  market.closed             bool
  market.conditionId        "0x" + 64 hex
  market.clobTokenIds       JSON-encoded string of two token ids
  market.outcomes           JSON-encoded string of two names
  market.volumeNum          float, used to rank when the slate is capped
`/events?limit=100` answers 406; 50 is the page ceiling. Past a deep offset it
answers 422, so a query must be narrow: `tag_slug=sports` with an `endDate`
window (for game markets `endDate == gameStartTime`), plus `live=true`.

Threading: discovery is `async` HTTP (httpx) with JSON decoding and the rule in
a worker thread. Only the final per-market subscribe runs on the loop thread,
the one place NautilusTrader calls are allowed, in small batches that yield.
Releasing a token is the recorder's own path: the CLOB reports it closed, or 6 h
pass, `Recorder.sweep` releases the hold, `Venue.recorder_released` unsubscribes.
"""

from __future__ import annotations

import asyncio
import gc
import json
import logging
import math
import re
import time
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable, Mapping, Optional
from urllib.parse import parse_qs, urlencode, urlparse

from recorder import cgroup_memory_limit_mb, cgroup_memory_usage_mb, release_glibc_memory

log = logging.getLogger("poly-paper-sidecar")

EVENT_SLATE_DISABLED = "adapter.paper_sidecar.slate_disabled"
EVENT_SLATE_STARTED = "adapter.paper_sidecar.slate_started"
EVENT_SLATE_REFRESHED = "adapter.paper_sidecar.slate_refreshed"
EVENT_SLATE_BACKOFF = "adapter.paper_sidecar.slate_backoff"
EVENT_SLATE_FAILED = "adapter.paper_sidecar.slate_refresh_failed"

SLATE_TYPES = ("moneyline", "totals", "spreads")
PAGE_SIZE = 50  # Gamma /events answers 406 above 50
MARKETS_PAGE_SIZE = 100  # Gamma /markets supports 100 and omits nested prop markets (bug.5331)
_CONDITION = re.compile(r"^0x[0-9a-fA-F]{64}$")
_TOKEN = re.compile(r"^[0-9]{1,100}$")
_SLIM_MARKET_KEYS = (
    "conditionId",
    "clobTokenIds",
    "outcomes",
    "gameStartTime",
    "sportsMarketType",
    "closed",
    "active",
    "enableOrderBook",
    "volumeNum",
    "volume",
    "slug",
    "question",
    "endDate",
    "events",
)

# First default: half of the 120 markets measured locally. Preview's paper-trader
# lease is 500m CPU / 768Mi (bug.5267) and rung 2 paper arms share the process,
# so raise this constant only after a measured preview hour.
DEFAULT_MAX_MARKETS = 60
DEFAULT_REWARDS_MAX_MARKETS = 30
DEFAULT_REWARDS_HOLD_SECONDS = 36 * 3600.0
DEFAULT_REWARDS_REFRESH_SECONDS = 600.0
DEFAULT_REWARDS_PARAMS_REFRESH_SECONDS = 1800.0
DEFAULT_REWARDS_PARAMS_EMIT_SECONDS = 3600.0
DEFAULT_REWARDS_HOLD_EXPIRED_COOLDOWN_SECONDS = 60.0
DEFAULT_WEATHER_MAX_MARKETS = 30
DEFAULT_WEATHER_HOLD_SECONDS = 30 * 3600.0
DEFAULT_WEATHER_REFRESH_SECONDS = 600.0
DEFAULT_WEATHER_DISCOVERY_REFRESH_SECONDS = 3600.0
WEATHER_EVENTS_PAGE_LIMIT = 50
WEATHER_EVENTS_MAX_PAGES = 4
WEATHER_WINDOW_LOOKBACK_SECONDS = 30 * 3600.0
WEATHER_WINDOW_LOOKAHEAD_SECONDS = 30 * 3600.0
WEATHER_MIN_MID = 0.05
WEATHER_MAX_MID = 0.97
WEATHER_MAX_PER_EVENT = 3
WEATHER_MAX_DISCOVERED_ICAOS = 100
_AWC_HOSTS = ("aviationweather.gov", "www.aviationweather.gov")
_ICAO_RE = re.compile(r"^[A-Z]{4}$")
_DAILY_LOW_TEMP_RE = re.compile(
    r"\b(?:lowest|minimum|min|coldest)\s+(?:daily\s+)?temp(?:erature)?\b"
    r"|\bdaily\s+(?:low|min(?:imum)?)\s+temp(?:erature)?\b"
    r"|\blow\s+temp(?:erature)?\b"
)
_DAILY_HIGH_TEMP_RE = re.compile(
    r"\b(?:highest|maximum|max)\s+(?:daily\s+)?temp(?:erature)?\b"
    r"|\bdaily\s+(?:high|max(?:imum)?)\s+temp(?:erature)?\b"
)

# Staged conservative caps (12/12) preserve PUT headroom (~248 worst-case files/flush vs
# 200 baseline at 1.3 s RTT / 8 workers). Raise via env only after a measured preview hour.
DEFAULT_CRYPTO_MAX_MARKETS = 12
DEFAULT_CRYPTO_HOLD_SECONDS = 30 * 3600.0
DEFAULT_CRYPTO_REFRESH_SECONDS = 600.0
CRYPTO_EVENTS_PAGE_LIMIT = 30
CRYPTO_TAG_SLUGS = ("crypto-prices", "hit-price")
CRYPTO_MIN_MID = 0.005
CRYPTO_MAX_MID = 0.995
CRYPTO_MAX_PER_EVENT = 4
CRYPTO_DAILY_ABOVE_MAX_HORIZON_SECONDS = 7 * 86_400.0
CRYPTO_BARRIER_MAX_HORIZON_SECONDS = 45 * 86_400.0

DEFAULT_NEGRISK_MAX_MARKETS = 12
DEFAULT_NEGRISK_HOLD_SECONDS = 36 * 3600.0
DEFAULT_NEGRISK_REFRESH_SECONDS = 600.0
NEGRISK_EVENTS_PAGE_LIMIT = 30
NEGRISK_EVENTS_MAX_PAGES = 2
NEGRISK_MIN_MID = 0.02
NEGRISK_MAX_MID = 0.98
NEGRISK_MAX_PER_EVENT = 4
NEGRISK_MIN_LEGS_PER_EVENT = 2
NEGRISK_NEAR_HORIZON_SECONDS = 45 * 86_400.0
GAMMA_SPORTS_TAG_ID = 1

# Strictly below recorder.py flush_rss_ratio (0.75 = 576 MiB) and the <600 MiB preview gate.
SLATE_CGROUP_BACKOFF_RATIO = 0.72
MAX_ETHICS_DESC_CHARS = 2_000

MAX_WEATHER_EVENTS_BYTES = 8 * 1024 * 1024
MAX_MARKETS_PAGE_BYTES = 4 * 1024 * 1024

REWARDS_EVENTS_LIMIT = 30
REWARDS_MARKETS_LIMIT = 100
REWARDS_PARAMS_CHUNK_SIZE = 20
REWARDS_PARAMS_QUERY_LIMIT = 50
REWARDS_MIN_DAILY_RATE_USD = 5.0
REWARDS_MAX_MIN_SIZE_SHARES = 100.0
REWARDS_MIN_MID = 0.08
REWARDS_MAX_MID = 0.92
REWARDS_MAX_PER_EVENT = 2

_SPORTS_PREFIXES = (
    "nba-",
    "nfl-",
    "nhl-",
    "mlb-",
    "cbb-",
    "cwbb-",
    "cfb-",
    "wnba-",
    "mls-",
    "epl-",
    "ucl-",
    "lal-",
    "bun-",
    "sea-",
    "fl1-",
    "atp-",
    "wta-",
    "itf-",
    "ufc-",
    "cs2-",
    "lol-",
    "dota",
    "val-",
)
_SPORTS_TOKEN_RE = re.compile(
    r"\b(?:nba|nfl|nhl|mlb|mls|wnba|ncaa|ncaab|ncaaf|cfp|epl|ucl|ufc|pga|lpga|atp|wta|fifa|nfc|afc|"
    r"pro football|premier league|champions league|la liga|bundesliga|serie a|ligue 1|super bowl|"
    r"world series|stanley cup|nba finals|rookie of the year|mvp|heisman|ballon dor|ballon d or|"
    r"world cup|formula 1|f1|grand prix|wimbledon|us open|french open|australian open|masters tournament|"
    r"regular season|playoffs|national championship|counter strike|dota 2|league of legends|valorant)\b"
)
_WEATHER_CATEGORY_RE = re.compile(
    r"\b(?:highest temperature|temperature in|rainfall|rain|snowfall|snow|precipitation|weather|fahrenheit|celsius)\b"
)
_MACRO_POLITICS_CATEGORY_RE = re.compile(
    r"\b(?:fed|fomc|interest rate|inflation|cpi|gdp|election|president|presidential|senate|congress|cuba|iran|russia|ukraine|tariff|tariffs|supreme court|ceasefire|strike)\b"
)
_CRYPTO_CATEGORY_RE = re.compile(r"\b(?:bitcoin|ethereum|btc|eth|solana|sol|xrp|dogecoin|satoshi|crypto)\b")
_CULTURE_TECH_CATEGORY_RE = re.compile(
    r"\b(?:ai|openai|anthropic|gemini|h200|h100|box office|avengers|oscar|oscars|grammy|tweet|tweets)\b"
)
_CRYPTO_SYMBOL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("BTCUSDT", re.compile(r"\b(?:bitcoin|btc)\b")),
    ("ETHUSDT", re.compile(r"\b(?:ethereum|eth)\b")),
    ("SOLUSDT", re.compile(r"\b(?:solana|sol)\b")),
    ("XRPUSDT", re.compile(r"\b(?:xrp|ripple)\b")),
)
_CRYPTO_UPDOWN_RE = re.compile(
    r"\b(?:up[\s-]or[\s-]down|updown|5m|15m|1h|4h|5[\s-]minutes?|15[\s-]minutes?|5[\s-]min|15[\s-]min|1[\s-]hour|4[\s-]hour)\b"
)
_CRYPTO_HOURLY_RE = re.compile(
    r"(?:\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc|pt|pst|pdt)?\b|-\d{1,2}(?:am|pm)-et\b)",
    re.IGNORECASE,
)
_CRYPTO_BARRIER_RE = re.compile(
    r"(?:\b(?:reach|hit|dip to|dip below|touch|drop to|fall to|pump to|all[\s-]time high|ath)\b"
    r"|\b(?:what price will .* hit|hit-on-|dip-to-|reach-)\b|[↑↓]\s*\$?[\d,])",
    re.IGNORECASE,
)
_CRYPTO_BARRIER_TARGET_RE = re.compile(
    r"\b(?:reach|hit|dip to|dip below|drop to|fall to|pump to|touch|above|below)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)",
    re.IGNORECASE,
)
_CRYPTO_ARROW_TARGET_RE = re.compile(r"[↑↓]\s*\$?([\d,]+(?:\.\d+)?[kKmM]?)")
_CRYPTO_RANGE_RE = re.compile(
    r"(?:\b(?:between|range)\b|\$[\d,]+(?:\.\d+)?\s*[–-]\s*\$?[\d,]+)",
    re.IGNORECASE,
)
_CRYPTO_ABOVE_RE = re.compile(
    r"\b(?:above|below|greater than|less than|over|under)\s+\$([\d,]+(?:\.\d+)?[kKmM]?)(?!\s*%)",
    re.IGNORECASE,
)
_CRYPTO_NON_PRICE_RE = re.compile(
    r"\b(?:dominance|etf|inflows?|outflows?|market cap|tvl|tps|transactions?|hashrate|volume|fdv|supply|holders?|addresses?)\b",
    re.IGNORECASE,
)
_TWEET_TAG_SLUGS = frozenset({"tweets-markets", "tweets", "twitter", "x-posts"})
_TWEET_MARKET_RE = re.compile(
    r"(?:\btweets?\b|\btruth social\b|\bposts?\b.{0,30}\bon x\b|\belon[\s-]+musk[\s-]+(?:of[\s-]+)?tweets?\b)",
    re.IGNORECASE,
)
_SPORTS_TAG_SLUGS = frozenset(
    {
        "sports", "nba", "nfl", "nhl", "mlb", "ncaa", "cfb", "cbb", "soccer", "football",
        "epl", "ucl", "laliga", "serie-a", "bundesliga", "mls", "tennis", "atp", "wta", "itf",
        "mma", "ufc", "boxing", "golf", "pga", "cricket", "f1", "formula-1", "esports", "cs2",
        "csgo", "dota-2", "lol", "valorant", "league-of-legends", "basketball", "hockey", "baseball",
    }
)
_ETHICS_BLOCK_RE = re.compile(
    r"\b(?:"
    r"ceasefires?|military strikes?|airstrikes?|invad(?:e|es|ed|ing)|invasions?|bomb(?:s|ed|ing|ings)?|"
    r"missiles?|nuclear weapons?|war with|assassinat\w*|coups?|fda|approval.{0,40}drug|phase [23] trials?|"
    r"mergers?|acquir(?:e|es|ed|ing)|acquisitions?|takeovers?|buyouts?|"
    r"ceo (?:steps?|stepped|stepping|resigns?|resigned|resigning|fires?|fired|firing|leaves?|left|leaving|ousted|out|named)|"
    r"indict\w*|arrest(?:s|ed|ing)?|criminal charges?|guilty|"
    r"scotus|supreme court (?:rules?|ruled|ruling|rulings|decisions?|overturns?|overturned|overturning)|"
    r"bachelor|bachelorette|survivor|big brother|love island|american idol|masked singer|rupaul|"
    r"reality tv|grammy winners? pre|oscars? leaked|pre-taped|spoilers?|"
    r"iran|israel|ukraine|russia|gaza|hamas|hezbollah|taiwan invasion|north korea"
    r")\b",
    re.IGNORECASE,
)

_SLIM_REWARDS_MARKET_KEYS = (
    "conditionId",
    "slug",
    "question",
    "groupItemTitle",
    "resolutionSource",
    "outcomes",
    "clobTokenIds",
    "closed",
    "active",
    "acceptingOrders",
    "enableOrderBook",
    "endDate",
    "bestBid",
    "bestAsk",
    "outcomePrices",
    "sportsMarketType",
    "orderPriceMinTickSize",
    "orderMinSize",
    "feesEnabled",
    "feeSchedule",
    "negRisk",
    "rewardsMaxSpread",
    "rewardsMinSize",
    "clobRewards",
    "volumeNum",
    "volume",
    "events",
)

# New slate markets wait while the shared feed's queue is this deep, so the
# paper arms are served first. A steady feed at 2,800 events/s drains each
# callback batch in well under a second; a queue past 1,000 events means the
# loop is behind (not measured under load: tune after a preview hour).
BACKOFF_PENDING = 1_000


@dataclass(frozen=True)
class SlateConfig:
    max_markets: int = DEFAULT_MAX_MARKETS
    refresh_seconds: float = 60.0
    lead_seconds: float = 15 * 60.0
    window_seconds: float = 4 * 3600.0
    gamma_url: str = "https://gamma-api.polymarket.com"
    max_pages: int = 2
    # A released market stays out this long: Gamma's `closed` can lag the CLOB.
    released_ttl_seconds: float = 8 * 3600.0
    instruments_wait_seconds: float = 120.0
    batch: int = 10
    rewards_max_markets: int = DEFAULT_REWARDS_MAX_MARKETS
    rewards_hold_seconds: float = DEFAULT_REWARDS_HOLD_SECONDS
    rewards_refresh_seconds: float = DEFAULT_REWARDS_REFRESH_SECONDS
    rewards_params_refresh_seconds: float = DEFAULT_REWARDS_PARAMS_REFRESH_SECONDS
    rewards_params_emit_seconds: float = DEFAULT_REWARDS_PARAMS_EMIT_SECONDS
    rewards_hold_expired_cooldown_seconds: float = DEFAULT_REWARDS_HOLD_EXPIRED_COOLDOWN_SECONDS
    rewards_events_max_bytes: int = MAX_WEATHER_EVENTS_BYTES
    rewards_markets_max_bytes: int = MAX_MARKETS_PAGE_BYTES
    weather_max_markets: int = DEFAULT_WEATHER_MAX_MARKETS
    weather_hold_seconds: float = DEFAULT_WEATHER_HOLD_SECONDS
    weather_refresh_seconds: float = DEFAULT_WEATHER_REFRESH_SECONDS
    weather_discovery_refresh_seconds: float = DEFAULT_WEATHER_DISCOVERY_REFRESH_SECONDS
    weather_max_pages: int = WEATHER_EVENTS_MAX_PAGES
    crypto_max_markets: int = DEFAULT_CRYPTO_MAX_MARKETS
    crypto_hold_seconds: float = DEFAULT_CRYPTO_HOLD_SECONDS
    crypto_refresh_seconds: float = DEFAULT_CRYPTO_REFRESH_SECONDS
    crypto_events_max_bytes: int = MAX_WEATHER_EVENTS_BYTES
    negrisk_max_markets: int = DEFAULT_NEGRISK_MAX_MARKETS
    negrisk_hold_seconds: float = DEFAULT_NEGRISK_HOLD_SECONDS
    negrisk_refresh_seconds: float = DEFAULT_NEGRISK_REFRESH_SECONDS
    negrisk_max_pages: int = NEGRISK_EVENTS_MAX_PAGES
    negrisk_events_max_bytes: int = MAX_WEATHER_EVENTS_BYTES
    cgroup_backoff_ratio: float = SLATE_CGROUP_BACKOFF_RATIO


def config_from_environ(environ: Mapping[str, str], *, env: str) -> tuple[Optional[SlateConfig], str]:
    """`(config, "")` when the slate is on, else `(None, reason)`.

    On whenever `DEPLOY_ENVIRONMENT` is `preview` (the caller also needs the
    recorder on). `PAPER_RECORD_SLATE=off` is an undeclared local kill switch;
    `PAPER_RECORD_{REWARDS,WEATHER,CRYPTO,NEGRISK}_SLATE_MAX` (`0` disables)
    are also undeclared; no deploy setting is needed or declared."""
    if env != "preview":
        return None, f"slate_not_preview:{env}"
    if (environ.get("PAPER_RECORD_SLATE") or "").strip().lower() in ("off", "0", "false", "no"):
        return None, "slate_off"
    try:
        cap = int((environ.get("PAPER_RECORD_SLATE_MAX") or "").strip() or DEFAULT_MAX_MARKETS)
    except ValueError:
        return None, "slate_max_invalid"
    if cap < 1:
        return None, "slate_max_invalid"
    try:
        rewards_cap = int(
            (environ.get("PAPER_RECORD_REWARDS_SLATE_MAX") or "").strip() or DEFAULT_REWARDS_MAX_MARKETS
        )
    except ValueError:
        return None, "rewards_slate_max_invalid"
    if rewards_cap < 0:
        return None, "rewards_slate_max_invalid"
    try:
        weather_raw = (environ.get("PAPER_RECORD_WEATHER_SLATE_MAX") or "").strip()
        weather_cap = int(weather_raw) if weather_raw != "" else DEFAULT_WEATHER_MAX_MARKETS
    except ValueError:
        return None, "weather_slate_max_invalid"
    if weather_cap < 0:
        return None, "weather_slate_max_invalid"
    try:
        crypto_raw = (environ.get("PAPER_RECORD_CRYPTO_SLATE_MAX") or "").strip()
        crypto_cap = int(crypto_raw) if crypto_raw != "" else DEFAULT_CRYPTO_MAX_MARKETS
    except ValueError:
        return None, "crypto_slate_max_invalid"
    if crypto_cap < 0:
        return None, "crypto_slate_max_invalid"
    try:
        negrisk_raw = (environ.get("PAPER_RECORD_NEGRISK_SLATE_MAX") or "").strip()
        negrisk_cap = int(negrisk_raw) if negrisk_raw != "" else DEFAULT_NEGRISK_MAX_MARKETS
    except ValueError:
        return None, "negrisk_slate_max_invalid"
    if negrisk_cap < 0:
        return None, "negrisk_slate_max_invalid"
    refresh = float((environ.get("PAPER_RECORD_SLATE_REFRESH_SECONDS") or "60").strip() or 60)
    base = (environ.get("POLYMARKET_GAMMA_URL") or "https://gamma-api.polymarket.com").strip().rstrip("/")
    return (
        SlateConfig(
            max_markets=cap,
            refresh_seconds=max(5.0, refresh),
            gamma_url=base,
            rewards_max_markets=rewards_cap,
            weather_max_markets=weather_cap,
            crypto_max_markets=crypto_cap,
            negrisk_max_markets=negrisk_cap,
        ),
        "",
    )


# ─── the rule (pure) ────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Candidate:
    condition_id: str
    token_ids: tuple[str, str]
    outcomes: tuple[str, str]
    start_s: float
    kind: str
    volume: float
    slug: str
    hold_seconds: Optional[float] = None
    slate_kind: str = "sports"
    event_slug: str = ""
    daily_rate_usd: Optional[float] = None
    mid: Optional[float] = None
    rewards_meta: Optional[dict[str, Any]] = None
    question: str = ""
    end_date: Optional[str] = None
    series_slug: str = ""
    event_title: str = ""
    crypto_symbol: str = ""
    crypto_strike: Optional[float] = None
    neg_risk_augmented: Optional[bool] = None
    event_volume: float = 0.0


def parse_ts(value: Any) -> Optional[float]:
    """Gamma timestamps: `2026-12-22 01:15:00+00`, `2026-12-22T01:15:00Z`."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip().replace(" ", "T", 1)
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    elif re.search(r"[+-]\d\d$", text):
        text += ":00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def _json_list(value: Any) -> Optional[list[Any]]:
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            out = json.loads(value)
        except ValueError:
            return None
        return out if isinstance(out, list) else None
    return None


def candidates_from_events(events: list[Any], now_s: float, cfg: SlateConfig) -> list[Candidate]:
    """The slate rule: a moneyline, totals or spreads market of a two-outcome
    sports game that is not closed and whose game starts within `lead` from now
    or started less than `window` ago (`gameStartTime`)."""
    out: dict[str, Candidate] = {}
    for event in events:
        if not isinstance(event, dict):
            continue
        for market in event.get("markets") or []:
            if not isinstance(market, dict) or market.get("closed") or market.get("active") is False:
                continue
            kind = market.get("sportsMarketType")
            if kind not in SLATE_TYPES or market.get("enableOrderBook") is False:
                continue
            start = parse_ts(market.get("gameStartTime"))
            if start is None or not (start - cfg.lead_seconds <= now_s <= start + cfg.window_seconds):
                continue
            cid = market.get("conditionId")
            tokens = _json_list(market.get("clobTokenIds"))
            outcomes = _json_list(market.get("outcomes"))
            if (
                not isinstance(cid, str)
                or not _CONDITION.match(cid)
                or not tokens
                or len(tokens) != 2
                or not all(isinstance(t, str) and _TOKEN.match(t) for t in tokens)
                or tokens[0] == tokens[1]
                or not outcomes
                or len(outcomes) != 2
                or not all(isinstance(o, str) for o in outcomes)
            ):
                continue
            try:
                volume = float(market.get("volumeNum") if market.get("volumeNum") is not None else market.get("volume") or 0)
            except (TypeError, ValueError):
                volume = 0.0
            ev_slug = _extract_event_slug(market, str(event.get("slug") or "").strip())
            mkt_slug = market.get("slug").strip() if isinstance(market.get("slug"), str) else ""
            raw_events = market.get("events")
            first_ev = raw_events[0] if isinstance(raw_events, list) and raw_events and isinstance(raw_events[0], dict) else {}
            series_raw = event.get("seriesSlug") if isinstance(event.get("seriesSlug"), str) else first_ev.get("seriesSlug")
            series_slug = series_raw.strip() if isinstance(series_raw, str) else ""
            title_raw = event.get("title") if isinstance(event.get("title"), str) else first_ev.get("title")
            event_title = title_raw.strip() if isinstance(title_raw, str) else ""
            question = market.get("question").strip() if isinstance(market.get("question"), str) else ""
            end_date = market.get("endDate").strip() if isinstance(market.get("endDate"), str) else None
            out[cid.lower()] = Candidate(
                cid.lower(),
                (tokens[0], tokens[1]),
                (outcomes[0], outcomes[1]),
                start,
                kind,
                volume,
                mkt_slug or ev_slug,
                event_slug=ev_slug or mkt_slug,
                question=question,
                end_date=end_date,
                series_slug=series_slug,
                event_title=event_title,
            )
    return list(out.values())


def _to_finite_num(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        out = float(value)
        return out if math.isfinite(out) else None
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            return None
        try:
            out = float(stripped)
        except ValueError:
            return None
        return out if math.isfinite(out) else None
    return None


def _normalize_text(raw: str) -> str:
    return re.sub(r"[-_]+", " ", re.sub(r"['’]+", "", raw.lower()))


def is_sports_market(
    event_slug: str,
    market_slug: Optional[str],
    question: str,
    sports_market_type: Any = None,
) -> bool:
    if sports_market_type:
        return True
    ev_low = event_slug.lower()
    mk_low = (market_slug or "").lower()
    if any(ev_low.startswith(p) or mk_low.startswith(p) for p in _SPORTS_PREFIXES):
        return True
    text = _normalize_text(f"{event_slug} {market_slug or ''} {question}")
    return _SPORTS_TOKEN_RE.search(text) is not None


def classify_rewards_category(event_slug: str, question: str) -> str:
    text = _normalize_text(f"{event_slug} {question}")
    if _WEATHER_CATEGORY_RE.search(text):
        return "weather_daily"
    if _MACRO_POLITICS_CATEGORY_RE.search(text):
        return "macro_politics"
    if _CRYPTO_CATEGORY_RE.search(text):
        return "crypto"
    if _CULTURE_TECH_CATEGORY_RE.search(text):
        return "culture_tech"
    return "other"


def parse_clob_rewards_daily_rate(raw: Any) -> Optional[float]:
    """Rule 5 parser: `[]` -> `0.0` (explicitly unrewarded); list with >=1 finite
    rate -> sum; non-empty list with zero valid rates or absent/non-list -> `None`."""
    if not isinstance(raw, list):
        return None
    if len(raw) == 0:
        return 0.0
    total = 0.0
    seen_valid = False
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        val = _to_finite_num(entry.get("rewardsDailyRate"))
        if val is not None:
            total += val
            seen_valid = True
    return total if seen_valid else None


def _parse_mid(market: Mapping[str, Any]) -> Optional[float]:
    bb = _to_finite_num(market.get("bestBid"))
    ba = _to_finite_num(market.get("bestAsk"))
    if bb is not None and ba is not None and 0.0 < bb < ba < 1.0:
        return (bb + ba) / 2.0
    prices = _json_list(market.get("outcomePrices"))
    if prices and len(prices) >= 1:
        p0 = _to_finite_num(prices[0])
        if p0 is not None and 0.0 < p0 < 1.0:
            return p0
    return None


def _parse_strict_mid(market: Mapping[str, Any]) -> Optional[float]:
    """Reject crossed Gamma quotes (`bestBid >= bestAsk`) instead of falling back to `outcomePrices`."""
    bb = _to_finite_num(market.get("bestBid"))
    ba = _to_finite_num(market.get("bestAsk"))
    if bb is not None and ba is not None:
        if 0.0 < bb < ba < 1.0:
            return (bb + ba) / 2.0
        return None
    prices = _json_list(market.get("outcomePrices"))
    if prices and len(prices) >= 1:
        p0 = _to_finite_num(prices[0])
        if p0 is not None and 0.0 < p0 < 1.0:
            return p0
    return None


def _default_memory_probe() -> tuple[Optional[float], Optional[float]]:
    return cgroup_memory_usage_mb(), cgroup_memory_limit_mb()


def _is_cgroup_pressured(
    ratio: float,
    memory_probe: Optional[Callable[[], tuple[Optional[float], Optional[float]]]] = None,
) -> tuple[bool, Optional[float], Optional[float]]:
    """Fail open when cgroup usage or limit is unavailable (matching `recorder.py`)."""
    probe = memory_probe or _default_memory_probe
    try:
        used, limit = probe()
    except Exception:  # noqa: BLE001
        return False, None, None
    if used is None or limit is None or isinstance(used, bool) or isinstance(limit, bool):
        return False, used, limit
    if limit <= 0 or not math.isfinite(used) or not math.isfinite(limit):
        return False, used, limit
    return used >= limit * ratio, used, limit


def _parse_usd_number(raw: str) -> Optional[float]:
    cleaned = raw.strip().replace(",", "").replace("$", "")
    m = re.match(r"^(\d+(?:\.\d+)?)([kKmM])?$", cleaned)
    if not m:
        return None
    val = _to_finite_num(m.group(1))
    if val is None or val <= 0:
        return None
    unit = (m.group(2) or "").lower()
    if unit == "k":
        return val * 1_000.0
    if unit == "m":
        return val * 1_000_000.0
    return val


def _extract_tag_slugs(raw_tags: Any) -> list[str]:
    if not isinstance(raw_tags, list):
        return []
    out: list[str] = []
    for item in raw_tags:
        if isinstance(item, dict):
            slug = item.get("slug")
            if isinstance(slug, str) and slug.strip():
                out.append(slug.strip().lower())
        elif isinstance(item, str) and item.strip():
            out.append(item.strip().lower())
    return out


def is_tweet_market(
    event_slug: str,
    event_title: str,
    market_slug: str,
    question: str,
    tags: tuple[str, ...] | list[str] = (),
) -> bool:
    if any(t.lower() in _TWEET_TAG_SLUGS for t in tags):
        return True
    text = f"{event_slug} {event_title} {market_slug} {question}"
    return _TWEET_MARKET_RE.search(text) is not None


def is_ethics_blocked(text: str) -> bool:
    return _ETHICS_BLOCK_RE.search(text) is not None


def _match_crypto_symbol(text: str) -> Optional[str]:
    low = text.lower()
    for sym, pat in _CRYPTO_SYMBOL_PATTERNS:
        if pat.search(low):
            return sym
    return None


def classify_crypto_market(
    question: str,
    group_item_title: str,
    market_slug: str,
    event_slug: str,
    *,
    neg_risk: bool,
    end_s: Optional[float],
    now_s: float,
) -> Optional[tuple[str, str, float]]:
    """Return `(family, symbol, target_price)` for `daily_above` or `barrier` only."""
    if neg_risk or end_s is None:
        return None
    horizon = end_s - now_s
    if horizon <= 0:
        return None
    combined_title = f"{question} {group_item_title}".strip()
    if _CRYPTO_NON_PRICE_RE.search(combined_title):
        return None
    text = f"{combined_title} {market_slug} {event_slug}".lower()
    sym = _match_crypto_symbol(f"{combined_title} {market_slug}")
    if sym is None and not re.search(r"\bwill\b", question.lower()):
        sym = _match_crypto_symbol(event_slug)
    if sym is None:
        return None
    if _CRYPTO_UPDOWN_RE.search(text) or _CRYPTO_HOURLY_RE.search(f"{question} {market_slug} {event_slug}"):
        return None
    if _CRYPTO_BARRIER_RE.search(combined_title) or _CRYPTO_BARRIER_RE.search(text):
        if horizon > CRYPTO_BARRIER_MAX_HORIZON_SECONDS:
            return None
        m = _CRYPTO_BARRIER_TARGET_RE.search(question) or _CRYPTO_ARROW_TARGET_RE.search(f"{group_item_title} {question}")
        if not m:
            return None
        target = _parse_usd_number(m.group(1))
        return ("barrier", sym, target) if target is not None else None
    if _CRYPTO_RANGE_RE.search(combined_title):
        return None
    if horizon > CRYPTO_DAILY_ABOVE_MAX_HORIZON_SECONDS:
        return None
    m_above = _CRYPTO_ABOVE_RE.search(combined_title)
    if not m_above:
        return None
    strike = _parse_usd_number(m_above.group(1))
    return ("daily_above", sym, strike) if strike is not None else None


def _extract_event_slug(market: Mapping[str, Any], fallback_event_slug: str = "") -> str:
    if fallback_event_slug:
        return fallback_event_slug
    events = market.get("events")
    if isinstance(events, list):
        for ev in events:
            if isinstance(ev, dict) and isinstance(ev.get("slug"), str) and ev["slug"].strip():
                return ev["slug"].strip()
    slug = market.get("slug")
    return slug.strip() if isinstance(slug, str) else ""


def _extract_event_title(market: Mapping[str, Any], fallback_event_title: str = "") -> str:
    if fallback_event_title:
        return fallback_event_title
    events = market.get("events")
    if isinstance(events, list):
        for ev in events:
            if isinstance(ev, dict) and isinstance(ev.get("title"), str) and ev["title"].strip():
                return ev["title"].strip()
    return ""


def extract_rewards_meta(market: Mapping[str, Any], event_slug: str = "") -> dict[str, Any]:
    resolved_event = _extract_event_slug(market, event_slug)
    market_slug = market.get("slug") if isinstance(market.get("slug"), str) else None
    question = market.get("question") if isinstance(market.get("question"), str) else ""
    fee_schedule = market.get("feeSchedule")
    taker_fee_rate = _to_finite_num(fee_schedule.get("rate")) if isinstance(fee_schedule, dict) else None
    max_spread = _to_finite_num(market.get("rewardsMaxSpread"))
    min_size = _to_finite_num(market.get("rewardsMinSize"))
    tick_size = _to_finite_num(market.get("orderPriceMinTickSize"))
    order_min_size = _to_finite_num(market.get("orderMinSize"))
    closed = market.get("closed") if isinstance(market.get("closed"), bool) else None
    accepting_orders = market.get("acceptingOrders") if isinstance(market.get("acceptingOrders"), bool) else None
    fees_enabled = market.get("feesEnabled") if isinstance(market.get("feesEnabled"), bool) else None
    neg_risk = market.get("negRisk") if isinstance(market.get("negRisk"), bool) else None
    return {
        "daily_rate_usd": parse_clob_rewards_daily_rate(market.get("clobRewards")),
        "max_spread_cents": max_spread if max_spread is not None and max_spread > 0 else None,
        "min_size_shares": min_size if min_size is not None and min_size > 0 else None,
        "closed": closed,
        "accepting_orders": accepting_orders,
        "end_date": market.get("endDate") if isinstance(market.get("endDate"), str) else None,
        "category": classify_rewards_category(resolved_event, question),
        "event_slug": resolved_event or None,
        "market_slug": market_slug,
        "question": question or None,
        "group_item_title": market.get("groupItemTitle") if isinstance(market.get("groupItemTitle"), str) else None,
        "resolution_source": market.get("resolutionSource") if isinstance(market.get("resolutionSource"), str) else None,
        "tick_size": tick_size if tick_size is not None and tick_size > 0 else None,
        "order_min_size": order_min_size if order_min_size is not None and order_min_size > 0 else None,
        "fees_enabled": fees_enabled,
        "taker_fee_rate": taker_fee_rate if taker_fee_rate is not None and taker_fee_rate >= 0 else None,
        "neg_risk": neg_risk,
    }


def _valid_binary_rewards_market(market: Mapping[str, Any], event_slug: str = "") -> Optional[Candidate]:
    if (
        market.get("closed") is True
        or market.get("active") is False
        or market.get("acceptingOrders") is False
        or market.get("enableOrderBook") is False
    ):
        return None
    cid = market.get("conditionId")
    tokens = _json_list(market.get("clobTokenIds"))
    outcomes = _json_list(market.get("outcomes"))
    if (
        not isinstance(cid, str)
        or not _CONDITION.match(cid)
        or not tokens
        or len(tokens) != 2
        or not all(isinstance(t, str) and _TOKEN.match(t) for t in tokens)
        or tokens[0] == tokens[1]
        or not outcomes
        or len(outcomes) != 2
        or not all(isinstance(o, str) for o in outcomes)
    ):
        return None
    ev_slug = _extract_event_slug(market, event_slug)
    mkt_slug = market.get("slug") if isinstance(market.get("slug"), str) else ""
    question = market.get("question") if isinstance(market.get("question"), str) else ""
    if is_sports_market(ev_slug, mkt_slug, question, market.get("sportsMarketType")):
        return None
    meta = extract_rewards_meta(market, ev_slug)
    daily_rate = meta["daily_rate_usd"]
    max_spread = meta["max_spread_cents"]
    min_size = meta["min_size_shares"]
    if (
        daily_rate is None
        or daily_rate < REWARDS_MIN_DAILY_RATE_USD
        or max_spread is None
        or max_spread <= 0
        or min_size is None
        or not (0 < min_size <= REWARDS_MAX_MIN_SIZE_SHARES)
    ):
        return None
    mid = _parse_mid(market)
    if mid is None or not (REWARDS_MIN_MID <= mid <= REWARDS_MAX_MID):
        return None
    vol = _to_finite_num(market.get("volumeNum"))
    if vol is None:
        vol = _to_finite_num(market.get("volume")) or 0.0
    start_s = parse_ts(market.get("endDate")) or 0.0
    return Candidate(
        condition_id=cid.lower(),
        token_ids=(tokens[0], tokens[1]),
        outcomes=(outcomes[0], outcomes[1]),
        start_s=start_s,
        kind="rewards",
        volume=vol,
        slug=mkt_slug or ev_slug,
        hold_seconds=DEFAULT_REWARDS_HOLD_SECONDS,
        slate_kind="rewards",
        event_slug=ev_slug or mkt_slug or cid.lower(),
        daily_rate_usd=daily_rate,
        mid=mid,
        rewards_meta=meta,
    )


def rewards_candidates_from_payload(weather_events: list[Any], top_markets: list[Any]) -> list[Candidate]:
    """Union weather `/events` and top `/markets`, filtered by Rule 5 and non-sports rules."""
    out: dict[str, Candidate] = {}
    for event in weather_events:
        if not isinstance(event, dict):
            continue
        ev_slug = event.get("slug").strip() if isinstance(event.get("slug"), str) else ""
        for market in event.get("markets") or []:
            if not isinstance(market, dict):
                continue
            cand = _valid_binary_rewards_market(market, ev_slug)
            if cand is not None:
                out[cand.condition_id] = cand
    for market in top_markets:
        if not isinstance(market, dict):
            continue
        cand = _valid_binary_rewards_market(market, "")
        if cand is not None and cand.condition_id not in out:
            out[cand.condition_id] = cand
    return list(out.values())


def choose_rewards(
    candidates: list[Candidate],
    held_rewards: set[str],
    released: Mapping[str, float],
    cap: int,
    *,
    held_event_counts: Optional[Mapping[str, int]] = None,
    max_per_event: int = REWARDS_MAX_PER_EVENT,
) -> tuple[list[Candidate], int]:
    """Select new rewards markets respecting total `cap` and `max_per_event`
    (subtracting already-held brackets per `event_slug`). Within each event,
    prefer brackets closest to `0.50`, then `daily_rate_usd DESC`, `condition_id ASC`.
    Across events, rank by `daily_rate_usd DESC`, `condition_id ASC`."""
    if cap <= 0:
        return [], 0
    counts = Counter(held_event_counts or {})
    by_event: dict[str, list[Candidate]] = {}
    for c in candidates:
        if c.condition_id in held_rewards or c.condition_id in released:
            continue
        by_event.setdefault(c.event_slug or c.slug, []).append(c)
    eligible: list[Candidate] = []
    for ev_slug, group in by_event.items():
        left = max(0, max_per_event - counts.get(ev_slug, 0))
        if left == 0:
            continue
        group_sorted = sorted(
            group,
            key=lambda c: (
                abs((c.mid if c.mid is not None else 0.5) - 0.5),
                -(c.daily_rate_usd or 0.0),
                c.condition_id,
            ),
        )
        eligible.extend(group_sorted[:left])
    ranked = sorted(eligible, key=lambda c: (-(c.daily_rate_usd or 0.0), c.condition_id))
    room = max(0, cap - len(held_rewards))
    return ranked[:room], max(0, len(ranked) - room)


def _extract_awc_icao(resolution_source: Any) -> Optional[str]:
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
    if parsed.scheme != "https" or host not in _AWC_HOSTS or parsed.path != "/api/data/metar":
        return None
    ids = parse_qs(parsed.query).get("ids")
    if not ids:
        return None
    icao = ids[0].strip().upper()
    return icao if _ICAO_RE.match(icao) else None


def _normalize_contract_text(raw: str) -> str:
    return re.sub(r"\s+", " ", _normalize_text(raw.strip())).strip()


def classify_weather_temperature_contract(
    *,
    event_slug: Any = None,
    event_title: Any = None,
    market_slug: Any = None,
    question: Any = None,
) -> str:
    """Fail-closed daily-temperature contract classifier matching PR #996
    (`classifyMetarTemperatureContract` in `metar-weather-parser.ts`).
    Returns `'daily_high'` only when explicit daily-high wording appears and
    zero daily-low wording appears across all provided metadata fields."""
    fields = [
        _normalize_contract_text(v)
        for v in (event_slug, event_title, market_slug, question)
        if isinstance(v, str) and v.strip()
    ]
    if not fields:
        return "unknown"
    has_low = any(_DAILY_LOW_TEMP_RE.search(f) is not None for f in fields)
    has_high = any(_DAILY_HIGH_TEMP_RE.search(f) is not None for f in fields)
    if has_low and has_high:
        return "unknown"
    if has_low:
        return "daily_low"
    if has_high:
        return "daily_high"
    return "unknown"


def is_daily_high_weather_contract(
    *,
    event_slug: Any = None,
    event_title: Any = None,
    market_slug: Any = None,
    question: Any = None,
) -> bool:
    return (
        classify_weather_temperature_contract(
            event_slug=event_slug,
            event_title=event_title,
            market_slug=market_slug,
            question=question,
        )
        == "daily_high"
    )


def _valid_binary_weather_market(
    market: Mapping[str, Any], event_slug: str = "", event_title: str = ""
) -> Optional[Candidate]:
    if (
        market.get("closed") is True
        or market.get("active") is False
        or market.get("acceptingOrders") is False
        or market.get("enableOrderBook") is False
    ):
        return None
    icao = _extract_awc_icao(market.get("resolutionSource"))
    if not icao:
        return None
    cid = market.get("conditionId")
    tokens = _json_list(market.get("clobTokenIds"))
    outcomes = _json_list(market.get("outcomes"))
    if (
        not isinstance(cid, str)
        or not _CONDITION.match(cid)
        or not tokens
        or len(tokens) != 2
        or not all(isinstance(t, str) and _TOKEN.match(t) for t in tokens)
        or tokens[0] == tokens[1]
        or not outcomes
        or len(outcomes) != 2
        or not all(isinstance(o, str) for o in outcomes)
    ):
        return None
    ev_slug = _extract_event_slug(market, event_slug)
    ev_title = _extract_event_title(market, event_title)
    mkt_slug = market.get("slug") if isinstance(market.get("slug"), str) else ""
    question = market.get("question") if isinstance(market.get("question"), str) else ""
    if is_sports_market(ev_slug, mkt_slug, question, market.get("sportsMarketType")):
        return None
    if not is_daily_high_weather_contract(
        event_slug=ev_slug,
        event_title=ev_title,
        market_slug=mkt_slug,
        question=question,
    ):
        return None
    mid = _parse_mid(market)
    if mid is None or not (WEATHER_MIN_MID <= mid <= WEATHER_MAX_MID):
        return None
    # Rule 5: preserve extract_rewards_meta() verbatim ([] -> 0.0, None/malformed -> null).
    meta = extract_rewards_meta(market, ev_slug)
    vol = _to_finite_num(market.get("volumeNum"))
    if vol is None:
        vol = _to_finite_num(market.get("volume")) or 0.0
    end_date = market.get("endDate") if isinstance(market.get("endDate"), str) else None
    start_s = parse_ts(end_date) or 0.0
    return Candidate(
        condition_id=cid.lower(),
        token_ids=(tokens[0], tokens[1]),
        outcomes=(outcomes[0], outcomes[1]),
        start_s=start_s,
        kind="weather",
        volume=vol,
        slug=mkt_slug or ev_slug,
        hold_seconds=DEFAULT_WEATHER_HOLD_SECONDS,
        slate_kind="weather",
        event_slug=ev_slug or mkt_slug or cid.lower(),
        daily_rate_usd=meta["daily_rate_usd"],
        mid=mid,
        rewards_meta=meta,
        question=question,
        end_date=end_date,
    )


def weather_candidates_and_stations_from_events(
    weather_events: list[Any],
) -> tuple[list[Candidate], dict[str, dict[str, Any]]]:
    """Extract tradable-band daily-high AWC weather candidates (`mid in [0.05, 0.97]`,
    keeping unrewarded markets, failing closed on `daily_low`, contradictory, and
    ambiguous contracts per PR #996 / bug.5375) AND active AWC stations regardless of
    mid with two-tier priority (daily-high ICAOs first up to
    `WEATHER_MAX_DISCOVERED_ICAOS`, non-daily-high active AWC ICAOs filling only
    unused headroom without overwriting daily-high entries)."""
    candidates: dict[str, Candidate] = {}
    daily_high_stations: dict[str, dict[str, Any]] = {}
    fallback_stations: dict[str, dict[str, Any]] = {}
    for event in weather_events:
        if not isinstance(event, dict):
            continue
        ev_slug = event.get("slug").strip() if isinstance(event.get("slug"), str) else ""
        ev_title = event.get("title").strip() if isinstance(event.get("title"), str) else ""
        ev_end_date = event.get("endDate") if isinstance(event.get("endDate"), str) else None
        for market in event.get("markets") or []:
            if not isinstance(market, dict):
                continue
            if (
                market.get("closed") is True
                or market.get("active") is False
                or market.get("acceptingOrders") is False
                or market.get("enableOrderBook") is False
            ):
                continue
            rs = market.get("resolutionSource")
            icao = _extract_awc_icao(rs)
            if not icao:
                continue
            mkt_ev_slug = _extract_event_slug(market, ev_slug)
            mkt_ev_title = _extract_event_title(market, ev_title)
            mkt_slug = market.get("slug") if isinstance(market.get("slug"), str) else ""
            question = market.get("question") if isinstance(market.get("question"), str) else ""
            is_daily_high = is_daily_high_weather_contract(
                event_slug=mkt_ev_slug,
                event_title=mkt_ev_title,
                market_slug=mkt_slug,
                question=question,
            )
            cid = market.get("conditionId")
            if isinstance(cid, str) and _CONDITION.match(cid):
                target = daily_high_stations if is_daily_high else fallback_stations
                if icao not in target and len(target) < WEATHER_MAX_DISCOVERED_ICAOS:
                    target[icao] = {
                        "condition_id": cid.lower(),
                        "meta": {
                            "resolution_source": rs,
                            "event_slug": mkt_ev_slug or ev_slug,
                            "category": "weather_daily",
                        },
                    }
            if not is_daily_high:
                continue
            cand_market = dict(market)
            if not cand_market.get("endDate") and ev_end_date:
                cand_market["endDate"] = ev_end_date
            cand = _valid_binary_weather_market(cand_market, ev_slug, ev_title)
            if cand is not None:
                candidates[cand.condition_id] = cand
    stations: dict[str, dict[str, Any]] = dict(daily_high_stations)
    for icao, entry in fallback_stations.items():
        if len(stations) >= WEATHER_MAX_DISCOVERED_ICAOS:
            break
        stations.setdefault(icao, entry)
    return list(candidates.values()), stations


def choose_weather(
    candidates: list[Candidate],
    held_weather: set[str],
    held_rewards: set[str],
    released: Mapping[str, float],
    cap: int,
    *,
    held_event_counts: Optional[Mapping[str, int]] = None,
    max_per_event: int = WEATHER_MAX_PER_EVENT,
) -> tuple[list[Candidate], int]:
    """Select unheld AWC weather markets, expiring day ASC then round-robin rank-in-event,
    excluding markets already held by `rewards_markets` or cooling down."""
    if cap <= 0:
        return [], 0
    counts = Counter(held_event_counts or {})
    by_event: dict[str, list[Candidate]] = {}
    for c in candidates:
        if c.condition_id in held_weather or c.condition_id in held_rewards or c.condition_id in released:
            continue
        by_event.setdefault(c.event_slug or c.slug, []).append(c)
    eligible: list[tuple[str, int, Candidate]] = []
    for ev_slug, group in by_event.items():
        left = max(0, max_per_event - counts.get(ev_slug, 0))
        if left == 0:
            continue
        group_sorted = sorted(
            group,
            key=lambda c: (
                -c.volume,
                abs((c.mid if c.mid is not None else 0.5) - 0.65),
                c.condition_id,
            ),
        )
        for rank_idx, cand in enumerate(group_sorted[:left]):
            day_bucket = cand.end_date[:10] if isinstance(cand.end_date, str) and len(cand.end_date) >= 10 else "9999-99-99"
            eligible.append((day_bucket, rank_idx, cand))
    ranked = sorted(eligible, key=lambda item: (item[0], item[1], -item[2].volume, item[2].condition_id))
    room = max(0, cap - len(held_weather))
    picked = [item[2] for item in ranked[:room]]
    return picked, max(0, len(ranked) - room)


def _valid_binary_crypto_market(
    market: Mapping[str, Any],
    now_s: float,
    *,
    event_slug: str = "",
    event_title: str = "",
    event_end_date: Optional[str] = None,
    event_volume: float = 0.0,
) -> Optional[Candidate]:
    if (
        market.get("closed") is True
        or market.get("active") is False
        or market.get("acceptingOrders") is False
        or market.get("enableOrderBook") is False
    ):
        return None
    cid = market.get("conditionId")
    tokens = _json_list(market.get("clobTokenIds"))
    outcomes = _json_list(market.get("outcomes"))
    if (
        not isinstance(cid, str)
        or not _CONDITION.match(cid)
        or not tokens
        or len(tokens) != 2
        or not all(isinstance(t, str) and _TOKEN.match(t) for t in tokens)
        or tokens[0] == tokens[1]
        or not outcomes
        or len(outcomes) != 2
        or not all(isinstance(o, str) for o in outcomes)
    ):
        return None
    ev_slug = _extract_event_slug(market, event_slug)
    mkt_slug = market.get("slug") if isinstance(market.get("slug"), str) else ""
    question = market.get("question") if isinstance(market.get("question"), str) else ""
    group_item_title = market.get("groupItemTitle") if isinstance(market.get("groupItemTitle"), str) else ""
    if is_sports_market(ev_slug, mkt_slug, question, market.get("sportsMarketType")):
        return None
    end_date = market.get("endDate") if isinstance(market.get("endDate"), str) else event_end_date
    end_s = parse_ts(end_date)
    classified = classify_crypto_market(
        question,
        group_item_title,
        mkt_slug,
        ev_slug,
        neg_risk=bool(market.get("negRisk") is True),
        end_s=end_s,
        now_s=now_s,
    )
    if classified is None:
        return None
    family, sym, target = classified
    mid = _parse_strict_mid(market)
    if mid is None or not (CRYPTO_MIN_MID <= mid <= CRYPTO_MAX_MID):
        return None
    meta = extract_rewards_meta(market, ev_slug)
    meta["category"] = "crypto"
    meta["pool"] = "crypto"
    meta["crypto_family"] = family
    meta["crypto_symbol"] = sym
    meta["crypto_target"] = target
    vol = _to_finite_num(market.get("volumeNum"))
    if vol is None:
        vol = _to_finite_num(market.get("volume")) or 0.0
    return Candidate(
        condition_id=cid.lower(),
        token_ids=(tokens[0], tokens[1]),
        outcomes=(outcomes[0], outcomes[1]),
        start_s=end_s or 0.0,
        kind=family,
        volume=vol,
        slug=mkt_slug or ev_slug,
        hold_seconds=DEFAULT_CRYPTO_HOLD_SECONDS,
        slate_kind="crypto",
        event_slug=ev_slug or mkt_slug or cid.lower(),
        daily_rate_usd=meta["daily_rate_usd"],
        mid=mid,
        rewards_meta=meta,
        question=question,
        end_date=end_date,
        event_title=event_title,
        crypto_symbol=sym,
        crypto_strike=target,
        event_volume=event_volume,
    )


def crypto_candidates_and_symbols_from_events(
    events: list[Any], now_s: float
) -> tuple[list[Candidate], set[str]]:
    candidates: dict[str, Candidate] = {}
    symbols: set[str] = set()
    for event in events:
        if not isinstance(event, dict):
            continue
        if event.get("negRisk") is True:
            continue
        ev_slug = event.get("slug").strip() if isinstance(event.get("slug"), str) else ""
        ev_title = event.get("title").strip() if isinstance(event.get("title"), str) else ""
        ev_end = event.get("endDate") if isinstance(event.get("endDate"), str) else None
        ev_vol = _to_finite_num(event.get("volume24hr"))
        if ev_vol is None:
            ev_vol = _to_finite_num(event.get("volume")) or 0.0
        for market in event.get("markets") or []:
            if not isinstance(market, dict):
                continue
            cand = _valid_binary_crypto_market(
                market,
                now_s,
                event_slug=ev_slug,
                event_title=ev_title,
                event_end_date=ev_end,
                event_volume=ev_vol,
            )
            if cand is not None:
                candidates[cand.condition_id] = cand
                if cand.crypto_symbol:
                    symbols.add(cand.crypto_symbol)
    return list(candidates.values()), symbols


def choose_crypto(
    candidates: list[Candidate],
    held_crypto: set[str],
    held_other: set[str],
    released: Mapping[str, float],
    cap: int,
    *,
    held_event_counts: Optional[Mapping[str, int]] = None,
    max_per_event: int = CRYPTO_MAX_PER_EVENT,
) -> tuple[list[Candidate], int]:
    """Balance core (`[0.05, 0.95]`) and carry-tail (`[0.005, 0.05) U (0.95, 0.995]`)
    legs per event and interleave `daily_above` and `barrier` deterministically."""
    if cap <= 0:
        return [], 0
    excluded = held_crypto | held_other | set(released.keys())
    counts = Counter(held_event_counts or {})
    by_event: dict[str, list[Candidate]] = {}
    for c in candidates:
        if c.condition_id in excluded:
            continue
        by_event.setdefault(c.event_slug or c.slug, []).append(c)

    by_family: dict[str, list[Candidate]] = {"daily_above": [], "barrier": []}
    for ev_slug, group in sorted(by_event.items()):
        left = max(0, max_per_event - counts.get(ev_slug, 0))
        if left == 0:
            continue
        core = sorted(
            (c for c in group if 0.05 <= (c.mid if c.mid is not None else 0.5) <= 0.95),
            key=lambda c: (abs((c.mid if c.mid is not None else 0.5) - 0.5), -c.volume, c.condition_id),
        )
        tail = sorted(
            (c for c in group if (c.mid if c.mid is not None else 0.5) < 0.05 or (c.mid if c.mid is not None else 0.5) > 0.95),
            key=lambda c: (-c.volume, abs((c.mid if c.mid is not None else 0.5) - 0.97), c.condition_id),
        )
        # Interleave core & tail so carry [0.95, 0.995] and balanced strikes both enter.
        picked_ev: list[Candidate] = []
        i = j = 0
        while len(picked_ev) < left and (i < len(core) or j < len(tail)):
            if i < len(core):
                picked_ev.append(core[i])
                i += 1
            if len(picked_ev) < left and j < len(tail):
                picked_ev.append(tail[j])
                j += 1
        for c in picked_ev:
            by_family.setdefault(c.kind, []).append(c)

    for fam_list in by_family.values():
        fam_list.sort(key=lambda c: (c.start_s, -c.event_volume, -c.volume, c.condition_id))

    interleaved: list[Candidate] = []
    fams = ("daily_above", "barrier")
    idx = {"daily_above": 0, "barrier": 0}
    while idx["daily_above"] < len(by_family["daily_above"]) or idx["barrier"] < len(by_family["barrier"]):
        for fam in fams:
            if idx[fam] < len(by_family[fam]):
                interleaved.append(by_family[fam][idx[fam]])
                idx[fam] += 1

    room = max(0, cap - len(held_crypto))
    return interleaved[:room], max(0, len(interleaved) - room)


def negrisk_candidates_from_events(events: list[Any]) -> list[Candidate]:
    """Extract non-sports, non-tweet, non-weather, ethics-clean NegRisk legs
    (`mid in [0.02, 0.98]`), keeping only events with `>= NEGRISK_MIN_LEGS_PER_EVENT` legs."""
    out: list[Candidate] = []
    for event in events:
        if not isinstance(event, dict) or event.get("negRisk") is not True:
            continue
        ev_slug = event.get("slug").strip() if isinstance(event.get("slug"), str) else ""
        ev_title = event.get("title").strip() if isinstance(event.get("title"), str) else ""
        ev_end = event.get("endDate") if isinstance(event.get("endDate"), str) else None
        ev_aug = event.get("negRiskAugmented") if isinstance(event.get("negRiskAugmented"), bool) else None
        ev_tags = _extract_tag_slugs(event.get("tags"))
        if any(t in _SPORTS_TAG_SLUGS for t in ev_tags):
            continue
        if any(t in {"weather", "temperature"} for t in ev_tags):
            continue
        if _WEATHER_CATEGORY_RE.search(_normalize_text(f"{ev_title} {ev_slug}")):
            continue
        if is_tweet_market(ev_slug, ev_title, "", "", ev_tags):
            continue
        ev_desc_prefix = str(event.get("description") or "")[:MAX_ETHICS_DESC_CHARS]
        if is_ethics_blocked(f"{ev_title} {ev_slug} {ev_desc_prefix}"):
            continue
        ev_vol = _to_finite_num(event.get("volume24hr"))
        if ev_vol is None:
            ev_vol = _to_finite_num(event.get("volume")) or 0.0
        ev_cands: dict[str, Candidate] = {}
        for market in event.get("markets") or []:
            if not isinstance(market, dict):
                continue
            if (
                market.get("closed") is True
                or market.get("active") is False
                or market.get("acceptingOrders") is False
                or market.get("enableOrderBook") is False
                or market.get("negRisk") is False
            ):
                continue
            cid = market.get("conditionId")
            tokens = _json_list(market.get("clobTokenIds"))
            outcomes = _json_list(market.get("outcomes"))
            if (
                not isinstance(cid, str)
                or not _CONDITION.match(cid)
                or not tokens
                or len(tokens) != 2
                or not all(isinstance(t, str) and _TOKEN.match(t) for t in tokens)
                or tokens[0] == tokens[1]
                or not outcomes
                or len(outcomes) != 2
                or not all(isinstance(o, str) for o in outcomes)
            ):
                continue
            mkt_slug = market.get("slug") if isinstance(market.get("slug"), str) else ""
            question = market.get("question") if isinstance(market.get("question"), str) else ""
            if is_sports_market(ev_slug, mkt_slug, question, market.get("sportsMarketType")):
                continue
            if _extract_awc_icao(market.get("resolutionSource")) is not None:
                continue
            if _WEATHER_CATEGORY_RE.search(_normalize_text(f"{question} {mkt_slug}")):
                continue
            if is_tweet_market(ev_slug, ev_title, mkt_slug, question, ev_tags):
                continue
            if is_ethics_blocked(f"{question} {mkt_slug}"):
                continue
            mid = _parse_strict_mid(market)
            if mid is None or not (NEGRISK_MIN_MID <= mid <= NEGRISK_MAX_MID):
                continue
            end_date = market.get("endDate") if isinstance(market.get("endDate"), str) else ev_end
            start_s = parse_ts(end_date) or 0.0
            meta = extract_rewards_meta(market, ev_slug)
            meta["pool"] = "negrisk"
            meta["neg_risk_augmented"] = ev_aug
            vol = _to_finite_num(market.get("volumeNum"))
            if vol is None:
                vol = _to_finite_num(market.get("volume")) or 0.0
            ev_cands[cid.lower()] = Candidate(
                condition_id=cid.lower(),
                token_ids=(tokens[0], tokens[1]),
                outcomes=(outcomes[0], outcomes[1]),
                start_s=start_s,
                kind="negrisk",
                volume=vol,
                slug=mkt_slug or ev_slug,
                hold_seconds=DEFAULT_NEGRISK_HOLD_SECONDS,
                slate_kind="negrisk",
                event_slug=ev_slug or mkt_slug or cid.lower(),
                daily_rate_usd=meta["daily_rate_usd"],
                mid=mid,
                rewards_meta=meta,
                question=question,
                end_date=end_date,
                event_title=ev_title,
                neg_risk_augmented=ev_aug,
                event_volume=ev_vol,
            )
        if len(ev_cands) >= NEGRISK_MIN_LEGS_PER_EVENT:
            out.extend(ev_cands.values())
    return out


def choose_negrisk(
    candidates: list[Candidate],
    held_negrisk: set[str],
    held_other: set[str],
    released: Mapping[str, float],
    cap: int,
    now_s: float,
    *,
    held_event_counts: Optional[Mapping[str, int]] = None,
    max_per_event: int = NEGRISK_MAX_PER_EVENT,
    min_legs_per_event: int = NEGRISK_MIN_LEGS_PER_EVENT,
) -> tuple[list[Candidate], int]:
    """Exclude all other pools and `released` BEFORE checking `min_legs_per_event`
    so a partial hold in another pool cannot admit a 1-leg orphan NegRisk market."""
    if cap <= 0:
        return [], 0
    excluded = held_negrisk | held_other | set(released.keys())
    counts = Counter(held_event_counts or {})
    by_event: dict[str, list[Candidate]] = {}
    for c in candidates:
        if c.condition_id in excluded:
            continue
        by_event.setdefault(c.event_slug or c.slug, []).append(c)

    def event_sort_key(item: tuple[str, list[Candidate]]) -> tuple[int, int, int, float, str]:
        ev_slug, group = item
        sample = group[0]
        end_s = min((c.start_s for c in group if c.start_s > 0), default=0.0)
        unexpired = end_s > now_s
        near = unexpired and (end_s - now_s) <= NEGRISK_NEAR_HORIZON_SECONDS
        complete = sample.neg_risk_augmented is not True
        return (
            0 if unexpired else 1,
            0 if near else 1,
            0 if complete else 1,
            -sample.event_volume,
            ev_slug,
        )

    room = max(0, cap - len(held_negrisk))
    picked: list[Candidate] = []
    capped_out = 0
    for ev_slug, group in sorted(by_event.items(), key=event_sort_key):
        already_held = counts.get(ev_slug, 0)
        left_for_ev = max(0, max_per_event - already_held)
        if left_for_ev == 0:
            continue
        group_sorted = sorted(
            group,
            key=lambda c: (abs((c.mid if c.mid is not None else 0.5) - 0.5), -c.volume, c.condition_id),
        )[:left_for_ev]
        if already_held == 0 and len(group_sorted) < min_legs_per_event:
            continue
        available = room - len(picked)
        if already_held == 0 and available < min_legs_per_event:
            capped_out += len(group_sorted)
            continue
        if available <= 0:
            capped_out += len(group_sorted)
            continue
        take = group_sorted[:available]
        picked.extend(take)
        capped_out += max(0, len(group_sorted) - len(take))
    return picked, capped_out


def choose(
    candidates: list[Candidate], held: set[str], released: Mapping[str, float], cap: int
) -> tuple[list[Candidate], int]:
    """New markets to add, highest volume first, up to the cap. A held market
    is never evicted: the slate only releases on close. Returns
    `(to_add, capped_out)`."""
    fresh = sorted(
        (c for c in candidates if c.condition_id not in held and c.condition_id not in released),
        key=lambda c: (-c.volume, c.condition_id),
    )
    room = max(0, cap - len(held))
    return fresh[:room], max(0, len(fresh) - room)


# ─── discovery (async I/O off the hot path) ─────────────────────────────────

Fetch = Callable[[float], Awaitable[tuple[list[Any], dict[str, Any]]]]
RewardsFetch = Callable[[float], Awaitable[tuple[list[Any], list[Any], dict[str, Any]]]]
RewardsParamsFetch = Callable[[list[str]], Awaitable[dict[str, dict[str, Any]]]]
WeatherFetch = Callable[[float], Awaitable[tuple[list[Any], dict[str, Any]]]]
CryptoFetch = Callable[[float], Awaitable[tuple[list[Any], dict[str, Any]]]]
NegRiskFetch = Callable[[float], Awaitable[tuple[list[Any], dict[str, Any]]]]
MemoryProbe = Callable[[], tuple[Optional[float], Optional[float]]]


async def _read_bounded_bytes(client: Any, url: str, max_bytes: int, *, label: str = "gamma") -> bytes:
    """Stream HTTP GET and abort BEFORE exceeding `max_bytes` so compressed or
    oversized responses cannot spike RSS before `json.loads`."""
    async with client.stream("GET", url) as response:
        response.raise_for_status()
        chunks: list[bytes] = []
        total = 0
        async for chunk in response.aiter_bytes():
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"{label}_response_exceeds_{max_bytes}")
            chunks.append(chunk)
        return b"".join(chunks)


def _slim_markets_page(raw: bytes, now_s: float, cfg: SlateConfig) -> tuple[list[dict[str, Any]], int]:
    """Decode one `/markets` page and keep only in-window candidate fields so
    neither raw JSON nor unrelated props accumulate across pages (bug.5331)."""
    body = json.loads(raw)
    if not isinstance(body, list):
        raise ValueError("gamma_markets_not_list")
    slim: list[dict[str, Any]] = []
    for market in body:
        if not isinstance(market, dict) or market.get("closed") or market.get("active") is False:
            continue
        if market.get("sportsMarketType") not in SLATE_TYPES or market.get("enableOrderBook") is False:
            continue
        start = parse_ts(market.get("gameStartTime"))
        if start is None or not (start - cfg.lead_seconds <= now_s <= start + cfg.window_seconds):
            continue
        slim_item: dict[str, Any] = {k: market[k] for k in _SLIM_MARKET_KEYS if k in market}
        if isinstance(slim_item.get("events"), list):
            slim_events: list[dict[str, str]] = []
            for ev in slim_item["events"]:
                if not isinstance(ev, dict):
                    continue
                ev_slim = {
                    k: ev[k].strip()
                    for k in ("slug", "seriesSlug", "title")
                    if isinstance(ev.get(k), str) and ev[k].strip()
                }
                if ev_slim:
                    slim_events.append(ev_slim)
                    break
            slim_item["events"] = slim_events
        slim.append(slim_item)
    return slim, len(body)


def _slim_rewards_market(market: Mapping[str, Any]) -> dict[str, Any]:
    slim: dict[str, Any] = {k: market[k] for k in _SLIM_REWARDS_MARKET_KEYS if k in market}
    if isinstance(slim.get("events"), list):
        slim["events"] = [
            {"slug": ev["slug"]} for ev in slim["events"] if isinstance(ev, dict) and isinstance(ev.get("slug"), str)
        ][:1]
    return slim


def _slim_rewards_events_page(raw: bytes) -> list[dict[str, Any]]:
    body = json.loads(raw)
    if not isinstance(body, list):
        raise ValueError("gamma_weather_events_not_list")
    slim_events: list[dict[str, Any]] = []
    for ev in body:
        if not isinstance(ev, dict):
            continue
        markets = [
            _slim_rewards_market(m)
            for m in (ev.get("markets") or [])
            if isinstance(m, dict)
            and m.get("closed") is not True
            and m.get("active") is not False
            and m.get("acceptingOrders") is not False
            and m.get("enableOrderBook") is not False
            and not m.get("sportsMarketType")
            and m.get("clobRewards")
        ]
        if markets:
            slug = ev.get("slug") if isinstance(ev.get("slug"), str) else ""
            slim_events.append({"slug": slug, "markets": markets})
    return slim_events


def _slim_rewards_markets_page(raw: bytes) -> list[dict[str, Any]]:
    body = json.loads(raw)
    if not isinstance(body, list):
        raise ValueError("gamma_rewards_markets_not_list")
    return [
        _slim_rewards_market(m)
        for m in body
        if isinstance(m, dict)
        and m.get("closed") is not True
        and m.get("active") is not False
        and m.get("acceptingOrders") is not False
        and m.get("enableOrderBook") is not False
        and not m.get("sportsMarketType")
        and m.get("clobRewards")
    ]


def _slim_weather_events_page(raw: bytes) -> tuple[list[dict[str, Any]], int]:
    """Decode one windowed weather `/events` page, keeping active AWC markets
    including unrewarded (`clobRewards=[]` or `None`)."""
    body = json.loads(raw)
    if not isinstance(body, list):
        raise ValueError("gamma_weather_events_not_list")
    slim_events: list[dict[str, Any]] = []
    for ev in body:
        if not isinstance(ev, dict):
            continue
        markets = [
            _slim_rewards_market(m)
            for m in (ev.get("markets") or [])
            if isinstance(m, dict)
            and m.get("closed") is not True
            and m.get("active") is not False
            and m.get("acceptingOrders") is not False
            and m.get("enableOrderBook") is not False
            and not m.get("sportsMarketType")
            and _extract_awc_icao(m.get("resolutionSource")) is not None
        ]
        if markets:
            slug = ev.get("slug") if isinstance(ev.get("slug"), str) else ""
            title = ev.get("title").strip() if isinstance(ev.get("title"), str) else ""
            end_date = ev.get("endDate") if isinstance(ev.get("endDate"), str) else None
            slim_ev: dict[str, Any] = {"slug": slug, "markets": markets}
            if title:
                slim_ev["title"] = title
            if end_date is not None:
                slim_ev["endDate"] = end_date
            slim_events.append(slim_ev)
    return slim_events, len(body)


def _slim_crypto_events_page(raw: bytes) -> list[dict[str, Any]]:
    body = json.loads(raw)
    if not isinstance(body, list):
        raise ValueError("gamma_crypto_events_not_list")
    slim_events: list[dict[str, Any]] = []
    for ev in body:
        if not isinstance(ev, dict) or ev.get("negRisk") is True:
            continue
        markets = [
            _slim_rewards_market(m)
            for m in (ev.get("markets") or [])
            if isinstance(m, dict)
            and m.get("closed") is not True
            and m.get("active") is not False
            and m.get("acceptingOrders") is not False
            and m.get("enableOrderBook") is not False
            and m.get("negRisk") is not True
            and not m.get("sportsMarketType")
        ]
        if markets:
            slim_ev: dict[str, Any] = {
                "slug": ev.get("slug") if isinstance(ev.get("slug"), str) else "",
                "title": ev.get("title") if isinstance(ev.get("title"), str) else "",
                "negRisk": False,
                "volume24hr": ev.get("volume24hr"),
                "volume": ev.get("volume"),
                "markets": markets,
            }
            if isinstance(ev.get("endDate"), str):
                slim_ev["endDate"] = ev["endDate"]
            slim_events.append(slim_ev)
    return slim_events


def _slim_negrisk_events_page(raw: bytes) -> tuple[list[dict[str, Any]], int]:
    """Decode one `exclude_tag_id=1` `/events` page, checking ethics on
    `event.description[:2000]` before discarding description bloat."""
    body = json.loads(raw)
    if not isinstance(body, list):
        raise ValueError("gamma_negrisk_events_not_list")
    slim_events: list[dict[str, Any]] = []
    for ev in body:
        if not isinstance(ev, dict) or ev.get("negRisk") is not True:
            continue
        ev_slug = ev.get("slug").strip() if isinstance(ev.get("slug"), str) else ""
        ev_title = ev.get("title").strip() if isinstance(ev.get("title"), str) else ""
        ev_tags = _extract_tag_slugs(ev.get("tags"))
        if any(t in _SPORTS_TAG_SLUGS for t in ev_tags):
            continue
        if is_tweet_market(ev_slug, ev_title, "", "", ev_tags):
            continue
        ev_desc_prefix = str(ev.get("description") or "")[:MAX_ETHICS_DESC_CHARS]
        if is_ethics_blocked(f"{ev_title} {ev_slug} {ev_desc_prefix}"):
            continue
        markets = [
            _slim_rewards_market(m)
            for m in (ev.get("markets") or [])
            if isinstance(m, dict)
            and m.get("closed") is not True
            and m.get("active") is not False
            and m.get("acceptingOrders") is not False
            and m.get("enableOrderBook") is not False
            and m.get("negRisk") is not False
            and not m.get("sportsMarketType")
            and _extract_awc_icao(m.get("resolutionSource")) is None
        ]
        if len(markets) >= NEGRISK_MIN_LEGS_PER_EVENT:
            slim_ev: dict[str, Any] = {
                "slug": ev_slug,
                "title": ev_title,
                "negRisk": True,
                "negRiskAugmented": ev.get("negRiskAugmented") if isinstance(ev.get("negRiskAugmented"), bool) else None,
                "tags": [{"slug": t} for t in ev_tags],
                "volume24hr": ev.get("volume24hr"),
                "volume": ev.get("volume"),
                "markets": markets,
            }
            if isinstance(ev.get("endDate"), str):
                slim_ev["endDate"] = ev["endDate"]
            slim_events.append(slim_ev)
    return slim_events, len(body)


def _decode_rewards_params_chunk(raw: bytes, wanted: set[str]) -> dict[str, dict[str, Any]]:
    body = json.loads(raw)
    if not isinstance(body, list):
        raise ValueError("gamma_params_not_list")
    out: dict[str, dict[str, Any]] = {}
    for market in body:
        if not isinstance(market, dict):
            continue
        cid = market.get("conditionId")
        if not isinstance(cid, str):
            continue
        key = cid.lower()
        if key not in wanted:
            continue
        out[key] = extract_rewards_meta(market, "")
    return out


def gamma_fetcher(cfg: SlateConfig) -> Fetch:
    """Fetch top-volume moneyline/totals/spreads from Gamma `/markets` (~0.67 MB
    per 100-market page vs 18.6 MB for `/events` with inline props; 59/60 top-60
    overlap measured live 2026-12-24, bug.5331). Returns `[{'markets': slim}]`
    so `candidates_from_events` consumes both `/markets` and `/events` fixtures."""

    async def fetch(now_s: float) -> tuple[list[Any], dict[str, Any]]:
        import httpx

        def iso(ts: float) -> str:
            return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        # endDate equals gameStartTime for game markets; a few carry a later
        # endDate, so the upper bound reaches past the lead.
        start = iso(now_s - cfg.window_seconds)
        end = iso(now_s + cfg.lead_seconds + 6 * 3600)
        types_q = "&".join(f"sports_market_types={t}" for t in SLATE_TYPES)
        query = (
            f"closed=false&active=true&{types_q}"
            f"&end_date_min={start}&end_date_max={end}&order=volumeNum&ascending=false"
        )
        slim_markets: dict[str, dict[str, Any]] = {}
        meta = {"pages": 0, "errors": 0, "bytes": 0}
        async with httpx.AsyncClient(timeout=15.0, headers={"Accept": "application/json"}) as client:
            for page in range(cfg.max_pages):
                url = f"{cfg.gamma_url}/markets?{query}&limit={MARKETS_PAGE_SIZE}&offset={page * MARKETS_PAGE_SIZE}"
                try:
                    raw = await _read_bounded_bytes(client, url, cfg.rewards_markets_max_bytes)
                    raw_len = len(raw)
                    kept, page_len = await asyncio.to_thread(_slim_markets_page, raw, now_s, cfg)
                    del raw
                except Exception:  # noqa: BLE001 - a bad page is skipped, counted, retried next minute
                    meta["errors"] += 1
                    break
                meta["pages"] += 1
                meta["bytes"] += raw_len
                for market in kept:
                    cid = market.get("conditionId")
                    if isinstance(cid, str):
                        slim_markets[cid.lower()] = market
                if page_len < MARKETS_PAGE_SIZE:
                    break
        if meta["pages"] == 0:
            raise RuntimeError("gamma_unreachable")
        return [{"markets": list(slim_markets.values())}], meta

    return fetch


def gamma_rewards_fetcher(cfg: SlateConfig) -> RewardsFetch:
    """Two serialized, stream-capped Gamma calls (`weather /events` limit=30, 8 MiB;
    active `/markets` limit=100, 4 MiB). CLOB `/sampling-markets` is intentionally
    excluded from the 768 MiB sidecar."""

    async def fetch(_now_s: float) -> tuple[list[Any], list[Any], dict[str, Any]]:
        import httpx

        weather_events: list[dict[str, Any]] = []
        top_markets: list[dict[str, Any]] = []
        meta = {"pages": 0, "errors": 0, "bytes": 0}
        async with httpx.AsyncClient(timeout=15.0, headers={"Accept": "application/json"}) as client:
            weather_url = (
                f"{cfg.gamma_url}/events?active=true&closed=false&limit={REWARDS_EVENTS_LIMIT}"
                "&order=volume24hr&ascending=false&tag_slug=weather"
            )
            try:
                raw = await _read_bounded_bytes(client, weather_url, cfg.rewards_events_max_bytes)
                meta["bytes"] += len(raw)
                weather_events = await asyncio.to_thread(_slim_rewards_events_page, raw)
                del raw
                meta["pages"] += 1
                gc.collect()
                release_glibc_memory()
            except Exception:  # noqa: BLE001
                meta["errors"] += 1

            markets_url = (
                f"{cfg.gamma_url}/markets?active=true&closed=false&limit={REWARDS_MARKETS_LIMIT}"
                "&order=volume24hr&ascending=false"
            )
            try:
                raw = await _read_bounded_bytes(client, markets_url, cfg.rewards_markets_max_bytes)
                meta["bytes"] += len(raw)
                top_markets = await asyncio.to_thread(_slim_rewards_markets_page, raw)
                del raw
                meta["pages"] += 1
                gc.collect()
                release_glibc_memory()
            except Exception:  # noqa: BLE001
                meta["errors"] += 1

        if meta["pages"] == 0:
            raise RuntimeError("gamma_rewards_unreachable")
        return weather_events, top_markets, meta

    return fetch


def gamma_rewards_params_fetcher(cfg: SlateConfig) -> RewardsParamsFetch:
    """Periodic held-market parameter refresh using repeated `condition_ids=`
    params (`limit=50` for duplicate-row headroom; closure owned solely by
    `clob_closed_probe`). Skips failed chunks rather than fabricating zeros."""

    async def fetch(condition_ids: list[str]) -> dict[str, dict[str, Any]]:
        import httpx

        if not condition_ids or cfg.rewards_max_markets <= 0:
            return {}
        max_chunks = max(1, math.ceil(cfg.rewards_max_markets / REWARDS_PARAMS_CHUNK_SIZE))
        sorted_ids = sorted({c.lower() for c in condition_ids if isinstance(c, str) and _CONDITION.match(c)})
        chunks = [
            sorted_ids[i : i + REWARDS_PARAMS_CHUNK_SIZE]
            for i in range(0, len(sorted_ids), REWARDS_PARAMS_CHUNK_SIZE)
        ][:max_chunks]
        out: dict[str, dict[str, Any]] = {}
        async with httpx.AsyncClient(timeout=15.0, headers={"Accept": "application/json"}) as client:
            for chunk in chunks:
                qs = urlencode(
                    [("condition_ids", cid) for cid in chunk] + [("limit", str(REWARDS_PARAMS_QUERY_LIMIT))]
                )
                url = f"{cfg.gamma_url}/markets?{qs}"
                try:
                    raw = await _read_bounded_bytes(client, url, cfg.rewards_markets_max_bytes)
                    decoded = await asyncio.to_thread(_decode_rewards_params_chunk, raw, set(chunk))
                    del raw
                    out.update(decoded)
                    gc.collect()
                    release_glibc_memory()
                except Exception:  # noqa: BLE001 - Rule 5: skip failed chunk, never emit zeros
                    log.warning("rewards params refresh chunk failed", extra={"event": EVENT_SLATE_FAILED})
        return out

    return fetch


def gamma_weather_fetcher(cfg: SlateConfig, *, fetch_lock: Optional[asyncio.Lock] = None) -> WeatherFetch:
    """Windowed Gamma `/events?tag_slug=weather` fetcher covering `now-30h..now+30h`
    (Polymarket daily weather `endDate` is `12:00:00Z`), ordered deterministically
    by `volume24hr DESC`. Acquires `fetch_lock` per page so 60s sports refresh never
    stalls across all pages."""

    async def fetch(now_s: float) -> tuple[list[Any], dict[str, Any]]:
        import httpx

        def iso(ts: float) -> str:
            return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        start = iso(now_s - WEATHER_WINDOW_LOOKBACK_SECONDS)
        end = iso(now_s + WEATHER_WINDOW_LOOKAHEAD_SECONDS)
        slim_events: list[dict[str, Any]] = []
        meta = {"pages": 0, "errors": 0, "bytes": 0}
        async with httpx.AsyncClient(timeout=15.0, headers={"Accept": "application/json"}) as client:
            for page in range(max(1, cfg.weather_max_pages)):
                offset = page * WEATHER_EVENTS_PAGE_LIMIT
                url = (
                    f"{cfg.gamma_url}/events?active=true&closed=false&tag_slug=weather"
                    f"&end_date_min={start}&end_date_max={end}"
                    f"&order=volume24hr&ascending=false&limit={WEATHER_EVENTS_PAGE_LIMIT}&offset={offset}"
                )
                try:
                    if fetch_lock is not None:
                        async with fetch_lock:
                            raw = await _read_bounded_bytes(client, url, cfg.rewards_events_max_bytes)
                    else:
                        raw = await _read_bounded_bytes(client, url, cfg.rewards_events_max_bytes)
                    meta["bytes"] += len(raw)
                    page_events, page_len = await asyncio.to_thread(_slim_weather_events_page, raw)
                    del raw
                    slim_events.extend(page_events)
                    meta["pages"] += 1
                    gc.collect()
                    release_glibc_memory()
                except Exception:  # noqa: BLE001 - isolate bad page; keep already-slimmed pages
                    meta["errors"] += 1
                    break
                if page_len < WEATHER_EVENTS_PAGE_LIMIT:
                    break
        if meta["pages"] == 0:
            raise RuntimeError("gamma_weather_unreachable")
        return slim_events, meta

    return fetch


def gamma_crypto_fetcher(
    cfg: SlateConfig,
    *,
    fetch_lock: Optional[asyncio.Lock] = None,
    memory_probe: Optional[MemoryProbe] = None,
) -> CryptoFetch:
    """Serialized `tag_slug=crypto-prices` and `tag_slug=hit-price` `/events` reads
    (`limit=30`, `<= 8 MiB` each), acquiring `fetch_lock` and checking cgroup per URL.
    Returns `([], meta)` on cgroup backoff instead of raising."""

    async def fetch(_now_s: float) -> tuple[list[Any], dict[str, Any]]:
        import httpx

        slim_events: list[dict[str, Any]] = []
        meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0, "cgroup_backoff": False}
        async with httpx.AsyncClient(timeout=15.0, headers={"Accept": "application/json"}) as client:
            for tag in CRYPTO_TAG_SLUGS:
                pressured, used, limit = _is_cgroup_pressured(cfg.cgroup_backoff_ratio, memory_probe)
                if pressured:
                    meta["cgroup_backoff"] = True
                    meta["cgroup_mb"] = used
                    meta["mem_limit_mb"] = limit
                    break
                url = (
                    f"{cfg.gamma_url}/events?active=true&closed=false&tag_slug={tag}"
                    f"&limit={CRYPTO_EVENTS_PAGE_LIMIT}&order=volume24hr&ascending=false"
                )
                raw: Optional[bytes] = None
                try:
                    if fetch_lock is not None:
                        async with fetch_lock:
                            raw = await _read_bounded_bytes(client, url, cfg.crypto_events_max_bytes, label="gamma_crypto")
                    else:
                        raw = await _read_bounded_bytes(client, url, cfg.crypto_events_max_bytes, label="gamma_crypto")
                    meta["bytes"] += len(raw)
                    page_events = await asyncio.to_thread(_slim_crypto_events_page, raw)
                    slim_events.extend(page_events)
                    meta["pages"] += 1
                except Exception:  # noqa: BLE001 - isolate bad tag; keep already-slimmed events
                    meta["errors"] += 1
                finally:
                    raw = None
                    gc.collect()
                    release_glibc_memory()
        if meta["pages"] == 0 and not meta["cgroup_backoff"]:
            raise RuntimeError("gamma_crypto_unreachable")
        return slim_events, meta

    return fetch


def gamma_negrisk_fetcher(
    cfg: SlateConfig,
    *,
    fetch_lock: Optional[asyncio.Lock] = None,
    memory_probe: Optional[MemoryProbe] = None,
) -> NegRiskFetch:
    """Windowed `exclude_tag_id=1` `/events` reader (`limit=30`, `<= 2` pages, `<= 8 MiB`/page)
    checking cgroup and acquiring `fetch_lock` per page. Returns `([], meta)` on cgroup backoff."""

    async def fetch(_now_s: float) -> tuple[list[Any], dict[str, Any]]:
        import httpx

        slim_events: list[dict[str, Any]] = []
        meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0, "cgroup_backoff": False}
        async with httpx.AsyncClient(timeout=15.0, headers={"Accept": "application/json"}) as client:
            for page in range(max(1, cfg.negrisk_max_pages)):
                pressured, used, limit = _is_cgroup_pressured(cfg.cgroup_backoff_ratio, memory_probe)
                if pressured:
                    meta["cgroup_backoff"] = True
                    meta["cgroup_mb"] = used
                    meta["mem_limit_mb"] = limit
                    break
                offset = page * NEGRISK_EVENTS_PAGE_LIMIT
                url = (
                    f"{cfg.gamma_url}/events?active=true&closed=false&exclude_tag_id={GAMMA_SPORTS_TAG_ID}"
                    f"&limit={NEGRISK_EVENTS_PAGE_LIMIT}&offset={offset}&order=volume24hr&ascending=false"
                )
                raw: Optional[bytes] = None
                try:
                    if fetch_lock is not None:
                        async with fetch_lock:
                            raw = await _read_bounded_bytes(client, url, cfg.negrisk_events_max_bytes, label="gamma_negrisk")
                    else:
                        raw = await _read_bounded_bytes(client, url, cfg.negrisk_events_max_bytes, label="gamma_negrisk")
                    meta["bytes"] += len(raw)
                    page_events, page_len = await asyncio.to_thread(_slim_negrisk_events_page, raw)
                    slim_events.extend(page_events)
                    meta["pages"] += 1
                except Exception:  # noqa: BLE001 - isolate bad page; keep already-slimmed pages
                    meta["errors"] += 1
                    break
                finally:
                    raw = None
                    gc.collect()
                    release_glibc_memory()
                if page_len < NEGRISK_EVENTS_PAGE_LIMIT:
                    break
        if meta["pages"] == 0 and not meta["cgroup_backoff"]:
            raise RuntimeError("gamma_negrisk_unreachable")
        return slim_events, meta

    return fetch


class Slate:
    """Owns the sports, rewards, weather, crypto, and non-tweet NegRisk slate holds."""

    def __init__(
        self,
        venue: Any,
        config: SlateConfig,
        *,
        fetch: Optional[Fetch] = None,
        rewards_fetch: Optional[RewardsFetch] = None,
        rewards_params_fetch: Optional[RewardsParamsFetch] = None,
        weather_fetch: Optional[WeatherFetch] = None,
        crypto_fetch: Optional[CryptoFetch] = None,
        negrisk_fetch: Optional[NegRiskFetch] = None,
        memory_probe: Optional[MemoryProbe] = None,
        wall: Callable[[], float] = time.time,
    ) -> None:
        self.venue = venue
        self.config = config
        self._fetch_lock = asyncio.Lock()
        self._memory_probe = memory_probe
        self._fetch = fetch or gamma_fetcher(config)
        self._rewards_fetch = rewards_fetch or gamma_rewards_fetcher(config)
        self._rewards_params_fetch = rewards_params_fetch or gamma_rewards_params_fetcher(config)
        self._weather_fetch = weather_fetch or gamma_weather_fetcher(config, fetch_lock=self._fetch_lock)
        self._crypto_fetch = crypto_fetch or gamma_crypto_fetcher(
            config, fetch_lock=self._fetch_lock, memory_probe=self._memory_probe
        )
        self._negrisk_fetch = negrisk_fetch or gamma_negrisk_fetcher(
            config, fetch_lock=self._fetch_lock, memory_probe=self._memory_probe
        )
        self._wall = wall
        self.sports_markets: dict[str, Any] = {}
        self._sports_meta: dict[str, dict[str, Any]] = {}
        self.rewards_markets: dict[str, Any] = {}
        self._rewards_event_slugs: dict[str, str] = {}
        self._rewards_last_meta: dict[str, tuple[dict[str, Any], float]] = {}
        self.weather_markets: dict[str, Any] = {}
        self._weather_event_slugs: dict[str, str] = {}
        self._weather_last_meta: dict[str, dict[str, Any]] = {}
        self._discovered_weather_stations: dict[str, dict[str, Any]] = {}
        self._last_weather_discovery_at = 0.0
        self.crypto_markets: dict[str, Any] = {}
        self._crypto_event_slugs: dict[str, str] = {}
        self._crypto_last_meta: dict[str, dict[str, Any]] = {}
        self._discovered_crypto_symbols: set[str] = set()
        self.negrisk_markets: dict[str, Any] = {}
        self._negrisk_event_slugs: dict[str, str] = {}
        self._negrisk_last_meta: dict[str, dict[str, Any]] = {}
        self.released: dict[str, float] = {}
        self._pending: dict[str, float] = {}
        self._released_since = 0
        self._tasks: list[asyncio.Task] = []
        self.last: dict[str, Any] = {}
        self.last_rewards: dict[str, Any] = {}
        self.last_weather: dict[str, Any] = {}
        self.last_crypto: dict[str, Any] = {}
        self.last_negrisk: dict[str, Any] = {}
        self._rewards_backoff_s = 0.0
        self._weather_backoff_s = 0.0
        self._crypto_backoff_s = 0.0
        self._negrisk_backoff_s = 0.0
        self._next_rewards_params_at = 0.0
        self.refreshes = 0
        self.failures = 0

    @property
    def markets(self) -> dict[str, Any]:
        """Read-only union of all five record-only slate pools."""
        return {
            **self.sports_markets,
            **self.rewards_markets,
            **self.weather_markets,
            **self.crypto_markets,
            **self.negrisk_markets,
        }

    def _prune_released(self, now: float) -> None:
        self.released = {c: exp for c, exp in self.released.items() if exp > now}

    # ── lifecycle ───────────────────────────────────────────────────────────

    def start(self) -> None:
        loop = asyncio.get_running_loop()
        self._tasks = [
            loop.create_task(self._refresh_loop(), name="slate-refresh"),
            loop.create_task(self._instruments_loop(), name="slate-instruments"),
        ]
        if self.config.rewards_max_markets > 0:
            self._tasks.append(loop.create_task(self._rewards_loop(), name="slate-rewards-refresh"))
        if self.config.weather_max_markets > 0:
            self._tasks.append(loop.create_task(self._weather_loop(), name="slate-weather-refresh"))
        if self.config.crypto_max_markets > 0:
            self._tasks.append(loop.create_task(self._crypto_loop(), name="slate-crypto-refresh"))
        if self.config.negrisk_max_markets > 0:
            self._tasks.append(loop.create_task(self._negrisk_loop(), name="slate-negrisk-refresh"))
        log.info(
            "market slate started",
            extra={
                "event": EVENT_SLATE_STARTED,
                "max_markets": self.config.max_markets,
                "rewards_max_markets": self.config.rewards_max_markets,
                "weather_max_markets": self.config.weather_max_markets,
                "crypto_max_markets": self.config.crypto_max_markets,
                "negrisk_max_markets": self.config.negrisk_max_markets,
                "refresh_seconds": self.config.refresh_seconds,
                "rewards_refresh_seconds": self.config.rewards_refresh_seconds,
                "weather_refresh_seconds": self.config.weather_refresh_seconds,
                "crypto_refresh_seconds": self.config.crypto_refresh_seconds,
                "negrisk_refresh_seconds": self.config.negrisk_refresh_seconds,
            },
        )

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks = []

    async def _refresh_loop(self) -> None:
        while True:
            try:
                await self.refresh()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - discovery must never stop
                self.failures += 1
                log.warning(
                    "market slate refresh failed",
                    extra={"event": EVENT_SLATE_FAILED, "error": f"{type(exc).__name__}: {exc}"[:200]},
                )
            await asyncio.sleep(self.config.refresh_seconds)

    async def _rewards_loop(self) -> None:
        while True:
            sleep_s = self.config.rewards_refresh_seconds
            try:
                await self.refresh_rewards()
                now = self._wall()
                if now >= self._next_rewards_params_at:
                    self._next_rewards_params_at = now + self.config.rewards_params_refresh_seconds
                    await self.refresh_rewards_params()
                self._rewards_backoff_s = 0.0
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - discovery must never stop
                self.failures += 1
                self._rewards_backoff_s = (
                    min(3600.0, self._rewards_backoff_s * 2.0)
                    if self._rewards_backoff_s > 0
                    else self.config.rewards_refresh_seconds
                )
                sleep_s = self._rewards_backoff_s
                log.warning(
                    "rewards slate refresh failed",
                    extra={
                        "event": EVENT_SLATE_FAILED,
                        "slate_kind": "rewards",
                        "backoff_seconds": sleep_s,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
            await asyncio.sleep(sleep_s)

    async def _weather_loop(self) -> None:
        while True:
            sleep_s = self.config.weather_refresh_seconds
            try:
                await self.refresh_weather()
                self._weather_backoff_s = 0.0
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - discovery must never stop
                self.failures += 1
                self._weather_backoff_s = (
                    min(3600.0, self._weather_backoff_s * 2.0)
                    if self._weather_backoff_s > 0
                    else self.config.weather_refresh_seconds
                )
                sleep_s = self._weather_backoff_s
                log.warning(
                    "weather slate refresh failed",
                    extra={
                        "event": EVENT_SLATE_FAILED,
                        "slate_kind": "weather",
                        "backoff_seconds": sleep_s,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
            await asyncio.sleep(sleep_s)

    async def _crypto_loop(self) -> None:
        while True:
            sleep_s = self.config.crypto_refresh_seconds
            try:
                await self.refresh_crypto()
                self._crypto_backoff_s = 0.0
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - discovery must never stop
                self.failures += 1
                self._crypto_backoff_s = (
                    min(3600.0, self._crypto_backoff_s * 2.0)
                    if self._crypto_backoff_s > 0
                    else self.config.crypto_refresh_seconds
                )
                sleep_s = self._crypto_backoff_s
                log.warning(
                    "crypto slate refresh failed",
                    extra={
                        "event": EVENT_SLATE_FAILED,
                        "slate_kind": "crypto",
                        "backoff_seconds": sleep_s,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
            await asyncio.sleep(sleep_s)

    async def _negrisk_loop(self) -> None:
        while True:
            sleep_s = self.config.negrisk_refresh_seconds
            try:
                await self.refresh_negrisk()
                self._negrisk_backoff_s = 0.0
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - discovery must never stop
                self.failures += 1
                self._negrisk_backoff_s = (
                    min(3600.0, self._negrisk_backoff_s * 2.0)
                    if self._negrisk_backoff_s > 0
                    else self.config.negrisk_refresh_seconds
                )
                sleep_s = self._negrisk_backoff_s
                log.warning(
                    "negrisk slate refresh failed",
                    extra={
                        "event": EVENT_SLATE_FAILED,
                        "slate_kind": "negrisk",
                        "backoff_seconds": sleep_s,
                        "error": f"{type(exc).__name__}: {exc}"[:200],
                    },
                )
            await asyncio.sleep(sleep_s)

    async def _instruments_loop(self) -> None:
        while True:
            await asyncio.sleep(2.0)
            try:
                self.record_pending()
            except Exception:  # noqa: BLE001
                log.warning("market slate instrument pass failed", exc_info=True)

    # ── one refresh ─────────────────────────────────────────────────────────

    def _summary_counts(self) -> dict[str, int]:
        sports_held = len([c for c in self.sports_markets if self.venue.recorder.holds(c)])
        rewards_held = len([c for c in self.rewards_markets if self.venue.recorder.holds(c)])
        weather_held = len([c for c in self.weather_markets if self.venue.recorder.holds(c)])
        crypto_held = len([c for c in self.crypto_markets if self.venue.recorder.holds(c)])
        negrisk_held = len([c for c in self.negrisk_markets if self.venue.recorder.holds(c)])
        return {
            "sports_held": sports_held,
            "rewards_held": rewards_held,
            "rewards_candidates": int(self.last_rewards.get("candidates", 0)),
            "rewards_added": int(self.last_rewards.get("added", 0)),
            "rewards_capped_out": int(self.last_rewards.get("capped_out", 0)),
            "rewards_skipped_full": int(bool(self.last_rewards.get("skipped_full", False))),
            "weather_held": weather_held,
            "weather_discovered_icaos": len(self._discovered_weather_stations),
            "weather_candidates": int(self.last_weather.get("candidates", 0)),
            "weather_added": int(self.last_weather.get("added", 0)),
            "weather_capped_out": int(self.last_weather.get("capped_out", 0)),
            "crypto_held": crypto_held,
            "crypto_discovered_symbols": len(self.crypto_symbols()),
            "crypto_candidates": int(self.last_crypto.get("candidates", 0)),
            "crypto_added": int(self.last_crypto.get("added", 0)),
            "crypto_capped_out": int(self.last_crypto.get("capped_out", 0)),
            "negrisk_held": negrisk_held,
            "negrisk_candidates": int(self.last_negrisk.get("candidates", 0)),
            "negrisk_added": int(self.last_negrisk.get("added", 0)),
            "negrisk_capped_out": int(self.last_negrisk.get("capped_out", 0)),
        }

    async def refresh(self) -> dict[str, Any]:
        cfg = self.config
        t0 = time.monotonic()
        now = self._wall()
        self._prune_released(now)
        held = {c for c in self.sports_markets if self.venue.recorder.holds(c)}
        skipped_full = len(held) >= cfg.max_markets
        if skipped_full:
            events: list[Any] = []
            meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0}
            fetch_ms = 0.0
            candidates: list[Candidate] = []
            to_add: list[Candidate] = []
            capped = 0
        else:
            async with self._fetch_lock:
                events, meta = await self._fetch(now)
            fetch_ms = (time.monotonic() - t0) * 1000
            candidates = await asyncio.to_thread(candidates_from_events, events, now, cfg)
            del events
            to_add, capped = choose(candidates, held, self.released, cfg.max_markets)
            if meta.get("pages", 0) > 0:
                gc.collect()
                release_glibc_memory()
        added = refused = skipped = 0
        pending = self.venue.feed.pending()
        if to_add and pending > BACKOFF_PENDING:
            skipped, to_add = len(to_add), []
            log.warning(
                "market slate backed off, feed queue deep",
                extra={"event": EVENT_SLATE_BACKOFF, "pending": pending, "skipped": skipped, "threshold": BACKOFF_PENDING},
            )
        for i, cand in enumerate(to_add):
            if self.add(cand):
                added += 1
            else:
                refused += 1
            if (i + 1) % cfg.batch == 0:
                await asyncio.sleep(0)
        released, self._released_since = self._released_since, 0
        self.refreshes += 1
        union_held = len({c for c in self.markets if self.venue.recorder.holds(c)})
        self.last = {
            "candidates": len(candidates),
            "held": union_held,
            "tokens": 2 * len(self.markets),
            "added": added,
            "released": released,
            "capped_out": capped,
            "refused": refused,
            "backoff_skipped": skipped,
            "skipped_full": skipped_full,
            "max_markets": cfg.max_markets,
            "rewards_max_markets": cfg.rewards_max_markets,
            "fetch_ms": round(fetch_ms),
            "pages": meta.get("pages", 0),
            "page_errors": meta.get("errors", 0),
            "at": round(now),
            **self._summary_counts(),
        }
        log.info("market slate refreshed", extra={"event": EVENT_SLATE_REFRESHED, **self.last})
        return self.last

    async def refresh_rewards(self) -> dict[str, Any]:
        cfg = self.config
        t0 = time.monotonic()
        now = self._wall()
        self._prune_released(now)
        held = {c for c in self.rewards_markets if self.venue.recorder.holds(c)}
        skipped_full = cfg.rewards_max_markets <= 0 or len(held) >= cfg.rewards_max_markets
        if skipped_full:
            meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0}
            fetch_ms = 0.0
            candidates: list[Candidate] = []
            to_add: list[Candidate] = []
            capped = 0
        else:
            async with self._fetch_lock:
                weather_events, top_markets, meta = await self._rewards_fetch(now)
            fetch_ms = (time.monotonic() - t0) * 1000
            candidates = await asyncio.to_thread(rewards_candidates_from_payload, weather_events, top_markets)
            del weather_events, top_markets
            held_event_counts = Counter(
                self._rewards_event_slugs[c] for c in held if c in self._rewards_event_slugs
            )
            to_add, capped = choose_rewards(
                candidates,
                held,
                self.released,
                cfg.rewards_max_markets,
                held_event_counts=held_event_counts,
            )
            if meta.get("pages", 0) > 0:
                gc.collect()
                release_glibc_memory()
        added = refused = skipped = 0
        pending = self.venue.feed.pending()
        if to_add and pending > BACKOFF_PENDING:
            skipped, to_add = len(to_add), []
            log.warning(
                "rewards slate backed off, feed queue deep",
                extra={
                    "event": EVENT_SLATE_BACKOFF,
                    "slate_kind": "rewards",
                    "pending": pending,
                    "skipped": skipped,
                    "threshold": BACKOFF_PENDING,
                },
            )
        for i, cand in enumerate(to_add):
            if self.add_rewards(cand):
                added += 1
            else:
                refused += 1
            if (i + 1) % cfg.batch == 0:
                await asyncio.sleep(0)
        now_after = self._wall()
        self.last_rewards = {
            "candidates": len(candidates),
            "held": len([c for c in self.rewards_markets if self.venue.recorder.holds(c)]),
            "added": added,
            "capped_out": capped,
            "refused": refused,
            "backoff_skipped": skipped,
            "skipped_full": skipped_full,
            "max_markets": cfg.rewards_max_markets,
            "fetch_ms": round(fetch_ms),
            "pages": meta.get("pages", 0),
            "page_errors": meta.get("errors", 0),
            "at": round(now_after),
        }
        log.info(
            "market slate refreshed",
            extra={
                "event": EVENT_SLATE_REFRESHED,
                "slate_kind": "rewards",
                "candidates": len(candidates),
                "held": len({c for c in self.markets if self.venue.recorder.holds(c)}),
                "added": added,
                "released": 0,
                "capped_out": capped,
                "max_markets": cfg.max_markets,
                "rewards_max_markets": cfg.rewards_max_markets,
                **self._summary_counts(),
                "rewards_fetch_ms": round(fetch_ms),
                "rewards_page_errors": meta.get("errors", 0),
            },
        )
        return self.last_rewards

    async def refresh_weather(self) -> dict[str, Any]:
        cfg = self.config
        t0 = time.monotonic()
        now = self._wall()
        self._prune_released(now)
        held_weather = {c for c in self.weather_markets if self.venue.recorder.holds(c)}
        held_other = (
            set(self.rewards_markets)
            | set(self.crypto_markets)
            | set(self.negrisk_markets)
            | set(self.sports_markets)
        )
        pool_full = cfg.weather_max_markets <= 0 or len(held_weather) >= cfg.weather_max_markets
        discovery_fresh = (
            bool(self._discovered_weather_stations)
            and (now - self._last_weather_discovery_at) < cfg.weather_discovery_refresh_seconds
        )
        skipped_full = cfg.weather_max_markets <= 0 or (pool_full and discovery_fresh)
        if skipped_full:
            meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0}
            fetch_ms = 0.0
            candidates: list[Candidate] = []
            to_add: list[Candidate] = []
            capped = 0
        else:
            # Default gamma_weather_fetcher acquires _fetch_lock per page; custom fakes run unlocked.
            weather_events, meta = await self._weather_fetch(now)
            fetch_ms = (time.monotonic() - t0) * 1000
            candidates, stations = await asyncio.to_thread(
                weather_candidates_and_stations_from_events, weather_events
            )
            del weather_events
            if stations:
                self._discovered_weather_stations = stations
                self._last_weather_discovery_at = now
            held_event_counts = Counter(
                self._weather_event_slugs[c] for c in held_weather if c in self._weather_event_slugs
            )
            if pool_full:
                to_add, capped = [], 0
            else:
                to_add, capped = choose_weather(
                    candidates,
                    held_weather,
                    held_other,
                    self.released,
                    cfg.weather_max_markets,
                    held_event_counts=held_event_counts,
                )
            if meta.get("pages", 0) > 0:
                gc.collect()
                release_glibc_memory()
        added = refused = skipped = 0
        pending = self.venue.feed.pending()
        if to_add and pending > BACKOFF_PENDING:
            skipped, to_add = len(to_add), []
            log.warning(
                "weather slate backed off, feed queue deep",
                extra={
                    "event": EVENT_SLATE_BACKOFF,
                    "slate_kind": "weather",
                    "pending": pending,
                    "skipped": skipped,
                    "threshold": BACKOFF_PENDING,
                },
            )
        for i, cand in enumerate(to_add):
            if self.add_weather(cand):
                added += 1
            else:
                refused += 1
            if (i + 1) % cfg.batch == 0:
                await asyncio.sleep(0)
        now_after = self._wall()
        self.last_weather = {
            "candidates": len(candidates),
            "held": len([c for c in self.weather_markets if self.venue.recorder.holds(c)]),
            "discovered_icaos": len(self._discovered_weather_stations),
            "added": added,
            "capped_out": capped,
            "refused": refused,
            "backoff_skipped": skipped,
            "skipped_full": skipped_full,
            "max_markets": cfg.weather_max_markets,
            "fetch_ms": round(fetch_ms),
            "pages": meta.get("pages", 0),
            "page_errors": meta.get("errors", 0),
            "at": round(now_after),
        }
        log.info(
            "market slate refreshed",
            extra={
                "event": EVENT_SLATE_REFRESHED,
                "slate_kind": "weather",
                "candidates": len(candidates),
                "held": len({c for c in self.markets if self.venue.recorder.holds(c)}),
                "added": added,
                "released": 0,
                "capped_out": capped,
                "max_markets": cfg.max_markets,
                "rewards_max_markets": cfg.rewards_max_markets,
                "weather_max_markets": cfg.weather_max_markets,
                **self._summary_counts(),
                "weather_fetch_ms": round(fetch_ms),
                "weather_page_errors": meta.get("errors", 0),
            },
        )
        return self.last_weather

    async def refresh_crypto(self) -> dict[str, Any]:
        cfg = self.config
        t0 = time.monotonic()
        now = self._wall()
        self._prune_released(now)
        held_crypto = {c for c in self.crypto_markets if self.venue.recorder.holds(c)}
        held_other = (
            set(self.rewards_markets)
            | set(self.weather_markets)
            | set(self.negrisk_markets)
            | set(self.sports_markets)
        )
        skipped_full = cfg.crypto_max_markets <= 0 or len(held_crypto) >= cfg.crypto_max_markets
        cgroup_backoff = False
        if skipped_full:
            meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0}
            fetch_ms = 0.0
            candidates: list[Candidate] = []
            to_add: list[Candidate] = []
            capped = 0
        else:
            pressured, used, limit = _is_cgroup_pressured(cfg.cgroup_backoff_ratio, self._memory_probe)
            if pressured:
                cgroup_backoff = True
                log.warning(
                    "crypto slate backed off, cgroup memory pressure",
                    extra={
                        "event": EVENT_SLATE_BACKOFF,
                        "slate_kind": "crypto",
                        "reason": "cgroup_memory_pressure",
                        "cgroup_mb": used,
                        "mem_limit_mb": limit,
                        "ratio": cfg.cgroup_backoff_ratio,
                    },
                )
                meta = {"pages": 0, "errors": 0, "bytes": 0, "cgroup_backoff": True}
                fetch_ms = 0.0
                candidates = []
                to_add = []
                capped = 0
            else:
                events, meta = await self._crypto_fetch(now)
                fetch_ms = (time.monotonic() - t0) * 1000
                cgroup_backoff = bool(meta.get("cgroup_backoff"))
                if cgroup_backoff:
                    log.warning(
                        "crypto slate backed off, cgroup memory pressure",
                        extra={
                            "event": EVENT_SLATE_BACKOFF,
                            "slate_kind": "crypto",
                            "reason": "cgroup_memory_pressure",
                            "cgroup_mb": meta.get("cgroup_mb"),
                            "mem_limit_mb": meta.get("mem_limit_mb"),
                            "ratio": cfg.cgroup_backoff_ratio,
                        },
                    )
                    del events
                    candidates = []
                    to_add, capped = [], 0
                else:
                    candidates, symbols = await asyncio.to_thread(crypto_candidates_and_symbols_from_events, events, now)
                    del events
                    if symbols:
                        self._discovered_crypto_symbols = symbols
                    held_event_counts = Counter(
                        self._crypto_event_slugs[c] for c in held_crypto if c in self._crypto_event_slugs
                    )
                    to_add, capped = choose_crypto(
                        candidates,
                        held_crypto,
                        held_other,
                        self.released,
                        cfg.crypto_max_markets,
                        held_event_counts=held_event_counts,
                    )
                if meta.get("pages", 0) > 0:
                    gc.collect()
                    release_glibc_memory()
        added = refused = skipped = 0
        if to_add:
            pressured, used, limit = _is_cgroup_pressured(cfg.cgroup_backoff_ratio, self._memory_probe)
            if pressured:
                cgroup_backoff = True
                skipped, to_add = len(to_add), []
                log.warning(
                    "crypto slate backed off before add, cgroup memory pressure",
                    extra={
                        "event": EVENT_SLATE_BACKOFF,
                        "slate_kind": "crypto",
                        "reason": "cgroup_memory_pressure",
                        "cgroup_mb": used,
                        "mem_limit_mb": limit,
                        "skipped": skipped,
                    },
                )
        pending = self.venue.feed.pending()
        if to_add and pending > BACKOFF_PENDING:
            skipped, to_add = len(to_add), []
            log.warning(
                "crypto slate backed off, feed queue deep",
                extra={
                    "event": EVENT_SLATE_BACKOFF,
                    "slate_kind": "crypto",
                    "pending": pending,
                    "skipped": skipped,
                    "threshold": BACKOFF_PENDING,
                },
            )
        for i, cand in enumerate(to_add):
            if self.add_crypto(cand):
                added += 1
            else:
                refused += 1
            if (i + 1) % cfg.batch == 0:
                await asyncio.sleep(0)
        now_after = self._wall()
        self.last_crypto = {
            "candidates": len(candidates),
            "held": len([c for c in self.crypto_markets if self.venue.recorder.holds(c)]),
            "discovered_symbols": len(self.crypto_symbols()),
            "added": added,
            "capped_out": capped,
            "refused": refused,
            "backoff_skipped": skipped,
            "cgroup_backoff": cgroup_backoff,
            "skipped_full": skipped_full,
            "max_markets": cfg.crypto_max_markets,
            "fetch_ms": round(fetch_ms),
            "pages": meta.get("pages", 0),
            "page_errors": meta.get("errors", 0),
            "at": round(now_after),
        }
        log.info(
            "market slate refreshed",
            extra={
                "event": EVENT_SLATE_REFRESHED,
                "slate_kind": "crypto",
                "candidates": len(candidates),
                "held": len({c for c in self.markets if self.venue.recorder.holds(c)}),
                "added": added,
                "released": 0,
                "capped_out": capped,
                "max_markets": cfg.max_markets,
                "crypto_max_markets": cfg.crypto_max_markets,
                **self._summary_counts(),
                "crypto_fetch_ms": round(fetch_ms),
                "crypto_page_errors": meta.get("errors", 0),
                "crypto_cgroup_backoff": cgroup_backoff,
            },
        )
        return self.last_crypto

    async def refresh_negrisk(self) -> dict[str, Any]:
        cfg = self.config
        t0 = time.monotonic()
        now = self._wall()
        self._prune_released(now)
        held_negrisk = {c for c in self.negrisk_markets if self.venue.recorder.holds(c)}
        held_other = (
            set(self.rewards_markets)
            | set(self.weather_markets)
            | set(self.crypto_markets)
            | set(self.sports_markets)
        )
        skipped_full = cfg.negrisk_max_markets <= 0 or len(held_negrisk) >= cfg.negrisk_max_markets
        cgroup_backoff = False
        if skipped_full:
            meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0}
            fetch_ms = 0.0
            candidates: list[Candidate] = []
            to_add: list[Candidate] = []
            capped = 0
        else:
            pressured, used, limit = _is_cgroup_pressured(cfg.cgroup_backoff_ratio, self._memory_probe)
            if pressured:
                cgroup_backoff = True
                log.warning(
                    "negrisk slate backed off, cgroup memory pressure",
                    extra={
                        "event": EVENT_SLATE_BACKOFF,
                        "slate_kind": "negrisk",
                        "reason": "cgroup_memory_pressure",
                        "cgroup_mb": used,
                        "mem_limit_mb": limit,
                        "ratio": cfg.cgroup_backoff_ratio,
                    },
                )
                meta = {"pages": 0, "errors": 0, "bytes": 0, "cgroup_backoff": True}
                fetch_ms = 0.0
                candidates = []
                to_add = []
                capped = 0
            else:
                events, meta = await self._negrisk_fetch(now)
                fetch_ms = (time.monotonic() - t0) * 1000
                cgroup_backoff = bool(meta.get("cgroup_backoff"))
                if cgroup_backoff:
                    log.warning(
                        "negrisk slate backed off, cgroup memory pressure",
                        extra={
                            "event": EVENT_SLATE_BACKOFF,
                            "slate_kind": "negrisk",
                            "reason": "cgroup_memory_pressure",
                            "cgroup_mb": meta.get("cgroup_mb"),
                            "mem_limit_mb": meta.get("mem_limit_mb"),
                            "ratio": cfg.cgroup_backoff_ratio,
                        },
                    )
                    del events
                    candidates = []
                    to_add, capped = [], 0
                else:
                    candidates = await asyncio.to_thread(negrisk_candidates_from_events, events)
                    del events
                    held_event_counts = Counter(
                        self._negrisk_event_slugs[c] for c in held_negrisk if c in self._negrisk_event_slugs
                    )
                    to_add, capped = choose_negrisk(
                        candidates,
                        held_negrisk,
                        held_other,
                        self.released,
                        cfg.negrisk_max_markets,
                        now,
                        held_event_counts=held_event_counts,
                    )
                if meta.get("pages", 0) > 0:
                    gc.collect()
                    release_glibc_memory()
        added = refused = skipped = 0
        if to_add:
            pressured, used, limit = _is_cgroup_pressured(cfg.cgroup_backoff_ratio, self._memory_probe)
            if pressured:
                cgroup_backoff = True
                skipped, to_add = len(to_add), []
                log.warning(
                    "negrisk slate backed off before add, cgroup memory pressure",
                    extra={
                        "event": EVENT_SLATE_BACKOFF,
                        "slate_kind": "negrisk",
                        "reason": "cgroup_memory_pressure",
                        "cgroup_mb": used,
                        "mem_limit_mb": limit,
                        "skipped": skipped,
                    },
                )
        pending = self.venue.feed.pending()
        if to_add and pending > BACKOFF_PENDING:
            skipped, to_add = len(to_add), []
            log.warning(
                "negrisk slate backed off, feed queue deep",
                extra={
                    "event": EVENT_SLATE_BACKOFF,
                    "slate_kind": "negrisk",
                    "pending": pending,
                    "skipped": skipped,
                    "threshold": BACKOFF_PENDING,
                },
            )
        for i, cand in enumerate(to_add):
            if self.add_negrisk(cand):
                added += 1
            else:
                refused += 1
            if (i + 1) % cfg.batch == 0:
                await asyncio.sleep(0)
        now_after = self._wall()
        self.last_negrisk = {
            "candidates": len(candidates),
            "held": len([c for c in self.negrisk_markets if self.venue.recorder.holds(c)]),
            "added": added,
            "capped_out": capped,
            "refused": refused,
            "backoff_skipped": skipped,
            "cgroup_backoff": cgroup_backoff,
            "skipped_full": skipped_full,
            "max_markets": cfg.negrisk_max_markets,
            "fetch_ms": round(fetch_ms),
            "pages": meta.get("pages", 0),
            "page_errors": meta.get("errors", 0),
            "at": round(now_after),
        }
        log.info(
            "market slate refreshed",
            extra={
                "event": EVENT_SLATE_REFRESHED,
                "slate_kind": "negrisk",
                "candidates": len(candidates),
                "held": len({c for c in self.markets if self.venue.recorder.holds(c)}),
                "added": added,
                "released": 0,
                "capped_out": capped,
                "max_markets": cfg.max_markets,
                "negrisk_max_markets": cfg.negrisk_max_markets,
                **self._summary_counts(),
                "negrisk_fetch_ms": round(fetch_ms),
                "negrisk_page_errors": meta.get("errors", 0),
                "negrisk_cgroup_backoff": cgroup_backoff,
            },
        )
        return self.last_negrisk

    async def refresh_rewards_params(self) -> int:
        now = self._wall()
        self._prune_released(now)
        held_ids = sorted(c for c in self.rewards_markets if self.venue.recorder.holds(c))
        if not held_ids:
            return 0
        async with self._fetch_lock:
            fresh = await self._rewards_params_fetch(held_ids)
        if not fresh:
            return 0
        emitted = 0
        now_after = self._wall()
        for cid, meta in fresh.items():
            # Recheck hold membership after awaiting network I/O.
            if cid not in self.rewards_markets or not self.venue.recorder.holds(cid):
                continue
            prev = self._rewards_last_meta.get(cid)
            if prev is None or prev[0] != meta or (now_after - prev[1]) >= self.config.rewards_params_emit_seconds:
                self.venue.recorder.marker("rewards_params", condition_id=cid, **meta)
                self._rewards_last_meta[cid] = (meta, now_after)
                emitted += 1
        return emitted

    # ── add and release (loop thread) ───────────────────────────────────────

    def add(self, cand: Candidate) -> bool:
        """Hold a sports market for recording and put both tokens on the shared
        stream. False when recording refuses it (off, daily cap) or the feed
        is not running."""
        from paper_engine import Market  # local: slate.py imports without NautilusTrader in pure tests
        from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

        iids = tuple(get_polymarket_instrument_id(cand.condition_id, t) for t in cand.token_ids)
        market = Market(cand.condition_id, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
        if not self.venue.slate_hold(market, hold_seconds=cand.hold_seconds):
            return False
        self.sports_markets[cand.condition_id] = market
        self._sports_meta[cand.condition_id] = {
            "slug": cand.slug,
            "event_slug": cand.event_slug or cand.slug,
            "series_slug": cand.series_slug,
            "event_title": cand.event_title,
            "question": cand.question,
            "outcomes": list(cand.outcomes),
            "sports_market_type": cand.kind,
            "game_start_s": cand.start_s,
            "end_date": cand.end_date,
        }
        self._pending[cand.condition_id] = time.monotonic()
        return True

    def add_rewards(self, cand: Candidate) -> bool:
        """Hold a rewards/weather market at 36 h TTL (or upgrade an existing
        account hold monotonically) and emit its initial `rewards_params` marker."""
        from paper_engine import Market
        from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

        cid = cand.condition_id
        hold_s = cand.hold_seconds if cand.hold_seconds is not None else self.config.rewards_hold_seconds
        if self.venue.recorder.holds(cid):
            if not self.venue.recorder.upgrade_hold(cid, hold_seconds=hold_s):
                return False
            market = (
                self.sports_markets.get(cid)
                or self.weather_markets.get(cid)
                or self.crypto_markets.get(cid)
                or self.negrisk_markets.get(cid)
                or self.venue.markets.get(cid)
            )
            if market is None:
                iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
                market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
        else:
            iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
            market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
            if not self.venue.slate_hold(market, hold_seconds=hold_s):
                return False
        # Cleanly promote any held non-rewards pool market into rewards_markets without double-counting.
        self.weather_markets.pop(cid, None)
        self._weather_event_slugs.pop(cid, None)
        self._weather_last_meta.pop(cid, None)
        self.crypto_markets.pop(cid, None)
        self._crypto_event_slugs.pop(cid, None)
        self._crypto_last_meta.pop(cid, None)
        self.negrisk_markets.pop(cid, None)
        self._negrisk_event_slugs.pop(cid, None)
        self._negrisk_last_meta.pop(cid, None)
        self.rewards_markets[cid] = market
        self._rewards_event_slugs[cid] = cand.event_slug or cand.slug
        self._pending[cid] = time.monotonic()
        if cand.rewards_meta is not None:
            now = self._wall()
            self.venue.recorder.marker("rewards_params", condition_id=cid, **cand.rewards_meta)
            self._rewards_last_meta[cid] = (cand.rewards_meta, now)
        return True

    def add_weather(self, cand: Candidate) -> bool:
        """Hold an unrewarded AWC weather market at 30 h TTL (never overwriting
        other pools or downgrading hold TTL) and emit `rewards_params` once-only."""
        from paper_engine import Market
        from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

        cid = cand.condition_id
        if cid in self.rewards_markets or cid in self.crypto_markets or cid in self.negrisk_markets or cid in self.sports_markets:
            return False
        hold_s = cand.hold_seconds if cand.hold_seconds is not None else self.config.weather_hold_seconds
        if self.venue.recorder.holds(cid):
            if not self.venue.recorder.upgrade_hold(cid, hold_seconds=hold_s):
                return False
            market = self.venue.markets.get(cid)
            if market is None:
                iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
                market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
        else:
            iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
            market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
            if not self.venue.slate_hold(market, hold_seconds=hold_s):
                return False
        self.weather_markets[cid] = market
        self._weather_event_slugs[cid] = cand.event_slug or cand.slug
        self._pending[cid] = time.monotonic()
        if cand.rewards_meta is not None:
            self.venue.recorder.marker("rewards_params", condition_id=cid, **cand.rewards_meta)
            self._weather_last_meta[cid] = cand.rewards_meta
        return True

    def add_crypto(self, cand: Candidate) -> bool:
        """Hold a crypto `daily_above` or `barrier` market at 30 h TTL and emit
        once-only `rewards_params` preserving Rule 5 plus `pool="crypto"`."""
        from paper_engine import Market
        from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

        cid = cand.condition_id
        if (
            cid in self.rewards_markets
            or cid in self.weather_markets
            or cid in self.negrisk_markets
            or cid in self.sports_markets
        ):
            return False
        hold_s = cand.hold_seconds if cand.hold_seconds is not None else self.config.crypto_hold_seconds
        if self.venue.recorder.holds(cid):
            if not self.venue.recorder.upgrade_hold(cid, hold_seconds=hold_s):
                return False
            market = self.venue.markets.get(cid)
            if market is None:
                iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
                market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
        else:
            iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
            market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
            if not self.venue.slate_hold(market, hold_seconds=hold_s):
                return False
        self.crypto_markets[cid] = market
        self._crypto_event_slugs[cid] = cand.event_slug or cand.slug
        self._pending[cid] = time.monotonic()
        if cand.rewards_meta is not None:
            self.venue.recorder.marker("rewards_params", condition_id=cid, **cand.rewards_meta)
            self._crypto_last_meta[cid] = cand.rewards_meta
        return True

    def add_negrisk(self, cand: Candidate) -> bool:
        """Hold a non-tweet NegRisk market at 36 h TTL and emit once-only
        `rewards_params` preserving Rule 5 plus `pool="negrisk"`."""
        from paper_engine import Market
        from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

        cid = cand.condition_id
        if (
            cid in self.rewards_markets
            or cid in self.weather_markets
            or cid in self.crypto_markets
            or cid in self.sports_markets
        ):
            return False
        hold_s = cand.hold_seconds if cand.hold_seconds is not None else self.config.negrisk_hold_seconds
        if self.venue.recorder.holds(cid):
            if not self.venue.recorder.upgrade_hold(cid, hold_seconds=hold_s):
                return False
            market = self.venue.markets.get(cid)
            if market is None:
                iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
                market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
        else:
            iids = tuple(get_polymarket_instrument_id(cid, t) for t in cand.token_ids)
            market = Market(cid, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
            if not self.venue.slate_hold(market, hold_seconds=hold_s):
                return False
        self.negrisk_markets[cid] = market
        self._negrisk_event_slugs[cid] = cand.event_slug or cand.slug
        self._pending[cid] = time.monotonic()
        if cand.rewards_meta is not None:
            self.venue.recorder.marker("rewards_params", condition_id=cid, **cand.rewards_meta)
            self._negrisk_last_meta[cid] = cand.rewards_meta
        return True

    def on_release(self, condition_id: str, reason: str = "") -> Optional[Any]:
        """Called by `Venue.recorder_released`. Returns the slate's Market."""
        self._pending.pop(condition_id, None)
        sports_market = self.sports_markets.pop(condition_id, None)
        self._sports_meta.pop(condition_id, None)
        rewards_market = self.rewards_markets.pop(condition_id, None)
        self._rewards_event_slugs.pop(condition_id, None)
        self._rewards_last_meta.pop(condition_id, None)
        weather_market = self.weather_markets.pop(condition_id, None)
        self._weather_event_slugs.pop(condition_id, None)
        self._weather_last_meta.pop(condition_id, None)
        crypto_market = self.crypto_markets.pop(condition_id, None)
        self._crypto_event_slugs.pop(condition_id, None)
        self._crypto_last_meta.pop(condition_id, None)
        negrisk_market = self.negrisk_markets.pop(condition_id, None)
        self._negrisk_event_slugs.pop(condition_id, None)
        self._negrisk_last_meta.pop(condition_id, None)
        market = rewards_market or weather_market or crypto_market or negrisk_market or sports_market
        if market is not None:
            is_non_sports = any(
                m is not None for m in (rewards_market, weather_market, crypto_market, negrisk_market)
            )
            if is_non_sports and reason == "hold_expired":
                cooldown = self.config.rewards_hold_expired_cooldown_seconds
            else:
                cooldown = self.config.released_ttl_seconds
            self.released[condition_id] = self._wall() + cooldown
            self._released_since += 1
        return market

    def record_pending(self) -> None:
        """Write each new market's instruments once both are in the feed's
        cache (or after a bounded wait, so a market without them is not stuck)."""
        feed = self.venue.feed
        now = time.monotonic()
        for cid, since in list(self._pending.items()):
            market = (
                self.sports_markets.get(cid)
                or self.rewards_markets.get(cid)
                or self.weather_markets.get(cid)
                or self.crypto_markets.get(cid)
                or self.negrisk_markets.get(cid)
            )
            if market is None:
                self._pending.pop(cid, None)
                continue
            ready = all(feed.instrument(i) is not None for i in market.iids)
            if ready or now - since >= self.config.instruments_wait_seconds:
                self._pending.pop(cid, None)
                self.venue.recorder.record_instruments(market, feed)

    def held_rewards_metadata(self) -> list[dict[str, Any]]:
        """Read-only snapshot of metadata for currently held rewards/weather markets
        consumed by pluggable `ExternalSignalSource` providers."""
        return [
            {"condition_id": cid, "meta": dict(entry[0])}
            for cid, entry in self._rewards_last_meta.items()
            if cid in self.rewards_markets and isinstance(entry[0], Mapping)
        ]

    def held_weather_metadata(self) -> list[dict[str, Any]]:
        """Read-only snapshot of metadata for currently held unrewarded weather markets."""
        return [
            {"condition_id": cid, "meta": dict(meta)}
            for cid, meta in self._weather_last_meta.items()
            if cid in self.weather_markets and isinstance(meta, Mapping)
        ]

    def weather_station_metadata(self) -> list[dict[str, Any]]:
        """Read-only snapshot of all discovered active AWC stations across the
        windowed weather discovery pass (even when held brackets are capped)."""
        return [
            {"condition_id": str(entry.get("condition_id") or ""), "meta": dict(entry["meta"])}
            for entry in self._discovered_weather_stations.values()
            if isinstance(entry, Mapping) and isinstance(entry.get("meta"), Mapping)
        ]

    def held_sports_metadata(self) -> list[dict[str, Any]]:
        """Read-only snapshot of currently held sports markets for sports
        `ExternalSignalSource` plugins."""
        out: list[dict[str, Any]] = []
        for cid, market in self.sports_markets.items():
            meta = dict(self._sports_meta.get(cid) or {})
            if "outcomes" not in meta:
                outcomes = getattr(market, "outcomes", None)
                if outcomes is not None:
                    meta["outcomes"] = list(outcomes)
            out.append({"condition_id": cid, "meta": meta})
        return out

    def held_crypto_metadata(self) -> list[dict[str, Any]]:
        """Read-only snapshot of metadata for currently held crypto markets."""
        return [
            {"condition_id": cid, "meta": dict(meta)}
            for cid, meta in self._crypto_last_meta.items()
            if cid in self.crypto_markets and isinstance(meta, Mapping)
        ]

    def crypto_symbols(self) -> list[str]:
        """Sorted union of symbols across held `crypto_markets` and the last
        discovered symbol set so full-pool/backoff skips keep polling active."""
        syms = set(self._discovered_crypto_symbols)
        for cid, meta in self._crypto_last_meta.items():
            if cid in self.crypto_markets and isinstance(meta, Mapping):
                sym = meta.get("crypto_symbol")
                if isinstance(sym, str) and sym:
                    syms.add(sym)
        return sorted(syms)

    def held_negrisk_metadata(self) -> list[dict[str, Any]]:
        """Read-only snapshot of metadata for currently held non-tweet NegRisk markets."""
        return [
            {"condition_id": cid, "meta": dict(meta)}
            for cid, meta in self._negrisk_last_meta.items()
            if cid in self.negrisk_markets and isinstance(meta, Mapping)
        ]

    def status(self) -> dict[str, Any]:
        return {
            "enabled": True,
            "markets": len(self.markets),
            "tokens": 2 * len(self.markets),
            "sports_held": len(self.sports_markets),
            "rewards_held": len(self.rewards_markets),
            "weather_held": len(self.weather_markets),
            "weather_max_markets": self.config.weather_max_markets,
            "weather_discovered_icaos": len(self._discovered_weather_stations),
            "crypto_held": len(self.crypto_markets),
            "crypto_max_markets": self.config.crypto_max_markets,
            "crypto_discovered_symbols": len(self.crypto_symbols()),
            "negrisk_held": len(self.negrisk_markets),
            "negrisk_max_markets": self.config.negrisk_max_markets,
            "pending_instruments": len(self._pending),
            "refreshes": self.refreshes,
            "failures": self.failures,
            "recently_released": len(self.released),
            "last": dict(self.last),
            "last_rewards": dict(self.last_rewards),
            "last_weather": dict(self.last_weather),
            "last_crypto": dict(self.last_crypto),
            "last_negrisk": dict(self.last_negrisk),
        }
