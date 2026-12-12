#!/usr/bin/env python3
"""Pre-registered reducer for task.1791071077: RN1 pair economics by market type x league.

Inputs: activity TRADE rows (gzip JSONL from pull_activity.py), Gamma market rows
(gzip JSONL from pull_gamma.py) and the frozen Gamma /sports list.
Outputs: results.json (every cell, every exclusion count) and results.md (tables).
Definitions are the pre-registration in the work item outcome (revision 4, 2026-12-12 05:38Z).
"""
import argparse, csv, gzip, json, math
from collections import defaultdict

START, END = 1789257600, 1797033600  # [2026-09-13 00:00Z, 2026-12-12 00:00Z)
GUARD = 24 * 3600
LEAGUES = ["NBA", "CS2", "soccer", "tennis", "NHL", "other"]
TYPES = ["moneyline", "spread", "total", "other"]


def market_type(smt):
    s = (smt or "").lower()
    if s == "moneyline":
        return "moneyline"
    if "spread" in s or "handicap" in s:
        return "spread"
    if "total" in s:
        return "total"
    return "other"


def league_map(sports):
    codes = {}
    for x in sports:
        tags = set((x.get("tags") or "").split(","))
        c = x["sport"]
        if c == "nba":
            lg = "NBA"
        elif c == "cs2":
            lg = "CS2"
        elif c == "nhl":
            lg = "NHL"
        elif "864" in tags:
            lg = "tennis"
        elif "100350" in tags:
            lg = "soccer"
        else:
            lg = "other"
        codes[c] = lg
    return codes


def league_of(event_slug, codes):
    best = None
    for c in codes:
        if event_slug and event_slug.startswith(c + "-") and (best is None or len(c) > len(best)):
            best = c
    return (codes[best] if best else "other"), best


def tstat(xs):
    n = len(xs)
    if n < 2:
        return None
    m = sum(xs) / n
    v = sum((x - m) ** 2 for x in xs) / (n - 1)
    return None if v == 0 else m / math.sqrt(v / n)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--activity", required=True)
    ap.add_argument("--gamma", required=True)
    ap.add_argument("--sports", required=True)
    ap.add_argument("--out-json", required=True)
    ap.add_argument("--out-md", required=True)
    ap.add_argument("--start", type=int, default=START, help="test override only; default is the pre-registered window")
    ap.add_argument("--end", type=int, default=END, help="test override only")
    ap.add_argument("--guard", type=int, default=GUARD, help="test override only")
    a = ap.parse_args()
    globals().update(START=a.start, END=a.end, GUARD=a.guard)

    codes = league_map(json.load(open(a.sports)))
    seen = set()
    cond = {}
    counts = defaultdict(int)
    with gzip.open(a.activity, "rt") as f:
        for line in f:
            r = json.loads(line)
            counts["rows_raw"] += 1
            key = (r.get("transaction_hash"), r.get("token_id"), r.get("side"), r.get("size"),
                   r.get("usdc_size"), r.get("timestamp"))
            if key in seen:
                counts["rows_duplicate"] += 1
                continue
            seen.add(key)
            if r.get("type") != "TRADE":
                counts["rows_not_trade"] += 1
                continue
            ts = r["timestamp"]
            c = (r.get("condition_id") or "").lower()
            k = cond.get(c)
            if k is None:
                k = cond[c] = {"first": None, "last": None, "pre": 0, "post": 0, "sell": 0,
                               "event_slug": r.get("event_slug"), "slug": r.get("slug"),
                               "legs": {}}
            if ts < START:
                k["pre"] += 1
                counts["rows_before_window"] += 1
                continue
            if ts >= END:
                k["post"] += 1
                counts["rows_after_window"] += 1
                continue
            counts["rows_in_window"] += 1
            k["first"] = ts if k["first"] is None else min(k["first"], ts)
            k["last"] = ts if k["last"] is None else max(k["last"], ts)
            if r.get("side") != "BUY":
                k["sell"] += 1
                counts["rows_sell"] += 1
                continue
            leg = k["legs"].setdefault(r.get("outcome_index"), {"S": 0.0, "C": 0.0, "G": 0.0, "n": 0,
                                                                  "token": r.get("token_id")})
            leg["S"] += float(r["size"])
            leg["C"] += float(r["usdc_size"])
            leg["G"] += float(r["size"]) * float(r["price"])
            leg["n"] += 1
    del seen

    gamma = {}
    with gzip.open(a.gamma, "rt") as f:
        for line in f:
            m = json.loads(line)
            gamma[(m.get("conditionId") or "").lower()] = m

    excl = defaultdict(int)
    markets = []
    for c, k in cond.items():
        if k["first"] is None:
            excl["no_in_window_fill"] += 1
            continue
        if k["pre"] > 0 or k["first"] < START + GUARD:
            excl["truncation_guard_start"] += 1
            continue
        if k["post"] > 0:
            excl["straddle_guard_end"] += 1
            continue
        if k["sell"] > 0:
            excl["has_sell"] += 1
            continue
        m = gamma.get(c)
        if m is None:
            excl["no_gamma_market"] += 1
            continue
        outs = json.loads(m.get("outcomes") or "[]")
        if len(outs) != 2:
            excl["not_two_outcomes"] += 1
            continue
        if not m.get("closed"):
            excl["unresolved_not_closed"] += 1
            continue
        try:
            px = [float(p) for p in json.loads(m.get("outcomePrices") or "[]")]
        except ValueError:
            px = []
        if len(px) != 2 or any(min(abs(p - v) for v in (0.0, 0.5, 1.0)) > 1e-6 for p in px):
            excl["unresolved_price_not_final"] += 1
            continue
        if set(k["legs"]) - {0, 1}:
            excl["bad_outcome_index"] += 1
            continue
        toks = json.loads(m.get("clobTokenIds") or "[]")
        tok_mismatch = any(str(leg["token"]) != str(toks[i]) for i, leg in k["legs"].items()) if len(toks) == 2 else True
        if tok_mismatch:
            counts["token_id_mismatch_kept"] += 1
        A = k["legs"].get(0, {"S": 0.0, "C": 0.0, "G": 0.0, "n": 0})
        B = k["legs"].get(1, {"S": 0.0, "C": 0.0, "G": 0.0, "n": 0})
        if A["S"] <= 0 and B["S"] <= 0:
            excl["no_buy_shares"] += 1
            continue
        ev_slug = m.get("event_slug") or k["event_slug"]
        lg, code = league_of(ev_slug, codes)
        mt = market_type(m.get("sportsMarketType"))
        cost = A["C"] + B["C"]
        rec = {"condition_id": c, "slug": m.get("slug"), "event_slug": ev_slug, "league_code": code,
               "league": lg, "smt": m.get("sportsMarketType"), "type": mt, "first_ts": k["first"],
               "last_ts": k["last"], "S0": A["S"], "C0": A["C"], "S1": B["S"], "C1": B["C"],
               "G": A["G"] + B["G"], "fills": A["n"] + B["n"], "p0": px[0], "p1": px[1], "cost": cost,
               "game_start": m.get("gameStartTime")}
        if A["S"] > 0 and B["S"] > 0:
            va, vb = A["C"] / A["S"], B["C"] / B["S"]
            mm = min(A["S"], B["S"])
            pc = va + vb
            heavy = 0 if A["S"] >= B["S"] else 1
            vh, sh, ph = (va, A["S"], px[0]) if heavy == 0 else (vb, B["S"], px[1])
            rec.update(two_sided=True, pairs=mm, pair_cost=pc, pair_pnl=mm * (1 - pc),
                       unmatched=sh - mm, unmatched_cost=(sh - mm) * vh, unmatched_pnl=(sh - mm) * (ph - vh))
        else:
            leg, p = (A, px[0]) if A["S"] > 0 else (B, px[1])
            v = leg["C"] / leg["S"]
            rec.update(two_sided=False, pairs=0.0, pair_cost=None, pair_pnl=0.0, unmatched=leg["S"],
                       unmatched_cost=leg["C"], unmatched_pnl=leg["S"] * (p - v))
        rec["net"] = rec["pair_pnl"] + rec["unmatched_pnl"]
        rec["net_return"] = rec["net"] / cost if cost > 0 else 0.0
        markets.append(rec)

    def cell(ms):
        two = [x for x in ms if x["two_sided"]]
        pairs = sum(x["pairs"] for x in two)
        ppnl = sum(x["pair_pnl"] for x in two)
        edges = [100 * (1 - x["pair_cost"]) for x in two]
        pcs = sorted(x["pair_cost"] for x in two)
        out = {
            "n_markets": len(ms), "n_two_sided": len(two), "n_one_sided": len(ms) - len(two),
            "pairs": pairs, "cost": sum(x["cost"] for x in ms),
            "pair_cost_pw": (1 - ppnl / pairs) if pairs else None,
            "pair_cost_median": pcs[len(pcs) // 2] if pcs else None,
            "edge_c_per_pair": (100 * ppnl / pairs) if pairs else None,
            "t_pair": tstat(edges),
            "share_le_0985": (sum(1 for p in pcs if p <= 0.985) / len(pcs)) if pcs else None,
            "pair_pnl": ppnl,
            "unmatched_pnl": sum(x["unmatched_pnl"] for x in ms),
            "unmatched_cost": sum(x["unmatched_cost"] for x in ms),
            "net_pnl": sum(x["net"] for x in ms),
            "t_net": tstat([x["net_return"] for x in ms]),
        }
        e, t = out["edge_c_per_pair"], out["t_pair"]
        out["PASS"] = bool(out["n_two_sided"] >= 100 and e is not None and e >= 1.0 and t is not None and t >= 2
                           and out["net_pnl"] > 0)
        out["STRONG"] = bool(out["PASS"] and out["pair_cost_pw"] <= 0.985 and t >= 3)
        return out

    cells = {}
    for mt in TYPES + ["ALL"]:
        for lg in LEAGUES + ["ALL"]:
            ms = [x for x in markets if (mt == "ALL" or x["type"] == mt) and (lg == "ALL" or x["league"] == lg)]
            cells[f"{mt}|{lg}"] = cell(ms)

    res = {"window": [START, END], "guard_s": GUARD, "counts": dict(counts), "exclusions": dict(excl),
           "n_conditions_seen": len(cond), "n_markets_kept": len(markets), "cells": cells,
           "fee_cash_minus_gross": sum(x["cost"] - x["G"] for x in markets),
           "gross": sum(x["G"] for x in markets)}
    json.dump(res, open(a.out_json, "w"), indent=1)
    cols = ["condition_id", "slug", "event_slug", "league_code", "league", "smt", "type", "first_ts", "last_ts",
            "fills", "S0", "C0", "S1", "C1", "G", "p0", "p1", "cost", "two_sided", "pairs", "pair_cost",
            "pair_pnl", "unmatched", "unmatched_cost", "unmatched_pnl", "net", "net_return", "game_start"]
    with gzip.open(a.out_json.replace(".json", "-markets.csv.gz"), "wt", newline="") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for x in markets:
            w.writerow([round(x[c], 6) if isinstance(x[c], float) else x[c] for c in cols])

    def fmt(v, d=3):
        return "—" if v is None else (f"{v:,.{d}f}" if isinstance(v, float) else f"{v:,}")

    lines = ["| type | league | two-sided n | one-sided n | pair cost (pw) | median | edge c/pair | t_pair | ≤0.985 | pair P&L | unmatched P&L | net P&L | t_net | verdict |",
             "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|"]
    for key, c in cells.items():
        mt, lg = key.split("|")
        if c["n_markets"] == 0:
            continue
        verdict = "STRONG" if c["STRONG"] else ("PASS" if c["PASS"] else ("n<100" if c["n_two_sided"] < 100 else "fail"))
        lines.append(f"| {mt} | {lg} | {c['n_two_sided']:,} | {c['n_one_sided']:,} | {fmt(c['pair_cost_pw'],4)} | "
                     f"{fmt(c['pair_cost_median'],4)} | {fmt(c['edge_c_per_pair'],2)} | {fmt(c['t_pair'],1)} | "
                     f"{fmt(c['share_le_0985'],2)} | {fmt(c['pair_pnl'],0)} | {fmt(c['unmatched_pnl'],0)} | "
                     f"{fmt(c['net_pnl'],0)} | {fmt(c['t_net'],1)} | {verdict} |")
    md = ["# RN1 pair economics by market type x league, 90 days", "",
          f"Window [{START}, {END}) UTC epoch. Markets kept: {len(markets):,} of {len(cond):,} conditions seen.", "",
          "Exclusions: " + ", ".join(f"{k} {v:,}" for k, v in sorted(excl.items())), "",
          "Row counts: " + ", ".join(f"{k} {v:,}" for k, v in sorted(counts.items())), "",
          f"Cash minus gross (taker fees inside VWAP): {res['fee_cash_minus_gross']:,.0f} USD on gross {res['gross']:,.0f} USD.", ""] + lines
    open(a.out_md, "w").write("\n".join(md) + "\n")
    print("\n".join(md))


if __name__ == "__main__":
    main()
