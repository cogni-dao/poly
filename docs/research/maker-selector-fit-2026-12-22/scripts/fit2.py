# Pre-registration 6 (task.1791071222 rev 17): selector score trained on RN1 FIT markets,
# tested on our TEST markets. One run; no refit after TEST.
# Usage: python3 fit2.py rn1.json rn1_mk.json prod.json prod_mk.json
import collections
import datetime as dt
import json
import math
import sys

SPLIT = dt.datetime(2026, 12, 17, tzinfo=dt.timezone.utc)
LO = dt.datetime(2026, 12, 5, tzinfo=dt.timezone.utc)
HI = dt.datetime(2026, 12, 22, tzinfo=dt.timezone.utc)
FACTS = ["f1", "f2", "f3", "f4", "f5", "f6"]
MIN_N, SHRINK = 50, 200


def parse_start(s):
    if not s:
        return None
    s = s.replace(" ", "T")
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    if len(s) >= 3 and s[-3] in "+-" and s[-3:].lstrip("+-").isdigit():
        s = s + ":00"
    try:
        t = dt.datetime.fromisoformat(s)
        return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def markets(fills_path, mk_path):
    fills = json.load(open(fills_path))
    mk = json.load(open(mk_path))
    per = collections.defaultdict(
        lambda: {"buy_sh": [0.0, 0.0], "sell_sh": [0.0, 0.0], "cost": 0.0, "proc": 0.0,
                 "first": None, "first_px": None, "slug": None}
    )
    for r in sorted(fills, key=lambda r: r["timestamp"]):
        c = r["condition_id"].lower()
        p = per[c]
        i = int(r["outcome_index"])
        if i not in (0, 1):
            continue
        size, price = float(r["size"]), float(r["price"])
        if r.get("side") == "BUY":
            p["buy_sh"][i] += size
            p["cost"] += size * price
            if p["first_px"] is None:
                p["first_px"] = price
        elif r.get("side") == "SELL":
            p["sell_sh"][i] += size
            p["proc"] += size * price
        if p["first"] is None:
            p["first"] = r["timestamp"]
        p["slug"] = p["slug"] or r.get("event_slug") or r.get("slug")
    out = []
    for c, p in per.items():
        m = mk.get(c)
        if not m or not m.get("closed") or not m.get("outcomePrices") or p["cost"] <= 0:
            continue
        op = [float(x) for x in json.loads(m["outcomePrices"])]
        if len(op) != 2 or (max(op) < 0.99 and op != [0.5, 0.5]):
            continue
        first = dt.datetime.fromtimestamp(p["first"], dt.timezone.utc)
        if not (LO <= first < HI):
            continue
        net = sum((p["buy_sh"][i] - p["sell_sh"][i]) * op[i] for i in (0, 1)) + p["proc"] - p["cost"]
        slug = p["slug"] or m.get("slug", "")
        event = m.get("events", [{}])[0].get("slug") if m.get("events") else slug
        start = parse_start(m.get("gameStartTime"))
        off = (first - start).total_seconds() / 60 if start else None
        px = p["first_px"]
        out.append(dict(
            cid=c, event=event or slug, first=first, net=net, roi=net / p["cost"],
            f1=slug.split("-")[0],
            f2=m.get("sportsMarketType") or "?",
            f3="na" if off is None else "<0" if off < 0 else "0-30" if off < 30 else "30-60" if off < 60 else ">=60",
            f4="na" if px is None else "<0.30" if px < 0.30 else "0.30-0.70" if px <= 0.70 else ">0.70",
            f5=["0-6", "6-12", "12-18", "18-24"][first.hour // 6],
        ))
    # f6: other markets of the same event this wallet entered before this market's first fill
    by_event = collections.defaultdict(list)
    for o in out:
        by_event[o["event"]].append(o["first"])
    for o in out:
        k = sum(1 for t in by_event[o["event"]] if t < o["first"])
        o["f6"] = "0" if k == 0 else "1-2" if k <= 2 else "3+"
    return out


def stats(v):
    n = len(v)
    mu = sum(v) / n if n else 0.0
    sd = math.sqrt(sum((x - mu) ** 2 for x in v) / (n - 1)) if n > 1 else 0.0
    return n, mu, sd


def welch(a, b):
    na, ma, sa = stats(a)
    nb, mb, sb = stats(b)
    if na < 2 or nb < 2:
        return ma - mb, 0.0
    return ma - mb, (ma - mb) / math.sqrt(sa**2 / na + sb**2 / nb)


rn1 = markets(sys.argv[1], sys.argv[2])
ours = markets(sys.argv[3], sys.argv[4])
rn1_fit = [o for o in rn1 if o["first"] < SPLIT]
rn1_test = [o for o in rn1 if o["first"] >= SPLIT]
our_fit = [o for o in ours if o["first"] < SPLIT]
our_test = [o for o in ours if o["first"] >= SPLIT]
print(f"RN1 resolved markets {len(rn1)} (FIT {len(rn1_fit)}, TEST {len(rn1_test)}); ours {len(ours)} (FIT {len(our_fit)}, TEST {len(our_test)})")

base = stats([o["roi"] for o in rn1_fit])[1]
effect = {}
for f in FACTS:
    for lvl in {o[f] for o in rn1_fit}:
        v = [o["roi"] for o in rn1_fit if o[f] == lvl]
        n, mu, _ = stats(v)
        effect[(f, lvl)] = 0.0 if n < MIN_N else (mu - base) * n / (n + SHRINK)


def score(o):
    return sum(effect.get((f, o[f]), 0.0) for f in FACTS)


fit_scores = sorted(score(o) for o in our_fit)
thr = fit_scores[len(fit_scores) // 2] if fit_scores else 0.0
print(f"RN1 FIT base ROI {base:+.4f}; threshold (median score of our FIT) {thr:+.5f}")
print("10 largest |effects| (RN1 FIT ROI vs base, shrunk):")
for (f, lvl), e in sorted(effect.items(), key=lambda kv: -abs(kv[1]))[:10]:
    n = sum(1 for o in rn1_fit if o[f] == lvl)
    print(f"  {f} {lvl:12} n {n:6} effect {e:+.4f}")

kept = [o["net"] for o in our_test if score(o) >= thr]
dropped = [o["net"] for o in our_test if score(o) < thr]
diff, t = welch(kept, dropped)
na, nk, nd = len(our_test), len(kept), len(dropped)
print(f"OUR TEST all n {na} mean {stats([o['net'] for o in our_test])[1]:+.3f} total {sum(o['net'] for o in our_test):+.2f}")
print(f"OUR TEST kept n {nk} mean {stats(kept)[1]:+.3f} total {sum(kept):+.2f}")
print(f"OUR TEST dropped n {nd} mean {stats(dropped)[1]:+.3f} total {sum(dropped):+.2f}")
print(f"kept-dropped {diff:+.3f} USDC per market, Welch t {t:.2f}")
if nk < 30 or nd < 20:
    print("VERDICT: n too small")
else:
    a, b = stats(kept)[1] >= 0, diff > 0 and t >= 2.0
    print(f"VERDICT: {'PASS' if a and b else 'FAIL'} (a) kept mean >= 0: {a}; (b) diff > 0 and t >= 2: {b}")

rk = [o["roi"] for o in rn1_test if score(o) >= thr]
rd = [o["roi"] for o in rn1_test if score(o) < thr]
d2, t2 = welch(rk, rd)
print(f"SECONDARY RN1 TEST kept n {len(rk)} ROI {stats(rk)[1]:+.4f}; dropped n {len(rd)} ROI {stats(rd)[1]:+.4f}; diff {d2:+.4f}, Welch t {t2:.2f}")
