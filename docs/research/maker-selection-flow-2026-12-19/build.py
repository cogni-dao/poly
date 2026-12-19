# Per-market maker-side flow toxicity from full taker tapes (no simulator).
# Every taker print = a resting maker BUY: taker SELL i@p -> maker buys i@p; taker BUY i@p -> maker buys (1-i)@(1-p).
# Maker edge per share at settlement = win_j - q. 5-min markout = mid_j(t+5m) - q.
import json,gzip,os,sys,bisect,datetime
S=sys.argv[1] if len(sys.argv)>1 else "../maker-market-type-2026-12-19/data/"
ms=json.load(open(S+"all_mk.json"))
def t0(m):
    s=m["gameStartTime"].replace(" ","T")
    if s.endswith("+00"): s+=":00"
    return int(datetime.datetime.fromisoformat(s).timestamp())
CAP=5.0; WIN=75*60
out=[]
for f in os.listdir(S+"tapes"):
    cid=f.split(".")[0]; m=ms.get(cid)
    if not m or not m.get("closed") or not m.get("gameStartTime"): continue
    try: op=[float(x) for x in json.loads(m["outcomePrices"])]
    except: continue
    if len(op)!=2 or max(op)<0.99: continue          # decisive resolutions only
    st=t0(m); rows=json.load(gzip.open(S+"tapes/"+f,"rt"))["rows"]
    rows.sort(key=lambda r:r["timestamp"])
    # price path of token 0 (implied): p0 = price if outcome 0 else 1-price
    ts=[r["timestamp"] for r in rows]; p0=[r["price"] if r["outcome_index"]==0 else 1-r["price"] for r in rows]
    def mid0_at(t):
        k=bisect.bisect_right(ts,t)-1
        return p0[k] if k>=0 else None
    pre=[r for r in rows if st-3600<=r["timestamp"]<st]
    m0=mid0_at(st)
    if m0 is None: continue
    agg=dict(w=0.,cost=0.,edge=0.,mk5=0.,n=0,w0=0.,w1=0.)
    for r in rows:
        t=r["timestamp"]
        if not (st<=t<st+WIN): continue
        i=r["outcome_index"]; p=r["price"]
        j,q=(i,p) if r["side"]=="SELL" else (1-i,1-p)
        if not (0.2<=q<=0.8): continue
        w=min(r["size"],CAP)
        later=mid0_at(t+300); lj=later if j==0 else 1-later
        agg["w"]+=w; agg["cost"]+=w*q; agg["edge"]+=w*(op[j]-q); agg["mk5"]+=w*(lj-q); agg["n"]+=1
        agg["w%d"%j]+=w
    if agg["n"]<5: continue
    ev=(m.get("events") or [{}])[0].get("slug") or m.get("slug")
    out.append(dict(cid=cid,event=ev,sport=(m.get("slug") or "").split("-")[0],type=m.get("sportsMarketType"),
        line=m.get("line"),m0=m0,pre_n=len(pre),pre_usd=sum(r["size"]*r["price"] for r in pre),
        pre_rng=(max(p0[k] for k in range(len(rows)) if st-3600<=ts[k]<st)-min(p0[k] for k in range(len(rows)) if st-3600<=ts[k]<st)) if pre else None,
        n=agg["n"],cost=agg["cost"],edge=agg["edge"],mk5=agg["mk5"],bal=min(agg["w0"],agg["w1"])/max(agg["w0"],agg["w1"]),
        ret=agg["edge"]/agg["cost"],ret5=agg["mk5"]/agg["cost"]))
json.dump(out,open("tox_rows.json","w")); print(len(out),"markets")
