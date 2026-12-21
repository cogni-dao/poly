import sys,os,math,datetime
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
R=Q.R;conds=Q.conds;FIT=Q.FIT;TEST=Q.TEST
import json
mk=json.load(open(Q.D+"/mk.json"))
vols=sorted((mk[c].get("volumeNum") or 0) for c in conds);v1=vols[len(vols)//3];v2=vols[2*len(vols)//3]
def keys(c,x,i,p,t):
    k=[("sport",(x["ev"] or "?").split("-")[0]),("type",x["typ"])]
    v=mk[c].get("volumeNum") or 0;k.append(("vol","1 low<%.0f"%v1 if v<v1 else ("2 mid" if v<v2 else "3 high>=%.0f"%v2)))
    k.append(("price","a <0.30" if p<0.3 else "b 0.30-0.50" if p<0.5 else "c 0.50-0.70" if p<0.7 else "d >=0.70"))
    if x["g"]:
        el=(t-x["g"])/60;k.append(("clock","a pre" if el<0 else "b 0-15m" if el<15 else "c 15-45m" if el<45 else "d 45-90m" if el<90 else "e 90m+"))
    h=datetime.datetime.fromtimestamp(t,datetime.UTC).hour;k.append(("hourUTC","%02d-%02d"%(h//6*6,h//6*6+6)))
    return k
cell=defaultdict(lambda:dict(n=0,sh=0,cost=0,m5=defaultdict(float),m30=0.0,st=defaultdict(float)))
for c,x,i,p,s,t in Q.fills(("actual",)):
    m5=Q.mark(c,i,t+300);m30=Q.mark(c,i,t+1800)
    for k in keys(c,x,i,p,t):
        C=cell[k];C["n"]+=1;C["sh"]+=s;C["cost"]+=s*p
        if m5 is not None: C["m5"][x["ev"]]+=s*(m5-p)
        if m30 is not None: C["m30"]+=s*(m30-p)
        C["st"][x["ev"]]+=s*(x["po"][i]-p)
def half(pe,S):
    v=[pe[e] for e in pe if e in S];n=len(v)
    if n<2: return n,0,0
    m=sum(v)/n;sd=math.sqrt(sum((a-m)**2 for a in v)/(n-1));return n,sum(v),(m/(sd/math.sqrt(n)) if sd else 0)
print("cells",sum(1 for k,C in cell.items() if C["n"]>=60))
print("%-28s fills  m5c/sh m30c/sh setc/sh | FIT ev m5$ t | TEST ev m5$ t | settle FIT$ TEST$ | pass"%"cell")
for k in sorted(cell):
    C=cell[k]
    if C["n"]<60: continue
    f=half(C["m5"],FIT);t=half(C["m5"],TEST);sf=half(C["st"],FIT);stt=half(C["st"],TEST)
    ok=f[1]>0 and t[1]>0 and f[0]>=20 and t[0]>=20
    print("%-28s %5d %+6.2f %+6.2f %+6.2f | %3d %+7.2f %+5.2f | %3d %+7.2f %+5.2f | %+7.2f %+7.2f | %s"%(k[0]+":"+k[1],C["n"],100*sum(C["m5"].values())/C["sh"],100*C["m30"]/C["sh"],100*sum(C["st"].values())/C["sh"],f[0],f[1],f[2],t[0],t[1],t[2],sf[1],stt[1],"PASS" if ok else ""))
