#!/usr/bin/env python3
"""Render results.json + replay.json into markdown tables (stdout)."""
import json, os, sys

DIR = sys.argv[1]
r = json.load(open(os.path.join(DIR, "results.json")))
rp = json.load(open(os.path.join(DIR, "replay.json")))


def f(x, k=3):
    return "—" if x is None or x != x else f"{x:.{k}f}"


def cell_table(rows, title, with_dt=True):
    print(f"\n#### {title}\n")
    h = "| band | Δ vs finish |" if with_dt else "| band |"
    print(h + " n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |")
    print("|" + "---|" * (12 if with_dt else 11))
    for c in rows:
        lead = f"| {c['band']} | {c['dt']} |" if with_dt else f"| {c['band']} |"
        print(lead + f" {c['n']} ({c['markets']}) | {c['losses']} | {c['y']:.3f} [{c['lo']:.3f}, {c['hi']:.3f}] | "
              f"{c['pbar']:.4f} | {100*c['edge_taker']:+.2f} ({100*c['edge_maker']:+.2f}) | {100*c['roi_taker']:+.2f}% | "
              f"{c['notional_usd_day']:,.0f} | {f(c['hold_med_h'],2)} | {100*c['roi_per_hour_taker']:+.3f}% | {100*c['taker_buy_share']:.0f}% |")


mode = sys.argv[2] if len(sys.argv) > 2 else "main"
if mode == "main":
    for split in ("discovery", "holdout", "fresh_dec10"):
        rows = [c for c in r["phase"] if c["split"] == split]
        cell_table(rows, f"{split.upper()} — PHASE VIEW, all sports, finish known (first print per token per band x phase)")
    for split in ("discovery", "holdout", "fresh_dec10"):
        rows = [c for c in r["cells"] if c["split"] == split and c["group"] == "ALL"]
        cell_table(rows, f"{split.upper()} — all sports, finish known (entries = first print per token per cell)")
    for split in ("discovery", "holdout", "fresh_dec10"):
        rows = [c for c in r["unknown"] if c["split"] == split and c["group"] == "ALL"]
        cell_table(rows, f"{split.upper()} — END UNKNOWN (no finishedTimestamp), prints in the last 6 h before closedTime", False)
else:
    for g in ("basketball", "hockey", "soccer", "other"):
        for split in ("discovery", "holdout", "fresh_dec10"):
            rows = [c for c in r["cells"] if c["split"] == split and c["group"] == g]
            if rows:
                cell_table(rows, f"{split} — {g}")
    for g in ("basketball", "hockey", "soccer", "other"):
        for split in ("discovery", "holdout", "fresh_dec10"):
            rows = [c for c in r["unknown"] if c["split"] == split and c["group"] == g]
            if rows:
                cell_table(rows, f"{split} — {g} — end unknown (last 6 h before close)", False)
