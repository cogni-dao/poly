import json,sys,time,urllib.request,urllib.parse
UA={"User-Agent":"poly-research/1.0","Accept":"application/json"}
def get(url):
    for i in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url,headers=UA),timeout=30) as r: return json.load(r)
        except Exception as e:
            err=e; time.sleep(1+i)
    raise err
def activity(wallet,start,types="TRADE",maxpages=400):
    rows=[];cur=None
    for p in range(maxpages):
        q={"user":wallet,"type":types,"start":str(start),"limit":"500"}
        if cur:q["cursor"]=cur
        d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q))
        rows+=d.get("data",[])
        pg=d.get("pagination") or {}
        cur=pg.get("next_cursor")
        if not pg.get("has_more") or not cur: break
    return rows
if __name__=="__main__":
    w,days,out=sys.argv[1],float(sys.argv[2]),sys.argv[3]
    start=int(time.time()-days*86400)
    r=activity(w,start)
    json.dump(r,open(out,"w"))
    print(len(r), r[0] if r else None)
