#!/usr/bin/env python3
"""Robustness reads added after the pre-registered run (not pre-registered; each is one more trial).
1. Event-clustered t: per event, edge = 100 * sum pair P&L / sum pairs; t over events.
2. Thirds: the pair-weighted edge in each 30-day third of the window, by first fill time.
Usage: robustness.py out/results-markets.csv.gz out/robustness.md
"""
import csv, gzip, json, math, sys
from collections import defaultdict

START = 1789257600
THIRD = 30 * 86400
CELLS = [("moneyline", "NBA"), ("spread", "NBA"), ("total", "NBA"), ("moneyline", "soccer"),
         ("spread", "soccer"), ("total", "soccer"), ("other", "soccer"), ("moneyline", "CS2"),
         ("moneyline", "tennis"), ("ALL", "ALL")]


def t(xs):
    n = len(xs)
    if n < 2:
        return None
    m = sum(xs) / n
    v = sum((x - m) ** 2 for x in xs) / (n - 1)
    return m / math.sqrt(v / n) if v > 0 else None


ms = []
for r in csv.DictReader(gzip.open(sys.argv[1], "rt", newline="")):
    r["two_sided"] = r["two_sided"] == "True"
    for k in ("pair_pnl", "pairs", "first_ts"):
        r[k] = float(r[k])
    ms.append(r)
lines = ["| type | league | events | event-clustered t | edge c/pair, days 1-30 | days 31-60 | days 61-90 |", "|---|---|---:|---:|---:|---:|---:|"]
for mt, lg in CELLS:
    sel = [x for x in ms if x["two_sided"] and (mt == "ALL" or x["type"] == mt) and (lg == "ALL" or x["league"] == lg)]
    ev = defaultdict(lambda: [0.0, 0.0])
    th = defaultdict(lambda: [0.0, 0.0])
    for x in sel:
        e = ev[x["event_slug"]]; e[0] += x["pair_pnl"]; e[1] += x["pairs"]
        k = min(2, (x["first_ts"] - START) // THIRD)
        h = th[k]; h[0] += x["pair_pnl"]; h[1] += x["pairs"]
    edges = [100 * p / q for p, q in ev.values() if q > 0]
    tv = t(edges)
    cells = [f"{100 * th[k][0] / th[k][1]:.2f}" if th[k][1] else "—" for k in range(3)]
    lines.append(f"| {mt} | {lg} | {len(edges):,} | {tv:.1f} | " + " | ".join(cells) + " |")
open(sys.argv[2], "w").write("\n".join(lines) + "\n")
print("\n".join(lines))
