# Queue-place trial T23: schedule whole-game captures by a fixed rule. No orders, no credentials, public endpoints only.
# Usage: python3 -I schedule_captures.py REPO_DIR OUT_DIR STOP_ISO   (REPO_DIR holds scripts/quant/capture-game.mjs)
# Rule (PREREGISTRATION.txt): event slug prefix in PREFIXES; the event's moneyline market has volume24hr >= MIN_VOL when the
# game is first seen inside the horizon; gameStartTime is after now + LEAD and at most HORIZON ahead. One capture per event,
# started LEAD before the scheduled start, hard stop 5 h, size cap 800 MB. No new capture is scheduled after STOP_ISO.
import sys,os,json,time,subprocess,urllib.request,urllib.parse,datetime
REPO,OUT,STOP=sys.argv[1],sys.argv[2],sys.argv[3]
PREFIXES=("nba","nhl","nfl","cbb","cwbb","cs2","dota2")
MIN_VOL=10_000.0;LEAD=600;HORIZON=9*3600;REFRESH=1800
UA={"User-Agent":"Mozilla/5.0 research","Accept":"application/json"}
os.makedirs(OUT,exist_ok=True)
STATE=os.path.join(OUT,"schedule_state.json")
state=json.load(open(STATE)) if os.path.exists(STATE) else {}
def save():
    if os.environ.get('DRY'): return
    json.dump(state,open(STATE,"w"),indent=1,sort_keys=True)
def get(u):
    for i in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=40) as r: return json.load(r)
        except Exception as e: err=e;time.sleep(2+3*i)
    raise err
def iso(s): return datetime.datetime.fromisoformat(s.replace("Z","+00:00").replace(" ","T")).timestamp() if len(s)>10 else 0
def games(now):
    lo=datetime.datetime.fromtimestamp(now,datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    hi=datetime.datetime.fromtimestamp(now+HORIZON+86400,datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    seen={}
    for off in range(0,3000,50):
        ms=get("https://gamma-api.polymarket.com/markets?"+urllib.parse.urlencode({"closed":"false","sports_market_types":"moneyline","limit":"50","offset":str(off),"end_date_min":lo,"end_date_max":hi}))
        for m in ms:
            ev=(m.get("events") or [{}])[0].get("slug")
            g=m.get("gameStartTime")
            if not ev or not g or not ev.startswith(tuple(p+"-" for p in PREFIXES)): continue
            gs=iso(g)
            if now+LEAD<gs<=now+HORIZON: seen[ev]=(gs,float(m.get("volume24hr") or 0))
        if len(ms)<50: break
    return seen
last=0
print("scheduler up",time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime()),"stop",STOP,flush=True)
stop=iso(STOP)
while True:
    now=time.time()
    if now-last>=REFRESH and now<stop:
        last=now
        try:
            for ev,(gs,vol) in games(now).items():
                if ev in state or vol<MIN_VOL: continue
                state[ev]={"gameStart":gs,"vol24h":vol,"seenAt":now,"launchAt":gs-LEAD,"pid":None,"out":os.path.join(OUT,ev+".jsonl")}
                print("scheduled",ev,"start",time.strftime("%H:%MZ",time.gmtime(gs)),"vol",round(vol),flush=True)
            save()
        except Exception as e: print("refresh failed",repr(e),flush=True)
    if os.environ.get("DRY"): print("dry run: no launch"); break
    for ev,s in state.items():
        if s["pid"] is None and now>=s["launchAt"] and now<s["gameStart"]:
            log=open(os.path.join(OUT,ev+".log"),"ab")
            p=subprocess.Popen(["node","scripts/quant/capture-game.mjs","--event",ev,"--markets","4","--max-hours","5","--max-mb","800","--out",s["out"]],cwd=REPO,stdout=log,stderr=log,start_new_session=True)
            s["pid"]=p.pid;s["launchedAt"]=now;print("launched",ev,"pid",p.pid,flush=True);save()
        elif s["pid"] is None and now>=s["gameStart"]: s["pid"]=-1;s["note"]="missed start";print("missed",ev,flush=True);save()
    if now>stop and all(s["pid"] is not None for s in state.values()): break
    time.sleep(30)
print("scheduler done",flush=True)
