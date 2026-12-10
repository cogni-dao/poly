#!/usr/bin/env python3
"""Rank the delay-test wallets by our return per $ (take rule). Run: python3 -I delay_table.py > out/delay-table.md"""
import json, os, glob
H = os.path.dirname(os.path.abspath(__file__)); rows = []
for f in glob.glob(os.path.join(H, "out/delay/*.json")):
    d = json.load(open(f))
    if "rules" not in d: continue
    rows.append(d)
key = lambda d: d["rules"].get("take", {}).get("our_ret", -1e9) if d["rules"].get("take", {}).get("entered", 0) >= 10 else -1e9
rows.sort(key=key, reverse=True)
print("| rank | wallet | label | fill span days | markets eligible | rule | entered | within 10% of target | median abs gap | target return | our return after fees | slip | our P&L $ after fees | turnover x cash | follow fill rate |")
print("|---:|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
for i, d in enumerate(rows, 1):
    for rule in ("take", "rest"):
        r = d["rules"].get(rule, {})
        if not r.get("entered"):
            print(f"| {i} | {d['wallet'][:10]} | {d['label']} | {d['span_days']} | {d['markets_eligible']} | {rule} | 0 | - | - | - | - | - | - | - | - |"); continue
        flag = "" if r["entered"] >= 10 else " (too few)"
        print(f"| {i} | {d['wallet'][:10]} | {d['label']}{flag} | {d['span_days']} | {d['markets_eligible']} | {rule} | {r['entered']} | {r['w10']:.0f}% | {r['med']:.1f}% | {r['target_ret']:+.1f}% | {r['our_ret']:+.1f}% | {r['slip']:+.1f} pp | {r['pnl_after_fees']:+,.0f} | {r['turnover']:.1f} | {r['fill_rate']:.0f}% |")
