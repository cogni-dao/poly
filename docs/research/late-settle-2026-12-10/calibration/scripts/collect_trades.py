#!/usr/bin/env python3
"""Fetch Data API v2 trades (taker_only default = each fill once, on its taker side) per condition.
Input: a JSON list of {"cid":..., "stop_ts":...}. Pages newest-first with `cursor` and stops once the
oldest row on a page is older than stop_ts (or has_more is false). Raw pages saved gzipped to
raw/trades/<cid>_<page>.json.gz. Read-only public API, curl transport, resumable."""
import gzip, json, os, subprocess, sys, time, urllib.parse
from concurrent.futures import ThreadPoolExecutor

RAW = sys.argv[1]
JOBS = json.load(open(sys.argv[2]))
WORKERS = int(sys.argv[3]) if len(sys.argv) > 3 else 8
OUT = os.path.join(RAW, "trades")
os.makedirs(OUT, exist_ok=True)
BASE = "https://data-api.polymarket.com/v2/trades"


def get(url):
    for attempt in range(8):
        r = subprocess.run(["curl", "-s", "--max-time", "60", "-w", "\n%{http_code}", url],
                           capture_output=True)
        body, _, code = r.stdout.rpartition(b"\n")
        if code == b"200":
            return body
        time.sleep(min(30, 2 ** attempt))
    raise RuntimeError(f"fail {code} {url}")


def run(job):
    cid, stop = job["cid"], job["stop_ts"]
    done_flag = os.path.join(OUT, f"{cid}.done")
    if os.path.exists(done_flag):
        return cid, -1
    cursor, page, rows = None, 0, 0
    while True:
        q = {"condition": cid, "limit": "1000"}
        if cursor:
            q["cursor"] = cursor
        body = get(BASE + "?" + urllib.parse.urlencode(q))
        with gzip.open(os.path.join(OUT, f"{cid}_{page:03d}.json.gz"), "wb") as f:
            f.write(body)
        d = json.loads(body)
        data = d.get("data", [])
        rows += len(data)
        pg = d.get("pagination", {})
        page += 1
        oldest = min((r["timestamp"] for r in data), default=0)
        if not pg.get("has_more") or not pg.get("next_cursor") or oldest < stop:
            break
        cursor = pg["next_cursor"]
    json.dump({"pages": page, "rows": rows, "has_more_at_stop": bool(pg.get("has_more"))},
              open(done_flag, "w"))
    return cid, rows


n = 0
with ThreadPoolExecutor(WORKERS) as ex:
    for cid, rows in ex.map(run, JOBS):
        n += 1
        if n % 200 == 0:
            print(n, "/", len(JOBS), flush=True)
print("DONE", n)
