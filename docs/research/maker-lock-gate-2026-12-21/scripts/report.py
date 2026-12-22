"""report.py UNIVERSE_JSON UNITS_JSON OUT_TXT BOOT_B [--gate FILE | --holdout GATE_JSON]
Joins settlement, computes per-state lock rate / miss cost / break-even / net per share with event-cluster
bootstrap intervals (spec: PREREGISTRATION.md). Fit mode writes the fit gate list; holdout mode reads it."""
import json,sys,random,collections
import numpy as np
U,UN,OUT,B=sys.argv[1],sys.argv[2],sys.argv[3],int(sys.argv[4])
mode=sys.argv[5] if len(sys.argv)>5 else "--gate"
aux=sys.argv[6] if len(sys.argv)>6 else None
D=0.03
ms=json.load(open(U));un=json.load(open(UN))
def settle(m):
    try: op=[float(x) for x in json.loads(m["outcomePrices"])]
    except Exception: return None
    if len(op)!=2 or max(op)<0.99 or not m.get("closed"): return None
    return [1.0 if x>=0.99 else 0.0 for x in op]
excl=collections.Counter()
per=collections.defaultdict(lambda: collections.defaultdict(list))  # N -> state -> list[(event,lock,payoffmiss)]
nall=collections.Counter()
for cid,u in un.items():
    s=settle(ms[cid])
    if s is None: excl["not_decisive_or_unresolved"]+=1; continue
    for k,idx in u["first"].items():
        rc=u["recs"][idx];sj=s[rc["j"]]
        for N in ("3","10","30","inf"):
            L=rc["lock"][N]
            per[N][k].append((u["event"],L,0.0 if L else sj-rc["q"]))
nmark=len(per["10"]["all"])
pcs=collections.Counter();pall_tot=0
for cid,u in un.items():
    if settle(ms[cid]) is None: continue
    pall_tot+=u["pall"]
    for k,v in u["pc"].items(): pcs[k]+=v
import itertools
_s=["all"]+[f"{f}{b}" for f in "ABCDEF" for b in range(3)]+[f"{f1}{b1}&{f2}{b2}" for f1,f2 in itertools.combinations("ABCDEF",2) for b1 in range(3) for b2 in range(3)]
assert len(_s)==154
STATES=_s
rng=np.random.default_rng(20261221)
def agg(rows):
    ev=collections.OrderedDict()
    for e,L,M in rows:
        a=ev.setdefault(e,[0,0,0.0,0]);a[0]+=1;a[1]+=L;a[2]+=M;a[3]+=(1-L)
    return np.array(list(ev.values()),float),list(ev.keys())
def stat(n,Ls,Ms,Us):
    P=Ls/n;m=np.where(Us>0,Ms/np.maximum(Us,1),0.0);l=-m
    Ps=np.where(l>0,l/(l+D),0.0);e=(Ls*D+Ms)/n
    return P,l,Ps,P-Ps,e
def boot(A,B_,alpha):
    E=len(A);res=[];
    done=0
    while done<B_:
        c=min(2000,B_-done);idx=rng.integers(0,E,(c,E))
        n=A[:,0][idx].sum(1);Ls=A[:,1][idx].sum(1);Ms=A[:,2][idx].sum(1);Us=A[:,3][idx].sum(1)
        res.append(np.stack(stat(n,Ls,Ms,Us)));done+=c
    r=np.concatenate(res,axis=1)  # (5,B)
    return r
def summarize(rows,alpha):
    A,evs=agg(rows);n=A[:,0].sum()
    P,l,Ps,S,e=stat(n,A[:,1].sum(),A[:,2].sum(),A[:,3].sum())
    r=boot(A,B,alpha)
    q=lambda x,p:float(np.percentile(x,p))
    # halves by event
    rr=random.Random(7);allev=sorted(set(evs));rr.shuffle(allev);h1=set(allev[:len(allev)//2])
    hv=[]
    for h in (True,False):
        sel=[i for i,ev in enumerate(evs) if (ev in h1)==h]
        if not sel: hv.append((float("nan"),float("nan")));continue
        a=A[sel];nn=a[:,0].sum();_,_,_,S2,e2=stat(nn,a[:,1].sum(),a[:,2].sum(),a[:,3].sum());hv.append((float(S2),float(e2)))
    return dict(n=int(n),k=len(evs),P=float(P),l=float(l),Pstar=float(Ps),S=float(S),e=float(e),
        P_lo=q(r[0],2.5),P_hi=q(r[0],97.5),S_p5=q(r[3],5),S_p25=q(r[3],2.5),S_alpha=q(r[3],100*alpha),
        e_p5=q(r[4],5),e_alpha=q(r[4],100*alpha),halves=hv)
lines=[];res={}
hdr="state\tn\tk\tshare%\tpshare%\tP%\tP*%\tmiss_cost_c\tnet_c/sh\tP_95CI%\tS_p5_c\te_p5_c\thalvesS_c\thalvesE_c\tnote"
nall=per["10"]["all"].__len__()
alpha=0.05
gate=None
if mode=="--holdout":
    gate=json.load(open(aux));alpha=0.05/max(1,len(gate["states"]))
for N in (("10","3","30","inf") if mode=="--gate" else ("10",)):
    lines.append(f"## N={N} min  (units=markets with an eligible print: {nall}; excluded: {dict(excl)})")
    lines.append(hdr)
    for st in STATES:
        rows=per[N][st]
        if not rows:
            lines.append(f"{st}\t0\t0\t0\t0\t-\t-\t-\t-\t-\t-\t-\t-\t-\tEMPTY");continue
        s=summarize(rows,alpha);res[(N,st)]=s;share=s["n"]/nall
        note=""
        if N=="10":
            pshare=pcs[st]/pall_tot;s["pshare"]=pshare
            ok_cov=share>=0.10 and pshare>=0.10 and s["n"]>=100
            if mode=="--gate":
                s["fit_pass"]=ok_cov and s["S_p5"]>0;note=("FITPASS"+(" directional" if s["l"]<=0 else "")) if s["fit_pass"] else ""
            else:
                inG=st in gate["states"]
                s["hold_pass"]=inG and ok_cov and s["k"]>=30 and s["S_alpha"]>0
                note=(("HOLDPASS"+(" directional" if s["l"]<=0 else "")) if s["hold_pass"] else "")+("" if inG else " (not fit-gate)")
        lines.append("\t".join(map(str,[st,s["n"],s["k"],f"{100*share:.1f}",f"{100*pcs[st]/pall_tot:.1f}",f"{100*s['P']:.1f}",f"{100*s['Pstar']:.1f}",f"{100*s['l']:.1f}",f"{100*s['e']:.2f}",f"{100*s['P_lo']:.1f}-{100*s['P_hi']:.1f}",f"{100*s['S_p5']:.1f}",f"{100*s['e_p5']:.2f}",f"{100*s['halves'][0][0]:.1f}/{100*s['halves'][1][0]:.1f}",f"{100*s['halves'][0][1]:.2f}/{100*s['halves'][1][1]:.2f}",note])))
# min detectable effect on the all state
rows=per["10"]["all"];pay=np.array([ (D if L else M) for _,L,M in rows]);sd=pay.std(ddof=1)
lines.append(f"\nall-state: units {len(rows)} sd/share {100*sd:.1f}c  MDE(80% power, one-sided 5%) = {100*(1.645+0.84)*sd/len(rows)**0.5:.2f}c per share (ignoring cluster)")
passed=[st for (N,st),s in res.items() if N=="10" and s.get("fit_pass" if mode=="--gate" else "hold_pass")]
lines.append(f"{'FIT' if mode=='--gate' else 'HOLDOUT'} passing states ({len(passed)}): {passed}")
open(OUT,"w").write("\n".join(lines)+"\n")
if mode=="--gate": json.dump({"states":passed},open(aux or OUT+".gate.json","w"))
print("\n".join(lines[-3:]))
