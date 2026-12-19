import json,gzip,os,collections,random,math,sys
W0=0.0
OUR="0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
pm={o["cid"]:o for o in json.load(open("pm.json"))}
mk=json.load(open("mk.json")); fees=json.load(open("fees.json"))
fills=[r for r in json.load(open("fills.json")) if r["condition_id"].lower() in pm]
by=collections.defaultdict(list)
for r in fills: by[r["condition_id"].lower()].append(r)
src=collections.Counter(); trunc=0; ourtaker=0
def reveals(c):
    global trunc,ourtaker
    t=json.load(gzip.open(f"tapes/{c}.json.gz","rt")); trunc+=t["trunc"]
    ev={0:[],1:[]}  # ev[j] = (ts, ask on leg j)
    for p in t["rows"]:
        if p["proxy_wallet"].lower()==OUR: ourtaker+=1; continue
        i=int(p["outcome_index"])
        if p["side"]=="BUY": ev[i].append((p["timestamp"],p["price"]))
        else: ev[1-i].append((p["timestamp"],1-p["price"]))
    for j in ev: ev[j].sort()
    return ev
def ask_at(ev,tau,p_open):
    after=[a for ts,a in ev if tau<=ts<=tau+120]
    if after:
        ts0=min(ts for ts,a in ev if tau<=ts<=tau+120)
        src["after"]+=1; return min(a for ts,a in ev if ts==ts0)
    before=[(ts,a) for ts,a in ev if tau-120<=ts<tau]
    if before: src["before"]+=1; return before[-1][1]
    src["fallback"]+=1; return min(0.99,1-p_open+0.01)
def fee(a,r): return r*a*(1-a)
WS=[0,60,300]
per=[]  # per market results
for c,rows in by.items():
    rows.sort(key=lambda r:r["timestamp"])
    m=mk[c]; op=[float(x) for x in json.loads(m["outcomePrices"])]
    r_fee=fees[c]["r"]; ev=reveals(c)
    q={0:[],1:[]}; lots=[]
    for f in rows:
        i=int(f["outcome_index"]); s=f["size"]; t=f["timestamp"]; p=f["price"]
        while s>1e-9 and q[1-i]:
            lot=q[1-i][0]; m_=min(s,lot["rem"])
            lot["segs"].append((t,p,m_)); lot["rem"]-=m_; s-=m_
            if lot["rem"]<=1e-9: q[1-i].pop(0)
        if s>1e-9:
            lot={"t":t,"p":p,"leg":i,"sh":s,"rem":s,"segs":[]}; q[i].append(lot); lots.append(lot)
    actual=sum(op[f["outcome_index"]]*f["size"]-f["price"]*f["size"] for f in rows)
    wait=0; take={(w,k):0.0 for w in WS for k in ("print","opt")}; nopen=0; hedged={w:0 for w in WS}
    for L in lots:
        p=L["p"]; i=L["leg"]; nopen+=L["sh"]
        wait+=sum((1-p-pc)*sh for _,pc,sh in L["segs"])+L["rem"]*(op[i]-p)
        for w in WS:
            kept=[(tc,pc,sh) for tc,pc,sh in L["segs"] if tc<=L["t"]+w]
            kp=sum((1-p-pc)*sh for _,pc,sh in kept); h=L["sh"]-sum(sh for *_,sh in kept)
            hedged[w]+=h
            if h>1e-9:
                a=ask_at(ev[1-i],L["t"]+max(w,5),p)
                take[(w,"print")]+=kp+h*(1-p-a-fee(a,r_fee))
                ao=1-p
                take[(w,"opt")]+=kp+h*(1-p-ao-fee(ao,r_fee))
            else:
                take[(w,"print")]+=kp; take[(w,"opt")]+=kp
    assert abs(wait-actual)<1e-6,(c,wait,actual)
    per.append(dict(cid=c,ev=rows[0].get("event_slug") or c,t=rows[0]["timestamp"],cost=sum(f["price"]*f["size"] for f in rows),wait=wait,take=take,nopen=nopen,hedged=hedged,two=pm[c]["two"]))
print(f"markets {len(per)} events {len({p['ev'] for p in per})} fills {len(fills)} trunc_tapes {trunc} our_taker_prints {ourtaker}")
print("ask source",dict(src))
tw=sum(p["wait"] for p in per); cost=sum(p["cost"] for p in per)
print(f"WAIT (actual) pnl {tw:.2f} on cost {cost:.1f}  open shares {sum(p['nopen'] for p in per):.0f}")
tmin=min(p["t"] for p in per); tmax=max(p["t"] for p in per); mid=(tmin+tmax)/2
random.seed(5010)
def boot(rows,key):
    g=collections.defaultdict(float)
    for p in rows: g[p["ev"]]+=key(p)
    v=list(g.values()); n=len(v); tot=sum(v); bs=[]
    for _ in range(2000): bs.append(sum(v[random.randrange(n)] for _ in range(n)))
    bs.sort(); return tot,bs[50],bs[1949],n
def tstat(x):
    n=len(x); mu=sum(x)/n; sd=math.sqrt(sum((a-mu)**2 for a in x)/(n-1)); return mu/(sd/math.sqrt(n))
print(f"{'arm':16}{'hedged sh':>10}{'TAKE pnl':>10}{'TAKE-WAIT':>11}{'95% CI (event boot)':>24}{'t(mkt)':>8}{'half1':>9}{'half2':>9}")
for w in WS:
    for k in ("print","opt"):
        key=lambda p:p["take"][(w,k)]-p["wait"]
        tot,lo,hi,n=boot(per,key)
        h1=sum(key(p) for p in per if p["t"]<mid); h2=sum(key(p) for p in per if p["t"]>=mid)
        print(f"W={w:<4}{k:11}{sum(p['hedged'][w] for p in per):>10.0f}{sum(p['take'][(w,k)] for p in per):>10.2f}{tot:>11.2f}{'['+format(lo,'.2f')+', '+format(hi,'.2f')+']':>24}{tstat([key(p) for p in per]):>8.2f}{h1:>9.2f}{h2:>9.2f}")
json.dump([{**p,"take":{f"{w}|{k}":v for (w,k),v in p["take"].items()}} for p in per],open("s5010_per_market.json","w"))
