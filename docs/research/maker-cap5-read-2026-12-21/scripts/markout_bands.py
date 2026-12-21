"""task.1791071146 (a): 60 s and 5 min markout per fill on the frozen spike.5022 production set, by first-fill price band x role.
Pre-registered on the item before this script was run. Production wallet 0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296. Public Data API v2 + Gamma. READ ONLY.
usage: markout_bands.py FROZEN_SET_JSON TAPES_DIR      (FROZEN_SET_JSON = spike.5022 out json: {"units":[{"c":conditionId,...}]})"""
import json, sys, time, datetime, gzip, os, bisect, hashlib, urllib.request, urllib.parse, concurrent.futures as cf
from collections import defaultdict
import numpy as np
UA = {"User-Agent": "Mozilla/5.0 research", "Accept": "application/json"}
W = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
iso = lambda s: int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
E = iso("2026-12-21T08:19:33Z"); W0 = iso("2026-12-14T12:24:00Z")
FROZEN = {u["c"] for u in json.load(open(sys.argv[1]))["units"]}; TAPES = sys.argv[2]; os.makedirs(TAPES, exist_ok=True)
NB, SEED, HS = 20000, 5022, (60, 300)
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
seen = set(); rows = []
for r in allr:
    k = (r.get("transaction_hash"), r.get("type"), r.get("token_id"), r.get("size"), r.get("usdc_size"), r.get("timestamp"), r.get("side"))
    if k in seen: continue
    seen.add(k); rows.append(r)
byc = defaultdict(list)
for r in rows:
    if r["type"] == "TRADE" and r["condition_id"].lower() in FROZEN and r["timestamp"] < E: byc[r["condition_id"].lower()].append(r)
def event_of(m): return ((m.get("events") or [{}])[0].get("slug")) or m.get("slug")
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
cids = sorted(byc); mk = gamma(cids)
def tape(cid, first):
    path = f"{TAPES}/{cid}.json.gz"
    if os.path.exists(path): return json.load(gzip.open(path, "rt"))
    rr = []; cur = None
    for _ in range(60):
        q = {"condition": cid, "taker_only": "true", "limit": "500"}
        if cur: q["cursor"] = cur
        d = get("https://data-api.polymarket.com/v2/trades?" + urllib.parse.urlencode(q)); data = d.get("data", [])
        rr += [{k: r[k] for k in ("outcome_index", "price", "timestamp")} for r in data]
        pg = d.get("pagination") or {}; cur = pg.get("next_cursor")
        if (data and data[-1]["timestamp"] < first - 600) or not pg.get("has_more") or not cur: break
    rr.sort(key=lambda r: r["timestamp"]); json.dump(rr, gzip.open(path, "wt")); return rr
def band(p): return "<=0.40" if p <= 0.40 else "(0.40,0.60]" if p <= 0.60 else ">0.60"
def work(c):
    rs = sorted(byc[c], key=lambda r: r["timestamp"]); t0 = rs[0]["timestamp"]
    tied = [r for r in rs if r["timestamp"] == t0]; sh = [sum(r["size"] for r in tied if r["outcome_index"] == i) for i in (0, 1)]
    entry_i = tied[0]["outcome_index"] if (sh[0] > 0) != (sh[1] > 0) else (0 if sh[0] >= sh[1] else 1)
    mb = band(tied[[r["outcome_index"] for r in tied].index(entry_i)]["price"])
    tp = tape(c, t0); ts = [x["timestamp"] for x in tp]; out = []
    for r in rs:
        rec = dict(ev=event_of(mk.get(c) or {}), mband=mb, role="entry" if r["outcome_index"] == entry_i else "hedge", pband=band(r["price"]), p=r["price"], s=r["size"], sg=-1 if r["side"] == "SELL" else 1)
        for h in HS:
            k = bisect.bisect_right(ts, r["timestamp"] + h) - 1
            if k < 0: rec[h] = None; continue
            x = tp[k]; q = x["price"] if x["outcome_index"] == r["outcome_index"] else 1 - x["price"]
            rec[h] = rec["sg"] * (q - r["price"])
        out.append(rec)
    return out, len(tied) > 1 and (sh[0] > 0) and (sh[1] > 0)
with cf.ThreadPoolExecutor(6) as ex: res = list(ex.map(work, cids))
F = [f for r, _ in res for f in r]; ties = sum(1 for _, t in res if t)
evs = sorted({f["ev"] for f in F}); idx = {e: i for i, e in enumerate(evs)}
print("frozen markets %d (with fills before E: %d) fills %d events %d first-second two-sided ties %d" % (len(FROZEN), len(cids), len(F), len(evs), ties))
rng = np.random.default_rng(SEED)
def cell_arrays(sel, h):
    S = np.zeros(len(evs)); Sh = np.zeros(len(evs)); Pr = np.zeros(len(evs)); n = 0; miss = 0
    for f in F:
        if not sel(f): continue
        if f[h] is None: miss += 1; continue
        i = idx[f["ev"]]; S[i] += f[h] * f["s"]; Sh[i] += f["s"]; Pr[i] += f["p"] * f["s"]; n += 1
    return S, Sh, Pr, n, miss
def boot_idx(): return rng.integers(0, len(evs), (NB, len(evs)))
J = boot_idx()
def ratio(S, Sh): return S[J].sum(1) / np.maximum(Sh[J].sum(1), 1e-12)
def line(label, sel, h):
    S, Sh, Pr, n, miss = cell_arrays(sel, h)
    if Sh.sum() == 0: print("  %-34s %4ds n=0" % (label, h)); return None
    b = ratio(S, Sh)
    print("  %-34s %4ds fills %5d shares %7.0f markout %8.2f USDC  %.4f/share [%.4f, %.4f]  rel %.3f  (no-print %d)" % (label, h, n, Sh.sum(), S.sum(), S.sum() / Sh.sum(), np.percentile(b, 2.5), np.percentile(b, 97.5), S.sum() / max(Pr.sum(), 1e-12), miss))
    return S, Sh
print("PRIMARY: market first-fill band x role")
for h in HS:
    for role in ("entry", "hedge", "all"):
        for bd in ("<=0.40", "(0.40,0.60]", ">0.60", "all"):
            line("mband=%s role=%s" % (bd, role), lambda f, bd=bd, role=role: (bd == "all" or f["mband"] == bd) and (role == "all" or f["role"] == role), h)
print("TEST: entry-leg fills, band <=0.40 minus band >0.40, per-share markout; one-sided alpha 0.025 (2 horizons)")
for h in HS:
    A = cell_arrays(lambda f: f["role"] == "entry" and f["mband"] == "<=0.40", h); B = cell_arrays(lambda f: f["role"] == "entry" and f["mband"] != "<=0.40", h)
    d = A[0].sum() / A[1].sum() - B[0].sum() / B[1].sum(); bd = ratio(A[0], A[1]) - ratio(B[0], B[1])
    lo = float(np.percentile(bd, 2.5)); print("  %4ds diff(<=0.40 minus >0.40) = %+.4f/share; one-sided lower bound (97.5%%) %+.4f -> %s" % (h, d, lo, "LESS ADVERSE (bound > 0)" if lo > 0 else "NOT shown less adverse"))
print("SECONDARY (descriptive): per-fill price band")
for h in HS:
    for bd in ("<=0.40", "(0.40,0.60]", ">0.60"):
        line("pband=%s all roles" % bd, lambda f, bd=bd: f["pband"] == bd, h)
