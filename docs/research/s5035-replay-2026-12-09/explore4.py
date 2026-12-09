import sys; sys.path.insert(0, ".")
import statistics as st, collections, bisect
from lib import *
rn1 = build_markets("rn1")
elig = {k:m for k,m in rn1.items() if WIN_START <= m["finished_at"] <= WIN_END}
tr = json.load(open(D+"rn1-trades.json"))
by = collections.defaultdict(list)
for t in tr: by[t["event_slug"] or t["condition_id"]].append(t)
us=[]; ws=[]
rel=[]
for k,m in elig.items():
    if k not in by: continue
    first={l["token"]:l["first"] for l in m["legs"]}
    t0=min(first.values()); fin=m["finished_at"]
    for t in by[k]:
        if t["token_id"] not in first: continue
        u=(t["timestamp"]-t0)/max(1,fin-t0)
        us.append(u); ws.append(t["size"])
        rel.append((t["timestamp"]-t0)/3600)
print(len(us))
qs=[0.1,0.25,0.5,0.75,0.9,0.99]
srt=sorted(zip(us,ws)); tot=sum(ws); c=0; out=[]; qi=0
for u,w in srt:
    c+=w
    while qi<len(qs) and c/tot>=qs[qi]: out.append((qs[qi],round(u,3))); qi+=1
print("weighted quantiles of u", out)
print("hours since first entry: p50", st.median(rel), "p90", sorted(rel)[int(.9*len(rel))])
life=[(m["finished_at"]-min(l["first"] for l in m["legs"]))/3600 for m in elig.values()]
print("market life h p50/p90", st.median(life), sorted(life)[int(.9*len(life))])
# leg opening delay
d=[]; cs=[]
for m in elig.values():
    t0=min(l["first"] for l in m["legs"])
    for l in m["legs"]:
        d.append((l["first"]-t0)/60); cs.append(l["cost"])
tc=sum(cs)
for thr in (1,5,30,120):
    print("cost share of legs opening >%d min after first leg"%thr, sum(c for dd,c in zip(d,cs) if dd>thr)/tc, " count share", sum(dd>thr for dd in d)/len(d))
