#!/usr/bin/env python3
"""story.5035 7-day replay. Standard library only. Run: python3 replay.py > out/replay.txt
Model (all assumptions are printed in the header of the output):
  - markets = RN1 events finished in the 7 days to NOW-1h, legs rebuilt from Data API v2 positions with the
    market-delta-definitions cost/P&L rules (reproduces prod: flagship 17.96% within10, median 33.9%).
  - our copy buys at RN1's own leg price (zero lag, fee parity) unless a delta is applied.
  - RN1 buys of one leg arrive as N slices at the weighted quantiles of 'hours since the leg's first entry'
    measured on the sampled public /v2/trades fills.
  - a leg buys when its gap >= floor shares F = max(5, 1/price); it buys the whole gap (planner behaviour).
"""
import sys, json, math, bisect, collections, statistics as st, random
sys.path.insert(0, ".")
from lib import *

N = 50
K_GRID = [0.0005, 0.00077, 0.001, 0.0015, 0.002, 0.003, 0.004, 0.006, 0.008, 0.01, 0.015, 0.02]
W_NOW = 332002.2248 + 896228.387831   # /v2/value + pUSD balanceOf, read 2026-12-09 ~21:00Z

rn1 = build_markets("rn1")
elig = {k: m for k, m in rn1.items() if WIN_START <= m["finished_at"] <= WIN_END}

# --- wealth path W(t) from the daily cumulative economic_pnl series --------------------------------------
pts = json.load(open(D + "rn1-user-pnl.json"))["data"]["points"]
PT = [p["timestamp"] for p in pts]; PP = [p["economic_pnl"] for p in pts]
def pnl_at(t):
    i = bisect.bisect_right(PT, t)
    if i == 0: return PP[0]
    if i >= len(PT): return PP[-1]
    a, b = i - 1, i
    return PP[a] + (PP[b] - PP[a]) * (t - PT[a]) / (PT[b] - PT[a])
def W_day(t): return W_NOW - (PP[-1] - pnl_at(t))

# --- accumulation profile from sampled fills -------------------------------------------------------------
tr = json.load(open(D + "rn1-trades.json"))
by = collections.defaultdict(list)
for t in tr: by[t["event_slug"] or t["condition_id"]].append(t)
samp = []
for k, m in elig.items():
    if k not in by: continue
    first = {l["token"]: l["first"] for l in m["legs"]}
    for t in by[k]:
        if t["token_id"] in first:
            samp.append((max(0, t["timestamp"] - first[t["token_id"]]) / 3600.0, t["size"]))
samp.sort(); tot = sum(w for _, w in samp)
H = []; c = 0; qi = 0
for h, w in samp:
    c += w
    while qi < N and c / tot >= (qi + 0.5) / N:
        H.append(h); qi += 1
while len(H) < N: H.append(samp[-1][0])

def floor_sh(p): return max(5.0, 1.0 / p)

# --- prepare legs ------------------------------------------------------------------------------------------
class Leg: pass
def prep(m):
    t0 = min(l["first"] for l in m["legs"]); fin = m["finished_at"]
    legs = []
    for l in m["legs"]:
        g = Leg()
        g.S = l["size"]; g.p = min(max(l["avg"], 0.001), 0.999); g.u = l["cost"] / l["size"]; g.s = l["settle"]
        g.F = floor_sh(g.p); g.first = l["first"]
        g.times = [min(g.first + h * 3600, fin - 1) for h in H]
        legs.append(g)
    return t0, fin, legs

M = {}
for key, m in elig.items():
    t0, fin, legs = prep(m); M[key] = (m, t0, fin, legs)

def k_of(sleeve, t, pm, t0, fin, mtm):
    w = W_day(t)
    if mtm: w += pm * min(1.0, max(0.0, (t - t0) / max(1, fin - t0)))
    return sleeve / w

def leg_final(g, kfun, fixed_k):
    """walk the N slices; return (held, [(time, shares_bought)])"""
    held = 0.0; allowed = 0.0; buys = []
    for j in range(N):
        t = g.times[j]; Sj = g.S * (j + 1) / N
        if fixed_k is not None:
            desired = fixed_k * Sj
        else:
            kj = kfun(t)
            allowed += kj * g.S / N
            allowed = min(allowed, max(held, kj * Sj))
            desired = allowed
        gap = desired - held
        if gap >= g.F:
            held += gap; buys.append((t, gap))
    return held, buys

def gate_entry(legs, kk, T_min, gm=1.0):
    """first time every opened leg clears the floor and no leg opened in the last T_min minutes. kk(t)->ratio"""
    ev = []
    for i, g in enumerate(legs):
        for j in range(N): ev.append((g.times[j], i, j))
        if T_min > 0: ev.append((g.first + T_min * 60, -1, -1))
    ev.sort()
    opened = [False] * len(legs); passed = [False] * len(legs); nopen = npass = 0; last_open = -1e18
    for t, i, j in ev:
        if i >= 0:
            g = legs[i]
            if not opened[i]:
                opened[i] = True; nopen += 1; last_open = max(last_open, t if t >= g.first else g.first)
            if not passed[i] and kk(t) * g.S * (j + 1) / N >= gm * g.F:
                passed[i] = True; npass += 1
        if nopen > 0 and nopen == npass and t - last_open >= T_min * 60:
            return t
    return None

def evaluate(mode, sleeve, delta=0.0, miss_q=0.0, rng=None, T_min=0, B=None, gm=1.0, dust=None):
    rows = []; cap_events = []
    for key, (m, t0, fin, legs) in M.items():
        pm = m["pnl"]
        W0 = W_day(t0)
        kfix = sleeve / W0
        if mode == "budget":
            kfix = B / m["cost"]
            if any(kfix * g.S < g.F for g in legs): continue
        kfun_G = lambda t, pm=pm, t0=t0, fin=fin: k_of(sleeve, t, pm, t0, fin, True)
        kfun_Gd = lambda t, pm=pm, t0=t0, fin=fin: k_of(sleeve, t, pm, t0, fin, False)
        if mode in ("G_nogate", "G_gate", "G_gate_day"):
            kf = kfun_G if mode != "G_gate_day" else kfun_Gd; fk = None
        else:
            kf = lambda t, kfix=kfix: kfix; fk = kfix
        # entry
        if mode in ("G_nogate",):
            tent = t0
        elif mode == "hind":
            if any(kfix * g.S < g.F for g in legs): continue
            tent = t0
        elif mode == "budget": tent = t0
        else:
            tent = gate_entry(legs, kf, T_min, gm)
            if tent is None: continue
        cost = pnl = 0.0; held_legs = 0; zero_legs = 0; cap = []; miss_cost = 0.0; ml = m['legs']
        for gi, g in enumerate(legs):
            if miss_q and rng.random() < miss_q:
                zero_legs += 1; miss_cost += ml[gi]["cost"]; continue
            held, buys = leg_final(g, kf, fk)
            if held <= 0 and dust == "up":
                held = g.F; buys = [(g.times[-1], g.F)]
            if held <= 0: zero_legs += 1; miss_cost += ml[gi]["cost"]; continue
            held_legs += 1
            c_unit = g.u + delta
            cost += held * c_unit; pnl += held * (g.s - c_unit)
            for t, sh in buys: cap.append((max(t, tent), sh * c_unit))
        if held_legs == 0: continue
        ret = 100 * pnl / cost
        gap = m["ret"] - ret
        rows.append(dict(key=key, gap=gap, partial=zero_legs > 0, legs=len(legs), cost=cost, rn1cost=m["cost"], miss_share=miss_cost / m["cost"], entry_delay_min=(tent - t0) / 60.0))
        for t, c in cap: cap_events.append((t, c))
        cap_events.append((fin, -cost))
    cap_events.sort(); cur = peak = 0.0
    for t, c in cap_events:
        cur += c; peak = max(peak, cur)
    return rows, peak

def summarize(rows, peak, E):
    n = len(rows)
    if n == 0: return dict(n=0, E=E, follow=0, w10=None, w10_all=0, med=None, partial=0, peak=peak, p90=None)
    g = sorted(abs(r["gap"]) for r in rows)
    w = sum(x <= 10 for x in g)
    return dict(n=n, E=E, follow=100 * n / E, w10=100 * w / n, w10_all=100 * w / E, med=st.median(g),
                p90=g[int(0.9 * (n - 1))], partial=sum(r["partial"] for r in rows), peak=peak)

if __name__ == "__main__":
    E = len(M)
    print(f"# replay NOW={NOW} eligible={E} W_now={W_NOW:,.0f} N={N} H(h) p10/p50/p90={H[5]:.2f}/{H[25]:.2f}/{H[45]:.2f}")
    print(f"# W(t) over week: min {min(W_day(WIN_START+i*3600) for i in range(168)):,.0f} max {max(W_day(WIN_START+i*3600) for i in range(168)):,.0f}")
    modes = [("G_nogate", "global k(t), no gate (today scale; gross legs, no opposite block)"),
             ("G_gate", "global k(t)+MTM drift, causal gate T=0"),
             ("G_gate_day", "global k(t) daily W only, causal gate T=0"),
             ("P_gate", "per-market k pinned at first sight, causal gate T=0"),
             ("hind", "per-market k pinned, hindsight gate (upper bound)")]
    res = {}
    for mode, label in modes:
        print(f"\n## {label}")
        print("k        sleeve$  entered/elig follow%  within10(entered)  w10 of all  median|gap|  p90|gap|  partial  peak$  peak/sleeve")
        for k in K_GRID:
            sleeve = k * W_NOW
            rows, peak = evaluate(mode if mode != "P_gate" else "P_gate", sleeve)
            s = summarize(rows, peak, E)
            res[(mode, k)] = s
            if s["n"]:
                print(f"{k:<8} {sleeve:8.0f}  {s['n']:5d}/{E}  {s['follow']:6.1f}  {s['w10']:8.1f}  {s['w10_all']:8.2f}  {s['med']:8.2f}  {s['p90']:8.1f}  {s['partial']:5d}  {s['peak']:8.0f}  {s['peak']/sleeve:5.2f}")
            else:
                print(f"{k:<8} {sleeve:8.0f}  0/{E}")
        sys.stdout.flush()
    json.dump({f"{a}|{b}": v for (a, b), v in res.items()}, open("out/replay.json", "w"), indent=1)
