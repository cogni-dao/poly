import sys; sys.path.insert(0, ".")
from replay import *
E=len(M)
# anatomy of missing legs for gm=2, T=60, k=0.006
k=0.006; sl=k*W_NOW; T=60; gm=2
cnt=collections.Counter(); share=collections.defaultdict(float)
for key,(m,t0,fin,legs) in M.items():
    kfix=sl/W_day(t0)
    tent=gate_entry(legs,lambda t:kfix,T,gm)
    if tent is None: continue
    ml=m["legs"]
    conds_at_entry={ml[i]["cond"] for i,g in enumerate(legs) if g.first<=tent}
    for i,g in enumerate(legs):
        held,_=leg_final(g,lambda t:kfix,kfix)
        if held>0: continue
        late = g.first>tent
        kind = "opposite_of_held_condition" if ml[i]["cond"] in conds_at_entry else "new_condition"
        cnt[(late,kind)]+=1; share[(late,kind)]+=ml[i]["cost"]/m["cost"]
print("missing legs at gm=2,T=60,k=0.006 (late=opened after entry):")
for kk,v in cnt.items(): print(kk,v,"mean cost share of market %.2f%%"%(100*share[kk]/v))
# entry gap where RN1 had only one outcome of a condition at entry and later added the other
