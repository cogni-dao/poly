# Pull the model maker's fills in our conditions (Data API /v2/activity filtered by condition).
import json,sys,time,urllib.request,urllib.parse,concurrent.futures as cf
UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
W="0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
D=sys.argv[1]
def get(url):
    err=None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url,headers=UA),timeout=40) as r: return json.load(r)
        except Exception as e: err=e; time.sleep(1+2*i)
    raise err
act=json.load(open(D+"/act.json"))
conds=sorted({r["condition_id"].lower() for r in act["rows"] if r["type"]=="TRADE"})
def pull(c):
    rows=[];cur=None;trunc=True
    try:
        for p in range(60):
            q={"user":W,"condition":c,"limit":"500"}
            if cur:q["cursor"]=cur
            d=get("https://data-api.polymarket.com/v2/activity?"+urllib.parse.urlencode(q))
            rows+=[{k:r.get(k) for k in ("timestamp","condition_id","type","size","price","side","outcome_index","usdc_size","transaction_hash")} for r in d.get("data",[])]
            pg=d.get("pagination") or {};cur=pg.get("next_cursor")
            if not pg.get("has_more") or not cur: trunc=False;break
    except Exception as e: return c,None,str(e)[:80]
    return c,rows,("trunc" if trunc else "ok")
out={};bad=[]
with cf.ThreadPoolExecutor(6) as ex:
    for c,rows,st in ex.map(pull,conds):
        if rows is None or st!="ok": bad.append((c,st))
        if rows is not None: out[c]=rows
json.dump({"wallet":W,"pulled":int(time.time()),"rows":out,"bad":bad},open(D+"/rn1.json","w"))
n=sum(len(v) for v in out.values());print("conditions",len(conds),"with rows",sum(1 for v in out.values() if v),"rows",n,"bad",len(bad),time.strftime("%H:%M:%S",time.gmtime()))
