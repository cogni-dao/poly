# Descriptive follow-up to pre-reg 7 (NOT part of its verdict): event-bootstrap CIs for the race and stall cells.
import runpy,sys
sys.argv=['stale.py','../rf','tape_*.jsonl','stall.json']
import io,contextlib
buf=io.StringIO()
with contextlib.redirect_stdout(buf): g=runpy.run_path('stale.py')
M=g['M']; pooled=g['pooled']; boot=g['boot_diff']; FIT=g['FIT']
for name,A,B in [("race - no race",[f for f in M if f['race']],[f for f in M if not f['race']]),
                 ("stall - no stall",[f for f in M if f['stall']],[f for f in M if not f['stall']]),
                 ("race&stall - neither",[f for f in M if f['race'] and f['stall']],[f for f in M if not f['race'] and not f['stall']])]:
    a,na=pooled(A); b,nb=pooled(B); lo,hi=boot(A,B)
    h=[]
    for inh in (lambda f:f['e'] in FIT, lambda f:f['e'] not in FIT):
        x,_=pooled([f for f in A if inh(f)]); y,_=pooled([f for f in B if inh(f)]); h.append(round(x-y,2))
    print(f"{name}: {a:+.2f} (n {na}) vs {b:+.2f} (n {nb}); diff {a-b:+.2f}, 95% CI [{lo:+.2f}, {hi:+.2f}]; halves {h}")
x,n=pooled([f for f in M if not f['race'] and not f['stall']]); print(f"no race and no stall: {x:+.2f} c/sh, n {n}")
