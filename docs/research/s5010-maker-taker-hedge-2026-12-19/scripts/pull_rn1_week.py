import json,sys,os,urllib.parse,concurrent.futures as cf
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from pull import get
W="0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
S=1797033600  # 2026-12-12 00:00Z
E=S+7*86400
chunks=[(S+i*3*3600,S+(i+1)*3*3600) for i in range(56)]
KEYS=("timestamp","condition_id","size","price","side","outcome_index","event_slug","slug","usdc_size","transaction_hash","token_id")
def pull(c):
    s,e=c;rows=[];cur=None
    for p in range(300):
        q={"user":W,"type":"TRADE","start":str(s),"end":str(e-1),"limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q))
        rows+=[{k:r.get(k) for k in KEYS} for r in d.get("data",[])]
        pg=d.get("pagination") or {};cur=pg.get("next_cursor")
        if not pg.get("has_more") or not cur: return rows,False
    return rows,True
allr=[];tr=0
with cf.ThreadPoolExecutor(6) as ex:
    for r,t in ex.map(pull,chunks): allr+=r; tr+=t
print("activity",len(allr),"truncated chunks",tr,flush=True)
json.dump(allr,open("rn1_act.json","w"))
# taker fills
rows=[];cur=None;pages=0
while True:
    q={"user":W,"limit":"500"}
    if cur:q["cursor"]=cur
    d=get("https://data-api.polymarket.com/v2/trades?"+urllib.parse.urlencode(q)); pages+=1
    data=d.get("data",[]); rows+=[{k:r.get(k) for k in KEYS+("proxy_wallet",)} for r in data]
    pg=d.get("pagination") or {};cur=pg.get("next_cursor")
    if not data or data[-1]["timestamp"]<S or not pg.get("has_more") or not cur: break
print("trades",len(rows),"pages",pages,"oldest",min(r["timestamp"] for r in rows) if rows else None)
json.dump(rows,open("rn1_taker.json","w"))
