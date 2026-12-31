import json,random,collections
D=json.load(open("rob_rows.json")); R=D["rows"]; random.seed(5)
def mret(o,cap=5.0,filt=lambda j,q:True):
    c=e=0.
    for j,q,s,t in o["prints"]:
        if not filt(j,q): continue
        w=min(s,cap); c+=w*q; e+=w*(o["op"][j]-q)
    return (e/c if c else None),c,e
def boot(rows,f,cl="game",B=1000,weighted=False):
    vals=[(o,)+tuple(f(o)) for o in rows]; vals=[v for v in vals if v[1] is not None]
    g=collections.defaultdict(list)
    for v in vals: g[v[0][cl]].append(v)
    G=list(g.values())
    def stat(s): return (sum(v[3] for v in s)/sum(v[2] for v in s)) if weighted else sum(v[1] for v in s)/len(s)
    bs=sorted(stat([v for _ in G for v in random.choice(G)]) for _ in range(B))
    return f"{100*stat(vals):+6.2f} [{100*bs[int(.025*B)]:+6.2f},{100*bs[int(.975*B)]:+6.2f}] n={len(vals)} cl={len(G)}"
bal=lambda o:abs(o["m0"]-.5)
B3=((0,.1),(.1,.2),(.2,.3))
print("== Balance buckets: event-cluster vs game-cluster, equal-wt vs $-wt, cap 1/5/inf")
for lo,hi in B3:
    S=[o for o in R if lo<=bal(o)<hi]
    print(f"|d| {lo}-{hi}: evtCL {boot(S,mret,'event')} | gameCL {boot(S,mret)} | $wt {boot(S,mret,weighted=True)} | cap1 {boot(S,lambda o:mret(o,1))} | capInf {boot(S,lambda o:mret(o,1e12))}")
print("== Flow")
for nm,sel in (("<1k",lambda o:o["pre_usd"]<1e3),(">=1k",lambda o:o["pre_usd"]>=1e3)):
    S=[o for o in R if sel(o)]
    print(nm, "evtCL",boot(S,mret,'event'),"| gameCL",boot(S,mret),"| $wt",boot(S,mret,weighted=True),"| capInf",boot(S,lambda o:mret(o,1e12)))
print("== Price-level control: per-print edge by maker price q, balanced vs unbalanced markets (game-clustered, $-wt)")
for qlo in (0.2,0.3,0.4,0.5,0.6,0.7):
    f=lambda j,q,qlo=qlo:qlo<=q<qlo+.1 or (qlo==0.7 and q<=0.8)
    row=[]
    for nm,sel in (("bal<.1",lambda o:bal(o)<.1),("bal.1-.2",lambda o:.1<=bal(o)<.2),("bal.2-.3",lambda o:.2<=bal(o)<.3)):
        S=[o for o in R if sel(o)]
        row.append(nm+" "+boot(S,lambda o:mret(o,5,f),weighted=True))
    print(f"q {qlo:.1f}-{qlo+.1:.1f}: "+" | ".join(row))
print("== Unbalanced (|d| .2-.3): favorite leg vs underdog leg (game-cl, $-wt)")
S=[o for o in R if .2<=bal(o)<.3]
fav=lambda o:0 if o["m0"]>=.5 else 1
print("fav leg ",boot(S,lambda o:mret(o,5,lambda j,q,o=o:j==fav(o)),weighted=True))
print("dog leg ",boot(S,lambda o:mret(o,5,lambda j,q,o=o:j!=fav(o)),weighted=True))
print("== Calibration / selection: favorite win rate vs m0, kept vs all decisive closed markets with a start price")
A=D["allm"]
for lo,hi in B3:
    for nm,S in (("kept",[o for o in R if lo<=bal(o)<hi]),("all decisive",[o for o in A if o["decisive"] and lo<=abs(o["m0"]-.5)<hi]),("decisive n<5",[o for o in A if o["decisive"] and o["n"]<5 and lo<=abs(o["m0"]-.5)<hi])):
        if not S: continue
        imp=sum(max(o["m0"],1-o["m0"]) for o in S)/len(S); win=sum(o["op"][0 if o["m0"]>=.5 else 1] for o in S)/len(S)
        print(f"|d| {lo}-{hi} {nm:13} n={len(S):4} implied fav {imp:.3f} realised {win:.3f}")
