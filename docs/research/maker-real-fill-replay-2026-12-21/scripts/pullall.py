# Pull every production maker decision (placed and skipped) for a window. Usage: pullall.py DATA SINCE_ISO UNTIL_ISO
# The node key is read from the environment variable COGNI_NODE_API_KEY; it is never printed.
import json,sys,os,time,urllib.request,urllib.parse
D,S,U=sys.argv[1:4];K=os.environ["COGNI_NODE_API_KEY"]
B="2aa53f4c-65bd-40af-8b53-b41722e39d4f";A="poly.market-maker.two-sided"
rows=[];cur=None;pages=0
while True:
    q={"billing_account_id":B,"algorithm_id":A,"limit":"200","since":S,"until":U}
    if cur:q["cursor"]=cur
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request("https://poly.cognidao.org/api/v1/poly/account/recent-attempts?"+urllib.parse.urlencode(q),headers={"Authorization":"Bearer "+K,"User-Agent":"curl/8 research","Accept":"application/json"}),timeout=90) as r: d=json.load(r);break
        except Exception as e:
            err=e;time.sleep(2+3*i)
    else: raise err
    for x in d["attempts"]:
        it=x.get("intended") or {};ex=x.get("executed") or {}
        rows.append({"t":x["decided_at"],"m":x["market_id"][-66:],"o":x["decision"]["outcome"],"r":x["decision"]["reason"],"d":it.get("detail"),
                     "q":[(q.get("token_id"),q.get("limit_price")) for q in (it.get("quotes") or [])],"end":ex.get("terminal_reason"),"st":ex.get("status")})
    pages+=1;cur=d.get("next_cursor")
    if pages%20==0: print("pages",pages,"rows",len(rows),d["attempts"][-1]["decided_at"] if d["attempts"] else None,flush=True)
    if not cur or not d["attempts"] or pages>600: break
json.dump({"since":S,"until":U,"rows":rows},open(D+"/decisions.json","w"))
print("pages",pages,"rows",len(rows))
