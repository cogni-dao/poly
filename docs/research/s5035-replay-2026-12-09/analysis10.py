import sys; sys.path.insert(0, ".")
from replay import *
K=0.006; SL=K*W_NOW; T=60; GM=2
rows,peak=evaluate("P_gate",SL,T_min=T,gm=GM)
c=sorted(r["cost"] for r in rows); n=len(c)
print(f"our cost per entered market ($): p10 {c[int(.1*n)]:.1f} p50 {c[n//2]:.1f} p90 {c[int(.9*(n-1))]:.1f} max {c[-1]:.1f}; total {sum(c):,.0f}")
rc=sorted(r["rn1cost"] for r in rows); print(f"RN1 cost of entered markets p50 ${rc[n//2]:,.0f} p90 ${rc[int(.9*(n-1))]:,.0f}; eligible p50 ${st.median(m['cost'] for _,(m,*_) in M.items()):,.0f}")
ent={r["key"] for r in rows}
tot=sum(m["cost"] for _,(m,*_) in M.items()); got=sum(M[k][0]["cost"] for k in ent)
print(f"entered markets carry {100*got/tot:.0f}% of RN1's eligible cost dollars ({len(ent)} of {len(M)} markets)")
for k_,sl in ((0.002,0.002*W_NOW),(0.004,0.004*W_NOW),(0.01,0.01*W_NOW)):
    rr,pp=evaluate("P_gate",sl,T_min=T,gm=GM); e2={r["key"] for r in rr}; print(k_, f"{100*sum(M[x][0]['cost'] for x in e2)/tot:.0f}% of RN1 cost dollars, {len(e2)} markets")
