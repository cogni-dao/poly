#!/usr/bin/env python3
"""Volume-constrained capacity replay for the primary spec (Δ>0 after Gamma finishedTimestamp, 0.95<=p<=0.995).
Chronological: at a market's first qualifying print, allocate x = min(qualifying print notional, 10% of starting
capital minus what the same event already holds, free cash); capital locked until closedTime; return per dollar
= payoff / (notional + taker fee) of that market's qualifying prints. No leverage. Prints are an UPPER BOUND on
executable capacity (no historical asks/depth) - this is a scenario, not proven capturable USD/day."""
import json, os, sys
from collections import defaultdict

DIR = sys.argv[1]
pm = json.load(open(os.path.join(DIR, "entries.json")))["prim_mkt"]
DAYS = {"discovery": 5.0, "holdout": 2.0, "fresh_dec10": 1.0}
out = {}
for split in ("discovery", "holdout", "fresh_dec10"):
    mk = [(cid, v) for cid, v in pm.items() if v["split"] == split and v["notional"] > 0]
    for c0 in (100.0, 1000.0, 10000.0):
        ev = []
        for cid, v in mk:
            ev.append((v["first_ts"], 1, cid))
            ev.append((v["close"], 0, cid))
        ev.sort()  # releases (0) before entries (1) at equal time
        cash, held, ev_used = c0, {}, defaultdict(float)
        deployed, n_mk, losses = 0.0, 0, 0
        for t, kind, cid in ev:
            v = pm[cid]
            key = v["event_id"] or cid
            if kind == 1:
                x = min(v["notional"], 0.10 * c0 - ev_used[key], cash)
                if x <= 0.01:
                    continue
                cash -= x
                ev_used[key] += x
                held[cid] = x
                deployed += x
                n_mk += 1
            elif cid in held:
                x = held.pop(cid)
                r = v["payoff"] / (v["notional"] + v["fee"])
                if r < 1:
                    losses += 1
                cash += x * r
                ev_used[key] -= x
        pnl = cash + sum(held.values()) - c0
        out[f"{split}|{int(c0)}"] = {"markets_entered": n_mk, "deployed_usd": round(deployed, 2),
                                    "net_pnl_usd": round(pnl, 2), "net_usd_per_day": round(pnl / DAYS[split], 2),
                                    "losing_markets": losses, "return_on_capital_per_day": pnl / DAYS[split] / c0}
    tot_n = sum(v["notional"] for _, v in mk)
    out[f"{split}|print_notional_usd_per_day"] = round(tot_n / DAYS[split], 2)
    out[f"{split}|markets_with_qualifying_prints"] = len(mk)
json.dump(out, open(os.path.join(DIR, "replay.json"), "w"), indent=1)
print(json.dumps(out, indent=1))
