"""hedge_sim.py MODE UNIVERSE_JSON UNITS_JSON TAPE_DIR OUT_TXT [B]
MODE anchor: reproduces the spike.5021 static-lock B0 net per share (N=3,10,30,inf) with this script's tape loading.
MODE run:    models the planner's own hedge bid for state B0 units and writes the cell table (spec: PREREGISTRATION.txt).
Read only. Maker-only: BUY quotes only. Tapes are taker prints (/v2/trades taker_only), so fair is a print-based proxy."""
import json,sys,gzip,bisect,collections,random,statistics,math
import numpy as np
from multiprocessing import Pool
MODE,U,UN,TD,OUT=sys.argv[1:6]
B=int(sys.argv[6]) if len(sys.argv)>6 else 10000
ms=json.load(open(U));un=json.load(open(UN))
D=0.03;PAIRSUM=96;CAPDENOM=5.0;REQ=2;FRAME=5;EPS=1e-9
HPS=[1.01,0.97,0.90,0.80,None]
WINDOWS=[(1.01,180),(1.01,600),(1.01,1800),(0.97,180),(0.97,600),(0.97,1800)]
def settle(m):
    try: op=[float(x) for x in json.loads(m["outcomePrices"])]
    except Exception: return None
    if len(op)!=2 or max(op)<0.99 or not m.get("closed"): return None
    return [1.0 if x>=0.99 else 0.0 for x in op]
def load(cid):
    tp=json.load(gzip.open(f"{TD}/{cid}.json.gz","rt"))
    rows=list(reversed(tp["rows"]));rows.sort(key=lambda r:r["timestamp"])
    return rows
def maker(r):
    i=r["outcome_index"];p=r["price"]
    return (i,p) if r["side"]=="SELL" else (1-i,1-p)
def prep(rows,ts,ML,c,i0):
    """per print index i>=i0: effective fair of leg c, of leg j (=1-c), smoothed fair of c, 5 s print range"""
    n=len(rows);pc=[(qb if jb==c else 1-qb) for jb,qb in ML]
    out={}
    for i in range(i0,n):
        w0=bisect.bisect_left(ts,ts[i]-FRAME);win=pc[w0:i+1];latest=pc[i]
        sm=latest if len(win)<3 else statistics.median(win)
        out[i]=(min(sm,latest),1-max(sm,latest),sm,max(win)-min(win))
    return pc,out
def quote(fq,u,q,hps,odds,vel):
    effc,effj,sm,rng=fq
    if odds and not(0.2-EPS<=sm<=0.8+EPS): return None
    if vel and rng>=0.03-EPS: return None
    base_c=math.floor(round(effc*100,6)-1+EPS)
    skew=math.floor(2*u/CAPDENOM+0.5)
    bid=base_c
    if skew>0 and u<CAPDENOM-EPS:
        base_j=math.floor(round(effj*100,6)-1+EPS);bid=min(bid,PAIRSUM-(base_j-skew))
    if hps is not None: bid=min(bid,math.floor(round((hps-q)*100,6)+EPS))
    return bid if 1<=bid<=99 else None
def sim(rows,ts,ML,rc,st,sj,hps,win,odds=True,vel=False,pre=None):
    j=rc["j"];q=rc["q"];w=rc["w"];t=st+rc["t"];c=1-j
    s0=bisect.bisect_right(ts,t)
    if hps is None and win is None: return (sj-q),0.0,0.0
    pc,fqs=pre
    end=t+win if win is not None else 10**12
    rem=w;spent=0.0;filled=0.0;stand=None;f0=None
    def place(i):
        nonlocal stand,f0
        fq=fqs[i];newb=quote(fq,rem,q,hps,odds,vel)
        if newb is None: stand=None;f0=None;return  # odds band / velocity pause / no valid bid: cancel
        if stand is not None and abs(fq[0]-f0)<REQ*0.01-EPS: return  # quote-hold: keep the placed bid while fair stays within requoteTicks
        stand=newb;f0=fq[0]
    if s0-1<0: return (sj-q),0.0,0.0
    place(s0-1)
    for k in range(s0,len(ts)):
        if ts[k]>end: break
        jb,qb=ML[k]
        if stand is not None and jb==c and qb<=stand/100+EPS and rem>EPS:
            f=min(rows[k]["size"],rem);filled+=f;spent+=f*stand/100;rem-=f
            if rem<=EPS: break
        place(k)
    H=filled;bb=spent/H if H>0 else 0.0
    return (sj-q)+(H/w)*((1-sj)-bb),H/w,bb
def static_lock(rows,ts,ML,rc,st,sj,N):
    t=st+rc["t"];c=1-rc["j"];lim=0.97-rc["q"]+1e-9;w=rc["w"];s0=bisect.bisect_right(ts,t);e=bisect.bisect_right(ts,t+N);tot=0.0
    for k in range(s0,e):
        jb,qb=ML[k]
        if jb==c and qb<=lim: tot+=min(rows[k]["size"],w)
    L=int(tot>=0.9*w-1e-12)
    return D if L else (sj-rc["q"])
def units():
    out=[]
    for cid,u in un.items():
        if "B0" not in u["first"]: continue
        s=settle(ms[cid])
        if s is None: continue
        out.append((cid,u["event"],u["recs"][u["first"]["B0"]],s[u["recs"][u["first"]["B0"]]["j"]],int(ms[cid]["gameStartTime"] and 0)))
    return out
from common import t0
def work(a):
    cid,ev,rc,sj,_=a;rows=load(cid);ts=[r["timestamp"] for r in rows];ML=[maker(r) for r in rows];st=t0(ms[cid])
    if MODE=="anchor":
        return ev,[static_lock(rows,ts,ML,rc,st,sj,N) for N in (180,600,1800,10**9)]
    t=st+rc["t"];s0=bisect.bisect_right(ts,t)
    pre=prep(rows,ts,ML,1-rc["j"],max(s0-1,0)) if s0>=1 else None
    res={}
    for name,odds,vel in (("primary",True,False),("noodds",False,False),("vel",True,True)):
        for h in HPS:
            res[(name,h,None)]=sim(rows,ts,ML,rc,st,sj,h,None,odds,vel,pre) if pre else (sj-rc["q"],0.0,0.0)
        if name=="primary":
            for h,wn in WINDOWS: res[(name,h,wn)]=sim(rows,ts,ML,rc,st,sj,h,wn,odds,vel,pre) if pre else (sj-rc["q"],0.0,0.0)
    return ev,res
def main():
    us=units();print("B0 units",len(us),flush=True)
    sys.path.insert(0,".")
    with Pool(8) as p: R=p.map(work,us,chunksize=40)
    evs=sorted({e for e,_ in R});idx={e:i for i,e in enumerate(evs)};E=len(evs)
    ev_i=np.array([idx[e] for e,_ in R])
    lines=[]
    def boot(vals_list,Bn,seed):
        rng=np.random.default_rng(seed);arrs=[]
        for v in vals_list:
            s=np.bincount(ev_i,weights=v,minlength=E);n=np.bincount(ev_i,minlength=E).astype(float);arrs.append((s,n))
        res=[[] for _ in vals_list];done=0
        while done<Bn:
            cch=min(2000,Bn-done);ix=rng.integers(0,E,(cch,E))
            for a,(s,n) in enumerate(arrs): res[a].append(s[ix].sum(1)/n[ix].sum(1))
            done+=cch
        return [np.concatenate(r) for r in res]
    if MODE=="anchor":
        V=np.array([r for _,r in R]);lines.append(f"anchor B0 static-lock net c/share, units {len(R)}")
        for a,N in enumerate(("3","10","30","inf")): lines.append(f"N={N}: {100*V[:,a].mean():.2f}")
        open(OUT,"w").write("\n".join(lines)+"\n");print("\n".join(lines));return
    keys=list(R[0][1].keys())
    net={k:np.array([r[k][0] for _,r in R]) for k in keys}
    hedged={k:np.array([r[k][1] for _,r in R]) for k in keys}
    pcost={k:np.array([r[k][2] for _,r in R]) for k in keys}
    rr=random.Random(7);alle=list(evs);alle.sort();rr.shuffle(alle);h1=set(alle[:len(alle)//2])
    inh=np.array([evs[i] in h1 for i in ev_i])
    lines.append(f"B0 units {len(R)} events {E}; halves by event (seed 7): A {inh.sum()} units, B {(~inh).sum()} units; bootstrap {B}, seed 5022")
    hdr="set\thps\twindow_min\tnet_c/sh\tCI95_lo\tCI95_hi\thalfA\thalfB\tmin_half\tpairs_filled%\tmean_hedge_frac%\tmean_pair_cost_c(locked)"
    summ={}
    for name in ("primary","noodds","vel"):
        lines.append(f"\n## {name}");lines.append(hdr)
        ks=[k for k in keys if k[0]==name]
        bs=boot([net[k] for k in ks],B,5022)
        for k,b in zip(ks,bs):
            x=net[k];lo,hi=np.percentile(b,[2.5,97.5]);a=x[inh].mean();bb=x[~inh].mean()
            lk=hedged[k]>=0.9;qs=np.array([ru[2]["q"] for ru in us])
            pc_locked=100*(pcost[k][lk]+qs[lk]).mean() if lk.sum() else float("nan")
            summ[k]=(x.mean(),a,bb)
            lines.append("\t".join(map(str,[name,k[1] if k[1] is not None else "none",(k[2]//60 if k[2] else "none"),f"{100*x.mean():.2f}",f"{100*lo:.2f}",f"{100*hi:.2f}",f"{100*a:.2f}",f"{100*bb:.2f}",f"{100*min(a,bb):.2f}",f"{100*lk.mean():.1f}",f"{100*hedged[k].mean():.1f}",f"{pc_locked:.1f}"])))
    # paired differences (primary): each cell minus hps 0.97 no window, and windowed minus same-hps no window
    ks=[k for k in keys if k[0]=="primary"]
    bs=dict(zip(ks,boot([net[k] for k in ks],B,5022)))
    lines.append("\n## paired differences (primary), c/share, event-cluster 95% and one-sided 2.5% lower bound")
    def diff(k1,k2,label):
        d=bs[k1]-bs[k2];pt=net[k1].mean()-net[k2].mean();ia=inh
        da=net[k1][ia].mean()-net[k2][ia].mean();db=net[k1][~ia].mean()-net[k2][~ia].mean()
        lines.append(f"{label}: {100*pt:.2f} [{100*np.percentile(d,2.5):.2f}, {100*np.percentile(d,97.5):.2f}] halfA {100*da:.2f} halfB {100*db:.2f}")
    for h in HPS:
        if h!=0.97: diff(("primary",h,None),("primary",0.97,None),f"hps {h if h else 'none'} minus 0.97")
    for h,wn in WINDOWS: diff(("primary",h,wn),("primary",h,None),f"hps {h} window {wn//60} min minus no window")
    # named holdout cell (rule: PREREGISTRATION.txt)
    cand=[(summ[("primary",h,None)][1],summ[("primary",h,None)][2],h) for h in HPS]
    best=max(min(a,b) for a,b,_ in cand)
    near=[h for a,b,h in cand if min(a,b)>=best-0.001]
    order=[1.01,0.97,0.90,0.80,None]
    named=[h for h in order if h in near][0]
    lines.append(f"\nNAMED HOLDOUT CELL by rule: maxHedgePairSum {named if named else 'none'} (max over cells of min(halfA, halfB) = {100*best:.2f} c/share; cells within 0.10 c: {[h if h else 'none' for h in near]})")
    open(OUT,"w").write("\n".join(lines)+"\n");print("\n".join(lines))
if __name__=="__main__": main()
