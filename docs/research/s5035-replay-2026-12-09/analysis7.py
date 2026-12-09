"""Causal per-market budget B (rejected alternative, replayed): k_m = B / RN1 cost seen at entry, pinned; gate every seen leg >= gm x floor."""
import sys; sys.path.insert(0, ".")
from replay import *
E=len(M)
def pmb(B, T_min, gm):
    rows=[]; cap=[]
    for key,(m,t0,fin,legs) in M.items():
        ev=[]
        for i,g in enumerate(legs):
            for j in range(N): ev.append((g.times[j],i,j))
            if T_min>0: ev.append((g.first+T_min*60,-1,-1))
        ev.sort(); S=[0.0]*len(legs); opened=[False]*len(legs); last_open=-1e18; tent=None; kfix=None
        for t,i,j in ev:
            if i>=0:
                g=legs[i]; S[i]=g.S*(j+1)/N
                if not opened[i]: opened[i]=True; last_open=max(last_open,g.first)
            if not any(opened) or t-last_open<T_min*60: continue
            seen=sum(S[a]*legs[a].u for a in range(len(legs)) if opened[a])
            if seen<=0: continue
            k=B/seen
            if all((not opened[a]) or k*S[a]>=gm*legs[a].F for a in range(len(legs))):
                tent=t; kfix=k; break
        if tent is None: continue
        cost=pnl=0.0; zero=0; seen_cost=sum(S[a]*legs[a].u for a in range(len(legs)))
        for g in legs:
            held,buys=leg_final(g,lambda t:kfix,kfix)
            if held<=0: zero+=1; continue
            cost+=held*g.u; pnl+=held*(g.s-g.u)
            for tt,sh in buys: cap.append((max(tt,tent),sh*g.u))
        if cost<=0: continue
        rows.append(dict(gap=m["ret"]-100*pnl/cost,partial=zero>0,cost=cost,growth=cost/B))
        cap.append((fin,-cost))
    cap.sort(); cur=pk=0
    for t,c in cap: cur+=c; pk=max(pk,cur)
    return rows,pk
for gm in (1,2):
    for T in (0,60):
        for B in (10,25,50,100):
            rows,pk=pmb(B,T,gm)
            n=len(rows); g=sorted(abs(r["gap"]) for r in rows); w=sum(x<=10 for x in g)
            gr=sorted(r["growth"] for r in rows)
            print(f"gm={gm} T={T:3d} B=${B:<4} entered {n:4d}/{E} follow {100*n/E:5.1f}%  within10(entered) {100*w/n:5.1f}%  w10(all) {100*w/E:5.2f}  median {st.median(g):5.2f}  partial {sum(r['partial'] for r in rows):4d}  peak ${pk:,.0f}  spend/B p50 {gr[n//2]:.2f} p90 {gr[int(.9*(n-1))]:.2f} max {gr[-1]:.1f}")
    print()
print("tail of spend/B at gm=2 T=60:")
for B in (25,50):
    rows,pk=pmb(B,60,2); gr=sorted(r["growth"] for r in rows); n=len(gr)
    print(f"B=${B}: p95 {gr[int(.95*(n-1))]:.2f} p99 {gr[int(.99*(n-1))]:.2f}; share >3x {100*sum(x>3 for x in gr)/n:.1f}%  >5x {100*sum(x>5 for x in gr)/n:.1f}%  >10x {100*sum(x>10 for x in gr)/n:.1f}%; capital if >3x markets are capped at 3B: peak not recomputed")
