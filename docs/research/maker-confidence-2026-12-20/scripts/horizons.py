import json,gzip,os,sys,bisect,datetime,random,math,collections
S="./";ms=json.load(open(S+"all_mk.json"))
def t0(m):
    s=m["gameStartTime"].replace(" ","T")
    if s.endswith("+00"): s+=":00"
    return int(datetime.datetime.fromisoformat(s).timestamp())
H=[60,300,900,1800,3600,7200,10800]
CAP=5.0;WIN=75*60;out=[]
for f in os.listdir(S+"tapes"):
    cid=f.split(".")[0];m=ms.get(cid)
    if not m or not m.get("closed") or not m.get("gameStartTime"): continue
    try: op=[float(x) for x in json.loads(m["outcomePrices"])]
    except: continue
    if len(op)!=2 or max(op)<0.99: continue
    st=t0(m);rows=json.load(gzip.open(S+"tapes/"+f,"rt"))["rows"];rows.sort(key=lambda r:r["timestamp"])
    ts=[r["timestamp"] for r in rows];p0=[r["price"] if r["outcome_index"]==0 else 1-r["price"] for r in rows]
    def mid0(t):
        k=bisect.bisect_right(ts,t)-1;return p0[k] if k>=0 else None
    a=dict(cost=0.,edge=0.,n=0,**{f"h{h}":0. for h in H})
    for r in rows:
        t=r["timestamp"]
        if not(st<=t<st+WIN): continue
        i=r["outcome_index"];p=r["price"];j,q=(i,p) if r["side"]=="SELL" else (1-i,1-p)
        if not(0.2<=q<=0.8): continue
        w=min(r["size"],CAP);a["cost"]+=w*q;a["edge"]+=w*(op[j]-q);a["n"]+=1
        for h in H:
            l=mid0(t+h);lj=l if j==0 else 1-l
            a[f"h{h}"]+=w*(lj-q)
    if a["n"]<5: continue
    ev=(m.get("events") or [{}])[0].get("slug") or m.get("slug")
    o=dict(event=ev,sport=(m.get("slug") or "").split("-")[0],type=m.get("sportsMarketType"),ret=a["edge"]/a["cost"],n=a["n"])
    for h in H:o[f"r{h}"]=a[f"h{h}"]/a["cost"]
    out.append(o)
json.dump(out,open("hz_rows.json","w"))
ev=collections.defaultdict(list)
for r in out: ev[r["event"]].append(r)
E=list(ev.values());rnd=random.Random(3)
def ci(k):
    bs=[]
    for _ in range(2000):
        s=[]
        for _ in range(len(E)): s+=rnd.choice(E)
        bs.append(sum(r[k] for r in s)/len(s))
    bs.sort();return bs[50],bs[1950]
def sd(v):
    m=sum(v)/len(v);return math.sqrt(sum((x-m)**2 for x in v)/(len(v)-1))
print("markets",len(out),"events",len(E))
for k in [f"r{h}" for h in H]+["ret"]:
    v=[r[k] for r in out];lo,hi=ci(k)
    print(f"{k:7} mean {100*sum(v)/len(v):6.2f}%  sd/mkt {100*sd(v):5.1f}%  95%CI [{100*lo:6.2f},{100*hi:6.2f}]")
