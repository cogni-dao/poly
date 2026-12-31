import json,random,collections,math
R=json.load(open("tox_rows.json")); random.seed(7)
T=lambda o:o["type"] if o["type"] in("moneyline","spreads","totals") else "other"
def boot(rows,key="ret",B=2000):
    ev=collections.defaultdict(list)
    for o in rows: ev[o["event"]].append(o)
    E=list(ev.values()); stats=[]
    for _ in range(B):
        s=[o for _ in E for o in random.choice(E)]
        stats.append(sum(o[key] for o in s)/len(s))
    stats.sort(); mu=sum(o[key] for o in rows)/len(rows)
    return mu,stats[int(.025*B)],stats[int(.975*B)],len(E)
def show(title,keyf,minn=25):
    g=collections.defaultdict(list)
    for o in R: g[keyf(o)].append(o)
    print(f"\n{title:22}{'mkts':>5}{'evts':>5}  settle-edge%  [95% CI]        5min-markout% [95% CI]   bal")
    for k in sorted(g,key=lambda k:-len(g[k])):
        v=g[k]
        if len(v)<minn: continue
        a=boot(v,"ret"); b=boot(v,"ret5")
        print(f"{str(k):22}{len(v):>5}{a[3]:>5}  {100*a[0]:+6.2f} [{100*a[1]:+6.2f},{100*a[2]:+6.2f}]   {100*b[0]:+6.2f} [{100*b[1]:+6.2f},{100*b[2]:+6.2f}]  {sum(o['bal'] for o in v)/len(v):.2f}")
show("ALL",lambda o:"all")
show("type",T)
show("sport",lambda o:o["sport"],40)
show("sport:type",lambda o:o["sport"]+":"+T(o),25)
show("mid at start",lambda o:"%.1f-%.1f"%(min(int(max(o['m0'],1-o['m0'])*10),9)/10,min(int(max(o['m0'],1-o['m0'])*10),9)/10+.1))
show("pre-start $ (1h)",lambda o:"<1k" if o["pre_usd"]<1e3 else "1-10k" if o["pre_usd"]<1e4 else "10-50k" if o["pre_usd"]<5e4 else "50k+")
show("in-window prints",lambda o:"<20" if o["n"]<20 else "20-100" if o["n"]<100 else "100-400" if o["n"]<400 else "400+")
show("pre-start range",lambda o:"na" if o["pre_rng"] is None else "<2c" if o["pre_rng"]<.02 else "2-5c" if o["pre_rng"]<.05 else "5c+")
# within-event paired: ML vs totals / spreads in same event
ev=collections.defaultdict(dict)
for o in R: ev[o["event"]].setdefault(T(o),[]).append(o)
for other in ("totals","spreads"):
    d5=[];ds=[]
    for e,g in ev.items():
        if "moneyline" in g and other in g:
            ml=sum(o["ret"] for o in g["moneyline"])/len(g["moneyline"]); ln=sum(o["ret"] for o in g[other])/len(g[other])
            ml5=sum(o["ret5"] for o in g["moneyline"])/len(g["moneyline"]); ln5=sum(o["ret5"] for o in g[other])/len(g[other])
            ds.append(ml-ln); d5.append(ml5-ln5)
    def ci(v):
        bs=sorted(sum(random.choice(v) for _ in v)/len(v) for _ in range(2000)); return sum(v)/len(v),bs[50],bs[1950]
    a=ci(ds); b=ci(d5)
    print(f"\nPAIRED same event ML minus {other}: events={len(ds)} settle {100*a[0]:+.2f} [{100*a[1]:+.2f},{100*a[2]:+.2f}]  5min {100*b[0]:+.2f} [{100*b[1]:+.2f},{100*b[2]:+.2f}]")
