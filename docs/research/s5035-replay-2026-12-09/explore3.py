import sys; sys.path.insert(0, ".")
import collections, subprocess, json
from lib import *
rn1 = build_markets("rn1")
elig = {k:m for k,m in rn1.items() if WIN_START <= m["finished_at"] <= WIN_END}
tr = json.load(open(D+"rn1-trades.json"))
keys={t["event_slug"] for t in tr}
miss=[k for k in elig if k not in keys]
print(len(miss), miss[:5])
import datetime
c=collections.Counter(datetime.datetime.fromtimestamp(t["timestamp"],datetime.UTC).strftime("%m-%d") for t in tr); print(sorted(c.items()))
c2=collections.Counter(datetime.datetime.fromtimestamp(m["finished_at"],datetime.UTC).strftime("%m-%d") for m in elig.values()); print(sorted(c2.items()))
k=miss[0]; m=elig[k]; print(k, [(l["size"],l["avg"],l["first"],l["last"]) for l in m["legs"]][:5])
