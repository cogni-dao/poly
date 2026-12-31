# Outcome-luck adjustment: reweight favorite-won / favorite-lost markets to the start-implied favorite probability.
import json,random,collections
D=json.load(open("rob_rows_n1.json")); R=D["rows"]; random.seed(9)
def ret(o):
    c=e=0.
    for j,q,s,t in o["prints"]:
        w=min(s,5.); c+=w*q; e+=w*(o["op"][j]-q)
    return e/c
for o in R:
    o["r"]=ret(o); f=0 if o["m0"]>=.5 else 1; o["fw"]=o["op"][f]>=.99; o["pf"]=max(o["m0"],1-o["m0"])
def adj(S):
    W=[o for o in S if o["fw"]]; L=[o for o in S if not o["fw"]]
    if not W or not L: return None
    p=sum(o["pf"] for o in S)/len(S)
    return p*sum(o["r"] for o in W)/len(W)+(1-p)*sum(o["r"] for o in L)/len(L)
def bootc(S,f,B=1000):
    g=collections.defaultdict(list)
    for o in S: g[o["game"]].append(o)
    G=list(g.values()); bs=sorted(x for x in (f([o for _ in G for o in random.choice(G)]) for _ in range(B)) if x is not None)
    return f"{100*f(S):+6.2f} [{100*bs[int(.025*len(bs))]:+6.2f},{100*bs[int(.975*len(bs))]:+6.2f}]"
raw=lambda S:sum(o["r"] for o in S)/len(S)
cuts=[("|d|<.1",lambda o:abs(o["m0"]-.5)<.1),("|d|.1-.2",lambda o:.1<=abs(o["m0"]-.5)<.2),("|d|.2-.3",lambda o:.2<=abs(o["m0"]-.5)<.3),
      ("flow<1k",lambda o:o["pre_usd"]<1e3),("flow>=1k",lambda o:o["pre_usd"]>=1e3),
      ("bal<.15&flow>=1k",lambda o:abs(o["m0"]-.5)<.15 and o["pre_usd"]>=1e3),("neither",lambda o:abs(o["m0"]-.5)>=.15 and o["pre_usd"]<1e3)]
for nm,sel in cuts:
    S=[o for o in R if sel(o)]
    print(f"{nm:18} n={len(S):4} fav realised {sum(o['fw'] for o in S)/len(S):.3f} vs implied {sum(o['pf'] for o in S)/len(S):.3f} | raw {bootc(S,raw)} | luck-adjusted {bootc(S,adj)}")
