# story.5055 power arithmetic (2026-12-21). Events for the checklist e-process (threshold 44, equal-weight grid of bets
# 0.1..0.5, difference clipped at +-B) to pass when the true mean per-event difference is DELTA and its SD is SD.
# Two units, never mixed:
#  markout: cents a share of 5-minute markout; inputs from T22 of docs/research/maker-real-fill-replay-2026-12-21
#           (67 events, per-fill mean by event -2.27 c, t -3.45 -> event SD 5.39 c; two independent arms: 7.62 c).
#           A lower bound: markout is never proof (quant-proof-checklist step 8).
#  settled: USDC net per event, the unit of the Continuous read (poly-algo-experiments). Inputs from T0 per-event settled net
#           of the same folder: FIT -0.091/event t -0.19 (n 140), TEST -0.456 t -1.23 (n 141) -> event SD 5.67 and 4.40, pooled
#           about 5.0 USDC; two independent arms: 7.1 USDC.
# Usage (pure python, seed 5055): python3 power_eprocess.py DELTA SD B PATHS NEVENTS
#   markout 2 c:   python3 power_eprocess.py 2 7.62 20 1500 700
#   settled 0.58:  python3 power_eprocess.py 0.58 7.1 20 1000 1000
import math
import random
import sys

random.seed(5055)


def run(delta, sd, bound, paths, n_events, grid=(0.1, 0.2, 0.3, 0.4, 0.5), thr=44.0):
    hits = []
    for _ in range(paths):
        lw = [0.0] * len(grid)
        hit = None
        for t in range(1, n_events + 1):
            d = max(-bound, min(bound, random.gauss(delta, sd))) / bound
            for i, lam in enumerate(grid):
                lw[i] += math.log1p(lam * d)
            if sum(math.exp(x) for x in lw) / len(grid) >= thr:
                hit = t
                break
        hits.append(hit)
    return hits


if __name__ == "__main__":
    delta, sd, bound = float(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
    paths, n_events = int(sys.argv[4]), int(sys.argv[5])
    h = run(delta, sd, bound, paths, n_events)
    marks = [n for n in (50, 100, 150, 250, 305, 400, 600, 700, 924, 1000) if n <= n_events]
    print("delta", delta, "sd", sd, "bound", bound, "paths", paths)
    print(", ".join("%d:%.2f" % (n, sum(1 for x in h if x is not None and x <= n) / paths) for n in marks))
