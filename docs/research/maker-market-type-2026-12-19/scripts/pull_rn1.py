import json,time,urllib.parse,concurrent.futures as cf
from pull import get
W="0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
now=int(time.time()); start=now-8*86400
chunks=[(start+i*6*3600,start+(i+1)*6*3600) for i in range(32)]
def pull(c):
    s,e=c;rows=[];cur=None
    for p in range(200):
        q={"user":W,"type":"TRADE","start":str(s),"end":str(e),"limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q))
        rows+=[{k:r.get(k) for k in ("timestamp","condition_id","size","price","side","outcome_index","event_slug","usdc_size")} for r in d.get("data",[])]
        pg=d.get("pagination") or {};cur=pg.get("next_cursor")
        if not pg.get("has_more") or not cur: break
    return rows
allr=[]
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(pull,chunks): allr+=r; print(len(allr),flush=True)
json.dump(allr,open("rn1.json","w"))
