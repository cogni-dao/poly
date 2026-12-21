"""tapes.py UNIVERSE_JSON OUTDIR -- full taker tapes via /v2/trades, paged back to 600 s before scheduled start."""
import json,sys,os,gzip,urllib.parse,concurrent.futures as cf
from common import get,t0
U,D=sys.argv[1],sys.argv[2]
os.makedirs(D,exist_ok=True)
ms=json.load(open(U))
def fetch(cid,start,maxpages=100):
    path=f"{D}/{cid}.json.gz"
    if os.path.exists(path): return "cached"
    rows=[];cur=None;trunc=True
    for p in range(maxpages):
        q={"condition":cid,"taker_only":"true","limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/trades?"+urllib.parse.urlencode(q))
        data=d.get("data",[])
        rows+=[{k:r[k] for k in ("side","outcome_index","price","size","timestamp")} for r in data]
        pg=d.get("pagination") or {};cur=pg.get("next_cursor")
        if (data and data[-1]["timestamp"]<start-600) or not pg.get("has_more") or not cur:
            trunc=False;break
    json.dump({"trunc":trunc,"rows":rows},gzip.open(path,"wt"))
    return len(rows)
def job(c):
    try: return c,fetch(c,t0(ms[c]))
    except Exception as e: return c,"ERR "+str(e)[:80]
ids=sorted(ms)
bad=0
with cf.ThreadPoolExecutor(8) as ex:
    for i,(c,r) in enumerate(ex.map(job,ids)):
        if str(r).startswith("ERR"): bad+=1; print("ERR",c[:12],r,flush=True)
        if i%200==0: print(i,len(ids),flush=True)
print("done",len(ids),"errors",bad)
