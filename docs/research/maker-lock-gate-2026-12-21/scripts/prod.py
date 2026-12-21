"""prod.py DATA_DIR OUT_TXT -- descriptive, fit-side: production wallet 0x41a7...f296 first BUY fill per resolved market
(fills 2026-12-14..12-21), facts and tape lock event (N=10) at that fill, and the realised class (lock rule: pair cost <= 0.97 and
unmatched <= 10% of the market's filled shares). DATA_DIR holds act.json, mk.json, res.json, tapes/ from the baseline pull (pull7d.py)."""
import json,sys,gzip,os,bisect,collections
from common import parse_ts
D,OUT=sys.argv[1],sys.argv[2]
act=json.load(open(D+"/act.json"))["rows"];mk=json.load(open(D+"/mk.json"));res={x["c"]:x for x in json.load(open(D+"/res.json"))["res"]}
TY=["moneyline","spreads","totals"]
def maker(r):
    i=r["outcome_index"];p=r["price"];return (i,p) if r["side"]=="SELL" else (1-i,1-p)
first={}
for r in sorted([r for r in act if r["type"]=="TRADE" and r["side"]=="BUY"],key=lambda r:r["timestamp"]):
    first.setdefault(r["condition_id"].lower(),r)
rows_out=[]
for c,x in res.items():
    f=first.get(c)
    if not f: continue
    path=f"{D}/tapes/{c}.json.gz"
    if not os.path.exists(path): continue
    tp=json.load(gzip.open(path,"rt"))
    if tp["trunc"]: continue
    rows=list(reversed(tp["rows"]));rows.sort(key=lambda r:r["timestamp"]);ts=[r["timestamp"] for r in rows];ML=[maker(r) for r in rows]
    t=f["timestamp"];j=f["outcome_index"];q=f["price"];w=min(f["size"],5.0);st=x["g"]
    lo=bisect.bisect_left(ts,t);gap=None
    if lo>0:
        jb,qb=ML[lo-1];gap=((qb if jb==j else 1-qb)-q)*100
    w0=bisect.bisect_left(ts,t-60);Sj=sum(rows[k]["size"] for k in range(w0,lo) if ML[k][0]==j);Sc=sum(rows[k]["size"] for k in range(w0,lo) if ML[k][0]!=j)
    flow=(Sj-Sc)/(Sj+Sc) if Sj+Sc else None
    mins=(t-st)/60;cnt=lo-w0
    b={"A":TY.index(x["typ"]) if x["typ"] in TY else None,"B":0 if q<0.4 else 1 if q<0.6 else 2,"C":0 if mins<30 else 1 if mins<60 else 2 if mins<90 else None,"F":0 if cnt<=1 else 1 if cnt<=5 else 2}
    if gap is not None: b["D"]=0 if gap<=1e-9 else 1 if gap<=2+1e-9 else 2
    if flow is not None: b["E"]=0 if flow>=0.5 else 2 if flow<=-0.5 else 1
    b={k:v for k,v in b.items() if v is not None}
    e=bisect.bisect_right(ts,t+600);s0=bisect.bisect_right(ts,t);tot=0.0
    for k in range(s0,e):
        if ML[k][0]==1-j and ML[k][1]<=0.97-q+1e-9: tot+=min(rows[k]["size"],w)
    fl=[r for r in act if r["type"]=="TRADE" and r["side"]=="BUY" and r["condition_id"].lower()==c]
    sh=[sum(r["size"] for r in fl if r["outcome_index"]==k) for k in (0,1)]
    cs=[sum(r["size"]*r["price"] for r in fl if r["outcome_index"]==k) for k in (0,1)]
    tot_sh=sh[0]+sh[1];un=abs(sh[0]-sh[1])
    pair=(cs[0]/sh[0]+cs[1]/sh[1]) if min(sh)>0 else None
    real=int(pair is not None and pair<=0.97+1e-9 and un<=0.10*tot_sh)
    rows_out.append(dict(b=b,tape10=int(tot>=0.9*w),real_lock=real,cost=x["cost"],pnl=x["pnl"],ev=x["ev"]))
json.dump(rows_out,open(OUT+".json","w"))
lines=["state\tn\ttape-lock N=10 %\trealised 10%-rule lock %\tnet USDC\tnet % of cost"]
def line(name,sel):
    xs=[r for r in rows_out if sel(r)]
    if not xs: lines.append(name+"\t0");return
    c=sum(r["cost"] for r in xs);p=sum(r["pnl"] for r in xs)
    lines.append(f"{name}\t{len(xs)}\t{100*sum(r['tape10'] for r in xs)/len(xs):.0f}\t{100*sum(r['real_lock'] for r in xs)/len(xs):.0f}\t{p:.2f}\t{100*p/c:.1f}")
line("all",lambda r:True)
for f in "ABCDEF":
    for v in range(3): line(f"{f}{v}",lambda r,f=f,v=v:r["b"].get(f)==v)
open(OUT,"w").write("\n".join(lines)+"\n");print("\n".join(lines))
