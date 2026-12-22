# Page production maker decisions (recent-attempts) for one window. Key from .env.cogni, never printed.
import json,sys,time,urllib.parse,urllib.request
K=[l.split('=',1)[1].strip() for l in open('/Users/derek/conductor/workspaces/poly/bamako/.env.cogni') if l.startswith('COGNI_NODE_API_KEY=')][-1]
BA='2aa53f4c-65bd-40af-8b53-b41722e39d4f'
def get(q):
    url='https://poly.cognidao.org/api/v1/poly/account/recent-attempts?'+urllib.parse.urlencode(q)
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url,headers={'Authorization':'Bearer '+K,'User-Agent':'poly-research/1.0','Accept':'application/json'}),timeout=120) as r: return json.load(r)
        except Exception as e: err=e; time.sleep(2+3*i)
    raise err
def pull(since,until,out):
    q={'billing_account_id':BA,'limit':200,'since':since,'until':until}; n=0
    with open(out,'a') as f:
        while True:
            d=get(q)
            for a in d.get('attempts',[]): f.write(json.dumps(a)+'\n')
            n+=len(d.get('attempts',[]))
            if not d.get('next_cursor'): return n
            q['cursor']=d['next_cursor']; q['captured_at']=d['captured_at']
if __name__=='__main__':
    t=time.time(); print(pull(sys.argv[1],sys.argv[2],sys.argv[3]),'rows',round(time.time()-t,1),'s')
