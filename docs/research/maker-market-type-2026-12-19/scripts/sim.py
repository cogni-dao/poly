"""Replay a two-sided post-only BUY maker on real taker tapes; per-market settled P&L.
Fill model: our bid on leg L fills when a taker trade prints strictly through it
(SELL L at p < bid, or BUY other leg at q > 1-bid). Conservative on queue; optimistic on latency."""
import json,gzip,os,math,datetime,sys,collections
def t0(m):
    s=m["gameStartTime"].replace(" ","T")
    if s.endswith("+00"): s+=":00"
    return int(datetime.datetime.fromisoformat(s).timestamp())
def load(cid):
    p=f"tapes/{cid}.json.gz"
    if not os.path.exists(p): return None
    d=json.load(gzip.open(p,"rt"))
    rows=sorted(d["rows"],key=lambda r:r["timestamp"])
    return d["trunc"],rows
def p0(r):  # price of outcome 0 implied by trade
    return r["price"] if r["outcome_index"]==0 else 1-r["price"]
EXCL={"0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"}
def simulate(m,rows,d=0.02,window_min=90,band=(0.2,0.8),unit=5,max_unmatched=5,max_leg=25,cool=30,start_off=0):
    T0=t0(m)+start_off*60; T1=T0+window_min*60
    op=json.loads(m["outcomePrices"]); op=[float(x) for x in op]
    if not(max(op)>=0.99 or op==[0.5,0.5]): return None
    rows=[r for r in rows if r.get("proxy_wallet","").lower() not in EXCL and 0<r["price"]<1]
    pre=[r for r in rows if r["timestamp"]<T0]
    if not pre: return None
    hist=[p0(r) for r in pre[-5:]]
    fair=sorted(hist)[len(hist)//2]
    sh=[0,0];cost=0.0;last=[-1e18,-1e18];fills=0
    for r in rows:
        ts=r["timestamp"]
        if ts<T0: continue
        if ts>T1: break
        if band[0]<=fair<=band[1]:
            bids=[math.floor((fair-d)*100+1e-9)/100, math.floor((1-fair-d)*100+1e-9)/100]
            for L in (0,1):
                b=bids[L]
                if b<=0.01: continue
                if sh[L]-sh[1-L]>=max_unmatched or sh[L]>=max_leg or ts-last[L]<cool: continue
                # trade-through on leg L
                if r["outcome_index"]==L: hit = r["side"]=="SELL" and r["price"]<b-1e-9
                else: hit = r["side"]=="BUY" and r["price"]>1-b+1e-9
                if hit:
                    sh[L]+=unit;cost+=unit*b;last[L]=ts;fills+=1
        hist.append(p0(r)); hist=hist[-5:]
        fair=sorted(hist)[len(hist)//2]
    pay=sh[0]*op[0]+sh[1]*op[1]
    return dict(fills=fills,sh=sh,cost=cost,pnl=pay-cost,two=sh[0]>0 and sh[1]>0)
def features(m,rows):
    T0=t0(m)
    rows=[r for r in rows if 0<r["price"]<1]
    pre=[r for r in rows if T0-3600<=r["timestamp"]<T0]
    win=[r for r in rows if T0<=r["timestamp"]<T0+5400]
    def path(rs):
        ps=[p0(r) for r in rs]
        if len(ps)<2: return 0,0,0
        tv=sum(abs(ps[i]-ps[i-1]) for i in range(1,len(ps)))
        return tv,abs(ps[-1]-ps[0]),max(ps)-min(ps)
    pre_ps=[p0(r) for r in pre]
    mid0=sorted(pre_ps[-5:])[len(pre_ps[-5:])//2] if pre_ps else None
    tvw,netw,rngw=path(win)
    tvp,netp,rngp=path(pre)
    return dict(pre_n=len(pre),pre_usd=sum(r["size"]*r["price"] for r in pre),pre_rng=rngp,pre_tv=tvp,mid0=mid0,
                win_n=len(win),win_usd=sum(r["size"]*r["price"] for r in win),win_tv=tvw,win_net=netw,win_rng=rngw)
if __name__=="__main__":
    ms=json.load(open("all_mk.json"));out=[]
    kw=json.loads(sys.argv[2]) if len(sys.argv)>2 else {}
    for cid in [l.strip() for l in open("ids.txt") if l.strip()]:
        x=load(cid)
        if not x: continue
        trunc,rows=x
        m=ms[cid]
        if trunc: continue
        s=simulate(m,rows,**kw)
        if not s: continue
        f=features(m,rows)
        out.append(dict(cid=cid,slug=m["slug"],sport=m["slug"].split("-")[0],type=m.get("sportsMarketType"),vol=m.get("volumeNum") or 0,**s,**f))
    json.dump(out,open(sys.argv[1],"w"));print(len(out))
