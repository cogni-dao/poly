#!/usr/bin/env python3
"""Gate parameter sweep under the measured fill model (replay2). Run: python3 -I sweep2.py week1|week2"""
import sys, os
wk = sys.argv[1] if len(sys.argv) > 1 else "week1"; sys.argv = ["replay2.py", wk]
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import replay2 as R
E = len(R.PM)
print(f"# {wk}: k 0.006, cash $980, eligible {E}")
print("| hold-off min | floor multiple | fills | entered | within 10% of entered (Wilson) | median abs gap | late-leg miss mkts | one-sided mkts | catch-up never filled | both legs filled | peak 24 h spend $ |")
print("|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|")
for T in (0, 15, 30, 60, 120):
    for gm in (1.0, 2.0):
        for fm, lab in ((None, "every order fills"), ("current", "measured, min(VWAP, ask)")):
            rows, info = R.simulate(0.006, 980, fm=fm, T_min=T, gm=gm); s = R.summarize(rows, info, E)
            if not s["n"]: continue
            both = f"{s['both']:.1f}% of {s['two']}" if s["both"] is not None else "-"
            print(f"| {T} | {gm:.0f} | {lab} | {s['n']} | {s['w10']:.1f}% ({s['w10_lo']:.1f}-{s['w10_hi']:.1f}) | {s['med']:.2f}% | {s['late']} | {s['dead']} | {s['dead_n']} of {s['entry_legs']} | {both} | {s['peak24']:,.0f} |")
