# Pre-registration 5 (task.1791071222 rev 12). One run; no refit after TEST.
import json,sys,math,collections,datetime as dt
import os; sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../../maker-market-type-2026-12-19/scripts')); from pnl import load
rows=load('prod.json','prod_mk.json')
fills=json.load(open('prod.json'))
first_px={}
for r in sorted(fills,key=lambda r:r['timestamp']):
    if r.get('side')!='BUY': continue
    c=r['condition_id'].lower(); first_px.setdefault(c,r['price'])
iso=lambda ts:dt.datetime.fromtimestamp(ts,dt.timezone.utc)
LO=dt.datetime(2026,12,5,tzinfo=dt.timezone.utc); HI=dt.datetime(2026,12,22,tzinfo=dt.timezone.utc); SPLIT=dt.datetime(2026,12,17,tzinfo=dt.timezone.utc)
def start(o):
    s=o.get('start')
    if not s: return None
    s=s.replace(' ','T').replace('+00','+00:00') if '+' in s and ':' not in s[-5:] else s.replace(' ','T')
    if s.endswith('Z'): s=s[:-1]+'+00:00'
    try: return dt.datetime.fromisoformat(s)
    except Exception: return None
data=[]
for o in rows:
    f=iso(o['first'])
    if not (LO<=f<HI): continue
    st=start(o)
    off=(f-st).total_seconds()/60 if st else None
    f3='na' if off is None else ('<0' if off<0 else '0-30' if off<30 else '30-60' if off<60 else '>=60')
    p=first_px.get(o['cid']); f4='na' if p is None else ('<0.30' if p<0.30 else '0.30-0.70' if p<=0.70 else '>0.70')
    h=f.hour; f5='0-6' if h<6 else '6-12' if h<12 else '12-18' if h<18 else '18-24'
    data.append(dict(net=o['pnl'],fit=f<SPLIT,f1=o['sport'],f2=o['type'],f3=f3,f4=f4,f5=f5))
FIT=[d for d in data if d['fit']]; TEST=[d for d in data if not d['fit']]
def stats(v):
    n=len(v); mu=sum(v)/n if n else 0
    sd=math.sqrt(sum((x-mu)**2 for x in v)/(n-1)) if n>1 else 0
    return n,mu,(mu/(sd/math.sqrt(n)) if sd>0 else 0),sd
print('markets',len(data),'FIT',len(FIT),'TEST',len(TEST))
drop=[]
for f in ['f1','f2','f3','f4','f5']:
    for lvl in sorted({d[f] for d in FIT}):
        n,mu,t,_=stats([d['net'] for d in FIT if d[f]==lvl])
        if n>=15 and mu<0 and t<=-1.0: drop.append((f,lvl,n,round(mu,3),round(t,2)))
print('DROPPED LEVELS (FIT):',drop)
D={(f,l) for f,l,*_ in drop}
kept=[d['net'] for d in TEST if not any((f,d[f]) in D for f in ['f1','f2','f3','f4','f5'])]
dropped=[d['net'] for d in TEST if any((f,d[f]) in D for f in ['f1','f2','f3','f4','f5'])]
nk,mk,tk,sk=stats(kept); nd,md,td,sd=stats(dropped)
welch=(mk-md)/math.sqrt(sk**2/nk+sd**2/nd) if nk>1 and nd>1 else 0
alln,allmu,allt,_=stats([d['net'] for d in TEST])
print(f'TEST all n {alln} mean {allmu:.3f} total {sum(d["net"] for d in TEST):.2f}')
print(f'TEST kept n {nk} mean {mk:.3f} t {tk:.2f} total {sum(kept):.2f}')
print(f'TEST dropped n {nd} mean {md:.3f} t {td:.2f} total {sum(dropped):.2f}  share dropped {100*nd/alln:.1f}%')
print(f'kept-dropped diff {mk-md:.3f} Welch t {welch:.2f}')
if nd<20 or nk<30: print('VERDICT: n too small')
else: print('VERDICT:', 'PASS' if (mk>=0 and mk-md>0 and welch>=2.0) else 'FAIL', '(a) kept>=0:',mk>=0,'(b) diff>0 & t>=2:', mk-md>0 and welch>=2.0)
