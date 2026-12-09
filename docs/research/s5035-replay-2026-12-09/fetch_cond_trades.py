#!/usr/bin/env python3
"""Fetch every public trade of each condition the gate can enter (all traders), for the measured fill model.
Usage: python3 -I fetch_cond_trades.py <conds.json> <out.json>. Keeps only (token_id, timestamp, price, size, is_rn1)."""
import json, subprocess, sys, time, urllib.parse
from concurrent.futures import ThreadPoolExecutor
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
BASE = "https://data-api.polymarket.com/v2/trades"
conds = json.load(open(sys.argv[1]))
RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
def get(params):
    url = BASE + "?" + urllib.parse.urlencode(params)
    for a in range(6):
        r = subprocess.run(["curl", "-s", "-m", "40", "-A", UA, "-w", "\n%{http_code}", url], capture_output=True, text=True)
        body, _, code = r.stdout.rpartition("\n")
        if code == "200": return json.loads(body)
        time.sleep(min(2 ** a, 20))
    return None
def one(c):
    rows, cursor, pages, complete = [], None, 0, False
    while pages < 60:
        p = {"condition": c, "limit": 500}
        if cursor: p = {"condition": c, "cursor": cursor}
        d = get(p); pages += 1
        if d is None: break
        rows += [(r["token_id"], r["timestamp"], r["price"], r["size"], int(r["proxy_wallet"].lower() == RN1)) for r in d["data"]]
        pg = d.get("pagination") or {}
        if not pg.get("has_more") or not pg.get("next_cursor"): complete = True; break
        cursor = pg["next_cursor"]
    return c, rows, complete
out = {}
with ThreadPoolExecutor(6) as ex:
    for c, rows, complete in ex.map(one, conds):
        out[c] = {"complete": complete, "trades": rows}
json.dump(out, open(sys.argv[2], "w"))
print(len(out), "conditions;", sum(len(v["trades"]) for v in out.values()), "trades;", sum(not v["complete"] for v in out.values()), "truncated")
