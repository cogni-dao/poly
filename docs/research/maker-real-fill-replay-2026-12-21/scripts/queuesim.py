# T19: simulated resting bids on captured live books; four queue-place arms.
# Usage: queuesim.py CAPTURE_DIR [comma-separated slug prefixes to exclude] [only this prefix]
import sys,os,json,glob,math,bisect
from collections import defaultdict
CAP=sys.argv[1];EXC=sys.argv[2] if len(sys.argv)>2 else None;ONLY=sys.argv[3] if len(sys.argv)>3 else None
GRID=30_000;LIFE=60_000;ARMS=("F","B","M","MC")
def load(path):
    hdr=None;ev=[]
    with open(path) as fh:
        for l in fh:
            if not l.endswith("\n"): break
            try:d=json.loads(l)
            except Exception: continue
            k=d.get("kind")
            if k=="header": hdr=d
            elif k=="ws":
                fr=d["frame"];fr=fr if isinstance(fr,list) else [fr]
                for m in fr:
                    et=m.get("event_type")
                    try:ts=int(m.get("timestamp"))
                    except Exception: continue
                    if et=="book": ev.append((ts,0,"book",m))
                    elif et=="last_trade_price": ev.append((ts,1,"trade",m))
                    elif et=="price_change": ev.append((ts,2,"pc",m))
    ev.sort(key=lambda e:(e[0],e[1]))
    return hdr,ev
def rnd(x): return round(float(x)+1e-9,3)
def run(path):
    hdr,ev=load(path)
    slug=hdr["event"]["slug"];other={}
    for m in hdr["markets"]:
        a,b=m["tokenIds"][:2];other[a]=b;other[b]=a
    bids=defaultdict(dict);asks=defaultdict(dict)
    mids=defaultdict(lambda:([],[]))      # leg -> (times, mids)
    rest={a:{} for a in other}            # leg -> arm -> order
    nextgrid={a:None for a in other};fills=[];entries=defaultdict(int)
    def bb(a): d=bids[a];return max(d) if d else None
    def ba(a): d=asks[a];return min(d) if d else None
    def note(a,ts):
        b=bb(a);k=ba(a)
        if b is not None and k is not None and k-b<=0.10+1e-9 and k>b:
            T,M=mids[a]
            m=(b+k)/2
            if not M or M[-1]!=m: T.append(ts);M.append(m)
        else:
            T,M=mids[a]
            if M and M[-1] is not None: T.append(ts);M.append(None)
    def pressure(a,q,v,ts):
        for arm,o in list(rest[a].items()):
            if ts>o["t0"]+LIFE: del rest[a][arm];continue
            p=o["p"];hit=False
            if q<p-1e-9: hit=True
            elif abs(q-p)<1e-9:
                if arm=="F": hit=True
                elif arm=="B":
                    if v>o["qa"]+1e-9: hit=True
                    else: o["qa"]-=v
                else:
                    base=o["prev"][0] if (o["prev"] and ts-o["prev"][1]<=100) else o["qa"]
                    if v>base+1e-9: hit=True
                    else: o["qa"]=min(o["qa"],base-v)
            if hit:
                fills.append((slug,a,arm,p,ts,o["t0"]));del rest[a][arm]
    def level(a,p,s,ts):
        for arm,o in list(rest[a].items()):
            if arm in ("M","MC") and abs(o["p"]-p)<1e-9:
                o["prev"]=(o["qa"],ts);o["qa"]=min(o["qa"],s)
    def police(a,ts):
        b=bb(a)
        for arm,o in list(rest[a].items()):
            if ts>o["t0"]+LIFE: del rest[a][arm];continue
            if arm=="MC":
                s=bids[a].get(o["p"],0.0)
                if b is None or abs(b-o["p"])>1e-9 or s<0.5*o["s0"]: del rest[a][arm]
    def enter(a,ts):
        g=nextgrid[a]
        if g is None: nextgrid[a]=ts+GRID;return
        if ts<g: return
        nextgrid[a]=ts+GRID
        b=bb(a);k=ba(a)
        if b is None or k is None or not(0.05-1e-9<=b<=0.95+1e-9) or k-b>0.05+1e-9 or k<=b: return
        s=bids[a][b]
        for arm in ARMS:
            if arm not in rest[a]:
                rest[a][arm]={"p":b,"t0":ts,"qa":s,"s0":s,"prev":None};entries[arm]+=1
    for ts,_,kind,m in ev:
        if kind=="book":
            a=m["asset_id"]
            if a not in other: continue
            bids[a]={rnd(x["price"]):float(x["size"]) for x in m.get("bids",[]) if float(x["size"])>0}
            asks[a]={rnd(x["price"]):float(x["size"]) for x in m.get("asks",[]) if float(x["size"])>0}
            note(a,ts);police(a,ts);enter(a,ts)
        elif kind=="pc":
            for c in m.get("price_changes",[]):
                a=c["asset_id"]
                if a not in other: continue
                p=rnd(c["price"]);s=float(c["size"]);book=bids[a] if c["side"]=="BUY" else asks[a]
                if s>0: book[p]=s
                else: book.pop(p,None)
                if c["side"]=="BUY": level(a,p,s,ts)
                note(a,ts);police(a,ts);enter(a,ts)
        else:
            a=m["asset_id"]
            if a not in other: continue
            q=rnd(m["price"]);v=float(m["size"])
            if m["side"]=="SELL": pressure(a,q,v,ts)
            else: pressure(other[a],rnd(1-q),v,ts)
    out=[]
    for slug,a,arm,p,ts,t0 in fills:
        T,M=mids[a];r=[]
        for h in (60_000,300_000):
            i=bisect.bisect_right(T,ts+h)-1
            last=T[-1] if T else 0
            r.append(None if (i<0 or M[i] is None or ts+h>ev[-1][0]) else 100*(M[i]-p))
        out.append((slug,a,arm,p,ts,r[0],r[1]))
    return slug,entries,out,len(ev)
def tstat(v):
    n=len(v)
    if n<2: return 0.0
    m=sum(v)/n;sd=math.sqrt(sum((x-m)**2 for x in v)/(n-1))
    return m/(sd/math.sqrt(n)) if sd>0 else 0.0
if __name__=="__main__":
    allf=[];ent=defaultdict(int)
    for f in sorted(glob.glob(os.path.join(CAP,"*.jsonl"))):
        b=os.path.basename(f)
        if EXC and any(b.startswith(p) for p in EXC.split(",")): continue
        if ONLY and not b.startswith(ONLY): continue
        slug,e,out,n=run(f)
        for k,v in e.items(): ent[k]+=v
        allf+=out;print("game %-32s events %7d fills %s"%(slug,n,{a:sum(1 for x in out if x[2]==a) for a in ARMS}))
    print("\n%-3s entries fills rate | m60 c/sh n | m300 c/sh n | by event m60: mean t n"%"arm")
    per={}
    for arm in ARMS:
        F=[x for x in allf if x[2]==arm];a=[x[5] for x in F if x[5] is not None];b=[x[6] for x in F if x[6] is not None]
        ev=defaultdict(list)
        for x in F:
            if x[5] is not None: ev[x[0]].append(x[5])
        pe={k:sum(v)/len(v) for k,v in ev.items()};per[arm]=pe
        print("%-3s %6d %5d %4.1f%% | %+6.2f %4d | %+6.2f %4d | %+6.2f t%+5.2f n%d"%(arm,ent[arm],len(F),100*len(F)/max(1,ent[arm]),sum(a)/max(1,len(a)),len(a),sum(b)/max(1,len(b)),len(b),sum(pe.values())/max(1,len(pe)),tstat(list(pe.values())),len(pe)))
    for x,y in (("F","B"),("F","M"),("MC","M")):
        d=[per[x][k]-per[y][k] for k in per[x] if k in per[y]]
        print("%s - %s at 60 s by event: mean %+.2f c t %+.2f n %d"%(x,y,sum(d)/max(1,len(d)),tstat(d),len(d)))
