#!/usr/bin/env python3
"""story.5035 replay 3 (design review 3): every filled order is priced. Standard library only.
Run from this folder: python3 -I replay3.py week1|week2 > out/replay3-<week>.txt

Review 2 (blocking 1): replay 2 booked filled orders at RN1's VWAP. Replay 3 keeps replay 2's markets, legs, synthetic
accumulation path (50 slices per leg), gate and causal entry cash rule, and prices every order:
  - Catch-up at entry (a real placement moment): market price from every public trade of the condition
    (/v2/trades?condition=): last token print before t, or 1 - last complement print, whichever is newer.
    ask = mid + half a tick (0.005); bid = ask - tick. A resting limit L fills at L if a print in (t, close] crosses
    it (token <= L, or complement >= 1 - L); otherwise it never fills: its cash stays reserved and its shares are
    missing at the close. 'Later' is optimistic on queue position; 'never' is sound.
  - Follow buys: RN1's per-fill prices and times are not public in full (realpath_probe.py: the condition feed
    holds a median 38% of RN1's leg size), so follow buys are BOUNDED, not measured: a post-only or resting order
    joins RN1's own price level (RN1 is a maker) and is assumed to fill at RN1's price, fee 0 (optimistic); a taker
    pays one tick above RN1's price plus the taker fee.
  - Taker fee 1.48% of cost (flagship). Fees are tracked apart, so P&L is reported before and after fees. Post-only pays none (rebates ignored). RN1's own fee ratio stays in
    RN1's return.
Order rules (catch-up limit; follow as above):
  RN1  upper bound 'at RN1's prices': everything fills at RN1's unit cost (the replay-2 booking)
  PV   post-only, limit = min(RN1 VWAP, bid): rest at RN1's price, may never fill
  PM   post-only, limit = bid (ask - tick): join the best bid; pays the price gap; fills when a seller crosses
  TV   take, limit = min(RN1 VWAP, ask): today's code; at the ask when ask <= VWAP, else rests at VWAP
  TM   take at the ask: always fills; pays the price gap and the taker fee
"""
import sys, os, math, bisect, collections, json, statistics as st
WEEK = sys.argv[1] if len(sys.argv) > 1 else "week1"
sys.argv = ["replay2.py", WEEK]
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import replay2 as R
TICK = 0.01; TAKER = 0.0148; GM = 2.0; COPY_MOVE = 0.02
PM, N, E = R.PM, R.N, len(R.PM)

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

BOOKS = {c: {tok: Book(xs) for tok, xs in v["bt"].items()} for c, v in R.cond_trades().items()}
STATS = collections.Counter()

def catchup(g, t, fin, rule):
    """-> (filled, price incl. fee, cash reserved per share, ask - VWAP)"""
    if rule == "RN1": return True, g.u, g.u, 0.0, 0.0
    bk = BOOKS.get(g.cond, {}); own = bk.get(g.token); comp = next((b for tok, b in bk.items() if tok != g.token), None)
    a = own.last(t) if own else None; b = comp.last(t) if comp else None
    c = [x for x in ((a[0], a[1]) if a else None, (b[0], 1 - b[1]) if b else None) if x]
    if c: mid = max(c)[1]
    else: mid = g.p; STATS["catchup_without_price"] += 1
    STATS["catchups"] += 1
    ask = min(0.999, mid + TICK / 2); bid = ask - TICK; V = g.p
    if rule == "TM" or (rule == "TV" and ask <= V + 1e-9): return True, ask * (1 + TAKER), ask * (1 + TAKER), ask - V, ask * TAKER
    L = {"PV": min(V, bid), "PM": bid, "TV": V}[rule]
    if L < 0.001: return False, None, 0.0, ask - V, 0.0
    m1 = own.rmin(t, fin) if own else None; m2 = comp.rmax(t, fin) if comp else None
    if (m1 is not None and m1 <= L + 1e-9) or (m2 is not None and m2 >= 1 - L - 1e-9): return True, L, L, ask - V, 0.0
    return False, None, L, ask - V, 0.0

def mid_at(g, t):
    bk = BOOKS.get(g.cond, {}); own = bk.get(g.token); comp = next((b for tok, b in bk.items() if tok != g.token), None)
    a = own.last(t) if own else None; b = comp.last(t) if comp else None
    c = [x for x in ((a[0], a[1]) if a else None, (b[0], 1 - b[1]) if b else None) if x]
    return max(c)[1] if c else None

def follow_price(g, rule):
    """-> (price incl. fee, fee per share)"""
    if rule == "RN1": return g.u, 0.0
    if rule == "TM": return (g.p + TICK) * (1 + TAKER), (g.p + TICK) * TAKER
    return g.p, 0.0         # post-only or resting at RN1's level: bound, assumed filled at RN1's price, no fee

def simulate(k, cash, rule, T=15, follow=None, copy_filter=False):
    """copy_filter: enter only when every leg held at entry trades within COPY_MOVE of RN1's VWAP (|mid - VWAP|);
    re-checked on every later event of the market, like every other gate fact."""
    follow = follow or rule; S = {}; in_use = peak = 0.0; rows = []; gaps_at_entry = []
    spend = collections.deque(); sp = [0.0, 0.0]          # rolling 24 h filled notional, peak
    for t, kind, key, i, j in R.events(k, T, GM):
        while spend and spend[0][0] <= t - 86400: sp[0] -= spend.popleft()[1]
        m, legs = PM[key]; s = S.get(key); fin = m["finished_at"]; n = len(legs)
        if s is None:
            s = S[key] = dict(opened=[False] * n, passed=[False] * n, cur=[0.0] * n, last_open=-1e18, entered=False,
                              held=[0.0] * n, cost=[0.0] * n, fee=[0.0] * n, cover=[0.0] * n, miss=[0.0] * n, res=0.0, at_entry=set(), cu_miss=set())
        if kind == 1:
            if s["entered"]:
                in_use -= s["res"]; cost = sum(s["cost"])
                if cost > 0:
                    held = s["held"]; pnl = sum(held[a] * legs[a].s for a in range(n)) - cost
                    bc = collections.defaultdict(list)
                    for a in s["at_entry"]: bc[legs[a].cond].append(a)
                    two = [v for v in bc.values() if len(v) == 2]
                    rows.append(dict(gap=m["ret"] - 100 * pnl / cost, late=any(a not in s["at_entry"] and held[a] <= 0 for a in range(n)),
                                     unf=any(x > 0 for x in s["miss"]), two=len(two),
                                     both=sum(v[0] not in s["cu_miss"] and v[1] not in s["cu_miss"] for v in two),
                                     pxerr=(cost - sum(held[a] * legs[a].u for a in range(n))) / sum(held),
                                     rn1_cost=m["cost"], rn1_pnl=m["pnl"], our_cost=cost, our_pnl=pnl, fee=sum(s["fee"])))
            continue
        g = legs[i]
        if j >= 0: s["cur"][i] = g.S * (j + 1) / N
        def book(a, sh, price, rsv, ok, fee=0.0):
            nonlocal in_use, peak
            r = sh * (price if ok else rsv); in_use += r; s["res"] += r; peak = max(peak, in_use); s["cover"][a] += sh
            if ok:
                s["held"][a] += sh; s["cost"][a] += sh * price; s["fee"][a] += sh * fee
                spend.append((t, sh * price)); sp[0] += sh * price; sp[1] = max(sp[1], sp[0])
            else: s["miss"][a] += sh
        if not s["entered"]:
            if j >= 0:
                if not s["opened"][i]: s["opened"][i] = True; s["last_open"] = max(s["last_open"], g.first)
                if not s["passed"][i] and k * s["cur"][i] >= GM * g.F: s["passed"][i] = True
            op = [a for a in range(n) if s["opened"][a]]
            if not op or not all(s["passed"][a] for a in op) or t - s["last_open"] < T * 60: continue
            if sum(k * s["cur"][a] * legs[a].p for a in op) > cash - in_use + 1e-9: continue
            if copy_filter:
                mids = [mid_at(legs[a], t) for a in op]
                if any(x is None or abs(x - legs[a].p) > COPY_MOVE for x, a in zip(mids, op)): continue
            s["entered"] = True; s["at_entry"] = set(op)
            for a in op:
                ok, price, rsv, d, fee = catchup(legs[a], t, fin, rule); gaps_at_entry.append(d)
                book(a, k * s["cur"][a], price, rsv, ok, fee)
                if not ok: s["cu_miss"].add(a)
            continue
        if j < 0: continue
        if not s["opened"][i]: s["opened"][i] = True
        gap = k * s["cur"][i] - s["cover"][i]
        if gap < g.F: continue
        price, fee = follow_price(g, follow); sh = min(gap, max(0.0, cash - in_use) / price)
        if sh >= g.F: book(i, sh, price, price, True, fee)
    simulate.peak24 = sp[1]
    return rows, peak, gaps_at_entry

def summ(rows, peak):
    n = len(rows)
    if not n: return dict(n=0)
    g = sorted(abs(r["gap"]) for r in rows); w = sum(x <= 10 for x in g); lo, hi = R.wilson(w, n); two = sum(r["two"] for r in rows)
    q = lambda f: 100 * sum(x <= f for x in g) / n
    return dict(n=n, w10=100 * w / n, lo=lo, hi=hi, w5=q(5), w15=q(15), w20=q(20), w25=q(25), w30=q(30), med=st.median(g),
                p90=g[int(.9 * (n - 1))], kpi=100 * w / E, unf=sum(r["unf"] for r in rows), late=sum(r["late"] for r in rows),
                two=two, both=100 * sum(r["both"] for r in rows) / two if two else None, pxerr=100 * st.median(r["pxerr"] for r in rows), peak=peak,
                rn1_ret=100 * sum(r["rn1_pnl"] for r in rows) / sum(r["rn1_cost"] for r in rows),
                our_ret=100 * sum(r["our_pnl"] for r in rows) / sum(r["our_cost"] for r in rows),
                our_ret_nofee=100 * sum(r["our_pnl"] + r["fee"] for r in rows) / sum(r["our_cost"] - r["fee"] for r in rows),
                pnl=sum(r["our_pnl"] for r in rows), pnl_nofee=sum(r["our_pnl"] + r["fee"] for r in rows), fees=sum(r["fee"] for r in rows),
                our_cost=sum(r["our_cost"] for r in rows), peak24=getattr(simulate, "peak24", None))

LABEL = {"RN1": "upper bound: at RN1's prices", "PV": "post-only, rest at RN1 VWAP", "PM": "post-only at the bid (ask - tick)",
         "TV": "take, min(VWAP, ask) (today's code)", "TM": "take at the ask"}
if __name__ == "__main__":
    print(f"# replay3 {WEEK}: eligible {E}; tick {TICK}; taker fee {TAKER:.1%}; gate every leg >= {GM:.0f}x floor; follow buys bounded (see header)")
    print("| cash $ | k | hold-off min | catch-up rule | entered | within 10% (Wilson 95%) | within 5% | within 15% | within 20% | within 25% | median abs gap | p90 abs gap | median paid above RN1 (c/share) | mkts with an unfilled catch-up | late-leg miss mkts | both legs filled at entry | KPI of eligible | peak 24 h spend $ |")
    print("|" + "---|" * 18); out = {}
    for cash in (980, 3000):
        for k in (0.006, 0.015):
            for T in (0, 15):
                for rule in ("RN1", "PV", "PM", "TV", "TM"):
                    rows, peak, d = simulate(k, cash, rule, T); s = summ(rows, peak); out[f"{cash}|{k}|{T}|{rule}"] = s
                    if not s["n"]: continue
                    both = f"{s['both']:.0f}% of {s['two']}" if s["both"] is not None else "-"
                    print(f"| {cash:,} | {k} | {T} | {LABEL[rule]} | {s['n']} | {s['w10']:.1f}% ({s['lo']:.1f}-{s['hi']:.1f}) | {s['w5']:.1f}% | {s['w15']:.1f}% | {s['w20']:.1f}% | {s['w25']:.1f}% | {s['med']:.2f}% | {s['p90']:.1f}% | {s['pxerr']:+.2f} | {s['unf']} | {s['late']} | {both} | {s['kpi']:.2f}% | {s['peak24']:,.0f} |")
    print("\n## headline with profit (hold-off 0). RN1 and our return = P&L / gross cost over the markets we entered (cost-weighted)")
    print("| cash $ | k | catch-up rule | market filter | entered | within 10% (Wilson 95%) | median abs gap | RN1 return | our return before fees | our return after fees | slip (ours - RN1, after fees) | our P&L $ before fees | taker fees $ | our P&L $ after fees | our gross cost $ |")
    print("|" + "---|" * 15)
    for cash, k in ((980, 0.006), (3000, 0.015)):
        for rule in ("TV", "PV", "TM", "RN1"):
            for cf in (False, True):
                rows, peak, _ = simulate(k, cash, rule, 0, copy_filter=cf); s = summ(rows, peak); out[f"profit|{cash}|{k}|0|{rule}|{cf}"] = s
                if not s["n"]: continue
                print(f"| {cash:,} | {k} | {LABEL[rule]} | {'moved <= 2c at entry' if cf else 'none'} | {s['n']} | {s['w10']:.1f}% ({s['lo']:.1f}-{s['hi']:.1f}) | {s['med']:.2f}% | {s['rn1_ret']:+.2f}% | {s['our_ret_nofee']:+.2f}% | {s['our_ret']:+.2f}% | {s['our_ret'] - s['rn1_ret']:+.2f} pp | {s['pnl_nofee']:+,.0f} | {s['fees']:,.0f} | {s['pnl']:+,.0f} | {s['our_cost']:,.0f} |")
    _, _, d = simulate(0.006, 980, "TM", 0); a = sorted(abs(x) for x in d)
    print(f"\n# ask - RN1 VWAP at entry, k 0.006, $980, hold-off 0: n {len(d)}, |median| {100*a[len(a)//2]:.1f}c, p90 {100*a[int(.9*(len(a)-1))]:.1f}c, signed mean {100*st.mean(d):+.1f}c, above VWAP {100*sum(x>0 for x in d)/len(d):.0f}%")
    print(f"# catch-ups priced without an earlier print (mid assumed = VWAP): {STATS['catchup_without_price']} of {STATS['catchups']}")
    json.dump(out, open(os.path.join(HERE, f"out/replay3-{WEEK}.json"), "w"), indent=1)
