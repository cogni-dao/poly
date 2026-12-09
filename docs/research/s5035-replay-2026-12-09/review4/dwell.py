import json, sys, collections, statistics as st
U = json.load(open(sys.argv[1] + "/user.json"))
by = collections.defaultdict(list)
for r in U: by[r["token_id"]].append(r)
d = []; held_frac = []
for t, xs in by.items():
    xs.sort(key=lambda r: r["timestamp"]); b = [r for r in xs if r["side"] == "BUY"]; s = [r for r in xs if r["side"] == "SELL"]
    if b and s: d.append((s[0]["timestamp"] - b[0]["timestamp"]) / 60)
bs = sum(r["size"] for r in U if r["side"] == "BUY"); ss = sum(r["size"] for r in U if r["side"] == "SELL")
print(f"tokens {len(by)} with both sides {len(d)}; median first-buy->first-sell {st.median(d) if d else float('nan'):.1f} min; p25 {sorted(d)[len(d)//4] if d else 0:.1f}; sell/buy shares {ss/bs:.2f}")
print("price buckets of BUY $:", {k: round(v) for k, v in sorted(collections.Counter({('<.2' if r['price']<.2 else '.2-.5' if r['price']<.5 else '.5-.8' if r['price']<.8 else '>=.8'): 0 for r in U}).items())} if False else "")
