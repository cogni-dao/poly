import sys; sys.path.insert(0, ".")
from replay import *
E = len(M)
def line(s, sl):
    if not s["n"]: return f"0/{E}"
    return (f"{s['n']:4d}/{E} follow {s['follow']:5.1f}%  w10(ent) {s['w10']:5.1f}  w10(all) {s['w10_all']:5.2f}  med {s['med']:5.2f}  "
            f"p90 {s['p90']:5.1f}  partial {s['partial']:3d}  peak ${s['peak']:,.0f}")
print("## causal gate grid: per-market k pinned; gm = gate multiple of the floor; T = hold-off minutes")
for gm in (1, 2, 3):
    for T in (60, 120, 180, 240):
        for k in (0.002, 0.003, 0.004, 0.006, 0.01):
            sl = k * W_NOW
            rows, peak = evaluate("P_gate", sl, T_min=T, gm=gm)
            print(f"gm={gm} T={T:3d} k={k:<6} sleeve ${sl:6.0f}  " + line(summarize(rows, peak, E), sl))
        print()
