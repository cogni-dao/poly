import json, sys, collections
A = "/Users/derek/conductor/workspaces/poly/st-johns/.context/s5035-replay/data/delay/" + sys.argv[1] + "/cond-trades.json"
R = json.load(open(sys.argv[2] + "/result.json"))["markets"]; U = json.load(open(sys.argv[2] + "/user.json"))
pc = set(json.load(open(A)).keys()); ec = collections.defaultdict(set)
for r in U: ec[r.get("event_slug") or r["condition_id"]].add(r["condition_id"])
sub = sorted([e for e in R if ec[e] <= pc], key=lambda e: -R[e]["pnl"])
for e in sub[:5] + sub[-3:]: print(f"{e[:55]:55s} conds {len(ec[e]):2d} buy ${R[e]['buy']:>9,.0f} pnl ${R[e]['pnl']:>9,.0f}")
b = sum(R[e]["buy"] for e in sub[1:]); p = sum(R[e]["pnl"] for e in sub[1:]); print(f"picked minus top market: ret {100*p/b:+.2f}%")
b = sum(R[e]["buy"] for e in sub[3:]); p = sum(R[e]["pnl"] for e in sub[3:]); print(f"picked minus top 3: ret {100*p/b:+.2f}%")
# bootstrap: share of random 116-market draws with ret>0
import random
es = list(R); rng = random.Random(1); pos = 0; rs = []
for _ in range(2000):
    s = rng.sample(es, 116); b = sum(R[e]["buy"] for e in s); p = sum(R[e]["pnl"] for e in s); rs.append(100*p/b); pos += p > 0
rs.sort(); print(f"bootstrap 116-market draws: P(ret>0) {pos/2000:.2f}, 5-95% ret {rs[100]:+.1f}% .. {rs[1900]:+.1f}%, P(ret>=21.1%) {sum(r>=21.13 for r in rs)/2000:.3f}")
