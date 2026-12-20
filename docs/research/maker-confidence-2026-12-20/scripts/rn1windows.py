# RN1 economic and position P&L per dollar of volume by window, from Data API /v2/user-pnl (interval=all, fidelity=1d).
import json,sys,statistics as st,datetime as dt
p=json.load(open(sys.argv[1]))["data"]["points"];L=p[-1]
K=['position_pnl','wallet_income','economic_pnl','volume_usdc','trade_count','fees_paid']
print("last point",dt.datetime.fromtimestamp(L['timestamp'],dt.timezone.utc).date())
for days in (14,30,90,180):
    a=p[-1-days];d={k:(L[k] or 0)-(a[k] or 0) for k in K};v=d['volume_usdc']
    print(f"{days}d: economic {d['economic_pnl']:,.0f} ({d['economic_pnl']/days:,.0f}/day, {100*d['economic_pnl']/v:.2f}% of volume); position {d['position_pnl']:,.0f} ({100*d['position_pnl']/v:.2f}%); payments {d['wallet_income']:,.0f}; volume {v:,.0f} ({v/days:,.0f}/day); trades {d['trade_count']:,.0f}")
for days in (90,180):
    e=[p[i]['economic_pnl']-p[i-1]['economic_pnl'] for i in range(len(p)-days,len(p))]
    m,s=st.mean(e),st.stdev(e);print(f"{days}d daily economic: mean {m:,.0f} sd {s:,.0f} losing days {sum(x<0 for x in e)} t {m*days**.5/s:.2f}")
