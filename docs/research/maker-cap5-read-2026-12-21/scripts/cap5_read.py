"""task.1791071146 cap-5 KPI read (pre-registered on the item). Production maker 2aa53f4c, wallet 0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296.
inventoryCapShares 10 -> 5 at E = 2026-12-21T08:19:33Z (rev 31). Public Data API v2 + Gamma. READ ONLY.
usage: cap5_read.py baseline|test [--until ISO]
 baseline: markets whose first fill is in [W0, E), W0 = 2026-12-14T12:24:37Z (cap-10 week, same set as spike.5022).
 test:     markets whose first fill is >= E (clean cap-5 markets); straddlers (first fill < E, a fill >= E) are listed, not scored."""
import json, sys, time, datetime, gzip, os, bisect, urllib.request, urllib.parse, concurrent.futures as cf
from collections import defaultdict
import numpy as np
UA = {"User-Agent": "Mozilla/5.0 research", "Accept": "application/json"}
W = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
iso = lambda s: int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
E = iso("2026-12-21T08:19:33Z"); W0 = iso("2026-12-14T12:24:37Z")
MODE = sys.argv[1]; UNTIL = iso(sys.argv[sys.argv.index("--until") + 1]) if "--until" in sys.argv else int(time.time())
TAPES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tapes_" + MODE); os.makedirs(TAPES, exist_ok=True)
NB, SEED, HOR = 20000, 5022, 60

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
start = (W0 - 86400) if MODE == "baseline" else (E - 86400); end = E if MODE == "baseline" else UNTIL
allr = []
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(pull, [(s, min(s + 6 * 3600, end)) for s in range(start, end, 6 * 3600)]): allr += r
seen = set(); rows = []
for r in allr:
    k = (r.get("transaction_hash"), r.get("type"), r.get("token_id"), r.get("size"), r.get("usdc_size"), r.get("timestamp"), r.get("side"))
    if k in seen: continue
    seen.add(k); rows.append(r)
byc = defaultdict(list)
for r in rows:
    if r["type"] == "TRADE": byc[r["condition_id"].lower()].append(r)
cids = sorted(byc)
def gamma(cs):
    out = {}
    def job(ch):
        o = {}
        for closed in ("true", "false"):
            q = urllib.parse.urlencode([("condition_ids", c) for c in ch] + [("closed", closed), ("limit", "100")])
            try:
                for m in get("https://gamma-api.polymarket.com/markets?" + q): o[m["conditionId"].lower()] = m
            except Exception as e: print("gamma err", e)
        return o
    with cf.ThreadPoolExecutor(6) as ex:
        for o in ex.map(job, [cs[i:i + 20] for i in range(0, len(cs), 20)]): out.update(o)
    return out
mk = gamma(cids)
def payout(m):
    if not m or not m.get("closed"): return None
    try: op = [float(x) for x in json.loads(m["outcomePrices"])]
    except Exception: return None
    return op if len(op) == 2 and abs(sum(op) - 1) < 1e-6 else None
def event_of(m): return ((m.get("events") or [{}])[0].get("slug")) or m.get("slug")
def tape(cid, first):
    path = f"{TAPES}/{cid}.json.gz"
    if os.path.exists(path): return json.load(gzip.open(path, "rt"))
    rows_ = []; cur = None
    for _ in range(60):
        q = {"condition": cid, "taker_only": "true", "limit": "500"}
        if cur: q["cursor"] = cur
        d = get("https://data-api.polymarket.com/v2/trades?" + urllib.parse.urlencode(q)); data = d.get("data", [])
        rows_ += [{k: r[k] for k in ("outcome_index", "price", "timestamp")} for r in data]
        pg = d.get("pagination") or {}; cur = pg.get("next_cursor")
        if (data and data[-1]["timestamp"] < first - 600) or not pg.get("has_more") or not cur: break
    rows_.sort(key=lambda r: r["timestamp"]); json.dump(rows_, gzip.open(path, "wt")); return rows_

units = []; unresolved = 0; straddle = []; pre = 0
for c, rs in byc.items():
    rs.sort(key=lambda r: r["timestamp"]); first = rs[0]["timestamp"]
    if MODE == "baseline" and not (W0 <= first < E): pre += first < W0; continue
    if MODE == "test":
        if first < E:
            if rs[-1]["timestamp"] >= E: straddle.append(c)
            continue
    m = mk.get(c); po = payout(m)
    if po is None: unresolved += 1; continue
    units.append((c, rs, po, m))
def work(u):
    c, rs, po, m = u
    sh = [0.0, 0.0]; co = [0.0, 0.0]
    for r in rs:
        sg = -1 if r["side"] == "SELL" else 1
        sh[r["outcome_index"]] += sg * r["size"]; co[r["outcome_index"]] += sg * r["size"] * r["price"]
    cost = sum(co); pnl = sh[0] * po[0] + sh[1] * po[1] - cost
    tp = tape(c, rs[0]["timestamp"]); ts = [x["timestamp"] for x in tp]
    mo = 0.0; mo_n = 0; mo_miss = 0
    for r in rs:
        k = bisect.bisect_right(ts, r["timestamp"] + HOR) - 1
        if k < 0: mo_miss += 1; continue
        x = tp[k]; q = x["price"] if x["outcome_index"] == r["outcome_index"] else 1 - x["price"]
        sg = -1 if r["side"] == "SELL" else 1
        mo += sg * (q - r["price"]) * r["size"]; mo_n += r["size"]
    return dict(c=c, ev=event_of(m), pnl=pnl, cost=cost, un=abs(sh[0] - sh[1]), fills=len(rs), mo=mo, mo_sh=mo_n, mo_miss=mo_miss, first=rs[0]["timestamp"])
with cf.ThreadPoolExecutor(6) as ex: U = list(ex.map(work, units))
n = len(U); evs = sorted({u["ev"] for u in U})
print("MODE %s window-end %s: rows %d condition_ids %d resolved %d unresolved(excl) %d pre-window(excl) %d straddlers(not scored) %d" % (MODE, datetime.datetime.fromtimestamp(end, datetime.timezone.utc).strftime("%m-%d %H:%MZ"), len(rows), len(cids), n, unresolved, pre, len(straddle)))
if n == 0: sys.exit(0)
pn = np.array([u["pnl"] for u in U]); rng = np.random.default_rng(SEED)
idx = {e: i for i, e in enumerate(evs)}
def ev_arrays(key, w=None):
    S = np.zeros(len(evs)); Nn = np.zeros(len(evs))
    for u in U: S[idx[u["ev"]]] += u[key]; Nn[idx[u["ev"]]] += 1 if w is None else u[w]
    return S, Nn
def boot_ratio(S, Nn, B=NB):
    k = len(S); out = np.empty(B)
    for i in range(B): j = rng.integers(0, k, k); out[i] = S[j].sum() / max(Nn[j].sum(), 1e-9)
    return out
S, Nn = ev_arrays("pnl"); b = boot_ratio(S, Nn)
print("net per market: n=%d events=%d net=%.2f mean=%.3f sd=%.3f 95%% event-cluster [%.3f, %.3f]" % (n, len(evs), pn.sum(), pn.mean(), pn.std(), np.percentile(b, 2.5), np.percentile(b, 97.5)))
un = np.array([u["un"] for u in U])
print("unmatched at settlement: mean %.2f max %.2f share >5: %.3f (%d of %d)  share (5,10]: %.3f  share >10: %.3f" % (un.mean(), un.max(), (un > 5 + 1e-9).mean(), int((un > 5 + 1e-9).sum()), n, ((un > 5 + 1e-9) & (un <= 10)).mean(), (un > 10).mean()))
mo = sum(u["mo"] for u in U); msh = sum(u["mo_sh"] for u in U)
S2, N2 = ev_arrays("mo", "mo_sh"); b2 = boot_ratio(S2, N2)
print("60s markout: %.2f USDC over %.0f shares = %.4f/share  95%% event-cluster [%.4f, %.4f]; fills without a print by t+60: %d of %d" % (mo, msh, mo / max(msh, 1e-9), np.percentile(b2, 2.5), np.percentile(b2, 97.5), sum(u["mo_miss"] for u in U), sum(u["fills"] for u in U)))
span = (max(u["first"] for u in U) - min(u["first"] for u in U)) / 86400
print("coverage: fills/market %.1f cost/market %.2f USDC; markets/day %.1f over %.1f days" % (np.mean([u["fills"] for u in U]), np.mean([u["cost"] for u in U]), n / max(span, 1e-9), span))
json.dump(dict(mode=MODE, units=U), open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "out_%s.json" % MODE), "w"))
