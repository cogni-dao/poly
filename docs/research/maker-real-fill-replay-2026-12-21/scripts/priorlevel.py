# T18: withhold by what the tape showed before the fill (prior prints at our level; new low).
import sys,os,math,bisect
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
cells=defaultdict(lambda:{"n":0,"sh":0.0,"m5":defaultdict(float),"settle":defaultdict(float)})
for c,x,i,p,s,t in Q.fills(("actual",)):
    ts,rows,_=Q.tape(c)
    a=bisect.bisect_left(ts,t-600);b=bisect.bisect_left(ts,t)
    lvl=0;lo=None
    for z in rows[a:b]:
        q=Q.sellpx(z,i)
        if q is None: continue
        if z["timestamp"]<=t-1: lo=q if lo is None else min(lo,q)
        if abs(q-p)<0.005 and z["timestamp"]<=t-10: lvl+=1
    ka="a prior at level: "+("0" if lvl==0 else "1-2" if lvl<3 else "3+")
    kb="b "+("no prior print" if lo is None else "new low" if p<lo-1e-9 else "not new low")
    m=Q.mark(c,i,t+300)
    for k in ("actual",ka,kb):
        C=cells[k];C["n"]+=1;C["sh"]+=s
        C["settle"][x["ev"]]+=s*(x["po"][i]-p)
        if m is not None: C["m5"][x["ev"]]+=s*(m-p)
base=cells["actual"]["settle"];bf=Q.st(base,Q.FIT)[0];bt=Q.st(base,Q.TEST)[0]
print("%-26s fills | m5 c/sh  FIT usd  t     TEST usd  t    TEST ex3 | settle FIT  TEST  (actual %+.2f %+.2f) | pass"%("cell",bf,bt))
for k in sorted(cells):
    C=cells[k];f=Q.st(C["m5"],Q.FIT);u=Q.st(C["m5"],Q.TEST);sf=Q.st(C["settle"],Q.FIT)[0];su=Q.st(C["settle"],Q.TEST)[0]
    ok=f[0]>0 and u[0]>0 and u[3]>0 and sf>=bf and su>=bt
    print("%-26s %5d | %+6.2f %+8.2f %+5.2f %+8.2f %+5.2f %+8.2f | %+8.2f %+8.2f | %s"%(k,C["n"],100*sum(C["m5"].values())/C["sh"],f[0],f[2],u[0],u[2],u[3],sf,su,"PASS" if ok else "fail"))
