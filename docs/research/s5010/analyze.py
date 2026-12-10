import json,os,math,random,collections,sys
D="data/mk"
TTL=int(os.environ.get("TTL","120")); DELAY=20
copied=json.load(open(os.environ.get("COPIED","data/copied.json")))
TAG=os.environ.get("TAG","")
def cat(slug,tags):
    s=slug.split("-")[0]; tl=[t.lower() for t in (tags or [])]
    if s=="nba": return "NBA"
    if s=="cs2" or "counter strike 2" in tl: return "CS2"
    if s in("atp","wta") or "tennis" in tl: return "tennis"
    if "soccer" in tl: return "soccer"
    return "other"
def ft(x,tk): return math.floor(round(x/tk,6)+1e-9)
def ct(x,tk): return math.ceil(round(x/tk,6)-1e-9)
rows=[]; skip=collections.Counter()
for b in copied:
    f=os.path.join(D,b["cond"]+".json")
    if not os.path.exists(f): skip["nofile"]+=1; continue
    m=json.load(open(f)); meta=m["meta"]; fee=m["fee"]
    if not meta or not m["ok"]: skip["nometa"]+=1; continue
    toks=meta["tokens"]
    if not any(t.get("winner") for t in toks): skip["unsettled"]+=1; continue
    win=1.0 if any(t["token_id"]==b["token"] and t["winner"] for t in toks) else 0.0
    near=[x for x in m["trades"] if abs(x[0]-b["ts"])<=600]
    on=[abs(round(x[3]*100)-x[3]*100)<1e-4 for x in near]
    frac=sum(on)/len(on) if on else (1.0 if 0.04<=b["price"]<=0.96 else 0.0)
    tk=0.01 if frac>=0.7 else 0.001; sc=round(1/tk)
    fd=(fee or {}).get("fd"); c=cat(b["slug"],meta.get("tags"))
    r=fd["r"] if fd else (0.05 if "Sports" in (meta.get("tags") or []) or c!="other" else 0.0)
    feeknown=bool(fd)
    t0=b["ts"]; tp=t0+DELAY; tid=b["token"]
    tr=sorted(m["trades"],key=lambda x:x[0])
    # ask estimate at tp from our-token taker BUY prints
    after=[x for x in tr if x[2]==tid and x[1]=="BUY" and tp<=x[0]<=tp+60]
    before=[x for x in tr if x[2]==tid and x[1]=="BUY" and tp-120<=x[0]<tp]
    later=[x for x in tr if x[2]==tid and x[1]=="BUY" and tp+60<x[0]<=tp+300]
    src="after"
    if after: a=ft(after[0][3],tk)
    elif before: a=ft(before[-1][3],tk); src="before"
    elif later: a=ft(later[0][3],tk); src="later"
    else: a=ct(b["price"],tk)+1; src="fallback"
    pT=round(b["price"]*sc)  # tick-normalized fill
    lim=ct(b["price"]+0.02,tk); lim=min(lim,ft(b["vwap"]+0.005,tk),ft(0.99,tk),sc-1); lim=max(lim,pT)
    if lim>a-1: lim=a-1
    if lim<1 or a>=sc: skip["nolimit"]+=1; continue
    L=lim/sc; A=a/sc
    # maker fill in (tp, tp+TTL]
    strict=touch=False; tfill=None
    for x in tr:
        if x[0]<=tp or x[0]>tp+TTL: continue
        e=x[3] if x[2]==tid else 1-x[3]
        if e< L-1e-9: strict=True
        seller = (x[2]==tid and x[1]=="SELL") or (x[2]!=tid and x[1]=="BUY")
        if e< L-1e-9 or (seller and e<=L+1e-9): touch=True
    feeps=r*A*(1-A)
    rows.append(dict(tk=tk,event=b.get("event") or b["slug"],cond=b["cond"],cat=c,win=win,L=L,A=A,p=b["price"],src=src,strict=strict,touch=touch,
        mret=(win-L)/L, tret=(win-A-feeps)/(A+feeps), tret_nofee=(win-A)/A, feeps=feeps, feeknown=feeknown, r=r, day=__import__("time").strftime("%m-%d",__import__("time").gmtime(t0)), rn1ret=(win-b["price"])/b["price"]))
json.dump(rows,open(f"data/rows_ttl{TTL}{TAG}.json","w"))
print("skips",dict(skip),"rows",len(rows),file=sys.stderr)
print("ask src",collections.Counter(x["src"] for x in rows),file=sys.stderr)
print("fee known",sum(x["feeknown"] for x in rows),"r dist",collections.Counter(x["r"] for x in rows),file=sys.stderr)
