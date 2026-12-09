import json, sys, collections
R = json.load(open(sys.argv[1] + "/result.json"))["markets"]
U = json.load(open(sys.argv[1] + "/user.json"))
ev_conds = collections.defaultdict(set)
for r in U: ev_conds[r.get("event_slug") or r["condition_id"]].add(r["condition_id"])
g = collections.defaultdict(lambda: [0, 0.0, 0.0])
for e, m in R.items():
    n = len(ev_conds[e]); b = "1" if n == 1 else "2-3" if n <= 3 else "4-9" if n <= 9 else "10+"
    g[b][0] += 1; g[b][1] += m["buy"]; g[b][2] += m["pnl"]
for b in ("1", "2-3", "4-9", "10+"):
    if b in g: n, bu, p = g[b]; print(f"conds/event {b}: markets {n} buy ${bu:,.0f} ret {100*p/bu:+.2f}%")
