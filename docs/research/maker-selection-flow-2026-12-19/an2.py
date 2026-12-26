import json,random,collections,math

def solve(A,b):
    n=len(A);M=[A[i][:]+[b[i]] for i in range(n)]
    for c in range(n):
        p=max(range(c,n),key=lambda r:abs(M[r][c]));M[c],M[p]=M[p],M[c]
        for r in range(n):
            if r!=c:
                f=M[r][c]/M[c][c];M[r]=[x-f*y for x,y in zip(M[r],M[c])]
    return [M[i][n]/M[i][i] for i in range(n)]
def pct(v,q):
    v=sorted(v);return v[int(q/100*(len(v)-1))]
R=json.load(open("tox_rows.json")); random.seed(3)
T=lambda o:o["type"] if o["type"] in("moneyline","spreads","totals") else "other"
R=[o for o in R if T(o)!="other"]
def feats(o):
    d=abs(o["m0"]-0.5)
    return [1, T(o)=="totals", T(o)=="spreads", d, math.log10(1+o["pre_usd"]), math.log10(1+o["n"])]
names=["const","totals","spreads","|mid-0.5|","log10 pre$","log10 prints"]
ev=collections.defaultdict(list)
for o in R: ev[o["event"]].append(o)
E=list(ev.values())
def fit(rows,key):
    X=[list(map(float,feats(o))) for o in rows]; y=[o[key] for o in rows]; k=len(X[0])
    A=[[sum(x[i]*x[j] for x in X) for j in range(k)] for i in range(k)]; b=[sum(x[i]*yy for x,yy in zip(X,y)) for i in range(k)]
    return solve(A,b)
for key in ("ret","ret5"):
    b=fit(R,key); bs=[]
    for _ in range(400):
        s=[o for _ in E for o in random.choice(E)]; bs.append(fit(s,key))
    print(f"\nOLS {key} (n={len(R)} markets, {len(E)} events; event-cluster bootstrap 95% CI)")
    for i,nm in enumerate(names):
        lo,hi=pct([x[i] for x in bs],2.5),pct([x[i] for x in bs],97.5); print(f"  {nm:14}{100*b[i]:+8.2f}  [{100*lo:+7.2f},{100*hi:+7.2f}]")
# type within balanced bucket
print("\nType within |mid-0.5| buckets (settle edge %, mean, n)")
for lo,hi in ((0,.1),(.1,.2),(.2,.3)):
    row=[]
    for t in ("moneyline","totals","spreads"):
        v=[o["ret"] for o in R if T(o)==t and lo<=abs(o["m0"]-.5)<hi]
        row.append(f"{t}:{100*sum(v)/max(1,len(v)):+6.2f} (n={len(v)})")
    print(f"  {lo:.1f}-{hi:.1f}  "+"  ".join(row))
print("\nShare of markets with |mid-0.5|<0.1:", {t: round(sum(1 for o in R if T(o)==t and abs(o['m0']-.5)<.1)/sum(1 for o in R if T(o)==t),2) for t in ("moneyline","totals","spreads")})
