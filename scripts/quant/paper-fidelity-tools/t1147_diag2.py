import sys, json, asyncio, importlib.util
sys.dont_write_bytecode=True
spec=importlib.util.spec_from_file_location("r","/Users/derek/conductor/workspaces/poly/port-moresby/.context/tmp/t1147_replay.py"); R=importlib.util.module_from_spec(spec); spec.loader.exec_module(R)
from pathlib import Path
side=Path(R.SIDECAR_CANDIDATES[0]); sys.path.insert(0,str(side))
import paper_engine as pe
NS=R.NS
OFF=float(sys.argv[1]) if len(sys.argv)>1 else 0.5
QP = (sys.argv[2]!="noqp") if len(sys.argv)>2 else True
CLOCK=float(sys.argv[3]) if len(sys.argv)>3 else 0.0
start,end=R.parse_rfc3339("2026-12-20T05:50:00Z"),R.parse_rfc3339("2026-12-20T06:24:00Z")
ev,_=R.fetch_hosted(start,end)
orders,boots,gaps=R.build_orders(ev,end)
print("hosted feed_gap at", [R.iso(g) for g in gaps], "boots",[(R.iso(b),i) for b,i in boots])
tape=R.load_tape(".context/captures/w5/cs2-kaz1-ltu-2026-12-20.jsonl")
import os; want=os.environ["WANT"].split(",")
feed=R.make_feed(tape,side)
recs={r["condition_id"].lower():r for r in tape["meta"].values()}
async def source(c,d): return recs[c.lower()]
venue=pe.Venue(feed,source,boot_id="r",queue_position=QP); feed.attach(venue)
loop=asyncio.new_event_loop()
o0=orders[want[0]]; cid=feed.cid_of[o0["token"]]
m=loop.run_until_complete(venue.market(cid,R.Budget())); feed.subscribe(list(m.iids)); venue.subscribed.add(cid)
tok=o0["token"]; iid=m.iid_for_token(tok); comp=m.complement(iid)
print("token",tok[-8:],"iid",iid,"comp",comp)
log=[]
orig_trade=venue.on_trade
cur={"win":None}
def on_trade(t):
    w=cur["win"]
    if w and w[0]<=feed.now_ns()<=w[1]:
        log.append(("trade",feed.now_ns()/NS,str(t.instrument_id)[-12:],t.price.as_double(),t.size.as_double(),t.aggressor_side.name,t.instrument_id==iid))
    orig_trade(t)
venue.on_trade=on_trade
orig_d=venue.on_deltas
def on_deltas(d):
    w=cur["win"]
    if w and w[0]<=feed.now_ns()<=w[1] and d.instrument_id in (iid,comp):
        for x in d.deltas:
            if x.order is not None:
                log.append(("delta",feed.now_ns()/NS,"tok" if d.instrument_id==iid else "comp",x.action.name,x.order.side.name,x.order.price.as_double(),x.order.size.as_double()))
    orig_d(d)
venue.on_deltas=on_deltas
POS={}
orig_run=pe.AccountEngine.run
def run(self,data):
    before={k:p.filled_shares for k,p in self.orders.items()}
    orig_run(self,data)
    for k,p in self.orders.items():
        if p.filled_shares>before.get(k,0):
            print("  >>> FILL TRIGGER batch at",R.iso(feed.now_ns()/NS),"fill_px",p.filled_notional/p.filled_shares)
            for d in data:
                if hasattr(d,'price') and hasattr(d,'aggressor_side'):
                    print("      TradeTick",str(d.instrument_id)[-3:],d.price.as_double(),d.size.as_double(),d.aggressor_side.name,d.trade_id.value)
                else:
                    print("      ",type(d).__name__,[(x.action.name,x.order.side.name if x.order else None,x.order.price.as_double() if x.order else None,x.order.size.as_double() if x.order else None) for x in getattr(d,'deltas',[])][:8])
pe.AccountEngine.run=run
for oid in sorted(want,key=lambda k:orders[k]['t_place']):
    o=orders[oid]
    tp=int((o["t_place"]+CLOCK+OFF)*NS); tc=int(((end if (__import__("os").environ.get("LOSTCANCEL") and not oid.endswith("-9")) else (o["t_cancel"] or o["t_boot_end"]))+CLOCK+OFF)*NS)
    feed.play_until(tp)
    acct=venue.get_or_create(oid,10000.0)
    venue.prepare(acct,m)
    log.clear(); cur["win"]=(tp,tc)
    # snapshot of book at placement
    b=feed.book(iid); eng_b=feed.book(iid)
    px=o["price"]
    lv=[(l.price.as_double(),l.size()) for l in eng_b.bids()[:6]]
    la=[(l.price.as_double(),l.size()) for l in eng_b.asks()[:3]]
    po=acct.place(instrument=feed.instrument(iid),side="BUY",size_usdc=o["size_usdc"],limit_price=px,post_only=True,client_order_id="x",market_id=cid,token_id=tok,outcome="",now_iso="")
    nt=acct.engine.cache.order(po.nt_client_order_id)
    print(f"\n== {oid} place={R.iso(tp/NS)} cancel={R.iso(tc/NS)} px={px} qty={po.original_size}")
    print(" shared-feed bids at place:",lv," asks:",la)
    # queue position from NT matching engine
    me=acct.engine.kernel.exec_engine if False else None
    feed.play_until(tc)
    print(" replay fill_ts:",[R.iso(t/NS) for t in po.fill_ts],"filled",po.filled_shares,"status",po.status)
    ft=po.fill_ts[0]/NS if po.fill_ts else None
    for l in log:
        if ft is None or abs(l[1]-ft)<3 or l[0]=="trade":
            print("  ",l[0],R.iso(l[1]),*l[2:])
    acct.cancel(po)
