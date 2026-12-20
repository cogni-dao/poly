import json,sys,time,urllib.request,urllib.parse,concurrent.futures as cf
UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
def get(url):
    err=None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url,headers=UA),timeout=40) as r: return json.load(r)
        except Exception as e: err=e; time.sleep(1+2*i)
    raise err
def pull(args):
    w,s,e=args;rows=[];cur=None
    for p in range(300):
        q={"user":w,"type":"TRADE","start":str(s),"end":str(e),"limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q))
        rows+=[{k:r.get(k) for k in ("timestamp","condition_id","size","price","side","outcome_index","event_slug","usdc_size")} for r in d.get("data",[])]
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
            except Exception: pass
        return o
    chunks=[cids[i:i+20] for i in range(0,len(cids),20)]
    with cf.ThreadPoolExecutor(6) as ex:
        for o in ex.map(job,chunks): out.update(o)
    return out
if __name__=="__main__":
    w,days,tag=sys.argv[1],float(sys.argv[2]),sys.argv[3]
    now=int(time.time()); start=int(now-days*86400); step=6*3600
    chunks=[(w,s,min(s+step,now)) for s in range(start,now,step)]
    allr=[]
    with cf.ThreadPoolExecutor(4) as ex:
        for r in ex.map(pull,chunks): allr+=r
    print(tag,"fills",len(allr),flush=True)
    json.dump({"start":start,"now":now,"rows":allr},open(tag+"-act.json","w"))
    cids=sorted({r["condition_id"].lower() for r in allr})
    ms=gamma(cids)
    keep={c:{k:m.get(k) for k in ("closed","outcomePrices","sportsMarketType","gameStartTime","slug","volumeNum","outcomes")} for c,m in ms.items()}
    json.dump(keep,open(tag+"-mk.json","w"))
    print(tag,"conditions",len(cids),"gamma",len(keep),flush=True)
