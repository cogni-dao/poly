#!/usr/bin/env python3
"""Build manifest.json: endpoints, chunk bounds, every page cursor and row count, the
user-pnl trade_count cross-check per chunk, and sha256 of every raw and committed file.
Usage: manifest.py <raw dir> <bundle dir>
"""
import glob, hashlib, json, os, sys

raw, bundle = sys.argv[1], sys.argv[2]


def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


pts = json.load(open(os.path.join(raw, "user-pnl-all-1d.json")))["data"]["points"]


def at(t):
    return [x for x in pts if x["timestamp"] <= t][-1]


chunks = []
for line in open(os.path.join(raw, "chunks.txt")):
    i, s, e = line.split()
    pages = [json.loads(l) for l in open(os.path.join(raw, f"activity-trade-c{i}-pages.jsonl"))]
    rows = sum(p["rows"] for p in pages)
    a, b = at(int(s)), at(min(int(e) - 1, pts[-1]["timestamp"]))
    chunks.append({
        "chunk": int(i), "start": int(s), "end": int(e), "pages": len(pages), "rows": rows,
        "max_ts": pages[0]["max_ts"], "min_ts": pages[-1]["min_ts"], "last_has_more": pages[-1]["has_more"],
        "order_breaks": sum(1 for x, y in zip(pages, pages[1:]) if y["max_ts"] > x["min_ts"]),
        "user_pnl_trade_count": b["trade_count"] - a["trade_count"],
        "page_log": [{k: p[k] for k in ("page", "cursor_in", "rows", "max_ts", "min_ts", "has_more")} for p in pages],
    })
tw = [json.loads(l) for l in open(os.path.join(raw, "trades-week-pages.jsonl"))]
m = {
    "item": "task.1791071077",
    "wallet": "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
    "pull_started_utc": open(os.path.join(raw, "pull-started-at.txt")).read().strip(),
    "endpoint_activity": "https://data-api.polymarket.com/v2/activity?user=<wallet>&type=TRADE&limit=500&start=<chunk start>&end=<chunk end>&cursor=<next_cursor>",
    "endpoint_trades": "https://data-api.polymarket.com/v2/trades?user=<wallet>&limit=500&cursor=<next_cursor>",
    "endpoint_gamma": "https://gamma-api.polymarket.com/markets?condition_ids=<50 ids>&closed=true&limit=100 (then without closed=true for the rest)",
    "endpoint_sports": "https://gamma-api.polymarket.com/sports",
    "endpoint_user_pnl": "https://data-api.polymarket.com/v2/user-pnl?user=<wallet>&interval=all&fidelity=1d",
    "activity_chunks": chunks,
    "activity_rows_total": sum(c["rows"] for c in chunks),
    "trades_week_pages": tw,
    "sha256": {},
}
for p in sorted(glob.glob(os.path.join(raw, "activity-trade.jsonl.gz")) + glob.glob(os.path.join(raw, "activity-trade-c*.jsonl.gz")) + glob.glob(os.path.join(raw, "gamma-markets.jsonl.gz")) + glob.glob(os.path.join(raw, "trades-week.jsonl.gz"))):
    m["sha256"]["raw/" + os.path.basename(p)] = sha(p)
for p in sorted(glob.glob(os.path.join(bundle, "**", "*"), recursive=True)):
    rel = os.path.relpath(p, bundle)
    if rel != "manifest.json" and os.path.isfile(p):
        m["sha256"][rel] = sha(p)
json.dump(m, open(os.path.join(bundle, "manifest.json"), "w"), indent=1)
print("manifest written:", len(m["sha256"]), "hashes;", m["activity_rows_total"], "rows")
