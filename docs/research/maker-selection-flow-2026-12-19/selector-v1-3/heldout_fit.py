# Fit balance vs pre-start-flow weights on week 1, test on week 2 (each market once, luck-unadjusted + luck-adjusted).
import json,math,random,collections,datetime
R=json.load(open("tox_rows.json")); ms=json.load(open("../sel/all_mk.json")); random.seed(3)
def st(c):
    s=ms[c]["gameStartTime"].replace(" ","T"); s=s+":00" if s.endswith("+00") else s
    return datetime.datetime.fromisoformat(s)
for o in R:
    o["d"]=st(o["cid"]); o["cen"]=4*o["m0"]*(1-o["m0"]); o["flow"]=math.log10(1+o["pre_usd"])
    o["fav_won"]= (o["m0"]>=.5)  # placeholder, unused
med=sorted(o["d"] for o in R)[len(R)//2]
H1=[o for o in R if o["d"]<med]; H2=[o for o in R if o["d"]>=med]
def pick_edge(S,a,b,frac=.5):
    # rank within calendar day, keep top frac; return mean edge of picks and of rest
    by=collections.defaultdict(list)
    for o in S: by[o["d"].date()].append(o)
    P=[];Q=[]
    for g in by.values():
        g=sorted(g,key=lambda o:-(a*o["cen"]+b*o["flow"])); k=max(1,int(len(g)*frac)); P+=g[:k]; Q+=g[k:]
    m=lambda v:100*sum(o["ret"] for o in v)/len(v)
    return m(P),m(Q),P
grid=[(a,b) for a in (0,0.5,1,2,4,8) for b in (0,0.25,0.5,1,2)]
res=sorted(((pick_edge(H1,a,b)[0],a,b) for a,b in grid if a or b),reverse=True)
print("week-1 top 5 (pick edge %, a=centrality weight, b=log10 pre$ weight):",[(round(e,2),a,b) for e,a,b in res[:5]])
def ci(P,Q):
    ev=collections.defaultdict(list)
    for o in P: ev[o["event"]].append(("p",o))
    for o in Q: ev[o["event"]].append(("q",o))
    E=list(ev.values()); bs=[]
    for _ in range(1000):
        s=[x for _ in E for x in random.choice(E)]
        p=[o["ret"] for t,o in s if t=="p"]; q=[o["ret"] for t,o in s if t=="q"]
        if p and q: bs.append(100*(sum(p)/len(p)-sum(q)/len(q)))
    bs.sort(); return bs[25],bs[975]
for e,a,b in res[:1]+[(0,1,0),(0,0,1)]:
    p,q,P=pick_edge(H2,a,b); Pset={id(o) for o in P}; Q=[o for o in H2 if id(o) not in Pset]
    lo,hi=ci(P,Q)
    print(f"week-2 test a={a} b={b}: picks {p:+.2f}% vs rest {q:+.2f}%  gap {p-q:+.2f} [{lo:+.2f},{hi:+.2f}]  n={len(P)}/{len(Q)}")
