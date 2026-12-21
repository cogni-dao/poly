# Public taker tape per condition (Data API /v2/trades), from 10 min before our first fill to the pull.
import json,sys,time,os,gzip,urllib.request,urllib.parse,concurrent.futures as cf
from collections import Counter
UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
D=sys.argv[1]
def get(url):
    err=None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url,headers=UA),timeout=40) as r: return json.load(r)
        except Exception as e: err=e; time.sleep(1+2*i)
    raise err
act=json.load(open(D+"/act.json"))
first={}
for r in act["rows"]:
    if r["type"]!="TRADE": continue
    c=r["condition_id"].lower(); first[c]=min(first.get(c,1e18),r["timestamp"])
def tape(a):
    cid,start=a
    path=f"{D}/tapes/{cid}.json.gz"
    if os.path.exists(path): return cid,"cached"
    rows=[];cur=None;trunc=True
    try:
        for p in range(80):
            q={"condition":cid,"taker_only":"true","limit":"500"}
            if cur:q["cursor"]=cur
            d=get("https://data-api.polymarket.com/v2/trades?"+urllib.parse.urlencode(q))
            data=d.get("data",[])
            rows+=[{k:r.get(k) for k in ("side","outcome_index","price","size","timestamp","proxy_wallet")} for r in data]
            pg=d.get("pagination") or {};cur=pg.get("next_cursor")
            if (data and data[-1]["timestamp"]<start-600) or not pg.get("has_more") or not cur:
                trunc=False;break
    except Exception as e: return cid,"ERR "+str(e)[:80]
    with gzip.open(path,"wt") as f: json.dump({"trunc":trunc,"rows":rows},f)
    return cid,("trunc" if trunc else "ok")
with cf.ThreadPoolExecutor(8) as ex:
    res=list(ex.map(tape,list(first.items())))
print("tapes",Counter(str(v).split(" ")[0] for _,v in res)); print(time.strftime("%H:%M:%S",time.gmtime()))
