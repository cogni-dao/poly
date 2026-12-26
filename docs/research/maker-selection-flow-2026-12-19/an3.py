# Split-half stability and the combined balance x pre-start-flow cut (event-cluster bootstrap).
import json,random,collections,datetime,sys
R=json.load(open("tox_rows.json")); random.seed(11)
ms=json.load(open((sys.argv[1] if len(sys.argv)>1 else "../maker-market-type-2026-12-19/data/")+"all_mk.json"))
def st(c):
    s=ms[c]["gameStartTime"].replace(" ","T"); s=s+":00" if s.endswith("+00") else s
    return datetime.datetime.fromisoformat(s)
for o in R: o["d"]=st(o["cid"])
med=sorted(o["d"] for o in R)[len(R)//2]
def m(v): return 100*sum(v)/max(1,len(v))
for half,sel in (("H1",lambda o:o["d"]<med),("H2",lambda o:o["d"]>=med)):
    S=[o for o in R if sel(o)]
    b=[[o["ret"] for o in S if lo<=abs(o["m0"]-.5)<hi] for lo,hi in ((0,.1),(.1,.2),(.2,.3))]
    lo=[o["ret"] for o in S if o["pre_usd"]<1e3]; hi=[o["ret"] for o in S if o["pre_usd"]>=1e3]
    T=lambda t:[o["ret"] for o in S if o["type"]==t and abs(o["m0"]-.5)<.2]
    print(f"{half} n={len(S)} balance<.1:{m(b[0]):+.2f} .1-.2:{m(b[1]):+.2f} .2-.3:{m(b[2]):+.2f} | pre$<1k:{m(lo):+.2f} >=1k:{m(hi):+.2f} | |d|<.2 ML:{m(T('moneyline')):+.2f} TOT:{m(T('totals')):+.2f} SPR:{m(T('spreads')):+.2f}")
g=collections.defaultdict(list)
for o in R: g[(abs(o["m0"]-.5)<.15, o["pre_usd"]>=1e3)].append(o)
for k,v in sorted(g.items()):
    E=collections.defaultdict(list)
    for o in v: E[o["event"]].append(o)
    E=list(E.values()); bs=sorted(sum(o["ret"] for o in s)/len(s) for s in ([o for _ in E for o in random.choice(E)] for _ in range(1000)))
    print(f"balanced={k[0]!s:5} flow>=1k={k[1]!s:5} n={len(v):4} edge {m([o['ret'] for o in v]):+.2f} [{100*bs[25]:+.2f},{100*bs[975]:+.2f}] share of maker $ {sum(o['cost'] for o in v)/sum(o['cost'] for o in R):.2f}")
