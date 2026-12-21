# Post hoc, descriptive: what sits between a bid and its same-price re-placement (from pullall.py decisions).
import sys,json,collections,calendar,time
d=json.load(open(sys.argv[1]+"/decisions.json"))
def ep(s): return calendar.timegm(time.strptime(s[:19],"%Y-%m-%dT%H:%M:%S"))+float("0."+(s[20:23] or "0"))
rows=sorted(d["rows"],key=lambda r:r["t"])
print("decisions %d, %s to %s"%(len(rows),d["since"],d["until"]))
c=collections.Counter((r["o"],r["r"]) for r in rows);n=len(rows)
print("by decision:",", ".join("%s/%s %d (%.0f%%)"%(k[0],k[1],v,100*v/n) for k,v in c.most_common(9)))
bym=collections.defaultdict(list)
for r in rows: bym[r["m"]].append((ep(r["t"]),r))
tot=0;same=0;cause=collections.Counter();first=collections.Counter()
for m,v in bym.items():
    last={}  # token -> (time, price, index, status)
    for idx,(t,r) in enumerate(v):
        if r["o"]!="placed": continue
        for tok,px in r["q"]:
            if tok in last and t-last[tok][0]<=300:
                tot+=1
                if px==last[tok][1] and last[tok][3] not in ("filled","partial"):
                    same+=1
                    between=[x[1] for x in v[last[tok][2]+1:idx]]
                    sk=[x["r"] for x in between if x["o"]!="placed"]
                    pl=[x for x in between if x["o"]=="placed"]
                    if sk: first[sk[0]]+=1;cause["a refusal in between: "+"+".join(sorted(set(sk)))]+=1
                    elif pl: cause["only other placements in between (this leg not quoted)"]+=1
                    else: cause["nothing in between; earlier bid ended "+str(r and v[last[tok][2]][1]["end"])]+=1
            last[tok]=(t,px,idx,r["st"])
print("consecutive quotes on a token within 5 min: %d; same price, earlier bid not filled: %d (%.0f%%)"%(tot,same,100*same/max(1,tot)))
print("first refusal after the earlier bid:",", ".join("%s %d (%.0f%%)"%(k,v,100*v/max(1,same)) for k,v in first.most_common(8)))
for k,v in cause.most_common(12): print("  %5d (%.0f%%) %s"%(v,100*v/max(1,same),k))
