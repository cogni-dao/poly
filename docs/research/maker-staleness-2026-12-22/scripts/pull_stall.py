# Stall minutes from production logs via the operator log proxy (key from .env.cogni, never printed).
import json,time,urllib.parse,urllib.request,datetime as dt
K=[l.split('=',1)[1].strip() for l in open('/Users/derek/conductor/workspaces/poly/bamako/.env.cogni') if l.startswith('COGNI_OPERATOR_API_KEY=')][-1]
def q(s,e,query):
    u='https://cognidao.org/api/v1/nodes/poly/observability/logs?'+urllib.parse.urlencode({'env':'production','start':s.strftime('%Y-%m-%dT%H:%M:%SZ'),'end':e.strftime('%Y-%m-%dT%H:%M:%SZ'),'query':query,'limit':1000})
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(u,headers={'Authorization':'Bearer '+K,'User-Agent':'poly-research/1.0'}),timeout=90) as r: return json.load(r)
        except Exception as ex: err=ex; time.sleep(2+3*i)
    raise err
mins=set(); capped=0
def walk(s,e,query,step):
    global capped
    t=s
    while t<e:
        u=min(t+step,e); d=q(t,u,query); L=d.get('lines',[])
        if len(L)>=1000 and step>dt.timedelta(minutes=2):
            walk(t,u,query,step/6)
        else:
            if len(L)>=1000: capped+=1
            for x in L:
                try: mins.add(int(dt.datetime.fromisoformat(json.loads(x['line'])['time'].replace('Z','+00:00')).timestamp())//60*60)
                except Exception: pass
        t=u
A=dt.datetime(2026,12,8,tzinfo=dt.timezone.utc); B=dt.datetime(2026,12,21,19,tzinfo=dt.timezone.utc)
walk(A,B,'|= "event_loop_delay" | json | event_loop_delay_max_ms >= 1000',dt.timedelta(hours=12))
n1=len(mins)
walk(dt.datetime(2026,12,16,tzinfo=dt.timezone.utc),B,'|= "service_read_db_wait_ms" | json | service_read_db_wait_ms >= 1000',dt.timedelta(hours=2))
json.dump({'minutes':sorted(mins),'covered_from':int(A.timestamp()),'loop_minutes':n1,'read_wait_from':'2026-12-16','capped_chunks':capped},open('stall.json','w'))
print('stall minutes',len(mins),'loop-only',n1,'capped chunks',capped)
