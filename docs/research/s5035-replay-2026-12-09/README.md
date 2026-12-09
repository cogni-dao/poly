# story.5035 replay evidence (frozen 2026-12-09, revised at design reviews 3, 4 and 5)

Replay of the Position-gap market-entry design for [story.5035](https://poly.cognidao.org/work/items/story.5035).
Design atoms: `mirror-position-gap` and `position-gap-market-entry` (knowledge inbox
`contrib-poly-local-canonical-cognition-a9962ef0`). Standard-library Python only. Every number in the atoms
comes from a file in `out/`.

## Inputs (public Polymarket Data API v2, read 2026-12-09)

Raw files above 1 MB are not committed. Their SHA-256 is fixed here; `fetch*.py` rebuilds them (a later fetch
returns later data, so compare hashes before you compare numbers).

| file | rows / note | sha256 |
|---|---|---|
| data/meta.json | fetched_at 1796850047 | d43bdfd48ecbf8ec553d9bb2931ae2251347efac3c6b9b4ab9ce03b9b05312ab |
| data/rn1-CLOSED.json | RN1 CLOSED legs, 9 days | 609aa14b648a44079f4b365c845a7bfb91b3bbdfa0e44ed927409f16754daf99 |
| data/rn1-REDEEMABLE.json | RN1 REDEEMABLE legs, all history | 86a901863503002fc0f35230cb15b4f6b5d7354d6987f90481f474f86da3d797 |
| data/rn1-OPEN.json | RN1 OPEN legs | a9f36805886453110b14c71de2c9eea3ea660fd30ef0ab3735dba74dc23e95c2 |
| data/rn1-trades.json | 7,500 latest RN1 fills (sample, 10.8 days, all BUY) | 1ae96c297209c399487477c5a53d837e2c3d831d540c762387613408cf70d15e |
| data/rn1-user-pnl.json | committed | 1556cf4cd9dc53064e9fc861b6f56ba76248593cf7b189c404a202bfe2698838 |
| data/flag-CLOSED.json | committed | cf5307a534583620a77a21d92829d66b2c13360ed4d5ae5a4c60ce8f42a6fa56 |
| data/flag-REDEEMABLE.json | flagship legs | 47c0c7c345d2b4e251387a5e1b5393b594a5aa19c9731cea66d774b78edd686e |
| data/flag-OPEN.json | flagship open legs | 313750781281eaea4d9c5f7d0f5a98116d6d62eb45222480b0e0ef079493ed01 |
| data/flag-trades.json | committed | e2a012d288bf75a956c767c7139850714338042b75cc960e8ecc13c58460a644 |
| data/cond-trades.json | every public trade of 2,104 week-1 candidate conditions (597,993 trades, none truncated; rows token, time, price, size, is_rn1) | baf2ca79555c8371c638e56a991a1db9be9c41561bee8c4b866a817b74a0842c |
| data2/rn1-CLOSED.json | RN1 CLOSED legs for the out-of-sample week (11,086) | 43feae387e66b23ee849f44c701620b0465b8c0c4c0b6989bb5e473fdf662b7e |
| data2/cond-trades.json | every public trade of 2,072 week-2 candidate conditions (569,681 trades, none truncated) | de79d0679a975795b5b4f8f69cc0e2d4f1a96e57e7af29a4d06d505ac6a1f43c |
| data2/meta.json | committed | 9bff50f1a3b7b33a963bb344209bb89999d635207ac09b6472255b9ccbcde0fa |

Week 1 = RN1 markets finished in the 7 days to 2026-12-09 20:00Z (1,726). Week 2 (out of sample) = the 7 days
before that (1,692). Gate parameters were chosen on week 1 only.

## Run

```
python3 -I fetch.py data && python3 -I fetch_week2.py data2
python3 -I conds.py week1 && python3 -I fetch_cond_trades.py out/conds-week1.json data/cond-trades.json
python3 -I conds.py week2 && python3 -I fetch_cond_trades.py out/conds-week2.json data2/cond-trades.json
python3 -I replay.py > out/replay.txt; python3 -I final_table.py      # replay 1 (design review 1)
python3 -I replay2.py week1 > out/replay2-week1.txt                   # replay 2 (design review 2)
python3 -I replay2.py week2 > out/replay2-week2.txt
python3 -I sweep2.py week1 > out/sweep2-week1.txt; python3 -I sweep2.py week2 > out/sweep2-week2.txt
python3 -I netlean.py > out/netlean.txt
python3 -I replay3.py week1 > out/replay3-week1.txt; python3 -I replay3.py week2 > out/replay3-week2.txt   # replay 3 (design review 3)
python3 -I table3.py > out/replay3-table.md
python3 -I realpath_probe.py week1 > out/realpath-week1.txt                # rejected probe, see below
python3 -I replay4.py week1 > out/replay4-week1.txt; python3 -I replay4.py week2 > out/replay4-week2.txt   # replay 4 (design review 4)
cat data/delay/wallets.txt | xargs -L 1 sh -c 'python3 -I delay_test.py $0 $1'; python3 -I delay_table.py > out/delay-table.md
```

`conds.py` lists the conditions of every market the gate can enter at k 0.004-0.015 and hold-off 0/15/60 min.

## Replay 4 (design review 4): the headline

`replay4.py` keeps replay 3 and fixes what review 3 found:
- Follow fills calibrated on RN1's real sampled fills: a limit at the real fill price, placed 30 s later, fills if a later
  print crosses it before the close (queue ignored, optimistic). Losing legs fill 99.4% / 100%; winning legs 73.6% / 75.6%.
  A take-at-ask follow pays the measured premium (+1.9c / +2.3c on winners) plus the 1.48% fee.
- Cash moves with realized P&L (payout returns at the market's finish), and orders above the $10 per-order cap go out as
  $10 chunks that must each fill.

$980, k 0.006, hold-off 0, 5 seeds (week 1 / week 2):

| catch-up / follow | entered | within 10% | median gap | RN1 return | our return after fees | P&L after fees |
|---|---:|---:|---:|---:|---:|---:|
| min(VWAP, ask) / rest at RN1's price | 64 / 176 | 51.3% / 55.1% | 10.0 / 8.3% | −3.7 / +1.3% | −18.6 / −5.0% | −$979 / −$658 |
| min(VWAP, ask) / take at the ask | 98 / 200 | 60.2% / 75.5% | 5.5 / 5.3% | −5.4 / +0.9% | −11.5 / −2.2% | −$979 / −$476 |
| upper bound: every fill at RN1's prices | 94 / 222 | 84.0% / 87.4% | 2.0 / 1.1% | −7.0 / +1.0% | −9.7 / +0.9% | −$980 / +$237 |

A delayed copy of RN1 loses at $980 in both weeks with either rule. Full rows: `out/replay4-week*.txt`.

## Review 4 lesson: the capped delay test was a lucky sample (design review 5)

`delay_test.py` capped each wallet at 200 conditions. For keeptheblueflagflyinghigh that sampled 116 of 798 markets,
near the 88th percentile of 116-market bootstraps. Review 4 re-derived it on every settled market with Gamma
settlement (`review4/rederive.py <wallet> <datadir>`; helpers `rederive_sub.py`, `subset.py`, `conc.py`, `bycond.py`,
`dwell.py`, copied from the reviewer and refetching their own inputs): whole week 791 markets, 359 entered, 73.3% within
10%, target −3.2%, ours −5.9% after fees, −$676 (ask +0.5c) to −$1,030 (ask +2c). fantasy7788 holds at 30 markets
(one market carries it; sells 37% of shares; P&L drawdown 51%). xtxpleasecallme +$9. The table below is superseded
as a selection result; the test is a candidate filter for poly-wallet-selection-method, not a selection rule.

## Target delay test (design review 4, superseded as a selection result)

`delay_test.py <wallet> <label>` copies every BUY of one wallet 60 s after its real fill with $980 of peak capital and
holds to settlement (take at the ask, or rest at the target's price). Wallets: top 10 by 30-day profit on
`/v2/leaderboard` with volume ≥ $100k (`data/delay/leaderboard-month.json`, `data/delay/wallets.txt`) plus RN1.
Inputs under `data/delay/` are pinned in `out/delay-inputs.sha256`. Ranked table: `out/delay-table.md`
(`delay_table.py`). Pass (≥ 30 markets, ≥ 80% within 10%, positive return after fees): keeptheblueflagflyinghigh
(+12.4%, +$435) and fantasy7788 (+6.8%, +$332). RN1 fails (−20.4%, −$670).

## Replay 3 (design review 3): catch-ups priced; follow buys still at RN1's price (superseded by replay 4)

Review 2 found that replay 2 booked every filled order at RN1's VWAP. `replay3.py` prices them:

- Catch-up at entry: the market price from every public trade of the condition (last token print, or 1 − last
  complement print). ask = mid + half a tick; bid = ask − tick. Rules: post-only at min(VWAP, bid) ("rest at RN1's
  price"), post-only at the bid, take at min(VWAP, ask) (today's code), take at the ask, and the upper bound at RN1's
  prices. A resting limit fills at its limit if a later print crosses it before the close, else never.
- Follow buys are bounded, not measured: RN1's per-fill path is not public in full (`realpath_probe.py`: the
  condition feed holds a median 38% of RN1's leg size; only 43 of 1,726 markets could be rebuilt). A post-only or
  resting follow joins RN1's price level and is assumed to fill there (optimistic); a taker pays one tick more plus fee.
- Taker fee 1.48% of cost (tracked apart); post-only pays none.

Headline (full grid in `out/replay3-table.md`; week 1 / week 2):

| cash $ | k | hold-off | catch-up rule | entered | within 10% | median abs gap | peak 24 h spend $ |
|---:|---:|---:|---|---:|---:|---:|---:|
| 980 | 0.006 | 0 | post-only, rest at RN1 VWAP | 186 / 206 | 84.9% / 83.5% | 2.37% / 1.69% | 4,586 / 6,888 |
| 980 | 0.006 | 0 | take at the ask | 192 / 214 | 72.4% / 73.8% | 4.80% / 4.41% | |
| 980 | 0.006 | 15 | post-only, rest at RN1 VWAP | 152 / 163 | 76.3% / 71.2% | 3.11% / 3.94% | |
| 3,000 | 0.015 | 0 | post-only, rest at RN1 VWAP | 350 / 362 | 86.6% / 89.8% | 1.31% / 0.74% | 16,730 / 22,135 |
| 3,000 | 0.015 | 0 | take at the ask | 378 / 373 | 74.6% / 85.8% | 4.23% / 3.56% | |
| 3,000 | 0.015 | 0 | upper bound: at RN1's prices | 377 / 377 | 93.6% / 93.9% | 0.51% / 0.40% | |

Ask − RN1 VWAP at entry (k 0.006, $980, hold-off 0): median |gap| 13.9c / 6.9c, p90 36.8c / 32.6c. No priced
configuration reaches 95% within 10%. Resting at RN1's price beats paying the ask by 3-13 points in every
configuration, and a hold-off of 0 beats 15 minutes by 7-12 points. Review 2's own repricing read lower (73.2% /
65.5% at k 0.006, $980, hold-off 15) because replay2.py keeps the catch-up price gap per leg (`extra`), so it also
charged every later follow buy of that leg.

### Profit and the copyability filter (owner request, design review 3)

`replay3.py` also reports, per row, RN1's return and ours (P&L ÷ gross cost, cost-weighted over the markets we
entered), the slip (ours − RN1), and our week's $ P&L before fees and after 1.48% taker fees. The copyability
filter enters a market only when every leg held at entry trades within 2c of RN1's VWAP (re-checked each event).
No pre-game start time is in the data, so that variant is not run. Default shape: $980, k 0.006, hold-off 0,
take min(VWAP, ask). Week 1 / week 2:

| shape | entered | within 10% | RN1 return | our return after fees | slip | our P&L $ after fees | gross cost $ |
|---|---:|---:|---:|---:|---:|---:|---:|
| default | 191 / 211 | 85.3% / 82.0% | −2.99% / +1.00% | −3.14% / +2.23% | −0.15 / +1.23 pp | −719 / +563 | 22,880 / 25,260 |
| default + moved ≤ 2c filter | 72 / 87 | 97.2% / 86.2% | −1.50% / +1.20% | −1.72% / +1.02% | −0.22 / −0.18 pp | −160 / +80 | 9,308 / 7,838 |
| take at the ask | 192 / 214 | 72.4% / 73.8% | −3.06% / +1.17% | −8.28% / −1.87% | −5.22 / −3.04 pp | −2,070 / −490 | 24,999 / 26,219 |
| $3,000, k 0.015, default rule | 364 / 370 | 85.4% / 89.7% | −2.49% / +1.05% | −2.25% / +1.36% | +0.24 / +0.31 pp | −1,756 / +1,137 | 77,993 / 83,804 |

Our P&L follows RN1's week; the slip of resting at RN1's price is small (−0.15 to +1.23 pp), paying the ask costs
3-5 pp. $980 of cash turns over about 23× a week, so a −3% RN1 week loses about $700.

## Replay 2 — superseded; numbers are at RN1's prices (upper bound)

### Replay 2 model (`replay2.py`)

- `k` is a configured ratio, the same for every market. It is never sleeve ÷ NAV and never prorated.
- One event loop over all markets shares one wallet. Wallet cash is the only capital cap.
- Entry cash rule: a market enters only when `k × RN1 shares held at entry × RN1 unit cost` fits free cash
  (and the grant's 24 h cap when set). Otherwise it is re-checked on its next event. After entry a buy takes what
  fits; a leg still short at the close is a `cash_headroom` miss. Capital returns at the market's finish, at cost.
- Gate: every leg held at entry ≥ 2× its floor `max(5, $1/price)` at `k`; no leg opened in the last 15 minutes.
- Measured fills: each leg's catch-up order sits at RN1's VWAP (`min(VWAP, ask)`, today's code). It fills now when
  the ask (last print + half a tick) is at or below VWAP, later when a later public print crosses the limit (token
  print ≤ limit, or complement print ≥ 1 − limit), else never. "Never" is a sound measurement; "later" is
  optimistic about queue position. A never-filled order keeps its shares reserved; later follow buys fill at RN1's price.
- Pair completion (follow-up scenario): a never-filled leg whose opposite leg filled is bought at market when the
  pair deficit `1 + tick − (VWAP_A + VWAP_B)` is at most 5c, paying the taker fee (1.5%).
- Fees at RN1's ratio (fee parity) except in pair completion. Follow buys at RN1's price, zero lag.

### Replay 2 results as published at 7125aecd (at RN1's prices)

The outputs in `out/replay2-*` were rerun on the larger trade files: markets entered at hold-off 15 had conditions
missing from the first fetch (it listed hold-off-60 markets), which counted as filled. Week 1 measured fills at
k 0.006 read 89.7% instead of 91.0%; k 0.015 rows moved most.

| shape | week | k | cash cap $ | entered / eligible | within 10% of entered | median abs gap | peak capital $ | peak 24 h spend $ | both legs filled |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| every order fills | 1 | 0.006 | 980 | 161 / 1,726 | 96.9% | 0.82% | 980 | 3,974 | 100% of 58 |
| measured fills, today's limit | 1 | 0.006 | 980 | 156 / 1,726 | 91.0% | 0.99% | 980 | 3,976 | 72.4% of 58 |
| measured fills + pair completion | 1 | 0.006 | 980 | 156 / 1,726 | 95.5% | 0.98% | 980 | 3,980 | 91.4% of 58 |
| every order fills | 2 | 0.006 | 980 | 171 / 1,692 | 86.5% | 0.64% | 980 | 4,485 | 100% of 51 |
| measured fills, today's limit | 2 | 0.006 | 980 | 166 / 1,692 | 82.5% | 0.73% | 980 | 4,386 | 88.2% of 51 |
| measured fills + pair completion | 2 | 0.006 | 980 | 166 / 1,692 | 84.9% | 0.76% | 980 | 4,406 | 96.1% of 51 |
| measured fills, today's limit | 1 | 0.015 | 3,000 | 320 / 1,726 | 93.8% | 0.43% | 3,000 | 11,441 | 90.0% of 110 |
| measured fills + pair completion | 1 | 0.015 | 3,000 | 320 / 1,726 | 95.0% | 0.43% | 3,000 | 12,567 | 93.6% of 110 |
| measured fills, today's limit | 2 | 0.015 | 3,000 | 307 / 1,692 | 94.1% | 0.22% | 3,000 | 13,629 | 92.7% of 82 |
| measured fills + pair completion | 2 | 0.015 | 3,000 | 307 / 1,692 | 94.8% | 0.22% | 3,000 | 13,629 | 96.3% of 82 |
| replay-1 gate (hold-off 60), measured fills | 1 | 0.006 | 980 | 101 / 1,726 | 77.2% | 1.48% | 980 | 2,733 | 51.6% of 62 |

Findings: the 60-minute hold-off of replay 1 lost fills (77.2% measured); 15 minutes is best under measured fills
(`out/sweep2-*.txt`). Week 2 does not reproduce 95% at k 0.006: late sub-floor legs miss in 77 of 171 markets.
k 0.015 with $3,000 reads about 94-95% in both weeks. Today's grant 24 h cap of $200 cuts week 1 to 41 markets and
63.4%. At k 0.006, replay 1 let 7 of 117 markets pass the gate after they had finished (hold-off end after the close); replay 2 removes them.
Net lean on the 167 flagship-entered markets: median abs gap 17.9%, 33.5% within 10% (`out/netlean.txt`).

## Limits

No order-book history: queue position and depth are not modelled. Fill price for follow buys equals RN1's. The
sampled RN1 prints (`replay2-calibration.json`) only calibrate the Monte Carlo sensitivity; the measured model
uses every public trade. Fidelity only; nothing here measures profit.
