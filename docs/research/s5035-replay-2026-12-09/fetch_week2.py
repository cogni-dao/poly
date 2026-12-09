#!/usr/bin/env python3
"""Fetch RN1 CLOSED legs for the out-of-sample week (finished 7-14 days before the first fetch).
REDEEMABLE and OPEN files from data/ already hold all history (include_archived). Usage: python3 -I fetch_week2.py data2"""
import json, os, subprocess, sys, time, urllib.parse
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
BASE = "https://data-api.polymarket.com"
RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
out = sys.argv[1]; os.makedirs(out, exist_ok=True)
NOW0 = 1796850047                      # data/meta.json fetched_at
start, end = NOW0 - 17 * 86400, NOW0 - 9 * 86400 + 3600
def get(params):
    url = BASE + "/v2/positions?" + urllib.parse.urlencode(params)
    for a in range(8):
        r = subprocess.run(["curl", "-s", "-m", "40", "-A", UA, "-w", "\n%{http_code}", url], capture_output=True, text=True)
        body, _, code = r.stdout.rpartition("\n")
        if code == "200": return json.loads(body)
        time.sleep(min(2 ** a, 20))
    raise SystemExit(f"fail {url} code={code}")
rows, cursor = [], None
p0 = {"user": RN1, "status": "CLOSED", "filter_type": "TOKENS", "filter_amount": 0, "limit": 1000, "start": start, "end": end}
for _ in range(200):
    p = dict(p0)
    if cursor: p.pop("limit"); p["cursor"] = cursor
    d = get(p); rows += d["data"]; pg = d.get("pagination") or {}
    if not pg.get("has_more") or not pg.get("next_cursor"): break
    cursor = pg["next_cursor"]; time.sleep(0.15)
json.dump(rows, open(os.path.join(out, "rn1-CLOSED.json"), "w"))
json.dump({"fetched_at": int(time.time()), "now0": NOW0, "start": start, "end": end, "rows": len(rows)}, open(os.path.join(out, "meta.json"), "w"))
print("rn1 CLOSED week2", len(rows))
