# Book-state planner rules for maker fill quality: backtest (2026-12-21)

**No candidate passed. Four one-rule planner changes that read the book were read on the TEST games: queue imbalance, a falling mid, a thin best bid, and rounding the bid toward the touch. K4 has no clean holdout. All four leave the maker's simulated fills at −1.9 to −4.5 c a share at 5 minutes, against production's −3.25 c. K1, the queue-imbalance gate, comes closest and is still below 0. No paper arm is asked for on this evidence.**

Work item: [task.1791071222](https://poly.cognidao.org/work/items/task.1791071222). Strategy row: [poly-strategy-index](https://poly.cognidao.org/knowledge/poly-strategy-index) row 1, through [maker-experiment-board](https://poly.cognidao.org/knowledge/maker-experiment-board). Component: algorithm only ([poly-algorithm-principles-expert](https://poly.cognidao.org/knowledge/poly-algorithm-principles-expert) ONE_HOME).

A backtest chooses an experiment and never judges one ([poly-algo-experiments](https://poly.cognidao.org/knowledge/poly-algo-experiments)). Rules and addenda 1 to 3 are in `PREREGISTRATION.txt`. Each was written before the output it governs was read; addendum 3 is a counting correction made after review.

## Data and split

- 14 recorded games from 10 events, 2026-12-21 18:40Z to about 20:00Z (`capture-game.mjs`, read-only).
- The split is time-forward. FIT is the 10 first segments, from 18:40Z. TEST is the 4 `-b` continuations, from 19:14Z: cbb-applst-grmbst, cs2-buster-shad, dota2-spirit1-ic and nhl-wsh-tor.
- No candidate or threshold was fitted on TEST. K4 is the exception: it was conceived after TEST was read (addendum 2).
- Production is revision 43, config hash `sha256:0ff73d82…`, recomputed here. That is R with `minHalfSpreadCents` 1, `pairSum` 0.98, `maxHedgePairSum` 0.05, `maxUnhedgedCostUsd` 2 and `inventoryCapShares` 5, with 5-share orders.

## Planner-level replay (`backtest.ts`): records n and decides nothing

This run uses the real `planTwoSidedQuotes` through `planner-replay-lib` (queue-behind fill model). Each candidate is a wrapper that withholds one leg. Results are in `results-planner-level.txt`.

| Arm | FIT fills | TEST fills | TEST 60 s c/sh | TEST 300 s c/sh |
|---|---:|---:|---:|---:|
| Production config | 1 | 3 | −3.50 | −8.17 |
| Production with inventory throttles lifted (U) | 3 | 7 | −4.75 (n 6) | −8.50 (n 6) |

On nhl-wsh-tor-b under U, 2,037 quoted market-cycles placed 177 bids (planner intents) and got 1 fill (`diag.ts`, `results-diag.txt`). In a 1-tick book the v1 bid `floor(fair − 1 tick)` rests one tick behind the best bid. It fills only when a print trades through the touch. With n under 10, no candidate can be read here.

## Fill-opportunity read (`fill-opportunity.ts`)

For each taker print, the script finds the leg whose bid it hits and reads that leg's book 1,000 ms before.

- **Bid:** production's bid is `q = floor(mid·ticks − 1)/ticks`.
- **Fill:** the bid fills when the print is below `q`, or at `q` and larger than the displayed size there.
- **Skips:** legs outside 0.20–0.80, or with a spread over 10 c, are skipped.
- **Dedupe:** one fill per leg per 5 s, since a resting bid fills once (addendum 3).
- **Markout:** the leg's mid 60 s or 300 s later, minus `q`.

Primary results are in `results-b1-dedupe.txt` and `results-k4-dedupe.txt`. The first, undeduplicated read is in `results-b1.txt` and `results-k4.txt` (`DEDUPE=0`).

| Candidate (one rule) | Picked on | FIT fills kept | FIT 300 s c/sh (n) | TEST fills kept | TEST 60 s c/sh (n) | TEST 300 s c/sh (n) | TEST 300 s by event (t, events) |
|---|---|---:|---:|---:|---:|---:|---:|
| **Production (0ff73d82)** | – | 39 | −5.22 (30) | 85 | −1.69 (83) | **−3.25 (81)** | −2.72 (−3.01, 4) |
| K1 queue-imbalance gate, withhold when bid share < 0.5 | FIT | 49% | −5.18 (14) | 54% | −1.15 (44) | −1.94 (43) | −2.72 (−1.48, 4) |
| K2 downtick gate, withhold when mid ≥ 0.5 tick under its 5 s median | FIT | 82% | −4.60 (24) | 80% | −1.64 (67) | −3.18 (65) | −3.27 (−2.27, 4) |
| K3 thin-touch gate, withhold when best bid < 50 shares | FIT (only S keeping ≥ 30%) | 31% | −5.75 (12) | 31% | −1.62 (26) | −4.52 (25) | −3.29 (−1.89, 4) |
| K4 round the bid toward the touch (`ceil` for `floor`) | conceived after TEST | 46 | −5.97 (32) | 101 | −1.73 (99) | −2.97 (97) | −2.26 (−2.41, 4) |

- **K1** has the largest TEST gain: +1.3 c pooled, positive on 3 of 4 events (cs2 +1.42, dota2 +0.08, nhl +1.50 on 2 fills, applst −3.00). It is still below 0 at both horizons and unchanged by event (−2.72 against −2.72). On FIT it is level with production (−5.18 against −5.22). Without dedupe it reads worse than production on TEST (−7.89 against −5.31). This is direction at most; it does not pass.
- **K2** is within 0.1 c of production on TEST.
- **K3** is worse on both halves.
- **K4** goes opposite ways in the two halves and has no clean holdout. K4 combined with K3 was seen in `results-k4*.txt`; it was not pre-registered and is not a candidate.
- **Fill type:** most fills trade through `q`. On TEST 80 of 85 are through-prints at −3.93 c at 300 s; the other 5 are at-level at +7.10 c. cs2-buster-shad supplies 67 of the 81 TEST 300 s marks.

## What this means

1. No single book-state leg rule tested here lifts 5-minute markout to or above 0. Nothing goes to a paper arm on this evidence.
2. In the model, the loss comes from which prints reach the bid: prints through it. That matches the real-fill study's tape (T15: our swept fills −2.26 c, the average print +0.28 c).
3. Calibration gap: the model reads production at −3.3 to −5.2 c at 5 minutes, while production's 1,801 real fills read −1.46 c. The queue-behind rule fills an at-level bid only after the whole displayed queue trades, so it over-weights sweeps. On real fills, 504 of 1,801 were swept within 2 s. This model cannot value queue place; that needs the queue-position paper engine or real fills.

## Limits

- One evening and 10 events. TEST has 4 events, and cs2 dominates it. Every |t| is under 3.1.
- The fill model is queue-behind: our order never moves the book, and a cancel never moves us up. The rules ignore inventory, pause and pair constraints. The bid uses the latest mid, not the 5 s median.
- The K2 median is taken over book-change snapshots, not weighted by time. `backtest.ts` uses the planner's `bookHistory` instead.
- The first read after a `gap` can use a snapshot from before the gap.
- Dedupe runs before the gates: when a gate withholds the first print in a 5 s window, the later prints in that window are already gone, which slightly understates gated n.
- The planner-level replay has no power. The fill-opportunity read models a bid, not the planner.

## Reproduce

```sh
C=/path/to/captures; D=docs/research/maker-book-gate-backtest-2026-12-21
pnpm exec tsx $D/backtest.ts "$C"
pnpm exec tsx $D/fill-opportunity.ts "$C"                      # dedupe (primary)
PRICE=ceil pnpm exec tsx $D/fill-opportunity.ts "$C"
DEDUPE=0 pnpm exec tsx $D/fill-opportunity.ts "$C"             # first read
pnpm exec tsx $D/diag.ts "$C/nhl-wsh-tor-2026-12-21-b.jsonl"
```
