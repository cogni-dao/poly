import sys; sys.path.insert(0, ".")
from replay import *
K=0.006; SL=K*W_NOW
rows,peak=evaluate("P_gate",SL,T_min=60,gm=2)
fin={k:M[k][2] for k in M}
mid=WIN_START+3.5*86400
for lab,sel in (("first half",lambda f:f<mid),("second half",lambda f:f>=mid)):
    r=[x for x in rows if sel(fin[x["key"]])]; E=sum(1 for k in M if sel(fin[k]))
    g=[abs(x["gap"]) for x in r]; w=sum(v<=10 for v in g)
    print(lab,f"entered {len(r)}/{E}  within10 {100*w/len(r):.1f}%  median {st.median(g):.2f}")
# Wilson interval
import math
n=len(rows); w=sum(abs(x["gap"])<=10 for x in rows); p=w/n; z=1.96
c=(p+z*z/(2*n))/(1+z*z/n); h=z*math.sqrt(p*(1-p)/n+z*z/(4*n*n))/(1+z*z/n)
print(f"overall {w}/{n} = {100*p:.1f}%  Wilson95 [{100*(c-h):.1f}, {100*(c+h):.1f}]")
# which misses: list the 5 markets with |gap|>10
bad=sorted([x for x in rows if abs(x["gap"])>10], key=lambda x:-abs(x["gap"]))
for x in bad: print("miss", x["key"], f"gap {x['gap']:+.1f}", "partial" if x["partial"] else "full", f"missing-share {100*x['miss_share']:.1f}%", f"rn1cost ${x['rn1cost']:,.0f}")
