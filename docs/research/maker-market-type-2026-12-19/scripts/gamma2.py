import json,sys,urllib.parse,concurrent.futures as cf
from pull import get
rows=json.load(open(sys.argv[1]));have=json.load(open('all_mk.json'))
cids=sorted({r["condition_id"].lower() for r in rows}-set(have))
def job(chunk):
    out={}
    for closed in ("true","false"):
        q=urllib.parse.urlencode([("condition_ids",c) for c in chunk]+[("closed",closed),("limit","100")])
        try:
            for m in get("https://gamma-api.polymarket.com/markets?"+q): out[m["conditionId"].lower()]=m
        except Exception as e: pass
    return out
chunks=[cids[i:i+20] for i in range(0,len(cids),20)]
res={}
with cf.ThreadPoolExecutor(6) as ex:
    for o in ex.map(job,chunks): res.update(o)
res.update({c:have[c] for c in have})
json.dump(res,open(sys.argv[2],"w"));print(len(cids),len(res))
