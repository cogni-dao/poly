#!/usr/bin/env python3
"""Independent oracle for the market-delta calculator (story.5031, task.1791071019).

It recomputes the return of one Polymarket event for two wallets from CASH FLOW,
the way a bank statement would, and shares no code, no endpoint and no formula with
`summarizeMarketDeltaV2` (the calculator reads position rows, this reads activity):

    return = (SELL + REDEEM + MERGE + CONVERSION + held x settle - BUY - SPLIT)
             / (BUY + SPLIT)

* `usdc_size` of an activity row is cash INCLUDING fees; it is used as is.
* `held` is the net share count left per token after trades, redeems, merges and
  splits; it is valued at the token's Gamma final `outcomePrices` payout (0.5 on a
  void, split payouts too). Never a winner flag.
* `REWARD` rows carry no condition and are excluded on both sides.
* `CONVERSION` moves value between conditions of a neg-risk event in a way the
  activity feed does not itemize per token. Its cash is counted, but a market that
  has one is flagged HOLDINGS_UNTRACKED: the oracle cannot value what it cannot see.

Sources: Gamma `GET /events?slug=` (conditions, settle prices) and Data API v2
`GET /v2/activity?user=&condition=` (one call chain per condition and wallet).

Usage:
    python3 -I scripts/quant/market-delta-oracle.py \\
        --ours 0x41a7... --target 0x2005... --event cs2-ts7-nemi1-2026-12-03 [--event ...] [--json]

Standard library only. Requests are paced (default 0.35 s) and retried with backoff on
429/5xx; the Data API rate-limits, so pass few events at a time.
"""

import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

GAMMA = "https://gamma-api.polymarket.com"
DATA = "https://data-api.polymarket.com"
USER_AGENT = "cogni-poly-market-delta-oracle/1"


class Http:
    def __init__(self, pace):
        self.pace = pace
        self.requests = 0

    def get(self, url):
        delay = 2.0
        for attempt in range(7):
            time.sleep(self.pace)
            self.requests += 1
            try:
                req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    return json.load(resp)
            except urllib.error.HTTPError as err:
                if err.code not in (429, 500, 502, 503, 504) or attempt == 6:
                    raise
            except urllib.error.URLError:
                if attempt == 6:
                    raise
            time.sleep(delay)
            delay = min(delay * 2, 30.0)
        raise RuntimeError("unreachable")


def json_list(value):
    """Gamma returns some arrays as JSON-encoded strings."""
    if isinstance(value, str):
        return json.loads(value)
    return value or []


def read_event(http, slug):
    events = http.get(f"{GAMMA}/events?{urllib.parse.urlencode({'slug': slug})}")
    if not events:
        raise SystemExit(f"Gamma has no event {slug!r}")
    conditions = {}
    for m in events[0]["markets"]:
        tokens = json_list(m.get("clobTokenIds"))
        prices = [float(p) for p in json_list(m.get("outcomePrices"))]
        conditions[m["conditionId"].lower()] = {
            "closed": bool(m.get("closed")),
            "closed_time": m.get("closedTime"),
            "tokens": tokens,
            "settle": dict(zip(tokens, prices)) if len(tokens) == len(prices) else None,
        }
    return conditions


def read_activity(http, wallet, condition):
    rows, cursor = [], None
    while True:
        query = [("user", wallet), ("condition", condition), ("limit", "1000"),
                 ("exclude_deposits_withdrawals", "false")]
        if cursor:
            query.append(("cursor", cursor))
        page = http.get(f"{DATA}/v2/activity?{urllib.parse.urlencode(query)}")
        rows.extend(page.get("data", []))
        pagination = page.get("pagination") or {}
        cursor = pagination.get("next_cursor") if pagination.get("has_more") else None
        if not cursor:
            return rows


def side_cash_flow(activity_by_condition, conditions):
    cash = {"BUY": 0.0, "SELL": 0.0, "REDEEM": 0.0, "MERGE": 0.0, "SPLIT": 0.0, "CONVERSION": 0.0}
    held = {}
    buys = {}  # token -> [shares, shares x price] for the precision bound
    flags = set()
    for condition, rows in activity_by_condition.items():
        tokens = conditions[condition]["tokens"]
        for row in rows:
            kind = row.get("type")
            size = float(row.get("size") or 0.0)
            usdc = float(row.get("usdc_size") or 0.0)
            token = row.get("token_id") or ""
            if kind == "TRADE":
                if row.get("side") == "BUY":
                    cash["BUY"] += usdc
                    held[token] = held.get(token, 0.0) + size
                    shares_price = buys.setdefault(token, [0.0, 0.0])
                    shares_price[0] += size
                    shares_price[1] += size * float(row.get("price") or 0.0)
                elif row.get("side") == "SELL":
                    cash["SELL"] += usdc
                    held[token] = held.get(token, 0.0) - size
                else:
                    flags.add("TRADE_SIDE_UNKNOWN")
            elif kind == "REDEEM":
                cash["REDEEM"] += usdc
                held[token] = held.get(token, 0.0) - size
            elif kind == "MERGE":
                cash["MERGE"] += usdc
                for t in tokens:
                    held[t] = held.get(t, 0.0) - size
            elif kind == "SPLIT":
                cash["SPLIT"] += usdc
                for t in tokens:
                    held[t] = held.get(t, 0.0) + size
            elif kind == "CONVERSION":
                cash["CONVERSION"] += usdc
                flags.add("HOLDINGS_UNTRACKED")
            elif kind == "REWARD":
                continue
            else:
                flags.add(f"UNKNOWN_TYPE_{kind}")
    return cash, held, buys, flags


def settle_price(conditions, token):
    for c in conditions.values():
        if c["settle"] and token in c["settle"]:
            return c["settle"][token]
    return None


def market_side(http, wallet, conditions):
    activity = {c: read_activity(http, wallet, c) for c in conditions}
    touched = {c: rows for c, rows in activity.items() if rows}
    cash, held, buys, flags = side_cash_flow(touched, conditions)
    # A touched condition that Gamma has not closed with settle prices has no final value:
    # the oracle gives no return rather than a guess.
    if any(not conditions[c]["closed"] or not conditions[c]["settle"] for c in touched):
        flags.add("UNSETTLED")
    held_value = 0.0
    for token, shares in held.items():
        if abs(shares) < 1e-6:
            continue
        price = settle_price(conditions, token)
        if price is None:
            flags.add("HELD_TOKEN_WITHOUT_SETTLE_PRICE")
            continue
        if shares < 0:
            flags.add("NEGATIVE_HELD")
        held_value += shares * price
    cost = cash["BUY"] + cash["SPLIT"]
    pnl = cash["SELL"] + cash["REDEEM"] + cash["MERGE"] + cash["CONVERSION"] + held_value - cost
    ret = (100.0 * pnl / cost) if cost > 0 and "UNSETTLED" not in flags else None
    # Diagnostic only. The vendor TRUNCATES avg_price to 4 decimals, so a leg's cost can be off
    # by up to 0.0001 per share (the calculator uses the midpoint, so it errs by half that).
    # The worst leg is the one with the lowest average buy price. Never widens the tolerance.
    bound = None
    # Sub-dollar markets also have a floor from the vendor rounding each leg's P&L field to
    # 4 decimals (up to 0.00005 per leg): 100 x 0.00005 x legs / cost, in percent.
    pnl_floor = 100.0 * 0.00005 * len(buys) / cost if cost > 0 and buys else None
    if ret is not None:
        prices = [pq / q for q, pq in buys.values() if q > 0 and pq > 0]
        if prices:
            bound = 0.0001 / min(prices) * (100.0 + ret)
    return {
        "wallet": wallet,
        "cash": cash,
        "held_value": held_value,
        "cost": cost,
        "pnl": pnl,
        "return_pct": ret,
        "precision_bound_pct": bound,
        "pnl_rounding_floor_pct": pnl_floor,
        "conditions_touched": len(touched),
        "flags": sorted(flags),
    }


def run(args):
    http = Http(args.pace)
    out = []
    for slug in args.event:
        conditions = read_event(http, slug)
        ours = market_side(http, args.ours.lower(), conditions)
        target = market_side(http, args.target.lower(), conditions)
        gap = None
        if ours["return_pct"] is not None and target["return_pct"] is not None:
            gap = target["return_pct"] - ours["return_pct"]
        out.append({
            "event": slug,
            "conditions": len(conditions),
            "ours": ours,
            "target": target,
            "signed_gap_pct": gap,
            "abs_gap_pct": abs(gap) if gap is not None else None,
        })
    return out, http.requests


def fmt(value, digits=4):
    return "n/a" if value is None else f"{value:.{digits}f}"


def print_report(results, requests):
    for r in results:
        print(f"== {r['event']} ({r['conditions']} conditions)")
        for name in ("ours", "target"):
            s = r[name]
            print(f"  {name:6} cost={fmt(s['cost'], 2):>12} pnl={fmt(s['pnl'], 2):>12} "
                  f"return={fmt(s['return_pct'])}%  precision_bound={fmt(s['precision_bound_pct'], 4)}%  "
                  f"pnl_rounding_floor={fmt(s['pnl_rounding_floor_pct'], 4)}%  "
                  f"flags={','.join(s['flags']) or '-'}")
        print(f"  signed_gap={fmt(r['signed_gap_pct'])}  abs_gap={fmt(r['abs_gap_pct'])}")
    print(f"requests: {requests}", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description="Activity cash-flow oracle for market-delta.")
    parser.add_argument("--ours", required=True, help="our (copying) wallet address")
    parser.add_argument("--target", required=True, help="the copy target wallet address")
    parser.add_argument("--event", action="append", required=True, help="Polymarket event slug; repeatable")
    parser.add_argument("--pace", type=float, default=0.35, help="seconds between requests")
    parser.add_argument("--json", action="store_true", help="print JSON instead of a report")
    args = parser.parse_args()
    results, requests = run(args)
    if args.json:
        print(json.dumps(results, indent=2))
    else:
        print_report(results, requests)
    # Any flag means the oracle could not fully value a side: exit non-zero so no proof
    # silently uses it.
    flagged = [(r["event"], side, r[side]["flags"]) for r in results for side in ("ours", "target") if r[side]["flags"]]
    if flagged:
        print(f"FLAGGED (exit 1): {flagged}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
