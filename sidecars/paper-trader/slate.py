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
import re
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable, Mapping, Optional

from recorder import release_glibc_memory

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
)

# First default: half of the 120 markets measured locally. Preview's paper-trader
# lease is 500m CPU / 768Mi (bug.5267) and rung 2 paper arms share the process,
# so raise this constant only after a measured preview hour.
DEFAULT_MAX_MARKETS = 60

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


def config_from_environ(environ: Mapping[str, str], *, env: str) -> tuple[Optional[SlateConfig], str]:
    """`(config, "")` when the slate is on, else `(None, reason)`.

    On whenever `DEPLOY_ENVIRONMENT` is `preview` (the caller also needs the
    recorder on). `PAPER_RECORD_SLATE=off` is an undeclared local kill switch;
    no deploy setting is needed or declared."""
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
    refresh = float((environ.get("PAPER_RECORD_SLATE_REFRESH_SECONDS") or "60").strip() or 60)
    base = (environ.get("POLYMARKET_GAMMA_URL") or "https://gamma-api.polymarket.com").strip().rstrip("/")
    return SlateConfig(max_markets=cap, refresh_seconds=max(5.0, refresh), gamma_url=base), ""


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
            out[cid.lower()] = Candidate(
                cid.lower(), (tokens[0], tokens[1]), (outcomes[0], outcomes[1]), start, kind, volume, str(event.get("slug") or "")
            )
    return list(out.values())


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
        slim.append({k: market[k] for k in _SLIM_MARKET_KEYS if k in market})
    return slim, len(body)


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
                    response = await client.get(url)
                    response.raise_for_status()
                    raw = response.content
                    raw_len = len(raw)
                    del response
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


class Slate:
    """Owns the slate holds. Holds live in the recorder; the slate decides
    which markets to add and keeps the books for churn and re-adds."""

    def __init__(
        self,
        venue: Any,
        config: SlateConfig,
        *,
        fetch: Optional[Fetch] = None,
        wall: Callable[[], float] = time.time,
    ) -> None:
        self.venue = venue
        self.config = config
        self._fetch = fetch or gamma_fetcher(config)
        self._wall = wall
        self.markets: dict[str, Any] = {}  # condition id -> Market, slate-added and still held
        self.released: dict[str, float] = {}  # condition id -> release time
        self._pending: dict[str, float] = {}  # condition id -> added at, awaiting instruments
        self._released_since = 0
        self._tasks: list[asyncio.Task] = []
        self.last: dict[str, Any] = {}
        self.refreshes = 0
        self.failures = 0

    # ── lifecycle ───────────────────────────────────────────────────────────

    def start(self) -> None:
        loop = asyncio.get_running_loop()
        self._tasks = [
            loop.create_task(self._refresh_loop(), name="slate-refresh"),
            loop.create_task(self._instruments_loop(), name="slate-instruments"),
        ]
        log.info(
            "market slate started",
            extra={
                "event": EVENT_SLATE_STARTED,
                "max_markets": self.config.max_markets,
                "refresh_seconds": self.config.refresh_seconds,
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

    async def _instruments_loop(self) -> None:
        while True:
            await asyncio.sleep(2.0)
            try:
                self.record_pending()
            except Exception:  # noqa: BLE001
                log.warning("market slate instrument pass failed", exc_info=True)

    # ── one refresh ─────────────────────────────────────────────────────────

    async def refresh(self) -> dict[str, Any]:
        cfg = self.config
        t0 = time.monotonic()
        now = self._wall()
        self.released = {c: t for c, t in self.released.items() if now - t < cfg.released_ttl_seconds}
        held = {c for c in self.markets if self.venue.recorder.holds(c)}
        skipped_full = len(held) >= cfg.max_markets
        if skipped_full:
            events: list[Any] = []
            meta: dict[str, Any] = {"pages": 0, "errors": 0, "bytes": 0}
            fetch_ms = 0.0
            candidates: list[Candidate] = []
            to_add: list[Candidate] = []
            capped = 0
        else:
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
        self.last = {
            "candidates": len(candidates),
            "held": len([c for c in self.markets if self.venue.recorder.holds(c)]),
            "tokens": 2 * len(self.markets),
            "added": added,
            "released": released,
            "capped_out": capped,
            "refused": refused,
            "backoff_skipped": skipped,
            "skipped_full": skipped_full,
            "max_markets": cfg.max_markets,
            "fetch_ms": round(fetch_ms),
            "pages": meta.get("pages", 0),
            "page_errors": meta.get("errors", 0),
            "at": round(now),
        }
        log.info("market slate refreshed", extra={"event": EVENT_SLATE_REFRESHED, **self.last})
        return self.last

    # ── add and release (loop thread) ───────────────────────────────────────

    def add(self, cand: Candidate) -> bool:
        """Hold the market for recording and put both tokens on the shared
        stream. False when recording refuses it (off, daily cap) or the feed
        is not running."""
        from paper_engine import Market  # local: slate.py imports without NautilusTrader in pure tests
        from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id

        iids = tuple(get_polymarket_instrument_id(cand.condition_id, t) for t in cand.token_ids)
        market = Market(cand.condition_id, cand.token_ids, cand.outcomes, iids)  # type: ignore[arg-type]
        if not self.venue.slate_hold(market):
            return False
        self.markets[cand.condition_id] = market
        self._pending[cand.condition_id] = time.monotonic()
        return True

    def on_release(self, condition_id: str) -> Optional[Any]:
        """Called by `Venue.recorder_released`. Returns the slate's Market."""
        self._pending.pop(condition_id, None)
        market = self.markets.pop(condition_id, None)
        if market is not None:
            self.released[condition_id] = self._wall()
            self._released_since += 1
        return market

    def record_pending(self) -> None:
        """Write each new market's instruments once both are in the feed's
        cache (or after a bounded wait, so a market without them is not stuck)."""
        feed = self.venue.feed
        now = time.monotonic()
        for cid, since in list(self._pending.items()):
            market = self.markets.get(cid)
            if market is None:
                self._pending.pop(cid, None)
                continue
            ready = all(feed.instrument(i) is not None for i in market.iids)
            if ready or now - since >= self.config.instruments_wait_seconds:
                self._pending.pop(cid, None)
                self.venue.recorder.record_instruments(market, feed)

    def status(self) -> dict[str, Any]:
        return {
            "enabled": True,
            "markets": len(self.markets),
            "tokens": 2 * len(self.markets),
            "pending_instruments": len(self._pending),
            "refreshes": self.refreshes,
            "failures": self.failures,
            "recently_released": len(self.released),
            "last": dict(self.last),
        }
