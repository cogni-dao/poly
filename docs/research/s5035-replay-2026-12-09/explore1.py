import sys; sys.path.insert(0, "."); 
import statistics as st
from lib import *
rn1 = build_markets("rn1"); flag = build_markets("flag")
elig = {k:m for k,m in rn1.items() if WIN_START <= m["finished_at"] <= WIN_END}
fel = {k:m for k,m in flag.items() if WIN_START <= m["finished_at"] <= WIN_END}
print("rn1 markets built", len(rn1), "eligible 7d", len(elig), " flag eligible", len(fel))
comp = [k for k in fel if k in elig]
print("flag comparable (in rn1 eligible)", len(comp), "flag-only", len([k for k in fel if k not in elig]))
gaps=[abs(elig[k]["ret"]-fel[k]["ret"]) for k in comp]
print("within10 of comparable", sum(g<=10 for g in gaps)/len(gaps), "median", st.median(gaps), "mean", sum(gaps)/len(gaps))
print("within10 of eligible", sum(g<=10 for g in gaps)/len(elig))
nl=[len(m["legs"]) for m in elig.values()]
print("legs per market p50/p90/p99/max", st.median(nl), sorted(nl)[int(.9*len(nl))], sorted(nl)[int(.99*len(nl))], max(nl))
print("rn1 7d return", 100*sum(m['pnl'] for m in elig.values())/sum(m['cost'] for m in elig.values()))
