import json,collections,sys
import os
P50=float(os.environ.get("PCT_USD","955")); SIDE=0.2; TOL=0.005; OUTF=os.environ.get("COPIED","data/copied.json")
r=json.load(open("data/rn1_trades.json"))
seen=set(); b=[]
for x in r:
    k=(x["transaction_hash"],x["token_id"],x["size"],x["price"],x["timestamp"])
    if k in seen: continue
    seen.add(k); b.append(x)
b.sort(key=lambda x:x["timestamp"])
cost=collections.defaultdict(float); sh=collections.defaultdict(float); ccost=collections.defaultdict(float)
copied={}; reasons=collections.Counter()
for x in b:
    t=x["token_id"]; c=x["condition_id"]
    cost[t]+=x["size"]*x["price"]; sh[t]+=x["size"]; ccost[c]+=x["size"]*x["price"]
    if t in copied: continue
    if cost[t]<P50: reasons["below_p50"]+=1; continue
    if cost[t]/ccost[c]<SIDE: reasons["minority"]+=1; continue
    vwap=cost[t]/sh[t]
    if x["price"]>vwap+TOL: reasons["vwap"]+=1; continue
    if x["price"]>=0.99 or x["price"]<=0.01: reasons["bounds"]+=1; continue
    copied[t]=dict(token=t,cond=c,ts=x["timestamp"],price=x["price"],vwap=vwap,slug=x["slug"],event=x.get("event_slug"),title=x["title"],outcome=x["outcome"],oi=x["outcome_index"],rn1_cost_at=cost[t])
print(reasons, len(copied), file=sys.stderr)
days=collections.Counter(__import__("time").strftime("%m-%d",__import__("time").gmtime(v["ts"])) for v in copied.values())
print(sorted(days.items()),file=sys.stderr)
json.dump(list(copied.values()),open(OUTF,"w"))
