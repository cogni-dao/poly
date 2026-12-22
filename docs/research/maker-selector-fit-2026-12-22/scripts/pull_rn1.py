import json,urllib.parse,calendar,concurrent.futures as cf
import os, sys; sys.path.insert(0, os.path.join(os.path.dirname(__file__), "../../maker-market-type-2026-12-19/scripts")); from pull import get
W="0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
s0=calendar.timegm((2026,12,5,0,0,0)); s1=calendar.timegm((2026,12,22,0,0,0))
chunks=[(t,min(t+6*3600,s1)) for t in range(s0,s1,6*3600)]
def pull(c):
    s,e=c;rows=[];cur=None
    for p in range(400):
        q={"user":W,"type":"TRADE","start":str(s),"end":str(e),"limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q))
        rows+=[{k:r.get(k) for k in ("timestamp","condition_id","size","price","side","outcome_index","event_slug","slug","usdc_size")} for r in d.get("data",[])]
        pg=d.get("pagination") or {};cur=pg.get("next_cursor")
        if not pg.get("has_more") or not cur: break
    return c,rows,p
allr=[];capped=[]
with cf.ThreadPoolExecutor(4) as ex:
    for c,r,p in ex.map(pull,chunks):
        allr+=r
        if p>=399: capped.append(c)
json.dump(allr,open("rn1.json","w")); print("rn1 fills",len(allr),"chunks",len(chunks),"capped",capped)
