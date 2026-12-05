#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""
Module: scripts/quant/market-delta-decompose.py
Purpose: Independent, dependency-free cross-check of `poly.market-delta@1` that also
  splits the fidelity gap by cause, for the recurring fidelity review (story.5017).
  Reads BOTH wallets' whole public books from the Polymarket Data API v2 and applies the
  same market grain, return formula and window as
  app/src/features/wallet-analysis/server/market-delta.ts.
Scope: Read-only public HTTPS. No hub write, no private DB, no trading.
Invariants:
  - SAME_FORMULA: market = event (`event_slug`, else condition); return = Σ(realized+unrealized)
    ÷ Σ(avg_price×total_size+entry_fees); FINISHED_IN_WINDOW on the latest leg end_date;
    RESOLVED_INCLUDES_UNREDEEMED. Headline numbers must match the live KPI within 1pp,
    otherwise the review reports a GAP instead of a finding.
  - CAUSE_SPLIT: per comparable market the signed gap (target − ours) is split into
    `missing_legs` (target return on all its legs minus its return on the legs we also hold),
    `entry_price` (same legs, our avg entry vs the target's) and `exit_or_size` (remainder).
    Unfollowed target markets are counted separately; they move follow rate, not |Δ|.
  - BOUNDED: ≤ 30 CLOSED + 20 REDEEMABLE pages per wallet; stops on HTTP 429.
Usage: python3 -I market-delta-decompose.py [--wallet 0x..] [--target 0x..] [--days 7]
         [--threshold 10] [--end <epoch>] [--out comparable.json]
Links: https://poly.cognidao.org/work/items/story.5017
"""
import argparse, collections, json, statistics, sys, time, urllib.parse, urllib.request

API = "https://data-api.polymarket.com/v2/positions"
DEFAULT_WALLET = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"  # flagship
DEFAULT_TARGET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea"  # RN1
MAX_CLOSED_PAGES, MAX_REDEEMABLE_PAGES = 30, 20
CLOSED_LOOKBACK, REDEEMABLE_LOOKBACK = 2 * 86400, 30 * 86400


def walk(wallet, status, start, end, max_requests):
    rows, cursor, n = [], None, 0
    while n < max_requests:
        q = {"user": wallet, "status": status, "include_archived": "true" if status == "REDEEMABLE" else "false",
             "filter_type": "TOKENS", "filter_amount": "0", "start": str(start), "end": str(end)}
        if cursor: q["cursor"] = cursor
        else: q["limit"] = "1000"
        req = urllib.request.Request(API + "?" + urllib.parse.urlencode(q), headers={"User-Agent": "cogni-poly-quant/0.1"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r: d = json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429: sys.exit(json.dumps({"gap": "rate_limited", "status": status, "wallet": wallet}))
            raise
        n += 1; rows += d["data"]; p = d.get("pagination") or {}
        if not p.get("has_more") or not p.get("next_cursor"): return rows, n, True
        cursor = p["next_cursor"]; time.sleep(0.6)
    return rows, n, False


def resolved(r):
    return r["status"] == "CLOSED" or (r["status"] == "REDEEMABLE" and r.get("current_price") in (0, 1))


def book(rows, end_ms):
    out = {}
    for r in rows:
        m = r.get("event_slug") or r["condition_id"].lower()
        e = out.setdefault(m, {"pnl": 0.0, "cost": 0.0, "finished": True, "endMs": 0.0, "legs": {}})
        ed = r.get("end_date")
        end = time.mktime(time.strptime(ed, "%Y-%m-%d")) * 1000 if ed else float("nan")
        pnl = r["realized_pnl"] + (r.get("unrealized_pnl") or 0)
        cost = r["avg_price"] * r["total_size"] + (r.get("entry_fees_usdc") or 0)
        e["pnl"] += pnl; e["cost"] += cost
        e["finished"] = e["finished"] and end == end and end < end_ms
        e["endMs"] = max(e["endMs"], end if end == end else 0)
        l = e["legs"].setdefault(r["token_id"], {"pnl": 0.0, "cost": 0.0, "size": 0.0, "avg": r["avg_price"], "outcome": r.get("outcome"), "title": r.get("title")})
        l["pnl"] += pnl; l["cost"] += cost; l["size"] += r["total_size"]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--wallet", default=DEFAULT_WALLET); ap.add_argument("--target", default=DEFAULT_TARGET)
    ap.add_argument("--days", type=int, default=7); ap.add_argument("--threshold", type=float, default=10.0)
    ap.add_argument("--out", default=None); ap.add_argument("--top", type=int, default=10)
    ap.add_argument("--end", type=int, default=None, help="window end as epoch seconds (default now); use to replay earlier weeks")
    a = ap.parse_args()
    end = a.end or int(time.time()); start = end - a.days * 86400
    books, complete, requests = {}, True, 0
    for w, name in ((a.wallet, "ours"), (a.target, "target")):
        c, nc, okc = walk(w, "CLOSED", start - CLOSED_LOOKBACK, end, MAX_CLOSED_PAGES)
        rd, nr, okr = walk(w, "REDEEMABLE", start - REDEEMABLE_LOOKBACK, end, MAX_REDEEMABLE_PAGES)
        complete = complete and okc and okr; requests += nc + nr
        books[name] = [r for r in c + rd if resolved(r)]
    O, T = book(books["ours"], end * 1000), book(books["target"], end * 1000)
    inw = lambda m: m["finished"] and m["cost"] > 0 and m["endMs"] >= start * 1000
    ft = {k: v for k, v in T.items() if inw(v)}; fo = {k: v for k, v in O.items() if inw(v)}
    comp = []
    for m, t in ft.items():
        o = O.get(m)
        if not o or not o["finished"] or not o["cost"] > 0: continue
        ourR = o["pnl"] / o["cost"] * 100; tR = t["pnl"] / t["cost"] * 100
        shared = [k for k in t["legs"] if k in o["legs"]]
        sc = sum(t["legs"][k]["cost"] for k in shared); sp = sum(t["legs"][k]["pnl"] for k in shared)
        tsR = sp / sc * 100 if sc > 0 else None
        gap = tR - ourR
        missing = (tR - tsR) if tsR is not None else gap
        sameleg = (tsR - ourR) if tsR is not None else 0.0
        ep = 0.0
        for k in shared:
            tl, ol = t["legs"][k], o["legs"][k]
            if ol["avg"] > 0 and tl["avg"] > 0 and tl["size"] > 0 and sc > 0:
                term = (tl["pnl"] + tl["cost"]) / tl["size"]
                ep += ((term / tl["avg"] - 1) - (term / ol["avg"] - 1)) * 100 * (tl["cost"] / sc)
        comp.append(dict(market=m, ourReturnPct=round(ourR, 2), targetReturnPct=round(tR, 2), signedGapPp=round(gap, 2),
                         missing_legs=round(missing, 2), entry_price=round(ep, 2), exit_or_size=round(sameleg - ep, 2),
                         targetLegs=len(t["legs"]), ourLegs=len(o["legs"]), sharedLegs=len(shared),
                         ourCostUsdc=round(o["cost"], 2), targetCostUsdc=round(t["cost"], 2)))
    absg = sorted(abs(c["signedGapPp"]) for c in comp)
    tot = sum(absg) or 1.0
    share = lambda k: round(sum(abs(c[k]) for c in comp) / tot, 3)
    cls = collections.Counter()
    for c in comp:
        if abs(c["signedGapPp"]) <= a.threshold: cls["within_threshold"] += 1; continue
        parts = {k: abs(c[k]) for k in ("missing_legs", "entry_price", "exit_or_size")}
        cls[max(parts, key=parts.get)] += 1
    un = [t for m, t in ft.items() if m not in O]
    headline = dict(
        window={"start": start, "end": end, "days": a.days}, thresholdPp=a.threshold, complete=complete, requests=requests,
        targetMarkets=len(ft), ourMarkets=len(fo), comparableMarkets=len(comp),
        followRate=round(len(comp) / len(ft), 6) if ft else None,
        withinThresholdShare=round(sum(1 for v in absg if v <= a.threshold) / len(absg), 6) if len(absg) >= 20 else None,
        medianAbsGapPp=round(statistics.median(absg), 4) if len(absg) >= 20 else None,
        meanAbsGapPp=round(sum(absg) / len(absg), 4) if len(absg) >= 20 else None,
        avgTargetLegs=round(sum(c["targetLegs"] for c in comp) / len(comp), 2) if comp else None,
        avgOurLegs=round(sum(c["ourLegs"] for c in comp) / len(comp), 2) if comp else None,
        medianOurCostUsdc=round(statistics.median(c["ourCostUsdc"] for c in comp), 2) if comp else None,
        medianTargetCostUsdc=round(statistics.median(c["targetCostUsdc"] for c in comp), 2) if comp else None,
        causeShareOfSummedAbsGap={k: share(k) for k in ("missing_legs", "entry_price", "exit_or_size")},
        overThresholdByDominantCause=dict(cls),
        unfollowed=dict(count=len(un), medianTargetCostUsdc=round(statistics.median(t["cost"] for t in un), 2) if un else None,
                        medianTargetLegs=statistics.median(len(t["legs"]) for t in un) if un else None),
    )
    comp.sort(key=lambda c: -abs(c["signedGapPp"]))
    print(json.dumps({"headline": headline, "topMarkets": comp[: a.top]}, indent=1))
    if a.out: json.dump({"headline": headline, "markets": comp}, open(a.out, "w"))


if __name__ == "__main__":
    main()
