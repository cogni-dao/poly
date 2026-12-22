# Does public information before a maker fill predict its 5-minute markout? (2026-12-22)

**No. None of the 9 pre-registered cells passed. Every cell leaves the kept fills below 0 at 5 minutes in both halves (−0.89 to −2.62 c a share). The best cell keeps only fills with no net selling into our leg over the prior 60 s. On the later half of events it lifts the per-event markout by +0.32 c (t +2.12, 144 events, uncorrected across 9 cells, so direction only), but it stays at −0.89 c and falls back to −1.34 c without its 3 best events. This is a clean "no" for a fair value built from the tape, the complement token, the sibling markets or jump timing.**

Work item: [task.1791071222](https://poly.cognidao.org/work/items/task.1791071222). The rules are in `PREREGISTRATION.txt`, which was written before any output was read and is also recorded on the item. A backtest chooses an experiment; it never judges one ([poly-algo-experiments](https://poly.cognidao.org/knowledge/poly-algo-experiments)).

## Data

- **Fills.** Every BUY fill of the production maker wallet in the 12.9 days to 2026-12-21 18:21:55Z, pulled with PR #648's `pull.py` and `pulltapes.py`. 1,820 fills on 392 conditions are resolved. The pre-registration expected 1,801 fills on 383 conditions; 19 more fills on 9 more conditions have resolved since PR #648's pull.
- **Siblings.** Sibling moneyline and spread tapes for all 288 events came from `scripts/pullsib.py` (2,376 new tapes pulled; `results.txt` counts 2,694 moneyline and spread sibling entries with a tape).
- **Split.** Events are ordered by first fill. FIT is the 144 older events and TEST the 144 newer. TEST was read once.
- **Baseline.** All fills: FIT −1.54 c a share (n 1,065), TEST −1.33 c (n 755).

## Table (`results.txt`)

The columns are: share of fills the cell keeps; share-weighted 5-minute markout of the kept fills; per-event mean of kept minus actual, with its t; and the kept markout without the 3 best events.

| Cell (keep the fill when…) | FIT kept | FIT c/sh | FIT gain (t) | TEST kept | TEST c/sh | TEST gain (t) | TEST ex-best-3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| F1 net taker flow into our leg over 60 s ≥ 0 | 67% | −1.28 | +0.37 (0.96) | 67% | −0.89 | +0.32 (2.12) | −1.34 |
| F1 … over 300 s ≥ 0 | 53% | −1.92 | −0.23 | 56% | −1.54 | −0.23 | −1.87 |
| F2 our leg's tape drift over 60 s ≥ 0 | 69% | −1.38 | −0.29 | 71% | −1.43 | +0.08 | −1.86 |
| F2 … over 300 s ≥ 0 | 56% | −2.03 | −0.39 | 56% | −1.33 | −0.54 (−2.04) | −2.30 |
| F2 … over 900 s ≥ 0 | 53% | −2.62 | −0.46 | 53% | −1.27 | −0.26 | −2.20 |
| F3 same-team sibling drift minus ours over 60 s ≥ 0 | 92% | −1.50 | +0.01 | 87% | −1.26 | +0.13 (1.78) | −1.87 |
| F3 … over 300 s ≥ 0 | 91% | −1.48 | +0.18 | 87% | −1.37 | −0.06 | −2.00 |
| F4 last 3 c jump ≥ 120 s earlier | 87% | −1.35 | −0.04 | 91% | −1.49 | −0.01 | −1.70 |
| F4 … ≥ 600 s earlier | 69% | −1.37 | −0.16 | 78% | −1.54 | −0.07 | −1.83 |

Pass rule: every part is required. (a) Kept fills mark out at or above 0 in both halves. (b) The gain is above 0 in both halves, with TEST t of at least 2.0. (c) The cell keeps at least 30% of fills. (d) TEST stays at or above 0 without its best 3 events. `results.txt` prints each part per cell and half. No cell meets (a) in either half, and none meets (d). Only F1 over 60 s meets (b) on TEST.

## What this means

1. Public information before the fill (tape direction at 60 s to 15 minutes, taker flow, the complement token, the moneyline/spread sibling, time since a jump) does not turn the fills positive. Choosing which fills to keep on this information improves the kept markout by at most 0.44 c (F1 at 60 s, TEST) and worsens it by up to 1.1 c (F2 at 900 s, FIT). The sign never changes.
2. F1 at 60 s and F3 at 60 s are the only cells with a positive gain in both halves (F1 +0.37 and +0.32 c by event, F3 +0.01 and +0.13 c, F3's TEST t 1.78). Both are small and short-horizon, and neither comes close to 0.
3. The quintile tables flip between halves for every signal. Nothing is monotone.
4. What is left is information outside Polymarket, such as an outside in-play line. It is unverified and untested here, and these fills give nothing to test it on.

## Limits

- **In-sample.** These 13 days were read for PR #648. The TEST half is a holdout only for these 9 cells.
- **Tape timing.** Marks come from whole-second taker prints, not book mids.
- **Sibling matching.** F3 matches siblings by outcome name, so it covers moneyline and spread only (447 fills have a sibling signal). Totals have no team side.
- **Score data.** Gamma keeps no score history, so F4 uses a 3 c jump in 5 s as a stand-in for a score change. The jump is measured against the earliest print in the 5 s window, so a move that reverses inside the window is missed.
- **Rules not in the pre-registration.** These are implementation choices: an event with no kept fill counts 0 gain, and a fill with a missing signal is kept.
- **Multiple comparisons.** The best TEST t (+2.12) is uncorrected across 9 cells and would not clear a Bonferroni bar.

## Reproduce

```sh
D=$(mktemp -d); R=docs/research/maker-real-fill-replay-2026-12-21/scripts; S=docs/research/maker-fair-lead-2026-12-22/scripts
python3 -I $R/pull.py "$D" 12.9 1797877315 && mkdir -p "$D/tapes" && python3 -I $R/pulltapes.py "$D"
python3 -I $S/pullsib.py "$D" && python3 -I $S/cells.py "$D"
```
