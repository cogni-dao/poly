# T21: the model maker's fills on our conditions, same scores as ours.
import sys,os,json,math,bisect
from collections import defaultdict,Counter
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
R=json.load(open(Q.D+"/rn1.json"));W=R["wallet"].lower()
def st(d,S):
    v=[d[e] for e in d if e in S];n=len(v)
    if n<2: return (sum(v)/n if n else 0.0,n,0.0)
    m=sum(v)/n;sd=math.sqrt(sum((a-m)**2 for a in v)/(n-1))
    return (m,n,m/(sd/math.sqrt(n)) if sd>0 else 0.0)
ours=defaultdict(list)
for c,x,i,p,s,t in Q.fills(("actual",)): ours[(c,i)].append((t,p))
for k in ours: ours[k].sort()
cnt=Counter();sets={"a all maker buys":[],"b within 10 min of ours, same leg":[]}
dist=[];vs=[]
for c,rows in R["rows"].items():
    if c not in Q.conds: continue
    x=Q.conds[c];T=Q.tape(c)
    if T is None: continue
    ts,tr,_=T
    mine=set()
    for z in tr:
        if (z.get("proxy_wallet") or "").lower()==W: mine.add((z["timestamp"],z["outcome_index"],round(z["price"],4),z["side"]))
    for r in rows:
        if r["type"]!="TRADE": cnt["non-trade "+str(r["type"])]+=1;continue
        if r["side"]!="BUY": cnt["sell"]+=1;continue
        t=r["timestamp"];i=r["outcome_index"];p=r["price"];s=r["size"]
        if t<x["first"]-600: cnt["before window"]+=1;continue
        if (t,i,round(p,4),"BUY") in mine: cnt["taker buy (on tape)"]+=1;continue
        cnt["maker buy"]+=1
        m5=Q.mark(c,i,t+300);m30=Q.mark(c,i,t+1800);pre=Q.mark(c,i,t-5)
        row=(x["ev"],s,p,m5,m30,x["po"][i])
        sets["a all maker buys"].append(row)
        if pre is not None: dist.append(100*(p-pre))
        o=ours.get((c,i))
        if o:
            k=bisect.bisect_left(o,(t-600,0));near=[q for (tt,q) in o[k:] if tt<=t+600]
            if near:
                sets["b within 10 min of ours, same leg"].append(row)
                vs.append(100*(p-sum(near)/len(near)))
print("rows by class:",dict(cnt))
def med(v): v=sorted(v);return v[len(v)//2] if v else float("nan")
print("model fill price minus tape mark 5 s earlier: mean %+.2f c median %+.2f c n %d"%(sum(dist)/max(1,len(dist)),med(dist),len(dist)))
print("model fill price minus our fill price, same leg within 10 min: mean %+.2f c median %+.2f c n %d"%(sum(vs)/max(1,len(vs)),med(vs),len(vs)))
print("%-36s fills   shares | per share: m5  m30  settle c | per fill m5 c: all | FIT mean t n | TEST mean t n"%"set")
for name,rows in sets.items():
    sh=sum(r[1] for r in rows if r[3] is not None)
    m5=sum(r[1]*(r[3]-r[2]) for r in rows if r[3] is not None)
    sh30=sum(r[1] for r in rows if r[4] is not None);m30=sum(r[1]*(r[4]-r[2]) for r in rows if r[4] is not None)
    shs=sum(r[1] for r in rows);se=sum(r[1]*(r[5]-r[2]) for r in rows)
    ev=defaultdict(list)
    for r in rows:
        if r[3] is not None: ev[r[0]].append(100*(r[3]-r[2]))
    pe={k:sum(v)/len(v) for k,v in ev.items()};allv=[a for v in ev.values() for a in v]
    f=st(pe,Q.FIT);u=st(pe,Q.TEST)
    print("%-36s %5d %8.0f | %+6.2f %+6.2f %+6.2f | %+6.2f | %+6.2f t%+5.2f n%d | %+6.2f t%+5.2f n%d"%(name,len(rows),shs,100*m5/max(1,sh),100*m30/max(1,sh30),100*se/max(1,shs),sum(allv)/max(1,len(allv)),f[0],f[2],f[1],u[0],u[2],u[1]))
# ours on the conditions the model also traded, per fill
ev=defaultdict(list);rc=set(c for c,v in R["rows"].items() if v)
for c,x,i,p,s,t in Q.fills(("actual",)):
    if c not in rc: continue
    m=Q.mark(c,i,t+300)
    if m is not None: ev[x["ev"]].append(100*(m-p))
pe={k:sum(v)/len(v) for k,v in ev.items()};allv=[a for v in ev.values() for a in v];f=st(pe,Q.FIT);u=st(pe,Q.TEST)
print("%-36s %5d          | per fill m5 %+6.2f | %+6.2f t%+5.2f n%d | %+6.2f t%+5.2f n%d"%("ours, conditions the model traded",len(allv),sum(allv)/max(1,len(allv)),f[0],f[2],f[1],u[0],u[2],u[1]))
# USD per event (events with a fill), event-clustered t, by half: m5, m30, settle
def usd(rows,idx):
    d=defaultdict(float)
    for r in rows:
        if r[idx] is not None: d[r[0]]+=r[1]*(r[idx]-r[2])
    return d
print("%-36s score  | all usd | FIT mean usd/event t n | TEST mean usd/event t n"%"set")
orow=[(x["ev"],s,p,Q.mark(c,i,t+300),Q.mark(c,i,t+1800),x["po"][i]) for c,x,i,p,s,t in Q.fills(("actual",)) if c in rc]
for name,rows in list(sets.items())+[("ours, conditions the model traded",orow)]:
    for lab,idx in (("m5",3),("m30",4),("settle",5)):
        d=usd(rows,idx);f=st(d,Q.FIT);u=st(d,Q.TEST)
        print("%-36s %-6s | %+10.2f | %+9.2f t%+5.2f n%d | %+9.2f t%+5.2f n%d"%(name,lab,sum(d.values()),f[0],f[2],f[1],u[0],u[2],u[1]))
