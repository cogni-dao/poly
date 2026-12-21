# T23 sequential read (Addendum A of PREREGISTRATION.txt). Frozen before any capture is read.
# Usage:  python3 -I eseq.py add CAPTURE.jsonl STATE.json   one qualifying capture, once, in footer order
#         python3 -I eseq.py show STATE.json                 e-values and verdict from the stored per-event values
#         python3 -I eseq.py sim MU SD N PATHS               power and false-pass check on synthetic normal diffs (no capture data)
# Per event e (one game): d_FB(e), d_FM(e) = mean 60 s markout of arm F minus arm B (and M), c a share, from the frozen queuesim.run.
import sys,os,json,math,random
B=5.0                      # winsor bound, c a share, applied to d_FB for the e-process only (T19 per-event sd was 1.10 c)
RMIN=1.0                    # c a share, smallest edge worth a build
GRID=(0.25,0.5,0.75,0.9)    # fixed bet sizes, equal weights: a mixture of fixed-bet martingales is an e-process
N_TRIALS=2                  # T19 primary test + this primary test (quant-proof-checklist step 4); F-M, MC-M, arm rates carry no test
PASS_E=max(44,20*N_TRIALS)  # level-2 floor 44 (z=2) and 20 x N
KILL_E=20
def e_pass(x):
    ys=[max(-B,min(B,v))/B for v in x]
    return sum(math.prod(1+l*y for y in ys) for l in GRID)/len(GRID)
def e_kill(x):
    s=B+RMIN                # H0: mean of winsorised d_FB >= RMIN; W=(RMIN-z)/s lies in [-(B-RMIN)/s, 1]
    ws=[(RMIN-max(-B,min(B,v)))/s for v in x]
    return sum(math.prod(1+l*w for w in ws) for l in GRID)/len(GRID)
def verdict(st):
    ev=st["events"];fb=[e["fb"] for e in ev];fm=[e["fm"] for e in ev if e["fm"] is not None]
    out={"events":len(ev),"mean_fb":(sum(fb)/len(fb) if fb else None),"mean_fm":(sum(fm)/len(fm) if fm else None)}
    out["E_pass"]=e_pass(fb);out["E_kill"]=e_kill(fb)
    out["PASS"]=bool(fb) and out["E_pass"]>=PASS_E and out["mean_fb"]>=RMIN and out["mean_fm"] is not None and out["mean_fm"]>=0.5
    out["KILL"]=out["E_kill"]>=KILL_E
    out["rule"]="PASS needs E_pass>=%g, mean F-B>=%g c and mean F-M>=0.5 c; KILL is E_kill>=%g"%(PASS_E,RMIN,KILL_E)
    return out
def add(cap,statep):
    here=os.path.dirname(os.path.abspath(__file__))
    qdir=os.path.join(here,"..","..","maker-real-fill-replay-2026-12-21","scripts")
    sys.path.insert(0,qdir);sys.argv=["queuesim",".",]
    import queuesim as Q
    st=json.load(open(statep)) if os.path.exists(statep) else {"events":[],"listed":[]}
    slug,ent,out,n=Q.run(cap)
    if any(e["slug"]==slug for e in st["events"]+st["listed"]): print("already read",slug);return
    per={}
    for arm in ("F","B","M"):
        v=[x[5] for x in out if x[2]==arm and x[5] is not None]
        per[arm]=sum(v)/len(v) if v else None
    if per["F"] is None or per["B"] is None:
        st["listed"].append({"slug":slug,"why":"no F and B pair","per":per})
    else:
        st["events"].append({"slug":slug,"fb":per["F"]-per["B"],"fm":(per["F"]-per["M"] if per["M"] is not None else None),"per":per})
    json.dump(st,open(statep,"w"),indent=1);print(json.dumps(verdict(st)))
def sim(mu,sd,n,paths):
    random.seed(20261221);hit=[];fp=0
    for _ in range(paths):
        x=[];done=None
        for i in range(n):
            x.append(random.gauss(mu,sd))
            if done is None and e_pass(x)>=PASS_E and sum(x)/len(x)>=RMIN: done=i+1
        hit.append(done)
    ok=sorted(h for h in hit if h is not None)
    med=ok[len(ok)//2] if ok else None
    print("mu %.2f sd %.2f n_max %d paths %d: pass rate %.3f, median events to pass %s"%(mu,sd,n,paths,len(ok)/paths,med))
if __name__=="__main__":
    c=sys.argv[1]
    if c=="add": add(sys.argv[2],sys.argv[3])
    elif c=="show": print(json.dumps(verdict(json.load(open(sys.argv[2]))),indent=1))
    elif c=="sim": sim(float(sys.argv[2]),float(sys.argv[3]),int(sys.argv[4]),int(sys.argv[5]))
