# Pull production's placed maker attempts (account:read recent-attempts). Usage: pullattempts.py DATA SINCE_ISO UNTIL_ISO
# The node key is read from the environment variable COGNI_NODE_API_KEY; it is never printed.
import json,sys,os,time,urllib.request,urllib.parse
D,S,U=sys.argv[1:4];K=os.environ["COGNI_NODE_API_KEY"]
B="2aa53f4c-65bd-40af-8b53-b41722e39d4f";A="poly.market-maker.two-sided"
rows=[];cur=None;pages=0
while True:
    q={"billing_account_id":B,"algorithm_id":A,"limit":"200","since":S,"until":U,"outcome":"placed"}
    if cur:q["cursor"]=cur
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request("https://poly.cognidao.org/api/v1/poly/account/recent-attempts?"+urllib.parse.urlencode(q),headers={"Authorization":"Bearer "+K,"User-Agent":"curl/8 research","Accept":"application/json"}),timeout=90) as r: d=json.load(r);break
        except Exception as e:
            err=e;time.sleep(2+3*i)
    else: raise err
    for x in d["attempts"]:
        if x["decision"]["outcome"]!="placed": continue
        it=x["intended"];ex=x.get("executed") or {}
        qs=it.get("quotes") or [{"token_id":it.get("token_id"),"limit_price":it.get("limit_price")}]
        for q in qs:
            rows.append({"t":x["decided_at"],"token":q.get("token_id"),"price":q.get("limit_price"),"fills":ex.get("fill_count"),"status":ex.get("status"),"end":ex.get("terminal_reason"),"nq":len(qs)})
    pages+=1;cur=d.get("next_cursor")
    if pages%10==0: print("pages",pages,"rows",len(rows),d["attempts"][-1]["decided_at"] if d["attempts"] else None,flush=True)
    if not cur or not d["attempts"] or pages>400: break
json.dump({"since":S,"until":U,"rows":rows},open(D+"/attempts.json","w"))
print("pages",pages,"placed rows",len(rows))
