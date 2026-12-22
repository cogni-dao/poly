"""Slate power and binding inputs from the frozen spike.5022 production set (236 markets, cap-10 era). READ ONLY. Production rates, not paper.
usage: slate_power.py FROZEN_SET_JSON TAPES_DIR   (tapes from cap5_read.py baseline: taker prints per market)"""
import json, sys, time, datetime, gzip, os, bisect, urllib.request, urllib.parse, concurrent.futures as cf
from collections import defaultdict
import numpy as np
UA = {"User-Agent": "Mozilla/5.0 research", "Accept": "application/json"}
W = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
iso = lambda s: int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
E = iso("2026-12-21T08:19:33Z"); W0 = iso("2026-12-14T12:24:00Z")
S5022 = json.load(open(sys.argv[1]))["units"]; FROZEN = {u["c"]: u for u in S5022}; TAPES = sys.argv[2]
def get(url):
    err = None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r: return json.load(r)
        except Exception as e: err = e; time.sleep(1 + 2 * i)
    raise err
def pull(a):
    s, e = a; rows = []; cur = None
    for _ in range(300):
        q = {"user": W, "start": str(s), "end": str(e), "limit": "500"}
        if cur: q["cursor"] = cur
        d = get("https://data-api.polymarket.com/v2/activity?" + urllib.parse.urlencode(q))
        rows += d.get("data", []); pg = d.get("pagination") or {}; cur = pg.get("next_cursor")
        if not pg.get("has_more") or not cur: break
    return rows
allr = []
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(pull, [(s, min(s + 6 * 3600, E)) for s in range(W0 - 86400, E, 6 * 3600)]): allr += r
seen = set(); byc = defaultdict(list)
for r in allr:
    k = (r.get("transaction_hash"), r.get("type"), r.get("token_id"), r.get("size"), r.get("usdc_size"), r.get("timestamp"), r.get("side"))
    if k in seen: continue
    seen.add(k)
    if r["type"] == "TRADE" and r["condition_id"].lower() in FROZEN and r["timestamp"] < E: byc[r["condition_id"].lower()].append(r)
U = list(FROZEN.values()); pn = np.array([u["pnl"] for u in U]); n = len(U)
evs = defaultdict(float); evn = defaultdict(int)
for u in U: evs[u["ev"]] += u["pnl"]; evn[u["ev"]] += 1
ev_net = np.array(list(evs.values()))
days = (max(u["first"] for u in U) - min(u["first"] for u in U)) / 86400
fills = sum(len(v) for v in byc.values())
print("PRODUCTION RATES (cap-10 week, frozen 236 markets): markets %d events %d (%.2f markets/event) days %.2f -> %.1f markets/day, %.1f events/day; fills %d = %.1f fills/market, %.0f fills/day" % (n, len(evs), n / len(evs), days, n / days, len(evs) / days, fills, fills / n, fills / days))
print("per-market net: mean %.3f sd %.3f; per-event net: mean %.3f sd %.3f (cluster-robust sd per market ~ %.3f)" % (pn.mean(), pn.std(ddof=1), ev_net.mean(), ev_net.std(ddof=1), ev_net.std(ddof=1) / np.sqrt(n / len(evs))))
# binding proxies
b_u2 = b_u2_first = b_h99 = b_f60 = 0; f_u2 = f_h99 = f_f60 = 0; bound_markets = {"U2": set(), "H99": set(), "F60": set()}
for c, rs in byc.items():
    rs.sort(key=lambda r: r["timestamp"]); sh = [0.0, 0.0]; co = [0.0, 0.0]; last = {}
    for r in rs:
        i = r["outcome_index"]; p = r["price"]; s = r["size"]; cost = p * s
        # heavy/light before this fill
        un = sh[0] - sh[1]; heavy = 0 if un > 1e-9 else 1 if un < -1e-9 else None
        hv = co[heavy] / sh[heavy] if heavy is not None and sh[heavy] > 0 else 0
        unh_cost = abs(un) * hv
        risk_adding = heavy is None or i == heavy
        if risk_adding and unh_cost + cost > 2.0 + 1e-9: bound_markets["U2"].add(c); f_u2 += 1
        if heavy is not None and i != heavy and p + hv > 0.99 + 1e-9: bound_markets["H99"].add(c); f_h99 += 1
        if i in last and 30 < r["timestamp"] - last[i] <= 60: bound_markets["F60"].add(c); f_f60 += 1
        last[i] = r["timestamp"]; sh[i] += s; co[i] += cost
first_dear = sum(1 for u in U if u["fp"] > 0.40)
print("BINDING PROXIES (from real fills; counterfactual ignores path change; 'bound' = at least one R fill the preset would have refused):")
print("  U2 maxUnhedgedCostUsd 20->2: markets bound %d of %d (%.0f%%), fills bound %d; of which markets whose FIRST fill priced >0.40: %d (%.0f%%)" % (len(bound_markets["U2"]), n, 100 * len(bound_markets["U2"]) / n, f_u2, first_dear, 100 * first_dear / n))
print("  H99 maxHedgePairSum 1.01->0.99: markets bound %d (%.0f%%), hedge fills bound %d" % (len(bound_markets["H99"]), 100 * len(bound_markets["H99"]) / n, f_h99))
print("  F60 filledLegPauseMs 30000->60000: markets bound %d (%.0f%%), same-leg fills 30-60 s after the previous one: %d" % (len(bound_markets["F60"]), 100 * len(bound_markets["F60"]) / n, f_f60))
# tape proxy for V2 (5 s print range >= 2c but < 3c) and Q1 (any 1-tick implied move)
v2 = 0; q1 = 0; tested = 0
for c, rs in byc.items():
    try: tp = json.load(gzip.open(f"{TAPES}/{c}.json.gz", "rt"))
    except Exception: continue
    tested += 1
    t0 = rs[0]["timestamp"] - 600; t1 = rs[-1]["timestamp"] + 600
    pts = [(x["timestamp"], x["price"] if x["outcome_index"] == 0 else 1 - x["price"]) for x in tp if t0 <= x["timestamp"] <= t1]
    ts = [p[0] for p in pts]; hit2 = hit1 = False
    for k, (t, p) in enumerate(pts):
        j = bisect.bisect_left(ts, t - 5); win = [q for _, q in pts[j:k + 1]]
        rng = max(win) - min(win)
        if 0.02 - 1e-9 <= rng < 0.03 - 1e-9: hit2 = True
        if rng >= 0.01 - 1e-9: hit1 = True
    v2 += hit2; q1 += hit1
print("  V2 velocityPauseCents 3->2: markets with a 5 s taker-print range of 2-3 c while the maker was active (upper-bound proxy; prints exceed book mids): %d of %d (%.0f%%)" % (v2, tested, 100 * v2 / max(tested, 1)))
print("  Q1 requoteTicks 2->1: markets with any 5 s print range >= 1 c (proxy): %d of %d (%.0f%%); true binding = held-vs-replaced orders, measured on the arm" % (q1, tested, 100 * q1 / max(tested, 1)))
# sample sizes
sd = pn.std(ddof=1); nb = 5
from statistics import NormalDist
zt = NormalDist().inv_cdf(1 - 0.05 / nb); print("SAMPLE SIZE: unit sd %.3f; slate comparisons N=%d -> t threshold max(2, %.3f) = %.3f; power 80%% (z_b 0.84)" % (sd, nb, zt, max(2, zt)))
print("  n* = ((t + 0.84) * sd_diff / r_min)^2 markets per arm, same markets as R (paired)")
rows = []
for name, sdd in (("independent arms (rho 0): sd_diff=sqrt2*sd", sd * 2 ** 0.5), ("paired rho 0.5: sd_diff=sd", sd), ("paired rho 0.8: sd_diff=sd*sqrt(0.4)", sd * 0.4 ** 0.5)):
    for r in (0.5, 1.0, 1.5):
        nn = ((max(2, zt) + 0.84) * sdd / r) ** 2; rows.append((name, r, nn))
        print("    %-44s r_min %.1f -> n* %5.0f markets; days at production rate %.1f/day = %5.1f; at paper rate 0.29/day = %6.0f" % (name, r, nn, n / days, nn / (n / days), nn / 0.29))
json.dump(dict(rows=rows, sd=sd, rate=n / days), open("slate_power_out.json", "w"))
