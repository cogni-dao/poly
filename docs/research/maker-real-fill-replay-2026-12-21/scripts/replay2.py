import json,sys,math,gzip,bisect,datetime,os
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
DATA=sys.argv[1] if len(sys.argv)>1 else "data"; sys.argv=[sys.argv[0],DATA]
import replay as R
D=DATA;conds=R.conds;FIT=R.FIT;TEST=R.TEST
tapes={}
def tape(c):
    if c not in tapes:
        try: d=json.load(gzip.open(f"{D}/tapes/{c}.json.gz"))
        except Exception: d=None
        if not d: tapes[c]=None
        else:
            rows=sorted(d["rows"],key=lambda x:x["timestamp"])
            tapes[c]=([x["timestamp"] for x in rows],rows,d["trunc"])
    return tapes[c]
def imp(x,i): return x["price"] if x["outcome_index"]==i else 1-x["price"]
def mark(c,i,t):
    T=tape(c)
    if not T: return None
    k=bisect.bisect_right(T[0],t)-1
    return imp(T[1][k],i) if k>=0 else None
def sellpx(x,i):
    # sell pressure on leg i: taker SELL of i, or taker BUY of the other leg
    if x["outcome_index"]==i and x["side"]=="SELL": return x["price"]
    if x["outcome_index"]!=i and x["side"]=="BUY": return 1-x["price"]
    return None
def fills(rule):
    """yield kept fills (cond, ev, i, price, size, time) under one tape rule applied to the actual fills"""
    kind=rule[0]
    for c,x in conds.items():
        T=tape(c)
        if T is None: continue
        last={}
        for r in x["rs"]:
            i=r["outcome_index"];p=r["price"];s=r["size"];t=r["timestamp"]
            if kind=="actual": yield c,x,i,p,s,t
            elif kind=="dist":
                k,strict=rule[1],rule[2];L=round(p-0.01*k,4)
                if L<=0: continue
                a=bisect.bisect_left(T[0],t);b=bisect.bisect_right(T[0],t+120);vol=0;tf=None
                for y in T[1][a:b]:
                    q=sellpx(y,i)
                    if q is None: continue
                    if (q<L-1e-9) if strict else (q<=L+1e-9):
                        vol+=y["size"]; tf=tf or y["timestamp"]
                if tf: yield c,x,i,L,(s if strict else min(s,vol)),tf
            elif kind=="vel":
                V=rule[1];m1=mark(c,i,t-1);m0=mark(c,i,t-6)
                if m1 is not None and m0 is not None and abs(m1-m0)>=V/100-1e-9: continue
                yield c,x,i,p,s,t
            elif kind=="pause":
                X=rule[1]
                if i in last and t-last[i]<X: continue
                last[i]=t; yield c,x,i,p,s,t
            elif kind=="edge":
                e=rule[1];m=mark(c,i,t-1)
                if m is None or m<p+e-1e-9: continue
                yield c,x,i,p,s,t
            elif kind=="clock":
                g=x["g"]
                if not g: continue
                el=(t-g)/60
                if (el<=30)==(rule[1]=="early") and el>=-5: yield c,x,i,p,s,t
def score(rule):
    pe={"settle":defaultdict(float),"m5":defaultdict(float),"m30":defaultdict(float)};n=0;cost=0;sh=0
    for c,x,i,p,s,t in fills(rule):
        n+=1;cost+=s*p;sh+=s
        pe["settle"][x["ev"]]+=s*(x["po"][i]-p)
        for k,h in (("m5",300),("m30",1800)):
            m=mark(c,i,t+h)
            if m is not None: pe[k][x["ev"]]+=s*(m-p)
    return pe,n,cost,sh
def st(pe,S):
    v=[pe.get(e,0.0) for e in S];n=len(v);m=sum(v)/n;sd=math.sqrt(sum((a-m)**2 for a in v)/(n-1))
    return sum(v),m,(m/(sd/math.sqrt(n)) if sd else 0),sum(sorted(v)[:-3])
def show(name,rule):
    pe,n,cost,sh=score(rule)
    out="%-26s fills %4d cost %7.0f |"%(name,n,cost)
    for k in ("m5","m30","settle"):
        f=st(pe[k],FIT);t=st(pe[k],TEST);tot=sum(pe[k].values())
        out+=" %s all %+7.2f (%+5.2fc/sh) FIT %+7.2f t%+5.2f TEST %+7.2f t%+5.2f ex3 %+7.2f |"%(k,tot,100*tot/sh if sh else 0,f[0],f[2],t[0],t[2],t[3])
    print(out)
if __name__=="__main__":
    have=sum(1 for c in conds if tape(c) is not None);tr=sum(1 for c in conds if tape(c) and tape(c)[2])
    print("conditions",len(conds),"with tape",have,"truncated",tr)
    show("T0 actual",("actual",))
    for k in (1,2,3):
        show("T9 dist -%dc optimistic"%k,("dist",k,False)); show("T9 dist -%dc pessimistic"%k,("dist",k,True))
    for V in (3,2,1): show("T10 velocity pause %dc"%V,("vel",V))
    for X in (60,120,300): show("T11 leg pause %ds"%X,("pause",X))
    for e in (0.01,0.02): show("T12 edge>=%.2f"%e,("edge",e))
    show("T13 first 30 min",("clock","early")); show("T13 after 30 min",("clock","late"))
    print("== edge-at-fill table (last print on the leg >=1 s before, minus our price), actual fills")
    b=defaultdict(lambda:[0,0,0,0,0])
    for c,x,i,p,s,t in fills(("actual",)):
        m=mark(c,i,t-1);m5=mark(c,i,t+300)
        if m is None or m5 is None: continue
        e=round((m-p)*100);key=max(-3,min(5,e));B=b[key];B[0]+=1;B[1]+=s;B[2]+=s*(m5-p);B[3]+=s*(x["po"][i]-p);B[4]+=s*p
    for k in sorted(b): B=b[k];print("edge %+dc fills %4d m5 %+6.2fc/sh settle %+6.2fc/sh roc %+5.1f%%"%(k,B[0],100*B[2]/B[1],100*B[3]/B[1],100*B[3]/B[4]))
