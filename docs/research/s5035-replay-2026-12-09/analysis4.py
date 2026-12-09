import sys; sys.path.insert(0, ".")
from replay import *
E=len(M)
print("## anatomy of partial markets: per-market k pinned, causal gate")
for gm,T,k in ((1,0,0.006),(2,30,0.006),(2,60,0.006),(2,60,0.004),(2,60,0.002)):
    sl=k*W_NOW; rows,peak=evaluate("P_gate",sl,T_min=T,gm=gm)
    part=[r for r in rows if r["partial"]]; full=[r for r in rows if not r["partial"]]
    w=lambda rs:(100*sum(abs(r["gap"])<=10 for r in rs)/len(rs)) if rs else float('nan')
    ms=sorted(r["miss_share"] for r in part)
    print(f"gm={gm} T={T} k={k}: entered {len(rows)} partial {len(part)} ({100*len(part)/len(rows):.0f}%); within10 partial {w(part):.1f}% full {w(full):.1f}% all {w(rows):.1f}%; "
          f"missing-leg cost share of RN1 market p50 {ms[len(ms)//2]*100:.2f}% p90 {ms[int(.9*(len(ms)-1))]*100:.2f}% max {ms[-1]*100:.1f}%; entry delay p50 {st.median(r['entry_delay_min'] for r in rows):.0f} min p90 {sorted(r['entry_delay_min'] for r in rows)[int(.9*(len(rows)-1))]:.0f}")
print()
print("## informational (outside the frozen shape): round every leg below the floor up to the floor (dust_up)")
for gm,T,k in ((1,0,0.002),(1,0,0.004),(1,0,0.006),(2,30,0.004),(2,30,0.006)):
    sl=k*W_NOW; rows,peak=evaluate("P_gate",sl,T_min=T,gm=gm,dust="up")
    s=summarize(rows,peak,E); print(f"gm={gm} T={T} k={k} sleeve ${sl:.0f}: n={s['n']} follow {s['follow']:.1f} w10(ent) {s['w10']:.1f} med {s['med']:.2f} partial {s['partial']} peak ${s['peak']:.0f}")
