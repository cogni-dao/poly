import sys; sys.path.insert(0, ".")
from replay import *
E=len(M)
out=[]
def row(label,mode,k,**kw):
    sl=k*W_NOW
    rows,peak=evaluate(mode,sl,**kw); s=summarize(rows,peak,E)
    if not s["n"]: out.append(f"| {label} | {k} | {sl:,.0f} | 0/{E} | - | - | - | - |"); return s
    out.append(f"| {label} | {k} | {sl:,.0f} | {s['n']}/{E} ({s['follow']:.1f}%) | {s['w10']:.1f}% | {s['med']:.2f}% | {s['partial']} | {s['peak']:,.0f} |")
    return s
out.append("| rule | k | sleeve $ | entered / eligible | within 10% of entered | median abs gap | entered with a missing leg | peak capital $ |")
out.append("|---|---:|---:|---:|---:|---:|---:|---:|")
for k in (0.00077,0.002,0.006): row("A today scale, global k(t), no gate","G_nogate",k)
for k in (0.00077,0.002,0.006): row("B global k(t), gate every leg >= 1x floor, no hold-off","G_gate",k,T_min=0,gm=1)
for k in (0.00077,0.002,0.006): row("C pinned k, gate every leg >= 1x floor, no hold-off","P_gate",k,T_min=0,gm=1)
for k in (0.00077,0.002,0.004,0.006,0.01): row("D pinned k, gate >= 2x floor, hold-off 60 min (chosen)","P_gate",k,T_min=60,gm=2)
for k in (0.00077,0.002,0.004,0.006,0.01): row("D2 global k(t), gate >= 2x floor, hold-off 60 min","G_gate",k,T_min=60,gm=2)
for k in (0.002,0.006): row("E pinned k, gate >= 1x floor, hold-off 120 min","P_gate",k,T_min=120,gm=1)
for k in (0.002,0.006): row("F pinned k, hindsight gate >= 1x floor (upper bound, not buildable)","hind",k)
for B in (25,50):
    rows,peak=evaluate("budget",1.0,B=B); s=summarize(rows,peak,E)
    out.append(f"| G per-market budget ${B}, hindsight (not buildable) | n/a | n/a | {s['n']}/{E} ({s['follow']:.1f}%) | {s['w10']:.1f}% | {s['med']:.2f}% | {s['partial']} | {s['peak']:,.0f} |")
open("out/final-table.md","w").write("\n".join(out)+"\n"); print("\n".join(out))
