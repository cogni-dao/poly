# Public taker tape per condition, back to 3 h before Gamma gameStartTime (pre-start window study).
import json,sys,time,os,gzip,datetime,urllib.request,urllib.parse,concurrent.futures as cf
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
mk=json.load(open(D+"/mk.json"))
def t0(m):
    s=m.get("gameStartTime")
    if not s: return None
    s=s.replace(" ","T")
    if s.endswith("+00"): s+=":00"
    try: return int(datetime.datetime.fromisoformat(s).timestamp())
    except Exception: return None
jobs=[(c,t0(m)) for c,m in mk.items() if m.get("closed") and t0(m)]
def tape(a):
    cid,g=a;start=g-3*3600
    path=f"{D}/pre/{cid}.json.gz"
    if os.path.exists(path): return cid,"cached"
    rows=[];cur=None;trunc=True
    try:
        for p in range(200):
            q={"condition":cid,"taker_only":"true","limit":"500"}
            if cur:q["cursor"]=cur
            d=get("https://data-api.polymarket.com/v2/trades?"+urllib.parse.urlencode(q))
            data=d.get("data",[])
            rows+=[{k:r.get(k) for k in ("side","outcome_index","price","size","timestamp")} for r in data]
            pg=d.get("pagination") or {};cur=pg.get("next_cursor")
            if (data and data[-1]["timestamp"]<start) or not pg.get("has_more") or not cur:
                trunc=False;break
    except Exception as e: return cid,"ERR "+str(e)[:80]
    with gzip.open(path,"wt") as f: json.dump({"trunc":trunc,"g":g,"rows":rows},f)
    return cid,("trunc" if trunc else "ok")
with cf.ThreadPoolExecutor(8) as ex:
    res=list(ex.map(tape,jobs))
print("pre tapes",Counter(str(v).split(" ")[0] for _,v in res),"jobs",len(jobs)); print(time.strftime("%H:%M:%S",time.gmtime()))
