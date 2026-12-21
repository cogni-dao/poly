import json,sys,math,datetime
from collections import defaultdict
D=sys.argv[1]
act=json.load(open(D+"/act.json")); mk=json.load(open(D+"/mk.json"))
def payout(m):
    if not m or not m.get("closed"): return None
    try: op=[float(x) for x in json.loads(m["outcomePrices"])]
    except Exception: return None
    if len(op)!=2 or abs(sum(op)-1)>1e-6: return None
    return op
def t0(m):
    s=m.get("gameStartTime")
    if not s: return None
    s=s.replace(" ","T")
    if s.endswith("+00"): s+=":00"
    try: return int(datetime.datetime.fromisoformat(s).timestamp())
    except Exception: return None
tr=sorted([r for r in act["rows"] if r["type"]=="TRADE" and r["side"]=="BUY"],key=lambda r:(r["timestamp"],r["transaction_hash"] or ""))
byc=defaultdict(list)
for r in tr: byc[r["condition_id"].lower()].append(r)
conds={}
for c,rs in byc.items():
    m=mk.get(c); po=payout(m)
    if po is None: continue
    conds[c]=dict(po=po,rs=rs,ev=rs[0]["event_slug"] or c,typ=(m.get("sportsMarketType") or "?"),g=t0(m),first=rs[0]["timestamp"])
evfirst={}
for c,x in conds.items(): evfirst[x["ev"]]=min(evfirst.get(x["ev"],1e18),x["first"])
evs=sorted(evfirst,key=lambda e:evfirst[e]); half=len(evs)//2
FIT=set(evs[:half]); TEST=set(evs[half:])
INF=1e9
def run(rule,cfilter=None):
    """rule: cap, U, H (None=no cap,'off'), band (lo,hi) or None, tfilter fn(elapsed_min)->bool or None"""
    cap=rule.get("cap",INF);U=rule.get("U",INF);H=rule.get("H",None);band=rule.get("band");tf=rule.get("tf")
    pe=defaultdict(float);kept=0;cost=0.0;mk_n=0;hedge_kept=0
    for c,x in conds.items():
        if cfilter and not cfilter(x): continue
        sh=[0.0,0.0];co=[0.0,0.0];pnl=0.0;k=0
        for r in x["rs"]:
            i=r["outcome_index"];p=r["price"];s=r["size"];o=1-i
            n=sh[i]-sh[o]
            if n>=-1e-9:  # risk increasing
                hv=co[i]/sh[i] if sh[i]>0 else 0.0
                ok=(n<cap-1e-9) and (n*hv+s*p<=U+1e-9)
                if ok and band: ok=(band[0]-1e-9<=p<=band[1]+1e-9)
                if ok and tf:
                    el=(r["timestamp"]-x["g"])/60 if x["g"] else None
                    ok=(el is not None) and tf(el)
            else:
                hv=co[o]/sh[o]
                ok=(H is None) or (H!="off" and p<=H-hv+1e-9)
                if ok: hedge_kept+=1
            if ok:
                sh[i]+=s;co[i]+=s*p;pnl+=s*(x["po"][i]-p);k+=1
        if k: mk_n+=1
        kept+=k;cost+=sum(co);pe[x["ev"]]+=pnl
    return pe,dict(kept=kept,cost=cost,markets=mk_n,hedges=hedge_kept)
def stats(pe,S,base=None):
    v=[pe.get(e,0.0)-(base.get(e,0.0) if base else 0.0) for e in S]
    n=len(v);m=sum(v)/n;sd=math.sqrt(sum((a-m)**2 for a in v)/(n-1)) if n>1 else 0
    se=sd/math.sqrt(n) if n else 0;t=m/se if se else 0
    ex3=sum(sorted(v)[:-3]) if n>3 else 0
    return dict(n=n,sum=sum(v),mean=m,t=t,ex3=ex3,nz=sum(1 for a in v if abs(a)>1e-12))
def show(name,rule,cfilter=None,base=None):
    pe,info=run(rule,cfilter)
    out=[name.ljust(34)]
    out.append("fills %4d hedge %4d mkts %3d cost %8.2f"%(info["kept"],info["hedges"],info["markets"],info["cost"]))
    for lab,S in (("FIT",FIT),("TEST",TEST)):
        s=stats(pe,S); d=stats(pe,S,base) if base is not None else None
        out.append("| %s n %3d(nz %3d) net %+8.2f /ev %+6.3f t %+5.2f ex3 %+8.2f"%(lab,s["n"],s["nz"],s["sum"],s["mean"],s["t"],s["ex3"])+(" dAct %+7.2f t %+5.2f"%(d["sum"],d["t"]) if d else ""))
    tot=sum(pe.values()); out.append("| ALL net %+8.2f roc %+6.2f%%"%(tot,100*tot/info["cost"] if info["cost"] else 0))
    print(" ".join(out)); return pe,info
if __name__=="__main__":
    print("events",len(evs),"fit",len(FIT),"test",len(TEST),"conditions",len(conds),"fills",sum(len(x["rs"]) for x in conds.values()))
    print("fit window",datetime.datetime.fromtimestamp(evfirst[evs[0]],datetime.UTC),"->",datetime.datetime.fromtimestamp(evfirst[evs[half-1]],datetime.UTC),"| test ->",datetime.datetime.fromtimestamp(evfirst[evs[-1]],datetime.UTC))
    base,_=show("T0 actual",{})
    print("-- T1"); show("T1 rev40 cap5 U2 hedge off",{"cap":5,"U":2,"H":"off"},base=base)
    print("-- T2 entry-cap ladder, hedge off")
    for U in (1.0,1.5,2.5,3.0,5.0): show("T2 cap5 U%.1f off"%U,{"cap":5,"U":U,"H":"off"},base=base)
    print("-- T3 hedge ladder at U2")
    for H in (0.90,0.95,0.97,0.99,1.01,None): show("T3 cap5 U2 H%s"%H,{"cap":5,"U":2,"H":H},base=base)
    print("-- T4 hedge ladder at U20")
    for H in ("off",0.90,0.95,0.97,0.99,1.01,None): show("T4 cap5 U20 H%s"%H,{"cap":5,"U":20,"H":H},base=base)
    print("-- T5 entry band, hedge off")
    for b in ((0.40,0.60),(0.60,1.00),(0.20,0.40),(0.0,0.20),(0.30,0.40)): show("T5 cap5 band %.2f-%.2f off"%b,{"cap":5,"H":"off","band":b},base=base)
    print("-- T6 cap 10")
    for H in (None,0.97): show("T6 cap10 U20 H%s"%H,{"cap":10,"U":20,"H":H},base=base)
