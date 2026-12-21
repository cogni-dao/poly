# Pull the production maker wallet's fills (Data API /v2/activity) and Gamma outcomes. No tapes.
import json,sys,time,urllib.request,urllib.parse,concurrent.futures as cf
UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
W="0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
D=sys.argv[1]; DAYS=float(sys.argv[2])
def get(url):
    err=None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url,headers=UA),timeout=40) as r: return json.load(r)
        except Exception as e: err=e; time.sleep(1+2*i)
    raise err
def pull(a):
    s,e=a;rows=[];cur=None
    for p in range(300):
        q={"user":W,"start":str(s),"end":str(e),"limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q))
        rows+=[{k:r.get(k) for k in ("timestamp","condition_id","type","size","price","side","outcome_index","event_slug","slug","usdc_size","transaction_hash","token_id")} for r in d.get("data",[])]
        pg=d.get("pagination") or {};cur=pg.get("next_cursor")
        if not pg.get("has_more") or not cur: break
    return rows
def gamma(cids):
    out={}
    def job(chunk):
        o={}
        for closed in ("true","false"):
            q=urllib.parse.urlencode([("condition_ids",c) for c in chunk]+[("closed",closed),("limit","100")])
            try:
                for m in get("https://gamma-api.polymarket.com/markets?"+q): o[m["conditionId"].lower()]=m
            except Exception as e: print("gamma err",e)
        return o
    chunks=[cids[i:i+20] for i in range(0,len(cids),20)]
    with cf.ThreadPoolExecutor(6) as ex:
        for o in ex.map(job,chunks): out.update(o)
    return out
now=int(sys.argv[3]) if len(sys.argv)>3 else int(time.time()); start=int(now-DAYS*86400); step=6*3600
allr=[]
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(pull,[(s,min(s+step,now)) for s in range(start,now,step)]): allr+=r
seen=set();rows=[]
for r in allr:
    k=(r["transaction_hash"],r["type"],r["token_id"],r["size"],r["usdc_size"],r["timestamp"],r["side"])
    if k in seen: continue
    seen.add(k);rows.append(r)
json.dump({"start":start,"now":now,"rows":rows},open(D+"/act.json","w"))
from collections import Counter
print("rows",len(rows),Counter(r["type"] for r in rows),Counter(r["side"] for r in rows))
tr=[r for r in rows if r["type"]=="TRADE"]
cids=sorted({r["condition_id"].lower() for r in tr})
ms=gamma(cids)
keep={c:{k:m.get(k) for k in ("closed","outcomePrices","sportsMarketType","gameStartTime","slug","volumeNum","outcomes","endDate","closedTime","umaResolutionStatus")} for c,m in ms.items()}
json.dump(keep,open(D+"/mk.json","w"))
print("conditions",len(cids),"gamma",len(keep), "closed", sum(1 for m in keep.values() if m.get("closed")))
