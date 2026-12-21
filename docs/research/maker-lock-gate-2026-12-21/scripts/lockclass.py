"""lockclass.py FILLS_JSON MK_JSON|- [WINDOW_START_TS] -- the maker-lock-rate finding's class table with the proportional rule.
Lock: the two whole-market leg VWAPs sum to <= 0.97 and unmatched shares <= 10% of the market's filled shares.
FILLS_JSON: {"rows":[Data API /v2/activity rows], "now":ts?}; MK_JSON: {conditionId: {closed, outcomePrices}} or '-' to read key "mk" of FILLS_JSON.
Only BUY TRADE rows of two-outcome markets with a decisive Gamma outcome (outcomePrices sum to 1) count; unresolved markets are excluded."""
import json,sys,random
from collections import defaultdict
F=json.load(open(sys.argv[1]));mk=F["mk"] if sys.argv[2]=="-" else json.load(open(sys.argv[2]))
ws=int(sys.argv[3]) if len(sys.argv)>3 else (F["now"]-7*86400 if "now" in F else 0)
buys=[r for r in F["rows"] if r.get("type","TRADE")=="TRADE" and r["side"]=="BUY" and r["timestamp"]>=ws]
byc=defaultdict(list)
for r in buys: byc[r["condition_id"].lower()].append(r)
res=[];unres=0
for c,rs in byc.items():
    m=mk.get(c)
    try: po=[float(x) for x in json.loads(m["outcomePrices"])] if m and m.get("closed") else None
    except Exception: po=None
    if not po or len(po)!=2 or abs(sum(po)-1)>1e-6: unres+=1;continue
    sh=[0,0];co=[0,0]
    for r in rs: sh[r["outcome_index"]]+=r["size"];co[r["outcome_index"]]+=r["size"]*r["price"]
    mm=min(sh);two=mm>0;vw=[co[i]/sh[i] if sh[i] else 0 for i in (0,1)];hv=0 if sh[0]>=sh[1] else 1
    res.append(dict(ev=rs[0]["event_slug"],cost=sum(co),pnl=sh[0]*po[0]+sh[1]*po[1]-sum(co),two=two,pc=vw[0]+vw[1],un=sh[hv]-mm,tot=sh[0]+sh[1]))
n=len(res);C=sum(x["cost"] for x in res);P=sum(x["pnl"] for x in res)
print(f"resolved markets {n} (unresolved excluded {unres}) events {len({x['ev'] for x in res})} cost {C:.2f} net {P:.2f}")
def line(name,sel):
    xs=[x for x in res if sel(x)];c=sum(x["cost"] for x in xs);p=sum(x["pnl"] for x in xs)
    ev=defaultdict(float)
    for x in xs: ev[x["ev"]]+=x["pnl"]
    k=sorted(ev);random.Random(7).shuffle(k);h=set(k[:len(k)//2]);a=sum(v for e,v in ev.items() if e in h)
    print(f"{name:44s} mkts {len(xs):5d} ({100*len(xs)/n:4.0f}%) cost {c:11.1f} net {p:11.2f} roi {100*p/c if c else 0:6.1f}% halves {a:10.2f}/{p-a:10.2f}")
line("locked: pair<=0.97, unmatched<=10%",lambda x:x["two"] and x["pc"]<=0.97 and x["un"]<=0.1*x["tot"])
line("paired <=0.97, unmatched >10% (loose)",lambda x:x["two"] and x["pc"]<=0.97 and x["un"]>0.1*x["tot"])
line("paired 0.97-1.00",lambda x:x["two"] and 0.97<x["pc"]<=1.0)
line("paired >1.00",lambda x:x["two"] and x["pc"]>1.0)
line("never paired (one leg only)",lambda x:not x["two"])
