#!/usr/bin/env python3
"""Fetch Gamma market metadata and settlement for every condition in the activity file.

Batches of 50 condition ids: first with closed=true (resolved markets), then without it
for ids Gamma did not return. Writes one slim JSON line per market to a gzip file.
Usage: pull_gamma.py --activity raw/activity-trade.jsonl.gz --out raw/gamma-markets.jsonl.gz
"""
import argparse, gzip, json, sys, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"
BASE = "https://gamma-api.polymarket.com/markets"
KEEP = ["conditionId", "slug", "question", "sportsMarketType", "outcomes", "outcomePrices", "closed",
        "umaResolutionStatus", "closedTime", "negRisk", "gameStartTime", "clobTokenIds", "line",
        "feesEnabled", "takerBaseFee", "makerBaseFee", "endDate", "resolutionStatus"]


def get(url, tries=8):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception as e:  # noqa: BLE001
            wait = min(60, 2 ** i)
            print(f"retry {i+1} after {e!r}; sleep {wait}s", file=sys.stderr, flush=True)
            time.sleep(wait)
    raise SystemExit(f"giving up on {url}")


def slim(m):
    s = {k: m.get(k) for k in KEEP}
    ev = (m.get("events") or [{}])[0]
    s["event_slug"] = ev.get("slug")
    s["series_slug"] = ev.get("seriesSlug")
    s["event_closed"] = ev.get("closed")
    s["event_closedTime"] = ev.get("closedTime")
    return s


def fetch(ids, closed):
    q = [("condition_ids", c) for c in ids] + [("limit", str(len(ids) * 2))]
    if closed:
        q.append(("closed", "true"))
    return get(BASE + "?" + urllib.parse.urlencode(q))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--activity", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--batch", type=int, default=50)
    ap.add_argument("--workers", type=int, default=6)
    a = ap.parse_args()
    ids = set()
    with gzip.open(a.activity, "rt") as f:
        for line in f:
            c = json.loads(line).get("condition_id")
            if c:
                ids.add(c.lower())
    ids = sorted(ids)
    print(f"conditions {len(ids)}", flush=True)
    found = {}
    for closed in (True, False):
        todo = [c for c in ids if c not in found]
        batches = [todo[i:i + a.batch] for i in range(0, len(todo), a.batch)]
        print(f"closed={closed} batches {len(batches)}", flush=True)
        with ThreadPoolExecutor(a.workers) as ex:
            for n, res in enumerate(ex.map(lambda b: fetch(b, closed), batches)):
                for m in res or []:
                    c = (m.get("conditionId") or "").lower()
                    if c in ids and c not in found:
                        found[c] = slim(m)
                if n % 200 == 0:
                    print(f"  batch {n} found {len(found)}", flush=True)
    with gzip.open(a.out, "wt") as out:
        for c in ids:
            if c in found:
                out.write(json.dumps(found[c], separators=(",", ":")) + "\n")
    print(f"done: {len(found)} of {len(ids)} conditions; missing {len(ids) - len(found)}", flush=True)


if __name__ == "__main__":
    main()
