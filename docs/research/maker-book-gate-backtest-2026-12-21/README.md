# Book-state planner rules for maker fill quality: backtest (2026-12-21)

**No candidate passed. Four one-rule planner changes that read the book (queue imbalance, a falling mid, a thin best bid, rounding the bid toward the touch) leave the maker's simulated fills at −4.5 to −7.9 c a share at 5 minutes on the games they were not fitted on, against production's −5.3 c. Almost every simulated fill (358 of 366) comes from a print that trades through our price. A gate that reads the book 1 s before the print does not separate these fills. No paper arm is asked for on this evidence.**

Work item: [task.1791071222](https://poly.cognidao.org/work/items/task.1791071222). Strategy row: [poly-strategy-index](https://poly.cognidao.org/knowledge/poly-strategy-index) row 1, through [maker-experiment-board](https://poly.cognidao.org/knowledge/maker-experiment-board). Component: algorithm only ([poly-algorithm-principles-expert](https://poly.cognidao.org/knowledge/poly-algorithm-principles-expert) ONE_HOME). A backtest chooses an experiment. It never judges one ([poly-algo-experiments](https://poly.cognidao.org/knowledge/poly-algo-experiments)). The rules and both addenda are in `PREREGISTRATION.txt`. Each was written before the output it governs was read.

## Data and split

- 14 recorded games, 10 events, 2026-12-21 18:40Z to about 20:00Z (`capture-game.mjs`, read-only).
- The split is time-forward. FIT is the 10 first segments, starting 18:40Z. TEST is the 4 `-b` continuations, starting 19:14Z: cbb-applst-grmbst, cs2-buster-shad, dota2-spirit1-ic and nhl-wsh-tor. No candidate or threshold was fitted on TEST. The exception is K4, which was conceived after TEST was read (addendum 2), so TEST is not a clean holdout for it.
- Production is revision 43, config hash `sha256:0ff73d82…`. That is R plus `minHalfSpreadCents` 1, `pairSum` 0.98, `maxHedgePairSum` 0.05, `maxUnhedgedCostUsd` 2 and `inventoryCapShares` 5, with 5-share orders. The hash was recomputed here.

## Planner-level replay (`backtest.ts`): records n and decides nothing

This is the real `planTwoSidedQuotes` run through `planner-replay-lib` (queue-behind fill model). Each candidate is a wrapper that withholds one leg. The table is in `results-planner-level.txt`.

| Arm | FIT fills | TEST fills | TEST 60 s c/sh | TEST 300 s c/sh |
|---|---:|---:|---:|---:|
| Production config | 1 | 3 | −3.50 | −8.17 |
| Production with inventory throttles lifted (U) | 3 | 7 | −4.75 (n 6) | −8.50 (n 6) |

On nhl-wsh-tor-b under U, 2,037 quoted market-cycles placed 177 bids and got 1 fill. In a 1-tick book the v1 bid `floor(fair − 1 tick)` rests one tick behind the best bid, so it fills only on a print through the touch. With n under 10, no candidate can be read here.

## Powered read: every print that would fill production's bid (`fill-opportunity.ts`)

For each taker print the script finds the leg whose bid it hits. It reads that leg's book 1,000 ms before the print and sets the production bid `q = floor(mid·ticks − 1)/ticks`. The bid fills when the print is below `q`, or when the print is at `q` and larger than the displayed size there. Legs priced outside 0.20–0.80 or with a spread over 10 c are skipped. Markout is the leg's mid 60 s or 300 s later minus `q`. Each fill counts once. The results are in `results-b1.txt` (gates) and `results-k4.txt` (K4).

| Candidate (one rule) | Fitted on | FIT fills kept | FIT 300 s c/sh (n) | TEST fills kept | TEST 60 s c/sh (n) | TEST 300 s c/sh (n) | TEST 300 s by event (t, events) |
|---|---|---:|---:|---:|---:|---:|---:|
| **Production (0ff73d82)** | – | 134 | −6.25 (83) | 366 | −2.15 (352) | **−5.31 (333)** | −3.03 (−1.83, 4) |
| K1 queue-imbalance gate, withhold when bid share < 0.5 (FIT pick) | FIT | 49% | −5.53 (34) | 47% | −2.10 (159) | −7.89 (153) | −4.31 (−1.93, 4) |
| K2 downtick gate, withhold when mid is ≥ 0.5 tick under its 5 s median (FIT pick) | FIT | 81% | −6.20 (63) | 80% | −2.12 (289) | −4.50 (270) | −2.79 (−1.82, 4) |
| K3 thin-touch gate, withhold when best bid < S shares | FIT: no S keeps 30% | – | – | – | – | – | – |
| K4 round the bid toward the touch (`ceil` for `floor`) | conceived after TEST | 151 | −6.78 (89) | 450 | −2.17 (436) | −4.83 (413) | −2.42 (−1.72, 4) |

- **K2's gain on TEST is all one event.** It is cs2-buster-shad, at +0.80 c. The other three TEST events move 0.00 to +0.19 c. By the pre-registered rule the gain disappears without its best event. K2 also repeats T10, a velocity pause tested on 1,801 real production fills, which made no change ([real-fill replay](../maker-real-fill-replay-2026-12-21/README.md)).
- **K1 makes TEST worse** at θ 0.5. At θ 0.2 and 0.33 the effect differs from game to game.
- **K4 runs opposite ways in the two halves:** FIT −0.53 c, TEST +0.48 c, with no clean holdout.
- The fills are almost all sweeps. On TEST, 358 of 366 are prints through `q`, at −5.54 c at 300 s. The other 8 are at-level fills, at +4.00 c. cs2-buster-shad supplies 294 of the 333 TEST fills that have a 300 s mark.

## What this means

1. No single book-state leg rule tested here lifts 5-minute markout to or above 0. The best one does not survive dropping its best event. Nothing goes to a paper arm on this evidence.
2. In the model, the loss comes from which prints reach the bid: sweeps through it. The real-fill study found the same thing on the tape (T15: ours swept through −2.26 c, the average print +0.28 c). The book 1 s earlier does not predict a sweep, and the tape did not either (T10, T12, T18).
3. Calibration gap: the model's production fills read −5.3 to −6.3 c at 5 minutes, while production's real fills read −1.46 c (tape mark, 1,801 fills). The queue-behind model sees only sweeps. Real fills also come at our level, as the queue ahead cancels. The model's "no" is a chooser's no and is weak on size.
4. Next levers that do not repeat these tests: queue place (re-quote churn, [task.1791071209](https://poly.cognidao.org/work/items/task.1791071209)), and a fair value the book does not carry, such as external odds ([poly-strategy-index](https://poly.cognidao.org/knowledge/poly-strategy-index) row 3). Both need the strategist to rank them.

## Limits

- One evening, 10 events. TEST has 4 events, one of which (cs2) dominates. Every t is under 2.
- The fill model is queue-behind: our order never moves the book and a cancel never moves us up. The rules ignore inventory, pause and pair. The bid uses the latest mid, not the 5 s median.
- The planner-level replay has no power. The fill-opportunity read is a model of a bid, not the planner.

## Reproduce

```sh
C=/path/to/captures
pnpm exec tsx docs/research/maker-book-gate-backtest-2026-12-21/backtest.ts "$C"
pnpm exec tsx docs/research/maker-book-gate-backtest-2026-12-21/fill-opportunity.ts "$C"
PRICE=ceil pnpm exec tsx docs/research/maker-book-gate-backtest-2026-12-21/fill-opportunity.ts "$C"
```
