# story.5055 power arithmetic (2026-12-21): events for the checklist e-process (threshold 44, grid bets, unit clipped at +-20 c) to pass,
# for a 1 c and a 2 c change in the mean per-event 5-minute markout. Inputs: T22 of docs/research/maker-real-fill-replay-2026-12-21
# (67 events, per-fill mean by event -2.27 c, t -3.45 -> event sd 5.39 c; paired-difference sd for two independent arms 7.62 c).
# Pure python, seed 5055: python3 power_eprocess.py
import random,math
random.seed(5055)
def run(delta,sd,B,paths,N,grid=(0.1,0.2,0.3,0.4,0.5),thr=44.0):
    hits=[]
    for _ in range(paths):
        lw=[0.0]*len(grid);hit=None
        for t in range(1,N+1):
            d=max(-B,min(B,random.gauss(delta,sd)))/B
            for i,l in enumerate(grid): lw[i]+=math.log1p(l*d)
            if sum(math.exp(x) for x in lw)/len(grid)>=thr: hit=t;break
        hits.append(hit)
    return hits
sd1=2.27*math.sqrt(67)/3.45
sdd=math.sqrt(2)*sd1
print("event sd %.2f c, paired-diff sd (independent) %.2f c"%(sd1,sdd))
for delta in (0,1,2):
    h=run(delta,sdd,20.0,1500,700)
    r=[(n,sum(1 for x in h if x is not None and x<=n)/len(h)) for n in (50,100,150,250,400,600,700)]
    pas=sorted(x for x in h if x is not None)
    print("delta %d c: "%delta,"pass by n:",", ".join("%d:%.2f"%x for x in r),"median n among passers",pas[len(pas)//2] if pas else None)
