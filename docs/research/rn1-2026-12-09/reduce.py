#!/usr/bin/env python3
"""Reproduce every number in the hub atom rn1-edge-decomposition from the frozen pulls in this folder.
Run: python3 -I docs/research/rn1-2026-12-09/reduce.py
Inputs: user-pnl-all-1d.json (Data API v2 user-pnl, interval=all, fidelity=1d) and trades-8000.json.gz (16 pages x 500 of v2 trades, see manifest.json)."""
import json,gzip,collections,datetime as dt,os
H=os.path.dirname(os.path.abspath(__file__)); U=dt.UTC
pts=json.load(open(f"{H}/user-pnl-all-1d.json"))["data"]["points"]
rows=json.load(gzip.open(f"{H}/trades-8000.json.gz","rt"))
day=lambda t: dt.datetime.fromtimestamp(t,U).strftime("%Y-%m-%d")
last=pts[-1]
print(f"P&L series: {len(pts)} daily points, final timestamp {last['timestamp']} ({dt.datetime.fromtimestamp(last['timestamp'],U).isoformat()})")
print(f"economic_pnl {last['economic_pnl']:,.0f} = position_pnl {last['position_pnl']:,.0f} ({last['position_pnl']/last['economic_pnl']:.0%}) + wallet_income {last['wallet_income']:,.0f} ({last['wallet_income']/last['economic_pnl']:.0%}); fees_refunded {last['fees_refunded']:,.0f} (not added)")
a=[p for p in pts if p['timestamp']>=1794268800][0]
print(f"fee window {a['timestamp']}->{last['timestamp']}: fees_paid {last['fees_paid']-a['fees_paid']:,.0f} on volume_usdc {last['volume_usdc']-a['volume_usdc']:,.0f} = {abs(last['fees_paid']-a['fees_paid'])/(last['volume_usdc']-a['volume_usdc']):.2%}; rebates {(last['maker_rebate']+last['taker_rebate'])-(a['maker_rebate']+a['taker_rebate']):,.0f}")
peak=-1e18; mdd=0; mp=None; mpct=0
for p in pts:
    v=p['economic_pnl']; peak=max(peak,v); dd=peak-v
    if dd>mdd: mdd,mp=dd,peak
    if peak>0: mpct=max(mpct,dd/peak)
print(f"largest dollar drawdown of cumulative economic_pnl {mdd:,.0f} vs peak {mp:,.0f} = {mdd/mp:.2%}; largest percentage drawdown {mpct:.2%}")
bins=[]; i=len(pts)-1
while i-7>=0 and day(pts[i]['timestamp'])>='2026-01-01':
    bins.append((day(pts[i-7]['timestamp']),day(pts[i]['timestamp']),pts[i]['economic_pnl']-pts[i-7]['economic_pnl'])); i-=7
neg=sorted([b for b in bins if b[2]<0],key=lambda b:b[2])
print(f"7-index bins of economic_pnl (index i minus i-7, stepping back from the final point; the last bin ends at the intraday final point): {len(bins)} bins ending in 2026, {len(neg)} negative")
for b in neg: print(f"   {b[0]} -> {b[1]}: {b[2]:+,.0f}")
first={}
for p in pts: first.setdefault(day(p['timestamp'])[:7],p)
ks=[k for k in sorted(first) if k>='2026-06']
for x,y in zip(ks,ks[1:]+[None]):
    pa=first[x]; pb=first[y] if y else last
    m=(pb['realized_market_pnl']+pb['unrealized_pnl'])-(pa['realized_market_pnl']+pa['unrealized_pnl']); r=(pb['maker_rebate']+pb['taker_rebate']+pb['reward_income'])-(pa['maker_rebate']+pa['taker_rebate']+pa['reward_income'])
    print(f"   month {x} (first daily point to next first point; Dec to final): position {m:+,.0f} rebates+rewards {r:+,.0f}")
ts=[r['timestamp'] for r in rows]
print(f"fills: {len(rows)} from {dt.datetime.fromtimestamp(min(ts),U).isoformat()} to {dt.datetime.fromtimestamp(max(ts),U).isoformat()}, sides {dict(collections.Counter(r['side'] for r in rows))}")
cat=collections.Counter(r['event_slug'].split('-')[0] for r in rows); n=len(rows)
print("categories by fill count:",{k:f"{v/n:.0%}" for k,v in cat.most_common(5)})
by=collections.defaultdict(lambda: collections.defaultdict(lambda:[0.0,0.0]))
for r in rows:
    s=by[r['condition_id']][r['outcome']]; s[0]+=r['size']; s[1]+=r['size']*r['price']
two=[c for c,o in by.items() if len(o)>1]; cost=lambda cs: sum(v[1] for c in cs for v in by[c].values())
print(f"conditions {len(by)}, two-sided {len(two)}, two-sided cost share {cost(two)/cost(by):.0%}")
sums=sorted(sum(v[1]/v[0] for v in list(by[c].values())[:2]) for c in two if len(by[c])==2); rat=sorted(min(v[0] for v in by[c].values())/max(v[0] for v in by[c].values()) for c in two)
print(f"pair avg-price sum p50 {sums[len(sums)//2]:.2f}, share under 1.00 {sum(s<1 for s in sums)/len(sums):.0%}; small/large leg shares p50 {rat[len(rat)//2]:.2f}")
hrs=collections.Counter(dt.datetime.fromtimestamp(r['timestamp'],U).hour for r in rows); top=[h for h,_ in hrs.most_common(6)]
print("busiest UTC hours:",sorted(top))
