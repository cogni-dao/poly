#!/usr/bin/env python3
"""Net lean vs gross legs at RN1's own prices with no venue floor (pure ratio), 7 days.
Gross legs at one ratio reproduce RN1's return exactly, so their gap is 0 by construction; the net lean
(larger side minus smaller side per condition) leaves a gap. Run: python3 -I netlean.py > out/netlean.txt"""
import sys, os, collections, statistics as st
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib import *
rn1 = build_markets("rn1"); flag = build_markets("flag")
elig = {k: m for k, m in rn1.items() if WIN_START <= m["finished_at"] <= WIN_END}
def net_gap(m):
    bc = collections.defaultdict(list)
    for l in m["legs"]: bc[l["cond"]].append(l)
    cost = pnl = 0.0
    for c, ls in bc.items():
        if len(ls) == 1: big, small = ls[0], None
        else: big, small = sorted(ls, key=lambda l: -l["size"])[:2]
        sh = big["size"] - (small["size"] if small else 0.0)
        if sh <= 1e-9: continue
        u = big["cost"] / big["size"]; cost += sh * u; pnl += sh * (big["settle"] - u)
    return None if cost <= 0 else m["ret"] - 100 * pnl / cost
for label, keys in (("all eligible RN1 markets", list(elig)), ("markets the flagship entered", [k for k in elig if k in flag])):
    g = sorted(abs(x) for x in (net_gap(elig[k]) for k in keys) if x is not None)
    print(f"{label}: n={len(g)}  net lean median |gap| {st.median(g):.1f}%  within 10% {100*sum(x<=10 for x in g)/len(g):.1f}%  | gross legs: 0.0% and 100% by construction")
