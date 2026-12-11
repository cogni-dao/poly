#!/usr/bin/env python3
"""Page Gamma /markets/keyset (moneyline, closed, closedTime desc) until closedTime < STOP.
Saves every raw page to raw/gamma/page_NNNN.json. Read-only public API, curl transport."""
import json, os, subprocess, sys, time, urllib.parse

OUT = sys.argv[1]  # raw dir
STOP = sys.argv[2] if len(sys.argv) > 2 else "2026-12-03"
os.makedirs(os.path.join(OUT, "gamma"), exist_ok=True)
BASE = "https://gamma-api.polymarket.com/markets/keyset"
params = {"sports_market_types": "moneyline", "closed": "true", "order": "closedTime",
          "ascending": "false", "limit": "100"}
cursor = None
i = 0
while True:
    p = dict(params)
    if cursor:
        p["after_cursor"] = cursor
    url = BASE + "?" + urllib.parse.urlencode(p)
    path = os.path.join(OUT, "gamma", f"page_{i:04d}.json")
    for attempt in range(5):
        r = subprocess.run(["curl", "-s", "--max-time", "60", "-o", path, "-w", "%{http_code}", url],
                           capture_output=True, text=True)
        if r.stdout == "200":
            break
        time.sleep(2 * (attempt + 1))
    else:
        print("FAIL", i, r.stdout, file=sys.stderr); sys.exit(1)
    d = json.load(open(path))
    ms = d.get("markets", [])
    last = ms[-1]["closedTime"] if ms else None
    print(i, len(ms), last, flush=True)
    cursor = d.get("next_cursor")
    i += 1
    if not ms or not cursor or (last and last[:10] < STOP):
        break
print("DONE pages", i)
