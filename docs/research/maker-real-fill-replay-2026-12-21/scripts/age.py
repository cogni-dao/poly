# T22: order age at fill from production's placed attempts.
import sys,os,json,math,bisect,calendar,time
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
A=json.load(open(Q.D+"/attempts.json"))
def ep(s): return calendar.timegm(time.strptime(s[:19],"%Y-%m-%dT%H:%M:%S"))+float("0."+(s[20:23] or "0"))
S=ep(A["since"]);U=ep(A["until"])
by=defaultdict(list)
for r in A["rows"]:
    if r["token"] is None or r["price"] is None: continue
    by[str(r["token"])].append((ep(r["t"]),round(float(r["price"]),4),r["fills"] or 0))
lives=[]
for k in by:
    by[k].sort()
    for a,b in zip(by[k],by[k][1:]): lives.append(b[0]-a[0])
lives.sort()
print("placed attempts %d on %d tokens; resting life to the next placement on the token: median %.1f s, p25 %.1f s, p75 %.1f s"%(len(A["rows"]),len(by),lives[len(lives)//2],lives[len(lives)//4],lives[3*len(lives)//4]))
B=("a under 5 s","b 5-30 s","c 30-120 s","d over 120 s")
cell=defaultdict(lambda:{"n":0,"sh":0.0,"m5":0.0,"sh30":0.0,"m30":0.0,"se":0.0,"ev":defaultdict(list)})
tot=0;un=0;chk=0;mt=0;ages=[]
for c,x in Q.conds.items():
    if Q.tape(c) is None: continue
    for r in x["rs"]:
        t=r["timestamp"]
        if not(S<=t<=U): continue
        tot+=1;i=r["outcome_index"];p=round(r["price"],4);s=r["size"]
        L=by.get(str(r.get("token_id")),[])
        j=bisect.bisect_right(L,(t+1.0,9,9))-1;age=None
        while j>=0 and t-L[j][0]<=3600:
            if abs(L[j][1]-p)<1e-9: age=max(0.0,t-L[j][0]);hit=L[j];break
            j-=1
        if age is None: un+=1;k="z unmatched"
        else:
            mt+=1;chk+=1 if hit[2]>=1 else 0;ages.append(age)
            k=B[0] if age<5 else B[1] if age<30 else B[2] if age<120 else B[3]
        m5=Q.mark(c,i,t+300);m30=Q.mark(c,i,t+1800)
        for kk in (k,"all in window"):
            C=cell[kk];C["n"]+=1;C["se"]+=s*(x["po"][i]-p);C["shs"]=C.get("shs",0)+s
            if m5 is not None: C["sh"]+=s;C["m5"]+=s*(m5-p);C["ev"][x["ev"]].append(100*(m5-p))
            if m30 is not None: C["sh30"]+=s;C["m30"]+=s*(m30-p)
ages.sort()
print("fills in window %d, matched %d, unmatched %d; matched attempts with a fill count of 1 or more: %d; median age %.1f s"%(tot,mt,un,chk,ages[len(ages)//2] if ages else float("nan")))
print("%-16s fills | m5 c/sh  m30 c/sh  settle c/sh | m5 per fill by event: mean t n"%"age")
for k in sorted(cell):
    C=cell[k];pe=[sum(v)/len(v) for v in C["ev"].values()];n=len(pe)
    m=sum(pe)/n if n else 0.0;sd=math.sqrt(sum((a-m)**2 for a in pe)/(n-1)) if n>1 else 0.0
    t=m/(sd/math.sqrt(n)) if sd>0 else 0.0
    print("%-16s %5d | %+6.2f %+8.2f %+10.2f | %+6.2f t%+5.2f n%d"%(k,C["n"],100*C["m5"]/max(1e-9,C["sh"]),100*C["m30"]/max(1e-9,C["sh30"]),100*C["se"]/max(1e-9,C["shs"]),m,t,n))
