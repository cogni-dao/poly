import json,time,urllib.request,urllib.parse,datetime
UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
def get(u):
    err=None
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=40) as r: return json.load(r)
        except Exception as e: err=e; time.sleep(1+2*i)
    raise err
def parse_ts(s):
    s=s.replace(" ","T")
    if s.endswith("+00"): s+=":00"
    if s.endswith("Z"): s=s[:-1]+"+00:00"
    return int(datetime.datetime.fromisoformat(s).timestamp())
def t0(m): return parse_ts(m["gameStartTime"])
def event_of(m): return ((m.get("events") or [{}])[0].get("slug")) or m.get("slug")
