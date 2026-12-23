# Maker lock gate: which facts known before a bid predict a 0.97 lock? (spike.5021)

Pre-registered test, fit and holdout done: verdict KILL. Item: [spike.5021](https://poly.cognidao.org/work/items/spike.5021). Rule and freeze: `PREREGISTRATION.txt` (frozen at commit `05faa08f2`, before any outcome was read; two dated clarifications and the code freeze are appended, none changes a threshold). Baseline claim under test: [maker-lock-rate](https://poly.cognidao.org/knowledge/maker-lock-rate).

## Status

| Stage | State |
|---|---|
| Pre-registration | frozen, 2026-12-21 |
| Fit set: games 2026-12-05 to 12-21 09:00Z | done: 5,983 markets with an eligible print, 2,888 events (6,729 universe markets; 36 unresolved or not decisive) |
| Holdout: games 2026-12-21 09:00Z to 12-22 09:00Z | tapes pulled 12-22 21:08Z for counts only; thresholds not met (259 markets with an eligible opportunity, 85 events; need 300 and 150). Extension rule applies; see Holdout window extension. `report.py` not run; no settlement joined. |
| Holdout final: games 12-21 09:00Z to 12-23 09:00Z (extension 2) | pulled once 2026-12-23 22:2xZ; 530 universe markets, all closed; 471 with an eligible opportunity, 190 events (meets 300 and 150); `report.py ... 10000 --holdout fit_gate.json` run once; `holdout-results.txt` |
| Verdict | KILL of the lock gate: 0 of 4 fit-gate states pass; see Verdict |

## Verdict (holdout, run once 2026-12-23)

Scripts unchanged (sha256 prefixes 2d69231a, 8d03b07f, db7abe15, d97e099e, 32d08584 match `PREREGISTRATION.txt`; `git diff scripts/` clean). Window extension 2 (scheduled starts 12-21 09:00Z to 12-23 09:00Z) met the counts: 530 universe markets (0 unresolved), 471 markets with an eligible opportunity, 190 events. Output: `holdout-results.txt`. Gate states from `fit-gate.json`: B0, A0&B0, B0&D0, B0&D1. Pass needs the one-sided Bonferroni lower bound of S above 0 (alpha 0.0125).

| State | n | events | share | lock rate P | break-even P* | net c/share | S lower bound (c) | e lower bound (c) |
|---|---|---|---|---|---|---|---|---|
| B0 | 446 | 187 | 94.7% | 37.9% | 0.0% | +1.25 | -26.5 | -2.26 |
| A0&B0 | 180 | 153 | 38.2% | 46.1% | 0.0% | +2.03 | -23.5 | -2.28 |
| B0&D0 | 394 | 182 | 83.7% | 39.3% | 43.5% | -0.22 | -32.4 | -3.33 |
| B0&D1 | 373 | 179 | 79.2% | 39.7% | 60.8% | -1.62 | -38.0 | -4.96 |

Result: no state passes (report line `HOLDOUT passing states (0): []`). The all-opportunities state earns -5.84 c a share (P 28.5%, break-even 75.7%). Two states have a positive point estimate (B0 +1.25 c, A0&B0 +2.03 c a share) but both lower bounds are below zero and the minimum detectable edge at this n is 4.84 c a share (80% power, ignoring clusters), larger than either estimate. Per the pre-registration, this is a kill of the lock gate and a strategy-index row 1 evidence cell, not a design for a planner field.

## Holdout window extension (pre-registered rule, counts from tapes only)

Scripts unchanged: sha256 prefixes of `common`, `universe`, `tapes`, `units`, `report` equal `PREREGISTRATION.txt` (2d69231a, 8d03b07f, db7abe15, d97e099e, 32d08584) and `git diff scripts/` was clean on 2026-12-22 21:08Z. Counts below come from `universe.py`, `tapes.py` and `units.py` only; no settlement was read and `report.py` has not run.

| Window (scheduled starts) | Universe markets | Markets with an eligible opportunity | Events | Meets 300 and 150 |
|---|---|---|---|---|
| [12-21 09:00Z, 12-22 09:00Z) | 286 | 259 | 85 | no |
| extension 1: to 12-22 21:00Z | 398 | 353 | 142 | no (events short by 8) |

Extension 2 (to 12-23 09:00Z) is required and uses the same rule. Its games have not started. The pull is at least 12 h after the last start in the extended window, so no earlier than 12-23 21:00Z, then `report.py ... --holdout fit_gate.json` runs once. Three extension blocks are allowed; two are expected to suffice. The preliminary tape pulls are repeated at the final pull, which replaces them.

## Fit-stage result (N = 10 minutes, per-share, event-cluster bootstrap)

| State | Units | Lock rate | Break-even | Net per share |
|---|---:|---:|---:|---:|
| All opportunities | 5,983 | 30.8% | 49.2% | −1.09 c |
| Moneyline | 2,849 | 36.3% | 48.5% | −0.71 c |
| Spreads | 1,024 | 20.6% | 25.4% | −0.19 c |
| Totals | 2,110 | 28.2% | 57.2% | −2.03 c |

- Mean miss cost is 2.9 c a share, not the 33 c example: an unlocked leg wins about as often as its price says. Break-even is the lock rate where `P·0.03 = (1 − P)·ℓ`.
- At other horizons the all-opportunities lock rate is 10.5% (3 min), 59.4% (30 min) and 85.7% (to end of tape); each is below its own break-even (32.5%, 76.7%, 94.1%). Reported, not pass-eligible.
- Fit gate (print and unit share ≥ 10%, `n ≥ 100`, 5th-percentile `S > 0`): 4 of 154 states pass: `B0` (bid leg priced 0.20–0.40), `A0&B0` (moneyline and that band), `B0&D0`, `B0&D1`. `B0`, `B0&D0` and `B0&D1` are **directional**: the unlocked leg earns on average (`ℓ < 0`), so the gain is the held leg's settlement drift, not the lock. Only `A0&B0` is lock-driven, with `ℓ` near 0 (+0.2 c) and net +1.19 c a share. All four have both event halves positive. Nothing else in the 154 passes.
- No state beats its break-even at scale. The four fit-gate states go to the holdout once, at `α = 0.05 / 4 = 0.0125`.
- Minimum detectable net on the fit set: 1.32 c a share (80% power, one-sided 5%). The sd of one unit is 41 c, so a pass is large-effect only; it nominates a design, it is not an edge claim (pre-registration rule 6).
- Production first fills, descriptive (222 resolved markets, fit-side): the same 10-minute lock event happens after 31% of fills, while 5% of markets end locked by the proportional rule (`prod-descriptive-results.txt`). The two are different events: the first needs one complement print, the second a whole-market pair at ≤ 0.97 with ≤ 10% unmatched.

## What the finding's own table shows (reproduction)

`lockclass.py` reproduces the finding's class table with the proportional rule (unmatched ≤ 10% of the market's filled shares): production 222 markets, 11 locked (+11.11 USDC), 48 loose (+91.93), 36 paired 0.97–1.00 (−23.63), 36 above 1.00 (−64.64), 91 never paired (−71.46); RN1 158 / 1,229 / 249 / 1,000 / 4,305 markets. Output: `lockclass-prod-results.txt`, `lockclass-rn1-results.txt`. The markout figures and class totals of the baseline read come from `scripts/baseline-decomp.py` and `baseline-results.txt`; that output still prints the older 5-share lock rule, and the finding uses the 10% rule of `lockclass.py`.

## Files

| File | Content |
|---|---|
| `PREREGISTRATION.txt` | frozen rule, clarifications, code hashes |
| `fit-results.txt`, `fit-gate.json` | all 154 states at N = 3, 10, 30 and to end of tape; fit-gate states |
| `scripts/universe.py`, `tapes.py` | Gamma universe and Data API `/v2/trades` taker tapes |
| `scripts/units.py` | tape-only stage: first eligible maker-at-print opportunity per state and lock flags |
| `scripts/report.py` | joins settlement, event-cluster bootstrap, fit gate and holdout pass |
| `scripts/prod.py` | production first-fill descriptive table |
| `scripts/lockclass.py` | proportional-rule lock classes for any wallet pull |
| `scripts/baseline-decomp.py`, `baseline-results.txt` | the baseline read's fill decomposition and markouts (needs the baseline pull) |

## Run

From `scripts/`, with Python 3 and numpy: `universe.py <lo> <hi> uni.json`, `tapes.py uni.json tapes/`, `units.py uni.json tapes/ units.json`, `report.py uni.json units.json out.txt 2000 --gate gate.json` (fit) or `report.py uni.json units.json out.txt 10000 --holdout gate.json` (holdout, once). Raw pulls stay out of git.

## Limits

Maker-at-print model: every taker print is a resting bid filled at the print price with queue position ignored, so lock rates are an upper bound. Tapes carry no depth or quoted spread, so those two facts are untested and named as feed additions. Fit-set outcomes were read in earlier descriptive work. The fit gate selects four of 154 states: some pass by chance, which the holdout and its Bonferroni level address. Markets in one event are resampled together.
