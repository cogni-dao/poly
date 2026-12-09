#!/usr/bin/env python3
"""Reviewer r4 independent re-derivation of one delay-test row. Fresh Data API v2 fetch; settlement from Gamma
(closed + outcomePrices), not last print. Usage: python3 -I rederive.py <wallet> <datadir>"""
import json, os, sys, time, subprocess, urllib.parse, collections, bisect, statistics as st
from concurrent.futures import ThreadPoolExecutor
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
W, D = sys.argv[1].lower(), sys.argv[2]; os.makedirs(D, exist_ok=True)
NOW = 1796850047 + 2 * 3600; FEE = 0.0148; LAG = 60; CASH = 980.0
def get(url):
    for a in range(6):
        r = subprocess.run(["curl", "-s", "-m", "40", "-A", UA, "-w", "\n%{http_code}", url], capture_output=True, text=True)
        body, _, code = r.stdout.rpartition("\n")
        if code == "200": return json.loads(body)
        time.sleep(min(2 ** a, 20))
    return None
def cache(name, fn):
    f = os.path.join(D, name)
    if os.path.exists(f): return json.load(open(f))
    v = fn(); json.dump(v, open(f, "w")); return v
def pages(params):
    rows, cur = [], None
    for _ in range(80):
        p = dict(params, limit=500) if not cur else dict(params, cursor=cur)
        d = get("https://data-api.polymarket.com/v2/trades?" + urllib.parse.urlencode(p))
        if d is None: return rows, False
        rows += d["data"]; pg = d.get("pagination") or {}
        if "user" in params and d["data"] and min(r["timestamp"] for r in d["data"]) < NOW - 8 * 86400: return rows, True
        if not d["data"] or not pg.get("has_more") or not pg.get("next_cursor"): return rows, True
        cur = pg["next_cursor"]
    return rows, False
tr = [r for r in cache("user.json", lambda: pages({"user": W})[0]) if r["timestamp"] <= NOW]
oldest = min(r["timestamp"] for r in tr)
ev = collections.defaultdict(list)
for r in tr: ev[r.get("event_slug") or r["condition_id"]].append(r)
cand = {e: xs for e, xs in ev.items() if min(x["timestamp"] for x in xs) >= max(oldest + 12 * 3600, NOW - 7 * 86400) and max(x["timestamp"] for x in xs) <= NOW - 3600}
conds = sorted({x["condition_id"] for xs in cand.values() for x in xs})
print(f"trades {len(tr)} span {(NOW-oldest)/86400:.2f}d candidate markets {len(cand)} conditions {len(conds)}", file=sys.stderr)
def gamma_all():
    out = {}
    for i in range(0, len(conds), 20):
        q = "&".join("condition_ids=" + c for c in conds[i:i+20])
        for closed in ("true", "false"):
            for m in get(f"https://gamma-api.polymarket.com/markets?{q}&closed={closed}&limit=50") or []:
                out[m["conditionId"]] = dict(closed=m.get("closed"), toks=json.loads(m.get("clobTokenIds") or "[]"), px=json.loads(m.get("outcomePrices") or "[]"))
    return out
gm = cache("gamma.json", gamma_all)
def ctrades():
    def f(c): return c, pages({"condition": c})
    with ThreadPoolExecutor(6) as ex: return {c: (rows if ok else None) for c, (rows, ok) in ex.map(f, conds)}
ct = cache("cond.json", ctrades)
books = {}
for c, rows in ct.items():
    if not rows: continue
    bt = collections.defaultdict(list)
    for r in rows: bt[r["token_id"]].append((r["timestamp"], r["price"]))
    books[c] = {t: sorted(v) for t, v in bt.items()}
def last_px(c, tok, t):
    """latest print of tok or 1 - complement at or before t"""
    best = None
    for tk, xs in books.get(c, {}).items():
        i = bisect.bisect_right([a for a, _ in xs], t) - 1
        if i < 0: continue
        ts, p = xs[i]; p = p if tk == tok else 1 - p
        if best is None or ts > best[0]: best = (ts, p)
    return best[1] if best else None
settle_of = {}
for c, g in gm.items():
    if g["closed"] and g["px"] and all(float(p) in (0.0, 1.0) for p in g["px"]):
        for t, p in zip(g["toks"], g["px"]): settle_of[t] = float(p)
SUB = os.environ.get("SUBSET"); SUBC = set(json.load(open(SUB)).keys()) if SUB else None
markets = {}; dropped = collections.Counter()
for e, xs in cand.items():
    if SUBC is not None and not {x["condition_id"] for x in xs} <= SUBC: continue
    if any(x["token_id"] not in settle_of for x in xs): dropped["unsettled_gamma"] += 1; continue
    if any(ct.get(x["condition_id"]) is None for x in xs): dropped["no_cond_trades"] += 1; continue
    buy = sum(x["size"] * x["price"] for x in xs if x["side"] == "BUY")
    if buy <= 0: dropped["no_buy"] += 1; continue
    sold = sum(x["size"] * x["price"] for x in xs if x["side"] == "SELL")
    held = collections.Counter()
    for x in xs: held[x["token_id"]] += x["size"] if x["side"] == "BUY" else -x["size"]
    pnl = sold + sum(max(0, h) * settle_of[t] for t, h in held.items()) - buy
    end = max(xs2[-1][0] for x in xs for xs2 in books[x["condition_id"]].values())
    markets[e] = dict(xs=sorted(xs, key=lambda x: x["timestamp"]), buy=buy, pnl=pnl, ret=100 * pnl / buy, end=end, sells=sold)
print(f"settled markets {len(markets)} dropped {dict(dropped)}", file=sys.stderr)
def sim(k, premium):
    evs = sorted([(x["timestamp"], 0, e, x) for e, m in markets.items() for x in m["xs"] if x["side"] == "BUY"] + [(m["end"], 1, e, None) for e, m in markets.items()], key=lambda z: (z[0], z[1]))
    pend = collections.defaultdict(lambda: [0.0, 0.0]); cost = collections.Counter(); pay = collections.Counter(); fee = collections.Counter(); res = collections.Counter()
    use = peak = 0.0
    for t, kind, e, x in evs:
        if kind: use -= res[e]; continue
        p = pend[x["token_id"]]; p[0] += k * x["size"]; p[1] += k * x["size"] * x["price"]
        if p[0] < 5 or p[1] < 1: continue
        sh = p[0]; bench = p[1] / p[0]; pend[x["token_id"]] = [0.0, 0.0]
        lp = last_px(x["condition_id"], x["token_id"], min(t + LAG, markets[e]["end"]))
        ask = min(0.999, (lp if lp is not None else bench) + premium)
        c = sh * ask; cost[e] += c * (1 + FEE); fee[e] += c * FEE; pay[e] += sh * settle_of[x["token_id"]]; res[e] += c * (1 + FEE); use += c * (1 + FEE); peak = max(peak, use)
    return cost, pay, fee, peak
out = {}
for prem in (0.005, 0.01, 0.02):
    k = 1e-3
    for _ in range(5):
        _, _, _, pk = sim(k, prem); k *= CASH / pk if pk > 0 else 10
    cost, pay, fee, pk = sim(k, prem)
    ent = [e for e in markets if cost[e] > 0]
    gaps = sorted(abs(markets[e]["ret"] - 100 * (pay[e] - cost[e]) / cost[e]) for e in ent)
    C = sum(cost[e] for e in ent); P = sum(pay[e] - cost[e] for e in ent)
    tret = 100 * sum(markets[e]["pnl"] for e in ent) / sum(markets[e]["buy"] for e in ent)
    out[prem] = dict(k=round(k, 5), entered=len(ent), w10=round(100 * sum(g <= 10 for g in gaps) / len(gaps), 1), med=round(st.median(gaps), 2), target_ret=round(tret, 2), our_ret=round(100 * P / C, 2), pnl=round(P), cost=round(C))
    print(prem, out[prem])
# per-market target return dispersion (for sample-size view), all settled markets
rets = [m["ret"] for m in markets.values()]; wts = [m["buy"] for m in markets.values()]
print("target all settled markets: n", len(rets), "cost-weighted ret %.2f" % (100 * sum(m["pnl"] for m in markets.values()) / sum(wts)), "sells share %.1f%%" % (100 * sum(m["sells"] for m in markets.values()) / sum(wts)))
json.dump(dict(markets={e: dict(ret=m["ret"], buy=m["buy"], pnl=m["pnl"]) for e, m in markets.items()}, out=out), open(os.path.join(D, ("result-sub.json" if SUB else "result.json")), "w"))
