#!/usr/bin/env python3
"""Fetch one week of public Data API v2 data for the story.5035 replay. Standard library + curl.
Usage: python3 -I fetch.py <outdir>   (cache files are reused if present)"""
import json, os, subprocess, sys, time, urllib.parse
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
BASE = "https://data-api.polymarket.com"
RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
FLAG = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
NOW = int(time.time())
WIN_DAYS = 9

def get(path, params):
    url = BASE + path + "?" + urllib.parse.urlencode(params)
    for a in range(8):
        r = subprocess.run(["curl", "-s", "-m", "40", "-A", UA, "-w", "\n%{http_code}", url], capture_output=True, text=True)
        body, _, code = r.stdout.rpartition("\n")
        if code == "200":
            return json.loads(body)
        time.sleep(min(2 ** a, 20))
    raise SystemExit(f"fail {url} code={code}")

def walk(path, params, fname, max_pages=200, stop_ts=None):
    f = os.path.join(out, fname)
    if os.path.exists(f):
        return json.load(open(f))
    rows, cursor = [], None
    for _ in range(max_pages):
        p = dict(params)
        if cursor:
            p = {k: v for k, v in p.items() if k not in ("limit",)}
            p["cursor"] = cursor
        d = get(path, p)
        rows += d["data"]
        pg = d.get("pagination") or {}
        if stop_ts and rows and min(r.get("timestamp", 1e18) for r in d["data"]) < stop_ts:
            break
        if not pg.get("has_more") or not pg.get("next_cursor"):
            break
        cursor = pg["next_cursor"]
        time.sleep(0.15)
    json.dump(rows, open(f, "w"))
    return rows

start = NOW - WIN_DAYS * 86400
meta = {"fetched_at": NOW, "start": start}
for name, w in (("rn1", RN1), ("flag", FLAG)):
    for st in ("CLOSED", "REDEEMABLE", "OPEN"):
        p = {"user": w, "status": st, "filter_type": "TOKENS", "filter_amount": 0, "limit": 1000}
        if st == "CLOSED":
            p.update({"start": start, "end": NOW})
        else:
            p["include_archived"] = "true"
        rows = walk("/v2/positions", p, f"{name}-{st}.json")
        print(name, st, len(rows))
for name, w in (("rn1", RN1), ("flag", FLAG)):
    rows = walk("/v2/trades", {"user": w, "limit": 500}, f"{name}-trades.json", max_pages=60, stop_ts=NOW - 10 * 86400)
    print(name, "trades", len(rows), "oldest", min(r["timestamp"] for r in rows) if rows else None)
v = get("/v2/value", {"user": RN1}); print("value", v)
meta["rn1_value"] = v["data"]["value"]
pnl = get("/v2/user-pnl", {"user": RN1, "interval": "all", "fidelity": "1d"})
json.dump(pnl, open(os.path.join(out, "rn1-user-pnl.json"), "w"))
json.dump(meta, open(os.path.join(out, "meta.json"), "w"))
