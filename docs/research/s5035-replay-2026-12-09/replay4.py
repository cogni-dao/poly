#!/usr/bin/env python3
"""story.5035 replay 4 (design review 4): calibrated follow fills, shrinking cash, $10 per-order cap.
Run from this folder: python3 -I replay4.py week1|week2 > out/replay4-<week>.txt

Builds on replay3.py (markets, synthetic 50-slice path, gate, priced catch-ups). Review 3 changes:
  - Follow fills calibrated on RN1's real sampled fills (data/rn1-trades.json, review 3 method): a BUY limit at the
    real fill price, placed 30 s later, fills if a later print crosses it before the market finishes (queue ignored,
    optimistic). Fill rates are measured separately on legs that settle as winners and as losers; each follow order
    fills with its leg's rate (seeded; 5 seeds, mean and range). A take-at-ask follow always fills and pays the mean
    measured premium (ask 30 s after RN1's fill minus RN1's price) plus the 1.48% taker fee.
  - Cash shrinks and grows: the wallet starts with the cash cap, a placement reserves its cost, and at the market's
    finish the wallet receives the payout of the filled shares plus the unfilled reservations.
  - Per-order cap $10 (flagship grant): an order above $10 goes out as $10 chunks, one active per cohort. A resting
    catch-up chunk j fills only if at least j later prints cross its limit; a follow chunk fills with the leg's rate.
"""
import sys, os, math, random, collections, json, statistics as st
WEEK = sys.argv[1] if len(sys.argv) > 1 else "week1"
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
sys.argv = ["replay3.py", WEEK]
import replay3 as R3
R = R3.R; PM, N, E = R3.PM, R3.N, len(R3.PM)
TICK, FEE, CAP, LAT, GM = 0.01, 0.0148, 10.0, 30, 2.0

def cross_count(bk_own, bk_comp, t0, t1, L):
    n = 0
    for bk, f in ((bk_own, lambda p: p <= L + 1e-9), (bk_comp, lambda p: p >= 1 - L - 1e-9)):
        if bk is None: continue
        lo = R3.bisect.bisect_right(bk.ts, t0); hi = R3.bisect.bisect_right(bk.ts, t1)
        n += sum(1 for p in bk.px[lo:hi] if f(p))
    return n

def calibrate():
    """follow fill rate and take premium on RN1's real sampled fills, by leg outcome (this week's markets)."""
    tok = {}
    for key, (m, legs) in PM.items():
        for g in legs: tok[g.token] = (g.cond, m["finished_at"], g.s)
    c = collections.defaultdict(lambda: [0, 0, []])
    for t in json.load(open(os.path.join(HERE, "data/rn1-trades.json"))):
        if t["token_id"] not in tok: continue
        cond, fin, s = tok[t["token_id"]]; bk = R3.BOOKS.get(cond, {}); own = bk.get(t["token_id"])
        comp = next((b for x, b in bk.items() if x != t["token_id"]), None)
        if own is None: continue
        t0 = t["timestamp"] + LAT; px = t["price"]
        ok = cross_count(own, comp, t0, fin, px) > 0
        b = "win" if s >= 0.5 else "lose"; c[b][0] += 1; c[b][1] += ok
        a = own.last(t0); bb = comp.last(t0) if comp else None
        cs = [x for x in ((a[0], a[1]) if a else None, (bb[0], 1 - bb[1]) if bb else None) if x]
        if cs: c[b][2].append(max(cs)[1] + TICK / 2 - px)
    return {b: dict(n=v[0], fill=v[1] / v[0], premium=st.mean(v[2]) if v[2] else TICK) for b, v in c.items()}

CAL = calibrate()

def simulate(k, cash0, cu_rule, fo_rule, seed=1, T=0, rn1_prices=False):
    rng = random.Random(seed); S = {}; cash = cash0; rows = []; low = cash0
    for t, kind, key, i, j in R.events(k, T, GM):
        m, legs = PM[key]; s = S.get(key); fin = m["finished_at"]; n = len(legs)
        if s is None:
            s = S[key] = dict(opened=[False] * n, passed=[False] * n, cur=[0.0] * n, last_open=-1e18, entered=False, held=[0.0] * n,
                              cost=[0.0] * n, fee=[0.0] * n, cover=[0.0] * n, unfilled_res=0.0, at_entry=set(), fmiss=0, cmiss=0)
        if kind == 1:
            if s["entered"]:
                payout = sum(s["held"][a] * legs[a].s for a in range(n)); cash += payout + s["unfilled_res"]
                cost = sum(s["cost"])
                if cost > 0:
                    pnl = payout - cost
                    rows.append(dict(gap=m["ret"] - 100 * pnl / cost, rn1_cost=m["cost"], rn1_pnl=m["pnl"], cost=cost, pnl=pnl,
                                     fee=sum(s["fee"]), fmiss=s["fmiss"], cmiss=s["cmiss"]))
            continue
        g = legs[i]
        if j >= 0: s["cur"][i] = g.S * (j + 1) / N
        def fill(a, sh, price, fee=0.0):
            s["held"][a] += sh; s["cost"][a] += sh * price; s["fee"][a] += sh * fee
        if not s["entered"]:
            if j >= 0:
                if not s["opened"][i]: s["opened"][i] = True; s["last_open"] = max(s["last_open"], g.first)
                if not s["passed"][i] and k * s["cur"][i] >= GM * g.F: s["passed"][i] = True
            op = [a for a in range(n) if s["opened"][a]]
            if not op or not all(s["passed"][a] for a in op) or t - s["last_open"] < T * 60: continue
            if sum(k * s["cur"][a] * legs[a].p for a in op) > cash + 1e-9: continue
            s["entered"] = True; s["at_entry"] = set(op)
            for a in op:
                ga = legs[a]; sh = k * s["cur"][a]
                if rn1_prices:
                    c = sh * ga.u; cash -= c; fill(a, sh, ga.u); s["cover"][a] += sh; continue
                bk = R3.BOOKS.get(ga.cond, {}); own = bk.get(ga.token); comp = next((b for x, b in bk.items() if x != ga.token), None)
                md = R3.mid_at(ga, t); ask = min(0.999, (md if md is not None else ga.p) + TICK / 2); V = ga.p
                take = cu_rule == "TM" or (cu_rule == "TV" and ask <= V + 1e-9)
                L = ask if take else (min(V, ask - TICK) if cu_rule == "PV" else V)
                chunks = max(1, math.ceil(sh * L / CAP - 1e-9)); per = sh / chunks
                crosses = None
                for c_i in range(chunks):
                    if take and (cu_rule == "TM" or c_i == 0):
                        price = ask * (1 + FEE); cash -= per * price; fill(a, per, price, ask * FEE)
                    else:
                        Lr = V if take else L          # after a first taken chunk the next ones rest at the benchmark
                        if crosses is None: crosses = cross_count(own, comp, t, fin, Lr)
                        cash -= per * Lr
                        if crosses >= (c_i if take else c_i + 1):   # chunk c_i needs its own crossing print
                            fill(a, per, Lr)
                        else: s["unfilled_res"] += per * Lr; s["cmiss"] += 1
                    s["cover"][a] += per
                low = min(low, cash)
            continue
        if j < 0: continue
        if not s["opened"][i]: s["opened"][i] = True
        gap = k * s["cur"][i] - s["cover"][i]
        if gap < g.F: continue
        b = "win" if g.s >= 0.5 else "lose"
        if rn1_prices: price, fee, rate = g.u, 0.0, 1.0
        elif fo_rule == "take": price, fee, rate = (g.p + CAL[b]["premium"]) * (1 + FEE), (g.p + CAL[b]["premium"]) * FEE, 1.0
        else: price, fee, rate = g.p, 0.0, CAL[b]["fill"]
        sh = min(gap, max(0.0, cash) / price)
        if sh < g.F: continue
        chunks = max(1, math.ceil(sh * price / CAP - 1e-9)); per = sh / chunks
        for _ in range(chunks):
            cash -= per * price; s["cover"][i] += per
            if rng.random() < rate: fill(i, per, price, fee)
            else: s["unfilled_res"] += per * price; s["fmiss"] += 1
        low = min(low, cash)
    return rows, cash, low

def summ(rows, cash, low):
    n = len(rows); g = sorted(abs(r["gap"]) for r in rows); w = sum(x <= 10 for x in g); lo, hi = R.wilson(w, n)
    C = sum(r["cost"] for r in rows); P = sum(r["pnl"] for r in rows); F = sum(r["fee"] for r in rows)
    return dict(n=n, w10=100 * w / n, lo=lo, hi=hi, med=st.median(g), kpi=100 * w / E, rn1_ret=100 * sum(r["rn1_pnl"] for r in rows) / sum(r["rn1_cost"] for r in rows),
                our_ret=100 * P / C, pnl=P, pnl_before_fees=P + F, cost=C, end_cash=cash, low_cash=low)

def mc(k, cash0, cu, fo, seeds=5, **kw):
    acc = [summ(*simulate(k, cash0, cu, fo, seed=sd, **kw)) for sd in range(1, seeds + 1)]
    return {key: (st.mean(a[key] for a in acc), min(a[key] for a in acc), max(a[key] for a in acc)) for key in acc[0]}

if __name__ == "__main__":
    print(f"# replay4 {WEEK}: eligible {E}; follow-fill calibration on RN1's sampled fills (30 s latency, to close): " +
          "; ".join(f"{b} legs n {v['n']} fill {100*v['fill']:.1f}% take premium {100*v['premium']:+.1f}c" for b, v in sorted(CAL.items())))
    print("# 5 seeds, mean [min, max]; hold-off 0; cash shrinks with losses; $10 per-order chunks")
    print("| cash $ | k | catch-up | follow | entered | within 10% | median abs gap | RN1 return | our return after fees | P&L $ after fees | P&L $ before fees | goal KPI of eligible | cash at end $ |")
    print("|" + "---|" * 13)
    out = {}
    rows_def = [(980, 0.006, "TV", "rest", "min(VWAP, ask) (default)", "rest at RN1's fill price (calibrated)"),
                (980, 0.006, "TV", "take", "min(VWAP, ask)", "take at the ask"),
                (980, 0.006, "PV", "rest", "post-only at min(VWAP, bid)", "rest (calibrated)"),
                (980, 0.006, "TM", "take", "take at the ask", "take at the ask"),
                (3000, 0.015, "TV", "rest", "min(VWAP, ask)", "rest (calibrated)"),
                (3000, 0.015, "TV", "take", "min(VWAP, ask)", "take at the ask")]
    for cash, k, cu, fo, lc, lf in rows_def:
        r = mc(k, cash, cu, fo); out[f"{cash}|{k}|{cu}|{fo}"] = r
        f = lambda key, d=1, pre="": f"{pre}{r[key][0]:,.{d}f} [{r[key][1]:,.{d}f}, {r[key][2]:,.{d}f}]"
        print(f"| {cash:,} | {k} | {lc} | {lf} | {r['n'][0]:.0f} | {f('w10')}% | {f('med', 2)}% | {r['rn1_ret'][0]:+.2f}% | {f('our_ret', 2)}% | {f('pnl', 0)} | {f('pnl_before_fees', 0)} | {f('kpi', 1)}% | {f('end_cash', 0)} |")
    for cash, k in ((980, 0.006), (3000, 0.015)):
        s = summ(*simulate(k, cash, "TV", "rest", rn1_prices=True)); out[f"{cash}|{k}|RN1"] = s
        print(f"| {cash:,} | {k} | upper bound: everything at RN1's prices | | {s['n']} | {s['w10']:.1f}% | {s['med']:.2f}% | {s['rn1_ret']:+.2f}% | {s['our_ret']:+.2f}% | {s['pnl']:+,.0f} | {s['pnl_before_fees']:+,.0f} | {s['kpi']:.1f}% | {s['end_cash']:,.0f} |")
    json.dump(dict(cal=CAL, rows=out), open(os.path.join(HERE, f"out/replay4-{WEEK}.json"), "w"), indent=1, default=str)
