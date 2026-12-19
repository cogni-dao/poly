# Per-print variant of build.py (same rules) to allow price-level decomposition and CAP sensitivity.
import json,gzip,os,sys,bisect,datetime
S=sys.argv[1]; CAPS=[1.0,5.0,1e12]
ms=json.load(open(S+"all_mk.json"))
def t0(m):
    s=m["gameStartTime"].replace(" ","T")
    if s.endswith("+00"): s+=":00"
    return int(datetime.datetime.fromisoformat(s).timestamp())
out=[];allm=[]
for f in os.listdir(S+"tapes"):
    cid=f.split(".")[0]; m=ms.get(cid)
    if not m or not m.get("closed") or not m.get("gameStartTime"): continue
    try: op=[float(x) for x in json.loads(m["outcomePrices"])]
    except: continue
    if len(op)!=2: continue
    st=t0(m); rows=json.load(gzip.open(S+"tapes/"+f,"rt"))["rows"]; rows.sort(key=lambda r:r["timestamp"])
    ts=[r["timestamp"] for r in rows]; p0=[r["price"] if r["outcome_index"]==0 else 1-r["price"] for r in rows]
    k=bisect.bisect_right(ts,st)-1
    if k<0: continue
    m0=p0[k]
    pre=[r for r in rows if st-3600<=r["timestamp"]<st]
    prints=[]
    for r in rows:
        t=r["timestamp"]
        if not (st<=t<st+75*60): continue
        i=r["outcome_index"]; p=r["price"]
        j,q=(i,p) if r["side"]=="SELL" else (1-i,1-p)
        if not (0.2<=q<=0.8): continue
        prints.append((j,q,r["size"],t))
    ev=(m.get("events") or [{}])[0].get("slug") or m.get("slug")
    allm.append(dict(cid=cid,m0=m0,op=op,n=len(prints),decisive=max(op)>=0.99))
    if max(op)<0.99 or len(prints)<1: continue
    out.append(dict(cid=cid,event=ev,game=ev.replace("-more-markets",""),type=m.get("sportsMarketType"),sport=(m.get("slug") or "").split("-")[0],
        m0=m0,op=op,pre_usd=sum(r["size"]*r["price"] for r in pre),prints=prints))
json.dump(dict(rows=out,allm=allm),open("rob_rows_n1.json","w")); print(len(out),len(allm))
