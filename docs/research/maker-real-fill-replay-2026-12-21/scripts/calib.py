# T19 calibration: production's real fills in the captured legs, joined to the book 1 s before the fill second.
# Usage: calib.py CAPTURE_DIR   (fills come from the public Data API /v2/activity of the production maker wallet)
import sys,os,json,glob,time,urllib.request,urllib.parse
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import queuesim as S
W="0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
CAP=sys.argv[1]
caps={}
for f in sorted(glob.glob(os.path.join(CAP,"*.jsonl"))):
    with open(f) as fh: h=json.loads(fh.readline())
    for m in h["markets"]:
        for t in m["tokenIds"]: caps[str(t)]=(f,h["startedAtMs"])
start=min(v[1] for v in caps.values())//1000;now=int(time.time())
q={"user":W,"start":str(start),"end":str(now),"limit":"500"}
d=json.load(urllib.request.urlopen(urllib.request.Request("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q),headers=UA),timeout=40))
fills=[r for r in d.get("data",[]) if r.get("type")=="TRADE" and r.get("side")=="BUY"]
inc=[r for r in fills if str(r.get("token_id")) in caps and r["timestamp"]*1000>=caps[str(r["token_id"])][1]]
print("production fills since the captures began: %d; in a captured leg: %d"%(len(fills),len(inc)))
byfile={}
for r in inc: byfile.setdefault(caps[str(r["token_id"])][0],[]).append(r)
for f,rs in byfile.items():
    hdr,ev=S.load(f);bids={};asks={}
    rs.sort(key=lambda r:r["timestamp"]);k=0
    def emit(r):
        a=str(r["token_id"]);b=bids.get(a,{});s=asks.get(a,{});p=S.rnd(r["price"])
        bb=max(b) if b else None;ba=min(s) if s else None
        ahead=sum(v for q,v in b.items() if q>p+1e-9)
        print("%s %-34s price %.3f | 1 s before: best bid %s best ask %s | size at our price %s | size at better bids %.0f | levels above ours %d"%(time.strftime("%H:%M:%S",time.gmtime(r["timestamp"])),r.get("slug","")[:34],p,bb,ba,b.get(p),ahead,sum(1 for q in b if q>p+1e-9)))
    for ts,_,kind,m in ev:
        while k<len(rs) and ts>rs[k]["timestamp"]*1000-1000: emit(rs[k]);k+=1
        if kind=="book":
            a=m["asset_id"];bids[a]={S.rnd(x["price"]):float(x["size"]) for x in m.get("bids",[]) if float(x["size"])>0};asks[a]={S.rnd(x["price"]):float(x["size"]) for x in m.get("asks",[]) if float(x["size"])>0}
        elif kind=="pc":
            for c in m.get("price_changes",[]):
                a=c["asset_id"];book=bids.setdefault(a,{}) if c["side"]=="BUY" else asks.setdefault(a,{})
                p=S.rnd(c["price"]);s=float(c["size"])
                if s>0: book[p]=s
                else: book.pop(p,None)
    while k<len(rs): emit(rs[k]);k+=1
