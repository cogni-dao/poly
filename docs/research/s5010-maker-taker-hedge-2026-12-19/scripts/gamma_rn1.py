import json,sys,os,urllib.parse,concurrent.futures as cf
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from pull import get
rows=json.load(open("rn1_act.json"))
cids=sorted({r["condition_id"].lower() for r in rows})
def job(chunk):
    out={}
    for closed in ("true","false"):
        q=urllib.parse.urlencode([("condition_ids",c) for c in chunk]+[("closed",closed),("limit","100")])
        try:
            for m in get("https://gamma-api.polymarket.com/markets?"+q): out[m["conditionId"].lower()]={k:m.get(k) for k in ("closed","outcomePrices","slug","sportsMarketType","gameStartTime","umaResolutionStatus")}
        except Exception as e: pass
    return out
res={}
with cf.ThreadPoolExecutor(8) as ex:
    for o in ex.map(job,[cids[i:i+20] for i in range(0,len(cids),20)]): res.update(o)
json.dump(res,open("rn1_mk.json","w")); print(len(cids),len(res))
import random; random.seed(1); samp=random.sample(cids,40)
fd=[get(f"https://clob.polymarket.com/clob-markets/{c}").get("fd") for c in samp]
import collections; print(collections.Counter(json.dumps(x,sort_keys=True) for x in fd))
