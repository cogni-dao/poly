#!/usr/bin/env python3
"""Settlement spot check (not pre-registered): for 2 random two-sided markets in each of four
cells, compare the payout implied by Gamma's final prices (S0*p0 + S1*p1) with RN1's own
REDEEM and MERGE cash from /v2/activity?condition=<id>. Seed = the item number.
Usage: spot_check_redeem.py out/results-markets.csv.gz out/spot-check-redeem.md
"""
import csv, gzip, json, random, sys, urllib.parse, urllib.request

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"
rows = list(csv.DictReader(gzip.open(sys.argv[1], "rt", newline="")))
random.seed(1791071077)
picks = []
for mt, lg in [("moneyline", "NBA"), ("moneyline", "soccer"), ("total", "NBA"), ("moneyline", "tennis")]:
    sel = [r for r in rows if r["type"] == mt and r["league"] == lg and r["two_sided"] == "True"]
    picks += random.sample(sel, 2)
out = ["| type | league | slug | fills (csv / API) | Gamma payout | RN1 REDEEM | RN1 MERGE |", "|---|---|---|---|---:|---:|---:|"]
for r in picks:
    q = urllib.parse.urlencode({"user": "0x2005d16a84ceefa912d4e380cd32e7ff827875ea", "condition": r["condition_id"], "limit": "500"})
    d = json.load(urllib.request.urlopen(urllib.request.Request("https://data-api.polymarket.com/v2/activity?" + q, headers={"User-Agent": UA})))
    trades = [x for x in d["data"] if x["type"] == "TRADE"]
    red = sum(float(x["usdc_size"]) for x in d["data"] if x["type"] == "REDEEM")
    mer = sum(float(x["usdc_size"]) for x in d["data"] if x["type"] == "MERGE")
    exp = float(r["S0"]) * float(r["p0"]) + float(r["S1"]) * float(r["p1"])
    out.append(f"| {r['type']} | {r['league']} | {r['slug']} | {r['fills']} / {len(trades)} | {exp:,.2f} | {red:,.2f} | {mer:,.2f} |")
open(sys.argv[2], "w").write("\n".join(out) + "\n")
print("\n".join(out))
