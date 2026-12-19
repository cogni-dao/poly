import json,collections,math,sys
from evalsel import cat
from sim import t0
rows=json.load(open('rn1.json'));ms=json.load(open('rn1_mk.json'))
st=min(r['timestamp'] for r in rows)
per=collections.defaultdict(lambda:{"S":[0,0],"C":[0,0],"ts":[]})
for r in rows:
    if r['side']!='BUY': continue
    c=r['condition_id'].lower();p=per[c];i=int(r['outcome_index'])
    p["S"][i]+=r['size'];p["C"][i]+=r['usdc_size'] or r['size']*r['price'];p["ts"].append(r['timestamp'])
out=[]
for c,p in per.items():
    m=ms.get(c)
    if not m or not m.get('closed') or not m.get('sportsMarketType') or not m.get('gameStartTime'): continue
    try: op=[float(x) for x in json.loads(m['outcomePrices'])]
    except: continue
    if len(op)!=2 or not(max(op)>=0.99 or op==[0.5,0.5]): continue
    if t0(m)<st+12*3600: continue
    S,C=p["S"],p["C"];cost=sum(C)
    if cost<=0: continue
    net=S[0]*op[0]+S[1]*op[1]-cost
    mm=min(S);pairc=(C[0]/S[0]+C[1]/S[1]) if S[0] and S[1] else None
    sp=(m.get('slug') or '').split('-')[0]
    out.append(dict(cid=c,sport=sp,cat=cat(sp),type=m['sportsMarketType'],cost=cost,net=net,two=S[0]>0 and S[1]>0,pairs=mm,pairc=pairc,vol=m.get('volumeNum') or 0,
                    lag=(min(p['ts'])-t0(m))/60))
json.dump(out,open('rn1_cells.json','w'))
def tstat(v):
    n=len(v);
    if n<2:return 0
    mu=sum(v)/n;sd=math.sqrt(sum((x-mu)**2 for x in v)/(n-1));return mu/(sd/math.sqrt(n)) if sd else 0
def show(t,key,minn=30):
    g=collections.defaultdict(list)
    for o in out: g[key(o)].append(o)
    print(f"\n{t:26}{'n':>6}{'cost$':>10}{'net$':>9}{'roi%':>7}{'t_net':>7}{'two%':>6}{'paircost':>9}")
    for k in sorted(g,key=lambda k:-sum(o['cost'] for o in g[k])):
        v=g[k]
        if len(v)<minn: continue
        c=sum(o['cost'] for o in v);n=sum(o['net'] for o in v)
        pp=[o for o in v if o['pairc']];pc=sum(o['pairc']*o['pairs'] for o in pp)/max(1e-9,sum(o['pairs'] for o in pp))
        print(f"{str(k):26}{len(v):>6}{c:>10.0f}{n:>9.0f}{100*n/c:>7.2f}{tstat([o['net']/o['cost'] for o in v]):>7.2f}{100*sum(o['two'] for o in v)/len(v):>6.0f}{pc:>9.4f}")
show('ALL',lambda o:'all')
show('category',lambda o:o['cat'])
show('type',lambda o:o['type'] if o['type'] in ('moneyline','spreads','totals') else 'other')
show('cat:type',lambda o:o['cat']+':'+(o['type'] if o['type'] in ('moneyline','spreads','totals') else 'other'))
show('first fill vs start (min)',lambda o:'pre' if o['lag']<0 else ('0-30' if o['lag']<30 else ('30-60' if o['lag']<60 else ('60-90' if o['lag']<90 else '90+'))))
show('lifetime vol',lambda o:'<50k' if o['vol']<5e4 else ('50-250k' if o['vol']<2.5e5 else ('250k-1M' if o['vol']<1e6 else '1M+')))
