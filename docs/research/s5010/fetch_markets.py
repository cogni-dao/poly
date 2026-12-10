import json, subprocess, time, urllib.parse, os, sys
from concurrent.futures import ThreadPoolExecutor
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
D=os.path.join(os.path.dirname(os.path.abspath(__file__)),"data","mk"); os.makedirs(D,exist_ok=True)
def get(url):
    for a in range(8):
        r=subprocess.run(["curl","-s","-m","40","-A",UA,"-w","\n%{http_code}",url],capture_output=True,text=True)
        if "\n" in r.stdout:
            body,code=r.stdout.rsplit("\n",1)
            if code=="200": return json.loads(body)
            if code=="404": return None
        time.sleep(3*(a+1))
    print("FAIL",url,file=sys.stderr); return None
def job(arg):
    cond,mints=arg
    f=os.path.join(D,cond+".json")
    if os.path.exists(f): return
    meta=get(f"https://clob.polymarket.com/markets/{cond}")
    fee=get(f"https://clob.polymarket.com/clob-markets/{cond}")
    rows=[]; cur=None; ok=True
    for i in range(200):
        u=f"https://data-api.polymarket.com/v2/trades?condition={cond}&taker_only=true&limit=1000"
        if cur: u+="&cursor="+urllib.parse.quote(cur)
        d=get(u)
        if d is None: ok=False; break
        r=d["data"]
        rows+=[[x["timestamp"],x["side"],x["token_id"],x["price"],x["size"]] for x in r]
        cur=d["pagination"].get("next_cursor")
        if not r or min(x["timestamp"] for x in r)<mints-600 or not d["pagination"].get("has_more") or not cur: break
    rows=[x for x in rows if x[0]>=mints-600]
    json.dump({"meta":meta,"fee":fee,"trades":rows,"ok":ok},open(f,"w"))
if __name__=="__main__":
    c=json.load(open(sys.argv[1]))
    mins={}
    for x in c: mins[x["cond"]]=min(mins.get(x["cond"],1e12),x["ts"])
    todo=list(mins.items())
    with ThreadPoolExecutor(int(sys.argv[2]) if len(sys.argv)>2 else 4) as ex:
        for i,_ in enumerate(ex.map(job,todo)):
            if i%50==0: print(i,len(todo),file=sys.stderr,flush=True)
