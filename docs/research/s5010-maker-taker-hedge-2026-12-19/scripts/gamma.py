import json,sys,urllib.parse
from pull import get
def markets(cids):
    out={}
    cids=list(cids)
    for i in range(0,len(cids),20):
        chunk=cids[i:i+20]
        q=urllib.parse.urlencode([("condition_ids",c) for c in chunk]+[("limit","100")])
        for m in get("https://gamma-api.polymarket.com/markets?"+q):
            out[m["conditionId"].lower()]=m
        # closed markets may need closed=true
        missing=[c for c in chunk if c.lower() not in out]
        if missing:
            q=urllib.parse.urlencode([("condition_ids",c) for c in missing]+[("closed","true"),("limit","100")])
            for m in get("https://gamma-api.polymarket.com/markets?"+q):
                out[m["conditionId"].lower()]=m
    return out
if __name__=="__main__":
    rows=json.load(open(sys.argv[1]))
    cids={r["condition_id"].lower() for r in rows}
    ms=markets(cids)
    json.dump(ms,open(sys.argv[2],"w"))
    print(len(cids),len(ms))
