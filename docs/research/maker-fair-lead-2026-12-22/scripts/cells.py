# Research 2 (task.1791071222, PREREGISTRATION.txt): 9 pre-registered withhold cells on the production maker's real fills.
# Usage: python3 -I cells.py DATA_DIR   (act.json, mk.json, events.json, tapes/ from pull.py, pulltapes.py, pullsib.py)
import json,sys,math,gzip,bisect,datetime
from collections import defaultdict
D=sys.argv[1]
act=json.load(open(D+"/act.json")); mk=json.load(open(D+"/mk.json")); evs=json.load(open(D+"/events.json"))
def payout(m):
    if not m or not m.get("closed"): return None
    try: op=[float(x) for x in json.loads(m["outcomePrices"])]
    except Exception: return None
    return op if len(op)==2 and abs(sum(op)-1)<1e-6 else None
tr=sorted([r for r in act["rows"] if r["type"]=="TRADE" and r["side"]=="BUY"],key=lambda r:(r["timestamp"],r["transaction_hash"] or ""))
fills=[];evfirst={}
for r in tr:
    c=r["condition_id"].lower(); m=mk.get(c)
    if payout(m) is None: continue
    e=r["event_slug"] or c
    fills.append(dict(c=c,e=e,i=r["outcome_index"],p=r["price"],s=r["size"],t=r["timestamp"],typ=m.get("sportsMarketType") or "?",
                      outs=json.loads(m["outcomes"]) if m.get("outcomes") else None))
    evfirst[e]=min(evfirst.get(e,1e18),r["timestamp"])
order=sorted(evfirst,key=lambda e:evfirst[e]); half=len(order)//2
FIT=set(order[:half]); TEST=set(order[half:])
tapes={}
def tape(c):
    if c not in tapes:
        try: d=json.load(gzip.open(f"{D}/tapes/{c}.json.gz"))
        except Exception: d=None
        if not d or not d["rows"]: tapes[c]=None
        else:
            rows=sorted(d["rows"],key=lambda x:x["timestamp"]); tapes[c]=([x["timestamp"] for x in rows],rows)
    return tapes[c]
def imp(x,i): return x["price"] if x["outcome_index"]==i else 1-x["price"]
def mark(c,i,t):
    T=tape(c)
    if not T: return None
    k=bisect.bisect_right(T[0],t)-1
    return imp(T[1][k],i) if k>=0 else None
def flow(c,i,t0,t1):
    T=tape(c)
    if not T: return 0.0
    a=bisect.bisect_right(T[0],t0); b=bisect.bisect_right(T[0],t1); f=0.0
    for x in T[1][a:b]:
        buy_i=(x["outcome_index"]==i and x["side"]=="BUY") or (x["outcome_index"]!=i and x["side"]=="SELL")
        f+=x["size"] if buy_i else -x["size"]
    return f
def drift(c,i,t,W):
    a=mark(c,i,t-1); b=mark(c,i,t-1-W)
    return None if a is None or b is None else a-b
def lastjump(c,i,t):
    T=tape(c)
    if not T: return None
    k=bisect.bisect_right(T[0],t-1)
    last=None; lo=0
    for j in range(k):
        while T[0][lo]<T[0][j]-5: lo+=1
        if abs(imp(T[1][j],i)-imp(T[1][lo],i))>=0.03-1e-9: last=T[0][j]
    return last
# siblings: same event, moneyline <-> spreads, matched by outcome name
sib=defaultdict(list)
for slug,ms in evs.items():
    for m in ms or []:
        if m.get("sportsMarketType") in ("moneyline","spreads") and m.get("conditionId"):
            try: outs=json.loads(m["outcomes"])
            except Exception: continue
            sib[slug].append((m["conditionId"].lower(),m["sportsMarketType"],outs))
def sibdrift(f,W):
    if f["typ"] not in ("moneyline","spreads") or not f["outs"]: return None
    team=f["outs"][f["i"]]; ds=[]
    for c,typ,outs in sib.get(f["e"],[]):
        if c==f["c"] or typ==f["typ"] or team not in outs: continue
        d=drift(c,outs.index(team),f["t"],W)
        if d is not None: ds.append(d)
    return sum(ds)/len(ds) if ds else None
for f in fills:
    m5=mark(f["c"],f["i"],f["t"]+300); f["m5"]=None if m5 is None else 100*(m5-f["p"])
    f["flow60"]=flow(f["c"],f["i"],f["t"]-61,f["t"]-1); f["flow300"]=flow(f["c"],f["i"],f["t"]-301,f["t"]-1)
    for W in (60,300,900): f[f"d{W}"]=drift(f["c"],f["i"],f["t"],W)
    for W in (60,300):
        sd=sibdrift(f,W); od=f[f"d{W}"]
        f[f"sib{W}"]=None if sd is None or od is None else sd-od
    lj=lastjump(f["c"],f["i"],f["t"]); f["sincejump"]=None if lj is None else f["t"]-lj
CELLS=[("F1 flow60>=0",lambda f:f["flow60"]>=0),("F1 flow300>=0",lambda f:f["flow300"]>=0),
       ("F2 drift60>=0",lambda f:f["d60"] is None or f["d60"]>=-1e-9),("F2 drift300>=0",lambda f:f["d300"] is None or f["d300"]>=-1e-9),
       ("F2 drift900>=0",lambda f:f["d900"] is None or f["d900"]>=-1e-9),
       ("F3 sib60>=0",lambda f:f["sib60"] is None or f["sib60"]>=-1e-9),("F3 sib300>=0",lambda f:f["sib300"] is None or f["sib300"]>=-1e-9),
       ("F4 jump>=120s",lambda f:f["sincejump"] is None or f["sincejump"]>=120),("F4 jump>=600s",lambda f:f["sincejump"] is None or f["sincejump"]>=600)]
def pooled(fs):
    v=[f for f in fs if f["m5"] is not None]; sh=sum(f["s"] for f in v)
    return (sum(f["s"]*f["m5"] for f in v)/sh if sh else float("nan")),len(v)
def evdiff(keep,S):
    # per event: share-weighted kept-fill markout minus actual, c a share; events with no kept fill count 0 gain
    by=defaultdict(list)
    for f in fills:
        if f["e"] in S and f["m5"] is not None: by[f["e"]].append(f)
    d=[]
    for e,fs in by.items():
        k=[f for f in fs if keep(f)]; a,_=pooled(fs)
        d.append((pooled(k)[0]-a) if k else 0.0)
    n=len(d); m=sum(d)/n; sd=math.sqrt(sum((x-m)**2 for x in d)/(n-1))
    return m,m/(sd/math.sqrt(n)),n
def best3drop(keep,S):
    by=defaultdict(list)
    for f in fills:
        if f["e"] in S and f["m5"] is not None and keep(f): by[f["e"]].append(f)
    tot={e:sum(f["s"]*f["m5"] for f in fs) for e,fs in by.items()}
    drop=set(sorted(tot,key=lambda e:-tot[e])[:3])
    return pooled([f for e,fs in by.items() if e not in drop for f in fs])[0]
print("RESEARCH 2: CHOOSES AN EXPERIMENT, NEVER JUDGES A PRESET")
print(f"fills {len(fills)} resolved on {len({f['c'] for f in fills})} conditions; events {len(order)}; FIT {len(FIT)} events, TEST {len(TEST)}")
import os
print(f"sibling tapes on disk: {sum(1 for c,_,_ in (x for v in sib.values() for x in v) if os.path.exists(D+'/tapes/'+c+'.json.gz'))} moneyline/spread conditions with a tape")
for name,S in (("FIT",FIT),("TEST",TEST)):
    fs=[f for f in fills if f["e"] in S]; a,n=pooled(fs)
    print(f"\n== {name}: actual (T0) fills {len(fs)}, 5-min markout {a:.2f} c/sh (n {n})")
    print("cell              | kept (share) | 5-min c/sh (n) | kept-actual by event (t, events) | ex-best-3 | pass parts")
    for cname,keep in CELLS:
        k=[f for f in fs if keep(f)]; km,kn=pooled(k); dm,dt,de=evdiff(keep,S); b3=best3drop(keep,S)
        parts=f"a{'Y' if km>=0 else 'n'} b{'Y' if dm>0 and (name=='FIT' or dt>=2.0) else 'n'} c{'Y' if len(k)>=0.3*len(fs) else 'n'} d{'Y' if (name=='FIT' or b3>=0) else 'n'}"
        print(f"{cname:17s} | {len(k):4d} ({len(k)/len(fs):.2f}) | {km:6.2f} ({kn}) | {dm:+.2f} (t {dt:+.2f}, {de}) | {b3:6.2f} | {parts}")
print("\nDescriptive: 5-min markout by quintile of each signal (all fills with the signal)")
for key in ("flow60","flow300","d60","d300","d900","sib60","sib300","sincejump"):
    for name,S in (("FIT",FIT),("TEST",TEST)):
        v=sorted([f for f in fills if f["e"] in S and f[key] is not None and f["m5"] is not None],key=lambda f:f[key])
        if len(v)<10: print(f"  {key} {name}: n {len(v)}"); continue
        q=[v[j*len(v)//5:(j+1)*len(v)//5] for j in range(5)]
        print(f"  {key:9s} {name:4s} n {len(v):4d}: "+"  ".join(f"q{j+1} {pooled(x)[0]:+.2f}" for j,x in enumerate(q)))
