# Real-fill counterfactual replay of the production sports maker (2026-12-21)

**No withhold rule built from the maker's existing config keys passed its chooser, so none is worth a paper arm on this evidence. Its 1,801 real fills lose 1.46 c a share within 5 minutes, and 21 of the 22 slices with over 100 fills lose 0.4 to 2.1 c. Other sell pressure in the same market within 10 minutes reads −0.05 c on either leg and −0.49 c on the same leg (T17). Why the bad prints reach us is not shown: two tape features known before the fill (six cells) do not separate them (T18), and a queue-place simulation on eight live games is under its own line (T19: front against one back-of-queue bound +0.73 c, t +1.75; against the other 0.00 c).**

Work item: [task.1791071146](https://poly.cognidao.org/work/items/task.1791071146). Strategy row: [poly-strategy-index](https://poly.cognidao.org/knowledge/poly-strategy-index) row 1. Roadmap table: [market-making-roadmap](https://poly.cognidao.org/knowledge/market-making-roadmap) §Choose the next maker experiment.

This is a chooser, not a verdict ([poly-algo-experiments](https://poly.cognidao.org/knowledge/poly-algo-experiments): recorded data may choose an experiment, it never judges a preset). Nothing here is an edge claim ([quant-proof-checklist](https://poly.cognidao.org/knowledge/quant-proof-checklist)). `PREREGISTRATION.txt` was written before each family's output was read; its addenda record what had been seen when each was added.

## Data

- Fills: every BUY of the production maker wallet `0x41a7…f296`, public Data API `/v2/activity`, 12.9 days ending 2026-12-21 18:21:55Z (epoch 1797877315). 1,823 fills, 393 conditions; 383 conditions and 1,801 fills resolved (Gamma `outcomePrices`), 281 events. Fees are taken as 0: the account's algorithm-net-pnl read reports `fees_usdc` 0 and no taker orders (24 hours to 2026-12-21 18:52Z).
- Tape: public taker prints per condition, Data API `/v2/trades?taker_only=true`, from 10 minutes before our first fill. 383 tapes, none truncated, 118,582 prints.
- Halves: events ordered by first fill. FIT 140 events (2026-12-08 to 12-18 15:05Z), TEST 141 events (to 12-21 15:04Z).
- The fills span several configs and planner digests. On 12-13 to 12-16 our price sat within 0.5 c of the last print 5 s earlier (at the touch); from 12-17 it sat 1.2 to 2.9 c under it (`byday.py`).

## Method

Walk each condition's real fills in time order with a simulated inventory. A fill is kept only when the rule under test would have let that bid rest ([maker-inventory-caps](https://poly.cognidao.org/knowledge/maker-inventory-caps) semantics); otherwise it is dropped. Rules only withhold bids, so a kept fill is a real fill with its real queue place. One value per event; an event with no kept fill counts 0.

Three scores per kept fill: `settle` = shares × (payout − price); `mark5` and `mark30` = shares × (tape mark 300 s or 1,800 s after the fill − price). The tape mark of a leg is the implied price of the last print at or before that time. `mark5` has far less spread than `settle`, so it separates rules that `settle` cannot.

## Results

All numbers are in `results.txt`. 54 withhold rules, one 27-cell scan and five descriptive decompositions (T15, T16, T17, T21, T22) and one four-arm simulation on live books (T19) were run; no rule or cell passed its chooser. T7 and T8 were dropped before they ran (addendum 1: no best rule to carry). Of the 54, 26 on existing config keys were scored on settlement only (T1–T6), 22 on existing keys were scored on the 5-minute tape markout (T9–T13, T20), and 6 use tape features that are not config keys (T18). T0 is the unfiltered baseline. T15 to T22 were added after earlier output was read; each addendum says what had been seen.

| Family (trials) | What it changed | Result |
|---|---|---|
| T0 actual (1) | every real fill | settle −76.98 USDC (−1.80% of cost); mark5 −1.46 c a share, t −3.74 FIT and −3.17 TEST |
| T1 revision 40 (1) | cap 5, entry ≤ 0.40, hedge off | settle −1.29 FIT, −43.46 TEST (t −1.86); −11.3% of cost. Neither supported nor refuted |
| T2 entry-cap ladder (5) | entry ≤ 0.20 … 1.00, hedge off | every cell negative in TEST |
| T3, T4 hedge ladders (13) | `maxHedgePairSum` off, 0.90 … 1.01, none | no cell positive in both halves; the ladder is not monotone |
| T5 entry band (5) | hold one price band | only 0.60–1.00 is positive in both halves (+26.49, +1.65) and it fails without its 3 best events (−10.45) |
| T6 cap 10 (2) | `inventoryCapShares` 10 | negative in TEST |
| T9 quote distance (6) | bid 1, 2, 3 ticks lower, kept on a trade-through | mark5 gets worse: −3.00 to −4.05 c a share. A wider half-spread keeps the most adverse fills |
| T20 deep quote distance (6) | bid 5, 8, 12 ticks lower, kept on a trade-through | −4.11 to −5.39 c a share at 5 minutes, negative in both halves; 116 to 373 fills kept. A deep bid does not catch overshoot that comes back |
| T10 velocity pause (3) | drop fills after a 1–3 c move in 5 s | −1.40 to −1.46 c a share: no change |
| T11 filled-leg pause (3) | 60, 120, 300 s | −1.31 to −1.48 c a share: no change |
| T12 stale-quote filter (2) | keep fills with ≥ 1 c or ≥ 2 c of edge to the last print | −1.56, −1.89 c a share |
| T13 game clock (2) | first 30 minutes, later | −1.35, −1.59 c a share |
| T18 before-the-fill tape cells (6) | prior prints at our level 0, 1–2, 3+; new low, not new low, no prior print | −0.71 to −2.39 c a share, negative in both halves in every cell |
| T14 selection scan (27 cells) | sport, market type, volume, price, clock, hour | 0 cells pass; 21 of the 22 cells with over 100 fills read −0.4 to −2.1 c a share (cs2, 191 fills: +0.13, negative in the older half) |

Falsification of my own first read: on all fills, legs under 0.50 lose and legs above gain, which looked like an entry-price lever. On the first fill of each condition only (383 true flat entries) the bands are not monotone and flip sign between halves (0.20–0.30: +43.9% then −59.3%). The lever does not survive; no entry-band rule is proposed.

### Whose loss is it (T15, descriptive, added after T14 was read)

| Fills on the same 383 tapes | prints | mark5, c a share |
|---|---:|---:|
| Every print, as a maker bid would see it | 118,582 | +0.28 |
| … isolated prints | 102,410 | +0.38 |
| … sweeps (a worse print on the same leg within 2 s) | 16,172 | −0.36 |
| … in the 10 minutes before game start | 1,407 | +0.93 |
| Our fills | 1,801 | −1.46 |
| … ours not swept | 1,297 | −1.16 |
| … ours swept through within 2 s | 504 | −2.26 |

T15 carries no event-clustered t. T16 below gives it by game phase: every phase is within about 0.5 c of 0 (−0.52 to +0.42) with |t| under 1.4, so read +0.28 c as about zero, not as a margin.

By day, the at-the-touch days (12-13, 12-14, 12-16) read −1.10, −1.36 and −1.63 c a share; the days quoted 1 to 3 c back (12-17 to 12-21) read −4.68, −1.54, +0.74, −2.11 and −1.56 (`byday.py`).

### Pre-start window (T16, descriptive; dropped by its own rule)

The tape was pulled back to 3 hours before the scheduled start (`pullpre.py`, `prestart.py`). Maker markout of every print reads −0.03, −0.26, +0.15 and +0.27 c a share in the four pre-start buckets and −0.52, +0.10 and +0.42 in-game, all with |t| under 1.4. The +0.93 c in T15's pre-game row came from the last 10 minutes of tapes that began at our first fill, a selected sample.

The pre-registered calibration check failed. A "through print" (sell pressure at least one tick under the leg's last price) was meant to stand in for a maker one tick behind the touch. In-game it reads −0.42, −0.03 and +1.41 c a share, nowhere near our −1.46 c. So a one-tick-through rule does not reproduce our fills, and the pre-start idea is dropped here. A failed proxy does not say why. One untested hypothesis: among through prints, the ones that reach us are the worst ones. The rule's first condition was met (through prints above 0 in three of the four pre-start buckets: +0.16, −0.08, +0.26, +0.56); the idea is dropped on the calibration alone.

### Matched control (T17, descriptive, added after T16 was read)

T15 weights prints by shares, so large prints in liquid markets dominate it. T17 gives each of our fills the mean markout of other sell pressure in the same condition within 10 minutes either side, one unit per print (`matched.py`).

| Control | our fills with a control | ours, c a share | control | gap | gap FIT (t) | gap TEST (t) |
|---|---:|---:|---:|---:|---:|---:|
| A same market, either leg | 1,748 | −1.64 | −0.05 | −1.59 | −0.92 (−1.59) | −2.45 (−4.66) |
| B same leg | 1,697 | −1.70 | −0.49 | −1.20 | −0.91 (−1.47) | −1.43 (−2.85) |
| C same leg and price, at least 10 s away | 910 | −0.97 | −0.65 | −0.32 | +0.28 (+0.45) | −1.12 (−1.63) |

By the reading rule fixed in addendum 5 this is "mixed": the gap is far from 0 in A and B, but the older half reads −0.9 c, short of the −1.0 line. Per fill, unweighted, ours reads −1.60 c (share-weighted −1.46 c).

### Before-the-fill tape cells (T18, added after T17 was read)

T17's C row hinted that fills at a level nobody else trades lose more. T18 rebuilt that from the tape before the fill only (`priorlevel.py`). All six cells fail: prior prints at our level 0, 1–2, 3+ read −1.50, −0.71 and −2.39 c a share; new low, not new low and no prior print read −1.62, −1.32 and −1.73. Every cell is negative in both halves. The hint did not survive.

### The model maker on the same markets (T21, descriptive, added after T20 was read)

RN1's wallet (hub atom [rn1-maker-audit](https://poly.cognidao.org/knowledge/rn1-maker-audit)) traded 190 of the 393 conditions we filled in (383 of them resolved): 3,311 maker buys in our window (1.86M shares, about 560 a fill against our 5), 373 taker buys dropped, no sells (`pullrn1.py`, `rn1.py`).

| Set | fills | mark5, c a share | mark30 | settle | per-fill mark5 by event, FIT (t) | TEST (t) |
|---|---:|---:|---:|---:|---:|---:|
| RN1, all maker buys | 3,311 | −0.94 | +1.32 | +1.88 | +1.01 (+1.03) | −0.06 (−0.07) |
| RN1, within 10 minutes of one of our fills, same leg | 1,142 | −2.63 | +4.37 | +8.51 | −0.04 (−0.04) | −0.25 (−0.26) |
| Ours, on the conditions RN1 traded | 792 | | | | −0.87 (−1.35) | −4.33 (−4.52) |

By the reading rule of addendum 9 this is "not shown": RN1's per-fill 5-minute markout by event is about 0 in both halves, neither at or above 0 nor under −1.0. Share-weighted it is negative. In USD per event its 5-minute markout is negative in both halves (−216 and −33, |t| under 1.1) and its settled result flips sign: +575 an event in the older half (t +1.26), −205 in the newer (t −0.75). RN1 bought about 1 c under the last print and, where both filled within 10 minutes, at a mean 2.55 c above our price (median 0).

### Order age at fill (T22, descriptive, added after T21 was read)

Production's own placed attempts for 24.4 hours to 2026-12-21 18:22Z (`pullattempts.py`, account:read; `age.py`): 11,138 distinct placement times carrying 19,454 quotes on 308 tokens, for 345 fills. The next placement on a token comes a median 8.6 s after the one before (quartiles 3.1 s and 31.9 s). 343 of the 345 fills match a placement at their price. Median age at the fill: 22 s. (The attempt row's fill count is 1 or 2 on every row with a status, so it is not a check on the matching.)

| Age of the bid at the fill | fills | mark5, c a share | per fill by event (t) |
|---|---:|---:|---:|
| under 5 s | 38 | −1.68 | −3.06 (−1.99) |
| 5 to 30 s | 164 | −2.26 | −1.35 (−1.27) |
| 30 to 120 s | 103 | −0.69 | −1.62 (−1.74) |
| over 120 s | 38 | −1.58 | −1.61 (−1.21) |

Not shown by the reading rule of addendum 10: the markout does not rise with age, and no bucket is at or above 0. The test is truncated: only 38 fills came on a bid older than two minutes, so it cannot say what a bid that keeps its place for long would earn. My first pull kept one leg per placement and matched 114 fills; the numbers above are the corrected rerun.

Post hoc, not pre-registered (`churn.py`, `cause.py`): a quote in an attempt row is a new placement intent (the planner lists only bids it does not already hold). Of 18,548 consecutive quotes on a token within 5 minutes, 7,036 (38%) name the same price as the one before with the earlier bid not filled (42% counting filled ones), and 25% move one tick. For 5,094 of them (27% of all) the earlier bid has a recorded cancel: `quote_replaced` 2,736, `quote_session_stopped` 1,338, `quote_stale` 963, `quote_facts_blocked` 57. 1,942 more follow an intent with no recorded cancel (no status 1,511, `authorize_denied` 381, other 50), so they are not known re-placements. The status is recorded per attempt, so on a two-leg attempt it may describe the other leg. Over 8 hours of all decisions (6,395 rows; the quote session writes one row per changed plan, `ONE_ROW_PER_FRAME_PLAN` in `quote-session.ts`) `price_velocity_pause` is the most common skip (22% of rows), ahead of `spread_too_wide` (14%). The quote session also cancels and re-places any bid older than 5 minutes (`QUOTE_SESSION_DEFAULTS.orderRefreshMs`). A re-placed bid goes to the back of the queue at its price. Whether queue place is worth money is T19's question.

### Queue place on live books (T19, pre-registered in addendum 7 before the read; read once at 2026-12-21 19:40Z)

Simulated bids joining the best bid on eight games recorded tonight (`queuesim.py`; two more games were used only to debug). Seven events produced fills.

| Arm | entries | fills | 60 s book-mid markout, c a share | 300 s | per event at 60 s (t, n) |
|---|---:|---:|---:|---:|---:|
| F front of the queue | 1,276 | 162 | −0.58 | −1.16 | −0.61 (−1.15, 7) |
| B back, nobody ahead cancels | 1,243 | 63 | −2.04 | −4.06 | −1.34 (−1.53, 7) |
| M back, cancels come from ahead | 1,245 | 77 | −1.34 | −3.16 | −0.61 (−1.01, 7) |
| MC M plus a book-aware cancel | 1,688 | 2 | +1.00 | +2.50 | +1.00 (2 events) |

By the reading rule fixed before the read: not shown. F − B at 60 s by event is +0.73 c (t +1.75, 7 events), under the +1.0 c and t 2 line. MC kept 2 of M's 77 fills, under the 30% floor, so it is not a usable rule as specified: a bid at the back of its level sees the level shrink before it can fill, so that cancel fires first. No arm is at or above 0 at both horizons on more than 2 fills. Arm B points the way the queue-place hypothesis says (pooled, its fills read 1.5 c worse than the front at 60 s and 2.9 c worse at 300 s). Arm M, the other bound, does not: front against M at 60 s by event is 0.00 c (t 0.00, 7 events). Front-of-queue fills still read negative. Seven events on one evening cannot settle it.

Calibration: one production fill landed in a captured leg (19:00:17Z, 0.37). One second earlier the best bid was 0.35 and the best ask 0.37, with no bid at our price, so our bid was probably placed inside that second at the previous ask (an inference from one-second timing). One fill is an anecdote.

## What this means

1. No existing-config withhold rule is worth a paper arm on this evidence. That is a chooser result, not a verdict on any preset: the replay cannot model how a dropped fill changes later quotes, and revision 40's own rule (T1) is neither supported nor refuted.
2. Our fills read 1.2 to 1.6 c a share worse than other sell pressure in the same market within 10 minutes (T17 controls B and A: −0.49 and −0.05 c against our −1.70 and −1.64 c). Which markets we quote does not explain that (T14). T17 is mixed by its rule, because the older half's gap (−0.92 c) misses the −1.0 line.
3. Why the bad prints reach us is a hypothesis, not a tested mechanism. Queue place and a stale quote are candidates. The T16 calibration check failed, and whole-second tape features known before the fill do not separate our fills (T10, T12, T18).
4. Moving the bid 1 to 12 ticks back read worse at 5 minutes (T9, T20), and the pre-start window is not a way out (T16).
5. The model maker does not show a way out at the fill: its bids take the same sign of 5-minute markout share-weighted, and its settled result on these markets is positive only in the older half, with |t| under 2 (T21).
6. Production re-quotes a token a median 8.6 s after its last quote, and 27% of re-quotes re-place the same price after a recorded cancel, so a bid seldom rests for minutes (median age at a fill: 22 s). Within the ages we have, age at the fill does not separate good fills from bad (T22).
7. Queue place is not shown to be the cause on tonight's books (T19: front against back +0.73 c by event, t +1.75, 7 events), and the front of the queue is negative too. Front against the other back-of-queue bound (M) is 0.00 c. A larger capture is needed to say either way.
8. Next measurement: the same simulation on whole-game captures over several days, and production's real fills joined to the book as they accumulate. [spike.5020](https://poly.cognidao.org/work/items/spike.5020) owns it; the re-quote behaviour is [task.1791071209](https://poly.cognidao.org/work/items/task.1791071209).

## Limits

- In-sample: these 13 days were read earlier for markouts and classes; the halves are not a fresh holdout. 54 rules and 27 cells were tried.
- The replay only withholds. It ignores how a dropped fill changes later quotes, and it cannot model a bid closer to the touch than the real one.
- The tape mark carries bid-ask bounce and whole-second times; it is not the book mid. A markout is not proof of settled profit (quant-proof-checklist rule 8).
- T15 to T22 were added after earlier output was read (addenda 3 to 6 and 8 to 10); T15 has no event-clustered t.
- T17's control prints may have filled bids placed better in the queue than any bid of ours could be; 53 of our fills had no control print.
- Four implementation choices are not in the pre-registration: T9's optimistic arm sizes a kept fill by min(size, traded volume); T13 drops fills more than 5 minutes before the start from both arms; T17 ignores prints outside 0.02 to 0.98; T22 looks back at most 3,600 s for the placement.
- T19 is eight games on one evening with seven events that filled; its bids are simulated, enter only when a book event arrives for the leg, and do not move the book; B and M bound queue place, they are not our place.
- T22 covers 24 hours of the newer half, matches by token, price and second, and age is confounded with a calm market.
- T21 is one wallet whose fills are about 100 times our size; its maker and taker split rests on whole-second tape matching.
- T15 is a print-level average over whoever was filled; it says nothing about any one maker's queue place.
- `gameStartTime` is Gamma's scheduled start, not the live transition.

## Reproduce

```sh
D=$(mktemp -d)   # data lives outside the scripts directory
python3 -I scripts/pull.py "$D" 12.9 1797877315
mkdir -p "$D/tapes" && python3 -I scripts/pulltapes.py "$D"
for s in replay checks replay2 scan allprints byday matched priorlevel deep; do python3 -I scripts/$s.py "$D"; done
python3 -I scripts/pullrn1.py "$D" && python3 -I scripts/rn1.py "$D"
# T22 needs account:read on production (COGNI_NODE_API_KEY in the environment)
python3 -I scripts/pullattempts.py "$D" 2026-12-20T18:00:00Z 2026-12-21T18:22:00Z && python3 -I scripts/age.py "$D" && python3 -I scripts/churn.py "$D"
# T19 needs book captures: node scripts/quant/capture-game.mjs --event <slug> --markets 4 --out <dir>/<slug>.jsonl
# python3 -I scripts/queuesim.py <dir> cwbb-port-nmx,cbb-nfl-txam && python3 -I scripts/calib.py <dir>
python3 -I scripts/pullall.py "$D" 2026-12-21T10:22:00Z 2026-12-21T18:22:00Z && python3 -I scripts/cause.py "$D"
mkdir -p "$D/pre" && python3 -I scripts/pullpre.py "$D" && python3 -I scripts/prestart.py "$D"
```
