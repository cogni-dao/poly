# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
poly-paper-sidecar — hosted paper venue over NautilusTrader's matching engine
(task.1791071147; hub design `hosted-paper-fill-engine`).

Contract (consumed by the TS PaperAdapter at
`@cogni/poly-market-provider/adapters/paper` and by deploy qualification):

  GET  /healthz                       — liveness (process up)
  GET  /readyz                        — feed health: 503 when the market
                                        WebSocket is down over 30 s with tokens
                                        subscribed; an idle sidecar is ready
  GET  /version                       — buildSha, bootId, makerAdmission,
                                        takerFok, engine, engineVersion,
                                        queueMode
  POST /place-order                   — PlaceOrderRequest → OrderReceipt
  POST /place-maker-order-v1          — exact-token post-only admission
  POST /place-taker-fok-v1            — exact-token fill-or-kill BUY capped at
                                        limit_price: 200 filled | 409
                                        fok_no_match (task.1791071183)
  POST /orders/{order_id}/cancel      — 204 on cancel, 404 when not open
  GET  /orders                        — account-scoped open OrderReceipt[]
  GET  /orders/{order_id}             — 200 OrderReceipt | 404 | 410
  GET  /balance, /portfolio, /history — operator diagnostics
  GET  /recorder-v1                   — market-tape recorder counters
                                        (task.1791071223); `{enabled: false}`
                                        when no tape store is configured

Every response carries the `X-Paper-Boot-Id` header; receipts also carry
`bootId`. This file maps HTTP onto `paper_engine.Venue` and writes no fill,
queue or fee logic: those come from NautilusTrader.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import os
import re
import time
import uuid
from contextlib import asynccontextmanager, nullcontext
from datetime import datetime, timezone
from typing import Annotated, Any, AsyncIterator, Literal, Optional, Union

import httpx
import nautilus_trader
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, ValidationError, field_validator

from paper_engine import (
    ENGINE_NAME,
    AccountEngine,
    account_key,
    Market,
    PaperOrder,
    Venue,
    VenueError,
    parse_latency_ms,
    parse_maker_rebate_enabled,
    parse_queue_position,
)
import external_signals as external_signals_mod
import kalshi_orderbook as kalshi_orderbook_mod
import slate as slate_mod
from recorder import EVENT_RECORDER_DISABLED, Recorder, process_memory

# ─── Config ─────────────────────────────────────────────────────────────────

BUILD_SHA = os.environ.get("BUILD_SHA", "unknown")
NODE_ID = os.environ.get("NODE_ID", "poly")
SERVICE_NAME = "poly-paper-sidecar"
CLOB_BASE_URL = os.environ.get("POLYMARKET_CLOB_URL", "https://clob.polymarket.com").rstrip("/")
# One queue mode per sidecar, set by deployment config. Hosted paper runs the
# lower bound (`queue_position=True`) until spike.5019/bug.5351 calibration picks one.
QUEUE_POSITION = parse_queue_position(os.environ)
QUEUE_MODE = "queue_position" if QUEUE_POSITION else "no_queue_position"
PLACE_LATENCY_MS = parse_latency_ms(os.environ, "PAPER_PLACE_LATENCY_MS", default=0)
CANCEL_LATENCY_MS = parse_latency_ms(os.environ, "PAPER_CANCEL_LATENCY_MS", default=0)
MAKER_REBATE_ENABLED = parse_maker_rebate_enabled(os.environ, default=False)
FEED_DOWN_READY_SECONDS = float(os.environ.get("PAPER_FEED_DOWN_READY_SECONDS", "30"))
DEFAULT_ACTION_SECONDS = 8.0
MAKER_ACTION_SECONDS = 10.0
ENGINE_VERSION = nautilus_trader.__version__
MAKER_ADMISSION = "exact-token-post-only-v1"
TAKER_FOK = "fok-max-price-v1"
POSITION_RECONCILIATION = "reconcile-position-v1"

# Per-process boot id. Every order id embeds it, every response carries it.
# No paper state survives a restart (no store yet; task.1791071141 owns one),
# so the app pins it per run segment (bug.5203) and a well-formed order id
# from another boot answers 410 `simulator_state_lost` (bug.5201).
BOOT_ID = uuid.uuid4().hex[:12]

MARKET_ID_PREFIX = "prediction-market:polymarket:"
_CONDITION_SHAPE = re.compile(r"0x[0-9a-fA-F]{64}")
_BOOT_ID_SHAPE = re.compile(r"[0-9a-f]{12}")
_UPSTREAM_ID_SHAPE = re.compile(r"[0-9]+")

EVENT_PLACE_COMPLETE = "adapter.paper_sidecar.place_order.complete"
EVENT_PLACE_ERROR = "adapter.paper_sidecar.place_order.error"
EVENT_CANCEL_COMPLETE = "adapter.paper_sidecar.cancel_order.complete"
EVENT_MERGE_COMPLETE = "adapter.paper_sidecar.merge_positions.complete"
EVENT_MERGE_ERROR = "adapter.paper_sidecar.merge_positions.error"
EVENT_SIMULATOR_STATE_LOST = "adapter.paper_sidecar.simulator_state_lost"
EVENT_SIDECAR_STARTED = "adapter.paper_sidecar.started"

ERROR_NOT_FOUND = "not_found"
ERROR_SIMULATOR_STATE_LOST = "simulator_state_lost"
ERROR_FEED_GAP_UNKNOWN = "feed_gap_unknown"
ERROR_MAKER_REFUSED = "paper_maker_admission_refused"
ERROR_TAKER_REFUSED = "paper_taker_admission_refused"
ERROR_FOK_NO_MATCH = "fok_no_match"
ERROR_ACTION_EXPIRED = "paper_action_expired"

# ─── Structured JSON logging — one JSON object per line for Alloy → Loki ────

_BASE_FIELDS = {
    "nodeId": NODE_ID,
    "service": SERVICE_NAME,
    "bootId": BOOT_ID,
    "buildSha": BUILD_SHA,
    "env": os.environ.get("DEPLOY_ENVIRONMENT", "unknown"),
}
_RESERVED = {
    "name", "msg", "args", "levelname", "levelno", "pathname", "filename", "module",
    "exc_info", "exc_text", "stack_info", "lineno", "funcName", "created", "msecs",
    "relativeCreated", "thread", "threadName", "processName", "process", "message", "taskName",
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
        for k, v in record.__dict__.items():
            if k not in _RESERVED:
                out[k] = v
        if record.exc_info:
            out["exc"] = self.formatException(record.exc_info)
        return json.dumps(out, default=str)


_handler = logging.StreamHandler()
_handler.setFormatter(_JsonFormatter())
logging.root.handlers = [_handler]
logging.root.setLevel(os.environ.get("PINO_LOG_LEVEL", "info").upper())
log = logging.getLogger("poly-paper-sidecar")


# ─── Wire schemas ───────────────────────────────────────────────────────────


class PlaceOrderRequest(BaseModel):
    """Mirrors `PlaceOrderRequestSchema` in packages/poly-market-provider/
    src/adapters/paper/paper.adapter.ts."""

    account_id: str = Field(..., min_length=1)
    # Optional epoch deadline from the bounded qualification executor and the
    # maker path. Work that has not started by then never mutates.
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


class ReconcilePositionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(..., min_length=1)
    starting_balance_usdc: float = Field(..., gt=0, allow_inf_nan=False)
    expected_boot_id: Optional[str] = None
    action_deadline_at_ms: Optional[StrictInt] = Field(None, gt=0)
    market_id: str = Field(..., min_length=1)
    token_id: str = Field(..., min_length=1)
    shares: float = Field(..., ge=0, allow_inf_nan=False)
    avg_price: Optional[float] = Field(None, gt=0, lt=1, allow_inf_nan=False)

    @field_validator("starting_balance_usdc", "shares", "avg_price", mode="before")
    @classmethod
    def _reject_bool_numbers(cls, v: Any) -> Any:
        if isinstance(v, bool):
            raise ValueError("must be a finite number, not a boolean")
        return v


class ReplayAdvanceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    until_ns: Optional[StrictInt] = Field(None, ge=0)
    until_ms: Optional[StrictInt] = Field(None, ge=0)
    include_state: StrictBool = False
    include_bid_depth_2c: StrictBool = True
    depth_sample_ms: Optional[StrictInt] = Field(None, ge=100, le=5000)
    max_depth_samples_per_token: StrictInt = Field(16, ge=1, le=64)
    open_orders_accounts: Optional[list[str]] = Field(None, max_length=64)
    fill_cursors: Optional[dict[str, StrictInt]] = None
    include_l2_band_cents: Optional[float] = Field(None, gt=0, le=25.0, allow_inf_nan=False)
    watch_all_subscribed: StrictBool = False
    watch_top_iids: Optional[list[str]] = Field(None, max_length=1024)
    checkpoint_start_ns: Optional[StrictInt] = Field(None, ge=0)
    checkpoint_step_ns: Optional[StrictInt] = Field(None, ge=1_000_000, le=60_000_000_000)
    watch_fill_accounts: Optional[list[str]] = Field(None, max_length=64)
    include_features: StrictBool = False

    @field_validator("include_l2_band_cents", mode="before")
    @classmethod
    def _reject_bool_l2_band(cls, v: Any) -> Any:
        if isinstance(v, bool):
            raise ValueError("include_l2_band_cents must be a finite number, not a boolean")
        return v


class ReplayCancelCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["cancel"]
    account_id: str = Field(..., min_length=1)
    starting_balance_usdc: float = Field(..., gt=0)
    order_id: str = Field(..., min_length=1)
    action_deadline_at_ms: Optional[int] = Field(None, gt=0)


class ReplayPlaceMakerCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["place_maker"]
    request: PlaceOrderRequest


class ReplayPlaceTakerFokCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["place_taker_fok"]
    request: PlaceOrderRequest


class MergePositionsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(..., min_length=1)
    action_deadline_at_ms: Optional[StrictInt] = Field(None, gt=0)
    starting_balance_usdc: float = Field(..., gt=0, allow_inf_nan=False)
    market_id: str = Field(..., min_length=1)
    shares: Optional[float] = Field(None, gt=0, allow_inf_nan=False)
    min_merge_shares: float = Field(0.01, gt=0, allow_inf_nan=False)
    safety_buffer_shares: float = Field(0.0, ge=0, allow_inf_nan=False)
    gas_usd: float = Field(0.0, ge=0, allow_inf_nan=False)
    attributes: Optional[dict[str, Any]] = None

    @field_validator(
        "starting_balance_usdc",
        "shares",
        "min_merge_shares",
        "safety_buffer_shares",
        "gas_usd",
        mode="before",
    )
    @classmethod
    def _reject_bool_float(cls, v: Any) -> Any:
        if isinstance(v, bool):
            raise ValueError("must be a finite number, not a boolean")
        return v


class ReplayMergePositionsCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["merge_positions"]
    request: MergePositionsRequest


ReplayCommandItem = Annotated[
    Union[
        ReplayCancelCommand,
        ReplayPlaceMakerCommand,
        ReplayPlaceTakerFokCommand,
        ReplayMergePositionsCommand,
    ],
    Field(discriminator="op"),
]


class ReplayCommandsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    commands: list[ReplayCommandItem] = Field(..., max_length=2048)


def _catalog_boot_id(active_boot: str, generation: int) -> str:
    """Deterministic 12-hex boot id unique per simulated boot generation, so
    same-root `boot_start` restarts never collide on `order_id` and cross-boot
    lookups return `410 simulator_state_lost` consistently with live mode."""
    return hashlib.sha256(f"catalog:{active_boot}:{generation}".encode("utf-8")).hexdigest()[:12]


DEFAULT_CATALOG_MAX_ACCOUNTS = 32
_CATALOG_ALLOWED_ROUTES = frozenset({
    ("GET", "/healthz"),
    ("GET", "/readyz"),
    ("GET", "/version"),
    ("POST", "/replay/advance-v1"),
    ("POST", "/replay/commands-v1"),
    ("GET", "/replay/state-v1"),
    ("GET", "/replay/health"),
    ("POST", "/place-maker-order-v1"),
    ("POST", "/place-taker-fok-v1"),
    ("POST", "/merge-positions-v1"),
    ("GET", "/orders"),
    ("GET", "/history"),
    ("GET", "/balance"),
})
_CATALOG_ORDER_READ_RE = re.compile(r"^/orders/[^/]+$")
_CATALOG_ORDER_CANCEL_RE = re.compile(r"^/orders/[^/]+/cancel$")


def _is_catalog_route_allowed(method: str, path: str) -> bool:
    norm = path.rstrip("/") or "/"
    upper = method.upper()
    if (upper, norm) in _CATALOG_ALLOWED_ROUTES:
        return True
    if upper == "GET" and _CATALOG_ORDER_READ_RE.fullmatch(norm):
        return True
    if upper == "POST" and _CATALOG_ORDER_CANCEL_RE.fullmatch(norm):
        return True
    return False


def _catalog_max_accounts_from_environ(environ: Any) -> int:
    raw = (environ.get("PAPER_CATALOG_MAX_ACCOUNTS") or "").strip()
    if not raw:
        return DEFAULT_CATALOG_MAX_ACCOUNTS
    if not (raw.isascii() and raw.isdigit()):
        raise ValueError("PAPER_CATALOG_MAX_ACCOUNTS must be a positive integer >= 1")
    value = int(raw)
    if value < 1:
        raise ValueError("PAPER_CATALOG_MAX_ACCOUNTS must be a positive integer >= 1")
    return value


def _catalog_boot_mode_from_environ(environ: Any) -> str:
    raw = (environ.get("PAPER_CATALOG_BOOT_MODE") or "").strip()
    if not raw:
        return "reset"
    if raw in ("reset", "stitched"):
        return raw
    raise ValueError(f"invalid PAPER_CATALOG_BOOT_MODE: {raw!r} (expected 'reset' or 'stitched')")


def _feed_config_from_environ(environ: Any) -> tuple[str, list[str], dict[str, Any]]:
    """`(mode, roots, storage_options)` from env. Fails closed on unknown
    `PAPER_FEED`, empty `PAPER_CATALOG_ROOTS`, or invalid JSON storage options."""
    mode = (environ.get("PAPER_FEED") or "live").strip().lower() or "live"
    if mode == "live":
        return "live", [], {}
    if mode != "catalog":
        raise ValueError(f"invalid PAPER_FEED: {mode!r} (expected 'live' or 'catalog')")
    raw_roots = (environ.get("PAPER_CATALOG_ROOTS") or "").strip()
    roots = [part.strip() for part in raw_roots.split(",") if part.strip()]
    if not roots:
        raise ValueError("PAPER_CATALOG_ROOTS must be non-empty when PAPER_FEED=catalog")
    raw_opts = (environ.get("PAPER_CATALOG_STORAGE_OPTIONS") or "").strip()
    if raw_opts:
        try:
            opts = json.loads(raw_opts)
        except json.JSONDecodeError:
            raise ValueError("PAPER_CATALOG_STORAGE_OPTIONS must be valid JSON") from None
        if not isinstance(opts, dict):
            raise ValueError("PAPER_CATALOG_STORAGE_OPTIONS must be a JSON object")
    else:
        opts = {}
    return "catalog", roots, opts


def _make_catalog_market_source(the_feed: Any) -> Any:
    """Market metadata from the recorded catalog (no external CLOB HTTP calls)."""

    async def catalog_market_source(condition_id: str, deadline: ActionDeadline) -> dict[str, Any]:
        deadline.remaining()
        market = the_feed.market(condition_id)
        if market is None:
            raise VenueError(422, "paper_market_unavailable", "token_not_on_tape")
        inst0 = the_feed.instrument(market.iids[0])
        inst1 = the_feed.instrument(market.iids[1])
        if inst0 is None or inst1 is None:
            raise VenueError(422, "paper_book_unavailable", "instrument_missing")
        return {
            "condition_id": market.condition_id,
            "tokens": [
                {"token_id": market.token_ids[0], "outcome": getattr(inst0, "outcome", "")},
                {"token_id": market.token_ids[1], "outcome": getattr(inst1, "outcome", "")},
            ],
        }

    return catalog_market_source


class ActionDeadline:
    """Absolute action lifetime. `remaining()` raises TimeoutError once spent."""

    def __init__(self, at_ms: int) -> None:
        self.at_ms = at_ms

    def remaining(self) -> float:
        left = self.at_ms / 1000 - time.time()
        if left <= 0:
            raise TimeoutError("paper action deadline exceeded")
        return left


def _deadline(at_ms: Optional[int], default_seconds: float) -> ActionDeadline:
    if at_ms is not None:
        return ActionDeadline(at_ms)
    return ActionDeadline(int((time.time() + default_seconds) * 1000))


# ─── Identity mapping ───────────────────────────────────────────────────────


def _condition_of(req: Union[PlaceOrderRequest, MergePositionsRequest]) -> str:
    """Cogni `market_id` is `prediction-market:polymarket:<conditionId>`."""
    if req.market_id.startswith(MARKET_ID_PREFIX):
        condition = req.market_id[len(MARKET_ID_PREFIX):]
    elif req.attributes and isinstance(req.attributes.get("condition_id"), str):
        condition = req.attributes["condition_id"]
    else:
        condition = req.market_id
    if not _CONDITION_SHAPE.fullmatch(condition):
        raise VenueError(422, "paper_market_unavailable", "condition_id_required")
    return condition


MAKER, TAKER, ORDINARY = "maker", "taker", "ordinary"
_COMMAND_NAME = {MAKER: "place_maker", TAKER: "place_taker_fok", ORDINARY: "place_order"}
# Exact-token routes: refusal code, required placement and order type.
_EXACT = {
    MAKER: (ERROR_MAKER_REFUSED, "limit", "GTC"),
    TAKER: (ERROR_TAKER_REFUSED, "market_fok", "FOK"),
}


def _leg(req: PlaceOrderRequest, market: Market, condition: str, mode: str) -> tuple[Any, str]:
    """Map the request onto one exact token of the market.

    Maker (`/version.makerAdmission == exact-token-post-only-v1`) and taker
    FOK (`/version.takerFok == fok-max-price-v1`): the token is required and
    must agree with every identity field; never guess a leg. The taker route
    is BUY only. Ordinary orders: token if given, else outcome index, else
    outcome name.
    """
    attrs = req.attributes or {}
    exact = _EXACT.get(mode)
    if req.side not in ("BUY", "SELL") or not math.isfinite(req.limit_price) or not 0 < req.limit_price < 1:
        raise VenueError(422, exact[0] if exact else "paper_order_refused", "side_or_price_invalid")
    raw = req.outcome.strip()
    if exact:
        refused, placement, order_type = exact
        if mode == TAKER and req.side != "BUY":
            raise VenueError(422, refused, "side")
        token = req.token_id
        if not token or any(key in attrs and attrs[key] != token for key in ("token_id", "asset")):
            raise VenueError(422, refused, "token_identity")
        if attrs.get("placement", placement) != placement or attrs.get("orderType", order_type) != order_type:
            raise VenueError(422, refused, "order_type")
        if attrs.get("condition_id", condition) != condition:
            raise VenueError(422, refused, "condition_identity")
        if market.token_ids.count(token) != 1:
            raise VenueError(422, refused, "token_not_in_market")
        index = market.token_ids.index(token)
        if raw.isdigit():
            if int(raw) != index:
                raise VenueError(422, refused, "outcome_identity")
        elif raw.lower() != market.outcomes[index].lower():
            raise VenueError(422, refused, "outcome_identity")
        return market.iids[index], token
    token = req.token_id or (attrs.get("token_id") if isinstance(attrs.get("token_id"), str) else None)
    if token:
        iid = market.iid_for_token(token)
        if iid is None:
            raise VenueError(422, "paper_outcome_unmapped", "token_not_in_market")
        return iid, token
    if raw.isdigit() and int(raw) < 2:
        return market.iids[int(raw)], market.token_ids[int(raw)]
    for index, name in enumerate(market.outcomes):
        if name.lower() == raw.lower():
            return market.iids[index], market.token_ids[index]
    raise VenueError(422, "paper_outcome_unmapped", "outcome_unknown")


def _prior_boot(order_id: str, key: str, current_boot: str = BOOT_ID) -> Optional[str]:
    """The issuing boot of this account's well-formed order id when another
    process issued it (bug.5201). None for this boot's ids, other accounts'
    ids and malformed ids."""
    prefix = f"{key}-"
    if not order_id.startswith(prefix):
        return None
    parts = order_id[len(prefix):].split("-")
    if len(parts) != 2:
        return None
    boot, raw = parts
    if boot == current_boot or not _BOOT_ID_SHAPE.fullmatch(boot) or not _UPSTREAM_ID_SHAPE.fullmatch(raw):
        return None
    return boot


def _missing_order(order_id: str, account: AccountEngine, current_boot: str = BOOT_ID) -> HTTPException:
    """410 `simulator_state_lost` for a prior boot's id of this account: no
    paper state survives a restart, so that order's simulator is gone. 404
    otherwise."""
    boot = _prior_boot(order_id, account.key, current_boot)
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
        detail={"code": ERROR_SIMULATOR_STATE_LOST, "issuedBoot": boot, "currentBoot": current_boot},
    )


def _receipt(po: PaperOrder, outcome: Optional[str] = None, boot_id: str = BOOT_ID) -> dict[str, Any]:
    """`OrderReceiptSchema` shape. Realized fields appear only once shares
    filled (bug.5018); they are NautilusTrader's fills, never the intent."""
    filled = po.filled_shares > 0
    attributes: dict[str, Any] = {
        "upstream_status": po.status.name,
        "upstream_id": po.order_id,
        "engine": ENGINE_NAME,
        "market": po.market_id,
        "tokenId": po.token_id,
        "outcome": outcome if outcome is not None else po.outcome,
        "side": po.side,
        "price": po.price,
        "originalSize": po.original_size,
        "sizeMatched": po.filled_shares,
        "bootId": boot_id,
    }
    if po.fill_or_kill:
        attributes["placement"] = "market_fok"
        attributes["taker"] = True
    if po.post_only:
        attributes["post_only"] = True
    if po.liquidity:
        attributes["liquidity"] = list(po.liquidity)
    if po.maker_rebate > 0:
        attributes["maker_rebate_usdc"] = round(po.maker_rebate, 6)
    out: dict[str, Any] = {
        "order_id": po.order_id,
        "client_order_id": po.client_order_id,
        "status": po.cogni_status,
        "filled_size_usdc": round(po.filled_notional, 6) if filled else 0.0,
        "submitted_at": po.submitted_at,
        "attributes": attributes,
        "bootId": boot_id,
    }
    if filled:
        out["fill_price"] = po.avg_px if po.avg_px else po.filled_notional / po.filled_shares
        out["total_shares"] = po.filled_shares
        out["fees_usdc"] = round(po.fees_paid, 6)
    return out


async def clob_market_source(condition_id: str, deadline: ActionDeadline) -> Any:
    """Public CLOB market record: exact token ids and outcome names."""
    timeout = min(5.0, deadline.remaining())
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.get(f"{CLOB_BASE_URL}/markets/{condition_id}")
    except httpx.TimeoutException as exc:
        deadline.remaining()
        raise VenueError(503, "paper_market_unavailable", "clob_timeout") from exc
    except httpx.HTTPError as exc:
        raise VenueError(503, "paper_market_unavailable", type(exc).__name__) from exc
    if response.status_code == 404:
        raise VenueError(422, "paper_market_unavailable", "clob_404")
    if response.status_code != 200:
        raise VenueError(503, "paper_market_unavailable", f"clob_{response.status_code}")
    return response.json()


# ─── App ────────────────────────────────────────────────────────────────────


async def clob_closed_probe(condition_id: str) -> bool:
    """True when the public CLOB record reports the market closed."""
    record = await clob_market_source(condition_id, _deadline(None, 5.0))
    return bool(isinstance(record, dict) and record.get("closed"))


from catalog_feed import bid_depth_within_2c as _bid_depth_within_2c


def _snapshot_books(
    the_feed: Any,
    include_l2_band_cents: Optional[float] = None,
    include_bid_depth_2c: bool = True,
    include_features: bool = False,
) -> tuple[list[str], dict[str, dict[str, Any]]]:
    has_iid_str = hasattr(the_feed, "iid_str")
    subscribed = sorted(the_feed._state().subscribed, key=(the_feed.iid_str if has_iid_str else str))
    books: dict[str, dict[str, Any]] = {}
    include_l2 = include_l2_band_cents is not None
    if include_l2:
        from catalog_feed import book_levels_within_band
    if include_features:
        from catalog_feed import ask_depth_within_2c as _ask_depth_within_2c
        from catalog_feed import top_book_levels as _top_book_levels
    for iid in subscribed:
        if not the_feed.book_ready(iid):
            continue
        book = the_feed.book(iid)
        if book is None:
            continue
        bid_px = book.best_bid_price()
        ask_px = book.best_ask_price()
        bid_sz = book.best_bid_size()
        ask_sz = book.best_ask_size()
        bid_val = bid_px.as_double() if bid_px is not None else None
        ask_val = ask_px.as_double() if ask_px is not None else None
        entry: dict[str, Any] = {
            "bid": bid_val,
            "ask": ask_val,
            "bid_size": bid_sz.as_double() if bid_sz is not None else None,
            "ask_size": ask_sz.as_double() if ask_sz is not None else None,
            "bid_depth_2c": _bid_depth_within_2c(book, bid_val) if include_bid_depth_2c else None,
            "epoch": the_feed.epoch(iid),
        }
        if include_l2:
            l2_bids, l2_asks = book_levels_within_band(book, float(include_l2_band_cents))
            entry["l2_bids"] = l2_bids
            entry["l2_asks"] = l2_asks
        if include_features:
            top_bids, top_asks = _top_book_levels(book, 5)
            entry["ask_depth_2c"] = _ask_depth_within_2c(book, ask_val)
            entry["top_bids"] = top_bids
            entry["top_asks"] = top_asks
            entry["last_trade"] = the_feed.last_trade(iid) if hasattr(the_feed, "last_trade") else None
        key = the_feed.iid_str(iid) if has_iid_str else str(iid)
        books[key] = entry
    return [the_feed.iid_str(iid) if has_iid_str else str(iid) for iid in subscribed], books


def create_app(
    feed: Any = None, market_source: Any = None, recorder: Optional[Recorder] = None, slate_fetch: Any = None
) -> FastAPI:
    """`feed` and `market_source` default to the live Polymarket stream and
    the public CLOB; tests inject a recorded real tape. `recorder` defaults to
    the market-tape recorder the environment configures (off when absent)."""

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        feed_mode, catalog_roots, catalog_opts = _feed_config_from_environ(os.environ)
        is_catalog = feed_mode == "catalog"
        queue_position = parse_queue_position(os.environ)
        place_latency_ms = parse_latency_ms(os.environ, "PAPER_PLACE_LATENCY_MS", default=0)
        cancel_latency_ms = parse_latency_ms(os.environ, "PAPER_CANCEL_LATENCY_MS", default=0)
        maker_rebate_enabled = parse_maker_rebate_enabled(os.environ, default=False)
        if is_catalog and (place_latency_ms > 0 or cancel_latency_ms > 0):
            raise ValueError(
                "PAPER_PLACE_LATENCY_MS and PAPER_CANCEL_LATENCY_MS must be 0 when PAPER_FEED=catalog "
                "(catalog latency lives in catalog-replay-lib.ts, bug.5351 Slice 2b)"
            )
        catalog_max_accounts = _catalog_max_accounts_from_environ(os.environ) if is_catalog else None
        catalog_boot_mode = _catalog_boot_mode_from_environ(os.environ) if is_catalog else "reset"
        replay_lock: Optional[asyncio.Lock] = asyncio.Lock() if is_catalog else None
        the_slate = None
        the_ext_signals: Optional[external_signals_mod.ExternalSignalManager] = None
        if is_catalog:
            if feed is None:
                from catalog_feed import CatalogFeed, discover_roots, load_conditions_from_environ

                catalog_conditions = load_conditions_from_environ(os.environ)
                discovered: list[str] = []
                for entry in catalog_roots:
                    discovered += discover_roots(entry, catalog_opts)
                if not discovered:
                    raise ValueError("PAPER_CATALOG_ROOTS matched no catalog tape roots")

                on_boot_change_cb: Any = None
                if catalog_boot_mode == "reset":
                    boot_gen = {"n": 0}

                    def on_boot_change(_old: int, _new: int, _ts: int) -> None:
                        prev = app.state.venue
                        if prev is not None:
                            prev.stop()
                            for old_acct in prev.accounts.values():
                                old_acct.engine.dispose()
                        boot_gen["n"] += 1
                        fresh = Venue(
                            the_feed,
                            the_source,
                            boot_id=_catalog_boot_id(the_feed.active_boot, boot_gen["n"]),
                            queue_position=queue_position,
                            recorder=the_recorder,
                            max_accounts=catalog_max_accounts,
                            track_fill_events=True,
                            catalog_lazy_dispatch=True,
                            place_latency_ms=0,
                            cancel_latency_ms=0,
                            maker_rebate_enabled=maker_rebate_enabled,
                        )
                        the_feed.attach(fresh)
                        app.state.venue = fresh

                    on_boot_change_cb = on_boot_change

                the_feed: Any = CatalogFeed(
                    discovered,
                    catalog_opts,
                    on_boot_change=on_boot_change_cb,
                    conditions=catalog_conditions,
                    boot_mode=catalog_boot_mode,
                )
                the_feed.set_boot_id_fn(lambda: app.state.venue.boot_id if app.state.venue is not None else the_feed.active_boot)
            else:
                the_feed = feed
                if hasattr(the_feed, "set_boot_id_fn"):
                    the_feed.set_boot_id_fn(lambda: app.state.venue.boot_id if app.state.venue is not None else BOOT_ID)
            the_recorder = Recorder.disabled("catalog_mode")
            the_source = market_source or _make_catalog_market_source(the_feed)
            venue_boot_id = (
                _catalog_boot_id(the_feed.active_boot, 0) if hasattr(the_feed, "active_boot") else BOOT_ID
            )
        else:
            if feed is None:
                from live_feed import LiveFeed

                the_feed = LiveFeed(down_ready_seconds=FEED_DOWN_READY_SECONDS)
            else:
                the_feed = feed
            the_recorder = recorder or Recorder.from_environ(
                os.environ,
                boot_id=BOOT_ID,
                env=os.environ.get("DEPLOY_ENVIRONMENT", "unknown"),
                closed_probe=clob_closed_probe,
            )
            the_source = market_source or clob_market_source
            venue_boot_id = BOOT_ID
        if not the_recorder.enabled:
            log.info(
                "market-tape recorder disabled",
                extra={"event": EVENT_RECORDER_DISABLED, "reason": the_recorder.reason},
            )
        venue = Venue(
            the_feed,
            the_source,
            boot_id=venue_boot_id,
            queue_position=queue_position,
            recorder=the_recorder,
            max_accounts=catalog_max_accounts,
            track_fill_events=is_catalog,
            catalog_lazy_dispatch=is_catalog,
            place_latency_ms=0 if is_catalog else place_latency_ms,
            cancel_latency_ms=0 if is_catalog else cancel_latency_ms,
            maker_rebate_enabled=maker_rebate_enabled,
        )
        the_feed.attach(venue)
        if hasattr(the_feed, "start"):
            await the_feed.start()
        if not is_catalog:
            await the_recorder.start()
            venue.start()
            slate_cfg, slate_reason = slate_mod.config_from_environ(os.environ)
            if slate_cfg is not None and the_recorder.enabled:
                the_slate = slate_mod.Slate(venue, slate_cfg, fetch=slate_fetch)
                venue.slate = the_slate
                the_slate.start()
                if external_signals_mod.external_signals_enabled(os.environ):
                    poll_sources: list[external_signals_mod.ExternalSignalSource] = [
                        external_signals_mod.AwcMetarSignalSource()
                    ]
                    binance_src, binance_reason = external_signals_mod.BinanceSpotSignalSource.from_environ(os.environ)
                    if binance_src is not None:
                        poll_sources.append(binance_src)
                    else:
                        log.info(
                            "binance spot signal disabled",
                            extra={
                                "event": external_signals_mod.EVENT_EXTERNAL_SIGNAL_DISABLED,
                                "provider": "binance_spot",
                                "reason": binance_reason,
                            },
                        )
                    deribit_src, deribit_reason = external_signals_mod.DeribitOptionsSignalSource.from_environ(os.environ)
                    if deribit_src is not None:
                        poll_sources.append(deribit_src)
                    else:
                        log.info(
                            "deribit options signal disabled",
                            extra={
                                "event": external_signals_mod.EVENT_EXTERNAL_SIGNAL_DISABLED,
                                "provider": "deribit_options",
                                "reason": deribit_reason,
                            },
                        )
                    kalshi_q_src, kalshi_q_reason = external_signals_mod.KalshiParityQuotesSignalSource.from_environ(os.environ)
                    if kalshi_q_src is not None:
                        poll_sources.append(kalshi_q_src)
                    else:
                        log.info(
                            "kalshi parity quotes signal disabled",
                            extra={
                                "event": external_signals_mod.EVENT_EXTERNAL_SIGNAL_DISABLED,
                                "provider": "kalshi_rest_quotes",
                                "reason": kalshi_q_reason,
                            },
                        )
                    the_ext_signals = external_signals_mod.ExternalSignalManager(
                        sources=poll_sources,
                        stream_sources=[kalshi_orderbook_mod.KalshiOrderbookSignalSource.from_environ(os.environ)],
                        slate=the_slate,
                        recorder=the_recorder,
                        feed=the_feed,
                    )
                    the_ext_signals.start()
            else:
                disabled_reason = slate_reason or "recorder_off"
                log_fn = log.warning if disabled_reason.endswith("_invalid") else log.info
                log_fn(
                    "market slate disabled",
                    extra={"event": slate_mod.EVENT_SLATE_DISABLED, "reason": disabled_reason},
                )
        app.state.venue = venue
        app.state.external_signals = the_ext_signals
        app.state.feed_mode = feed_mode
        app.state.replay_lock = replay_lock
        log.info(
            "sidecar started",
            extra={
                "event": EVENT_SIDECAR_STARTED,
                "engine": ENGINE_NAME,
                "engineVersion": ENGINE_VERSION,
                "queueMode": venue.queue_mode,
                "placeLatencyMs": venue.place_latency_ms,
                "cancelLatencyMs": venue.cancel_latency_ms,
                "makerRebateEnabled": venue.maker_rebate_enabled,
                "feedMode": feed_mode,
            },
        )
        try:
            yield
        finally:
            current = app.state.venue
            if current is not None:
                current.stop()
            if the_ext_signals is not None:
                await the_ext_signals.stop()
            if the_slate is not None:
                await the_slate.stop()
            try:
                if hasattr(the_feed, "stop"):
                    await the_feed.stop()
            finally:
                await the_recorder.stop()  # one last flush, even if the feed stop raised
                app.state.venue = None
                app.state.external_signals = None
                app.state.feed_mode = None
                app.state.replay_lock = None

    catalog_docs_disabled = (os.environ.get("PAPER_FEED") or "live").strip().lower() == "catalog"
    app = FastAPI(
        title="poly-paper-sidecar",
        version="2.0.0",
        lifespan=lifespan,
        docs_url=None if catalog_docs_disabled else "/docs",
        openapi_url=None if catalog_docs_disabled else "/openapi.json",
        redoc_url=None if catalog_docs_disabled else "/redoc",
    )
    app.state.venue = None
    app.state.external_signals = None
    app.state.feed_mode = None
    app.state.replay_lock = None
    app.state.replay_prof = {
        "advance_calls": 0,
        "advance_s": 0.0,
        "snapshot_s": 0.0,
        "open_orders_s": 0.0,
        "commands_calls": 0,
        "commands_s": 0.0,
    }

    def _replay_guard() -> Any:
        lock = app.state.replay_lock
        return lock if lock is not None else nullcontext()

    def _active_boot_id() -> str:
        current = app.state.venue
        if app.state.feed_mode == "catalog" and current is not None:
            return current.boot_id
        return BOOT_ID

    @app.middleware("http")
    async def boot_header(request: Request, call_next: Any) -> Response:
        if app.state.feed_mode == "catalog" and not _is_catalog_route_allowed(request.method, request.url.path):
            return JSONResponse(
                status_code=404,
                content={"detail": "catalog_mode_disabled"},
                headers={"X-Paper-Boot-Id": _active_boot_id()},
            )
        response = await call_next(request)
        response.headers["X-Paper-Boot-Id"] = _active_boot_id()
        return response

    def venue_of() -> Venue:
        venue = app.state.venue
        if venue is None:
            raise HTTPException(status_code=503, detail="registry_not_started")
        return venue

    def account_of(venue: Venue, account_id: str, starting_balance_usdc: float) -> AccountEngine:
        try:
            return venue.get_or_create(account_id, starting_balance_usdc)
        except VenueError as exc:
            raise HTTPException(status_code=exc.status, detail=exc.detail) from exc

    @app.get("/healthz")
    async def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/readyz")
    async def readyz() -> dict[str, Any]:
        venue = venue_of()
        health = venue.feed.health()
        if not health.get("running"):
            raise HTTPException(status_code=503, detail="feed_not_running")
        # Only account-held tokens count; a token only the recorder holds does
        # not make a down feed unready.
        if venue.account_token_count(health.get("subscribed", 0)) > 0 and health.get("down_seconds", 0) > FEED_DOWN_READY_SECONDS:
            raise HTTPException(status_code=503, detail="feed_down")
        return {"status": "ok", "feed": health, "memory": process_memory()}

    @app.get("/recorder-v1")
    async def recorder_status() -> dict[str, Any]:
        venue = venue_of()
        body = venue.recorder.status()
        if venue.slate is not None:
            body["slate"] = venue.slate.status()
        ext = app.state.external_signals
        if ext is not None:
            body["external_signals"] = ext.status()
        return body

    @app.get("/version")
    async def version() -> dict[str, Any]:
        current = app.state.venue
        body: dict[str, Any] = {
            "buildSha": BUILD_SHA,
            "bootId": _active_boot_id(),
            "makerAdmission": MAKER_ADMISSION,
            "takerFok": TAKER_FOK,
            "engine": ENGINE_NAME,
            "engineVersion": ENGINE_VERSION,
            "queueMode": current.queue_mode if current is not None else QUEUE_MODE,
            "placeLatencyMs": current.place_latency_ms if current is not None else PLACE_LATENCY_MS,
            "cancelLatencyMs": current.cancel_latency_ms if current is not None else CANCEL_LATENCY_MS,
            "makerRebateEnabled": current.maker_rebate_enabled if current is not None else MAKER_REBATE_ENABLED,
        }
        if app.state.feed_mode == "live":
            body["positionReconciliation"] = POSITION_RECONCILIATION
        return body

    @app.post("/reconcile-position-v1")
    async def reconcile_position(req: ReconcilePositionRequest) -> dict[str, Any]:
        if app.state.feed_mode == "catalog":
            raise HTTPException(status_code=404, detail="catalog_mode_disabled")
        active_boot = _active_boot_id()
        if req.expected_boot_id is not None:
            if not _BOOT_ID_SHAPE.fullmatch(req.expected_boot_id):
                raise HTTPException(status_code=422, detail="paper_reconcile_invalid")
            if req.expected_boot_id != active_boot:
                raise HTTPException(status_code=409, detail="boot_id_mismatch")
        if req.shares > 0 and req.avg_price is None:
            raise HTTPException(status_code=422, detail="paper_reconcile_invalid")
        raw_condition = (
            req.market_id[len(MARKET_ID_PREFIX):]
            if req.market_id.startswith(MARKET_ID_PREFIX)
            else req.market_id
        )
        if not _CONDITION_SHAPE.fullmatch(raw_condition):
            raise HTTPException(status_code=422, detail="paper_market_unavailable")
        deadline = _deadline(req.action_deadline_at_ms, MAKER_ACTION_SECONDS)
        venue = venue_of()
        account = account_of(venue, req.account_id, req.starting_balance_usdc)
        try:
            market = await venue.market(raw_condition, deadline)
            iid = market.iid_for_token(req.token_id)
            if iid is None:
                raise VenueError(422, "paper_reconcile_invalid", "token_not_in_market")
            if account.is_reconciled(iid):
                return {
                    "bootId": active_boot,
                    "reconciled": False,
                    "alreadyReconciled": True,
                    "shares": account.open_position_shares(iid),
                }
            if req.shares == 0:
                reconciled_now, open_shares = account.mark_reconciled_flat(iid)
                return {
                    "bootId": active_boot,
                    "reconciled": reconciled_now,
                    "alreadyReconciled": not reconciled_now,
                    "shares": open_shares,
                }
            if not await venue.wait_ready(market, deadline):
                raise VenueError(422, "paper_book_unavailable", "book_not_ready")
            deadline.remaining()
            venue.prepare(account, market)
            reconciled_now, open_shares = account.reconcile_position(
                instrument=venue.feed.instrument(iid),
                shares=req.shares,
                avg_price=float(req.avg_price),
                ts_ns=venue.feed.now_ns(),
                condition_id=raw_condition,
                token_id=req.token_id,
            )
            return {
                "bootId": active_boot,
                "reconciled": reconciled_now,
                "alreadyReconciled": not reconciled_now,
                "shares": open_shares,
            }
        except TimeoutError:
            raise HTTPException(status_code=504, detail=ERROR_ACTION_EXPIRED)
        except VenueError as exc:
            raise HTTPException(status_code=exc.status, detail=exc.detail)

    @app.post("/replay/advance-v1")
    async def replay_advance(request: Request) -> dict[str, Any]:
        if app.state.feed_mode != "catalog":
            raise HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
        try:
            raw_body = await request.json()
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=422, detail="invalid_json") from exc
        try:
            req = ReplayAdvanceRequest.model_validate(raw_body)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=json.loads(exc.json())) from exc
        if (req.until_ns is None) == (req.until_ms is None):
            raise HTTPException(status_code=422, detail="provide_exactly_one_of_until_ns_or_until_ms")
        if req.fill_cursors is not None:
            if len(req.fill_cursors) > 64 or any(v < 0 for v in req.fill_cursors.values()):
                raise HTTPException(status_code=422, detail="invalid_fill_cursors")
        cp_requested = (
            req.watch_all_subscribed
            or req.checkpoint_start_ns is not None
            or req.checkpoint_step_ns is not None
            or req.watch_top_iids is not None
        )
        if cp_requested:
            if (
                req.checkpoint_start_ns is None
                or req.checkpoint_step_ns is None
                or (not req.watch_all_subscribed and not req.watch_top_iids)
            ):
                raise HTTPException(
                    status_code=422,
                    detail="checkpoint_requires_start_step_and_watch_target",
                )
        target_ns = req.until_ns if req.until_ns is not None else req.until_ms * 1_000_000
        async with _replay_guard():
            adv_t0 = time.perf_counter()
            app.state.replay_prof["advance_calls"] += 1
            venue = venue_of()
            the_feed = venue.feed
            if target_ns < the_feed.now_ns():
                raise HTTPException(status_code=400, detail="replay_clock_cannot_move_backwards")
            if cp_requested and req.checkpoint_start_ns < the_feed.now_ns():
                raise HTTPException(status_code=400, detail="checkpoint_start_cannot_precede_clock")
            if hasattr(the_feed, "configure_depth_sampling"):
                the_feed.configure_depth_sampling(
                    req.depth_sample_ms,
                    req.max_depth_samples_per_token,
                    include_features=req.include_features,
                )
            if hasattr(the_feed, "configure_trade_capture"):
                the_feed.configure_trade_capture(req.include_features)
            cp_result: Optional[tuple[int, list[str], bool, list[int]]] = None
            if cp_requested and hasattr(the_feed, "play_until_checkpoint"):
                watch_objs: Optional[list[Any]] = None
                if not req.watch_all_subscribed and req.watch_top_iids:
                    from nautilus_trader.model.identifiers import InstrumentId

                    watch_objs = [InstrumentId.from_str(s) for s in req.watch_top_iids]
                cp_result = the_feed.play_until_checkpoint(
                    target_ns,
                    checkpoint_start_ns=req.checkpoint_start_ns,
                    checkpoint_step_ns=req.checkpoint_step_ns,
                    watch_iids=watch_objs,
                    watch_all_subscribed=bool(req.watch_all_subscribed),
                    watch_fill_accounts=req.watch_fill_accounts,
                )
            else:
                the_feed.play_until(target_ns)
            venue = venue_of()
            the_feed = venue.feed
            out: dict[str, Any] = {
                "now_ns": the_feed.now_ns(),
                "boot_id": the_feed.active_boot,
                "exhausted": the_feed.exhausted,
                "instrument_updates": the_feed.instrument_updates,
                "book_resets": the_feed.book_resets,
                "tape_gap_count": len(the_feed.tape_gaps),
                "read_error_count": len(the_feed.read_errors),
            }
            if cp_result is not None:
                _, changed_iids, stopped_early, skipped_ms = cp_result
                out["checkpoint_scanned"] = True
                out["checkpoint_stopped"] = stopped_early
                out["changed_iids"] = changed_iids
                out["skipped_checkpoint_ms"] = skipped_ms
            if hasattr(the_feed, "next_boot_start_ns"):
                next_boot_ns = the_feed.next_boot_start_ns()
                if next_boot_ns is not None:
                    out["next_boot_start_ns"] = next_boot_ns
            if hasattr(the_feed, "drain_gapped_iids"):
                gapped_iids = the_feed.drain_gapped_iids()
                if gapped_iids:
                    out["gapped_iids"] = gapped_iids
            if req.include_state:
                snap_t0 = time.perf_counter()
                subscribed, books = _snapshot_books(
                    the_feed,
                    include_l2_band_cents=req.include_l2_band_cents,
                    include_bid_depth_2c=req.include_bid_depth_2c,
                    include_features=req.include_features,
                )
                app.state.replay_prof["snapshot_s"] += time.perf_counter() - snap_t0
                out["subscribed"] = subscribed
                out["books"] = books
            if req.depth_sample_ms is not None and hasattr(the_feed, "drain_depth_frames"):
                depth_frames, depth_invalidated = the_feed.drain_depth_frames()
                out["depth_frames"] = depth_frames
                out["depth_invalidated"] = depth_invalidated
            if req.include_features and hasattr(the_feed, "drain_trade_frames"):
                out["trade_frames"] = the_feed.drain_trade_frames()
            if req.open_orders_accounts is not None:
                oo_t0 = time.perf_counter()
                active_boot = _active_boot_id()
                oo_map: dict[str, dict[str, Any]] = {}
                for aid in req.open_orders_accounts:
                    try:
                        acct = venue.get(aid)
                    except VenueError as exc:
                        oo_map[aid] = {"status": exc.status, "detail": exc.detail}
                        continue
                    if acct.faulted is not None:
                        oo_map[aid] = {"status": 503, "detail": "paper_account_faulted"}
                        continue
                    open_orders = acct.open_orders()
                    if any(po.gap_unknown for po in open_orders):
                        oo_map[aid] = {"status": 503, "detail": ERROR_FEED_GAP_UNKNOWN}
                        continue
                    oo_map[aid] = {
                        "status": 200,
                        "orders": [_receipt(po, boot_id=active_boot) for po in open_orders],
                    }
                app.state.replay_prof["open_orders_s"] += time.perf_counter() - oo_t0
                out["open_orders"] = oo_map
            if req.fill_cursors is not None:
                fills_map: dict[str, dict[str, Any]] = {}
                for aid, sent_cursor in req.fill_cursors.items():
                    try:
                        acct = venue.get(aid)
                    except VenueError as exc:
                        fills_map[aid] = {"status": exc.status, "detail": exc.detail}
                        continue
                    if acct.faulted is not None:
                        fills_map[aid] = {"status": 503, "detail": "paper_account_faulted"}
                        continue
                    cursor_out, events = acct.fill_events_since(sent_cursor)
                    fills_map[aid] = {"status": 200, "cursor": cursor_out, "events": events}
                out["fills"] = fills_map
            app.state.replay_prof["advance_s"] += time.perf_counter() - adv_t0
            return out

    @app.get("/replay/state-v1")
    async def replay_state(
        include_l2_band_cents: Optional[float] = Query(None, gt=0, le=25.0, allow_inf_nan=False),
        include_features: bool = Query(False),
    ) -> dict[str, Any]:
        if app.state.feed_mode != "catalog":
            raise HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
        if include_l2_band_cents is not None and (
            isinstance(include_l2_band_cents, bool) or not math.isfinite(include_l2_band_cents)
        ):
            raise HTTPException(status_code=422, detail="invalid_include_l2_band_cents")
        async with _replay_guard():
            the_feed = venue_of().feed
            subscribed, books = _snapshot_books(
                the_feed,
                include_l2_band_cents=include_l2_band_cents,
                include_features=include_features,
            )
            return {
                "now_ns": the_feed.now_ns(),
                "boot_id": the_feed.active_boot,
                "exhausted": the_feed.exhausted,
                "subscribed": subscribed,
                "books": books,
            }

    @app.get("/replay/health")
    async def replay_health(include_profile: bool = Query(False)) -> dict[str, Any]:
        if app.state.feed_mode != "catalog":
            raise HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
        async with _replay_guard():
            venue = venue_of()
            the_feed = venue.feed
            if not hasattr(the_feed, "health_details"):
                raise HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
            details = the_feed.health_details()
            if not include_profile:
                return details
            feed_prof = the_feed.profile_stats() if hasattr(the_feed, "profile_stats") else {}
            eng_run_s = 0.0
            eng_run_calls = 0
            ensure_snaps = 0
            ensure_skips = 0
            for acct in venue.accounts.values():
                eng_run_s += getattr(acct, "_prof_run_s", 0.0)
                eng_run_calls += getattr(acct, "_prof_run_calls", 0)
                ensure_snaps += getattr(acct, "_prof_ensure_snaps", 0)
                ensure_skips += getattr(acct, "_prof_ensure_skips", 0)
            srv_prof = app.state.replay_prof
            return {
                **details,
                "profile": {
                    **feed_prof,
                    "engine_run_s": round(eng_run_s, 6),
                    "engine_run_calls": eng_run_calls,
                    "ensure_snaps": ensure_snaps,
                    "ensure_skips": ensure_skips,
                    "advance_calls": srv_prof["advance_calls"],
                    "advance_s": round(srv_prof["advance_s"], 6),
                    "snapshot_s": round(srv_prof["snapshot_s"], 6),
                    "open_orders_s": round(srv_prof["open_orders_s"], 6),
                    "commands_calls": srv_prof["commands_calls"],
                    "commands_s": round(srv_prof["commands_s"], 6),
                },
            }

    def _taker_refusal(exc: VenueError) -> str:
        """#603 taker contract: identity and price refusals are
        `paper_taker_admission_refused`; NautilusTrader's free-balance denial
        is `insufficient_balance`; any other engine refusal is
        `paper_order_rejected`. Market and book refusals keep their code."""
        if exc.detail == "paper_price_off_tick":
            return ERROR_TAKER_REFUSED
        if exc.detail == "paper_order_refused":
            return "insufficient_balance" if "FREE_BALANCE" in (exc.reason or "") else "paper_order_rejected"
        return exc.detail

    async def _apply_live_transit_delay(latency_ms: int, deadline: ActionDeadline) -> None:
        if latency_ms <= 0:
            return
        sleep_s = latency_ms / 1000.0
        if deadline.remaining() <= sleep_s:
            raise TimeoutError("paper action deadline exceeded")
        await asyncio.sleep(sleep_s)
        deadline.remaining()

    async def _place_unlocked(req: PlaceOrderRequest, mode: str) -> dict[str, Any]:
        """Execute one order without acquiring `_replay_guard()` so both single
        routes and `POST /replay/commands-v1` share identical semantics."""
        maker, taker = mode == MAKER, mode == TAKER
        deadline = _deadline(
            req.action_deadline_at_ms, MAKER_ACTION_SECONDS if mode != ORDINARY else DEFAULT_ACTION_SECONDS
        )
        stamp: Optional[tuple[int, int]] = None
        token_seen: Optional[str] = None

        venue = venue_of()
        rec = venue.recorder
        received_ns = venue.feed.now_ns()

        def record(result: str, status: int, code: Optional[str] = None, po: Optional[PaperOrder] = None) -> None:
            if not rec.enabled:
                return
            rec.command(
                command=_COMMAND_NAME[mode],
                account_hash=account_key(req.account_id),
                received_ns=received_ns,
                result=result,
                http_status=status,
                code=code,
                stamp=stamp,
                client_order_id=req.client_order_id,
                order_id=po.order_id if po is not None else None,
                market_id=req.market_id,
                token_id=token_seen or req.token_id,
                outcome=req.outcome,
                side=req.side,
                size_usdc=req.size_usdc,
                limit_price=req.limit_price,
                post_only=maker,
                fill_or_kill=taker,
                request={
                    "action_deadline_at_ms": req.action_deadline_at_ms,
                    "starting_balance_usdc": req.starting_balance_usdc,
                    "attributes": req.attributes,
                },
                receipt=_receipt(po, boot_id=venue.boot_id if app.state.feed_mode == "catalog" else BOOT_ID) if po is not None else None,
            )

        try:
            account = account_of(venue, req.account_id, req.starting_balance_usdc)
            condition = _condition_of(req)
            market = await venue.market(condition, deadline)
            iid, token = _leg(req, market, condition, mode)
            token_seen = token
            if app.state.feed_mode == "catalog":
                if not all(venue.feed.book_ready(i) for i in market.iids):
                    raise VenueError(422, "paper_book_unavailable", "book_not_ready")
                market.last_used_ns = venue.feed.now_ns()
                venue.subscribed.add(market.condition_id)
            elif not await venue.wait_ready(market, deadline):
                raise VenueError(422, "paper_book_unavailable", "book_not_ready")
            elif venue.place_latency_ms > 0:
                await _apply_live_transit_delay(venue.place_latency_ms, deadline)
                if account.faulted is not None:
                    raise VenueError(503, "paper_account_faulted")
                await venue.settle(deadline)
                deadline.remaining()
                if account.faulted is not None:
                    raise VenueError(503, "paper_account_faulted")
                if not all(venue.feed.book_ready(i) for i in market.iids):
                    raise VenueError(422, "paper_book_unavailable", "book_not_ready")
            # Synchronous from here: no later event can interleave
            # (COMMANDS_AT_RECEIPT / COMMANDS_AT_ARRIVAL), and expired work never starts.
            deadline.remaining()
            venue.prepare(account, market)
            stamp = rec.stamp()  # ordered before the fills this command causes
            po = account.place(
                instrument=venue.feed.instrument(iid),
                side=req.side,
                size_usdc=req.size_usdc,
                limit_price=req.limit_price,
                post_only=maker,
                client_order_id=req.client_order_id,
                market_id=req.market_id,
                token_id=token,
                outcome=req.outcome,
                now_iso=datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                fill_or_kill=taker,
            )
            if taker and po.cogni_status != "filled":
                # NautilusTrader killed the FOK: the levels at or under the cap
                # could not fill the whole quantity. A FOK never rests.
                if po.filled_shares > 0 or po.is_open:
                    raise VenueError(502, "paper_taker_fill_incoherent", po.status.name)
                raise VenueError(409, ERROR_FOK_NO_MATCH, po.status.name)
        except TimeoutError:
            record("expired", 504, ERROR_ACTION_EXPIRED)
            raise HTTPException(status_code=504, detail=ERROR_ACTION_EXPIRED)
        except VenueError as exc:
            detail = exc.detail
            if maker and exc.status == 422:
                if (
                    app.state.feed_mode == "catalog"
                    and exc.detail == "paper_order_refused"
                    and "FREE_BALANCE" in (exc.reason or "")
                ):
                    detail = "insufficient_balance"
                else:
                    detail = ERROR_MAKER_REFUSED
            elif taker and exc.status == 422:
                detail = _taker_refusal(exc)
            record("refused", exc.status, f"{detail}:{exc.reason}" if exc.reason else str(detail))
            log.info(
                "place_order refused",
                extra={
                    "event": EVENT_PLACE_ERROR,
                    "errorCode": detail,
                    "reason": exc.reason,
                    "client_order_id": req.client_order_id,
                    "mode": mode,
                },
            )
            raise HTTPException(status_code=exc.status, detail=detail)
        log.info(
            "order placed",
            extra={
                "event": EVENT_PLACE_COMPLETE,
                "order_id": po.order_id,
                "client_order_id": req.client_order_id,
                "status": po.cogni_status,
                "side": req.side,
                "size_usdc": req.size_usdc,
                "limit_price": req.limit_price,
                "token_id": token,
                "mode": mode,
                "fill_price": po.avg_px,
                "fees_usdc": po.fees_paid,
            },
        )
        record("accepted", 200, po=po)
        return _receipt(po, boot_id=venue.boot_id if app.state.feed_mode == "catalog" else BOOT_ID)

    async def place(req: PlaceOrderRequest, mode: str) -> dict[str, Any]:
        async with _replay_guard():
            return await _place_unlocked(req, mode)

    @app.post("/place-order")
    async def place_order(req: PlaceOrderRequest) -> dict[str, Any]:
        return await place(req, MAKER if req.maker_post_only else ORDINARY)

    @app.post("/place-maker-order-v1")
    async def place_maker_order(req: PlaceOrderRequest) -> dict[str, Any]:
        if req.maker_post_only is not True:
            raise HTTPException(status_code=422, detail="paper_maker_required")
        return await place(req, MAKER)

    @app.post("/place-taker-fok-v1")
    async def place_taker_fok(req: PlaceOrderRequest) -> dict[str, Any]:
        """One fill-or-kill taker BUY capped at `limit_price` (task.1791071183):
        a NautilusTrader limit order with `TimeInForce.FOK` at the cap. It
        fills whole at or under the cap with `PolymarketFeeModel` taker fees,
        or answers 409 `fok_no_match`."""
        if req.side != "BUY" or not req.token_id or req.maker_post_only:
            raise HTTPException(status_code=422, detail=ERROR_TAKER_REFUSED)
        return await place(req, TAKER)

    async def _merge_unlocked(req: MergePositionsRequest) -> dict[str, Any]:
        """Burn matched YES+NO pairs for $1.00 pUSD - gas without acquiring `_replay_guard()`."""
        deadline = _deadline(req.action_deadline_at_ms, DEFAULT_ACTION_SECONDS)
        venue = venue_of()
        try:
            account = account_of(venue, req.account_id, req.starting_balance_usdc)
            condition = _condition_of(req)
            market = await venue.market(condition, deadline)
            if app.state.feed_mode != "catalog":
                await venue.settle(deadline)
            deadline.remaining()
            if account.faulted is not None:
                raise VenueError(503, "paper_account_faulted")
            receipt = account.merge_positions(
                market=market,
                shares=req.shares,
                min_merge_shares=req.min_merge_shares,
                safety_buffer_shares=req.safety_buffer_shares,
                gas_usd=req.gas_usd,
                now_ns=venue.feed.now_ns(),
            )
        except TimeoutError:
            log.info(
                "merge_positions expired",
                extra={"event": EVENT_MERGE_ERROR, "errorCode": ERROR_ACTION_EXPIRED, "market_id": req.market_id},
            )
            raise HTTPException(status_code=504, detail=ERROR_ACTION_EXPIRED)
        except VenueError as exc:
            log.info(
                "merge_positions refused",
                extra={
                    "event": EVENT_MERGE_ERROR,
                    "errorCode": exc.detail,
                    "reason": exc.reason,
                    "market_id": req.market_id,
                },
            )
            raise HTTPException(status_code=exc.status, detail=exc.detail)
        log.info(
            "merge_positions complete",
            extra={
                "event": EVENT_MERGE_COMPLETE,
                "merge_id": receipt["merge_id"],
                "condition_id": receipt["condition_id"],
                "merged_shares": receipt["merged_shares"],
                "gas_usd": receipt["gas_usd"],
                "recycled_usdc": receipt["recycled_usdc"],
            },
        )
        return receipt

    @app.post("/merge-positions-v1")
    async def merge_positions(req: MergePositionsRequest) -> dict[str, Any]:
        async with _replay_guard():
            return await _merge_unlocked(req)

    async def settled(venue: Venue, at_ms: Optional[int]) -> None:
        """Reads and cancels see every event received before them."""
        try:
            await venue.settle(_deadline(at_ms, DEFAULT_ACTION_SECONDS))
        except TimeoutError:
            raise HTTPException(status_code=504, detail=ERROR_ACTION_EXPIRED)

    async def _cancel_unlocked(
        order_id: str,
        account_id: str,
        starting_balance_usdc: float,
        action_deadline_at_ms: Optional[int] = None,
    ) -> None:
        venue = venue_of()
        account = account_of(venue, account_id, starting_balance_usdc)
        rec = venue.recorder
        received_ns = venue.feed.now_ns()
        stamp: Optional[tuple[int, int]] = None
        po = account.orders.get(order_id)

        def record(result: str, status: int, code: Optional[str] = None) -> None:
            if not rec.enabled:
                return
            rec.command(
                command="cancel",
                account_hash=account.key,
                received_ns=received_ns,
                result=result,
                http_status=status,
                code=code,
                stamp=stamp,
                client_order_id=po.client_order_id if po is not None else "",
                order_id=order_id,
                market_id=po.market_id if po is not None else "",
                token_id=po.token_id if po is not None else None,
                outcome=po.outcome if po is not None else "",
                side=po.side if po is not None else "",
                request={"action_deadline_at_ms": action_deadline_at_ms},
            )

        if po is None:
            exc = _missing_order(order_id, account, current_boot=_active_boot_id())
            record("refused", exc.status_code, ERROR_SIMULATOR_STATE_LOST if exc.status_code == 410 else ERROR_NOT_FOUND)
            raise exc
        deadline = _deadline(action_deadline_at_ms, DEFAULT_ACTION_SECONDS)
        try:
            await venue.settle(deadline)
            if app.state.feed_mode != "catalog" and venue.cancel_latency_ms > 0:
                await _apply_live_transit_delay(venue.cancel_latency_ms, deadline)
                await venue.settle(deadline)
            deadline.remaining()
        except TimeoutError:
            record("expired", 504, ERROR_ACTION_EXPIRED)
            raise HTTPException(status_code=504, detail=ERROR_ACTION_EXPIRED)
        if account.faulted is not None:
            record("refused", 503, "paper_account_faulted")
            raise HTTPException(status_code=503, detail="paper_account_faulted")
        stamp = rec.stamp()
        canceled = account.cancel(po)
        if account.faulted is not None:
            record("refused", 503, "paper_account_faulted")
            raise HTTPException(status_code=503, detail="paper_account_faulted")
        if not canceled:
            record("not_open", 404, ERROR_NOT_FOUND)
            raise HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
        record("canceled", 204)
        log.info(
            "order cancelled",
            extra={"event": EVENT_CANCEL_COMPLETE, "order_id": order_id, "client_order_id": po.client_order_id},
        )

    @app.post("/replay/commands-v1")
    async def replay_commands(request: Request) -> dict[str, Any]:
        """Catalog-only sequential command batch sharing unlocked place/cancel helpers."""
        if app.state.feed_mode != "catalog":
            raise HTTPException(status_code=404, detail=ERROR_NOT_FOUND)
        try:
            raw_body = await request.json()
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=422, detail="invalid_json") from exc
        try:
            req = ReplayCommandsRequest.model_validate(raw_body)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=json.loads(exc.json())) from exc
        async with _replay_guard():
            cmd_t0 = time.perf_counter()
            app.state.replay_prof["commands_calls"] += 1
            results: list[dict[str, Any]] = []
            try:
                for idx, cmd in enumerate(req.commands):
                    if isinstance(cmd, ReplayCancelCommand):
                        try:
                            await _cancel_unlocked(
                                cmd.order_id,
                                cmd.account_id,
                                cmd.starting_balance_usdc,
                                cmd.action_deadline_at_ms,
                            )
                            results.append({"index": idx, "op": "cancel", "status": 204, "boot_id": _active_boot_id()})
                        except HTTPException as exc:
                            results.append(
                                {
                                    "index": idx,
                                    "op": "cancel",
                                    "status": exc.status_code,
                                    "boot_id": _active_boot_id(),
                                    "detail": exc.detail,
                                }
                            )
                    elif isinstance(cmd, ReplayPlaceMakerCommand):
                        if cmd.request.maker_post_only is not True:
                            results.append(
                                {
                                    "index": idx,
                                    "op": "place_maker",
                                    "status": 422,
                                    "boot_id": _active_boot_id(),
                                    "detail": "paper_maker_required",
                                }
                            )
                            continue
                        try:
                            receipt = await _place_unlocked(cmd.request, MAKER)
                            results.append(
                                {
                                    "index": idx,
                                    "op": "place_maker",
                                    "status": 200,
                                    "boot_id": _active_boot_id(),
                                    "body": receipt,
                                }
                            )
                        except HTTPException as exc:
                            results.append(
                                {
                                    "index": idx,
                                    "op": "place_maker",
                                    "status": exc.status_code,
                                    "boot_id": _active_boot_id(),
                                    "detail": exc.detail,
                                }
                            )
                    elif isinstance(cmd, ReplayPlaceTakerFokCommand):
                        if cmd.request.side != "BUY" or not cmd.request.token_id or cmd.request.maker_post_only:
                            results.append(
                                {
                                    "index": idx,
                                    "op": "place_taker_fok",
                                    "status": 422,
                                    "boot_id": _active_boot_id(),
                                    "detail": ERROR_TAKER_REFUSED,
                                }
                            )
                            continue
                        try:
                            receipt = await _place_unlocked(cmd.request, TAKER)
                            results.append(
                                {
                                    "index": idx,
                                    "op": "place_taker_fok",
                                    "status": 200,
                                    "boot_id": _active_boot_id(),
                                    "body": receipt,
                                }
                            )
                        except HTTPException as exc:
                            results.append(
                                {
                                    "index": idx,
                                    "op": "place_taker_fok",
                                    "status": exc.status_code,
                                    "boot_id": _active_boot_id(),
                                    "detail": exc.detail,
                                }
                            )
                    elif isinstance(cmd, ReplayMergePositionsCommand):
                        try:
                            receipt = await _merge_unlocked(cmd.request)
                            results.append(
                                {
                                    "index": idx,
                                    "op": "merge_positions",
                                    "status": 200,
                                    "boot_id": _active_boot_id(),
                                    "body": receipt,
                                }
                            )
                        except HTTPException as exc:
                            results.append(
                                {
                                    "index": idx,
                                    "op": "merge_positions",
                                    "status": exc.status_code,
                                    "boot_id": _active_boot_id(),
                                    "detail": exc.detail,
                                }
                            )
                return {"boot_id": _active_boot_id(), "results": results}
            finally:
                app.state.replay_prof["commands_s"] += time.perf_counter() - cmd_t0

    @app.post("/orders/{order_id}/cancel")
    async def cancel_order(
        order_id: str,
        account_id: str,
        starting_balance_usdc: float,
        action_deadline_at_ms: Optional[int] = None,
    ) -> Response:
        async with _replay_guard():
            await _cancel_unlocked(order_id, account_id, starting_balance_usdc, action_deadline_at_ms)
            return Response(status_code=204)

    @app.get("/orders")
    async def list_open_orders(
        account_id: str, starting_balance_usdc: float, action_deadline_at_ms: Optional[int] = None
    ) -> list[dict[str, Any]]:
        async with _replay_guard():
            venue = venue_of()
            account = account_of(venue, account_id, starting_balance_usdc)
            await settled(venue, action_deadline_at_ms)
            open_orders = account.open_orders()
            if any(po.gap_unknown for po in open_orders):
                raise HTTPException(status_code=503, detail=ERROR_FEED_GAP_UNKNOWN)
            return [_receipt(po, boot_id=_active_boot_id()) for po in open_orders]

    @app.get("/orders/{order_id}")
    async def get_order(
        order_id: str,
        account_id: str,
        starting_balance_usdc: float,
        action_deadline_at_ms: Optional[int] = None,
    ) -> dict[str, Any]:
        async with _replay_guard():
            venue = venue_of()
            account = account_of(venue, account_id, starting_balance_usdc)
            po = account.orders.get(order_id)
            if po is None:
                raise _missing_order(order_id, account, current_boot=_active_boot_id())
            await settled(venue, action_deadline_at_ms)
            if po.gap_unknown:
                raise HTTPException(status_code=503, detail=ERROR_FEED_GAP_UNKNOWN)
            return _receipt(po, boot_id=_active_boot_id())

    def known_account(account_id: str) -> AccountEngine:
        try:
            return venue_of().get(account_id)
        except VenueError as exc:
            raise HTTPException(status_code=exc.status, detail=exc.detail) from exc

    @app.get("/balance")
    async def balance(account_id: str) -> dict[str, Any]:
        return known_account(account_id).balance()

    @app.get("/portfolio")
    async def portfolio(account_id: str) -> list[dict[str, Any]]:
        return known_account(account_id).portfolio()

    @app.get("/history")
    async def history(account_id: str, limit: int = 50) -> list[dict[str, Any]]:
        if limit < 1 or limit > 500:
            raise HTTPException(status_code=400, detail="limit_out_of_range")
        return known_account(account_id).history(limit)

    return app


app = create_app()
