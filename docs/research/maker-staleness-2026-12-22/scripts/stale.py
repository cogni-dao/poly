# Pre-registration 7 (task.1791071222 rev 19): 5-minute markout by staleness at the fill.
# Usage: python3 stale.py RF_DIR TAPE_GLOB STALL_JSON
# Fill loading and mark() are copied unchanged from docs/research/maker-fair-lead-2026-12-22/scripts/cells.py.
import bisect, glob, gzip, json, random, sys
from collections import defaultdict

D, TAPE_GLOB, STALL = sys.argv[1], sys.argv[2], sys.argv[3]
act = json.load(open(D + "/act.json")); mk = json.load(open(D + "/mk.json"))


def payout(m):
    if not m or not m.get("closed"):
        return None
    try:
        op = [float(x) for x in json.loads(m["outcomePrices"])]
    except Exception:
        return None
    return op if len(op) == 2 and abs(sum(op) - 1) < 1e-6 else None


tr = sorted([r for r in act["rows"] if r["type"] == "TRADE" and r["side"] == "BUY"], key=lambda r: (r["timestamp"], r["transaction_hash"] or ""))
fills = []; evfirst = {}
for r in tr:
    c = r["condition_id"].lower(); m = mk.get(c)
    if payout(m) is None:
        continue
    e = r["event_slug"] or c
    fills.append(dict(c=c, e=e, i=r["outcome_index"], p=r["price"], s=r["size"], t=r["timestamp"], tk=str(r["token_id"])))
    evfirst[e] = min(evfirst.get(e, 1e18), r["timestamp"])
order = sorted(evfirst, key=lambda e: evfirst[e]); half = len(order) // 2
FIT = set(order[:half])
tapes = {}


def tape(c):
    if c not in tapes:
        try:
            d = json.load(gzip.open(f"{D}/tapes/{c}.json.gz"))
        except Exception:
            d = None
        if not d or not d["rows"]:
            tapes[c] = None
        else:
            rows = sorted(d["rows"], key=lambda x: x["timestamp"]); tapes[c] = ([x["timestamp"] for x in rows], rows)
    return tapes[c]


def imp(x, i):
    return x["price"] if x["outcome_index"] == i else 1 - x["price"]


def mark(c, i, t):
    T = tape(c)
    if not T:
        return None
    k = bisect.bisect_right(T[0], t) - 1
    return imp(T[1][k], i) if k >= 0 else None


# ---- decision tape, grouped by market key (condition id prefix of the assignment market id) ----
def mkey(s):
    h = s.split(":")[-1].lower()
    return h[:34]


dec = defaultdict(list)
for f in glob.glob(TAPE_GLOB):
    for line in open(f):
        a = json.loads(line)
        mid = a.get("market_id") or (a.get("algorithm") or {}).get("assignment_id") or ""
        if not mid:
            continue
        intended = a.get("intended") or {}
        q = {(str(x.get("token_id")), round(float(x.get("limit_price") or 0), 4)) for x in (intended.get("quotes") or [])}
        dec[mkey(mid)].append(dict(t=0, at=a["decided_at"], placed=(a.get("decision") or {}).get("outcome") == "placed",
                                    q=q, cc=intended.get("cancel_count") or 0))
import datetime as dt
for k, v in dec.items():
    for d in v:
        d["t"] = dt.datetime.fromisoformat(d["at"].replace("Z", "+00:00")).timestamp()
    v.sort(key=lambda d: d["t"])
dts = {k: [d["t"] for d in v] for k, v in dec.items()}

stall = set(json.load(open(STALL))["minutes"]); cover = json.load(open(STALL))["covered_from"]

for f in fills:
    f["m5"] = None
    m5 = mark(f["c"], f["i"], f["t"] + 300)
    if m5 is not None:
        f["m5"] = 100 * (m5 - f["p"])
    v = dec.get(f["c"][:34]); f["matched"] = False
    if not v:
        continue
    Q = (f["tk"], round(f["p"], 4))
    k = bisect.bisect_right(dts[f["c"][:34]], f["t"]) - 1
    lq = None
    for j in range(k, -1, -1):
        if v[j]["placed"] and Q in v[j]["q"]:
            lq = j; break
    if lq is None:
        continue
    r = lq
    for j in range(lq - 1, -1, -1):
        if not v[j]["placed"]:
            continue
        if Q in v[j]["q"]:
            r = j
        else:
            break
    f["matched"] = True
    f["age"] = f["t"] - v[r]["t"]; f["conf"] = f["t"] - v[lq]["t"]
    f["race"] = any((d["placed"] and Q not in d["q"]) or d["cc"] > 0 for d in v[lq + 1:k + 1])
    f["cov"] = f["t"] >= cover
    f["stall"] = (int(f["t"]) // 60 * 60) in stall


def pooled(fs):
    fs = [f for f in fs if f["m5"] is not None]
    w = sum(f["s"] for f in fs)
    return (sum(f["m5"] * f["s"] for f in fs) / w if w else float("nan")), len(fs)


def boot_diff(A, B, seed=7, R=2000):
    evA = defaultdict(list); evB = defaultdict(list)
    for f in A: evA[f["e"]].append(f)
    for f in B: evB[f["e"]].append(f)
    evs = sorted(set(evA) | set(evB)); rnd = random.Random(seed); out = []
    for _ in range(R):
        s = [rnd.choice(evs) for _ in evs]
        a = [f for e in s for f in evA.get(e, [])]; b = [f for e in s for f in evB.get(e, [])]
        x, _ = pooled(a); y, _ = pooled(b)
        if x == x and y == y:
            out.append(x - y)
    out.sort()
    return out[int(0.025 * len(out))], out[int(0.975 * len(out)) - 1]


M = [f for f in fills if f["matched"]]
print(f"fills {len(fills)}; with m5 {sum(f['m5'] is not None for f in fills)}; matched {len(M)} ({100*len(M)/len(fills):.1f}%)")
base, nb = pooled(fills); print(f"all fills m5 {base:+.2f} c/sh (n {nb})")
FRESH = [f for f in M if f["age"] < 30 and not f["race"]]
STALE = [f for f in M if f["age"] >= 30 or f["race"]]
for name, fs in [("FRESH (age<30s, no race)", FRESH), ("STALE (age>=30s or race)", STALE)]:
    x, n = pooled(fs); print(f"{name}: m5 {x:+.2f} c/sh, n {n} ({100*len(fs)/len(M):.1f}% of matched)")
for lo, hi in [(0, 5), (5, 30), (30, 120), (120, 1e18)]:
    x, n = pooled([f for f in M if lo <= f["age"] < hi]); print(f"  age {lo}-{hi if hi < 1e18 else 'inf'} s: m5 {x:+.2f}, n {n}")
for lab, fs in [("race", [f for f in M if f["race"]]), ("no race", [f for f in M if not f["race"]])]:
    x, n = pooled(fs); print(f"  {lab}: m5 {x:+.2f}, n {n}")
C = [f for f in M if f["cov"]]
for lab, fs in [("stall minute", [f for f in C if f["stall"]]), ("no stall", [f for f in C if not f["stall"]])]:
    x, n = pooled(fs); print(f"  {lab} (covered {len(C)} of {len(M)} matched): m5 {x:+.2f}, n {n}")
xs, _ = pooled(STALE); xf, nf = pooled(FRESH); ns = pooled(STALE)[1]
lo, hi = boot_diff(STALE, FRESH)
print(f"STALE-FRESH {xs-xf:+.2f} c/sh, event bootstrap 95% CI [{lo:+.2f}, {hi:+.2f}]")
signs = []
for lab, S in [("older half", FIT), ("newer half", None)]:
    inh = (lambda f: f["e"] in FIT) if S is not None else (lambda f: f["e"] not in FIT)
    a, na = pooled([f for f in STALE if inh(f)]); b, nb2 = pooled([f for f in FRESH if inh(f)])
    signs.append(a - b); print(f"  {lab}: STALE {a:+.2f} (n {na}) FRESH {b:+.2f} (n {nb2}) diff {a-b:+.2f}")
if len(M) / len(fills) < 0.70:
    print("VERDICT: join too weak")
elif nf < 150 or ns < 150:
    print("VERDICT: n too small")
else:
    p1 = xf >= -0.25; p2 = (xs - xf) <= -1.0 and hi < 0; p3 = all(s < 0 for s in signs) or all(s > 0 for s in signs)
    print(f"VERDICT: {'PASS' if p1 and p2 and p3 else 'FAIL'} (1) FRESH>=-0.25: {p1}; (2) diff<=-1.0 & CI<0: {p2}; (3) same sign both halves: {p3}")
