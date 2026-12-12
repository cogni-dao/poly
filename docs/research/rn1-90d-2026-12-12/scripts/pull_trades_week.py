#!/usr/bin/env python3
"""Taker-share sanity check: pull RN1 /v2/trades (taker fills only) newest-first until the
oldest row is before --start; write rows to gzip JSONL and per-page log lines.
Usage: pull_trades_week.py --out raw/trades-week.jsonl.gz --pages raw/trades-week-pages.jsonl --start 1796342400
"""
import argparse, gzip, json, sys, time, urllib.parse, urllib.request

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"
BASE = "https://data-api.polymarket.com/v2/trades"
USER = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea"


def get(url, tries=8):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception as e:  # noqa: BLE001
            print(f"retry {i+1} after {e!r}", file=sys.stderr, flush=True)
            time.sleep(min(60, 2 ** i))
    raise SystemExit("giving up")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--pages", required=True)
    ap.add_argument("--start", type=int, required=True)
    a = ap.parse_args()
    cursor, page = None, 0
    with gzip.open(a.out, "wt") as out, open(a.pages, "w") as pg:
        while True:
            q = {"user": USER, "limit": "500"}
            if cursor:
                q["cursor"] = cursor
            d = get(BASE + "?" + urllib.parse.urlencode(q))
            rows = d.get("data") or []
            pag = d.get("pagination") or {}
            for r in rows:
                out.write(json.dumps(r, separators=(",", ":")) + "\n")
            ts = [r["timestamp"] for r in rows if r.get("timestamp") is not None]
            pg.write(json.dumps({"page": page, "cursor_in": cursor, "rows": len(rows),
                                 "max_ts": max(ts) if ts else None, "min_ts": min(ts) if ts else None,
                                 "has_more": pag.get("has_more"), "next_cursor": pag.get("next_cursor")}) + "\n")
            page += 1
            if not rows or not pag.get("has_more") or not pag.get("next_cursor") or min(ts) < a.start:
                break
            cursor = pag["next_cursor"]
    print(f"pages {page}")


if __name__ == "__main__":
    main()
