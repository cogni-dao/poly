import sys; sys.path.insert(0, ".")
from replay import *
K=0.006; SL=K*W_NOW; T=60; GM=2
nl=[]; no=[]; hours=collections.Counter()
for key,(m,t0,fin,legs) in M.items():
    kfix=SL/W_day(t0); tent=gate_entry(legs,lambda t:kfix,T,GM)
    if tent is None: continue
    nl.append(len(legs)); n=0
    for g in legs:
        held,buys=leg_final(g,lambda t:kfix,kfix)
        if held<=0: continue
        early=[b for b in buys if b[0]<tent]; late=[b for b in buys if b[0]>=tent]
        evs=([(tent,sum(s for _,s in early))] if early else [])+late
        n+=len(evs)
        for t,s in evs: hours[int(t//3600)]+=1
    no.append(n)
q=lambda a,p: sorted(a)[int(p*(len(a)-1))]
print(f"entered {len(nl)}; legs/market p50 {q(nl,.5)} p90 {q(nl,.9)} max {max(nl)}; orders/market (50-slice upper bound) p50 {q(no,.5)} p90 {q(no,.9)} max {max(no)}; total {sum(no)}")
hv=sorted(hours.values()); print("orders per clock hour p50",hv[len(hv)//2],"p90",hv[int(.9*(len(hv)-1))],"max",hv[-1], "of",len(hv),"active hours")
