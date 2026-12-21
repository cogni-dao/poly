# T17: matched control. Our fills against other sell pressure in the same market and minute.
import sys,os,math,bisect
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
def st(d,S):
    v=[d[e] for e in d if e in S];n=len(v)
    if n<2: return (0.0,n,0.0)
    m=sum(v)/n;sd=math.sqrt(sum((a-m)**2 for a in v)/(n-1))
    return (m,n,m/(sd/math.sqrt(n)) if sd>0 else 0.0)
res={k:{"n":0,"ours":0.0,"ctl":0.0,"k":0,"ev":defaultdict(lambda:[0.0,0])} for k in "ABC"}
tot=0;oall=0.0
for c,x,i,p,s,t in Q.fills(("actual",)):
    m=Q.mark(c,i,t+300)
    if m is None: continue
    tot+=1;mine=m-p;oall+=mine
    ts,rows,_=Q.tape(c)
    a=bisect.bisect_left(ts,t-600);b=bisect.bisect_right(ts,t+600)
    acc={k:[] for k in "ABC"}
    for z in rows[a:b]:
        tz=z["timestamp"]
        for j in (0,1):
            q=Q.sellpx(z,j)
            if q is None or not(0.02<q<0.98): continue
            if j==i and tz==t: continue
            mz=Q.mark(c,j,tz+300)
            if mz is None: continue
            g=mz-q
            acc["A"].append(g)
            if j==i:
                acc["B"].append(g)
                if abs(q-p)<0.005 and abs(tz-t)>=10: acc["C"].append(g)
    for k in "ABC":
        if not acc[k]: continue
        R=res[k];cm=sum(acc[k])/len(acc[k])
        R["n"]+=1;R["ours"]+=mine;R["ctl"]+=cm;R["k"]+=len(acc[k])
        E=R["ev"][x["ev"]];E[0]+=mine-cm;E[1]+=1
print("our fills with a 5-minute mark: %d, mark5 %+.2f c a share"%(tot,100*oall/tot))
print("%-3s fills  ctl prints  ours c/sh  control c/sh  gap c/sh | gap per fill by event: FIT mean t n | TEST mean t n"%"ctl")
for k in "ABC":
    R=res[k];n=R["n"]
    pe={e:100*v[0]/v[1] for e,v in R["ev"].items()}
    f=st(pe,Q.FIT);u=st(pe,Q.TEST)
    print("%-3s %5d %10d %+9.2f %+12.2f %+9.2f | %+6.2f t%+5.2f n%d | %+6.2f t%+5.2f n%d"%(k,n,R["k"],100*R["ours"]/n,100*R["ctl"]/n,100*(R["ours"]-R["ctl"])/n,f[0],f[2],f[1],u[0],u[2],u[1]))
