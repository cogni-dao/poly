import sys; sys.path.insert(0, ".")
import replay as R
from replay import *

E = len(M)
def line(tag, s, sleeve):
    if not s["n"]: return f"{tag:<34} 0/{E}"
    return (f"{tag:<34} {s['n']:5d}/{E} follow {s['follow']:5.1f}%  w10(entered) {s['w10']:5.1f}  w10(all) {s['w10_all']:5.2f}  "
            f"med {s['med']:5.2f}  p90 {s['p90']:5.1f}  partial {s['partial']:4d}  peak ${s['peak']:,.0f} ({s['peak']/sleeve:.2f} of sleeve)")

print("## A. hold-off T (minutes since the last RN1 leg opened) - per-market k pinned, causal gate")
for k in (0.001, 0.002, 0.004, 0.006, 0.01):
    sl = k * W_NOW
    for T in (0, 15, 30, 60, 120):
        rows, peak = evaluate("P_gate", sl, T_min=T)
        print(f"k={k:<6} sleeve ${sl:7.0f} T={T:3d}  " + line("", summarize(rows, peak, E), sl))
    print()

# gate multiple m: every leg must clear m x floor (m=1 is the plain floor); implemented by scaling F
print("## B. gate multiple m (every leg must hold >= m x floor shares at ratio k); per-market k, causal gate T=60 and hindsight")
import copy
for m_ in (1, 2, 3, 5):
    for k in (0.002, 0.004, 0.006, 0.01):
        sl = k * W_NOW
        for key, (m, t0, fin, legs) in M.items():
            for g in legs: g.F = floor_sh(g.p) * 1.0
        # temporary: gate with m x F, buy with F
        saved = {}
        for key, (m, t0, fin, legs) in M.items():
            for g in legs: saved[id(g)] = g.F
        # hindsight gate with multiple
        rows_h = []
        sel = {key for key, (m, t0, fin, legs) in M.items() if all(sl / W_day(t0) * g.S >= m_ * g.F for g in legs)}
        rows, peak = evaluate("hind", sl)
        rows = [r for r in rows if r["key"] in sel]
        s = summarize(rows, peak, E)
        print(f"m={m_} k={k:<6} sleeve ${sl:7.0f} hindsight " + line("", s, sl)[:150])
print()

print("## C. per-market budget B (hindsight k_m = B / RN1 market cost; enter only when every leg clears the floor)")
for Bv in (10, 25, 50, 100, 200):
    rows, peak = evaluate("budget", 1.0, B=Bv)
    s = summarize(rows, peak, E)
    print(f"B=${Bv:<4}", line("", s, 1.0)[:170])
