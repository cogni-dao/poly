#!/usr/bin/env python3
"""story.5035 replay 2 (design review 2). Standard library only.
Run from this folder: python3 -I replay2.py [week1|week2] > out/replay2-<week>.txt

Changes against replay.py (review findings 1 and 3):
  - k is a configured ratio, the same for every market; it is never sleeve / NAV and never prorated.
  - One global event loop over all markets shares one wallet: wallet cash is the only capital cap.
  - Causal entry cash rule: a market enters only when k x (RN1 shares held at entry) x RN1 unit cost fits the
    free cash at that moment (and the grant's rolling 24 h dollar cap when one is set). A market that does not
    fit is re-checked on its next event. After entry, a buy that does not fit buys what fits (>= floor) and the
    rest of the gap waits; a leg still short at the close is a named miss `cash_headroom`.
  - One-sided fills (finding 3): at entry the catch-up order of each leg rests when its ask is above RN1's VWAP
    (limit = min(VWAP, ask), price-cohort.ts:37). In a two-sided condition the two prices move opposite, so
    usually exactly one leg rests. Two models:
      measured: every public trade of each candidate condition (/v2/trades?condition=, all traders) decides
        whether the catch-up fills now (ask <= VWAP), later (a later print crosses the resting limit) or never;
      correlated Monte Carlo: calibrated on RN1's own sampled prints (calibrate()), with a sensitivity grid.
    A catch-up order that never fills keeps its shares reserved (one active BUY per cohort at a fixed limit;
    maker-only-placement has no refresh); later follow buys still fill at RN1's price.
  - Capital is released at the market's finish at cost (P&L-neutral cash). Fills at RN1 unit cost (zero lag).
"""
import sys, os, json, math, bisect, collections, random, statistics as st
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.chdir(os.path.dirname(os.path.abspath(__file__)))
import lib
from lib import leg_cost_pnl, market_key

N = 50
NOW0 = lib.NOW                     # first fetch, 2026-12-09 ~21:00Z
SPREAD = 0.01                      # ask = mid + SPREAD / 2 (one tick)
PER_ORDER_CAP = 10.0               # flagship grant per_order_usdc_cap, read 2026-12-09 21:43Z
WEEK = sys.argv[1] if len(sys.argv) > 1 else "week1"

_RAW = {}
def _raw(name):
    if name not in _RAW: _RAW[name] = json.load(open(name))
    return _RAW[name]

def load_week(week):
    if week == "week1":
        ws, we, leg_min = NOW0 - 7 * 86400, NOW0 - 3600, NOW0 - 9 * 86400
        closed = _raw("data/rn1-CLOSED.json")
    else:   # out of sample: markets finished 7-14 days before the first fetch
        ws, we, leg_min = NOW0 - 14 * 86400, NOW0 - 7 * 86400, NOW0 - 16 * 86400
        closed = _raw("data2/rn1-CLOSED.json")
    red = _raw("data/rn1-REDEEMABLE.json")
    opens = [r for r in _raw("data/rn1-OPEN.json") if r["status"] == "OPEN"]
    legs = [r for r in closed + red if r["last_event_at"] >= leg_min]
    seen = set(); uniq = []
    for r in legs:
        kk = (r["token_id"], r["status"])
        if kk in seen: continue
        seen.add(kk); uniq.append(r)
    open_keys = {market_key(r) for r in opens}
    mk = collections.defaultdict(list)
    for r in uniq: mk[market_key(r)].append(r)
    out = {}
    for key, rows in mk.items():
        if key in open_keys: continue
        L = []; bad = False; tc = tp = 0.0
        for r in rows:
            c = leg_cost_pnl(r)
            if c is None: bad = True; break
            cost, pnl, settle = c
            L.append(dict(token=r["token_id"], cond=r["condition_id"], size=r["total_size"], avg=r["avg_price"], cost=cost,
                          pnl=pnl, settle=settle, last=r["last_event_at"], first=r["first_entry_at"]))
            tc += cost; tp += pnl
        if bad or tc <= 0: continue
        fin = max(l["last"] for l in L)
        if ws <= fin <= we:
            out[key] = dict(key=key, legs=L, cost=tc, pnl=tp, ret=100 * tp / tc, finished_at=fin)
    return out

# accumulation profile H (hours since a leg's first entry) from sampled fills, as replay.py
tr = json.load(open("data/rn1-trades.json"))
def profile(markets):
    by = collections.defaultdict(list)
    for t in tr: by[t["event_slug"] or t["condition_id"]].append(t)
    samp = []
    for k, m in markets.items():
        first = {l["token"]: l["first"] for l in m["legs"]}
        for t in by.get(k, []):
            if t["token_id"] in first: samp.append((max(0, t["timestamp"] - first[t["token_id"]]) / 3600.0, t["size"]))
    samp.sort(); tot = sum(w for _, w in samp); H = []; c = 0; qi = 0
    for h, w in samp:
        c += w
        while qi < N and c / tot >= (qi + 0.5) / N: H.append(h); qi += 1
    while len(H) < N: H.append(samp[-1][0])
    return H

week1 = load_week("week1")
H = profile(week1)            # the profile is always measured on week 1 (no lookahead into week 2 parameters)
MK = week1 if WEEK == "week1" else load_week(WEEK)

def floor_sh(p): return max(5.0, 1.0 / p)

class Leg: pass
def prep(m):
    legs = []
    for l in m["legs"]:
        g = Leg(); g.S = l["size"]; g.p = min(max(l["avg"], 0.001), 0.999); g.u = l["cost"] / l["size"]
        g.s = l["settle"]; g.F = floor_sh(g.p); g.first = l["first"]; g.cond = l["cond"]; g.token = l["token"]
        g.times = [min(g.first + h * 3600, m["finished_at"] - 1) for h in H]
        legs.append(g)
    return legs
PM = {k: (m, prep(m)) for k, m in MK.items()}

# ---- fill-model calibration on sampled prints (week 1, entered markets at k 0.006) ----------------------------
bytok = collections.defaultdict(list)
for t in tr: bytok[t["token_id"]].append((t["timestamp"], t["price"]))
for v in bytok.values(): v.sort()
def _last(tok, t):
    ts = bytok.get(tok)
    if not ts: return None
    i = bisect.bisect_right([x[0] for x in ts], t) - 1
    return ts[i] if i >= 0 else None
def mid_at(tok, comp, t):
    a = _last(tok, t); b = _last(comp, t) if comp else None
    c = [x for x in ((a[0], a[1]) if a else None, (b[0], 1 - b[1]) if b else None) if x]
    return max(c)[1] if c else None
def later_fill(tok, comp, t, fin, V):
    if any(t < ts <= fin and p <= V + 1e-9 for ts, p in bytok.get(tok, [])): return True
    return bool(comp) and any(t < ts <= fin and p >= 1 - V - 1e-9 for ts, p in bytok.get(comp, []))

def gate_time(legs, k, T_min=60, gm=2.0):
    ev = []
    for i, g in enumerate(legs):
        for j in range(N): ev.append((g.times[j], i, j))
        ev.append((g.first + T_min * 60, -1, -1))
    ev.sort(); opened = [False] * len(legs); passed = [False] * len(legs); no = np_ = 0; last_open = -1e18
    for t, i, j in ev:
        if i >= 0:
            g = legs[i]
            if not opened[i]: opened[i] = True; no += 1; last_open = max(last_open, g.first)
            if not passed[i] and k * g.S * (j + 1) / N >= gm * g.F: passed[i] = True; np_ += 1
        if no > 0 and no == np_ and t - last_open >= T_min * 60: return t
    return None

def calibrate(k=0.006):
    legs_n = rest_n = rest_fill = 0; diffs = []; cond_n = both_now = both_rest = one_rest = winner_rest = both_end = 0
    for key, (m, legs) in PM.items():
        tent = gate_time(legs, k)
        if tent is None: continue
        bc = collections.defaultdict(list)
        for g in legs: bc[g.cond].append(g)
        for cond, gs in bc.items():
            fl = []
            for g in gs:
                comp = next((x.token for x in gs if x.token != g.token), None)
                mid = mid_at(g.token, comp, tent)
                if mid is None: fl.append(None); continue
                legs_n += 1; diffs.append(mid - g.p)
                rests = mid + SPREAD / 2 > g.p + 1e-9
                filled = (not rests) or later_fill(g.token, comp, tent, m["finished_at"], g.p)
                if rests: rest_n += 1; rest_fill += filled
                fl.append((rests, filled, g.s))
            if len(gs) == 2 and None not in fl:
                cond_n += 1; nr = fl[0][0] + fl[1][0]
                both_now += nr == 0; both_rest += nr == 2; one_rest += nr == 1
                both_end += fl[0][1] and fl[1][1]
                if nr == 1: winner_rest += next(f[2] for f in fl if f[0]) > 0.5
    a = sorted(abs(x) for x in diffs)
    return dict(legs=legs_n, abs_p50_c=100 * a[len(a) // 2], abs_p90_c=100 * a[int(.9 * (len(a) - 1))], signed_mean_c=100 * st.mean(diffs),
                above_share=sum(x > 0.005 for x in diffs) / legs_n, rest_share=rest_n / legs_n, r=rest_fill / max(1, rest_n), rest_n=rest_n,
                conds=cond_n, p_both_now=both_now / cond_n, p_both_rest=both_rest / cond_n, p_one_rest=one_rest / cond_n,
                w=winner_rest / max(1, one_rest), both_end=both_end / cond_n)

_CT = {}
def cond_trades():
    path = "data/cond-trades.json" if WEEK == "week1" else "data2/cond-trades.json"
    if path not in _CT:
        raw = json.load(open(path)) if os.path.exists(path) else {}
        ct = {}
        for c, v in raw.items():
            bt = collections.defaultdict(list)
            for tok, ts, px, *_ in v["trades"]: bt[tok].append((ts, px))
            for x in bt.values(): x.sort()
            ct[c] = dict(complete=v["complete"], bt=bt)
        _CT[path] = ct
    return _CT[path]

def measured_fill(g, tent, fin, mode):
    """Catch-up order of leg g placed at entry tent with limit from RN1's VWAP g.p.
    mode 'current': limit = min(VWAP, ask) (price-cohort.ts:37), marketable when ask <= VWAP.
    mode 'maker': post-only at min(VWAP, ask - tick) (maker-only-placement), never marketable.
    A resting bid at L fills at the first later print on the token at <= L, or on the complement at >= 1 - L.
    Returns 'fill_now' | 'fill_later' | 'never' | 'unknown' (no trade history)."""
    ct = cond_trades().get(g.cond)
    if not ct or not ct["bt"].get(g.token) and len(ct["bt"]) == 0: return "unknown"
    bt = ct["bt"]; own = bt.get(g.token, []); comp = next((v for t, v in bt.items() if t != g.token), [])
    def last(xs):
        i = bisect.bisect_right([x[0] for x in xs], tent) - 1
        return xs[i] if i >= 0 else None
    a, b = last(own), last(comp)
    cands = [x for x in ((a[0], a[1]) if a else None, (b[0], 1 - b[1]) if b else None) if x]
    V = g.p
    if cands:
        mid = max(cands)[1]; ask = mid + SPREAD / 2
        if mode == "current" and ask <= V + 1e-9: return "fill_now"
        if mode.startswith("cross:") and ask <= V + float(mode[6:]) + 1e-9:
            measured_fill.extra = max(0.0, ask - V); return "fill_now"
        L = min(V, ask - 0.01) if mode == "maker" else V
    else:
        L = V
    if any(tent < ts <= fin and px <= L + 1e-9 for ts, px in own): return "fill_later"
    if any(tent < ts <= fin and px >= 1 - L - 1e-9 for ts, px in comp): return "fill_later"
    return "never"

def draw_fill(legs_at_entry, fm, rng):
    """returns set of leg indexes that never fill (dead). fm=None: every order fills."""
    dead = set()
    if fm is None: return dead
    bc = collections.defaultdict(list)
    for i, g in legs_at_entry: bc[g.cond].append((i, g))
    for cond, gs in bc.items():
        if len(gs) == 2:
            x = rng.random()
            if x < fm["p_both_now"]: resting = []
            elif x < fm["p_both_now"] + fm["p_both_rest"]: resting = gs
            else:
                win = [ig for ig in gs if ig[1].s > 0.5]; lose = [ig for ig in gs if ig[1].s <= 0.5]
                if win and lose: resting = [win[0]] if rng.random() < fm["w"] else [lose[0]]
                else: resting = [gs[rng.randrange(2)]]
        else:
            resting = [ig for ig in gs if rng.random() < fm["rest_share"]]
        for i, g in resting:
            if rng.random() >= fm["r"]: dead.add(i)
    return dead

_EV = {}
def events(k, T_min, gm):
    """Only markets whose gate ever passes at k (gate_time is exact: a market that never passes never enters)."""
    ck = (k, T_min, gm)
    if ck not in _EV:
        ev = []
        for key, (m, legs) in PM.items():
            if gate_time(legs, k, T_min, gm) is None: continue
            for i, g in enumerate(legs):
                for j in range(N): ev.append((g.times[j], 0, key, i, j))
                ev.append((g.first + T_min * 60, 0, key, i, -1))
            ev.append((m["finished_at"], 1, key, -1, -1))
        ev.sort(key=lambda e: (e[0], e[1]))
        _EV[ck] = ev
    return _EV[ck]

TAKER_FEE = 0.015   # flagship taker fee share of cost (poly-edge-canon: 1.48%)

def simulate(k, cash_cap=math.inf, daily_cap=math.inf, fm=None, seed=0, T_min=60, gm=2.0, delta=0.0, cure_tau=None):
    """cure_tau: follow-up 'pair completion' scenario. A dead leg whose opposite leg filled is bought at market:
    unit price rises by the pair deficit 1 + SPREAD - (VWAP_A + VWAP_B) (when positive) plus the taker fee,
    only when that deficit is at most cure_tau. Single-leg resting orders get no cure."""
    rng = random.Random(seed)
    ev = events(k, T_min, gm)
    S = {}; in_use = 0.0; spend = collections.deque(); spent24 = 0.0; peak = 0.0; peak24 = 0.0
    orders_by_hour = collections.Counter(); entry_orders = []; rows = []; cash_waits = 0
    for t, kind, key, i, j in ev:
        m, legs = PM[key]
        s = S.get(key)
        if s is None:
            s = S[key] = dict(opened=[False] * len(legs), passed=[False] * len(legs), cur=[0.0] * len(legs), last_open=-1e18,
                              entered=None, held=[0.0] * len(legs), cost=[0.0] * len(legs), dead=set(), at_entry=set(), short=set(), waited=False,
                              extra=[0.0] * len(legs), cured=0, resting=[0.0] * len(legs))
        while spend and spend[0][0] <= t - 86400: spent24 -= spend.popleft()[1]
        def headroom(): return max(0.0, min(cash_cap - in_use, daily_cap - spent24))
        def buy(ii, sh, tt):
            nonlocal in_use, spent24, peak, peak24
            c = sh * (legs[ii].u + delta + s["extra"][ii]); s["held"][ii] += sh; s["cost"][ii] += c; in_use += c
            spend.append((tt, c)); spent24 += c; peak = max(peak, in_use); peak24 = max(peak24, spent24)
            n = max(1, math.ceil(c / PER_ORDER_CAP - 1e-9)); orders_by_hour[int(tt // 3600)] += n
            return n
        if kind == 1:
            if s["entered"] is not None:
                in_use -= sum(s["cost"])
                held = s["held"]; cost = sum(s["cost"])
                if cost > 0:
                    pnl = sum(held[a] * legs[a].s for a in range(len(legs))) - cost
                    late_miss = [a for a in range(len(legs)) if a not in s["at_entry"] and held[a] <= 0]
                    cash_miss = [a for a in range(len(legs)) if a in s["short"] and held[a] < k * legs[a].S - legs[a].F]
                    bc = collections.defaultdict(list)
                    for a in s["at_entry"]: bc[legs[a].cond].append(a)
                    two = [v for v in bc.values() if len(v) == 2]
                    rows.append(dict(key=key, gap=m["ret"] - 100 * pnl / cost, cost=cost, legs=len(legs),
                                     late=bool(late_miss), dead=bool(s["dead"]), cash=bool(cash_miss),
                                     entry_legs=len(s["at_entry"]), dead_n=len(s["dead"]),
                                     two=len(two), two_both=sum(v[0] not in s["dead"] and v[1] not in s["dead"] for v in two)))
            continue
        g = legs[i]
        if j >= 0: s["cur"][i] = g.S * (j + 1) / N
        if s["entered"] is None:
            if j >= 0:
                if not s["opened"][i]: s["opened"][i] = True; s["last_open"] = max(s["last_open"], g.first)
                if not s["passed"][i] and k * s["cur"][i] >= gm * g.F: s["passed"][i] = True
            op = [a for a in range(len(legs)) if s["opened"][a]]
            if not op or not all(s["passed"][a] for a in op) or t - s["last_open"] < T_min * 60: continue
            need = sum(k * s["cur"][a] * (legs[a].u + delta) for a in op)
            if need > headroom() + 1e-9:
                s["waited"] = True; cash_waits += 1; continue
            s["entered"] = t; s["at_entry"] = set(op)
            if isinstance(fm, str):
                dd = set()
                for a in op:
                    measured_fill.extra = 0.0
                    if measured_fill(legs[a], t, m["finished_at"], fm) == "never": dd.add(a)
                    s["extra"][a] = measured_fill.extra
                s["dead"] = dd
            else:
                s["dead"] = draw_fill([(a, legs[a]) for a in op], fm, rng)
            if cure_tau is not None and s["dead"]:
                for a in list(s["dead"]):
                    opp = [b for b in op if b != a and legs[b].cond == legs[a].cond and b not in s["dead"]]
                    if not opp: continue
                    deficit = 1 + SPREAD - (legs[a].p + legs[opp[0]].p)
                    if deficit <= cure_tau:
                        s["dead"].discard(a); s["cured"] += 1; s["resting"][a] = 0.0
                        s["extra"][a] = max(0.0, deficit) + TAKER_FEE * (legs[a].u + max(0.0, deficit))
            n = 0
            for a in op:
                if a in s["dead"]: s["resting"][a] = k * s["cur"][a]; continue
                n += buy(a, k * s["cur"][a], t)
            entry_orders.append((len(op), n))
            continue
        if j < 0: continue
        if not s["opened"][i]: s["opened"][i] = True
        gap = k * s["cur"][i] - s["held"][i] - s["resting"][i]
        if gap < g.F: continue
        hr = headroom(); c = gap * (g.u + delta)
        if c <= hr + 1e-9: buy(i, gap, t)
        else:
            s["short"].add(i); sh = hr / (g.u + delta)
            if sh >= g.F: buy(i, sh, t)
    return rows, dict(peak=peak, peak24=peak24, cash_waits=cash_waits,
                      orders_hour_p90=sorted(orders_by_hour.values())[int(.9 * (len(orders_by_hour) - 1))] if orders_by_hour else 0,
                      orders_hour_max=max(orders_by_hour.values()) if orders_by_hour else 0, entry_orders=entry_orders)

def summarize(rows, info, E):
    n = len(rows)
    if not n: return dict(n=0, E=E)
    g = sorted(abs(r["gap"]) for r in rows); w = sum(x <= 10 for x in g)
    two = sum(r["two"] for r in rows); twob = sum(r["two_both"] for r in rows)
    lo, hi = wilson(w, n)
    return dict(n=n, E=E, follow=100 * n / E, w10=100 * w / n, w10_lo=lo, w10_hi=hi, kpi=100 * w / E, med=st.median(g),
                late=sum(r["late"] for r in rows), dead=sum(r["dead"] for r in rows), cash=sum(r["cash"] for r in rows),
                two=two, both=100 * twob / two if two else None, peak=info["peak"], peak24=info["peak24"],
                waits=info["cash_waits"], oh90=info["orders_hour_p90"], ohmax=info["orders_hour_max"],
                entry_legs=sum(r["entry_legs"] for r in rows), dead_n=sum(r["dead_n"] for r in rows),
                late_w10=100 * sum(abs(r["gap"]) <= 10 for r in rows if r["late"]) / max(1, sum(r["late"] for r in rows)))

def wilson(x, n, z=1.96):
    p = x / n; d = 1 + z * z / n; c = p + z * z / (2 * n); h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return 100 * (c - h) / d, 100 * (c + h) / d

def mc(k, cash_cap, fm, runs=200, **kw):  # noqa
    acc = []
    for sd in range(runs):
        rows, info = simulate(k, cash_cap, fm=fm, seed=sd, **kw); acc.append(summarize(rows, info, len(PM)))
    keys = ("n", "w10", "med", "both", "peak", "kpi")
    return {kk: (st.mean(a[kk] for a in acc), sorted(a[kk] for a in acc)[int(.1 * (runs - 1))], sorted(a[kk] for a in acc)[int(.9 * (runs - 1))]) for kk in keys}

if __name__ == "__main__":
    E = len(PM); T, GM = 15, 2.0          # chosen gate: every leg >= 2x floor at k, no new leg for 15 min
    cal = calibrate() if WEEK == "week1" else json.load(open("out/replay2-calibration.json"))
    if WEEK == "week1": json.dump(cal, open("out/replay2-calibration.json", "w"), indent=1)
    print(f"# replay2 {WEEK}: eligible RN1 markets {E}; N={N}; H p10/p50/p90 = {H[5]:.2f}/{H[25]:.2f}/{H[45]:.2f} h; per-order cap ${PER_ORDER_CAP:.0f}")
    print("# calibration (RN1 sampled prints, week 1): " + json.dumps({a: round(b, 3) for a, b in cal.items()}))
    FM = dict(p_both_now=cal["p_both_now"], p_both_rest=cal["p_both_rest"], w=cal["w"], r=cal["r"], rest_share=cal["rest_share"])
    res = {}
    def line(label, k, cap, daily=math.inf, fm=None, T_min=T, gm=GM, cure=None):
        rows, info = simulate(k, cap, daily, fm=fm, T_min=T_min, gm=gm, cure_tau=cure); s = summarize(rows, info, E)
        capt = "none" if cap == math.inf else f"{cap:,.0f}"; dt = "none" if daily == math.inf else f"{daily:,.0f}"
        both = f"{s['both']:.1f}% of {s['two']}" if s.get("both") is not None else "-"
        print(f"| {label} | {T_min} | {k} | {capt} | {dt} | {s['n']}/{E} ({s['follow']:.1f}%) | {s['w10']:.1f}% ({s['w10_lo']:.1f}-{s['w10_hi']:.1f}) | {s['med']:.2f}% | {s['late']} | {s['cash']} | {s['dead']} ({s['dead_n']} of {s['entry_legs']} legs) | {s['peak']:,.0f} | {s['peak24']:,.0f} | {both} |")
        res[f"{label}|{T_min}|{k}|{capt}|{dt}"] = s
        return s
    print("| shape and fills | hold-off min | k | cash cap $ | 24 h cap $ | entered / eligible | within 10% of entered (Wilson 95%) | median abs gap | late-leg miss mkts | cash-short mkts | one-sided mkts (catch-up legs never filled) | peak capital $ | peak 24 h spend $ | both legs filled (two-sided conds at entry) |")
    print("|" + "---|" * 14)
    line("every order fills, no cash cap", 0.006, math.inf)
    line("every order fills, entry cash rule", 0.006, 980)
    line("every order fills, entry cash rule", 0.006, 1500)
    line("every order fills, entry cash rule", 0.004, 980)
    line("every order fills, entry cash rule", 0.01, 980)
    line("every order fills, entry cash rule + today's grant 24 h cap", 0.006, 980, 200)
    line("measured fills, min(VWAP, ask) (today's code)", 0.006, 980, fm="current")
    line("measured fills, min(VWAP, ask) (today's code)", 0.006, 1500, fm="current")
    line("measured fills, post-only min(VWAP, ask - tick)", 0.006, 980, fm="maker")
    line("measured fills + pair completion (deficit <= 5c, taker; follow-up)", 0.006, 980, fm="current", cure=0.05)
    line("measured fills + pair completion (deficit <= 5c, taker; follow-up)", 0.006, 1500, fm="current", cure=0.05)
    line("every order fills, entry cash rule", 0.015, 3000)
    line("measured fills, min(VWAP, ask) (today's code)", 0.015, 3000, fm="current")
    line("measured fills + pair completion (deficit <= 5c, taker; follow-up)", 0.015, 3000, fm="current", cure=0.05)
    line("replay-1 gate, every order fills", 0.006, 980, T_min=60)
    line("replay-1 gate, measured fills, min(VWAP, ask)", 0.006, 980, fm="current", T_min=60)
    print()
    rows, info = simulate(0.006, 980, T_min=T, gm=GM); s = summarize(rows, info, E)
    eo = info["entry_orders"]
    print(f"# k 0.006 cash $980 hold-off {T}: late-leg miss markets {s['late']} of {s['n']} ({s['late_w10']:.1f}% of them within 10%); cash waits {s['waits']}; orders/hour at a ${PER_ORDER_CAP:.0f} per-order cap p90 {s['oh90']} max {s['ohmax']}; legs held at entry p50 {sorted(x[0] for x in eo)[len(eo)//2]} max {max(x[0] for x in eo)}; orders at entry p50 {sorted(x[1] for x in eo)[len(eo)//2]} max {max(x[1] for x in eo)}")
    print("\n## correlated one-sided fills, Monte Carlo sensitivity (k 0.006, cash $980, hold-off 15; 100 seeds; mean [p10, p90])")
    print("| fill model | entered | within 10% of entered | median abs gap | both legs filled | KPI of eligible |"); print("|---|---:|---:|---:|---:|---:|")
    out_mc = {}
    for label, fm in (("RN1-sample calibrated r=%.2f w=%.2f (r is a lower bound)" % (FM["r"], FM["w"]), FM), ("r=0.50", dict(FM, r=0.5)),
                      ("r=0.80", dict(FM, r=0.8)), ("r=0.95", dict(FM, r=0.95))):
        r = mc(0.006, 980, fm, runs=100, T_min=T, gm=GM); out_mc[label] = r
        f = lambda kk, d=1: f"{r[kk][0]:.{d}f} [{r[kk][1]:.{d}f}, {r[kk][2]:.{d}f}]"
        print(f"| {label} | {f('n',0)} | {f('w10')}% | {f('med',2)}% | {f('both')}% | {f('kpi',2)}% |")
    json.dump(dict(rows=res, mc=out_mc, calibration=cal), open(f"out/replay2-{WEEK}.json", "w"), indent=1, default=str)
