import json,sys,collections,math,random
def load(tag):
    a=json.load(open(tag+"-act.json"));ms=json.load(open(tag+"-mk.json"));st=a["start"]
    per=collections.defaultdict(lambda:{"S":[0,0],"C":[0,0],"slug":None})
    for r in a["rows"]:
        if r["side"]!="BUY": continue
        c=r["condition_id"].lower();p=per[c];i=int(r["outcome_index"])
        p["S"][i]+=r["size"];p["C"][i]+=(r["usdc_size"] or r["size"]*r["price"]);p["slug"]=r.get("event_slug")
    out=[]
    from datetime import datetime
    for c,p in per.items():
        m=ms.get(c)
        if not m or not m.get("closed"): continue
        try: op=[float(x) for x in json.loads(m["outcomePrices"])]
        except Exception: continue
        if len(op)!=2 or not(max(op)>=0.99 or op==[0.5,0.5]): continue
        gs=m.get("gameStartTime")
        if gs:
            try:
                t=datetime.fromisoformat(gs.replace("Z","+00:00").replace(" ","T")).timestamp()
                if t<st+12*3600: continue
            except Exception: pass
        S,C=p["S"],p["C"];cost=sum(C)
        if cost<=0: continue
        net=S[0]*op[0]+S[1]*op[1]-cost
        out.append(dict(cid=c,ev=p["slug"] or c,type=m.get("sportsMarketType") or "other",cost=cost,net=net,roi=net/cost,two=S[0]>0 and S[1]>0,vol=m.get("volumeNum") or 0))
    return out
def stats(v):
    n=len(v);C=sum(o["cost"] for o in v);N=sum(o["net"] for o in v)
    r=[o["roi"] for o in v];mu=sum(r)/n;sd=math.sqrt(sum((x-mu)**2 for x in r)/(n-1))
    # dollar-weighted roi se via ratio estimator
    w=[o["cost"]/C*n for o in v];dw=N/C
    sdw=math.sqrt(sum((wi*(ri-dw))**2 for wi,ri in zip(w,r))/(n-1))
    return n,C,N,dw,mu,sd,sdw
def boot(v,N,weight,B=4000,seed=7):
    rnd=random.Random(seed);ev=collections.defaultdict(list)
    for o in v: ev[o["ev"]].append(o)
    evs=list(ev.values());res=[]
    for _ in range(B):
        picked=[]
        while len(picked)<N: picked+=rnd.choice(evs)
        picked=picked[:N]
        if weight=="equal": res.append(sum(o["roi"] for o in picked)/N)
        else:
            c=sum(o["cost"] for o in picked);res.append(sum(o["net"] for o in picked)/c)
    res.sort();m=sum(res)/B
    return m,sum(x>0 for x in res)/B,res[int(.05*B)],res[int(.95*B)]
tag=sys.argv[1]
v=load(tag)
cohorts={"all":v,"moneyline":[o for o in v if o["type"]=="moneyline"],"two-sided":[o for o in v if o["two"]],"one-sided":[o for o in v if not o["two"]]}
print(f"== {tag}  markets={len(v)} events={len({o['ev'] for o in v})}")
for k,c in cohorts.items():
    if len(c)<20: continue
    n,C,Nt,dw,mu,sd,sdw=stats(c)
    print(f"{k:10} n={n:5} cost={C:11.0f} net={Nt:9.0f} dollarROI={100*dw:6.2f}% eqROI={100*mu:6.2f}% sd/mkt(eq)={100*sd:6.1f}% sd/mkt(dw)={100*sdw:6.1f}%")
    for w in ("dollar","equal"):
        line=[]
        for N in (100,1000):
            m,p,lo,hi=boot(c,N,w)
            line.append(f"N={N}: mean {100*m:6.2f}% P(>0) {100*p:4.0f}% 90%band [{100*lo:6.2f},{100*hi:6.2f}]")
        print(f"   {w:6} "+" | ".join(line))
