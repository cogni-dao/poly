#!/usr/bin/env python3
"""spike.5008 delay-survival screen. Copied unchanged from story.5035 replay bundle e0a45cf6 (st-johns) except MAXC (200 -> 100000: every settled market, no sample) and the wallets file.
Original docstring: story.5035 target delay test (design review 4). Standard library + curl. One wallet per run:
  python3 -I delay_test.py <wallet> <label> -> data/delay/<wallet>/*.json and out/delay/<wallet>.json
Question: if we copy this target's fills 60 s late with $980 of cash and hold to settlement, what do we earn?
  - Target fills: /v2/trades?user= (real time, price, size, side), newest first, until 8 days back or the feed ends.
  - Markets = event slug (else condition). Eligible: every target fill of the market lies inside the fetched span,
    its first fill is >= 12 h after the oldest fetched fill, and every token settles by NOW - 1 h. At most 200
    conditions per wallet (random markets, seed 7) so each run takes minutes.
  - Settlement and prices: every public trade of each condition (/v2/trades?condition=). A token settles at 1 if its
    last print (or 1 - its complement's) is >= 0.95, at 0 if <= 0.05; otherwise the market is dropped as unresolved.
  - Copy: each target BUY adds k x size to a pending order on that token at the target's price; once pending clears
    the floor max(5 shares, $1), one order goes out 60 s after that fill. Target SELLs are not copied (we hold).
      take: pays the ask (last print + half a tick) at placement plus the 1.48% taker fee; always fills.
      rest: limit = the target's share-weighted price; fills at the limit if a later print crosses it before the
            market's last print (token <= L or complement >= 1 - L); queue position ignored (optimistic).
  - k is set so peak capital (cost reserved until settlement) is $980. The $10 per-order cap is not modelled here.
  - Returns: P&L / buy cost. Target market return = (sell proceeds + held shares x settle - buy cost) / buy cost,
    at trade prices without its fees. Our return after fees.
"""
import json, os, sys, time, math, bisect, random, collections, statistics as st, subprocess, urllib.parse
from concurrent.futures import ThreadPoolExecutor
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
BASE = "https://data-api.polymarket.com"
HERE = os.path.dirname(os.path.abspath(__file__))
W, LABEL = sys.argv[1].lower(), sys.argv[2]
D = os.path.join(HERE, "data/delay", W); os.makedirs(D, exist_ok=True); os.makedirs(os.path.join(HERE, "out/delay"), exist_ok=True)
NOW = 1796850047 + 2 * 3600          # pinned near the first fetch (2026-12-09 ~23:00Z) so reruns use the same window
CASH, FEE, LAG, TICK, MAXC = 980.0, 0.0148, 60, 0.01, 100000

def get(path, params):
    url = BASE + path + "?" + urllib.parse.urlencode(params)
    for a in range(6):
        r = subprocess.run(["curl", "-s", "-m", "40", "-A", UA, "-w", "\n%{http_code}", url], capture_output=True, text=True)
        body, _, code = r.stdout.rpartition("\n")
        if code == "200": return json.loads(body)
        time.sleep(min(2 ** a, 20))
    return None

def cached(name, fn):
    f = os.path.join(D, name)
    if os.path.exists(f): return json.load(open(f))
    v = fn(); json.dump(v, open(f, "w")); return v

def fetch_trades():
    rows, cursor = [], None
    for _ in range(60):
        p = {"user": W, "limit": 500} if not cursor else {"user": W, "cursor": cursor}
        d = get("/v2/trades", p)
        if d is None: break
        rows += [dict(t=r["timestamp"], tok=r["token_id"], cond=r["condition_id"], side=r["side"], sz=r["size"], px=r["price"],
                      ev=r.get("event_slug") or r["condition_id"]) for r in d["data"]]
        pg = d.get("pagination") or {}
        if not d["data"] or min(r["timestamp"] for r in d["data"]) < NOW - 8 * 86400: break
        if not pg.get("has_more") or not pg.get("next_cursor"): break
        cursor = pg["next_cursor"]
    return rows

def fetch_cond(c):
    rows, cursor = [], None
    for _ in range(60):
        p = {"condition": c, "limit": 500} if not cursor else {"condition": c, "cursor": cursor}
        d = get("/v2/trades", p)
        if d is None: return c, None
        rows += [(r["token_id"], r["timestamp"], r["price"]) for r in d["data"]]
        pg = d.get("pagination") or {}
        if not pg.get("has_more") or not pg.get("next_cursor"): return c, rows
        cursor = pg["next_cursor"]
    return c, None

tr = [x for x in cached("trades.json", fetch_trades) if x["t"] <= NOW]
if not tr: print(json.dumps(dict(wallet=W, label=LABEL, error="no trades"))); sys.exit()
oldest = min(x["t"] for x in tr); span_days = (NOW - oldest) / 86400
by_ev = collections.defaultdict(list)
for x in tr: by_ev[x["ev"]].append(x)
cand = [ev for ev, xs in by_ev.items() if min(x["t"] for x in xs) >= max(oldest + 12 * 3600, NOW - 7 * 86400) and max(x["t"] for x in xs) <= NOW - 3600]
random.Random(7).shuffle(cand)
pick, conds = [], set()
for ev in cand:
    cs = {x["cond"] for x in by_ev[ev]}
    if len(conds | cs) > MAXC: continue
    pick.append(ev); conds |= cs
def fetch_all():
    out = {}
    with ThreadPoolExecutor(6) as ex:
        for c, rows in ex.map(fetch_cond, sorted(conds)): out[c] = rows
    return out
ct = cached("cond-trades.json", fetch_all)

class Book:
    def __init__(self, xs):
        xs.sort(); self.ts = [a for a, _ in xs]; self.px = [b for _, b in xs]
    def last(self, t):
        i = bisect.bisect_right(self.ts, t) - 1
        return (self.ts[i], self.px[i]) if i >= 0 else None
    def cross_le(self, t0, t1, L):
        lo, hi = bisect.bisect_right(self.ts, t0), bisect.bisect_right(self.ts, t1)
        return any(p <= L + 1e-9 for p in self.px[lo:hi])
    def cross_ge(self, t0, t1, L):
        lo, hi = bisect.bisect_right(self.ts, t0), bisect.bisect_right(self.ts, t1)
        return any(p >= L - 1e-9 for p in self.px[lo:hi])
books, tokens_of = {}, {}
for c, rows in ct.items():
    if not rows: continue
    bt = collections.defaultdict(list)
    for tok, ts, px in rows: bt[tok].append((ts, px))
    books[c] = {tok: Book(xs) for tok, xs in bt.items()}

def comp_of(c, tok): return next((b for t, b in books.get(c, {}).items() if t != tok), None)
def mid(c, tok, t):
    own = books.get(c, {}).get(tok); comp = comp_of(c, tok)
    a = own.last(t) if own else None; b = comp.last(t) if comp else None
    cs = [x for x in ((a[0], a[1]) if a else None, (b[0], 1 - b[1]) if b else None) if x]
    return max(cs)[1] if cs else None

markets = {}
for ev in pick:
    xs = sorted(by_ev[ev], key=lambda x: x["t"])
    if any(ct.get(x["cond"]) is None for x in xs): continue
    end = max(max(books[x["cond"]][t].ts[-1] for t in books[x["cond"]]) for x in xs if x["cond"] in books) if all(x["cond"] in books for x in xs) else None
    if end is None or end > NOW - 3600: continue
    settle = {}; ok = True
    for x in xs:
        if x["tok"] in settle: continue
        m = mid(x["cond"], x["tok"], end + 1)
        if m is None or 0.05 < m < 0.95: ok = False; break
        settle[x["tok"]] = 1.0 if m >= 0.95 else 0.0
    if not ok: continue
    buy = sum(x["sz"] * x["px"] for x in xs if x["side"] == "BUY")
    if buy <= 0: continue
    sold = sum(x["sz"] * x["px"] for x in xs if x["side"] == "SELL")
    held = collections.Counter()
    for x in xs: held[x["tok"]] += x["sz"] if x["side"] == "BUY" else -x["sz"]
    pnl = sold + sum(max(0.0, h) * settle[t] for t, h in held.items()) - buy
    markets[ev] = dict(fills=xs, end=end, settle=settle, buy=buy, ret=100 * pnl / buy, pnl=pnl)

def simulate(k, rule):
    evs = []
    for ev, m in markets.items():
        for x in m["fills"]:
            if x["side"] == "BUY": evs.append((x["t"], 0, ev, x))
        evs.append((m["end"], 1, ev, None))
    evs.sort(key=lambda e: (e[0], e[1]))
    pend = collections.defaultdict(lambda: [0.0, 0.0]); res = collections.Counter(); cost = collections.Counter()
    fees = collections.Counter(); pay = collections.Counter(); in_use = peak = 0.0; orders = filled_n = 0
    for t, kind, ev, x in evs:
        m = markets[ev]
        if kind == 1: in_use -= res[ev]; continue
        p = pend[x["tok"]]; p[0] += k * x["sz"]; p[1] += k * x["sz"] * x["px"]; bench = p[1] / p[0]
        if p[0] < 5 or p[0] * bench < 1: continue
        sh = p[0]; pend[x["tok"]] = [0.0, 0.0]; tt = min(t + LAG, m["end"]); orders += 1
        if rule == "take":
            md = mid(x["cond"], x["tok"], tt); ask = min(0.999, (md if md is not None else bench) + TICK / 2)
            c = sh * ask * (1 + FEE); r = c; cost[ev] += c; fees[ev] += sh * ask * FEE; pay[ev] += sh * m["settle"][x["tok"]]; filled_n += 1
        else:
            own = books[x["cond"]].get(x["tok"]); comp = comp_of(x["cond"], x["tok"])
            ok = (own is not None and own.cross_le(tt, m["end"], bench)) or (comp is not None and comp.cross_ge(tt, m["end"], 1 - bench))
            r = sh * bench
            if ok: cost[ev] += r; pay[ev] += sh * m["settle"][x["tok"]]; filled_n += 1
        res[ev] += r; in_use += r; peak = max(peak, in_use)
    return cost, fees, pay, orders, filled_n, peak

out = dict(wallet=W, label=LABEL, trades=len(tr), span_days=round(span_days, 2), markets_picked=len(pick), markets_eligible=len(markets), rules={})
for rule in ("take", "rest"):
    k = 1e-3
    for _ in range(4):
        cost, fees, pay, orders, fn, peak = simulate(k, rule)
        if peak <= 0: k *= 10; continue
        k *= CASH / peak
    cost, fees, pay, orders, fn, peak = simulate(k, rule)
    ent = [ev for ev in markets if cost[ev] > 0]
    if not ent: out["rules"][rule] = dict(entered=0); continue
    gaps = sorted(abs(markets[ev]["ret"] - 100 * (pay[ev] - cost[ev]) / cost[ev]) for ev in ent)
    C = sum(cost[ev] for ev in ent); P = sum(pay[ev] - cost[ev] for ev in ent); F = sum(fees[ev] for ev in ent)
    tret = 100 * sum(markets[ev]["pnl"] for ev in ent) / sum(markets[ev]["buy"] for ev in ent)
    out["rules"][rule] = dict(k=k, peak=round(peak), entered=len(ent), w10=100 * sum(g <= 10 for g in gaps) / len(gaps), med=st.median(gaps),
                              target_ret=tret, our_ret=100 * P / C, slip=100 * P / C - tret, pnl_after_fees=P, fees=F, pnl_before_fees=P + F,
                              cost=C, turnover=C / CASH, orders=orders, fill_rate=100 * fn / max(1, orders))
json.dump(out, open(os.path.join(HERE, "out/delay", W + ".json"), "w"), indent=1)
print(json.dumps(out))
