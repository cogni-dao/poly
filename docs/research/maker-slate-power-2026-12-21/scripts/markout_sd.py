"""Per-fill 60 s and 5 min markout spread (USDC per fill, per-market-summed) on the frozen set: inputs for a markout-based n*. READ ONLY. usage: markout_sd.py ACTIVITY_CACHE_NOT_USED FROZEN_JSON TAPES_DIR"""
import json, sys, gzip, bisect, time, datetime, urllib.request, urllib.parse, concurrent.futures as cf
from collections import defaultdict
import numpy as np
UA = {"User-Agent": "Mozilla/5.0 research", "Accept": "application/json"}
W = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
iso = lambda s: int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
E = iso("2026-12-21T08:19:33Z"); W0 = iso("2026-12-14T12:24:00Z")
FROZEN = {u["c"]: u for u in json.load(open(sys.argv[2]))["units"]}; TAPES = sys.argv[3]
def get(url):
    err = None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r: return json.load(r)
        except Exception as e: err = e; time.sleep(1 + 2 * i)
    raise err
def pull(a):
    s, e = a; rows = []; cur = None
    for _ in range(300):
        q = {"user": W, "start": str(s), "end": str(e), "limit": "500"}
        if cur: q["cursor"] = cur
        d = get("https://data-api.polymarket.com/v2/activity?" + urllib.parse.urlencode(q))
        rows += d.get("data", []); pg = d.get("pagination") or {}; cur = pg.get("next_cursor")
        if not pg.get("has_more") or not cur: break
    return rows
allr = []
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(pull, [(s, min(s + 6 * 3600, E)) for s in range(W0 - 86400, E, 6 * 3600)]): allr += r
seen = set(); byc = defaultdict(list)
for r in allr:
    k = (r.get("transaction_hash"), r.get("type"), r.get("token_id"), r.get("size"), r.get("usdc_size"), r.get("timestamp"), r.get("side"))
    if k in seen: continue
    seen.add(k)
    if r["type"] == "TRADE" and r["condition_id"].lower() in FROZEN and r["timestamp"] < E: byc[r["condition_id"].lower()].append(r)
out = {60: [], 300: []}; per_mkt = {60: [], 300: []}
for c, rs in byc.items():
    tp = json.load(gzip.open(f"{TAPES}/{c}.json.gz", "rt")); ts = [x["timestamp"] for x in tp]; m = {60: 0.0, 300: 0.0}
    for r in rs:
        for h in (60, 300):
            k = bisect.bisect_right(ts, r["timestamp"] + h) - 1
            if k < 0: continue
            x = tp[k]; q = x["price"] if x["outcome_index"] == r["outcome_index"] else 1 - x["price"]
            v = (-1 if r["side"] == "SELL" else 1) * (q - r["price"]) * r["size"]; out[h].append(v); m[h] += v
    for h in (60, 300): per_mkt[h].append(m[h])
for h in (60, 300):
    a = np.array(out[h]); pm = np.array(per_mkt[h]); n = len(pm)
    print("%4ds markout USDC: per fill mean %.4f sd %.4f (n=%d); per market mean %.4f sd %.4f (n=%d)" % (h, a.mean(), a.std(ddof=1), len(a), pm.mean(), pm.std(ddof=1), n))
    for sdd_name, sdd in (("paired rho 0.5 (sd_diff=sd)", pm.std(ddof=1)), ("independent (sqrt2*sd)", pm.std(ddof=1) * 2 ** 0.5)):
        for r in (0.1, 0.25, 0.5):
            print("    markout/market n*: %-30s r_min %.2f USDC/market -> %6.0f markets" % (sdd_name, r, ((2.326 + 0.84) * sdd / r) ** 2))
