import json,collections,random,math,datetime
S=1797033600;E=S+7*86400;R=0.05
act=json.load(open("rn1_act.json")); mk=json.load(open("rn1_mk.json"))
tk=json.load(open("rn1_taker.json"))
key=lambda r:(r["transaction_hash"],str(r["token_id"]),round(r["size"],4))
tkc=collections.Counter(key(r) for r in tk if S<=r["timestamp"]<E)
for r in act:
    k=key(r)
    if tkc[k]>0: r["taker"]=True; tkc[k]-=1
    else: r["taker"]=False
def settle(m):
    if not m or not m.get("closed") or not m.get("outcomePrices"): return None
    op=[float(x) for x in json.loads(m["outcomePrices"])]
    return op if max(op)>=0.99 or op==[0.5,0.5] else None
by=collections.defaultdict(list)
for r in act: by[r["condition_id"].lower()].append(r)
def kick(m):
    s=(m or {}).get("gameStartTime")
    if not s: return None
    s=s.replace(" ","T"); s=s+":00" if s.endswith("+00") else s
    try: return datetime.datetime.fromisoformat(s.replace("Z","+00:00")).timestamp()
    except: return None
recs=[]; unres=0
for c,rows in by.items():
    op=settle(mk.get(c))
    if op is None: unres+=len(rows); continue
    rows.sort(key=lambda r:(r["timestamp"],r["taker"]))
    q=[0.0,0.0]; lots={0:[],1:[]}; k0=kick(mk.get(c))
    for r in rows:
        i=int(r["outcome_index"]); p=r["price"]; s=r["size"]; f=R*p*(1-p) if r["taker"] else 0.0
        cls="maker"
        m_=0; paircost=None
        if r["taker"]:
            cls="taker_complete" if q[1-i]>q[i]+1e-9 else "taker_open"
        # FIFO pairing against opposite unmatched lots
        rem=s; pcs=[]
        while rem>1e-9 and lots[1-i]:
            L=lots[1-i][0]; mm=min(rem,L[1]); pcs.append((L[0],mm)); L[1]-=mm; rem-=mm
            if L[1]<=1e-9: lots[1-i].pop(0)
        if rem>1e-9: lots[i].append([p+f,rem])
        q[i]+=s
        recs.append(dict(c=c,ev=r.get("event_slug") or c,cls=cls,cost=s*(p+f),fee=s*f,pnl=s*(op[i]-p-f),sh=s,
            paired=sum(mm for _,mm in pcs), paircost=sum((cp+p+f)*mm for cp,mm in pcs),
            ingame=(k0 is not None and r["timestamp"]>=k0), t=r["timestamp"], imb=abs(q[1-i]-(q[i]-s)), tot=q[0]+q[1]-s, mins=((r["timestamp"]-k0)/60 if k0 else None)))
print(f"window fills {len(act)}; on resolved markets {len(recs)} ({len(by)} conds; unresolved fills {unres})")
random.seed(5010)
def boot(rs):
    g=collections.defaultdict(lambda:[0.0,0.0])
    for r in rs: g[r["ev"]][0]+=r["pnl"]; g[r["ev"]][1]+=r["cost"]
    v=list(g.values()); n=len(v); bs=[]
    for _ in range(2000):
        a=b=0
        for _ in range(n): x=v[random.randrange(n)]; a+=x[0]; b+=x[1]
        bs.append(a/b)
    bs.sort(); return bs[50],bs[1949],n
tot_cost=sum(r["cost"] for r in recs); tot_n=len(recs)
print(f"{'class':16}{'fills':>7}{'%fills':>7}{'cost $':>11}{'%cost':>7}{'fee $':>9}{'pnl $':>11}{'per $':>8}{'95% CI':>18}{'events':>7}{'ingame%':>8}")
for cls in ("maker","taker_complete","taker_open"):
    rs=[r for r in recs if r["cls"]==cls]
    cost=sum(r["cost"] for r in rs); pnl=sum(r["pnl"] for r in rs); lo,hi,n=boot(rs)
    print(f"{cls:16}{len(rs):>7}{100*len(rs)/tot_n:>7.1f}{cost:>11.0f}{100*cost/tot_cost:>7.1f}{sum(r['fee'] for r in rs):>9.0f}{pnl:>11.0f}{100*pnl/cost:>7.2f}%{'['+format(100*lo,'.2f')+', '+format(100*hi,'.2f')+']':>18}{n:>7}{100*sum(r['ingame'] for r in rs)/len(rs):>8.0f}")
for cls in ("taker_complete","maker"):
    rs=[r for r in recs if r["cls"]==cls and r["paired"]>0]
    sh=sum(r["paired"] for r in rs); pc=sum(r["paircost"] for r in rs)
    below=sum(r["paired"] for r in rs if r["paircost"]/r["paired"]<1)
    print(f"pairs closed by {cls}: {sh:.0f} shares, weighted pair cost {pc/sh:.4f} (fee incl.), shares at pair cost <1: {100*below/sh:.0f}%")
mid=S+3.5*86400
for cls in ("taker_complete","taker_open"):
    for h,sel in (("half1",lambda r:r["t"]<mid),("half2",lambda r:r["t"]>=mid)):
        rs=[r for r in recs if r["cls"]==cls and sel(r)]; c=sum(r["cost"] for r in rs)
        print(cls,h,f"{100*sum(r['pnl'] for r in rs)/c:.2f}% per $ on ${c:.0f}")
json.dump(recs,open("rn1_recs.json","w"))

import statistics as st
for cls in ("maker","taker_complete","taker_open"):
    rs=[r for r in recs if r["cls"]==cls]
    ratio=[r["imb"]/r["tot"] for r in rs if r["tot"]>0]
    mins=[r["mins"] for r in rs if r["mins"] is not None]
    print(cls,"median |imbalance| before fill",round(st.median([r["imb"] for r in rs])),"sh; median imbalance/position",round(st.median(ratio),2) if ratio else None,"; median min after kickoff",round(st.median(mins)), "; p90",round(sorted(mins)[int(.9*len(mins))]), "; median price",round(st.median([r["cost"]/r["sh"] for r in rs]),3))
