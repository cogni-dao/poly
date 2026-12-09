import sys; sys.path.insert(0, ".")
import statistics as st, collections
from lib import *
rn1 = build_markets("rn1")
elig = {k:m for k,m in rn1.items() if WIN_START <= m["finished_at"] <= WIN_END}
tr = json.load(open(D+"rn1-trades.json"))
by = collections.defaultdict(list)
for t in tr: by[t["event_slug"] or t["condition_id"]].append(t)
ok=bad=miss=0; ratios=[]; firsts=[]
for k,m in elig.items():
    ts=by.get(k)
    if not ts: miss+=1; continue
    tok=collections.defaultdict(float)
    for t in ts: tok[t["token_id"]]+=t["size"]
    good=all(abs(tok.get(l["token"],0)-l["size"])<=max(0.5,0.002*l["size"]) for l in m["legs"])
    ok+=good; bad+=(not good)
    if not good:
        r=sum(tok.get(l["token"],0) for l in m["legs"])/sum(l["size"] for l in m["legs"]); ratios.append(r)
print("eligible",len(elig),"no trades",miss,"exact",ok,"mismatch",bad, "mismatch ratio median", st.median(ratios) if ratios else None)
print(sorted(ratios)[:5], sorted(ratios)[-5:])
# multi-fill per tx? duration
life=[ (max(t["timestamp"] for t in by[k])-min(t["timestamp"] for t in by[k])) for k in elig if k in by]
print("trade-span p50/p90 h", st.median(life)/3600, sorted(life)[int(.9*len(life))]/3600)
print("fills per market p50/p90", st.median([len(by[k]) for k in elig if k in by]), sorted([len(by[k]) for k in elig if k in by])[int(.9*len(life))])
