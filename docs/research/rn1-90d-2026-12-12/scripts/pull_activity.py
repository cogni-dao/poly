#!/usr/bin/env python3
"""Pull RN1 /v2/activity (type=TRADE by default) newest-first with cursor pagination.

Streams every row as one JSON line to a gzip file and logs one manifest line per page
(cursor in, rows, min/max timestamp, next cursor). Stops when has_more is false or the
page's oldest timestamp is below --start. Never holds more than one page in memory.
Usage: pull_activity.py --out raw/activity-trade.jsonl.gz --pages raw/pages.jsonl --start 1789257600 [--end 1790000000]
With --end, the server-side start/end params bound the walk (chunks run in parallel).
"""
import argparse, gzip, json, sys, time, urllib.parse, urllib.request

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"
BASE = "https://data-api.polymarket.com/v2/activity"
USER = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea"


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--pages", required=True)
    ap.add_argument("--start", type=int, required=True)
    ap.add_argument("--type", default="TRADE")
    ap.add_argument("--limit", type=int, default=500)
    ap.add_argument("--resume-cursor", default=None)
    ap.add_argument("--end", type=int, default=None, help="also send start/end query params (chunked pull)")
    a = ap.parse_args()
    params = {"user": USER, "type": a.type, "limit": str(a.limit)}
    if a.end is not None:
        params.update(start=str(a.start), end=str(a.end))
    cursor = a.resume_cursor
    page = 0
    mode = "ab" if cursor else "wb"
    with gzip.open(a.out, mode) as out, open(a.pages, "a" if cursor else "w") as pg:
        while True:
            q = dict(params)
            if cursor:
                q["cursor"] = cursor
            url = BASE + "?" + urllib.parse.urlencode(q)
            d = get(url)
            rows = d.get("data") or []
            pag = d.get("pagination") or {}
            for r in rows:
                out.write((json.dumps(r, separators=(",", ":")) + "\n").encode())
            ts = [r.get("timestamp") for r in rows if r.get("timestamp") is not None]
            rec = {"page": page, "cursor_in": cursor, "rows": len(rows),
                   "max_ts": max(ts) if ts else None, "min_ts": min(ts) if ts else None,
                   "has_more": pag.get("has_more"), "next_cursor": pag.get("next_cursor"),
                   "fetched_at": time.time()}
            pg.write(json.dumps(rec) + "\n"); pg.flush()
            if page % 50 == 0:
                print(f"page {page} rows {len(rows)} min_ts {rec['min_ts']}", flush=True)
            page += 1
            if not rows or not pag.get("has_more") or not pag.get("next_cursor"):
                print("stop: no more pages", flush=True); break
            if rec["min_ts"] is not None and rec["min_ts"] < a.start:
                print("stop: passed window start", flush=True); break
            cursor = pag["next_cursor"]


if __name__ == "__main__":
    main()
