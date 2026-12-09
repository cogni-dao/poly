import json, sys, collections
A = "/Users/derek/conductor/workspaces/poly/st-johns/.context/s5035-replay/data/delay/" + sys.argv[1] + "/cond-trades.json"
R = json.load(open(sys.argv[2] + "/result.json"))["markets"]
U = json.load(open(sys.argv[2] + "/user.json"))
picked_conds = set(json.load(open(A)).keys())
ev_conds = collections.defaultdict(set)
for r in U: ev_conds[r.get("event_slug") or r["condition_id"]].add(r["condition_id"])
sub = [e for e in R if ev_conds[e] <= picked_conds]
rest = [e for e in R if e not in sub]
for name, es in (("author-picked", sub), ("not picked", rest), ("all", list(R))):
    b = sum(R[e]["buy"] for e in es); p = sum(R[e]["pnl"] for e in es)
    print(f"{name}: markets {len(es)} target buy ${b:,.0f} pnl ${p:,.0f} ret {100*p/b:+.2f}%")
