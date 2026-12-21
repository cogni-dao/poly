# Queue-place trial T23 calibration: production maker BUY fills in captured legs, joined to the book 1 s before the fill
# second, and scored like a simulated fill: leg book mid 60 s and 300 s after the fill second minus our price, c a share
# (mid only when both sides exist and the spread is 0.10 or less, as in queuesim.py). Public Data API /v2/activity.
# Usage: calibmark.py CAPTURE_DIR QUEUESIM_DIR   (QUEUESIM_DIR holds the frozen queuesim.py)
import sys,os,json,glob,time,bisect,urllib.request,urllib.parse
sys.path.insert(0,sys.argv[2])
import queuesim as S
CAP=sys.argv[1]
W="0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
def get(u):
    for i in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=40) as r: return json.load(r)
        except Exception as e: err=e;time.sleep(2+3*i)
    raise err
caps={}
for f in sorted(glob.glob(os.path.join(CAP,"*.jsonl"))):
    with open(f) as fh: h=json.loads(fh.readline())
    for m in h["markets"]:
        for t in m["tokenIds"]: caps[str(t)]=(f,h["startedAtMs"])
if not caps: print("no captures");sys.exit()
start=min(v[1] for v in caps.values())//1000-60;now=int(time.time());rows=[];cur=None
for _ in range(200):
    q={"user":W,"start":str(start),"end":str(now),"limit":"500"}
    if cur:q["cursor"]=cur
    d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q));rows+=d.get("data",[])
    pg=d.get("pagination") or {};cur=pg.get("next_cursor")
    if not pg.get("has_more") or not cur: break
fills=[r for r in rows if r.get("type")=="TRADE" and r.get("side")=="BUY"]
inc=[r for r in fills if str(r.get("token_id")) in caps and r["timestamp"]*1000>=caps[str(r["token_id"])][1]]
print("production BUY fills since the first capture began: %d; in a captured leg: %d"%(len(fills),len(inc)))
byfile={}
for r in inc: byfile.setdefault(caps[str(r["token_id"])][0],[]).append(r)
res=[]
for f,rs in byfile.items():
    hdr,ev=S.load(f);slug=hdr["event"]["slug"];bids={};asks={};mids={};k=0;rs.sort(key=lambda r:r["timestamp"]);pend=[]
    def note(a,ts):
        b=max(bids[a]) if bids.get(a) else None;s=min(asks[a]) if asks.get(a) else None
        T,M=mids.setdefault(a,([],[]))
        if b is not None and s is not None and s>b and s-b<=0.10+1e-9:
            m=(b+s)/2
            if not M or M[-1]!=m: T.append(ts);M.append(m)
        elif M and M[-1] is not None: T.append(ts);M.append(None)
    snaps=[]
    for ts,_,kind,m in ev:
        while k<len(rs) and ts>rs[k]["timestamp"]*1000-1000:
            r=rs[k];a=str(r["token_id"]);b=bids.get(a,{});p=S.rnd(r["price"])
            snaps.append((r,p,max(b) if b else None,b.get(p),sum(v for q,v in b.items() if q>p+1e-9)));k+=1
        if kind=="book":
            a=m["asset_id"];bids[a]={S.rnd(x["price"]):float(x["size"]) for x in m.get("bids",[]) if float(x["size"])>0};asks[a]={S.rnd(x["price"]):float(x["size"]) for x in m.get("asks",[]) if float(x["size"])>0};note(a,ts)
        elif kind=="pc":
            for c in m.get("price_changes",[]):
                a=c["asset_id"];bk=bids.setdefault(a,{}) if c["side"]=="BUY" else asks.setdefault(a,{});p=S.rnd(c["price"]);s=float(c["size"])
                if s>0: bk[p]=s
                else: bk.pop(p,None)
                note(a,ts)
    while k<len(rs):
        r=rs[k];a=str(r["token_id"]);b=bids.get(a,{});p=S.rnd(r["price"]);snaps.append((r,p,max(b) if b else None,b.get(p),sum(v for q,v in b.items() if q>p+1e-9)));k+=1
    last=ev[-1][0] if ev else 0
    for r,p,bb,sz,ahead in snaps:
        a=str(r["token_id"]);T,M=mids.get(a,([],[]));ts=r["timestamp"]*1000;out=[]
        for h in (60_000,300_000):
            i=bisect.bisect_right(T,ts+h)-1
            out.append(None if (i<0 or M[i] is None or ts+h>last) else 100*(M[i]-p))
        res.append((slug,p,bb,sz,ahead,out[0],out[1]))
        print("%s %s price %.3f best bid %s size at price %s size at better bids %.0f | mid markout 60 s %s 300 s %s"%(time.strftime("%H:%M:%S",time.gmtime(r["timestamp"])),slug[:30],p,bb,sz,ahead,"%.2f"%out[0] if out[0] is not None else "n/a","%.2f"%out[1] if out[1] is not None else "n/a"))
for i,name in ((5,"60 s"),(6,"300 s")):
    v=[x[i] for x in res if x[i] is not None]
    print("production fills %s mid markout: n %d mean %s"%(name,len(v),"%.2f c/sh"%(sum(v)/len(v)) if v else "n/a"))
