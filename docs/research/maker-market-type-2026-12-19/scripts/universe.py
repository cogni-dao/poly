import json,sys,urllib.parse,collections
from pull import get
lo,hi,out=sys.argv[1],sys.argv[2],sys.argv[3]
ms={}
for typ in ["moneyline","spreads","totals"]:
    for page in range(40):
        q=urllib.parse.urlencode({"sports_market_types":typ,"closed":"true","end_date_min":lo,"end_date_max":hi,"order":"volumeNum","ascending":"false","limit":"100","offset":str(page*100)})
        try: d=get("https://gamma-api.polymarket.com/markets?"+q)
        except Exception as e: print("stop",typ,page,e); break
        for m in d:
            if m.get("gameStartTime"): ms[m["conditionId"].lower()]=m
        if len(d)<100: break
    print(typ,page,len(ms),flush=True)
json.dump(ms,open(out,"w"))
c=collections.Counter((m.get("slug","").split("-")[0]) for m in ms.values())
print(len(ms));print(c.most_common(80))
