import json,sys,os,concurrent.futures as cf
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from pull import get
import tapes
pm=json.load(open("pm.json")); fills=json.load(open("fills.json"))
first={}
for r in fills:
    c=r["condition_id"].lower(); first[c]=min(first.get(c,1e12),r["timestamp"])
cids=[o["cid"] for o in pm]
def fee(c):
    try:
        d=get(f"https://clob.polymarket.com/clob-markets/{c}")
        return c,d.get("fd") if isinstance(d,dict) else None
    except Exception as e: return c,"ERR "+str(e)[:60]
def tape(c):
    try: return c,tapes.fetch(c,int(first[c])-600)
    except Exception as e: return c,"ERR "+str(e)[:80]
os.makedirs("tapes",exist_ok=True)
with cf.ThreadPoolExecutor(6) as ex:
    fees=dict(ex.map(fee,cids))
json.dump(fees,open("fees.json","w"))
import collections; print(collections.Counter(json.dumps(v,sort_keys=True) for v in fees.values()).most_common(8))
with cf.ThreadPoolExecutor(6) as ex:
    res=list(ex.map(tape,cids))
print(sum(1 for _,r in res if str(r).startswith("ERR")),"errors", [r for r in res if str(r[1]).startswith("ERR")][:3])
