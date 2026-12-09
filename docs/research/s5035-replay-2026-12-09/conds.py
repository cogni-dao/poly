#!/usr/bin/env python3
"""List the conditions of every market the gate can enter at k 0.004-0.015 and hold-off 0/15/60 min (inputs to fetch_cond_trades.py).
Run: python3 -I conds.py week1|week2  -> out/conds-<week>.json"""
import sys, os, json
wk = sys.argv[1]; sys.argv = ["replay2.py", wk]
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import replay2 as R2
out = set()
for k in (0.004, 0.006, 0.01, 0.015):
    for T in (0, 15, 60):
        for key, (m, legs) in R2.PM.items():
            if R2.gate_time(legs, k, T, 2.0) is not None:
                out |= {g.cond for g in legs}
json.dump(sorted(out), open(f"out/conds-{wk}.json", "w"))
print(wk, len(out))
