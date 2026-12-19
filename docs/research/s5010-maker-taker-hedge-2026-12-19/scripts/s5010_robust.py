import json,gzip,collections,sys,os
sys.argv=[sys.argv[0]]
exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),"s5010.py")).read().split("WS=[0,60,300]")[0])
# Robustness: (a) hedge every fill at once; (b) opening shares only, asks revealed after tau only
def ask_mode(ev,tau,p,mode):
    after=[(ts,a) for ts,a in ev if tau<=ts<=tau+120]
    if after: ts0=after[0][0]; return min(a for ts,a in after if ts==ts0),"after"
    if mode=="after_only": return None,"none"
    before=[(ts,a) for ts,a in ev if tau-120<=ts<tau]
    if before: return before[-1][1],"before"
    return min(0.99,1-p+0.01),"fallback"
A=B=Bw=0; nB=0; actual=0; perfill=0; nf=0
for c,rows in by.items():
    rows.sort(key=lambda r:r["timestamp"]); op=[float(x) for x in json.loads(mk[c]["outcomePrices"])]; r_=fees[c]["r"]; ev=reveals(c)
    actual+=sum(op[f["outcome_index"]]*f["size"]-f["price"]*f["size"] for f in rows)
    for f in rows:
        i=f["outcome_index"]; a,_=ask_mode(ev[1-i],f["timestamp"]+5,f["price"],"all")
        perfill+=f["size"]*(1-f["price"]-a-fee(a,r_)); nf+=f["size"]
    q={0:[],1:[]}
    for f in rows:
        i=int(f["outcome_index"]); s=f["size"]
        while s>1e-9 and q[1-i]:
            L=q[1-i][0]; m_=min(s,L["rem"]); L["segs"].append((f["timestamp"],f["price"],m_)); L["rem"]-=m_; s-=m_
            if L["rem"]<=1e-9: q[1-i].pop(0)
        if s>1e-9: q[i].append({"t":f["timestamp"],"p":f["price"],"leg":i,"sh":s,"rem":s,"segs":[]}); 
        # note: lots tracked via q only for open; recompute below
    # opening lots, after-only asks
    q={0:[],1:[]}; lots=[]
    for f in rows:
        i=int(f["outcome_index"]); s=f["size"]
        while s>1e-9 and q[1-i]:
            L=q[1-i][0]; m_=min(s,L["rem"]); L["segs"].append((f["timestamp"],f["price"],m_)); L["rem"]-=m_; s-=m_
            if L["rem"]<=1e-9: q[1-i].pop(0)
        if s>1e-9: L={"t":f["timestamp"],"p":f["price"],"leg":i,"sh":s,"rem":s,"segs":[]}; q[i].append(L); lots.append(L)
    for L in lots:
        a,src_=ask_mode(ev[1-L["leg"]],L["t"]+5,L["p"],"after_only")
        if a is None: continue
        w=sum((1-L["p"]-pc)*sh for _,pc,sh in L["segs"])+L["rem"]*(op[L["leg"]]-L["p"])
        t=L["sh"]*(1-L["p"]-a-fee(a,r_))
        B+=t; Bw+=w; nB+=L["sh"]
print(f"(a) hedge every fill at once: take {perfill:.2f} vs actual {actual:.2f} -> diff {perfill-actual:.2f} on {nf:.0f} shares")
print(f"(b) opening shares with an ask revealed after t+5s only: n {nB:.0f} sh, take {B:.2f} vs wait {Bw:.2f} -> diff {B-Bw:.2f} ({100*(B-Bw)/nB:.2f}c/sh)")
