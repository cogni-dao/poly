import json,bisect,sys
from sim import load,p0,t0,simulate,features
def marker(rows):
    rows=[r for r in rows if 0<r["price"]<1]
    ts=[r["timestamp"] for r in rows]; ps=[p0(r) for r in rows]
    def mark(t):
        i=bisect.bisect_right(ts,t)-1
        if i<0: return None
        j=max(0,i-4); w=sorted(ps[j:i+1]); return w[len(w)//2]
    return mark
def actual_mtm(cid,prodrows,rows,h=1800):
    mk=marker(rows)
    sh=[0,0];cost=0;last=0
    for r in prodrows:
        if r["condition_id"].lower()!=cid or r["side"]!="BUY":continue
        L=int(r["outcome_index"]);sh[L]+=r["size"];cost+=r["size"]*r["price"];last=max(last,r["timestamp"])
    m=mk(last+h)
    if m is None or cost==0: return None
    return dict(a_cost=cost,a_mtm=sh[0]*m+sh[1]*(1-m)-cost,a_two=sh[0]>0 and sh[1]>0,a_sh=sh,a_first=None)
