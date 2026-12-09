#!/usr/bin/env python3
"""story.5035 probe (design review 3, rejected): rebuild RN1's real fill path from /v2/trades?condition=.
Result (out/realpath-week1.txt): the condition feed holds only part of RN1's fills (median 38% of leg size; 386 markets
have a leg with none), so only 43 of 1,726 markets can be simulated and even the RN1-price bound reads 66.7%. Not used.
Run: python3 -I realpath_probe.py week1 > out/realpath-week1.txt

Review 2 (blocking 1) showed replay 2 booked filled orders at RN1's VWAP. Replay 3:
  - Path: each leg accumulates through RN1's own public fills on that token (every trade of the condition from
    /v2/trades?condition=, rows whose proxy_wallet is RN1), scaled so they sum to the leg's final size. Real times
    and real prices replace replay 2's 50 synthetic slices.
  - Market price at time t: last public print of the token before t, or 1 - the complement's last print, whichever
    is newer. ask = mid + half a tick (0.005); best bid = ask - tick.
  - Catch-up at entry: k x RN1 shares held then; benchmark = RN1's running VWAP of that leg at entry.
    Follow: RN1 fills after entry accrue k x size at RN1's fill price; once the pending shares clear the floor, one
    order is placed 60 s after the fill that cleared it, benchmark = share-weighted price of the pending fills.
  - A resting order at limit L fills at L if a print in (placement, close] crosses it (token <= L, or complement
    >= 1 - L); otherwise it never fills, keeps its cash reserved, and its shares are missing at the close.
    'Later' is optimistic on queue position; 'never' is sound.
  - Takers pay 1.5% of cost (flagship taker fee 1.48%). Post-only orders pay nothing (rebates ignored).
  - Gate (replay 2): every leg held >= 2x floor max(5, $1/VWAP) at k; no leg opened in the last T minutes; entry
    need k x shares x benchmark fits free cash. Cash is released at the market's close, at cost.
Order rules (limit of every BUY):
  RN1  upper bound 'at RN1's prices': fills at once at RN1's fill price and fee ratio
  PV   post-only, limit = min(benchmark, bid): rest at RN1's price, may never fill
  PM   post-only, limit = bid (ask - tick): join the best bid; pays the price gap; fills when a seller crosses
  TV   take, limit = min(benchmark, ask): today's code; at the ask when ask <= benchmark, else rests at benchmark
  TM   take at the ask: always fills; pays the price gap and the taker fee
"""
import sys, os, math, bisect, collections, json, statistics as st
WEEK = sys.argv[1] if len(sys.argv) > 1 else "week1"
sys.argv = ["replay2.py", WEEK]
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import replay2 as R
TICK = 0.01; TAKER = 0.015; LAG = 60; GM = 2.0
PM = R.PM; E = len(PM)

class Book:
    def __init__(self, xs):
        self.ts = [x[0] for x in xs]; self.px = [x[1] for x in xs]; n = len(xs)
        self.mn = [self.px[:]]; self.mx = [self.px[:]]; j = 1
        while (1 << j) <= n:
            a, b, h = self.mn[-1], self.mx[-1], 1 << (j - 1)
            self.mn.append([min(a[i], a[i + h]) for i in range(n - (1 << j) + 1)])
            self.mx.append([max(b[i], b[i + h]) for i in range(n - (1 << j) + 1)]); j += 1
    def last(self, t):
        i = bisect.bisect_right(self.ts, t) - 1
        return (self.ts[i], self.px[i]) if i >= 0 else None
    def _q(self, t, fin, tab, f):
        lo = bisect.bisect_right(self.ts, t); hi = bisect.bisect_right(self.ts, fin) - 1
        if lo > hi: return None
        j = (hi - lo + 1).bit_length() - 1
        return f(tab[j][lo], tab[j][hi - (1 << j) + 1])
    def rmin(self, t, fin): return self._q(t, fin, self.mn, min)
    def rmax(self, t, fin): return self._q(t, fin, self.mx, max)

raw = json.load(open(os.path.join(HERE, "data/cond-trades.json" if WEEK == "week1" else "data2/cond-trades.json")))
BOOKS = {}; RFILLS = {}
for c, v in raw.items():
    bt = collections.defaultdict(list); rf = collections.defaultdict(list)
    for tok, ts, px, sz, is_rn1 in v["trades"]:
        bt[tok].append((ts, px))
        if is_rn1: rf[tok].append((ts, sz, px))
    BOOKS[c] = {tok: Book(sorted(xs)) for tok, xs in bt.items()}
    for tok, xs in rf.items(): RFILLS[tok] = sorted(xs)
del raw

# markets simulated: every condition fetched and every leg has RN1 fills; leg fills scaled to the final size
SIM = {}; cover = []; skipped = collections.Counter()
for key, (m, legs) in PM.items():
    if any(g.cond not in BOOKS for g in legs): skipped["not_fetched"] += 1; continue
    paths = []
    for g in legs:
        f = [x for x in RFILLS.get(g.token, []) if x[0] <= m["finished_at"]]
        tot = sum(x[1] for x in f)
        if tot <= 0: paths = None; break
        cover.append(min(tot / g.S, 9.99)); sc = g.S / tot
        paths.append([(ts, sz * sc, px) for ts, sz, px in f])
    if paths is None: skipped["no_rn1_fill"] += 1; continue
    SIM[key] = (m, legs, paths)

def quote(g, t):
    bk = BOOKS[g.cond]; own = bk.get(g.token); comp = next((b for tok, b in bk.items() if tok != g.token), None)
    a = own.last(t) if own else None; b = comp.last(t) if comp else None
    c = [x for x in ((a[0], a[1]) if a else None, (b[0], 1 - b[1]) if b else None) if x]
    return (max(c)[1] if c else None), own, comp

def order(g, t, fin, bench, rule):
    """-> (filled, price incl. fee, reserve per share)"""
    if rule == "RN1": p = bench * g.u / g.p; return True, p, p
    mid, own, comp = quote(g, t)
    if mid is None: mid = bench
    ask = min(0.999, mid + TICK / 2); bid = ask - TICK
    if rule == "TM" or (rule == "TV" and ask <= bench + 1e-9): return True, ask * (1 + TAKER), ask * (1 + TAKER)
    L = {"PV": min(bench, bid), "PM": bid, "TV": bench}[rule]
    if L < 0.001: return False, None, 0.0
    m1 = own.rmin(t, fin) if own else None; m2 = comp.rmax(t, fin) if comp else None
    if (m1 is not None and m1 <= L + 1e-9) or (m2 is not None and m2 >= 1 - L - 1e-9): return True, L, L
    return False, None, L

_EV = {}
def events(T):
    if T not in _EV:
        ev = []
        for key, (m, legs, paths) in SIM.items():
            for i, p in enumerate(paths):
                for j, (ts, sz, px) in enumerate(p): ev.append((ts, 0, key, i, j))
                ev.append((p[0][0] + T * 60, 0, key, i, -1))
            ev.append((m["finished_at"], 1, key, -1, -1))
        ev.sort(key=lambda e: (e[0], e[1])); _EV[T] = ev
    return _EV[T]

def simulate(k, cash, rule, T=15, follow=None):
    follow = follow or rule; S = {}; in_use = peak = 0.0; rows = []
    for t, kind, key, i, j in events(T):
        m, legs, paths = SIM[key]; s = S.get(key); fin = m["finished_at"]
        if s is None:
            n = len(legs)
            s = S[key] = dict(cum=[0.0] * n, val=[0.0] * n, first=[None] * n, entered=False, held=[0.0] * n, cost=[0.0] * n,
                              miss=[0.0] * n, pend=[0.0] * n, pval=[0.0] * n, res=0.0, at_entry=set(), cu_miss=set())
        if kind == 1:
            if s["entered"]:
                in_use -= s["res"]; cost = sum(s["cost"])
                if cost > 0:
                    held = s["held"]; pnl = sum(held[a] * legs[a].s for a in range(len(legs))) - cost
                    bc = collections.defaultdict(list)
                    for a in s["at_entry"]: bc[legs[a].cond].append(a)
                    two = [v for v in bc.values() if len(v) == 2]
                    rn1 = sum(held[a] * legs[a].u for a in range(len(legs)))
                    rows.append(dict(gap=m["ret"] - 100 * pnl / cost, late=any(a not in s["at_entry"] and held[a] <= 0 for a in range(len(legs))),
                                     unf=any(x > 0 for x in s["miss"]), two=len(two),
                                     both=sum(v[0] not in s["cu_miss"] and v[1] not in s["cu_miss"] for v in two),
                                     pxerr=(cost - rn1) / sum(held)))
            continue
        g = legs[i]
        def place(a, sh, tt, bench, rl):
            nonlocal in_use, peak
            ok, price, rsv = order(legs[a], tt, fin, bench, rl)
            r = sh * (price if ok else rsv); in_use += r; s["res"] += r; peak = max(peak, in_use)
            if ok: s["held"][a] += sh; s["cost"][a] += sh * price
            else: s["miss"][a] += sh
            return ok
        if j >= 0:
            ts, sz, px = paths[i][j]
            if s["first"][i] is None: s["first"][i] = ts
            s["cum"][i] += sz; s["val"][i] += sz * px
            if s["entered"]:
                s["pend"][i] += k * sz; s["pval"][i] += k * sz * px
                if s["pend"][i] >= g.F:
                    sh = min(s["pend"][i], max(0.0, cash - in_use) / max(px, 0.01))
                    if sh >= g.F:
                        place(i, sh, min(ts + LAG, fin), s["pval"][i] / s["pend"][i], follow)
                        s["pend"][i] = 0.0; s["pval"][i] = 0.0
                continue
        if s["entered"]: continue
        op = [a for a in range(len(legs)) if s["first"][a] is not None]
        if not op or any(k * s["cum"][a] < GM * legs[a].F for a in op): continue
        if t - max(s["first"][a] for a in op) < T * 60: continue
        need = sum(k * s["val"][a] for a in op)
        if need > cash - in_use + 1e-9: continue
        s["entered"] = True; s["at_entry"] = set(op)
        for a in op:
            if not place(a, k * s["cum"][a], t, s["val"][a] / s["cum"][a], rule): s["cu_miss"].add(a)
    return rows, peak

def summ(rows, peak):
    n = len(rows)
    if not n: return dict(n=0)
    g = sorted(abs(r["gap"]) for r in rows); w = sum(x <= 10 for x in g); lo, hi = R.wilson(w, n); two = sum(r["two"] for r in rows)
    return dict(n=n, w10=100 * w / n, lo=lo, hi=hi, w5=100 * sum(x <= 5 for x in g) / n, w20=100 * sum(x <= 20 for x in g) / n,
                w30=100 * sum(x <= 30 for x in g) / n, med=st.median(g), p90=g[int(.9 * (n - 1))], kpi=100 * w / E,
                unf=sum(r["unf"] for r in rows), late=sum(r["late"] for r in rows), two=two,
                both=100 * sum(r["both"] for r in rows) / two if two else None, pxerr=100 * st.median(r["pxerr"] for r in rows), peak=peak)

LABEL = {"RN1": "upper bound: at RN1's prices", "PV": "post-only, rest at RN1's price", "PM": "post-only at the bid (ask - tick)",
         "TV": "take, min(RN1 price, ask) (today's code)", "TM": "take at the ask"}
if __name__ == "__main__":
    cv = sorted(cover)
    print(f"# replay3 {WEEK}: eligible {E}; simulated {len(SIM)} (skipped {dict(skipped)}); RN1 public fills / leg size p10/p50/p90 = {cv[len(cv)//10]:.2f}/{cv[len(cv)//2]:.2f}/{cv[9*len(cv)//10]:.2f}")
    print(f"# follow lag {LAG}s; taker fee {TAKER:.1%}; tick {TICK}; gate every leg >= {GM:.0f}x floor")
    hdr = "| cash $ | k | hold-off min | order rule | entered | within 10% (Wilson 95%) | within 5% | within 20% | within 30% | median abs gap | p90 abs gap | median paid above RN1 (c/share) | mkts with an unfilled order | late-leg miss mkts | both legs filled at entry |"
    print(hdr); print("|" + "---|" * 15); out = {}
    for cash in (980, 3000):
        for k in (0.006, 0.015):
            for T in (0, 15):
                for rule in ("RN1", "PV", "PM", "TV", "TM"):
                    rows, peak = simulate(k, cash, rule, T); s = summ(rows, peak); out[f"{cash}|{k}|{T}|{rule}"] = s
                    if not s["n"]: continue
                    both = f"{s['both']:.0f}% of {s['two']}" if s["both"] is not None else "-"
                    print(f"| {cash:,} | {k} | {T} | {LABEL[rule]} | {s['n']} | {s['w10']:.1f}% ({s['lo']:.1f}-{s['hi']:.1f}) | {s['w5']:.1f}% | {s['w20']:.1f}% | {s['w30']:.1f}% | {s['med']:.2f}% | {s['p90']:.1f}% | {s['pxerr']:+.2f} | {s['unf']} | {s['late']} | {both} |")
    print("\n## catch-up rule / follow rule, hold-off 15")
    print("| cash $ | k | catch-up / follow | entered | within 10% (Wilson 95%) | within 20% | median abs gap | median paid above RN1 (c/share) |"); print("|" + "---|" * 8)
    for cash, k in ((980, 0.006), (3000, 0.015)):
        for cu, fo in (("TM", "PV"), ("TM", "PM"), ("PM", "PV"), ("TV", "PM")):
            rows, peak = simulate(k, cash, cu, 15, fo); s = summ(rows, peak); out[f"{cash}|{k}|15|{cu}/{fo}"] = s
            print(f"| {cash:,} | {k} | {LABEL[cu]} / {LABEL[fo]} | {s['n']} | {s['w10']:.1f}% ({s['lo']:.1f}-{s['hi']:.1f}) | {s['w20']:.1f}% | {s['med']:.2f}% | {s['pxerr']:+.2f} |")
    json.dump(out, open(os.path.join(HERE, f"out/realpath-{WEEK}.json"), "w"), indent=1)
