#!/usr/bin/env python3
"""Compact replay-3 table (both weeks side by side). Run: python3 -I table3.py > out/replay3-table.md"""
import json, os
H = os.path.dirname(os.path.abspath(__file__))
w1 = json.load(open(os.path.join(H, "out/replay3-week1.json"))); w2 = json.load(open(os.path.join(H, "out/replay3-week2.json")))
L = {"PV": "post-only, rest at RN1 VWAP", "PM": "post-only at the bid", "TV": "take, min(VWAP, ask) (today)", "TM": "take at the ask", "RN1": "upper bound: at RN1's prices"}
print("| cash $ | k | hold-off | catch-up rule | entered wk1 / wk2 | within 10% wk1 / wk2 | median abs gap wk1 / wk2 | unfilled-catch-up mkts wk1 / wk2 | KPI of eligible wk1 / wk2 |")
print("|---:|---:|---:|---|---:|---:|---:|---:|---:|")
for cash in (980, 3000):
    for k in (0.006, 0.015):
        for T in (0, 15):
            for r in ("PV", "TV", "PM", "TM", "RN1"):
                a, b = w1[f"{cash}|{k}|{T}|{r}"], w2[f"{cash}|{k}|{T}|{r}"]
                print(f"| {cash:,} | {k} | {T} | {L[r]} | {a['n']} / {b['n']} | {a['w10']:.1f}% / {b['w10']:.1f}% | {a['med']:.2f}% / {b['med']:.2f}% | {a['unf']} / {b['unf']} | {a['kpi']:.1f}% / {b['kpi']:.1f}% |")
