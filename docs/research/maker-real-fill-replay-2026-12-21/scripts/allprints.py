import sys,os,math,bisect
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
conds=Q.conds
agg=defaultdict(lambda:[0,0.0,0.0,0.0,set()])  # n, shares, pnl5, notional
def add(k,s,g,q,ev):
    A=agg[k];A[0]+=1;A[1]+=s;A[2]+=g;A[3]+=s*q;A[4].add(ev)
for c,x in conds.items():
    T=Q.tape(c)
    if not T: continue
    ts,rows,_=T;t0=x["first"]-600;g0=x["g"]
    n=len(rows)
    for a in range(n):
        y=rows[a];t=y["timestamp"]
        if t<t0: continue
        j=y["outcome_index"];q=y["price"];s=y["size"]
        if not(0.02<q<0.98) or s<=0: continue
        m=Q.mark(c,j,t+300)
        if m is None: continue
        sell=(y["side"]=="SELL")
        g=s*((m-q) if sell else (q-m))
        # sweep: a later print within 2 s, same leg and side, at a worse price for the maker
        sw=False;b=a+1
        while b<n and rows[b]["timestamp"]<=t+2:
            z=rows[b]
            if z["outcome_index"]==j and z["side"]==y["side"] and ((z["price"]<q-1e-9) if sell else (z["price"]>q+1e-9)): sw=True;break
            b+=1
        ev=x["ev"]
        add(("all",),s,g,q,ev)
        add(("phase","pre-game" if (g0 and t<g0) else "in-game" if g0 else "no clock"),s,g,q,ev)
        usd=s*q
        add(("size","a <$5" if usd<5 else "b $5-25" if usd<25 else "c $25-200" if usd<200 else "d >=$200"),s,g,q,ev)
        add(("sweep","sweep" if sw else "isolated"),s,g,q,ev)
        add(("phase x sweep",("pre" if (g0 and t<g0) else "in")+(" sweep" if sw else " isolated")),s,g,q,ev)
print("%-34s prints   shares  notional$  m5 c/share  m5 %% of notional  events"%"cell")
for k in sorted(agg):
    A=agg[k];print("%-34s %6d %9.0f %10.0f %+9.2f %+12.2f %7d"%(":".join(k),A[0],A[1],A[3],100*A[2]/A[1],100*A[2]/A[3],len(A[4])))
# our own fills, same metric, split by sweep on the tape
ours=defaultdict(lambda:[0,0.0,0.0])
for c,x,i,p,s,t in Q.fills(("actual",)):
    m=Q.mark(c,i,t+300)
    if m is None: continue
    T=Q.tape(c);a=bisect.bisect_left(T[0],t);b=bisect.bisect_right(T[0],t+2);sw=False
    for z in T[1][a:b]:
        qq=Q.sellpx(z,i)
        if qq is not None and qq<p-1e-9: sw=True;break
    for k in ("ours all","ours swept through within 2 s" if sw else "ours not swept"):
        O=ours[k];O[0]+=1;O[1]+=s;O[2]+=s*(m-p)
for k in sorted(ours): O=ours[k];print("%-34s %6d %9.0f %21.2f"%(k,O[0],O[1],100*O[2]/O[1]))
