#!/usr/bin/env python3
"""Reduce raw Gamma keyset pages to the analysis universe + trade-collection jobs + coverage counts.
Windows (spike.5009 pre-registration): discovery closedTime in [2026-12-03, 2026-12-08), holdout [2026-12-08, 2026-12-10)."""
import glob, gzip, json, os, sys
from collections import Counter
from datetime import datetime, timezone

RAW = sys.argv[1]
OUTDIR = sys.argv[2]
DISC = ("2026-12-03", "2026-12-08")
HOLD = ("2026-12-08", "2026-12-10")
FRESH = ("2026-12-10", "2026-12-11")  # post-registration extra out-of-sample day, labeled separately


def ts(s):
    if not s:
        return None
    s = s.replace(" ", "T").replace("Z", "+00:00")
    if s.endswith("+00"):
        s += ":00"
    return datetime.fromisoformat(s).timestamp()


def jl(x):
    return json.loads(x) if isinstance(x, str) else x


sports = json.load(open(os.path.join(RAW, "gamma_sports.json")))
series2sport = {}
for sp in sports:
    tags = set((sp.get("tags") or "").split(","))
    for sid in str(sp.get("series") or "").split(","):
        if sid:
            series2sport[sid.strip()] = (sp["sport"], tags)


def group(code, tags):
    if code in ("nba", "wnba", "cbb", "cwbb"):
        return "basketball"
    if "100088" in tags or code in ("nhl",):
        return "hockey"
    if "100350" in tags:
        return "soccer"
    return "other"


def opener(p):
    return gzip.open(p, "rt") if p.endswith(".gz") else open(p)


seen = {}
pages = sorted(glob.glob(os.path.join(RAW, "gamma", "page_*.json*")))
rows_seen = 0
for p in pages:
    for m in json.load(opener(p)).get("markets", []):
        rows_seen += 1
        seen[m["conditionId"]] = m  # dedupe across pages

cov = Counter()
cov["pages"] = len(pages)
cov["rows_seen"] = rows_seen
cov["distinct_conditions"] = len(seen)
uni, jobs = [], []
for cid, m in seen.items():
    ct = m.get("closedTime")
    d = (ct or "")[:10]
    if DISC[0] <= d < DISC[1]:
        split = "discovery"
    elif HOLD[0] <= d < HOLD[1]:
        split = "holdout"
    elif FRESH[0] <= d < FRESH[1]:
        split = "fresh_dec10"
    else:
        cov["drop_outside_window"] += 1
        continue
    cov[f"in_window_{split}"] += 1
    toks = jl(m.get("clobTokenIds") or "[]")
    outs = jl(m.get("outcomes") or "[]")
    prices = [float(x) for x in jl(m.get("outcomePrices") or "[]")]
    if len(toks) != 2 or len(prices) != 2:
        cov["drop_not_binary"] += 1
        continue
    if sorted(prices) == [0.0, 1.0]:
        res = "resolved"
    elif prices == [0.5, 0.5]:
        res = "split"
    else:
        res = "unresolved_or_other"
    e = (m.get("events") or [{}])[0]
    ser = (e.get("series") or [{}])
    sid = str(ser[0].get("id")) if ser else ""
    code, tags = series2sport.get(sid, (e.get("seriesSlug") or "unknown", set()))
    g = group(code, tags)
    q = (m.get("question") or "").lower()
    is_draw = "draw" in q or any((o or "").lower() == "draw" for o in outs)
    fs = m.get("feeSchedule") or {}
    rec = {
        "cid": cid, "split": split, "question": m.get("question"), "sport": code, "group": g,
        "series_slug": e.get("seriesSlug"), "event_id": e.get("id"), "tokens": toks, "outcomes": outs, "payout": prices,
        "resolution": res, "is_draw_market": is_draw,
        "closed_ts": ts(ct), "finished_ts": ts(e.get("finishedTimestamp")),
        "uma_end_ts": ts(m.get("umaEndDate")), "game_start_ts": ts(m.get("gameStartTime")),
        "ended": e.get("ended"), "score": e.get("score"), "period": e.get("period"),
        "fees_enabled": m.get("feesEnabled"), "fee_type": m.get("feeType"),
        "fee_rate": fs.get("rate"), "taker_only_fee": fs.get("takerOnly"),
        "volume": m.get("volumeNum"),
    }
    cov[f"resolution_{res}"] += 1
    if is_draw:
        cov["draw_markets"] += 1
    if rec["finished_ts"] is None:
        cov["end_unknown_no_finishedTimestamp"] += 1
    uni.append(rec)
    anchor = rec["finished_ts"] - 3600 if rec["finished_ts"] else rec["closed_ts"] - 6 * 3600
    jobs.append({"cid": cid, "stop_ts": int(anchor)})

json.dump(uni, open(os.path.join(OUTDIR, "universe.json"), "w"))
json.dump(jobs, open(os.path.join(OUTDIR, "jobs.json"), "w"))
cov["kept"] = len(uni)
cov["oldest_closedTime_seen"] = min((m.get("closedTime") or "9") for m in seen.values())
cov["newest_closedTime_seen"] = max((m.get("closedTime") or "0") for m in seen.values())
fee = Counter((r["fees_enabled"], r["fee_type"], r["fee_rate"], r["taker_only_fee"]) for r in uni)
out = {"coverage": dict(cov), "fee_metadata": {str(k): v for k, v in fee.items()},
       "groups": dict(Counter((r["split"], r["group"]) for r in uni).most_common()).__repr__(),
       "top_sports": Counter(r["sport"] for r in uni).most_common(40)}
json.dump(out, open(os.path.join(OUTDIR, "universe_coverage.json"), "w"), indent=1, default=str)
print(json.dumps(out, indent=1, default=str))
