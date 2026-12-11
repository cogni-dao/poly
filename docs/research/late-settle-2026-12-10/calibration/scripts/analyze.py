#!/usr/bin/env python3
"""Late-settle calibration reducer (spike.5009). Reads universe.json + raw/trades/*.json.gz.

Entry rule: for every (condition, token) and cell, the FIRST print in that cell is the entry (busy
markets do not dominate). Every print is a buy of that token at `price` by someone (taker BUY = the
taker bought and pays the fee; taker SELL = a maker bought, fee 0). Both tokens of every market are
included (winners and losers). Payout = Gamma outcomePrices (1/0); split (0.5/0.5) markets are counted
separately and excluded from win-rate cells.

Fee (taker): s * rate * p * (1 - p), rate from Gamma feeSchedule (0.05 if missing and feesEnabled)."""
import glob, gzip, json, math, os, statistics, sys
from collections import defaultdict, Counter

DIR = sys.argv[1]
RAW = os.path.join(DIR, "raw")
uni = json.load(open(os.path.join(DIR, "universe.json")))
BANDS = [(0.90, 0.95), (0.95, 0.97), (0.97, 0.99), (0.99, 0.995), (0.995, 0.999), (0.999, 1.0)]
BL = ["[.90,.95)", "[.95,.97)", "[.97,.99)", "[.99,.995)", "[.995,.999)", "[.999,1)"]
DT = [(-3600, -1800), (-1800, -600), (-600, 0), (0, 300), (300, 10 ** 9)]
DL = ["(-60,-30]m", "(-30,-10]m", "(-10,0]m", "(0,+5]m", "(+5m,close]"]
DAYS = {"discovery": 5.0, "holdout": 2.0, "fresh_dec10": 1.0}


def band(p):
    for i, (a, b) in enumerate(BANDS):
        if a <= p < b:
            return i
    return None


def dbin(d):
    for i, (a, b) in enumerate(DT):
        if a < d <= b:
            return i
    return None


def wilson(k, n, z=1.96):
    if n == 0:
        return (float("nan"), float("nan"))
    ph = k / n
    den = 1 + z * z / n
    c = (ph + z * z / (2 * n)) / den
    h = z * math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n)) / den
    return (c - h, c + h)


def load_trades(cid):
    seen, out = set(), []
    for p in sorted(glob.glob(os.path.join(RAW, "trades", f"{cid}_*.json.gz"))):
        for r in json.load(gzip.open(p)).get("data", []):
            k = (r.get("transaction_hash"), r.get("token_id"), r.get("side"), r.get("size"),
                 r.get("price"), r.get("timestamp"), r.get("proxy_wallet"))
            if k in seen:
                continue
            seen.add(k)
            out.append(r)
    out.sort(key=lambda r: r["timestamp"])
    return out, len(seen)


entries = []        # dicts: split, group, sport, cid, token, band, dbin, p, y, ts, hold_h, rate, side
primary = []        # first print per token in Δ>0 & 0.95<=p<=0.995
unknown = []        # end-unknown cohort: first print per token per band within last 6h before close
notional = defaultdict(float)   # (split, group, band, dbin) -> USD
notional_unknown = defaultdict(float)
prim_mkt = {}       # cid -> volume-constrained replay inputs for the primary spec
cov = Counter()
truncated = []
for m in uni:
    done = os.path.join(RAW, "trades", f"{m['cid']}.done")
    if not os.path.exists(done):
        cov["no_trades_fetched"] += 1
        continue
    info = json.load(open(done))
    if info["pages"] > 1:
        truncated.append(m["cid"])  # needed >1 page of 1000 (cursor-paged, not truncated)
    if info.get("has_more_at_stop"):
        cov["stopped_at_window_start_with_older_rows"] += 1
    trades, nuniq = load_trades(m["cid"])
    cov["trade_rows_unique"] += nuniq
    if m["resolution"] != "resolved":
        cov[f"skip_{m['resolution']}"] += 1
        continue
    pay = dict(zip(m["tokens"], m["payout"]))
    rate = m["fee_rate"] if m["fee_rate"] is not None else (0.05 if m["fees_enabled"] else 0.0)
    fin, close = m["finished_ts"], m["closed_ts"]
    first_cell, first_prim, first_unk = {}, {}, {}
    for r in trades:
        tok = r["token_id"]
        if tok not in pay:
            cov["trade_token_not_in_market"] += 1
            continue
        p, s, t = float(r["price"]), float(r["size"]), int(r["timestamp"])
        if t > close + 60:
            cov["trade_after_close"] += 1
        b = band(p)
        if b is None:
            continue
        base = {"split": m["split"], "group": m["group"], "sport": m["sport"], "cid": m["cid"],
                "token": tok, "band": b, "p": p, "y": pay[tok], "ts": t,
                "hold_h": max(0.0, (close - t) / 3600), "rate": rate, "side": r.get("side"),
                "size": s, "draw": m["is_draw_market"]}
        if fin is None:
            if t >= close - 6 * 3600:
                notional_unknown[(m["split"], m["group"], b)] += s * p
                k = (tok, b)
                if k not in first_unk:
                    first_unk[k] = dict(base, dbin=None)
            continue
        d = t - fin
        db = dbin(d)
        if db is None:
            continue
        notional[(m["split"], m["group"], b, db)] += s * p
        k = (tok, b, db)
        if k not in first_cell:
            first_cell[k] = dict(base, dbin=db, delta_s=d)
        if d > 0 and 0.95 <= p <= 0.995:
            if tok not in first_prim:
                first_prim[tok] = dict(base, dbin=db, delta_s=d)
            pm = prim_mkt.setdefault(m["cid"], {"split": m["split"], "event_id": m.get("event_id"),
                                                "group": m["group"], "first_ts": t, "close": close,
                                                "notional": 0.0, "payoff": 0.0, "fee": 0.0})
            pm["notional"] += s * p
            pm["payoff"] += s * pay[tok]
            pm["fee"] += s * rate * p * (1 - p)
    entries += first_cell.values()
    primary += first_prim.values()
    unknown += first_unk.values()
    cov["markets_with_trades"] += 1 if trades else 0


def stats(es):
    n = len(es)
    if n == 0:
        return None
    k = sum(1 for e in es if e["y"] == 1)
    pbar = sum(e["p"] for e in es) / n
    fee = [e["rate"] * e["p"] * (1 - e["p"]) for e in es]
    edge_t = [e["y"] - e["p"] - f for e, f in zip(es, fee)]
    edge_m = [e["y"] - e["p"] for e in es]
    cost_t = [e["p"] + f for e, f in zip(es, fee)]
    roi_t = sum(edge_t) / sum(cost_t)
    roi_m = sum(edge_m) / sum(e["p"] for e in es)
    lo, hi = wilson(k, n)
    hold = statistics.median(e["hold_h"] for e in es)
    # per-market (condition) net taker return for a t-stat: mean ROI over the condition's entries
    bym = defaultdict(list)
    for e, et, ct in zip(es, edge_t, cost_t):
        bym[e["cid"]].append(et / ct)
    mr = [sum(v) / len(v) for v in bym.values()]
    t = (statistics.mean(mr) / (statistics.stdev(mr) / math.sqrt(len(mr)))) if len(mr) > 2 and statistics.stdev(mr) > 0 else float("nan")
    return {"n": n, "markets": len(bym), "wins": k, "losses": n - k, "y": k / n, "lo": lo, "hi": hi,
            "pbar": pbar, "edge_taker": sum(edge_t) / n, "edge_maker": sum(edge_m) / n,
            "roi_taker": roi_t, "roi_maker": roi_m, "hold_med_h": hold,
            "roi_per_hour_taker": roi_t / hold if hold > 0 else float("nan"),
            "t_market": t,
            "taker_buy_share": sum(1 for e in es if e["side"] == "BUY") / n,
            "loss_notional_share": sum(e["size"] * e["p"] for e in es if e["y"] == 0) / max(1e-9, sum(e["size"] * e["p"] for e in es))}


res = {"coverage": dict(cov), "paged_conditions_gt1000": truncated, "cells": [], "primary": {}, "unknown": [],
       "band_dt_all": [], "band_all_groups": []}
for split in ("discovery", "holdout", "fresh_dec10"):
    for g in ("ALL", "basketball", "hockey", "soccer", "other"):
        for b in range(len(BANDS)):
            for db in range(len(DT)):
                es = [e for e in entries if e["split"] == split and (g == "ALL" or e["group"] == g)
                      and e["band"] == b and e["dbin"] == db]
                st = stats(es)
                if st:
                    gs = ["basketball", "hockey", "soccer", "other"] if g == "ALL" else [g]
                    st["notional_usd_day"] = sum(notional[(split, gg, b, db)] for gg in gs) / DAYS[split]
                    res["cells"].append(dict(split=split, group=g, band=BL[b], dt=DL[db], **st))
            es = [e for e in unknown if e["split"] == split and (g == "ALL" or e["group"] == g) and e["band"] == b]
            st = stats(es)
            if st:
                gs = ["basketball", "hockey", "soccer", "other"] if g == "ALL" else [g]
                st["notional_usd_day"] = sum(notional_unknown[(split, gg, b)] for gg in gs) / DAYS[split]
                res["unknown"].append(dict(split=split, group=g, band=BL[b], **st))
    for g in ("ALL", "basketball", "hockey", "soccer", "other", "PREREG(nba,cs2,atp,wta,nfl)"):
        if g.startswith("PREREG"):
            es = [e for e in primary if e["split"] == split and e["sport"] in ("nba", "cs2", "atp", "wta", "nfl")]
        else:
            es = [e for e in primary if e["split"] == split and (g == "ALL" or e["group"] == g)]
        st = stats(es)
        if st:
            res["primary"][f"{split}|{g}"] = st
    # primary losses detail
    res["primary_losses_" + split] = [
        {k: e[k] for k in ("cid", "sport", "token", "p", "delta_s", "side", "size")}
        for e in primary if e["split"] == split and e["y"] == 0]
# phase view: first print per token per (band, phase), phase = pre (-60m,0] or post (0, close]
res["phase"] = []
for split in ("discovery", "holdout", "fresh_dec10"):
    first = {}
    for e in sorted(entries, key=lambda e: e["ts"]):
        if e["split"] != split:
            continue
        ph = "pre-final (-60m,0]" if e["dbin"] <= 2 else "post-final (0,close]"
        first.setdefault((e["token"], e["band"], ph), dict(e, phase=ph))
    for ph in ("pre-final (-60m,0]", "post-final (0,close]"):
        for b in range(len(BANDS)):
            es = [e for (tok, bb, pp), e in first.items() if bb == b and pp == ph]
            st = stats(es)
            if st:
                dbs = (0, 1, 2) if ph.startswith("pre") else (3, 4)
                st["notional_usd_day"] = sum(v for (sp, g, bb, db), v in notional.items()
                                             if sp == split and bb == b and db in dbs) / DAYS[split]
                res["phase"].append(dict(split=split, band=BL[b], dt=ph, group="ALL", **st))
json.dump(res, open(os.path.join(DIR, "results.json"), "w"), indent=1, default=str)
json.dump({"entries": entries, "primary": primary, "prim_mkt": prim_mkt}, open(os.path.join(DIR, "entries.json"), "w"))
print(json.dumps({"coverage": res["coverage"], "primary": res["primary"], "n_paged_gt1000": len(truncated)}, indent=1))
