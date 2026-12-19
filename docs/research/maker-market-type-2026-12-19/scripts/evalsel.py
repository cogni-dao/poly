import json,math,collections,sys
from sim import load,simulate,features,t0
SOCCER={'ukr1','sea','egy1','lal','isp','tur','epl','ucl','aus','fl1','bun','col1','nor','por','cze1','hr1','tur2','bl2','es2','fpd','itsb','ere','gtm','rou1','acle','mar1','uel','serc','arg','mex','mls','bel1','spl','jap','fr2','el1','el2','elc','efl','idn1','bol1','sui','ja2','aut','ned2','pt2','gre1','aze1','isr','uae1','scop','pol','ecu1','cde','cafcl','bl3','hun','uwcl','aseanc','col','cdr','itc','nlc','ptc'}
def cat(s):
    if s.startswith('setka'): return 'tabletennis'
    if s in SOCCER: return 'soccer'
    if s in {'cs2','dota2','val','lol','codmw'}: return 'esports'
    if s in {'atp','wta','itf'}: return 'tennis'
    if s in {'nba','cbb','nfl','nhl','cfb','cwbb','euroleague','bkcba','bkkbl','bknbl','bkligend'}: return s if s in {'nba','cbb','nfl','nhl','cfb'} else 'otherbball'
    return 'other'
def run(kw,ids,ms):
    out=[]
    for cid in ids:
        x=load(cid)
        if not x or x[0]: continue
        m=ms[cid]; s=simulate(m,x[1],**kw)
        if not s or s['fills']==0: continue
        f=features(m,x[1]); sp=m['slug'].split('-')[0]
        out.append(dict(cid=cid,sport=sp,cat=cat(sp),type=m.get('sportsMarketType'),vol=m.get('volumeNum') or 0,**s,**f))
    return out
def tstat(v):
    n=len(v)
    if n<2: return 0
    mu=sum(v)/n; sd=math.sqrt(sum((x-mu)**2 for x in v)/(n-1)); return mu/(sd/math.sqrt(n)) if sd else 0
def show(title,rows,key):
    g=collections.defaultdict(list)
    for o in rows: g[key(o)].append(o)
    print(f"\n{title:24}{'n':>5}{'fills':>6}{'cost':>8}{'pnl':>8}{'roi%':>7}{'t':>6}{'two%':>6}")
    for k in sorted(g,key=str):
        v=g[k];c=sum(o['cost'] for o in v);p=sum(o['pnl'] for o in v)
        print(f"{str(k):24}{len(v):>5}{sum(o['fills'] for o in v):>6}{c:>8.0f}{p:>8.1f}{100*p/c:>7.1f}{tstat([o['pnl'] for o in v]):>6.2f}{100*sum(o['two'] for o in v)/len(v):>6.0f}")
if __name__=="__main__":
    ms=json.load(open('all_mk.json'));ids=[l.strip() for l in open('ids.txt') if l.strip()]
    kw=json.loads(sys.argv[1]) if len(sys.argv)>1 else {}
    rows=run(kw,ids,ms); json.dump(rows,open('eval_rows.json','w'))
    show('ALL',rows,lambda o:'all')
    show('category',rows,lambda o:o['cat'])
    show('type',rows,lambda o:o['type'] if o['type'] in ('moneyline','spreads','totals') else 'other')
    show('mid0 dist from .5',rows,lambda o:None if o['mid0'] is None else round(abs(o['mid0']-.5),1))
    show('pre-start $ (1h)',rows,lambda o:'<1k' if o['pre_usd']<1e3 else ('1-10k' if o['pre_usd']<1e4 else ('10-50k' if o['pre_usd']<5e4 else '50k+')))
    show('lifetime vol',rows,lambda o:'<50k' if o['vol']<5e4 else ('50-250k' if o['vol']<2.5e5 else ('250k-1M' if o['vol']<1e6 else '1M+')))
