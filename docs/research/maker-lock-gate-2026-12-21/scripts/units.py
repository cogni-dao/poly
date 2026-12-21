"""units.py UNIVERSE_JSON TAPE_DIR OUT_JSON -- tape-only stage (no settlement read).
For each market, finds the first eligible maker-at-print opportunity in every state and its lock flags.
Spec: PREREGISTRATION.md. Prints counts of events/markets with an eligible opportunity (the holdout size rule)."""
import json,sys,os,gzip,bisect,itertools,collections
from common import t0,event_of
U,TD,OUT=sys.argv[1],sys.argv[2],sys.argv[3]
ms=json.load(open(U))
CAP=5.0;WIN=90*60;QLO,QHI=0.20,0.80;LOCKSUM=0.97
HOR={"3":180,"10":600,"30":1800,"inf":10**9}
TYPES=["moneyline","spreads","totals"]
FAMS="ABCDEF"
def maker(r):
    i=r["outcome_index"];p=r["price"]
    return (i,p) if r["side"]=="SELL" else (1-i,1-p)
def bins(typ,q,mins,gap,flow,cnt):
    b={"A":TYPES.index(typ),"B":0 if q<0.4 else 1 if q<0.6 else 2,"C":0 if mins<30 else 1 if mins<60 else 2}
    if gap is not None: b["D"]=0 if gap<=1e-9 else 1 if gap<=2+1e-9 else 2
    if flow is not None: b["E"]=0 if flow>=0.5 else 2 if flow<=-0.5 else 1
    b["F"]=0 if cnt<=1 else 1 if cnt<=5 else 2
    return b
def keys(b):
    ks=["all"]+[f"{f}{v}" for f,v in sorted(b.items())]
    fs=sorted(b)
    for f1,f2 in itertools.combinations(fs,2): ks.append(f"{f1}{b[f1]}&{f2}{b[f2]}")
    return ks
out={};stat=collections.Counter()
for cid,m in ms.items():
    path=f"{TD}/{cid}.json.gz"
    if not os.path.exists(path): stat["no_tape"]+=1; continue
    tp=json.load(gzip.open(path,"rt"))
    if tp["trunc"]: stat["truncated"]+=1; continue
    rows=list(reversed(tp["rows"])); rows.sort(key=lambda r:r["timestamp"])  # stable: API order reversed
    if not rows: stat["empty"]+=1; continue
    st=t0(m)
    ts=[r["timestamp"] for r in rows]
    ML=[maker(r) for r in rows]
    recs=[];first={};pc=collections.Counter();pall=0
    for a,r in enumerate(rows):
        t=ts[a]
        if not(st<=t<st+WIN): continue
        j,q=ML[a]
        if not(QLO<=q<=QHI): continue
        lo=bisect.bisect_left(ts,t)  # first idx with ts>=t -> prior prints are [0,lo)
        if lo>0:
            jb,qb=ML[lo-1];qprev=qb if jb==j else 1-qb;gap=(qprev-q)*100
        else: gap=None
        w0=bisect.bisect_left(ts,t-60)
        Sj=sum(rows[k]["size"] for k in range(w0,lo) if ML[k][0]==j);Sc=sum(rows[k]["size"] for k in range(w0,lo) if ML[k][0]!=j)
        flow=(Sj-Sc)/(Sj+Sc) if Sj+Sc>0 else None
        b=bins(m["sportsMarketType"],q,(t-st)/60,gap,flow,lo-w0)
        allk=keys(b);pall+=1
        for k in allk: pc[k]+=1
        ks=[k for k in allk if k not in first]
        if not ks: continue
        idx=len(recs);recs.append({"j":j,"q":q,"w":min(r["size"],CAP),"t":t-st,"b":b,"a":a})
        for k in ks: first[k]=idx
    if not recs: stat["no_opportunity"]+=1; continue
    hi=len(rows)
    for rc in recs:
        a=rc["a"];t=ts[a];c=1-rc["j"];lim=LOCKSUM-rc["q"]+1e-9;w=rc["w"];lk={}
        s0=bisect.bisect_right(ts,t)
        for name,h in HOR.items():
            tot=0.0;e=bisect.bisect_right(ts,t+h)
            for k in range(s0,e):
                jb,qb=ML[k]
                if jb==c and qb<=lim: tot+=min(rows[k]["size"],w)
            lk[name]=int(tot>=0.9*w-1e-12)
        rc["lock"]=lk;del rc["a"]
    out[cid]={"event":event_of(m),"type":m["sportsMarketType"],"recs":recs,"first":first,"pc":dict(pc),"pall":pall}
    stat["markets_with_unit"]+=1
json.dump(out,open(OUT,"w"))
ev={v["event"] for v in out.values()}
print(dict(stat),"events",len(ev))
