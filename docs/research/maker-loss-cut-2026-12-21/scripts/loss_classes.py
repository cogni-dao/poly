"""spike.5022: settled maker loss classes (pre-registered in ../PREREGISTRATION.txt).
Production wallet public Data API /v2/activity + Gamma. READ ONLY.
usage: loss_classes.py [--smoke] [--out FILE]   (--smoke: last 8 h, counts only)"""
import json, sys, time, datetime, hashlib, urllib.request, urllib.parse, concurrent.futures as cf
from collections import defaultdict, Counter
import numpy as np
UA = {"User-Agent": "Mozilla/5.0 research", "Accept": "application/json"}
W = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
E = int(datetime.datetime(2026, 12, 21, 8, 19, 33, tzinfo=datetime.timezone.utc).timestamp())
SMOKE = "--smoke" in sys.argv
OUT = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else None
NB, SEED = 20000, 5022

def get(url):
    err = None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
                return json.load(r)
        except Exception as e:
            err = e; time.sleep(1 + 2 * i)
    raise err

def pull(a):
    s, e = a; rows = []; cur = None
    for _ in range(300):
        q = {"user": W, "start": str(s), "end": str(e), "limit": "500"}
        if cur: q["cursor"] = cur
        d = get("https://data-api.polymarket.com/v2/activity?" + urllib.parse.urlencode(q))
        rows += d.get("data", [])
        pg = d.get("pagination") or {}; cur = pg.get("next_cursor")
        if not pg.get("has_more") or not cur: break
    return rows

now = int(time.time())
start = now - (8 * 3600 if SMOKE else 8 * 86400); W0 = start if SMOKE else now - 7 * 86400; step = 6 * 3600
allr = []
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(pull, [(s, min(s + step, now)) for s in range(start, now, step)]): allr += r
seen = set(); rows = []
for r in allr:
    k = (r.get("transaction_hash"), r.get("type"), r.get("token_id"), r.get("size"), r.get("usdc_size"), r.get("timestamp"), r.get("side"))
    if k in seen: continue
    seen.add(k); rows.append(r)
tr = [r for r in rows if r["type"] == "TRADE"]
byc = defaultdict(list)
for r in tr: byc[r["condition_id"].lower()].append(r)
cids = sorted(byc)

def gamma(cs):
    out = {}
    def job(chunk):
        o = {}
        for closed in ("true", "false"):
            q = urllib.parse.urlencode([("condition_ids", c) for c in chunk] + [("closed", closed), ("limit", "100")])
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

units = []; unresolved = 0
for c, rs in byc.items():
    m = mk.get(c); po = payout(m)
    if po is None: unresolved += 1; continue
    rs.sort(key=lambda r: r["timestamp"])
    sh = [0.0, 0.0]; co = [0.0, 0.0]
    for r in rs:
        sgn = -1 if r["side"] == "SELL" else 1
        sh[r["outcome_index"]] += sgn * r["size"]; co[r["outcome_index"]] += sgn * r["size"] * r["price"]
    cost = sum(co); pnl = sh[0] * po[0] + sh[1] * po[1] - cost
    matched = min(sh); un = abs(sh[0] - sh[1])
    pair = (co[0] / sh[0] + co[1] / sh[1]) if matched > 1e-9 and sh[0] > 1e-9 and sh[1] > 1e-9 else None
    units.append(dict(c=c, slug=m.get("slug"), ev=event_of(m), first=rs[0]["timestamp"], fp=rs[0]["price"], pnl=pnl, cost=cost, un=un, pair=pair))
pre = [u for u in units if u["first"] < W0 and not SMOKE]
units = [u for u in units if u["first"] >= W0 or SMOKE]
era5 = [u for u in units if u["first"] >= E]
prim = [u for u in units if u["first"] < E]
print("meta: activity rows %d trades %d condition_ids %d resolved %d unresolved(excluded) %d pre-window(excluded) %d primary %d cap5-era %d" % (len(rows), len(tr), len(cids), len(units), unresolved, len(pre), len(prim), len(era5)))
if SMOKE:
    print("smoke: cap5-era n=%d net=%.2f (not a result); primary n=%d" % (len(era5), sum(u["pnl"] for u in era5), len(prim))); sys.exit(0)

# classes
def bin_U(u): x = u["un"]; return "U[0,1]" if x <= 1 else "U(1,5]" if x <= 5 else "U(5,10]" if x <= 10 else "U(10,inf)"
def bin_P(u):
    p = u["fp"]
    if 0.20 <= p < 0.40: return "P[.20,.40)"
    if 0.40 <= p < 0.60: return "P[.40,.60)"
    if 0.60 <= p <= 0.80: return "P[.60,.80]"
    return "P-other"
def bin_S(u):
    s = u["pair"]
    if s is None: return None
    return "S<=.96" if s <= 0.96 else "S(.96,1.00]" if s <= 1.0 else "S>1.00"
def bin_C(u): x = u["cost"]; return "C<=10" if x <= 10 else "C(10,30]" if x <= 30 else "C>30"
sport = Counter((u["slug"] or "x").split("-")[0] for u in prim)
def bin_G(u):
    s = (u["slug"] or "x").split("-")[0]
    return "G:" + (s if sport[s] >= 30 else "other")
dims = [("U", bin_U), ("P", bin_P), ("S", bin_S), ("C", bin_C), ("G", bin_G)]
classes = defaultdict(list)
for u in prim:
    for _, f in dims:
        b = f(u)
        if b is not None: classes[b].append(u)
tested = [b for b in classes if b != "P-other"]
N = len(tested); alpha = 0.05 / N
rng = np.random.default_rng(SEED)

def half(ev): return hashlib.sha256(ev.encode()).digest()[0] % 2

def boot_mean(us, B=NB, q=None):
    evs = sorted({u["ev"] for u in us}); idx = {e: i for i, e in enumerate(evs)}
    S = np.zeros(len(evs)); Nn = np.zeros(len(evs))
    for u in us: S[idx[u["ev"]]] += u["pnl"]; Nn[idx[u["ev"]]] += 1
    k = len(evs); out = np.empty(B)
    for i in range(B):
        j = rng.integers(0, k, k); out[i] = S[j].sum() / max(Nn[j].sum(), 1)
    return out

def mean(us): return sum(u["pnl"] for u in us) / len(us) if us else float("nan")

allp = sum(u["pnl"] for u in prim)
bo = boot_mean(prim, 5000)
print("ALL primary: n=%d events=%d net=%.2f mean/market=%.3f  95%% event-cluster [%.3f, %.3f]" % (len(prim), len({u['ev'] for u in prim}), allp, mean(prim), np.percentile(bo, 2.5), np.percentile(bo, 97.5)))
print("cap5-era (descriptive only): n=%d net=%.2f" % (len(era5), sum(u["pnl"] for u in era5)))
print("N=%d tested bins, alpha one-sided=%.5f" % (N, alpha))
print("%-14s %5s %5s %9s %9s %9s  %9s %7s %7s %9s %s" % ("class", "n", "ev", "net", "mean/mkt", "hi(1-a)", "worst5out", "halfA", "halfB", "upper<0", "NAMES_CUT"))
res = []
for b in sorted(classes):
    us = classes[b]
    if b == "P-other":
        print("%-14s %5d %5d %9.2f %9.3f  (counted, not tested)" % (b, len(us), len({u['ev'] for u in us}), sum(u['pnl'] for u in us), mean(us))); continue
    evs = len({u["ev"] for u in us}); bm = boot_mean(us)
    hi = float(np.percentile(bm, 100 * (1 - alpha)))
    ha = [u for u in us if half(u["ev"]) == 0]; hb = [u for u in us if half(u["ev"]) == 1]
    ws = sorted(us, key=lambda u: u["pnl"])[5:]
    r1 = len(us) >= 30 and evs >= 20; r2 = hi < 0; r3 = bool(ha) and bool(hb) and mean(ha) < 0 and mean(hb) < 0
    r4 = bool(ws) and sum(u["pnl"] for u in ws) < 0
    names = r1 and r2 and r3 and r4
    res.append(dict(cls=b, n=len(us), events=evs, net=sum(u["pnl"] for u in us), mean=mean(us), hi=hi, half=[mean(ha), mean(hb)], rules=[r1, r2, r3, r4], names_cut=names))
    print("%-14s %5d %5d %9.2f %9.3f %9.3f  %9.2f %7.3f %7.3f %9s %s" % (b, len(us), evs, sum(u["pnl"] for u in us), mean(us), hi, sum(u["pnl"] for u in ws), mean(ha), mean(hb), r2, "YES" if names else "no " + "".join(str(int(x)) for x in [r1, r2, r3, r4])))
print("NAMED CUTS:", [r["cls"] for r in res if r["names_cut"]] or "none: no class clears the checklist")
if OUT: json.dump(dict(units=prim, era5=era5, results=res, N=N, alpha=alpha), open(OUT, "w"))
