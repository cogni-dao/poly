# Pre-registration: does any fact known before a bid predict a 0.97 lock? (spike.5021)

Frozen in git before any lock event, settlement or per-state rate was computed. Item: [spike.5021](https://poly.cognidao.org/work/items/spike.5021). Baseline claim under test: `maker-lock-rate` (unmerged inbox `contrib-poly-local-canonical-cognition-4b59b051`). Governing guides: [quant-proof-checklist](https://poly.cognidao.org/knowledge/quant-proof-checklist), [poly-quant-analyst](https://poly.cognidao.org/knowledge/poly-quant-analyst), [poly-algorithm-design-axioms](https://poly.cognidao.org/knowledge/poly-algorithm-design-axioms), [poly-algo-experiments](https://poly.cognidao.org/knowledge/poly-algo-experiments), [maker-loss-markout-horizon](https://poly.cognidao.org/knowledge/maker-loss-markout-horizon). Strategy row: [poly-strategy-index](https://poly.cognidao.org/knowledge/poly-strategy-index) row 1.

Frozen 2026-12-21 ~07:10Z by the spike.5021 quant researcher. If any rule below needs changing after the freeze, the change is a new dated section appended here, never an edit, and the report says which results it touches.

## What has been read before this freeze (disclosure)

- Aggregates of the baseline finding: production wallet `0x41a7…f296` (222 resolved markets, fills 2026-12-14 to 12-21), RN1 week, the 72% / 93% / −33 c figures, and the earlier `maker-confidence` and `maker-market-type` reads (settled markout over 1,532 markets, 2026-12-05 to 12-19). Those figures chose the lock threshold (0.97), the miss-cost scale and the price band below. They are fit-side knowledge only.
- One metadata probe printed the Gamma result of one market (NFL CHI–BUF, 2026-12-20). No pull of tapes, no lock event, no per-state rate has been computed.
- Nothing in the holdout window below has started yet.

## Question

Does a fact available before a maker bid predict that the maker will lock a pair at a combined cost of 0.97 or less, often enough to beat its own break-even? If one state does, name one planner rule for the next MINOR version. If none does, kill the lock gate.

## Edge source and term (quant-proof-checklist §2, design axioms EXPECTATION_FIRST)

Edge source: market making, spread capture net of adverse selection. Term moved in `E[PnL] = half-spread + incentives − adverse markout − unmatched variance`: **unmatched variance** (an entry gate that opens only where the hedge leg is likely to fill). Prior expectation, written before the run: a gate cannot beat a martingale price (a fair price rises by `d` with probability `p / (p + d)`, so net per share is zero in every state), so a state passes only if the price process in that state drifts toward the bid. Maker fills arrive after a taker sells into the bid, which the baseline read as adverse (−1.29 c per fill at 60 s). Expected verdict: kill. The test is built so a pass is still possible.

## Data (real Polymarket only)

| item | rule |
|---|---|
| Universe | Gamma markets with `sportsMarketType` in {moneyline, spreads, totals}, two outcomes, `gameStartTime` present, final `volumeNum` ≥ 20,000 USD, closed with a decisive outcome (max `outcomePrices` ≥ 0.99). Non-decisive and unresolved markets are excluded and their count reported. |
| Tapes | Data API `/v2/trades?condition=<id>&taker_only=true`, paged to 600 s before `gameStartTime`. A tape that runs out of pages before reaching that time is excluded and counted. |
| Settlement | Gamma final `outcomePrices`. |
| Fit set | scheduled start in `[2026-12-05T00:00Z, 2026-12-21T09:00Z)` (about 16 days). Read previously in other forms (see disclosure), so it may be used for fitting only. |
| Holdout | scheduled start in `[2026-12-21T09:00Z, 2026-12-22T09:00Z)`. Extended by 12 h blocks (at most three) until it holds at least 150 events and 300 markets with an eligible opportunity; counts are taken from tapes before any settlement is joined. Pulled at least 12 h after the last start in the window; if over 5% of universe markets are unresolved then, wait 12 h once more. Unread: every game starts after this freeze. |
| Holdout use | Once. The analysis script is committed and its hash recorded in the results before the holdout is pulled. A later script edit voids the holdout. |
| Excluded everywhere | Markets of the 222-market production read and of RN1's 2026-12-14 to 12-21 fills may stay in the fit set only. |
| Cluster | Gamma event slug (`events[0].slug`). Every interval is an event-cluster bootstrap. |

## Opportunity and lock event

The model is the maker-at-print model of `maker-confidence-2026-12-20/scripts/horizons.py`: every taker print is a resting maker BUY filled at the print price. A taker SELL of outcome `i` at `p` is a maker BUY of `j = i` at `q = p`; a taker BUY of `i` at `p` is a maker BUY of `j = 1 − i` at `q = 1 − p`. Size `w = min(print size, 5)`.

- **Eligible print:** scheduled start ≤ `t` < start + 90 min; `0.20 ≤ q ≤ 0.80`.
- **Unit:** for each (market, state), the first eligible print whose state is in that state (the entry a gate would deliver). A market yields at most one unit per state.
- **Lock event, N = 10 minutes (primary):** within `(t, t + N]` the complement leg `c = 1 − j` has later prints whose maker-implied price is ≤ `0.97 − q` and whose size sums, capped at `w` per print, to at least `0.9 × w`. A later print only: the print's second must be strictly after `t`. Fill is pessimistic: queue position is ignored in the maker's favour, so this is an upper bound on a real lock.
- **Payoff per share:** locked: `d = 0.03` (the complement bid rests at `0.97 − q` and fills at its own limit). Not locked: the complement bid is cancelled at `t + N` and the held leg settles: `settle_j − q`, where `settle_j` is 1 or 0.
- Sensitivity, reported but never pass-eligible: N = 3 and N = 30 minutes; eventual lock by end of tape.
- Fees: maker fills pay none (post-only; [quant-proof-checklist](https://poly.cognidao.org/knowledge/quant-proof-checklist) §5). No rebates counted.

## Candidate facts and states

Every fact uses only prints strictly before `t`, or the market's metadata and clock.

| family | fact | bins |
|---|---|---|
| A type | `sportsMarketType` | moneyline, spreads, totals |
| B price | `q` | [0.20, 0.40), [0.40, 0.60), [0.60, 0.80] |
| C clock | minutes since scheduled start | [0, 30), [30, 60), [60, 90) |
| D gap | `q_prev − q` in cents, where `q_prev` is the latest earlier print's implied price for leg `j` (distance below the last print) | ≤ 0, (0, 2], > 2. No earlier print: no bin. |
| E flow | taker flow in the last 60 s toward selling leg `j`: `(S_j − S_c) / (S_j + S_c)` over shares of earlier prints whose maker leg was `j` (`S_j`) or `c` (`S_c`) | ≥ +0.5, (−0.5, +0.5), ≤ −0.5. No prints in 60 s: no bin. |
| F activity | number of earlier prints in the last 60 s | 0–1, 2–5, ≥ 6 |

States: the 18 single-fact bins, the 135 two-family intersections (15 family pairs × 9 cells), and the all-opportunities state: **154 states.** Trials counted: 154 states × 3 horizons (N = 3, 10, 30) = 462 cells in the fit set; 154 cells at the primary N = 10 for pass decisions.

Registered but not testable on tapes, named as feed additions for any planner field: quoted spread and top-of-book size (no historical book exists; the CLOB price-history endpoint is gone, and tapes carry no depth). The item's "5 s velocity" is not registered: tape timestamps have 1 s resolution and prints cluster, so family D carries the same information; the 5 s smoothed fair belongs to [spike.5016](https://poly.cognidao.org/work/items/spike.5016).

## Statistics per state

`n` units, `k` events, `share = n / n_all` (units of the all-opportunities state in the same sample). Lock rate `P` = mean lock indicator. `d = 0.03`. Mean miss payoff `m` = mean over unlocked units of `settle_j − q`; miss cost `ℓ = −m`. Break-even `P* = ℓ / (ℓ + d)` when `ℓ > 0`, else 0. Net per share `e = P·d + (1 − P)·m`. Statistic `S = P − P*`; `S > 0` iff `e > 0`. Intervals: event-cluster bootstrap, percentile, resampling events with replacement, seeded; 2,000 resamples in the fit set, 10,000 in the holdout. Also reported per state: `P`, `ℓ`, `P*`, `e`, `n`, `k`, `share`, 95% intervals of `P`, `S` and `e`, and the two event-halves (random split of events, seed 7) as a robustness read.

## Pass rules (frozen)

1. **Fit gate** (fit set, N = 10): `share ≥ 10%`, `n ≥ 100`, and the 95% lower bound of `S` is above 0. States that pass are carried to the holdout; call their count `N_h`. If `N_h = 0`: no state is pass-eligible and the verdict is a kill of the lock gate (the holdout table is still produced, once, descriptively).
2. **Holdout pass** (holdout, N = 10, fit-gate states only): `share ≥ 10%`, `n ≥ 100`, `k ≥ 30`, and the lower bound of `S` at one-sided level `α = 0.05 / N_h` is above 0 (Bonferroni over the `N_h` states; [quant-proof-checklist](https://poly.cognidao.org/knowledge/quant-proof-checklist) significance row). The 95% bound is reported too; pass requires the adjusted bound. `e` is reported with the same bound as a cross-check.
3. **Several pass:** name the state with the fewest facts, then the highest `e`. One state becomes one planner field.
4. **Holdout too small** after the extensions: verdict is inconclusive, not a kill.
5. A holdout pass among states that did not pass the fit gate is hypothesis-generating only and cannot support a rule.
6. **What a pass is not:** an edge claim. The held-out sample is at least 100 markets but cannot reach `n* = ((z + 0.84)σ / r_min)²` for a small edge. With `σ` near 0.35 per share and `r_min` = 0.5 c a share, `n*` is about 40,000 units. A pass nominates a design that a canary then proves; the report states the minimum detectable `e` at the holdout `n`.

## What the report must contain

Every state's table row for fit and holdout (all 154, no best-of reporting), the count of trials, exclusions by reason, the minimum detectable effect, production fills' first-fill lock outcome by state as a descriptive comparison (fit-side), and the verdict under rules 1–5. Raw pulls stay out of git; scripts, results text and README are committed under this directory. The proportional-rule lock script (10% unmatched) used by the finding's numbers is saved here too.

## Governance

Research only: no production code, account control, trading or paper-arm change. If a state passes, the design is one default-off planner field (a versioned table plus one threshold knob) that names its home in `poly-algorithm-principles-expert` field homes (algorithm: `config.*`), its identity effect (changes the planner digest; MINOR) and its absent-field behavior (absent resolves to today's behavior), per [poly-algorithm-principles-expert](https://poly.cognidao.org/knowledge/poly-algorithm-principles-expert) and [poly-algorithm-design-axioms](https://poly.cognidao.org/knowledge/poly-algorithm-design-axioms) (ONE_PATH, FEW_INTERPRETABLE_KNOBS, ABSENT_IS_OLD). The build is a separate item.

## Clarification 1 (2026-12-21, before any lock event or settlement was computed; tape pulls had begun and nothing else)

These fix wording the frozen text left open. They add no state, fact, trial or threshold.

- "Lower bound" in the fit gate and the holdout pass means the one-sided percentile of the event-cluster bootstrap: the 5th percentile for the fit gate and the `100 × 0.05 / N_h`-th percentile for the holdout. The 95% two-sided lower bound (2.5th percentile) is reported beside it.
- Print order inside one second is the API's order reversed (the API lists newest first). "Strictly earlier" and "strictly later" compare whole-second timestamps; same-second prints are never used as facts or as lock fills.
- Every unit weighs one share; `w = min(size, 5)` is used only to size the complement-fill test.
- A tape whose first fetched print is later than scheduled start + 90 min contributes no unit; tapes that run out of pages before reaching start − 600 s are excluded as truncated.
- A bin with no data (no earlier print for family D, no print in the last 60 s for family E) leaves the unit out of that family's states but keeps it in the all-opportunities state.
- Unit counts and the holdout size rule use tapes only; settlement is joined after counts are fixed.

## Clarification 2 (2026-12-21, after a smoke test of the code on 774 of the 6,729 fit markets; no full fit run yet)

The smoke test showed that the unit share (markets with a print in a state ÷ markets with any eligible print) is near 100% for most single-fact states, because over 90 minutes almost every market shows a print in almost every bin. So the 10% coverage rule would not bind. Two additions, both of which can only make a pass harder, are registered now, before any full fit or holdout result:

- **Print share.** Alongside the unit share, report `print share` = eligible prints in the state ÷ all eligible prints. The 10% coverage requirement (fit gate and holdout pass) must hold on both the unit share and the print share.
- **Class.** A state with `ℓ ≤ 0` (an unlocked leg earns money on average) is classed **directional**, not lock-driven: its `S > 0` comes from the settlement drift of the held leg, not from the lock. A directional state may pass the formal rules but cannot support a lock gate; it is reported as a separate finding (a held-leg drift) and routed to its own item.

The smoke test numbers are not used anywhere and are discarded.

## Analysis code frozen for the holdout (2026-12-21, after the fit run, before any holdout data exists)

The fit run used these scripts unchanged at git commit `3370ff5ac` (`scripts/`). The holdout pull and run must use the same bytes; any edit voids the holdout. sha256 prefixes:

- `common.py` sha256 2d69231ae83130c2
- `universe.py` sha256 8d03b07f9055ae01
- `tapes.py` sha256 db7abe156fa6a465
- `units.py` sha256 d97e099e3d840caa
- `report.py` sha256 32d08584e505c0db

Fit result carried forward (`fit-results.txt`, `fit-gate.json`): the fit gate passed four states at N = 10: `B0`, `A0&B0`, `B0&D0`, `B0&D1`. So `N_h = 4` and the holdout pass level is `α = 0.05 / 4 = 0.0125`. `B0`, `B0&D0` and `B0&D1` are classed directional (`ℓ ≤ 0`). Holdout window: games starting 2026-12-21 09:00Z to 12-22 09:00Z; pull no earlier than 12-22 21:00Z.
