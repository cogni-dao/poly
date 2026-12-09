import sys, random; sys.path.insert(0, ".")
from replay import *
E=len(M)
K=0.006; SL=K*W_NOW; GM=2; T=60
def S(rows,peak): 
    s=summarize(rows,peak,E); return s
def fmt(s): return f"n={s['n']} follow {s['follow']:.1f}% w10(ent) {s['w10']:.1f} w10(all) {s['w10_all']:.2f} med {s['med']:.2f} p90 {s['p90']:.1f} partial {s['partial']} peak ${s['peak']:.0f}"

print(f"## chosen rule candidate: pinned ratio, causal gate gm={GM}, hold-off {T} min, k={K} (sleeve ${SL:,.0f} at W=${W_NOW:,.0f})")
rows,peak=evaluate("P_gate",SL,T_min=T,gm=GM); base=S(rows,peak); print("pinned     ",fmt(base))
rowsG,peakG=evaluate("G_gate",SL,T_min=T,gm=GM); print("global k(t)",fmt(S(rowsG,peakG)))
a={r["key"]:r for r in rows}; b={r["key"]:r for r in rowsG}
common=set(a)&set(b)
flip=[x for x in common if (abs(a[x]["gap"])<=10)!=(abs(b[x]["gap"])<=10)]
print("entered by one rule only:",len(set(a)^set(b)),"; same markets:",len(common),"; within10 status differs on",len(flip),"; max |gap diff| pp",max(abs(a[x]['gap']-b[x]['gap']) for x in common))
d=sorted(((abs(a[x]['gap']-b[x]['gap']),x,a[x]['rn1cost']) for x in common),reverse=True)[:3]; print("largest differences (pp, market, RN1 cost):",[(round(p,2),x,round(c)) for p,x,c in d])
print("entry delay min p50/p90:", st.median(r['entry_delay_min'] for r in rows), sorted(r['entry_delay_min'] for r in rows)[int(.9*(len(rows)-1))])

print("\n## delta (adverse entry price, per share, on every leg) at the candidate rule")
for dl in (-0.01,0.0,0.005,0.01,0.02,0.03,0.05):
    r,p=evaluate("P_gate",SL,T_min=T,gm=GM,delta=dl); print(f"delta {dl:+.3f}: ",fmt(S(r,p)))
print("\n## each leg misses with probability q (post-only at VWAP never fills), 20 seeds mean")
for q in (0.0,0.01,0.03,0.05,0.10,0.20):
    ws=[];ms=[];ps=[];ns=[]
    for sd in range(20):
        r,p=evaluate("P_gate",SL,T_min=T,gm=GM,miss_q=q,rng=random.Random(sd)); s=S(r,p); ws.append(s['w10']); ms.append(s['med']); ps.append(100*s['partial']/s['n']); ns.append(s['n'])
    print(f"q={q:.2f}: n~{st.mean(ns):.0f} within10(entered) {st.mean(ws):.1f}% (min {min(ws):.1f}) median|gap| {st.mean(ms):.2f} partial {st.mean(ps):.0f}%")

print("\n## catch-up share and capital for the candidate rule")
cu=tot=0.0
for key,(m,t0,fin,legs) in M.items():
    kfix=SL/W_day(t0); tent=gate_entry(legs,lambda t:kfix,T,GM)
    if tent is None: continue
    for g in legs:
        held,buys=leg_final(g,lambda t:kfix,kfix)
        for t,sh in buys:
            tot+=sh*g.u
            if t<tent: cu+=sh*g.u
print(f"share of our dollars bought at catch-up (RN1 shares bought before our entry): {100*cu/tot:.0f}%")
# RN1 own peak concurrent cost
ev=[]
for key,(m,t0,fin,legs) in M.items():
    for g in legs:
        for j in range(N): ev.append((g.times[j], g.S/N*g.u))
    ev.append((fin,-m["cost"]))
ev.sort(); cur=pk=0
for t,c in ev: cur+=c; pk=max(pk,cur)
print(f"RN1 peak concurrent cost basis over the 1726 finished markets: ${pk:,.0f} (k=1); at k={K}: ${K*pk:,.0f}")

print("\n## flagship actual entry price vs RN1 on shared tokens (7d eligible)")
fl=build_markets("flag")
diffs=[]
for key,fm in fl.items():
    if key not in M: continue
    rl={l["token"]:l for l in M[key][0]["legs"]}
    for l in fm["legs"]:
        if l["token"] in rl:
            diffs.append((l["cost"]/l["size"]-rl[l["token"]]["cost"]/rl[l["token"]]["size"], l["cost"]))
wsum=sum(c for _,c in diffs)
dd=sorted(x for x,_ in diffs); n=len(dd)
print(f"shared legs {n}; our unit cost minus RN1 unit cost: p10 {dd[int(.1*n)]:+.4f} p50 {dd[n//2]:+.4f} p90 {dd[int(.9*n)]:+.4f}; cost-weighted mean {sum(x*c for x,c in diffs)/wsum:+.4f}; share of legs we paid more {100*sum(x>0 for x in dd)/n:.0f}%")

print("\n## per-fill cohort floors: share of sampled RN1 fills whose scaled size clears the floor on its own")
for k in (0.00077,0.002,0.006,0.02,0.1):
    ok=sum(1 for t in tr if k*t["size"]>=floor_sh(min(max(t["price"],0.001),0.999)))
    print(f"k={k}: {100*ok/len(tr):.2f}% of {len(tr)} fills (median fill {st.median(t['size'] for t in tr):.1f} shares)")

print("\n## running-VWAP test: share of follow-up RN1 fills priced above its own running VWAP of the sampled fills so far")
legsfills=collections.defaultdict(list)
for t in tr: legsfills[t["token_id"]].append(t)
tot=above=0; ab2=0
for tok,fs in legsfills.items():
    fs.sort(key=lambda x:x["timestamp"]); cs=cp=0.0
    for i,f in enumerate(fs):
        if i>=2 and cs>0:
            vw=cp/cs; tot+=1; above+= f["price"]>vw+1e-9; ab2+= f["price"]>vw+0.01
        cs+=f["size"]; cp+=f["size"]*f["price"]
print(f"follow-up fills {tot}: above running VWAP {100*above/tot:.0f}%, above by more than 1c {100*ab2/tot:.0f}%")
