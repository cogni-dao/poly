# F3 data: Gamma event markets for every event we filled in, and taker tapes of their moneyline and spread
# sibling conditions we hold no tape for. Usage: pullsib.py DATA_DIR (needs act.json, mk.json, tapes/ from PR #648 pull.py, pulltapes.py)
import json,sys,os,gzip,time,urllib.request,urllib.parse,concurrent.futures as cf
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
    e=r["event_slug"]
    if e: first[e]=min(first.get(e,1e18),r["timestamp"])
def ev(slug):
    try: d=get("https://gamma-api.polymarket.com/events?"+urllib.parse.urlencode({"slug":slug}))
    except Exception as e: return slug,None
    if not d: return slug,None
    ms=[{k:m.get(k) for k in ("conditionId","sportsMarketType","outcomes","slug","groupItemTitle","line")} for m in d[0].get("markets",[])]
    return slug,ms
with cf.ThreadPoolExecutor(6) as ex: evs=dict(ex.map(ev,list(first)))
json.dump(evs,open(D+"/events.json","w"))
need=[]
for slug,ms in evs.items():
    for m in ms or []:
        c=(m["conditionId"] or "").lower()
        if m.get("sportsMarketType") in ("moneyline","spreads") and c and not os.path.exists(f"{D}/tapes/{c}.json.gz"):
            need.append((c,first[slug]))
def tape(a):
    cid,start=a;path=f"{D}/tapes/{cid}.json.gz"
    rows=[];cur=None;trunc=True
    try:
        for p in range(80):
            q={"condition":cid,"taker_only":"true","limit":"500"}
            if cur:q["cursor"]=cur
            d=get("https://data-api.polymarket.com/v2/trades?"+urllib.parse.urlencode(q))
            data=d.get("data",[])
            rows+=[{k:r.get(k) for k in ("side","outcome_index","price","size","timestamp","proxy_wallet")} for r in data]
            pg=d.get("pagination") or {};cur=pg.get("next_cursor")
            if (data and data[-1]["timestamp"]<start-600) or not pg.get("has_more") or not cur: trunc=False;break
    except Exception as e: return "ERR"
    with gzip.open(path,"wt") as f: json.dump({"trunc":trunc,"rows":rows},f)
    return "trunc" if trunc else "ok"
with cf.ThreadPoolExecutor(8) as ex: res=list(ex.map(tape,need))
print("events",len(evs),"with markets",sum(1 for v in evs.values() if v),"sibling tapes",Counter(res))
