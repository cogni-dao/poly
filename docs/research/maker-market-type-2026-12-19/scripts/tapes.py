import json,sys,os,gzip,urllib.parse,datetime,concurrent.futures as cf
from pull import get
def t0(m):
    s=m["gameStartTime"].replace(" ","T")
    if s.endswith("+00"): s+=":00"
    return int(datetime.datetime.fromisoformat(s).timestamp())
def fetch(cid,start,maxpages=40):
    path=f"tapes/{cid}.json.gz"
    if os.path.exists(path): return "cached"
    rows=[];cur=None;trunc=True
    for p in range(maxpages):
        q={"condition":cid,"taker_only":"true","limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/trades?"+urllib.parse.urlencode(q))
        data=d.get("data",[])
        rows+=[{k:r[k] for k in ("side","outcome_index","price","size","timestamp","proxy_wallet")} for r in data]
        pg=d.get("pagination") or {}
        cur=pg.get("next_cursor")
        if (data and data[-1]["timestamp"]<start-3600) or not pg.get("has_more") or not cur:
            trunc=False;break
    json.dump({"trunc":trunc,"rows":rows},gzip.open(path,"wt"))
    return len(rows)
if __name__=="__main__":
    ms=json.load(open(sys.argv[1]));ids=[l.strip() for l in open(sys.argv[2]) if l.strip()]
    def job(c):
        try: return c,fetch(c,t0(ms[c]))
        except Exception as e: return c,"ERR "+str(e)[:80]
    with cf.ThreadPoolExecutor(6) as ex:
        for i,(c,r) in enumerate(ex.map(job,ids)):
            if i%50==0 or str(r).startswith("ERR"): print(i,c[:12],r,flush=True)
