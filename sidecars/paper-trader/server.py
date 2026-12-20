# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
poly-paper-sidecar v0 — FastAPI wrapper over agent-next/polymarket-paper-trader.

Contract (consumed by the cogni TS PaperAdapter at
`@cogni/poly-market-provider/adapters/paper`):

  GET  /healthz                       — liveness (process up)
  GET  /readyz                        — readiness (fill loop alive)
  GET  /version                       — { buildSha, upstreamPaperTraderSha }
  POST /place-order                   — PlaceOrderRequest → OrderReceipt
  POST /orders/{order_id}/cancel      — 204 on cancel, 404 idempotent
  GET  /orders                        — account-scoped open OrderReceipt[]
  GET  /orders/{order_id}             — 200 OrderReceipt | 404 not_found

Design (see proj.poly-paper-trading § "Design — PR 3"):

- One Engine per paper account, created lazily in an opaque account directory.
  Cash, SQLite state, orders, and fill loops never cross tenants.
- One `threading.Lock` per account guards every Engine call. Its background
  fill-poll thread acquires the same lock — there are no concurrent calls to
  one Engine, while independent tenants do not block each other.
- FastAPI handlers are sync `def` (not `async def`) so they run in FastAPI's
  internal threadpool — no `asyncio.to_thread` plumbing needed.
- Each account's in-memory `OrderState` map holds enough to map
  back to the cogni `OrderReceipt` shape (including the client_order_id we
  need to echo back). Pod restart wipes this — by design for v0; the cogni
  reconciler treats orphan pending rows the same as a CLOB outage would.
- bug.5018 — `filled_size_usdc` is the REALIZED USDC notional from the
  engine's `Trade.amount_usd`. `fill_price` / `total_shares` / `fees_usdc`
  carry the matching realized values. Populated ONLY on `status="filled"`.
  Receipts for non-filled statuses leave them unset; the FastAPI routes
  serialize with `response_model_exclude_none=True` so the wire OMITS those
  keys (the cogni TS `OrderReceiptSchema` accepts missing/undefined, not
  `null`). NEVER echo `intent.size_usdc` as realized.

This file deliberately writes NO fill logic. All matching, fee math, and
book-walk happens inside `pm_trader.Engine`. If upstream is wrong, file
upstream and bump `UPSTREAM_PAPER_TRADER_SHA`.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import sqlite3
import threading
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Optional

# SQLite default: a connection can only be used in the thread that created it.
# pm_trader.Engine opens its SQLite connection in its constructor (called on
# the lifespan thread), but our handlers run on FastAPI's threadpool and the
# fill loop runs on a daemon thread — all different from the lifespan thread.
# The global asyncio.Lock^W threading.Lock in Sidecar already serialises every
# Engine call, so the "unsafe cross-thread" SQLite condition isn't actually
# concurrent. Monkey-patch sqlite3.connect to disable the thread-affinity
# check BEFORE pm_trader is imported so the engine's connection allows
# cross-thread use under our lock. SQLite WAL handles file-level consistency.
_orig_sqlite_connect = sqlite3.connect


def _connect_no_thread_check(*args: Any, **kwargs: Any) -> sqlite3.Connection:
    kwargs.setdefault("check_same_thread", False)
    return _orig_sqlite_connect(*args, **kwargs)


sqlite3.connect = _connect_no_thread_check  # type: ignore[assignment]

from fastapi import FastAPI, HTTPException, Response  # noqa: E402
from pydantic import BaseModel, Field, StrictBool  # noqa: E402
from pm_trader.deadline import ActionDeadline, action_lock, sqlite_lifetime  # noqa: E402

# ─── Config (env-driven; defaults sourced from Dockerfile ENV) ──────────────

DATA_DIR = Path(os.environ.get("PM_TRADER_DATA_DIR", "/tmp/pm_trader"))
CHECK_ORDERS_INTERVAL_SECONDS = float(
    os.environ.get("PAPER_CHECK_ORDERS_INTERVAL_SECONDS", "30")
)
BUILD_SHA = os.environ.get("BUILD_SHA", "unknown")
UPSTREAM_PAPER_TRADER_SHA = os.environ.get("UPSTREAM_PAPER_TRADER_SHA", "unknown")

# Multi-node identity (https://cognidao.org/knowledge/node-observability-finish-pass § Multi-Node Identity). The
# sidecar is currently poly-specific (no envFrom on its container patch); if
# this image is ever generalised, lift NODE_ID into the ConfigMap and read
# from env. Hardcoded for now keeps every log + Loki query node-discriminable
# without a wider overlay change.
NODE_ID = os.environ.get("NODE_ID", "poly")
SERVICE_NAME = "poly-paper-sidecar"

# Per-process boot prefix for externally-visible order_ids. Upstream
# `pm_trader.Engine` assigns autoincrement SQLite ids that reset to 1 on every
# pod restart (data_dir lives under /tmp). Cogni persists the returned
# `order_id` in `poly_copy_trade_fills.order_id` behind a partial unique index
# (`poly_copy_trade_fills_order_id_unique`); without a per-boot prefix, the
# second pod after a restart silently collides with the first pod's rows and
# every paper fill errors out at the cogni-side UPDATE.
BOOT_ID = uuid.uuid4().hex[:12]


def _account_key(account_id: str) -> str:
    """Stable opaque namespace; tenant ids never enter paths or logs."""
    return hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:16]


def _externalize(account_key: str, upstream_id: Any) -> str:
    return f"{account_key}-{BOOT_ID}-{upstream_id}"


def _to_upstream_int(external_id: str, account_key: str) -> Optional[int]:
    """Recover the upstream int id for a cancel/get path. Returns None if the
    id was issued by a different process (different BOOT_ID) or is malformed —
    callers translate that to 404, matching the behaviour for an unknown id."""
    prefix = f"{account_key}-{BOOT_ID}-"
    if not external_id.startswith(prefix):
        return None
    raw = external_id[len(prefix):]
    try:
        return int(raw)
    except ValueError:
        return None


_BOOT_ID_SHAPE = re.compile(r"[0-9a-f]{12}")
_UPSTREAM_ID_SHAPE = re.compile(r"[0-9]+")

# bug.5201: whether this process found no simulator files for an account on
# its FIRST start attempt. Decided once per account per process: a failed
# start leaves files behind that a retry must not mistake for a prior boot's.
_FIRST_START_EMPTY: dict[str, bool] = {}


def _prior_boot(external_id: str, account_key: str) -> Optional[str]:
    """The issuing boot of this account's well-formed order id when another
    process issued it (bug.5201). Returns None for this boot's ids, other
    accounts' ids and malformed ids."""
    prefix = f"{account_key}-"
    if not external_id.startswith(prefix):
        return None
    parts = external_id[len(prefix):].split("-")
    if len(parts) != 2:
        return None
    boot, raw = parts
    if (
        boot == BOOT_ID
        or not _BOOT_ID_SHAPE.fullmatch(boot)
        or not _UPSTREAM_ID_SHAPE.fullmatch(raw)
    ):
        return None
    return boot


def _missing_order(order_id: str, account_key: str, started_empty: bool) -> HTTPException:
    """410 `simulator_state_lost` for a prior boot's id, only when this boot
    started the account's simulator from an empty data dir; 404 otherwise. A
    surviving data dir may still hold and fill the prior boot's orders."""
    boot = _prior_boot(order_id, account_key) if started_empty else None
    if boot is None:
        return HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
    log.info(
        "order from a prior boot",
        extra={
            "event": EVENT_SIMULATOR_STATE_LOST,
            "errorCode": ERROR_SIMULATOR_STATE_LOST,
            "order_id": order_id,
            "issuedBoot": boot,
        },
    )
    return HTTPException(
        status_code=410,
        detail={
            "code": ERROR_SIMULATOR_STATE_LOST,
            "issuedBoot": boot,
            "currentBoot": BOOT_ID,
        },
    )


# Cogni `market_id` is `"prediction-market:polymarket:<conditionId>"`
# (nodes/poly/packages/market-provider/src/adapters/polymarket/polymarket.normalize-fill.ts:79).
# Upstream `Engine.place_limit_order(slug_or_id, ...)` accepts a Polymarket slug
# OR conditionId. We strip the cogni prefix and pass the bare conditionId.
MARKET_ID_PREFIX = "prediction-market:polymarket:"

# Upstream LimitOrder.status (from pm_trader.orders) maps to cogni's canonical
# OrderStatus. Upstream uses British ``cancelled``; the TS port deliberately
# uses ``canceled``. Keep that spelling translation at this wire boundary so a
# successful safety cancel can always be parsed by ``OrderReceiptSchema``.
UPSTREAM_TO_COGNI_STATUS = {
    "pending": "open",
    "filled": "filled",
    "cancelled": "canceled",
    "canceled": "canceled",
    "expired": "canceled",
}

# ─── Event registry (mirrors nodes/poly/app/src/shared/observability/events) ─
# Convention: `adapter.<dep>.<verb>` per the repo's `EVENT_NAMES` registry.
# Listed here so callsites don't inline strings (per observability spec). If
# this sidecar were a TS service, these would live in its events.ts.

EVENT_SIDECAR_STARTED = "adapter.paper_sidecar.started"
EVENT_PLACE_COMPLETE = "adapter.paper_sidecar.place_order.complete"
EVENT_PLACE_ERROR = "adapter.paper_sidecar.place_order.error"
EVENT_CANCEL_COMPLETE = "adapter.paper_sidecar.cancel_order.complete"
EVENT_CANCEL_ERROR = "adapter.paper_sidecar.cancel_order.error"
EVENT_FILL_LOOP_TICK = "adapter.paper_sidecar.fill_loop.tick_complete"
EVENT_FILL_LOOP_ERROR = "adapter.paper_sidecar.fill_loop.error"
EVENT_ORDER_FILLED = "adapter.paper_sidecar.order_filled"
EVENT_FILL_LOOP_DROPPED = "adapter.paper_sidecar.fill_loop.result_dropped"
EVENT_SIMULATOR_STATE_LOST = "adapter.paper_sidecar.simulator_state_lost"

# Error code enum — every error log includes one of these so Loki/dashboards
# can distinguish timeout vs upstream-bug vs our-bug vs market-not-found.
ERROR_UPSTREAM_ENGINE_FAILED = "upstream_engine_failed"
ERROR_UPSTREAM_NO_ORDER_ID = "upstream_no_order_id"
ERROR_NOT_FOUND = "not_found"
ERROR_INVALID_ORDER_ID = "invalid_order_id"
ERROR_SIMULATOR_STATE_LOST = "simulator_state_lost"
ERROR_FILL_LOOP_ITERATION = "fill_loop_iteration_failed"
ERROR_FILL_LOOP_UNMAPPED_ID = "fill_loop_result_unmapped_id"


# ─── Structured JSON logging — one JSON object per line for Alloy → Loki ────
#
# Required base fields per https://cognidao.org/knowledge/node-observability-finish-pass § Multi-Node Identity:
#   - `nodeId` for cross-node disambiguation
#   - `service` for Loki `{service="..."}` filter
#   - `event` for stable event-name queries
# The cogni TS adapter (`PaperAdapter`) carries `client_order_id` through every
# request — including it here as a structured field lets Grafana join sidecar
# logs to TS Pino logs on the same `client_order_id`.

_BASE_FIELDS = {
    "nodeId": NODE_ID,
    "service": SERVICE_NAME,
    "bootId": BOOT_ID,
    "buildSha": BUILD_SHA,
    "env": os.environ.get("DEPLOY_ENVIRONMENT", "unknown"),
}


class _JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        out: dict[str, Any] = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname.lower(),
            "logger": record.name,
            "msg": record.getMessage(),
            **_BASE_FIELDS,
        }
        # Merge any `extra={...}` fields passed at the call site.
        for k, v in record.__dict__.items():
            if k in {
                "name",
                "msg",
                "args",
                "levelname",
                "levelno",
                "pathname",
                "filename",
                "module",
                "exc_info",
                "exc_text",
                "stack_info",
                "lineno",
                "funcName",
                "created",
                "msecs",
                "relativeCreated",
                "thread",
                "threadName",
                "processName",
                "process",
                "message",
                "taskName",
            }:
                continue
            out[k] = v
        if record.exc_info:
            out["exc"] = self.formatException(record.exc_info)
        return json.dumps(out, default=str)


_handler = logging.StreamHandler()
_handler.setFormatter(_JsonFormatter())
logging.root.handlers = [_handler]
logging.root.setLevel(os.environ.get("PINO_LOG_LEVEL", "info").upper())
log = logging.getLogger("poly-paper-sidecar")


# ─── Wire schemas (Pydantic) ────────────────────────────────────────────────


class PlaceOrderRequest(BaseModel):
    """Mirrors `PlaceOrderRequestSchema` in nodes/poly/packages/market-provider/
    src/adapters/paper/paper.adapter.ts:80."""

    account_id: str = Field(..., min_length=1)
    # Optional epoch deadline from the bounded qualification executor only.
    action_deadline_at_ms: Optional[int] = Field(None, gt=0)
    starting_balance_usdc: float = Field(..., gt=0)
    client_order_id: str = Field(..., min_length=1)
    market_id: str = Field(..., min_length=1)
    token_id: Optional[str] = None
    maker_post_only: StrictBool = False
    outcome: str = Field(..., min_length=1)
    side: str  # "BUY" | "SELL"
    size_usdc: float = Field(..., gt=0)
    limit_price: float = Field(..., gt=0)
    attributes: Optional[dict[str, Any]] = None


class OrderReceipt(BaseModel):
    """Mirrors `OrderReceiptSchema` in nodes/poly/packages/market-provider/
    src/domain/order.ts:134. fill_price / total_shares / fees_usdc are
    populated only on realized fills (status=filled) per bug.5018."""

    order_id: str
    client_order_id: str
    status: str
    filled_size_usdc: float
    fill_price: Optional[float] = None
    total_shares: Optional[float] = None
    fees_usdc: Optional[float] = None
    submitted_at: str
    attributes: Optional[dict[str, Any]] = None


# ─── Per-order in-memory shadow state ───────────────────────────────────────


def _maker_outcome(req: PlaceOrderRequest, engine: Any, condition: str, deadline: ActionDeadline) -> tuple[str, float]:
    """Validate exact identity and a fresh raw book before any order mutation."""
    def reject() -> None:
        raise HTTPException(status_code=422, detail="paper_maker_admission_refused")

    attrs = req.attributes or {}
    token = req.token_id
    if not token or any(key in attrs and attrs[key] != token for key in ("token_id", "asset")):
        reject()
    if req.side not in ("BUY", "SELL") or not math.isfinite(req.limit_price) or not 0 < req.limit_price < 1:
        reject()
    if attrs.get("placement", "limit") != "limit" or attrs.get("orderType", "GTC") != "GTC":
        reject()
    if attrs.get("condition_id", condition) != condition:
        reject()
    market = engine.api.get_market(condition, deadline=deadline)
    if market.condition_id.lower() != condition.lower():
        reject()
    matches = [name for name in market.outcomes if str(market.get_token_id(name)) == token]
    if len(matches) != 1:
        reject()
    outcome = matches[0]
    raw = req.outcome.strip()
    if raw.isdigit():
        index = int(raw)
        if index >= len(market.outcomes) or market.outcomes[index] != outcome:
            reject()
    elif raw.lower() != outcome.lower():
        reject()
    book = engine.api._clob_get("/book", params={"token_id": token}, deadline=deadline)
    if not isinstance(book, dict) or book.get("asset_id") != token or str(book.get("market", "")).lower() != condition.lower():
        reject()
    try:
        if isinstance(book["timestamp"], bool):
            reject()
        timestamp = float(book["timestamp"])
        now = time.time() * 1000
        if not math.isfinite(timestamp) or timestamp > now or now - timestamp > 5000:
            reject()
        sides = []
        for key in ("bids", "asks"):
            levels = book[key]
            if not isinstance(levels, list):
                reject()
            prices = []
            for level in levels:
                if isinstance(level["price"], bool) or isinstance(level["size"], bool):
                    reject()
                price, size = float(level["price"]), float(level["size"])
                if not math.isfinite(price) or not math.isfinite(size) or not 0 < price < 1 or size <= 0:
                    reject()
                prices.append(price)
            sides.append(prices)
        bids, asks = sides
        if (bids and asks and max(bids) >= min(asks)) or (req.side == "BUY" and (not asks or req.limit_price >= min(asks))) or (req.side == "SELL" and (not bids or req.limit_price <= max(bids))):
            reject()
    except (KeyError, TypeError, ValueError, OverflowError):
        reject()
    deadline.remaining()
    return outcome, timestamp


def _taker_outcome(req: PlaceOrderRequest, engine: Any, condition: str, deadline: ActionDeadline | None) -> str:
    """Exact token identity for the fill-or-kill taker route.

    Same identity checks as `_maker_outcome`, without its book freshness or
    no-cross rule: a taker is meant to cross the book.
    """
    def reject() -> None:
        raise HTTPException(status_code=422, detail="paper_taker_admission_refused")

    attrs = req.attributes or {}
    token = req.token_id
    if not token or any(key in attrs and attrs[key] != token for key in ("token_id", "asset")):
        reject()
    if req.side != "BUY" or not math.isfinite(req.limit_price) or not 0 < req.limit_price < 1:
        reject()
    if attrs.get("placement", "market_fok") != "market_fok" or attrs.get("orderType", "FOK") != "FOK":
        reject()
    if attrs.get("condition_id", condition) != condition:
        reject()
    market = engine.api.get_market(condition, **({"deadline": deadline} if deadline is not None else {}))
    if market.condition_id.lower() != condition.lower():
        reject()
    matches = [name for name in market.outcomes if str(market.get_token_id(name)) == token]
    if len(matches) != 1:
        reject()
    outcome = matches[0]
    raw = req.outcome.strip()
    if raw.isdigit():
        index = int(raw)
        if index >= len(market.outcomes) or market.outcomes[index] != outcome:
            reject()
    elif raw.lower() != outcome.lower():
        reject()
    return outcome


class OrderState:
    """Everything we need to construct an `OrderReceipt` from an order id.

    The upstream Engine doesn't track our `client_order_id` — we keep the
    mapping here. Volatile by design (pod restart wipes); the cogni reconciler
    closes orphan pending rows after its grace window.
    """

    __slots__ = (
        "upstream_id",
        "client_order_id",
        "intent_size_usdc",
        "status",
        "filled_size_usdc",
        "fill_price",
        "total_shares",
        "fees_usdc",
        "submitted_at",
        "extra",
    )

    def __init__(
        self,
        *,
        upstream_id: str,
        client_order_id: str,
        intent_size_usdc: float,
        status: str,
        filled_size_usdc: float,
        submitted_at: str,
        extra: dict[str, Any],
        fill_price: Optional[float] = None,
        total_shares: Optional[float] = None,
        fees_usdc: Optional[float] = None,
    ) -> None:
        self.upstream_id = upstream_id
        self.client_order_id = client_order_id
        self.intent_size_usdc = intent_size_usdc
        self.status = status
        self.filled_size_usdc = filled_size_usdc
        self.fill_price = fill_price
        self.total_shares = total_shares
        self.fees_usdc = fees_usdc
        self.submitted_at = submitted_at
        self.extra = extra


def _to_receipt(st: OrderState) -> OrderReceipt:
    return OrderReceipt(
        order_id=st.upstream_id,
        client_order_id=st.client_order_id,
        status=st.status,
        filled_size_usdc=st.filled_size_usdc,
        fill_price=st.fill_price,
        total_shares=st.total_shares,
        fees_usdc=st.fees_usdc,
        submitted_at=st.submitted_at,
        attributes={
            "upstream_status": st.extra.get("status"),
            "upstream_id": st.upstream_id,
            "market": st.extra.get("market"),
            "tokenId": st.extra.get("tokenId"),
            "outcome": st.extra.get("outcome"),
            "side": st.extra.get("side"),
            "price": st.extra.get("price"),
            "originalSize": st.extra.get("originalSize"),
            **({"post_only": True} if st.extra.get("post_only") is True else {}),
            "sizeMatched": (
                st.total_shares if st.total_shares is not None else 0.0
            ),
        },
    )


def _resolve_slug_or_id(req: PlaceOrderRequest) -> str:
    """Map cogni `market_id` → upstream `slug_or_id` (conditionId or slug)."""
    if req.market_id.startswith(MARKET_ID_PREFIX):
        return req.market_id[len(MARKET_ID_PREFIX) :]
    if req.attributes and isinstance(req.attributes.get("condition_id"), str):
        return req.attributes["condition_id"]
    # Last resort — pass through verbatim. Upstream will 4xx if it can't resolve.
    return req.market_id


def _resolve_outcome(req: PlaceOrderRequest, engine: Any, slug_or_id: str, deadline: ActionDeadline | None = None) -> str:
    """Map cogni `outcome` → an upstream outcome NAME.

    OUTCOME_IS_A_NAME_UPSTREAM. Cogni carries the outcome as the CTF leg INDEX
    ("0"/"1") because the live CLOB adapter addresses a leg by `token_id` and
    never needs the human label. The vendored engine takes the opposite view:
    `_validate_outcome` rejects anything not in `market.outcomes` (for a binary
    market, `["Yes","No"]`), so a verbatim "1" raises InvalidOutcomeError and
    the sidecar reports it as a generic 502 `upstream_engine_failed`.

    That asymmetry is why paper placement failed 100% while live succeeded —
    and it stayed invisible for as long as the algorithm only ever produced
    skips, because nothing reached this call. Translating here keeps the
    vendored package unpatched: identity mapping is this wrapper's job.

    Resolution order, most authoritative first:
      1. `token_id` — exact leg identity; ask the market which outcome owns it.
      2. a numeric index — position in `market.outcomes`.
      3. anything else — pass through; it is already a name, and the engine
         validates it against the real market rather than trusting us.
    """
    raw = (req.outcome or "").strip()
    token_id = req.token_id or (
        req.attributes.get("token_id") if req.attributes else None
    )
    needs_mapping = bool(token_id) or raw.isdigit()
    if not needs_mapping:
        return raw

    market = engine.api.get_market(slug_or_id, **({"deadline": deadline} if deadline is not None else {}))
    outcomes = list(getattr(market, "outcomes", []) or [])

    if token_id:
        for name in outcomes:
            try:
                if str(market.get_token_id(name)) == str(token_id):
                    return name
            except Exception:  # noqa: BLE001 - a market that cannot answer for
                continue       # one leg should not veto the index fallback
    if raw.isdigit():
        idx = int(raw)
        if 0 <= idx < len(outcomes):
            return outcomes[idx]
    # Unmappable: hand the raw value to the engine so ITS validator produces the
    # error, listing the outcomes it actually accepts. Never invent a leg —
    # guessing "Yes" here would place a real paper trade on the wrong side.
    return raw


# ─── Sidecar — wraps Engine + lifespan + lock + fill loop ───────────────────


class Sidecar:
    """One isolated paper-account engine and order namespace."""

    def __init__(self, account_id: str, starting_balance_usdc: float) -> None:
        self.account_key = _account_key(account_id)
        self.starting_balance_usdc = starting_balance_usdc
        self.engine: Optional[Any] = None  # pm_trader.engine.Engine
        self.lock = threading.Lock()
        self.orders: dict[str, OrderState] = {}
        self._fill_thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        # bug.5201: True only when this boot found no prior simulator files
        # for the account, so no earlier boot's order can survive here.
        self.started_empty = False

    def start(self, deadline: ActionDeadline | None = None) -> None:
        from pm_trader.engine import Engine

        # Reset stop flag so a restarted lifespan (e.g. across tests) gets a
        # fresh thread that doesn't see a stale set-event and exit immediately.
        self._stop.clear()

        account_dir = DATA_DIR / self.account_key
        self.started_empty = _FIRST_START_EMPTY.setdefault(
            self.account_key,
            not account_dir.exists() or not any(account_dir.iterdir()),
        )
        try:
            options = {"deadline": deadline} if deadline is not None else {}
            self.engine = Engine(data_dir=account_dir, **options)
            try:
                self.engine.init_account(balance=self.starting_balance_usdc, **options)
            except Exception:
                # Preserve the ordinary legacy startup policy. Bounded startup
                # cannot swallow an expired or failed native initialization.
                if deadline is not None:
                    raise
            if deadline is not None:
                deadline.remaining()
            self._fill_thread = threading.Thread(
                target=self._fill_loop, daemon=True, name="paper-fill-loop"
            )
            self._fill_thread.start()
            if deadline is not None:
                deadline.remaining()
        except BaseException:
            self._stop.set()
            if self.engine is not None:
                self.engine.close()
                self.engine = None
            raise
        log.info(
            "sidecar started",
            extra={
                "event": EVENT_SIDECAR_STARTED,
                "account_key": self.account_key,
                "data_dir": str(account_dir),
                "check_interval_s": CHECK_ORDERS_INTERVAL_SECONDS,
                "upstream_sha": UPSTREAM_PAPER_TRADER_SHA[:12],
                "build_sha": BUILD_SHA[:12],
            },
        )

    def stop(self) -> None:
        self._stop.set()
        if self._fill_thread and self._fill_thread.is_alive():
            self._fill_thread.join(timeout=5)
        if self.engine is not None:
            try:
                self.engine.close()
            except Exception:
                pass

    def _fill_loop(self) -> None:
        """Polls `engine.check_orders()` on a fixed interval. Without this,
        resting paper limits never transition to filled. Emits a per-tick
        heartbeat so Loki has a presence signal (per observability self-check
        #4: explicit failure logs + heartbeat for adapter liveness)."""
        while not self._stop.wait(CHECK_ORDERS_INTERVAL_SECONDS):
            try:
                with self.lock:
                    if self._stop.is_set():
                        return
                    filled = self.engine.check_orders()  # type: ignore[union-attr]
                filled_count = 0
                dropped_count = 0
                # `engine.check_orders()` returns wrapped entries:
                # ``[{"order": {"id": <int>, ...}, "action": "filled" | ...}]``
                # — see ``_order_to_dict`` in ``vendor/pm_trader/engine.py``.
                # Reading ``d["id"]`` directly returns "" and every fill is
                # silently dropped (server kept OrderState="open" forever,
                # cogni reconciler never observed paper fills). The action
                # filter limits us to genuine fills — expired/rejected entries
                # don't get the same OrderState transition.
                for d in filled:
                    if d.get("action") != "filled":
                        continue
                    upstream_id = d.get("order", {}).get("id", "")
                    oid = _externalize(self.account_key, upstream_id)
                    st = self.orders.get(oid)
                    if st is None:
                        # Engine reported a fill we never placed (different
                        # BOOT_ID after pod restart, or a manual upstream
                        # write). Surface it instead of dropping silently —
                        # the prior silent-drop on every fill is exactly how
                        # paper trade reported 0 fills for weeks. See
                        # ERROR_FILL_LOOP_UNMAPPED_ID.
                        dropped_count += 1
                        log.warning(
                            "fill loop result unmapped to local OrderState",
                            extra={
                                "event": EVENT_FILL_LOOP_DROPPED,
                                "errorCode": ERROR_FILL_LOOP_UNMAPPED_ID,
                                "upstream_id": str(upstream_id),
                                "oid": oid,
                            },
                        )
                        continue
                    st.status = "filled"
                    # bug.5018 — engine attaches realized fill data on
                    # `action="filled"` entries. amount_usd is realized
                    # notional (not intent), avg_price is VWAP across
                    # matched levels, fee is realized fee in USDC.
                    fill = d["fill"]
                    st.filled_size_usdc = float(fill["amount_usd"])
                    st.fill_price = float(fill["avg_price"])
                    st.total_shares = float(fill["total_shares"])
                    st.fees_usdc = float(fill["fee"])
                    st.extra.update(d)
                    filled_count += 1
                    log.info(
                        "order filled",
                        extra={
                            "event": EVENT_ORDER_FILLED,
                            "order_id": oid,
                            "client_order_id": st.client_order_id,
                            "filled_size_usdc": st.filled_size_usdc,
                            "fill_price": st.fill_price,
                            "total_shares": st.total_shares,
                            "fees_usdc": st.fees_usdc,
                        },
                    )
                # Heartbeat — emit every tick so an absence alert in Loki can
                # detect a stuck/crashed fill loop. Low volume (2/min at 30s).
                # `dropped_count` distinguishes "engine produced no fills"
                # (the normal quiet case) from "engine produced fills but
                # OrderState mapping silently dropped them" (the prior bug).
                log.info(
                    "fill loop tick",
                    extra={
                        "event": EVENT_FILL_LOOP_TICK,
                        "pending_count": len(
                            [s for s in self.orders.values() if s.status == "open"]
                        ),
                        "filled_count": filled_count,
                        "dropped_count": dropped_count,
                    },
                )
            except Exception as e:
                log.error(
                    "fill loop iteration failed",
                    extra={
                        "event": EVENT_FILL_LOOP_ERROR,
                        "errorCode": ERROR_FILL_LOOP_ITERATION,
                        "errClass": type(e).__name__,
                    },
                    exc_info=True,
                )

    # ── handlers ───────────────────────────────────────────────────────────

    def place(self, req: PlaceOrderRequest, deadline: ActionDeadline | None = None) -> OrderReceipt:
        slug_or_id = _resolve_slug_or_id(req)
        with action_lock(self.lock, deadline), sqlite_lifetime(
            self.engine.db.conn if deadline is not None else None, deadline
        ):
            try:
                if req.maker_post_only:
                    outcome, book_timestamp = _maker_outcome(req, self.engine, slug_or_id, deadline)
                else:
                    outcome = _resolve_outcome(req, self.engine, slug_or_id, deadline)
                d: dict[str, Any] = self.engine.place_limit_order(  # type: ignore[union-attr]
                    slug_or_id=slug_or_id,
                    outcome=outcome,
                    **({"expected_token_id": req.token_id, "expected_condition_id": slug_or_id, "book_timestamp_ms": book_timestamp} if req.maker_post_only else {}),
                    side=req.side.lower(),
                    amount=req.size_usdc,
                    limit_price=req.limit_price,
                    order_type="gtc",
                    **({"deadline": deadline} if deadline is not None else {}),
                )
            except (TimeoutError, HTTPException):
                raise
            except Exception as e:
                log.error(
                    "place_order upstream failure",
                    extra={
                        "event": EVENT_PLACE_ERROR,
                        "errorCode": ERROR_UPSTREAM_ENGINE_FAILED,
                        "errClass": type(e).__name__,
                        "client_order_id": req.client_order_id,
                    },
                    exc_info=True,
                )
                raise HTTPException(
                    status_code=502, detail=ERROR_UPSTREAM_ENGINE_FAILED
                )

        upstream_id = d.get("id")
        if upstream_id is None:
            log.error(
                "place_order upstream returned no order id",
                extra={
                    "event": EVENT_PLACE_ERROR,
                    "errorCode": ERROR_UPSTREAM_NO_ORDER_ID,
                    "client_order_id": req.client_order_id,
                    "upstream_keys": list(d.keys()),
                },
            )
            raise HTTPException(status_code=502, detail=ERROR_UPSTREAM_NO_ORDER_ID)
        oid = _externalize(self.account_key, upstream_id)

        upstream_status = str(d.get("status", "pending")).lower()
        cogni_status = UPSTREAM_TO_COGNI_STATUS.get(upstream_status, "open")
        submitted_at = (
            d.get("created_at")
            or datetime.now(timezone.utc).isoformat(timespec="seconds")
        )

        # bug.5018 — at place time the upstream engine returns pending (GTC)
        # with no realized fill yet. filled_size_usdc / fill_price /
        # total_shares / fees_usdc all stay 0 / None until the fill loop
        # observes a real match via `check_orders()` and populates from
        # `Trade.amount_usd` etc. NEVER echo intent.size_usdc here.
        st = OrderState(
            upstream_id=oid,
            client_order_id=req.client_order_id,
            intent_size_usdc=req.size_usdc,
            status=cogni_status,
            filled_size_usdc=0.0,
            submitted_at=str(submitted_at),
            extra={
                **d,
                "market": req.market_id,
                "tokenId": req.token_id,
                **({"post_only": True} if req.maker_post_only else {}),
                "outcome": req.outcome,
                "side": req.side,
                "price": req.limit_price,
                "originalSize": req.size_usdc / req.limit_price,
            },
        )
        self.orders[oid] = st
        log.info(
            "order placed",
            extra={
                "event": EVENT_PLACE_COMPLETE,
                "order_id": oid,
                "client_order_id": req.client_order_id,
                "status": cogni_status,
                "side": req.side,
                "size_usdc": req.size_usdc,
                "limit_price": req.limit_price,
                **({"token_id": req.token_id} if req.maker_post_only else {}),
            },
        )
        return _to_receipt(st)

    def place_taker_fok(self, req: PlaceOrderRequest, deadline: ActionDeadline | None = None) -> OrderReceipt:
        """One fill-or-kill taker BUY capped at `limit_price` (task.1791071183).

        Fills in full at or under the cap, or raises 409 `fok_no_match`.
        """
        from pm_trader.models import InsufficientBalanceError, OrderRejectedError

        slug_or_id = _resolve_slug_or_id(req)
        with action_lock(self.lock, deadline), sqlite_lifetime(
            self.engine.db.conn if deadline is not None else None, deadline
        ):
            try:
                outcome = _taker_outcome(req, self.engine, slug_or_id, deadline)
                result = self.engine.buy(  # type: ignore[union-attr]
                    slug_or_id,
                    outcome,
                    amount_usd=req.size_usdc,
                    order_type="fok",
                    max_price=req.limit_price,
                )
            except (TimeoutError, HTTPException):
                raise
            except InsufficientBalanceError:
                raise HTTPException(status_code=422, detail="insufficient_balance")
            except OrderRejectedError as e:
                reason = str(getattr(e, "reason", e))
                if "FOK" in reason or "liquidity" in reason.lower():
                    raise HTTPException(status_code=409, detail="fok_no_match")
                raise HTTPException(status_code=422, detail="paper_order_rejected")
            except Exception as e:
                log.error(
                    "place_taker_fok upstream failure",
                    extra={
                        "event": EVENT_PLACE_ERROR,
                        "errorCode": ERROR_UPSTREAM_ENGINE_FAILED,
                        "errClass": type(e).__name__,
                        "client_order_id": req.client_order_id,
                    },
                    exc_info=True,
                )
                raise HTTPException(
                    status_code=502, detail=ERROR_UPSTREAM_ENGINE_FAILED
                )

        trade = result.trade
        # Digits-only id: fits the prior-boot id shape, never collides with engine order ids.
        oid = _externalize(self.account_key, uuid.uuid4().int)
        submitted_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        st = OrderState(
            upstream_id=oid,
            client_order_id=req.client_order_id,
            intent_size_usdc=req.size_usdc,
            status="filled",
            filled_size_usdc=float(trade.amount_usd),
            fill_price=float(trade.avg_price),
            total_shares=float(trade.shares),
            fees_usdc=float(trade.fee),
            submitted_at=submitted_at,
            extra={
                "status": "filled",
                "market": req.market_id,
                "tokenId": req.token_id,
                "outcome": req.outcome,
                "side": req.side,
                "price": req.limit_price,
                "originalSize": req.size_usdc / req.limit_price,
                "taker": True,
            },
        )
        self.orders[oid] = st
        log.info(
            "order placed",
            extra={
                "event": EVENT_PLACE_COMPLETE,
                "order_id": oid,
                "client_order_id": req.client_order_id,
                "status": "filled",
                "side": req.side,
                "size_usdc": req.size_usdc,
                "limit_price": req.limit_price,
                "token_id": req.token_id,
                "fill_price": st.fill_price,
                "fees_usdc": st.fees_usdc,
            },
        )
        receipt = _to_receipt(st)
        receipt.attributes = {
            **(receipt.attributes or {}),
            "placement": "market_fok",
            "taker": True,
        }
        return receipt

    def cancel(self, order_id: str, deadline: ActionDeadline | None = None) -> None:
        int_id = _to_upstream_int(order_id, self.account_key)
        if int_id is None:
            # Different BOOT_ID (issued by a prior process), missing prefix, or
            # not parseable as int — none of those can exist in this engine.
            raise _missing_order(order_id, self.account_key, self.started_empty)

        with action_lock(self.lock, deadline):
            try:
                result = self.engine.cancel_limit_order(  # type: ignore[union-attr]
                    int_id, **({"deadline": deadline} if deadline is not None else {})
                )
            except TimeoutError:
                raise
            except Exception as e:
                log.error(
                    "cancel_order upstream failure",
                    extra={
                        "event": EVENT_CANCEL_ERROR,
                        "errorCode": ERROR_UPSTREAM_ENGINE_FAILED,
                        "errClass": type(e).__name__,
                        "order_id": order_id,
                    },
                    exc_info=True,
                )
                raise HTTPException(
                    status_code=502, detail=ERROR_UPSTREAM_ENGINE_FAILED
                )
        if result is None:
            raise HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
        st = self.orders.get(order_id)
        if st is not None:
            # The vendored engine stores ``cancelled``; our HTTP contract is
            # the provider-neutral Cogni spelling accepted by OrderReceiptSchema.
            st.status = "canceled"
        log.info(
            "order cancelled",
            extra={
                "event": EVENT_CANCEL_COMPLETE,
                "order_id": order_id,
                "client_order_id": st.client_order_id if st else None,
            },
        )

    def get(self, order_id: str, deadline: ActionDeadline | None = None) -> OrderReceipt:
        if deadline is not None:
            deadline.remaining()
        st = self.orders.get(order_id)
        if st is None:
            raise _missing_order(order_id, self.account_key, self.started_empty)
        return _to_receipt(st)

    def list_open_orders(self, deadline: ActionDeadline | None = None) -> list[OrderReceipt]:
        """Return this account's authoritative current open-order book.

        The engine's SQLite rows are the order-state authority. The receipt
        shadow supplies the client id and original intent fields. A missing
        shadow is typed unavailable, never an invented empty list.
        """
        with action_lock(self.lock, deadline), sqlite_lifetime(
            self.engine.db.conn if deadline is not None else None, deadline
        ):
            pending = self.engine.get_pending_orders()  # type: ignore[union-attr]
        receipts: list[OrderReceipt] = []
        for order in pending:
            oid = _externalize(self.account_key, order.get("id", ""))
            st = self.orders.get(oid)
            if st is None:
                raise HTTPException(
                    status_code=503, detail="open_order_shadow_unavailable"
                )
            receipts.append(_to_receipt(st))
        return receipts

    # ── pm_trader pass-throughs (account-scoped PnL surface) ─────────────
    # These expose pm_trader.Engine's existing PnL/portfolio/history methods
    # so we can observe what the paper engine actually thinks is happening.
    # Every value belongs to this Sidecar's one account namespace.
    def balance(self) -> dict[str, Any]:
        with self.lock:
            return self.engine.get_balance()  # type: ignore[union-attr]

    def portfolio(self) -> list[dict[str, Any]]:
        with self.lock:
            return self.engine.get_portfolio()  # type: ignore[union-attr]

    def history(self, limit: int) -> list[dict[str, Any]]:
        with self.lock:
            trades = self.engine.get_history(limit=limit)  # type: ignore[union-attr]
        # pm_trader returns dataclass Trade instances; coerce to plain dicts
        # so FastAPI's serializer doesn't need a model. Trade is a frozen
        # dataclass — `vars()` is the canonical conversion.
        out: list[dict[str, Any]] = []
        for t in trades:
            if hasattr(t, "__dict__"):
                out.append(dict(vars(t)))
            elif isinstance(t, dict):
                out.append(t)
            else:
                out.append({"raw": str(t)})
        return out


class SidecarRegistry:
    """Process registry of isolated paper accounts."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.accounts: dict[str, Sidecar] = {}
        self.started = False

    def start(self) -> None:
        self.started = True

    def stop(self) -> None:
        with self.lock:
            accounts = list(self.accounts.values())
            self.accounts.clear()
            self.started = False
        for account in accounts:
            account.stop()

    def get_or_create(
        self, account_id: str, starting_balance_usdc: float, deadline: ActionDeadline | None = None
    ) -> Sidecar:
        if (
            not account_id
            or not math.isfinite(starting_balance_usdc)
            or starting_balance_usdc <= 0
        ):
            raise HTTPException(status_code=422, detail="paper_account_invalid")
        with action_lock(self.lock, deadline):
            existing = self.accounts.get(account_id)
            if existing is not None:
                if existing.starting_balance_usdc != starting_balance_usdc:
                    raise HTTPException(
                        status_code=409, detail="account_seed_mismatch"
                    )
                return existing
            account = Sidecar(account_id, starting_balance_usdc)
            # Prevent the new fill thread from running native work until its
            # account has passed the publication fence. Failed startup stops
            # the thread before it can acquire this lock.
            with action_lock(account.lock, deadline):
                try:
                    account.start(deadline)
                    if deadline is not None:
                        deadline.remaining()
                    self.accounts[account_id] = account
                except BaseException:
                    account._stop.set()
                    if account.engine is not None:
                        account.engine.close()
                        account.engine = None
                    raise
            return account

    def get(self, account_id: str) -> Sidecar:
        with self.lock:
            account = self.accounts.get(account_id)
        if account is None:
            raise HTTPException(status_code=404, detail="account_not_found")
        return account

    def snapshot(self) -> list[Sidecar]:
        with self.lock:
            return list(self.accounts.values())


sidecars = SidecarRegistry()


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    sidecars.start()
    try:
        yield
    finally:
        sidecars.stop()


app = FastAPI(title="poly-paper-sidecar", version="1.0.0", lifespan=lifespan)


@app.get("/healthz")
def healthz() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/readyz")
def readyz() -> dict[str, str]:
    if not sidecars.started:
        raise HTTPException(status_code=503, detail="registry_not_started")
    for account in sidecars.snapshot():
        if account._fill_thread is None or not account._fill_thread.is_alive():
            raise HTTPException(status_code=503, detail="fill_loop_not_running")
        if account.engine is None:
            raise HTTPException(status_code=503, detail="engine_not_initialized")
    return {"status": "ok"}


@app.get("/version")
def version() -> dict[str, str]:
    return {
        "buildSha": BUILD_SHA,
        "bootId": BOOT_ID,
        "makerAdmission": "exact-token-post-only-v1",
        "takerFok": "fok-max-price-v1",
        "upstreamPaperTraderSha": UPSTREAM_PAPER_TRADER_SHA,
    }


# bug.5018 — response_model_exclude_none=True: pydantic serializes None as
# JSON null by default, but the cogni TS OrderReceiptSchema's optional fields
# only accept undefined/missing (Zod v3 .optional() rejects null). Omit None
# fields from the wire so the TS adapter's Zod.parse() doesn't reject every
# pending-state receipt with `fill_price`/`total_shares`/`fees_usdc` = null.
@app.post("/place-order", response_model_exclude_none=True)
def place_order(req: PlaceOrderRequest) -> OrderReceipt:
    deadline = ActionDeadline(req.action_deadline_at_ms) if req.action_deadline_at_ms is not None else (ActionDeadline(int(time.time() * 1000) + 10000) if req.maker_post_only else None)
    try:
        return sidecars.get_or_create(
            req.account_id, req.starting_balance_usdc, deadline
        ).place(req, deadline)
    except TimeoutError:
        raise HTTPException(status_code=504, detail="paper_action_expired")


@app.post("/place-maker-order-v1", response_model_exclude_none=True)
def place_maker_order(req: PlaceOrderRequest) -> OrderReceipt:
    if req.maker_post_only is not True:
        raise HTTPException(status_code=422, detail="paper_maker_required")
    return place_order(req)


@app.post("/place-taker-fok-v1", response_model_exclude_none=True)
def place_taker_fok(req: PlaceOrderRequest) -> OrderReceipt:
    if req.side != "BUY" or not req.token_id:
        raise HTTPException(status_code=422, detail="paper_taker_admission_refused")
    deadline = ActionDeadline(req.action_deadline_at_ms) if req.action_deadline_at_ms is not None else None
    try:
        return sidecars.get_or_create(
            req.account_id, req.starting_balance_usdc, deadline
        ).place_taker_fok(req, deadline)
    except TimeoutError:
        raise HTTPException(status_code=504, detail="paper_action_expired")


@app.post("/orders/{order_id}/cancel")
def cancel_order(
    order_id: str, account_id: str, starting_balance_usdc: float,
    action_deadline_at_ms: int | None = None,
) -> Response:
    deadline = ActionDeadline(action_deadline_at_ms) if action_deadline_at_ms is not None else None
    try:
        sidecars.get_or_create(account_id, starting_balance_usdc, deadline).cancel(order_id, deadline)
    except TimeoutError:
        raise HTTPException(status_code=504, detail="paper_action_expired")
    return Response(status_code=204)


@app.get("/orders", response_model_exclude_none=True)
def list_open_orders(
    account_id: str, starting_balance_usdc: float, action_deadline_at_ms: int | None = None
) -> list[OrderReceipt]:
    deadline = ActionDeadline(action_deadline_at_ms) if action_deadline_at_ms is not None else None
    try:
        return sidecars.get_or_create(account_id, starting_balance_usdc, deadline).list_open_orders(deadline)
    except TimeoutError:
        raise HTTPException(status_code=504, detail="paper_action_expired")


@app.get("/orders/{order_id}", response_model_exclude_none=True)
def get_order(
    order_id: str, account_id: str, starting_balance_usdc: float,
    action_deadline_at_ms: int | None = None,
) -> OrderReceipt:
    deadline = ActionDeadline(action_deadline_at_ms) if action_deadline_at_ms is not None else None
    try:
        return sidecars.get_or_create(account_id, starting_balance_usdc, deadline).get(order_id, deadline)
    except TimeoutError:
        raise HTTPException(status_code=504, detail="paper_action_expired")


# ─── pm_trader pass-through: PnL, portfolio, history ────────────────────────
# Account-scoped engine view. Cogni's normalized facts remain the UI/research
# read plane; these endpoints are operator diagnostics only.


@app.get("/balance")
def balance(account_id: str) -> dict[str, Any]:
    return sidecars.get(account_id).balance()


@app.get("/portfolio")
def portfolio(account_id: str) -> list[dict[str, Any]]:
    return sidecars.get(account_id).portfolio()


@app.get("/history")
def history(account_id: str, limit: int = 50) -> list[dict[str, Any]]:
    if limit < 1 or limit > 500:
        raise HTTPException(status_code=400, detail="limit_out_of_range")
    return sidecars.get(account_id).history(limit)
