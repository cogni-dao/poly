import json,random,collections,sys,os
TTL=os.environ.get("TTL","120"); B=int(os.environ.get("B","2000"))
rows=json.load(open(f"data/rows_ttl{TTL}{os.environ.get("TAG","")}.json"))
if os.environ.get("NOFALLBACK"): rows=[r for r in rows if r["src"]!="fallback"]
SIZE=3.5; ORD=10
def summ(rs,rule):
    f=[r for r in rs if r[rule]]; u=[r for r in rs if not r[rule]]
    mean=lambda xs:sum(xs)/len(xs) if xs else float("nan")
    out=dict(n=len(rs),nf=len(f),nu=len(u),
      f_win=mean([r["win"] for r in f]),f_px=mean([r["L"] for r in f]),f_ret=mean([r["mret"] for r in f]),
      f_tret=mean([r["tret"] for r in f]),
      u_win=mean([r["win"] for r in u]),u_px=mean([r["A"] for r in u]),u_tret=mean([r["tret"] for r in u]),
      t_win=mean([r["win"] for r in rs]),t_px=mean([r["A"] for r in rs]),t_ret=mean([r["tret"] for r in rs]),t_ret_nofee=mean([r["tret_nofee"] for r in rs]),
      fee=mean([r["feeps"]/r["A"] for r in rs]),rn1=mean([r["rn1ret"] for r in rs]))
    out["fill"]=len(f)/len(rs) if rs else float("nan")
    out["D_attempt"]=out["t_ret"]-out["fill"]*(out["f_ret"] if f else 0)   # taker minus maker, per $ attempted
    out["D_deployed"]=out["t_ret"]-out["f_ret"]                          # per $ deployed
    return out
def boot(rs,rule,keys):
    ev=collections.defaultdict(list)
    for r in rs: ev[r["event"]].append(r)
    evs=list(ev); random.seed(7); res={k:[] for k in keys}
    for _ in range(B):
        s=[r for e in random.choices(evs,k=len(evs)) for r in ev[e]]
        o=summ(s,rule)
        for k in keys: res[k].append(o[k])
    ci={}
    for k,v in res.items():
        v=sorted(x for x in v if x==x); ci[k]=(v[int(.025*len(v))],v[int(.975*len(v))]) if v else (None,None)
    return ci
K=["f_ret","u_win","t_ret","D_attempt","D_deployed","fill","f_win","u_tret","f_tret"]
print(f"TTL={TTL}s rows={len(rows)} events={len({r['event'] for r in rows})} days={sorted(collections.Counter(r['day'] for r in rows).items())}")
for rule in ["strict","touch"]:
    o=summ(rows,rule); ci=boot(rows,rule,K)
    print(f"\n== {rule}")
    print(f" maker-filled n={o['nf']} win={o['f_win']:.3f} px={o['f_px']:.3f} ret={o['f_ret']:+.4f} CI{ci['f_ret'][0]:+.4f},{ci['f_ret'][1]:+.4f} (taker ret same bids {o['f_tret']:+.4f})")
    print(f" maker-unfilled n={o['nu']} win={o['u_win']:.3f} CI{ci['u_win'][0]:.3f},{ci['u_win'][1]:.3f} askpx={o['u_px']:.3f} taker ret={o["u_tret"]:+.4f} CI{ci["u_tret"][0]:+.4f},{ci["u_tret"][1]:+.4f}")
    print(f" taker-all n={o['n']} win={o['t_win']:.3f} px={o['t_px']:.3f} ret={o['t_ret']:+.4f} CI{ci['t_ret'][0]:+.4f},{ci['t_ret'][1]:+.4f} nofee={o['t_ret_nofee']:+.4f} fee/$={o['fee']:.4f} rn1ret={o['rn1']:+.4f}")
    print(f" fill={o['fill']:.3f} CI{ci['fill'][0]:.3f},{ci['fill'][1]:.3f}  D_deployed(taker-maker per $ deployed)={o['D_deployed']:+.4f} CI{ci['D_deployed'][0]:+.4f},{ci['D_deployed'][1]:+.4f}")
    print(f" D_attempt(per $ ordered)={o['D_attempt']:+.4f} CI{ci['D_attempt'][0]:+.4f},{ci['D_attempt'][1]:+.4f} => per day ${SIZE*ORD*o['D_attempt']:+.2f} CI {SIZE*ORD*ci['D_attempt'][0]:+.2f},{SIZE*ORD*ci['D_attempt'][1]:+.2f} (10 x $3.50)")
    print(f" per-day P&L: taker ${SIZE*ORD*o['t_ret']:+.2f}  maker ${SIZE*ORD*o['fill']*o['f_ret']:+.2f}")
    if os.environ.get("CAT"):
      for c in ["NBA","CS2","tennis","soccer","other"]:
        rs=[r for r in rows if r["cat"]==c]
        if len(rs)<5: continue
        oc=summ(rs,rule); cc=boot(rs,rule,["D_attempt","f_ret","t_ret"])
        print(f"   {c:7s} n={oc['n']:4d} fill={oc['fill']:.2f} mk_ret={oc['f_ret']:+.3f} [{cc['f_ret'][0]:+.3f},{cc['f_ret'][1]:+.3f}] tk_ret={oc['t_ret']:+.3f} [{cc['t_ret'][0]:+.3f},{cc['t_ret'][1]:+.3f}] D_att={oc['D_attempt']:+.3f} [{cc['D_attempt'][0]:+.3f},{cc['D_attempt'][1]:+.3f}] unf_win={oc['u_win']:.2f}")
