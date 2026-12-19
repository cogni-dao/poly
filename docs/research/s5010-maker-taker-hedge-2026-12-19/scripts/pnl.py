import json,sys,collections,math
def load(fills,mk):
    rows=json.load(open(fills));ms=json.load(open(mk))
    per=collections.defaultdict(lambda:{"cost":0,"sh":[0,0],"px":[[],[]],"ts":[],"slug":None})
    for r in rows:
        if r.get("side")!="BUY": continue
        c=r["condition_id"].lower();p=per[c]
        i=int(r["outcome_index"]);p["sh"][i]+=r["size"];p["cost"]+=r["size"]*r["price"];p["px"][i].append((r["price"],r["size"]));p["ts"].append(r["timestamp"]);p["slug"]=r.get("event_slug") or r.get("slug")
    out=[]
    for c,p in per.items():
        m=ms.get(c)
        if not m or not m.get("closed"): continue
        op=json.loads(m["outcomePrices"]) if m.get("outcomePrices") else None
        if not op: continue
        op=[float(x) for x in op]
        if max(op)<0.99 and not (op==[0.5,0.5]): continue
        pay=p["sh"][0]*op[0]+p["sh"][1]*op[1]
        matched=min(p["sh"]); 
        def avg(l): s=sum(z for _,z in l); return sum(a*z for a,z in l)/s if s else None
        a0,a1=avg(p["px"][0]),avg(p["px"][1])
        slug=p["slug"] or m.get("slug","")
        sport=slug.split("-")[0]
        out.append(dict(cid=c,slug=slug,sport=sport,type=m.get("sportsMarketType") or "?",cost=p["cost"],pay=pay,pnl=pay-p["cost"],sh0=p["sh"][0],sh1=p["sh"][1],matched=matched,pair=(a0+a1) if a0 and a1 else None,two=bool(p["sh"][0] and p["sh"][1]),vol=m.get("volumeNum"),start=m.get("gameStartTime"),first=min(p["ts"])))
    return out
def tstat(x):
    n=len(x)
    if n<2: return 0
    mu=sum(x)/n; sd=math.sqrt(sum((v-mu)**2 for v in x)/(n-1))
    return mu/(sd/math.sqrt(n)) if sd>0 else 0
def table(out,key):
    g=collections.defaultdict(list)
    for o in out: g[key(o)].append(o)
    rows=[]
    for k,v in g.items():
        pn=[o["pnl"] for o in v]; cost=sum(o["cost"] for o in v)
        rows.append((k,len(v),round(cost,1),round(sum(pn),2),round(100*sum(pn)/cost,1) if cost else 0,round(tstat(pn),2),round(100*sum(o["two"] for o in v)/len(v)),))
    rows.sort(key=lambda r:-r[2])
    print(f"{'group':28}{'n':>5}{'cost':>9}{'pnl':>9}{'roi%':>7}{'t':>7}{'two%':>6}")
    for r in rows: print(f"{str(r[0])[:28]:28}{r[1]:>5}{r[2]:>9}{r[3]:>9}{r[4]:>7}{r[5]:>7}{r[6]:>6}")
if __name__=="__main__":
    out=load(sys.argv[1],sys.argv[2])
    json.dump(out,open(sys.argv[3],"w"))
    print("resolved markets",len(out),"cost",round(sum(o['cost'] for o in out),1),"pnl",round(sum(o['pnl'] for o in out),2))
    table(out,lambda o:o["sport"]); print(); table(out,lambda o:o["type"]); print(); table(out,lambda o:"two-sided" if o["two"] else "one-sided")
