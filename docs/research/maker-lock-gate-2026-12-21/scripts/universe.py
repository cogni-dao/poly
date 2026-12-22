"""universe.py LO HI OUT  -- Gamma sports markets (moneyline/spreads/totals), final volume >= 20k,
scheduled start in [LO,HI) (ISO Z). Pulls closed and open; keeps metadata incl. outcomePrices (settlement is joined later by analyze.py)."""
import json,sys,datetime,urllib.parse,concurrent.futures as cf
from common import get,parse_ts
LO,HI,OUT=sys.argv[1],sys.argv[2],sys.argv[3]
lo,hi=parse_ts(LO),parse_ts(HI)
VMIN=20000
KEEP=("conditionId","slug","sportsMarketType","gameStartTime","endDate","volumeNum","outcomes","outcomePrices","closed","closedTime","umaResolutionStatus","events","question")
def chunk_days():
    d=datetime.datetime.fromtimestamp(lo,datetime.timezone.utc).replace(hour=0,minute=0,second=0)-datetime.timedelta(days=1)
    end=datetime.datetime.fromtimestamp(hi,datetime.timezone.utc)+datetime.timedelta(days=1)
    while d<end:
        yield d,d+datetime.timedelta(hours=12); d+=datetime.timedelta(hours=12)
def job(a):
    typ,closed,(s,e)=a;out=[]
    for page in range(30):
        q=urllib.parse.urlencode({"sports_market_types":typ,"closed":closed,"end_date_min":s.strftime("%Y-%m-%dT%H:%M:%SZ"),"end_date_max":e.strftime("%Y-%m-%dT%H:%M:%SZ"),"volume_num_min":str(VMIN),"order":"volumeNum","ascending":"false","limit":"100","offset":str(page*100)})
        d=get("https://gamma-api.polymarket.com/markets?"+q)
        out+=d
        if len(d)<100: break
    return out
jobs=[(t,c,w) for t in ("moneyline","spreads","totals") for c in ("true","false") for w in chunk_days()]
ms={}
with cf.ThreadPoolExecutor(6) as ex:
    for r in ex.map(job,jobs):
        for m in r:
            if not m.get("gameStartTime"): continue
            g=parse_ts(m["gameStartTime"])
            if not(lo<=g<hi): continue
            try:
                if len(json.loads(m["outcomes"]))!=2: continue
            except Exception: continue
            ms[m["conditionId"].lower()]={k:m.get(k) for k in KEEP}
json.dump(ms,open(OUT,"w"))
import collections
print("markets",len(ms),"closed",sum(1 for m in ms.values() if m["closed"]),"events",len({(m['events'] or [{}])[0].get('slug') for m in ms.values()}))
print(collections.Counter(m["sportsMarketType"] for m in ms.values()))
