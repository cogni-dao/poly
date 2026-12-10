import json, subprocess, sys, time, urllib.parse, os
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
OUT=os.path.join(os.path.dirname(__file__),"data")
def get(path, params):
    url="https://data-api.polymarket.com"+path+"?"+urllib.parse.urlencode(params)
    for a in range(6):
        r=subprocess.run(["curl","-s","-A",UA,"-w","\n%{http_code}",url],capture_output=True,text=True)
        body,code=r.stdout.rsplit("\n",1)
        if code=="200": return json.loads(body)
        time.sleep(2*(a+1))
    raise SystemExit(f"fail {code} {url} {body[:200]}")
def walk(path, params):
    rows=[]; cur=None
    while True:
        p=dict(params); p["limit"]=1000
        if cur: p={"cursor":cur, **{k:v for k,v in params.items()}}; p["limit"]=1000
        d=get(path,p); rows+=d["data"]
        cur=d["pagination"].get("next_cursor")
        if not d["pagination"].get("has_more") or not cur: break
    return rows
if __name__=="__main__":
    user=sys.argv[1]; s=int(sys.argv[2]); e=int(sys.argv[3]); name=sys.argv[4]
    allrows=[]
    # walk in 6h chunks to keep pages small
    t=s
    while t<e:
        rows=walk("/v2/trades",{"user":user,"taker_only":"false","start":t,"end":min(t+21600,e)})
        allrows+=rows; print(t,len(rows),file=sys.stderr); t+=21600
    json.dump(allrows,open(os.path.join(OUT,name),"w"))
    print(len(allrows))
