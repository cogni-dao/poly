# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
Replay a hosted market tape through the paper venue and score it against the
recorded paper fills (task.1791071223, hub atoms `hosted-market-tape` and
`paper-venue-parity`).

    python replay_tape.py <root-or-parent>... --json report.json --md summary.md

Each root is `<env>/<bootId>/` (a directory holding `data/` and `tables/`), or a
parent directory of roots. Roots are local paths, `file://` URIs or `s3://`
URIs; object-store options come as JSON in the env var named by
`--storage-options-env` (never on argv).

The recorded `paper_commands` (place maker, place taker FOK, place order,
cancel) run through the same `Venue` and `AccountEngine` the live sidecar uses,
with `queue_position` as it runs, at each command's recorded applied time and
sequence. Each order is then compared with the recorded `paper_fills`. At a
boot change every open order ends, because the live process lost its state.

No fill, queue or fee logic lives here: the engine decides every fill.
"""

from __future__ import annotations

import argparse
import collections
import json
import logging
import math
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

import paper_engine as pe  # noqa: E402
from catalog_feed import TABLE_COMMANDS, TABLE_FILLS, CatalogFeed, discover_roots, read_rows  # noqa: E402

TOL = 1e-6
PLACE_COMMANDS = ("place_maker", "place_taker_fok", "place_order")
# The refusal codes server.py answers (it imports fastapi, which this CLI must not need).
MAKER_REFUSED = "paper_maker_admission_refused"
TAKER_REFUSED = "paper_taker_admission_refused"


def refusal_class(command: str, exc: "pe.VenueError") -> Optional[str]:
    """The code `server.place` would answer for this venue refusal, or None when the
    refusal says nothing about the live venue (a faulted replay account)."""
    detail = str(exc.detail)
    if detail == "paper_account_faulted":
        return None
    if command == "place_maker" and exc.status == 422:
        return MAKER_REFUSED
    if command == "place_taker_fok" and exc.status == 422:
        if detail == "paper_price_off_tick":
            return TAKER_REFUSED
        if detail == "paper_order_refused":
            return "insufficient_balance" if "FREE_BALANCE" in (exc.reason or "") else "paper_order_rejected"
    return detail



def _hour(ns: int) -> str:
    return datetime.fromtimestamp(ns / 1e9, timezone.utc).strftime("%Y-%m-%dT%HZ")


def _cid(market_id: Optional[str]) -> str:
    return (market_id or "").rsplit(":", 1)[-1]


def _boot_maker_rebate_enabled(root: Any) -> bool:
    """Per-boot rebate mode from `boot_start.detail.maker_rebate_enabled`.

    Legacy pre-Slice-2a boots lack this key and ran with un-stripped rebates,
    so absence falls back to True (never reading `PAPER_MAKER_REBATE_ENABLED`
    from env) to keep historical R2 parity checks green.
    """
    for m in getattr(root, "markers", ()):
        if m.get("kind") != "boot_start":
            continue
        raw = m.get("detail")
        if not raw:
            continue
        try:
            detail = json.loads(raw) if isinstance(raw, str) else raw
        except (TypeError, json.JSONDecodeError):
            continue
        if isinstance(detail, dict) and isinstance(detail.get("maker_rebate_enabled"), bool):
            return detail["maker_rebate_enabled"]
    return True


class Replay:
    def __init__(
        self,
        roots: list[str],
        storage_options: Optional[dict[str, Any]] = None,
        *,
        queue_position: bool = True,
        maker_rebate_enabled: Optional[bool] = None,
    ) -> None:
        self.queue_position = bool(queue_position)
        self.maker_rebate_enabled = maker_rebate_enabled
        self.feed = CatalogFeed(roots, storage_options, on_boot_change=self._boot_changed)
        self.venue: Optional[pe.Venue] = None
        self.orders: dict[tuple[str, str], dict[str, Any]] = {}  # (bootId, live order_id) -> replay record
        self.accounts: dict[tuple[str, str], pe.AccountEngine] = {}
        # (venue boot id, account hash) -> the first fault the replay saw on that account's engine.
        self.faults: dict[tuple[str, str], dict[str, Any]] = {}
        self.skipped: collections.Counter = collections.Counter()
        self.refused: list[dict[str, Any]] = []
        self.cancels: collections.Counter = collections.Counter()
        self.ended_by_boot = 0
        self._new_venue()

    # ── boots ───────────────────────────────────────────────────────────────

    def _maker_rebate_for_active_boot(self) -> bool:
        if self.maker_rebate_enabled is not None:
            return bool(self.maker_rebate_enabled)
        return _boot_maker_rebate_enabled(self.feed.roots[self.feed._active])

    def _new_venue(self) -> None:
        self.venue = pe.Venue(
            self.feed,
            None,
            boot_id=f"replay-{self.feed.active_boot}"[:24],
            queue_position=self.queue_position,
            place_latency_ms=0,
            cancel_latency_ms=0,
            maker_rebate_enabled=self._maker_rebate_for_active_boot(),
        )  # type: ignore[arg-type]
        self.feed.attach(self.venue)

    def _note_faults(self, ts: int) -> None:
        """Name every engine fault the venue holds. A fault is raised wherever an engine runs:
        while the tape plays (book deltas, instrument updates, trades fan out to the accounts),
        not only inside a replayed command, so the report must read the venue's accounts, not
        only the account a command just touched."""
        venue = self.venue
        if venue is None:
            return
        for acct, account in venue.accounts.items():
            key = (venue.boot_id, acct)
            if account.faulted is not None and key not in self.faults:
                self.faults[key] = {"cause": account.faulted, "at_ns": ts, "orders_after": 0}

    def _boot_changed(self, old: int, new: int, ts: int) -> None:
        self._note_faults(ts)  # the old venue's accounts are dropped just below
        for rec in self.orders.values():
            po = rec.get("po")
            if po is not None and po.is_open and not rec.get("ended_by_boot"):
                rec["ended_by_boot"] = True
                self.ended_by_boot += 1
        self.accounts = {}
        self._new_venue()

    # ── commands ────────────────────────────────────────────────────────────

    def _account(self, boot: str, acct: str, balance: float) -> pe.AccountEngine:
        key = (boot, acct)
        if key not in self.accounts:
            self.accounts[key] = self.venue.get_or_create(acct, balance)  # type: ignore[union-attr]
        return self.accounts[key]

    def place(self, row: dict[str, Any], boot: str, ts: int) -> dict[str, Any]:
        rec: dict[str, Any] = {"live": row, "boot": boot, "t": ts, "account": row["account_hash"], "po": None, "error": None, "refusal": None}
        feed, venue = self.feed, self.venue
        assert venue is not None
        iid = feed.iid_for_token(row["token_id"] or "")
        market = feed.market(_cid(row["market_id"])) if iid is not None else None
        if iid is None or market is None:
            rec["error"] = "token_not_on_tape"
            return rec
        request = json.loads(row["request"]) if row["request"] else {}
        balance = float(request.get("starting_balance_usdc") or 0)
        acct = row["account_hash"]
        if (boot, acct) not in self.accounts and balance <= 0:
            rec["error"] = "starting_balance_unknown"
            return rec
        if venue.accounts.get(acct) is not None and venue.accounts[acct].faulted is not None:
            self._note_faults(ts)
            rec["error"] = f"account_faulted: {venue.accounts[acct].faulted}"[:200]
            return rec
        try:
            account = self._account(boot, acct, balance)
            # Venue internals the replay must set: its markets, market_by_iid and subscribed
            # sets, which `Venue.market` and `wait_ready` fill from HTTP and the live feed.
            venue.markets.setdefault(market.condition_id.lower(), market)
            for i in market.iids:
                venue.market_by_iid.setdefault(i, market)
            venue.subscribed.add(market.condition_id)
            venue.prepare(account, market)
            fok = bool(row["fill_or_kill"])
            po = account.place(
                instrument=feed.instrument(iid),
                side=row["side"],
                size_usdc=row["size_usdc"],
                limit_price=row["limit_price"],
                post_only=bool(row["post_only"]),
                client_order_id=row["client_order_id"] or "",
                market_id=row["market_id"] or "",
                token_id=row["token_id"],
                outcome=row["outcome"] or "",
                now_iso="",
                fill_or_kill=fok,
            )
            if fok and po.cogni_status != "filled":
                rec["error"] = rec["refusal"] = "fok_no_match"
            else:
                rec["po"] = po
        except pe.VenueError as exc:
            rec["error"] = f"{exc.detail}:{exc.reason}" if exc.reason else str(exc.detail)
            rec["refusal"] = refusal_class(row["command"], exc)
        except Exception as exc:  # noqa: BLE001 - one account's failure must not stop the replay
            rec["error"] = f"{type(exc).__name__}: {exc}"[:200]
        self._note_faults(ts)
        return rec

    def cancel(self, row: dict[str, Any], boot: str) -> None:
        rec = self.orders.get((boot, row["order_id"] or ""))
        live_canceled = row["result"] == "canceled"
        if rec is not None and live_canceled and rec.get("cancel_ns") is None and row.get("applied_ns"):
            rec["cancel_ns"] = int(row["applied_ns"])
        if rec is None or rec.get("po") is None:
            self.cancels["no_replay_order"] += 1
            return
        account = self.accounts.get((rec["boot"], rec["account"]))
        if account is None or rec["boot"] != boot or account.faulted is not None:
            self.cancels["account_gone"] += 1
            return
        replay_canceled = account.cancel(rec["po"])
        self.cancels["agree" if replay_canceled == live_canceled else "disagree"] += 1
        self._note_faults(self.feed.now_ns())

    def run(self, commands: list[dict[str, Any]]) -> None:
        for row in commands:
            t = row["applied_ns"] or row["received_ns"]
            self.feed.play_until(t)
            self._note_faults(t)  # a fault raised while the tape played, before this command
            boot = self.feed.active_boot
            if row["_boot"] != boot:
                self.skipped["command_outside_active_boot"] += 1
                continue
            if row["command"] in PLACE_COMMANDS:
                if not row["applied_ns"]:
                    self.skipped["refused_before_engine"] += 1
                    continue
                iid = self.feed.iid_for_token(row["token_id"] or "")
                first = self.feed.first_raw_ns(iid) if iid is not None else None
                if first is not None and t < first or (iid is not None and first is None):
                    self.skipped["before_record"] += 1  # the tape holds no book for the token yet
                    continue
                # A stamped command reached the engine: replay it, accepted or refused.
                rec = self.place(row, boot, t)
                if row["result"] == "accepted" and row["order_id"]:
                    self.orders[(boot, row["order_id"])] = rec
                else:
                    self.refused.append(rec)
            elif row["command"] == "cancel" and row["applied_ns"]:
                self.cancel(row, boot)
        self.feed.drain()
        self._note_faults(self.feed.now_ns())


# ── scoring ─────────────────────────────────────────────────────────────────


def _live_totals(fills: list[dict[str, Any]]) -> dict[str, Optional[float]]:
    qty = sum(f["last_qty"] for f in fills)
    if qty == 0:
        return {"qty": 0.0, "avg_px": 0.0, "fee": 0.0, "rebate": 0.0}
    has_missing_px = any(f.get("last_px") is None for f in fills)
    has_missing_fee = any(f.get("commission") is None for f in fills)
    notional = sum(f["last_qty"] * f["last_px"] for f in fills) if not has_missing_px else None
    return {
        "qty": qty,
        "avg_px": (notional / qty) if notional is not None else None,
        "fee": sum(max(f["commission"], 0.0) for f in fills) if not has_missing_fee else None,
        "rebate": sum(max(-f["commission"], 0.0) for f in fills) if not has_missing_fee else None,
    }


def _replay_totals(po: Any) -> dict[str, float]:
    return {
        "qty": po.filled_shares,
        "avg_px": po.filled_notional / po.filled_shares if po.filled_shares else 0.0,
        "fee": po.fees_paid,
        "rebate": po.maker_rebate,
    }


def _close(a: float, b: float) -> bool:
    return math.isclose(a, b, rel_tol=0, abs_tol=TOL)


def score(replay: Replay, fills_by_order: dict[tuple[str, str], list[dict[str, Any]]]) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    causes: collections.Counter = collections.Counter()
    for (boot_id, oid), rec in replay.orders.items():
        live = _live_totals(fills_by_order.get((boot_id, oid), []))
        po = rec["po"]
        row = {
            "order_id": oid,
            "account": rec["account"][:8],
            "boot": rec["boot"],
            "t_ns": rec["t"],
            "side": rec["live"]["side"],
            "limit_price": rec["live"]["limit_price"],
            "live": live,
            "replay": None,
            "ended_by_boot": bool(rec.get("ended_by_boot")),
            "agree": False,
            "cause": None,
        }
        agree, cause, r = _cause_for_order(live, po, rec["error"])
        row["replay"] = r
        row["agree"] = agree
        row["cause"] = cause
        if row["cause"]:
            causes[row["cause"].split(":")[0] if row["cause"].startswith("replay_refused") else row["cause"]] += 1
        rows.append(row)
    rows.sort(key=lambda r: (r["t_ns"], r["order_id"]))

    live_filled = [r for r in rows if (r["live"]["qty"] or 0.0) > 0]
    replay_only = [r for r in rows if (r["live"]["qty"] or 0.0) == 0 and r["replay"] and r["replay"]["qty"] > 0]
    refused_live = replay.refused
    # Agree only when the replay refused with a venue refusal of the live code's class. A
    # replay that could not run the order (token off the tape, no balance, faulted account)
    # says nothing about the venue: not scorable. A replay that accepted disagrees.
    refused_agree = sum(
        1 for r in refused_live if r["refusal"] is not None and r["refusal"] == (r["live"]["code"] or "").split(":")[0]
    )
    refused_not_scorable = sum(1 for r in refused_live if r["po"] is None and r["refusal"] is None)

    # fills per account per recorded hour, live and replay
    hours: dict[str, dict[str, dict[str, float]]] = collections.defaultdict(
        lambda: collections.defaultdict(lambda: {"live_fills": 0, "replay_fills": 0})
    )
    live_fills_missing_ts = 0
    for (boot_id, oid), fills in fills_by_order.items():
        rec = replay.orders.get((boot_id, oid))
        if rec is None:
            continue  # an order the replay did not run: not part of the comparison
        label = rec["account"][:8]
        for f in fills:
            ts_ns = f.get("ts_ns")
            if ts_ns is None:
                live_fills_missing_ts += 1
                continue
            h = hours[label][_hour(ts_ns)]
            h["live_fills"] += 1
    for rec in replay.orders.values():
        po = rec["po"]
        if po is None:
            continue
        for ts in po.fill_ts:
            hours[rec["account"][:8]][_hour(ts)]["replay_fills"] += 1
    fills_per_hour = {
        a: {h: {k: (round(v, 4) if isinstance(v, float) else v) for k, v in c.items()} for h, c in sorted(hs.items())}
        for a, hs in sorted(hours.items())
    }

    fault_rows = []
    for (venue_boot, acct), f in sorted(replay.faults.items()):
        boot = venue_boot.removeprefix("replay-")
        affected = sum(
            1
            for r in rows
            if r["account"] == acct[:8] and f"replay-{r['boot']}"[:24] == venue_boot and r["cause"] == "account_faulted"
        )
        fault_rows.append(
            {"account": acct[:8], "boot": boot, "cause": f["cause"], "at_ns": f["at_ns"], "orders_refused_after": affected}
        )

    n = len(rows)
    return {
        "orders": n,
        "agree": sum(r["agree"] for r in rows),
        "filled_live": len(live_filled),
        "filled_live_agree": sum(r["agree"] for r in live_filled),
        "replay_only_fills": len(replay_only),
        "refused_live": len(refused_live),
        "refused_agree": refused_agree,
        "refused_not_scorable": refused_not_scorable,
        "ended_by_boot_change": replay.ended_by_boot,
        "disagree_causes": dict(causes),
        "fills_per_account_hour": fills_per_hour,
        "live_fills_missing_ts": live_fills_missing_ts,
        "faults": fault_rows,
        "disagreements": [r for r in rows if not r["agree"]][:200],
        "replay_only": replay_only[:200],
        "cancels": dict(replay.cancels),
        "skipped": dict(replay.skipped),
    }


def _cause_for_order(live: dict[str, Optional[float]], po: Any, error: Optional[str]) -> tuple[bool, Optional[str], Optional[dict[str, float]]]:
    if po is None:
        if error and error.startswith("account_faulted"):
            return False, "account_faulted", None
        return False, f"replay_refused:{error}", None
    r = _replay_totals(po)
    live_qty = live["qty"] or 0.0
    if not _close(live_qty, r["qty"]):
        return False, "qty_mismatch", r
    if live_qty > 0:
        if live["avg_px"] is None:
            return False, "price_unknown", r
        if not _close(live["avg_px"], r["avg_px"]):
            return False, "price_mismatch", r
        if live["fee"] is None:
            return False, "fee_unknown", r
        if not _close(live["fee"], r["fee"]):
            return False, "fee_mismatch", r
        if live["rebate"] is None:
            return False, "rebate_unknown", r
        if not _close(live["rebate"], r["rebate"]):
            return False, "rebate_mismatch", r
    return True, None, r


def _replay_qty_by_order(replay: Replay) -> dict[tuple[str, str], float]:
    out: dict[tuple[str, str], float] = {}
    for key, rec in replay.orders.items():
        po = rec.get("po")
        if po is not None:
            out[key] = _replay_totals(po)["qty"]
    return out


def _queue_columns(
    *,
    queue_position: bool,
    po: Any,
    r: Optional[dict[str, float]],
    key: tuple[str, str],
    queue_off_qty_by_order: Optional[dict[tuple[str, str], float]],
) -> dict[str, Any]:
    """Never cross-populate queue_on vs queue_off columns (poly.twin-fidelity@1)."""
    if queue_position:
        return {
            "twin_filled_shares_queue_on": r["qty"] if r is not None else None,
            "twin_filled_shares_queue_off": (
                queue_off_qty_by_order.get(key) if queue_off_qty_by_order is not None else None
            ),
            "twin_fill_count_queue_on": len(po.fill_ts) if po is not None else None,
            "twin_fee_queue_on": r["fee"] if r is not None else None,
            "twin_markout_30s_queue_on": None,
        }
    return {
        "twin_filled_shares_queue_on": None,
        "twin_filled_shares_queue_off": r["qty"] if r is not None else None,
        "twin_fill_count_queue_on": None,
        "twin_fee_queue_on": None,
        "twin_markout_30s_queue_on": None,
    }


def per_order_records(
    replay: Replay,
    fills_by_order: dict[tuple[str, str], list[dict[str, Any]]],
    *,
    queue_position: Optional[bool] = None,
    queue_off_qty_by_order: Optional[dict[tuple[str, str], float]] = None,
) -> list[dict[str, Any]]:
    """Emit one privacy-scoped JSONL record per accepted order for `ingest-twin-replay.ts`
    (opt-in `--records-jsonl`; never written to public artifacts).

    `paper_commands` carries no `(algorithm_id, planner_digest, config_hash)` triple, so those
    stay None and `exclusion_reason` stays `"version_unjournaled"` — never guessed.
    """
    qp = replay.queue_position if queue_position is None else bool(queue_position)
    tape_gap_free = len(replay.feed.tape_gaps) == 0 and len(replay.feed.read_errors) == 0
    out: list[dict[str, Any]] = []
    for (boot_id, oid), rec in replay.orders.items():
        cmd = rec["live"]
        fills = fills_by_order.get((boot_id, oid), [])
        live = _live_totals(fills)
        po = rec["po"]
        agree, cause, r = _cause_for_order(live, po, rec["error"])
        limit_price = float(cmd["limit_price"]) if cmd.get("limit_price") is not None else None
        size_usdc = float(cmd["size_usdc"]) if cmd.get("size_usdc") is not None else None
        size_shares = round(size_usdc / limit_price, 8) if size_usdc is not None and limit_price and limit_price > 0 else None
        placed_ms = int(rec["t"] // 1_000_000)
        observed_at = datetime.fromtimestamp(rec["t"] / 1e9, timezone.utc).isoformat().replace("+00:00", "Z")
        cancel_ms = int(rec["cancel_ns"] // 1_000_000) if rec.get("cancel_ns") is not None else None
        out.append(
            {
                "order_id": oid,
                "account_hash": rec["account"],
                "boot": rec["boot"],
                "t_ns": rec["t"],
                "observed_at": observed_at,
                "condition_id": _cid(cmd.get("market_id")),
                "token_id": cmd.get("token_id") or "",
                "side": cmd.get("side"),
                "limit_price": limit_price,
                "size_shares": size_shares,
                "placed_ms": placed_ms,
                "cancel_ms": cancel_ms,
                "algorithm_id": None,
                "planner_digest": None,
                "config_hash": None,
                "tape_id": rec["boot"],
                "tape_gap_free": tape_gap_free,
                "live_filled_shares": live["qty"],
                "live_fill_count": len(fills),
                "live_fee_usdc": live["fee"],
                "live_markout_30s": None,
                **_queue_columns(
                    queue_position=qp,
                    po=po,
                    r=r,
                    key=(boot_id, oid),
                    queue_off_qty_by_order=queue_off_qty_by_order,
                ),
                "order_class": "take" if cmd.get("fill_or_kill") else "rest",
                "exclusion_reason": "version_unjournaled",
                "ended_by_boot": bool(rec.get("ended_by_boot")),
                "agree": agree,
                "cause": cause,
            }
        )
    out.sort(key=lambda item: (item["t_ns"], item["order_id"]))
    return out


def _tape_metadata(replay: Replay, commands_count: int, live_fills_count: int) -> dict[str, Any]:
    feed = replay.feed
    return {
        "roots": [
            {"boot": r.boot_id, "start_ns": r.start_ns, "end_ns": r.end_ns, "markers": len(r.markers)} for r in feed.roots
        ],
        "boot_changes": feed.boot_changes,
        "instrument_updates": feed.instrument_updates,
        "book_resets": feed.book_resets,
        "tape_gaps": feed.tape_gaps[:50],
        "tape_gap_count": len(feed.tape_gaps),
        "read_errors": feed.read_errors[:50],
        "read_error_count": len(feed.read_errors),
        "commands": commands_count,
        "live_fills": live_fills_count,
    }


def _write_records_jsonl(path: Path, records: list[dict[str, Any]]) -> None:
    lines = [json.dumps(item, separators=(",", ":"), default=str) for item in records]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + ("\n" if lines else ""))


def _validate_run_flags(
    *,
    records_out: Optional[Path],
    queue_position: Optional[bool],
    dual_bounds: bool,
) -> bool:
    if dual_bounds and records_out is None:
        raise ValueError("--dual-bounds requires --records-jsonl")
    if dual_bounds and queue_position is False:
        raise ValueError("--dual-bounds cannot be combined with --queue-position false")
    if dual_bounds:
        return True
    return pe.parse_queue_position(os.environ) if queue_position is None else bool(queue_position)


def run(
    roots: list[str],
    storage_options: Optional[dict[str, Any]] = None,
    records_out: Optional[Path] = None,
    *,
    queue_position: Optional[bool] = None,
    dual_bounds: bool = False,
    maker_rebate_enabled: Optional[bool] = None,
) -> dict[str, Any]:
    qp = _validate_run_flags(
        records_out=records_out, queue_position=queue_position, dual_bounds=dual_bounds
    )
    effective_qp = True if dual_bounds else qp
    replay = Replay(
        roots,
        storage_options,
        queue_position=effective_qp,
        maker_rebate_enabled=maker_rebate_enabled,
    )
    feed = replay.feed
    commands: list[dict[str, Any]] = []
    fills_by_order: dict[tuple[str, str], list[dict[str, Any]]] = collections.defaultdict(list)
    for root in feed.roots:
        for row in read_rows(root, TABLE_COMMANDS):
            row["_boot"] = root.boot_id
            row["_t"] = row["applied_ns"] or row["received_ns"]
            commands.append(row)
        for row in read_rows(root, TABLE_FILLS):
            fills_by_order[(root.boot_id, row["order_id"])].append(row)
    commands.sort(key=lambda r: (r["_t"], r["seq"]))
    replay.run(commands)
    queue_off_qty: Optional[dict[tuple[str, str], float]] = None
    queue_off_summary: Optional[dict[str, Any]] = None
    if dual_bounds:
        replay_off = Replay(
            roots,
            storage_options,
            queue_position=False,
            maker_rebate_enabled=maker_rebate_enabled,
        )
        replay_off.run(commands)
        queue_off_qty = _replay_qty_by_order(replay_off)
        off_report = score(replay_off, fills_by_order)
        queue_off_summary = {
            "orders": off_report["orders"],
            "agree": off_report["agree"],
            "replay_only_fills": off_report["replay_only_fills"],
            "filled_replay": sum(1 for v in queue_off_qty.values() if v > 0),
        }
    if records_out is not None:
        _write_records_jsonl(
            records_out,
            per_order_records(
                replay,
                fills_by_order,
                queue_position=effective_qp,
                queue_off_qty_by_order=queue_off_qty,
            ),
        )
    report = score(replay, fills_by_order)
    report["tape"] = _tape_metadata(replay, len(commands), sum(len(v) for v in fills_by_order.values()))
    report["queue_position"] = effective_qp
    report["dual_bounds"] = dual_bounds
    report["maker_rebate_enabled"] = maker_rebate_enabled if maker_rebate_enabled is not None else "auto"
    if queue_off_summary is not None:
        report["queue_off_summary"] = queue_off_summary
    return report


_ALLOWED_EXCLUSIONS = frozenset(
    {
        "no_tape",
        "tape_gap",
        "no_receipt_times",
        "cancel_unanchored",
        "open_at_end",
        "fill_incomplete",
        "version_unjournaled",
    }
)


def _opt_pos_float(val: Any, key: str) -> float:
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val) or val <= 0:
        raise ValueError(f"{key} must be a positive finite number")
    return float(val)


def _opt_str(val: Any, key: str) -> Optional[str]:
    if val is None:
        return None
    if not isinstance(val, str) or not val:
        raise ValueError(f"{key} must be a non-empty string or null")
    return val


def load_live_orders_jsonl(path: Path) -> list[dict[str, Any]]:
    """Read and validate JSONL emitted by `scripts/quant/export-live-orders-for-replay.ts`."""
    rows: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for lineno, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue
        obj = json.loads(line)
        if not isinstance(obj, dict):
            raise ValueError(f"live_orders line {lineno}: expected JSON object")
        oid = _opt_str(obj.get("order_id"), "order_id")
        if oid is None:
            raise ValueError(f"live_orders line {lineno}: order_id is required")
        if oid in seen_ids:
            raise ValueError(f"live_orders line {lineno}: duplicate order_id {oid!r}")
        seen_ids.add(oid)
        if _opt_str(obj.get("observed_at"), "observed_at") is None:
            raise ValueError(f"live_orders line {lineno}: observed_at is required")
        excl = _opt_str(obj.get("exclusion_reason"), "exclusion_reason")
        if excl is not None and excl not in _ALLOWED_EXCLUSIONS:
            raise ValueError(f"live_orders line {lineno}: invalid exclusion_reason {excl!r}")
        cond = _opt_str(obj.get("condition_id"), f"live_orders line {lineno}: condition_id")
        tok = _opt_str(obj.get("token_id"), f"live_orders line {lineno}: token_id")
        side = obj.get("side")
        raw_price = obj.get("limit_price")
        raw_shares = obj.get("size_shares")
        if excl is None:
            if cond is None:
                raise ValueError(f"live_orders line {lineno}: condition_id is required")
            if tok is None:
                raise ValueError(f"live_orders line {lineno}: token_id is required")
            if side not in ("BUY", "SELL"):
                raise ValueError(f"live_orders line {lineno}: side must be 'BUY' or 'SELL'")
            _opt_pos_float(raw_price, f"live_orders line {lineno}: limit_price")
            _opt_pos_float(raw_shares, f"live_orders line {lineno}: size_shares")
        else:
            if side is not None and side not in ("BUY", "SELL"):
                raise ValueError(f"live_orders line {lineno}: side must be 'BUY', 'SELL', or null")
            if raw_price is not None:
                _opt_pos_float(raw_price, f"live_orders line {lineno}: limit_price")
            if raw_shares is not None:
                _opt_pos_float(raw_shares, f"live_orders line {lineno}: size_shares")
        rows.append(obj)
    return rows


def _boot_for_ts(roots: list[Any], ts_ns: int) -> Optional[str]:
    for root in roots:
        if root.start_ns <= ts_ns <= root.end_ns:
            return root.boot_id
    return None


_PROFILE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
_MIN_OFFSET_MS = -5000
_MAX_OFFSET_MS = 5000
_MAX_PROFILES = 6
DEFAULT_LATENCY_PROFILES: tuple[dict[str, Any], ...] = (
    {"name": "raw_ledger", "place_offset_ms": 0, "cancel_offset_ms": 0},
    {"name": "paper_zero_latency", "place_offset_ms": 0, "cancel_offset_ms": -70},
    {"name": "live_clob_rtt", "place_offset_ms": 410, "cancel_offset_ms": -35},
)


def _validate_offset_ms(val: Any, key: str) -> int:
    if isinstance(val, bool) or not isinstance(val, int) or val < _MIN_OFFSET_MS or val > _MAX_OFFSET_MS:
        raise ValueError(f"{key} must be an integer in [{_MIN_OFFSET_MS}, {_MAX_OFFSET_MS}]")
    return val


def parse_latency_profiles(
    profiles_json: str = "",
    place_offset_ms: Optional[int] = None,
    cancel_offset_ms: Optional[int] = None,
) -> list[dict[str, Any]]:
    """Parse causal latency profiles for --live-orders-jsonl."""
    has_json = bool(profiles_json and profiles_json.strip())
    has_single = place_offset_ms is not None or cancel_offset_ms is not None
    if has_json and has_single:
        raise ValueError("--latency-profiles-json cannot be combined with --place-offset-ms or --cancel-offset-ms")
    if has_json:
        raw = json.loads(profiles_json)
        if not isinstance(raw, list) or not (1 <= len(raw) <= _MAX_PROFILES):
            raise ValueError(f"--latency-profiles-json must be a JSON array of 1..{_MAX_PROFILES} profiles")
        seen: set[str] = set()
        out: list[dict[str, Any]] = []
        for idx, item in enumerate(raw):
            if not isinstance(item, dict):
                raise ValueError(f"latency profile {idx} must be an object")
            name = item.get("name")
            if not isinstance(name, str) or not _PROFILE_NAME_RE.fullmatch(name):
                raise ValueError(f"latency profile {idx} name must match {_PROFILE_NAME_RE.pattern}")
            if name in seen:
                raise ValueError(f"duplicate latency profile name {name!r}")
            seen.add(name)
            p_off = _validate_offset_ms(item.get("place_offset_ms"), f"latency profile {name!r}.place_offset_ms")
            c_off = _validate_offset_ms(item.get("cancel_offset_ms"), f"latency profile {name!r}.cancel_offset_ms")
            out.append({"name": name, "place_offset_ms": p_off, "cancel_offset_ms": c_off})
        return out
    if has_single:
        p_off = _validate_offset_ms(0 if place_offset_ms is None else place_offset_ms, "--place-offset-ms")
        c_off = _validate_offset_ms(0 if cancel_offset_ms is None else cancel_offset_ms, "--cancel-offset-ms")
        return [{"name": "custom", "place_offset_ms": p_off, "cancel_offset_ms": c_off}]
    return [dict(p) for p in DEFAULT_LATENCY_PROFILES]


def _build_live_commands(
    live_rows: list[dict[str, Any]],
    roots: list[Any],
    replay_balance_usdc: float,
    *,
    place_offset_ms: int = 0,
    cancel_offset_ms: int = 0,
) -> tuple[list[dict[str, Any]], dict[str, tuple[str, str]], dict[str, str], dict[tuple[str, str], list[dict[str, Any]]], int]:
    """Build synthetic Replay commands for non-excluded live orders with causal latency offsets."""
    if (
        isinstance(replay_balance_usdc, bool)
        or not isinstance(replay_balance_usdc, (int, float))
        or not math.isfinite(replay_balance_usdc)
        or replay_balance_usdc <= 0
    ):
        raise ValueError("replay_balance_usdc must be a positive finite number")
    _validate_offset_ms(place_offset_ms, "place_offset_ms")
    _validate_offset_ms(cancel_offset_ms, "cancel_offset_ms")
    root_by_boot = {r.boot_id: r for r in roots}
    commands: list[dict[str, Any]] = []
    boot_key_by_oid: dict[str, tuple[str, str]] = {}
    fallback_exclusion: dict[str, str] = {}
    fills_by_order: dict[tuple[str, str], list[dict[str, Any]]] = collections.defaultdict(list)
    clamped_cancels = 0
    seq = 0
    acct = pe.account_key("live-replay")
    for row in live_rows:
        oid = row["order_id"]
        alg = _opt_str(row.get("algorithm_id"), "algorithm_id")
        pdg = _opt_str(row.get("planner_digest"), "planner_digest")
        cfg = _opt_str(row.get("config_hash"), "config_hash")
        excl = _opt_str(row.get("exclusion_reason"), "exclusion_reason")
        if alg is None or pdg is None or cfg is None:
            fallback_exclusion[oid] = "version_unjournaled"
            continue
        if excl is not None:
            fallback_exclusion[oid] = excl
            continue
        placed_ms = row.get("placed_ms")
        if isinstance(placed_ms, bool) or not isinstance(placed_ms, int):
            fallback_exclusion[oid] = "no_receipt_times"
            continue
        t_ns = (placed_ms + place_offset_ms) * 1_000_000
        boot = _boot_for_ts(roots, t_ns)
        if boot is None:
            fallback_exclusion[oid] = "no_tape"
            continue
        cancel_ms = row.get("cancel_ms")
        c_ns: Optional[int] = None
        was_clamped = False
        if isinstance(cancel_ms, int) and not isinstance(cancel_ms, bool):
            raw_c_ns = (cancel_ms + cancel_offset_ms) * 1_000_000
            if raw_c_ns < t_ns:
                c_ns = t_ns
                was_clamped = True
            else:
                c_ns = raw_c_ns
            root_obj = root_by_boot.get(boot)
            if root_obj is not None and c_ns > root_obj.end_ns:
                fallback_exclusion[oid] = "no_tape"
                continue
        if was_clamped:
            clamped_cancels += 1
        order_class = _opt_str(row.get("order_class"), "order_class") or "rest"
        is_take = order_class == "take"
        price = float(row["limit_price"])
        shares = float(row["size_shares"])
        cond = row["condition_id"]
        token = row["token_id"]
        seq += 1
        commands.append(
            {
                "seq": seq,
                "_boot": boot,
                "_t": t_ns,
                "received_ns": t_ns,
                "applied_ns": t_ns,
                "command": "place_taker_fok" if is_take else "place_maker",
                "account_hash": acct,
                "client_order_id": str(row.get("client_order_id") or oid),
                "order_id": oid,
                "market_id": f"prediction-market:polymarket:{cond}",
                "token_id": token,
                "outcome": "",
                "side": row["side"],
                "size_usdc": round(shares * price, 8),
                "limit_price": price,
                "post_only": not is_take,
                "fill_or_kill": is_take,
                "result": "accepted",
                "http_status": 200,
                "code": None,
                "request": json.dumps({"starting_balance_usdc": replay_balance_usdc}),
                "receipt": None,
            }
        )
        boot_key_by_oid[oid] = (boot, oid)
        raw_fills = row.get("live_fills")
        if isinstance(raw_fills, list) and len(raw_fills) > 0:
            for fill in raw_fills:
                if not isinstance(fill, dict):
                    continue
                fq = fill.get("qty")
                if isinstance(fq, bool) or not isinstance(fq, (int, float)) or not math.isfinite(fq) or fq <= 0:
                    continue
                fp = fill.get("price")
                last_px = float(fp) if (isinstance(fp, (int, float)) and not isinstance(fp, bool) and math.isfinite(fp) and fp > 0) else None
                ff = fill.get("fee_usdc")
                commission = float(ff) if (isinstance(ff, (int, float)) and not isinstance(ff, bool) and math.isfinite(ff)) else None
                ft_ms = fill.get("ts_ms")
                ts_ns = int(ft_ms) * 1_000_000 if (isinstance(ft_ms, int) and not isinstance(ft_ms, bool)) else None
                fills_by_order[(boot, oid)].append(
                    {
                        "ts_ns": ts_ns,
                        "last_qty": float(fq),
                        "last_px": last_px,
                        "commission": commission,
                    }
                )
        else:
            live_qty = row.get("live_filled_shares")
            if isinstance(live_qty, (int, float)) and not isinstance(live_qty, bool) and math.isfinite(live_qty) and live_qty > 0:
                avg_px_raw = row.get("live_avg_price")
                last_px = float(avg_px_raw) if (isinstance(avg_px_raw, (int, float)) and not isinstance(avg_px_raw, bool) and math.isfinite(avg_px_raw) and avg_px_raw > 0) else None
                fee_raw = row.get("live_fee_usdc")
                commission = float(fee_raw) if (isinstance(fee_raw, (int, float)) and not isinstance(fee_raw, bool) and math.isfinite(fee_raw)) else None
                fill_ts_ms = row.get("live_fill_ts_ms")
                ts_ns = int(fill_ts_ms) * 1_000_000 if (isinstance(fill_ts_ms, int) and not isinstance(fill_ts_ms, bool)) else None
                fills_by_order[(boot, oid)].append(
                    {
                        "ts_ns": ts_ns,
                        "last_qty": float(live_qty),
                        "last_px": last_px,
                        "commission": commission,
                    }
                )
        if c_ns is not None:
            seq += 1
            commands.append(
                {
                    "seq": seq,
                    "_boot": boot,
                    "_t": c_ns,
                    "received_ns": c_ns,
                    "applied_ns": c_ns,
                    "command": "cancel",
                    "account_hash": acct,
                    "client_order_id": str(row.get("client_order_id") or oid),
                    "order_id": oid,
                    "market_id": f"prediction-market:polymarket:{cond}",
                    "token_id": token,
                    "outcome": "",
                    "side": row["side"],
                    "size_usdc": 0.0,
                    "limit_price": price,
                    "post_only": False,
                    "fill_or_kill": False,
                    "result": "canceled",
                    "http_status": 204,
                    "code": None,
                    "request": "{}",
                    "receipt": None,
                }
            )
    commands.sort(key=lambda r: (r["_t"], r["seq"]))
    return commands, boot_key_by_oid, fallback_exclusion, fills_by_order, clamped_cancels


def compute_live_calibration_metrics(
    live_rows: list[dict[str, Any]],
    replay: Replay,
    boot_key_by_oid: dict[str, tuple[str, str]],
    fallback_exclusion: dict[str, str],
    fills_by_order: dict[tuple[str, str], list[dict[str, Any]]],
    *,
    clamped_cancels: int = 0,
) -> dict[str, Any]:
    """Pure calibration scorecard comparing live fills against one NautilusTrader replay cell."""
    total_orders = len(live_rows)
    exclusions: collections.Counter[str] = collections.Counter()
    scored_orders = 0
    live_filled_orders = 0
    live_filled_shares = 0.0
    replay_filled_orders = 0
    replay_filled_shares = 0.0
    abs_err_sum = 0.0
    tp_orders = 0
    fn_orders = 0
    fp_orders = 0

    cond_live: dict[str, dict[str, list[Any]]] = collections.defaultdict(dict)
    cond_replay: dict[str, dict[str, list[Any]]] = collections.defaultdict(dict)

    def _accum(bucket: dict[str, dict[str, list[Any]]], cond: str, tok: str, shares: float, notional: float, ts_ns: int) -> None:
        entry = bucket[cond].get(tok)
        if entry is None:
            bucket[cond][tok] = [shares, notional, ts_ns]
        else:
            entry[0] += shares
            entry[1] += notional
            if ts_ns < entry[2]:
                entry[2] = ts_ns

    for row in live_rows:
        oid = row["order_id"]
        alg = _opt_str(row.get("algorithm_id"), "algorithm_id")
        pdg = _opt_str(row.get("planner_digest"), "planner_digest")
        cfg = _opt_str(row.get("config_hash"), "config_hash")
        key = boot_key_by_oid.get(oid)
        rec = replay.orders.get(key) if key is not None else None
        excl = fallback_exclusion.get(oid)
        po = rec["po"] if rec is not None else None
        error = rec["error"] if rec is not None else None
        if excl is None and key is not None and rec is None:
            excl = "no_tape"
        elif (
            excl is None
            and rec is not None
            and po is None
            and (
                error == "token_not_on_tape"
                or (error is not None and error.startswith("paper_book_unavailable"))
            )
        ):
            excl = "no_tape"
        if excl is None and (alg is None or pdg is None or cfg is None):
            excl = "version_unjournaled"
        if excl is not None:
            exclusions[excl] += 1
            continue
        if key is None or rec is None or po is None:
            exclusions["no_tape"] += 1
            continue

        scored_orders += 1
        fills = fills_by_order.get(key, [])
        live_tot = _live_totals(fills)
        live_qty = float(live_tot["qty"] or 0.0)
        rep_tot = _replay_totals(po)
        rep_qty = float(rep_tot["qty"])
        live_filled_shares += live_qty
        replay_filled_shares += rep_qty
        abs_err_sum += abs(rep_qty - live_qty)

        is_live = live_qty > 0
        is_rep = rep_qty > 0
        if is_live:
            live_filled_orders += 1
        if is_rep:
            replay_filled_orders += 1
        if is_live and is_rep:
            tp_orders += 1
        elif is_live:
            fn_orders += 1
        elif is_rep:
            fp_orders += 1

        cond = row.get("condition_id")
        tok = row.get("token_id")
        if isinstance(cond, str) and cond and isinstance(tok, str) and tok:
            if is_live and live_tot["avg_px"] is not None:
                valid_ts = [f["ts_ns"] for f in fills if isinstance(f.get("ts_ns"), int)]
                earliest_live = min(valid_ts) if valid_ts else int(rec["t"])
                _accum(cond_live, cond, tok, live_qty, live_qty * float(live_tot["avg_px"]), earliest_live)
            if is_rep:
                earliest_rep = min(po.fill_ts) if getattr(po, "fill_ts", None) else int(rec["t"])
                _accum(cond_replay, cond, tok, rep_qty, float(po.filled_notional), int(earliest_rep))

    open_biases_cents: list[float] = []
    hedge_biases_cents: list[float] = []
    all_biases_cents: list[float] = []
    live_pair_costs: list[float] = []
    replay_pair_costs: list[float] = []

    for cond, live_toks in cond_live.items():
        rep_toks = cond_replay.get(cond)
        if not rep_toks:
            continue
        opening_tok = min(live_toks.items(), key=lambda kv: (kv[1][2], kv[0]))[0]
        for tok, (l_sh, l_not, _l_ts) in live_toks.items():
            rep_entry = rep_toks.get(tok)
            if rep_entry is None or l_sh <= 0 or rep_entry[0] <= 0:
                continue
            r_sh, r_not, _r_ts = rep_entry
            # Per-(condition, token) diff before averaging avoids Simpson's paradox across unequal shares.
            diff_cents = ((r_not / r_sh) - (l_not / l_sh)) * 100.0
            all_biases_cents.append(diff_cents)
            if tok == opening_tok:
                open_biases_cents.append(diff_cents)
            else:
                hedge_biases_cents.append(diff_cents)
        common_toks = [
            tok for tok in live_toks if tok in rep_toks and live_toks[tok][0] > 0 and rep_toks[tok][0] > 0
        ]
        if len(common_toks) >= 2:
            pair_toks = sorted(common_toks, key=lambda t: -live_toks[t][0])[:2]
            l_pc = sum(live_toks[t][1] / live_toks[t][0] for t in pair_toks) * 100.0
            r_pc = sum(rep_toks[t][1] / rep_toks[t][0] for t in pair_toks) * 100.0
            live_pair_costs.append(l_pc)
            replay_pair_costs.append(r_pc)

    def _mean_or_none(vals: list[float]) -> Optional[float]:
        return round(sum(vals) / len(vals), 4) if vals else None

    paired_both = len(live_pair_costs)
    live_pc_mean = round(sum(live_pair_costs) / paired_both, 4) if paired_both > 0 else None
    rep_pc_mean = round(sum(replay_pair_costs) / paired_both, 4) if paired_both > 0 else None
    pc_bias = round(rep_pc_mean - live_pc_mean, 4) if (live_pc_mean is not None and rep_pc_mean is not None) else None

    return {
        "total_orders": total_orders,
        "scored_orders": scored_orders,
        "coverage": round(scored_orders / total_orders, 6) if total_orders > 0 else 0.0,
        "exclusion_breakdown": dict(sorted(exclusions.items())),
        "clamped_cancels": clamped_cancels,
        "live_filled_orders": live_filled_orders,
        "live_filled_shares": round(live_filled_shares, 8),
        "replay_filled_orders": replay_filled_orders,
        "replay_filled_shares": round(replay_filled_shares, 8),
        "fill_capture_ratio_shares": round(replay_filled_shares / live_filled_shares, 6) if live_filled_shares > 0 else None,
        "fill_capture_ratio_orders": round(replay_filled_orders / live_filled_orders, 6) if live_filled_orders > 0 else None,
        "fill_error": round(abs_err_sum / live_filled_shares, 6) if live_filled_shares > 0 else None,
        "tp_orders": tp_orders,
        "fn_orders": fn_orders,
        "fp_orders": fp_orders,
        "precision": round(tp_orders / (tp_orders + fp_orders), 6) if (tp_orders + fp_orders) > 0 else None,
        "recall": round(tp_orders / (tp_orders + fn_orders), 6) if (tp_orders + fn_orders) > 0 else None,
        "opening_leg_price_bias_cents": _mean_or_none(open_biases_cents),
        "hedge_leg_price_bias_cents": _mean_or_none(hedge_biases_cents),
        "overall_price_bias_cents": _mean_or_none(all_biases_cents),
        "paired_conditions_both": paired_both,
        "live_pair_cost_cents": live_pc_mean,
        "replay_pair_cost_cents": rep_pc_mean,
        "pair_cost_bias_cents": pc_bias,
    }


def per_order_records_for_live(
    live_rows: list[dict[str, Any]],
    replay: Replay,
    boot_key_by_oid: dict[str, tuple[str, str]],
    fallback_exclusion: dict[str, str],
    fills_by_order: dict[tuple[str, str], list[dict[str, Any]]],
    *,
    queue_position: bool,
    queue_off_qty_by_order: Optional[dict[tuple[str, str], float]] = None,
) -> list[dict[str, Any]]:
    """Preserve every live order row, its version triple, and explicit exclusions."""
    tape_gap_free = len(replay.feed.tape_gaps) == 0 and len(replay.feed.read_errors) == 0
    out: list[dict[str, Any]] = []
    for row in live_rows:
        oid = row["order_id"]
        alg = _opt_str(row.get("algorithm_id"), "algorithm_id")
        pdg = _opt_str(row.get("planner_digest"), "planner_digest")
        cfg = _opt_str(row.get("config_hash"), "config_hash")
        key = boot_key_by_oid.get(oid)
        rec = replay.orders.get(key) if key is not None else None
        excl = fallback_exclusion.get(oid)
        po = rec["po"] if rec is not None else None
        error = rec["error"] if rec is not None else None
        agree = False
        cause: Optional[str] = None
        r: Optional[dict[str, float]] = None
        if excl is None and key is not None and rec is None:
            # Skipped in Replay.run because token had no raw_book yet on tape.
            excl = "no_tape"
        elif (
            excl is None
            and rec is not None
            and po is None
            and (
                error == "token_not_on_tape"
                or (error is not None and error.startswith("paper_book_unavailable"))
            )
        ):
            excl = "no_tape"
        elif excl is None and rec is not None:
            live_tot = _live_totals(fills_by_order.get(key, []))
            agree, cause, r = _cause_for_order(live_tot, po, error)
        if excl is None and (alg is None or pdg is None or cfg is None):
            excl = "version_unjournaled"
        t_ns = rec["t"] if rec is not None else (int(row["placed_ms"]) * 1_000_000 if isinstance(row.get("placed_ms"), int) else 0)
        qcols = (
            _queue_columns(
                queue_position=queue_position,
                po=po,
                r=r,
                key=key,
                queue_off_qty_by_order=queue_off_qty_by_order,
            )
            if (excl is None and key is not None and rec is not None)
            else {
                "twin_filled_shares_queue_on": None,
                "twin_filled_shares_queue_off": None,
                "twin_fill_count_queue_on": None,
                "twin_fee_queue_on": None,
                "twin_markout_30s_queue_on": None,
            }
        )
        out.append(
            {
                "order_id": oid,
                "boot": key[0] if key is not None else None,
                "t_ns": t_ns,
                "observed_at": row["observed_at"],
                "condition_id": row.get("condition_id"),
                "token_id": row.get("token_id"),
                "side": row.get("side"),
                "limit_price": float(row["limit_price"]) if row.get("limit_price") is not None else None,
                "size_shares": float(row["size_shares"]) if row.get("size_shares") is not None else None,
                "placed_ms": row.get("placed_ms"),
                "cancel_ms": row.get("cancel_ms"),
                "algorithm_id": alg,
                "planner_digest": pdg,
                "config_hash": cfg,
                "tape_id": key[0] if key is not None else row.get("tape_id"),
                "tape_gap_free": bool(row.get("tape_gap_free", True)) and tape_gap_free,
                "live_filled_shares": row.get("live_filled_shares"),
                "live_fill_count": row.get("live_fill_count"),
                "live_fee_usdc": row.get("live_fee_usdc"),
                "live_markout_30s": row.get("live_markout_30s"),
                **qcols,
                "order_class": _opt_str(row.get("order_class"), "order_class") or "rest",
                "exclusion_reason": excl,
                "ended_by_boot": bool(rec.get("ended_by_boot")) if rec is not None else False,
                "agree": agree,
                "cause": cause,
            }
        )
    out.sort(key=lambda item: (item["t_ns"], item["order_id"]))
    return out


def run_live_orders(
    roots: list[str],
    live_orders_path: Path,
    replay_balance_usdc: float,
    storage_options: Optional[dict[str, Any]] = None,
    records_out: Optional[Path] = None,
    *,
    queue_position: Optional[bool] = None,
    dual_bounds: bool = False,
    latency_profiles: Optional[list[dict[str, Any]]] = None,
    maker_rebate_enabled: bool = False,
) -> dict[str, Any]:
    """Replay exported live orders against R2 catalog roots across queue_position x latency profiles."""
    qp = _validate_run_flags(
        records_out=records_out, queue_position=queue_position, dual_bounds=dual_bounds
    )
    effective_qp = True if dual_bounds else qp
    profiles = (
        list(latency_profiles)
        if latency_profiles
        else [dict(p) for p in DEFAULT_LATENCY_PROFILES]
    )
    # Pick record-emission profile: prefer (0, 0), else first profile.
    primary_idx = next(
        (i for i, p in enumerate(profiles) if p["place_offset_ms"] == 0 and p["cancel_offset_ms"] == 0),
        0,
    )
    qp_list = [True, False] if dual_bounds else [effective_qp]
    live_rows = load_live_orders_jsonl(live_orders_path)

    matrix: list[dict[str, Any]] = []
    primary_replay: Optional[Replay] = None
    primary_commands: list[dict[str, Any]] = []
    primary_boot_key: dict[str, tuple[str, str]] = {}
    primary_excl: dict[str, str] = {}
    primary_fills: dict[tuple[str, str], list[dict[str, Any]]] = {}
    primary_off_qty: Optional[dict[tuple[str, str], float]] = None
    queue_off_summary: Optional[dict[str, Any]] = None

    for idx, prof in enumerate(profiles):
        p_name = prof["name"]
        p_off = prof["place_offset_ms"]
        c_off = prof["cancel_offset_ms"]
        for cur_qp in qp_list:
            cur_replay = Replay(
                roots,
                storage_options,
                queue_position=cur_qp,
                maker_rebate_enabled=bool(maker_rebate_enabled),
            )
            cmds, bkey, fexcl, fills, clamped = _build_live_commands(
                live_rows,
                cur_replay.feed.roots,
                replay_balance_usdc,
                place_offset_ms=p_off,
                cancel_offset_ms=c_off,
            )
            cur_replay.run(cmds)
            cell = compute_live_calibration_metrics(
                live_rows, cur_replay, bkey, fexcl, fills, clamped_cancels=clamped
            )
            matrix.append(
                {
                    "profile": p_name,
                    "place_offset_ms": p_off,
                    "cancel_offset_ms": c_off,
                    "queue_position": cur_qp,
                    **cell,
                }
            )
            if idx == primary_idx and cur_qp == effective_qp:
                primary_replay = cur_replay
                primary_commands = cmds
                primary_boot_key = bkey
                primary_excl = fexcl
                primary_fills = fills
            if dual_bounds and idx == primary_idx and cur_qp is False:
                primary_off_qty = _replay_qty_by_order(cur_replay)
                off_report = score(cur_replay, fills)
                queue_off_summary = {
                    "orders": off_report["orders"],
                    "agree": off_report["agree"],
                    "replay_only_fills": off_report["replay_only_fills"],
                    "filled_replay": sum(1 for v in primary_off_qty.values() if v > 0),
                }

    assert primary_replay is not None
    if records_out is not None:
        _write_records_jsonl(
            records_out,
            per_order_records_for_live(
                live_rows,
                primary_replay,
                primary_boot_key,
                primary_excl,
                primary_fills,
                queue_position=effective_qp,
                queue_off_qty_by_order=primary_off_qty,
            ),
        )
    report = score(primary_replay, primary_fills)
    report["maker_rebate_enabled"] = bool(maker_rebate_enabled)
    report["tape"] = _tape_metadata(
        primary_replay,
        len(primary_commands),
        sum(len(v) for v in primary_fills.values()),
    )
    report["queue_position"] = effective_qp
    report["dual_bounds"] = dual_bounds
    report["mode"] = "live_orders"
    report["live_orders_total"] = len(live_rows)
    report["matrix"] = matrix
    if queue_off_summary is not None:
        report["queue_off_summary"] = queue_off_summary
    return report


def markdown(report: dict[str, Any]) -> str:
    t = report["tape"]
    out = [
        "### Hosted paper replay",
        "",
        f"Roots: {len(t['roots'])} ({', '.join(r['boot'] for r in t['roots'])}); boot changes {len(t['boot_changes'])}; "
        f"instrument updates {t['instrument_updates']}; book resets {t['book_resets']}; tape gaps {t['tape_gap_count']}; "
        f"read errors {t['read_error_count']}.",
        "",
        "| orders | agree | filled live | filled live agree | replay-only fills | refused live | refused agree | refused not scorable | ended by boot |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        f"| {report['orders']} | {report['agree']} | {report['filled_live']} | {report['filled_live_agree']} | "
        f"{report['replay_only_fills']} | {report['refused_live']} | {report['refused_agree']} | {report['refused_not_scorable']} | {report['ended_by_boot_change']} |",
        "",
    ]
    if report["disagree_causes"]:
        out.append("Disagreements by cause: " + ", ".join(f"{k} {v}" for k, v in sorted(report["disagree_causes"].items())) + ".")
        out.append("")
    if report.get("live_fills_missing_ts"):
        out.append(f"Live fills missing timestamp (excluded from hourly counts): {report['live_fills_missing_ts']}.")
        out.append("")
    if report["fills_per_account_hour"]:
        out += ["Fills per account per recorded hour (live / replay):", "", "| account | hour | live fills | replay fills |", "| --- | --- | --- | --- |"]
        for a, hs in report["fills_per_account_hour"].items():
            for h, c in hs.items():
                out.append(f"| {a} | {h} | {c['live_fills']} | {c['replay_fills']} |")
        out.append("")
    if report["faults"]:
        out += ["Faults:", "", "| account | boot | cause | orders refused after |", "| --- | --- | --- | --- |"]
        out += [
            f"| {f['account']} | {f['boot']} | {str(f['cause']).replace('|', '/')} | {f['orders_refused_after']} |"
            for f in report["faults"]
        ]
        out.append("")
    else:
        out += ["Faults: none.", ""]
    if report["skipped"] or report["cancels"]:
        out.append(f"Skipped commands: {report['skipped']}. Cancels vs live: {report['cancels']}.")
        out.append("")
    return "\n".join(out)


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("roots", nargs="+", help="tape roots or parents of roots (path, file:// or s3://)")
    ap.add_argument("--json", dest="json_out", default="replay-report.json")
    ap.add_argument("--md", dest="md_out", default="replay-summary.md")
    ap.add_argument("--records-jsonl", dest="records_out", default="", help="optional opt-in per-order JSONL for poly_twin_replay_orders ingestion")
    ap.add_argument("--queue-position", choices=("true", "false"), default=None, help="override PAPER_QUEUE_POSITION env (true|false)")
    ap.add_argument("--maker-rebate-enabled", choices=("true", "false"), default=None, help="override maker rebate mode (recorded tapes default to per-boot boot_start auto-detect with legacy fallback true; --live-orders-jsonl defaults to false)")
    ap.add_argument("--dual-bounds", action="store_true", help="run both queue_position=True and False (requires --records-jsonl)")
    ap.add_argument("--live-orders-jsonl", default="", help="optional live-order JSONL from scripts/quant/export-live-orders-for-replay.ts")
    ap.add_argument("--replay-balance-usdc", type=float, default=None, help="starting USDC balance for --live-orders-jsonl replay")
    ap.add_argument("--latency-profiles-json", default="", help="JSON array of 1..6 causal latency profiles ({name, place_offset_ms, cancel_offset_ms})")
    ap.add_argument("--place-offset-ms", type=int, default=None, help="single causal place offset in ms ([-5000, 5000])")
    ap.add_argument("--cancel-offset-ms", type=int, default=None, help="single causal cancel offset in ms ([-5000, 5000])")
    ap.add_argument("--storage-options-env", default="", help="env var holding fsspec storage options as JSON")
    args = ap.parse_args(argv)
    if args.dual_bounds and not args.records_out:
        print("--dual-bounds requires --records-jsonl", file=sys.stderr)
        return 2
    if args.dual_bounds and args.queue_position == "false":
        print("--dual-bounds cannot be combined with --queue-position false", file=sys.stderr)
        return 2
    if args.live_orders_jsonl and (args.replay_balance_usdc is None or not math.isfinite(args.replay_balance_usdc) or args.replay_balance_usdc <= 0):
        print("--live-orders-jsonl requires a positive finite --replay-balance-usdc", file=sys.stderr)
        return 2
    if args.replay_balance_usdc is not None and not args.live_orders_jsonl:
        print("--replay-balance-usdc is only valid with --live-orders-jsonl", file=sys.stderr)
        return 2
    has_latency_flags = bool(args.latency_profiles_json) or args.place_offset_ms is not None or args.cancel_offset_ms is not None
    if has_latency_flags and not args.live_orders_jsonl:
        print("latency flags are only valid with --live-orders-jsonl", file=sys.stderr)
        return 2
    latency_profiles: Optional[list[dict[str, Any]]] = None
    if args.live_orders_jsonl:
        try:
            latency_profiles = parse_latency_profiles(
                args.latency_profiles_json, args.place_offset_ms, args.cancel_offset_ms
            )
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
    try:
        env_qp = pe.parse_queue_position(os.environ) if args.queue_position is None else (args.queue_position == "true")
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    qp = True if args.dual_bounds else env_qp
    logging.getLogger("poly-paper-sidecar").setLevel(logging.ERROR)  # engine fill and gap logs are noise here
    opts = json.loads(os.environ[args.storage_options_env]) if args.storage_options_env else {}
    roots: list[str] = []
    for r in args.roots:
        roots += discover_roots(r, opts)
    if not roots:
        print("no tape roots found", file=sys.stderr)
        return 2
    records_out = Path(args.records_out) if args.records_out else None
    rebate_override: Optional[bool] = (
        None if args.maker_rebate_enabled is None else (args.maker_rebate_enabled == "true")
    )
    try:
        if args.live_orders_jsonl:
            report = run_live_orders(
                roots,
                Path(args.live_orders_jsonl),
                float(args.replay_balance_usdc),
                opts,
                records_out=records_out,
                queue_position=qp,
                dual_bounds=args.dual_bounds,
                latency_profiles=latency_profiles,
                maker_rebate_enabled=False if rebate_override is None else rebate_override,
            )
        else:
            report = run(
                roots,
                opts,
                records_out=records_out,
                queue_position=qp,
                dual_bounds=args.dual_bounds,
                maker_rebate_enabled=rebate_override,
            )
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    Path(args.json_out).write_text(json.dumps(report, indent=1, default=str))
    md = markdown(report)
    Path(args.md_out).write_text(md)
    print(md)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
