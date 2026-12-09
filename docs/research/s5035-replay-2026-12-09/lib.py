"""Shared loaders for the story.5035 replay. Standard library only."""
import json, collections, math
D = "data/"
meta = json.load(open(D + "meta.json"))
NOW = meta["fetched_at"]
WIN_START = NOW - 7 * 86400
WIN_END = NOW - 3600           # finished_at at least 1 hour old (market-delta-definitions §1)
W9 = NOW - 9 * 86400

def load_legs(name):
    legs = []
    for st in ("CLOSED", "REDEEMABLE"):
        for r in json.load(open(D + f"{name}-{st}.json")):
            if r["last_event_at"] < W9:
                continue
            legs.append(r)
    opens = [r for r in json.load(open(D + f"{name}-OPEN.json")) if r["status"] == "OPEN"]
    return legs, opens

def leg_cost_pnl(r):
    """market-delta-definitions §2. Returns (cost, pnl, settle) or None if ambiguous."""
    if r["status"] == "CLOSED":
        pct = r["percent_realized_pnl"]
        if abs(pct) >= 10:
            cost = 100.0 * r["realized_pnl"] / pct
        else:
            cost = (r["avg_price"] + 0.00005) * r["total_size"]
        pnl = r["realized_pnl"]
        settle = (pnl + cost) / r["total_size"] if r["total_size"] > 0 else 0.0
        return cost, pnl, settle
    if abs(r["current_size"] - r["total_size"]) > 1e-6:
        return None
    cost = r["total_cost_usdc"]
    settle = r["current_price"]
    pnl = r["current_size"] * settle - cost
    return cost, pnl, settle

def market_key(r):
    return r["event_slug"] or r["condition_id"]

def build_markets(name):
    legs, opens = load_legs(name)
    open_keys = {market_key(r) for r in opens}
    mk = collections.defaultdict(list)
    for r in legs:
        mk[market_key(r)].append(r)
    out = {}
    for key, rows in mk.items():
        if key in open_keys:
            continue
        tot_cost = tot_pnl = 0.0
        L, bad = [], False
        for r in rows:
            c = leg_cost_pnl(r)
            if c is None:
                bad = True
                break
            cost, pnl, settle = c
            L.append(dict(token=r["token_id"], cond=r["condition_id"], size=r["total_size"], avg=r["avg_price"],
                          cost=cost, pnl=pnl, settle=settle, status=r["status"], last=r["last_event_at"],
                          first=r["first_entry_at"], neg=r["negative_risk"]))
            tot_cost += cost; tot_pnl += pnl
        if bad or tot_cost <= 0:
            continue
        fin = max(l["last"] for l in L)
        out[key] = dict(key=key, legs=L, cost=tot_cost, pnl=tot_pnl, ret=100 * tot_pnl / tot_cost, finished_at=fin)
    return out
