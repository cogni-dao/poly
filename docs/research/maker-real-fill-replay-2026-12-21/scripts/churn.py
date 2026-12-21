# Post hoc, descriptive: how often production re-places a bid at the same price (from T22's placed attempts).
import sys,json,collections,calendar,time
d=json.load(open(sys.argv[1]+"/attempts.json"))
def ep(s): return calendar.timegm(time.strptime(s[:19],"%Y-%m-%dT%H:%M:%S"))+float("0."+(s[20:23] or "0"))
by=collections.defaultdict(list)
for r in d["rows"]:
    if r["token"] and r["price"] is not None: by[r["token"]].append((ep(r["t"]),float(r["price"]),r["status"],r["end"]))
same=collections.Counter();alln=collections.Counter();gaps=collections.defaultdict(list);mv=collections.Counter()
for k,v in by.items():
    v.sort()
    for a,b in zip(v,v[1:]):
        if b[0]-a[0]>300: continue
        key=(str(a[2]),str(a[3]));alln[key]+=1;mv[min(5,round(abs(b[1]-a[1])*100))]+=1
        if abs(b[1]-a[1])<1e-9 and a[2] not in ("filled","partial"): same[key]+=1;gaps[key].append(b[0]-a[0])
tot=sum(alln.values());st=sum(same.values())
print("quotes %d on %d tokens, %s to %s"%(len(d["rows"]),len(by),d["since"],d["until"]))
print("consecutive quotes on a token within 5 min: %d; price change in cents (5 = 5 or more): %s"%(tot,{k:"%.0f%%"%(100*v/tot) for k,v in sorted(mv.items())}))
print("same price, earlier bid not filled: %d (%.0f%%)"%(st,100*st/tot))
for k,n in same.most_common(8):
    g=sorted(gaps[k]);print("  earlier bid ended %-38s same-price re-place %5d of %5d (%.0f%%), median gap %.1f s"%("/".join(k),n,alln[k],100*n/alln[k],g[len(g)//2]))
