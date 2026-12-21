import json,sys,gzip,bisect,math,datetime,random
from collections import defaultdict
D=sys.argv[1]
act=json.load(open(D+"/act.json")); mk=json.load(open(D+"/mk.json"))
now=act["now"]; W7=now-7*86400
tr=[r for r in act["rows"] if r["type"]=="TRADE" and r["timestamp"]>=W7]
print("window",datetime.datetime.utcfromtimestamp(W7),"->",datetime.datetime.utcfromtimestamp(now),"UTC; BUY fills",len(tr),"cost %.2f"%sum(r["usdc_size"] for r in tr))
other=[r for r in act["rows"] if r["type"] not in("TRADE","REDEEM")]; print("non trade/redeem rows",len(other))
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
byc=defaultdict(list)
for r in tr: byc[r["condition_id"].lower()].append(r)
tapes={}
def tape(c):
    if c not in tapes:
        try: rows=json.load(gzip.open(f"{D}/tapes/{c}.json.gz"))["rows"]
        except Exception: rows=[]
        rows=sorted(rows,key=lambda x:x["timestamp"])
        tapes[c]=([x["timestamp"] for x in rows],rows)
    return tapes[c]
def imp(x,i): return x["price"] if x["outcome_index"]==i else 1-x["price"]
def px_at(c,i,t):
    ts,rows=tape(c); k=bisect.bisect_right(ts,t)-1
    return imp(rows[k],i) if k>=0 else None
res=[];unres=0;unres_cost=0
H=[60,300,1800,7200]
fills=[]
for c,rs in byc.items():
    m=mk.get(c); po=payout(m)
    if po is None: unres+=1; unres_cost+=sum(r["usdc_size"] for r in rs); continue
    sh=[0,0];co=[0,0]
    for r in rs: sh[r["outcome_index"]]+=r["size"]; co[r["outcome_index"]]+=r["size"]*r["price"]
    cost=sum(co); pnl=sh[0]*po[0]+sh[1]*po[1]-cost
    mm=min(sh); two=mm>0
    vw=[co[i]/sh[i] if sh[i] else 0 for i in (0,1)]
    matched=mm*(1-vw[0]-vw[1]) if two else 0
    hv=0 if sh[0]>=sh[1] else 1
    resid=(sh[hv]-mm)*(po[hv]-vw[hv])
    typ=m.get("sportsMarketType") or "?"
    g=t0(m)
    res.append(dict(c=c,cost=cost,pnl=pnl,two=two,matched=matched,resid=resid,mm=mm,un=sh[hv]-mm,paircost=vw[0]+vw[1] if two else None,typ=typ,ev=rs[0]["event_slug"],hvp=vw[hv],hvwin=po[hv],sport=(rs[0]["event_slug"] or "?").split("-")[0],g=g))
    for r in rs:
        i=r["outcome_index"];p=r["price"];t=r["timestamp"]
        mo=[]
        for h in H:
            q=px_at(c,i,t+h); mo.append((q-p) if q is not None else None)
        fills.append(dict(c=c,i=i,p=p,t=t,s=r["size"],set=po[i]-p,mo=mo,typ=typ,ev=rs[0]["event_slug"],el=(t-g)/60 if g else None))
def S(k,f=lambda x:True): return sum(x[k] for x in res if f(x))
n=len(res);cost=S("cost");pnl=S("pnl")
print(f"\nresolved markets {n} (events {len({x['ev'] for x in res})}) cost {cost:.2f} pnl {pnl:.2f} roi {100*pnl/cost:.2f}% | unresolved {unres} cost {unres_cost:.2f}")
print(f"matched-pair margin {S('matched'):.2f} on {S('mm'):.0f} pairs, pair cost {1-S('matched')/max(S('mm'),1):.4f}")
print(f"unmatched residual {S('resid'):.2f} on {S('un'):.0f} shares; of which one-sided mkts {S('resid',lambda x:not x['two']):.2f} ({sum(1 for x in res if not x['two'])} mkts, cost {S('cost',lambda x:not x['two']):.2f}); two-sided excess {S('resid',lambda x:x['two']):.2f}")
print(f"two-sided mkts {sum(1 for x in res if x['two'])} pnl {S('pnl',lambda x:x['two']):.2f} cost {S('cost',lambda x:x['two']):.2f}")
tot_sh=S('mm')*2+S('un'); print(f"unmatched share of filled shares {100*S('un')/tot_sh:.1f}%")
# pair cost distribution
pc=sorted(x["paircost"] for x in res if x["two"])
print("pair cost pctl 10/25/50/75/90:",[round(pc[int(len(pc)*q)],3) for q in (.1,.25,.5,.75,.9)],"share<=0.97: %.0f%%"%(100*sum(1 for v in pc if v<=0.97)/len(pc)),"share>1.00: %.0f%%"%(100*sum(1 for v in pc if v>1.0)/len(pc)))
def grp(key,title):
    g=defaultdict(lambda:[0,0,0,0,0])
    for x in res:
        a=g[key(x)];a[0]+=1;a[1]+=x["cost"];a[2]+=x["pnl"];a[3]+=x["matched"];a[4]+=x["resid"]
    print(f"\n{title:22s}    n    cost     pnl   roi%  matched   resid")
    for k,a in sorted(g.items(),key=lambda kv:kv[1][2]):
        print(f"{str(k):22s} {a[0]:4d} {a[1]:7.1f} {a[2]:7.2f} {100*a[2]/a[1]:6.1f} {a[3]:8.2f} {a[4]:7.2f}")
grp(lambda x:x["typ"],"market type")
grp(lambda x:"two" if x["two"] else "one-sided","sidedness")
def pb(p): return "<0.30" if p<0.3 else "0.30-0.45" if p<0.45 else "0.45-0.55" if p<0.55 else "0.55-0.70" if p<0.7 else ">=0.70"
print("\nunmatched residual by heavy-leg avg price (markets with unmatched>0)")
g=defaultdict(lambda:[0,0,0,0])
for x in res:
    if x["un"]>0:
        a=g[pb(x["hvp"])];a[0]+=1;a[1]+=x["un"]*x["hvp"];a[2]+=x["resid"];a[3]+=x["hvwin"]
for k in ("<0.30","0.30-0.45","0.45-0.55","0.55-0.70",">=0.70"):
    a=g[k]
    if a[0]: print(f"{k:10s} n {a[0]:3d} unmatched cost {a[1]:7.1f} resid {a[2]:7.2f} roi {100*a[2]/a[1]:6.1f}% win rate {100*a[3]/a[0]:4.0f}%")
# top losers
print("\nworst 8 markets:")
for x in sorted(res,key=lambda x:x["pnl"])[:8]: print(f"  {x['pnl']:7.2f} cost {x['cost']:6.1f} two={x['two']} un={x['un']:.0f}@{x['hvp']:.2f} {x['typ']:10s} {mk[x['c']]['slug']}")
srt=sorted(x["pnl"] for x in res); print("pnl excluding worst 5 markets: %.2f ; excluding best 5: %.2f"%(pnl-sum(srt[:5]),pnl-sum(srt[-5:])))
# event cluster t
ev=defaultdict(float)
for x in res: ev[x["ev"]]+=x["pnl"]
v=list(ev.values()); mu=sum(v)/len(v); sd=(sum((a-mu)**2 for a in v)/(len(v)-1))**.5
print(f"per-event mean {mu:.3f} sd {sd:.2f} n {len(v)} t {mu/(sd/len(v)**.5):.2f}")
# markout horizons in USDC (per fill, shares-weighted)
print("\nfills in resolved markets",len(fills),"shares",sum(f["s"] for f in fills))
lab=["60s","5m","30m","2h"]
for j,l in enumerate(lab):
    ff=[f for f in fills if f["mo"][j] is not None]
    usd=sum(f["s"]*f["mo"][j] for f in ff); c=sum(f["s"]*f["p"] for f in ff)
    mc=defaultdict(list)
    for f in ff: mc[f["ev"]].append(f["mo"][j]*100)
    m=[sum(a)/len(a) for a in mc.values()]; mu=sum(m)/len(m); sd=(sum((a-mu)**2 for a in m)/(len(m)-1))**.5
    print(f"markout {l:4s}: {usd:8.2f} USDC ({100*usd/c:6.2f}% of cost), mean {sum(f['mo'][j] for f in ff)/len(ff)*100:6.2f}c/fill, event-clustered {mu:.2f}c t {mu/(sd/len(m)**.5):.2f} n_ev {len(m)}")
usd=sum(f["s"]*f["set"] for f in fills); print(f"settlement  : {usd:8.2f} USDC ({100*usd/sum(f['s']*f['p'] for f in fills):.2f}% of cost)")
# elapsed-time buckets
print("\nsettled pnl by minutes since game start at fill")
g=defaultdict(lambda:[0,0,0])
for f in fills:
    e=f["el"]; k="unknown" if e is None else "<0" if e<0 else "0-30" if e<30 else "30-60" if e<60 else "60-90" if e<90 else "90-150" if e<150 else ">=150"
    a=g[k];a[0]+=1;a[1]+=f["s"]*f["p"];a[2]+=f["s"]*f["set"]
for k in ("<0","0-30","30-60","60-90","90-150",">=150","unknown"):
    a=g[k]
    if a[0]: print(f"{k:8s} fills {a[0]:4d} cost {a[1]:7.1f} pnl {a[2]:7.2f} roi {100*a[2]/a[1]:6.1f}%")
print("\nsettled pnl by fill price")
g=defaultdict(lambda:[0,0,0])
for f in fills:
    a=g[pb(f["p"])];a[0]+=1;a[1]+=f["s"]*f["p"];a[2]+=f["s"]*f["set"]
for k in ("<0.30","0.30-0.45","0.45-0.55","0.55-0.70",">=0.70"):
    a=g[k]
    if a[0]: print(f"{k:10s} fills {a[0]:4d} cost {a[1]:7.1f} pnl {a[2]:7.2f} roi {100*a[2]/a[1]:6.1f}%")
# first-passage: after each market's FIRST fill, does the tape later print our token's implied price >= p+d (pair lock at <=1-d available to a taker; a resting complement bid at 1-p-d would be traded through)
print("\nfirst-passage after FIRST fill of each market (tape prints strictly after fill, until tape end)")
first={}
for f in sorted(fills,key=lambda f:f["t"]):
    first.setdefault(f["c"],f)
for d in (0.01,0.02,0.03,0.04,0.05):
    hit=0;n=0;loss=0;tt=[];bench=0;win_miss=0
    for c,f in first.items():
        ts,rows=tape(c); k=bisect.bisect_right(ts,f["t"])
        n+=1; bench+=f["p"]/(f["p"]+d); h=None
        for x in rows[k:]:
            if imp(x,f["i"])>=f["p"]+d+1e-9: h=x["timestamp"];break   # strictly through p+d
        if h: hit+=1; tt.append(h-f["t"])
        else: loss+=f["set"]; win_miss+= 1 if f["set"]>0 else 0
    tt.sort(); miss=n-hit
    print(f"  swing +{int(d*100)}c traded through: {hit}/{n} = {100*hit/n:.1f}% (martingale bench {100*bench/n:.1f}%), median wait {tt[len(tt)//2]/60 if tt else 0:.1f} min, p90 {tt[int(len(tt)*.9)]/60 if tt else 0:.0f} min; misses {miss}: mean settle {100*loss/max(miss,1):.1f}c/share, {win_miss} won anyway; EV/share if exit at +d on hit, hold on miss: {100*(hit*d+loss)/n:.2f}c")
# same, bucketed for d=0.03 by first-fill price and by market type
def fp(sel,d=0.03):
    hit=n=0;loss=0
    for c,f in first.items():
        if not sel(f): continue
        ts,rows=tape(c); k=bisect.bisect_right(ts,f["t"]); n+=1
        if any(imp(x,f["i"])>=f["p"]+d+1e-9 for x in rows[k:]): hit+=1
        else: loss+=f["set"]
    return n,hit,loss
print("  +3c by first-fill price / type / elapsed:")
for k in ("<0.30","0.30-0.45","0.45-0.55","0.55-0.70",">=0.70"):
    n_,h,l=fp(lambda f:pb(f["p"])==k)
    if n_: print(f"    price {k:10s} {h}/{n_} = {100*h/n_:.0f}%  EV {100*(h*0.03+l)/n_:.2f}c")
for k in sorted({f["typ"] for f in first.values()}):
    n_,h,l=fp(lambda f:f["typ"]==k)
    if n_>=5: print(f"    type {k:12s} {h}/{n_} = {100*h/n_:.0f}%  EV {100*(h*0.03+l)/n_:.2f}c")
for lo,hi in ((-1e9,15),(15,45),(45,90),(90,1e9)):
    n_,h,l=fp(lambda f:f["el"] is not None and lo<=f["el"]<hi)
    if n_: print(f"    elapsed {lo if lo>-1e8 else '-inf'}..{hi if hi<1e8 else 'inf'} min {h}/{n_} = {100*h/n_:.0f}%  EV {100*(h*0.03+l)/n_:.2f}c")
json.dump(dict(res=res),open(D+"/res.json","w"))
