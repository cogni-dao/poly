import sys,os,json,gzip,math,bisect,glob
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay as R
D=sys.argv[1];conds=R.conds
B=[(-180,-60,"a -180..-60"),(-60,-30,"b -60..-30"),(-30,-10,"c -30..-10"),(-10,0,"d -10..0"),(0,30,"e in 0..30"),(30,90,"f in 30..90"),(90,1e9,"g in 90+")]
def bucket(el):
    for lo,hi,n in B:
        if lo<=el<hi: return n
    return None
def imp(x,i): return x["price"] if x["outcome_index"]==i else 1-x["price"]
agg=defaultdict(lambda:dict(n=0,sh=0.0,usd=0.0,m5=defaultdict(float),m30=0.0,st=0.0,ks=0.0,ksh=0.0))
nt=0;trunc=0
for c,x in conds.items():
    try: d=json.load(gzip.open(f"{D}/pre/{c}.json.gz"))
    except Exception: continue
    nt+=1;trunc+=1 if d["trunc"] else 0
    g=d["g"];rows=sorted(d["rows"],key=lambda r:r["timestamp"]);ts=[r["timestamp"] for r in rows];n=len(rows)
    def mark(i,t):
        k=bisect.bisect_right(ts,t)-1
        return imp(rows[k],i) if k>=0 else None
    for a in range(n):
        y=rows[a];t=y["timestamp"];el=(t-g)/60;bk=bucket(el)
        if bk is None: continue
        j=y["outcome_index"];q=y["price"];s=y["size"]
        if not(0.02<q<0.98) or not s or s<=0: continue
        sell=(y["side"]=="SELL")
        # maker's leg and price: taker SELL j at q -> maker buys j at q; taker BUY j at q -> maker buys the other leg at 1-q
        i=j if sell else 1-j;p=q if sell else 1-q
        m5=mark(i,t+300);m30=mark(i,t+1800)
        if m5 is None or m30 is None: continue
        prev=mark(i,t-1)
        thr=(prev is not None) and (p<=prev-0.01+1e-9)
        for key in ((bk,"all"),(bk,"through") if thr else (bk,"not through")):
            A=agg[key];A["n"]+=1;A["sh"]+=s;A["usd"]+=s*p;A["m5"][x["ev"]]+=s*(m5-p);A["m30"]+=s*(m30-p);A["st"]+=s*(x["po"][i]-p)
            if el<0:
                mk=mark(i,g)
                if mk is not None: A["ks"]+=s*(mk-p);A["ksh"]+=s
print("conditions with pre tape",nt,"truncated",trunc)
print("%-26s prints    shares  notional$ events | m5 c/sh  t(ev) | m30 c/sh | at-start c/sh | settle c/sh"%"minutes to start : set")
for key in sorted(agg):
    A=agg[key];v=list(A["m5"].values());n=len(v);mu=sum(v)/n if n else 0
    sd=math.sqrt(sum((a-mu)**2 for a in v)/(n-1)) if n>1 else 0;t=mu/(sd/math.sqrt(n)) if sd else 0
    print("%-26s %6d %9.0f %10.0f %5d | %+6.2f %+6.2f | %+6.2f | %s | %+6.2f"%(key[0]+" : "+key[1],A["n"],A["sh"],A["usd"],n,100*sum(v)/A["sh"],t,100*A["m30"]/A["sh"],("%+6.2f"%(100*A["ks"]/A["ksh"]) if A["ksh"] else "   n/a"),100*A["st"]/A["sh"]))
