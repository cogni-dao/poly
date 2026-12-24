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


class Replay:
    def __init__(self, roots: list[str], storage_options: Optional[dict[str, Any]] = None) -> None:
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

    def _new_venue(self) -> None:
        self.venue = pe.Venue(self.feed, None, boot_id=f"replay-{self.feed.active_boot}"[:24], queue_position=True)  # type: ignore[arg-type]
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


def _live_totals(fills: list[dict[str, Any]]) -> dict[str, float]:
    qty = sum(f["last_qty"] for f in fills)
    notional = sum(f["last_qty"] * f["last_px"] for f in fills)
    return {
        "qty": qty,
        "avg_px": notional / qty if qty else 0.0,
        "fee": sum(max(f["commission"], 0.0) for f in fills),
        "rebate": sum(max(-f["commission"], 0.0) for f in fills),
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
        if po is None:
            row["cause"] = f"replay_refused:{rec['error']}"
            if rec["error"] and rec["error"].startswith("account_faulted"):
                row["cause"] = "account_faulted"
        else:
            r = _replay_totals(po)
            row["replay"] = r
            if not _close(live["qty"], r["qty"]):
                row["cause"] = "qty_mismatch"
            elif live["qty"] > 0 and not _close(live["avg_px"], r["avg_px"]):
                row["cause"] = "price_mismatch"
            elif live["qty"] > 0 and not _close(live["fee"], r["fee"]):
                row["cause"] = "fee_mismatch"
            elif live["qty"] > 0 and not _close(live["rebate"], r["rebate"]):
                row["cause"] = "rebate_mismatch"
            else:
                row["agree"] = True
        if row["cause"]:
            causes[row["cause"].split(":")[0] if row["cause"].startswith("replay_refused") else row["cause"]] += 1
        rows.append(row)
    rows.sort(key=lambda r: (r["t_ns"], r["order_id"]))

    live_filled = [r for r in rows if r["live"]["qty"] > 0]
    replay_only = [r for r in rows if r["live"]["qty"] == 0 and r["replay"] and r["replay"]["qty"] > 0]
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
    for (boot_id, oid), fills in fills_by_order.items():
        rec = replay.orders.get((boot_id, oid))
        if rec is None:
            continue  # an order the replay did not run: not part of the comparison
        label = rec["account"][:8]
        for f in fills:
            h = hours[label][_hour(f["ts_ns"])]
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
        "faults": fault_rows,
        "disagreements": [r for r in rows if not r["agree"]][:200],
        "replay_only": replay_only[:200],
        "cancels": dict(replay.cancels),
        "skipped": dict(replay.skipped),
    }


def per_order_records(replay: Replay, fills_by_order: dict[tuple[str, str], list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """Emit one privacy-scoped JSONL record per accepted order for `ingest-twin-replay.ts`
    (opt-in `--records-jsonl`; never written to the public `poly-backtest.yml` artifact).

    `paper_commands` carries no `(algorithm_id, planner_digest, config_hash)` triple, so those
    stay None and `exclusion_reason` stays `"version_unjournaled"` — never guessed.
    """
    tape_gap_free = len(replay.feed.tape_gaps) == 0 and len(replay.feed.read_errors) == 0
    out: list[dict[str, Any]] = []
    for (boot_id, oid), rec in replay.orders.items():
        cmd = rec["live"]
        fills = fills_by_order.get((boot_id, oid), [])
        live = _live_totals(fills)
        po = rec["po"]
        r = _replay_totals(po) if po is not None else None
        limit_price = float(cmd["limit_price"]) if cmd.get("limit_price") is not None else None
        size_usdc = float(cmd["size_usdc"]) if cmd.get("size_usdc") is not None else None
        size_shares = round(size_usdc / limit_price, 8) if size_usdc is not None and limit_price and limit_price > 0 else None
        placed_ms = int(rec["t"] // 1_000_000)
        observed_at = datetime.fromtimestamp(rec["t"] / 1e9, timezone.utc).isoformat().replace("+00:00", "Z")
        cancel_ms = int(rec["cancel_ns"] // 1_000_000) if rec.get("cancel_ns") is not None else None
        cause: Optional[str] = None
        agree = False
        if po is None:
            cause = "account_faulted" if (rec["error"] or "").startswith("account_faulted") else f"replay_refused:{rec['error']}"
        elif r is not None:
            if not _close(live["qty"], r["qty"]):
                cause = "qty_mismatch"
            elif live["qty"] > 0 and not _close(live["avg_px"], r["avg_px"]):
                cause = "price_mismatch"
            elif live["qty"] > 0 and not _close(live["fee"], r["fee"]):
                cause = "fee_mismatch"
            elif live["qty"] > 0 and not _close(live["rebate"], r["rebate"]):
                cause = "rebate_mismatch"
            else:
                agree = True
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
                "twin_filled_shares_queue_on": r["qty"] if r is not None else None,
                "twin_filled_shares_queue_off": None,
                "twin_fill_count_queue_on": len(po.fill_ts) if po is not None else None,
                "twin_fee_queue_on": r["fee"] if r is not None else None,
                "twin_markout_30s_queue_on": None,
                "order_class": "take" if cmd.get("fill_or_kill") else "rest",
                "exclusion_reason": "version_unjournaled",
                "ended_by_boot": bool(rec.get("ended_by_boot")),
                "agree": agree,
                "cause": cause,
            }
        )
    out.sort(key=lambda item: (item["t_ns"], item["order_id"]))
    return out


def run(
    roots: list[str],
    storage_options: Optional[dict[str, Any]] = None,
    records_out: Optional[Path] = None,
) -> dict[str, Any]:
    replay = Replay(roots, storage_options)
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
    if records_out is not None:
        lines = [json.dumps(item, separators=(",", ":"), default=str) for item in per_order_records(replay, fills_by_order)]
        records_out.parent.mkdir(parents=True, exist_ok=True)
        records_out.write_text("\n".join(lines) + ("\n" if lines else ""))
    report = score(replay, fills_by_order)
    report["tape"] = {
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
        "commands": len(commands),
        "live_fills": sum(len(v) for v in fills_by_order.values()),
    }
    report["queue_position"] = True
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
    ap.add_argument("--storage-options-env", default="", help="env var holding fsspec storage options as JSON")
    args = ap.parse_args(argv)
    logging.getLogger("poly-paper-sidecar").setLevel(logging.ERROR)  # engine fill and gap logs are noise here
    opts = json.loads(os.environ[args.storage_options_env]) if args.storage_options_env else {}
    roots: list[str] = []
    for r in args.roots:
        roots += discover_roots(r, opts)
    if not roots:
        print("no tape roots found", file=sys.stderr)
        return 2
    records_out = Path(args.records_out) if args.records_out else None
    report = run(roots, opts, records_out=records_out)
    Path(args.json_out).write_text(json.dumps(report, indent=1, default=str))
    md = markdown(report)
    Path(args.md_out).write_text(md)
    print(md)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
