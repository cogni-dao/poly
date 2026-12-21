import sys,math,json
import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__))); DATA=sys.argv[1] if len(sys.argv)>1 else "data"; sys.argv=[sys.argv[0],DATA]
import replay as R
from collections import defaultdict
conds=R.conds;FIT=R.FIT;TEST=R.TEST
bands=[(0,0.2),(0.2,0.3),(0.3,0.4),(0.4,0.5),(0.5,0.6),(0.6,0.7),(0.7,0.8),(0.8,1.01)]
def tab(title,pick):
    print("==",title)
    print("band        fills  cost    net     roc%   | FIT net  roc%  | TEST net  roc%  | events  t(ev)  ex3   win%  avgP")
    for lo,hi in bands:
        pe=defaultdict(float);c=[0,0,0];n=[0,0,0];k=0;w=0;ps=0
        for cid,x in conds.items():
            h=1 if x["ev"] in FIT else 2
            for r in pick(x):
                p=r["price"]
                if not(lo<=p<hi): continue
                s=r["size"];i=r["outcome_index"];g=s*(x["po"][i]-p)
                pe[x["ev"]]+=g;c[0]+=s*p;n[0]+=g;c[h]+=s*p;n[h]+=g;k+=1;w+=s*x["po"][i];ps+=s
        v=list(pe.values());m=len(v)
        if m<2: print("%.1f-%.1f few"%(lo,hi));continue
        mu=sum(v)/m;sd=math.sqrt(sum((a-mu)**2 for a in v)/(m-1));t=mu/(sd/math.sqrt(m)) if sd else 0
        print("%.2f-%.2f  %5d %7.2f %+7.2f %+6.1f | %+7.2f %+6.1f | %+7.2f %+6.1f | %4d %+6.2f %+7.2f %5.1f %5.3f"%(lo,hi,k,c[0],n[0],100*n[0]/c[0],n[1],100*n[1]/c[1] if c[1] else 0,n[2],100*n[2]/c[2] if c[2] else 0,m,t,sum(sorted(v)[:-3]),100*w/ps,c[0]/ps))
tab("A. every real fill, held to settlement",lambda x:x["rs"])
tab("B. first real fill of each condition only (true flat-state entries)",lambda x:x["rs"][:1])
def firstleg(x):
    i0=x["rs"][0]["outcome_index"];out=[];s=0
    for r in x["rs"]:
        if r["outcome_index"]!=i0: break
        out.append(r)
    return out
tab("C. first-leg run before any other-leg fill",firstleg)
tab("D. B on moneyline only",lambda x:x["rs"][:1] if x["typ"]=="moneyline" else [])
tab("E. B on non-moneyline",lambda x:x["rs"][:1] if x["typ"]!="moneyline" else [])
# pooled favorite vs longshot on B, by day
import datetime
print("== F. first fills: favorite (>=0.60) vs longshot (<=0.40) net by UTC day")
day=defaultdict(lambda:[0,0,0,0])
for cid,x in conds.items():
    r=x["rs"][0];p=r["price"];g=r["size"]*(x["po"][r["outcome_index"]]-p);d=datetime.datetime.fromtimestamp(r["timestamp"],datetime.UTC).strftime("%m-%d")
    if p>=0.6: day[d][0]+=g;day[d][1]+=1
    elif p<=0.4: day[d][2]+=g;day[d][3]+=1
for d in sorted(day): print(d,"fav %+7.2f n %3d | long %+7.2f n %3d"%tuple(day[d]))
from collections import Counter
print("types",Counter(x["typ"] for x in conds.values()).most_common(8))
